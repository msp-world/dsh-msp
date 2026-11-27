/**
 * A2A 客户端：只做「把操作翻译成 `a2a_*` 信号 + 把应答翻译回 Task」。
 *
 * 为什么只依赖一个 4 行的 transport 接口：真正干活的是 `MspPeer.requestSignal`，
 * 但单测不需要网络。测试里塞一个记录调用、按脚本回包的假 transport 就够了。
 *
 * 错误即值：网络错误、超时、远端 A2A 错误一律折叠成 `{ error: "..." }`，不抛。
 * 与插件里 `callTool` 的口径一致——让工具层决定「失败怎么呈现给模型」。
 */
import { A2A_PATTERN, buildSendPayload, errorOf, parseTask, } from "./protocol.js";
function messageOf(err) {
    return err instanceof Error ? err.message : String(err);
}
export class A2AClient {
    transport;
    options;
    constructor(transport, options = {}) {
        this.transport = transport;
        this.options = options;
    }
    get timeoutMs() {
        return this.options.timeoutMs ?? 120_000;
    }
    request(type, payload, expect) {
        try {
            return this.transport.requestSignal(type, payload, {
                expect,
                timeoutMs: this.timeoutMs,
                pattern: A2A_PATTERN,
            });
        }
        catch (err) {
            return Promise.resolve({ error: { message: messageOf(err) } });
        }
    }
    /** SendMessage。默认阻塞到终态/中断态（与服务端 `returnImmediately=false` 对齐）。 */
    async send(input) {
        const payload = await this.request("a2a_send", buildSendPayload(input), ["a2a_send_result"]);
        const error = errorOf(payload);
        if (error)
            return { error: error.message };
        try {
            return { task: parseTask(payload) };
        }
        catch (err) {
            return { error: messageOf(err) };
        }
    }
    /** GetTask。 */
    async getTask(taskId) {
        const payload = await this.request("a2a_get", { taskId }, ["a2a_get_result"]);
        const error = errorOf(payload);
        if (error)
            return { error: error.message };
        try {
            return { task: parseTask(payload) };
        }
        catch (err) {
            return { error: messageOf(err) };
        }
    }
    /** ListTasks（游标分页）。 */
    async listTasks(input = {}) {
        const payload = await this.request("a2a_list", {
            contextId: input.contextId ?? null,
            state: input.state ?? null,
            pageSize: input.pageSize ?? 50,
            cursor: input.cursor ?? null,
        }, ["a2a_list_result"]);
        const error = errorOf(payload);
        if (error)
            return { tasks: [], nextCursor: null, error: error.message };
        const rawTasks = Array.isArray(payload.tasks) ? payload.tasks : [];
        const tasks = [];
        for (const raw of rawTasks) {
            try {
                // 服务端给的是完整 Task；parseTask 只从 {task} 里取，这里包一层复用容错。
                tasks.push(parseTask({ task: raw }));
            }
            catch {
                /* 单条坏记录不拖垮整页 */
            }
        }
        return {
            tasks,
            nextCursor: typeof payload.nextCursor === "string" ? payload.nextCursor : null,
            totalSize: typeof payload.totalSize === "number" ? payload.totalSize : undefined,
        };
    }
    /** CancelTask（协作式）。 */
    async cancelTask(taskId) {
        const payload = await this.request("a2a_cancel", { taskId }, ["a2a_cancel_result"]);
        const error = errorOf(payload);
        if (error)
            return { error: error.message };
        try {
            return { task: parseTask(payload) };
        }
        catch (err) {
            return { error: messageOf(err) };
        }
    }
    /** 取对端的扩展名片（原生实现里公开版与扩展版相同）。 */
    async card() {
        const payload = await this.request("a2a_card_get", {}, ["a2a_card_result"]);
        const error = errorOf(payload);
        if (error)
            return { error: error.message };
        const card = payload.card;
        if (!card || typeof card !== "object")
            return { error: "应答缺少 card" };
        return { card: card };
    }
    /** 列出对端挂起的写操作确认（Type B broker）。 */
    async confirmList() {
        const payload = await this.request("a2a_confirm_list", {}, ["a2a_confirm_list_result"]);
        const error = errorOf(payload);
        if (error)
            return { items: [], error: error.message };
        return { items: Array.isArray(payload.items) ? payload.items : [] };
    }
    /** 回答一条挂起的写操作确认。 */
    async confirm(confirmId, approved) {
        const payload = await this.request("a2a_confirm", { confirmId, approved }, ["a2a_confirm_result"]);
        const error = errorOf(payload);
        if (error)
            return { resolved: false, error: error.message };
        return { resolved: payload.resolved === true };
    }
}
