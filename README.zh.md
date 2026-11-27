# dsh-msp

<p align="center">
  <a href="https://github.com/msp-world/dsh-msp/stargazers"><img src="https://img.shields.io/github/stars/msp-world/dsh-msp?style=flat&label=stars" alt="GitHub stars"></a>
  <img src="https://img.shields.io/badge/version-0.5.0-0a66e4" alt="版本 0.5.0">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/msp-world/dsh-msp?label=license" alt="许可"></a>
  <a href="https://github.com/msp-world/dsh-msp/commits/main"><img src="https://img.shields.io/github/last-commit/msp-world/dsh-msp?label=last%20commit" alt="最近提交"></a>
  <img src="https://img.shields.io/badge/deps-0-brightgreen" alt="零依赖">
  <img src="https://hits.sh/github.com/msp-world/dsh-msp.svg?label=visitors&color=0a66e4" alt="访客">
  <br>
  <img src="https://img.shields.io/badge/protocol-MSP-0a66e4" alt="MSP">
  <a href="https://pypi.org/project/msp-py/"><img src="https://img.shields.io/pypi/v/msp-py?label=msp-py&color=0a66e4" alt="PyPI 上的 msp-py"></a>
  <img src="https://img.shields.io/badge/tools-msp_*%20%2B%20msp_call_wait-0a66e4" alt="工具">
</p>

把**本机 MSP 网络上每个节点**的工具暴露成 DeepSeek Harness 工具，agent 直接调用。

[English](README.md) | 中文

```
agent ──(DSH tool)──> dsh-msp ──(MSP/TCP, 每节点一条连接)──> gateway / notchpeninsula / …
                                                                  └─(MCP/WS)─> ESP32
```

