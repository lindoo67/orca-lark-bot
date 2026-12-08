import type { JsonValue } from 'orca/host'
import { assert, test } from 'orca/testing'
import { BridgeEngine } from './bridge-engine'
import { STORAGE_VALUE_BYTES } from './bounded-storage'
import { buildAppScope } from './guard'
import { MockLarkTransport } from './mock-transport'
import { BridgeStore, MAX_CHAT_SESSION_ENTRIES, STORAGE_KEYS } from './store'
import type { BridgeRequestRecord, BridgeSettings, ConversationBinding } from './types'

const ORCA_VALUE_LIMIT = 262_144
const NOW = 1_795_666_800_000
const OWNER = { ownerOpenId: 'ou_owner', ownerDmChatId: 'oc_owner', pairedAt: NOW - 10 }
const SETTINGS: BridgeSettings = {
  appId: 'cli_fixture',
  domain: 'https://open.feishu.cn',
  targetBot: 'Agent',
  dispatchMode: 'webhook',
  orcaCliPath: '',
  webhookUrl: 'https://example.com/bridge',
  botRoutes: '',
  allowedChatIds: 'oc_group',
  transportMode: 'direct',
  callbackPort: 0,
  requestTimeoutSec: 60,
  autoConnect: false,
  allowGroupPrefixWithoutMention: true,
  groupReplyMode: 'in-place',
  fileDownloadEnabled: true,
  fileDownloadDir: '',
  cloudFileMaxSizeMb: 500, allowedLocalShareDirs: '',
  fileMaxSizeMb: 20,
  fileDownloadTimeoutSec: 120,
  fileContextTimeoutSec: 180,
  fileRetentionDays: 7
}

const GROUP: ConversationBinding = {
  conversationKey: 'conv_group',
  tenantAppScope: buildAppScope(SETTINGS.domain, SETTINGS.appId),
  chatId: 'oc_group',
  chatType: 'group',
  threadOrRootId: 'omt_group',
  targetBot: 'Agent',
  lastRequestId: 'req_active',
  lastMessageId: 'om_group',
  createdAt: NOW - 10,
  updatedAt: NOW - 10
}

const DM: ConversationBinding = {
  ...GROUP,
  conversationKey: 'conv_dm',
  chatId: OWNER.ownerDmChatId,
  chatType: 'p2p',
  threadOrRootId: `dm:${OWNER.ownerDmChatId}`
}

function request(id: string, overrides: Partial<BridgeRequestRecord> = {}): BridgeRequestRecord {
  return {
    requestId: id,
    messageId: `om_${id}`,
    chatId: GROUP.chatId,
    chatType: 'group',
    threadId: GROUP.threadOrRootId,
    conversationKey: GROUP.conversationKey,
    senderOpenId: OWNER.ownerOpenId,
    rawText: '原始请求',
    promptText: '原始请求',
    targetBot: 'Agent',
    status: 'dispatched',
    progressMessageId: `card_${id}`,
    progressHistory: [],
    createdAt: NOW,
    updatedAt: NOW,
    deadlineAt: NOW + 60_000,
    ...overrides
  }
}

function json(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value))
}

function bytes(value: unknown): number {
  return Buffer.from(JSON.stringify(value), 'utf8').length
}

