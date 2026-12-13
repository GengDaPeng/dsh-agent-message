# dsh-agent-message 架构设计 v2

> 状态：现役架构与实现合同
>
> 初稿：2026-08-14
>
> 本次修订：2026-12-13（Harness `0.3.0-rc.1` 适配）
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

工具描述只需告诉模型：当当前请求，或用户已经授予的编排职责，明确要求向其他 Agent 或 Session 传递信息时调用。无需加入全局、持续干扰每轮推理的复杂判断提示词。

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

三种模式都表示“给 B 一条信息”，差别只在调度方式。

| 模式 | 用户语义 | 目标状态 | Harness 行为 |
|---|---|---|---|
| `followup` | 排队的新任务 | running / idle / offline | running 时等待当前任务结束后形成独立 turn；idle 时立即开始；offline 时先由 Session Controller `resolveAgent()` 恢复再投递 |
| `steer` | 立即介入并纠正当前任务 | **仅 running** | 插入 next-step 并唤醒，在最近步骤边界被领取 |
| `inject` | 不改变当前目标，只补充背景 | **仅 running** | 插入 next-step，不额外 wake，在下一步骤读取 |

规则：

1. 默认始终是 `followup`；
2. 插件不得仅根据目标当前是 running 就自动改成 `steer` 或 `inject`；
3. `steer` 和 `inject` 必须来自用户明确语义或已授权编排策略；
4. 用户无需说出模式名；Agent 根据整句意图选择，无法判断时继续使用默认 `followup`；
5. Host 在实际调用时再次校验目标确实为 running；Client 展示的状态只作参考；
6. `steer` 不是取消正在执行的工具，而是在 Harness 可处理的最近步骤边界介入；
7. `inject` 不“唤醒”目标，因为它只允许用于本来就在运行的目标；
8. 离线目标只支持 `followup`，不对 `steer/inject` 自动降级。
9. Host 拒绝不可用模式后，Agent 可在仍符合用户意图时重新调用 `followup`；这是新的显式调用，不是 Host 自动降级。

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

从 Harness `0.2.1-rc.2` 起（`0.2.2-rc.1` 复核渲染路径未变），relay 的两种落点都由原生 Client 渲染，Plugin Client 只做叠加增强：

- **context 行**：原生按 `source.form === "relay"` + `source.senderSessionId` 渲染 `[data-context-form="relay"]`、`[data-context-relay-sender]`、`[data-context-text]`。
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

最小可重复验证：

```sh
pnpm test
node scripts/verify-0.2.mjs
node scripts/verify-0.2.mjs --with-headless   # 一次模型调用
node scripts/verify-0.2-web.mjs
pnpm run test:web-smoke
pnpm peers check
```

`test:web-smoke` 启动当前 Web Profile，验证组合中只有一份 Harness 原生 `ui-reference` 与本插件，并检查首页 HTTP 200；它不替代真实浏览器交互。`scripts/verify-0.2.mjs` / `verify-0.2-web.mjs` 保留历史名称，用本机捆绑的 `dsh` CLI 在 `dsh-msg-*` 临时 profile 里安装当前 checkout 做真机校验，不触碰既有 profile；0.3 发布前需在 0.3 宿主上重跑。

2026-08-31 在 Harness `0.1.1-rc.2` 上使用两个 `DeepSeek-V4-Flash + Low` 会话完成真实浏览器冒烟：

- Harness 原生 `@` 菜单可选 Session，并产生结构化引用与有界快照；
- A 通过插件发送唯一验证串，B 原样回传，双向 relay 卡片均正确显示；
- 发送方跳转、复制 Session ID、设置开关与重置、跟随 Harness locale 均通过；
- 模型可见的来源协议头在界面中隐藏，仅作为持久 source 的回复寻址投影。

2026-10-19 在 Harness `0.2.1-rc.2` 上完成 0.2.x 兼容移植与真机验证（Node.js `24.x`）：

- `pnpm test` 51/51 通过；`--dump-config` 组合出 `dsh-agent-message` bundle，失败模式行 0；
- 真机 headless 会话中 `list_peer_agents` 返回 14 条 `session-` 会话，`send_agent_message` 可投递；
- 端到端投递：A `session-b9dd6194…` → 离线 B `session-feb23767…`（`messageId b0778001…`）。B 的持久日志出现 `agent/inbox/spliced`（`next-turn`）与 `user/message`，`source = { kind: "dsh-agent-message", form: "relay", senderSessionId: A }`，正文以 `<dsh-agent-message>{"senderSessionId":…}</dsh-agent-message>` 开头；B 被自动 resume 并完成该 turn；
- Web 真机：`plugins/??dsh-agent-message/client.js&rev=…` 返回 200 且含 `dsh-agent-message-client`，启动无 client 加载错误；真实浏览器中确认 client 半区 `apply` 生效（注入样式表存在）、`conversation.session.header.actions` 的「复制ID」按钮渲染、turn-trigger relay 行展开后被标记 `data-agent-msg-relay-card`、协议首行被剥离、`来自会话 · <标题>:` 发送方行生成且点击后主视图切换到发送方会话；client Inspect 服务目录确认 `slots`、`timer`、`sessions`、`uiWorkspace`、`locale` 五个注入服务均存在。

