// Zero-dependency Feishu IM attachment downloader (`im:resource`) with strict filename
// sanitization, directory containment, read-only persistence, byte-ceiling streaming,
// optional retention cleanup, and graceful Chinese degradation notes.

import { randomBytes } from 'node:crypto'
import {
  access,
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  unlink,
  type FileHandle
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  DEFAULT_FILE_MAX_SIZE_MB,
  DEFAULT_FILE_RETENTION_DAYS,
  MAX_FILE_MAX_SIZE_MB,
  MAX_FILE_RETENTION_DAYS,
  MIN_FILE_MAX_SIZE_MB,
  MIN_FILE_RETENTION_DAYS,
  validateFileDownloadDir
} from '../types'
import {
  FEISHU_RESOURCE_TIMEOUT_MS,
  type LarkResourceDownloadParams,
  type LarkResourceStream,
  type LarkResourceType,
  type LarkTransport
} from './types'

export const FILE_NAME_PREFIX = 'lark-'
const TMP_NAME_PREFIX = 'lark-tmp-'
export const PART_SUFFIX = '.part'
export const MAX_FILES_PER_REQUEST = 10
export const FILE_DOWNLOAD_TIMEOUT_MS = 15_000
/** Overall context + attachment budget when file downloading is enabled. */
export const FILE_CONTEXT_TIMEOUT_MS = 20_000
const STALE_PART_MAX_AGE_MS = 60 * 60 * 1000
const CLEANUP_THROTTLE_MS = 60 * 60 * 1000
const MAX_SAFE_NAME_UTF8_BYTES = 140
const DAY_MS = 24 * 60 * 60 * 1000

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export class FeishuResourceError extends Error {
  readonly httpStatus?: number
  readonly feishuCode?: number

  constructor(message: string, opts?: { httpStatus?: number; feishuCode?: number }) {
    super(message)
    this.name = 'FeishuResourceError'
    this.httpStatus = opts?.httpStatus
    this.feishuCode = opts?.feishuCode
  }
}

export class ResourceTooLargeError extends Error {
  readonly maxBytes: number
  readonly actualBytes?: number

  constructor(maxBytes: number, actualBytes?: number) {
    super(
      actualBytes !== undefined
        ? `Resource size ${actualBytes} exceeds limit ${maxBytes}`
        : `Resource stream exceeded limit ${maxBytes}`
    )
    this.name = 'ResourceTooLargeError'
    this.maxBytes = maxBytes
    this.actualBytes = actualBytes
  }
}

export interface ExtractedMessageResource {
  type: LarkResourceType
  fileKey: string
  rawFileName?: string
  kindLabel: '文件' | '视频' | '语音' | '图片'
}

export type ResourceDownloadOutcome =
  | {
      ok: true
      localPath: string
      fileName: string
      sizeBytes: number
      kindLabel: ExtractedMessageResource['kindLabel']
    }
  | {
      ok: false
      fileName?: string
      reason: string
      kindLabel: ExtractedMessageResource['kindLabel']
    }

