import { mkdtemp, rm, mkdir, writeFile, symlink, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { JsonValue } from 'orca/host'
import { assert, test } from 'orca/testing'
import { BridgeEngine } from './bridge-engine'
import { BridgeStore } from './store'
import { MockLarkTransport } from './mock-transport'
import { parseSettings } from './worker'
import { validateAllowedLocalShareDirs, validateCloudFileMaxSizeMb, type OversizedFile } from './types'
import { downloadSupplement, parseDriveFileLink, preflightSupplement } from './lark/drive-download'
import { createRequestResourceDownloader, FeishuResourceError, normalizeFileDownloadConfig } from './lark/file-download'
import type { LarkCardAction, LarkIncomingMessage } from './lark/types'
import { FeishuDirectTransport } from './lark/feishu-transport'
import { FeishuNodeSdkTransport } from './lark/node-sdk-transport'
import { FRAME_METHOD_DATA, marshalPbbp2Frame, unmarshalPbbp2Frame } from './lark/pbbp2-frame'

test('Drive URL parser and share whitelist reject SSRF, traversal, roots and disabled local input', () => {
  assert.equal(parseDriveFileLink('https://tenant.feishu.cn/drive/file/abcdefgh?secret=hidden'), 'abcdefgh')
  for (const link of ['http://feishu.cn/file/abcdefgh', 'https://evilfeishu.cn/file/abcdefgh', 'https://feishu.cn.evil/file/abcdefgh',
    'https://u@feishu.cn/file/abcdefgh', 'https://feishu.cn:8080/file/abcdefgh', 'https://feishu.cn/docx/abcdefgh',
    'https://feishu.cn/drive/folder/abcdefgh', 'https://127.0.0.1/file/abcdefgh', 'https://feishu.cn/file/a%2fb']) assert.throws(() => parseDriveFileLink(link))
  assert.throws(() => preflightSupplement('/etc/passwd', ''), /未配置共享目录白名单/)
  assert.throws(() => preflightSupplement('/srv/share2/passwd', '/srv/share'))
  assert.throws(() => preflightSupplement('/srv/share/../secret', '/srv/share'))
  for (const value of ['/', '/etc', '/etc/.', '/etc/', '//etc/./', '/home', '/home/.', '/lib/.', '/lib64/',
    '/usr/.', '/bin/.', '/sbin/.', '/boot/.', '/dev/.', '/proc/.', '/sys/.', '/var/.', '/root/.',
    '/home/user/.orca', '/home/user/.orca/./secrets', '/home/user/.ssh', '/home/user/.ssh/keys', '/home/user/.gnupg/.',
    '/home/user/.config/orca', '/home/user/.config/./orca/data', 'C:\\Users\\user\\.ssh\\.',
    '/srv/../etc', '/srv/\u0000secret', '~/share']) assert.equal(validateAllowedLocalShareDirs(value).ok, false, value)
  assert.equal(validateAllowedLocalShareDirs('/srv/share,\n/opt/files').ok, true)
  assert.deepEqual(validateAllowedLocalShareDirs('/srv/./share//,\n/opt/files/.'), { ok: true, value: '/srv/share\n/opt/files' })
  assert.throws(() => preflightSupplement('/home/user/.ssh/id_rsa', '/home/user'), /敏感目录/)
  assert.throws(() => preflightSupplement('/home/user/.config/./orca/credentials', '/home/user'), /敏感目录/)
  for (const n of [-1, 0, 1, 500, 10240]) assert.equal(validateCloudFileMaxSizeMb(n).ok, true)
  for (const n of [-2, 10241, 0.5, NaN]) assert.equal(validateCloudFileMaxSizeMb(n).ok, false)
})

async function harness() {
  const dir = await mkdtemp(join(tmpdir(), 'oversized-card-'))
  const data = new Map<string, JsonValue>()
  const backend = { get: async (k: string) => data.get(k) ?? null, set: async (k: string, v: JsonValue) => { data.set(k, v) }, delete: async (k: string) => { data.delete(k) } }
  const store = new BridgeStore(backend)
  await store.saveOwnerState({ ownerOpenId: 'owner' })
  const settings = parseSettings({ appId: 'app', targetBot: 'Bot', dispatchMode: 'webhook', webhookUrl: 'https://orca.local/hook', fileDownloadDir: dir, fileMaxSizeMb: 1, requestTimeoutSec: 5 })
  const transport = new MockLarkTransport()
  const dispatched: string[] = []
  let now = Date.now()
  const makeEngine = (s = store) => new BridgeEngine({ store: s, getSettings: () => settings, hasAppSecret: () => true, getTransport: () => transport,
    getConnectionSnapshot: () => transport.getStatus(), getDispatcher: () => ({ dispatch: async payload => { dispatched.push(payload.text); return { accepted: true, attempts: 1 } } }), now: () => now })
  const engine = makeEngine()
  await engine.initialize()
  await transport.start(msg => engine.acceptIncomingMessage(msg), undefined, action => engine.handleCardAction(action))
  const msg: LarkIncomingMessage = { messageId: 'incoming', chatId: 'chat', chatType: 'p2p', senderOpenId: 'owner', senderType: 'user',
    messageType: 'post', text: '分析两个文件', mentions: [], createTimeMs: now,
    rawContent: JSON.stringify({ content: [[{ tag: 'file', file_key: 'first', file_name: 'one.log' }, { tag: 'file', file_key: 'second', file_name: 'two.log' }]] }) }
  for (const key of ['first', 'second']) transport.resourceLookup.set(key, { data: 'x', contentLength: 2 * 1048576 })
  await transport.simulateIncoming(msg)
  const record = store.listRequests()[0]
  const action = (kind: string, formValue?: Record<string, unknown>): LarkCardAction => {
    const current = store.getRequest(record.requestId)!
    return { eventId: 'event', appId: 'app', operatorOpenId: 'owner', messageId: current.progressMessageId!, chatId: 'chat', tag: 'button',
      value: { requestId: record.requestId, revision: current.revision, nonce: current.nonce, action: kind }, formValue }
  }
  return { engine, store, backend, transport, settings, dispatched, record, action, msg, makeEngine,
    advance: (ms: number) => { now += ms }, cleanup: async () => { engine.dispose(); await rm(dir, { recursive: true, force: true }) } }
}

test('oversized pause rejects non Owner and stale buttons; async partial failure refreshes card, keeps ready items and inputs, retries and caches Drive files', async () => {
  const h = await harness()
  try {
    assert.equal(h.record.status, 'awaiting_input')
    assert.equal(h.dispatched.length, 0)
    h.advance(10000)
    assert.deepEqual(await h.engine.sweepTimeouts(), [])
    assert.equal((await h.engine.handleCardAction({ ...h.action('cancel'), operatorOpenId: 'intruder' })).response.toast?.type, 'error')
    assert.equal((await h.engine.handleCardAction({ ...h.action('cancel'), appId: 'other' })).response.toast?.type, 'error')
    assert.equal((await h.engine.handleCardAction(h.action('submit_links'))).response.toast?.type, 'warning')
    const invalid = await h.engine.handleCardAction(h.action('submit_links', { f_0: 'https://evil.com/file/abcdefgh', f_1: 'https://feishu.cn/file/ijklmnop' }))
    const waitingCard = JSON.stringify(invalid.response.card)
    assert.ok(waitingCard.includes('WAITING_INPUT'))
    assert.ok(!waitingCard.includes('Request:'))
    assert.ok(waitingCard.includes(`"requestId":"${h.record.requestId}"`), 'button callbacks still identify the request')
    assert.equal(h.store.getRequest(h.record.requestId)?.oversizedFiles?.[1].inputValue, 'https://feishu.cn/file/ijklmnop')
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    h.transport.resourceLookup.set('abcdefgh', async () => { await hold; return { body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(1048577)); c.close() } }) } })
    h.transport.resourceLookup.set('ijklmnop', new FeishuResourceError('private token', { httpStatus: 403 }))
    const submitted = h.action('submit_links', { f_0: 'https://feishu.cn/file/abcdefgh', f_1: 'https://feishu.cn/file/ijklmnop' })
    const accepted = await h.engine.handleCardAction(submitted)
    assert.equal(h.store.getRequest(h.record.requestId)?.status, 'resuming')
    const preparingCard = JSON.stringify(accepted.response.card)
    assert.ok(preparingCard.includes('Status: PREPARING'))
    assert.ok(!preparingCard.includes(h.record.requestId))
    assert.equal((await h.engine.handleCardAction(submitted)).response.toast?.type, 'error')
    release(); await accepted.completion
    const failed = h.store.getRequest(h.record.requestId)!
    assert.equal(failed.status, 'awaiting_input')
    assert.equal(failed.oversizedFiles?.[0].status, 'ready')
    assert.match(failed.oversizedFiles?.[1].error ?? '', /403/)
    assert.notEqual(failed.nonce, submitted.value.nonce)
    const card = JSON.stringify(h.transport.cardPatches.at(-1)?.card)
    assert.ok(card.includes('WAITING_INPUT') && card.includes('✅ 已就绪') && card.includes('color=') && card.includes('403'))
    assert.equal((await h.engine.handleCardAction(submitted)).response.toast?.type, 'error')
    h.transport.resourceLookup.set('qrstuvwx', 'second-file')
    const retry = await h.engine.handleCardAction(h.action('submit_links', { f_1: 'https://feishu.cn/file/qrstuvwx' }))
    await retry.completion
    assert.equal(h.store.getRequest(h.record.requestId)?.status, 'dispatched')
    assert.equal(h.dispatched.length, 1)
    assert.ok(h.dispatched[0].includes('one.log') && h.dispatched[0].includes('two.log'))
    const calls = h.transport.downloadResourceCalls.length
    const downloader = createRequestResourceDownloader({ transport: h.transport, config: normalizeFileDownloadConfig(h.settings), targetBot: 'Bot', conversationKey: h.record.conversationKey })!
    const lines = await downloader.resolveMessageAttachments(h.msg.messageId, h.msg.messageType, h.msg.rawContent)
    assert.ok(lines.every(line => line.includes('log')))
    assert.equal(h.transport.downloadResourceCalls.length, calls, 'Drive files larger than IM ceiling are reused from manifest')
  } finally { await h.cleanup() }
})

