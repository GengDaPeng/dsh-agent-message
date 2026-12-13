// Loaded only by the temporary Web profile in verify-harness.mjs.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

export const name = 'agent-message-integration'
export const inject = ['agents', 'tools', 'sessionController', 'sessionQuery']

// A deliberately unregistered provider lets the real Inbox claim messages offline.
const selection = { provider: 'integration-offline', model: 'fixture' }

async function verify(ctx) {
  const cwd = process.env.DSH_HOME
  const state = join(cwd, 'test-sessions.json')
  const phase = process.env.DSH_MSG_PHASE
  const controller = ctx.sessionController
  for (const tool of ['list_peer_agents', 'send_agent_message', 'check_delivery']) {
    assert.equal(ctx.tools.get(tool)?.host, 'independent', tool)
  }

  if (phase === 'create') {
    const { sessionId: sender } = await controller.create({ cwd })
    const { sessionId: receiver } = await controller.create({ cwd })
    ctx.agents.get(receiver).model.select(selection)
    await writeFile(state, JSON.stringify({ sender, receiver }))
    return
  }

  const session = JSON.parse(await readFile(state, 'utf8'))
  const { sender, receiver } = session
  const { agent } = await controller.resolveAgent(sender)
  assert.ok(agent)
  assert.equal(ctx.agents.get(receiver), undefined)

  async function call(name, args) {
    const { results } = await ctx.tools.execute({
      agent, signal: AbortSignal.timeout(10_000),
      calls: [{ type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(args) }],
    })
    const { result } = results[0]
    assert.equal(result.isError, false, name + ': ' + result.error?.message)
    return result.value
  }

  async function receipt(to, messageId) {
    const { entries } = await call('check_delivery', { to, messageId })
    assert.equal(entries[0].messageId, messageId)
    return entries[0].state
  }

  if (phase === 'restart') {
    assert.equal(await receipt(receiver, session.parentMessage), 'claimed')
    assert.equal(await receipt(session.fork, session.parentMessage), 'unknown')
    assert.equal(await receipt(session.fork, session.childMessage), 'claimed')
    assert.equal(ctx.agents.get(receiver), undefined)
    assert.equal(ctx.agents.get(session.fork), undefined)
    return
  }

  assert.equal(phase, 'deliver')
  const peers = await call('list_peer_agents', {})
  assert.equal(peers.find(row => row.id === receiver)?.status, 'offline')

  async function send(to, content) {
    const sent = await call('send_agent_message', { to, content })
    assert.equal(sent.state, 'accepted')
    assert.equal(sent.mode, 'followup')
    assert.ok(sent.messageId)
    const target = ctx.agents.get(to)
    assert.equal(target.model.current()?.model, selection.model)
    for (let attempt = 0; attempt < 100 && target.status === 'running'; attempt++) await wait(50)
    assert.equal(await receipt(to, sent.messageId), 'claimed', content)
    return sent.messageId
  }

  session.parentMessage = await send(receiver, 'Cold delivery')
  const parent = ctx.agents.get(receiver).session
  const { sessionId: fork } = await controller.fork({ sessionId: receiver, atSeq: parent.seq - 1 })
  assert.ok(ctx.agents.get(fork).session.inheritedEventCount > 0)
  assert.equal(await receipt(fork, session.parentMessage), 'unknown')
  session.fork = fork
  session.childMessage = await send(fork, 'Online delivery to fork')
  await writeFile(state, JSON.stringify(session))
}

export function apply(ctx) {
  // Run after the loader has mounted the complete Web composition.
  setImmediate(async () => {
    try {
      await verify(ctx)
      console.log('DSH_MSG_PASS')
    } catch (error) {
      console.error(error)
      console.log('DSH_MSG_FAIL')
    }
  })
}
