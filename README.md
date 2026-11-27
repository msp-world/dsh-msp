# dsh-msp

<p align="center">
  <a href="https://github.com/msp-world/dsh-msp/stargazers"><img src="https://img.shields.io/github/stars/msp-world/dsh-msp?style=flat&label=stars" alt="GitHub stars"></a>
  <img src="https://img.shields.io/badge/version-0.5.0-0a66e4" alt="Version 0.5.0">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/msp-world/dsh-msp?label=license" alt="License"></a>
  <a href="https://github.com/msp-world/dsh-msp/commits/main"><img src="https://img.shields.io/github/last-commit/msp-world/dsh-msp?label=last%20commit" alt="Last commit"></a>
  <img src="https://img.shields.io/badge/deps-0-brightgreen" alt="Zero dependencies">
  <img src="https://hits.sh/github.com/msp-world/dsh-msp.svg?label=visitors&color=0a66e4" alt="Visitors">
  <br>
  <img src="https://img.shields.io/badge/protocol-MSP-0a66e4" alt="MSP">
  <a href="https://pypi.org/project/msp-py/"><img src="https://img.shields.io/pypi/v/msp-py?label=msp-py&color=0a66e4" alt="msp-py on PyPI"></a>
  <img src="https://img.shields.io/badge/tools-msp_*%20%2B%20msp_call_wait-0a66e4" alt="Tools">
</p>