test('waiting state survives restart, resuming becomes retryable, and waiting deadline closes form', async () => {
  const h = await harness()
  let restored: BridgeEngine | undefined
  try {
    h.engine.dispose()
    await h.store.updateRequest(h.record.requestId, cur => ({ ...cur, status: 'resuming' }))
    const store = new BridgeStore(h.backend)
    restored = h.makeEngine(store)
    await restored.initialize()
    assert.equal(store.getRequest(h.record.requestId)?.status, 'awaiting_input')
    assert.equal(store.getRequest(h.record.requestId)?.resumeContext?.frozenPrompt.includes('分析两个文件'), true)
    h.advance(30 * 60 * 1000 + 1)
    assert.deepEqual(await restored.sweepTimeouts(), [h.record.requestId])
    assert.equal(store.getRequest(h.record.requestId)?.outcome, 'timeout')
    assert.ok(!JSON.stringify(h.transport.cardPatches.at(-1)?.card).includes('submit_links'))
  } finally { restored?.dispose(); await h.cleanup() }
})

test('cancel durably terminates waiting request, closes form and removes OnIt reaction', async () => {
  const h = await harness()
  try {
    const result = await h.engine.handleCardAction(h.action('cancel'))
    assert.equal(h.store.getRequest(h.record.requestId)?.outcome, 'failed')
    assert.ok(!JSON.stringify(result.response.card).includes('submit_links'))
    await result.completion
    assert.ok(h.transport.reactions.some(reaction => reaction.action === 'delete'))
    assert.equal(h.dispatched.length, 0)
  } finally { await h.cleanup() }
})

