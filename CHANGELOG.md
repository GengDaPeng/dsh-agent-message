# 更新日志

## [1.6.7] - 2026-12-24

### 适配

- 适配 DeepSeek Harness `0.4.0-alpha.1`：`engines.dsh` 升级为 `^0.4.0-alpha.1`，
  peer/dev 依赖同步至 `@deepseek-ai/dsh-llm` / `dsh-tools@0.4.0-alpha.1`、
  `@deepseek-ai/schemastery@3.20.2-alpha.3`、`@deepseek-ai/cordis@4.2.2-alpha.3`。
- Harness 0.4 的原生 `RelayBody` 已为 context 注入的 relay 消息显示发送方行；
  Client 复用该行解析标题、改为可点击的 `来自会话 · <名称>:` 并隐藏协议首行，
  `followup` 唤醒新 turn 的 turn-trigger 路径保持原有补行行为。发送格式与
  持久化 `relay` 来源不变。
- 新增 0.4 原生 `RelayBody` 回归测试；隔离 Web profile 集成验证在
  `0.4.0-alpha.1` 上通过打包安装、在线/离线投递、重启查询和分叉回执。

### 新增

- 找不到目标会话时，可按标题关键词、创建目录、运行状态组合筛选。
  `list_peer_agents` 默认最多返回 20 条，排除调用方自身。
  工具返回值由数组调整为 `{items, total, truncated}`，直接调用方请从
  `items` 读取候选，并在 `truncated` 为真时缩小筛选范围。

### 优化

- 只记得会话标题、想找会话 ID 时，提示 Agent 优先跨工作区按标题查找，
  避免在当前工作区反复搜索对话正文。查找正文仍可使用 Harness 的 `session_search`。
- 已知目标会话时，Agent 按你的意图直接发送，插件在投递时检查运行状态。
  后续任务排到下一轮，紧急纠正和背景补充只进入正在进行的工作。
  若目标已空闲或离线，后两种请求会返回未投递的原因，避免意外唤醒目标。
- 精简跨会话消息发送后的代理回复。普通发送成功后默认仅作
  简短确认，避免重复展示技术信息、主动查询回执或追问用户。
  仍可根据用户要求或已授权的跟踪任务查询投递状态。
