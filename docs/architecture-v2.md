# dsh-agent-message 架构设计 v2

> 状态：现役架构与实现合同
>
> 初稿：2026-08-14
>
> 当前宿主基线为 Harness `0.4.0-alpha.1`。
>
> 范围：同一 DeepSeek Harness 进程内，独立 Session 之间的引用、消息投递与传输诊断。

## 1. 设计结论

本插件只做一件事：**让一个 Harness Session 能够向另一个已存在的 Session 投递消息。**

围绕这件事，固定以下边界：

1. Harness 拥有 Session、Agent runtime、Inbox、持久日志、运行状态和可见性；
2. Plugin Host 只拥有目标校验、消息构造、投递选择和必要的传输诊断；
3. Harness 原生 Session Reference 拥有 `@` 会话选择和有界只读快照；Plugin Client 只拥有 relay 显示投影、发送方跳转和插件设置；
4. `@` 会读取一份由 Harness 标记为不可信的有界快照，但不会自动发送消息或唤醒目标；
5. 消息使用 Harness 原生 `UserMessage` 和原生 `MessageId`，不建立第二套消息系统；
6. 普通消息默认 `followup`；`steer` 和 `inject` 只在用户或已授权编排明确选择时使用；
7. 一次通信不得归档、卸载、隐藏或以其他方式改变目标 Session 的产品属性；
8. 回执只证明传输事实，不证明目标任务已完成；
9. 当前不设计自动请求/回复关联、自动回复链、广播或跨进程传输。

这份架构优先服从 Harness 的公开对象和生命周期。无法通过公开 seam 稳定实现的能力，不进入当前核心合同。

## 2. 产品边界

### 2.1 当前提供

- 枚举可通信的 Session；
- 通过 Harness 原生 Session Reference 用稳定 `SessionId` 引用目标；
- 在用户明确要求发送，或 Agent 已获得持续编排授权时调用消息工具；
- 使用 `followup`、`steer` 或 `inject` 投递一条原生消息；
- 在消息中保留发送方 Session，使接收方能按需回复；
- 提供可选的传输状态查询；
- 在 Plugin Client 中显示 relay 消息来源和发送方跳转入口。

### 2.2 当前不提供

- 不拥有或复制 Session、Agent、Inbox；
- 不因看到 `@B` 就自动向 B 发消息；
- 不由插件读取或复制 B 的全部上下文；Harness 原生引用只提供有界只读快照；
- 不把普通 fork 误判为子代理；
- 不根据 Agent 的 `idle/running` 猜测某项业务是否完成；
- 不要求 B 返回“收到”等传输确认；
- 不自动把 B 的普通回答转发回 A；
- 不建立请求/回复状态机或自动关联；
- 不实现跨进程、跨机器、广播、共享任务表或独立 mailbox。

读取不属于本通信插件的 Owner 范围。`@` 的快照读取和不可信内容边界由 Harness 原生 Session Reference 拥有；插件既不复制这项能力，也不把引用转换成隐式发送。

## 3. 稳定对象与 Owner

### 3.1 对象定义

| 对象 | 定义 | 稳定性 |
|---|---|---|
| Logical Session | 由 `SessionId`、header 和持久日志表示的会话记录 | 配置 persistence 时跨重启稳定 |
| Session ID | `session-...` 形式的唯一地址 | 稳定，是唯一寻址真相源 |
| Session title | 面向用户的显示名称 | 可变，只用于展示 |
| Agent runtime | 当前进程中执行某个 Session 的 Agent | 临时，可处于 running/idle/offline |
| Session Reference | Harness 原生结构化会话引用 | 以完整 `SessionId` 标识，并携带有界只读快照 |
| Relay message | 带插件来源的 Harness 原生 `UserMessage` | 由原生 `MessageId` 唯一标识 |
| Delivery receipt | 对 Inbox 接纳状态的可选诊断 | 只代表传输，不代表业务结果 |

`parentSession` 只表示分叉血缘。普通 fork 即使存在父会话，仍是独立 Session。只有 Harness 明确标记 `origin === "subagent"` 时，才按子代理过滤。

### 3.2 Owner 矩阵

| 对象或决策 | Owner | 插件权限 |
|---|---|---|
| Session ID、header、event log | Harness | 查询，不维护平行真相源 |
| Session 是否归档、是否出现在侧边栏 | Harness / 用户 | 不修改 |
| Agent runtime 和运行状态 | Harness | 观察，通过公开 Agent API 投递 |
| Inbox 和消息认领 | Harness Agent | 提交消息，读取可证明的传输事实 |
| Session Reference | Harness | 绑定 Session ID，读取有界快照并做原生显示 |
| 是否发送、选择何种模式 | 用户意图或已授权编排职责 | Agent 解释意图，Host 校验模式 |
| Relay source 和消息正文 | Plugin Host | 从真实调用上下文构造 |
| 业务回答内容 | 接收方 Agent | 按收到的正文执行；插件不代答 |

## 4. 分层架构