test('local shares are copied read only and reject symlinks, directories, out of whitelist and cloud size overflow', async () => {
  const h = await harness()
  try {
    const root = join(h.settings.fileDownloadDir, 'share')
    await mkdir(root)
    const path = join(root, 'valid.log')
    await writeFile(path, 'hello')
    await symlink(path, join(root, 'link.log'))
    h.settings.allowedLocalShareDirs = root
    const file: OversizedFile = { ...h.record.oversizedFiles![0], inputValue: path }
    const opts = { file, settings: h.settings, transport: h.transport, targetBot: 'Bot', conversationKey: h.record.conversationKey }
    const downloaded = await downloadSupplement(opts)
    assert.notEqual(downloaded.localPath, path)
    assert.equal((await stat(downloaded.localPath)).mode & 0o777, 0o444)
    for (const inputValue of [join(root, 'link.log'), root, '/etc/passwd']) await assert.rejects(downloadSupplement({ ...opts, file: { ...file, inputValue } }))
    h.settings.cloudFileMaxSizeMb = 1
    await writeFile(path, new Uint8Array(1048577))
    await assert.rejects(downloadSupplement(opts), /超过云文件上限/)
  } finally { await h.cleanup() }
})

test('realpath rechecks reject share aliases and nested directory aliases into sensitive directories', async () => {
  const h = await harness()
  try {
    const root = h.settings.fileDownloadDir
    const sensitive = join(root, '.orca')
    const share = join(root, 'share')
    const alias = join(root, 'public-alias')
    await mkdir(sensitive)
    await mkdir(share)
    await writeFile(join(sensitive, 'credentials'), 'must not be copied')
    await symlink(sensitive, alias)
    await symlink(sensitive, join(share, 'nested-alias'))
    await symlink('/etc', join(root, 'etc-alias'))
    for (const [allowed, inputValue] of [[alias, join(alias, 'credentials')],
      [share, join(share, 'nested-alias', 'credentials')], [join(root, 'etc-alias'), join(root, 'etc-alias', 'passwd')]]) {
      assert.equal(validateAllowedLocalShareDirs(allowed).ok, true, 'lexical alias appears to be a valid share')
      h.settings.allowedLocalShareDirs = allowed
      const file = { ...h.record.oversizedFiles![0], inputValue }
      await assert.rejects(downloadSupplement({ file, settings: h.settings, transport: h.transport, targetBot: 'Bot', conversationKey: h.record.conversationKey }))
    }
  } finally { await h.cleanup() }
})

