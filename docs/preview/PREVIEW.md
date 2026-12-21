# Termexo Fleet · Preview v0.1 产品与技术预览手册

> **本地优先的 AI 编程舰队指挥中枢** — 基于 [Termexo](https://github.com/gemron/Termexo) MCP 构建，统一调度单台或多台 Termexo 实例，按任务难度（`L1–L4`）智能路由账号与模型，支持父 Agent 在独立 Git Worktree 中自主派生子 Agent，并提供本地效能账本与多通道告警。

---

## 一、核心定位与设计哲学

| 设计原则 | 工程落地说明 |
| --- | --- |
| **零黑盒透明执行** | Fleet 不在后台私自调 API 跑黑盒循环；所有主任务、DAG 节点与子 Agent 均真实运行于 Termexo 的原生 PTY 终端与任务看板中，随时可通过侧滑终端抽屉旁观或直接回复接管。 |
| **L1–L4 难度驱动路由** | 按任务复杂度分级调度：`L1 闪电`（省钱/轻量改动）、`L2 标准`（日常研发与单测）、`L3 攻坚`（架构重构与并发）、`L4 异构审`（强制跨模型家族交叉审查）。 |
| **自主蜂群 + 工程硬护栏** | 内置本地反向 MCP 引擎（`127.0.0.1:7425/mcp`），通过 Termexo 任务级 `mcpProfileIds` 按需挂载；模型可自主提交 DAG 计划或派生子 Agent，并受最大递归深度、最大并发、总派生预算、重复目标去重与 Git Worktree 隔离保护。 |
| **多机算力网与标签亲和** | 同时接入本机、局域网/Tailscale VPN（受控私网 Host 防护 + 可选自签名 TLS）与远程中继 Termexo；连接前可一键探测 RTT 延迟与目标能力，按 `#windows / #macos / #gpu` 标签智能分派。 |
| **自动容灾与效能账本** | 自动识别 `429 限流`、`402 余额不足`、`422 模型异常`、`AuthExpired` 与 `WaitingApproval`，5 分钟槽位冷却 + 跨号跨机故障转移 + 失败自动升档（`L1 → L2 → L3`）；本地 SQLite 量化成本节省并联动飞书 / 企微 / Slack / 微信告警。 |

---

## 二、系统架构与模块划分

```mermaid
flowchart LR
    User["开发者 / 指挥官"] --> UI["Termexo Fleet 桌面端<br/>Angular 22 + Tailwind 4 + Tauri 2"]
    UI --> Core["Rust 控制大脑<br/>Router · Orchestrator · SQLite · OS Keyring"]
    Core -->|"正向 MCP (Streamable HTTP + Bearer)"| NodeWin["Windows 主力机<br/>Termexo Local :7421"]
    Core -->|"受控 LAN / Tailscale VPN"| NodeMac["Mac Studio 构建机<br/>Termexo LAN :7421"]
    NodeWin -.->|"反向 MCP :7425/mcp<br/>fleet_submit_plan / fleet_spawn_subagent"| Core
    NodeMac -.->|"实时终端输出 & 任务状态同步"| Core
    Core --> Alerts["多通道告警<br/>Webhook (飞书/企微/Slack) + Termexo 微信联动"]
```

| Crate / 目录 | 职责边界 |
| --- | --- |
| `crates/fleet-protocol` | 跨层领域模型：`FleetNode`、`AccountModelSlot`、`Mission`、`MissionTask`、`NodeProbeResult`、`ExecutionRecord`、`FleetAnalytics`、`NotificationSettings` |
| `crates/fleet-connector` | Streamable HTTP Termexo MCP 客户端、能力自动发现与版本兼容降级、`probe()` 探测、`classify_terminal_output` 信号分类、`wechat_notify` 桥接 |
| `crates/fleet-router` | `L1–L4` 难度评估、三档路由评分（`cost`/`balanced`/`quality`）、跨机标签亲和与并发均衡、L4 异构模型家族排除 |
| `crates/fleet-orchestrator` | DAG 拓扑 Kahn 环路校验、阶段分层、上游交接摘要构建、子 Agent 护栏校验、Git Worktree 自动化管理 |
| `crates/fleet-mcp-server` | Axum 反向 MCP 服务（`127.0.0.1:7425/mcp`），强制 Bearer 令牌校验并暴露 7 个编排工具 |
| `src-tauri` | Tauri 2 桌面运行时、SQLite 持久化、OS Keyring 凭据存储、3 秒后台状态同步与多通道告警分发 |
| `apps/desktop-ui` | Angular 22 指挥舱：6 大核心视图、`Ctrl+K` 命令面板、实时路由预判条、右侧滑出式终端抽屉 |

---

## 三、反向 MCP 7 工具契约

| 工具名 | 调用方 | 关键参数 | 护栏与返回 |
| --- | --- | --- | --- |
| `fleet_list_nodes` | Planner / Worker | `parent_token` | 返回在线节点、OS 标签、并发上限与工作区列表 |
| `fleet_submit_plan` | Planner | `parent_token`, `steps[]` | Kahn 环路校验后落盘 DAG 并立即派发首阶段就绪节点 |
| `fleet_spawn_subagent` | 父 Agent | `parent_token`, `title`, `goal`, `difficulty?`, `isolate_worktree?` | 强制深度/并发/总预算/去重护栏，默认创建 `fleet/<id>` 隔离 Worktree |
| `fleet_list_subagents` | 父 Agent | `parent_token` | 返回当前父任务下全部子 Agent 的状态、节点、模型与分支 |
| `fleet_wait_subagents` | 父 Agent | `parent_token`, `subagent_ids[]`, `timeout_secs?` | 阻塞等待子 Agent 终态，返回 `resultSummary` 与 `diffStat` |
| `fleet_message_subagent` | 父 Agent | `parent_token`, `subagent_id`, `message` | 向子 Agent 所在 Termexo 实时 PTY 发送补充指令 |
| `fleet_cancel_subagent` | 父 Agent | `parent_token`, `subagent_id` | 停止远端 Termexo 任务并回收并发槽位 |

---

## 四、桌面使用指南

这些截图来自浏览器预览，使用内置演示数据。实际执行请在桌面端连接 Termexo。未下发的目标、终端回复草稿和未保存的通知设置只保留在当前窗口中。

### 从一个项目开始

1. 在 Termexo 打开项目，进入「设置 → AI 操控（MCP）」。在 Fleet 点「连接 Termexo」，粘贴导出的 JSON 或 Codex 配置，也可以分别填写地址和令牌。
2. 点击「测试连接」，核对权限和工作区，再点「保存并连接」。连接远程机器时，确认地址能从当前电脑访问。远程导出配置里的 `127.0.0.1` 需要替换为对端地址，已配置端口转发时可保留本机端口。
3. 打开「节点管理」，搜索工作区名称或路径。点选工作区会回到工作台，已有的任务目标会保留。打开多个同名项目时，请核对完整路径。

![连接 Termexo，选择连接方式并测试](./screenshots/09-connect.png)

| 在节点卡片上看到 | 可以做什么 |
| --- | --- |
| 在线且可用账号为 0/0 | 在该节点的 Termexo 配置模型与账号，再点「同步」。点「可用账号」也能单独同步该节点。 |
| 账号需要处理 | 点「查看异常」定位需要重新登录、限流或禁用的账号。冷却结束后可用状态会自动更新。 |
| 并发已满 | 等正在运行的任务结束，或选择另一台有空闲账号的机器。 |
| 离线或权限受限 | 核对地址、连接与 MCP 权限，再同步。编辑地址后需要重新输入令牌。 |

![节点管理中的工作区、账号和并发状态](./screenshots/05-fleet-topology.png)

### 选择如何执行

| 工作流 | 适合的任务 |
| --- | --- |
| 开发流水线 | 按实现、测试和跨模型审查的顺序完成开发。 |
| 多机协作 | 由你选择每台机器的工作区和分工，分别收取结果。 |
| 自动规划 | 由规划官读代码、拆解依赖并安排执行。先按提示在 Termexo 配置 Fleet MCP。 |
| 自主执行 | 交给一个主 Agent，允许它在设定的上限内按需派生子任务。 |

写清目标、范围和验收标准。下发前点击预计使用的模型，核对机器、路径和账号。实际下发时 Fleet 会重新检查可用资源。套用模板、复用目标或清空输入后，可用「恢复上次输入」找回上一份草稿。

![任务工作台和执行进度](./screenshots/01-mission-deck.png)

**多机协作**只需要写一次共同目标。勾选机器后核对项目路径，可为每台机器补充分工。各机分别操作自己的文件，Fleet 不会同步代码或合并修改。验证相同版本前请先核对提交号。

如果一台机器未启动，先同步并核对远程看板，再点「重试此项」。已启动的机器不用重跑。结束后可「复制汇总」对照各机回复，或「复用分工」开始下一份草稿，复用不会自动执行。详见[两台机器上的协作检查](../multi-node-check.md)。

![共同目标和每台机器的分工](./screenshots/10-multi-node.png)

### 查看进度与处理待办

在「Agent 协作树」中展开任务，查看分支、执行机器和并发占用。搜索会临时展开命中项，清除搜索后恢复先前的折叠状态。

![Agent 协作树](./screenshots/03-swarm-tree.png)

「待办收件箱」可按审批、输入或异常筛选。输入待办和终端抽屉共享同一台机器、同一终端的回复草稿。按 `Enter` 发送手写内容，点快捷回复会直接发送该条文字。遇到审批先核对原始命令与工作区，再选择允许或拒绝。若界面未识别出完整命令，请按终端原文处理。

在终端里按 `Ctrl+F` 查找原文。`Enter` 和 `Shift+Enter` 切换匹配项，`Esc` 先退出查找，再按一次关闭终端。查找时暂停自动刷新。读取失败时保留上次输出，可直接重试。

![终端查找与回复](./screenshots/02-terminal-drawer.png)

### 试算模型、查看记录和配置通知

在「模型与路由」输入描述，切换偏好比较候选模型。「带入工作台」只更新目标和偏好，保留当前工作区。试算使用全局可用账号，工作台还会结合标签、工作流和项目路径重新判断。

![模型与路由试算](./screenshots/04-routing-ladder.png)

「运行统计」按记录汇总成功率、耗时和相对成本。成本使用估算单位 u。筛选失败或已升档的记录，点击仍有关联任务的标题即可回到工作台。

![运行概览和执行记录](./screenshots/06-analytics-notify.png)

「通知设置」中选好渠道和事件后点「保存设置」。修改后可点「还原」放弃更改。「保存并测试」会先保存，成功后向已启用的渠道发送测试消息。Webhook 地址默认隐藏。

![通知渠道与触发事件](./screenshots/08-notifications.png)

### 快捷操作

| 按键 | 作用 |
| --- | --- |
| `Ctrl+K` | 搜索任务、终端、节点或工作区路径，用方向键选择，按 `Enter` 打开。 |
| `Alt+1` 至 `Alt+6` | 按左侧导航顺序切换页面。 |
| `N` | 回到工作台继续编写。 |
| `/` | 聚焦当前页搜索框，支持组合多个关键字。 |
| `Ctrl+Enter` | 在标题、目标或分工输入框内下发任务。 |
| `[` | 收起或展开导航。 |
| `?` | 显示键盘帮助。单键快捷操作在输入框外生效。 |

![全局搜索与指令](./screenshots/07-command-palette.png)

### 复测桌面界面

安装项目依赖并准备 Playwright 与 Chromium 或 Edge 后，在仓库根目录执行 `npm run test:ui`。脚本构建前端，用独立浏览器上下文检查工作台、分工复用、终端查找、试算恢复、键盘焦点和六种尺寸下的触屏导航。需要更新本页截图时执行 `npm run test:ui -- --screenshots`。可用 `FLEET_BROWSER_PATH` 指定浏览器程序。

---

## 五、历史版本验证记录

- **Rust 全工作区单测与全链路真实 HTTP E2E**：**15/15 通过**（含 `full_phase3_live_http_e2e` 覆盖真实 HTTP 节点探测、反向 MCP 401 鉴权与 `fleet_submit_plan` / `fleet_spawn_subagent`、重复目标护栏拦截、429 冷却与 L1→L2 升档重试、L4 跨模型家族审查、真实 Webhook + `wechat_notify` 推送与 SQLite 账本统计）。
- **本机 Termexo 实机联调**：成功跑通真实 PTY 终端任务派发、3 跳容灾切换（`422 → 402 → OpenCode 2.2s 成功响应`）与实时终端交互闭环。
- **Windows 生产构建**：已通过 `npm run tauri:build` 输出 `NSIS (.exe)` 与 `MSI (.msi)` 双格式安装包并发布于 [v0.1.0-preview.1](https://github.com/gemron/Termexo-Fleet/releases/tag/v0.1.0-preview.1)。
