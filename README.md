# dsh-agent-message

[English](./README.en.md) | 中文

> DeepSeek Harness 的**跨会话 Agent 通信**插件：让运行在同一个进程里的不同 Agent 会话，像发消息一样互相收发信息。

![License](https://img.shields.io/badge/License-MIT-blue.svg)

---

## 这是什么

在 DeepSeek Harness 里，一个进程会同时挂着多个 Agent 会话。本插件给每个会话装上三个工具，让它们能互相"发消息"：

- 不知道目标 ID 时，让 Agent 按标题、创建目录和运行状态查找会话。已经用 `@` 选好目标时可以跳过查找。
- 找到后，**把消息投递到目标会话**——普通消息统一进入独立的新 turn；目标离线（进程重启后还没打开）时，插件通过 Session Controller 的公开 `resolveAgent()` 恢复会话后再投递，恢复出的 Agent 由 Harness 保持常驻；
- 需要时，可以**按需查询**某条消息的送达状态（排队中/已认领/被丢弃/未知），并单独查看目标是否正在运行，供监督场景使用。

典型场景：编排者 Agent 给开发 Agent 派活、两个 Agent 协作接力、主会话给测试会话发指令、监督者 Agent 盯梢多个 worker。

## 什么时候需要安装插件

Harness 0.4 的 Web 组合提供[原生跨会话工具](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-alpha.1/docs/user/session-control.zh.md) `session_send_message`，默认关闭。启用后，知道目标 ID 就能发送文本并获得入队 ID。只需要偶尔转告一句话时，可以直接用它。

如果开发会话正在跑测试，你可以用插件把下一项任务排到独立一轮，也可以立即纠正当前方向。之后凭消息 ID 查看这条消息是否被领取。安装插件后可以保持原生工具关闭。

| 需求 | Harness 原生 `session_send_message` | 本插件 |
|---|---|---|
| 目标正在工作 | 在下一个输入边界介入 | 默认另起一轮，也可选 `steer` 或 `inject` |
| 目标离线 | 恢复后投递 | 默认 `followup` 恢复后投递 |
| 跟踪投递 | 返回入队 ID | 支持重启后查回执、从消息跳回发送方 |
| 控制互发 | 允许子代理向普通会话发送 | 仅限独立会话，每对会话双向合计 60 秒最多 10 条 |

两者都在同一个 Harness 进程内通信。消息入队或被领取都无法证明对方已读、已回复或已完成任务。

## 功能

| 能力 | 说明 |
|---|---|
| `list_peer_agents` | 筛选其他独立会话。排除当前会话、归档会话和真实子代理，保留普通分叉。 |
| `send_agent_message` | 给指定会话 ID 发消息；默认使用 `followup` 创建独立的新 turn，离线时自动恢复后投递；显式支持 `followup`、`inject`、`steer` |
| `check_delivery` | 按需查询本会话发出的消息回执（pending/claimed/discarded/unknown）；发送成功时先返回 accepted，接纳前失败由工具错误表示；指定消息 ID 时支持重启后恢复查询 |
| Harness 原生 `@` 会话引用 | 直接复用 Harness 的结构化 Session Reference；选择后当前 Agent 获得稳定 Session ID 和一份有界、只读、标记为不可信的会话快照。引用本身不会发送消息或唤醒目标 |
| 可见的 Agent 消息来源 | relay 仍保留真实的插件来源。Harness 0.4 对 context 注入的原生 `RelayBody` 已显示「来自会话 <Session ID>」；插件把它解析为标题、补成可点击的 `来自会话 · <名称>:` 发送方行并隐藏模型寻址用的协议首行。默认 `followup` 唤醒新 turn 时仍渲染为由原生 `turn-trigger` 承载的「收到执行请求」行，展开后由插件补出同款发送方行；文案跟随 Harness 语言设置 |
| 投递卡片设置 | Host 端声明 `Config` 的 `.volatile()` 字段；插件在「插件页 → dsh-agent-message 详情页」注册配置区（`plugins.bundle.config` 槽，位于包介绍与组件行之间），写入 Harness settings 文档；可切换是否显示投递模式和目标运行状态，`messageId` 始终显示 |

### 查找目标会话

只记得标题时，可以直接问“帮我找一下「等保分析」会话的 ID”。Agent 会优先用 `list_peer_agents` 的 `query` 参数，在当前 Harness 可见的所有工作区中按标题查找。知道项目目录时，还能进一步筛选。

> 找一下 `/work/app` 目录下标题含「测试」、正在运行的会话，最多列出 5 个。

Agent 可调用 `list_peer_agents({"query":"测试","cwd":"/work/app","status":"running","limit":5})`。所有参数都可省略，提供的条件必须同时满足。

- `query` 在标题中查找连续文字，忽略大小写。查找当前工作区的历史对话正文，可启用 Harness 的 `session_search`。
- `cwd` 精确匹配会话创建目录。`status` 可选 `running`、`idle` 或 `offline`。查找不会唤醒目标。
- `limit` 默认为 20，可填 1 到 100 的整数。结果按运行中、空闲、离线分组，同组按标题和 ID 排序。

工具现在返回 `{items, total, truncated}`，原先读取数组的调用方请改读 `items`。`total` 是匹配总数，`truncated: true` 表示只返回了部分结果。此时可缩小范围，重名难以区分时请用 `@` 指定目标。查询本身不会发送消息。

### 发送方导航示例

![可点击的发送者消息头示例](./docs/assets/message-header-navigation.jpg)

当前 relay 消息由 Harness 原生渲染：context 注入走原生 `RelayBody`，唤醒新 turn 的 `followup` 走「收到执行请求」的 turn-trigger 行。插件在两种落点上补出可点击的「来自会话 · <名称>:」发送方行并隐藏协议首行；点击或键盘激活即可跳转到发送方会话。持久化来源仍是插件 `relay`，不会伪装成人类输入。完整会话 ID 同时保留在 typed source 和 Host 生成的模型可见协议头中，避免接收 Agent 猜测发送方。

### 投递模式（`send_agent_message` 的 `mode` 参数）

| mode | 含义 |
|---|---|
| （默认，不传） | `followup`：给目标创建独立的新 turn；离线时由 Session Controller 恢复后投递 |
| `followup` | 与默认相同；在线直接排队，离线恢复后排队 |
| `steer` | 立即介入对方当前工作（仅 `running` 会话） |
| `inject` | 不打断当前目标，静默补充下一步上下文（仅 `running` 会话） |

已知目标 ID 时按用户意图直接发送，不需先查状态。列表里的运行状态仅供参考。发送时 Host 校验目标状态，空闲或离线会拒绝 `steer` 和 `inject`，也不自动改成 `followup` 唤醒目标。

**归档会话和真实子代理一律拒绝发送**；普通 fork 仍是独立会话，可以发送。发给自己也会被拒绝。

## 安装

### 方式一：一行命令（推荐）

```sh
dsh plugin --profile web add dsh-agent-message
```

插件 **1.6.7** 要求 Node.js `^24.22.3 || >=26.13.1`，声明支持 Harness `^0.4.0-alpha.1`。已验证 **`0.4.0-alpha.1` 的 Web profile**。离线投递依赖 Session Controller，默认的 headless、SDK 和 ACP 组合缺少该服务。

仍在使用 Harness `0.3` 的用户请固定插件 `1.6.6`；Harness `0.2.2-rc.1` 至 `0.2.2-rc.5` 请固定 `1.6.5`。

```sh
dsh plugin --profile web add dsh-agent-message@1.6.6   # Harness 0.3
dsh plugin --profile web add dsh-agent-message@1.6.5   # Harness 0.2.2-rc.1 至 0.2.2-rc.5
```

### 方式二：从 GitHub 安装

```sh
dsh plugin --profile web add github:GengDaPeng/dsh-agent-message
```

### 方式三：直接发给你的 Agent

打开任意一个 DSH 会话，把下面这句话发给它：

> 帮我安装跨会话通信插件，执行：`dsh plugin --profile web add dsh-agent-message`

安装后重新启动对应的 Web profile。

### 装完自动发生了什么

插件自带 `cordis.patch.yml`（由 `package.json` 的 `dsh.bundle.patch` 指向），安装后自动把自己挂进宿主组合——所以你**不需要**手动改 preset、改 `cordis.patch.yml`。所有会话自动获得 `list_peer_agents`、`send_agent_message` 和 `check_delivery`。

## 使用

1. 在会话 A 的输入框中键入 `@`，从 Harness 原生候选菜单中选择目标会话；
2. Harness 会把该 Session 的有界、只读、不可信快照提供给 A，但不会向 B 发消息或唤醒 B。只有当前请求或用户已授予的编排职责明确要求跨会话传递信息时，A 才调用 `send_agent_message`。例如 `@B 告诉他最后提交 PR draft 就停止` 会发送；`@B 帮我分析他最新的对话结果` 只使用引用快照；
3. 你只要求转告时，A 成功后简短回复「已发送」，失败时说明原因。A 不主动查回执，也不问你要不要查。A 不代为执行任务，不要求 B 回复「收到」。只有消息正文明确要求回传业务结果时，B 才向 `senderSessionId` 回复。
4. 也可以让 Agent 调 `list_peer_agents`，再用完整会话 ID 直接发送；
5. 会话 B 收到的是带 typed relay source 的原生 `UserMessage`；正文首行还有 Host 生成的最小来源协议，B 不需要猜测发送方；Client 将其显示为可见 Agent 消息卡片，并可从消息头打开发送方会话；
6. 只有你明确要求或已授权的跟踪任务需要时，A 才用 `check_delivery` 查回执。单次查询只报告当前状态。

## 原理

每个 Agent 都有一个收件箱 `Inbox`，里面是两条 FIFO 队列：

- `next-turn`：排队等待作为**独立一轮**处理的消息；
- `next-step`：当前轮次内、**下一步边界**消费的引导输入。

`send_agent_message` 的投递路径：

- **在线普通消息**：通过 `agents` 注册表找到目标 Agent，调用 `followup()` 进入独立的 `next-turn`；
- **运行中高级语义**：用户无需说出模式名；Agent 根据整句话判断，明确要求立即介入时使用 `steer()`，明确要求不打断当前任务、只补充上下文时使用 `inject()`；目标必须确实为 `running`，判断不清时仍使用默认 `followup()`；
- **离线普通消息**：通过公开 `sessionController.resolveAgent()` 恢复目标并取得 Agent，再调用 `followup()`；恢复出的 Agent 由 Session Controller 保持常驻，插件不持有也不释放 handle。恢复失败直接返回失败，不伪造核心 Inbox 事件作为留言。恢复会保留目标会话记录的模型选择；目标从未记录过选择时才使用当前默认模型。

插件通过 Harness 的 `sessionQuery` 发现会话。指定目录时调用 `filterSessions()`，否则调用 `listSessions()`。筛选运行状态后用 `readTitleSnapshots()` 读取候选标题，离线回执另用 `readSession()`。插件不建立额外索引，也不依赖实验性全文搜索。投递只认完整的 `SessionId`，仅 `origin: subagent` 的会话被视为真实子代理。

`send_agent_message` 成功把原生消息提交给目标 Inbox 后立即返回 `accepted` 和该消息的原生 `messageId`；精简工具结果和完整工具卡片都会显示可选择复制的 `messageId`，完整结果同时保留在工具呈现元数据中。`check_delivery` 根据 Inbox 事件按需返回 `pending`（仍在排队）、`claimed`（已被某轮认领）、`discarded`（被取消）或 `unknown`。`claimed` 只是传输证据，不表示已读、回复或任务完成。接纳前失败由 Harness 工具错误表示，不写入目标 Inbox。目标是否正在运行通过独立的 `targetRuntimeStatus` 返回，不把 Agent 的整体运行状态误当成某条消息正在处理。指定 `messageId` 时可从目标现有 Inbox 日志恢复状态，因此进程重启后仍可查询。

回执归属只统计本会话发出、且能从目标会话**自有** Inbox 事件确认来源的 relay。来源无法核验或属于其他会话时，按 ID 查询返回 `unknown`。在线与离线使用同一条规则。分叉会话继承的父会话历史属于父会话：父会话收到的消息被认领或丢弃，不会出现在分叉的回执里；向分叉新发送的消息仍可正常查询。边界取自宿主公开的继承信息（在线为 `Session.readEvents(inheritedEventCount)`，离线为 `SessionLogSnapshot.inheritedEventCount`）。边界缺失或越界时，查询返回明确的受控错误，不静默按「没有继承历史」折叠，也不伪装成 `unknown`。

所有跨会话消息都由 Harness `createUserMessage()` 创建，`UserMessage.id` 是唯一消息身份。`source.kind` 固定为 `dsh-agent-message`，`form` 固定为 `relay`，并携带协议版本、发送/目标 Session 和显示标题。由于当前 Harness 不会把自定义 source 字段展开给模型，Host 还会在正文首行写入只含 `senderSessionId` 的最小 `<dsh-agent-message>` 协议头；source 是持久化/UI 真相，协议头只是回复寻址所需的模型可见投影。插件不注册全局系统提示词，发送准入只存在于 `send_agent_message` 的工具合同中。Client 只把 relay 投影为可见的 Agent 消息卡片，不会反向把 Agent 消息伪装成人类 `user` 来源。

relay 只表达“另一会话发来的消息”，本身不等于必须回复或禁止回复。正文明确要求返回业务内容时，接收 Agent 可用同一工具向 `senderSessionId` 发送消息；没有明确要求时不回传 transport ack 或单纯的“收到”。插件不自动关联请求与回复，也不自动转发 Agent 的普通回答。

输入框的 `@` 完全由 Harness 原生 `ui-reference` / `session-reference` 提供，结构化引用保留稳定 Session ID，并由 Harness 负责读取和注入有界快照。插件不再注册自己的 `@` source、不解析标题寻址，也不维护第二套会话引用 UI。

完整的现役架构合同见 [`docs/architecture-v2.md`](./docs/architecture-v2.md)。

## 目录结构

```
dsh-agent-message/
├── lib/
│   ├── index.js        # host 半区：list_peer_agents / send_agent_message / check_delivery
│   └── client.js       # client 半区：relay 显示、发送方导航、插件页配置表单
├── cordis.patch.yml    # 自注册补丁（dsh.bundle.patch 指向它）
├── package.json        # DSH 插件清单（dsh.bundle / dsh.client）
├── docs/               # 现役/候选架构与 README 示例截图
├── scripts/web-smoke.mjs # 真实 Web Profile 启动与配置冒烟
├── README.md           # 中文文档
└── README.en.md        # English documentation
```

## 开发验证

```sh
pnpm test
pnpm run test:harness               # 在隔离的 Web profile 里验证发布包、投递与回执
node scripts/verify-0.2.mjs          # 真机：临时 profile 安装 + --dump-config 组合校验（无模型调用）
node scripts/verify-0.2.mjs --with-headless   # 追加一次真实会话，验证工具注册可用
node scripts/verify-0.2-web.mjs      # 真机：临时 Web profile 启动 + Client 资源校验
pnpm run test:web-smoke
pnpm peers check
```

本地和 CI 使用同一条 `pnpm run test:harness` 命令。它会下载锁定版本的 Harness，在临时 `DSH_HOME` 安装本地发布包，验证在线投递、离线恢复、重启查询和分叉回执。使用本机同版本 CLI 时可设置 `DSH_BIN` 为其绝对路径。测试使用虚拟模型名，无需账号或付费调用，结束后自动清理。

两个 `verify-0.2` 脚本沿用原文件名，可通过 `DSH_HOME` 指定独立目录。`--with-headless` 会调用模型。`test:web-smoke` 需要已安装插件的 Web profile。详见[验证记录](./docs/architecture-v2.md#14-验证记录)。

## 限制

- 目标会话必须**未归档**且存在于本机持久化里。离线目标在查询或恢复期间被归档时，投递也会被拒绝。
- 消息正文不能为空或只有空白字符。
- 工具只用于独立 Session 之间通信；真实子代理既不会出现在目标列表中，也不能作为调用方使用这些工具。
- 同一对 Session（不分发送方向）在滚动 60 秒内最多投递 10 条消息；第 11 条会在写入目标 Inbox 前被拒绝。该窗口只属于当前 Harness 进程，重启后清空。
- 自动恢复离线会话走 Session Controller，保留目标会话记录的模型选择；从未记录过选择时才使用当前默认模型。恢复失败时消息不会被写入目标 Inbox。
- 不指定 `messageId` 时，从本进程最近 1000 条发送记录（FIFO 淘汰）中筛出当前会话发给目标的消息。重启后凭已知 `messageId` 查询持久回执状态。`sentAt` 和 `mode` 来自本进程内记账。
- 跨进程/跨机器通信不在本插件范围内。

## License

[MIT](./LICENSE)
