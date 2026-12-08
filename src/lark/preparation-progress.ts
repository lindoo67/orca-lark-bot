import type { DownloadProgressEvent } from './file-download'
import type { ContextStageEvent } from './message-context'

const MB = 1024 * 1024
const STREAM_INTERVAL_MS = 1500
// Stage/file transitions can refresh sooner, but bursts still share one latest snapshot.
const TRANSITION_INTERVAL_MS = 500
const escape = (value: string): string => value.replace(/[\\`*_{}\[\]()<>#!|~]/g, '\\$&')
const size = (bytes: number): string => `${(bytes / MB).toFixed(1)} MB`

/** A request-local, bounded latest-wins buffer. Network work never joins the producer chain. */
export class PreparationProgress {
  private active = true
  private epoch = 0
  private timer?: ReturnType<typeof setTimeout>
  private inFlight = false
  private dirty = false
  private pendingUrgent = false
  private backoffUntil = -Infinity
  private startedAt: number
  private lastAt = -Infinity
  private lastBytes = 0
  private lastResource?: string
  private current?: DownloadProgressEvent
  private context = '正在准备上下文…'
  private total = 0
  private readonly resources = new Set<string>()
  private readonly reasons = new Set<string>()

  constructor(private readonly patch: (lines: readonly string[], valid: () => boolean) => Promise<void>,
    private readonly now: () => number = Date.now) {
    this.startedAt = now()
  }

  get prepNote(): string | undefined {
    return this.reasons.size ? Array.from(`准备提示：${[...this.reasons].join('；')}`).slice(0, 300).join('') : undefined
  }

  close(): void {
    this.active = false
    this.epoch++
    clearTimeout(this.timer)
    this.timer = undefined
    this.dirty = false
    this.pendingUrgent = false
    this.current = undefined
  }

  stage = (event: ContextStageEvent): void => {
    if (!this.active) return
    this.context = event.label
    if (event.attachmentCount !== undefined) this.total = Math.max(this.total, event.attachmentCount)
    if (event.phase === 'degraded') this.reasons.add(event.label)
    this.request(true)
  }

  download = (event: DownloadProgressEvent): void => {
    if (!this.active) return
    this.resources.add(event.resourceId)
    const changed = this.current?.resourceId !== event.resourceId || event.phase !== 'bytes'
    this.current = { ...event }
    if (event.phase === 'failed') this.reasons.add(event.reason ?? '附件下载失败')
    this.request(changed)
  }

  private lines(): string[] {
    const lines = [this.context]
    const e = this.current
    if (e) {
      const name = escape(e.fileName ?? '附件')
      const index = `${this.resources.size}/${Math.max(this.total, this.resources.size)}`
      if (e.cached === true) lines.push(`⚡ 附件 (${index}) ${name} 已命中本地缓存（跳过下载）`)
      else if (e.phase === 'complete') lines.push(`✓ 附件 (${index}) ${name} 下载完成`)
      else if (e.phase === 'failed') lines.push(`跳过附件 (${index}) ${name}：${escape(e.reason ?? '下载失败')}`)
      else lines.push(`⬇ 正在下载附件 (${index}) ${name}：${e.totalBytes
        ? `${Math.min(100, Math.floor(e.downloadedBytes / e.totalBytes * 100))}%（${size(e.downloadedBytes)} / ${size(e.totalBytes)}）`
        : `已接收 ${size(e.downloadedBytes)}（大小未知）`}`)
    }
    return lines
  }

  private request(urgent: boolean): void {
    this.dirty = true
    this.pendingUrgent ||= urgent
    if (!this.active || this.inFlight) return
    clearTimeout(this.timer)
    this.timer = undefined
    const e = this.current
    if (!this.pendingUrgent && e && e.resourceId === this.lastResource) {
      const delta = e.downloadedBytes - this.lastBytes
      if (delta < (e.totalBytes ? Math.min(e.totalBytes * 0.05, MB) : MB / 2)) return
    }
    // Error backoff applies to every event, including transitions and the grace frame.
    const delay = Math.max(this.startedAt + 900, this.backoffUntil,
      this.lastAt + (this.pendingUrgent ? TRANSITION_INTERVAL_MS : STREAM_INTERVAL_MS)) - this.now()
    if (delay > 0) {
      this.timer = setTimeout(() => this.request(false), delay)
      return
    }
    const epoch = this.epoch
    const lines = this.lines()
    this.dirty = false
    this.pendingUrgent = false
    this.inFlight = true
    this.lastAt = this.now()
    this.lastBytes = e?.downloadedBytes ?? 0
    this.lastResource = e?.resourceId
    void Promise.resolve().then(() => {
      if (this.active && epoch === this.epoch) return this.patch(lines, () => this.active && epoch === this.epoch)
    }).catch(() => {
      // A failed cosmetic PATCH is disposable; back off before any latest pending snapshot.
      this.backoffUntil = this.now() + STREAM_INTERVAL_MS
    }).finally(() => {
      this.inFlight = false
      if (this.active && this.dirty) {
        this.request(false)
      }
    })
  }
}
