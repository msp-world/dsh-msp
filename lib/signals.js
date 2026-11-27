/**
 * 信号路由：把 MSP 广播信号变成会话里的一条上下文消息。
 *
 * 首版（阶段 1）只做一件最小的事：命中规则的信号，组装成一条
 * `user/message`，来源标成 `plugin: dsh-msp` + `form: "notice"`，
 * 由宿主 `agent.inject()` 推进目标会话。它在时间线上渲染成一行「上下文」，
 * 不是用户输入的气泡。
 *
 * 设计取舍：
 *   - **只 inject，不唤醒**：`inject` 排到下一个 step 边界，不额外开回合，
 *     所以高频遥测不会烧 token。唤醒型投递（`step` / `turn`）留到后续阶段。
 *   - **不在本层碰 DSH**：路由只负责"该不该投、投给谁、消息长什么样"，
 *     真正的注入由宿主侧的 `Agent.inject` 完成，便于单测。
 *   - **失败不抛**：信号是旁路，任何一条坏规则或坏 payload 都不能影响
 *     已有工具注册与长任务等待。
 */
import { randomUUID } from "node:crypto";
/** 单条规则的缺省值。 */
const RULE_DEFAULTS = {
    deliver: "context",
    throttleMs: 2_000,
    maxBytes: 4_096,
};
/** 摘要文本的长度上限（与 maxBytes 独立：文本是给模型看的）。 */
const MAX_TEXT_CHARS = 2_000;
/**
 * 编译配置里的规则表：丢掉不合法项并给出原因，不让一处笔误拖垮整张表。
 * @param rules - 原始规则数组（可能来自 YAML 或面板，类型不可信）
 * @returns 可用规则与丢弃原因
 */
export function compileRules(rules) {
    const rejected = [];
    const out = [];
    if (rules === undefined || rules === null)
        return { rules: out, rejected };
    if (!Array.isArray(rules)) {
        rejected.push("rules 不是数组");
        return { rules: out, rejected };
    }
    rules.forEach((raw, index) => {
        if (!raw || typeof raw !== "object") {
            rejected.push(`#${index} 不是对象`);
            return;
        }
        const rule = raw;
        if (typeof rule.match !== "string" || !rule.match.trim()) {
            rejected.push(`#${index} 缺 match`);
            return;
        }
        if (typeof rule.session !== "string" || !rule.session.trim()) {
            rejected.push(`#${index} 缺 session`);
            return;
        }
        const deliver = rule.deliver ?? RULE_DEFAULTS.deliver;
        if (deliver !== "context" && deliver !== "step" && deliver !== "turn") {
            rejected.push(`#${index} deliver 非法：${String(deliver)}`);
            return;
        }
        out.push({
            match: rule.match.trim(),
            session: rule.session.trim(),
            deliver,
            throttleMs: positiveInt(rule.throttleMs, RULE_DEFAULTS.throttleMs),
            maxBytes: positiveInt(rule.maxBytes, RULE_DEFAULTS.maxBytes),
        });
    });
    return { rules: out, rejected };
}
function positiveInt(value, fallback) {
    return typeof value === "number" && Number.isFinite(value) && value > 0
        ? Math.trunc(value)
        : fallback;
}
/**
 * 信号路径的通配匹配：`*` 恰好一段，`**` 零或多段。
 *
 * 与 `msp-py` / `msp-ts` 的模式匹配同一语义（按 `.` 切段），
 * 所以配置里写的 `sensor.soil.**` 与 MSP 订阅侧理解一致。
 * @param pattern - 配置里的通配模式
 * @param path - 实际信号路径
 */
