/**
 * dsh-msp —— 把本机 MSP 网络上**每个**节点的工具暴露成 DSH 工具。
 *
 *     agent → ctx.tools.register → MSP/TCP → 各节点（网关再往下挂设备）
 *
 * 与前版的区别：不再只连网关一个节点，而是按发现目录里的**租约**跟踪所有新鲜
 * 节点，每个节点一条连接、一套工具名前缀 `msp_<节点>_<工具>`；节点租约过期或
 * 下线就把它那组工具摘掉。
 *
 * 三个刻意的取舍：
 *   - **工具名带节点前缀**：两个节点都叫 `ping` 也不会撞；前缀由节点 id 归一化而来。
 *   - **断开不等于摘除**：socket 断了工具仍在（否则模型手里的工具名会跳变），
 *     调用会明确返回「未连接」；只有租约过期（真没了）才摘。
 *   - **信号默认不进对话**：MSP 广播走 `signal`，默认只喂长任务等待器；
 *     要让它进会话必须显式开 `signals.inbound` 并写规则（见 signals.ts）。
 *
 * A2A：对端若宣告 `msp/a2a`，它清单里的 Agent Card 会被投影成
 * `msp_<节点>_a2a_<技能>` 工具；控制面（查/续/取消）是 `msp_a2a`。
 * 走 MSP 信号，不经过 HTTP，也不依赖官方 a2a-sdk。
 */
import * as os from "node:os";
import * as path from "node:path";
import { MspPeer } from "./msp.js";
import { makeRoutes } from "./routes.js";
import { createNotifier, extractText } from "./notify.js";
import { defaultPrefs, loadPrefs, prefsPath, savePrefs, NOTIFY_KEYS } from "./prefs.js";
import { createTurnTracker } from "./turns.js";
import { makeNodeId, resolveNodeId } from "./instance.js";
import { buildGraph, extractPeerList, pickProbeTool } from "./graph.js";
import { createLongTasks } from "./longtask.js";
import { createSignalRouter, compileRules } from "./signals.js";
import { loadSignalConfig, normalizeSignalConfig, saveSignalConfig, signalsConfigPath } from "./signal-store.js";
import { bindingsPath, loadBindings, saveBindings } from "./bindings.js";
import { A2AClient } from "./a2a/client.js";
import { HttpA2AClient } from "./a2a/http.js";
import { agentSummary, cardFromManifest, isInterrupted, skillParameters, skillToolName, skillsOf, taskInputRequest, taskToolResult, taskView, } from "./a2a/protocol.js";
export const name = "dsh-msp";
const OUTPUT_SCHEMA = Object.freeze({
    type: "object",
    properties: {
        content: { type: "array", items: {} },
        structuredContent: {},
    },
    required: ["content"],
    additionalProperties: false,
});
/** apply() 的运行配置（未给的字段用默认值）。 */
const DEFAULT_CONFIG = {
    nodesDir: "~/.msp/nodes",
    includeNodes: [], // 非空 = 只连这些（白名单）
    excludeNodes: [], // 黑名单
    toolPrefix: "msp_",
    discoveryMs: 3_000,
    callTimeoutMs: 30_000,
    retryMs: 3_000,
    staleAfterMs: 30_000,
    maxPeers: 16,
    nodeId: null,
    verbose: false,
    // 通知：把"需要你"的瞬间弹到灵动岛（MSP notify）
    notifyNode: "notchpeninsula",
    notifyIcon: true,
    notifyIconPath: null,
    notifyMinIntervalMs: 3000,
    notifyOnApproval: true,
    notifyOnQuestion: true,
    notifyOnTurnEnd: true,
    turnEndMinMs: 20_000,
    // 长任务：msp_call_wait 的默认节奏
    callWaitMs: 25_000,
    callWaitPollMs: 2_000,
    backgroundTtlMs: 30 * 60_000,
    backgroundPollMs: 10_000,
    // 拓扑探测节流：问对端"你连了谁"的间隔
    topologyProbeMs: 30_000,
    // A2A：把对端清单里宣告的 msp/a2a 技能也暴露成 DSH 工具（原生信号，无 HTTP）
    a2aEnabled: true,
    a2aTimeoutMs: 120_000,
    // 外部 A2A agent（标准 HTTP JSON-RPC），例如 OneTHU A2A 插件
    a2aAgents: [],
    // 信号注入：默认全关——不开就不会有任何信号被推进对话
    signals: { inbound: false, rules: [] },
};
/**
 * 本进程的 MSP node_id。写死会让并发实例在对端撞成同一个 peer（连接互相踢掉），
 * 所以默认每个进程随机一个，配置可显式覆盖成稳定 id。
 */
