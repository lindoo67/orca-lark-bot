// Zero-dependency Feishu IM attachment downloader (`im:resource`) with strict filename
// sanitization, per-Bot / per-session directory isolation, read-only (0444) persistence,
// byte-ceiling streaming, recursive retention cleanup, and Chinese degradation notes.

import { randomBytes } from 'node:crypto'
import { AttachmentManifest, cleanupSessionMetadata, withSessionIO } from './attachment-manifest'
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rmdir,
  unlink,
  type FileHandle
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  DEFAULT_FILE_CONTEXT_TIMEOUT_SEC,
  DEFAULT_FILE_DOWNLOAD_TIMEOUT_SEC,
  DEFAULT_FILE_MAX_SIZE_MB,
  DEFAULT_FILE_RETENTION_DAYS,
  MAX_FILE_CONTEXT_TIMEOUT_SEC,
  MAX_FILE_DOWNLOAD_TIMEOUT_SEC,
  MAX_FILE_MAX_SIZE_MB,
  MAX_FILE_RETENTION_DAYS,
  MIN_FILE_CONTEXT_TIMEOUT_SEC,
  MIN_FILE_DOWNLOAD_TIMEOUT_SEC,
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
export const DEFAULT_BOT_DIR_NAME = 'default-bot'
export const DEFAULT_SESSION_DIR_SUFFIX = 'default-session'
export const DOWNLOAD_FILE_MODE = 0o444
const TMP_NAME_PREFIX = 'lark-tmp-'
export const PART_SUFFIX = '.part'
export const MAX_FILES_PER_REQUEST = 10
export const FILE_DOWNLOAD_TIMEOUT_MS = DEFAULT_FILE_DOWNLOAD_TIMEOUT_SEC * 1000
/** Overall context + attachment budget when file downloading is enabled. */
export const FILE_CONTEXT_TIMEOUT_MS = DEFAULT_FILE_CONTEXT_TIMEOUT_SEC * 1000
const STALE_PART_MAX_AGE_MS = 60 * 60 * 1000
const CLEANUP_THROTTLE_MS = 60 * 60 * 1000
const MAX_SAFE_NAME_UTF8_BYTES = 140
const MAX_SAFE_SEGMENT_UTF8_BYTES = 64
const MAX_COLLISION_ATTEMPTS = 10_000
const MAX_MANAGED_SUBTREE_DEPTH = 4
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
      cached?: boolean
      fileName: string
      sizeBytes: number
      kindLabel: ExtractedMessageResource['kindLabel']
    }
  | {
      ok: false
      fileName?: string
      reason: string
      oversized?: { actualBytes?: number; maxBytes: number }
      kindLabel: ExtractedMessageResource['kindLabel']
    }

export interface DownloadProgressEvent {
  cached?: boolean
  resourceId: string
  phase: 'start' | 'bytes' | 'complete' | 'failed'
  fileName?: string
  downloadedBytes: number
  totalBytes?: number
  reason?: string
}

/** Observers are synchronous, best-effort notifications, never part of the download chain. */
export function notifyProgress<T>(observer: ((event: T) => void) | undefined, event: T): void {
  try {
    const result = observer?.(event)
    void Promise.resolve(result).catch(() => undefined)
  } catch { /* UI observers must not affect resource handling. */ }
}

export interface FileDownloadConfig {
  enabled: boolean
  downloadDir: string
  maxSizeMb: number
  retentionDays: number
  /** Single-file download timeout in ms, or `null` when unlimited (`0` or `-1`). */
  downloadTimeoutMs: number | null
  /** Overall context + attachment download timeout in ms, or `null` when unlimited (`0` or `-1`). */
  contextTimeoutMs: number | null
}

/**
 * Normalizes an optional millisecond timeout budget:
 * - `undefined`: returns `defaultMs`
 * - `null`, non-finite, or `<= 0` (e.g. `0`, `-1`, `-1000`): returns `null` (unlimited — no timer)
 * - finite `> 0`: returns `timeoutMs`
 */
