import { chmod, mkdir, readdir, rm, unlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  buildCleanCliEnv,
  buildCliHandoffBody,
  buildCliSubject,
  extractChatIdFromCliOutput,
  isExecutableFile,
  isStaleOrClosedChatError,
  isSystemScreenReaderOutput,
  OrcaCliDispatcher,
  resolveOrcaCliCommand,
  STRIPPED_ORCA_ENV_KEYS,
  type CliCommandRequest,
  type CliCommandResult
} from './bot/cli-dispatcher'
import { extractBotRouteCommand, extractNewCommand } from './guard'
import type { LarkIncomingMessage } from './lark/types'
import { MockLarkTransport } from './mock-transport'
import {
  findBotRouteByName,
  isReservedBotRouteName,
  isValidBotRouteName,
  RESERVED_BOT_ROUTE_NAMES,
  resolveBotRoutes,
  summarizeBotRoutes,
  VALID_BOT_NAME_RE
} from './routes'
import { BridgeStore, STORAGE_KEYS } from './store'
import * as main from './worker'
import { getActiveBridgeController, SECRET_APP_SECRET, setWorkerTestOverrides } from './worker'

test('first group attachment uses the replied thread directory and a reset with explicit quote reuses it', async () => {
  const dir = join(tmpdir(), `thread-attachment-${Date.now()}`)
  const transport = new MockLarkTransport()
  const bodies: string[] = []
  setWorkerTestOverrides({ createTransport: async () => transport, startCallbackServer: false, now: () => NOW,
    runCliCommand: async req => { bodies.push(req.stdin ?? ''); return { exitCode: 0, signal: null,
      stdout: makeOrcaSendFullJson({ messageId: 'sent', chatId: 'attachment-chat' }), stderr: '' } }
  })
  const host = mockHost({ settings: { appId: 'cli_app', targetBot: 'Relay', allowedChatIds: 'oc_group', autoConnect: true, fileDownloadEnabled: true, fileDownloadDir: dir },
    secrets: { [SECRET_APP_SECRET]: 'secret' }, storage: { [STORAGE_KEYS.owner]: { ownerOpenId: 'ou_owner_1', pairedAt: NOW } } })
  const worker = await mountWorker(main, { host })
  try {
    transport.resourceLookup.set('first-file', 'root log')
    const rawContent = '{"file_key":"first-file","file_name":"root.log"}'
    const routing = { chatType: 'group' as const, chatId: 'oc_group', mentions: [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'Bot' }] }
    await transport.simulateIncoming(makeMessage({ ...routing, messageId: 'first-file-message', messageType: 'file', rawContent, text: '@_user_1 /Relay analyze' }))
    assert.equal(transport.downloadResourceCalls.length, 1)
    transport.threadLookup.set('omt_reply_first-file-message', { items: [{ messageId: 'first-file-message', msgType: 'file', content: rawContent, createTimeMs: NOW }], hasMore: false })
    await transport.simulateIncoming(makeMessage({ ...routing, messageId: 'followup', threadId: 'omt_reply_first-file-message', rootId: 'first-file-message', parentId: 'first-file-message',
      createTimeMs: NOW + 1, text: '@_user_1 /Relay /new analyze again' }))
    assert.equal(transport.downloadResourceCalls.length, 1)
    assert.match(bodies.at(-1)!, /本地缓存复用/)
    assert.ok(!bodies.at(-1)!.includes('root-2.log'))
    const botDirs = await readdir(join(dir, 'Relay'))
    let dataFiles = 0
    for (const session of botDirs) dataFiles += (await readdir(join(dir, 'Relay', session))).filter(name => name.endsWith('.log')).length
    assert.equal(dataFiles, 1)
  } finally { await worker.deactivate(); await rm(dir, { recursive: true, force: true }) }
})

const NOW = 1_795_680_000_000

function makeMessage(overrides: Partial<LarkIncomingMessage> = {}): LarkIncomingMessage {
  return {
    messageId: 'om_cli_1',
    chatId: 'oc_dm_owner',
    chatType: 'p2p',
    senderOpenId: 'ou_owner_1',
    senderType: 'user',
    senderName: 'Owner',
    messageType: 'text',
    rawContent: JSON.stringify({ text: overrides.text ?? 'hello' }),
    text: 'hello',
    mentions: [],
    createTimeMs: NOW,
    ...overrides
  }
}

/** Synthesizes the exact `orca orchestration send --json --full` output shape verified on Orca 1.4.290. */
function makeOrcaSendFullJson(params: {
  chatId: string
  messageId: string
  fromHandle?: string
  subject?: string
  body?: string
}): string {
  return JSON.stringify({
    id: 'ec97e279-4acb-4deb-8174-64eb38ce1578',
    ok: true,
    result: {
      message: {
        id: params.messageId,
        run_id: 'run_unbound',
        delivery_contract: 'current_delivery',
        from_handle: params.fromHandle ?? 'lark-bot-bridge',
        to_handle: `orca_session_id:${params.chatId}`,
        subject: params.subject ?? 'subject',
        body: params.body ?? '',
        type: 'handoff',
        priority: 'normal',
        thread_id: null,
        payload: '{}',
        created_at: '2026-12-06T13:27:05Z',
        delivered_at: null
      },
      next: 'Delivered, not read yet.',
      mutation: {
        requestId: '578fc37a-c6df-41c7-bde9-f1bcc025cc8d',
        replayed: false
      }
    },
    _meta: {
      runtimeId: '7d8b086b-bbdb-420f-9085-69a3c6777bc3'
    }
  })
}

afterEach(async () => {
  await main.deactivate()
  setWorkerTestOverrides(null)
})

test('same-topic out-of-order dispatch preserves the latest watermark and watermark write failures leave accepted requests dispatched', async () => {
  const transport = new MockLarkTransport()
  setWorkerTestOverrides({ createTransport: async () => transport, startCallbackServer: false, now: () => NOW,
    runCliCommand: async () => ({ exitCode: 0, signal: null, stdout: makeOrcaSendFullJson({ messageId: 'sent', chatId: 'shared-chat' }), stderr: '' })
  })
  const host = mockHost({ settings: { appId: 'cli_app', targetBot: 'Relay', autoConnect: true }, secrets: { [SECRET_APP_SECRET]: 'secret' },
    storage: { [STORAGE_KEYS.owner]: { ownerOpenId: 'ou_owner_1', pairedAt: NOW } } })
  const worker = await mountWorker(main, { host })
  const send = (messageId: string, createTimeMs: number) => transport.simulateIncoming(makeMessage({ messageId, createTimeMs, threadId: 'same-topic' }))
  try {
    await send('initial', NOW)
    const store = getActiveBridgeController()!.store
    const key = store.listRequests().find((request) => request.messageId === 'initial')!.conversationKey
    let releaseOlder!: () => void
    let enteredOlder!: () => void
    const gate = new Promise<void>((resolve) => { releaseOlder = resolve })
    const entered = new Promise<void>((resolve) => { enteredOlder = resolve })
    let blockNext = true
    transport.threadLookup.set('same-topic', async () => {
      if (blockNext) { blockNext = false; enteredOlder(); await gate }
      return { items: [], hasMore: false }
    })
    const older = send('older', NOW + 1)
    await entered
    try {
      await send('newer', NOW + 2)
      assert.equal(store.getChatSession(key)!.lastSyncedMessageId, 'newer')
    } finally { releaseOlder() }
    await older
    assert.equal(store.getChatSession(key)!.lastSyncedCreateTimeMs, NOW + 2)
    assert.equal(store.getChatSession(key)!.lastSyncedMessageId, 'newer')

    const upsert = store.upsertChatSession.bind(store)
    store.upsertChatSession = async (key, session, aliases) => {
      if (session.lastSyncedCreateTimeMs !== undefined) throw new Error('simulated watermark write failure')
      return upsert(key, session, aliases)
    }
    try {
      await send('accepted-with-failed-watermark', NOW + 3)
      const record = store.listRequests().find((request) => request.messageId === 'accepted-with-failed-watermark')!
      assert.equal(record.status, 'dispatched')
      assert.equal(record.outcome, undefined)
      assert.equal(store.getChatSession(key)!.lastSyncedMessageId, 'newer')
    } finally { store.upsertChatSession = upsert }
  } finally { await worker.deactivate() }
})

test('queued session route refreshes preserve watermark fields, and stale writes merge monotonically across aliases', async () => {
  const mem = new Map<string, unknown>()
  const storage = { get: async (key: string) => mem.get(key) as never, set: async (key: string, value: unknown) => { mem.set(key, value) }, delete: async (key: string) => { mem.delete(key) } }
  const store = new BridgeStore(storage)
  const route = { chatId: 'shared', botName: 'Relay', updatedAt: NOW }
  await store.upsertChatSession('topic', { ...route, lastSyncedCreateTimeMs: 10, lastSyncedMessageId: 'a' }, ['alias'])
  await Promise.all([
    store.upsertChatSession('topic', { ...route, lastSyncedCreateTimeMs: 30, lastSyncedMessageId: 'z' }, ['alias']),
    store.upsertChatSession('alias', route, ['topic']),
    store.upsertChatSession('topic', { ...route, lastSyncedCreateTimeMs: 20, lastSyncedMessageId: 'old' }, ['alias']),
    store.upsertChatSession('alias', { ...route, lastSyncedCreateTimeMs: 30, lastSyncedMessageId: 'a' }, ['topic'])
  ])
  assert.equal(store.getChatSession('topic')!.lastSyncedCreateTimeMs, 30)
  assert.equal(store.getChatSession('topic')!.lastSyncedMessageId, 'z')
  assert.deepEqual(store.getChatSession('topic'), store.getChatSession('alias'))
  const loaded = new BridgeStore(storage)
  await loaded.load()
  assert.equal(loaded.getChatSession('alias')!.lastSyncedMessageId, 'z')
  await store.upsertChatSession('topic', { ...route, chatId: 'new-session' })
  assert.equal(store.getChatSession('topic')!.lastSyncedCreateTimeMs, undefined)
})

test('orca-cli thread watermark survives reload, skips old attachments, resets for new and bot switch, and never advances on rejection', async () => {
  const dir = join(tmpdir(), `thread-watermark-${Date.now()}`)
  const transport = new MockLarkTransport()
  const bodies: string[] = []
  let rejected = false
  let count = 0
  setWorkerTestOverrides({ createTransport: async () => transport, startCallbackServer: false, now: () => NOW,
    runCliCommand: async (req) => {
      bodies.push(req.stdin ?? '')
      if (rejected) return { exitCode: 1, signal: null, stdout: JSON.stringify({ ok: false, error: { code: 'busy', message: 'busy' } }), stderr: '' }
      const selector = req.args[req.args.indexOf('--chat') + 1]
      return { exitCode: 0, signal: null, stdout: makeOrcaSendFullJson({ messageId: 'sent', chatId: selector === 'new' ? `chat-${++count}` : selector }), stderr: '' }
    }
  })
  const host = mockHost({ settings: { appId: 'cli_app', targetBot: 'Relay', botRoutes: 'Coder', allowedChatIds: 'oc_group', autoConnect: true, fileDownloadEnabled: true, fileDownloadDir: dir },
    secrets: { [SECRET_APP_SECRET]: 'secret' }, storage: { [STORAGE_KEYS.owner]: { ownerOpenId: 'ou_owner_1', pairedAt: NOW } } })
  const worker = await mountWorker(main, { host })
  const root = { messageId: 'root', msgType: 'file', createTimeMs: NOW - 10, content: JSON.stringify({ file_key: 'root-file', file_name: 'root.log' }) }
  transport.resourceLookup.set('root-file', 'root log')
  transport.threadLookup.set('thread', { items: [root], hasMore: false })
  const send = async (id: string, time: number, command = 'analyze') => {
    await transport.simulateIncoming(makeMessage({ messageId: id, createTimeMs: time, chatType: 'group', chatId: 'oc_group', rootId: 'root', threadId: 'thread',
      text: `@_user_1 ${command.startsWith('/Coder') ? command : `/Relay ${command}`}`, mentions: [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'Bot' }] }))
  }
  try {
    await send('first', NOW)
    assert.match(bodies.at(-1)!, /root.log/)
    const store = getActiveBridgeController()!.store
    const key = store.listRequests().find((r) => r.messageId === 'first')!.conversationKey
    assert.equal(store.getChatSession(key)!.lastSyncedCreateTimeMs, NOW)
    const reloaded = new BridgeStore({ get: async (key) => host.data().storage[key] as never, set: async () => {}, delete: async () => {} })
    await reloaded.load()
    assert.equal(reloaded.getChatSession(key)!.lastSyncedMessageId, 'first')
    transport.threadLookup.set('thread', { items: [root, { messageId: 'middle', msgType: 'text', createTimeMs: NOW + 1, content: '{"text":"new middle"}' }], hasMore: false })
    await send('second', NOW + 2)
    assert.match(bodies.at(-1)!, /new middle/)
    assert.ok(!bodies.at(-1)!.includes('root.log'))
    assert.equal(transport.downloadResourceCalls.length, 1, 'old root is not downloaded as root-2.log')
    rejected = true
    await send('failed', NOW + 3)
    assert.equal(store.getChatSession(key)!.lastSyncedMessageId, 'second')
    rejected = false
    await send('reset', NOW + 4, '/new fresh request')
    assert.match(bodies.at(-1)!, /root.log/)
    assert.match(bodies.at(-1)!, /本地缓存复用/)
    assert.ok(!bodies.at(-1)!.includes('root-2.log'))
    assert.equal(transport.downloadResourceCalls.length, 1)
    await send('switch', NOW + 5, '/Coder analyze')
    assert.match(bodies.at(-1)!, /root.log/)
    assert.equal(transport.downloadResourceCalls.length, 2, 'a different Bot has its own attachment scope')
  } finally {
    await worker.deactivate()
    await rm(dir, { recursive: true, force: true })
  }
})

