/**
 * A2A（`msp/a2a` 原生模式）的线上对象与纯函数投影。
 *
 * 这里**不做 I/O**：只负责「MSP 清单里的名片怎么读」「一次 send 的 payload 怎么拼」
 * 「回来的 Task 怎么读成给人/模型看的文本」。真正的收发在 `client.ts`，
 * 它只依赖一个最小的 transport 接口——这样单测不用起网络。
 *
 * 线格式（与 msp-py `src/msp/patterns/a2a/` 逐字对齐）：
 *   - 信号带 `pattern: "msp/a2a"`，type 为 `a2a_*`
 *   - 请求带 reqid；应答类型固定为 `<请求>_result`
 *   - Task 字段是 a2a.proto 的 JSON 映射（camelCase、枚举名、毫秒 ISO 8601）
 */
/** 模式 ID：既是 manifest.patterns 的条目，也是 Signal.pattern 的路由键。 */
export const A2A_PATTERN = "msp/a2a";
/** A2A v1.0 的任务状态（proto 枚举名）。 */
export const TASK_STATE = {
    UNSPECIFIED: "TASK_STATE_UNSPECIFIED",
    SUBMITTED: "TASK_STATE_SUBMITTED",
    WORKING: "TASK_STATE_WORKING",
    INPUT_REQUIRED: "TASK_STATE_INPUT_REQUIRED",
    AUTH_REQUIRED: "TASK_STATE_AUTH_REQUIRED",
    COMPLETED: "TASK_STATE_COMPLETED",
    FAILED: "TASK_STATE_FAILED",
    CANCELED: "TASK_STATE_CANCELED",
    REJECTED: "TASK_STATE_REJECTED",
};
export const ROLE_USER = "ROLE_USER";
const TERMINAL = new Set([
    TASK_STATE.COMPLETED,
    TASK_STATE.FAILED,
    TASK_STATE.CANCELED,
    TASK_STATE.REJECTED,
]);
const INTERRUPTED = new Set([
    TASK_STATE.INPUT_REQUIRED,
    TASK_STATE.AUTH_REQUIRED,
]);
/** v0.3 拼写 → v1.0 枚举名（只在读侧兼容，写出去永远是 v1.0）。 */
const LEGACY_STATES = {
    unspecified: TASK_STATE.UNSPECIFIED,
    submitted: TASK_STATE.SUBMITTED,
    working: TASK_STATE.WORKING,
    "input-required": TASK_STATE.INPUT_REQUIRED,
    input_required: TASK_STATE.INPUT_REQUIRED,
    "auth-required": TASK_STATE.AUTH_REQUIRED,
    auth_required: TASK_STATE.AUTH_REQUIRED,
    completed: TASK_STATE.COMPLETED,
    failed: TASK_STATE.FAILED,
    canceled: TASK_STATE.CANCELED,
    cancelled: TASK_STATE.CANCELED,
    rejected: TASK_STATE.REJECTED,
};
export function normalizeState(value) {
    if (typeof value !== "string")
        return TASK_STATE.UNSPECIFIED;
    if (TERMINAL.has(value) || INTERRUPTED.has(value))
        return value;
    if (value === TASK_STATE.UNSPECIFIED || value.startsWith("TASK_STATE_"))
        return value;
    return LEGACY_STATES[value.toLowerCase()] ?? TASK_STATE.UNSPECIFIED;
}
export function isTerminal(state) {
    return TERMINAL.has(normalizeState(state));
}
export function isInterrupted(state) {
    return INTERRUPTED.has(normalizeState(state));
}
// ---------------------------------------------------------------------------
// 清单 → Agent Card / 技能
// ---------------------------------------------------------------------------
function asRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? value
        : null;
}
/**
 * 从对端清单里读 A2A 名片。
 *
 * 只读 `patternMetadata["msp/a2a"]`——**不发额外往返**（握手时已经交换过）。
 * 对端没宣告 `msp/a2a` 时返回 null：本插件**不**替它合成名片，否则模型会看到
 * 一堆根本调不通的「技能」。
 */