test('direct websocket ACK contains only Base64 response and does not await asynchronous completion', async () => {
  const transport = new FeishuDirectTransport({ appId: 'app', appSecret: 'secret', domain: 'https://open.feishu.cn' })
  const host = transport as unknown as { onCardAction: (action: unknown) => Promise<unknown>; handleWsMessage(ws: unknown, data: unknown): Promise<void> }
  host.onCardAction = async () => ({ response: { toast: { type: 'info', content: 'accepted' } }, completion: new Promise(() => undefined) })
  const sent: Uint8Array[] = []
  const ws = { readyState: WebSocket.OPEN, send: (data: Uint8Array) => sent.push(data) }
  const payload = new TextEncoder().encode(JSON.stringify({ header: { event_type: 'card.action.trigger', app_id: 'app' }, event: {} }))
  for (const frameType of ['event', 'card']) {
    await host.handleWsMessage(ws, marshalPbbp2Frame({ seqId: 1n, logId: 1n, service: 1, method: FRAME_METHOD_DATA, payloadEncoding: 'utf-8', payloadType: 'json', logIdNew: '', headers: [{ key: 'type', value: frameType }], payload }))
    const ack = JSON.parse(new TextDecoder().decode(unmarshalPbbp2Frame(sent.at(-1)!)!.payload))
    assert.equal(ack.code, 200)
    assert.deepEqual(JSON.parse(Buffer.from(ack.data, 'base64').toString()), { toast: { type: 'info', content: 'accepted' } })
  }
  host.onCardAction = async () => { throw new Error('storage failed') }
  await host.handleWsMessage(ws, marshalPbbp2Frame({ seqId: 1n, logId: 1n, service: 1, method: FRAME_METHOD_DATA, payloadEncoding: 'utf-8', payloadType: 'json', logIdNew: '', headers: [{ key: 'type', value: 'event' }], payload }))
  assert.equal(JSON.parse(new TextDecoder().decode(unmarshalPbbp2Frame(sent.at(-1)!)!.payload)).code, 500)
  host.onCardAction = async () => new Promise(() => undefined)
  const started = Date.now()
  await host.handleWsMessage(ws, marshalPbbp2Frame({ seqId: 1n, logId: 1n, service: 1, method: FRAME_METHOD_DATA,
    payloadEncoding: 'utf-8', payloadType: 'json', logIdNew: '', headers: [{ key: 'type', value: 'event' }], payload }))
  assert.ok(Date.now() - started < 3000, 'stalled durable acceptance receives a non-success ACK within three seconds')
  assert.equal(JSON.parse(new TextDecoder().decode(unmarshalPbbp2Frame(sent.at(-1)!)!.payload)).code, 500)
})

test('Drive downloader requests only configured OpenAPI origin with redirects disabled and classifies permissions', async () => {
  const requests: { url: string; init?: RequestInit }[] = []
  const transport = new FeishuDirectTransport({ appId: 'app', appSecret: 'secret', domain: 'https://open.feishu.cn',
    fetchImpl: (async (url, init) => {
      requests.push({ url: String(url), init })
      if (String(url).includes('/auth/')) return Response.json({ code: 0, tenant_access_token: 'tenant', expire: 7200 })
      return new Response('data', { headers: { 'content-type': 'application/octet-stream' } })
    }) as typeof fetch })
  const stream = await transport.downloadDriveFile({ fileToken: parseDriveFileLink('https://tenant.feishu.cn/file/abcdefgh?secret=hidden') })
  await stream.body.cancel()
  assert.equal(requests[1].url, 'https://open.feishu.cn/open-apis/drive/v1/files/abcdefgh/download')
  assert.equal(requests[1].init?.redirect, 'error')
  assert.equal((requests[1].init?.headers as Record<string, string>).Authorization, 'Bearer tenant')
  await assert.rejects(transport.downloadDriveFile({ fileToken: '../secret' }))
  const unsafe = new FeishuDirectTransport({ appId: 'app', appSecret: 'secret', domain: 'https://evil.example', fetchImpl: (() => { throw new Error('must not fetch') }) as typeof fetch })
  await assert.rejects(unsafe.downloadDriveFile({ fileToken: 'abcdefgh' }), /无效 OpenAPI origin/)
})

