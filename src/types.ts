/** Default seconds before an unanswered Bot request times out (10 minutes). */
export const DEFAULT_REQUEST_TIMEOUT_SEC = 600
export const MIN_REQUEST_TIMEOUT_SEC = 5
export const MAX_REQUEST_TIMEOUT_SEC = 3600

/** Supplemental cloud/share file limit in MiB; 0 and -1 disable the limit. */
export const DEFAULT_CLOUD_FILE_MAX_SIZE_MB = 500
export function validateCloudFileMaxSizeMb(value: unknown): { ok: true; value: number } | { ok: false; error: string } {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value
  return typeof n === 'number' && Number.isInteger(n) && n >= -1 && n <= 10240
    ? { ok: true, value: n } : { ok: false, error: 'cloudFileMaxSizeMb 必须为 -1、0 或 1..10240 MB' }
}
export function validateAllowedLocalShareDirs(value: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof value !== 'string' || /[\u0000-\u0009\u000b-\u001f\u007f]/.test(value)) return { ok: false, error: '共享目录白名单不可包含控制字符' }
  const dirs = value.split(/[,\n]/).map(v => v.trim()).filter(Boolean)
  const normalized: string[] = []
  for (const dir of dirs) {
    if (!(dir.startsWith('/') || /^[A-Za-z]:[\\/]/.test(dir)) || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(dir)) {
      return { ok: false, error: '共享目录必须为绝对目录，禁止系统根目录和 ..' }
    }
    // Keep this normalization browser-safe: types.ts is also imported by the panel.
    // Absolute paths need no cwd resolution; removing empty and dot segments normalizes them.
    const portable = dir.replace(/\\/g, '/')
    const drive = /^[A-Za-z]:\//.test(portable) ? portable.slice(0, 2) : ''
    const segments = portable.slice(drive.length).split('/').filter(part => part && part !== '.')
    const path = `${drive}/${segments.join('/')}`
    if (segments.length === 0 || /^\/(?:etc|proc|sys|dev|root|boot|bin|sbin|lib|lib64|usr|var|home|tmp)$/i.test(path) ||
        segments.some(part => /^(?:\.orca|\.ssh|\.gnupg)$/i.test(part)) ||
        segments.some((part, index) => part.toLowerCase() === '.config' && segments[index + 1]?.toLowerCase() === 'orca')) {
      return { ok: false, error: '共享目录禁止系统根目录及 Orca、SSH、GnuPG 敏感目录' }
    }
    normalized.push(path)
  }
  return { ok: true, value: normalized.join('\n') }
}
/** Default single-file IM download limit in MiB. */
export const DEFAULT_FILE_MAX_SIZE_MB = 20
export const MIN_FILE_MAX_SIZE_MB = 1
export const MAX_FILE_MAX_SIZE_MB = 100

/** Default local retention window for downloaded Feishu attachments in days (0 disables cleanup). */
export const DEFAULT_FILE_RETENTION_DAYS = 7
export const MIN_FILE_RETENTION_DAYS = 0
export const MAX_FILE_RETENTION_DAYS = 365

/** Default single-file download timeout in seconds (0 or -1 disables the single-file timeout). */
export const DEFAULT_FILE_DOWNLOAD_TIMEOUT_SEC = 120
export const MIN_FILE_DOWNLOAD_TIMEOUT_SEC = -1
export const MAX_FILE_DOWNLOAD_TIMEOUT_SEC = 3600

/** Default total attachment + context download timeout in seconds (0 or -1 disables the total timeout). */
export const DEFAULT_FILE_CONTEXT_TIMEOUT_SEC = 180
export const MIN_FILE_CONTEXT_TIMEOUT_SEC = -1
export const MAX_FILE_CONTEXT_TIMEOUT_SEC = 3600

/** Display label for the default private download directory when `fileDownloadDir` is empty. */
export const DEFAULT_FILE_DOWNLOAD_DIR_DISPLAY = '~/.orca-lark-bot-bridge/downloads'

/**
 * Validates a request timeout coming from the panel / bridge.updateSettings.
 * Returns the integer seconds, or an error message when it is not an integer within range.
 */