export interface FileDownloadConfig {
  enabled: boolean
  downloadDir: string
  maxSizeMb: number
  retentionDays: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function cleanResourceKey(raw: unknown): string {
  const key = str(raw).trim()
  if (!key || key.length > 256 || /[\u0000-\u001f\u007f\s/\\?#]/.test(key)) return ''
  return key
}

/**
 * Extracts all downloadable binary resources (`file`, `media`, `audio`, `image`, and embedded
 * `file`/`media`/`img` nodes inside `post` rich-text messages) from a Feishu message payload.
 */
export function extractMessageResources(
  messageType: string,
  rawContent: string
): ExtractedMessageResource[] {
  let parsed: Record<string, unknown>
  try {
    const value = JSON.parse(rawContent) as unknown
    if (!isRecord(value)) return []
    parsed = value
  } catch {
    return []
  }

  switch (messageType) {
    case 'file': {
      const fileKey = cleanResourceKey(parsed.file_key)
      if (!fileKey) return []
      return [
        {
          type: 'file',
          fileKey,
          rawFileName: str(parsed.file_name).trim() || undefined,
          kindLabel: '文件'
        }
      ]
    }
    case 'media': {
      const fileKey = cleanResourceKey(parsed.file_key)
      if (!fileKey) return []
      return [
        {
          type: 'file',
          fileKey,
          rawFileName: str(parsed.file_name).trim() || undefined,
          kindLabel: '视频'
        }
      ]
    }
    case 'audio': {
      const fileKey = cleanResourceKey(parsed.file_key)
      if (!fileKey) return []
      return [
        {
          type: 'file',
          fileKey,
          rawFileName: str(parsed.file_name).trim() || undefined,
          kindLabel: '语音'
        }
      ]
    }
    case 'image': {
      const imageKey = cleanResourceKey(parsed.image_key)
      if (!imageKey) return []
      return [{ type: 'image', fileKey: imageKey, kindLabel: '图片' }]
    }
    case 'post': {
      let post = parsed
      if (!Array.isArray(post.content)) {
        const localized = Object.values(parsed).find((v) => isRecord(v) && Array.isArray(v.content))
        if (isRecord(localized)) post = localized
      }
      const out: ExtractedMessageResource[] = []
      for (const line of Array.isArray(post.content) ? post.content : []) {
        if (!Array.isArray(line)) continue
        for (const node of line) {
          if (!isRecord(node)) continue
          if (node.tag === 'file') {
            const fileKey = cleanResourceKey(node.file_key)
            if (fileKey) {
              out.push({
                type: 'file',
                fileKey,
                rawFileName: str(node.file_name).trim() || undefined,
                kindLabel: '文件'
              })
            }
          } else if (node.tag === 'media') {
            const fileKey = cleanResourceKey(node.file_key)
            if (fileKey) {
              out.push({
                type: 'file',
                fileKey,
                rawFileName: str(node.file_name).trim() || undefined,
                kindLabel: '视频'
              })
            }
          } else if (node.tag === 'img') {
            const imageKey = cleanResourceKey(node.image_key)
            if (imageKey) {
              out.push({ type: 'image', fileKey: imageKey, kindLabel: '图片' })
            }
          }
        }
      }
      return out
    }
    default:
      return []
  }
}

export function defaultFileDownloadDir(homeDir: string = homedir()): string {
  return join(homeDir, '.orca-lark-bot-bridge', 'downloads')
}

/**
 * Resolves the configured download directory to a normalized absolute host path.
 * Empty string selects `~/.orca-lark-bot-bridge/downloads`; invalid relative / `..` paths throw.
 */
export function resolveDownloadDir(
  configuredDir: string | undefined,
  homeDir: string = homedir()
): string {
  const checked = validateFileDownloadDir(configuredDir ?? '')
  if (!checked.ok) {
    throw new Error(checked.error)
  }
  if (!checked.value) {
    return resolve(defaultFileDownloadDir(homeDir))
  }
  if (checked.value.startsWith('~/')) {
    return resolve(join(homeDir, checked.value.slice(2)))
  }
  return resolve(checked.value)
}

function normalizeExtension(ext: string): string {
  if (!ext) return ''
  const withDot = ext.startsWith('.') ? ext : `.${ext}`
  const clean = withDot.toLowerCase().replace(/[^.a-z0-9]/g, '')
  return clean.length > 1 && clean.length <= 16 ? clean : ''
}

function splitStemAndExt(name: string): { stem: string; ext: string } {
  const compound = /\.(tar\.(?:gz|bz2|xz|zst)|log\.(?:gz|xz|zst))$/i.exec(name)
  if (compound) {
    const ext = compound[0]
    const stem = name.slice(0, name.length - ext.length)
    if (stem) return { stem, ext }
  }
  const ext = extname(name)
  if (ext && ext.length <= 20 && ext.length < name.length) {
    return { stem: name.slice(0, name.length - ext.length), ext }
  }
  return { stem: name, ext: '' }
}

function truncateUtf8Runes(text: string, maxBytes: number): string {
  if (textEncoder.encode(text).byteLength <= maxBytes) return text
  const out: string[] = []
  let used = 0
  for (const rune of Array.from(text)) {
    const bytes = textEncoder.encode(rune).byteLength
    if (used + bytes > maxBytes) break
    out.push(rune)
    used += bytes
  }
  return out.join('')
}

/**
 * Strictly sanitizes an untrusted Feishu / HTTP header filename into a single safe basename:
 * strips control/bidi/line-break characters, removes `/`, `\`, `..`, brackets and shell specials,
 * blocks hidden dotfiles and Windows device names, and caps UTF-8 byte length.
 */
export function sanitizeFileName(rawName: string | undefined, fallbackExt = ''): string {
  const normFallback = normalizeExtension(fallbackExt)
  let cleaned = (rawName ?? '')
    // Control chars, DEL, C1 controls, line separators, zero-width & bidi overrides.
    .replace(
      /[\u0000-\u001f\u007f-\u009f\r\n\u0085\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g,
      ''
    )
    // Path separators, prompt framing brackets, glob/shell/Windows unsafe characters.
    .replace(/[/\\:*?"<>|[\]]/g, '_')
    // Any `..` sequence becomes `_` so traversal tokens can never survive.
    .replace(/\.{2,}/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+/, '')
    .replace(/[._\s]+$/, '')

  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(cleaned)) {
    cleaned = `file_${cleaned}`
  }

  if (!cleaned) {
    return `attachment${normFallback}`
  }

  let { stem, ext } = splitStemAndExt(cleaned)
  if (!ext && normFallback) {
    ext = normFallback
  }
  const extBytes = textEncoder.encode(ext).byteLength
  const stemBudget = Math.max(16, MAX_SAFE_NAME_UTF8_BYTES - extBytes)
  stem = truncateUtf8Runes(stem, stemBudget).replace(/[._\s]+$/, '')
  if (!stem) stem = 'attachment'
  return `${stem}${ext}`
}

/** Extracts `filename*` (RFC 5987 UTF-8) or `filename` from a Content-Disposition header. */
export function parseContentDispositionFileName(header: string | undefined): string | undefined {
  if (!header) return undefined
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\s]+)/.exec(header)
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1])
    } catch {
      // Fall through to plain filename=
    }
  }
  const quoted = /filename\s*=\s*"([^"]+)"/i.exec(header)
  if (quoted?.[1]) return quoted[1]
  const bare = /filename\s*=\s*([^;\s]+)/i.exec(header)
  if (bare?.[1]) return bare[1].replace(/^['"]|['"]$/g, '')
  return undefined
}

export function inferExtension(
  contentType: string | undefined,
  firstChunk: Uint8Array | undefined,
  resourceType: LarkResourceType
): string {
  const mime = (contentType ?? '').split(';')[0].trim().toLowerCase()
  switch (mime) {
    case 'image/png':
      return '.png'
    case 'image/jpeg':
    case 'image/jpg':
      return '.jpg'
    case 'image/gif':
      return '.gif'
    case 'image/webp':
      return '.webp'
    case 'application/pdf':
      return '.pdf'
    case 'application/zip':
      return '.zip'
    case 'application/gzip':
    case 'application/x-gzip':
      return '.gz'
    case 'application/json':
      return '.json'
    case 'text/plain':
      return '.txt'
    case 'video/mp4':
      return '.mp4'
    case 'audio/ogg':
      return '.ogg'
    case 'audio/mpeg':
      return '.mp3'
  }
  if (firstChunk && firstChunk.byteLength >= 4) {
    if (
      firstChunk[0] === 0x89 &&
      firstChunk[1] === 0x50 &&
      firstChunk[2] === 0x4e &&
      firstChunk[3] === 0x47
    ) {
      return '.png'
    }
    if (firstChunk[0] === 0xff && firstChunk[1] === 0xd8 && firstChunk[2] === 0xff) {
      return '.jpg'
    }
    if (
      firstChunk[0] === 0x47 &&
      firstChunk[1] === 0x49 &&
      firstChunk[2] === 0x46 &&
      firstChunk[3] === 0x38
    ) {
      return '.gif'
    }
    if (
      firstChunk.byteLength >= 12 &&
      firstChunk[0] === 0x52 &&
      firstChunk[1] === 0x49 &&
      firstChunk[2] === 0x46 &&
      firstChunk[3] === 0x46 &&
      firstChunk[8] === 0x57 &&
      firstChunk[9] === 0x45 &&
      firstChunk[10] === 0x42 &&
      firstChunk[11] === 0x50
    ) {
      return '.webp'
    }
    if (firstChunk[0] === 0x1f && firstChunk[1] === 0x8b) {
      return '.gz'
    }
    if (
      firstChunk[0] === 0x50 &&
      firstChunk[1] === 0x4b &&
      firstChunk[2] === 0x03 &&
      firstChunk[3] === 0x04
    ) {
      return '.zip'
    }
    if (
      firstChunk[0] === 0x25 &&
      firstChunk[1] === 0x50 &&
      firstChunk[2] === 0x44 &&
      firstChunk[3] === 0x46
    ) {
      return '.pdf'
    }
  }
  return resourceType === 'image' ? '.png' : ''
}

/**
 * Asserts that `candidatePath` is a direct child file inside `realBaseDir` with zero traversal.
 */
export function assertContainedInDir(realBaseDir: string, candidatePath: string): void {
  const normalizedBase = resolve(realBaseDir)
  const normalizedTarget = resolve(candidatePath)
  if (dirname(normalizedTarget) !== normalizedBase) {
    throw new Error('Path traversal blocked: target escapes download directory')
  }
  const rel = relative(normalizedBase, normalizedTarget)
  if (
    !rel ||
    rel === '.' ||
    rel.startsWith('..') ||
    isAbsolute(rel) ||
    rel.includes('/') ||
    rel.includes('\\')
  ) {
    throw new Error('Path traversal blocked: target escapes download directory')
  }
}

function formatUtcStamp(nowMs: number): string {
  const d = new Date(nowMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(
    d.getUTCHours()
  )}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
}

function buildUniqueDiskName(safeName: string, nowMs: number): string {
  const rand = randomBytes(4).toString('hex')
  return `${FILE_NAME_PREFIX}${formatUtcStamp(nowMs)}-${rand}-${safeName}`
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(2).replace(/\.?0+$/, '')} MB`
}

function redactErrorDetail(raw: string): string {
  return raw
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]')
    .replace(/\b[tu]-[A-Za-z0-9_-]{16,}/g, '[redacted-token]')
    .replace(/[\r\n\u0085\u2028\u2029]+/g, ' ')
    .trim()
    .slice(0, 120)
}

/** Maps transport / HTTP / filesystem failures to concise Chinese user-facing degradation hints. */
export function classifyDownloadError(err: unknown, maxBytes: number): string {
  if (err instanceof ResourceTooLargeError) {
    const limitLabel = formatFileSize(err.maxBytes)
    if (err.actualBytes !== undefined) {
      return `文件大小 (${formatFileSize(err.actualBytes)}) 超过单文件上限 (${limitLabel})`
    }
    return `文件大小超过单文件上限 (${limitLabel})`
  }

  const feishuCode =
    err instanceof FeishuResourceError
      ? err.feishuCode
      : typeof (err as { feishuCode?: unknown })?.feishuCode === 'number'
        ? (err as { feishuCode: number }).feishuCode
        : undefined
  const httpStatus =
    err instanceof FeishuResourceError
      ? err.httpStatus
      : typeof (err as { httpStatus?: unknown })?.httpStatus === 'number'
        ? (err as { httpStatus: number }).httpStatus
        : undefined
  const rawMsg = err instanceof Error ? err.message : String(err)

  if (
    err instanceof Error &&
    (err.name === 'AbortError' ||
      err.name === 'TimeoutError' ||
      /aborted|timed?\s*out|deadline/i.test(rawMsg))
  ) {
    return '下载超时'
  }

  if (
    feishuCode === 99991672 ||
    feishuCode === 99991663 ||
    feishuCode === 99991668 ||
    feishuCode === 230027 ||
    httpStatus === 403 ||
    /im:resource|lack of necessary permissions|permission denied|access denied|insufficient.*scope/i.test(
      rawMsg
    )
  ) {
    return '缺少飞书 im:resource 权限，请在开放平台开通并发布版本'
  }

  if (feishuCode === 234043 || /\b234043\b/.test(rawMsg)) {
    return '飞书接口暂不支持下载该消息中的资源 (code=234043)'
  }

  if (
    feishuCode === 234001 ||
    feishuCode === 234006 ||
    httpStatus === 413 ||
    /exceed.*100\s*mb|file.*too\s*large/i.test(rawMsg)
  ) {
    return `文件超过大小上限 (${formatFileSize(maxBytes)})`
  }

  if (
    feishuCode === 230011 ||
    feishuCode === 234002 ||
    httpStatus === 404 ||
    /recalled|withdrawn|not\s*found/i.test(rawMsg)
  ) {
    return '资源不存在或消息已撤回'
  }

  const detail = redactErrorDetail(rawMsg)
  return detail ? `下载失败 (${detail})` : '下载失败'
}

/**
 * Shared native-`fetch` binary streamer for `GET /open-apis/im/v1/messages/:id/resources/:key`.
 * Used by both `FeishuDirectTransport` and `FeishuNodeSdkTransport` so large attachments stream
 * directly to disk without buffering in memory or omitting socket timeouts.
 */
export async function fetchFeishuMessageResource(options: {
  domain: string
  getToken: (signal: AbortSignal) => Promise<string>
  fetchImpl: typeof fetch
  params: LarkResourceDownloadParams
  timeoutMs?: number
}): Promise<LarkResourceStream> {
  const { domain, getToken, fetchImpl, params } = options
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? FEISHU_RESOURCE_TIMEOUT_MS)
  const combined = params.signal ? AbortSignal.any([params.signal, timeoutSignal]) : timeoutSignal
  combined.throwIfAborted()

  const streamAbort = new AbortController()
  const onParentAbort = (): void => streamAbort.abort(combined.reason)
  combined.addEventListener('abort', onParentAbort, { once: true })

  try {
    const token = await getToken(streamAbort.signal)
    streamAbort.signal.throwIfAborted()

    const path = `/open-apis/im/v1/messages/${encodeURIComponent(
      params.messageId
    )}/resources/${encodeURIComponent(params.fileKey)}?type=${encodeURIComponent(params.type)}`

    const res = await fetchImpl(`${domain}${path}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: streamAbort.signal
    })

    const contentType = res.headers.get('content-type') ?? undefined
    const contentDisposition = res.headers.get('content-disposition') ?? undefined
    const rawLength = res.headers.get('content-length')
    const parsedLen = rawLength !== null && rawLength.trim() !== '' ? Number(rawLength) : NaN
    const contentLength =
      Number.isFinite(parsedLen) && parsedLen >= 0 ? Math.floor(parsedLen) : undefined

    if (!res.ok) {
      const errBody = await readBoundedText(res, 8192)
      combined.removeEventListener('abort', onParentAbort)
      const parsed = tryParseErrorJson(errBody)
      throw new FeishuResourceError(
        `Feishu resource GET failed (HTTP ${res.status}${
          parsed.code !== undefined ? `, code=${parsed.code}` : ''
        }): ${parsed.msg ?? (errBody.slice(0, 120) || 'unknown')}`,
        { httpStatus: res.status, feishuCode: parsed.code }
      )
    }

    if (
      params.maxBytes !== undefined &&
      contentLength !== undefined &&
      contentLength > params.maxBytes
    ) {
      await res.body?.cancel().catch(() => undefined)
      streamAbort.abort()
      combined.removeEventListener('abort', onParentAbort)
      throw new ResourceTooLargeError(params.maxBytes, contentLength)
    }

    if (!res.body) {
      combined.removeEventListener('abort', onParentAbort)
      return {
        body: new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.close()
          }
        }),
        contentLength: contentLength ?? 0,
        contentType,
        contentDisposition
      }
    }

    // Some Feishu / gateway errors return HTTP 200 with `{code: != 0, msg}` and no attachment
    // header. Peek up to 4 KiB only when Content-Type is JSON and Content-Disposition is absent;
    // legitimate `.json` file downloads pass right through with their peeked prefix intact.
    if (contentType && /^\s*application\/json\b/i.test(contentType) && !contentDisposition) {
      const reader = res.body.getReader()
      const peeked: Uint8Array[] = []
      let peekBytes = 0
      let done = false
      while (peekBytes <= 4096) {
        const next = await reader.read()
        if (next.done) {
          done = true
          break
        }
        if (next.value && next.value.byteLength > 0) {
          peeked.push(next.value)
          peekBytes += next.value.byteLength
        }
      }
      if (done && peekBytes <= 4096) {
        const fullText = textDecoder.decode(Buffer.concat(peeked))
        const parsed = tryParseErrorJson(fullText)
        if (typeof parsed.code === 'number' && parsed.code !== 0) {
          combined.removeEventListener('abort', onParentAbort)
          throw new FeishuResourceError(
            `Feishu resource GET failed (code=${parsed.code}): ${parsed.msg ?? 'unknown'}`,
            { httpStatus: res.status, feishuCode: parsed.code }
          )
        }
      }
      return {
        body: wrapReaderAsStream(reader, peeked, () => {
          combined.removeEventListener('abort', onParentAbort)
          streamAbort.abort()
        }),
        contentLength,
        contentType,
        contentDisposition
      }
    }

    const reader = res.body.getReader()
    return {
      body: wrapReaderAsStream(reader, [], () => {
        combined.removeEventListener('abort', onParentAbort)
        streamAbort.abort()
      }),
      contentLength,
      contentType,
      contentDisposition
    }
  } catch (err) {
    combined.removeEventListener('abort', onParentAbort)
    streamAbort.abort()
    throw err
  }
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value && value.byteLength > 0) {
        const remaining = maxBytes - total
        chunks.push(value.byteLength <= remaining ? value : value.subarray(0, remaining))
        total += value.byteLength
        if (total >= maxBytes) {
          await reader.cancel().catch(() => undefined)
          break
        }
      }
    }
  } catch {
    // Best-effort error body read.
  }
  return textDecoder.decode(Buffer.concat(chunks))
}

