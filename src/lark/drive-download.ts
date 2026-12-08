import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve, dirname } from 'node:path'
import { validateAllowedLocalShareDirs, type BridgeSettings, type OversizedFile } from '../types'
import { AttachmentManifest, withSessionIO } from './attachment-manifest'
import { downloadAndSaveResourceCore, FeishuResourceError, ResourceTooLargeError, type DownloadProgressEvent } from './file-download'
import type { LarkResourceStream, LarkTransport } from './types'

export function parseDriveFileLink(input: string): string {
  let url: URL
  try { url = new URL(input) } catch { throw new Error('请输入有效的飞书云文件链接') }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !/(^|\.)(feishu\.cn|larksuite\.com|larkoffice\.com)$/.test(url.hostname)) throw new Error('仅支持 HTTPS 飞书云文件链接，禁止外链')
  const match = /^\/(?:drive\/)?file\/([A-Za-z0-9_-]{8,64})\/?$/.exec(url.pathname)
  if (!match) throw new Error('仅支持云文件，不支持文件夹或在线文档（docs/docx/sheets/bitable/wiki）')
  return match[1]!
}
export function preflightSupplement(input: string, allowed: string): { source: 'drive'; token: string } | { source: 'local_share'; path: string } {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) return { source: 'drive', token: parseDriveFileLink(input) }
  if (!allowed.trim()) throw new Error('未配置共享目录白名单，请贴入飞书云文件链接')
  const checked = validateAllowedLocalShareDirs(allowed)
  if (!checked.ok) throw new Error(checked.error)
  if (!isAbsolute(input) || /[\u0000-\u001f\u007f]/.test(input) || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(input)) throw new Error('共享文件必须为白名单内绝对路径，禁止 ..')
  const safeInput = validateAllowedLocalShareDirs(resolve(input))
  if (!safeInput.ok) throw new Error(safeInput.error)
  if (!checked.value.split('\n').some(root => within(resolve(root), resolve(input)))) throw new Error('文件不在共享目录白名单内')
  return { source: 'local_share', path: input }
}
const within = (root: string, path: string): boolean => {
  const rel = relative(root, path)
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\')
}
export function driveErrorMessage(err: unknown): string {
  if (err instanceof ResourceTooLargeError) return '超过云文件上限'
  if (err instanceof FeishuResourceError) {
    if (err.feishuCode === 99991672) return '请开通并发布 drive:file:download / drive:drive.metadata:readonly 权限'
    if (err.httpStatus === 403) return '403 无权访问该云文件，请设置为组织内有链接可读'
    if (err.httpStatus === 404) return '404 文件不存在或已删除'
    if (err.httpStatus === 429 || (err.httpStatus ?? 0) >= 500) return '云文件服务繁忙，请重试'
  }
  return '文件下载或校验失败，请检查权限、路径后重试'
}
async function localStream(path: string, allowed: string, maxBytes: number): Promise<LarkResourceStream> {
  const roots = await Promise.all(allowed.split(/[,\n]/).map(v => v.trim()).filter(Boolean).map(async root => {
    const canonicalRoot = await realpath(root)
    const checked = validateAllowedLocalShareDirs(canonicalRoot)
    if (!checked.ok) throw new Error(checked.error)
    return canonicalRoot
  }))
  const before = await lstat(path)
  if (!before.isFile() || before.isSymbolicLink()) throw new Error('仅允许普通文件，禁止符号链接')
  const canonical = await realpath(path)
  const checked = validateAllowedLocalShareDirs(canonical)
  if (!checked.ok) throw new Error(checked.error)
  if (!roots.some(root => within(root, canonical))) throw new Error('共享文件越过白名单目录')
  const flags = constants as typeof constants & { O_RDONLY: number; O_NOFOLLOW?: number; O_NONBLOCK?: number }
  const handle = await open(canonical, flags.O_RDONLY | (flags.O_NOFOLLOW ?? 0) | (flags.O_NONBLOCK ?? 0)) as unknown as {
    stat(): Promise<{ isFile(): boolean; size: number; ino: number; dev: number }>
    read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>
    close(): Promise<void>
  }
  try {
    const st = await handle.stat()
    const identity = before as typeof before & { ino: number; dev: number }
    if (!st.isFile() || st.ino !== identity.ino || st.dev !== identity.dev || await realpath(path) !== canonical) throw new Error('共享文件已变化')
    if (st.size > maxBytes) throw new ResourceTooLargeError(maxBytes, st.size)
    let offset = 0
    return { contentLength: st.size, body: new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        try {
          const bytes = new Uint8Array(65536)
          const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset)
          if (!bytesRead) { await handle.close(); ctrl.close(); return }
          offset += bytesRead; ctrl.enqueue(bytes.subarray(0, bytesRead))
        } catch (err) { await handle.close().catch(() => undefined); ctrl.error(err) }
      }, async cancel() { await handle.close() }
    }) }
  } catch (err) { await handle.close(); throw err }
}
export async function downloadSupplement(options: {
  file: OversizedFile; settings: BridgeSettings; transport: LarkTransport; targetBot: string; conversationKey: string; signal?: AbortSignal; onProgress?: (event: DownloadProgressEvent) => void
}): Promise<{ localPath: string }> {
  const { file, settings, transport } = options
  const input = preflightSupplement(file.inputValue ?? '', settings.allowedLocalShareDirs ?? '')
  const maxBytes = (settings.cloudFileMaxSizeMb ?? 500) <= 0 ? Number.MAX_SAFE_INTEGER : settings.cloudFileMaxSizeMb * 1024 * 1024
  let failure: unknown
  const adapter = { downloadMessageResource: async (params: { signal?: AbortSignal }) => {
    try {
      if (input.source === 'local_share') return await localStream(input.path, settings.allowedLocalShareDirs, maxBytes)
      if (!transport.downloadDriveFile) throw new Error('当前传输不支持云文件下载')
      return await transport.downloadDriveFile({ fileToken: input.token, maxBytes, signal: params.signal, timeoutMs: settings.fileDownloadTimeoutSec * 1000 })
    } catch (err) { failure = err; throw err }
  } } as unknown as LarkTransport
  const resourceId = `${file.messageId}:${file.resourceType}:${file.fileKey}`
  const outcome = await downloadAndSaveResourceCore({ transport: adapter, messageId: file.messageId,
    resource: { type: file.resourceType, fileKey: file.fileKey, rawFileName: file.fileName || (input.source === 'local_share' ? basename(input.path) : undefined), kindLabel: '文件' },
    downloadDir: settings.fileDownloadDir, maxBytes, targetBot: options.targetBot, conversationKey: options.conversationKey,
    timeoutMs: settings.fileDownloadTimeoutSec * 1000, signal: options.signal }, options.onProgress ? (ev) => options.onProgress!({ ...ev, resourceId }) : undefined)
  if (!outcome.ok) throw new Error(failure ? driveErrorMessage(failure) : outcome.reason.includes('超过') ? '超过云文件上限' : '文件下载失败，请重试')
  const now = Date.now()
  const dir = dirname(outcome.localPath)
  await withSessionIO(dir, () => new AttachmentManifest(dir, options.targetBot, options.conversationKey).put({
    messageId: file.messageId, resourceType: file.resourceType, fileKey: file.fileKey, source: input.source,
    ...(input.source === 'drive' ? { driveFileToken: input.token } : {}), status: 'cached', fileName: outcome.fileName,
    sizeBytes: outcome.sizeBytes, downloadedAtMs: now, lastHitAtMs: now,
    ...(settings.fileRetentionDays > 0 ? { expiresAtMs: now + settings.fileRetentionDays * 86400000 } : {})
  }))
  return { localPath: outcome.localPath }
}
