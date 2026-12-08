import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, rename, rmdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { assertContainedInDir, ensureSafeChildDir } from './file-download'

// Orca's portable Node declarations expose a smaller subset than the host runtime.
const flags = constants as typeof constants & Record<'O_RDONLY' | 'O_NOFOLLOW' | 'O_APPEND' | 'O_CREAT' | 'O_WRONLY', number>
interface HostHandle {
  readFile(encoding: 'utf8'): Promise<string>
  writeFile(text: string): Promise<void>
  stat(): Promise<{ isFile(): boolean; size: number; ino: number; dev: number }>
  close(): Promise<void>
}
const openHost = async (path: string, mode: number | string, permissions?: number): Promise<HostHandle> =>
  await open(path, mode, permissions) as unknown as HostHandle

export interface AttachmentEntry {
  source?: 'im' | 'drive' | 'local_share'
  driveFileToken?: string
  messageId: string
  resourceType: string
  fileKey: string
  status: 'cached' | 'recalled'
  fileName: string
  sizeBytes: number
  downloadedAtMs: number
  expiresAtMs?: number
  lastHitAtMs: number
  recalledAtMs?: number
}
export interface ArchiveRecord {
  messageId: string
  createTimeMs: number
  senderLabel: string
  msgType: string
  text: string
  attachments: { resourceType: string; fileKey: string }[]
  deleted: boolean
  recordedAtMs: number
}
interface ManifestData {
  schemaVersion: 1
  scope: { botIdentityHash: string; conversationIdentityHash: string }
  entries: Record<string, AttachmentEntry>
  recalledMessages?: Record<string, number>
}
const locks = new Map<string, Promise<unknown>>()
/** Always acquire SessionIO before the file publisher lock, never in reverse order. */
export async function withSessionIO<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(dir) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(fn)
  locks.set(dir, current)
  try { return await current } finally { if (locks.get(dir) === current) locks.delete(dir) }
}
export function validAttachmentFileName(name: unknown): name is string {
  return typeof name === 'string' && name.length > 0 && name !== '.' &&
    !/[/\\\u0000-\u001f]/.test(name) && !name.includes('..') &&
    !name.toLowerCase().endsWith('.part') && name !== '.orca-lark'
}
const digest = (value: string): string => createHash('sha256').update(value).digest('hex')
const keyOf = (entry: Pick<AttachmentEntry, 'messageId' | 'resourceType' | 'fileKey'>): string =>
  `${entry.messageId}:${entry.resourceType}:${entry.fileKey}`
async function readSafe(path: string): Promise<string | undefined> {
  const stat = await lstat(path).catch((err: { code?: string }) => {
    if (err.code === 'ENOENT') return undefined
    throw err
  })
  if (!stat) return undefined
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe metadata file')
  const handle = await openHost(path, flags.O_RDONLY | flags.O_NOFOLLOW)
  try { return await handle.readFile('utf8') } finally { await handle.close() }
}
async function atomicWrite(path: string, text: string): Promise<void> {
  await readSafe(path)
  const tmp = `${path}.${randomBytes(8).toString('hex')}.tmp`
  const handle = await openHost(tmp, 'wx', 0o600)
  try {
    await handle.writeFile(text)
    await handle.close()
    await rename(tmp, path)
  } finally { await handle.close().catch(() => undefined); await unlink(tmp).catch(() => undefined) }
}