function tryParseErrorJson(raw: string): { code?: number; msg?: string } {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!isRecord(parsed)) return {}
    return {
      code: typeof parsed.code === 'number' ? parsed.code : undefined,
      msg: typeof parsed.msg === 'string' ? parsed.msg : undefined
    }
  } catch {
    return {}
  }
}

function wrapReaderAsStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  prefixChunks: Uint8Array[],
  onCleanup: () => void
): ReadableStream<Uint8Array> {
  let prefixIdx = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (prefixIdx < prefixChunks.length) {
        controller.enqueue(prefixChunks[prefixIdx++])
        return
      }
      try {
        const { done, value } = await reader.read()
        if (done) {
          onCleanup()
          controller.close()
          return
        }
        if (value && value.byteLength > 0) {
          controller.enqueue(value)
        }
      } catch (err) {
        onCleanup()
        controller.error(err)
      }
    },
    async cancel(reason) {
      onCleanup()
      await reader.cancel(reason).catch(() => undefined)
    }
  })
}

async function moveTempToUniqueFinal(
  realBaseDir: string,
  tmpPath: string,
  safeName: string,
  nowMs: number
): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const diskName = buildUniqueDiskName(safeName, nowMs)
    const finalPath = resolve(realBaseDir, diskName)
    assertContainedInDir(realBaseDir, finalPath)
    try {
      await link(tmpPath, finalPath)
      await unlink(tmpPath).catch(() => undefined)
      return finalPath
    } catch (err) {
      const code = (err as { code?: string } | undefined)?.code
      if (code === 'EEXIST') continue
      if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOSYS') {
        const exists = await access(finalPath).then(
          () => true,
          () => false
        )
        if (exists) continue
        await rename(tmpPath, finalPath)
        return finalPath
      }
      throw err
    }
  }
  throw new Error('Could not allocate collision-free filename in download directory')
}

