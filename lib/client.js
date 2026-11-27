"use strict";
/**
 * 浏览器半端 bundle（由宿主 __ModuleLoader__ 加载，不是 ESM 模块）。
 *
 * 这里刻意不做成模块：DSH 的 client loader 需要一段可当脚本执行的代码，
 * 编译产物里不能出现 import/export。所以 React 与宿主类型都在本文件内描述。
 */
window.__ModuleLoader__.load({
    id: "dsh-msp",
    factory: (require) => {
        var module = { exports: {} };
        var exports = module.exports;
        const React = require("react");
        const h = React.createElement;
        /** 保存失败/异常时取的文案：与旧实现一致（有 message 用 message，否则 String）。 */
        function errorText(err) {
            const message = err?.message;
            return String(message || err);
        }
        /**
         * 读 JSON 响应。
         *
         * 直接 `res.json()` 在响应体为空时只会抛 "Unexpected end of JSON input"——
         * 既不知道是哪个端点，也不知道状态码。路由没注册（404）或宿主重启中（204/空）
         * 都会踩到，所以这里先取文本再解析，失败信息带上端点和状态码。
         */
        async function readJson(res, what) {
            const raw = await res.text();
            if (!raw.trim())
                throw new Error(`${what}：HTTP ${res.status}，响应为空（路由未注册或宿主重启中）`);
            try {
                return JSON.parse(raw);
            }
            catch {
                throw new Error(`${what}：HTTP ${res.status}，响应不是 JSON`);
            }
        }
        const PANEL_ID = "dsh-msp";
        const POLL_MS = 2000;
        /** 通知开关：key 与 host 侧 prefs 一致 */
        const NOTIFY_ITEMS = [
            { key: "approval", label: "有操作等我确认", hint: "" },
            { key: "question", label: "模型在问我问题", hint: "" },
            { key: "turnEnd", label: "任务完成", hint: "仅长任务（≥20s）" },
        ];
        /** 信号投递方式：静默 / 插下一段 / 开新回合。 */
        const DELIVER_OPTIONS = [
            { value: "context", label: "静默（不唤醒）" },
            { value: "step", label: "插下一段（唤醒）" },
            { value: "turn", label: "开新回合（唤醒）" },
        ];
        const deliverLabel = (value) => DELIVER_OPTIONS.find((item) => item.value === value)?.label ?? "静默（不唤醒）";
        // ---------------------------------------------------------------
        // 样式（内联，避免再来一条 CSS 构建链）
        // ---------------------------------------------------------------
        // 只用宿主真实存在的别名变量（--dsw-alias-label-* / bg-layer-* / border-l*），
        // 回退值一律用 inherit 或中性半透明灰 —— 绝不能回退成某个固定颜色：
        // 之前把 --dsw-alias-text-primary（这个版本里不存在）回退成 #e8e8ea，
        // 浅色主题下就是白字白底。
        const V = {
            text: "var(--dsw-alias-label-primary, inherit)",
            muted: "var(--dsw-alias-label-secondary, inherit)",
            faint: "var(--dsw-alias-label-tertiary, inherit)",
            border: "var(--dsw-alias-border-l2, rgba(127,127,127,0.28))",
            borderSoft: "var(--dsw-alias-border-l3, rgba(127,127,127,0.18))",
            surface: "var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.05))",
            surfaceRaised: "var(--dsw-alias-bg-layer-3, rgba(127,127,127,0.09))",
            accent: "var(--dsw-alias-state-business-primary, #3d6cf0)",
            accentText: "var(--dsw-alias-label-primary-inverted, #ffffff)",
            success: "var(--dsw-alias-state-success-primary, #2f9e6b)",
            danger: "var(--dsw-alias-state-error-primary, #d9534f)",
        };
        const S = {
            page: {
                height: "100%", overflowY: "auto", padding: "18px 22px 40px",
                fontSize: 13, lineHeight: 1.55,
                color: V.text,
            },
            header: { display: "flex", alignItems: "baseline", gap: 12, marginBottom: 6 },
            title: { fontSize: 16, fontWeight: 600 },
            sub: { color: V.muted, fontSize: 12 },
            section: {
                marginTop: 18, padding: 14, borderRadius: 12,
                border: "1px solid " + V.border,
                background: V.surface,
            },
            sectionTitle: { color: V.muted, fontSize: 12, fontWeight: 600, marginBottom: 10, letterSpacing: 0.3 },
            row: { display: "flex", alignItems: "center", gap: 10 },
            chip: {
                display: "inline-block", padding: "1px 7px", marginRight: 6, marginBottom: 4,
                borderRadius: 999, fontSize: 11,
                color: V.text,
                border: "1px solid " + V.borderSoft,
                background: V.surfaceRaised,
                whiteSpace: "nowrap",
            },
            card: {
                padding: 12, borderRadius: 10, marginBottom: 10,
                border: "1px solid " + V.borderSoft,
                background: V.surfaceRaised,
            },
            mono: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 11.5, color: V.faint },
            dot: (on) => ({
                width: 8, height: 8, borderRadius: 999,
                background: on ? V.success : V.faint,
            }),
            toggle: (on) => ({
                cursor: "pointer", borderRadius: 999, padding: "3px 10px", fontSize: 11,
                border: "1px solid " + (on ? V.accent : V.border),
                color: on ? V.accentText : V.text,
                background: on ? V.accent : "transparent",
            }),
            hint: { color: V.faint, fontSize: 12 },
            feed: { fontSize: 11.5, color: V.text },
        };
        // ---------------------------------------------------------------
        // 侧栏图标
        // ---------------------------------------------------------------
        function MspIcon({ size }) {
            const s = size || 16;
            return h("svg", {
                "data-dsh-panel-entry": PANEL_ID,
                viewBox: "0 0 16 16", width: s, height: s, fill: "none",
                stroke: "currentColor", strokeWidth: "1.3",
                strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true",
            }, [
                h("circle", { key: "c", cx: "8", cy: "8", r: "2.2" }),
                h("circle", { key: "a", cx: "8", cy: "2.2", r: "1.2" }),
                h("circle", { key: "b", cx: "13", cy: "11", r: "1.2" }),
                h("circle", { key: "d", cx: "3", cy: "11", r: "1.2" }),
                h("path", { key: "l1", d: "M8 4.6v1.2M6.4 9.2 4.2 10.4M9.6 9.2l2.2 1.2" }),
            ]);
        }
        // ---------------------------------------------------------------
        // 关系图：中心是本插件，外围是各 MSP 节点；节点之间也会连线。
        // 边的三种出处必须能分辨——MSP 没有 gossip，一条边是"看到的"还是"猜的"
        // 混在一起画就是在骗自己。
        const EDGE_STYLE = {
            observed: { color: V.accent, width: 2, dash: "none", label: "实测（我们的连接）" },
            reported: { color: V.success, width: 1.8, dash: "none", label: "对端自报" },
            inferred: { color: "rgba(127,127,127,0.55)", width: 1.2, dash: "5 4", label: "推断" },
        };
        function Graph({ graph, selfId }) {
            const W = 660, H = 330, cx = W / 2, cy = H / 2 - 6, R = 118;
            const graphNodes = graph?.nodes;
            const graphEdges = graph?.edges;
            const nodes = Array.isArray(graphNodes) ? graphNodes : [];
            const edges = Array.isArray(graphEdges) ? graphEdges : [];
            const self = nodes.find((n) => n.role === "self") ?? { id: selfId ?? "dsh-msp" };
            const others = nodes.filter((n) => n.role !== "self");
            const pos = new Map([[self.id, { x: cx, y: cy }]]);
            const n = Math.max(others.length, 1);
            others.forEach((node, i) => {
                const angle = (Math.PI * 2 * i) / n - Math.PI / 2;
                pos.set(node.id, { x: cx + Math.cos(angle) * R, y: cy + Math.sin(angle) * R });
            });
            const totalTools = others.reduce((sum, p) => sum + (p.tools?.length ?? 0), 0);
            return h("svg", { viewBox: `0 0 ${W} ${H}`, width: "100%", height: H }, [
                // 边：先画推断的（底层），再画对端自报，最后画我们自己的
                ...["inferred", "reported", "observed"].flatMap((kind) => edges.filter((e) => e.kind === kind).map((edge, i) => {
                    const a = pos.get(edge.from);
                    const b = pos.get(edge.to);
                    if (!a || !b)
                        return null;
                    const style = EDGE_STYLE[kind];
                    return h("line", {
                        key: `e-${kind}-${i}`,
                        x1: a.x, y1: a.y, x2: b.x, y2: b.y,
                        stroke: style.color,
                        strokeWidth: style.width,
                        strokeDasharray: style.dash,
                        opacity: kind === "inferred" ? 0.7 : 0.95,
                    }, h("title", {}, `${edge.from} ↔ ${edge.to}\n${edge.evidence ?? style.label}`));
                })),
                // 中心（本插件）
                h("circle", { key: "me", cx, cy, r: 27, fill: V.accent, opacity: 0.16 }),
                h("circle", { key: "me2", cx, cy, r: 17, fill: V.accent }),
                h("text", { key: "met", x: cx, y: cy + 4, textAnchor: "middle", fontSize: 10.5, fill: "#fff" }, "DSH"),
                h("text", {
                    key: "men", x: cx, y: cy + 42, textAnchor: "middle",
                    fontSize: 10, fill: "currentColor", opacity: 0.6,
                }, self.id),
                // 外围节点
                ...others.map((node) => {
                    const p = pos.get(node.id);
                    const tools = node.tools?.length ?? 0;
                    const agent = node.agent === true;
                    const r = 9 + Math.min(tools, 8) * 1.5;
                    return h("g", { key: `n-${node.id}` }, [
                        h("circle", {
                            cx: p.x, cy: p.y, r,
                            fill: node.connected ? V.surfaceRaised : "transparent",
                            stroke: agent
                                ? (node.connected ? V.accent : "rgba(61,108,240,0.45)")
                                : (node.connected ? V.success : "rgba(127,127,127,0.6)"),
                            strokeWidth: agent ? 2.2 : 1.6,
                            strokeDasharray: node.connected ? "none" : "3 3",
                        }),
                        h("text", {
                            x: p.x, y: p.y + 3.5, textAnchor: "middle", fontSize: 10,
                            fill: "currentColor", opacity: 0.85,
                        }, String(tools)),
                        agent ? h("text", {
                            x: p.x, y: p.y - r - 6, textAnchor: "middle", fontSize: 9,
                            fill: V.accent, fontWeight: 600,
                        }, "A2A") : null,
                        h("text", {
                            x: p.x, y: p.y + r + 13, textAnchor: "middle", fontSize: 10.5,
                            fill: agent ? V.accent : "currentColor", opacity: node.connected ? 0.8 : 0.5,
                        }, node.id),
                    ]);
                }),
                // 角标与图例
                h("text", { key: "cap", x: 8, y: 16, fontSize: 10.5, fill: "currentColor", opacity: 0.5 }, `${others.filter((x) => x.connected).length}/${others.length} 节点在线 · ${totalTools} 个工具 · `
                    + `边 实测${graph?.stats?.observed ?? 0} / 自报${graph?.stats?.reported ?? 0} / 推断${graph?.stats?.inferred ?? 0}`),
                ...Object.entries(EDGE_STYLE).map(([kind, style], i) => {
                    const y = H - 16 - (2 - i) * 15;
                    return h("g", { key: `lg-${kind}` }, [
                        h("line", {
                            x1: 8, y1: y, x2: 30, y2: y,
                            stroke: style.color, strokeWidth: style.width, strokeDasharray: style.dash,
                        }),
                        h("text", { x: 36, y: y + 3.5, fontSize: 10, fill: "currentColor", opacity: 0.55 }, style.label),
                    ]);
                }),
            ]);
        }
        // ---------------------------------------------------------------
        // 页面
        // ---------------------------------------------------------------
        function PendingCard({ item, busy, onAnswer }) {
            const [text, setText] = React.useState("");
            const isConfirm = item.kind === "confirmation";
            return h("div", { style: { ...S.card, marginBottom: 8 } }, [
                h("div", { key: "r", style: S.row }, [
                    h("span", { key: "a", style: { fontWeight: 600 } }, item.agent),
                    h("span", { key: "k", style: { ...S.chip, color: V.accent, borderColor: V.accent } }, item.kind),
                    h("span", { key: "t", style: { ...S.mono, opacity: 0.5 } }, item.taskId.slice(0, 16)),
                ]),
                h("div", { key: "s", style: { margin: "6px 0", whiteSpace: "pre-wrap" } }, item.summary || "（无摘要）"),
                isConfirm ? h("div", { key: "b", style: S.row }, [
                    h("button", { key: "y", style: S.toggle(true), disabled: busy, onClick: () => onAnswer(item, { approved: true }) }, "确认"),
                    h("button", { key: "n", style: S.toggle(false), disabled: busy, onClick: () => onAnswer(item, { approved: false }) }, "取消"),
                ]) : h("div", { key: "b", style: S.row }, [
                    h("input", {
                        key: "i",
                        value: text,
                        onChange: (event) => setText(event.target.value),
                        placeholder: "输入回答",
                        style: {
                            flex: 1, padding: "4px 6px", borderRadius: 6,
                            border: "1px solid " + V.border, background: "transparent", color: "inherit",
                        },
                    }),
                    h("button", {
                        key: "s", style: S.toggle(true), disabled: busy || !text.trim(),
                        onClick: () => onAnswer(item, { answer: text }),
                    }, "发送"),
                ]),
            ]);
        }
        /**
         * 信号路由的可视化配置：开关 + 规则表 + 「最近见过」的路径候选。
         *
         * 保存语义是**整份覆盖**（POST 全量 config），不做逐条补丁——
         * 两个标签页同时开着时，逐条改会把对方的改动覆盖成半合并状态。
         */
        function SignalRulesCore({ config, stats, observed, sessionOptions, currentId, busy, error, onSave }) {
            const [match, setMatch] = React.useState("");
            const [session, setSession] = React.useState("");
            const [throttle, setThrottle] = React.useState("2000");
            const [deliver, setDeliver] = React.useState("context");
            const rules = Array.isArray(config.rules) ? config.rules : [];
            const canAdd = match.trim().length > 0 && session.trim().length > 0;
            /** 规则行上显示会话标题而不是裸 UUID。 */
            const labelOf = (id) => sessionOptions.find((option) => option.id === id)?.label || id;
            const add = () => {
                if (!canAdd)
                    return;
                const next = {
                    ...config,
                    rules: [...rules, {
                            match: match.trim(),
                            session: session.trim(),
                            deliver,
                            throttleMs: Number(throttle) > 0 ? Number(throttle) : 2000,
                        }],
                };
                onSave(next);
                setMatch("");
            };
            const remove = (index) => {
                onSave({ ...config, rules: rules.filter((_, i) => i !== index) });
            };
            const inputStyle = {
                padding: "3px 7px", borderRadius: 6, fontSize: 12,
                border: "1px solid " + V.border, background: "transparent", color: "inherit",
            };
            return h("div", { style: S.section }, [
                h("div", { key: "t", style: { ...S.row, marginBottom: 10 } }, [
                    h("span", { key: "l", style: S.sectionTitle }, "信号路由（进对话）"),
                    h("span", { key: "sp", style: { flex: 1 } }),
                    stats ? h("span", { key: "st", style: S.hint }, `收 ${stats.received} · 投 ${stats.injected} · 丢 ${stats.dropped}`) : null,
                    h("button", {
                        key: "b", style: S.toggle(config.inbound), disabled: busy === "signals",
                        title: "关闭后所有规则都不生效",
                        onClick: () => onSave({ ...config, inbound: !config.inbound }),
                    }, config.inbound ? "开" : "关"),
                ]),
                stats?.lastDrop ? h("div", { key: "ld", style: S.hint }, `最近丢弃：${stats.lastDrop}`) : null,
                error ? h("div", { key: "err", style: { ...S.hint, color: V.danger } }, error) : null,
                rules.length === 0
                    ? h("div", { key: "none", style: S.hint }, "还没有规则。信号不会进对话。")
                    : h("div", { key: "list" }, rules.map((rule, index) => h("div", {
                        key: `${rule.match}|${index}`,
                        style: { ...S.card, padding: "8px 10px", marginBottom: 6 },
                    }, [
                        h("div", { key: "r", style: S.row }, [
                            h("span", { key: "m", style: { ...S.chip, fontFamily: "ui-monospace, monospace" } }, rule.match),
                            h("span", { key: "a", style: S.hint }, "→"),
                            h("span", {
                                key: "s", style: { ...S.chip, color: V.accent, borderColor: V.accent },
                                title: rule.session,
                            }, labelOf(rule.session)),
                            h("span", {
                                key: "d",
                                style: { ...S.chip, borderColor: (rule.deliver ?? "context") === "context" ? undefined : V.accent },
                                title: (rule.deliver ?? "context") === "context"
                                    ? "静默投递：排到下一次交互，不额外消耗 token"
                                    : "唤醒型投递：会触发模型处理",
                            }, deliverLabel(rule.deliver)),
                            h("span", { key: "t", style: S.hint }, `每 ${Math.round((rule.throttleMs ?? 2000) / 1000)}s 最多 1 条`),
                            h("span", { key: "sp", style: { flex: 1 } }),
                            h("button", {
                                key: "d", style: S.toggle(false), disabled: busy === "signals",
                                onClick: () => remove(index),
                            }, "删除"),
                        ]),
                    ]))),
                h("div", { key: "add", style: { ...S.row, marginTop: 8, flexWrap: "wrap", gap: 6 } }, [
                    h("input", {
                        key: "m", value: match, list: "msp-signal-paths",
                        onChange: (e) => setMatch(e.target.value),
                        placeholder: "sensor.soil.**", style: { ...inputStyle, width: 170 },
                        title: "信号路径通配：* 恰好一段，** 零到多段",
                    }),
                    h("datalist", { key: "dl" }, observed.slice(0, 40).map((item) => h("option", {
                        key: item.path, value: item.path,
                    }))),
                    h("input", {
                        key: "s", value: session, list: "msp-signal-sessions",
                        onChange: (e) => setSession(e.target.value),
                        placeholder: "目标会话（可搜标题）", style: { ...inputStyle, width: 240 },
                        title: sessionOptions.length
                            ? "输入会话标题或 id；下拉里是全部会话，当前会话带「当前」前缀"
                            : "输入会话 id（这个宿主的槽位没提供会话清单）",
                    }),
                    h("datalist", { key: "dl2" }, sessionOptions.map((option) => h("option", {
                        key: option.id,
                        value: option.id,
                        label: option.current ? `当前 · ${option.label}` : option.label,
                    }))),
                    currentId ? h("button", {
                        key: "cur",
                        style: S.toggle(false),
                        title: currentId,
                        onClick: () => setSession(currentId),
                    }, "用当前会话") : null,
                    h("select", {
                        key: "d",
                        value: deliver,
                        onChange: (e) => setDeliver(e.target.value),
                        style: { ...inputStyle, width: 132 },
                        title: "静默：排到下一次交互；插下一段 / 开新回合：会唤醒模型",
                    }, DELIVER_OPTIONS.map((option) => h("option", { key: option.value, value: option.value }, option.label))),
                    h("input", {
                        key: "t", value: throttle,
                        onChange: (e) => setThrottle(e.target.value),
                        placeholder: "2000", style: { ...inputStyle, width: 64 },
                        title: "同一规则的最小投递间隔（毫秒）",
                    }),
                    h("button", { key: "a", style: S.toggle(canAdd), disabled: !canAdd || busy === "signals", onClick: add }, "添加"),
                ]),
                h("div", { key: "hint", style: { ...S.hint, marginTop: 8 } }, "静默投递会作为一行上下文排进目标会话，等下一次交互才带上；选唤醒型则立即触发模型处理。"),
                observed.length > 0 ? h("div", { key: "obs", style: { marginTop: 8 } }, [
                    h("div", { key: "t", style: { ...S.hint, marginBottom: 4 } }, "最近见过的信号（点一下填入匹配）"),
                    ...observed.slice(0, 12).map((item) => h("span", {
                        key: item.path,
                        style: { ...S.chip, cursor: "pointer" },
                        title: `${item.node} · ${item.count} 次 · 键: ${item.keys.join(", ") || "-"}`,
                        onClick: () => setMatch(item.path),
                    }, item.path)),
                ]) : null,
            ]);
        }
        /** 宿主槽位没给会话清单时的降级：候选只有裸 id。 */
        function SignalRules(props) {
            return h(SignalRulesCore, {
                ...props,
                sessionOptions: props.sessions.map((id) => ({ id, label: id })),
            });
        }
        /** 宿主给了 useSessions：把会话标题和「当前会话」一起喂给规则表。 */
        function SignalRulesWithTitles(props) {
            const state = (props.useSessions((snapshot) => snapshot) ?? {});
            const rows = state.byId ?? {};
            const ids = Array.isArray(state.ids) ? state.ids : [];
            const sessionOptions = ids.map((id) => ({
                id,
                label: rows[id]?.displayTitle || id,
                current: id === state.current,
            }));
            return h(SignalRulesCore, {
                ...props,
                sessionOptions: sessionOptions.length > 0
                    ? sessionOptions
                    : props.sessions.map((id) => ({ id, label: id })),
                currentId: state.current ?? props.currentId,
            });
        }
        function MspPanel(props) {
            const [state, setState] = React.useState(null);
            const [error, setError] = React.useState(null);
            const [busy, setBusy] = React.useState(null);
            const [signalError, setSignalError] = React.useState(null);
            /** 标准 kit：不同槽位给的东西不同，全都可选，缺了就降级。 */
            const kit = props ?? {};
            const load = React.useCallback(async () => {
                try {
                    const res = await fetch("/msp/state", { headers: { accept: "application/json" } });
                    if (!res.ok)
                        throw new Error(`HTTP ${res.status}`);
                    const body = await readJson(res, "/msp/state");
                    setState(body);
                    setError(null);
                }
                catch (err) {
                    setError(errorText(err));
                }
            }, []);
            React.useEffect(() => {
                let alive = true;
                const tick = () => { if (alive)
                    load(); };
                tick();
                const timer = setInterval(tick, POLL_MS);
                return () => { alive = false; clearInterval(timer); };
            }, [load]);
            const toggleNotify = async (key, enabled) => {
                setBusy(`notify:${key}`);
                try {
                    const res = await fetch("/msp/notify", {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({ key, enabled }),
                    });
                    const body = await readJson(res, "/msp/notify");
                    if (body && body.ok)
                        setState((prev) => (prev ? { ...prev, ...body } : body));
                }
                catch (err) {
                    setError(errorText(err));
                }
                finally {
                    setBusy(null);
                }
            };
            /** 保存整份信号配置；失败只在本区块提示，不把整个面板打成错误页。 */
            const saveSignals = async (next) => {
                setBusy("signals");
                setSignalError(null);
                try {
                    const res = await fetch("/msp/signals", {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify(next),
                    });
                    const body = await readJson(res, "/msp/signals");
                    if (!body.ok) {
                        const detail = Array.isArray(body.rejected) && body.rejected.length
                            ? `${body.error ?? "保存失败"}：${body.rejected.join("；")}`
                            : (body.error || `HTTP ${res.status}`);
                        throw new Error(detail);
                    }
                    setState((prev) => (prev ? { ...prev, ...body } : body));
                }
                catch (err) {
                    setSignalError(errorText(err));
                }
                finally {
                    setBusy(null);
                }
            };
            const toggle = async (nodeId, enabled) => {
                setBusy(nodeId);
                try {
                    const res = await fetch("/msp/node", {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({ nodeId, enabled }),
                    });
                    const body = await readJson(res, "/msp/node");
                    if (body && body.ok)
                        setState((prev) => (prev ? { ...prev, ...body } : body));
                }
                catch (err) {
                    setError(errorText(err));
                }
                finally {
                    setBusy(null);
                }
            };
            if (error) {
                return h("div", { style: S.page }, [
                    h("div", { key: "t", style: S.title }, "MSP 网络"),
                    h("div", { key: "e", style: { ...S.section, borderColor: V.danger } }, [
                        h("div", { key: "a", style: S.sectionTitle }, "读不到状态"),
                        h("div", { key: "b", style: S.hint }, error),
                        h("div", { key: "c", style: { ...S.hint, marginTop: 8 } }, "host 半端可能还没重启：路由 /msp/state 由 host 注册，改完 host 代码要重启 DSH。"),
                    ]),
                ]);
            }
            if (!state) {
                return h("div", { style: S.page }, h("div", { style: S.hint }, "载入中…"));
            }
            const peers = Array.isArray(state.peers) ? state.peers : [];
            const calls = Array.isArray(state.calls) ? state.calls : [];
            const discovered = Array.isArray(state.discovered) ? state.discovered : [];
            const disabled = new Set((state.policy && state.policy.exclude) || []);
            // 禁用 = 加入 exclude → scan() 直接 dropPeer()，节点从 peers 里整个消失。
            // 但它在发现目录（discovered）里还在，所以要把它们捞回来单独渲染，
            // 否则「已启用」一按就再也找不到重新启用的入口。
            const liveIds = new Set(peers.map((p) => p.nodeId));
            const disabledNodes = discovered.filter((d) => d.nodeId !== state.selfId && disabled.has(d.nodeId) && !liveIds.has(d.nodeId));
            const totalTools = peers.reduce((sum, p) => sum + p.tools.length, 0);
            const agentCount = peers.filter((p) => p.agent === true).length;
            const pending = Array.isArray(state.pendingInputs) ? state.pendingInputs : [];
            const answer = async (item, payload) => {
                setBusy(item.taskId);
                try {
                    const res = await fetch("/msp/a2a/answer", {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({
                            agent: item.agent,
                            taskId: item.taskId,
                            requestId: item.requestId,
                            kind: item.kind,
                            ...payload,
                        }),
                    });
                    const body = await readJson(res, "/msp/a2a/answer");
                    if (!body.ok)
                        throw new Error(body.error || `HTTP ${res.status}`);
                    await load();
                }
                catch (err) {
                    setError(String(err?.message ?? err));
                }
                finally {
                    setBusy(null);
                }
            };
            return h("div", { style: S.page }, [
                // 头部
                h("div", { key: "h", style: S.header }, [
                    h("div", { key: "t", style: S.title }, "MSP 网络"),
                    h("div", { key: "s", style: S.sub }, `${peers.filter((p) => p.connected).length}/${peers.length} 节点在线`
                        + (disabledNodes.length ? ` · ${disabledNodes.length} 个已禁用` : "")
                        + ` · ${totalTools} 个工具 · ${agentCount} 个 agent · ${state.nodesDir || ""}`),
                ]),
                // 待处理输入（A2A input-required：确认 / 追问）
                pending.length > 0 ? h("div", { key: "pi", style: S.section }, [
                    h("div", { key: "t", style: S.sectionTitle }, "待处理输入"),
                    ...pending.map((item) => h(PendingCard, {
                        key: item.taskId,
                        item,
                        busy: busy === item.taskId,
                        onAnswer: answer,
                    })),
                ]) : null,
                // 关系图
                h("div", { key: "g", style: S.section }, [
                    h("div", { key: "t", style: S.sectionTitle }, "节点 / 工具关系"),
                    h(Graph, { key: "svg", graph: state.graph, selfId: state.selfId }),
                    // MSP 没有 gossip：节点之间那条边怎么来的，必须说清楚
                    h("div", { key: "note", style: { ...S.hint, marginTop: 4 } }, "实线 = 我们自己的连接；绿线 = 对端自报；虚线 = 推断（同目录且都连上我们）。"
                        + "协议里没有「谁的邻居是谁」的查询，所以节点之间的边只能靠自报或推断。"),
                ]),
                // 权限 + 工具
                h("div", { key: "p", style: S.section }, [
                    h("div", { key: "t", style: S.sectionTitle }, "权限与工具"),
                    peers.length === 0 && disabledNodes.length === 0
                        ? h("div", { key: "none", style: S.hint }, "当前没有连上任何节点。")
                        : h("div", {}, [
                            ...peers.map((p) => h("div", { key: p.key, style: S.card }, [
                                h("div", { key: "r", style: { ...S.row, marginBottom: 6 } }, [
                                    h("span", { key: "d", style: S.dot(p.connected) }),
                                    h("span", { key: "n", style: { fontWeight: 600 } }, p.nodeId),
                                    p.agent ? h("span", {
                                        key: "ag",
                                        style: { ...S.chip, color: V.accent, borderColor: V.accent },
                                        title: "A2A agent：可委托任务",
                                    }, `A2A ×${(p.a2aSkills || []).length}`) : null,
                                    h("span", { key: "e", style: { ...S.mono, opacity: 0.5 } }, `${p.endpoint.host}:${p.endpoint.port}`),
                                    h("span", { key: "sp", style: { flex: 1 } }),
                                    h("button", {
                                        key: "b",
                                        style: S.toggle(!disabled.has(p.nodeId)),
                                        disabled: busy === p.nodeId,
                                        onClick: () => toggle(p.nodeId, disabled.has(p.nodeId)),
                                        title: "关闭后断开该节点、并摘掉它的工具",
                                    }, disabled.has(p.nodeId) ? "已禁用" : "已启用"),
                                ]),
                                p.tools.length === 0 && (p.a2aSkills || []).length === 0
                                    ? h("div", { key: "nt", style: S.hint }, "这个节点没有宣告工具或技能")
                                    : h("div", { key: "tl" }, [
                                        ...p.tools.map((t) => h("span", {
                                            key: t.dshName, style: S.chip, title: t.description || "",
                                        }, t.mspName + (t.params.length ? `(${t.params.join(", ")})` : ""))),
                                        ...(p.a2aSkills || []).map((skill) => h("span", {
                                            key: `a2a-${skill}`,
                                            style: { ...S.chip, color: V.accent, borderColor: V.accent },
                                            title: "A2A 技能（委托目标用）",
                                        }, `a2a:${skill}`)),
                                    ]),
                            ])),
                            // 被禁用的节点不在 peers 里了，但还在发现目录：留在面板上，别让入口消失
                            ...disabledNodes.map((d) => h("div", { key: `off-${d.nodeId}`, style: S.card }, [
                                h("div", { key: "r", style: { ...S.row, marginBottom: 6 } }, [
                                    h("span", { key: "d", style: S.dot(false) }),
                                    h("span", { key: "n", style: { fontWeight: 600, opacity: 0.6 } }, d.nodeId),
                                    h("span", { key: "e", style: { ...S.mono, opacity: 0.5 } }, d.host && d.port ? `${d.host}:${d.port}` : "端点未知"),
                                    h("span", { key: "sp", style: { flex: 1 } }),
                                    h("button", {
                                        key: "b",
                                        style: S.toggle(false),
                                        disabled: busy === d.nodeId,
                                        onClick: () => toggle(d.nodeId, true),
                                        title: "重新启用：恢复连接、挂回它的工具",
                                    }, "已禁用"),
                                ]),
                                h("div", { key: "h", style: S.hint }, "已关闭：连接断开、工具已摘除。点右侧按钮重新启用。"),
                            ])),
                        ]),
                ]),
                // 信号路由（进对话）：有会话清单就显示标题，否则退回裸 id
                h(kit.useSessions ? SignalRulesWithTitles : SignalRules, {
                    key: "sig",
                    useSessions: kit.useSessions,
                    currentId: kit.sessionId,
                    config: state.signalConfig ?? { inbound: false, rules: [] },
                    stats: state.signals,
                    observed: Array.isArray(state.observedSignals) ? state.observedSignals : [],
                    sessions: Array.isArray(state.sessions) ? state.sessions : [],
                    busy,
                    error: signalError,
                    onSave: saveSignals,
                }),
                // 通知开关
                h("div", { key: "n", style: S.section }, [
                    h("div", { key: "t", style: S.sectionTitle }, "通知（有事弹到灵动岛）"),
                    ...NOTIFY_ITEMS.map((item) => {
                        const on = (state.notify || {})[item.key] === true;
                        return h("div", { key: item.key, style: { ...S.row, padding: "3px 0" } }, [
                            h("span", { key: "l", style: { flex: 1 } }, item.label),
                            item.hint ? h("span", { key: "h", style: S.hint }, item.hint) : null,
                            h("button", {
                                key: "b",
                                style: S.toggle(on),
                                disabled: busy === `notify:${item.key}`,
                                onClick: () => toggleNotify(item.key, !on),
                            }, on ? "开" : "关"),
                        ]);
                    }),
                    h("div", { key: "hint", style: { ...S.hint, marginTop: 6 } }, "选择保存到 ~/.dsh/dsh-msp/notify.json，重启后保持。"),
                ]),
                // 动向
                h("div", { key: "a", style: S.section }, [
                    h("div", { key: "t", style: S.sectionTitle }, "最近调用"),
                    calls.length === 0
                        ? h("div", { key: "none", style: S.hint }, "还没有调用记录。")
                        : h("div", { key: "l", style: S.feed }, calls.slice().reverse().map((c, i) => h("div", {
                            key: `${c.at}-${i}`,
                            style: { ...S.row, gap: 8, padding: "2px 0", opacity: c.ok ? 0.9 : 1 },
                        }, [
                            h("span", { key: "t", style: { ...S.mono, opacity: 0.45 } }, new Date(c.at).toLocaleTimeString()),
                            h("span", { key: "n", style: { opacity: 0.75 } }, c.nodeId),
                            h("span", { key: "tl", style: S.mono }, c.dshName),
                            h("span", { key: "r", style: { marginLeft: "auto", color: c.ok ? V.success : V.danger } }, c.ok ? `${c.ms}ms` : (c.error || "失败")),
                        ]))),
                ]),
                // 发现目录
                h("div", { key: "d", style: S.section }, [
                    h("div", { key: "t", style: S.sectionTitle }, "发现目录"),
                    h("div", { key: "l", style: S.feed }, discovered.length === 0
                        ? h("span", { style: S.hint }, "（空）")
                        : discovered.map((d) => h("span", { key: d.nodeId, style: S.chip }, [
                            d.nodeId,
                            h("span", { key: "a", style: { opacity: 0.5 } }, ` ${d.ageSeconds}s`),
                        ]))),
                ]),
            ]);
        }
        // ---------------------------------------------------------------
        // 注册
        // ---------------------------------------------------------------
        function apply(ctx) {
            const slots = ctx ? ctx.slots : undefined;
            if (!slots) {
                // 少了 slots 服务（注入名对不上这个 DSH 版本）时安静退出：
                // 面板不出现，但不会影响其它插件与整页加载。
                try {
                    console.warn("[dsh-msp] slots 服务不可用，MSP 面板未挂载");
                }
                catch { }
                return () => { };
            }
            const disposers = [];
            disposers.push(slots.inject("sidebar.panellist", () => slots.register({
                name: "sidebar.panellist",
                id: PANEL_ID,
                order: 40,
                label: () => "MSP",
            }, MspIcon)));
            disposers.push(slots.inject("main", () => slots.register({
                name: "main",
                key: PANEL_ID,
            }, MspPanel)));
            return () => {
                for (const dispose of disposers.splice(0))
                    dispose();
            };
        }
        module.exports = { apply, inject: ["slots"] };
        return module.exports;
    }
});