test('orca-cli mode: creates new Orca chat on first message, reuses same chatId on follow-ups (DM & group threads), embeds MCP contract, and survives restart', async () => {
  let fakeNow = NOW
  let chatCounter = 0
  let msgCounter = 0
  const cliCalls: CliCommandRequest[] = []
  let transport = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })

  const runCliCommand = async (req: CliCommandRequest): Promise<CliCommandResult> => {
    cliCalls.push(structuredClone(req))
    const chatIdx = req.args.indexOf('--chat')
    const chatArg = chatIdx >= 0 ? req.args[chatIdx + 1] : ''
    const resolvedChatId =
      chatArg === 'new' ? `0830a72c-19a7-4898-8489-00000000000${++chatCounter}` : chatArg
    return {
      exitCode: 0,
      signal: null,
      stdout: makeOrcaSendFullJson({
        chatId: resolvedChatId,
        messageId: `msg_cli_${++msgCounter}`,
        body: req.stdin
      }),
      stderr: ''
    }
  }

  setWorkerTestOverrides({
    createTransport: async () => transport,
    runCliCommand,
    startCallbackServer: false,
    now: () => fakeNow
  })

  const host = mockHost({
    settings: {
      appId: 'cli_team_app',
      domain: 'https://open.feishu.cn',
      targetBot: 'Relay',
      // Default dispatchMode is 'orca-cli', and NO webhookUrl is configured!
      webhookUrl: '',
      botRoutes: 'Coder\nReviewer',
      allowedChatIds: 'oc_team_group',
      requestTimeoutSec: 600,
      autoConnect: true
    },
    secrets: { [SECRET_APP_SECRET]: 'sec_test_123' },
    storage: {
      [STORAGE_KEYS.owner]: {
        ownerOpenId: 'ou_owner_1',
        ownerDmChatId: 'oc_dm_owner',
        pairedAt: fakeNow - 10_000
      }
    }
  })

  const worker1 = await mountWorker(main, { host })
  const snap0 = await worker1.request('bridge.getSnapshot')
  assert.equal(snap0.dispatchMode, 'orca-cli')
  assert.equal(snap0.webhookConfigured, false)
  assert.deepEqual(
    snap0.routes.map((r) => r.name),
    ['Relay', 'Coder', 'Reviewer']
  )

  // 1. First DM message -> `--chat new` to `bot:Relay`, parses chatId `...001`, embeds MCP contract on stdin.
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_dm_1',
      text: '帮我分析一下昨晚的充电日志异常'
    })
  )
  assert.equal(cliCalls.length, 1)
  const firstCall = cliCalls[0]
  assert.ok(firstCall.args.includes('--from'))
  assert.equal(firstCall.args[firstCall.args.indexOf('--to') + 1], 'bot:Relay')
  assert.equal(firstCall.args[firstCall.args.indexOf('--chat') + 1], 'new')
  assert.equal(firstCall.args[firstCall.args.indexOf('--type') + 1], 'handoff')
  assert.equal(firstCall.args[firstCall.args.indexOf('--body-file') + 1], '-')
  assert.ok(firstCall.args.includes('--json'))
  assert.ok(firstCall.args.includes('--full'))
  assert.match(firstCall.args[firstCall.args.indexOf('--subject') + 1], /充电日志异常/)

  // Verify MCP writeback contract in stdin body (and zero raw open_id / chat_id leakage).
  const ctrl1 = getActiveBridgeController()!
  const req1 = ctrl1.store.listRequests()[0]
  assert.ok(firstCall.stdin?.includes(req1.requestId))
  assert.ok(firstCall.stdin?.includes(req1.conversationKey))
  assert.ok(firstCall.stdin?.includes('lark_bridge_report_progress'))
  assert.ok(firstCall.stdin?.includes('lark_bridge_complete'))
  assert.ok(firstCall.stdin?.includes('lark_bridge_fail'))
  assert.ok(firstCall.stdin?.includes('lark_bridge_notify'))
  assert.equal(firstCall.stdin?.includes('ou_owner_1'), false)
  assert.equal(firstCall.stdin?.includes('oc_dm_owner'), false)

  const dmChatId = '0830a72c-19a7-4898-8489-000000000001'
  assert.equal(ctrl1.store.getChatSession(req1.conversationKey)?.chatId, dmChatId)
  assert.equal(ctrl1.store.getChatSession(req1.conversationKey)?.botName, 'Relay')

  // Bot completes Turn 1 via MCP callback -> patches Feishu card cleanly!
  assert.equal(
    (await ctrl1.engine.handleBotComplete({ requestId: req1.requestId, answer: '已定位到 PD 握手超时' })).ok,
    true
  )

  // 2. Follow-up DM in the same chat -> reuses `--chat 0830a72c-...001` with a brand-new request_id!
  fakeNow += 5_000
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_dm_2',
      text: '那怎么修改状态机重试间隔？'
    })
  )
  assert.equal(cliCalls.length, 2)
  assert.equal(cliCalls[1].args[cliCalls[1].args.indexOf('--chat') + 1], dmChatId)
  const req2 = ctrl1.store.listRequests()[0]
  assert.notEqual(req2.requestId, req1.requestId)
  assert.ok(cliCalls[1].stdin?.includes(req2.requestId), 'follow-up carries the new turn request_id')

  // 3. Top-level message in allowlisted group opens a Feishu thread, and an in-thread follow-up
  //    reuses the exact same Orca Chat session via alias keys!
  fakeNow += 5_000
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_grp_root',
      chatId: 'oc_team_group',
      chatType: 'group',
      text: '@Relay /Coder 帮我看下音频驱动 panic',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'Relay' }]
    })
  )
  assert.equal(cliCalls.length, 3)
  assert.equal(cliCalls[2].args[cliCalls[2].args.indexOf('--to') + 1], 'bot:Coder')
  assert.equal(cliCalls[2].args[cliCalls[2].args.indexOf('--chat') + 1], 'new')
  const groupTopicChatId = '0830a72c-19a7-4898-8489-000000000002'

  // Owner replies inside the thread created by replyCard (`omt_reply_om_grp_root`).
  fakeNow += 2_000
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_grp_followup',
      chatId: 'oc_team_group',
      chatType: 'group',
      rootId: 'om_grp_root',
      parentId: 'om_grp_root',
      threadId: 'omt_reply_om_grp_root',
      text: '@Relay /coder 补一份调用栈分析',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'Relay' }]
    })
  )
  assert.equal(cliCalls.length, 4)
  assert.equal(cliCalls[3].args[cliCalls[3].args.indexOf('--to') + 1], 'bot:Coder')
  assert.equal(
    cliCalls[3].args[cliCalls[3].args.indexOf('--chat') + 1],
    groupTopicChatId,
    'in-thread follow-up reuses the Orca Chat created by the group root message'
  )

  // A separate group topic gets its own isolated Orca Chat!
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_grp_other_topic',
      chatId: 'oc_team_group',
      chatType: 'group',
      threadId: 'omt_other_999',
      text: '@Relay /Coder 另一个独立话题',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'Relay' }]
    })
  )
  assert.equal(cliCalls.length, 5)
  assert.equal(cliCalls[4].args[cliCalls[4].args.indexOf('--chat') + 1], 'new')

  // 4. Restart worker -> persisted session map survives restart and continues reusing dmChatId!
  await worker1.deactivate()
  transport = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
  setWorkerTestOverrides({
    createTransport: async () => transport,
    runCliCommand,
    startCallbackServer: false,
    now: () => fakeNow
  })
  const worker2 = await mountWorker(main, { host })
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_dm_after_restart',
      text: '重启之后继续刚才的私聊上下文'
    })
  )
  assert.equal(cliCalls.length, 6)
  assert.equal(cliCalls[5].args[cliCalls[5].args.indexOf('--chat') + 1], dmChatId)
  await worker2.deactivate()
})

test('orca-cli mode: automatically clears stale mapping and rebuilds via --chat new when an Orca chat is closed or deleted', async () => {
  let fakeNow = NOW
  let nextChatSeq = 1
  const closedChats = new Set<string>()
  const missingChats = new Set<string>()
  const seenChats: Array<{ to: string; chat: string }> = []
  const transport = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })

  const runCliCommand = async (req: CliCommandRequest): Promise<CliCommandResult> => {
    const to = req.args[req.args.indexOf('--to') + 1]
    const chat = req.args[req.args.indexOf('--chat') + 1]
    seenChats.push({ to, chat })

    if (to === 'bot:GhostBot') {
      const errJson = JSON.stringify({
        ok: false,
        error: {
          code: 'runtime_error',
          message: 'There is no bot named GhostBot on this computer (its bots: "bot:Relay"), so pick one of those.'
        }
      })
      return { exitCode: 1, signal: null, stdout: errJson, stderr: 'error: runtime_error' }
    }

    if (chat !== 'new' && closedChats.has(chat)) {
      // Exact error JSON verified on live Orca 1.4.290 when a bot chat was closed.
      const errJson = JSON.stringify({
        ok: false,
        error: {
          code: 'session_caller_not_live',
          message: `Agent session ${chat} has ended: its chat was closed. No message was sent.`
        }
      })
      return { exitCode: 1, signal: null, stdout: errJson, stderr: `error: session_caller_not_live` }
    }

    if (chat !== 'new' && missingChats.has(chat)) {
      // Exact error JSON verified on live Orca 1.4.290 when a chat id no longer exists on the bot.
      const errJson = JSON.stringify({
        ok: false,
        error: {
          code: 'runtime_error',
          message: `Relay has no chat ${chat}, so pick one that \`orca bot chats --bot "Relay"\` lists.`
        }
      })
      return { exitCode: 1, signal: null, stdout: errJson, stderr: 'error: runtime_error' }
    }

    const assigned = chat === 'new' ? `chat_uuid_${nextChatSeq++}` : chat
    return {
      exitCode: 0,
      signal: null,
      stdout: makeOrcaSendFullJson({ chatId: assigned, messageId: `msg_${nextChatSeq}` }),
      stderr: ''
    }
  }

  setWorkerTestOverrides({
    createTransport: async () => transport,
    runCliCommand,
    startCallbackServer: false,
    now: () => fakeNow
  })

  const host = mockHost({
    settings: {
      appId: 'cli_team_app',
      domain: 'https://open.feishu.cn',
      targetBot: 'Relay',
      dispatchMode: 'orca-cli',
      webhookUrl: '',
      botRoutes: 'GhostBot',
      requestTimeoutSec: 60,
      autoConnect: true
    },
    secrets: { [SECRET_APP_SECRET]: 'sec_test_123' },
    storage: {
      [STORAGE_KEYS.owner]: {
        ownerOpenId: 'ou_owner_1',
        ownerDmChatId: 'oc_dm_owner',
        pairedAt: fakeNow - 1000
      }
    }
  })

  const worker = await mountWorker(main, { host })
  const ctrl = getActiveBridgeController()!

  // 1. Initial request creates `chat_uuid_1`.
  await transport.simulateIncoming(makeMessage({ messageId: 'om_1', text: '第一轮问题' }))
  assert.deepEqual(seenChats, [{ to: 'bot:Relay', chat: 'new' }])
  const convKey = ctrl.store.listRequests()[0].conversationKey
  assert.equal(ctrl.store.getChatSession(convKey)?.chatId, 'chat_uuid_1')

  // 2. Close `chat_uuid_1` in Orca -> follow-up hits `session_caller_not_live`, clears `chat_uuid_1`,
  //    rebuilds `chat_uuid_2` via `--chat new`, and updates store!
  closedChats.add('chat_uuid_1')
  fakeNow += 1000
  await transport.simulateIncoming(makeMessage({ messageId: 'om_2', text: '会话关闭后的追问' }))
  assert.deepEqual(seenChats.slice(1), [
    { to: 'bot:Relay', chat: 'chat_uuid_1' },
    { to: 'bot:Relay', chat: 'new' }
  ])
  assert.equal(ctrl.store.getChatSession(convKey)?.chatId, 'chat_uuid_2')

  // 3. Next follow-up uses `chat_uuid_2` directly; then delete `chat_uuid_2` (`has no chat`) -> rebuilds `chat_uuid_3`!
  fakeNow += 1000
  await transport.simulateIncoming(makeMessage({ messageId: 'om_3', text: '正常复用新会话' }))
  assert.deepEqual(seenChats.slice(3), [{ to: 'bot:Relay', chat: 'chat_uuid_2' }])

  missingChats.add('chat_uuid_2')
  fakeNow += 1000
  await transport.simulateIncoming(makeMessage({ messageId: 'om_4', text: '会话被删后的追问' }))
  assert.deepEqual(seenChats.slice(4), [
    { to: 'bot:Relay', chat: 'chat_uuid_2' },
    { to: 'bot:Relay', chat: 'new' }
  ])
  assert.equal(ctrl.store.getChatSession(convKey)?.chatId, 'chat_uuid_3')

  // 4. Non-existent target Bot (`GhostBot`) fails cleanly on attempt 1 without retry loop or touching Relay's session!
  fakeNow += 1000
  await transport.simulateIncoming(makeMessage({ messageId: 'om_5', text: '/GhostBot 试试不存在的 Bot' }))
  assert.deepEqual(seenChats.slice(6), [{ to: 'bot:GhostBot', chat: 'new' }])
  const failedGhost = ctrl.store.listRequests().find((r) => r.messageId === 'om_5')
  assert.equal(failedGhost?.outcome, 'failed')
  assert.match(failedGhost?.errorMessage ?? '', /未找到名为 "GhostBot" 的 Bot/)
  assert.equal(ctrl.store.getChatSession(convKey)?.chatId, 'chat_uuid_3')

  await worker.deactivate()
})