function harness(records: BridgeRequestRecord[] = []) {
  const data = new Map<string, JsonValue>([
    [STORAGE_KEYS.owner, json(OWNER)],
    [STORAGE_KEYS.bindings, json([GROUP, DM])],
    [STORAGE_KEYS.requests, json(records)]
  ])
  const writes: Array<{ key: string; size: number }> = []
  const faults = new Set<string>()
  const storage = {
    get: async (key: string) => structuredClone(data.get(key) ?? null),
    set: async (key: string, value: JsonValue) => {
      const size = bytes(value)
      writes.push({ key, size })
      if (size > ORCA_VALUE_LIMIT) throw new Error(`value exceeds ${ORCA_VALUE_LIMIT} bytes`)
      if (faults.delete(key)) throw new Error('injected write failure')
      data.set(key, structuredClone(value))
    },
    delete: async (key: string) => void data.delete(key),
    keys: async () => Array.from(data.keys())
  }
  const transport = new MockLarkTransport()
  const clock = { now: NOW, online: true }
  const store = new BridgeStore(storage)
  const engine = new BridgeEngine({
    store,
    getSettings: () => SETTINGS,
    hasAppSecret: () => true,
    getTransport: () => clock.online ? transport : null,
    getConnectionSnapshot: () => transport.getStatus(),
    getDispatcher: () => ({ dispatch: async () => ({ accepted: true, attempts: 1 }) }),
    now: () => clock.now
  })
  return { data, writes, faults, storage, store, engine, transport, clock }
}

function assertBudget(writes: ReturnType<typeof harness>['writes']): void {
  assert.ok(writes.length > 0)
  for (const { key, size } of writes) assert.ok(size <= STORAGE_VALUE_BYTES, `${key}: ${size} UTF-8 bytes`)
}

const MARKDOWN = '**更新** 🌍 "\\\u0000\n'.repeat(13_000)

test('posted compaction drops preparation notes on load, save, update and late delivery', async () => {
  const note = '准备附件降级摘要'
  const h = harness([request('legacy-posted', { status: 'posted', prepNote: note })])
  await h.store.load()
  assert.equal(h.store.getRequest('legacy-posted')?.prepNote, undefined)
  await h.store.saveRequest(request('saved-posted', { status: 'posted', prepNote: note }))
  assert.equal(h.store.getRequest('saved-posted')?.prepNote, undefined)
  await h.store.saveRequest(request('pending', { prepNote: '🧪'.repeat(500) }))
  assert.equal(Array.from(h.store.getRequest('pending')?.prepNote ?? '').length, 300)
  await h.store.updateRequest('pending', (cur) => ({ ...cur, status: 'posted' }))
  assert.equal(h.store.getRequest('pending')?.prepNote, undefined)
  assert.ok(!JSON.stringify(h.data.get(STORAGE_KEYS.requests)).includes('prepNote'), 'serialized posted history releases note bytes')

  await h.store.saveRequest(request('late', { status: 'timeout', outcome: 'timeout', prepNote: note }))
  assert.equal(h.store.getRequest('late')?.prepNote, note, 'pending late delivery retains its note')
  assert.equal((await h.engine.handleBotComplete({ requestId: 'late', answer: '迟到结果' })).ok, true)
  assert.ok(JSON.stringify(h.transport.cardReplies.at(-1)?.card).includes(note), 'late card is built before note cleanup')
  assert.equal(h.store.getRequest('late')?.status, 'posted')
  assert.equal(h.store.getRequest('late')?.deliveredLate, true)
  assert.equal(h.store.getRequest('late')?.prepNote, undefined)
  assert.ok(!JSON.stringify(h.data.get(STORAGE_KEYS.requests)).includes('prepNote'))
  const restored = new BridgeStore(h.storage)
  await restored.load()
  assert.equal(restored.getRequest('late')?.prepNote, undefined)
  assertBudget(h.writes)
  h.engine.dispose()
})