/**
 * Streams one Feishu message resource to disk inside `downloadDir`, enforcing `maxBytes` both
 * before and during streaming, `0o400` read-only permissions, and strict directory containment.
 * Never throws: returns a structured `{ ok: true | false }` outcome.
 */
export async function downloadAndSaveResource(options: {
  transport: LarkTransport
  messageId: string
  resource: ExtractedMessageResource
  downloadDir: string
  maxBytes: number
  nowMs?: number
  signal?: AbortSignal
  log?: (msg: string) => void
}): Promise<ResourceDownloadOutcome> {
  const { transport, messageId, resource, maxBytes, log } = options
  const nowMs = options.nowMs ?? Date.now()
  const displayHint = resource.rawFileName ? sanitizeFileName(resource.rawFileName) : undefined

  if (!transport.downloadMessageResource) {
    return {
      ok: false,
      fileName: displayHint,
      reason: '当前传输层不支持资源下载接口',
      kindLabel: resource.kindLabel
    }
  }

  const perFileTimeout = AbortSignal.timeout(FILE_DOWNLOAD_TIMEOUT_MS)
  const signal = options.signal ? AbortSignal.any([options.signal, perFileTimeout]) : perFileTimeout

  let tmpPath: string | undefined
  let handle: FileHandle | undefined
  try {
    signal.throwIfAborted()
    const resolvedDir = resolveDownloadDir(options.downloadDir)
    const stream = await transport.downloadMessageResource({
      messageId,
      fileKey: resource.fileKey,
      type: resource.type,
      maxBytes,
      signal
    })

    if (stream.contentLength !== undefined && stream.contentLength > maxBytes) {
      await stream.body.cancel().catch(() => undefined)
      throw new ResourceTooLargeError(maxBytes, stream.contentLength)
    }

    await mkdir(resolvedDir, { recursive: true, mode: 0o700 })
    const realBaseDir = await realpath(resolvedDir)
    tmpPath = resolve(realBaseDir, `${TMP_NAME_PREFIX}${randomBytes(8).toString('hex')}${PART_SUFFIX}`)
    assertContainedInDir(realBaseDir, tmpPath)
    handle = await open(tmpPath, 'wx', 0o600)

    const reader = stream.body.getReader()
    let totalBytes = 0
    let firstChunk: Uint8Array | undefined
    try {
      for (;;) {
        signal.throwIfAborted()
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        if (!firstChunk) {
          firstChunk = value.subarray(0, Math.min(16, value.byteLength))
        }
        totalBytes += value.byteLength
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined)
          throw new ResourceTooLargeError(maxBytes)
        }
        let offset = 0
        while (offset < value.byteLength) {
          const { bytesWritten } = await handle.write(value, offset, value.byteLength - offset)
          if (bytesWritten <= 0) throw new Error('Zero bytes written to attachment file')
          offset += bytesWritten
        }
      }
    } finally {
      reader.releaseLock()
    }

    await handle.chmod(0o400)
    await handle.close()
    handle = undefined

    const headerName = parseContentDispositionFileName(stream.contentDisposition)
    const inferredExt = inferExtension(stream.contentType, firstChunk, resource.type)
    const safeName = sanitizeFileName(resource.rawFileName ?? headerName, inferredExt)
    const finalPath = await moveTempToUniqueFinal(realBaseDir, tmpPath, safeName, nowMs)
    tmpPath = undefined

    return {
      ok: true,
      localPath: finalPath,
      fileName: safeName,
      sizeBytes: totalBytes,
      kindLabel: resource.kindLabel
    }
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => undefined)
    }
    if (tmpPath) {
      await chmod(tmpPath, 0o600).catch(() => undefined)
      await unlink(tmpPath).catch(() => undefined)
    }
    const reason = classifyDownloadError(err, maxBytes)
    log?.(
      `resource download degraded (msg=${messageId}, type=${resource.type}): ${redactErrorDetail(
        err instanceof Error ? err.message : String(err)
      )}`
    )
    return {
      ok: false,
      fileName: displayHint,
      reason,
      kindLabel: resource.kindLabel
    }
  }
}