test('URL-less multi-bot routing formats, callback server startup without webhookUrl, and dynamic switch to webhook mode without regression', async () => {
  // 1. Unit check: resolveBotRoutes in orca-cli vs webhook mode.
  const cliRoutesFromLines = resolveBotRoutes({
    targetBot: 'Relay',
    webhookUrl: '',
    botRoutes: '# comment\nVolt\nFlex, Lux\nAtlas=',
    dispatchMode: 'orca-cli'
  })
  assert.deepEqual(
    cliRoutesFromLines.routes.map((r) => r.name),
    ['Relay', 'Volt', 'Flex', 'Lux', 'Atlas']
  )
  assert.equal(cliRoutesFromLines.routes.every((r) => r.webhookUrl === ''), true)

  const cliRoutesFromJsonArray = resolveBotRoutes({
    targetBot: 'Relay',
    webhookUrl: '',
    botRoutes: '["Volt", "Flex"]',
    dispatchMode: 'orca-cli'
  })
  assert.deepEqual(
    cliRoutesFromJsonArray.routes.map((r) => r.name),
    ['Relay', 'Volt', 'Flex']
  )

  const cliRoutesFromJsonObj = resolveBotRoutes({
    targetBot: 'Relay',
    webhookUrl: '',
    botRoutes: '{"Volt": "", "Rex": "https://hooks.orca.test/rex"}',
    dispatchMode: 'orca-cli'
  })
  assert.deepEqual(
    cliRoutesFromJsonObj.routes.map((r) => [r.name, r.webhookUrl]),
    [
      ['Relay', ''],
      ['Volt', ''],
      ['Rex', 'https://hooks.orca.test/rex']
    ]
  )

  // Webhook mode still ignores URL-less extra route entries (zero regression).
  const webhookRoutes = resolveBotRoutes({
    targetBot: 'Relay',
    webhookUrl: 'https://hooks.orca.test/relay',
    botRoutes: 'Volt\nRex=https://hooks.orca.test/rex',
    dispatchMode: 'webhook'
  })
  assert.deepEqual(
    webhookRoutes.routes.map((r) => r.name),
    ['Relay', 'Rex']
  )

  // 2. Worker starts LocalCallbackServer in orca-cli mode with empty webhookUrl, and supports live
  //    switching between orca-cli and webhook mode!
  const runtimeFilePath = join(tmpdir(), `orca-lark-cli-mode-cb-${process.pid}-${Date.now()}.json`)
  const transport = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
  const cliTargets: string[] = []
  const originalFetch = globalThis.fetch
  const webhookHits: Array<{ url: string; targetBot: string }> = []

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith('https://hooks.orca.test/')) {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { target_bot: string }
      webhookHits.push({ url, targetBot: parsed.target_bot })
      return new Response('ok', { status: 200 })
    }
    return originalFetch(input as never, init)
  }) as typeof fetch

  try {
    setWorkerTestOverrides({
      createTransport: async () => transport,
      runtimeFilePath,
      runCliCommand: async (req) => {
        cliTargets.push(req.args[req.args.indexOf('--to') + 1])
        return {
          exitCode: 0,
          signal: null,
          stdout: makeOrcaSendFullJson({ chatId: `chat_${cliTargets.length}`, messageId: `msg_${cliTargets.length}` }),
          stderr: ''
        }
      },
      now: () => NOW
    })

    const host = mockHost({
      settings: {
        appId: 'cli_team_app',
        domain: 'https://open.feishu.cn',
        targetBot: 'Relay',
        dispatchMode: 'orca-cli',
        webhookUrl: '',
        botRoutes: 'Volt, Flex',
        autoConnect: true
      },
      secrets: { [SECRET_APP_SECRET]: 'sec_test_123' },
      storage: {
        [STORAGE_KEYS.owner]: {
          ownerOpenId: 'ou_owner_1',
          ownerDmChatId: 'oc_dm_owner',
          pairedAt: NOW - 1000
        }
      }
    })

    const worker = await mountWorker(main, { host })
    const ctrl = getActiveBridgeController()!
    // LocalCallbackServer started automatically despite webhookUrl === ''!
    assert.ok(ctrl.getCallbackServer()?.getCallbackUrl())

    // Invalid dispatchMode is rejected without persisting.
    await assert.rejects(
      worker.request('bridge.updateSettings', { dispatchMode: 'invalid' as unknown as 'orca-cli' })
    )

    // URL-less `/volt` and `/flex` dispatch via Orca CLI!
    await transport.simulateIncoming(makeMessage({ messageId: 'om_volt', text: '/volt 看下充电电流' }))
    await transport.simulateIncoming(makeMessage({ messageId: 'om_flex', text: '/FLEX 看下音频杂音' }))
    assert.deepEqual(cliTargets, ['bot:Volt', 'bot:Flex'])
    assert.equal(webhookHits.length, 0)

    // Switch live to webhook mode and configure webhook URLs -> dispatches via HTTP POST without restart!
    await worker.request('bridge.updateSettings', {
      dispatchMode: 'webhook',
      webhookUrl: 'https://hooks.orca.test/relay',
      botRoutes: 'Volt=https://hooks.orca.test/volt'
    })
    await transport.simulateIncoming(makeMessage({ messageId: 'om_wh_1', text: '/volt 走 webhook 模式' }))
    assert.equal(cliTargets.length, 2)
    assert.deepEqual(webhookHits, [{ url: 'https://hooks.orca.test/volt', targetBot: 'Volt' }])

    await worker.deactivate()
  } finally {
    globalThis.fetch = originalFetch
    await unlink(runtimeFilePath).catch(() => undefined)
  }
})

test('real subprocess stdin (--body-file -), env sanitization, bot chats fallback, and concurrent first-turn serialization', async () => {
  // 1. Real child_process spawn test with a mock CLI script reading stdin (`--body-file -`),
  //    checking stripped ORCA_* env vars, and testing `bot chats --json` fallback when concise JSON is returned.
  const mockCliScript = join(tmpdir(), `mock-orca-cli-${process.pid}-${Date.now()}.mjs`)
  await writeFile(
    mockCliScript,
    [
      `import { readFileSync } from 'node:fs'`,
      `const args = process.argv.slice(2)`,
      `if (args[0] === 'bot' && args[1] === 'chats') {`,
      `  process.stdout.write(JSON.stringify({`,
      `    ok: true,`,
      `    result: { chats: [{ id: 'fallback_chat_777', home: false, closed: false, lastActivityAt: 99, lastAsked: 'req_real_proc_1' }] }`,
      `  }))`,
      `  process.exit(0)`,
      `}`,
      `const stdin = readFileSync(0, 'utf8')`,
      `if (process.env.ORCA_TERMINAL_HANDLE || process.env.ORCA_PAIRING_CODE) {`,
      `  process.stdout.write(JSON.stringify({ ok: false, error: { code: 'env_leaked', message: 'ORCA routing env leaked' } }))`,
      `  process.exit(1)`,
      `}`,
      `if (!stdin.includes('特殊字符 $HOME \`uname\` "quotes" \\n 换行')) {`,
      `  process.stdout.write(JSON.stringify({ ok: false, error: { code: 'bad_stdin', message: 'stdin corrupted' } }))`,
      `  process.exit(1)`,
      `}`,
      `// Emit concise JSON (no to_handle) to also exercise the bot chats --json fallback!`,
      `process.stdout.write(JSON.stringify({ ok: true, result: { messageId: 'msg_concise_1', next: 'ok' } }))`
    ].join('\n'),
    { encoding: 'utf8' }
  )

  const mem = new Map<string, unknown>()
  const store = new BridgeStore({
    get: async (k) => (mem.get(k) as never) ?? null,
    set: async (k, v) => void mem.set(k, v),
    delete: async (k) => void mem.delete(k)
  })

  try {
    assert.equal(resolveOrcaCliCommand({ ORCA_CLI_COMMAND: '/custom/orca' }), '/custom/orca')
    assert.equal(resolveOrcaCliCommand({ ORCA_CLI_BIN_DIR: '/opt/orca/bin' }), '/opt/orca/bin/orca')

    const realProcDispatcher = new OrcaCliDispatcher({
      store,
      orcaCommand: 'node',
      env: {
        ...process.env,
        ORCA_TERMINAL_HANDLE: 'term_should_be_stripped',
        ORCA_PAIRING_CODE: 'orca://pair?should_be_stripped'
      },
      runCommand: async (req) => {
        const { defaultRunCliCommand } = await import('./bot/cli-dispatcher')
        return defaultRunCliCommand({
          ...req,
          command: 'node',
          args: [mockCliScript, ...req.args]
        })
      }
    })

    const specialPrompt = '<<<REFERENCE_CONTEXT\n他人引用\nREFERENCE_CONTEXT>>>\n\n[Owner request]\n特殊字符 $HOME `uname` "quotes" \n 换行'
    const payload = {
      request_id: 'req_real_proc_1',
      conversation_key: 'conv_real_proc',
      chat_type: 'group' as const,
      message_id: 'om_real_1',
      sender_name: 'Owner',
      target_bot: 'Relay',
      text: specialPrompt,
      received_at: new Date(NOW).toISOString()
    }
    assert.match(buildCliSubject(payload), /^\[飞书群聊\] 特殊字符/)
    assert.equal(buildCliSubject(payload).includes('REFERENCE_CONTEXT'), false)
    assert.ok(buildCliHandoffBody(payload).includes('lark_bridge_complete'))

    const res = await realProcDispatcher.dispatch(payload)
    assert.equal(res.accepted, true)
    assert.equal(res.chatId, 'fallback_chat_777')
    assert.equal(store.getChatSession('conv_real_proc')?.chatId, 'fallback_chat_777')
  } finally {
    await unlink(mockCliScript).catch(() => undefined)
  }

  // 2. Concurrent first-turn requests in the same topic serialize so only ONE `--chat new` runs!
  const order: string[] = []
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((r) => (releaseFirst = r))
  let callIdx = 0
  const concurrentDispatcher = new OrcaCliDispatcher({
    store,
    runCommand: async (req) => {
      const idx = ++callIdx
      const chatArg = req.args[req.args.indexOf('--chat') + 1]
      order.push(`${idx}:${chatArg}`)
      if (idx === 1) await firstGate
      return {
        exitCode: 0,
        signal: null,
        stdout: makeOrcaSendFullJson({ chatId: 'chat_serialized_1', messageId: `msg_${idx}` }),
        stderr: ''
      }
    }
  })

  const p1 = concurrentDispatcher.dispatch({
    request_id: 'req_c1',
    conversation_key: 'conv_race_same_topic',
    chat_type: 'p2p',
    message_id: 'om_c1',
    sender_name: 'Owner',
    target_bot: 'Relay',
    text: '消息 1',
    received_at: new Date(NOW).toISOString()
  })
  const p2 = concurrentDispatcher.dispatch({
    request_id: 'req_c2',
    conversation_key: 'conv_race_same_topic',
    chat_type: 'p2p',
    message_id: 'om_c2',
    sender_name: 'Owner',
    target_bot: 'Relay',
    text: '消息 2',
    received_at: new Date(NOW).toISOString()
  })
  await new Promise((r) => setTimeout(r, 15))
  assert.deepEqual(order, ['1:new'], 'second message waits for first --chat new to persist chatId')
  releaseFirst()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.accepted, true)
  assert.equal(r2.accepted, true)
  assert.deepEqual(order, ['1:new', '2:chat_serialized_1'])

  // 3. Verify stale-chat classifier boundaries.
  assert.equal(
    isStaleOrClosedChatError({ code: 'session_caller_not_live', message: 'Agent session x has ended: its chat was closed.' }),
    true
  )
  assert.equal(
    isStaleOrClosedChatError({ code: 'runtime_error', message: 'Relay has no chat 123, so pick one.' }),
    true
  )
  assert.equal(
    isStaleOrClosedChatError({ code: 'runtime_error', message: 'There is no bot named Foo on this computer.' }),
    false
  )
})