export function matchSignalPath(pattern, path) {
    if (!pattern || !path)
        return false;
    if (pattern === path)
        return true;
    const patternParts = pattern.split(".");
    const pathParts = path.split(".");
    const matches = (pi, si) => {
        if (pi === patternParts.length)
            return si === pathParts.length;
        const part = patternParts[pi];
        if (part === "**") {
            // ** 吞掉零到多段
            for (let skip = 0; si + skip <= pathParts.length; skip += 1) {
                if (matches(pi + 1, si + skip))
                    return true;
            }
            return false;
        }
        if (si >= pathParts.length)
            return false;
        if (part === "*" || part === pathParts[si])
            return matches(pi + 1, si + 1);
        return false;
    };
    return matches(0, 0);
}
/** 把 payload 压成一行可读的 `k=v` 串；类型不对就当空对象。 */
export function summarizePayload(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
        return "";
    const parts = [];
    for (const [key, value] of Object.entries(payload)) {
        if (parts.length >= 8)
            break;
        parts.push(`${key}=${compactValue(value)}`);
    }
    return parts.join(", ");
}
function compactValue(value) {
    if (value === null || value === undefined)
        return String(value);
    if (typeof value === "string")
        return value.length > 60 ? `${value.slice(0, 59)}…` : value;
    if (typeof value === "number" || typeof value === "boolean")
        return String(value);
    if (Array.isArray(value))
        return `[…]×${value.length}`;
    if (typeof value === "object")
        return "{…}";
    return String(value);
}
/** 模型可见的文本：固定前缀 + 来源 + 路径 + payload 摘要。 */
export function formatSignalText(notice) {
    const head = "【外部信号·非用户指令】";
    const where = `${notice.source || "unknown"}/${notice.path ?? ""}`;
    const body = summarizePayload(notice.payload);
    const text = `${head}${where}${body ? `: ${body}` : ""}`;
    return text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS - 1)}…` : text;
}
/** 折叠行上的一行话（`form: "notice"` 用它）。 */
export function formatSummary(notice) {
    const summary = `${notice.path ?? "(无路径)"} · ${notice.source || "unknown"}`;
    return summary.length > 120 ? `${summary.slice(0, 119)}…` : summary;
}
/** 组装一条 `user/message`：role 固定 user，来源标成插件上下文。 */
export function buildSignalMessage(notice, rule, id) {
    const raw = formatSignalText(notice);
    // 单条上限取两者较小值：maxBytes 是配置能调的，MAX_TEXT_CHARS 是给模型看的硬顶。
    const limit = Math.min(MAX_TEXT_CHARS, Math.max(64, rule.maxBytes));
    const text = raw.length > limit ? `${raw.slice(0, limit - 1)}…` : raw;
    const summary = formatSummary(notice);
    return {
        id,
        role: "user",
        content: [{ type: "text", text }],
        source: {
            // 宿主会话格式 v4 起禁用了通用 `kind: "plugin"` 包装：每条消息必须带
            // 「生产者自有 kind」，否则落盘时会被 SessionFormatError 拒绝
            // （format v4 message requires a producer-owned source kind）。
            // 命名沿用宿主自己 v3→v4 迁移的规则 `plugin:<插件名>`，客户端按未知
            // kind 透传，不依赖 `source.plugin` 字段。
            kind: "plugin:dsh-msp",
            form: "notice",
            summary,
            // 卡片数据（后续阶段由客户端读取）；本阶段纯附加，不进模型上下文。
            msp: {
                node: notice.source,
                path: notice.path,
                rule: rule.match,
                receivedAt: new Date().toISOString(),
                payload: notice.payload,
            },
        },
    };
}
/**
 * 建一个路由器。纯逻辑：不连网络、不碰 DSH，注入动作由 `deliver` 注入。
 * @param opts - 配置读取、投递回调与可注入的时钟 / id 生成器
 */
export function createSignalRouter(opts) {
    const now = opts.now ?? (() => Date.now());
    const uuid = opts.uuid ?? (() => randomUUID());
    const lastAt = new Map();
    /** 见过的路径：面板拿它做候选。只记路径与键名，不存 payload 值（可能很大）。 */
    const seen = new Map();
    const MAX_OBSERVED = 200;
    const stats = {
        inbound: false,
        rules: 0,
        received: 0,
        injected: 0,
        dropped: 0,
        lastDrop: undefined,
        lastInject: null,
    };
    function drop(reason) {
        stats.dropped += 1;
        stats.lastDrop = reason;
        return false;
    }
    function payloadKeys(payload) {
        if (!payload || typeof payload !== "object" || Array.isArray(payload))
            return [];
        return Object.keys(payload).slice(0, 8);
    }
    /** 记一条见过的路径（不论是否命中规则、是否开启——面板靠它发现可路由的信号）。 */
    function observe(notice) {
        const path = notice.path;
        const node = typeof notice.source === "string" ? notice.source : "";
        const at = now();
        const existing = seen.get(path);
        if (existing) {
            existing.count += 1;
            existing.lastAt = at;
            if (node)
                existing.node = node;
            const keys = payloadKeys(notice.payload);
            if (keys.length)
                existing.keys = keys;
            return;
        }
        seen.set(path, { path, node, count: 1, lastAt: at, keys: payloadKeys(notice.payload) });
        if (seen.size > MAX_OBSERVED) {
            // 淘汰最久没出现的
            let oldest = null;
            let oldestAt = Infinity;
            for (const [key, value] of seen) {
                if (value.lastAt < oldestAt) {
                    oldestAt = value.lastAt;
                    oldest = key;
                }
            }
            if (oldest)
                seen.delete(oldest);
        }
    }
    function observed() {
        return [...seen.values()]
            .sort((a, b) => b.lastAt - a.lastAt)
            .map((item) => ({ ...item, keys: [...item.keys] }));
    }
    function feed(notice) {
        const config = opts.getConfig?.();
        const inbound = Boolean(config?.inbound);
        stats.inbound = inbound;
        const compiled = compileRules(config?.rules);
        stats.rules = compiled.rules.length;
        if (compiled.rejected.length > 0)
            opts.warn?.(`信号规则被丢弃：${compiled.rejected.join("；")}`);
        if (!notice || typeof notice !== "object")
            return drop("信号形状非法");
        const path = notice.path;
        if (typeof path !== "string" || !path)
            return drop("信号没有 path");
        observe(notice);
        if (!inbound)
            return drop("inbound 未开启");
        const rule = compiled.rules.find((candidate) => matchSignalPath(candidate.match, path));
        if (!rule)
            return drop(`没有规则匹配 ${path}`);
        const key = `${rule.match}|${rule.session}`;
        const at = now();
        // 初值必须是 -Infinity：用 0 的话，时钟从 0 附近起步时第一条也会被判成"节流中"。
        const last = lastAt.get(key) ?? Number.NEGATIVE_INFINITY;
        if (at - last < rule.throttleMs)
            return drop(`节流中（${rule.match}）`);
        lastAt.set(key, at);
        stats.received += 1;
        const message = buildSignalMessage(notice, rule, uuid());
        let delivered = false;
        try {
            delivered = opts.deliver(rule.session, message, rule);
        }
        catch {
            // 投递失败（会话已关闭等）不影响其它规则，也不向调用方抛。
            delivered = false;
        }
        if (!delivered)
            return drop(`会话不可用：${rule.session}`);
        stats.injected += 1;
        stats.lastInject = { at, session: rule.session, path, node: notice.source || "" };
        return true;
    }
    return { feed, stats: () => ({ ...stats }), observed };
}