export function cardFromManifest(manifest) {
    const root = asRecord(manifest);
    const metadata = asRecord(root?.patternMetadata);
    const card = asRecord(metadata?.[A2A_PATTERN]);
    if (!card)
        return null;
    const skills = Array.isArray(card.skills)
        ? card.skills.filter((s) => {
            const record = asRecord(s);
            return typeof record?.id === "string" && record.id.length > 0;
        })
        : [];
    return { ...card, skills };
}
/** 名片里的技能（容错：缺 skills 视为空表）。 */
export function skillsOf(card) {
    if (!card || !Array.isArray(card.skills))
        return [];
    return card.skills.filter((s) => typeof s?.id === "string" && s.id.length > 0);
}
export function supportsA2A(manifest) {
    const patterns = asRecord(manifest)?.patterns;
    if (Array.isArray(patterns))
        return patterns.includes(A2A_PATTERN);
    return cardFromManifest(manifest) !== null;
}
// ---------------------------------------------------------------------------
// 命名
// ---------------------------------------------------------------------------
/** 技能 id → 工具名片段（与节点 key 同一归一化口径）。 */
export function sanitizeSkillId(skillId) {
    const key = String(skillId).toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
    return key || "skill";
}
/** `<prefix><nodeKey>_a2a_<skill>`：与原生工具前缀区分开，避免撞名。 */
export function skillToolName(prefix, nodeKey, skillId) {
    return `${prefix}${nodeKey}_a2a_${sanitizeSkillId(skillId)}`;
}
let messageCounter = 0;
/** 拼一次 `a2a_send` 的 payload。 */
export function buildSendPayload(input) {
    const text = typeof input.text === "string" ? input.text : "";
    const metadata = {};
    if (input.args && Object.keys(input.args).length > 0)
        metadata.args = input.args;
    if (input.skillId)
        metadata.skillId = input.skillId;
    const parts = [];
    if (input.data !== undefined)
        parts.push({ data: input.data });
    if (input.text !== undefined || parts.length === 0)
        parts.unshift({ text });
    const message = {
        messageId: input.messageId ?? `dsh-a2a-${Date.now().toString(36)}-${messageCounter++}`,
        role: ROLE_USER,
        // 没有文本也要留一个空 text Part：A2A 要求 parts 非空，结构化参数走
        // metadata.args / data Part（原生便捷通道），不能被当成「没带内容」。
        parts,
    };
    if (input.contextId)
        message.contextId = input.contextId;
    if (input.taskId)
        message.taskId = input.taskId;
    if (Object.keys(metadata).length > 0)
        message.metadata = metadata;
    return {
        message,
        skillId: input.skillId ?? "",
        configuration: {
            returnImmediately: Boolean(input.returnImmediately),
            streaming: Boolean(input.streaming),
        },
    };
}
/** 从应答 payload 里取错误（错误即值：`{error: {...}}`）。 */
export function errorOf(payload) {
    const error = asRecord(payload?.error);
    if (!error)
        return null;
    return {
        code: typeof error.code === "number" ? error.code : undefined,
        message: typeof error.message === "string" ? error.message : "A2A 请求失败",
        reason: typeof error.reason === "string" ? error.reason : undefined,
    };
}
/** 从 `<请求>_result` 的 payload 里读 Task（缺字段时抛错，由调用方转成错误值）。 */
export function parseTask(payload) {
    const raw = asRecord(payload?.task);
    if (!raw)
        throw new Error("A2A 应答缺少 task");
    const status = asRecord(raw.status) ?? {};
    return {
        ...raw,
        id: typeof raw.id === "string" ? raw.id : "",
        contextId: typeof raw.contextId === "string" ? raw.contextId : "",
        status: {
            ...status,
            state: normalizeState(status.state),
            message: asRecord(status.message) ?? null,
        },
        artifacts: Array.isArray(raw.artifacts)
            ? raw.artifacts.filter((a) => asRecord(a) !== null)
            : [],
        history: Array.isArray(raw.history)
            ? raw.history.filter((m) => asRecord(m) !== null)
            : [],
    };
}
// ---------------------------------------------------------------------------
// 人读视图
// ---------------------------------------------------------------------------
function partText(part) {
    if (typeof part.text === "string")
        return part.text;
    if (part.data !== undefined) {
        try {
            return JSON.stringify(part.data);
        }
        catch {
            return String(part.data);
        }
    }
    if (typeof part.url === "string")
        return part.url;
    if (typeof part.raw === "string") {
        return `[binary ${part.mediaType ?? "application/octet-stream"} ${part.raw.length} chars base64]`;
    }
    return "";
}
/** 把 Task 压成「状态 + 产物文本 + 用户最后一次输入」。 */
export function taskView(task) {
    const lines = [];
    const state = normalizeState(task.status.state);
    lines.push(`state: ${state}`);
    if (task.id)
        lines.push(`taskId: ${task.id}`);
    if (task.contextId)
        lines.push(`contextId: ${task.contextId}`);
    const statusMessage = task.status.message;
    if (statusMessage && Array.isArray(statusMessage.parts)) {
        const text = statusMessage.parts.map(partText).filter(Boolean).join("\n");
        if (text)
            lines.push(`status: ${text}`);
    }
    const artifacts = [];
    for (const artifact of task.artifacts ?? []) {
        const text = (artifact.parts ?? []).map(partText).filter(Boolean).join("\n");
        if (!text)
            continue;
        artifacts.push(text);
        lines.push(`\n--- artifact: ${artifact.name || artifact.artifactId || "(unnamed)"} ---`);
        lines.push(text);
    }
    return { text: lines.join("\n"), artifacts };
}
/** 从 input-required 的 Task 里抽「在等什么」。没有结构化请求时返回 null。 */
export function taskInputRequest(task) {
    const message = task.status?.message;
    const metadata = asRecord(message?.metadata);
    if (!metadata)
        return null;
    const kind = typeof metadata.kind === "string" ? metadata.kind : "";
    const requestId = typeof metadata?.requestId === "string" ? metadata.requestId : "";
    if (!kind || !requestId)
        return null;
    let summary = typeof metadata.summary === "string" ? metadata.summary : "";
    if (!summary) {
        const texts = (message?.parts ?? []).map(partText).filter(Boolean);
        summary = texts[0] ?? "";
    }
    return { kind, requestId, summary, request: metadata ?? {} };
}
/** 工具 execute 的 structuredContent 形状（与 taskView 同源）。 */
export function taskToolResult(task) {
    return {
        taskId: task.id,
        contextId: task.contextId,
        state: normalizeState(task.status.state),
        terminal: isTerminal(task.status.state),
        interrupted: isInterrupted(task.status.state),
        input: taskInputRequest(task),
        artifacts: taskView(task).artifacts,
    };
}
/**
 * 技能参数的 schema。
 *
 * A2A 的 AgentSkill **没有** inputSchema（那是我们早期加的 MCP 味扩展）：
 * 对端是 agent，输入是「目标」而不是函数参数。这里给一个统一的 `goal` 兜底，
 * 由 DSH 侧把自然语言目标塞进 message.parts.text。
 */
export function skillParameters(skill) {
    if (skill.inputSchema && typeof skill.inputSchema === "object") {
        return skill.inputSchema;
    }
    return {
        type: "object",
        properties: {
            goal: {
                type: "string",
                description: "交给该 agent 的目标（自然语言，一句话即可）",
            },
        },
        required: ["goal"],
    };
}
export function agentSummary(nodeId, key, connected, card) {
    return {
        nodeId,
        key,
        connected,
        streaming: card?.capabilities?.streaming === true,
        skills: skillsOf(card).map((skill) => ({
            id: skill.id,
            name: skill.name ?? skill.id,
            description: skill.description ?? "",
        })),
        card,
    };
}