test('resolveOrcaCliCommand avoids /usr/bin/orca screen reader via priority chain, clean env preserves ORCA_USER_DATA_PATH, orcaCliPath setting overrides CLI binary, and screen-reader output yields clear Chinese guidance', async () => {
  const fakeHome = '/home/testuser'

  // 1. Priority 1 & 2: ORCA_CLI_COMMAND beats ORCA_CLI_BIN_DIR and filesystem probes.
  assert.equal(
    resolveOrcaCliCommand(
      {
        HOME: fakeHome,
        ORCA_CLI_COMMAND: '/explicit/bin/orca-cli',
        ORCA_CLI_BIN_DIR: '/explicit/dir',
        ORCA_USER_DATA_PATH: '/explicit/userdata'
      },
      () => true,
      { platform: 'linux', homeDir: fakeHome }
    ),
    '/explicit/bin/orca-cli'
  )
  assert.equal(
    resolveOrcaCliCommand(
      { HOME: fakeHome, ORCA_CLI_COMMAND: '~/.local/bin/orca-ide' },
      () => false,
      { platform: 'linux', homeDir: fakeHome }
    ),
    '/home/testuser/.local/bin/orca-ide'
  )
  assert.equal(
    resolveOrcaCliCommand(
      { ORCA_CLI_BIN_DIR: '/opt/orca/bin' },
      () => false,
      { platform: 'linux', homeDir: fakeHome }
    ),
    '/opt/orca/bin/orca'
  )
  assert.equal(
    resolveOrcaCliCommand(
      { ORCA_CLI_BIN_DIR: '/opt/orca/bin' },
      () => false,
      { platform: 'win32', homeDir: 'C:\\Users\\test' }
    ),
    '/opt/orca/bin/orca.cmd'
  )

  // 2. Priority 3: Linux shim under ORCA_USER_DATA_PATH or default ~/.config/orca.
  assert.equal(
    resolveOrcaCliCommand(
      {
        HOME: fakeHome,
        ORCA_USER_DATA_PATH: '/custom/orca-data',
        GSETTINGS_SCHEMA_DIR: '/tmp/.mount_orca-abc123/usr/share/glib-2.0/schemas'
      },
      (p) =>
        p === '/custom/orca-data/linux-orca-cli-shim/orca' ||
        p === '/tmp/.mount_orca-abc123/resources/bin/orca-ide',
      { platform: 'linux', homeDir: fakeHome }
    ),
    '/custom/orca-data/linux-orca-cli-shim/orca'
  )
  const realDefaultShim = join(homedir(), '.config', 'orca', 'linux-orca-cli-shim', 'orca')
  assert.equal(
    resolveOrcaCliCommand({}, (p) => p === realDefaultShim, { platform: 'linux' }),
    realDefaultShim
  )

  // 3. Priority 4: Linux AppImage mount /tmp/.mount_orca-*/resources/bin/orca-ide via GSETTINGS_SCHEMA_DIR / XDG_DATA_DIRS / PATH.
  assert.equal(
    resolveOrcaCliCommand(
      {
        HOME: fakeHome,
        GSETTINGS_SCHEMA_DIR: '/tmp/.mount_orca-stale11/usr/share/glib-2.0/schemas',
        XDG_DATA_DIRS: '/usr/share/gnome:/tmp/.mount_orca-live22/usr/share/:/usr/share'
      },
      (p) => p === '/tmp/.mount_orca-live22/resources/bin/orca-ide',
      { platform: 'linux', homeDir: fakeHome }
    ),
    '/tmp/.mount_orca-live22/resources/bin/orca-ide'
  )
  assert.equal(
    resolveOrcaCliCommand(
      {
        HOME: fakeHome,
        PATH: '/home/testuser/.local/bin:/tmp/.mount_orca-path33:/usr/bin'
      },
      (p) =>
        p === '/tmp/.mount_orca-path33/resources/bin/orca-ide' ||
        p === '/home/testuser/.local/bin/orca-ide',
      { platform: 'linux', homeDir: fakeHome }
    ),
    '/tmp/.mount_orca-path33/resources/bin/orca-ide'
  )

  // 4. Priority 5: macOS /Applications/Orca.app/Contents/Resources/bin/orca-ide.
  assert.equal(
    resolveOrcaCliCommand(
      { HOME: '/Users/macuser' },
      (p) => p === '/Applications/Orca.app/Contents/Resources/bin/orca-ide',
      { platform: 'darwin', homeDir: '/Users/macuser' }
    ),
    '/Applications/Orca.app/Contents/Resources/bin/orca-ide'
  )

  // 5. Priority 6: ~/.local/bin/orca-ide, then final fallback 'orca'.
  assert.equal(
    resolveOrcaCliCommand(
      {
        HOME: fakeHome,
        GSETTINGS_SCHEMA_DIR: '/tmp/.mount_orca-gone/usr/share/glib-2.0/schemas'
      },
      (p) => p === '/home/testuser/.local/bin/orca-ide',
      { platform: 'linux', homeDir: fakeHome }
    ),
    '/home/testuser/.local/bin/orca-ide'
  )
  assert.equal(
    resolveOrcaCliCommand(
      {
        HOME: fakeHome,
        GSETTINGS_SCHEMA_DIR: '/tmp/.mount_orca-gone/usr/share/glib-2.0/schemas'
      },
      () => false,
      { platform: 'linux', homeDir: fakeHome }
    ),
    'orca'
  )

  // 6. Real filesystem `isExecutableFile` checks (executable file vs non-executable file vs directory).
  const probeDir = join(tmpdir(), `orca-cli-probe-${process.pid}-${Date.now()}`)
  const execFile = join(probeDir, 'orca-exec')
  const nonExecFile = join(probeDir, 'orca-noexec')
  await mkdir(probeDir, { recursive: true })
  try {
    await writeFile(execFile, '#!/bin/sh\nexit 0\n', { encoding: 'utf8', mode: 0o755 })
    await chmod(execFile, 0o755)
    await writeFile(nonExecFile, '#!/bin/sh\nexit 0\n', { encoding: 'utf8', mode: 0o644 })
    await chmod(nonExecFile, 0o644)
    assert.equal(isExecutableFile(execFile), true)
    assert.equal(isExecutableFile(nonExecFile), false)
    assert.equal(isExecutableFile(probeDir), false)
    assert.equal(isExecutableFile(join(probeDir, 'missing')), false)
  } finally {
    await rm(probeDir, { recursive: true, force: true }).catch(() => undefined)
  }

  // 7. STRIPPED_ORCA_ENV_KEYS strips session/agent markers while keeping ORCA_USER_DATA_PATH.
  assert.ok(STRIPPED_ORCA_ENV_KEYS.includes('ORCA_SESSION_ID'))
  assert.ok(STRIPPED_ORCA_ENV_KEYS.includes('ORCA_STRUCTURED_SESSION'))
  assert.ok(STRIPPED_ORCA_ENV_KEYS.includes('ORCA_AGENT_SESSION_ID'))
  const cleanedEnv = buildCleanCliEnv({
    PATH: '/usr/bin',
    ORCA_USER_DATA_PATH: '/home/testuser/.config/orca',
    ORCA_SESSION_ID: 'sess_123',
    ORCA_STRUCTURED_SESSION: '1',
    ORCA_AGENT_SESSION_ID: 'agent_456',
    ORCA_AGENT_SESSION_TOOL_TOKEN: 'tok_789',
    ORCA_SHARED_TOOL_PROCESS_PROVIDER: 'antigravity',
    ORCA_BOT_TOOLS_TOKEN: 'bot_tok',
    ORCA_MCP_TOKEN: 'mcp_tok',
    ORCA_TERMINAL_HANDLE: 'term_1'
  })
  assert.equal(cleanedEnv.ORCA_USER_DATA_PATH, '/home/testuser/.config/orca')
  assert.equal(cleanedEnv.ORCA_SESSION_ID, undefined)
  assert.equal(cleanedEnv.ORCA_STRUCTURED_SESSION, undefined)
  assert.equal(cleanedEnv.ORCA_AGENT_SESSION_ID, undefined)
  assert.equal(cleanedEnv.ORCA_AGENT_SESSION_TOOL_TOKEN, undefined)
  assert.equal(cleanedEnv.ORCA_SHARED_TOOL_PROCESS_PROVIDER, undefined)
  assert.equal(cleanedEnv.ORCA_BOT_TOOLS_TOKEN, undefined)
  assert.equal(cleanedEnv.ORCA_MCP_TOKEN, undefined)
  assert.equal(cleanedEnv.ORCA_TERMINAL_HANDLE, undefined)

  // 8. Plugin setting `orcaCliPath` overrides CLI executable live, and GNOME Screen Reader output
  //    produces a clear Chinese hint without mistaking it for a closed chat.
  const screenReaderStdout =
    'The following are not valid: orchestration send --environment local --from lark-bot-bridge\nCannot start the screen reader because it cannot connect to the Desktop.\n'
  assert.equal(isSystemScreenReaderOutput(screenReaderStdout), true)
  const parsedSr = extractChatIdFromCliOutput({
    exitCode: 1,
    signal: null,
    stdout: screenReaderStdout,
    stderr: ''
  })
  assert.equal(parsedSr.ok, false)
  if (!parsedSr.ok) {
    assert.equal(parsedSr.code, 'system_orca_screen_reader')
    assert.match(parsedSr.message, /屏幕阅读器/)
    assert.match(parsedSr.message, /Orca CLI Path/)
    assert.equal(isStaleOrClosedChatError(parsedSr), false)
  }

  const seenCommands: string[] = []
  let simulateScreenReader = false
  const transport = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
  setWorkerTestOverrides({
    createTransport: async () => transport,
    startCallbackServer: false,
    now: () => NOW,
    runCliCommand: async (req) => {
      seenCommands.push(req.command)
      if (simulateScreenReader) {
        return {
          exitCode: 1,
          signal: null,
          stdout: screenReaderStdout,
          stderr: ''
        }
      }
      return {
        exitCode: 0,
        signal: null,
        stdout: makeOrcaSendFullJson({ chatId: 'chat_custom_bin_1', messageId: 'msg_custom_1' }),
        stderr: ''
      }
    }
  })

  const host = mockHost({
    settings: {
      appId: 'cli_team_app',
      domain: 'https://open.feishu.cn',
      targetBot: 'Relay',
      dispatchMode: 'orca-cli',
      orcaCliPath: '/home/ubuntu/.local/bin/orca-ide',
      autoConnect: true
    },
    secrets: { [SECRET_APP_SECRET]: 'sec_test_123' },
    storage: {
      [STORAGE_KEYS.owner]: {
        ownerOpenId: 'ou_owner_1',
        ownerDmChatId: 'oc_dm_owner',
        pairedAt: NOW - 1000
      }
    }
  })

  const worker = await mountWorker(main, { host })
  const ctrl = getActiveBridgeController()!
  const snapInit = await worker.request('bridge.getSnapshot')
  assert.equal(snapInit.orcaCliPath, '/home/ubuntu/.local/bin/orca-ide')

  // Rejects relative or directory-like orcaCliPath patches.
  await assert.rejects(worker.request('bridge.updateSettings', { orcaCliPath: 'orca' }))
  await assert.rejects(worker.request('bridge.updateSettings', { orcaCliPath: '/home/ubuntu/.local/bin/' }))
  await assert.rejects(worker.request('bridge.updateSettings', { orcaCliPath: '/home/ubuntu/../bin/orca-ide' }))

  await transport.simulateIncoming(makeMessage({ messageId: 'om_custom_bin_1', text: '测试自定义 CLI 路径' }))
  assert.deepEqual(seenCommands, ['/home/ubuntu/.local/bin/orca-ide'])

  // Update `orcaCliPath` with `~/` prefix and simulate hitting `/usr/bin/orca` screen reader.
  const snapUpdated = await worker.request('bridge.updateSettings', { orcaCliPath: '~/.local/bin/orca-ide' })
  assert.equal(snapUpdated.orcaCliPath, '~/.local/bin/orca-ide')
  simulateScreenReader = true
  await transport.simulateIncoming(makeMessage({ messageId: 'om_sr_err_1', text: '触发读屏器报错提示' }))
  assert.equal(seenCommands.length, 2)
  assert.equal(seenCommands[1], join(homedir(), '.local', 'bin', 'orca-ide'))
  const failedSrReq = ctrl.store.listRequests().find((r) => r.messageId === 'om_sr_err_1')
  assert.equal(failedSrReq?.outcome, 'failed')
  assert.match(failedSrReq?.errorMessage ?? '', /系统屏幕阅读器/)
  assert.match(failedSrReq?.errorMessage ?? '', /Orca CLI Path/)

  await worker.deactivate()
})

