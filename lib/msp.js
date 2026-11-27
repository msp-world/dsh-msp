/**
 * 极简 MSP 客户端（零依赖）——连上网关、列工具、调工具，外加 A2A 模式请求。
 *
 * 为什么不引 msp-ts：插件会被装进 `~/.dsh/profiles/<p>/node_modules`，
 * 而 msp-ts 还没发布。插件自带 ~200 行客户端比维护一条安装路径更可靠，
 * 且这几条线格式规则已经在 msp-ts 的互通测试里验证过。
 *
 * 线格式（与 msp-py / msp-ts 一致）：
 *   - 4 字节大端长度前缀 + UTF-8 JSON
 *   - Signal 恒输出 8 个顶层字段，None 写成 null
 *   - 握手：HELLO{payload.manifest} → ACK{payload.manifest}
 *   - 调用：tool_call{payload:{tool,args}, reqid} → tool_result{payload:{content,structuredContent|error}, reqid}
 *   - 模式信号：requestSignal() 发任意 type/pattern，等 `<请求>_result`（A2A 用这条）
 *   - 探活：收到 ping 必须回 pong，否则 45s 后被网关判死
 */
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
const HELLO = "hello";
const SIGNAL = "signal";
const ACK = "ack";
const TOOL_CALL = "tool_call";
const TOOL_RESULT = "tool_result";
const MANIFEST_UPDATE = "manifest_update";
const PING = "ping";
const PONG = "pong";
const ERROR = "error";
const STALE_AFTER_MS = 30_000;
function makeSignal(type, source, opts = {}) {
    return {
        type,
        source,
        pattern: opts.pattern ?? null,
        target: opts.target ?? null,
        path: opts.path ?? null,
        reqid: opts.reqid ?? null,
        payload: opts.payload ?? {},
        timestamp: Date.now() / 1000,
    };
}
function encode(sig) {
    return Buffer.from(JSON.stringify(sig), "utf-8");
}
function decode(buf) {
    return JSON.parse(buf.toString("utf-8"));
}
class FrameDecoder {
    buf;
    constructor() {
        this.buf = Buffer.alloc(0);
    }
    push(chunk) {
        this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
        const out = [];
        while (this.buf.length >= 4) {
            const len = this.buf.readUInt32BE(0);
            if (len > 64 * 1024 * 1024)
                throw new Error(`帧长度超限: ${len}`);
            if (this.buf.length < 4 + len)
                break;
            out.push(this.buf.subarray(4, 4 + len));
            this.buf = this.buf.subarray(4 + len);
        }
        return out;
    }
}
function frame(data) {
    const body = Buffer.from(data);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length, 0);
    return Buffer.concat([head, body]);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/**
 * 我们的 manifest：不宣告工具，但宣告一个**出站信号**。
 *
 * dsh.attention.requested 是"公告"：DSH 需要用户注意。它和"弹一条通知"是两件
 * 事——公告是广播（谁想联动谁来订阅：手机推送、灯、日志、另一个 agent），
 * 而真的弹窗是命令，只能走工具（`notify`）。
 */
