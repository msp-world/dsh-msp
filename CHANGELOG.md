# Changelog

本文件记录 dsh-msp 的用户可见变化，格式遵循
[Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.5.0] - 2026-11-23

**信号进对话**：MSP 网络上的广播信号可以按规则投递进指定会话，作为结构化上下文参与对话，
而不是弹一条通知或塞成用户输入。

### 新增

- **信号注入（默认关闭）**：订阅 MSP 广播信号，命中规则的按 `glob` 路由到指定会话，
  以 `source.kind = "plugin:dsh-msp"`、`form = "notice"` 落成一行上下文；
  模型看到带 `【外部信号·非用户指令】` 前缀的摘要，界面上不出现用户气泡。
- **三档投递方式**，区别是是否唤醒模型：
  - `context`（默认）：排进收件箱，下一次交互顺带带上，不额外消耗 token；
  - `step`：插到最近的步边界并唤醒；
  - `turn`：独占一个新回合。
- **面板可视化配置**：MSP 面板新增「信号路由（进对话）」区块——总开关、规则增删、
  目标会话选择（显示会话标题、标出当前会话、可一键填入当前会话）、投递方式、节流间隔。
- **信号路径候选**：路由顺手记录「最近见过的信号路径」（只存路径、节点、次数与 payload 键名），
  面板里点一下即可填入匹配模式。
- **配置持久化**：面板保存写到 `~/.dsh/dsh-msp/signals.json`，**优先于** profile 的 `signals`
  配置段，避免重启后被配置种子覆盖回旧规则。
- `/msp/state` 新增 `signals`（收/投/丢计数、最近丢弃原因、最近一次投递）、`signalConfig`、
  `observedSignals`、`sessions` 字段，一行 `curl` 即可诊断信号卡在哪一步。

### 变更

- 包名恢复为 `dsh-msp`（与 profile 链接、patch 行一致）。
- 新增 `GET/POST /msp/signals`：读取与整份覆盖式保存路由配置，坏规则返回 400 与逐条原因。

### 修复

- **启动失败**：包名改成 scoped 后，profile 的链接目录仍是 `dsh-msp`，宿主按清单 name
  解析不到模块（`web boot: import failed`），同一份 client bundle 又被两个名字各加载一次
  （`duplicate factory registration`）。包名、patch 行、安装文档统一回 `dsh-msp`。
- **注入后只出现「本轮运行失败」**：会话格式 v4 要求「生产者自有的 source kind」，
  通用的 `kind: "plugin"` 会被落盘拒绝；改用 `plugin:dsh-msp`，不再携带已退役的 `plugin` 字段。
- **面板报 `Unexpected end of JSON input`**：5 处 `res.json()` 改为先读文本再解析，
  空响应体或非 JSON 时给出带端点与状态码的错误（路由未注册、宿主重启中都会踩到）。

### 说明

- 0.4.0 及更早版本未维护本文件；当时的改动见 git 历史。
- 时间线内的自定义卡片 UI 尚未实现：宿主把所有插件注入消息统一归到 `context` 节点，
  第三方无法覆盖该渲染路径（见 `docs/design/signal-injection.md`）。

[0.5.0]: https://github.com/hxh230802/dsh-msp/releases/tag/v0.5.0