test('VALID_BOT_NAME_RE, spaced Bot names, orca-cli alias mappings, longest-prefix boundary matching, and webhook non-regression', () => {
  // 1. VALID_BOT_NAME_RE: allows internal ASCII spaces, forbids leading/trailing whitespace, /, :, ：, control chars, and newlines.
  for (const valid of [
    'Volt',
    'MyBot',
    '充电专家 Volt',
    '大元帅 Boss',
    '音频专家 Flex',
    '稳定性专家 Lux',
    '超级充电专家 Volt Pro',
    'Coder-1_v2.0'
  ]) {
    assert.equal(VALID_BOT_NAME_RE.test(valid), true, `expected valid bot name: ${JSON.stringify(valid)}`)
  }
  for (const invalid of [
    '',
    ' ',
    '   ',
    ' Volt',
    'Volt ',
    ' 充电专家 Volt',
    '充电专家 Volt ',
    '\tVolt',
    '充电专家\tVolt',
    '充电专家\nVolt',
    '充电专家\r\nVolt',
    '充电专家\u0000Volt',
    '充电专家\u001bVolt',
    '充电专家\u007fVolt',
    'Volt/2',
    '/Volt',
    'bot:Volt',
    '充电专家：Volt'
  ]) {
    assert.equal(VALID_BOT_NAME_RE.test(invalid), false, `expected invalid bot name: ${JSON.stringify(invalid)}`)
  }

  // 2. resolveBotRoutes in orca-cli mode: line-based `Alias=Real Bot Name`, JSON object, JSON array, and direct spaced names.
  const aliasLines = resolveBotRoutes({
    targetBot: '大元帅 Boss',
    webhookUrl: '',
    botRoutes: [
      '# 团队专家短别名路由',
      'Volt=充电专家 Volt',
      'Flex=音频专家 Flex',
      'Lux=稳定性专家 Lux',
      'Boss=大元帅 Boss',
      'Volt Pro=超级充电专家 Volt Pro',
      'Bad/Slash=充电专家 Volt',
      'BadTarget=foo:bar'
    ].join('\n'),
    dispatchMode: 'orca-cli'
  })
  assert.equal(aliasLines.defaultRoute.name, '大元帅 Boss')
  assert.equal(aliasLines.defaultRoute.targetBot, '大元帅 Boss')
  assert.deepEqual(
    aliasLines.routes.map((r) => [r.name, r.targetBot]),
    [
      ['大元帅 Boss', '大元帅 Boss'],
      ['Volt', '充电专家 Volt'],
      ['Flex', '音频专家 Flex'],
      ['Lux', '稳定性专家 Lux'],
      ['Boss', '大元帅 Boss'],
      ['Volt Pro', '超级充电专家 Volt Pro']
    ]
  )
  assert.equal(findBotRouteByName(aliasLines.routes, 'volt')?.targetBot, '充电专家 Volt')
  assert.equal(findBotRouteByName(aliasLines.routes, '充电专家 volt')?.targetBot, '充电专家 Volt')

  const summaries = summarizeBotRoutes(aliasLines.routes)
  assert.equal(summaries[0].targetBot, undefined, 'non-alias route omits redundant targetBot')
  assert.equal(summaries[1].name, 'Volt')
  assert.equal(summaries[1].targetBot, '充电专家 Volt')

  const aliasJsonObj = resolveBotRoutes({
    targetBot: 'MyBot',
    webhookUrl: '',
    botRoutes: JSON.stringify({
      Volt: '充电专家 Volt',
      Boss: '大元帅 Boss'
    }),
    dispatchMode: 'orca-cli'
  })
  assert.deepEqual(
    aliasJsonObj.routes.map((r) => [r.name, r.targetBot]),
    [
      ['MyBot', 'MyBot'],
      ['Volt', '充电专家 Volt'],
      ['Boss', '大元帅 Boss']
    ]
  )

  const directSpaced = resolveBotRoutes({
    targetBot: 'MyBot',
    webhookUrl: '',
    botRoutes: '充电专家 Volt\n音频专家 Flex, 稳定性专家 Lux',
    dispatchMode: 'orca-cli'
  })
  assert.deepEqual(
    directSpaced.routes.map((r) => [r.name, r.targetBot]),
    [
      ['MyBot', 'MyBot'],
      ['充电专家 Volt', '充电专家 Volt'],
      ['音频专家 Flex', '音频专家 Flex'],
      ['稳定性专家 Lux', '稳定性专家 Lux']
    ]
  )

  const jsonArraySpaced = resolveBotRoutes({
    targetBot: 'MyBot',
    webhookUrl: '',
    botRoutes: '["充电专家 Volt", "Boss=大元帅 Boss"]',
    dispatchMode: 'orca-cli'
  })
  assert.deepEqual(
    jsonArraySpaced.routes.map((r) => [r.name, r.targetBot]),
    [
      ['MyBot', 'MyBot'],
      ['充电专家 Volt', '充电专家 Volt'],
      ['Boss', '大元帅 Boss']
    ]
  )

  // 3. extractBotRouteCommand: case-insensitive longest-prefix matching across both alias and real Bot name,
  //    requiring whitespace, colon, or end-of-message boundary.
  const mAlias = extractBotRouteCommand('/Volt hello', aliasLines.routes)
  assert.equal(mAlias.matched, true)
  if (mAlias.matched) {
    assert.equal(mAlias.targetBot, '充电专家 Volt')
    assert.equal(mAlias.matchedTrigger, 'Volt')
    assert.equal(mAlias.prompt, 'hello')
  }

  const mRealFromAlias = extractBotRouteCommand('/充电专家 Volt hello', aliasLines.routes)
  assert.equal(mRealFromAlias.matched, true)
  if (mRealFromAlias.matched) {
    assert.equal(mRealFromAlias.targetBot, '充电专家 Volt')
    assert.equal(mRealFromAlias.matchedTrigger, '充电专家 Volt')
    assert.equal(mRealFromAlias.prompt, 'hello')
  }

  const mRealDirect = extractBotRouteCommand('/充电专家 volt hello', directSpaced.routes)
  assert.equal(mRealDirect.matched, true)
  if (mRealDirect.matched) {
    assert.equal(mRealDirect.targetBot, '充电专家 Volt')
    assert.equal(mRealDirect.prompt, 'hello')
  }

  // Longest-prefix disambiguation: `/Volt Pro hello` matches `Volt Pro` (not `Volt` + `Pro hello`).
  const mLongestAlias = extractBotRouteCommand('/volt pro hello', aliasLines.routes)
  assert.equal(mLongestAlias.matched, true)
  if (mLongestAlias.matched) {
    assert.equal(mLongestAlias.targetBot, '超级充电专家 Volt Pro')
    assert.equal(mLongestAlias.prompt, 'hello')
  }
  const mLongestReal = extractBotRouteCommand('/超级充电专家 Volt Pro: 检查纹波', aliasLines.routes)
  assert.equal(mLongestReal.matched, true)
  if (mLongestReal.matched) {
    assert.equal(mLongestReal.targetBot, '超级充电专家 Volt Pro')
    assert.equal(mLongestReal.prompt, '检查纹波')
  }

  // End-of-message match (empty prompt) works for both alias and spaced real Bot name.
  const mEmpty = extractBotRouteCommand('/充电专家 Volt', aliasLines.routes)
  assert.equal(mEmpty.matched, true)
  if (mEmpty.matched) {
    assert.equal(mEmpty.targetBot, '充电专家 Volt')
    assert.equal(mEmpty.prompt, '')
  }

  // Boundary anti-false-match: `/Volt2`, `/Volts`, `/Volt_1`, `/充电专家 Volt2`, `/Volt/sub` must NOT match `/Volt`.
  for (const nonMatch of [
    '/Volt2 hello',
    '/Volts hello',
    '/Volt_1 hello',
    '/Volt-1 hello',
    '/Volt/sub hello',
    '/充电专家 Volt2 hello',
    '/充电专家 Volts'
  ]) {
    const res = extractBotRouteCommand(nonMatch, aliasLines.routes)
    assert.equal(res.matched, false, `must not false-match: ${nonMatch}`)
  }

  // 4. Webhook mode non-regression: keeps `BotName=WebhookURL` (including spaced Bot names and URL query `=`),
  //    while ignoring URL-less orca-cli aliases so `webhookConfigured` is never spoofed.
  const webhookRoutes = resolveBotRoutes({
    targetBot: '大元帅 Boss',
    webhookUrl: 'https://hooks.orca.test/boss?token=a=b',
    botRoutes: [
      'Volt=充电专家 Volt',
      'Flex',
      'Coder=https://hooks.orca.test/coder?sig=1=2',
      '充电专家 Volt=https://hooks.orca.test/volt',
      'Lux=稳定性专家 Lux=https://hooks.orca.test/lux'
    ].join('\n'),
    dispatchMode: 'webhook'
  })
  assert.deepEqual(
    webhookRoutes.routes.map((r) => [r.name, r.targetBot, r.webhookUrl]),
    [
      ['大元帅 Boss', '大元帅 Boss', 'https://hooks.orca.test/boss?token=a=b'],
      ['Coder', 'Coder', 'https://hooks.orca.test/coder?sig=1=2'],
      ['充电专家 Volt', '充电专家 Volt', 'https://hooks.orca.test/volt'],
      ['Lux', '稳定性专家 Lux', 'https://hooks.orca.test/lux']
    ]
  )
})

