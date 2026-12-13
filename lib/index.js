import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage, freezeMessage } from '@deepseek-ai/dsh-llm/message'
import z from '@deepseek-ai/schemastery'

export const name = 'dsh-agent-message'
export const inject = ['agents', 'tools', 'sessionQuery']

/** Host 配置由 Harness Settings 持有，`.volatile()` 字段可在运行中更新。 */
export const Config = z.object({
  showTechnicalDetails: z.boolean().default(true).volatile(),
})

export function apply(ctx, config) {
  const agents = ctx.agents
  /** messageId -> { from, to, at, mode }；发送成功即记账，供批量查询及补充本进程发送信息。 */
  const sent = new Map()
  /** 记账表 FIFO 上限：超过则淘汰最老记录，内存恒定。 */
  const SENT_MAX = 1000
  const PAIR_MESSAGE_LIMIT = 10
  const PAIR_WINDOW_MS = 60_000
  const receiptMeaning = 'claimed 仅表示目标 turn 已从 Inbox 认领消息；传输回执不表示对方已读、回复或完成。'
  /** 无向 Session 对 -> 最近成功或正在进行的投递预留；只保护当前 Harness 进程。 */
  const pairSends = new Map()
  let lastPairPruneAt = 0

  function showTechnicalDetails() {
    const setting = config?.showTechnicalDetails
    return (setting?.get?.() ?? setting) !== false
  }

  function rememberSent(messageId, from, to, mode) {
    sent.set(messageId, { from, to, at: Date.now(), mode })
    if (sent.size > SENT_MAX) sent.delete(sent.keys().next().value)
  }

  function reservePairSend(from, to) {
    const now = Date.now()
    if (now < lastPairPruneAt || now - lastPairPruneAt >= PAIR_WINDOW_MS) {
      for (const [key, entries] of pairSends) {
        const active = entries.filter((entry) => now - entry.at < PAIR_WINDOW_MS)
        if (active.length === 0) pairSends.delete(key)
        else pairSends.set(key, active)
      }
      lastPairPruneAt = now
    }
    const key = JSON.stringify([String(from), String(to)].sort())
    const recent = (pairSends.get(key) ?? []).filter((entry) => now - entry.at < PAIR_WINDOW_MS)
    if (recent.length >= PAIR_MESSAGE_LIMIT) {
      pairSends.set(key, recent)
      const retryAfterSeconds = Math.max(1, Math.ceil((PAIR_WINDOW_MS - (now - recent[0].at)) / 1000))
      throw new Error('同一对会话 60 秒内最多投递 10 条消息；请勿立即重试，约 ' + retryAfterSeconds + ' 秒后窗口重置')
    }
    const reservation = { at: now }
    recent.push(reservation)
    pairSends.set(key, recent)
    return () => {
      const current = pairSends.get(key)
      if (current === undefined) return
      const index = current.indexOf(reservation)
      if (index !== -1) current.splice(index, 1)
      if (current.length === 0) pairSends.delete(key)
    }
  }

  /**
   * 等待共享恢复，但调用方取消后立即停止等待。
   *
   * Session Controller 的恢复没有调用方 signal：取消只结束本次工具调用，
   * 不撤回 Controller 已经开始的恢复，也不在取消后投递任何消息。
   */
  async function untilAborted(operation, signal) {
    if (signal === undefined) return operation
    signal.throwIfAborted()
    const aborted = Promise.withResolvers()
    const onAbort = () => { aborted.reject(signal.reason) }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      return await Promise.race([operation, aborted.promise])
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  /** 把 Session Controller 的稳定错误映射为插件对模型可读的拒绝。 */
  function targetResolutionError(id, error) {
    switch (error?.code) {
      case 'session/not-found':
        return new Error('会话不存在：' + id, { cause: error })
      case 'session/agent-busy':
        return new Error('目标是子代理，不能通过会话通信插件直接发送', { cause: error })
      case 'session/writer-held':
        return new Error('目标会话正被其他写者持有，暂时无法投递：' + id, { cause: error })
      default:
        return error instanceof Error ? error : new Error(String(error))
    }
  }

  function titleOf(agent) {
    const service = ctx.get('sessionTitle')
    if (service !== undefined) {
      try {
        const snapshot = service.get(agent.session)
        if (snapshot && typeof snapshot.title === 'string') return snapshot.title
      } catch (_) {}
    }
    return ''
  }

  /** 按原始索引重放完整 Inbox，只归集当前发送方的回执。 */
  function foldInbox(events, from, to) {
    function ownsMessage(message) {
      const source = message?.source
      if (source?.form !== 'relay' || source.senderSessionId !== from) return false
      if (source.kind === name) return source.targetSessionId === to
      // 早期插件 relay 没有目标字段，目标由其所在的自有 Inbox 日志确认。
      return source.kind === 'plugin' && source.plugin === name && source.targetSessionId === undefined
    }

    const state = { 'next-turn': [], 'next-step': [], claimed: new Set(), discarded: new Set() }
    for (const ev of events) {
      if (ev.type !== 'agent/inbox/spliced') continue
      const s = ev.data
      const list = state[s.target] ?? []
      const removed = list.splice(s.start, s.removedCount ?? 0, ...s.inserted)
      const bucket = s.outcome === 'canceled' ? state.discarded : state.claimed
      for (const message of removed) {
        if (ownsMessage(message)) bucket.add(message.id)
      }
    }
    return {
      pending: new Set(state['next-turn'].concat(state['next-step']).filter(ownsMessage).map((message) => message.id)),
      claimed: state.claimed,
      discarded: state.discarded,
    }
  }

  function archivedIds() {
    const workspace = ctx.get('workspaceRegistry')
    return new Set((workspace?.archivedSessionIds ?? []).map((id) => String(id)))
  }

  function assertTargetNotArchived(id) {
    if (archivedIds().has(String(id))) throw new Error('对方会话已归档，无法发送（请先取消归档）')
  }

  function isSubagentSession(header) {
    return header?.origin === 'subagent'
  }

  function assertPeerCaller(agent) {
    if (agent !== undefined && isSubagentSession(agent.session.header)) {
      throw new Error('子代理不能使用独立会话通信工具')
    }
  }

  function sessionQuery() {
    const query = ctx.get('sessionQuery')
    if (query === undefined) throw new Error('本部署缺少 sessionQuery，无法查询逻辑会话')
    return query
  }

  /** 列出其他独立会话：目录与状态先过滤，标题再字面预过滤；排序后才截断。 */
  async function listPeers(args, { agent: me, signal }) {
    const titleNeedle = args.query?.trim().toLowerCase()
    if (titleNeedle === '') throw new Error('query 不能为空或全为空白')
    if (args.cwd?.trim() === '') throw new Error('cwd 不能为空或全为空白')
    const limit = args.limit ?? 20
    if (limit < 1 || limit > 100) throw new Error('limit 必须在 1 到 100 之间')

    const query = sessionQuery()
    // 有 cwd 时用官方目录过滤，状态等条件在记录层继续收窄。
    const records = args.cwd !== undefined
      ? await query.filterSessions([{ kind: 'cwd', values: [args.cwd] }], signal)
      : await query.listSessions(signal)
    signal?.throwIfAborted()
    const archived = archivedIds()

    const candidates = []
    for (const record of records) {
      const header = record.header
      const id = String(header.id)
      if ((me !== undefined && String(me.id) === id) || archived.has(id) || isSubagentSession(header)) continue
      const status = agents.get(id)?.status ?? 'offline'
      if (args.status !== undefined && status !== args.status) continue
      candidates.push({ id, title: '', cwd: header.cwd ?? '', status, kind: 'peer', self: false })
    }

    let matched = candidates
    if (candidates.length > 0) {
      const snapshots = await query.readTitleSnapshots(candidates.map((row) => row.id), signal)
      const titleMap = new Map(snapshots
        .filter((t) => t.status === 'fulfilled' && typeof t.value?.title?.title === 'string')
        .map((t) => [String(t.sessionId), t.value.title.title]))
      for (const row of candidates) row.title = titleMap.get(row.id) ?? ''
      if (titleNeedle !== undefined) matched = candidates.filter((row) => row.title.toLowerCase().includes(titleNeedle))
    }

    const rank = { running: 0, idle: 1, offline: 2 }
    matched.sort((a, b) => {
      const ta = a.title || '~'
      const tb = b.title || '~'
      return rank[a.status] - rank[b.status]
        || (ta < tb ? -1 : ta > tb ? 1 : 0)
        || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    })

    return {
      items: matched.slice(0, limit).map((row) => (row.title === ''
        ? { ...row, title: '(无标题 · ' + row.id.replace(/^session-/, '').slice(0, 8) + ')' }
        : row)),
      total: matched.length,
      truncated: matched.length > limit,
    }
  }

  /**
   * 冷会话投递：由 Session Controller 统一恢复并发布 Agent，再排队 followup。
   *
   * 0.3 的 `resolveAgent()` 负责会话预置、模型选择、并发去重和恢复后的归属
   * 复检；恢复出的 Agent 由 Controller 保持常驻，插件不再持有或释放 handle。
   */
  async function resolveAndFollowup(id, message, signal) {
    const controller = ctx.get('sessionController')
    if (controller === undefined || typeof controller.resolveAgent !== 'function') {
      throw new Error('本部署缺少 sessionController，无法恢复离线会话')
    }
    const found = await untilAborted(controller.resolveAgent(id), signal)
    if (found === null || typeof found !== 'object') {
      throw new Error('Session Controller 返回了无效的恢复结果：' + id)
    }
    if ('error' in found) throw targetResolutionError(id, found.error)
    signal?.throwIfAborted()
    const target = found.agent
    if (target === undefined || typeof target.followup !== 'function') {
      throw new Error('Session Controller 没有返回可投递的 Agent：' + id)
    }
    if (String(target.id) !== String(id)) {
      throw new Error('恢复结果与目标会话不一致：' + id)
    }
    assertTargetNotArchived(id)
    if (isSubagentSession(target.session.header)) {
      throw new Error('目标是子代理，不能通过会话通信插件直接发送')
    }
    target.followup(message)
    return target
  }

  /**
   * 只保留本会话自有的事件，用于回执归属。
   *
   * 0.3 的在线 `Session` 与离线 `readSession()` 快照都公开
   * `inheritedEventCount`；边界缺失或越界时抛受控错误。静默按「没有继承
   * 历史」处理会把父会话的投递与认领历史折叠进分叉会话的回执。
   */
  function ownEventsOf(events, inherited, label) {
    if (!Array.isArray(events)
      || !Number.isSafeInteger(inherited) || inherited < 0 || inherited > events.length) {
      throw undecidableBoundary(label)
    }
    return events.slice(inherited)
  }

  function undecidableBoundary(label) {
    return new Error(
      '无法确定' + label + '的继承边界（宿主会话接口不受支持或格式异常）：已拒绝按无继承历史折叠回执。',
    )
  }

  /** 一次读取目标会话的自有事件，供同一批回执查询复用。 */
  async function deliverySnapshotOf(to, from) {
    const target = agents.get(to)
    if (target !== undefined) {
      const session = target.session
      const inherited = session.inheritedEventCount
      if (typeof session.readEvents !== 'function'
        || !Number.isSafeInteger(session.seq)
        || !Number.isSafeInteger(inherited) || inherited < 0 || inherited > session.seq) {
        throw undecidableBoundary('在线目标会话')
      }
      return foldInbox(await session.readEvents(inherited), from, to)
    }
    const query = sessionQuery()
    let inspected
    try {
      inspected = await query.readSession(to)
    } catch (error) {
      if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        return { pending: new Set(), claimed: new Set(), discarded: new Set() }
      }
      throw error
    }
    return foldInbox(ownEventsOf(inspected?.events, inspected?.inheritedEventCount, '离线目标会话'), from, to)
  }

  /** 回执状态：pending 排队中 / claimed 已认领 / discarded 被丢弃 / unknown 查无此消息。 */
  function deliveryStateOf(messageId, snapshot) {
    if (snapshot.pending.has(messageId)) return 'pending'
    if (snapshot.discarded.has(messageId)) return 'discarded'
    if (snapshot.claimed.has(messageId)) return 'claimed'
    return 'unknown'
  }

  ctx.tools.register(defineTool({
    name: 'list_peer_agents',
    host: 'independent',
    description:
      '按标题全局查找独立会话，搜索范围覆盖所有工作区。获取会话 ID、创建目录和运行状态。' +
      '用户要查找会话或获取会话 ID 时，优先使用此工具，将已知标题关键词填入 query。' +
      '查找历史对话正文时使用 session_search。' +
      '结果截断时缩小范围，同名无法区分时请用户确认。',
    parameters: {
      query: { type: 'string', description: '在标题中查找连续文字，忽略大小写，不搜正文。' },
      cwd: { type: 'string', description: '精确匹配会话创建目录。' },
      status: { type: 'string', enum: ['running', 'idle', 'offline'], description: 'offline 表示当前进程尚未加载。' },
      limit: { type: 'integer', description: '返回 1 到 100 条，默认 20 条。' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value) }]
      },
    },
    async execute(args, exec) {
      assertPeerCaller(exec.agent)
      return listPeers(args, exec)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'send_agent_message',
    host: 'independent',
    description:
      '向独立会话投递消息。用户明确要求发送，或已授权的协作需要时调用。' +
      '仅查看 @会话 引用时，使用它提供的快照。' +
      '收到 relay 并被明确要求回传业务结果时，在已有授权范围内用 senderSessionId 回复。' +
      '成功仅表示目标收件箱已接纳。' +
      '用户只要求发送时，只简短回复「已发送。」或同义句，不列 ID 或技术细节，不查回执，也不追问是否查询。',
    parameters: {
      to: {
        type: 'string',
        required: true,
        description:
          '目标会话的完整 Session ID。可使用用户给出的 ID、原生会话引用中的 ID，或 list_peer_agents 返回的 id。' +
          '回复 relay 时填写 senderSessionId。',
      },
      content: { type: 'string', required: true, description: '填写发给目标会话的业务正文和必要上下文。已授权的协作可自行撰写任务、问题或结果。' },
      mode: {
        type: 'string',
        enum: ['followup', 'inject', 'steer'],
        description:
          '按用户意图选择，无需先查状态。' +
          '普通转告或后续任务用 followup（默认），立即纠正当前工作用 steer，只补充背景且不打断用 inject。' +
          '插件在发送时检查目标状态，后两者仅限运行中的目标。',
      },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        return [{ type: 'text', text: '目标收件箱已接纳。\nmessageId: ' + value.messageId }]
      },
      presentationMeta(_args, value) {
        return value
      },
    },
    presentResult(_args, result) {
      const meta = result.meta
      if (result.isError || meta === null || typeof meta !== 'object' || Array.isArray(meta)) return
      const messageId = typeof meta.messageId === 'string' ? meta.messageId : ''
      const detailed = showTechnicalDetails()
      const summary = detailed && typeof meta.text === 'string' ? meta.text : '目标会话已接受投递。'
      const text = summary
        + (messageId ? '\nmessageId: ' + messageId : '')
      const details = detailed
        ? '\n' + JSON.stringify({ to: meta.to, mode: meta.mode, state: meta.state, targetRuntimeStatus: meta.targetRuntimeStatus })
        : ''
      return {
        card: 'generic',
        title: '消息已投递',
        content: [{ type: 'text', text: text + details }],
      }
    },
    async execute(args, exec) {
      const me = exec.agent
      if (me === undefined) throw new Error('no calling agent')
      assertPeerCaller(me)
      const to = String(args.to)
      if (to === '' || to === String(me.id)) throw new Error('不能给自己发消息')
      if (args.content.trim() === '') throw new Error('消息正文不能为空或全为空白')
      if (args.content.includes('<dsh-agent-message>') || args.content.includes('</dsh-agent-message>')) {
        throw new Error('消息正文不能包含保留协议标签 dsh-agent-message')
      }

      const signal = exec.signal
      signal?.throwIfAborted()
      assertTargetNotArchived(to)
      const mode = args.mode ?? 'followup'
      const target = agents.get(to)
      if (target !== undefined) {
        if (isSubagentSession(target.session.header)) {
          throw new Error('目标是子代理，不能通过会话通信插件直接发送')
        }
        if (mode !== 'followup' && target.status !== 'running') {
          throw new Error(mode + ' 仅用于 running 会话；目标当前状态：' + target.status + '。未投递，请勿自动改为 followup 唤醒目标。')
        }
      } else if (mode !== 'followup') {
        throw new Error('目标离线（进程里未加载）：' + mode + ' 仅用于 running 会话。未投递，请勿自动改为 followup 唤醒目标。')
      }

      const myTitle = titleOf(me) || String(me.id)
      const source = {
        kind: name,
        form: 'relay',
        protocolVersion: 1,
        senderSessionId: String(me.id),
        targetSessionId: String(to),
        senderTitle: myTitle,
      }
      const identified = createUserMessage({ content: [{ type: 'text', text: args.content }], source })
      const relayHeader = JSON.stringify({ senderSessionId: source.senderSessionId })
      const message = freezeMessage({
        ...identified,
        content: [{ type: 'text', text: '<dsh-agent-message>' + relayHeader + '</dsh-agent-message>\n\n' + args.content }],
      })

      let usedMode = ''
      let targetRuntimeStatus = 'offline'

      const rollbackPairSend = reservePairSend(me.id, to)
      try {
        if (target !== undefined) {
          if (mode === 'followup') { target.followup(message); usedMode = mode }
          else if (mode === 'inject') { target.inject(message); usedMode = 'inject' }
          else { target.steer(message); usedMode = 'steer' }
          targetRuntimeStatus = target.status
        } else {
          const resumed = await resolveAndFollowup(to, message, signal)
          usedMode = 'followup'
          targetRuntimeStatus = resumed.status
        }
      } catch (error) {
        rollbackPairSend()
        throw error
      }

      rememberSent(message.id, source.senderSessionId, source.targetSessionId, usedMode)
      return {
        ok: true,
        to: String(to),
        mode: usedMode,
        messageId: message.id,
        state: 'accepted',
        targetRuntimeStatus,
        text: '会话 ' + String(to) + ' 已接受投递（' + usedMode + '）。这不表示对方已读、回复或完成。',
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'check_delivery',
    host: 'independent',
    description:
      '仅在用户明确要求查看投递状态或已授权的跟踪任务需要时，查询本会话发出的消息。单次查询报告当前状态即可，不主动轮询。' +
      '指定 messageId 查单条，可跨重启。省略时查本进程保留的发送记录。' +
      'pending 等待认领，claimed 已被目标轮次认领，discarded 已丢弃，unknown 无可核验回执。' +
      'targetRuntimeStatus 仅表示目标运行状态。',
    parameters: {
      to: { type: 'string', required: true, description: '原始发送时使用的目标 Session ID。' },
      messageId: { type: 'string', description: '可选：只查这一条消息（来自 send_agent_message 的返回值）。' },
    },
    output: {
      schema: { type: 'json' },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    async execute(args, exec) {
      const me = exec?.agent
      if (me === undefined) throw new Error('no calling agent')
      assertPeerCaller(me)

      const from = String(me.id)
      const { to, messageId } = args
      const targetRuntimeStatus = agents.get(to)?.status ?? 'offline'
      const ownsEntry = (entry) => entry.from === from && entry.to === to
      const tracked = messageId === undefined ? undefined : sent.get(messageId)
      if (tracked !== undefined && !ownsEntry(tracked)) {
        return { to, receiptMeaning, entries: [{ messageId, state: 'unknown', targetRuntimeStatus }] }
      }

      const wanted = messageId === undefined
        ? [...sent.entries()].filter(([, entry]) => ownsEntry(entry))
        : [[messageId, tracked]]
      if (wanted.length === 0) return { to, receiptMeaning, entries: [] }

      const snapshot = await deliverySnapshotOf(to, from)
      const entries = wanted.map(([id, entry]) => ({
        messageId: id,
        ...(entry !== undefined ? { sentAt: entry.at, mode: entry.mode } : {}),
        state: deliveryStateOf(id, snapshot),
        targetRuntimeStatus,
      }))
      return { to, receiptMeaning, entries }
    },
  }))
}