export function resolveTimeoutMs(
  timeoutMs: number | null | undefined,
  defaultMs: number
): number | null {
  if (timeoutMs === undefined) return defaultMs
  if (timeoutMs === null || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return null
  return timeoutMs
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

  // Never allow a finalized download filename to end with `.part` (reserved for incomplete temp files).
  if (cleaned.toLowerCase().endsWith(PART_SUFFIX)) {
    cleaned = `${cleaned.slice(0, cleaned.length - PART_SUFFIX.length).replace(/[._\s]+$/, '')}_part`
      .replace(/^[._-]+/, '')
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

function sanitizePathSegment(
  rawSegment: string | undefined,
  fallback: string,
  maxBytes = MAX_SAFE_SEGMENT_UTF8_BYTES,
  reservedPrefix = 'seg'
): string {
  let cleaned = (rawSegment ?? '')
    .replace(
      /[\u0000-\u001f\u007f-\u009f\r\n\u0085\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g,
      ''
    )
    .replace(/[/\\:*?"<>|[\]]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+/, '')
    .replace(/[._\s-]+$/, '')

  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(cleaned)) {
    cleaned = `${reservedPrefix}_${cleaned}`
  }

  cleaned = truncateUtf8Runes(cleaned, maxBytes).replace(/[._\s-]+$/, '')
  return cleaned || fallback
}

/**
 * Sanitizes `targetBot` into a single safe directory name (`<safeBotName>`), falling back to
 * `default-bot` when blank or composed solely of unsafe/traversal characters.
 */
export function sanitizeBotDirName(targetBot: string | undefined): string {
  return sanitizePathSegment(targetBot, DEFAULT_BOT_DIR_NAME, MAX_SAFE_SEGMENT_UTF8_BYTES, 'bot')
}

/**
 * Builds the plugin-managed session directory name `lark-<safeSessionDir>` from an opaque
 * `conversationKey` (or sanitized session identifier), falling back to `lark-default-session`.
 */
export function buildSessionDirName(sessionKey: string | undefined): string {
  const cleaned = sanitizePathSegment(sessionKey, '', MAX_SAFE_SEGMENT_UTF8_BYTES, 'session')
    .replace(/^(?:lark(?:$|[-_]+))+/i, '')
    .replace(/^[._-]+/, '')
    .replace(/[._\s-]+$/, '')
  return `${FILE_NAME_PREFIX}${cleaned || DEFAULT_SESSION_DIR_SUFFIX}`
}

/**
 * Preserves `safeName` for `attemptIndex === 1` (`kernel.log`) and appends `-${attemptIndex}` before
 * the extension on same-session filename collisions (`kernel-2.log`, `deep-crash-2.tar.gz`, `Makefile-2`).
 */
export function buildCollisionFileName(safeName: string, attemptIndex: number): string {
  if (attemptIndex <= 1) return safeName
  const { stem, ext } = splitStemAndExt(safeName)
  return `${stem}-${attemptIndex}${ext}`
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

function extractFeishuErrorMeta(err: unknown): { feishuCode?: number; httpStatus?: number; rawMsg: string } {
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
  return { feishuCode, httpStatus, rawMsg: err instanceof Error ? err.message : String(err) }
}

function isServerOversizedError(err: unknown): boolean {
  const { feishuCode, httpStatus, rawMsg } = extractFeishuErrorMeta(err)
  return (
    feishuCode === 234037 ||
    feishuCode === 234001 ||
    feishuCode === 234006 ||
    httpStatus === 413 ||
    /exceed.*100\s*mb|file.*too\s*large|Downloaded file size exceeds limit/i.test(rawMsg)
  )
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

  const { feishuCode, httpStatus, rawMsg } = extractFeishuErrorMeta(err)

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

  if (isServerOversizedError(err)) {
    return feishuCode === 234037
      ? '文件超过飞书 IM 下载大小上限 (code=234037)'
      : `文件超过大小上限 (${formatFileSize(maxBytes)})`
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
  driveFileToken?: string
  domain: string
  getToken: (signal: AbortSignal) => Promise<string>
  fetchImpl: typeof fetch
  params: LarkResourceDownloadParams
  /**
   * Per-resource download timeout in ms.
   * Positive (> 0): aborts after `timeoutMs` ms.
   * `0`, negative (`-1`), or `null`: disables timeout completely without falling back to `FEISHU_RESOURCE_TIMEOUT_MS`.
   * `undefined`: uses `params.timeoutMs` if provided, otherwise `FEISHU_RESOURCE_TIMEOUT_MS`.
   */
  timeoutMs?: number | null
}): Promise<LarkResourceStream> {
  const { domain, getToken, fetchImpl, params } = options
  const rawTimeoutMs = options.timeoutMs !== undefined ? options.timeoutMs : params.timeoutMs
  const effectiveTimeoutMs = resolveTimeoutMs(rawTimeoutMs, FEISHU_RESOURCE_TIMEOUT_MS)
  const timeoutSignal =
    effectiveTimeoutMs !== null ? AbortSignal.timeout(effectiveTimeoutMs) : undefined
  const combined =
    params.signal && timeoutSignal
      ? AbortSignal.any([params.signal, timeoutSignal])
      : (params.signal ?? timeoutSignal)
  combined?.throwIfAborted()

  const streamAbort = new AbortController()
  const onParentAbort = (): void => streamAbort.abort(combined?.reason)
  combined?.addEventListener('abort', onParentAbort, { once: true })

  try {
    const token = await getToken(streamAbort.signal)
    streamAbort.signal.throwIfAborted()

    const path = options.driveFileToken ? `/open-apis/drive/v1/files/${encodeURIComponent(options.driveFileToken)}/download` : `/open-apis/im/v1/messages/${encodeURIComponent(
      params.messageId
    )}/resources/${encodeURIComponent(params.fileKey)}?type=${encodeURIComponent(params.type)}`

    const res = await fetchImpl(`${domain}${path}`, {
      method: 'GET',
      redirect: 'error',
      headers: { Authorization: `Bearer ${token}` },
      signal: streamAbort.signal
    })

    const contentType = res.headers.get('content-type') ?? undefined
    const contentDisposition = res.headers.get('content-disposition') ?? undefined
    const rawLength = res.headers.get('content-length')
    const parsedLen = rawLength !== null && rawLength.trim() !== '' ? Number(rawLength) : NaN
    const contentLength =
      Number.isSafeInteger(parsedLen) && parsedLen > 0 && /^\d+$/.test(rawLength?.trim() ?? '') ? parsedLen : undefined

    if (!res.ok) {
      const errBody = await readBoundedText(res, 8192)
      combined?.removeEventListener('abort', onParentAbort)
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
      combined?.removeEventListener('abort', onParentAbort)
      throw new ResourceTooLargeError(params.maxBytes, contentLength)
    }

    if (!res.body) {
      combined?.removeEventListener('abort', onParentAbort)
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
          combined?.removeEventListener('abort', onParentAbort)
          throw new FeishuResourceError(
            `Feishu resource GET failed (code=${parsed.code}): ${parsed.msg ?? 'unknown'}`,
            { httpStatus: res.status, feishuCode: parsed.code }
          )
        }
      }
      return {
        body: wrapReaderAsStream(reader, peeked, () => {
          combined?.removeEventListener('abort', onParentAbort)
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
        combined?.removeEventListener('abort', onParentAbort)
        streamAbort.abort()
      }),
      contentLength,
      contentType,
      contentDisposition
    }
  } catch (err) {
    combined?.removeEventListener('abort', onParentAbort)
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

/**
 * Tracks directories with an in-flight download in this process so background `cleanupExpiredDownloads`
 * never prunes a freshly created empty directory right before `.part` is opened inside it.
 */
const activeDownloadDirRefCounts = new Map<string, number>()

function acquireActiveDir(dirPath: string, tracked: string[]): void {
  const normalized = resolve(dirPath)
  activeDownloadDirRefCounts.set(normalized, (activeDownloadDirRefCounts.get(normalized) ?? 0) + 1)
  tracked.push(normalized)
}

export function releaseActiveDirs(tracked: readonly string[]): void {
  for (const dirPath of tracked) {
    const next = (activeDownloadDirRefCounts.get(dirPath) ?? 1) - 1
    if (next <= 0) activeDownloadDirRefCounts.delete(dirPath)
    else activeDownloadDirRefCounts.set(dirPath, next)
  }
}

function isDirActivelyInUse(dirPath: string): boolean {
  return (activeDownloadDirRefCounts.get(resolve(dirPath)) ?? 0) > 0
}

interface VerifiedDownloadDirs {
  realRootDir: string
  realBotDir: string
  realSessionDir: string
}

export async function ensureSafeChildDir(
  parentRealDir: string,
  segment: string,
  trackedActive?: string[]
): Promise<string> {
  const candidate = resolve(parentRealDir, segment)
  assertContainedInDir(parentRealDir, candidate)
  if (trackedActive) acquireActiveDir(candidate, trackedActive)
  await mkdir(candidate, { recursive: false, mode: 0o755 }).catch((err: unknown) => {
    if ((err as { code?: string } | undefined)?.code !== 'EEXIST') throw err
  })
  const st = await lstat(candidate)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error('Path traversal blocked: symlink or non-directory in download hierarchy')
  }
  const realChild = await realpath(candidate)
  assertContainedInDir(parentRealDir, realChild)
  if (realChild !== candidate && trackedActive) {
    acquireActiveDir(realChild, trackedActive)
  }
  return realChild
}

export async function ensureSafeDownloadHierarchy(
  downloadDir: string,
  safeBotName: string,
  sessionDirName: string,
  trackedActive: string[]
): Promise<VerifiedDownloadDirs> {
  const resolvedRoot = resolveDownloadDir(downloadDir)
  const existingRootStat = await lstat(resolvedRoot).catch(() => null)
  if (existingRootStat && (existingRootStat.isSymbolicLink() || !existingRootStat.isDirectory())) {
    throw new Error('Path traversal blocked: download root is a symlink or non-directory')
  }
  await mkdir(resolvedRoot, { recursive: true, mode: 0o700 })
  const rootStat = await lstat(resolvedRoot)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('Path traversal blocked: download root is a symlink or non-directory')
  }
  const realRootDir = await realpath(resolvedRoot)
  const realBotDir = await ensureSafeChildDir(realRootDir, safeBotName, trackedActive)
  const realSessionDir = await ensureSafeChildDir(realBotDir, sessionDirName, trackedActive)
  return { realRootDir, realBotDir, realSessionDir }
}

async function tryRemoveEmptyManagedDir(parentRealDir: string, dirPath: string): Promise<boolean> {
  assertContainedInDir(parentRealDir, dirPath)
  if (isDirActivelyInUse(dirPath)) return false
  const st = await lstat(dirPath)
  if (st.isSymbolicLink() || !st.isDirectory()) return false
  const realDir = await realpath(dirPath)
  assertContainedInDir(parentRealDir, realDir)
  if (isDirActivelyInUse(realDir)) return false
  const remaining = await readdir(realDir)
  if (remaining.length > 0) return false
  await rmdir(dirPath)
  return true
}

const sessionPublishLocks = new Map<string, Promise<unknown>>()

async function withSessionPublishLock<T>(dirKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = sessionPublishLocks.get(dirKey) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate
  })
  const current = prev.then(
    () => gate,
    () => gate
  )
  sessionPublishLocks.set(dirKey, current)
  await prev.catch(() => undefined)
  try {
    return await fn()
  } finally {
    release()
    if (sessionPublishLocks.get(dirKey) === current) {
      sessionPublishLocks.delete(dirKey)
    }
  }
}

async function moveTempToUniqueFinal(
  realSessionDir: string,
  tmpPath: string,
  safeName: string
): Promise<{ finalPath: string; fileName: string }> {
  return withSessionPublishLock(realSessionDir, async () => {
    for (let attempt = 1; attempt <= MAX_COLLISION_ATTEMPTS; attempt++) {
      const diskName = buildCollisionFileName(safeName, attempt)
      const finalPath = resolve(realSessionDir, diskName)
      assertContainedInDir(realSessionDir, finalPath)
      try {
        await link(tmpPath, finalPath)
        await unlink(tmpPath).catch(() => undefined)
        return { finalPath, fileName: diskName }
      } catch (err) {
        const code = (err as { code?: string } | undefined)?.code
        if (code === 'EEXIST') continue
        if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOSYS') {
          // Filesystem forbids hardlinks: claim `finalPath` atomically via O_CREAT|O_EXCL ('wx')
          // before `rename` so concurrent writers can never overwrite an existing file or symlink.
          let claimHandle: FileHandle | undefined
          try {
            claimHandle = await open(finalPath, 'wx', 0o600)
          } catch (claimErr) {
            const claimCode = (claimErr as { code?: string } | undefined)?.code
            if (claimCode === 'EEXIST') continue
            throw claimErr
          }
          await claimHandle.close().catch(() => undefined)
          try {
            await rename(tmpPath, finalPath)
            return { finalPath, fileName: diskName }
          } catch (renameErr) {
            await unlink(finalPath).catch(() => undefined)
            throw renameErr
          }
        }
        throw err
      }
    }
    throw new Error('Could not allocate collision-free filename in download directory')
  })
}

/**
 * Streams one Feishu message resource to disk inside
 * `<downloadDir>/<safeBotName>/lark-<safeSessionDir>/<safeFileName>`,
 * enforcing `maxBytes` both before and during streaming, `0o444` read-only permissions,
 * atomic `.part` publishing, `-2`/`-3` duplicate suffixes, and per-level symlink/containment checks.
 * Never throws: returns a structured `{ ok: true | false }` outcome.
 */
export async function downloadAndSaveResource(options: {
  transport: LarkTransport
  messageId: string
  resource: ExtractedMessageResource
  downloadDir: string
  maxBytes: number
  /**
   * Per-file download timeout in ms.
   * Positive (> 0): aborts after `timeoutMs` ms.
   * `0`, negative (`-1`), or `null`: disables per-file timeout completely (still honors `options.signal`).
   * `undefined`: defaults to `FILE_DOWNLOAD_TIMEOUT_MS`.
   */
  timeoutMs?: number | null
  targetBot?: string
  conversationKey?: string
  nowMs?: number
  signal?: AbortSignal
  log?: (msg: string) => void
}): Promise<ResourceDownloadOutcome> {
  return downloadAndSaveResourceCore(options)
}

export async function downloadAndSaveResourceCore(
  options: Parameters<typeof downloadAndSaveResource>[0],
  observer?: (event: Omit<DownloadProgressEvent, 'resourceId'>) => void
): Promise<ResourceDownloadOutcome> {
  let downloadedBytes = 0
  let contentTotalBytes: number | undefined
  const emit = (phase: DownloadProgressEvent['phase'], reason?: string): void =>
    notifyProgress(observer, { phase, downloadedBytes, totalBytes: contentTotalBytes, fileName: options.resource.rawFileName ? sanitizeFileName(options.resource.rawFileName) : options.resource.kindLabel,
      reason: reason?.startsWith('下载失败') ? '下载失败' : reason })
  emit('start')
  const { transport, messageId, resource, maxBytes, log } = options
  const displayHint = resource.rawFileName ? sanitizeFileName(resource.rawFileName) : undefined

  if (!transport.downloadMessageResource) {
    emit('failed', '当前传输层不支持资源下载接口')
    return {
      ok: false,
      fileName: displayHint,
      reason: '当前传输层不支持资源下载接口',
      kindLabel: resource.kindLabel
    }
  }

  const effectiveTimeoutMs = resolveTimeoutMs(options.timeoutMs, FILE_DOWNLOAD_TIMEOUT_MS)
  const perFileTimeout =
    effectiveTimeoutMs !== null ? AbortSignal.timeout(effectiveTimeoutMs) : undefined
  const signal =
    options.signal && perFileTimeout
      ? AbortSignal.any([options.signal, perFileTimeout])
      : (options.signal ?? perFileTimeout)

  const trackedActive: string[] = []
  let dirs: VerifiedDownloadDirs | undefined
  let tmpPath: string | undefined
  let handle: FileHandle | undefined
  let succeeded = false
  try {
    signal?.throwIfAborted()
    // Validate downloadDir before making network calls so bad config fails fast.
    resolveDownloadDir(options.downloadDir)
    const safeBotName = sanitizeBotDirName(options.targetBot)
    const sessionDirName = buildSessionDirName(options.conversationKey)

    const stream = await transport.downloadMessageResource({
      messageId,
      fileKey: resource.fileKey,
      type: resource.type,
      maxBytes,
      timeoutMs: effectiveTimeoutMs ?? 0,
      signal
    })

    contentTotalBytes = Number.isSafeInteger(stream.contentLength) && stream.contentLength! > 0 ? stream.contentLength : undefined
    if (contentTotalBytes !== undefined && contentTotalBytes > maxBytes) {
      await stream.body.cancel().catch(() => undefined)
      throw new ResourceTooLargeError(maxBytes, contentTotalBytes)
    }

    dirs = await ensureSafeDownloadHierarchy(
      options.downloadDir,
      safeBotName,
      sessionDirName,
      trackedActive
    )
    tmpPath = resolve(
      dirs.realSessionDir,
      `${TMP_NAME_PREFIX}${randomBytes(8).toString('hex')}${PART_SUFFIX}`
    )
    assertContainedInDir(dirs.realSessionDir, tmpPath)
    handle = await open(tmpPath, 'wx', 0o600)

    const reader = stream.body.getReader()
    let totalBytes = 0
    let firstChunk: Uint8Array | undefined
    try {
      for (;;) {
        signal?.throwIfAborted()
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
        downloadedBytes += value.byteLength
        emit('bytes')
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

    await handle.chmod(DOWNLOAD_FILE_MODE)
    await handle.close()
    handle = undefined

    const headerName = parseContentDispositionFileName(stream.contentDisposition)
    const inferredExt = inferExtension(stream.contentType, firstChunk, resource.type)
    const safeName = sanitizeFileName(resource.rawFileName ?? headerName, inferredExt)
    const { finalPath, fileName } = await moveTempToUniqueFinal(dirs.realSessionDir, tmpPath, safeName)
    tmpPath = undefined
    succeeded = true
    emit('complete')

    return {
      ok: true,
      localPath: finalPath,
      fileName,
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
    emit('failed', reason)
    log?.(
      `resource download degraded (msg=${messageId}, type=${resource.type}): ${redactErrorDetail(
        err instanceof Error ? err.message : String(err)
      )}`
    )
    const oversized =
      err instanceof ResourceTooLargeError
        ? { actualBytes: err.actualBytes, maxBytes: err.maxBytes }
        : isServerOversizedError(err)
          ? { maxBytes }
          : undefined
    return {
      ok: false,
      fileName: displayHint,
      reason,
      ...(oversized ? { oversized } : {}),
      kindLabel: resource.kindLabel
    }
  } finally {
    releaseActiveDirs(trackedActive)
    if (!succeeded && dirs) {
      await tryRemoveEmptyManagedDir(dirs.realBotDir, dirs.realSessionDir).catch(() => undefined)
      await tryRemoveEmptyManagedDir(dirs.realRootDir, dirs.realBotDir).catch(() => undefined)
    }
  }
}

async function cleanManagedSubtree(
  parentRealDir: string,
  nowMs: number,
  maxAgeMs: number,
  depth: number,
  log?: (msg: string) => void
): Promise<number> {
  if (depth > MAX_MANAGED_SUBTREE_DEPTH) return 0
  let entries: string[]
  try {
    entries = await readdir(parentRealDir)
  } catch {
    return 0
  }

  let removed = 0
  for (const name of entries) {
    if (name === '.orca-lark') continue
    const targetPath = resolve(parentRealDir, name)
    try {
      assertContainedInDir(parentRealDir, targetPath)
      const st = await lstat(targetPath)
      if (st.isSymbolicLink()) continue
      if (st.isFile()) {
        const isPart = name.endsWith(PART_SUFFIX)
        const threshold = isPart ? STALE_PART_MAX_AGE_MS : maxAgeMs
        if (nowMs - st.mtimeMs < threshold) continue
        await chmod(targetPath, 0o600).catch(() => undefined)
        await unlink(targetPath)
        removed++
      } else if (st.isDirectory()) {
        const realChildDir = await realpath(targetPath)
        assertContainedInDir(parentRealDir, realChildDir)
        removed += await cleanManagedSubtree(realChildDir, nowMs, maxAgeMs, depth + 1, log)
        await tryRemoveEmptyManagedDir(parentRealDir, targetPath).catch(() => undefined)
      }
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

/**
 * Deletes expired plugin-managed attachments while preserving user files and blocking symlinks:
 * 1) Legacy root-level `lark-*` regular files older than `retentionDays` days + stale `lark-tmp-*.part` (> 1h).
 * 2) Recursive files inside `<safeBotName>/lark-*` managed subtrees older than `retentionDays` days + stale `*.part` (> 1h),
 *    recycling emptied managed subdirectories without ever deleting `downloadDir` itself or any non-`lark-*` tree/file.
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

  let rootStat: Awaited<ReturnType<typeof lstat>>
  try {
    rootStat = await lstat(resolvedDir)
  } catch {
    return 0
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return 0
  }

  let realRootDir: string
  let entries: string[]
  try {
    realRootDir = await realpath(resolvedDir)
    entries = await readdir(realRootDir)
  } catch {
    return 0
  }

  let removed = 0
  for (const name of entries) {
    const entryPath = resolve(realRootDir, name)
    try {
      assertContainedInDir(realRootDir, entryPath)
      const st = await lstat(entryPath)
      if (st.isSymbolicLink()) continue

      if (st.isFile()) {
        const isStalePart = name.startsWith(TMP_NAME_PREFIX) && name.endsWith(PART_SUFFIX)
        const isManagedFile = name.startsWith(FILE_NAME_PREFIX) && !name.endsWith(PART_SUFFIX)
        if (!isStalePart && !isManagedFile) continue
        const threshold = isStalePart ? STALE_PART_MAX_AGE_MS : maxAgeMs
        if (nowMs - st.mtimeMs < threshold) continue
        await chmod(entryPath, 0o600).catch(() => undefined)
        await unlink(entryPath)
        removed++
        continue
      }

      if (st.isDirectory()) {
        const realBotDir = await realpath(entryPath)
        assertContainedInDir(realRootDir, realBotDir)
        const botEntries = await readdir(realBotDir)
        let recycledManagedSession = false
        for (const sessionName of botEntries) {
          if (!sessionName.startsWith(FILE_NAME_PREFIX)) continue
          const sessionPath = resolve(realBotDir, sessionName)
          try {
            assertContainedInDir(realBotDir, sessionPath)
            const sessionStat = await lstat(sessionPath)
            if (sessionStat.isSymbolicLink() || !sessionStat.isDirectory()) continue
            const realSessionDir = await realpath(sessionPath)
            assertContainedInDir(realBotDir, realSessionDir)
            const sessionRemoved = await withSessionIO(realSessionDir, async () => {
              if (isDirActivelyInUse(realSessionDir)) return false
              removed += await cleanManagedSubtree(realSessionDir, nowMs, maxAgeMs, 1, log)
              await cleanupSessionMetadata(realSessionDir, nowMs, maxAgeMs)
              return tryRemoveEmptyManagedDir(realBotDir, sessionPath).catch(() => false)
            })
            if (sessionRemoved) recycledManagedSession = true
          } catch (err) {
            log?.(
              `attachment cleanup skipped ${name}/${sessionName}: ${
                err instanceof Error ? err.message : String(err)
              }`
            )
          }
        }
        if (recycledManagedSession) {
          await tryRemoveEmptyManagedDir(realRootDir, entryPath).catch(() => undefined)
        }
      }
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

export const cleanupExpiredFiles = cleanupExpiredDownloads

/** Formats one attachment download outcome as an objective metadata / Chinese fallback line. */
export function formatAttachmentOutcomeLine(
  outcome: ResourceDownloadOutcome,
  includeNameOnFailure = false
): string {
  if (outcome.ok) {
    return `[附件已下载] ${outcome.cached ? '(本地缓存复用) ' : ''}本地只读路径: ${outcome.localPath} | 文件名: ${outcome.fileName} | 大小: ${formatFileSize(outcome.sizeBytes)}`
  }
  const label =
    includeNameOnFailure && outcome.fileName
      ? `${outcome.kindLabel}: ${outcome.fileName}`
      : '附件'
  return `[${label}未下载: ${outcome.reason}]`
}

export interface RequestResourceDownloader {
  oversizedFiles?: import('../types').OversizedFile[]
  observeMessage?(record: import('./attachment-manifest').ArchiveRecord): Promise<void>
  markMessageRecalled?(messageId: string): Promise<void>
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
  fileDownloadTimeoutSec?: number
  fileContextTimeoutSec?: number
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
  const downloadTimeoutSec =
    typeof raw.fileDownloadTimeoutSec === 'number' && Number.isFinite(raw.fileDownloadTimeoutSec)
      ? Math.min(
          MAX_FILE_DOWNLOAD_TIMEOUT_SEC,
          Math.max(MIN_FILE_DOWNLOAD_TIMEOUT_SEC, Math.round(raw.fileDownloadTimeoutSec))
        )
      : DEFAULT_FILE_DOWNLOAD_TIMEOUT_SEC
  const contextTimeoutSec =
    typeof raw.fileContextTimeoutSec === 'number' && Number.isFinite(raw.fileContextTimeoutSec)
      ? Math.min(
          MAX_FILE_CONTEXT_TIMEOUT_SEC,
          Math.max(MIN_FILE_CONTEXT_TIMEOUT_SEC, Math.round(raw.fileContextTimeoutSec))
        )
      : DEFAULT_FILE_CONTEXT_TIMEOUT_SEC
  const dirCheck = validateFileDownloadDir(raw.fileDownloadDir ?? '')
  return {
    enabled: raw.fileDownloadEnabled !== false,
    downloadDir: dirCheck.ok ? dirCheck.value : '',
    maxSizeMb: maxMb,
    retentionDays: retention === 0 ? 0 : retention,
    downloadTimeoutMs: downloadTimeoutSec <= 0 ? null : downloadTimeoutSec * 1000,
    contextTimeoutMs: contextTimeoutSec <= 0 ? null : contextTimeoutSec * 1000
  }
}

/**
 * Creates a per-request downloader that isolates attachments under
 * `<downloadDir>/<safeBotName>/lark-<safeSessionDir>/`, deduplicates `(messageId, fileKey)` pairs,
 * enforces the per-request attachment count cap, and schedules throttled background retention cleanup.
 */
export function createRequestResourceDownloader(options: {
  transport: LarkTransport
  config: FileDownloadConfig
  targetBot?: string
  conversationKey?: string
  aliasConversationKeys?: string[]
  nowMs?: number
  log?: (msg: string) => void
  onProgress?: (event: DownloadProgressEvent) => void
}): RequestResourceDownloader | undefined {
  const { transport, config, targetBot, conversationKey, log } = options
  if (!config.enabled) return undefined
  const nowMs = options.nowMs ?? Date.now()
  const maxBytes = config.maxSizeMb * 1024 * 1024
  const oversizedFiles: import('../types').OversizedFile[] = []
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

  const metadata = async (fn: (manifest: AttachmentManifest) => Promise<void>): Promise<void> => {
    for (const key of [...new Set([conversationKey, ...(options.aliasConversationKeys ?? [])])]) {
      const tracked: string[] = []
      try {
        const dirs = await ensureSafeDownloadHierarchy(config.downloadDir, sanitizeBotDirName(targetBot), buildSessionDirName(key), tracked)
        await withSessionIO(dirs.realSessionDir, () => fn(new AttachmentManifest(dirs.realSessionDir, targetBot, key, log)))
      } catch { log?.('attachment metadata update failed') } finally { releaseActiveDirs(tracked) }
    }
  }
  return {
    oversizedFiles,
    observeMessage: record => metadata(async manifest => {
      if (record.deleted) await manifest.markMessageRecalled(record.messageId, nowMs)
      await manifest.appendArchive(record)
    }),
    markMessageRecalled: messageId => metadata(manifest => manifest.markMessageRecalled(messageId, nowMs)),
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
          const resourceId = randomBytes(12).toString('hex')
          const observe = (event: Omit<DownloadProgressEvent, 'resourceId'>): void =>
            notifyProgress(options.onProgress, { ...event, resourceId })
          pending = Promise.resolve().then(async () => {
            for (const key of [...new Set([conversationKey, ...(options.aliasConversationKeys ?? [])])]) {
              const tracked: string[] = []
              try {
                const dirs = await ensureSafeDownloadHierarchy(config.downloadDir, sanitizeBotDirName(targetBot), buildSessionDirName(key), tracked)
                const entry = await withSessionIO(dirs.realSessionDir, () => new AttachmentManifest(dirs.realSessionDir, targetBot, key, log).lookup(messageId, res.type, res.fileKey, nowMs, maxBytes))
                if (!entry) continue
                if (entry.status === 'recalled') return { ok: false, reason: '消息已撤回', kindLabel: res.kindLabel }
                observe({ phase: 'complete', cached: true, fileName: entry.fileName, downloadedBytes: entry.sizeBytes, totalBytes: entry.sizeBytes })
                return { ok: true, cached: true, localPath: resolve(dirs.realSessionDir, entry.fileName), fileName: entry.fileName, sizeBytes: entry.sizeBytes, kindLabel: res.kindLabel }
              } catch { log?.('attachment manifest lookup skipped') } finally { releaseActiveDirs(tracked) }
            }
            const tracked: string[] = []
            try {
              const dirs = await ensureSafeDownloadHierarchy(config.downloadDir, sanitizeBotDirName(targetBot), buildSessionDirName(conversationKey), tracked)
              const outcome = await withSessionIO(dirs.realSessionDir, async () => {
                const manifest = new AttachmentManifest(dirs.realSessionDir, targetBot, conversationKey, log)
                // Recheck under the download transaction: concurrent requests must not publish duplicates.
                try {
                  const entry = await manifest.lookup(messageId, res.type, res.fileKey, nowMs, maxBytes)
                  if (entry?.status === 'recalled') return { ok: false as const, reason: '消息已撤回', kindLabel: res.kindLabel }
                  if (entry) {
                    observe({ phase: 'complete', cached: true, fileName: entry.fileName, downloadedBytes: entry.sizeBytes })
                    return { ok: true as const, cached: true, localPath: resolve(dirs.realSessionDir, entry.fileName), fileName: entry.fileName, sizeBytes: entry.sizeBytes, kindLabel: res.kindLabel }
                  }
                } catch { log?.('attachment manifest lookup skipped') }
                if (count >= MAX_FILES_PER_REQUEST) {
                  const outcome: ResourceDownloadOutcome = {
                    ok: false, fileName: res.rawFileName ? sanitizeFileName(res.rawFileName) : undefined,
                    reason: `单次请求附件下载数已达上限 (${MAX_FILES_PER_REQUEST} 个)`, kindLabel: res.kindLabel
                  }
                  observe({ phase: 'failed', downloadedBytes: 0, fileName: outcome.fileName, reason: outcome.reason })
                  return outcome
                } else {
                  count++
                  const outcome = await downloadAndSaveResourceCore({
                    transport, messageId, resource: res, downloadDir: config.downloadDir, maxBytes,
                    timeoutMs: config.downloadTimeoutMs, targetBot, conversationKey, nowMs, signal, log
                  }, observe)
                  try {
                    if (outcome.ok) await manifest.put({ messageId, resourceType: res.type, fileKey: res.fileKey, status: 'cached', fileName: outcome.fileName,
                      sizeBytes: outcome.sizeBytes, downloadedAtMs: nowMs, lastHitAtMs: nowMs,
                      ...(config.retentionDays > 0 ? { expiresAtMs: nowMs + config.retentionDays * DAY_MS } : {}) })
                    else if (outcome.reason.includes('撤回') || outcome.reason.includes('不存在')) await manifest.markMessageRecalled(messageId, nowMs)
                  } catch { log?.('attachment manifest write failed') }
                  return outcome
                }
              })
              if (!outcome.ok && (outcome.reason.includes('撤回') || outcome.reason.includes('不存在'))) {
                // Release the primary lock before locking aliases: reversed alias orders must not deadlock.
                await metadata(manifest => manifest.markMessageRecalled(messageId, nowMs))
              }
              return outcome
            } catch (err) { return { ok: false, reason: classifyDownloadError(err, maxBytes), kindLabel: res.kindLabel } }
            finally { releaseActiveDirs(tracked) }
          })
          seen.set(cacheKey, pending)
        }
        const outcome = await pending
        if (!outcome.ok && outcome.oversized && !oversizedFiles.some(f => f.messageId === messageId && f.fileKey === res.fileKey)) {
          oversizedFiles.push({ slot: oversizedFiles.length, messageId, resourceType: res.type, fileKey: res.fileKey,
            fileName: outcome.fileName ?? res.kindLabel, ...outcome.oversized, kindLabel: res.kindLabel, location: '飞书消息附件' })
        }
        lines.push(formatAttachmentOutcomeLine(outcome, multi))
      }
      return lines
    }
  }
}