test('end-to-end spaced Bot names & alias routes across DM, group @bot, real spawn argv, store session reuse, and webhook mode', async () => {
  // 1. Real subprocess `spawn` check: `--to bot:充电专家 Volt` and `bot chats --bot 充电专家 Volt` arrive as intact single argv items.
  const mockSpacedCli = join(tmpdir(), `mock-orca-spaced-${process.pid}-${Date.now()}.mjs`)
  await writeFile(
    mockSpacedCli,
    [
      `const args = process.argv.slice(2)`,
      `if (args[0] === 'bot' && args[1] === 'chats') {`,
      `  const botArg = args[args.indexOf('--bot') + 1]`,
      `  if (botArg !== '充电专家 Volt') {`,
      `    process.stdout.write(JSON.stringify({ ok: false, error: { code: 'bad_bot_arg', message: 'got: ' + String(botArg) } }))`,
      `    process.exit(1)`,
      `  }`,
      `  process.stdout.write(JSON.stringify({`,
      `    ok: true,`,
      `    result: { chats: [{ id: 'spaced_fallback_chat_1', home: false, closed: false, lastActivityAt: 100, lastAsked: 'req_spaced_spawn_1' }] }`,
      `  }))`,
      `  process.exit(0)`,
      `}`,
      `const toArg = args[args.indexOf('--to') + 1]`,
      `if (toArg !== 'bot:充电专家 Volt') {`,
      `  process.stdout.write(JSON.stringify({ ok: false, error: { code: 'bad_to_arg', message: 'got: ' + String(toArg) } }))`,
      `  process.exit(1)`,
      `}`,
      `process.stdout.write(JSON.stringify({ ok: true, result: { messageId: 'msg_spaced_1', next: 'ok' } }))`
    ].join('\n'),
    { encoding: 'utf8' }
  )

  const mem = new Map<string, unknown>()
  const standaloneStore = new BridgeStore({
    get: async (k) => (mem.get(k) as never) ?? null,
    set: async (k, v) => void mem.set(k, v),
    delete: async (k) => void mem.delete(k)
  })
  try {
    const { defaultRunCliCommand } = await import('./bot/cli-dispatcher')
    const spawnDispatcher = new OrcaCliDispatcher({
      store: standaloneStore,
      runCommand: (req) =>
        defaultRunCliCommand({
          ...req,
          command: 'node',
          args: [mockSpacedCli, ...req.args]
        })
    })
    const spawnRes = await spawnDispatcher.dispatch({
      request_id: 'req_spaced_spawn_1',
      conversation_key: 'conv_spaced_spawn',
      chat_type: 'p2p',
      message_id: 'om_spaced_spawn',
      sender_name: 'Owner',
      target_bot: '充电专家 Volt',
      text: 'hello',
      received_at: new Date(NOW).toISOString()
    })
    assert.equal(spawnRes.accepted, true)
    assert.equal(spawnRes.chatId, 'spaced_fallback_chat_1')
    assert.equal(standaloneStore.getChatSession('conv_spaced_spawn')?.botName, '充电专家 Volt')
  } finally {
    await unlink(mockSpacedCli).catch(() => undefined)
  }

  // 2. Full worker pipeline: DM & Group @bot with `Volt=充电专家 Volt`, `/充电专家 Volt hello`,
  //    cross-trigger session reuse, `/Volt2` boundary guard, and live switch to webhook mode.
  let fakeNow = NOW
  let seq = 0
  const cliCalls: Array<{ to: string; chat: string; stdin: string }> = []
  const webhookHits: Array<{ url: string; targetBot: string; text: string }> = []
  const originalFetch = globalThis.fetch
  const transport = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith('https://hooks.orca.test/')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { target_bot: string; text: string }
      webhookHits.push({ url, targetBot: body.target_bot, text: body.text })
      return new Response('ok', { status: 200 })
    }
    return originalFetch(input as never, init)
  }) as typeof fetch

  try {
    setWorkerTestOverrides({
      createTransport: async () => transport,
      startCallbackServer: false,
      now: () => fakeNow,
      runCliCommand: async (req) => {
        const to = req.args[req.args.indexOf('--to') + 1]
        const chat = req.args[req.args.indexOf('--chat') + 1]
        cliCalls.push({ to, chat, stdin: req.stdin ?? '' })
        const assigned = chat === 'new' ? `orca_chat_${++seq}` : chat
        return {
          exitCode: 0,
          signal: null,
          stdout: makeOrcaSendFullJson({ chatId: assigned, messageId: `msg_${seq}`, body: req.stdin }),
          stderr: ''
        }
      }
    })

    const host = mockHost({
      settings: {
        appId: 'cli_team_app',
        domain: 'https://open.feishu.cn',
        targetBot: '大元帅 Boss',
        dispatchMode: 'orca-cli',
        webhookUrl: '',
        botRoutes: 'Volt=充电专家 Volt\nFlex=音频专家 Flex\nLux=稳定性专家 Lux\nBoss=大元帅 Boss',
        allowedChatIds: 'oc_team_group',
        autoConnect: true
      },
      secrets: { [SECRET_APP_SECRET]: 'sec_test_123' },
      storage: {
        [STORAGE_KEYS.owner]: {
          ownerOpenId: 'ou_owner_1',
          ownerDmChatId: 'oc_dm_owner',
          pairedAt: fakeNow - 1000
        }
      }
    })

    const worker = await mountWorker(main, { host })
    const ctrl = getActiveBridgeController()!

    // (a) DM alias `/Volt hello` -> dispatches to `bot:充电专家 Volt` with prompt `hello`.
    await transport.simulateIncoming(makeMessage({ messageId: 'om_dm_volt_1', text: '/Volt hello' }))
    assert.equal(cliCalls.length, 1)
    assert.equal(cliCalls[0].to, 'bot:充电专家 Volt')
    assert.equal(cliCalls[0].chat, 'new')
    assert.match(cliCalls[0].stdin, /- target_bot: 充电专家 Volt\n/)
    assert.match(cliCalls[0].stdin, /\[User Message\]\nhello$/)
    const voltDmConvKey = ctrl.store.listRequests()[0].conversationKey
    assert.equal(ctrl.store.getChatSession(voltDmConvKey)?.chatId, 'orca_chat_1')
    assert.equal(ctrl.store.getChatSession(voltDmConvKey)?.botName, '充电专家 Volt')

    // (b) DM spaced real Bot name `/充电专家 Volt 继续排查` -> hits `充电专家 Volt` AND reuses `orca_chat_1`!
    fakeNow += 1000
    await transport.simulateIncoming(makeMessage({ messageId: 'om_dm_volt_2', text: '/充电专家 Volt 继续排查' }))
    assert.equal(cliCalls.length, 2)
    assert.equal(cliCalls[1].to, 'bot:充电专家 Volt')
    assert.equal(cliCalls[1].chat, 'orca_chat_1')
    assert.match(cliCalls[1].stdin, /\[User Message\]\n继续排查$/)

    // (c) DM `/Volt2 hello` does NOT false-match `Volt` -> falls back to default `大元帅 Boss` with raw text `/Volt2 hello`.
    fakeNow += 1000
    await transport.simulateIncoming(makeMessage({ messageId: 'om_dm_volt2', text: '/Volt2 hello' }))
    assert.equal(cliCalls.length, 3)
    assert.equal(cliCalls[2].to, 'bot:大元帅 Boss')
    assert.equal(cliCalls[2].chat, 'new')
    assert.match(cliCalls[2].stdin, /\[User Message\]\n\/Volt2 hello$/)

    // (d) Group `@bot /Volt hello` and in-thread `@bot /充电专家 Volt follow-up` reuse the same group topic Orca Chat;
    //     `@bot /Volt2` in group is silently ignored!
    const botMention = [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'BridgeBot' }]
    fakeNow += 1000
    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_grp_volt2_ignore',
        chatId: 'oc_team_group',
        chatType: 'group',
        text: '@_user_1 /Volt2 误匹配测试',
        mentions: botMention
      })
    )
    assert.equal(cliCalls.length, 3, '/Volt2 in group must be ignored without waking any Bot')

    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_grp_volt_root',
        chatId: 'oc_team_group',
        chatType: 'group',
        text: '@_user_1 /Volt 群聊快充日志分析',
        mentions: botMention
      })
    )
    assert.equal(cliCalls.length, 4)
    assert.equal(cliCalls[3].to, 'bot:充电专家 Volt')
    assert.equal(cliCalls[3].chat, 'new')
    assert.match(cliCalls[3].stdin, /\[User Message\]\n群聊快充日志分析$/)

    fakeNow += 1000
    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_grp_volt_reply',
        chatId: 'oc_team_group',
        chatType: 'group',
        rootId: 'om_grp_volt_root',
        parentId: 'om_grp_volt_root',
        threadId: 'omt_reply_om_grp_volt_root',
        text: '@_user_1 /充电专家 volt 再看下温度保护阈值',
        mentions: botMention
      })
    )
    assert.equal(cliCalls.length, 5)
    assert.equal(cliCalls[4].to, 'bot:充电专家 Volt')
    assert.equal(cliCalls[4].chat, 'orca_chat_3')
    assert.match(cliCalls[4].stdin, /\[User Message\]\n再看下温度保护阈值$/)
    assert.ok(!cliCalls[4].stdin.includes('<<<REFERENCE_CONTEXT'))

    // Proactive notify for spaced Bot conversation binding passes `evaluateNotifyTarget` cleanly.
    const notifyRes = await ctrl.engine.handleBotNotify({
      conversationKey: voltDmConvKey,
      text: '充电专家异步分析完成'
    })
    assert.equal(notifyRes.ok, true)

    // (e) Live switch to `webhook` mode with spaced Bot route -> zero regression on HTTP webhook dispatch!
    await worker.request('bridge.updateSettings', {
      dispatchMode: 'webhook',
      webhookUrl: 'https://hooks.orca.test/boss',
      botRoutes: 'Coder=https://hooks.orca.test/coder\n充电专家 Volt=https://hooks.orca.test/volt'
    })
    await transport.simulateIncoming(makeMessage({ messageId: 'om_wh_coder', text: '/Coder check pr' }))
    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_wh_spaced_grp',
        chatId: 'oc_team_group',
        chatType: 'group',
        text: '@_user_1 /充电专家 Volt webhook 模式群聊直达',
        mentions: botMention
      })
    )
    assert.equal(cliCalls.length, 5)
    assert.deepEqual(webhookHits, [
      { url: 'https://hooks.orca.test/coder', targetBot: 'Coder', text: 'check pr' },
      { url: 'https://hooks.orca.test/volt', targetBot: '充电专家 Volt', text: 'webhook 模式群聊直达' }
    ])

    await worker.deactivate()
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('reserved command keyword "new" is protected across route configs, default targetBot, and route extraction', () => {
  assert.ok(RESERVED_BOT_ROUTE_NAMES.has('new'))
  for (const reserved of ['new', 'NEW', 'New', ' new ', '\tNEW\n']) {
    assert.equal(isReservedBotRouteName(reserved), true, `expected reserved: ${JSON.stringify(reserved)}`)
    assert.equal(isValidBotRouteName(reserved), false, `expected invalid route name: ${JSON.stringify(reserved)}`)
  }
  for (const allowed of ['NewBot', 'new_bot', 'new-helper', '充电专家 New', 'New 助手']) {
    assert.equal(isReservedBotRouteName(allowed), false, `expected non-reserved: ${JSON.stringify(allowed)}`)
    assert.equal(isValidBotRouteName(allowed), true, `expected valid route name: ${JSON.stringify(allowed)}`)
  }

  // Default targetBot = 'new' / 'NEW' falls back to 'MyBot', and botRoutes lines / bare tokens ignore 'new' (as alias or target).
  const cliFromLines = resolveBotRoutes({
    targetBot: 'NEW',
    webhookUrl: '',
    botRoutes: [
      'new=充电专家 Volt',
      'NEW=音频专家 Flex',
      'Volt=new',
      'new',
      'Volt=充电专家 Volt',
      '充电专家 New'
    ].join('\n'),
    dispatchMode: 'orca-cli'
  })
  assert.equal(cliFromLines.defaultRoute.name, 'MyBot')
  assert.deepEqual(
    cliFromLines.routes.map((r) => [r.name, r.targetBot]),
    [
      ['MyBot', 'MyBot'],
      ['Volt', '充电专家 Volt'],
      ['充电专家 New', '充电专家 New']
    ]
  )
  // Also test comma-separated bare tokens on a line without `=`:
  const cliBareTokens = resolveBotRoutes({
    targetBot: 'Relay',
    webhookUrl: '',
    botRoutes: 'Volt, new, NEW, NewBot, 充电专家 New',
    dispatchMode: 'orca-cli'
  })
  assert.deepEqual(
    cliBareTokens.routes.map((r) => [r.name, r.targetBot]),
    [
      ['Relay', 'Relay'],
      ['Volt', 'Volt'],
      ['NewBot', 'NewBot'],
      ['充电专家 New', '充电专家 New']
    ]
  )
  assert.equal(findBotRouteByName(cliBareTokens.routes, 'new'), undefined)
  assert.equal(findBotRouteByName(cliBareTokens.routes, 'NEW'), undefined)
  assert.equal(findBotRouteByName(cliBareTokens.routes, 'NewBot')?.targetBot, 'NewBot')

  // JSON array and JSON object formats also reject 'new' as alias, bare name, or targetBot.
  const cliJsonArr = resolveBotRoutes({
    targetBot: 'Relay',
    webhookUrl: '',
    botRoutes: JSON.stringify(['new', 'NEW', 'new=充电专家 Volt', 'Volt=NEW', 'Volt=充电专家 Volt', 'NewBot']),
    dispatchMode: 'orca-cli'
  })
  assert.deepEqual(
    cliJsonArr.routes.map((r) => [r.name, r.targetBot]),
    [
      ['Relay', 'Relay'],
      ['Volt', '充电专家 Volt'],
      ['NewBot', 'NewBot']
    ]
  )

  const cliJsonObj = resolveBotRoutes({
    targetBot: 'Relay',
    webhookUrl: '',
    botRoutes: JSON.stringify({
      new: '充电专家 Volt',
      NEW: '',
      Flex: 'new',
      Volt: '充电专家 Volt',
      NewBot: ''
    }),
    dispatchMode: 'orca-cli'
  })
  assert.deepEqual(
    cliJsonObj.routes.map((r) => [r.name, r.targetBot]),
    [
      ['Relay', 'Relay'],
      ['Volt', '充电专家 Volt'],
      ['NewBot', 'NewBot']
    ]
  )

  // Webhook mode also rejects 'new' in all forms (`new=url`, `Alias=new=url`, JSON, default targetBot).
  const webhookRoutes = resolveBotRoutes({
    targetBot: 'new',
    webhookUrl: 'https://hooks.orca.test/default',
    botRoutes: [
      'new=https://hooks.orca.test/new',
      'NEW=充电专家 Volt=https://hooks.orca.test/volt',
      'Volt=new=https://hooks.orca.test/bad-target',
      'Volt=充电专家 Volt=https://hooks.orca.test/volt-ok'
    ].join('\n'),
    dispatchMode: 'webhook'
  })
  assert.equal(webhookRoutes.defaultRoute.name, 'MyBot')
  assert.deepEqual(
    webhookRoutes.routes.map((r) => [r.name, r.targetBot]),
    [
      ['MyBot', 'MyBot'],
      ['Volt', '充电专家 Volt']
    ]
  )

  // Defense-in-depth: even a manually constructed BotRouteEntry named 'new' cannot hijack `/new`.
  const manualRoutes = [
    { name: 'new', targetBot: 'new', webhookUrl: '', isDefault: false },
    { name: 'NewBot', targetBot: 'NewBot', webhookUrl: '', isDefault: false }
  ]
  assert.equal(extractBotRouteCommand('/new hello', manualRoutes).matched, false)
  const newBotMatch = extractBotRouteCommand('/NewBot hello', manualRoutes)
  assert.equal(newBotMatch.matched, true)
  if (newBotMatch.matched) {
    assert.equal(newBotMatch.targetBot, 'NewBot')
    assert.equal(newBotMatch.prompt, 'hello')
  }

  // extractNewCommand boundary verification.
  assert.deepEqual(extractNewCommand('/new'), { matched: true, prompt: '' })
  assert.deepEqual(extractNewCommand('  /NEW:  '), { matched: true, prompt: '' })
  assert.deepEqual(extractNewCommand('/New：帮我看个问题'), { matched: true, prompt: '帮我看个问题' })
  assert.deepEqual(extractNewCommand('/new 第一行\n第二行'), { matched: true, prompt: '第一行\n第二行' })
  assert.equal(extractNewCommand('/new2 hello').matched, false)
  assert.equal(extractNewCommand('/newbie').matched, false)
  assert.equal(extractNewCommand('/new/sub').matched, false)
})