本仓库从 hxh230802 以 MIT 许可证发布的 [dsh-msp 0.5.0](https://www.npmjs.com/package/dsh-msp/v/0.5.0) 恢复，包含 `lib/` 下可运行的 JavaScript 和 DSH 配置。原 TypeScript、测试脚本及 Git 历史未能恢复。npm 发布记录标注的原提交为 `e38d53a64bd5d674f568fef3275cea0d0e52359d`。许可证见 [LICENSE](LICENSE)。

## 装

```bash
# 从 npm 装
dsh plugin --profile <profile> add dsh-msp@0.5.0 --ignore-workspace-root-check

# 从本地检出装
dsh plugin --profile <profile> add /path/to/dsh-msp --ignore-workspace-root-check

# 按 tag 固定版本（除了作者本人，建议都这么装：跟分支装意味着任何提交都算已发布）
dsh plugin --profile <profile> add github:msp-world/dsh-msp#v0.5.0-recovered --ignore-workspace-root-check
dsh --profile <profile> --dump-config | grep -A8 'id: dsh-msp'   # 确认配置树里有这行
```

**host 侧插件，改完要重启 GUI 才生效**（刷新页面不算）。卸载：
`dsh plugin --profile <profile> remove dsh-msp`
（装的是 GitHub／本地版本则用 `remove dsh-msp`）。

## 配

`cordis.patch.yml`（装成 profile 依赖后自动并进配置树）：

```yaml
- insert:
    - id: dsh-msp
      name: dsh-msp
      config:
        nodesDir: ~/.msp/nodes
        includeNodes: []        # 非空 = 只连这些节点（白名单）
        excludeNodes: []        # 黑名单，例如 [test.node1, demo_signals]
        toolPrefix: msp_
        discoveryMs: 3000       # 发现目录扫描间隔
        callTimeoutMs: 30000
        retryMs: 3000           # 单节点断开后的重拨间隔
        staleAfterMs: 30000     # 租约：超过这么久没续租的声明视为已死
        maxPeers: 16
        a2aEnabled: true        # 把对端宣告的 msp/a2a 技能暴露成 DSH 工具
        a2aTimeoutMs: 120000    # 单次 A2A 调用等待上限
        verbose: false
```

## 行为

- **每个节点一条连接**：按发现目录里的租约跟踪所有新鲜节点（> `staleAfterMs` 未续租
  的声明直接忽略——这就是 MSP 的"崩溃自动消失"）。
- **工具名 = `msp_<节点>_<工具>`**：节点 id 归一化成 `[a-z0-9_]`；若工具名本身已带
  该前缀则不重复拼（`notchpeninsula_hellomsp_echo` → `msp_notchpeninsula_hellomsp_echo`）。
- **断开 ≠ 摘除**：socket 断了工具仍在（否则模型手里的工具名会跳变），调用返回
  「未连接」；只有**租约过期**（节点真的没了）才摘掉那组工具。
- **清单跟随**：节点推 `MANIFEST_UPDATE`（设备上线/掉线、工具增删）时按名字 diff，
  不重启会话。
- **错误即值 → 抛错**：MSP 的 `ToolResult(error=...)` 在 DSH 侧表现为 `throw`。
- 零依赖：MSP 客户端在 `lib/msp.js` 里自带，不引 npm 包。
- **每个进程一个唯一 node id**：插件以 `dsh-msp-<8hex>` 加入网络，启动时随机生成。
  不能写死 `dsh-msp`——对端的连接表**按 node id 为键**（`connections[peer_id] = conn`），
  握手去重还按 id 比较决定方向，两个进程报同一个 id 在对端眼里就是"同一个 peer 的两条
  连接"，后连的踢掉先连的，两边都抖。两个 DSH 窗口、两个 profile、或同机再跑一个 DSH
  都会撞上。需要**稳定身份**（比如对端按 id 做白名单）时在配置里写 `nodeId`。

## 界面（client 半端）

装好并重启后，左侧栏会出现一个 **MSP** 图标，点开是一整页：

| 区块 | 内容 |
|---|---|
| **节点/工具关系图** | 中心是本插件，外围每个 CIRCLE 是一个 MSP 节点；圆的大小随工具数增长，圈内数字是工具数。**连线的含义见下节** |
| **权限与工具** | 每个节点一行：状态点、地址、启用/禁用按钮、该节点宣告的工具（含参数名，hover 看描述）。点"已启用"→ 断开该节点并摘掉它的工具 |
| **通知开关** | 三个独立开关：有操作等我确认 / 模型在问我问题 / 任务完成（仅长任务） |
| **最近调用** | 时间 / 节点 / 工具名 / 耗时或错误，来自 host 侧记录的最后 40 条 |
| **发现目录** | 声明文件里的全部节点与租约年龄（含过期未清理的） |

### 连线是怎么来的

MSP **没有 gossip**：`HELLO` 只交换能力清单，协议里没有"你的邻居是谁"这种查询，一个节点永远只看得见自己的边。所以图里每条线都要标明出处：

| 线 | 含义 | 依据 |
|---|---|---|
| **实线（蓝）** | 我们连上了它 | 自己的连接表 —— 事实 |
| **绿线** | 两个对端彼此相连 | 对端自报（它的 `ping`/`status` 之类工具回了一个 peers 列表） |
| **虚线（灰）** | 两个对端很可能相连 | 推断：同一个发现目录、且都连上了我们 |

最后一种是猜的，所以画成虚线。探测本身很便宜但要节流（`topologyProbeMs`，默认 30 秒），
而且只使用名字看起来只读（`ping` / `status` / `info` / `health` / `peers` / `topology`）
且**没有必填参数**的工具。

数据通路：host 注册四条路由，页面每 2 秒轮询一次。

```
GET  /msp/state   → { ok, peers[], calls[], discovered[], policy, notify, graph }
GET  /msp/graph   → { ok, nodes[], edges[], stats }   只看拓扑，每条边带出处
POST /msp/node    → { nodeId, enabled }   改权限，立刻重连/断开
POST /msp/notify  → { key, enabled }      或 { approval|question|turnEnd: boolean }  开关通知
```

## 通知开关（用户可关）

三个场景各一个开关，面板上直接点：

| 开关 | 触发事件 | 说明 |
|---|---|---|
| 有操作等我确认 | `approval/asked` | 审批被挂起时弹 |
| 模型在问我问题 | `tools/pre-execute` 且工具是 `ask_user_question` | 弹问题原文 |
| 任务完成 | `turn/end` | 仅本轮 ≥ `turnEndMinMs`（默认 20s）时弹，避免刷屏 |

**优先级**：面板里点过的选择 > `cordis.patch.yml` 里的 `notifyOn*` 默认值。
选择落在 `~/.dsh/dsh-msp/notify.json`，重启后保持——否则每次重启都把用户关掉的
提醒又打开，开关就没意义了。文件缺失/损坏时退回默认值，不会拖垮插件启动。

通知走的是 MSP 的 `notify`：host 直接调节点，**不经过模型、不烧 token、不占回合**。

### 为什么是「公告 + 投递」两条通道

MSP 的 `signal` 是**公告**（我已经做了 X），工具是**命令**（请你做 X）。对端宣告的
信号 `notify.toast.raised` 描述是"系统通知**到达**"——过去式的观察事件，往里面
publish 等于谎报"一条 toast 已经到了"，而且接收方没有匹配 handler 时会静默丢弃
（协议如此，不向未授权对端回错）。

所以拆成两段，各用对的通道：

| 通道 | 机制 | 语义 | 谁在用 |
|---|---|---|---|
| **公告** | `publish("dsh.attention.requested")` | 发完即忘、广播、可多方订阅 | 手机推送、灯、日志、另一个 agent |
| **投递** | `callTool("notify")` | 1:1、要结果、真的弹窗 | 用户 |

```yaml
signalPath: dsh.attention.requested
useSignal: true    # 只公告：useTool: false
useTool: true      # 只投递：useSignal: false
```

公告失败不拖累投递（反之亦然）：信号是旁路，弹窗才是目的。

**图标是内联 base64**，不是运行期读文件。`lib/icon.js` 里存着 64×64 PNG 的 base64
（11.9KB），`assets/` 下保留同名 PNG 作为源图。这样做的原因：运行期读盘引入一整套
失败面——包被复制/挂载到别处、相对路径算错、Windows 上 `new URL().pathname` 给出
`/F:/...` 前导斜杠（这个坑踩过一次，图标会**静默**变成 null）。

```yaml
notifyIcon: true                    # 默认：用内联 base64
notifyIconPath: C:/path/to/x.png    # 覆盖：才去读文件，读不到自动退回内置图
# notifyIcon: false                 # 完全不带图标
```

`/msp/state` 的 `notifyIcon` 会告诉你图标从哪来：`{ok, source: "embedded"|"file"|"disabled", chars}`。

原图（源文件）：`assets/notify-icon-64.png`。MCP content 块里
`annotations.role = "icon"` 的 image 块会被对端当成通知图标（对端回报
`"icon": "内联图(N 字符)"` 即表示收到了）。换图两种方式：

```yaml
notifyIcon: true
notifyIconPath: C:/path/to/your.png   # 绝对路径覆盖内置图
# 或者 notifyIcon: false 完全不带图
```
节流默认 3 秒（同标题），节点没连上时自动找别的有 `notify` 能力的节点。

浏览器半端是 CJS bundle（`src/client.ts` 编译出的 `lib/client.js`，`window.__ModuleLoader__.load`
包装，`react` 由宿主 `require` 提供）；**装插件的人不需要构建工具链**（产物已入库）。

## 自带工具

| 工具 | 作用 |
|---|---|
| `msp_status` | 每个节点的连接状态、端点、已暴露的工具/A2A 技能；发现目录里的全部节点（含租约年龄）；通知开关、钩子计数、图标状态、长任务状态 |
| `msp_call_wait` | 调一个工具并等它完成：先等完成信号，信号不来则轮询状态工具兜底；窗口到期返回 `pending` 句柄 |
| `msp_a2a` | A2A 控制面：列 agent/技能、取名片、发任务、查任务、取消任务；`input-required` 后带 `taskId` 继续 |
| `msp_<节点>_a2a_<技能>` | 对端宣告的每个 A2A 技能一个工具，参数就是技能的 `inputSchema` |

## 长任务（`msp_call_wait`）

模型看到的是**同步调用**，麻烦的部分在 host 里：

```
msp_call_wait {node:"gd3", tool:"add_task", args:{urls:[...]}, waitMs:25000}
  → {status:"completed", via:"signal", taskId:"tsk_…", result:{files:[…]}}     ← 窗口内完成

  → {status:"pending", taskId:"tsk_…"}                                          ← 到期未完成
```

三层，按优先级：

| 层 | 作用 | 为什么需要 |
|---|---|---|
| **完成信号**（`task.completed` 等） | 快路径，毫秒级返回 | 订阅的意义所在 |
| **轮询**状态工具（`get_task`） | 兜底 | 信号没有保留语义、可能未授权（发布方用 `grant_sub` 卡收件人）、断线期间的会丢 |
| **窗口后转后台观察** | 卡片继续活着 | 长下载不能卡住一个回合 |

因为轮询始终并行在跑，**"不知道哪条信号代表完成"是性能问题，不是正确性问题**——最坏只是慢几秒。

**绑定怎么学到**：节点的 manifest 本来就列出了信号路径，插件全部订上，再用启动工具返回的句柄去匹配观测到的 payload——第一次出现的、含该句柄的事件即确认映射，然后缓存到 `~/.dsh/dsh-msp/bindings.json`。命名启发（`completed` / `failed`）给第一次尝试做先验。**节点作者什么都不用声明。**

**窗口到期后**继续在后台观察；完成时追加一条记录（`msp_status` 可见）并复用通知通道弹一下。

注意：`gd3` 这类节点**没有进度信号**（只有 `task.added` / `status` / `completed` / `failed` / `removed`），所以进度不会流进对话——面板能看到，模型看到的是最终结果。

## 信号进对话（`signals`，实验）

默认关闭。打开后，命中规则的 MSP 广播信号会被路由进指定会话，作为**一行上下文**出现
（`source.kind = "plugin:dsh-msp"`、`form = "notice"`），不是用户输入的气泡；
（会话格式 v4 起要求「生产者自有的 source kind」，通用的 `kind: "plugin"` 会被落盘拒绝）
模型看到的是带 `【外部信号·非用户指令】` 前缀的摘要。

```yaml
signals:
  inbound: true
  rules:
    - match: "sensor.soil.**"   # 通配：* 恰好一段，** 零到多段
      session: "<会话 id>"
      deliver: context          # context | step | turn
      throttleMs: 2000          # 同一规则的最小投递间隔
```

`deliver` 三档，区别是**要不要唤醒模型**：

| 值 | 行为 | 代价 |
|---|---|---|
| `context`（默认） | 排进目标会话的收件箱，下一次交互顺带带上 | 不唤醒，不额外烧 token |
| `step` | 插到最近的步边界并立即唤醒 | 唤醒一次，可能追加一段推理 |
| `turn` | 独占一个新回合 | 唤醒 + 独立回合，最贵 |

静默投递（`context`）在会话**空闲时不会立刻显示**：它停在收件箱里，等这个会话下一次
发消息/跑一轮才被带进时间线。要立刻看到并让模型处理，选 `step` 或 `turn`。

- 未命中任何规则的信号直接丢弃，不进对话。
- 投递走 `agent.inject`：不唤醒模型、不开新回合；空闲会话要等下一次交互才会带上。
- **可以在 MSP 面板里配**：开关、规则表（增删）、目标会话下拉、以及「最近见过的信号」候选
  （点一下就填入匹配模式）。保存写到 `~/.dsh/dsh-msp/signals.json`，**优先于** profile 里的
  `signals` 段——否则重启会把用户删掉的规则装回来。
- 诊断看 `/msp/state` 的 `signals` 字段（`received` / `injected` / `dropped` / `lastDrop`）。
- 阶段 1 没有卡片 UI，也没有唤醒型投递；卡片与按钮回写见
  [`docs/design/signal-injection.md`](docs/design/signal-injection.md)。

## A2A（原生 `msp/a2a`）

如果对端启用了 MSP 的 **A2A 原生模式**（`Preset.A2A_PEER`，或
`node.register_pattern("msp/a2a")` 后 `@node.a2a.skill(...)` 注册技能），它会把
Agent Card 放进清单的 `patternMetadata["msp/a2a"]`。插件**只读握手时已经交换过的
这张名片**（不发额外往返），把每个技能投影成 `msp_<节点>_a2a_<技能>` 工具：

```
msp_agent_a_a2a_report {topic: "Q3 财报"}
  → state: TASK_STATE_COMPLETED
    taskId: task-…
    --- artifact: result ---
    报告正文……
```

它走的是 **MSP 信号 + `pattern: "msp/a2a"`**：没有 HTTP、没有 JSON-RPC、不依赖
官方 `a2a-sdk`。要接官方生态（Inspector / TCK），那是 MSP 侧适配器的事，与插件无关。

| 能力 | 入口 |
|---|---|
| 发现可用 agent / 技能 | `msp_a2a {action:"list"}` |
| 取对端名片（含 `inputSchema`） | `msp_a2a {action:"card", agent:"agent-a"}` |
| 发任务（默认阻塞到终态/中断态） | 技能工具，或 `msp_a2a {action:"send", agent, skill, text, args}` |
| 立即返回、稍后查 | 加 `wait:false`，再 `msp_a2a {action:"get", agent, taskId}` |
| 继续 `input-required` 的任务 | `msp_a2a {action:"send", agent, taskId, text:"…"}` |
| 取消 | `msp_a2a {action:"cancel", agent, taskId}` |

**语义要点**：

- **默认阻塞**：技能工具等到 `TASK_STATE_COMPLETED` / `FAILED` / `CANCELED`，
  或 `INPUT_REQUIRED` / `AUTH_REQUIRED` 才返回；超上限（`a2aTimeoutMs`）报错。
- **中断是正常返回**：拿到 `input-required` 不是失败，用 `msp_a2a send` 带同一个
  `taskId` 续跑即可（工具输出里会直接给这句提示）。
- **错误即值 → 抛错**：与 `msp_<节点>_<工具>` 一致，A2A 的 `{error:{code,message}}`
  在 DSH 侧表现为 `throw`。
- 对端没宣告 `msp/a2a` 时**不会**合成名片，也就不会有 `*_a2a_*` 工具——避免模型
  看到一堆根本调不通的「技能」。
- 与 `msp_call_wait` 的分工：后者解决「普通工具是异步的、完成信号怎么等」；
  前者是另一套任务模型（A2A 的 Task/Artifact/状态机）。两者可以同时用。

**外部 A2A agent（备选）**：不在 MSP 发现目录里、但实现了标准 A2A（HTTP JSON-RPC）的服务，
才用配置显式列出：

```yaml
a2aAgents:
  - name: onethu
    url: http://127.0.0.1:8790/
```

**面板里能分清谁是谁**：宣告了 `msp/a2a` 名片的节点会在拓扑图里带蓝色 `A2A` 标注、节点 id 变蓝；
节点卡片上有 `A2A ×N` 徽标和 `a2a:<技能>` 芯片，`/msp/state` 的 `peers[]` 带
`agent: true` + `a2aSkills[]`，`msp_status` 同样可见。

OneTHU 优先走**原生 msp/a2a**：它的插件自己写 `~/.msp/nodes/onethu.json`，本插件按租约
自动发现，`a2aAgents` 留空即可。HTTP agent 每 60s 拉一次名片，技能注册成
`msp_<agent>_a2a_<技能>`；两条通道同名工具会冲突，二选一。OneTHU 侧实现见
[`onethu-a2a`](../../OTHERS/OneTHU/plugins/onethu-a2a/README.md)。

## 验证分发内容

运行 `npm pack --dry-run --ignore-scripts` 检查打包清单。集成检查可按上文把插件装入 DSH profile，并查看合成后的配置。

## 已知边界

- 只做 `request-reply`（工具调用），**不订阅 MSP 广播**——MSP 的 `signal` 被忽略，
  所以 `notify.*`、`media.track.changed` 这类信号不会推进模型上下文。
- 工具 schema 变化但名字不变时不会重注册（避免打断会话）；节点重连才会拿到新 schema。
- A2A 技能工具是**阻塞、非流式**的：`a2a_event` 通道已接好但工具不消费事件流，长任务
  应当用 `wait:false` 启动、再用 `msp_a2a {action:"get"}` 轮询；push 配置也未暴露给 DSH。
- 无鉴权：MSP 本机自组网的信任模型是"传输可达即信任"，跨机请自行加隔离。