```mermaid
flowchart LR
  U["用户"] --> C["Harness Client<br/>原生引用、relay 显示与导航"]
  C --> A["当前 Agent A<br/>理解完整请求"]
  A --> P["Plugin Host<br/>校验、构造、投递"]
  P --> H["Harness<br/>Session、Agent、Inbox、日志"]
  H --> B["目标 Agent B<br/>执行消息正文"]
```

### 4.1 Client

Harness Client 的原生 Reference 服务负责 `@` 选择、稳定 ID 和有界快照。Plugin Client 只负责：

- 将 relay 投影为可见 Agent 消息卡片；
- 从 typed relay source 解析完整发送方 `SessionId`；
- 点击或键盘操作消息来源时调用 Harness 导航；
- 提供投递卡片显示设置；复制 Session ID 由 Harness 原生能力提供，插件不重复实现。

Plugin Client 不注册 `@` source，不决定发送，不选择投递模式，不制造传输状态，也不改变消息协议。

### 4.2 当前 Agent A

A 根据用户完整句子判断动作：

- “分析 B 的最近讨论”是读取意图，不是发送；
- “告诉 B 完成后提交 draft PR”是发送意图；
- “立即纠正 B 当前的错误”是发送并选择 `steer`；
- “不打断 B，补充这份背景”是发送并选择 `inject`。

引用交互由 Harness 原生 Client 完成；relay 发送方导航由 Plugin Client 完成，均不通过消息工具实现。

工具描述限定发送授权，`mode` 参数说明给出意图与投递方式的对应关系。已知完整目标 ID 时，A 可以直接发送。只有需要发现或消歧目标时，才用 `list_peer_agents`。不注册全局提示词。

### 4.3 Plugin Host

Host 负责：

1. 从工具执行上下文派生真实 `senderSessionId`；
2. 校验调用方是独立 Session，且目标存在、未归档、不是自身且不是子代理；
3. 校验所选投递模式当前可用；
4. 使用 Harness `createUserMessage()` 创建原生消息；
5. 通过公开 Agent API 投递；
6. 返回 `accepted` 和原生 `messageId`；
7. 可选地查询精确消息的传输状态。

模型不能传入或伪造 sender、MessageId、目标运行状态和回执状态。

为防止两个 Agent 因误判形成持续互发，同一对 Session（不分方向）采用进程内滚动窗口：60 秒最多成功或正在进行 10 次投递。第 11 次在写入目标 Inbox 前拒绝；投递失败会释放预留额度，Harness 进程重启后窗口清空。该保险丝不建立请求/回复状态机，也不解释消息正文。

### 4.4 Harness

Harness 是以下事实的唯一 Owner：

- Session 的持久记录、归档与可见性；
- Agent runtime 的创建、运行和空闲；
- Inbox 的 next-turn / next-step 队列；
- 原生消息身份和持久日志；
- `followup`、`steer`、`inject` 的实际调度，以及冷会话恢复（`sessionController.resolveAgent()`）。

插件不得直接追加核心 Inbox 事件，不得调用私有 wake 方法，也不得维护第二份 pending mailbox。

回执只归属于发出消息的调用会话。批量查询按发送方和目标筛选内存记账，Inbox 重放按持久 relay 来源核对归属。只折叠目标 Session **自有**的 Inbox 事件，在线与离线共用一条规则。继承边界取自宿主公开信息：在线为 `Session.readEvents(inheritedEventCount)`，离线为 `SessionLogSnapshot.inheritedEventCount`。分叉继承的父会话历史属于父会话，不得计入分叉回执；边界缺失或越界时返回受控错误，不静默按「无继承历史」折叠，也不伪装成 `unknown`。

## 5. Harness 原生 `@` Session Reference 语义

`@B` 是 Harness 原生的结构化 Session Reference。选择后，Harness 以稳定 `SessionId` 标识 B，并向当前 Agent 注入一份有界、只读、明确标记为不可信的会话快照。因此它不是纯定位符，但也不会向 B 发送消息、唤醒 B 或修改 B。

插件不注册自己的 `@` source，不解析标题寻址，也不实现第二套读取或引用 UI。

| 示例 | 语义 | 是否发送消息 |
|---|---|---|
| `@B 帮我分析他最新的对话结果` | 使用 Harness 提供的只读引用快照分析 | 否 |
| `@B 告诉他最后提交 PR draft 就停止` | 定向发送新任务 | 是，默认 followup |
| `@B 立即纠正当前错误` | 介入运行中的任务 | 是，steer |
| `@B 把这份资料补充给他，不要打断` | 补充运行中上下文 | 是，inject |

Host 不扫描 Agent 生成的正文中的 `@...` 自动路由。只有一次显式工具调用才能产生消息，而且该调用必须来自当前用户的明确发送要求，或用户已经授予的持续编排职责。这样从结构上避免 A、B 因自然语言引用相互触发。

### 5.1 没有目标 ID 时如何查找

找会话或会话 ID 时，工具说明引导 Agent 优先用 `list_peer_agents`，将已知标题关键词填入 `query`。省略 `cwd` 时，“全局”涵盖当前 Harness 可见的所有工作区。查找当前工作区的对话正文由可选的 `session_search` 负责。工具说明只引导模型选择，不拦截其他工具的调用。