test('/new session reset across DM, /<BotName> /new, group @bot, allowGroupPrefixWithoutMention, non-Owner guards, and webhook mode', async () => {
  let fakeNow = NOW
  let seq = 0
  const cliCalls: Array<{ to: string; chat: string; subject: string; stdin: string }> = []
  const webhookHits: Array<{ url: string; targetBot: string; text: string }> = []
  const originalFetch = globalThis.fetch
  const transport = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
  const botMention = [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'BridgeBot' }]

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith('https://hooks.orca.test/')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { target_bot: string; text: string }
      webhookHits.push({ url, targetBot: body.target_bot, text: body.text })
      return new Response('ok', { status: 200 })
    }
    return originalFetch(input as never, init)
  }) as typeof fetch

  try {
    setWorkerTestOverrides({
      createTransport: async () => transport,
      startCallbackServer: false,
      now: () => fakeNow,
      runCliCommand: async (req) => {
        const to = req.args[req.args.indexOf('--to') + 1]
        const chat = req.args[req.args.indexOf('--chat') + 1]
        const subject = req.args[req.args.indexOf('--subject') + 1]
        cliCalls.push({ to, chat, subject, stdin: req.stdin ?? '' })
        const assigned = chat === 'new' ? `reset_chat_${++seq}` : chat
        return {
          exitCode: 0,
          signal: null,
          stdout: makeOrcaSendFullJson({ chatId: assigned, messageId: `msg_${seq}`, body: req.stdin }),
          stderr: ''
        }
      }
    })

    const host = mockHost({
      settings: {
        appId: 'cli_team_app',
        domain: 'https://open.feishu.cn',
        targetBot: '大元帅 Boss',
        dispatchMode: 'orca-cli',
        webhookUrl: '',
        botRoutes: 'Volt=充电专家 Volt\nBoss=大元帅 Boss',
        allowedChatIds: 'oc_team_group',
        autoConnect: true
      },
      secrets: { [SECRET_APP_SECRET]: 'sec_test_123' },
      storage: {
        [STORAGE_KEYS.owner]: {
          ownerOpenId: 'ou_owner_1',
          ownerDmChatId: 'oc_dm_owner',
          pairedAt: fakeNow - 1000
        }
      }
    })

    const worker = await mountWorker(main, { host })
    const ctrl = getActiveBridgeController()!

    // 1. DM `/new` (pure reset): clears persisted session without waking Bot, replies confirmation, next DM starts `--chat new`.
    await transport.simulateIncoming(makeMessage({ messageId: 'om_new_dm_1', text: '旧会话第一问' }))
    assert.equal(cliCalls.length, 1)
    assert.equal(cliCalls[0].to, 'bot:大元帅 Boss')
    assert.equal(cliCalls[0].chat, 'new')
    const bossDmConvKey = ctrl.store.listRequests()[0].conversationKey
    assert.equal(ctrl.store.getChatSession(bossDmConvKey)?.chatId, 'reset_chat_1')

    fakeNow += 1000
    await transport.simulateIncoming(makeMessage({ messageId: 'om_new_dm_2', text: '旧会话追问' }))
    assert.equal(cliCalls.length, 2)
    assert.equal(cliCalls[1].chat, 'reset_chat_1')

    fakeNow += 1000
    const textRepliesBeforeDmReset = transport.textReplies.length
    await transport.simulateIncoming(makeMessage({ messageId: 'om_new_dm_reset', text: '/new' }))
    assert.equal(cliCalls.length, 2, 'pure /new must NOT wake Orca Bot')
    assert.equal(ctrl.store.getChatSession(bossDmConvKey), undefined, 'DM chatId mapping cleared')
    assert.equal(transport.textReplies.length, textRepliesBeforeDmReset + 1)
    assert.match(
      transport.textReplies.at(-1)?.text ?? '',
      /已重置与 大元帅 Boss 的 Orca 会话，下一条消息将开启全新会话/
    )

    fakeNow += 1000
    await transport.simulateIncoming(makeMessage({ messageId: 'om_new_dm_3', text: '重置后的第一条消息' }))
    assert.equal(cliCalls.length, 3)
    assert.equal(cliCalls[2].to, 'bot:大元帅 Boss')
    assert.equal(cliCalls[2].chat, 'new')
    assert.equal(ctrl.store.getChatSession(bossDmConvKey)?.chatId, 'reset_chat_2')

    // 2. DM `/new <新需求>`: clears `reset_chat_2` and immediately dispatches stripped text via `--chat new`.
    fakeNow += 1000
    await transport.simulateIncoming(makeMessage({ messageId: 'om_new_dm_inline', text: '/new 帮我看个全新问题' }))
    assert.equal(cliCalls.length, 4)
    assert.equal(cliCalls[3].to, 'bot:大元帅 Boss')
    assert.equal(cliCalls[3].chat, 'new')
    assert.equal(cliCalls[3].subject, '[飞书私聊] 帮我看个全新问题')
    assert.match(cliCalls[3].stdin, /\[User Message\]\n帮我看个全新问题$/)
    assert.equal(ctrl.store.getChatSession(bossDmConvKey)?.chatId, 'reset_chat_3')

    // Boundary check: `/new2 ...` in DM is NOT `/new` and reuses `reset_chat_3`.
    fakeNow += 1000
    await transport.simulateIncoming(makeMessage({ messageId: 'om_new2_dm', text: '/new2 不是重置指令' }))
    assert.equal(cliCalls.length, 5)
    assert.equal(cliCalls[4].chat, 'reset_chat_3')
    assert.match(cliCalls[4].stdin, /\[User Message\]\n\/new2 不是重置指令$/)

    // 3. DM `/Volt /new`, `/Volt /new <新需求>`, and `/new /Volt <新需求>` reset ONLY `充电专家 Volt` without affecting `大元帅 Boss`.
    fakeNow += 1000
    await transport.simulateIncoming(makeMessage({ messageId: 'om_volt_dm_1', text: '/Volt 查看充电协议' }))
    assert.equal(cliCalls.length, 6)
    assert.equal(cliCalls[5].to, 'bot:充电专家 Volt')
    assert.equal(cliCalls[5].chat, 'new')
    const voltDmConvKey = ctrl.store.listRequests().find((r) => r.messageId === 'om_volt_dm_1')!.conversationKey
    assert.equal(ctrl.store.getChatSession(voltDmConvKey)?.chatId, 'reset_chat_4')

    fakeNow += 1000
    await transport.simulateIncoming(makeMessage({ messageId: 'om_volt_dm_reset', text: '/Volt /new' }))
    assert.equal(cliCalls.length, 6, 'pure /Volt /new must NOT wake Orca Bot')
    assert.equal(ctrl.store.getChatSession(voltDmConvKey), undefined, 'Volt DM session cleared')
    assert.equal(ctrl.store.getChatSession(bossDmConvKey)?.chatId, 'reset_chat_3', 'Boss DM session stays untouched')
    assert.match(
      transport.textReplies.at(-1)?.text ?? '',
      /已重置与 充电专家 Volt 的 Orca 会话，下一条消息将开启全新会话/
    )

    fakeNow += 1000
    await transport.simulateIncoming(makeMessage({ messageId: 'om_volt_dm_2', text: '/Volt 重置后继续问快充' }))
    assert.equal(cliCalls.length, 7)
    assert.equal(cliCalls[6].to, 'bot:充电专家 Volt')
    assert.equal(cliCalls[6].chat, 'new')
    assert.equal(ctrl.store.getChatSession(voltDmConvKey)?.chatId, 'reset_chat_5')

    fakeNow += 1000
    await transport.simulateIncoming(makeMessage({ messageId: 'om_volt_dm_inline_1', text: '/Volt /new 一步重置快充问题' }))
    assert.equal(cliCalls.length, 8)
    assert.equal(cliCalls[7].to, 'bot:充电专家 Volt')
    assert.equal(cliCalls[7].chat, 'new')
    assert.match(cliCalls[7].stdin, /\[User Message\]\n一步重置快充问题$/)
    assert.equal(ctrl.store.getChatSession(voltDmConvKey)?.chatId, 'reset_chat_6')

    fakeNow += 1000
    await transport.simulateIncoming(makeMessage({ messageId: 'om_volt_dm_inline_2', text: '/new /Volt 前置 new 同样支持' }))
    assert.equal(cliCalls.length, 9)
    assert.equal(cliCalls[8].to, 'bot:充电专家 Volt')
    assert.equal(cliCalls[8].chat, 'new')
    assert.match(cliCalls[8].stdin, /\[User Message\]\n前置 new 同样支持$/)
    assert.equal(ctrl.store.getChatSession(voltDmConvKey)?.chatId, 'reset_chat_7')

    // 4. Group chat: existing rule (normal @bot without `/<BotName>` is ignored) stays intact!
    fakeNow += 1000
    const repliesBeforeGroupIgnore = transport.textReplies.length + transport.cardReplies.length
    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_grp_no_prefix',
        chatId: 'oc_team_group',
        chatType: 'group',
        text: '@_user_1 群聊不带路由前缀不应触发',
        mentions: botMention
      })
    )
    assert.equal(cliCalls.length, 9)
    assert.equal(transport.textReplies.length + transport.cardReplies.length, repliesBeforeGroupIgnore)

    // 5. Group chat `@bot /new` & `@bot /new <新需求>` (resets default `大元帅 Boss` in that group thread).
    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_grp_boss_1',
        chatId: 'oc_team_group',
        chatType: 'group',
        threadId: 'omt_boss_topic',
        text: '@_user_1 /Boss 群话题默认 Bot 第一轮',
        mentions: botMention
      })
    )
    assert.equal(cliCalls.length, 10)
    assert.equal(cliCalls[9].to, 'bot:大元帅 Boss')
    assert.equal(cliCalls[9].chat, 'new')
    const bossGrpConvKey = ctrl.store.listRequests().find((r) => r.messageId === 'om_grp_boss_1')!.conversationKey
    assert.equal(ctrl.store.getChatSession(bossGrpConvKey)?.chatId, 'reset_chat_8')

    // Bare `/new` in group WITHOUT `@bot` while allowGroupPrefixWithoutMention is false -> ignored, session intact!
    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_grp_bare_new_off',
        chatId: 'oc_team_group',
        chatType: 'group',
        threadId: 'omt_boss_topic',
        text: '/new'
      })
    )
    assert.equal(ctrl.store.getChatSession(bossGrpConvKey)?.chatId, 'reset_chat_8')

    fakeNow += 1000
    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_grp_boss_reset',
        chatId: 'oc_team_group',
        chatType: 'group',
        threadId: 'omt_boss_topic',
        text: '@_user_1 /new',
        mentions: botMention
      })
    )
    assert.equal(cliCalls.length, 10, 'group @bot /new must NOT wake Orca Bot')
    assert.equal(ctrl.store.getChatSession(bossGrpConvKey), undefined, 'group default targetBot session cleared')
    assert.match(
      transport.textReplies.at(-1)?.text ?? '',
      /已重置与 大元帅 Boss 的 Orca 会话，下一条消息将开启全新会话/
    )

    fakeNow += 1000
    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_grp_boss_2',
        chatId: 'oc_team_group',
        chatType: 'group',
        threadId: 'omt_boss_topic',
        text: '@_user_1 /Boss 群话题重置后的消息',
        mentions: botMention
      })
    )
    assert.equal(cliCalls.length, 11)
    assert.equal(cliCalls[10].chat, 'new')
    assert.equal(ctrl.store.getChatSession(bossGrpConvKey)?.chatId, 'reset_chat_9')

    fakeNow += 1000
    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_grp_boss_inline',
        chatId: 'oc_team_group',
        chatType: 'group',
        threadId: 'omt_boss_topic',
        text: '@_user_1 /new 群聊一步重置默认 Bot',
        mentions: botMention
      })
    )
    assert.equal(cliCalls.length, 12)
    assert.equal(cliCalls[11].to, 'bot:大元帅 Boss')
    assert.equal(cliCalls[11].chat, 'new')
    assert.match(cliCalls[11].stdin, /\[User Message\]\n群聊一步重置默认 Bot$/)
    assert.equal(ctrl.store.getChatSession(bossGrpConvKey)?.chatId, 'reset_chat_10')

    // 6. Group chat `@bot /Volt /new` & `@bot /Volt /new <新需求>` (including root/thread alias keys cleanup!).
    fakeNow += 1000
    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_grp_v_root',
        chatId: 'oc_team_group',
        chatType: 'group',
        text: '@_user_1 /Volt 群内开启快充话题',
        mentions: botMention
      })
    )
    assert.equal(cliCalls.length, 13)
    assert.equal(cliCalls[12].to, 'bot:充电专家 Volt')
    assert.equal(cliCalls[12].chat, 'new')
    const voltRootConvKey = ctrl.store.listRequests().find((r) => r.messageId === 'om_grp_v_root')!.conversationKey
    assert.equal(ctrl.store.getChatSession(voltRootConvKey)?.chatId, 'reset_chat_11')

    fakeNow += 1000
    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_grp_v_reset',
        chatId: 'oc_team_group',
        chatType: 'group',
        rootId: 'om_grp_v_root',
        parentId: 'om_grp_v_root',
        threadId: 'omt_reply_om_grp_v_root',
        text: '@_user_1 /Volt /new',
        mentions: botMention
      })
    )
    assert.equal(cliCalls.length, 13, 'group @bot /Volt /new must NOT wake Orca Bot')
    assert.equal(ctrl.store.getChatSession(voltRootConvKey), undefined, 'root alias session also cleared')
    assert.equal(ctrl.store.getChatSession(bossGrpConvKey)?.chatId, 'reset_chat_10', 'Boss group session untouched')
    assert.match(
      transport.textReplies.at(-1)?.text ?? '',
      /已重置与 充电专家 Volt 的 Orca 会话，下一条消息将开启全新会话/
    )

    fakeNow += 1000
    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_grp_v_after_reset',
        chatId: 'oc_team_group',
        chatType: 'group',
        rootId: 'om_grp_v_root',
        parentId: 'om_grp_v_root',
        threadId: 'omt_reply_om_grp_v_root',
        text: '@_user_1 /Volt 重置后再问快充',
        mentions: botMention
      })
    )
    assert.equal(cliCalls.length, 14)
    assert.equal(cliCalls[13].to, 'bot:充电专家 Volt')
    assert.equal(cliCalls[13].chat, 'new')
    const voltThreadConvKey = ctrl.store.listRequests().find((r) => r.messageId === 'om_grp_v_after_reset')!.conversationKey
    assert.equal(ctrl.store.getChatSession(voltThreadConvKey)?.chatId, 'reset_chat_12')

    fakeNow += 1000
    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_grp_v_inline',
        chatId: 'oc_team_group',
        chatType: 'group',
        rootId: 'om_grp_v_root',
        parentId: 'om_grp_v_root',
        threadId: 'omt_reply_om_grp_v_root',
        text: '@_user_1 /Volt /new 群内一步重置快充',
        mentions: botMention
      })
    )
    assert.equal(cliCalls.length, 15)
    assert.equal(cliCalls[14].to, 'bot:充电专家 Volt')
    assert.equal(cliCalls[14].chat, 'new')
    assert.match(cliCalls[14].stdin, /\[Owner request\]\n群内一步重置快充$/)
    assert.equal(ctrl.store.getChatSession(voltThreadConvKey)?.chatId, 'reset_chat_13')

    // 7. Non-Owner sending `/new` in DM or group (with @bot or with allowGroupPrefixWithoutMention) NEVER deletes Owner sessions!
    await worker.request('bridge.updateSettings', { allowGroupPrefixWithoutMention: true })

    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_stranger_dm_new_1',
        chatId: 'oc_dm_stranger',
        senderOpenId: 'ou_stranger_99',
        text: '/new'
      })
    )
    assert.match(transport.textReplies.at(-1)?.text ?? '', /已绑定其他 Owner/)

    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_stranger_dm_new_2',
        chatId: 'oc_dm_owner',
        senderOpenId: 'ou_stranger_99',
        text: '/Volt /new 恶意重置'
      })
    )
    assert.match(transport.textReplies.at(-1)?.text ?? '', /已绑定其他 Owner/)

    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_stranger_grp_at_new',
        chatId: 'oc_team_group',
        chatType: 'group',
        threadId: 'omt_boss_topic',
        senderOpenId: 'ou_stranger_99',
        text: '@_user_1 /new',
        mentions: botMention
      })
    )
    assert.match(transport.textReplies.at(-1)?.text ?? '', /仅已配对的本机 Owner/)

    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_stranger_grp_at_volt_new',
        chatId: 'oc_team_group',
        chatType: 'group',
        rootId: 'om_grp_v_root',
        threadId: 'omt_reply_om_grp_v_root',
        senderOpenId: 'ou_stranger_99',
        text: '@_user_1 /Volt /new',
        mentions: botMention
      })
    )
    assert.match(transport.textReplies.at(-1)?.text ?? '', /仅已配对的本机 Owner/)

    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_stranger_grp_bare_new',
        chatId: 'oc_team_group',
        chatType: 'group',
        threadId: 'omt_boss_topic',
        senderOpenId: 'ou_stranger_99',
        text: '/new'
      })
    )

    // Verify EVERY single Owner session mapping survived all non-Owner attempts!
    assert.equal(cliCalls.length, 15)
    assert.equal(ctrl.store.getChatSession(bossDmConvKey)?.chatId, 'reset_chat_3')
    assert.equal(ctrl.store.getChatSession(voltDmConvKey)?.chatId, 'reset_chat_7')
    assert.equal(ctrl.store.getChatSession(bossGrpConvKey)?.chatId, 'reset_chat_10')
    assert.equal(ctrl.store.getChatSession(voltThreadConvKey)?.chatId, 'reset_chat_13')

    // Owner bare `/new` in group WITH allowGroupPrefixWithoutMention enabled works cleanly!
    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_owner_grp_bare_new',
        chatId: 'oc_team_group',
        chatType: 'group',
        threadId: 'omt_boss_topic',
        text: '/new'
      })
    )
    assert.equal(ctrl.store.getChatSession(bossGrpConvKey), undefined)
    assert.match(transport.textReplies.at(-1)?.text ?? '', /已重置与 大元帅 Boss 的 Orca 会话/)

    // Group `owner-dm` mode: `@bot /Volt /new` stays silent in the group and sends notice card to Owner DM!
    await worker.request('bridge.updateSettings', { groupReplyMode: 'owner-dm' })
    const grpTextRepliesBeforeDmMode = transport.textReplies.length
    const dmCardsBeforeDmMode = transport.sentCards.length
    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_owner_grp_dm_mode_new',
        chatId: 'oc_team_group',
        chatType: 'group',
        rootId: 'om_grp_v_root',
        threadId: 'omt_reply_om_grp_v_root',
        text: '@_user_1 /Volt /new',
        mentions: botMention
      })
    )
    assert.equal(ctrl.store.getChatSession(voltThreadConvKey), undefined)
    assert.equal(transport.textReplies.length, grpTextRepliesBeforeDmMode, 'no group reply in owner-dm mode')
    assert.equal(transport.sentCards.length, dmCardsBeforeDmMode + 1)
    assert.match(JSON.stringify(transport.sentCards.at(-1)?.card), /已重置与 充电专家 Volt 的 Orca 会话/)
    await worker.request('bridge.updateSettings', { groupReplyMode: 'in-place' })

    // 8. Webhook mode: pure `/new` & `/Volt /new` return clear Chinese hint without calling webhook;
    //    `/new <新需求>` strips `/new` and dispatches via webhook!
    await worker.request('bridge.updateSettings', {
      dispatchMode: 'webhook',
      webhookUrl: 'https://hooks.orca.test/boss',
      botRoutes: 'Volt=充电专家 Volt=https://hooks.orca.test/volt'
    })

    await transport.simulateIncoming(makeMessage({ messageId: 'om_wh_pure_new', text: '/new' }))
    assert.equal(webhookHits.length, 0, 'webhook mode pure /new must not trigger webhook')
    assert.match(transport.textReplies.at(-1)?.text ?? '', /webhook 派发模式.*每次请求.*全新的 Orca 会话/)

    await transport.simulateIncoming(
      makeMessage({
        messageId: 'om_wh_grp_volt_new',
        chatId: 'oc_team_group',
        chatType: 'group',
        text: '@_user_1 /Volt /new',
        mentions: botMention
      })
    )
    assert.equal(webhookHits.length, 0)
    assert.match(transport.textReplies.at(-1)?.text ?? '', /webhook 派发模式.*充电专家 Volt/)

    await transport.simulateIncoming(
      makeMessage({ messageId: 'om_wh_new_with_prompt', text: '/Volt /new webhook 模式下带新需求' })
    )
    assert.deepEqual(webhookHits, [
      {
        url: 'https://hooks.orca.test/volt',
        targetBot: '充电专家 Volt',
        text: 'webhook 模式下带新需求'
      }
    ])

    // 9. Unpaired state: `/new` in DM is intercepted by pairing guard without waking Bot.
    await worker.request('bridge.revokePairing')
    await transport.simulateIncoming(makeMessage({ messageId: 'om_unpaired_new', text: '/new 尝试在未配对时触发' }))
    assert.equal(webhookHits.length, 1)
    assert.match(transport.textReplies.at(-1)?.text ?? '', /尚未完成 Owner 认主/)

    await worker.deactivate()
  } finally {
    globalThis.fetch = originalFetch
  }
})
