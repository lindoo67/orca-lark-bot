import { chmod, lstat, mkdtemp, readFile, readdir, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { AttachmentManifest, validAttachmentFileName, withSessionIO } from './lark/attachment-manifest'
import { buildSessionDirName, cleanupExpiredDownloads, createRequestResourceDownloader, FeishuResourceError, normalizeFileDownloadConfig } from './lark/file-download'
import { MockLarkTransport } from './mock-transport'

test('manifest validates basenames, atomically serializes updates, hashes scope and refuses collisions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manifest-'))
  try {
    for (const name of ['../a', 'a/b', 'a\\b', '..', '.part', 'a.part', '.orca-lark']) assert.equal(validAttachmentFileName(name), false)
    const manifest = new AttachmentManifest(dir, 'bot/raw', 'session/raw')
    await Promise.all(Array.from({ length: 12 }, (_, i) => withSessionIO(dir, () => manifest.put({
      messageId: `m${i}`, resourceType: 'file', fileKey: 'f', status: 'cached', fileName: 'a.txt',
      sizeBytes: 3, downloadedAtMs: 1, lastHitAtMs: 1
    }))))
    const path = join(dir, '.orca-lark', 'manifest.json')
    const raw = await readFile(path, 'utf8')
    assert.equal(Object.keys(JSON.parse(raw).entries).length, 12)
    assert.equal(raw.includes('bot/raw'), false)
    assert.equal((await lstat(path)).mode & 0o777, 0o600)
    let rejected = false
    try { await new AttachmentManifest(dir, 'different', 'session/raw').markMessageRecalled('m0') } catch { rejected = true }
    assert.equal(rejected, true)
    assert.equal(await readFile(path, 'utf8'), raw)
    assert.deepEqual(await readdir(join(dir, '.orca-lark')), ['manifest.json'])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('manifest reuse spans requests and aliases, preserves quota and reports cached completion only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manifest-'))
  try {
    const transport = new MockLarkTransport()
    let calls = 0
    transport.downloadMessageResource = async () => { calls++; return { body: new Response('abc').body! } }
    const config = { ...normalizeFileDownloadConfig({}), downloadDir: dir, retentionDays: 0 }
    const make = (conversationKey = 'msg:first', aliasConversationKeys?: string[], onProgress?: (e: import('./lark/file-download').DownloadProgressEvent) => void) =>
      createRequestResourceDownloader({ transport, config, targetBot: 'bot', conversationKey, aliasConversationKeys, onProgress })!
    const content = JSON.stringify({ file_key: 'f', file_name: 'a.txt' })
    const first = await make().resolveMessageAttachments('m', 'file', content)
    const events: import('./lark/file-download').DownloadProgressEvent[] = []
    const followup = make('thread:first', ['msg:first'], event => { events.push(event) })
    for (let i = 0; i < 10; i++) await followup.resolveMessageAttachments(`other${i}`, 'file', content)
    const hit = await followup.resolveMessageAttachments('m', 'file', content)
    assert.ok(hit[0].includes('(本地缓存复用)'))
    assert.ok(hit[0].includes(first[0].split('本地只读路径: ')[1].split(' |')[0]))
    assert.equal(calls, 11)
    assert.ok((await followup.resolveMessageAttachments('miss11', 'file', content))[0].includes('上限'))
    assert.equal(calls, 11)
    assert.equal(events.at(-2)?.cached, true)
    assert.equal(events.filter(e => e.cached).length, 1)
    assert.equal(events.filter(e => e.cached && e.phase !== 'complete').length, 0)
    await make().markMessageRecalled!('m')
    assert.ok((await make().resolveMessageAttachments('m', 'file', content))[0].includes('已撤回'))
    assert.equal(calls, 11)
    await make('other-session').resolveMessageAttachments('m', 'file', content)
    assert.equal(calls, 12)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('download recalls propagate to every alias and prevent reverse reuse of previously cached resources', async () => {
  for (const error of [new FeishuResourceError('missing', { httpStatus: 404 }),
    new FeishuResourceError('recalled', { feishuCode: 230011 }), new FeishuResourceError('withdrawn', { feishuCode: 234002 })]) {
    const dir = await mkdtemp(join(tmpdir(), 'manifest-recall-'))
    try {
      const transport = new MockLarkTransport()
      let calls = 0
      transport.downloadMessageResource = async params => {
        calls++
        if (params.fileKey === 'missing-resource') throw error
        return { body: new Response('cached content').body! }
      }
      const config = { ...normalizeFileDownloadConfig({}), downloadDir: dir, retentionDays: 0 }
      const make = (conversationKey: string, aliasConversationKeys: string[] = []) =>
        createRequestResourceDownloader({ transport, config, targetBot: 'bot', conversationKey, aliasConversationKeys })!
      const cachedContent = '{"file_key":"cached-resource","file_name":"a.txt"}'
      const aliasKeys = ['msg:first', 'owner-dm:first']
      for (const key of aliasKeys) await make(key).resolveMessageAttachments('m', 'file', cachedContent)
      assert.equal(calls, 2)
      const failed = await make('thread:first', aliasKeys).resolveMessageAttachments('m', 'file', '{"file_key":"missing-resource"}')
      assert.ok(failed[0].includes('消息已撤回'))
      assert.equal(calls, 3)
      for (const key of ['thread:first', ...aliasKeys]) {
        const result = await make(key, key === 'thread:first' ? aliasKeys : ['thread:first']).resolveMessageAttachments('m', 'file', cachedContent)
        assert.ok(result[0].includes('消息已撤回'), `${key} must refuse its own cached entry before probing aliases`)
        assert.equal(result[0].includes('本地缓存复用'), false)
        assert.equal(calls, 3)
      }
    } finally { await rm(dir, { recursive: true, force: true }) }
  }
})

test('missing, truncated, symlink and unreadable files invalidate cache without altering replacements', async () => {
  for (const mode of ['missing', 'size', 'symlink', 'unreadable']) {
    const dir = await mkdtemp(join(tmpdir(), 'manifest-'))
    try {
      const transport = new MockLarkTransport()
      let calls = 0
      transport.downloadMessageResource = async () => { calls++; return { body: new Response('abc').body! } }
      const make = () => createRequestResourceDownloader({ transport, config: { ...normalizeFileDownloadConfig({}), downloadDir: dir, retentionDays: 0 }, targetBot: 'bot', conversationKey: 'session' })!
      const content = '{"file_key":"f","file_name":"a.txt"}'
      await make().resolveMessageAttachments('m', 'file', content)
      const path = join(dir, 'bot', buildSessionDirName('session'), 'a.txt')
      if (mode === 'unreadable') await chmod(path, 0)
      else {
        await unlink(path)
        if (mode === 'size') await writeFile(path, '')
        if (mode === 'symlink') await symlink('/etc/hosts', path)
      }
      assert.ok((await make().resolveMessageAttachments('m', 'file', content))[0].startsWith('[附件已下载]'))
      assert.equal(calls, 2)
      if (mode === 'symlink') assert.equal((await lstat(path)).isSymbolicLink(), true)
      if (mode === 'unreadable') assert.equal((await lstat(path)).mode & 0o777, 0)
    } finally { await rm(dir, { recursive: true, force: true }) }
  }
})

test('archive is anonymous and deduplicated; cleanup excludes metadata and recycles empty sessions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manifest-'))
  try {
    const transport = new MockLarkTransport()
    transport.downloadMessageResource = async () => ({ body: new Response('abc').body! })
    const downloader = createRequestResourceDownloader({ transport, targetBot: 'bot', conversationKey: 'session', nowMs: 1,
      config: { ...normalizeFileDownloadConfig({}), downloadDir: dir, retentionDays: 1 } })!
    await downloader.resolveMessageAttachments('m', 'file', '{"file_key":"f","file_name":"a.txt"}')
    const session = join(dir, 'bot', buildSessionDirName('session'))
    const record = { messageId: 'm', createTimeMs: 1, senderLabel: 'Owner', msgType: 'text', text: 'hello ou_secret oc_secret cli_secret', attachments: [], deleted: false, recordedAtMs: 1 }
    await downloader.observeMessage!(record)
    await downloader.observeMessage!({ ...record, recordedAtMs: 2 })
    const archive = await readFile(join(session, '.orca-lark', 'thread-archive.jsonl'), 'utf8')
    assert.equal(archive.trim().split('\n').length, 1)
    assert.equal(/ou_secret|oc_secret|cli_secret|open_id|chat_id/.test(archive), false)
    await utimes(join(session, 'a.txt'), new Date(1), new Date(1))
    assert.equal(await cleanupExpiredDownloads({ downloadDir: dir, retentionDays: 1, nowMs: 172800001 }), 1)
    assert.deepEqual(await readdir(dir), [])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('concurrent requests reuse one published file, scope collisions fail closed and different Bots stay isolated', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manifest-'))
  try {
    const transport = new MockLarkTransport()
    let calls = 0
    transport.downloadMessageResource = async () => { calls++; return { body: new Response('abc').body! } }
    const make = (targetBot: string, conversationKey: string) => createRequestResourceDownloader({ transport, targetBot, conversationKey,
      config: { ...normalizeFileDownloadConfig({}), downloadDir: dir, retentionDays: 0 } })!
    const content = '{"file_key":"f","file_name":"a.txt"}'
    await Promise.all([make('bot', 'session/a').resolveMessageAttachments('m', 'file', content), make('bot', 'session/a').resolveMessageAttachments('m', 'file', content)])
    assert.equal(calls, 1)
    const session = join(dir, 'bot', buildSessionDirName('session/a'))
    assert.equal((await readdir(session)).includes('a-2.txt'), false)
    const manifestPath = join(session, '.orca-lark', 'manifest.json')
    const original = await readFile(manifestPath, 'utf8')
    const collision = await make('bot', 'session\\a').resolveMessageAttachments('m', 'file', content)
    assert.equal(collision[0].includes('缓存复用'), false)
    assert.equal(calls, 2)
    assert.equal(await readFile(manifestPath, 'utf8'), original)
    await make('other-bot', 'session/a').resolveMessageAttachments('m', 'file', content)
    assert.equal(calls, 3)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('expiration and maxBytes remove entries; metadata symlinks fail closed and archive failures are best effort', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manifest-'))
  const outside = await mkdtemp(join(tmpdir(), 'manifest-outside-'))
  try {
    const manifest = new AttachmentManifest(dir, 'bot', 'session')
    await writeFile(join(dir, 'a.txt'), 'abc')
    const entry = { messageId: 'm', resourceType: 'file', fileKey: 'f', status: 'cached' as const,
      fileName: 'a.txt', sizeBytes: 3, downloadedAtMs: 1, lastHitAtMs: 1, expiresAtMs: 100 }
    await manifest.put(entry)
    assert.equal(await manifest.lookup('m', 'file', 'f', 100), undefined)
    await manifest.put(entry)
    assert.equal(await manifest.lookup('m', 'file', 'f', 1, 2), undefined)
    assert.equal(await readFile(join(dir, 'a.txt'), 'utf8'), 'abc')
    const archive = join(dir, '.orca-lark', 'thread-archive.jsonl')
    await writeFile(join(outside, 'user-file'), 'keep')
    await symlink(join(outside, 'user-file'), archive)
    const logs: string[] = []
    await new AttachmentManifest(dir, 'bot', 'session', message => { logs.push(message) }).appendArchive({ messageId: 'm', createTimeMs: 1,
      senderLabel: 'Owner', msgType: 'text', text: 'hello', attachments: [], deleted: false, recordedAtMs: 1 })
    assert.equal(logs.length, 1)
    assert.equal(await readFile(join(outside, 'user-file'), 'utf8'), 'keep')
    await unlink(archive)
    await unlink(join(dir, '.orca-lark', 'manifest.json'))
    await symlink(join(outside, 'user-file'), join(dir, '.orca-lark', 'manifest.json'))
    let blocked = false
    try { await manifest.lookup('m', 'file', 'f', 1) } catch { blocked = true }
    assert.equal(blocked, true)
  } finally { await rm(dir, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }) }
})