/** Methods run inside the caller's SessionIO transaction. Scope mismatch is never overwritten. */
export class AttachmentManifest {
  private readonly scope
  constructor(readonly realSessionDir: string, targetBot = '', conversationKey = '',
    private readonly log?: (message: string) => void) {
    this.scope = { botIdentityHash: digest(targetBot), conversationIdentityHash: digest(conversationKey) }
  }
  private async paths(): Promise<{ manifest: string; archive: string }> {
    const stat = await lstat(this.realSessionDir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe session directory')
    const dir = await ensureSafeChildDir(this.realSessionDir, '.orca-lark')
    return { manifest: join(dir, 'manifest.json'), archive: join(dir, 'thread-archive.jsonl') }
  }
  private async load(): Promise<ManifestData> {
    const { manifest } = await this.paths()
    const raw = await readSafe(manifest)
    if (!raw) return { schemaVersion: 1, scope: this.scope, entries: {} }
    const data = JSON.parse(raw) as ManifestData
    if (data.schemaVersion !== 1 || data.scope?.botIdentityHash !== this.scope.botIdentityHash ||
      data.scope?.conversationIdentityHash !== this.scope.conversationIdentityHash ||
      !data.entries || typeof data.entries !== 'object' || Array.isArray(data.entries)) throw new Error('Attachment manifest scope mismatch or invalid schema')
    return data
  }
  private async save(data: ManifestData): Promise<void> {
    await atomicWrite((await this.paths()).manifest, JSON.stringify(data))
  }
  async lookup(messageId: string, resourceType: string, fileKey: string, nowMs: number, maxBytes?: number): Promise<AttachmentEntry | undefined> {
    const data = await this.load()
    const key = keyOf({ messageId, resourceType, fileKey })
    const entry = data.entries[key]
    if (data.recalledMessages?.[messageId] !== undefined) return { messageId, resourceType, fileKey,
      status: 'recalled', fileName: '', sizeBytes: 0, downloadedAtMs: 0, lastHitAtMs: 0, recalledAtMs: data.recalledMessages[messageId] }
    if (!entry) return undefined
    if (entry.status === 'recalled') return entry
    try {
      if (entry.messageId !== messageId || entry.resourceType !== resourceType || entry.fileKey !== fileKey ||
        entry.status !== 'cached' || !validAttachmentFileName(entry.fileName) ||
        !Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes < 0 ||
        (entry.expiresAtMs !== undefined && entry.expiresAtMs <= nowMs) ||
        (entry.source !== 'drive' && entry.source !== 'local_share' && maxBytes !== undefined && entry.sizeBytes > maxBytes)) throw new Error('Invalid attachment')
      const path = join(this.realSessionDir, entry.fileName)
      assertContainedInDir(this.realSessionDir, path)
      const stat = await lstat(path)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== entry.sizeBytes || !(stat.mode & 0o444)) throw new Error('Attachment changed')
      const handle = await openHost(path, flags.O_RDONLY | flags.O_NOFOLLOW)
      try {
        const opened = await handle.stat()
        const identity = stat as typeof stat & { ino: number; dev: number }
        if (!opened.isFile() || opened.size !== entry.sizeBytes || opened.ino !== identity.ino || opened.dev !== identity.dev) throw new Error('Attachment changed')
      } finally { await handle.close() }
    } catch {
      delete data.entries[key]
      await this.save(data)
      return undefined
    }
    entry.lastHitAtMs = nowMs
    await this.save(data)
    return entry
  }
  async put(entry: AttachmentEntry): Promise<void> {
    if (!validAttachmentFileName(entry.fileName)) throw new Error('Invalid attachment filename')
    const data = await this.load()
    // A recall observed concurrently with downloading must never be undone.
    if (data.entries[keyOf(entry)]?.status !== 'recalled') data.entries[keyOf(entry)] = entry
    await this.save(data)
  }
  async markMessageRecalled(messageId: string, nowMs = Date.now()): Promise<void> {
    const data = await this.load()
    data.recalledMessages ??= {}
    data.recalledMessages[messageId] = nowMs
    for (const entry of Object.values(data.entries)) {
      if (entry.messageId === messageId) { entry.status = 'recalled'; entry.recalledAtMs = nowMs }
    }
    await this.save(data)
    await this.appendArchive({ messageId, createTimeMs: 0, senderLabel: 'Bot', msgType: 'recall',
      text: '', attachments: [], deleted: true, recordedAtMs: nowMs })
  }
  async appendArchive(record: ArchiveRecord): Promise<void> {
    try {
      await this.save(await this.load()) // Persist scope even for an archive-only session.
      const { archive } = await this.paths()
      const previous = await readSafe(archive) ?? ''
      const safe: ArchiveRecord = {
        messageId: record.messageId, createTimeMs: record.createTimeMs,
        senderLabel: /^(Owner|Bot|User \d+)$/.test(record.senderLabel) ? record.senderLabel : 'User 0',
        msgType: record.msgType, text: record.text.replace(/\b(?:ou_|oc_|cli_)[A-Za-z0-9_-]+\b/g, '[redacted]'),
        attachments: record.attachments.map(({ resourceType, fileKey }) => ({ resourceType, fileKey })),
        deleted: record.deleted, recordedAtMs: record.recordedAtMs
      }
      const fingerprint = (r: ArchiveRecord): string => JSON.stringify({ ...r, recordedAtMs: 0 })
      if (previous.split('\n').some(line => { try { return fingerprint(JSON.parse(line)) === fingerprint(safe) } catch { return false } })) return
      const handle = await openHost(archive, flags.O_APPEND | flags.O_CREAT | flags.O_WRONLY | flags.O_NOFOLLOW, 0o600)
      try { await handle.writeFile(`${JSON.stringify(safe)}\n`) } finally { await handle.close() }
    } catch { this.log?.('thread archive write failed') }
  }
}

/** Caller holds SessionIO; metadata never counts as a removed attachment. */
export async function cleanupSessionMetadata(dir: string, nowMs: number, maxAgeMs: number): Promise<void> {
  const meta = join(dir, '.orca-lark')
  const st = await lstat(meta).catch(() => undefined)
  if (!st?.isDirectory() || st.isSymbolicLink()) return
  const dataNames = (await readdir(dir)).filter(name => name !== '.orca-lark')
  const manifestPath = join(meta, 'manifest.json')
  const raw = await readSafe(manifestPath)
  if (raw) {
    const data = JSON.parse(raw) as ManifestData
    if (data.schemaVersion !== 1 || !data.entries) return
    for (const [key, entry] of Object.entries(data.entries)) {
      const stat = validAttachmentFileName(entry.fileName) ? await lstat(join(dir, entry.fileName)).catch(() => undefined) : undefined
      if ((entry.expiresAtMs ?? entry.downloadedAtMs + maxAgeMs) <= nowMs || !stat?.isFile() || stat.isSymbolicLink() || stat.size !== entry.sizeBytes) delete data.entries[key]
    }
    for (const [messageId, recalledAtMs] of Object.entries(data.recalledMessages ?? {})) {
      if (recalledAtMs + maxAgeMs <= nowMs) delete data.recalledMessages![messageId]
    }
    await atomicWrite(manifestPath, JSON.stringify(data))
  }
  const archivePath = join(meta, 'thread-archive.jsonl')
  const archive = await readSafe(archivePath)
  if (archive !== undefined) {
    const lines = archive.split('\n').filter(line => { try { return JSON.parse(line).recordedAtMs > nowMs - maxAgeMs } catch { return false } })
    await atomicWrite(archivePath, lines.length ? `${lines.join('\n')}\n` : '')
  }
  if (dataNames.length === 0) {
    for (const name of await readdir(meta)) {
      if (!['manifest.json', 'thread-archive.jsonl'].includes(name)) continue
      const path = join(meta, name)
      const stat = await lstat(path)
      if (stat.isFile() && !stat.isSymbolicLink()) await unlink(path)
    }
    await rmdir(meta).catch(() => undefined)
  }
}
