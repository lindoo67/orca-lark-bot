import type {
  LarkIncomingMessage,
  LarkMessageHandler,
  LarkMessageItem,
  LarkThreadListParams,
  LarkThreadListResult,
  LarkReceiveTarget,
  LarkReplyResult,
  LarkResourceDownloadParams,
  LarkResourceStream,
  LarkResourceType,
  LarkStatusHandler,
  LarkTransport,
  LarkTransportStatus
} from './lark/types'
import { ResourceTooLargeError } from './lark/file-download'

export type MockResourcePayload =
  | string
  | Uint8Array
  | {
      data: string | Uint8Array
      contentType?: string
      contentDisposition?: string
      /** Omit (`null`) to simulate chunked transfer without a Content-Length header. */
      contentLength?: number | null
      chunkSize?: number
    }

export interface RecordedResourceDownload {
  messageId: string
  fileKey: string
  type: LarkResourceType
  maxBytes?: number
}

export interface RecordedCardReply {
  replyMessageId: string
  targetMessageId: string
  card: Record<string, unknown>
  replyInThread: boolean
  threadId?: string
  uuid?: string
}

export interface RecordedCardSend {
  sentMessageId: string
  chatId: string
  card: Record<string, unknown>
  uuid?: string
}

export interface RecordedCardPatch {
  messageId: string
  card: Record<string, unknown>
}

export interface RecordedTextReply {
  replyMessageId: string
  targetMessageId: string
  text: string
  replyInThread: boolean
  uuid?: string
}

export interface RecordedSentCard {
  messageId: string
  target: LarkReceiveTarget
  card: Record<string, unknown>
  uuid?: string
}

export interface RecordedReaction {
  action: 'add' | 'delete'
  messageId: string
  emojiType?: string
  reactionId?: string
}

/**
 * Deterministic in-memory Feishu transport for offline unit and integration tests.
 */
export class MockLarkTransport implements LarkTransport {
  readonly kind = 'mock' as const
  readonly cardReplies: RecordedCardReply[] = []
  readonly cardSends: RecordedCardSend[] = []
  readonly cardPatches: RecordedCardPatch[] = []
  readonly textReplies: RecordedTextReply[] = []
  readonly reactions: RecordedReaction[] = []
  readonly failThreadReplyForMessageIds = new Set<string>()
  readonly failPatchForMessageIds = new Set<string>()
  readonly sentCards: RecordedSentCard[] = []
  readonly listThreadCalls: LarkThreadListParams[] = []
  readonly threadLookup = new Map<string, LarkThreadListResult | Error | ((params: LarkThreadListParams) => Promise<LarkThreadListResult>)>()
  readonly getMessageCalls: string[] = []
  /** Scripted `getMessage` results keyed by message_id; an `Error` value is thrown. Missing ids throw. */
  readonly messageLookup = new Map<string, LarkMessageItem[] | Error>()
  readonly downloadResourceCalls: RecordedResourceDownload[] = []
  /**
   * Scripted `downloadMessageResource` payloads keyed by `${messageId}:${fileKey}` or `${fileKey}`.
   * Values may be raw string/bytes, metadata objects, `Error` instances, or custom async handlers.
   */
  readonly resourceLookup = new Map<
    string,
    MockResourcePayload | Error | ((params: LarkResourceDownloadParams) => Promise<LarkResourceStream>)
  >()
  /** Receive ids (chat_id / open_id) whose `sendCard` should fail. */
  readonly failSendCardForReceiveIds = new Set<string>()
  readonly failReplyForMessageIds = new Set<string>()

  private onMessage?: LarkMessageHandler
  private onStatus?: LarkStatusHandler
  private seq = 0
  private status: LarkTransportStatus

  constructor(options?: { botOpenId?: string; botName?: string }) {
    this.status = {
      state: 'offline',
      since: Date.now(),
      transportKind: 'mock',
      botOpenId: options?.botOpenId ?? 'ou_bot_demo',
      botName: options?.botName ?? 'MyBot'
    }
  }

  getStatus(): LarkTransportStatus {
    return { ...this.status }
  }

  async start(onMessage: LarkMessageHandler, onStatus?: LarkStatusHandler, onCardAction?: import('./lark/types').LarkCardActionHandler): Promise<void> {
    this.onCardAction = onCardAction
    this.onMessage = onMessage
    this.onStatus = onStatus
    this.status = {
      ...this.status,
      state: 'connected',
      since: Date.now(),
      error: undefined
    }
    this.onStatus?.(this.getStatus())
  }

  async stop(): Promise<void> {
    this.status = {
      ...this.status,
      state: 'offline',
      since: Date.now()
    }
    this.onStatus?.(this.getStatus())
  }

  /** Emits a transport-managed connection state change (e.g. an internal reconnect). */
  simulateStatus(state: LarkTransportStatus['state'], error?: string): void {
    this.status = { ...this.status, state, since: Date.now(), error }
    this.onStatus?.(this.getStatus())
  }

  private onCardAction?: import('./lark/types').LarkCardActionHandler
  async simulateCardAction(action: import('./lark/types').LarkCardAction) {
    if (!this.onCardAction) throw new Error('Card handler not started')
    return this.onCardAction(action)
  }
  async getDriveFileMeta(fileToken: string) { return { fileName: fileToken } }
  async downloadDriveFile(params: { fileToken: string; maxBytes?: number; signal?: AbortSignal }) {
    return this.downloadMessageResource({ ...params, messageId: 'drive', fileKey: params.fileToken, type: 'file' })
  }
  async simulateIncoming(msg: LarkIncomingMessage): Promise<void> {
    this.status = { ...this.status, lastEventAt: Date.now() }
    this.onStatus?.(this.getStatus())
    if (!this.onMessage) {
      throw new Error('MockLarkTransport has not been started')
    }
    // Tests observe the whole pipeline: wait for Phase 2 as well.
    const accepted = await this.onMessage(msg)
    await accepted?.completion
  }

