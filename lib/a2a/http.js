/**
 * 外部 A2A agent（标准 HTTP JSON-RPC 绑定）的客户端。
 *
 * 与 `msp/a2a`（MSP 原生信号）不同：这里的对端不是 MSP 节点，而是独立的
 * A2A server（例如 OneTHU A2A 插件）。插件把它的技能注册成
 * `msp_<agent>_a2a_<skill>` 工具，调用走标准 A2A。
 */
import { normalizeState } from "./protocol.js";
let rpcSeq = 0;
export class HttpA2AClient {
    name;
    baseUrl;
    timeoutMs;
    constructor(options) {
        this.name = options.name;
        this.baseUrl = options.url.endsWith("/") ? options.url : `${options.url}/`;
        this.timeoutMs = options.timeoutMs ?? 180_000;
    }
    async card(timeoutMs = 10_000) {
        const res = await fetch(new URL(".well-known/agent-card.json", this.baseUrl), {
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok)
            throw new Error(`取名片失败: HTTP ${res.status}`);
        return await res.json();
    }
    /** SendMessage（阻塞到终态；对端不支持阻塞时自行用 returnImmediately + get 轮询）。 */
    async send(input) {
        const parts = [];
        if (typeof input.text === "string")
            parts.push({ text: input.text });
        if (input.data !== undefined)
            parts.push({ data: input.data });
        try {
            const result = await this.rpc("SendMessage", {
                message: {
                    messageId: `dsh-${Date.now().toString(36)}-${rpcSeq++}`,
                    role: "ROLE_USER",
                    parts,
                    metadata: { skillId: input.skillId },
                },
                configuration: { returnImmediately: Boolean(input.returnImmediately) },
            }, input.timeoutMs);
            const task = result.task;
            if (!task)
                return { error: "SendMessage 应答缺少 task" };
            return { task: normalizeTask(task) };
        }
        catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
        }
    }
    async get(taskId) {
        try {
            const result = await this.rpc("GetTask", { id: taskId });
            return { task: normalizeTask(result.task) };
        }
        catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
        }
    }
    async cancel(taskId) {
        try {
            const result = await this.rpc("CancelTask", { id: taskId });
            return { task: normalizeTask(result.task) };
        }
        catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
        }
    }
    async rpc(method, params, timeoutMs) {
        const res = await fetch(this.baseUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: `dsh-${rpcSeq++}`, method, params }),
            signal: AbortSignal.timeout(timeoutMs ?? this.timeoutMs),
        });
        if (!res.ok)
            throw new Error(`A2A ${method} HTTP ${res.status}`);
        const body = await res.json();
        if (body.error)
            throw new Error(body.error.message ?? `A2A ${method} 失败`);
        return body.result;
    }
}
function normalizeTask(task) {
    if (!task || typeof task !== "object")
        return task;
    return {
        ...task,
        status: { ...task.status, state: normalizeState(task.status?.state) },
    };
}