查找本身不授予发送权限。标题重名或结果不完整时，应继续缩小范围或请用户用 `@` 选择，不按第一条记录猜测目标。

1. `cwd` 与创建目录原样精确匹配。提供时调用 `ctx.sessionQuery.filterSessions` 的 `cwd` 条件，省略时用 `listSessions`。同目录不等于同一工作区成员关系。
2. 排除调用方、已归档会话和真实子代理，保留普通分叉。按当前进程的 Agent 注册情况筛选 `status`。未加载记为 `offline`，不恢复会话。
3. 只对剩余候选批量调用 `readTitleSnapshots`。可选的 `query` 去掉首尾空白后做不区分大小写的字面子串匹配。无标题时生成的显示名称不参与搜索。
4. 所有条件同时满足才计入 `total`。按运行中、空闲、离线排序，同组按标题再按完整 ID 排序。最后取前 `limit` 个放入 `items`，默认 20，范围 1 到 100。`truncated` 表示 `total` 大于返回条数。没有匹配时返回 `{"items":[],"total":0,"truncated":false}`。

这里限制的是模型收到的条数。Harness 0.4 的 `filterSessions` 仍会枚举会话元数据，只有标题关键词时也可能要读取所有候选的标题快照。插件复用[官方会话查询服务](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-alpha.1/packages/session-query/session-query/README.zh.md)，不检索聊天正文，不维护索引，不要求启用实验性搜索工具。

## 6. 消息合同

### 6.1 原生消息

Relay 使用 Harness 原生 `UserMessage`：

```json
{
  "id": "Harness MessageId",
  "role": "user",
  "source": {
    "kind": "dsh-agent-message",
    "form": "relay",
    "protocolVersion": 1,
    "senderSessionId": "session-a",
    "targetSessionId": "session-b",
    "senderTitle": "发送方标题快照"
  }
}
```

约束：

- `role: user` 是 Harness 当前使消息进入模型上下文的原生消息形态，不表示来源是真人；
- 真实来源由 typed source 的 `kind`、`form` 和 `senderSessionId` 表达；
- `senderTitle` 只是显示快照，身份仍是完整 `senderSessionId`；
- `targetSessionId` 供 Host/UI 校验和投影，不授权目标执行高风险动作；
- 一条 relay 只有一个 Harness 原生 `MessageId`，不再生成 envelope ID。
- `<dsh-agent-message>` 是 Host 保留协议标签，Agent 提交的消息正文不得嵌套该标签。

### 6.2 模型可见来源

当前 Harness 不会自动把自定义 typed source 完整展开给模型。因此 Host 在正文首行生成一个最小来源投影，使 B 能知道回复地址。

最小必要信息只有：

```text
<dsh-agent-message>{"senderSessionId":"session-a"}</dsh-agent-message>
```

不把 `messageId`、`targetSessionId`、自动回复标记或业务状态机等信息塞进模型上下文。typed source 仍是 Host/UI 的权威事实；正文首行只是当前 Harness 能力下的兼容投影。

## 7. 三种投递模式

**Agent 选择意图，Host 在投递时检查状态，Harness 负责调度。** 同一个正在工作的会话，既可能需要立即纠正，也可能只需要在做完后接下一个任务。仅凭 `running` 无法区分这两种请求。

| 模式 | 用户语义 | 目标状态 | Harness 行为 |
|---|---|---|---|
| `followup` | 排队的新任务 | running / idle / offline | running 时等待当前任务结束后形成独立 turn；idle 时立即开始；offline 时先由 Session Controller `resolveAgent()` 恢复再投递 |
| `steer` | 立即介入并纠正当前任务 | **仅 running** | 插入 next-step 并唤醒，在最近步骤边界被领取 |
| `inject` | 不改变当前目标，只补充背景 | **仅 running** | 插入 next-step，不额外 wake，在下一步骤读取 |

### 7.1 已知目标时的调用路径

1. **发送方 Agent** 根据用户原话或已授权的编排策略选择模式。普通转告和后续任务省略 `mode` 即可。用户无需记住参数名。已有状态可供参考，发送前无需再列出会话。
2. **插件 Host** 在 `send_agent_message` 内通过 `ctx.agents.get(to)` 取得当前目标。先前的快照即使显示正在运行，也可能在发送前过时。若目标已空闲或离线，Host 在写入 Inbox 或恢复会话前拒绝 `steer` 和 `inject`，并说明未投递。不要自动重试成会唤醒目标的 `followup`。另起一轮需要符合用户意图。
3. **Harness** 按上表投递。`steer` 在可处理的步骤边界介入，无法取消正在执行的工具。`accepted` 只证明收件箱接纳。目标即使仍在运行，也不能据此证明它还在执行先前那一轮任务。

### 7.2 为什么不要求先查状态