test('large progress, complete, fail, and notify callbacks stay within the KV budget on every write', async () => {
  const h = harness()
  for (let i = 0; i < 55; i++) {
    const id = `req_${i}`
    h.clock.now++
    await h.store.saveRequest(request(id, { createdAt: h.clock.now }))
    for (let step = 0; step < 8; step++) {
      const result = await h.engine.handleBotProgress({ requestId: id, text: `step-${step} ${MARKDOWN}` })
      assert.equal(result.ok, true)
    }
    assert.equal(h.store.getRequest(id)?.progressHistory.length, 5)
    const progress = JSON.stringify(h.transport.cardPatches.at(-1)?.card)
    assert.match(progress, /step-7/)
    assert.equal(progress.includes('step-0'), false)
    assert.equal((await h.engine.handleBotComplete({ requestId: id, answer: `answer-${i} ${MARKDOWN}` })).ok, true)
    assert.match(JSON.stringify(h.transport.cardPatches.at(-1)?.card), new RegExp(`answer-${i}`))
    assert.equal(h.store.getRequest(id)?.progressHistory.length, 0)
    assert.ok(Array.from(h.store.getRequest(id)?.finalAnswer ?? '').length <= 120)
    for (let n = 0; n < 4; n++) {
      h.clock.now++
      assert.equal((await h.engine.handleBotNotify({ conversationKey: DM.conversationKey, text: MARKDOWN })).ok, true)
    }
  }
  await h.store.saveRequest(request('req_fail', { createdAt: ++h.clock.now }))
  assert.equal((await h.engine.handleBotFail({ requestId: 'req_fail', error: `failed-marker ${MARKDOWN}` })).ok, true)
  assert.match(JSON.stringify(h.transport.cardPatches.at(-1)?.card), /failed-marker/)
  assert.equal(h.transport.cardSends.length, 220)
  assert.ok(h.store.listAllRequests().length <= 200)
  assert.equal(h.store.getRequest('req_0'), undefined)
  assert.equal(h.store.getRequest('req_54')?.status, 'posted')
  assertBudget(h.writes)
})

test('the first request write compacts a near-limit v1 snapshot and keeps pairing, routing and pending deliveries', async () => {
  const active = request('req_active')
  const pending = request('req_pending', { status: 'completed', outcome: 'completed', finalAnswer: 'RETRY_THIS' })
  const history = request('req_history', {
    status: 'posted', outcome: 'completed', finalAnswer: '旧'.repeat(44_000),
    progressHistory: [{ at: NOW - 1, text: '👋'.repeat(31_500) }]
  })
  const h = harness([active, pending, history])
  const legacyBytes = bytes(h.data.get(STORAGE_KEYS.requests))
  assert.ok(legacyBytes >= 258_000 && legacyBytes <= ORCA_VALUE_LIMIT)
  await h.store.load()
  assert.equal(h.writes.length, 0)
  assert.equal((await h.engine.handleBotProgress({ requestId: active.requestId, text: '继续执行' })).ok, true)
  assert.ok(bytes(h.data.get(STORAGE_KEYS.requests)) < 10_000)
  assert.deepEqual(h.data.get(STORAGE_KEYS.owner), OWNER)
  assert.deepEqual(h.data.get(STORAGE_KEYS.bindings), [GROUP, DM])
  const restored = new BridgeStore(h.storage)
  await restored.load()
  assert.deepEqual(restored.getOwnerState(), OWNER)
  assert.deepEqual(restored.getBinding(GROUP.conversationKey), GROUP)
  assert.deepEqual(restored.getBinding(DM.conversationKey), DM)
  assert.equal(restored.getRequest(active.requestId)?.status, 'dispatched')
  assert.equal(restored.getRequest(active.requestId)?.progressMessageId, active.progressMessageId)
  assert.equal(restored.getRequest(active.requestId)?.threadId, active.threadId)
  assert.equal(restored.getRequest(pending.requestId)?.finalAnswer, 'RETRY_THIS')
  assert.deepEqual(await h.engine.flushPendingDeliveries(), [pending.requestId])
  assert.match(JSON.stringify(h.transport.cardPatches.at(-1)?.card), /RETRY_THIS/)
  assert.equal((await h.engine.handleBotNotify({ conversationKey: GROUP.conversationKey, text: 'allowlist still works' })).ok, true)
  assert.equal(h.transport.cardReplies.at(-1)?.targetMessageId, GROUP.lastMessageId)
  assert.equal((await h.engine.handleBotComplete({ requestId: active.requestId, answer: 'finished' })).ok, true)
  assertBudget(h.writes)
})