  async addReaction(messageId: string, emojiType: string): Promise<string | null> {
    const reactionId = `rx_${++this.seq}`
    this.reactions.push({ action: 'add', messageId, emojiType, reactionId })
    return reactionId
  }

  async deleteReaction(messageId: string, reactionId: string): Promise<void> {
    this.reactions.push({ action: 'delete', messageId, reactionId })
  }

  async replyCard(params: {
    messageId: string
    card: Record<string, unknown>
    replyInThread: boolean
    uuid?: string
  }): Promise<LarkReplyResult> {
    if (this.failReplyForMessageIds.has(params.messageId)) {
      throw new Error(`Simulated replyCard failure (message recalled) for ${params.messageId}`)
    }
    const replyMessageId = `om_card_${++this.seq}`
    const shouldFallback =
      params.replyInThread && this.failThreadReplyForMessageIds.has(params.messageId)
    const repliedInThread = params.replyInThread && !shouldFallback
    const threadId = repliedInThread ? `omt_reply_${params.messageId}` : undefined
    this.cardReplies.push({
      replyMessageId,
      targetMessageId: params.messageId,
      card: structuredClone(params.card),
      replyInThread: repliedInThread,
      threadId,
      uuid: params.uuid
    })
    return { messageId: replyMessageId, threadId, repliedInThread }
  }

  async patchCard(messageId: string, card: Record<string, unknown>): Promise<void> {
    if (this.failPatchForMessageIds.has(messageId)) {
      throw new Error(`Simulated patchCard failure for ${messageId}`)
    }
    this.cardPatches.push({ messageId, card: structuredClone(card) })
  }

  async replyText(params: {
    messageId: string
    text: string
    replyInThread: boolean
    uuid?: string
  }): Promise<LarkReplyResult> {
    const replyMessageId = `om_text_${++this.seq}`
    this.textReplies.push({
      replyMessageId,
      targetMessageId: params.messageId,
      text: params.text,
      replyInThread: params.replyInThread,
      uuid: params.uuid
    })
    return { messageId: replyMessageId, repliedInThread: params.replyInThread }
  }

  async listThreadMessages(params: LarkThreadListParams): Promise<LarkThreadListResult> {
    params.signal?.throwIfAborted()
    this.listThreadCalls.push({ ...params })
    const result = this.threadLookup.get(params.pageToken ?? params.threadId)
    if (result instanceof Error) throw result
    if (typeof result === 'function') return result(params)
    return structuredClone(result ?? { items: [], hasMore: false })
  }

  async getMessage(messageId: string): Promise<LarkMessageItem[]> {
    this.getMessageCalls.push(messageId)
    const scripted = this.messageLookup.get(messageId)
    if (scripted instanceof Error) throw scripted
    if (!scripted) throw new Error(`Simulated getMessage 404 for ${messageId}`)
    return structuredClone(scripted)
  }

  async sendCard(params: {
    target: LarkReceiveTarget
    card: Record<string, unknown>
    uuid?: string
  }): Promise<{ messageId: string }> {
    if (this.failSendCardForReceiveIds.has(params.target.receiveId)) {
      throw new Error(`Simulated sendCard failure for ${params.target.receiveIdType}`)
    }
    const messageId = `om_dm_${++this.seq}`
    this.sentCards.push({ messageId, target: { ...params.target }, card: structuredClone(params.card), uuid: params.uuid })
    if (params.target.receiveIdType === 'chat_id') {
      // chat_id view of the same sends (proactive notify / late-result fallbacks).
      this.cardSends.push({
        sentMessageId: messageId,
        chatId: params.target.receiveId,
        card: structuredClone(params.card),
        uuid: params.uuid
      })
    }
    return { messageId }
  }

  async downloadMessageResource(params: LarkResourceDownloadParams): Promise<LarkResourceStream> {
    params.signal?.throwIfAborted()
    this.downloadResourceCalls.push({
      messageId: params.messageId,
      fileKey: params.fileKey,
      type: params.type,
      maxBytes: params.maxBytes
    })
    const scripted =
      this.resourceLookup.get(`${params.messageId}:${params.fileKey}`) ??
      this.resourceLookup.get(params.fileKey)
    if (!scripted) {
      throw new Error(`Simulated downloadMessageResource 404 for ${params.messageId}/${params.fileKey}`)
    }
    if (scripted instanceof Error) throw scripted
    if (typeof scripted === 'function') return scripted(params)

    const normalized =
      typeof scripted === 'string' || scripted instanceof Uint8Array ? { data: scripted } : scripted
    const bytes =
      typeof normalized.data === 'string'
        ? new TextEncoder().encode(normalized.data)
        : normalized.data
    const contentLength =
      normalized.contentLength === null
        ? undefined
        : (normalized.contentLength ?? bytes.byteLength)

    if (params.maxBytes !== undefined && contentLength !== undefined && contentLength > params.maxBytes) {
      throw new ResourceTooLargeError(params.maxBytes, contentLength)
    }

    const step = Math.max(1, normalized.chunkSize ?? bytes.byteLength)
    let offset = 0
    return {
      contentLength,
      contentType: normalized.contentType,
      contentDisposition: normalized.contentDisposition,
      body: new ReadableStream<Uint8Array>({
        pull(ctrl) {
          params.signal?.throwIfAborted()
          if (offset >= bytes.byteLength) {
            ctrl.close()
            return
          }
          const end = Math.min(bytes.byteLength, offset + step)
          ctrl.enqueue(bytes.subarray(offset, end))
          offset = end
        }
      })
    }
  }
}