function minimalManifest() {
    return {
        version: 0,
        patterns: ["msp/request-reply", "msp/publish-subscribe"],
        patternMetadata: {},
        capabilities: ["req", "pub", "sub"],
        signals: [{
                path: "dsh.attention.requested",
                description: "DSH 需要用户注意（审批待确认 / 模型提问 / 任务完成）",
            }],
        tools: [],
        resources: [],
        prompts: [],
        clientCapabilities: { sampling: false, elicitation: false, roots: false },
    };
}
export class MspPeer {
    nodesDir;
    gatewayId;
    /** 固定端点：给了就不再从声明文件里找（多对端模式用） */
    endpoint;
    nodeId;
    onManifest;
    /** 收到广播信号时回调 */
    onSignal;
    onState;
    onError;
    callTimeoutMs;
    retryMs;
    manifest;
    connected;
    _sock;
    _decoder;
    _pending;
    _a2aEventHandlers;
    _counter;
    _running;
    _timer;
    constructor(opts) {
        this.nodesDir = opts.nodesDir;
        this.gatewayId = opts.gatewayId;
        /** 固定端点：给了就不再从声明文件里找（多对端模式用） */
        this.endpoint = opts.endpoint ?? null;
        this.nodeId = opts.nodeId ?? "dsh-msp";
        this.onManifest = opts.onManifest ?? (() => { });
        /** 收到广播信号时回调：({source, path, payload}) */
        this.onSignal = opts.onSignal ?? (() => { });
        this.onState = opts.onState ?? (() => { });
        this.onError = opts.onError ?? (() => { });
        this.callTimeoutMs = opts.callTimeoutMs ?? 30_000;
        this.retryMs = opts.retryMs ?? 3_000;
        this.manifest = null;
        this.connected = false;
        this._sock = null;
        this._decoder = null;
        this._pending = new Map();
        this._a2aEventHandlers = new Set();
        this._counter = 0;
        this._running = false;
        this._timer = null;
    }
    get tools() {
        const tools = this.manifest?.tools;
        return Array.isArray(tools) ? tools : [];
    }
    /** 从共享目录里读网关声明；过期（30s 未续租）视为不存在。 */
    readDeclaration() {
        if (this.endpoint)
            return this.endpoint;
        const file = path.join(this.nodesDir, `${this.gatewayId}.json`);
        let decl;
        try {
            decl = JSON.parse(fs.readFileSync(file, "utf-8"));
        }
        catch {
            return null;
        }
        const declaration = decl;
        const addr = declaration?.endpoint?.address;
        if (!addr?.host || !addr?.port)
            return null;
        if (typeof declaration?.timestamp === "number"
            && Date.now() - declaration.timestamp * 1000 > STALE_AFTER_MS)
            return null;
        return { host: String(addr.host), port: Number(addr.port) };
    }
    /** 列出发现目录里的所有节点（只读声明，不连接）。 */
    listDeclarations() {
        let files;
        try {
            files = fs.readdirSync(this.nodesDir);
        }
        catch {
            return [];
        }
        const out = [];
        for (const f of files) {
            if (!f.endsWith(".json"))
                continue;
            try {
                const decl = JSON.parse(fs.readFileSync(path.join(this.nodesDir, f), "utf-8"));
                if (typeof decl?.node_id !== "string")
                    continue;
                out.push({
                    nodeId: decl.node_id,
                    host: decl.endpoint?.address?.host ?? "",
                    port: decl.endpoint?.address?.port ?? 0,
                    ageSeconds: typeof decl.timestamp === "number"
                        ? Math.max(0, Math.round(Date.now() / 1000 - decl.timestamp)) : null,
                });
            }
            catch {
                /* 原子替换的中间态 / 坏文件 */
            }
        }
        return out.sort((a, b) => a.nodeId.localeCompare(b.nodeId));
    }
    start() {
        if (this._running)
            return;
        this._running = true;
        void this._loop();
    }
    stop() {
        this._running = false;
        if (this._timer) {
            clearTimeout(this._timer);
            this._timer = null;
        }
        this._destroy("节点已停止");
    }
    async _loop() {
        while (this._running) {
            if (!this._sock) {
                try {
                    await this._connect();
                }
                catch (err) {
                    this.onError(err instanceof Error ? err : new Error(String(err)));
                }
            }
            if (!this._running)
                break;
            await sleep(this.retryMs);
        }
    }
    async _connect() {
        const addr = this.readDeclaration();
        if (!addr)
            throw new Error(`未发现网关 ${this.gatewayId}（${this.nodesDir}）`);
        await new Promise((resolve, reject) => {
            const sock = net.connect({ host: addr.host, port: addr.port });
            const decoder = new FrameDecoder();
            let acked = false;
            const onError = (err) => {
                if (!acked)
                    reject(err);
                else
                    this._destroy(`连接错误: ${err.message}`);
            };
            sock.on("error", onError);
            sock.on("close", () => {
                const wasConnected = this.connected;
                this.connected = false;
                this._sock = null;
                if (!acked)
                    reject(new Error("连接在握手前关闭"));
                else if (wasConnected)
                    this.onState("disconnected");
            });
            sock.on("data", (chunk) => {
                let frames;
                try {
                    frames = decoder.push(chunk);
                }
                catch (err) {
                    sock.destroy();
                    return;
                }
                for (const f of frames) {
                    const sig = decode(f);
                    if (!acked) {
                        if (sig.type !== ACK) {
                            sock.destroy();
                            reject(new Error(`握手失败，收到 ${sig.type}`));
                            return;
                        }
                        acked = true;
                        this._sock = sock;
                        this._decoder = decoder;
                        this.connected = true;
                        this.manifest = sig.payload?.manifest ?? {};
                        this.onState("connected");
                        this.onManifest(this.manifest);
                        resolve();
                        continue;
                    }
                    this._dispatch(sig);
                }
            });
            sock.write(frame(encode(makeSignal(HELLO, this.nodeId, {
                payload: { manifest: minimalManifest() },
            }))));
        });
    }
    _dispatch(sig) {
        // 先按 reqid 归还在途请求：A2A 的应答类型是模式私有的（a2a_*_result），
        // 不能写死成 tool_result。
        if (sig.reqid) {
            const entry = this._pending.get(sig.reqid);
            if (entry && (entry.expect.has(sig.type) || sig.type === ERROR)) {
                this._pending.delete(sig.reqid);
                clearTimeout(entry.timer);
                entry.resolve(sig.type === ERROR
                    ? { error: { message: String(sig.payload?.message ?? "对端报错") } }
                    : (sig.payload ?? {}));
                return;
            }
        }
        switch (sig.type) {
            case "a2a_event":
                for (const handler of this._a2aEventHandlers) {
                    try {
                        handler(sig.payload ?? {});
                    }
                    catch {
                        /* 订阅者异常不能拖垮读循环 */
                    }
                }
                return;
            case MANIFEST_UPDATE:
                this.manifest = sig.payload?.manifest ?? this.manifest;
                this.onManifest(this.manifest);
                return;
            case SIGNAL:
                // 广播不带 reqid，发了就没有回执；这里只做分发，语义由上层决定。
                this.onSignal({
                    source: sig.source,
                    path: sig.path,
                    payload: sig.payload ?? {},
                });
                return;
            case PING:
                this._send(makeSignal(PONG, this.nodeId, { target: sig.source }));
                return;
            case PONG:
                return;
            default:
                /* 其它类型：忽略 */
                return;
        }
    }
    _send(sig) {
        if (!this._sock)
            throw new Error("未连接");
        this._sock.write(frame(encode(sig)));
    }
    /**
     * 发布一条信号（广播，发完即忘）。
     *
     * 与 callTool 的根本区别：这里是**公告**不是**命令**——不等待、拿不到结果、
     * 没有匹配订阅方的对端会静默丢弃（协议如此：不向未授权对端回错）。
     * 所以"要真的弹出来"仍然得靠工具；信号是给想联动的一方听的。
     * @returns 是否写到了连接上（不代表有人处理）
     */
    publish(signalPath, payload) {
        if (!this._sock)
            return false;
        try {
            this._send(makeSignal(SIGNAL, this.nodeId, { path: signalPath, payload: payload ?? {} }));
            return true;
        }
        catch {
            return false;
        }
    }
    /**
     * 发一条本连接的请求信号并等指定类型的应答。
     *
     * 与 `callTool` 的区别是它不预设消息类型：A2A 等模式私有信号带自己的
     * `pattern` 与应答类型。错误即值——网络错误、超时、`error` 信号一律折叠成
     * `{error: {message}}`，不抛。
     */
    requestSignal(type, payload, options) {
        if (!this._sock) {
            return Promise.resolve({ error: { message: `未连接到 ${this.gatewayId}` } });
        }
        const reqid = `dsh-${this._counter++}`;
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                this._pending.delete(reqid);
                resolve({ error: { message: `${type} 超时` } });
            }, options.timeoutMs ?? this.callTimeoutMs);
            this._pending.set(reqid, { resolve, timer, expect: new Set(options.expect) });
            try {
                this._send(makeSignal(type, this.nodeId, {
                    target: this.gatewayId,
                    reqid,
                    payload: payload ?? {},
                    pattern: options.pattern ?? null,
                }));
            }
            catch (err) {
                clearTimeout(timer);
                this._pending.delete(reqid);
                resolve({ error: { message: err instanceof Error ? err.message : String(err) } });
            }
        });
    }
    /**
     * 订阅 A2A 流式事件（`a2a_event`）。
     *
     * 本插件当前不发流式请求；保留这条通道给未来的 `msp_a2a watch`，
     * 也避免把「事件当未知类型丢掉」。
     */
    onA2AEvent(handler) {
        this._a2aEventHandlers.add(handler);
        return () => {
            this._a2aEventHandlers.delete(handler);
        };
    }
    /**
     * 调一个 MSP 工具。错误即值：网络/超时/远端报错都返回 {error}，不抛。
     * @param tool 网关清单里的原始工具名
     */
    callTool(tool, args) {
        return this.requestSignal(TOOL_CALL, { tool, args: args ?? {} }, {
            expect: [TOOL_RESULT],
            timeoutMs: this.callTimeoutMs,
        }).then((payload) => {
            const rawError = payload.error;
            const error = typeof rawError === "string"
                ? rawError
                : rawError && typeof rawError === "object"
                    && typeof rawError.message === "string"
                    ? String(rawError.message)
                    : undefined;
            const content = payload.content;
            return {
                content: Array.isArray(content) ? content : [],
                structuredContent: payload.structuredContent,
                error,
            };
        });
    }
    _destroy(reason) {
        for (const [, entry] of this._pending) {
            clearTimeout(entry.timer);
            entry.resolve({ error: { message: reason } });
        }
        this._pending.clear();
        if (this._sock) {
            try {
                this._sock.destroy();
            }
            catch {
                /* 已死 */
            }
            this._sock = null;
        }
        this.connected = false;
    }
}