test('undelivered answers can exceed one value and a failed page switch leaves the previous snapshot intact', async () => {
  const records = Array.from({ length: 7 }, (_, i) => request(`req_offline_${i}`))
  const h = harness(records)
  const answer = '🧪'.repeat(11_999)
  h.clock.online = false
  for (const [i, item] of records.entries()) {
    const result = await h.engine.handleBotComplete({ requestId: item.requestId, answer: `${i}${answer}` })
    assert.equal(result.code, 'delivery_failed')
  }
  assert.ok(h.writes.some(({ key }) => key.startsWith(`${STORAGE_KEYS.requests}:page:`)))
  const originalRoot = structuredClone(h.data.get(STORAGE_KEYS.requests))
  h.faults.add(STORAGE_KEYS.requests)
  await assert.rejects(h.store.updateRequest(records[0].requestId, (record) => ({ ...record, finalAnswer: 'other' })))
  assert.deepEqual(h.data.get(STORAGE_KEYS.requests), originalRoot)
  const afterRestart = new BridgeStore(h.storage)
  await afterRestart.load()
  for (const [i, item] of records.entries()) {
    assert.equal(afterRestart.getRequest(item.requestId)?.finalAnswer, `${i}${answer}`)
  }
  assert.equal(afterRestart.listAllRequests().length, records.length)
  h.clock.online = true
  assert.deepEqual(await h.engine.flushPendingDeliveries(), records.map(({ requestId }) => requestId))
  assert.ok(Array.isArray(h.data.get(STORAGE_KEYS.requests)))
  assert.ok(!Array.from(h.data.keys()).some((key) => key.startsWith(`${STORAGE_KEYS.requests}:page:`)))
  assertBudget(h.writes)
})

test('notify returns the send outcome when optional history and binding recency writes fail', async () => {
  const h = harness()
  h.faults.add(STORAGE_KEYS.requests)
  h.faults.add(STORAGE_KEYS.bindings)
  const sent = await h.engine.handleBotNotify({ conversationKey: DM.conversationKey, text: 'deliver once' })
  assert.equal(sent.ok, true)
  assert.equal(h.transport.cardSends.length, 1)
  assert.equal(h.store.getRequest(sent.notify_id!), undefined)
  assert.deepEqual(h.store.getBinding(DM.conversationKey), DM)
  assertBudget(h.writes)
})

test('dedupe prunes the oldest IDs by serialized bytes and keeps the new durable claim', async () => {
  const h = harness()
  const entries = Array.from({ length: 810 }, (_, i) => ({ messageId: `${i}-${'界'.repeat(92)}`, seenAt: NOW + i }))
  const snapshot = json(entries)
  assert.ok(bytes(snapshot) > STORAGE_VALUE_BYTES && bytes(snapshot) < ORCA_VALUE_LIMIT)
  h.data.set(STORAGE_KEYS.dedupe, snapshot)
  assert.equal(await h.store.claimMessageId('new-claim', NOW - 1), true)
  assert.equal(h.store.hasMessageId(entries[0].messageId), false)
  assert.equal(h.store.hasMessageId(entries.at(-1)!.messageId), true)
  assert.equal(await h.store.claimMessageId('new-claim', NOW), false)
  assertBudget(h.writes)
})

test('binding LRU preserves active and recent routes when the retained mappings span multiple values', async () => {
  const h = harness([request('req_active')])
  const bindings = [GROUP, DM, ...Array.from({ length: 498 }, (_, i) => ({
    ...GROUP,
    conversationKey: `conv_${i}`,
    targetBot: '路'.repeat(60),
    updatedAt: NOW + i
  }))]
  const legacy = json(bindings)
  assert.ok(bytes(legacy) > STORAGE_VALUE_BYTES && bytes(legacy) <= ORCA_VALUE_LIMIT)
  h.data.set(STORAGE_KEYS.bindings, legacy)
  const latest = { ...GROUP, conversationKey: 'conv_latest', updatedAt: NOW + 500 }
  await h.store.upsertBinding(latest)
  assert.ok(h.writes.some(({ key }) => key.startsWith(`${STORAGE_KEYS.bindings}:page:`)))
  const restored = new BridgeStore(h.storage)
  await restored.load()
  assert.equal(restored.listBindings().length, 500)
  assert.deepEqual(restored.getBinding(GROUP.conversationKey), GROUP)
  assert.deepEqual(restored.getBinding(latest.conversationKey), latest)
  assert.equal(restored.getBinding(DM.conversationKey), undefined)
  assertBudget(h.writes)
})