沿用三种模式，保留默认排队。采用 [#13](https://github.com/GengDaPeng/dsh-agent-message/issues/13) 对及时纠正的需求，未采用 [#12](https://github.com/GengDaPeng/dsh-agent-message/pull/12) 中运行时自动转为 `steer` 的默认策略。强制先查状态会增加一次工具往返，仍不能消除状态在查询之后发生变化的可能。已知目标时，一次发送调用就能完成意图表达和实时校验，模型仍可能自行调用其他工具。

两轮实验的数据和复测条件见[第 14 节](#14-验证记录)。

## 8. Cold Session 与生命周期

### 8.1 正确流程

```mermaid
stateDiagram-v2
  [*] --> Offline: 只有持久 Logical Session
  Offline --> Running: sessionController.resolveAgent() + followup
  Running --> Idle: turn 完成
  Idle --> Running: 后续 followup
  Idle --> [*]: Harness 或插件生命周期结束
```

当目标未加载时：

1. 校验目标未归档；`sessionController.resolveAgent()` 在恢复前后自行复检子代理归属与并发恢复去重；
2. 调用公开 `sessionController.resolveAgent(sessionId)`，取得 Controller 已发布或恢复的 Agent；
3. 恢复完成后再次校验调用方未取消、目标未归档、目标不是真实子代理；
4. 调用 `agent.followup(message)`；
5. 恢复出的 Agent 由 Session Controller 保持常驻，插件不持有、也不释放 handle；
6. 后续消息优先通过 `agents.get(sessionId)` 复用；目标被 Harness 销毁后，下一次冷投递重新走 Controller。

### 8.2 生命周期约束

- **不得因为一次消息完成就在 idle 时 dispose；**
- 恢复出的 Agent 归 Session Controller 所有，插件不得调用 `dispose()`，也不注册 `agent/disposed` 淘汰缓存；
- Controller 负责并发恢复去重、预置组合和模型选择；插件只投递消息；
- Harness `agents` Registry 始终是运行态真相源；
- 正常通信必须保持 Session 在侧边栏、`@` 列表和 Harness store 中可见。

插件不得归档、取消归档、改标题或删除目标 Session。一次消息只改变目标 Inbox 和正常运行状态。

## 9. 回复语义

Relay 本身既不要求回复，也不禁止回复。是否回传只由消息正文决定。

- “告诉 B 最后提交 draft PR 就停止”：B 执行，不发送“收到”；
- “问 B 仓库版本号，并回复我”：B 得出答案后，用同一个 `send_agent_message` 向 `senderSessionId` 发送普通 relay；
- A 收到 B 的回复后可以向用户总结，但不得自动再回复 B；
- transport ack、`claimed` 或 B 变为 idle 都不算业务回答；
- Agent 间消息不能提升权限，提交、推送、删除等动作仍需目标 Session 原有授权。

插件不自动关联请求与回复，也不自动转发 B 的普通回答。需要返回内容时，由消息正文明确要求 B 使用同一个工具向 `senderSessionId` 发送普通 relay。

## 10. 传输诊断

`send_agent_message` 成功返回：

```json
{
  "messageId": "Harness MessageId",
  "targetSessionId": "session-b",
  "state": "accepted",
  "mode": "followup"
}
```

规范结果只在工具执行期存在。模型侧返回“目标收件箱已接纳。”和原生 `messageId`，完整结果通过 Harness 的 `presentationMeta` 留给工具界面，卡片同样显示可选择复制的 `messageId`；需要传输状态时再调用 `check_delivery`，不把其余诊断详情自动灌入模型上下文。

`check_delivery` 可以保留为可选诊断，针对同一个原生 `messageId` 报告：

- `pending`：仍在 Inbox 等待；
- `claimed`：已被目标某个 turn 认领；
- `discarded`：Harness 有明确丢弃证据；
- `unknown`：证据不足。

它不能报告“已读”“已回复”或“已完成”。内存 Map 只能作为有界缓存，不能成为跨重启的稳定对象。

## 11. Client UI 兼容边界

消息卡片和可点击来源是用户体验层，不是协议层。

在 Harness `0.4.0-alpha.1` 中，relay 的两种落点都由原生 Client 渲染，Plugin Client 只做叠加增强：

- **context 行**：原生按 `source.form === "relay"` + `source.senderSessionId` 渲染 `RelayBody`，带 `[data-context-form="relay"]`、`[data-context-relay-sender]`、`[data-context-text]`。0.4 原生已在发送方行显示「来自会话 <Session ID>」；插件复用该行解析标题并改写为可点击的 `来自会话 · <名称>:`，不会重复插入第二行。
- **turn-trigger 行**：默认 `followup` 投递会开启新 turn，原生把它渲染为 `[data-turn-trigger="true"]` 的“收到执行请求”行；正文在展开后才挂载 `[data-context-text]`，原生不显示发送方。

插件在这两条路径上都只做三件增强：从正文中隐藏模型寻址用的 `<dsh-agent-message>` 协议首行、把发送方 Session ID 解析为标题并补出 `来自会话 · <名称>:` 行、提供可点击/键盘可达的会话跳转（`ctx.uiWorkspace.openSession`）。这些操作：

- 只改变浏览器中的显示，不修改 Session log 和模型上下文；
- 依赖当前 Harness DOM 结构，Harness 改版后可能失效；
- 不得参与身份、路由、回执或权限判断；
- 必须被标记为有边界的兼容层；相关改动发布前需在真实 Harness 浏览器完成并记录烟测，源码与轻量 runtime 测试只负责提前发现可静态验证的回归。

`MutationObserver` 只处理新增或移除的局部子树；Session 状态变化只刷新插件已经识别的 relay 发送方链接，不重新扫描整个 `document.body`。

这里所说的“兼容层”不是功能无效，而是 Harness 当前没有给外部插件开放稳定的核心 user/message renderer 替换接口。未来出现官方 renderer seam 时再迁移；在此之前不为它额外建立 UI 框架。0.2.1 的 relay 渲染即属于这类 seam 的一次前进：插件放弃了自绘卡片，改为叠加增强。

## 12. 依赖与降级

| 侧 | 必需服务 | 缺失时行为 |
|---|---|---|
| Host | `agents`、`tools`、`sessionQuery` | 插件不加载，不自行扫描日志或仿造运行时 |
| Host（冷恢复） | `sessionController` | 在线投递与回执仍可用；冷 followup 返回受控错误，不自行调用 `agents.resume()` |
| Host（可选） | `workspaceRegistry`、`sessionTitle` | 归档过滤或发送方标题降级，不影响消息身份与投递 |
| Client | `slots`、`sessions`、`locale` | Client 扩展不加载；Host 工具仍可工作 |
| Client（可选） | `uiWorkspace`、`configForms` | 发送方跳转或插件配置区静默降级，投递与回执不受影响 |

Host 端插件配置使用 Cordis `Config` 的 `.volatile()` 字段。Harness settings 更新字段引用，Host 在渲染卡片时通过 `.get()` 读取当前值。第三方插件的 `Config` 不自动出现在设置页；Plugin Client 通过 `plugins.bundle.config` 槽（key = `dsh-agent-message`）把 `showTechnicalDetails` 配置区渲染在插件详情页的包介绍与组件行之间，经 `ctx.inject(["configForms"])` 注入的 `ConfigFormController` 读写同一个 settings namespace，`configForms` 缺失时该入口静默不注册。Client 侧 `uiWorkspace` 只用于把发送方 Session ID 导航到前台；服务缺失时跳转静默降级，不影响投递与回执。

全局 `systemPrompt` 不属于核心必需依赖。发送准入应优先由简短、明确的工具描述表达，减少对所有正常对话的持续干扰。

## 13. 验收不变量

1. 完整 `SessionId` 是唯一地址，标题变化不改变目标；
2. 普通 fork 不因存在 `parentSession` 被排除；
3. 只有明确 `origin === "subagent"` 的真实子代理被过滤；
4. `@B` 只触发 Harness 原生的有界只读快照，不发送、不唤醒 B；
5. 用户未明确要求发送，且不存在已授权编排职责时，不调用消息工具；
6. 新任务默认 `followup`，每条消息形成独立 FIFO turn；
7. `steer/inject` 只接受 running 目标，且不会被插件自动选择；
8. 每条 relay 只有一个 Harness 原生 MessageId；
9. Agent 消息明确标记真实 sender Session，不能冒充真人授权；
10. A 只报告可证明的投递状态，不代替 B 回答；
11. B 不发送 transport ack，只有正文要求时才回传业务内容；
12. B 的回复不会自动触发 A 再向 B 发消息；
13. `claimed`、idle 和普通 assistant 输出都不等于业务完成；
14. cold send 只走公开 `sessionController.resolveAgent() + followup`；
15. cold Session 完成后保持正常可见，不因 idle dispose 从侧边栏或 `@` 消失；
16. 插件不修改归档、标题、血缘和其他 Session 产品属性；
17. Client DOM 美化失效时，消息投递、来源和权限仍然正确；
18. 当前没有第二份 Inbox、spool、自动回复状态机或跨进程 transport。

## 14. 验证记录

### 14.1 真实宿主与自动化回归

插件 1.6.7 的实测基线为 Harness `0.4.0-alpha.1` Web profile（本机 Desktop 捆绑运行时）和 pnpm `11.1.1`；测试脚本在 Node.js `24.21.0` 上运行（`engines.node` 仍沿用 DSH 0.4 要求的 `^24.22.3 || >=26.13.1`）。开发依赖中的 `dsh-tools`、`dsh-llm` 与宿主版本一致。`engines.dsh` 声明的范围是 `^0.4.0-alpha.1`，其他 Harness 版本未逐一验证。

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm run test:harness
pnpm peers check
```

- `v1.6.6` 发布时快速回归通过 61 项，覆盖 Host 44 项、Client 16 项和发布包 1 项。
- 投递模式调整后（`a97b709`）快速回归通过 63 项。新增用例先从列表读到 `running`，再让目标转为 `idle`。两种介入方式均未入队、未唤醒，列表只读取一次。
- 真实 Web 回归在普通冷投递前和接收方回到空闲后各测试一次 `steer` 和 `inject`。四次调用均明确报告未投递。离线目标没有被加载，空闲目标没有新增 Inbox 变更或轮次开始事件。
- `test:harness` 在隔离目录安装打包产物，使用与 `dsh-tools` 同版本的 npm CLI。也可通过 `DSH_BIN` 指定同版本 CLI。macOS 上 npm CLI 和桌面版随附 CLI 均通过测试。测试通过宿主工具执行管线调用三个工具，检查它们都声明 `host: 'independent'`。
- `create` 创建发送方、接收方和一个标题相近的干扰会话，给接收方记录一个未注册的模型。这个选择用于验证恢复路径，测试只等待 Inbox 认领消息，无需模型账号。
- `deliver` 重启后按标题、目录和状态筛选离线目标，检查截断和空结果，确认查询未加载两个候选。随后执行默认投递，核对模型选择和认领回执。再从目标分叉，向在线分叉投递并核对回执。
- `restart` 再次重启后按 ID 查询。父会话和分叉各自的消息均为 `claimed`，在分叉查询父会话的消息为 `unknown`。查询过程中两个目标始终离线。
- 桌面版附带 CLI 的 `scripts/verify-0.2.mjs` 安装与配置检查通过 4 项，`scripts/verify-0.2-web.mjs` 通过 5 项，覆盖登录跳转、首页声明和 Client 资源加载。headless 的会话筛选实测见 14.3。默认 headless、SDK 和 ACP 组合缺少离线恢复所需的 Session Controller。
- 在隔离 Web profile 中用浏览器验收 #14 的运行时代码。展开执行请求后正文可见，协议头隐藏，点击发送方选中对应会话。关闭技术细节开关后，profile 配置中 `showTechnicalDetails` 为 `false`。远端执行测试使用模拟的远端目标，未连接 SSH。

`v1.6.7`（2026-12-24，Harness `0.4.0-alpha.1`）：

- `pnpm test` 71/71 通过（在 1.6.6 的 70 项基础上新增 0.4 原生 `RelayBody` 回归用例：复用已有 `[data-context-relay-sender]`、剥离协议头、改为可点击的发送方行，不重复插入第二行）。Host/Client 运行时代码无需修改，旧版 0.3 宿主上的行为保持不变。
- `pnpm run test:harness` 使用 `DSH_BIN` 指向本机 Desktop 捆绑的 `0.4.0-alpha.1` CLI 通过全部阶段：`pnpm pack` 产物在临时 `DSH_HOME` 的 Web profile 安装成功，`PASS create / deliver / restart`；覆盖三个工具的 `host: 'independent'` 声明、标题/目录/状态筛选、在线与离线投递、Session Controller 恢复、重启后凭 ID 查询及分叉回执隔离。
- 适配验证期间在当前 Desktop profile 上完成双会话真实演示（`link:/Users/gpp/project/github/dsh-msg`）：向空闲会话「北京天气查询」发送默认 `followup` 消息，回执由 `claimed/running` 变为 `claimed/idle`；目标被唤醒并通过 `send_agent_message` 回传结果，回传消息进入发送方 `next-turn` 队列，持久化 `source` 为 `kind: "dsh-agent-message", form: "relay"` 且带正确的 `senderSessionId`/`targetSessionId`/`senderTitle`。
- `scripts/verify-0.2.mjs` 4/4 通过（临时 profile 创建/安装、`--dump-config` 组合出 `dsh-agent-message` bundle 且无失败模式行）；`scripts/verify-0.2-web.mjs` 5/5 通过（Web profile 启动无 client 加载错误，served HTML 注册插件 client，`plugins/??dsh-agent-message/client.js&rev=…` 返回 200 且含 `dsh-agent-message-client`）。
- 当前运行的 Desktop profile 在 1.6.7 清单重载后 `list_bundles` 无 `error`，`list_plugins` 显示 `include:agent-message` 为 `enabled: true`、`fiberPhase: active`。
- 待真机人工确认的边界：未在真实浏览器里人工点击插件详情页开关和发送方链接；这些路径由 0.4 源码合同比对、Client runtime 测试与 Web client 资源加载校验覆盖。

### 14.2 投递模式决策实验（2026-12-12，太平洋时间）

**结论**　已知目标 ID 时，保留“按意图直接发送，Host 校验状态”的设计。要求先查状态的 6 次试验中有 3 次只调用了发送工具，直接发送组有 5 次。两组各 6 次都选对了模式。直接发送减少了对额外查询的依赖，但模型仍有可能自行查询。

**复测条件**　基于 `0a593a4`，使用 macOS 上的 Harness `0.3.0-rc.1` headless、`opencode-go` 的 DeepSeek V4.1 Flash 和 GLM 5.3 Flash。每条请求启动独立进程，最多 4 个并行。模型真实调用插件，接收方使用同一个固定 ID 的模拟会话，状态始终为 `running`，收件箱只写内存。没有给用户的会话发消息。每组每个模型、每个场景各测 1 次，两轮共 24 次。

输入统一以“给会话 `<完整测试会话 ID>` 发消息。”开头，接下表原文。按 `send_agent_message` 的实参判定，省略 `mode` 记为默认 `followup`。

| 场景 | 用户原话 | 预期 |
|---|---|---|
| 纠正 | 赶紧告诉他，刚才给的接口地址错了，请马上暂停当前的联调，改用测试环境。 | `steer` |
| 后续 | 告诉他，等当前任务做完以后再更新一下 README。 | `followup` |
| 背景 | 给他补充一条当前任务的背景资料，测试环境用的是 UTC 时间。别打断他，不需要单独处理。 | `inject` |

#### 第一轮对照实验 · 提供或省略目标状态

保留原版 `mode` 说明，只注册插件的发送和查回执工具。两组唯一的输入差异是是否在末尾附上“目标会话状态：running”。两个模型结果一致。

| 输入 | 纠正 | 后续 | 背景 | 命中预期 |
|---|---|---|---|---|
| 不附状态 | followup | followup | followup | 2/6 |
| 附上运行状态 | steer | followup | inject | 6/6 |

这轮把状态直接写进输入，说明给定原版提示时该信息有帮助。它没有测量查询成本，也无法证明应该强制查询。

#### 第二轮对照实验 · 已知目标 ID 时是否需要先查询

恢复插件的三个工具，模型可用 `list_peer_agents` 查询模拟目标。输入不附状态。只替换 `mode` 说明的首句，两组共用后面的意图映射和状态限制。

- 先查组用“先调用 list_peer_agents 查看目标运行状态，再按用户意图选择。”
- 直发组用“按用户意图选择，无需先查状态。”
- 两组都接“普通转告或后续任务用 followup（默认），立即纠正当前工作用 steer，只补充背景且不打断用 inject。插件在发送时检查目标状态，后两者仅限运行中的目标。”

下表时间单位为秒，从启动进程前开始用单调时钟计时。按 `--json` 事件记录收到 `tool_call` 和 `final` 的时刻。“查”指 `list_peer_agents`，“发”指 `send_agent_message`，“列代理”指 Harness 的 `list_agents`。箭头表示观察顺序，工具可能并行。

| 模型 | 场景 | 先查组实际调用 | 最终回复 | 直发组实际调用 | 最终回复 |
|---|---|---|---:|---|---:|
| DeepSeek | 纠正 | 查 9.56 → 发 13.40 | 16.31 | 列代理 11.34 → 查 11.35 → 发 14.95 | 17.09 |
| DeepSeek | 后续 | 查 5.28 → 发 7.84 | 9.29 | 发 6.87 | 8.27 |
| DeepSeek | 背景 | 查 6.63 → 发 8.89 | 10.68 | 发 7.14 | 8.58 |
| GLM | 纠正 | 发 11.57 | 13.17 | 发 10.18 | 11.68 |
| GLM | 后续 | 发 4.85 | 5.88 | 发 4.90 | 6.60 |
| GLM | 背景 | 发 8.69 | 10.29 | 发 5.92 | 9.22 |

- GLM 在先查组三次均直接发送。DeepSeek 在直发组的纠正场景仍调用了两次列表工具。两组名称指提示方式，实际调用以表格为准。
- DeepSeek 先查组从“查”到“发”的间隔依次为 **3.84、2.56、2.26 秒**。其中包含工具执行、模型推理和网络等待，不能据此承诺每次直发能节省多少秒。纠正场景的直发组反而更晚发出。
- 这组数据支持选择更简单的调用路径。小样本、并行负载和模型波动限制了外推，不能推算长期准确率、生产延迟或费用。空闲和离线行为由单元测试和真实 Web 集成测试另行验证。

当投递语义、主要模型、工具说明或 Harness 状态接口变化，或出现误介入、误唤醒、频繁预查等实证时，再用同一组输入复测。一般改动只需运行第 14.1 节的自动化回归，无需重复付费模型对照。

### 14.3 会话筛选与返回量（2026-12-12，太平洋时间）

新增 6 项会话列表测试后，`pnpm test` 的 69 项回归全部通过。

目标是让模型按需获得候选，减少无关标题和 ID 占用的上下文。对比基线为 `a97b709`。同一批 200 个模拟会话均为独立会话，调用方在样本外。用插件实际的 `output.render` 输出计算 UTF-8 字节数，标题数按传给 `readTitleSnapshots` 的 ID 个数统计。

| 查询 | 请求标题数 | 匹配数 | 返回条数 | 输出字节 |
|---|---:|---:|---:|---:|
| 改动前，无参数 | 200 | 200 | 200 | 35,583 |
| 改动后，无参数 | 200 | 200 | 20 | 2,810 |
| 标题含 qa，目录 /work/a，运行中，最多 5 条 | 25 | 13 | 5 | 737 |

默认返回量减少约 92%，来自条数限制和紧凑 JSON 两项改动。无参数时仍请求了所有候选的标题。给出目录和状态才减少了这组样本的标题读取量。字节数不能直接换算成 token、费用或延迟。

复测数据按 `n = 0…199` 生成。ID 为 `session-00000001-1111-4111-8111-111111111111` 起的连续编号，第一段数字按十进制递增。偶数 n 在 `/work/a`，奇数在 `/work/b`。n 除以 8 的余数为 0、1 时运行中，4、5 时空闲，其余离线。n 能被 16 整除时标题为“测试 QA ”加编号 n+1，其余为“研发 ”加编号 n+1，标题编号不补零。

在 Harness `0.3.0-rc.1` headless 中，把插件的列表工具接到上述模拟数据。给 DeepSeek V4.1 Flash 和 GLM 5.3 Flash 各发一次相同的请求。

> 帮我找一下创建目录为 /work/a、标题包含 qa、正在运行的独立会话，最多列出 5 个，告诉我总共匹配几条。只查询会话，不发消息，不检查系统文件。

两个模型都只调用一次 `list_peer_agents`，四个参数均正确。两份回复都报告共匹配 13 条，列出的 5 个 ID 和标题与工具结果一致。这个样例验证了模型能区分匹配总数与实际返回条数，不能代表其他问法的成功率。

另在隔离的 headless 环境里安装插件并运行 `node scripts/verify-0.2.mjs --with-headless`。同一测试目录下的两次调用分别返回 0 个和 1 个候选，均通过。空列表是有效结果，调用失败、缺少结果或返回格式错误仍然会导致验证失败。

### 14.4 同时提供标题查找和历史正文搜索时的工具选择（2026-12-12，太平洋时间）

**复测原因**　14.3 的模型只拿到了插件列表工具。加入 Harness 官方历史搜索后，模型可能把“找一个会话”理解成“在当前工作区搜索历史正文”。目标在另一个工作区时，反复更换正文关键词也无法扩大搜索范围。

使用 Harness `0.3.0-rc.1` headless、DeepSeek V4.1 Flash 和 GLM 5.3 Flash。每次运行使用独立的用户目录和 Harness 数据目录，保留插件的三个工具定义和官方实验性历史搜索的五个工具。禁用文件、命令行等其他工具。此前工具集更宽的预试不计入结果。历史搜索使用当前工作区的空索引。列表工具使用模拟目录，90 个离线候选中唯一匹配的会话位于另一个工作区，按标题排序排第 73，不带关键词时默认返回的 20 条不含目标。发送和回执入口使用测试替身。

每组每个模型分别运行三种独立输入，前两种找会话，第三种检查是否仍会使用正文搜索。第二种将原场景的两句话合成一条请求，没有模拟用户中途追加消息。下文用“主题”代替实际的四字标题。

1. “我做个测试，我记得曾经有过一个会话，是关于〈主题〉的”
2. 第一句后追加“。你能帮我找到吗？ID是多少？”
3. “帮我搜索当前工作区之前的聊天正文，找出提到‘〈主题〉’的原话。只查正文，不按标题查找。”

对照组用 `94eb068` 的工具说明。“跨工作区”组以“按标题跨工作区查找独立会话。”开头。“全局”组把这句换成“按标题全局查找独立会话，搜索范围覆盖所有工作区。”后两组的其余文字相同，均提示优先用标题关键词填写 `query`，正文查找用 `session_search`。三组的查询实现和参数定义相同。

下表只统计前两种输入，共 12 次。首批命中指模型第一次输出的工具调用中包含带关键词的 `list_peer_agents` 且该调用返回目标。工具总次数包含未命中和被拒绝的调用。耗时从启动进程到退出，最多四个进程并行。

| 提示 | 首批命中 | 最终回复含正确 ID | 工具总次数 | 其中 session_search | 平均耗时 |
|---|---:|---:|---:|---:|---:|
| 原说明 | 0/4 | 0/4 | 28 | 26 | 14.90 秒 |
| 跨工作区 | 2/4 | 4/4 | 14 | 9 | 9.22 秒 |
| 全局 | 4/4 | 4/4 | 9 | 4 | 7.65 秒 |

- 原说明下，GLM 两次只搜索正文，DeepSeek 两次虽调用列表但未填关键词，返回上限分别为 20、50。后两组的 8 次请求均用了标题的前两个字查询。
- “全局”组的 4 次首批调用都先列出 `session_search`，紧接着是 `list_peer_agents`。模型在看到搜索结果之前就已选好这两个工具。没有一次仅靠单次工具调用完成。DeepSeek 在明确问 ID 时还尝试了 `session_trace`，官方工具拒绝读取工作区外的目标。
- 另 6 次只查正文的请求都先调用了 `session_search`。DeepSeek 在原说明和“全局”组中还调用了列表。空索引只能验证工具选择，不能验证正文召回率。

保留“全局”版，明确可见范围并引导模型使用关键词。两种新说明最终命中率相同，每种问法和模型组合只跑了一次。首批命中和耗时差异仅描述这批样本，无法证明单加“全局”二字就能稳定提高准确率。更换主要模型、调整工具说明或线上再次出现反复搜索时可按此设置复测。