export function validateRequestTimeoutSec(
  value: unknown
): { ok: true; value: number } | { ok: false; error: string } {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value.trim()) : value
  if (typeof num !== 'number' || !Number.isInteger(num)) {
    return { ok: false, error: `requestTimeoutSec must be an integer between ${MIN_REQUEST_TIMEOUT_SEC} and ${MAX_REQUEST_TIMEOUT_SEC}` }
  }
  if (num < MIN_REQUEST_TIMEOUT_SEC || num > MAX_REQUEST_TIMEOUT_SEC) {
    return { ok: false, error: `requestTimeoutSec must be between ${MIN_REQUEST_TIMEOUT_SEC} and ${MAX_REQUEST_TIMEOUT_SEC} seconds (got ${num})` }
  }
  return { ok: true, value: num }
}

export function validateFileMaxSizeMb(
  value: unknown
): { ok: true; value: number } | { ok: false; error: string } {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value.trim()) : value
  if (typeof num !== 'number' || !Number.isInteger(num)) {
    return { ok: false, error: `fileMaxSizeMb must be an integer between ${MIN_FILE_MAX_SIZE_MB} and ${MAX_FILE_MAX_SIZE_MB}` }
  }
  if (num < MIN_FILE_MAX_SIZE_MB || num > MAX_FILE_MAX_SIZE_MB) {
    return { ok: false, error: `fileMaxSizeMb must be between ${MIN_FILE_MAX_SIZE_MB} and ${MAX_FILE_MAX_SIZE_MB} MB (got ${num})` }
  }
  return { ok: true, value: num }
}

export function validateFileRetentionDays(
  value: unknown
): { ok: true; value: number } | { ok: false; error: string } {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value.trim()) : value
  if (typeof num !== 'number' || !Number.isInteger(num)) {
    return { ok: false, error: `fileRetentionDays must be an integer between ${MIN_FILE_RETENTION_DAYS} and ${MAX_FILE_RETENTION_DAYS}` }
  }
  if (num < MIN_FILE_RETENTION_DAYS || num > MAX_FILE_RETENTION_DAYS) {
    return { ok: false, error: `fileRetentionDays must be between ${MIN_FILE_RETENTION_DAYS} and ${MAX_FILE_RETENTION_DAYS} days (got ${num})` }
  }
  return { ok: true, value: num === 0 ? 0 : num }
}

export function validateFileDownloadTimeoutSec(
  value: unknown
): { ok: true; value: number } | { ok: false; error: string } {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value.trim()) : value
  if (typeof num !== 'number' || !Number.isInteger(num)) {
    return {
      ok: false,
      error: `fileDownloadTimeoutSec must be an integer between ${MIN_FILE_DOWNLOAD_TIMEOUT_SEC} and ${MAX_FILE_DOWNLOAD_TIMEOUT_SEC}`
    }
  }
  if (num < MIN_FILE_DOWNLOAD_TIMEOUT_SEC || num > MAX_FILE_DOWNLOAD_TIMEOUT_SEC) {
    return {
      ok: false,
      error: `fileDownloadTimeoutSec must be between ${MIN_FILE_DOWNLOAD_TIMEOUT_SEC} and ${MAX_FILE_DOWNLOAD_TIMEOUT_SEC} seconds (got ${num})`
    }
  }
  return { ok: true, value: num === 0 ? 0 : num }
}

export function validateFileContextTimeoutSec(
  value: unknown
): { ok: true; value: number } | { ok: false; error: string } {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value.trim()) : value
  if (typeof num !== 'number' || !Number.isInteger(num)) {
    return {
      ok: false,
      error: `fileContextTimeoutSec must be an integer between ${MIN_FILE_CONTEXT_TIMEOUT_SEC} and ${MAX_FILE_CONTEXT_TIMEOUT_SEC}`
    }
  }
  if (num < MIN_FILE_CONTEXT_TIMEOUT_SEC || num > MAX_FILE_CONTEXT_TIMEOUT_SEC) {
    return {
      ok: false,
      error: `fileContextTimeoutSec must be between ${MIN_FILE_CONTEXT_TIMEOUT_SEC} and ${MAX_FILE_CONTEXT_TIMEOUT_SEC} seconds (got ${num})`
    }
  }
  return { ok: true, value: num === 0 ? 0 : num }
}

/**
 * Pure validation for custom download directory paths (safe to call in both panel and worker).
 * Empty string selects the default `~/.orca-lark-bot-bridge/downloads`; custom paths must be
 * absolute (`/abs/path`, `~/sub/dir`, or `C:\abs\path`), never a bare root, and contain no `..`.
 */