test('Node SDK card event normalizes identity and returns response without serializing completion', async () => {
  let handlers: Record<string, (data: unknown) => unknown> = {}
  class Client { async request() { return { code: 0, bot: {} } } }
  class WSClient { async start() {} }
  class EventDispatcher { register(value: typeof handlers) { handlers = value; return this } }
  const transport = new FeishuNodeSdkTransport({ Client, WSClient, EventDispatcher }, { appId: 'app', appSecret: 'secret', domain: 'https://open.feishu.cn' })
  let seen: LarkCardAction | undefined
  await transport.start(() => undefined, undefined, async action => {
    seen = action
    return { response: { toast: { type: 'success', content: 'accepted' } }, completion: new Promise(() => undefined) }
  })
  const result = await handlers['card.action.trigger']({ app_id: 'app', event_id: 'id', operator: { open_id: 'owner' },
    context: { open_message_id: 'card', open_chat_id: 'chat' }, action: { tag: 'button', value: { action: 'submit_links' }, form_value: { f_0: 'link' } } })
  assert.deepEqual(result, { toast: { type: 'success', content: 'accepted' } })
  assert.equal(seen?.appId, 'app')
  assert.equal(seen?.messageId, 'card')
  assert.equal(seen?.formValue?.f_0, 'link')
  await transport.stop()
})

test('Node SDK rejects stalled durable card acceptance within three seconds for a non-success ACK', async () => {
  let handlers: Record<string, (data: unknown) => unknown> = {}
  class Client { async request() { return { code: 0, bot: {} } } }
  class WSClient { async start() {} }
  class EventDispatcher { register(value: typeof handlers) { handlers = value; return this } }
  const transport = new FeishuNodeSdkTransport({ Client, WSClient, EventDispatcher }, { appId: 'app', appSecret: 'secret', domain: 'https://open.feishu.cn' })
  try {
    await transport.start(() => undefined, undefined, async () => new Promise(() => undefined))
    const started = Date.now()
    await assert.rejects(Promise.resolve(handlers['card.action.trigger']({ action: {}, context: {} })), /Card acceptance timeout/)
    const elapsed = Date.now() - started
    assert.ok(elapsed >= 2700 && elapsed < 3000, `SDK acceptance elapsed ${elapsed} ms`)
  } finally { await transport.stop() }
})

test('Feishu IM server code=234037 (size limit exceeded) triggers awaiting_input pause card', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oversized-234037-'))
  const data = new Map<string, JsonValue>()
  const store = new BridgeStore({ get: async (k) => data.get(k) ?? null, set: async (k, v) => { data.set(k, v) }, delete: async (k) => { data.delete(k) } })
  await store.saveOwnerState({ ownerOpenId: 'owner' })
  const settings = parseSettings({ appId: 'app', targetBot: 'Bot', dispatchMode: 'webhook', webhookUrl: 'https://orca.local/hook', fileDownloadDir: dir, fileMaxSizeMb: 100 })
  const transport = new MockLarkTransport()
  transport.resourceLookup.set(
    'fk_166mb',
    new FeishuResourceError('Feishu resource GET failed (HTTP 400, code=234037): Downloaded file size exceeds limit.', { httpStatus: 400, feishuCode: 234037 })
  )
  const dispatched: string[] = []
  const engine = new BridgeEngine({ store, getSettings: () => settings, hasAppSecret: () => true, getTransport: () => transport,
    getConnectionSnapshot: () => transport.getStatus(), getDispatcher: () => ({ dispatch: async (p) => { dispatched.push(p.text); return { accepted: true, attempts: 1 } } }) })
  try {
    await engine.initialize()
    await transport.start((m) => engine.acceptIncomingMessage(m), undefined, (a) => engine.handleCardAction(a))
    await transport.simulateIncoming({
      messageId: 'om_234037', chatId: 'chat', chatType: 'p2p', senderOpenId: 'owner', senderType: 'user',
      messageType: 'file', text: '分析大文件', mentions: [], createTimeMs: Date.now(),
      rawContent: JSON.stringify({ file_key: 'fk_166mb', file_name: 'huge_166mb.log' })
    })
    const req = store.listRequests()[0]
    assert.equal(req.status, 'awaiting_input')
    assert.equal(req.oversizedFiles?.[0]?.fileName, 'huge_166mb.log')
    assert.equal(dispatched.length, 0)
  } finally {
    engine.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