/**
 * Deletes plugin-managed (`lark-*`) regular files in `downloadDir` whose mtime is older than
 * `retentionDays` days, plus stale orphaned `lark-tmp-*.part` files older than 1 hour.
 * Never follows symlinks, never touches non-`lark-*` user files, and never creates `downloadDir`.
 */
export async function cleanupExpiredDownloads(options: {
  downloadDir: string
  retentionDays: number
  nowMs?: number
  log?: (msg: string) => void
}): Promise<number> {
  const { retentionDays, log } = options
  if (retentionDays <= 0) return 0
  const nowMs = options.nowMs ?? Date.now()
  const maxAgeMs = retentionDays * DAY_MS

  let resolvedDir: string
  try {
    resolvedDir = resolveDownloadDir(options.downloadDir)
  } catch {
    return 0
  }

  let entries: string[]
  try {
    entries = await readdir(resolvedDir)
  } catch {
    return 0
  }

  let realBaseDir: string
  try {
    realBaseDir = await realpath(resolvedDir)
  } catch {
    return 0
  }

  let removed = 0
  for (const name of entries) {
    const isStalePart = name.startsWith(TMP_NAME_PREFIX) && name.endsWith(PART_SUFFIX)
    const isManagedFile = name.startsWith(FILE_NAME_PREFIX) && !name.endsWith(PART_SUFFIX)
    if (!isStalePart && !isManagedFile) continue

    const targetPath = resolve(realBaseDir, name)
    try {
      assertContainedInDir(realBaseDir, targetPath)
      const st = await lstat(targetPath)
      if (st.isSymbolicLink() || !st.isFile()) continue
      const ageMs = nowMs - st.mtimeMs
      const threshold = isStalePart ? STALE_PART_MAX_AGE_MS : maxAgeMs
      if (ageMs < threshold) continue
      await chmod(targetPath, 0o600).catch(() => undefined)
      await unlink(targetPath)
      removed++
    } catch (err) {
      log?.(
        `attachment cleanup skipped ${name}: ${
          err instanceof Error ? err.message : String(err)
        }`
      )
    }
  }
  return removed
}