export function validateFileDownloadDir(
  value: unknown
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof value !== 'string') {
    return { ok: false, error: 'fileDownloadDir must be a string' }
  }
  const trimmed = value.trim()
  if (trimmed === '') {
    return { ok: true, value: '' }
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    return { ok: false, error: 'fileDownloadDir must not contain control characters' }
  }
  const isPosixAbs = trimmed.startsWith('/')
  const isHomeRel = trimmed.startsWith('~/')
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(trimmed)
  if (!isPosixAbs && !isHomeRel && !isWinAbs) {
    return { ok: false, error: 'fileDownloadDir must be an absolute path (or empty for default)' }
  }
  if (
    /^\/+$/.test(trimmed) ||
    /^~\/+$/.test(trimmed) ||
    /^[A-Za-z]:[\\/]+$/.test(trimmed)
  ) {
    return { ok: false, error: 'fileDownloadDir cannot be the filesystem or home root directory' }
  }
  if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(trimmed)) {
    return { ok: false, error: 'fileDownloadDir must not contain ".." segments' }
  }
  return { ok: true, value: trimmed }
}

/**
 * Pure validation for custom Orca CLI executable path (`orcaCliPath`, used in `orca-cli` mode).
 * Empty string selects automatic probing (`linux-orca-cli-shim`, AppImage `orca-ide`, macOS app
 * bundle, `~/.local/bin/orca-ide`); custom paths must be an absolute executable file path
 * (`/abs/bin/orca-ide`, `~/.local/bin/orca-ide`, or `C:\abs\orca.cmd`) without `..` segments.
 */
export function validateOrcaCliPath(
  value: unknown
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof value !== 'string') {
    return { ok: false, error: 'orcaCliPath must be a string' }
  }
  const trimmed = value.trim()
  if (trimmed === '') {
    return { ok: true, value: '' }
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    return { ok: false, error: 'orcaCliPath must not contain control characters' }
  }
  const isPosixAbs = trimmed.startsWith('/')
  const isHomeRel = trimmed.startsWith('~/')
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(trimmed)
  if (!isPosixAbs && !isHomeRel && !isWinAbs) {
    return { ok: false, error: 'orcaCliPath must be an absolute executable path (or empty for auto-detect)' }
  }
  if (/[\\/]$/.test(trimmed)) {
    return { ok: false, error: 'orcaCliPath must point to the executable file, not a directory' }
  }
  if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(trimmed)) {
    return { ok: false, error: 'orcaCliPath must not contain ".." segments' }
  }
  return { ok: true, value: trimmed }
}

export type BridgeRequestStatus =
  | 'awaiting_input'
  | 'resuming'
  | 'received'
  | 'dispatched'
  | 'completed'
  | 'failed'
  | 'timeout'
  | 'posted'

export type BridgeRequestOutcome = 'completed' | 'failed' | 'timeout'

/**
 * `request`: a Feishu message that woke an Orca Bot (bound to `request_id`).
 * `notify`: a proactive Bot -> Feishu push via `lark_bridge_notify` (bound to `conversation_key` only).
 */
export type BridgeRecordKind = 'request' | 'notify'

export type FeishuChatType = 'p2p' | 'group'

export type TransportMode = 'auto' | 'direct' | 'node-sdk'

/** How Feishu messages reach the target Orca Bot: per-topic Orca CLI chat reuse or legacy webhook.call. */
export type DispatchMode = 'orca-cli' | 'webhook'

export function isDispatchMode(value: unknown): value is DispatchMode {
  return value === 'orca-cli' || value === 'webhook'
}

/** Where group-originated request cards go: the group thread (default) or the Owner's private DM. */
export type GroupReplyMode = 'in-place' | 'owner-dm'

export function isGroupReplyMode(value: unknown): value is GroupReplyMode {
  return value === 'in-place' || value === 'owner-dm'
}

export type ConnectionState =
  | 'unconfigured'
  | 'offline'
  | 'connecting'
  | 'connected'
  | 'error'