const SELF_ID = resolveNodeId(process.env.MSP_NODE_ID, makeNodeId());
function expandHome(p) {
    if (typeof p !== "string")
        return p;
    if (p === "~")
        return os.homedir();
    if (p.startsWith("~/") || p.startsWith("~\\"))
        return path.join(os.homedir(), p.slice(2));
    return p;
}
function log(ctx, level, message) {
    const logger = ctx?.logger;
    const sink = logger?.[level];
    if (typeof sink === "function")
        sink.call(logger, `dsh-msp: ${message}`);
    else if (level === "error")
        console.error(`dsh-msp: ${message}`);
    else if (level === "warn")
        console.warn(`dsh-msp: ${message}`);
}
/** 节点 id → 工具名前缀片段（规范里是 `[a-z0-9_-]`，但目录里可能有人手写点号）。 */
function sanitizeKey(nodeId) {
    const key = String(nodeId).toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
    return key || "node";
}
function renderValue(value, fallbackName) {
    const renderable = value;
    if (renderable?.structuredContent !== undefined) {
        return JSON.stringify(renderable.structuredContent, null, 2);
    }
    const blocks = Array.isArray(renderable?.content) ? renderable.content : [];
    const parts = blocks.map((b) => (b && typeof b === "object" && typeof b.text === "string"
        ? b.text : JSON.stringify(b)));
    return parts.join("\n") || `(${fallbackName} 无输出)`;
}
export function apply(root, rawConfig = {}) {
    const config = { ...DEFAULT_CONFIG, ...rawConfig };
    /** 配置里的 nodeId 优先；不合法则退回自动生成的那个（保证永远合规且唯一） */
    const selfId = resolveNodeId(config.nodeId, SELF_ID);
    const nodesDir = expandHome(config.nodesDir);
    const prefix = config.toolPrefix;
    const include = new Set(config.includeNodes ?? []);
    const exclude = new Set(config.excludeNodes ?? []);
    const staleSeconds = config.staleAfterMs / 1000;
    const startedAt = Date.now();
    /** 最近的工具调用（给 UI 的"动向"用），只留尾部 */
    const calls = [];
    function record(entry) {
        calls.push(entry);
        if (calls.length > 200)
            calls.splice(0, calls.length - 200);
    }
    const pendingInputs = new Map();
    function trackInput(agent, task) {
        if (!task)
            return;
        const input = taskInputRequest(task);
        if (isInterrupted(task.status.state) && input) {
            pendingInputs.set(task.id, {
                agent,
                taskId: task.id,
                kind: input.kind,
                requestId: input.requestId,
                summary: input.summary ?? "",
                at: Date.now(),
            });
        }
        else {
            pendingInputs.delete(task.id);
        }
    }
    /**
     * host 半端与 UI 之间的唯一接口。UI 通过 /msp/state 读它、/msp/node 改它，
     * 所以这里只暴露数据与一个动作，不让路由直接摸内部结构。
     */
    /** 通知器：tools 注入完成后才拿得到 peer 表，所以用引用占位 */
    const notifierRef = { current: null };
    /** 长任务等待器：同上，peer 表就绪后才建 */
    const longTasksRef = { current: null };
    /** 通知开关：配置文件是种子，用户点过之后以持久化文件为准 */
    const prefsFile = prefsPath();
    const notifyPrefs = loadPrefs(prefsFile, defaultPrefs(config));
    /** 事件钩子在注入块之外，需要一份可打日志的 ctx */
    const hostCtxRef = { current: null };
    /** 会话注册表：信号注入要按 session id 找到目标 Agent（dsh-agent 的 AgentRegistry） */
    const agentsRef = { current: null };
    /**
     * 信号路由配置：profile 配置是种子，面板改过之后以 `~/.dsh/dsh-msp/signals.json` 为准。
     * 模块级 let + 闭包读取，保存后立即生效，不用重启。
     */
    const signalsFile = signalsConfigPath();
    let signalConfig = loadSignalConfig(signalsFile, config.signals ?? { inbound: false, rules: [] });
    /**
     * 信号路由：只负责"该不该投、投给谁、消息长什么样"。
     * 配置每次现读（改了规则不用重启）；真正的注入走 agentsRef。
     */
    const signalRouter = createSignalRouter({
        getConfig: () => signalConfig,
        deliver: (sessionId, message, rule) => {
            const agent = agentsRef.current?.get(sessionId);
            if (!agent)
                return false;
            // 三种投递语义（见 docs/design/signal-injection.md）：
            //   context → inject：静默进收件箱，等下一次交互顺带带上，不烧 token
            //   step    → steer：插到最近的步边界并唤醒
            //   turn    → followup：独占一个新回合
            // 宿主没提供 steer/followup（版本较旧）时退回静默投递，不丢消息。
            try {
                if (rule.deliver === "turn" && typeof agent.followup === "function") {
                    agent.followup(message);
                }
                else if (rule.deliver === "step" && typeof agent.steer === "function") {
                    agent.steer(message);
                }
                else {
                    agent.inject(message);
                }
                return true;
            }
            catch {
                return false;
            }
        },
        warn: (message) => log(hostCtxRef.current ?? null, "warn", message),
    });
    /** 每种事件只在首次命中时把 payload 形状打出来，便于对不准字段时校准 */
    const seenEvents = new Set();
    /**
     * 钩子命中计数 + 最近一次通知结果。
     * 为什么不用日志诊断：日志要开 verbose、要翻文件；把计数放进 /msp/state，
     * 用一行 curl 就能看出"事件到底有没有触发、通知卡在哪一步"。
     */
    const hookStats = { sessionEvent: 0, approval: 0, question: 0, turnStart: 0, turnEnd: 0, lastTurnMs: null };
    /** Type B broker 调试环：/msp/state 里直接看，不依赖日志文件。 */
    const confirmDebug = [];
    function debugConfirm(msg) {
        confirmDebug.push({ at: Date.now(), msg });
        if (confirmDebug.length > 300)
            confirmDebug.splice(0, confirmDebug.length - 300);
    }
    /** 当前工具调用所属 agent（Type B 确认提问用；和 ask_user_question 同一 scope）。 */
    const activeAgentRef = {};
    let lastNotify = null;
    /** 一轮的起止由 tracker 按会话维护（多会话并行也不串） */
    const turnTracker = createTurnTracker({
        onEnd: ({ ms, reason }) => {
            hookStats.turnEnd += 1;
            hookStats.lastTurnMs = ms;
            if (!enabled("turnEnd"))
                return;
            const suffix = reason ? `（${reason}）` : "";
            if (ms === null) {
                // 没等到 turn/start：时长未知也要弹，不能静默吞掉（踩过）
                fire("success", "DSH 这一轮结束了", `时长未知：没收到 turn/start${suffix}`, "turnEnd");
                return;
            }
            if (ms >= config.turnEndMinMs) {
                fire("success", "DSH 任务完成", `这一轮用了 ${Math.round(ms / 1000)} 秒${suffix}`, "turnEnd");
            }
        },
    });
    const api = {
        ready: false,
        /** 工具注册失败的原因：放进 /msp/state，省得去翻宿主日志 */
        registrationErrors: [],
        getState: () => ({ peers: [], calls: [], discovered: [], policy: { include: [], exclude: [] } }),
        setNodeEnabled: () => false,
        setNotify: () => false,
        setSignals: () => ({ ok: false, error: "not-ready" }),
    };
    root.inject(["tools", "userQuestions"], (ctx) => {
        /** peerKey -> { nodeId, key, endpoint, peer, disposers: Map<dshName, dispose> } */
        const peers = new Map();
        /** 元工具单独一张表——它不来自任何清单，混进 peers 会被 diff 误摘（踩过）。 */
        const metaDisposers = new Map();
        let discoveryTimer = null;
        let stopped = false;
        const scanner = new MspPeer({ nodesDir, gatewayId: "__scan__" });
        // Type B broker：轮询各节点挂起的 OneTHU CLI 写确认，用会话内 ask 问人后回传。
        const askedConfirms = new Set();
        /** 同一 operation 的重试（refs 可能变）复用上次决定，避免反复弹 ask。 */
        const confirmDecisions = new Map();
        let confirmPolling = false;
        const confirmTimer = setInterval(async () => {
            if (confirmPolling || stopped)
                return;
            confirmPolling = true;
            try {
                debugConfirm(`poll start peers=${peers.size}`);
                for (const entry of peers.values()) {
                    if (!entry.peer.connected)
                        continue;
                    const list = await entry.a2aClient.confirmList();
                    debugConfirm(`peer ${entry.nodeId} items=${list.items.length}${list.error ? ` err=${list.error}` : ""}`);
                    for (const item of list.items) {
                        const confirmId = String(item.confirmId ?? "");
                        if (!confirmId || askedConfirms.has(confirmId))
                            continue;
                        const summary = String(item.summary ?? "OH 需要你确认一次写操作");
                        const operation = String(item.operation ?? "unknown");
                        const cached = confirmDecisions.get(operation);
                        if (cached && Date.now() - cached.at < 10 * 60_000) {
                            debugConfirm(`auto-answer ${confirmId} op=${operation} approved=${cached.approved}`);
                            await entry.a2aClient.confirm(confirmId, cached.approved);
                            askedConfirms.add(confirmId);
                            continue;
                        }
                        let approved = false;
                        try {
                            debugConfirm(`ask ${confirmId} (agent=${activeAgentRef.current ? "yes" : "no"})`);
                            const answer = await ctx.userQuestions?.ask({
                                questions: [{
                                        id: confirmId,
                                        header: "OneTHU 写操作确认",
                                        question: summary,
                                        options: [{ label: "允许" }, { label: "拒绝" }],
                                    }],
                                agent: activeAgentRef.current,
                            });
                            askedConfirms.add(confirmId);
                            const selected = answer?.answers?.[0]?.selected ?? [];
                            approved = selected.some((choice) => String(choice).includes("允许"));
                            confirmDecisions.set(operation, { approved, at: Date.now() });
                            debugConfirm(`ask ${confirmId} selected=${JSON.stringify(selected)} approved=${approved}`);
                        }
                        catch (err) {
                            debugConfirm(`ask ${confirmId} FAIL ${String(err?.message ?? err)}`);
                            // 提问失败：下轮重试，不能把 confirm 永远拉黑。
                            continue;
                        }
                        const res = await entry.a2aClient.confirm(confirmId, approved);
                        debugConfirm(`confirm ${confirmId} -> approved=${approved} resolved=${res.resolved}${res.error ? ` err=${res.error}` : ""}`);
                    }
                }
            }
            finally {
                confirmPolling = false;
            }
        }, 2500);
        confirmTimer.unref?.();
        // ------------------------------------------------------------------
        // 单个节点的工具同步
        // ------------------------------------------------------------------
        function syncPeerTools(entry, manifest) {
            const wanted = new Map();
            for (const tool of Array.isArray(manifest?.tools) ? manifest.tools : []) {
                const candidate = tool;
                if (!candidate?.name)
                    continue;
                // 节点自己的工具名可能已经带了自己的前缀（如 notchpeninsula_hellomsp_echo），
                // 这里避免拼成 msp_notchpeninsula_notchpeninsula_...
                const local = candidate.name.startsWith(`${entry.key}_`)
                    ? candidate.name : `${entry.key}_${candidate.name}`;
                wanted.set(`${prefix}${local}`, candidate);
            }
            for (const [dshName, dispose] of [...entry.disposers]) {
                if (wanted.has(dshName))
                    continue;
                try {
                    dispose?.();
                }
                catch {
                    /* 已摘除 */
                }
                entry.disposers.delete(dshName);
            }
            for (const [dshName, tool] of wanted) {
                if (entry.disposers.has(dshName))
                    continue;
                entry.toolMeta.set(dshName, {
                    mspName: tool.name,
                    description: tool.description ?? "",
                    params: Object.keys((tool.inputSchema?.properties ?? {})),
                });
                try {
                    entry.disposers.set(dshName, ctx.tools.register({
                        name: dshName,
                        description: tool.description || `${tool.name}（来自 MSP 节点 ${entry.nodeId}）`,
                        parameters: tool.inputSchema ?? { type: "object", properties: {} },
                        output: {
                            schema: OUTPUT_SCHEMA,
                            render: (_args, value) => [{ type: "text", text: renderValue(value, tool.name) }],
                        },
                        execute: async (args) => {
                            const t0 = Date.now();
                            const result = await entry.peer.callTool(tool.name, args ?? {});
                            record({
                                at: Date.now(),
                                nodeId: entry.nodeId,
                                tool: tool.name,
                                dshName,
                                ok: !result.error,
                                error: result.error ?? null,
                                ms: Date.now() - t0,
                            });
                            if (result.error)
                                throw new Error(result.error);
                            const value = {
                                content: result.content.length > 0
                                    ? result.content
                                    : [{ type: "text", text: renderValue(result, tool.name) }],
                            };
                            if (result.structuredContent !== undefined) {
                                value.structuredContent = result.structuredContent;
                            }
                            return value;
                        },
                    }));
                }
                catch (err) {
                    log(ctx, "warn", `注册 ${dshName} 失败: ${err.message}`);
                }
            }
            for (const dshName of [...entry.toolMeta.keys()]) {
                if (!wanted.has(dshName))
                    entry.toolMeta.delete(dshName);
            }
            if (wanted.size > 0) {
                log(ctx, "info", `${entry.nodeId}: 暴露 ${wanted.size} 个工具（${prefix}${entry.key}_*）`);
            }
            syncA2ATools(entry, manifest);
        }
        // ------------------------------------------------------------------
        // A2A：把对端宣告的 msp/a2a 技能投影成 DSH 工具
        //
        // 只读握手时交换的 Agent Card（manifest.patternMetadata["msp/a2a"]），
        // **不发额外往返**；对端没宣告就不暴露任何 A2A 工具——不替它合成名片，
        // 否则模型会看到一堆根本调不通的「技能」。
        // ------------------------------------------------------------------
        function syncA2ATools(entry, manifest) {
            const card = config.a2aEnabled ? cardFromManifest(manifest) : null;
            const wanted = new Map();
            for (const skill of skillsOf(card)) {
                wanted.set(skillToolName(prefix, entry.key, skill.id), skill);
            }
            for (const [dshName, dispose] of [...entry.a2aDisposers]) {
                if (wanted.has(dshName))
                    continue;
                try {
                    dispose?.();
                }
                catch {
                    /* 已摘除 */
                }
                entry.a2aDisposers.delete(dshName);
                entry.a2aMeta.delete(dshName);
            }
            for (const [dshName, skill] of wanted) {
                if (entry.a2aDisposers.has(dshName))
                    continue;
                entry.a2aMeta.set(dshName, {
                    mspName: `a2a:${skill.id}`,
                    description: skill.description ?? "",
                    params: Object.keys((skill.inputSchema?.properties ?? {})),
                    skillId: skill.id,
                });
                try {
                    entry.a2aDisposers.set(dshName, ctx.tools.register({
                        name: dshName,
                        description: `[A2A] ${skill.description || skill.name || skill.id}（节点 ${entry.nodeId}）`,
                        parameters: skillParameters(skill),
                        output: {
                            schema: OUTPUT_SCHEMA,
                            render: (_args, value) => [{ type: "text", text: renderValue(value, dshName) }],
                        },
                        execute: async (args, exec) => {
                            const input = args ?? {};
                            const t0 = Date.now();
                            const result = await entry.a2aClient.send({
                                skillId: skill.id,
                                // 文本参数走 text part；结构化参数同时进 metadata.args（原生便捷通道）
                                text: typeof input.goal === "string"
                                    ? input.goal
                                    : typeof input.text === "string"
                                        ? input.text
                                        : typeof input.prompt === "string"
                                            ? input.prompt
                                            : typeof input.input === "string" ? input.input : undefined,
                                data: Object.keys(input).length > 0 ? input : undefined,
                                args: input,
                                returnImmediately: false,
                            });
                            record({
                                at: Date.now(),
                                nodeId: entry.nodeId,
                                tool: `a2a:${skill.id}`,
                                dshName,
                                ok: !result.error,
                                error: result.error ?? null,
                                ms: Date.now() - t0,
                            });
                            if (result.error)
                                throw new Error(result.error);
                            let task = result.task;
                            const pending = taskToolResult(task).input;
                            // 确认类输入：用会话内 ask_user_question 同一套 UI 问用户，批准后续跑。
                            if (pending?.kind === "confirmation") {
                                const questions = ctx.userQuestions;
                                const agent = exec?.agent;
                                if (questions?.ask) {
                                    try {
                                        const answer = await questions.ask({
                                            questions: [{
                                                    id: "confirm",
                                                    header: "A2A 写操作确认",
                                                    question: pending.summary || `A2A 写操作需要确认：${skill.id}`,
                                                    options: [
                                                        { label: "允许" },
                                                        { label: "拒绝" },
                                                    ],
                                                }],
                                            agent,
                                            signal: exec?.signal,
                                        });
                                        const selected = answer.answers?.[0]?.selected ?? [];
                                        const approved = selected.some((choice) => String(choice).includes("允许"));
                                        const resumed = await entry.a2aClient.send({
                                            taskId: task.id,
                                            data: { requestId: pending.requestId, approved },
                                        });
                                        if (resumed.error)
                                            throw new Error(resumed.error);
                                        task = resumed.task;
                                    }
                                    catch {
                                        // 提问失败就保持 input-required，留给上层/面板处理，不擅自拒绝。
                                    }
                                }
                            }
                            trackInput(entry.nodeId, task);
                            return {
                                content: [{ type: "text", text: taskView(task).text }],
                                structuredContent: taskToolResult(task),
                            };
                        },
                    }));
                }
                catch (err) {
                    log(ctx, "warn", `注册 ${dshName} 失败: ${err.message}`);
                }
            }
            if (wanted.size > 0) {
                log(ctx, "info", `${entry.nodeId}: 暴露 ${wanted.size} 个 A2A 技能（${prefix}${entry.key}_a2a_*）`);
            }
        }
        /** 当前网络里的 A2A agent 摘要（/msp/state 与 msp_status 共用）。 */
        function a2aAgents() {
            return [...peers.values()].map((e) => {
                const summary = agentSummary(e.nodeId, e.key, e.peer.connected, cardFromManifest(e.peer.manifest));
                return {
                    nodeId: summary.nodeId,
                    key: summary.key,
                    connected: summary.connected,
                    skills: summary.skills,
                    streaming: summary.streaming,
                    source: "msp",
                };
            });
        }
        const httpAgents = new Map();
        let httpTimer = null;
        async function refreshHttpAgents() {
            const configured = Array.isArray(config.a2aAgents) ? config.a2aAgents : [];
            const seen = new Set();
            for (const cfg of configured) {
                if (!cfg || typeof cfg.name !== "string" || typeof cfg.url !== "string")
                    continue;
                const key = sanitizeKey(cfg.name);
                seen.add(key);
                let entry = httpAgents.get(key);
                if (!entry) {
                    entry = {
                        client: new HttpA2AClient({ name: cfg.name, url: cfg.url, timeoutMs: config.a2aTimeoutMs }),
                        disposers: new Map(),
                        skills: [],
                        lastError: null,
                    };
                    httpAgents.set(key, entry);
                }
                let card;
                try {
                    card = await entry.client.card(5_000);
                    entry.lastError = null;
                }
                catch (err) {
                    entry.lastError = err.message;
                    if (config.verbose)
                        log(ctx, "warn", `A2A agent ${cfg.name}: ${entry.lastError}`);
                    continue;
                }
                const wanted = new Map();
                for (const skill of skillsOf(card)) {
                    wanted.set(skillToolName(prefix, key, skill.id), skill);
                }
                for (const [dshName, dispose] of [...entry.disposers]) {
                    if (wanted.has(dshName))
                        continue;
                    try {
                        dispose?.();
                    }
                    catch {
                        /* 已摘除 */
                    }
                    entry.disposers.delete(dshName);
                }
                for (const [dshName, skill] of wanted) {
                    if (entry.disposers.has(dshName))
                        continue;
                    try {
                        entry.disposers.set(dshName, ctx.tools.register({
                            name: dshName,
                            description: `[A2A] ${skill.description || skill.name || skill.id}（${cfg.name}）`,
                            parameters: skillParameters(skill),
                            output: {
                                schema: OUTPUT_SCHEMA,
                                render: (_args, value) => [{ type: "text", text: renderValue(value, dshName) }],
                            },
                            execute: async (args) => {
                                const input = args ?? {};
                                const t0 = Date.now();
                                const result = await entry.client.send({
                                    skillId: skill.id,
                                    // 自然语言技能取 text/prompt；结构化技能（campus.call）传整个 args
                                    text: typeof input.goal === "string"
                                        ? input.goal
                                        : typeof input.text === "string"
                                            ? input.text
                                            : typeof input.prompt === "string" ? input.prompt : undefined,
                                    data: Object.keys(input).length > 0 ? input : undefined,
                                    returnImmediately: false,
                                });
                                record({
                                    at: Date.now(),
                                    nodeId: cfg.name,
                                    tool: `a2a:${skill.id}`,
                                    dshName,
                                    ok: !result.error,
                                    error: result.error ?? null,
                                    ms: Date.now() - t0,
                                });
                                if (result.error)
                                    throw new Error(result.error);
                                const task = result.task;
                                return {
                                    content: [{ type: "text", text: taskView(task).text }],
                                    structuredContent: taskToolResult(task),
                                };
                            },
                        }));
                    }
                    catch (err) {
                        log(ctx, "warn", `注册 ${dshName} 失败: ${err.message}`);
                    }
                }
                entry.skills = [...wanted.values()].map((skill) => ({
                    id: skill.id,
                    name: skill.name ?? skill.id,
                    description: skill.description ?? "",
                }));
                if (entry.skills.length > 0) {
                    log(ctx, "info", `A2A agent ${cfg.name}: 暴露 ${entry.skills.length} 个技能`);
                }
            }
            for (const [key, entry] of [...httpAgents]) {
                if (seen.has(key))
                    continue;
                for (const dispose of entry.disposers.values()) {
                    try {
                        dispose?.();
                    }
                    catch {
                        /* 已摘除 */
                    }
                }
                httpAgents.delete(key);
            }
        }
        function httpAgentStates() {
            return [...httpAgents.entries()].map(([key, entry]) => ({
                nodeId: entry.client.name,
                key,
                connected: entry.skills.length > 0,
                skills: entry.skills,
                streaming: false,
                source: "http",
                error: entry.lastError,
            }));
        }
        void refreshHttpAgents();
        httpTimer = setInterval(() => void refreshHttpAgents(), 60_000);
        httpTimer.unref?.();
        // ------------------------------------------------------------------
        // 节点生命周期
        // ------------------------------------------------------------------
        function allocateKey(nodeId) {
            const base = sanitizeKey(nodeId);
            const taken = new Set(peers.keys());
            if (!taken.has(base))
                return base;
            let i = 2;
            while (taken.has(`${base}_${i}`))
                i += 1;
            return `${base}_${i}`;
        }
        function addPeer(decl) {
            const key = allocateKey(decl.nodeId);
            const entry = {
                nodeId: decl.nodeId,
                key,
                endpoint: { host: decl.host, port: decl.port },
                disposers: new Map(),
                toolMeta: new Map(),
                a2aDisposers: new Map(),
                a2aMeta: new Map(),
                // 构造函数回调要闭包引用 entry，所以先占位、紧接着注入真身
                a2aClient: null,
                peer: null,
            };
            entry.peer = new MspPeer({
                nodesDir,
                gatewayId: decl.nodeId,
                endpoint: entry.endpoint,
                nodeId: selfId,
                callTimeoutMs: config.callTimeoutMs,
                retryMs: config.retryMs,
                onManifest: (manifest) => syncPeerTools(entry, manifest),
                // 信号汇入长任务等待器（msp_call_wait 的"主路"）；
                // 同时交给信号路由——是否进对话由 signals 配置决定，默认关。
                onSignal: (sig) => {
                    longTasksRef.current?.feedSignal(sig);
                    signalRouter.feed(sig);
                },
                onState: (state) => {
                    if (state === "connected") {
                        log(ctx, "info", `已连上 ${entry.nodeId}（工具前缀 ${prefix}${key}_）`);
                    }
                    else if (state === "disconnected") {
                        log(ctx, "warn", `${entry.nodeId} 断开，重试中`);
                    }
                },
                onError: (err) => {
                    if (config.verbose)
                        log(ctx, "info", `${entry.nodeId}: ${err.message}`);
                },
            });
            entry.a2aClient = new A2AClient(entry.peer, { timeoutMs: config.a2aTimeoutMs });
            peers.set(key, entry);
            entry.peer.start();
            return entry;
        }
        function dropPeer(key, reason) {
            const entry = peers.get(key);
            if (!entry)
                return;
            peers.delete(key);
            try {
                entry.peer.stop();
            }
            catch {
                /* 已停 */
            }
            const count = entry.disposers.size + entry.a2aDisposers.size;
            for (const dispose of entry.disposers.values()) {
                try {
                    dispose?.();
                }
                catch {
                    /* 已摘除 */
                }
            }
            for (const dispose of entry.a2aDisposers.values()) {
                try {
                    dispose?.();
                }
                catch {
                    /* 已摘除 */
                }
            }
            entry.disposers.clear();
            entry.toolMeta.clear();
            entry.a2aDisposers.clear();
            entry.a2aMeta.clear();
            if (count > 0 || config.verbose) {
                log(ctx, "info", `移除 ${entry.nodeId}（${reason}），摘掉 ${count} 个工具`);
            }
        }
        // ------------------------------------------------------------------
        // 发现循环
        // ------------------------------------------------------------------
        function scan() {
            if (stopped)
                return;
            const declarations = scanner.listDeclarations();
            const fresh = declarations.filter((d) => {
                if (d.nodeId === selfId)
                    return false;
                if (d.ageSeconds === null || d.ageSeconds > staleSeconds)
                    return false;
                if (include.size > 0)
                    return include.has(d.nodeId);
                return !exclude.has(d.nodeId);
            });
            const wanted = new Map(fresh.map((d) => [d.nodeId, d]));
            for (const [key, entry] of [...peers]) {
                const decl = wanted.get(entry.nodeId);
                if (!decl) {
                    dropPeer(key, "租约过期或已下线");
                    continue;
                }
                // 节点重启（尤其端口自动分配）会换端点：同一个 node_id 必须按新端点重建，
                // 否则会一直拨旧端口、表现为永久“未连接”。
                if (decl.host !== entry.endpoint.host || decl.port !== entry.endpoint.port) {
                    dropPeer(key, "端点变更");
                }
            }
            const known = new Set([...peers.values()].map((e) => e.nodeId));
            for (const [nodeId, decl] of wanted) {
                if (known.has(nodeId))
                    continue;
                if (peers.size >= config.maxPeers) {
                    if (config.verbose)
                        log(ctx, "warn", `已达 maxPeers=${config.maxPeers}，跳过 ${nodeId}`);
                    continue;
                }
                addPeer(decl);
            }
        }
        // 拓扑：MSP 没有 gossip，一个节点只看得见自己的边。所以：
        //   observed —— 我们自己连上的；
        //   reported —— 对端自报（它有 ping/status 这类工具回了 peers 列表）；
        //   inferred —— 同目录且都连上我们，推测它们也互连。
        // 探测要节流：每次 /msp/state 都问一遍会变成 DDoS 自己人。
        const topologyHints = new Map();
        let lastProbeAt = 0;
        async function probeTopology() {
            const now = Date.now();
            if (now - lastProbeAt < (config.topologyProbeMs ?? 30_000))
                return;
            lastProbeAt = now;
            for (const entry of peers.values()) {
                if (!entry.peer.connected)
                    continue;
                const tool = pickProbeTool(entry.peer.tools ?? []);
                if (!tool)
                    continue;
                try {
                    const result = await entry.peer.callTool(tool, {});
                    if (result?.error)
                        continue;
                    const list = extractPeerList(result.structuredContent);
                    if (list)
                        topologyHints.set(entry.nodeId, list);
                }
                catch {
                    /* 探测失败不影响主流程 */
                }
            }
        }
        api.getGraph = () => {
            void probeTopology(); // 后台刷新，本次用现有数据
            return buildGraph({
                selfId,
                peers: [...peers.values()].map((e) => ({
                    nodeId: e.nodeId,
                    connected: e.peer.connected,
                    endpoint: e.endpoint,
                    tools: [...e.toolMeta.entries()].map(([dshName, meta]) => ({ dshName, ...meta })),
                    agent: e.a2aMeta.size > 0,
                    a2aSkills: [...e.a2aMeta.values()].map((meta) => meta.skillId),
                })),
                discovered: scanner.listDeclarations(),
                hints: topologyHints,
            });
        };
        // UI 的数据面：读状态 + 改权限（改完立刻重新 scan，等价于马上连/断）
        api.getState = () => ({
            selfId,
            graph: api.getGraph(),
            a2a: { agents: [...a2aAgents(), ...httpAgentStates()] },
            pendingInputs: [...pendingInputs.values()],
            notify: { ...notifyPrefs },
            notifyIcon: notifierRef.current?.iconInfo?.() ?? null,
            hooks: { ...hookStats },
            longTasks: longTasksRef.current
                ? { ...longTasksRef.current.stats(), completions: longTasksRef.current.completions.slice(-10) }
                : null,
            registrationErrors: api.registrationErrors.slice(-10),
            lastNotify,
            nodesDir,
            startedAt,
            policy: { include: [...include], exclude: [...exclude], maxPeers: config.maxPeers },
            peers: [...peers.values()].map((e) => ({
                nodeId: e.nodeId,
                key: e.key,
                connected: e.peer.connected,
                endpoint: e.endpoint,
                tools: [...e.toolMeta.entries()].map(([dshName, meta]) => ({ dshName, ...meta })),
                agent: e.a2aMeta.size > 0,
                a2aSkills: [...e.a2aMeta.values()].map((meta) => meta.skillId),
            })),
            confirmDebug: confirmDebug.slice(-100),
            calls: calls.slice(-40),
            discovered: scanner.listDeclarations(),
            signals: signalRouter.stats(),
            signalConfig: { inbound: signalConfig.inbound, rules: signalConfig.rules.map((rule) => ({ ...rule })) },
            observedSignals: signalRouter.observed(),
            sessions: (agentsRef.current?.list() ?? [])
                .map((agent) => agent.id)
                .filter((id) => typeof id === "string"),
        });
        api.answerA2A = async (body) => {
            const agent = String(body.agent ?? "");
            const taskId = String(body.taskId ?? "");
            const requestId = String(body.requestId ?? "");
            if (!agent || !taskId || !requestId)
                throw new Error("需要 {agent, taskId, requestId}");
            let entry;
            for (const candidate of peers.values()) {
                if (candidate.nodeId === agent || candidate.key === agent) {
                    entry = candidate;
                    break;
                }
            }
            if (!entry)
                throw new Error(`未知 agent: ${agent}`);
            const data = { requestId };
            if (typeof body.kind === "string")
                data.kind = body.kind;
            if (typeof body.approved === "boolean")
                data.approved = body.approved;
            if (typeof body.answer === "string")
                data.answer = body.answer;
            const result = await entry.a2aClient.send({ taskId, data });
            if (result.error)
                throw new Error(result.error);
            const task = result.task;
            trackInput(entry.nodeId, task);
            return taskToolResult(task);
        };
        api.setSignals = (input) => {
            const next = normalizeSignalConfig(input, signalConfig);
            const compiled = compileRules(next.rules);
            if (compiled.rejected.length > 0) {
                return { ok: false, error: "invalid-rules", rejected: compiled.rejected };
            }
            const cleaned = { inbound: next.inbound, rules: compiled.rules.map((rule) => ({
                    match: rule.match,
                    session: rule.session,
                    deliver: rule.deliver,
                    throttleMs: rule.throttleMs,
                    maxBytes: rule.maxBytes,
                })) };
            if (!saveSignalConfig(signalsFile, cleaned)) {
                return { ok: false, error: `保存失败：${signalsFile}` };
            }
            signalConfig = cleaned;
            log(hostCtxRef.current ?? null, "info", `信号路由已更新：${cleaned.inbound ? "开" : "关"}，${cleaned.rules.length} 条规则`);
            return { ok: true };
        };
        api.setNotify = (key, enabled) => {
            if (!NOTIFY_KEYS.includes(key))
                return false;
            notifyPrefs[key] = Boolean(enabled);
            savePrefs(prefsFile, notifyPrefs);
            log(ctx, "info", `通知开关 ${key} = ${enabled ? "开" : "关"}`);
            return true;
        };
        api.setNodeEnabled = (nodeId, enabled) => {
            if (enabled) {
                exclude.delete(nodeId);
                if (include.size > 0)
                    include.add(nodeId);
            }
            else {
                exclude.add(nodeId);
                include.delete(nodeId);
            }
            scan();
            return true;
        };
        notifierRef.current = createNotifier({
            getPeers: () => [...peers.values()].map((e) => ({
                nodeId: e.nodeId,
                connected: e.peer.connected,
                toolMeta: e.toolMeta,
                peer: e.peer,
            })),
            config: {
                notifyNode: config.notifyNode,
                minIntervalMs: config.notifyMinIntervalMs,
                // 默认用 lib/icon.js 里的内联 base64（零 I/O）；
                // notifyIconPath 才去读文件，notifyIcon:false 完全不带图标
                useIcon: config.notifyIcon !== false,
                iconPath: config.notifyIconPath ?? null,
            },
            onError: (err) => { if (config.verbose)
                log(ctx, "info", err.message); },
        });
        // ------------------------------------------------------------------
        // 长任务：msp_call_wait（信号主路 + 轮询兜底 + 超时转后台）
        // ------------------------------------------------------------------
        const findPeer = (nodeId) => {
            for (const e of peers.values()) {
                if (e.nodeId === nodeId || e.key === nodeId)
                    return { peer: e.peer, tools: e.peer.tools };
            }
            return null;
        };
        const longTasks = createLongTasks({
            prefix,
            config: {
                waitMs: config.callWaitMs,
                pollMs: config.callWaitPollMs,
                backgroundTtlMs: config.backgroundTtlMs,
                backgroundPollMs: config.backgroundPollMs,
            },
            bindings: loadBindings(bindingsPath()),
            onPersist: (map) => saveBindings(bindingsPath(), map),
        });
        longTasksRef.current = longTasks;
        for (const def of longTasks.toolDefinitions({
            getPeer: findPeer,
            onPending: (completion) => {
                // 后台完成时复用通知通道（受 notifyOnTurnEnd 之外的开关约束，节流已有）
                fire("success", `${completion.node} 任务完成`, `${completion.tool} ${completion.taskId}（${completion.verdict === "done" ? "成功" : "失败"}）`, "longTask");
            },
        })) {
            try {
                metaDisposers.set(def.name, ctx.tools.register(def));
            }
            catch (err) {
                log(ctx, "warn", `注册 ${def.name} 失败: ${err.message}`);
                api.registrationErrors.push({ tool: def.name, error: err.message });
            }
        }
        api.ready = true;
        // ------------------------------------------------------------------
        // 元工具：永远可用，用来解释「为什么没有某个工具」
        // ------------------------------------------------------------------
        const STATUS_NAME = `${prefix}status`;
        try {
            metaDisposers.set(STATUS_NAME, ctx.tools.register({
                name: STATUS_NAME,
                description: "查看 MSP 网络：每个节点的连接状态与已暴露的工具，以及发现目录里的全部节点。",
                parameters: { type: "object", properties: {} },
                output: {
                    schema: OUTPUT_SCHEMA,
                    render: (_args, value) => [{ type: "text", text: renderValue(value, STATUS_NAME) }],
                },
                execute: async () => {
                    const value = {
                        nodesDir,
                        peers: [...peers.values()].map((e) => ({
                            nodeId: e.nodeId,
                            key: e.key,
                            connected: e.peer.connected,
                            endpoint: e.endpoint,
                            tools: [...e.disposers.keys()],
                            agent: e.a2aMeta.size > 0,
                            a2aSkills: [...e.a2aMeta.values()].map((meta) => meta.skillId),
                        })),
                        a2a: [...a2aAgents(), ...httpAgentStates()],
                        discovered: scanner.listDeclarations(),
                    };
                    return {
                        content: [{ type: "text", text: renderValue({ structuredContent: value }, STATUS_NAME) }],
                        structuredContent: value,
                    };
                },
            }));
        }
        catch (err) {
            log(ctx, "warn", `注册 ${STATUS_NAME} 失败: ${err.message}`);
        }
        // ------------------------------------------------------------------
        // A2A 控制面：技能工具之外的 msp_a2a
        //
        // 技能工具只覆盖「一次 send 就完事」的路径；中断恢复（input-required）、
        // 查任务、取消、取名片都需要一个按 taskId 操作的控制面。
        // ------------------------------------------------------------------
        const A2A_NAME = `${prefix}a2a`;
        const findAgentEntry = (name) => {
            for (const entry of peers.values()) {
                if (entry.nodeId === name || entry.key === name)
                    return entry;
            }
            return null;
        };
        const a2aToolValue = (action, task) => {
            const view = taskView(task);
            const structured = taskToolResult(task);
            const hint = structured.interrupted
                ? `\n\n任务在等输入：用 ${A2A_NAME} {action:"send", agent, taskId, text} 继续。`
                : "";
            return {
                content: [{ type: "text", text: view.text + hint }],
                structuredContent: structured,
            };
        };
        try {
            metaDisposers.set(A2A_NAME, ctx.tools.register({
                name: A2A_NAME,
                description: "A2A 控制面：列出可用的 agent 与技能、取名片、发任务、查任务、取消任务。"
                    + "任务进入 input-required 后，带 taskId 再发一条消息即可继续。",
                parameters: {
                    type: "object",
                    properties: {
                        action: { type: "string", enum: ["list", "card", "send", "answer", "get", "cancel"] },
                        agent: { type: "string", description: "节点 id 或工具前缀 key" },
                        skill: { type: "string", description: "技能 id（action=send）" },
                        text: { type: "string", description: "给技能的自然语言输入" },
                        taskId: { type: "string" },
                        contextId: { type: "string" },
                        args: { type: "object", description: "结构化参数，与技能的 inputSchema 对齐" },
                        requestId: { type: "string", description: "input-required 的 requestId（action=answer）" },
                        kind: { type: "string", description: "confirmation / clarification / …（action=answer）" },
                        approved: { type: "boolean", description: "确认类回答：批准/拒绝" },
                        answer: { type: "string", description: "追问类回答：自由文本" },
                        wait: { type: "boolean", description: "是否阻塞到终态；默认 true" },
                    },
                    required: ["action"],
                },
                output: {
                    schema: OUTPUT_SCHEMA,
                    render: (_args, value) => [{ type: "text", text: renderValue(value, A2A_NAME) }],
                },
                execute: async (raw) => {
                    const input = raw ?? {};
                    const action = String(input.action ?? "");
                    if (action === "list") {
                        const native = [...peers.values()].map((entry) => agentSummary(entry.nodeId, entry.key, entry.peer.connected, cardFromManifest(entry.peer.manifest)));
                        const external = httpAgentStates().map((agent) => ({ ...agent, card: null }));
                        const agents = [...native, ...external];
                        return {
                            content: [{ type: "text", text: JSON.stringify(agents, null, 2) }],
                            structuredContent: { action, agents },
                        };
                    }
                    const agent = String(input.agent ?? "");
                    if (!agent)
                        throw new Error(`需要 agent：先用 ${A2A_NAME} {action:"list"} 看可用 agent`);
                    const entry = findAgentEntry(agent);
                    if (!entry)
                        throw new Error(`未知 agent: ${agent}`);
                    if (!entry.peer.connected)
                        throw new Error(`agent ${entry.nodeId} 未连接`);
                    if (action === "card") {
                        const result = await entry.a2aClient.card();
                        const card = result.card ?? cardFromManifest(entry.peer.manifest);
                        if (!card)
                            throw new Error(result.error ?? "对端没有宣告 msp/a2a 名片");
                        return {
                            content: [{ type: "text", text: JSON.stringify(card, null, 2) }],
                            structuredContent: { action, agent: entry.nodeId, card },
                        };
                    }
                    if (action === "answer") {
                        const taskId = typeof input.taskId === "string" ? input.taskId : "";
                        if (!taskId)
                            throw new Error(`需要 taskId：先用 ${A2A_NAME} {action:"list"} 或上一条任务结果`);
                        const requestId = typeof input.requestId === "string" ? input.requestId : "";
                        if (!requestId)
                            throw new Error("需要 requestId（来自 input-required 的 metadata）");
                        const payload = { requestId };
                        if (typeof input.kind === "string")
                            payload.kind = input.kind;
                        if (typeof input.approved === "boolean")
                            payload.approved = input.approved;
                        if (typeof input.answer === "string")
                            payload.answer = input.answer;
                        const result = await entry.a2aClient.send({
                            taskId,
                            data: payload,
                            returnImmediately: input.wait === false,
                        });
                        if (result.error)
                            throw new Error(result.error);
                        const task = result.task;
                        trackInput(entry.nodeId, task);
                        return a2aToolValue(action, task);
                    }
                    if (action === "send") {
                        const taskId = typeof input.taskId === "string" ? input.taskId : undefined;
                        const skill = String(input.skill ?? "");
                        // 带 taskId = 恢复既有任务，技能由任务自己记着；不带才必须指定技能。
                        if (!skill && !taskId)
                            throw new Error("需要 skill（可用技能见 msp_a2a {action:\"list\"}）");
                        const result = await entry.a2aClient.send({
                            skillId: skill || undefined,
                            text: typeof input.text === "string" ? input.text : undefined,
                            args: input.args && typeof input.args === "object"
                                ? input.args : undefined,
                            taskId,
                            contextId: typeof input.contextId === "string" ? input.contextId : undefined,
                            returnImmediately: input.wait === false,
                        });
                        if (result.error)
                            throw new Error(result.error);
                        const task = result.task;
                        trackInput(entry.nodeId, task);
                        return a2aToolValue(action, task);
                    }
                    if (action === "get" || action === "cancel") {
                        const taskId = String(input.taskId ?? "");
                        if (!taskId)
                            throw new Error("需要 taskId");
                        const result = action === "get"
                            ? await entry.a2aClient.getTask(taskId)
                            : await entry.a2aClient.cancelTask(taskId);
                        if (result.error)
                            throw new Error(result.error);
                        const task = result.task;
                        trackInput(entry.nodeId, task);
                        return a2aToolValue(action, task);
                    }
                    throw new Error(`未知 action: ${action}`);
                },
            }));
        }
        catch (err) {
            log(ctx, "warn", `注册 ${A2A_NAME} 失败: ${err.message}`);
            api.registrationErrors.push({ tool: A2A_NAME, error: err.message });
        }
        scan();
        discoveryTimer = setInterval(scan, config.discoveryMs);
        discoveryTimer.unref?.();
        ctx.effect(() => () => {
            stopped = true;
            if (discoveryTimer)
                clearInterval(discoveryTimer);
            if (httpTimer) {
                clearInterval(httpTimer);
                httpTimer = null;
            }
            for (const entry of httpAgents.values()) {
                for (const dispose of entry.disposers.values()) {
                    try {
                        dispose?.();
                    }
                    catch {
                        /* 已摘除 */
                    }
                }
            }
            httpAgents.clear();
            for (const key of [...peers.keys()])
                dropPeer(key, "插件卸载");
            for (const dispose of metaDisposers.values()) {
                try {
                    dispose?.();
                }
                catch {
                    /* 已摘除 */
                }
            }
            metaDisposers.clear();
        }, "dsh-msp: 多节点发现与工具");
    });
    // 信号注入需要 agents 服务：拿到注册表后，路由才有办法按 session id 找到 Agent。
    root.inject(["agents"], (ctx) => {
        agentsRef.current = ctx.agents;
        ctx.effect(() => () => {
            agentsRef.current = null;
        }, "dsh-msp: 信号注入");
        const count = signalConfig.rules?.length ?? 0;
        log(ctx, "info", signalConfig.inbound
            ? `信号注入已开启（规则 ${count} 条）`
            : `信号注入未开启（规则 ${count} 条，inbound=false）`);
    });
    // UI 的数据通路。和 tools 分开注入：tools 不可用时页面仍能显示"为什么没工具"。
    root.inject(["webServer"], (ctx) => {
        hostCtxRef.current = ctx;
        const routes = makeRoutes(api);
        for (const route of routes) {
            try {
                ctx.webServer.register(route);
            }
            catch (err) {
                log(ctx, "warn", `注册路由 ${route.path} 失败: ${err.message}`);
            }
        }
        log(ctx, "info", `已注册 UI 路由: ${routes.map((r) => r.path).join(", ")}`);
    });
    // -------------------------------------------------------------------
    // 通知钩子：三个"需要你"的瞬间
    // -------------------------------------------------------------------
    function enabled(key) {
        return notifyPrefs[key] === true;
    }
    function fire(kind, title, body, source) {
        const notifier = notifierRef.current;
        if (!notifier) {
            lastNotify = { at: Date.now(), kind, title, source, sent: false, reason: "notifier-not-ready" };
            return;
        }
        void notifier.fire(kind, title, body).then((result) => {
            lastNotify = { at: Date.now(), kind, title, source, ...result };
        });
    }
    /** 首次命中某事件时打一行诊断（verbose 才有），用来校准 payload 字段。 */
    function diagnose(event, payload) {
        if (!config.verbose || seenEvents.has(event))
            return;
        seenEvents.add(event);
        let shape = "";
        try {
            shape = JSON.stringify(payload ?? null).slice(0, 300);
        }
        catch {
            shape = "(不可序列化)";
        }
        log(hostCtxRef.current ?? { logger: console }, "info", `事件 ${event} 首次命中: ${shape}`);
    }
    try {
        // ① 需要确认：审批被挂起
        if (config.notifyOnApproval) {
            root.on("approval/asked", (payload) => {
                hookStats.approval += 1;
                if (!enabled("approval"))
                    return;
                diagnose("approval/asked", payload);
                fire("warning", "DSH 需要你确认", extractText(payload) || "有个操作在等你批准", "approval");
            }, { global: true });
        }
        // ② 需要回答：模型调 ask_user_question（这是中间件，必须放行 next()）
        if (config.notifyOnQuestion) {
            root.on("tools/pre-execute", (exec, next) => {
                try {
                    activeAgentRef.current = exec?.agent;
                    const name = String(exec?.name ?? exec?.tool ?? "");
                    if (name === "ask_user_question") {
                        hookStats.question += 1;
                        if (!enabled("question"))
                            return next();
                        diagnose("tools/pre-execute:ask_user_question", exec);
                        fire("info", "DSH 有个问题等你回答", extractText(exec?.args ?? exec) || "点开对话看问题", "question");
                    }
                }
                catch {
                    /* 通知失败绝不影响工具执行 */
                }
                return next();
            }, { global: true });
        }
        // ③ 任务完成：只在"跑了够久"的一轮结束时提醒，避免刷屏
        if (config.notifyOnTurnEnd) {
            // turn/start、turn/end 是**会话事件的 type**，总线事件叫 session/event，
            // 且必须 { global: true } 才收得到别的作用域发的事件（踩过）。
            root.on("session/event", (session, event) => {
                hookStats.sessionEvent += 1;
                if (event?.type === "turn/start")
                    hookStats.turnStart += 1;
                diagnose("session/event", { type: event?.type, seq: event?.seq });
                turnTracker.accept(session, event);
            }, { global: true });
        }
    }
    catch (err) {
        log({ logger: console }, "warn", `注册通知钩子失败: ${err.message}`);
    }
}