/** Formats one attachment download outcome as an objective metadata / Chinese fallback line. */
export function formatAttachmentOutcomeLine(
  outcome: ResourceDownloadOutcome,
  includeNameOnFailure = false
): string {
  if (outcome.ok) {
    return `[附件已下载] 本地只读路径: ${outcome.localPath} | 文件名: ${outcome.fileName} | 大小: ${formatFileSize(outcome.sizeBytes)}`
  }
  const label =
    includeNameOnFailure && outcome.fileName
      ? `${outcome.kindLabel}: ${outcome.fileName}`
      : '附件'
  return `[${label}未下载: ${outcome.reason}]`
}

export interface RequestResourceDownloader {
  /** Downloads all resources in a message/sub-message and returns formatted attachment lines. */
  resolveMessageAttachments(
    messageId: string,
    messageType: string,
    rawContent: string,
    signal?: AbortSignal
  ): Promise<string[]>
}

const lastCleanupByDir = new Map<string, number>()

export function normalizeFileDownloadConfig(raw: {
  fileDownloadEnabled?: boolean
  fileDownloadDir?: string
  fileMaxSizeMb?: number
  fileRetentionDays?: number
}): FileDownloadConfig {
  const maxMb =
    typeof raw.fileMaxSizeMb === 'number' && Number.isFinite(raw.fileMaxSizeMb)
      ? Math.min(MAX_FILE_MAX_SIZE_MB, Math.max(MIN_FILE_MAX_SIZE_MB, Math.round(raw.fileMaxSizeMb)))
      : DEFAULT_FILE_MAX_SIZE_MB
  const retention =
    typeof raw.fileRetentionDays === 'number' && Number.isFinite(raw.fileRetentionDays)
      ? Math.min(
          MAX_FILE_RETENTION_DAYS,
          Math.max(MIN_FILE_RETENTION_DAYS, Math.round(raw.fileRetentionDays))
        )
      : DEFAULT_FILE_RETENTION_DAYS
  const dirCheck = validateFileDownloadDir(raw.fileDownloadDir ?? '')
  return {
    enabled: raw.fileDownloadEnabled !== false,
    downloadDir: dirCheck.ok ? dirCheck.value : '',
    maxSizeMb: maxMb,
    retentionDays: retention
  }
}