export interface BridgeSettings {
  appId: string
  domain: string
  targetBot: string
  dispatchMode: DispatchMode
  /** Optional custom path to Orca CLI executable (e.g. `/home/ubuntu/.local/bin/orca-ide`); empty auto-detects. */
  orcaCliPath: string
  webhookUrl: string
  botRoutes: string
  allowedChatIds: string
  transportMode: TransportMode
  callbackPort: number
  requestTimeoutSec: number
  autoConnect: boolean
  /** Owner may trigger `/<BotName>` in allowed groups without @bot (needs scope `im:message.group_msg`). */
  allowGroupPrefixWithoutMention: boolean
  groupReplyMode: GroupReplyMode
  /** Automatically download inbound Feishu files/images (`im:resource`) to local read-only files. */
  fileDownloadEnabled: boolean
  /** Custom absolute download directory; empty string uses `~/.orca-lark-bot-bridge/downloads`. */
  fileDownloadDir: string
  /** Supplemental cloud/share ceiling in MiB (-1/0 unlimited, default 500). */
  cloudFileMaxSizeMb: number
  /** Comma/newline separated absolute directory whitelist; empty disables local paths. */
  allowedLocalShareDirs: string
  /** Per-file IM download ceiling in MiB (1..100, default 20). */
  fileMaxSizeMb: number
  /** Single-file download timeout in seconds (-1..3600, default 120; 0 or -1 disables timeout). */
  fileDownloadTimeoutSec: number
  /** Overall context + attachment download timeout in seconds (-1..3600, default 180; 0 or -1 disables timeout). */
  fileContextTimeoutSec: number
  /** Days to keep downloaded files before automatic cleanup (0..365, 0 disables cleanup). */
  fileRetentionDays: number
}

export interface BotRouteEntry {
  /** Route trigger token or short alias (for example `Volt` or `充电专家 Volt`). */
  name: string
  /** Resolved local Orca Bot name when `name` is a short alias (defaults to `name`). */
  targetBot?: string
  webhookUrl: string
  isDefault: boolean
}

export interface BotRouteSummary {
  name: string
  /** Present when `name` is a short alias pointing to a distinct local Orca Bot name. */
  targetBot?: string
  webhookConfigured: boolean
  webhookUrlPreview: string
  isDefault: boolean
}

export interface ProgressEntry {
  at: number
  stage?: string
  text: string
}

export interface OversizedFile {
  slot: number
  messageId: string
  resourceType: 'file' | 'image'
  fileKey: string
  fileName: string
  actualBytes?: number
  maxBytes: number
  kindLabel: string
  location: string
  status?: 'ready' | 'failed'
  inputValue?: string
  error?: string
  localPath?: string
}
export interface BridgeRequestRecord {
  waitDeadlineAt?: number
  revision?: number
  nonce?: string
  oversizedFiles?: OversizedFile[]
  resumeContext?: { frozenPrompt: string; msg: import('./lark/types').LarkIncomingMessage; decision: Record<string, unknown>; attachmentConversationKey: string; sessionAliasKeys: string[]; fetchedItems: {createTimeMs: number; messageId: string}[] }

  requestId: string
  /** Absent on records persisted before proactive notify existed; treated as `request`. */
  kind?: BridgeRecordKind
  messageId: string
  chatId: string
  chatType: FeishuChatType
  rootId?: string
  parentId?: string
  threadId?: string
  conversationKey: string
  senderOpenId: string
  senderName?: string
  rawText: string
  promptText: string
  targetBot: string
  status: BridgeRequestStatus
  outcome?: BridgeRequestOutcome
  progressMessageId?: string
  prepNote?: string
  replyMessageId?: string
  repliedInThread?: boolean
  reactionId?: string
  /** Present when a group request is answered privately in the Owner DM (`groupReplyMode: owner-dm`). */
  ownerDm?: { chatId?: string; openId: string }
  progressHistory: ProgressEntry[]
  finalAnswer?: string
  errorMessage?: string
  /** Set while a terminal result could not be delivered to Feishu yet (retried on reconnect). */
  deliveryError?: string
  /** Set when complete/fail arrived after the request timed out and was posted as a new message. */
  deliveredLate?: boolean
  createdAt: number
  updatedAt: number
  dispatchedAt?: number
  completedAt?: number
  postedAt?: number
  deadlineAt: number
}

export interface ConversationBinding {
  conversationKey: string
  tenantAppScope: string
  chatId: string
  chatType: FeishuChatType
  threadOrRootId: string
  targetBot: string
  lastRequestId: string
  lastMessageId: string
  createdAt: number
  updatedAt: number
}

/** Persisted per-topic Orca Chat reuse mapping (`conversationKey -> { chatId, botName, updatedAt }`). */
export interface OrcaChatSession {
  lastSyncedCreateTimeMs?: number
  lastSyncedMessageId?: string
  chatId: string
  botName: string
  updatedAt: number
}

export interface OrcaChatSessionRecord extends OrcaChatSession {
  conversationKey: string
}

export interface PendingPairingCode {
  code: string
  createdAt: number
  expiresAt: number
  attempts: number
  maxAttempts: number
}