2026-11-10 在 Harness `0.2.2-rc.1` 上完成新版适配复核与真机验证（Node.js `24.x`；app 内 `cordis 4.1.0`、`schemastery 3.19.0`、`@deepseek-ai/dsh-* 0.2.2-rc.1`）：

- 合同比对：`defineTool` / `ToolDefinition`（含 `output.render`、`presentationMeta`、`presentResult`）、`createUserMessage` / `freezeMessage`、`Agent.status/followup/inject/steer/session`、`agent/inbox/spliced`、`session-query` 整包、`sessionTitle.get()`、`workspaceRegistry.archivedSessionIds`、`agents.resume(ResumeAgentOptions)`、`agent/disposed`、Client `slots`、`ISessions.list`、`locale`、`uiWorkspace.openSession`、`timer.timeout`、`__ModuleLoader__.load` 均未变；0.2.2 要求迁移的 Session Projection 异步注册、`tools.resolve/executable`、`agent/request` 路由与 PTC 拆分本插件均未使用。
- `pnpm test` 53/53 通过；`scripts/verify-0.2.mjs` PASS 4/4（临时 profile 创建、安装、`--dump-config` 组合出 `dsh-agent-message` bundle，失败模式行 0）；`scripts/verify-0.2-web.mjs` PASS 5/5（served HTML 注册插件 client、`plugins/??dsh-agent-message/client.js&rev=…` 返回 200 且含 `dsh-agent-message-client`、启动无 client 加载错误）。
- 真实浏览器（临时 web profile）：client `apply` 生效（插件样式表存在）、reload 后无 JS 错误、插件页显示组件运行中；0.2.2 新增的插件富文本详情可正常渲染 README。复制 Session ID 已改由 Harness 原生能力提供，插件不再注册 `conversation.session.header.actions` 按钮。
- 设置入口：0.2.2 插件管理页按 `plugins.bundle.config` 槽渲染插件包配置区；插件已在 `dsh-agent-message` 注册表单（插件详情页可见），配置值仍由 Harness settings 文档持有（`Config` 的 `.volatile()` 字段原地生效）。
- 清理：移除 0.2.1/0.2.2 聊天 DOM 中均不存在的 `[data-disclosure-row]` 自动展开路径；移除 Harness 已不读取的 `dshx.contributes` 清单字段。

2026-12-13 针对 Harness `0.3.0-rc.1` 完成静态合同比对与隔离回归（**尚未做真机验证**）：

- 对照官方 `deepseek-ai/deepseek-harness` tag `dsh-v0.3.0-rc.1`：冷恢复改用 `ctx.sessionController.resolveAgent()`；该接口内部完成会话观察、按 `agentPreset` projection 组合预置、并发恢复去重，并以保留下来的 session 模型选择调用 `agents.resume()`；插件不再传 `agentOptions` 快照、不再持有 handle。
- 回执在线改读 `Session.readEvents(inheritedEventCount)`，离线改读 `sessionQuery.readSession()` 的 `inheritedEventCount`；不再调用已弃用的 `Session.ownEvents()` / `observation.events`，也不再回退旧 `header.seedLength`。
- 依赖与 lockfile：`devDependencies` 为 `@deepseek-ai/dsh-llm` / `@deepseek-ai/dsh-tools` 0.3.0-rc.1、`@deepseek-ai/schemastery` 3.20.0、`@deepseek-ai/cordis` 4.2.0；`pnpm-lock.yaml` 由项目锁定的 pnpm 11.1.1 在隔离副本中重新生成，并以 `--frozen-lockfile --ignore-scripts` 安装验证。
- 在隔离副本中用 portable Node 24.22.3、真实 `dsh-tools`/`dsh-llm` 0.3.0-rc.1 包与合成 Host 上下文运行 `pnpm test`：**61/61 通过**（Host 44 + Client 16 + 发布包 1），覆盖 resolveAgent 冷恢复、并发共享、取消、归档/子代理恢复前后复检、回执边界、工具集与 Windows 发布包测试；`pnpm peers check` 无问题。**尚未执行**真实 0.3 宿主、Web 浏览器与 0.3 真机脚本。