test('chat session map enforces LRU capacity, protects active conversations, rolls back failed writes, and stays within KV budget', async () => {
  const h = harness([request('req_active')])

  // 1. Populate MAX_CHAT_SESSION_ENTRIES sessions (including GROUP.conversationKey which has an active request
  //    with oldest timestamp, plus idle sessions).
  await h.store.upsertChatSession(GROUP.conversationKey, {
    chatId: 'chat_active_group',
    botName: 'Agent',
    updatedAt: NOW - 5_000
  })
  for (let i = 0; i < MAX_CHAT_SESSION_ENTRIES - 1; i++) {
    await h.store.upsertChatSession(`conv_idle_${i}`, {
      chatId: `chat_idle_${i}`,
      botName: 'Agent',
      updatedAt: NOW + i
    })
  }
  assert.equal(h.store.chatSessionCount(), MAX_CHAT_SESSION_ENTRIES)

  // Touching conv_idle_0 refreshes its LRU timestamp above conv_idle_1, so conv_idle_1 becomes the oldest idle entry.
  await h.store.touchChatSession('conv_idle_0', NOW + 10_000)
  await h.store.upsertChatSession('conv_brand_new', {
    chatId: 'chat_brand_new',
    botName: 'Coder',
    updatedAt: NOW + 10_001
  })
  assert.equal(h.store.chatSessionCount(), MAX_CHAT_SESSION_ENTRIES)
  assert.equal(h.store.getChatSession('conv_idle_1'), undefined, 'oldest idle session evicted first')
  assert.ok(h.store.getChatSession('conv_idle_0'), 'touched session retained')
  assert.equal(
    h.store.getChatSession(GROUP.conversationKey)?.chatId,
    'chat_active_group',
    'active in-flight request conversation protected over idle sessions'
  )

  // 2. Failed write rolls back memory so in-memory map matches persisted storage.
  h.faults.add(STORAGE_KEYS.sessions)
  await assert.rejects(
    h.store.upsertChatSession('conv_fault', {
      chatId: 'chat_fault',
      botName: 'Agent',
      updatedAt: NOW + 20_000
    })
  )
  assert.equal(h.store.getChatSession('conv_fault'), undefined)

  // 3. Oversized entries exceeding STORAGE_VALUE_BYTES before reaching 500 entries are pruned by byte budget.
  const hugeSessions = Array.from({ length: 320 }, (_, i) => ({
    conversationKey: `conv_big_${i}`,
    chatId: `chat_${i}_${'会话'.repeat(90)}`,
    botName: `Bot_${'名'.repeat(40)}`,
    updatedAt: NOW + i
  }))
  const oversized = json(hugeSessions)
  assert.ok(bytes(oversized) > STORAGE_VALUE_BYTES && bytes(oversized) < ORCA_VALUE_LIMIT)
  const h2 = harness()
  h2.data.set(STORAGE_KEYS.sessions, oversized)
  await h2.store.upsertChatSession('conv_after_oversized', {
    chatId: 'chat_latest',
    botName: 'Agent',
    updatedAt: NOW + 99_999
  })
  assert.ok(h2.store.chatSessionCount() < 320, 'pruned below MAX_CHAT_SESSION_ENTRIES to honor KV byte budget')
  assert.equal(h2.store.getChatSession('conv_big_0'), undefined)
  assert.equal(h2.store.getChatSession('conv_after_oversized')?.chatId, 'chat_latest')

  const restored = new BridgeStore(h2.storage)
  await restored.load()
  assert.equal(restored.getChatSession('conv_after_oversized')?.chatId, 'chat_latest')

  assertBudget(h.writes)
  assertBudget(h2.writes)
})
