import {
  DEFAULT_FILE_DOWNLOAD_TIMEOUT_SEC,
  type ConnectionState,
  type FeishuChatType
} from '../types'

export interface LarkMention {
  key: string
  openId?: string
  name?: string
}

export interface LarkIncomingMessage {
  eventId?: string
  messageId: string
  chatId: string
  chatType: FeishuChatType
  rootId?: string
  parentId?: string
  threadId?: string
  senderOpenId: string
  senderType: string
  senderName?: string
  messageType: string
  rawContent: string
  text: string
  mentions: LarkMention[]
  createTimeMs: number
}

export interface LarkReplyResult {
  messageId: string
  threadId?: string
  repliedInThread: boolean
}

/**
 * One item returned by `GET /open-apis/im/v1/messages/:message_id`. For a `merge_forward`
 * message Feishu returns the message itself followed by its children (`upper_message_id`).
 */
export interface LarkMessageItem {
  rootId?: string
  parentId?: string
  threadId?: string
  chatId?: string
  messageId: string
  msgType: string
  content: string
  createTimeMs: number
  senderId?: string
  senderType?: string
  upperMessageId?: string
  deleted?: boolean
  mentions?: LarkMention[]
}

/** Destination for a fresh (non-reply) message: a chat_id or a user's open_id. */
export interface LarkReceiveTarget {
  receiveIdType: 'chat_id' | 'open_id'
  receiveId: string
}

export interface LarkBotInfo {
  openId?: string
  appName?: string
}

export interface LarkTransportStatus {
  state: ConnectionState
  since: number
  lastEventAt?: number
  error?: string
  transportKind: 'none' | 'direct' | 'node-sdk' | 'mock'
  botOpenId?: string
  botName?: string
}

/** Reply idempotency uuid for the non-thread fallback attempt, kept within Feishu's 50-char cap. */
export function fallbackReplyUuid(uuid: string | undefined): string | undefined {
  return uuid ? `${uuid.slice(0, 47)}-fb` : undefined
}

/** Default deadline for one Feishu HTTP operation (auth, send, patch, lookup, bot info). */
export const FEISHU_HTTP_TIMEOUT_MS = 10_000
/** Default deadline for binary resource streaming downloads (`im/v1/messages/:id/resources/:key`). */
export const FEISHU_RESOURCE_TIMEOUT_MS = DEFAULT_FILE_DOWNLOAD_TIMEOUT_SEC * 1000
/** Tighter budget for the startup identity lookup (`bot/v3/info`) on both adapters. */
export const BOT_INFO_TIMEOUT_MS = 5_000

export type LarkResourceType = 'file' | 'image'

export interface LarkResourceDownloadParams {
  messageId: string
  fileKey: string
  type: LarkResourceType
  /** Optional byte limit checked up front against Content-Length before streaming. */
  maxBytes?: number
  /**
   * Per-resource download timeout in ms.
   * Positive (> 0): timeout after `timeoutMs` ms.
   * `0`, negative (`-1`), or `null`: unlimited (disables `AbortSignal.timeout`).
   * `undefined`: defaults to `FEISHU_RESOURCE_TIMEOUT_MS`.
   */
  timeoutMs?: number | null
  signal?: AbortSignal
}

export interface LarkResourceStream {
  body: ReadableStream<Uint8Array>
  contentLength?: number
  contentType?: string
  contentDisposition?: string
}

/**
 * Resolves once the event is durably accepted (Phase 1: guard, dedupe claim, request record; no
 * network I/O). Transports ACK the event only after that, and a rejection means "not accepted,
 * let Feishu redeliver". `completion` is the asynchronous Phase 2 (Feishu sends, context lookup,
 * Bot dispatch), which must not delay the ACK.
 */
export type LarkMessageHandler = (
  msg: LarkIncomingMessage
) => void | Promise<void | { completion?: Promise<unknown> }>
export type LarkStatusHandler = (status: LarkTransportStatus) => void

export interface LarkThreadListParams {
  threadId: string
  sortType?: 'ByCreateTimeAsc' | 'ByCreateTimeDesc'
  pageSize?: number
  pageToken?: string
  signal?: AbortSignal
}

export interface LarkThreadListResult {
  items: LarkMessageItem[]
  hasMore: boolean
  pageToken?: string
}

export interface LarkCardAction {
  eventId: string
  appId: string
  tenantKey?: string
  operatorOpenId: string
  messageId: string
  chatId: string
  tag: string
  name?: string
  value: Record<string, unknown>
  formValue?: Record<string, unknown>
}
export interface LarkCardActionResponse {
  toast?: { type: 'success' | 'info' | 'warning' | 'error'; content: string }
  card?: { type: 'raw'; data: Record<string, unknown> }
}
export type LarkCardActionHandler = (action: LarkCardAction) => Promise<{ response: LarkCardActionResponse; completion?: Promise<unknown> }>
/** SDK supplies flattened events; direct websocket supplies a schema 2.0 envelope. */
export function normalizeCardAction(data: unknown): LarkCardAction {
  const raw = data as Record<string, any>
  const e = raw.event ?? raw
  const h = raw.header ?? raw
  return { eventId: h.event_id ?? '', appId: h.app_id ?? e.app_id ?? '', tenantKey: h.tenant_key,
    operatorOpenId: e.operator?.open_id ?? e.operator?.operator_id?.open_id ?? '',
    messageId: e.context?.open_message_id ?? '', chatId: e.context?.open_chat_id ?? '',
    tag: e.action?.tag ?? '', name: e.action?.name, value: e.action?.value ?? {}, formValue: e.action?.form_value }
}
export interface LarkTransport {
  downloadDriveFile?(params: { fileToken: string; maxBytes?: number; signal?: AbortSignal; timeoutMs?: number | null }): Promise<LarkResourceStream>
  getDriveFileMeta?(fileToken: string): Promise<{ fileName?: string; sizeBytes?: number }>

  listThreadMessages?(params: LarkThreadListParams): Promise<LarkThreadListResult>
  readonly kind: 'direct' | 'node-sdk' | 'mock'
  start(onMessage: LarkMessageHandler, onStatus?: LarkStatusHandler, onCardAction?: import('./types').LarkCardActionHandler): Promise<void>
  stop(): Promise<void>
  getStatus(): LarkTransportStatus
  addReaction(messageId: string, emojiType: string): Promise<string | null>
  deleteReaction(messageId: string, reactionId: string): Promise<void>
  replyCard(params: {
    messageId: string
    card: Record<string, unknown>
    replyInThread: boolean
    uuid?: string
  }): Promise<LarkReplyResult>
  patchCard(messageId: string, card: Record<string, unknown>): Promise<void>
  replyText(params: {
    messageId: string
    text: string
    replyInThread: boolean
    uuid?: string
  }): Promise<LarkReplyResult>
  /**
   * `GET /open-apis/im/v1/messages/:message_id`; throws on API / permission errors.
   * `signal` cancels the lookup (or refuses to start it) once the context deadline passes.
   */
  getMessage(messageId: string, signal?: AbortSignal): Promise<LarkMessageItem[]>
  /** `POST /open-apis/im/v1/messages?receive_id_type=...` with an interactive card. */
  sendCard(params: {
    target: LarkReceiveTarget
    card: Record<string, unknown>
    uuid?: string
  }): Promise<{ messageId: string }>
  /**
   * `GET /open-apis/im/v1/messages/:message_id/resources/:file_key?type=file|image`.
   * Requires tenant scope `im:resource`. Throws on API / permission / size errors.
   */
  downloadMessageResource?(params: LarkResourceDownloadParams): Promise<LarkResourceStream>
}