export interface OwnerPairingState {
  ownerOpenId?: string
  ownerDmChatId?: string
  pairedAt?: number
  pendingCode?: PendingPairingCode
  /**
   * open_id of the person who confirmed one-click app creation. It is NOT an Owner: it only
   * becomes `ownerOpenId` when the first DM sender of the same app is exactly this open_id.
   */
  expectedOwnerOpenId?: string
  /** App the expectation belongs to; ignored for any other configured app. */
  expectedOwnerAppId?: string
  expectedOwnerSetAt?: number
  /** Last time a different account DMed the bot while the expectation was pending. */
  expectedOwnerMismatchAt?: number
}

export type AppRegistrationState = 'idle' | 'waiting' | 'succeeded' | 'failed' | 'cancelled'

/** One-click Feishu app creation progress, shown in the panel. Never carries secrets. */
export interface AppRegistrationSnapshot {
  state: AppRegistrationState
  /** Link to open and confirm (only while waiting). */
  verificationUrl?: string
  startedAt?: number
  expiresAt?: number
  brand?: 'feishu' | 'lark'
  /** Created App ID (succeeded). */
  appId?: string
  /** Whether the creator's open_id was returned and stored as the expected Owner. */
  ownerPrebound?: boolean
  /** Pre-filled link to add missing scopes/events to the created app. */
  followUpUrl?: string
  /** Developer console page of the created app. */
  consoleUrl?: string
  errorCode?: string
  error?: string
  finishedAt?: number
}

/** Facts the setup wizard needs from the worker runtime. */
export interface SetupSnapshot {
  /** Plugin folder as seen by the running worker, or null when it could not be verified. */
  pluginDir: string | null
  /** Absolute path of scripts/mcp-bridge.mjs, or null when unresolved. */
  mcpBridgePath: string | null
  pluginDirSource: 'module' | 'cwd' | 'unresolved'
  /** Last time the Bot's MCP bridge reached the authenticated callback server. */
  mcpLastSeenAt?: number
}

/**
 * Masks a Feishu id (open_id / chat_id) for display surfaces such as the panel snapshot:
 * keeps the type prefix and last 4 characters (`ou_…f3a9`).
 */
export function maskFeishuId(id: string | undefined): string | undefined {
  if (!id) return id
  const prefix = /^[a-z]{2}_/i.test(id) ? id.slice(0, 3) : ''
  return `${prefix}…${id.slice(-4)}`
}

export interface ConnectionSnapshot {
  state: ConnectionState
  since: number
  lastEventAt?: number
  error?: string
  transportKind: 'none' | 'direct' | 'node-sdk' | 'mock'
  callbackUrl?: string
  runtimeFilePath?: string
  botOpenId?: string
  botName?: string
}

export interface RequestSummary {
  requestId: string
  kind: BridgeRecordKind
  messageId: string
  chatId: string
  chatType: FeishuChatType
  threadId?: string
  conversationKey: string
  targetBot: string
  senderName?: string
  status: BridgeRequestStatus
  outcome?: BridgeRequestOutcome
  repliedToOwnerDm?: boolean
  promptSummary: string
  answerPreview?: string
  errorMessage?: string
  deliveryError?: string
  deliveredLate?: boolean
  createdAt: number
  updatedAt: number
}

export interface BridgeStats {
  totalRequests: number
  inFlight: number
  completed: number
  failedOrTimeout: number
  /** Proactive `lark_bridge_notify` pushes among the recent records. */
  notifications: number
  dedupedMessages: number
  bindingsCount: number
  /** Cached `conversationKey -> chatId` entries for Orca CLI session reuse. */
  chatSessionsCount?: number
}

export interface BridgeSnapshot {
  connection: ConnectionSnapshot
  targetBot: string
  dispatchMode: DispatchMode
  orcaCliPath: string
  appId: string
  domain: string
  hasAppSecret: boolean
  webhookConfigured: boolean
  webhookUrlPreview: string
  routes: BotRouteSummary[]
  allowedChatIds: string[]
  requestTimeoutSec: number
  allowGroupPrefixWithoutMention: boolean
  groupReplyMode: GroupReplyMode
  fileDownloadEnabled: boolean
  fileDownloadDir: string
  cloudFileMaxSizeMb: number
  allowedLocalShareDirs: string
  fileMaxSizeMb: number
  fileDownloadTimeoutSec: number
  fileContextTimeoutSec: number
  fileRetentionDays: number
  ownerPairing: OwnerPairingState
  recentRequests: RequestSummary[]
  stats: BridgeStats
  registration: AppRegistrationSnapshot
  setup: SetupSnapshot
}