Expose the tools of **every node on your local [MSP](https://github.com/msp-world/msp-ts) network** as
DeepSeek Harness tools, so the agent can call them directly:

```
agent ──(DSH tool)──> dsh-msp ──(MSP/TCP, one connection per node)──> gateway / notchpeninsula / …
                                                                        └─(MCP/WS)─> ESP32
```

English | [中文](README.zh.md)

This repository restores the published MIT-licensed [dsh-msp 0.5.0](https://www.npmjs.com/package/dsh-msp/v/0.5.0) by hxh230802. It contains the runnable JavaScript in `lib/` and the DSH bundle. The original TypeScript, tests, and Git history were unavailable. The npm release records the original commit as `e38d53a64bd5d674f568fef3275cea0d0e52359d`. See [LICENSE](LICENSE).

## Install

```bash
# from npm
dsh plugin --profile <profile> add dsh-msp@0.5.0 --ignore-workspace-root-check

# from GitHub (the repo ships lib/ ready to run — no build step)
dsh plugin --profile <profile> add github:msp-world/dsh-msp --ignore-workspace-root-check

# pin an exact release (recommended for anyone but the author — tracking the
# branch means every commit is instantly "released")
dsh plugin --profile <profile> add github:msp-world/dsh-msp#v0.5.0-recovered --ignore-workspace-root-check

# from a local checkout (development; pnpm links, so edits are live)
dsh plugin --profile <profile> add /path/to/dsh-msp --ignore-workspace-root-check

# verify the row landed in the composed config tree
dsh --profile <profile> --dump-config | grep -A8 'id: dsh-msp'
```

This is a **host-side plugin: restart the GUI after changing it** (reloading the page is not enough).
Uninstall with `dsh plugin --profile <profile> remove dsh-msp`
(or `remove dsh-msp` if you installed the GitHub/local variant).

## Configure

`cordis.patch.yml` — merged into the config tree once the package is a profile dependency:

```yaml
- insert:
    - id: dsh-msp
      name: dsh-msp
      config:
        nodesDir: ~/.msp/nodes
        includeNodes: []        # non-empty => allowlist only
        excludeNodes: []        # e.g. [test.node1, demo_signals]
        toolPrefix: msp_
        discoveryMs: 3000       # discovery directory scan interval
        callTimeoutMs: 30000
        retryMs: 3000           # reconnect delay per node
        staleAfterMs: 30000     # lease: declarations older than this are dead
        maxPeers: 16
        a2aEnabled: true        # project peers' msp/a2a skills as DSH tools
        a2aTimeoutMs: 120000    # per A2A call wait budget
        verbose: false
```

## Behaviour

- **One connection per node.** Every fresh node in the discovery directory gets its own
  connection. Freshness comes from MSP leases: a declaration not renewed within
  `staleAfterMs` is ignored — that is MSP's "crashed processes disappear" property.
- **Tool name = `msp_<node>_<tool>`.** Node ids are normalised to `[a-z0-9_]`. If the tool
  name already carries that prefix it is not doubled
  (`notchpeninsula_hellomsp_echo` → `msp_notchpeninsula_hellomsp_echo`).
- **Disconnect ≠ removal.** A dropped socket keeps the tools (otherwise tool names would
  flicker under the model); calls return "not connected". Tools are only removed when the
  **lease expires** — i.e. the node is really gone.
- **Tools follow the manifest.** When a node pushes `MANIFEST_UPDATE` (device plugged in or
  removed, tools added or dropped) the plugin diffs by name and republishes — no session
  restart.
- **Error as value → throw.** MSP's `ToolResult(error=...)` surfaces as a thrown error, so
  the model reads the reason instead of treating an empty success as an answer.
- **Zero dependencies.** The MSP client is bundled in `lib/msp.js`; nothing is installed from npm.
- **Unique node id per process.** The plugin joins the network as `dsh-msp-<8hex>`, generated at
  startup. It cannot be a fixed `dsh-msp`: a peer keys its connection table **by node id**
  (`connections[peer_id] = conn`) and its handshake dedup picks a direction by comparing ids, so
  two processes reporting the same id look like one peer with two connections — the later one
  evicts the earlier and both end up flapping. Two DSH windows, two profiles, or a second DSH on
  the same machine would all collide. Set `nodeId` if you need a **stable** identity (for example
  when a peer allowlists you by id).

## UI (client half)

After a restart the left sidebar shows an **MSP** icon that opens a full page:

| Section | Content |
|---|---|
| **Node / tool graph** | Centre is this plugin, outer circles are MSP nodes; circle size grows with tool count, the number inside is that count. **Edges carry the evidence** — see below |
| **Permissions & tools** | One row per node: status dot, address, enable/disable button, and the tools it advertises (parameter names; hover for descriptions). Disabling drops the node and its tools immediately |
| **Notification switches** | Three independent toggles: approval waiting / question waiting / task finished (long tasks only) |
| **Recent calls** | Time / node / tool / duration or error, from the last 40 calls recorded host-side |
| **Discovery directory** | Every declaration file and its lease age (including expired ones nobody cleaned up) |

### What the edges mean

MSP has **no gossip**: `HELLO` exchanges a capability manifest, and there is no "who are your
neighbours" query. A node only ever sees its own edges. So every line in the graph states how it was
obtained, and the panel says which is which:

| Edge | Meaning | Source |
|---|---|---|
| **solid (accent)** | we are connected to it | our own connection table — fact |
| **green** | two peers are connected to each other | a peer self-reported it (its `ping`/`status` tool returned a peer list) |
| **dashed grey** | two peers are probably connected | inference: same discovery directory and both connected to us |

The last one is a guess and is labelled as such. Asking costs nothing but is rate limited
(`topologyProbeMs`, default 30 s); probes only use tools with read-only-looking names
(`ping` / `status` / `info` / `health` / `peers` / `topology`) that take no required arguments.

Data path: the host registers four routes, the page polls every 2 s.

```
GET  /msp/state   → { ok, peers[], calls[], discovered[], policy, notify, notifyIcon, hooks, graph }
GET  /msp/graph   → { ok, nodes[], edges[], stats }   topology only, with per-edge evidence
POST /msp/node    → { nodeId, enabled }   change permissions; reconnects/drops immediately
POST /msp/notify  → { key, enabled }      or { approval|question|turnEnd: boolean }  toggle notifications
```

The browser half is a CJS bundle (`lib/client.js`, compiled from `src/client.ts`, wrapped in
`window.__ModuleLoader__.load`, `react` supplied by the host) — **installing needs no build
toolchain**; the artifact is committed.
If the host does not expose the `slots` service, `apply` exits quietly: the panel is absent
but nothing else breaks.

## Notifications

Three switches, one per situation, toggled from the panel:

| Switch | Hooked event | Notes |
|---|---|---|
| Approval waiting | `approval/asked` | Fires when an approval is raised |
| Question waiting | `tools/pre-execute` with tool `ask_user_question` | Sends the question text |
| Task finished | `session/event` where `event.type === 'turn/end'` | Only if the turn ran ≥ `turnEndMinMs` (default 20 s) |

**Precedence:** the panel choice wins over the `notifyOn*` defaults in `cordis.patch.yml`.
The choice is persisted to `~/.dsh/dsh-msp/notify.json` and survives restarts — otherwise every
restart would silently re-enable what the user turned off. A missing or corrupt file falls back
to the defaults and never blocks startup.

Notifications go through MSP `notify`: the host calls the node directly, so **no model round
trip, no tokens, no turn consumed**.

### Why two channels: announce + deliver

In MSP a `signal` is an **announcement** ("X already happened") while a tool is a **command**
("please do X"). The peer's signal `notify.toast.raised` is described as *"a system notification
**arrived**"* — a past-tense observation. Publishing into it would claim a toast already exists,
and a receiver with no matching handler drops it silently (by design: errors are never returned
to unauthorised peers).

So the plugin splits the job:

| Channel | Mechanism | Semantics | Consumers |
|---|---|---|---|
| **Announce** | `publish("dsh.attention.requested")` | fire-and-forget, broadcast, many subscribers | phone push, LED, log, another agent |
| **Deliver** | `callTool("notify")` | 1:1, waits for a result, actually pops up | the user |

```yaml
signalPath: dsh.attention.requested
useSignal: true    # announce only: set useTool: false
useTool: true      # deliver only: set useSignal: false
```

A failed announcement never blocks delivery (and vice versa): the signal is a side channel,
popping up is the point.

### Icon

The notification icon is **inline base64**, not read from disk at runtime. `lib/icon.js` holds
the base64 of a 64×64 PNG (11.9 KB); `assets/` keeps the same PNG as the source image. Reading
a file at runtime brings a whole failure surface — package copied or mounted elsewhere, a
miscalculated relative path, and on Windows `new URL().pathname` yielding a `/F:/…` leading
slash (this one bit us once: the icon silently became `null`).

```yaml
notifyIcon: true                    # default: inline base64
notifyIconPath: C:/path/to/x.png    # override: only then is a file read; unreadable => fall back
# notifyIcon: false                 # no icon at all
```

`/msp/state` reports where the icon came from:
`{ok, source: "embedded"|"file"|"disabled", chars}`.

In the MCP content block, an image block with `annotations.role = "icon"` is used as the
notification icon (the peer echoes `"icon": "inline image (N chars)"` when it accepted it).
Throttling defaults to 3 s per title; if the preferred node is offline the notifier falls back
to any connected node that advertises `notify`.

## Tools shipped by the plugin

| Tool | Purpose |
|---|---|
| `msp_status` | Per-node connection state, endpoint and published tools/A2A skills; every node in the discovery directory with its lease age; notification switches, hook counters, icon status, long-task state |
| `msp_call_wait` | Call a tool and wait for it to finish: signal first, status polling as fallback, `pending` handle when the wait window expires |
| `msp_a2a` | A2A control plane: list agents/skills, fetch a card, send / get / cancel a task; resume an `input-required` task by `taskId` |
| `msp_<node>_a2a_<skill>` | One tool per A2A skill the peer advertises; parameters are the skill's `inputSchema` |

## Long tasks (`msp_call_wait`)

The model sees a **synchronous call**; the host does the hard part.

```
msp_call_wait {node:"gd3", tool:"add_task", args:{urls:[...]}, waitMs:25000}
  → {status:"completed", via:"signal", taskId:"tsk_…", result:{files:[…]}}

  → {status:"pending", taskId:"tsk_…"}     # window expired; completion is recorded later
```

**Three layers, in priority order:**

| Layer | Role | Why it exists |
|---|---|---|
| Completion **signal** (`task.completed` …) | fast path, millisecond return | the point of subscribing at all |
| **Polling** a status tool (`get_task`) | fallback | signals are not retained, may be unauthorised (a publisher gates delivery with `grant_sub`), and are lost while disconnected |
| **Background watch** after the window | keeps the card alive | a long download must not freeze a turn |

Because polling always runs in parallel, **not knowing which signal means "done" is a performance
problem, never a correctness problem** — worst case the call is a few seconds slower.

**How the binding is learned.** The node's manifest already lists its signal paths, so the plugin
subscribes to all of them and matches observers against the handle returned by the start tool: the
first event whose payload contains that handle confirms the mapping, which is then cached in
`~/.dsh/dsh-msp/bindings.json`. Naming heuristics (`completed` / `failed`) seed the very first
attempt. Nothing has to be declared by the node author.

**When the window expires**, the task keeps being watched in the background; on completion one
record is appended (visible in `msp_status`) and a notification fires through the same channel as
the other hooks.

Note: nodes such as `gd3` publish **no progress signal** — `task.added`, `task.status`,
`task.completed`, `task.failed`, `task.removed` only. Progress therefore cannot stream into the
conversation; the panel can show it, the model sees the final result.

## Signals into the conversation (`signals`, experimental)

Off by default. When enabled, broadcast MSP signals that match a rule are routed into one session
as **a single context row** (`source.kind = "plugin:dsh-msp"`, `form = "notice"`) —
not a user bubble. (Session format v4 requires a producer-owned source kind; the generic
`kind: "plugin"` is rejected on write.) The model sees a summary prefixed with `【外部信号·非用户指令】` ("external
signal, not a user instruction").

```yaml
signals:
  inbound: true
  rules:
    - match: "sensor.soil.**"   # * = one segment, ** = zero or more
      session: "<session id>"
      deliver: context          # context | step | turn
      throttleMs: 2000
```

`deliver` picks whether the model is woken up:

| Value | Behaviour | Cost |
|---|---|---|
| `context` (default) | Queued in the inbox, carried in on the next interaction | No wake-up, no extra tokens |
| `step` | Inserted at the nearest step boundary and the driver wakes | One wake-up, may add a reasoning segment |
| `turn` | Takes a turn of its own | Wake-up + separate turn, the most expensive |

`context` does **not** show up immediately in an idle session: it waits in the inbox until that
session next sends or runs a turn. Use `step` or `turn` when you want it handled right away.

- A signal matching no rule is dropped; nothing enters the conversation.
- **Configured from the MSP panel**: on/off, a rule table (add/remove), a session picker, a delivery
  mode, and candidates from "recently seen signals" (click to fill the match pattern). Saves go to
  `~/.dsh/dsh-msp/signals.json`, which **wins over** the profile's `signals` block — otherwise a
  restart would resurrect rules the user deleted.
- Diagnostics: the `signals` field of `/msp/state` (`received` / `injected` / `dropped` / `lastDrop`).
- No card UI yet: signals render as one context row. Cards and button write-back are described in
  [`docs/design/signal-injection.md`](docs/design/signal-injection.md).

## A2A (native `msp/a2a`)

When a peer enables MSP's **native A2A mode** (`Preset.A2A_PEER`, or
`node.register_pattern("msp/a2a")` plus `@node.a2a.skill(...)`), its Agent Card travels in
`patternMetadata["msp/a2a"]`. The plugin reads **only that card** — already exchanged during
the handshake, no extra round trip — and projects each skill into a
`msp_<node>_a2a_<skill>` tool:

```
msp_agent_a_a2a_report {topic: "Q3 revenue"}
  → state: TASK_STATE_COMPLETED
    taskId: task-…
    --- artifact: result ---
    The report body…
```

The wire is **MSP signals with `pattern: "msp/a2a"`**: no HTTP, no JSON-RPC, no dependency
on the official `a2a-sdk`. Bridging the official ecosystem (Inspector, TCK) is an adapter on
the MSP side; it has nothing to do with this plugin.

| Need | Entry point |
|---|---|
| Discover agents / skills | `msp_a2a {action:"list"}` |
| Fetch a card (incl. `inputSchema`) | `msp_a2a {action:"card", agent:"agent-a"}` |
| Send a task (blocks until terminal/interrupted by default) | the skill tool, or `msp_a2a {action:"send", agent, skill, text, args}` |
| Return immediately, poll later | pass `wait:false`, then `msp_a2a {action:"get", agent, taskId}` |
| Resume an `input-required` task | `msp_a2a {action:"send", agent, taskId, text:"…"}` |
| Cancel | `msp_a2a {action:"cancel", agent, taskId}` |

Semantics worth knowing:

- **Blocking by default.** Skill tools return on `TASK_STATE_COMPLETED` / `FAILED` /
  `CANCELED`, or on `INPUT_REQUIRED` / `AUTH_REQUIRED`; `a2aTimeoutMs` bounds the wait.
- **Interruption is a normal return.** `input-required` is not an error: resume with
  `msp_a2a send` and the same `taskId` (the tool output prints that hint).
- **Errors are values → throws**, same as `msp_<node>_<tool>`: A2A `{error:{code,message}}`
  surfaces as a thrown tool error.
- Peers that do **not** advertise `msp/a2a` get no synthetic card and therefore no
  `*_a2a_*` tools — the model never sees skills that cannot work.
- `msp_call_wait` and A2A solve different problems: the former waits on an ordinary tool's
  completion signal; the latter is A2A's Task/Artifact state machine. Both can coexist.

**External A2A agents** (standard HTTP JSON-RPC, not in MSP discovery) are a fallback:

```yaml
a2aAgents:
  - name: onethu
    url: http://127.0.0.1:8790/
```

For OneTHU prefer **native msp/a2a**: its plugin writes `~/.msp/nodes/onethu.json` and
`dsh-msp` discovers it by lease, so `a2aAgents` stays empty. HTTP agents are re-read every
60s and their skills become `msp_<agent>_a2a_<skill>`; running both channels produces
duplicate tool names, so pick one. OneTHU side:
[`onethu-a2a`](../../OTHERS/OneTHU/plugins/onethu-a2a/README.md).

**Telling agents apart in the panel**: nodes that advertise an `msp/a2a` card get a blue `A2A`
ring and label in the topology graph, plus an `A2A ×N` badge and `a2a:<skill>` chips on the
peer card. `/msp/state` exposes `peers[].agent` and `peers[].a2aSkills`; `msp_status` shows
the same.

## Check the distribution

Run `npm pack --dry-run --ignore-scripts` to inspect the distributable files. For an integration check, install it in a DSH profile and inspect the composed configuration as shown above.

## Known limits

- **Only `request-reply`.** MSP broadcasts (`signal`) are ignored, so `notify.*`,
  `media.track.changed` and friends never reach the model's context.
- A changed tool schema under an unchanged name is not re-registered (to avoid interrupting a
  session); a node reconnect picks it up.
- A2A skill tools are **blocking and non-streaming**: `a2a_event` is delivered by the client
  but not consumed by the tools, so a long task should be started with `wait:false` and polled
  with `msp_a2a {action:"get"}`. Push-notification configs are not exposed to DSH either.
- No authentication: MSP's trust model on a local network is "reachable means trusted".
  Isolate it yourself before crossing machines.

## License

MIT