/**
 * Creates a per-request downloader that deduplicates `(messageId, fileKey)` pairs, enforces the
 * per-request attachment count cap, and schedules throttled background retention cleanup.
 */
export function createRequestResourceDownloader(options: {
  transport: LarkTransport
  config: FileDownloadConfig
  nowMs?: number
  log?: (msg: string) => void
}): RequestResourceDownloader | undefined {
  const { transport, config, log } = options
  if (!config.enabled) return undefined
  const nowMs = options.nowMs ?? Date.now()
  const maxBytes = config.maxSizeMb * 1024 * 1024
  const seen = new Map<string, Promise<ResourceDownloadOutcome>>()
  let count = 0
  let cleanupChecked = false

  const maybeScheduleCleanup = (): void => {
    if (cleanupChecked || config.retentionDays <= 0) return
    cleanupChecked = true
    let dirKey = config.downloadDir || '__default__'
    try {
      dirKey = resolveDownloadDir(config.downloadDir)
    } catch {
      return
    }
    const last = lastCleanupByDir.get(dirKey) ?? 0
    if (nowMs - last >= CLEANUP_THROTTLE_MS) {
      lastCleanupByDir.set(dirKey, nowMs)
      void cleanupExpiredDownloads({
        downloadDir: config.downloadDir,
        retentionDays: config.retentionDays,
        nowMs,
        log
      }).catch(() => undefined)
    }
  }

  return {
    async resolveMessageAttachments(
      messageId: string,
      messageType: string,
      rawContent: string,
      signal?: AbortSignal
    ): Promise<string[]> {
      const resources = extractMessageResources(messageType, rawContent)
      if (resources.length === 0) return []
      maybeScheduleCleanup()
      const multi = resources.length > 1 || messageType === 'post'
      const lines: string[] = []

      for (const res of resources) {
        const cacheKey = `${messageId}:${res.type}:${res.fileKey}`
        let pending = seen.get(cacheKey)
        if (!pending) {
          if (count >= MAX_FILES_PER_REQUEST) {
            lines.push(
              formatAttachmentOutcomeLine(
                {
                  ok: false,
                  fileName: res.rawFileName ? sanitizeFileName(res.rawFileName) : undefined,
                  reason: `单次请求附件下载数已达上限 (${MAX_FILES_PER_REQUEST} 个)`,
                  kindLabel: res.kindLabel
                },
                multi
              )
            )
            continue
          }
          count++
          pending = downloadAndSaveResource({
            transport,
            messageId,
            resource: res,
            downloadDir: config.downloadDir,
            maxBytes,
            nowMs,
            signal,
            log
          })
          seen.set(cacheKey, pending)
        }
        const outcome = await pending
        lines.push(formatAttachmentOutcomeLine(outcome, multi))
      }
      return lines
    }
  }
}
