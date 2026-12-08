import { randomUUID } from 'node:crypto'
import type { CallbackOutcome } from './bot/callback-server'
import type { BotDispatcher } from './bot/webhook-dispatcher'
import {
  buildAppScope,
  buildConversationKey,
  evaluateIncomingMessage,
  evaluateNotifyTarget,
  generatePairingCode,
  parseAllowedChatIds,
  type NotifyTargetDecision
} from './guard'
import { buildWaitingInputCard, buildNoticeCard, buildNotifyCard, buildStageCard, type BuildProgressCardParams } from './lark/cards'
import {
  createRequestResourceDownloader,
  FILE_CONTEXT_TIMEOUT_MS,
  normalizeFileDownloadConfig
} from './lark/file-download'
import { buildMessageContext, composePromptWithContext, CONTEXT_LIMITS } from './lark/message-context'
import { downloadSupplement, preflightSupplement } from './lark/drive-download'
import { PreparationProgress } from './lark/preparation-progress'
import type { LarkIncomingMessage, LarkReplyResult, LarkTransport } from './lark/types'
import { maskWebhookUrl, resolveBotRoutes, summarizeBotRoutes } from './routes'
import type { BridgeStore } from './store'
import {
  maskFeishuId,
  type AppRegistrationSnapshot,
  type BridgeRequestRecord,
  type BridgeSettings,
  type BridgeSnapshot,
  type ConnectionSnapshot,
  type ConversationBinding,
  type OwnerPairingState,
  type RequestSummary,
  type SetupSnapshot
} from './types'

/** Retry delay when persisting a timeout outcome failed. */
const TIMEOUT_RETRY_MS = 30_000

const IDLE_REGISTRATION: AppRegistrationSnapshot = { state: 'idle' }
const UNRESOLVED_SETUP: SetupSnapshot = { pluginDir: null, mcpBridgePath: null, pluginDirSource: 'unresolved' }

export interface BridgeEngineOptions {
  store: BridgeStore
  getSettings: () => BridgeSettings
  hasAppSecret: () => boolean
  getTransport: () => LarkTransport | null
  getDispatcher: () => BotDispatcher
  getConnectionSnapshot: () => ConnectionSnapshot
  /** One-click app creation progress (worker-owned, in memory). */
  getRegistrationSnapshot?: () => AppRegistrationSnapshot
  /** Setup wizard facts (plugin folder, MCP bridge liveness). */
  getSetupSnapshot?: () => SetupSnapshot
  onSnapshotChanged?: (snapshot: BridgeSnapshot) => void
  onNotify?: (title: string, body: string) => void
  now?: () => number
  log?: (msg: string) => void
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Display name for a request: never a raw Feishu id (legacy records stored the open_id). */
function displaySenderName(name: string | undefined): string {
  const clean = name?.trim()
  if (!clean || /^o[nuc]_[A-Za-z0-9]/.test(clean)) return 'Owner'
  return clean
}

type DispatchDecision = Extract<ReturnType<typeof evaluateIncomingMessage>, { action: 'dispatch' }>

export interface IncomingResult {
  handled: boolean
  reason?: string
  requestId?: string
}

function summarize(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1)}…`
}

/** Where a Bot-initiated message lands: in-thread/quoted reply to an anchor message, or a plain chat message. */
interface NewMessageTarget {
  chatId: string
  anchorMessageId?: string
  replyInThread: boolean
}

/**
 * Deterministic Feishu <-> Orca Bot bridge state machine.
 *
 * State transitions:
 *   received -> dispatched -> completed -> posted
 *                          -> failed    -> posted
 *                          -> timeout   -> posted
 */
export class BridgeEngine {
  private readonly store: BridgeStore
  private readonly getSettings: () => BridgeSettings
  private readonly hasAppSecret: () => boolean
  private readonly getTransport: () => LarkTransport | null
  private readonly getDispatcher: () => BotDispatcher
  private readonly getConnectionSnapshot: () => ConnectionSnapshot
  private readonly getRegistrationSnapshot: () => AppRegistrationSnapshot
  private readonly getSetupSnapshot: () => SetupSnapshot
  private readonly onSnapshotChanged?: (snapshot: BridgeSnapshot) => void
  private readonly onNotify?: (title: string, body: string) => void
  private readonly now: () => number
  private readonly log: (msg: string) => void

  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private guardChain: Promise<unknown> = Promise.resolve()
  /** Per-request mutation queues: state transitions + card updates of one request never interleave. */
  private readonly requestChains = new Map<string, Promise<unknown>>()
  /**
   * Requests this process is still preparing (initial card, context lookup, webhook dispatch).
   * They cannot be timed out before dispatch; after a restart the set is empty, so genuinely
   * orphaned `received` records are still recovered by `initialize()` / sweeps.
   */
  private readonly preparingRequestIds = new Set<string>()
  private readonly preparationReporters = new Map<string, PreparationProgress>()
  /** request_ids whose late complete/fail is being posted, so concurrent retries cannot double-post. */
  private readonly lateDeliveries = new Set<string>()
  /** Cancelled on `dispose()` so any in-flight context/attachment download aborts cleanly on shutdown. */
  private readonly disposeController = new AbortController()

  constructor(options: BridgeEngineOptions) {
    this.store = options.store
    this.getSettings = options.getSettings
    this.hasAppSecret = options.hasAppSecret
    this.getTransport = options.getTransport
    this.getDispatcher = options.getDispatcher
    this.getConnectionSnapshot = options.getConnectionSnapshot
    this.getRegistrationSnapshot = options.getRegistrationSnapshot ?? (() => IDLE_REGISTRATION)
    this.getSetupSnapshot = options.getSetupSnapshot ?? (() => UNRESOLVED_SETUP)
    this.onSnapshotChanged = options.onSnapshotChanged
    this.onNotify = options.onNotify
    this.now = options.now ?? (() => Date.now())
    this.log = options.log ?? (() => undefined)
  }

  /** Restores persisted dedupe/bindings/owner/requests and reconciles in-flight timers. */
  async initialize(): Promise<void> {
    await this.store.load()
    const currentNow = this.now()
    for (const req of this.store.listAllRequests()) {
      if (req.status === 'resuming') {
        await this.store.updateRequest(req.requestId, cur => ({ ...cur, status: 'awaiting_input', revision: (cur.revision ?? 0) + 1, nonce: randomUUID(),
          oversizedFiles: cur.oversizedFiles?.map(f => f.status === 'ready' ? f : { ...f, status: 'failed', error: '下载被重启中断，请重试' }) }))
      }
      if (req.status === 'awaiting_input' || req.status === 'resuming' || req.status === 'dispatched' || req.status === 'received') {
        if (req.deadlineAt <= currentNow) {
          await this.handleTimeout(req.requestId)
        } else {
          this.scheduleTimeout(req.requestId, req.deadlineAt - currentNow)
        }
      }
    }
    this.emitSnapshot()
  }

  dispose(): void {
    for (const reporter of this.preparationReporters.values()) reporter.close()
    this.preparationReporters.clear()
    this.disposeController.abort()
    for (const timer of this.timers.values()) {
      clearTimeout(timer)
    }
    this.timers.clear()
  }

  private clearTimer(requestId: string): void {
    const timer = this.timers.get(requestId)
    if (timer) {
      clearTimeout(timer)
      this.timers.delete(requestId)
    }
  }

  private scheduleTimeout(requestId: string, delayMs: number): void {
    this.clearTimer(requestId)
    const bounded = Math.max(10, delayMs)
    const timer = setTimeout(() => {
      this.timers.delete(requestId)
      void this.handleTimeout(requestId).catch((err) => {
        // The timeout outcome was not persisted (e.g. storage error): keep the request retryable.
        this.log(`timeout handling failed for ${requestId}, retrying: ${errText(err)}`)
        if (!this.timers.has(requestId)) this.scheduleTimeout(requestId, TIMEOUT_RETRY_MS)
      })
    }, bounded)
    const maybeUnref = timer as unknown as { unref?: () => void }
    maybeUnref.unref?.()
    this.timers.set(requestId, timer)
  }

  getSnapshot(): BridgeSnapshot {
    const settings = this.getSettings()
    const { defaultRoute, routes } = resolveBotRoutes({
      targetBot: settings.targetBot,
      webhookUrl: settings.webhookUrl,
      botRoutes: settings.botRoutes,
      dispatchMode: settings.dispatchMode
    })
    const requests = this.store.listRequests(50)
    // A P2P chat id identifies the Owner's private chat: the panel gets a masked copy (the store,
    // transport and webhook routing keep the real ids).
    const publicChatId = (r: BridgeRequestRecord) => (r.chatType === 'p2p' ? maskFeishuId(r.chatId) ?? '' : r.chatId)
    const recentRequests: RequestSummary[] = requests.map((r) => ({
      requestId: r.requestId,
      kind: r.kind ?? 'request',
      messageId: r.messageId,
      chatId: publicChatId(r),
      chatType: r.chatType,
      threadId: r.threadId,
      conversationKey: r.chatType === 'p2p' && r.chatId ? r.conversationKey.split(r.chatId).join(publicChatId(r)) : r.conversationKey,
      targetBot: r.targetBot,
      senderName: displaySenderName(r.senderName),
      status: r.status,
      outcome: r.outcome,
      repliedToOwnerDm: r.ownerDm ? true : undefined,
      promptSummary: summarize(r.promptText || r.rawText, 80),
      answerPreview: r.finalAnswer ? summarize(r.finalAnswer, 120) : undefined,
      errorMessage: r.errorMessage,
      deliveryError: r.deliveryError,
      deliveredLate: r.deliveredLate,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt
    }))

    let totalRequests = 0
    let notifications = 0
    let inFlight = 0
    let completed = 0
    let failedOrTimeout = 0
    for (const r of requests) {
      if (r.kind === 'notify') {
        notifications++
        continue
      }
      totalRequests++
      if (r.status === 'awaiting_input' || r.status === 'resuming' || r.status === 'received' || r.status === 'dispatched') inFlight++
      else if (r.outcome === 'completed') completed++
      else if (r.outcome === 'failed' || r.outcome === 'timeout' || r.status === 'failed' || r.status === 'timeout') {
        failedOrTimeout++
      }
    }

    // Public projection: the panel never receives raw Feishu open_ids / chat_ids.
    const connection = this.getConnectionSnapshot()
    const owner = this.store.getOwnerState()
    const snapshot: BridgeSnapshot = {
      connection: { ...connection, botOpenId: maskFeishuId(connection.botOpenId) },
      targetBot: defaultRoute.targetBot?.trim() || defaultRoute.name,
      dispatchMode: settings.dispatchMode,
      orcaCliPath: settings.orcaCliPath,
      appId: settings.appId,
      domain: settings.domain,
      hasAppSecret: this.hasAppSecret(),
      webhookConfigured: routes.some((r) => r.webhookUrl.trim().length > 0),
      webhookUrlPreview: maskWebhookUrl(defaultRoute.webhookUrl),
      routes: summarizeBotRoutes(routes),
      allowedChatIds: parseAllowedChatIds(settings.allowedChatIds),
      requestTimeoutSec: settings.requestTimeoutSec,
      allowGroupPrefixWithoutMention: settings.allowGroupPrefixWithoutMention,
      groupReplyMode: settings.groupReplyMode,
      fileDownloadEnabled: settings.fileDownloadEnabled,
      fileDownloadDir: settings.fileDownloadDir,
      cloudFileMaxSizeMb: settings.cloudFileMaxSizeMb ?? 500,
      allowedLocalShareDirs: settings.allowedLocalShareDirs ?? '',
      fileMaxSizeMb: settings.fileMaxSizeMb,
      fileDownloadTimeoutSec: settings.fileDownloadTimeoutSec,
      fileContextTimeoutSec: settings.fileContextTimeoutSec,
      fileRetentionDays: settings.fileRetentionDays,
      ownerPairing: {
        ...owner,
        ownerOpenId: maskFeishuId(owner.ownerOpenId),
        ownerDmChatId: maskFeishuId(owner.ownerDmChatId),
        expectedOwnerOpenId: maskFeishuId(owner.expectedOwnerOpenId)
      },
      registration: this.getRegistrationSnapshot(),
      setup: this.getSetupSnapshot(),
      recentRequests,
      stats: {
        totalRequests,
        inFlight,
        completed,
        failedOrTimeout,
        notifications,
        dedupedMessages: this.store.dedupeCount(),
        bindingsCount: this.store.listBindings().length,
        chatSessionsCount: this.store.chatSessionCount()
      }
    }
    return JSON.parse(JSON.stringify(snapshot)) as BridgeSnapshot
  }

  emitSnapshot(): void {
    this.onSnapshotChanged?.(this.getSnapshot())
  }

  /** Panel owner-state operations share the inbound guard queue, so no stale decision overwrites them. */
  async createPairingCode(): Promise<{ code: string; expiresAt: number }> {
    const pendingCode = await this.serializeGuard(async () => {
      await this.store.load()
      const code = generatePairingCode(this.now())
      await this.store.saveOwnerState({ ...this.store.getOwnerState(), pendingCode: code })
      return code
    })
    this.emitSnapshot()
    return { code: pendingCode.code, expiresAt: pendingCode.expiresAt }
  }

  async revokeOwnerPairing(): Promise<void> {
    await this.serializeGuard(async () => {
      await this.store.load()
      await this.store.saveOwnerState({})
    })
    this.emitSnapshot()
  }

  /** Full pipeline for one Feishu event: durable acceptance (Phase 1), then processing (Phase 2). */
  async handleIncomingMessage(msg: LarkIncomingMessage): Promise<IncomingResult> {
    const accepted = await this.acceptIncomingMessage(msg)
    return accepted.completion
  }

  /**
   * After one-click app creation: forget any Owner/pairing of the previous app (its open_ids can
   * never match senders of the new app) and remember the creator's open_id as the *expected* Owner.
   * The expectation grants nothing by itself; see `evaluateIncomingMessage`.
   * Serialized with the guard step so it never races a concurrent `/pair` owner-state write.
   */
  async prebindOwner(openId: string | undefined, appId: string): Promise<void> {
    await this.store.load()
    await this.serializeGuard(() =>
      this.store.saveOwnerState(
        openId
          ? { expectedOwnerOpenId: openId, expectedOwnerAppId: appId, expectedOwnerSetAt: this.now() }
          : {}
      )
    )
    this.emitSnapshot()
  }

  /**
   * Phase 1 for every incoming Feishu `im.message.receive_v1` event, awaited before the transport ACKs
   * it: guard evaluation (DM pairing / owner allowlist / group rules), the persistent `message_id`
   * claim, owner-state transitions and the initial request record. Local storage only, no network
   * I/O. Rejects when a durable write fails (rolling back the claim), so Feishu redelivers.
   *
   * `completion` is Phase 2: Feishu replies / progress card, context lookup and Bot dispatch.
   */
  async acceptIncomingMessage(msg: LarkIncomingMessage): Promise<{ completion: Promise<IncomingResult> }> {
    await this.store.load()
    const currentNow = this.now()

    const settings = this.getSettings()
    const { defaultRoute, routes } = resolveBotRoutes({
      targetBot: settings.targetBot,
      webhookUrl: settings.webhookUrl,
      botRoutes: settings.botRoutes,
      dispatchMode: settings.dispatchMode
    })
    const transport = this.getTransport()
    const conn = this.getConnectionSnapshot()
    const done = (result: IncomingResult) => ({ completion: Promise.resolve(result) })

    // Guard evaluation, persistent message_id dedupe and owner-state writes run as ONE serialized
    // step, so concurrent `/pair` attempts never share a stale attempt counter.
    const gate = await this.serializeGuard(async () => {
      const ownerState = this.store.getOwnerState()
      const decision = evaluateIncomingMessage(msg, {
        ownerState,
        allowedChatIds: parseAllowedChatIds(settings.allowedChatIds),
        defaultRoute,
        routes,
        botOpenId: conn.botOpenId,
        appId: settings.appId,
        allowGroupPrefixWithoutMention: settings.allowGroupPrefixWithoutMention,
        dispatchMode: settings.dispatchMode,
        now: currentNow
      })
      // Ignored messages (e.g. ordinary group chatter delivered via `im:message.group_msg`)
      // are dropped before touching storage.
      if (decision.action === 'ignore') return { decision, ownerState, claimed: false }
      if (this.store.hasMessageId(msg.messageId) || this.store.hasRequestForMessage(msg.messageId)) {
        return { decision, ownerState, claimed: false }
      }
      if (decision.action === 'dispatch') {
        // ONE durable acceptance decision: the request record itself (it carries `message_id`
        // and is part of the duplicate check above). It commits before this guard step ends, so
        // a concurrent redelivery waits for it instead of being ACKed as a duplicate, and a
        // failed write leaves no claim behind. No intermediate claim can be orphaned by a crash.
        const accepted = this.buildRequestRecord(msg, decision, settings, ownerState, currentNow)
        this.preparingRequestIds.add(accepted.record.requestId)
        try {
          if (decision.resetSession) {
            await this.store.deleteChatSession(accepted.conv.conversationKey)
          }
          await this.store.saveRequest(accepted.record)
        } catch (err) {
          this.preparingRequestIds.delete(accepted.record.requestId)
          throw err
        }
        // Long-lived dedupe index (outlives request-history pruning). Best-effort: the committed
        // record already deduplicates redeliveries.
        await this.store.claimMessageId(msg.messageId, currentNow).catch((err) => {
          this.log(`dedupe index write failed for message_id=${msg.messageId} (request record dedupes): ${errText(err)}`)
        })
        return { decision, ownerState, claimed: true, accepted }
      }
      // Claim first, owner state / session reset second: if the durable write fails the claim is
      // rolled back, so the redelivered event applies the transition (e.g. a failed /pair attempt)
      // exactly once.
      const claimed = await this.store.claimMessageId(msg.messageId, currentNow)
      let resetConversationKey: string | undefined
      if (claimed && decision.action === 'reset_session') {
        resetConversationKey = buildConversationKey({
          domain: settings.domain,
          appId: settings.appId,
          targetBot: decision.targetBot,
          chatId: msg.chatId,
          chatType: msg.chatType,
          threadId: msg.threadId,
          rootId: msg.rootId,
          messageId: msg.messageId
        }).conversationKey
        try {
          await this.store.deleteChatSession(resetConversationKey)
        } catch (err) {
          await this.releaseClaim(msg.messageId)
          throw err
        }
      }
      if (claimed && (decision.action === 'pair_success' || decision.action === 'reply_only') && decision.nextOwnerState) {
        try {
          await this.store.saveOwnerState(decision.nextOwnerState)
        } catch (err) {
          await this.releaseClaim(msg.messageId)
          throw err
        }
      }
      return { decision, ownerState, claimed, resetConversationKey }
    })
    const { decision, ownerState } = gate

    if (decision.action === 'ignore') {
      return done({ handled: false, reason: decision.reason })
    }
    if (!gate.claimed) {
      this.log(`deduped duplicate Feishu message_id=${msg.messageId}`)
      return done({ handled: false, reason: 'duplicate_message' })
    }

    if (decision.action === 'reset_session') {
      const pendingDispatcherReset = gate.resetConversationKey
        ? this.getDispatcher().resetSession?.(gate.resetConversationKey)
        : undefined
      this.emitSnapshot()
      return {
        completion: (async (): Promise<IncomingResult> => {
          await pendingDispatcherReset
          const replyUuid = `reset-${msg.messageId}`.slice(0, 50)
          const privateTarget = this.ownerDmTargetFor(msg, settings, ownerState)
          if (transport && privateTarget) {
            const card = buildNoticeCard(decision.replyText, { chatId: msg.chatId, domain: settings.domain })
            await this.sendOwnerDmCard(transport, privateTarget, card, replyUuid).catch((err) => {
              this.log(`owner DM session-reset notice failed: ${errText(err)}`)
            })
          } else if (transport) {
            await transport.replyText({
              messageId: msg.messageId,
              text: decision.replyText,
              replyInThread: decision.replyInThreadPreferred,
              uuid: replyUuid
            })
          }
          return { handled: true, reason: 'session_reset' }
        })()
      }
    }

    if (decision.action === 'pair_success') {
      this.emitSnapshot()
      return {
        completion: (async (): Promise<IncomingResult> => {
          if (transport) {
            await transport.replyText({
              messageId: msg.messageId,
              text: decision.replyText,
              replyInThread: false,
              uuid: `pair-${msg.messageId}`.slice(0, 50)
            })
          }
          this.onNotify?.(
            'Lark Bot 已完成 Owner 配对',
            decision.via === 'prebound'
              ? `首次私聊账号与一键创建者一致，已绑定 Owner: ${maskFeishuId(msg.senderOpenId)}`
              : `已绑定 Owner: ${maskFeishuId(msg.senderOpenId)}`
          )
          return { handled: true, reason: 'pair_success' }
        })()
      }
    }

    if (decision.action === 'reply_only') {
      this.emitSnapshot()
      return {
        completion: (async (): Promise<IncomingResult> => {
          const replyUuid = `guard-${msg.messageId}`.slice(0, 50)
          const privateTarget = this.ownerDmTargetFor(msg, settings, ownerState)
          if (transport && privateTarget) {
            // Owner hints (e.g. empty prompt) stay private in owner-dm mode as well.
            const card = buildNoticeCard(decision.replyText, { chatId: msg.chatId, domain: settings.domain })
            await this.sendOwnerDmCard(transport, privateTarget, card, replyUuid).catch((err) => {
              this.log(`owner DM notice failed: ${errText(err)}`)
            })
          } else if (msg.chatType === 'group' && settings.groupReplyMode === 'owner-dm') {
            // Private mode never replies in the group: rejections without a private Owner target
            // (non-owner @bot, unpaired bridge, ...) are dropped silently.
            this.log(`owner-dm mode: suppressed group reply (${decision.reason}) for message_id=${msg.messageId}`)
          } else if (transport) {
            await transport.replyText({
              messageId: msg.messageId,
              text: decision.replyText,
              replyInThread: false,
              uuid: replyUuid
            })
          }
          return { handled: true, reason: decision.reason }
        })()
      }
    }

    // Authorized request: its record was durably accepted inside the guard step above.
    const { record, conv, timeoutMs } = gate.accepted!
    const { requestId, targetBot } = record
    const existingBinding = this.store.getBinding(conv.conversationKey)
    await this.store
      .upsertBinding({
        conversationKey: conv.conversationKey,
        tenantAppScope: conv.tenantAppScope,
        chatId: msg.chatId,
        chatType: msg.chatType,
        threadOrRootId: conv.threadOrRootId,
        targetBot,
        lastRequestId: requestId,
        lastMessageId: msg.messageId,
        createdAt: existingBinding?.createdAt ?? currentNow,
        updatedAt: currentNow
      })
      .catch((err) => this.log(`binding update failed for ${requestId}: ${errText(err)}`))
    this.emitSnapshot()

    const completion = this.prepareAndDispatch({ msg, decision, record, transport, timeoutMs, conv, currentNow }).finally(
      () => this.preparingRequestIds.delete(requestId)
    )
    return { completion }
  }

  /** Builds the initial `received` record (opaque request_id) for an authorized request. */
  private buildRequestRecord(
    msg: LarkIncomingMessage,
    decision: DispatchDecision,
    settings: BridgeSettings,
    ownerState: OwnerPairingState,
    currentNow: number
  ): { record: BridgeRequestRecord; conv: ReturnType<typeof buildConversationKey>; timeoutMs: number } {
    const targetBot = decision.targetBot
    const timeoutMs = Math.max(5, settings.requestTimeoutSec) * 1000
    const dlConfig = normalizeFileDownloadConfig(settings)
    const provisionalContextBudgetMs = dlConfig.enabled
      ? (dlConfig.contextTimeoutMs ??
          Math.max(FILE_CONTEXT_TIMEOUT_MS, dlConfig.downloadTimeoutMs ?? FILE_CONTEXT_TIMEOUT_MS))
      : CONTEXT_LIMITS.timeoutMs
    const conv = buildConversationKey({
      domain: settings.domain,
      appId: settings.appId,
      targetBot,
      chatId: msg.chatId,
      chatType: msg.chatType,
      threadId: msg.threadId,
      rootId: msg.rootId,
      messageId: msg.messageId
    })
    const record: BridgeRequestRecord = {
      requestId: `req_${randomUUID()}`,
      messageId: msg.messageId,
      chatId: msg.chatId,
      chatType: msg.chatType,
      rootId: msg.rootId,
      parentId: msg.parentId,
      threadId: msg.threadId,
      conversationKey: conv.conversationKey,
      senderOpenId: msg.senderOpenId,
      // Only the paired Owner can reach dispatch; real Feishu events carry no display name, and
      // the raw open_id must never reach the Bot payload.
      senderName: msg.senderName?.trim() || 'Owner',
      rawText: msg.text,
      promptText: decision.promptText,
      targetBot,
      status: 'received',
      // Group requests in `owner-dm` mode are answered privately in the Owner DM.
      ownerDm: this.ownerDmTargetFor(msg, settings, ownerState),
      progressHistory: [],
      createdAt: currentNow,
      updatedAt: currentNow,
      // Provisional (crash recovery only) until dispatch resets it to `dispatchedAt + timeoutMs`.
      // While this process prepares the request it is in `preparingRequestIds` and cannot time out.
      deadlineAt: currentNow + provisionalContextBudgetMs + timeoutMs
    }
    return { record, conv, timeoutMs }
  }

  /** Phase 2 of an accepted request: Feishu acknowledgement, context lookup, Bot dispatch. */
  private async prepareAndDispatch(input: {
    msg: LarkIncomingMessage
    decision: DispatchDecision
    record: BridgeRequestRecord
    transport: LarkTransport | null
    timeoutMs: number
    conv: { conversationKey: string }
    currentNow: number
  }): Promise<IncomingResult> {
    const { msg, decision, record, transport, timeoutMs, conv, currentNow } = input
    const { requestId, targetBot, ownerDm } = record

    // Feishu acknowledgement. In-place: OnIt reaction + progress card replied to the message
    // (`reply_in_thread` w/ fallback). Owner-DM: progress card in the Owner's private chat only,
    // with no reaction, so the group sees nothing. Runs in the request queue and only while the
    // request is unsettled, so no "received" card can follow a terminal card.
    const sessionAliasKeys: string[] = []
    let fetchedItems: { createTimeMs: number; messageId: string }[] = []
    let priorWatermark: { lastSyncedCreateTimeMs?: number; lastSyncedMessageId?: string } | undefined
    let promptForBot = decision.promptText
    let oversizedFiles: import('./types').OversizedFile[] = []
    let attachmentKey = conv.conversationKey
    if (transport) {
      await this.withRequestLock(requestId, async () => {
        if (this.isSettled(requestId)) return
        const card = this.buildCard(record, { stage: 'received' })
        try {
          if (ownerDm) {
            const sent = await this.sendOwnerDmCard(transport, ownerDm, card, requestId)
            await this.store.updateRequest(requestId, (cur) => ({
              ...cur,
              progressMessageId: sent.messageId || cur.progressMessageId,
              updatedAt: this.now()
            }))
          } else {
            const reactionId = await transport.addReaction(msg.messageId, 'OnIt')
            const reply = await transport.replyCard({
              messageId: msg.messageId,
              card,
              replyInThread: decision.replyInThreadPreferred,
              uuid: requestId
            })
            await this.store.updateRequest(requestId, (cur) => ({
              ...cur,
              reactionId: reactionId ?? cur.reactionId,
              progressMessageId: reply.messageId || cur.progressMessageId,
              threadId: reply.threadId ?? cur.threadId,
              repliedInThread: reply.repliedInThread,
              updatedAt: this.now()
            }))
          }
        } catch (err) {
          this.log(`failed sending initial Feishu card for ${requestId}: ${errText(err)}`)
        }
      })

      // For a top-level group message that just opened a Feishu thread, register root/thread alias
      // keys so subsequent replies inside that thread reuse the exact same Orca Chat session.
      if (msg.chatType === 'group' && !msg.threadId && !msg.rootId) {
        const settingsNow = this.getSettings()
        sessionAliasKeys.push(
          buildConversationKey({
            domain: settingsNow.domain,
            appId: settingsNow.appId,
            targetBot,
            chatId: msg.chatId,
            chatType: msg.chatType,
            rootId: msg.messageId,
            messageId: msg.messageId
          }).conversationKey
        )
        const latestThreadId = this.store.getRequest(requestId)?.threadId
        if (latestThreadId) {
          sessionAliasKeys.push(
            buildConversationKey({
              domain: settingsNow.domain,
              appId: settingsNow.appId,
              targetBot,
              chatId: msg.chatId,
              chatType: msg.chatType,
              threadId: latestThreadId,
              rootId: msg.messageId,
              messageId: msg.messageId
            }).conversationKey
          )
        }
      } else if (msg.chatType === 'group' && msg.threadId && msg.rootId) {
        const settingsNow = this.getSettings()
        sessionAliasKeys.push(
          buildConversationKey({
            domain: settingsNow.domain,
            appId: settingsNow.appId,
            targetBot,
            chatId: msg.chatId,
            chatType: msg.chatType,
            rootId: msg.rootId,
            messageId: msg.messageId
          }).conversationKey
        )
      }

      // Best-effort direct attachments + quoted-parent / merge_forward context (bounded; never blocks dispatch).
      const dlConfig = normalizeFileDownloadConfig(this.getSettings())
      const progressMessageId = this.store.getRequest(requestId)?.progressMessageId
      const reporter = this.createPreparationReporter(requestId, progressMessageId, transport, 'received')
      this.preparationReporters.set(requestId, reporter)
      const latestThreadId = msg.threadId ?? this.store.getRequest(requestId)?.threadId
      const attachmentConversationKey = latestThreadId && !ownerDm ? buildConversationKey({
        domain: this.getSettings().domain, appId: this.getSettings().appId, targetBot,
        chatId: msg.chatId, chatType: msg.chatType, threadId: latestThreadId,
        rootId: msg.rootId, messageId: msg.messageId
      }).conversationKey : conv.conversationKey
      attachmentKey = attachmentConversationKey
      const downloader = createRequestResourceDownloader({
        transport,
        config: dlConfig,
        onProgress: reporter.download,
        targetBot,
        conversationKey: attachmentConversationKey,
        aliasConversationKeys: [conv.conversationKey, ...sessionAliasKeys],
        nowMs: this.now(),
        log: this.log
      })
      const existingSession = [conv.conversationKey, ...sessionAliasKeys]
        .map((key) => this.store.getChatSession(key))
        .find((session) => session?.botName.toLowerCase() === targetBot.toLowerCase())
      priorWatermark = this.getSettings().dispatchMode === 'orca-cli' && !decision.resetSession ? existingSession : undefined
      const excludeMessageIds = new Set(this.store.listRequests()
        .filter((request) => request.chatId === msg.chatId && (!request.outcome || request.requestId === requestId))
        .flatMap((request) => request.progressMessageId ? [request.progressMessageId] : []))
      try {
        const context = await buildMessageContext({
          onStage: reporter.stage,
          threadSinceCreateTimeMs: priorWatermark?.lastSyncedCreateTimeMs,
          threadSinceMessageId: priorWatermark?.lastSyncedMessageId,
          excludeMessageIds,
          transport,
          msg,
          ownerOpenId: this.store.getOwnerState().ownerOpenId,
          downloader,
          timeoutMs: downloader ? dlConfig.contextTimeoutMs : CONTEXT_LIMITS.timeoutMs,
          signal: this.disposeController.signal,
          log: this.log
        })
        oversizedFiles = context.oversized ?? []
        fetchedItems = context.fetchedItems ?? []
        promptForBot = composePromptWithContext(decision.promptText, context, msg.messageType === 'merge_forward')
      } finally {
        reporter.close()
        this.preparationReporters.delete(requestId)
      }
      if (reporter.prepNote) {
        await this.withRequestLock(requestId, async () => {
          if (this.isSettled(requestId)) return
          await this.store.updateRequest(requestId, (cur) => ({ ...cur, prepNote: reporter.prepNote }))
        })
      }
    }

    if (oversizedFiles.length) {
      await this.withRequestLock(requestId, async () => {
        if (this.isSettled(requestId)) return
        const waitDeadlineAt = this.now() + 30 * 60 * 1000
        const waiting = await this.store.updateRequest(requestId, cur => ({ ...cur, status: 'awaiting_input',
          waitDeadlineAt, deadlineAt: waitDeadlineAt, revision: 1, nonce: randomUUID(), promptText: promptForBot,
          oversizedFiles, resumeContext: { frozenPrompt: promptForBot, msg, decision, attachmentConversationKey: attachmentKey, sessionAliasKeys, fetchedItems } }))
        this.preparingRequestIds.delete(requestId)
        this.scheduleTimeout(requestId, waitDeadlineAt - this.now())
        if (waiting?.progressMessageId && transport) await transport.patchCard(waiting.progressMessageId, buildWaitingInputCard(waiting))
      })
      this.emitSnapshot()
      return { handled: true, reason: 'awaiting_input', requestId }
    }
    return this.dispatchPrepared({ ...input, promptForBot, sessionAliasKeys, fetchedItems })
  }

  private async dispatchPrepared(input: {
    msg: LarkIncomingMessage; decision: DispatchDecision; record: BridgeRequestRecord; transport: LarkTransport | null;
    timeoutMs: number; conv: { conversationKey: string }; currentNow: number;
    promptForBot: string; sessionAliasKeys: string[]; fetchedItems: { createTimeMs: number; messageId: string }[]
  }): Promise<IncomingResult> {
    const { msg, decision, record, transport, timeoutMs, conv, currentNow, promptForBot, sessionAliasKeys, fetchedItems } = input
    const { requestId, targetBot } = record
    // Never wake the Bot for a request that was settled meanwhile. Checked in the request queue,
    // so a terminal transition queued before this point has fully committed.
    if (await this.withRequestLock(requestId, async () => this.disposeController.signal.aborted || this.isSettled(requestId))) {
      return { handled: true, reason: 'already_settled', requestId }
    }

    // Dispatch to Orca Bot (Orca CLI session reuse or legacy webhook.call) with opaque request_id.
    const dispatchRes = await this.getDispatcher().dispatch(
      {
        request_id: requestId,
        conversation_key: conv.conversationKey,
        chat_type: msg.chatType,
        message_id: msg.messageId,
        thread_id: msg.threadId,
        sender_name: record.senderName || 'Owner',
        target_bot: targetBot,
        text: promptForBot,
        received_at: new Date(currentNow).toISOString()
      },
      {
        webhookUrl: decision.webhookUrl,
        sessionAliasKeys: sessionAliasKeys.length > 0 ? sessionAliasKeys : undefined,
        ...(decision.resetSession ? { forceNewSession: true } : {})
      }
    )

    if (!dispatchRes.accepted) {
      await this.transitionTerminal(requestId, 'failed', () => ({
        errorMessage: dispatchRes.error ?? 'Dispatch to Orca Bot failed'
      }))
      return { handled: true, reason: 'dispatch_failed', requestId }
    }

    if (this.getSettings().dispatchMode === 'orca-cli') {
      try {
        const session = this.store.getChatSession(conv.conversationKey)
        const newest = [...fetchedItems, msg].reduce((latest, item) =>
          item.createTimeMs > latest.createTimeMs ||
          (item.createTimeMs === latest.createTimeMs && item.messageId > latest.messageId) ? item : latest)
        if (session && (session.lastSyncedCreateTimeMs === undefined || newest.createTimeMs > session.lastSyncedCreateTimeMs ||
            (newest.createTimeMs === session.lastSyncedCreateTimeMs && newest.messageId > (session.lastSyncedMessageId ?? '')))) {
          await this.store.upsertChatSession(conv.conversationKey, {
            ...session, lastSyncedCreateTimeMs: newest.createTimeMs, lastSyncedMessageId: newest.messageId
          }, sessionAliasKeys)
        }
      } catch (err) {
        this.log(`accepted dispatch watermark persistence failed for ${requestId}: ${errText(err)}`)
      }
    }

    // The Bot's response window starts when it has the request, not when the event arrived
    // (context lookups and webhook retries must not eat into it). A callback that already
    // settled the request during `dispatch()` is never regressed back to `dispatched`.
    const dispatchedAt = this.now()
    await this.withRequestLock(requestId, async () => {
      const current = this.store.getRequest(requestId)
      if (!current || current.outcome || current.status === 'posted') return
      // An early progress callback may already have moved it to `dispatched` and patched its
      // card: still start the response window, but keep that newer progress card.
      const wasReceived = current.status === 'received' || current.status === 'resuming'
      const updated = await this.store.updateRequest(requestId, (cur) => ({
        ...cur,
        status: 'dispatched',
        dispatchedAt,
        deadlineAt: dispatchedAt + timeoutMs,
        updatedAt: dispatchedAt
      }))
      this.scheduleTimeout(requestId, timeoutMs)
      // Dispatch is committed and its response timer armed: preparation is over. Releasing the
      // guard before the cosmetic PATCH below means a timer firing meanwhile queues behind this
      // lock and settles the request, instead of being swallowed as "still preparing".
      this.preparingRequestIds.delete(requestId)
      if (wasReceived && updated?.progressMessageId && transport) {
        const workingCard = this.buildCard(updated, {
          stage: 'processing',
          progressHistory: [{ at: dispatchedAt, stage: '已派发', text: `已唤醒 ${targetBot}，等待执行进展…` }]
        })
        await transport.patchCard(updated.progressMessageId, workingCard).catch((err) => {
          this.log(`patch processing card failed for ${requestId}: ${errText(err)}`)
        })
      }
    })

    this.emitSnapshot()
    return { handled: true, reason: 'dispatched', requestId }
  }

  async handleCardAction(action: import('./lark/types').LarkCardAction): Promise<{ response: import('./lark/types').LarkCardActionResponse; completion?: Promise<unknown> }> {
    await this.store.load()
    const requestId = typeof action.value.requestId === 'string' ? action.value.requestId : ''
    const reject = (content: string) => ({ response: { toast: { type: 'error' as const, content } } })
    return this.withRequestLock(requestId, async () => {
      const record = this.store.getRequest(requestId)
      if (action.operatorOpenId !== this.store.getOwnerState().ownerOpenId || !action.operatorOpenId) return reject('仅 Owner 可操作此任务')
      if (!record || action.appId !== this.getSettings().appId || action.messageId !== record.progressMessageId ||
          action.chatId !== (record.ownerDm?.chatId ?? record.chatId) || !record.nonce || action.value.nonce !== record.nonce || action.value.revision !== record.revision ||
          record.outcome || record.status !== 'awaiting_input' || (record.waitDeadlineAt ?? 0) <= this.now()) return reject('此按钮已失效，请使用最新卡片')
      const kind = action.value.action
      if (kind === 'cancel') {
        // Terminal delivery acquires the request lock itself; schedule it after acceptance.
        const updated = await this.store.updateRequest(requestId, cur => ({ ...cur, status: 'failed', outcome: 'failed', errorMessage: 'Owner 已取消任务', completedAt: this.now() }))
        const completion = new Promise<void>(resolve => setTimeout(resolve, 0)).then(async () => {
          if (!updated) return
          const transport = this.getTransport()
          if (transport && updated.progressMessageId) await transport.patchCard(updated.progressMessageId, this.buildCard(updated, { stage: 'failed' }))
          if (transport && updated.reactionId) await transport.deleteReaction(updated.messageId, updated.reactionId)
        })
        return { response: { toast: { type: 'info', content: '任务已取消' }, card: { type: 'raw', data: this.buildCard(updated ?? record, { stage: 'failed' }) } }, completion }
      }
      if (kind !== 'submit_links' && kind !== 'ignore_continue') return reject('未知操作')
      let files = structuredClone(record.oversizedFiles ?? [])
      if (kind === 'submit_links') {
        let anyInput = false
        let invalid = false
        files = files.map(file => {
          if (file.status === 'ready') return file
          const raw = action.formValue?.[`f_${file.slot}`]
          const inputValue = (typeof raw === 'string' ? raw : file.inputValue ?? '').trim()
          anyInput ||= Boolean(inputValue)
          let error: string | undefined
          if (inputValue) {
            try {
              if (new TextEncoder().encode(inputValue).length > 1000) throw new Error('输入过长')
              preflightSupplement(inputValue, this.getSettings().allowedLocalShareDirs ?? '')
            } catch (err) { error = errText(err); invalid = true }
          }
          return { ...file, inputValue: inputValue.slice(0, 1000), error }
        })
        if (!anyInput && !files.every(f => f.status === 'ready')) return { response: { toast: { type: 'warning', content: '请至少填写一个文件链接或共享路径' } } }
        if (invalid) {
          const updated = await this.store.updateRequest(requestId, cur => ({ ...cur, oversizedFiles: files }))
          return { response: { toast: { type: 'error', content: '文件输入校验失败，请修改标红项' }, card: { type: 'raw', data: buildWaitingInputCard(updated!) } } }
        }
      }
      const updated = await this.store.updateRequest(requestId, cur => ({ ...cur, status: 'resuming', oversizedFiles: files, updatedAt: this.now() }))
      const completion = new Promise<void>(resolve => setTimeout(resolve, 0)).then(() => this.resumeWaitingRequest(updated!, kind === 'ignore_continue'))
      return { response: { toast: { type: 'info', content: '正在准备文件' }, card: { type: 'raw', data: this.buildCard(updated!, { stage: 'preparing' }) } }, completion }
    })
  }

  private async resumeWaitingRequest(record: BridgeRequestRecord, ignore: boolean): Promise<void> {
    const transport = this.getTransport()
    const context = record.resumeContext
    if (!transport || !context) throw new Error('缺少恢复上下文或飞书连接')
    const files = structuredClone(record.oversizedFiles ?? [])
    if (!ignore) {
      const reporter = this.createPreparationReporter(record.requestId, record.progressMessageId, transport, 'resuming')
      this.preparationReporters.set(record.requestId, reporter)
      reporter.stage({ phase: 'start', label: '正在补充下载云文件…', attachmentCount: files.filter(f => f.status !== 'ready').length })
      try {
        for (const file of files) {
          if (file.status === 'ready') continue
          try {
            if (!file.inputValue) throw new Error('请补充文件链接，或点击忽略继续')
            const result = await downloadSupplement({ file, settings: this.getSettings(), transport, targetBot: record.targetBot,
              conversationKey: context.attachmentConversationKey, signal: this.disposeController.signal, onProgress: (ev) => reporter.download(ev) })
            file.status = 'ready'; file.error = undefined; file.localPath = result.localPath
          } catch (err) { file.status = 'failed'; file.error = errText(err).replace(/https?:\/\/\S+/g, '[云文件链接]').replace(/(?:\/[\w.~-]+){2,}/g, '[路径]') }
          await this.withRequestLock(record.requestId, async () => {
            const current = this.store.getRequest(record.requestId)
            if (current?.status === 'resuming' && !current.outcome) await this.store.updateRequest(record.requestId, cur => ({ ...cur, oversizedFiles: structuredClone(files) }))
          })
        }
      } finally {
        reporter.close()
        this.preparationReporters.delete(record.requestId)
      }
    }
    const dispatchRecord = await this.withRequestLock(record.requestId, async () => {
      const current = this.store.getRequest(record.requestId)
      if (!current || current.status !== 'resuming' || current.outcome || this.disposeController.signal.aborted) return undefined
      if (!ignore && files.some(f => f.status !== 'ready')) {
        const waiting = await this.store.updateRequest(record.requestId, cur => ({ ...cur, status: 'awaiting_input', oversizedFiles: files,
          revision: (cur.revision ?? 0) + 1, nonce: randomUUID(), updatedAt: this.now() }))
        if (waiting?.progressMessageId) await transport.patchCard(waiting.progressMessageId, buildWaitingInputCard(waiting))
        this.emitSnapshot()
        return undefined
      }
      return this.store.updateRequest(record.requestId, cur => ({ ...cur, oversizedFiles: files, prepNote: ignore ? cur.prepNote : undefined }))
    })
    if (!dispatchRecord) return
    await this.dispatchPrepared({ record: dispatchRecord, transport, msg: context.msg, decision: context.decision as DispatchDecision,
      conv: { conversationKey: record.conversationKey }, currentNow: record.createdAt, timeoutMs: this.getSettings().requestTimeoutSec * 1000,
      sessionAliasKeys: context.sessionAliasKeys, fetchedItems: context.fetchedItems,
      promptForBot: [context.frozenPrompt, ...files.filter(f => f.status === 'ready').map(f => `[补充附件：${f.fileName}] ${f.localPath}`)].join('\n') })
  }

  private isSettled(requestId: string): boolean {
    const current = this.store.getRequest(requestId)
    return !current || Boolean(current.outcome) || current.status === 'posted'
  }

  private async releaseClaim(messageId: string): Promise<void> {
    await this.store.releaseMessageId(messageId).catch((err) => {
      this.log(`dedupe claim rollback failed for message_id=${messageId}: ${errText(err)}`)
    })
  }

  /** Receives interim progress callback from Bot MCP scoped strictly by `requestId`. */
  async handleBotProgress(input: {
    requestId: string
    text: string
    stage?: string
  }): Promise<CallbackOutcome> {
    await this.store.load()
    const result = await this.withRequestLock(input.requestId, async (): Promise<CallbackOutcome> => {
      const existing = this.store.getRequest(input.requestId)
      if (!existing || existing.kind === 'notify') {
        return { ok: false, code: 'not_found', message: `Unknown request_id: ${input.requestId}` }
      }
      if (existing.status === 'posted' || existing.outcome) return alreadySettled(existing)

      const at = this.now()
      const updated = await this.store.updateRequest(input.requestId, (cur) => ({
        ...cur,
        status: 'dispatched',
        progressHistory: [...cur.progressHistory, { at, stage: input.stage, text: input.text }],
        updatedAt: at
      }))

      const transport = this.getTransport()
      if (updated?.progressMessageId && transport) {
        const card = this.buildCard(updated, { stage: 'processing', progressHistory: updated.progressHistory })
        await transport.patchCard(updated.progressMessageId, card).catch((err) => {
          this.log(`patch progress card failed for ${updated.requestId}: ${errText(err)}`)
        })
      }
      return { ok: true }
    })
    if (result.ok) this.emitSnapshot()
    return result
  }

  /** Receives final answer callback from Bot MCP scoped strictly by `requestId`. */
  async handleBotComplete(input: { requestId: string; answer: string }): Promise<CallbackOutcome> {
    await this.store.load()
    return this.transitionTerminal(input.requestId, 'completed', () => ({ finalAnswer: input.answer }))
  }

  /** Receives explicit failure callback from Bot MCP scoped strictly by `requestId`. */
  async handleBotFail(input: { requestId: string; error: string }): Promise<CallbackOutcome> {
    await this.store.load()
    return this.transitionTerminal(input.requestId, 'failed', () => ({ errorMessage: input.error }))
  }

  /** Marks an overdue in-flight request as timed out and updates its Feishu card. */
  async handleTimeout(requestId: string): Promise<boolean> {
    await this.store.load()
    // Live preparation is bounded by its own deadlines; its response window starts at dispatch.
    if (this.preparingRequestIds.has(requestId)) return false
    const res = await this.transitionTerminal(requestId, 'timeout', (existing) => ({
      errorMessage: existing.status === 'awaiting_input' || existing.status === 'resuming' ? '等待补充超限文件超过 30 分钟，任务已关闭，请重新发送消息。' : `等待 ${existing.targetBot} 回调超过 ${this.getSettings().requestTimeoutSec} 秒（request_id: ${requestId}）。请检查 Orca 中该轮运行状态后重试；若 Bot 稍后回传结果，将以新消息送达。`
    }))
    return res.ok || res.code === 'delivery_failed'
  }

  /**
   * Re-attempts Feishu delivery of terminal results that could not be posted earlier (transport
   * offline, e.g. a timeout recovered during startup before connecting, or every send failed).
   */
  async flushPendingDeliveries(): Promise<string[]> {
    await this.store.load()
    const delivered: string[] = []
    for (const req of this.store.listAllRequests()) {
      if (req.status === 'awaiting_input' && !req.outcome) {
        await this.withRequestLock(req.requestId, async () => {
          const current = this.store.getRequest(req.requestId)
          const transport = this.getTransport()
          if (current?.status === 'awaiting_input' && current.progressMessageId && transport)
            await transport.patchCard(current.progressMessageId, buildWaitingInputCard(current)).catch(() => undefined)
        })
      }
      if (!req.outcome || req.status === 'posted') continue
      const res = await this.withRequestLock(req.requestId, async () => {
        const current = this.store.getRequest(req.requestId)
        if (!current?.outcome || current.status === 'posted') return null
        return this.deliverTerminal(current)
      })
      if (res?.ok) delivered.push(req.requestId)
    }
    if (delivered.length > 0) this.emitSnapshot()
    return delivered
  }

  /**
   * Proactive Bot -> Feishu push bound only to the opaque `conversation_key` (no request_id), usable
   * after complete, timeout, or restart. The persisted binding (storage:own) resolves the chat; the
   * notify guard re-checks the Owner DM / group allowlist at send time. Logs never include chat_id.
   */
  async handleBotNotify(input: { conversationKey: string; text: string }): Promise<CallbackOutcome> {
    await this.store.load()
    const binding = this.store.getBinding(input.conversationKey)
    if (!binding) {
      return {
        ok: false,
        code: 'not_found',
        message:
          'Unknown conversation_key: no Feishu conversation is bound to it. Use the conversation_key from a Feishu webhook payload.'
      }
    }
    // Group conversations are always notified in their original group thread, regardless of
    // groupReplyMode (owner-dm only governs request cards and late results).
    const decision = this.evaluateNotifyTarget(binding)
    if (!decision.allowed) {
      this.log(`notify rejected (${decision.reason}) for ${binding.targetBot} ${binding.chatType} conversation`)
      return { ok: false, code: 'forbidden', message: decision.message }
    }
    const transport = this.getTransport()
    if (!transport) {
      return {
        ok: false,
        code: 'unavailable',
        message: 'Feishu transport is not connected; reconnect the Lark Bot bridge in Orca and retry.'
      }
    }

    const notifyId = `ntf_${randomUUID()}`
    const threaded = !binding.threadOrRootId.startsWith('dm:')
    const card = buildNotifyCard({ botName: binding.targetBot, notifyId, text: input.text })
    let reply: LarkReplyResult | undefined
    let errorMessage: string | undefined
    try {
      reply = await this.postNewMessage(
        transport,
        {
          chatId: binding.chatId,
          anchorMessageId: threaded ? binding.lastMessageId : undefined,
          replyInThread: threaded
        },
        card,
        notifyId
      )
    } catch (err) {
      errorMessage = errText(err)
    }

    const at = this.now()
    await this.store.saveRequest({
      requestId: notifyId,
      kind: 'notify',
      messageId: binding.lastMessageId,
      chatId: binding.chatId,
      chatType: binding.chatType,
      conversationKey: binding.conversationKey,
      senderOpenId: '',
      senderName: binding.targetBot,
      rawText: '',
      promptText: input.text,
      targetBot: binding.targetBot,
      status: 'posted',
      outcome: errorMessage ? 'failed' : 'completed',
      replyMessageId: reply?.messageId || undefined,
      repliedInThread: reply?.repliedInThread,
      progressHistory: [],
      errorMessage,
      createdAt: at,
      updatedAt: at,
      completedAt: at,
      postedAt: at,
      deadlineAt: at
    }).catch(() => {
      this.log(`notify ${notifyId} history write failed`)
    })
    if (!errorMessage) {
      // Keep actively-notified conversations from aging out of the binding LRU.
      await this.store.touchBinding(binding.conversationKey, at).catch(() => {
        this.log(`notify ${notifyId} binding recency write failed`)
      })
    }
    this.emitSnapshot()

    const where = binding.chatType === 'p2p' ? 'Owner DM' : 'allowlisted group'
    if (errorMessage) {
      this.log(`notify ${notifyId} from ${binding.targetBot} to ${where} failed: ${errorMessage}`)
      return {
        ok: false,
        code: 'delivery_failed',
        message: `Feishu rejected the message: ${errorMessage}`,
        notify_id: notifyId
      }
    }
    this.log(`notify ${notifyId} from ${binding.targetBot} delivered to ${where}`)
    return { ok: true, delivery: 'new_message', notify_id: notifyId }
  }

  private evaluateNotifyTarget(
    target: Pick<ConversationBinding, 'chatId' | 'chatType' | 'tenantAppScope'>
  ): NotifyTargetDecision {
    const settings = this.getSettings()
    return evaluateNotifyTarget(target, {
      ownerState: this.store.getOwnerState(),
      allowedChatIds: parseAllowedChatIds(settings.allowedChatIds),
      appScope: buildAppScope(settings.domain, settings.appId)
    })
  }

  /** Late-result guard for owner-DM requests: same app, and the recorded Owner is still the paired Owner. */
  private evaluateOwnerDmTarget(
    ownerDm: NonNullable<BridgeRequestRecord['ownerDm']>,
    tenantAppScope: string
  ): NotifyTargetDecision {
    const settings = this.getSettings()
    const owner = this.store.getOwnerState()
    const appScope = buildAppScope(settings.domain, settings.appId)
    if (tenantAppScope !== appScope && !tenantAppScope.startsWith(`${appScope}|`)) {
      return {
        allowed: false,
        reason: 'app_changed',
        message: 'This conversation belongs to a previously configured Feishu app and can no longer be messaged.'
      }
    }
    if (!owner.ownerOpenId || owner.ownerOpenId !== ownerDm.openId) {
      return {
        allowed: false,
        reason: 'not_owner_dm',
        message: "The Owner this request replied to privately is no longer paired (re-paired or revoked)."
      }
    }
    return { allowed: true }
  }

  /**
   * Posts a fresh card into a conversation: an in-thread (or quoted) reply to the anchor message when
   * there is one, otherwise a plain chat message. Falls back to a plain chat message if the anchor can
   * no longer be replied to (for example it was recalled).
   */
  private async postNewMessage(
    transport: LarkTransport,
    target: NewMessageTarget,
    card: Record<string, unknown>,
    uuid: string
  ): Promise<LarkReplyResult> {
    if (target.anchorMessageId) {
      try {
        return await transport.replyCard({
          messageId: target.anchorMessageId,
          card,
          replyInThread: target.replyInThread,
          uuid: uuid.slice(0, 50)
        })
      } catch (err) {
        this.log(`reply for ${uuid} failed, sending as a new chat message instead: ${errText(err)}`)
      }
    }
    const sent = await transport.sendCard({
      target: { receiveIdType: 'chat_id', receiveId: target.chatId },
      card,
      uuid: `${uuid}-msg`.slice(0, 50)
    })
    return { messageId: sent.messageId, repliedInThread: false }
  }

  /**
   * complete/fail that arrives after the request already timed out: instead of dropping it, post the
   * result to the original conversation as a new message (subject to the same notify guard) and tell
   * the Bot it was delivered that way. Delivered once; later callbacks get `already_settled`.
   */
  private async deliverLateResult(
    existing: BridgeRequestRecord,
    outcome: 'completed' | 'failed',
    detail: { finalAnswer?: string; errorMessage?: string }
  ): Promise<CallbackOutcome> {
    const requestId = existing.requestId
    if (this.lateDeliveries.has(requestId)) {
      return {
        ok: false,
        code: 'already_settled',
        message: `A late result for request ${requestId} is already being delivered.`
      }
    }
    const transport = this.getTransport()
    if (!transport) {
      return {
        ok: false,
        code: 'unavailable',
        message: `Request ${requestId} timed out and the Feishu transport is not connected, so the late result was not delivered; retry after reconnecting.`
      }
    }
    const settings = this.getSettings()
    const tenantAppScope =
      this.store.getBinding(existing.conversationKey)?.tenantAppScope ??
      buildAppScope(settings.domain, settings.appId)
    // Owner-DM requests (group trigger in owner-dm mode) must stay private: the late result goes
    // to the Owner's DM, never the source group, and only while that Owner is still paired.
    const decision = existing.ownerDm
      ? this.evaluateOwnerDmTarget(existing.ownerDm, tenantAppScope)
      : this.evaluateNotifyTarget({ chatId: existing.chatId, chatType: existing.chatType, tenantAppScope })
    if (!decision.allowed) {
      this.log(`late ${outcome} for ${requestId} rejected (${decision.reason})`)
      return {
        ok: false,
        code: 'forbidden',
        message: `Request ${requestId} timed out and its conversation can no longer receive messages: ${decision.message}`
      }
    }

    this.lateDeliveries.add(requestId)
    try {
      const card = this.buildCard(existing, {
        stage: outcome,
        progressHistory: existing.progressHistory,
        finalAnswer: detail.finalAnswer,
        errorMessage: detail.errorMessage,
        note: '该请求此前已等待超时，以下是 Bot 稍后回传的结果。'
      })
      let reply: LarkReplyResult
      try {
        reply = existing.ownerDm
          ? {
              ...(await this.sendOwnerDmCard(transport, existing.ownerDm, card, `${requestId}-late`.slice(0, 50))),
              repliedInThread: false
            }
          : await this.postNewMessage(
              transport,
              {
                chatId: existing.chatId,
                anchorMessageId: existing.messageId,
                replyInThread: Boolean(existing.threadId || existing.rootId || existing.chatType === 'group')
              },
              card,
              `${requestId}-late`
            )
      } catch (err) {
        this.log(`late ${outcome} for ${requestId} could not be posted: ${errText(err)}`)
        return {
          ok: false,
          code: 'delivery_failed',
          message: `Request ${requestId} timed out and posting the late result to Feishu failed: ${errText(err)}`
        }
      }
      // Reactions are cosmetic: a failure must not make the Bot retry an already-posted result.
      // Owner-DM mode stays silent in the source group.
      if (outcome === 'completed' && !existing.ownerDm) {
        await transport.addReaction(existing.messageId, 'DONE').catch((err) => {
          this.log(`late DONE reaction failed for ${requestId}: ${errText(err)}`)
        })
      }

      const at = this.now()
      await this.store.updateRequest(requestId, (cur) => ({
        ...cur,
        status: 'posted',
        outcome,
        finalAnswer: detail.finalAnswer ?? cur.finalAnswer,
        // The timeout notice no longer describes a completed request.
        errorMessage: outcome === 'completed' ? undefined : detail.errorMessage,
        deliveredLate: true,
        deliveryError: undefined,
        replyMessageId: reply.messageId || cur.replyMessageId,
        repliedInThread: reply.repliedInThread,
        completedAt: at,
        postedAt: at,
        updatedAt: at
      }))
      this.log(`late ${outcome} for ${requestId} delivered as a new Feishu message`)
      this.emitSnapshot()
      return {
        ok: true,
        delivery: 'new_message',
        message: `Request ${requestId} had already timed out; the ${
          outcome === 'completed' ? 'answer' : 'error'
        } was delivered to the original Feishu conversation as a new message.`
      }
    } finally {
      this.lateDeliveries.delete(requestId)
    }
  }

  /** Deterministic sweep helper (used on timer checks, panel trigger, and unit tests). */
  async sweepTimeouts(nowOverride?: number): Promise<string[]> {
    await this.store.load()
    const checkNow = nowOverride ?? this.now()
    const timedOutIds: string[] = []
    for (const req of this.store.listAllRequests()) {
      if ((req.status === 'awaiting_input' || req.status === 'resuming' || req.status === 'received' || req.status === 'dispatched') && req.deadlineAt <= checkNow) {
        const didTimeout = await this.handleTimeout(req.requestId)
        if (didTimeout) timedOutIds.push(req.requestId)
      }
    }
    return timedOutIds
  }

  /** Runs `fn` after every previously queued mutation of the same request. */
  private withRequestLock<T>(requestId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.requestChains.get(requestId) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.then(
      () => undefined,
      () => undefined
    )
    this.requestChains.set(requestId, tail)
    void tail.then(() => {
      if (this.requestChains.get(requestId) === tail) this.requestChains.delete(requestId)
    })
    return run
  }

  /** Runs `fn` after every previously queued guard step (atomic read-modify-write of owner state). */
  private serializeGuard<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.guardChain.then(fn, fn)
    this.guardChain = run.catch(() => undefined)
    return run
  }

  /** Owner-DM destination for a group message sent by the Owner while `groupReplyMode` is `owner-dm`. */
  private ownerDmTargetFor(
    msg: LarkIncomingMessage,
    settings: BridgeSettings,
    ownerState: OwnerPairingState
  ): BridgeRequestRecord['ownerDm'] {
    if (msg.chatType !== 'group' || settings.groupReplyMode !== 'owner-dm') return undefined
    if (!ownerState.ownerOpenId || msg.senderOpenId !== ownerState.ownerOpenId) return undefined
    return { chatId: ownerState.ownerDmChatId, openId: ownerState.ownerOpenId }
  }

  /** Creates a single-flight preparation reporter scoped to one request and expected status. */
  private createPreparationReporter(
    requestId: string,
    progressMessageId: string | undefined,
    transport: LarkTransport,
    expectedStatus: 'received' | 'resuming'
  ): PreparationProgress {
    return new PreparationProgress(async (lines, valid) => {
      await this.withRequestLock(requestId, async () => {
        const current = this.store.getRequest(requestId)
        if (!valid() || this.disposeController.signal.aborted || !current || current.outcome ||
            current.status !== expectedStatus || !progressMessageId || current.progressMessageId !== progressMessageId) return
        await transport.patchCard(progressMessageId, this.buildCard(current, {
          stage: 'preparing', preparationLines: lines
        }))
      })
    }, this.now)
  }

  /** Builds a stage card for `record`, adding the source jump-back block for owner-DM replies. */
  private buildCard(
    record: BridgeRequestRecord,
    params: Omit<BuildProgressCardParams, 'botName' | 'requestId' | 'promptPreview' | 'source'>
  ): Record<string, unknown> {
    return buildStageCard({
      ...params,
      note: [params.note && record.prepNote ? Array.from(record.prepNote).slice(0, 200).join('') : record.prepNote, params.note].filter(Boolean).join('；') || undefined,
      botName: record.targetBot,
      requestId: record.requestId,
      promptPreview: (record.resumeContext?.decision as { promptText?: string } | undefined)?.promptText ?? record.promptText,
      source: record.ownerDm ? { chatId: record.chatId, domain: this.getSettings().domain } : undefined
    })
  }

  /**
   * Sends a card to the Owner's private chat: `chat_id` (ownerDmChatId) first, then `open_id`
   * (ownerOpenId) when the DM chat id is missing (older owner state) or rejected.
   */
  private async sendOwnerDmCard(
    transport: LarkTransport,
    ownerDm: NonNullable<BridgeRequestRecord['ownerDm']>,
    card: Record<string, unknown>,
    uuid: string
  ): Promise<{ messageId: string }> {
    if (ownerDm.chatId) {
      try {
        return await transport.sendCard({ target: { receiveIdType: 'chat_id', receiveId: ownerDm.chatId }, card, uuid })
      } catch (err) {
        this.log(`owner DM send via chat_id failed, retrying via open_id: ${errText(err)}`)
      }
    }
    // Same uuid on purpose: Feishu sends at most one message per uuid, so a chat_id attempt that
    // timed out client-side but was delivered can never produce a duplicate DM card.
    return transport.sendCard({ target: { receiveIdType: 'open_id', receiveId: ownerDm.openId }, card, uuid })
  }

  /**
   * Settles a request exactly once (checked inside its per-request queue, so competing terminal
   * callbacks / timeouts cannot both win) and delivers the terminal card.
   */
  private transitionTerminal(
    requestId: string,
    outcome: 'completed' | 'failed' | 'timeout',
    detail: (existing: BridgeRequestRecord) => { finalAnswer?: string; errorMessage?: string }
  ): Promise<CallbackOutcome> {
    return this.withRequestLock(requestId, async (): Promise<CallbackOutcome> => {
      const existing = this.store.getRequest(requestId)
      if (!existing || existing.kind === 'notify') {
        return { ok: false, code: 'not_found', message: `Unknown request_id: ${requestId}` }
      }
      // complete/fail after a timeout: deliver once as a new message instead of dropping it.
      // Runs inside the request queue, so it cannot race a pending timeout-card flush.
      if (existing.outcome === 'timeout' && outcome !== 'timeout' && !existing.deliveredLate) {
        return this.deliverLateResult(existing, outcome, detail(existing))
      }
      if (existing.status === 'posted' || existing.outcome) return alreadySettled(existing)

      const completedAt = this.now()
      const { finalAnswer, errorMessage } = detail(existing)
      // Intermediate state persistence: `completed` | `failed` | `timeout` before posting to Feishu.
      const staged = await this.store.updateRequest(requestId, (cur) => ({
        ...cur,
        status: outcome,
        outcome,
        finalAnswer: finalAnswer ?? cur.finalAnswer,
        errorMessage: errorMessage ?? cur.errorMessage,
        completedAt,
        updatedAt: completedAt
      }))
      if (!staged) {
        return { ok: false, code: 'not_found', message: `Unknown request_id: ${requestId}` }
      }
      // Only once the outcome is durable: a failed write above keeps the timeout armed and the
      // request unsettled (in memory and on disk), so a retried callback can still settle it.
      this.clearTimer(requestId)

      if (outcome === 'timeout' || outcome === 'failed') {
        this.onNotify?.(
          `Lark Bot 请求${outcome === 'timeout' ? '超时' : '失败'}`,
          `${staged.requestId}: ${staged.errorMessage ?? ''}`.slice(0, 140)
        )
      }
      const result = await this.deliverTerminal(staged)
      this.emitSnapshot()
      return result
    })
  }

  /**
   * Posts the terminal card for a settled record (patch the progress card, else a fresh card in
   * the same destination). Only a confirmed patch / send marks the record `posted`; otherwise the
   * outcome stays durable with `deliveryError` and `flushPendingDeliveries` retries later.
   * Must run inside the request's queue.
   */
  private async deliverTerminal(staged: BridgeRequestRecord): Promise<CallbackOutcome> {
    const outcome = staged.outcome!
    const transport = this.getTransport()
    if (!transport) {
      return this.recordDeliveryFailure(staged, 'Feishu transport not connected')
    }

    const card = this.buildCard(staged, {
      stage: outcome,
      progressHistory: staged.progressHistory,
      finalAnswer: staged.finalAnswer,
      errorMessage: staged.errorMessage
    })

    let replyMessageId: string | undefined
    let repliedInThread = staged.repliedInThread
    let lastError = ''
    if (staged.progressMessageId) {
      try {
        await transport.patchCard(staged.progressMessageId, card)
        replyMessageId = staged.progressMessageId
      } catch (err) {
        lastError = errText(err)
        this.log(`patch terminal card failed for ${staged.requestId}, sending a new card: ${lastError}`)
      }
    }

    if (!replyMessageId) {
      const terminalUuid = `${staged.requestId}-${outcome}`.slice(0, 50)
      try {
        if (staged.ownerDm) {
          // Never fall back to the group in owner-dm mode: post a fresh card in the Owner DM instead.
          replyMessageId = (await this.sendOwnerDmCard(transport, staged.ownerDm, card, terminalUuid)).messageId
        } else {
          const reply = await transport.replyCard({
            messageId: staged.messageId,
            card,
            replyInThread: Boolean(staged.threadId || staged.rootId || staged.chatType === 'group'),
            uuid: terminalUuid
          })
          replyMessageId = reply.messageId
          repliedInThread = reply.repliedInThread
        }
      } catch (err) {
        lastError = errText(err)
      }
    }
    if (!replyMessageId) {
      return this.recordDeliveryFailure(staged, lastError || 'Feishu returned no message_id')
    }

    // Swap OnIt -> DONE reaction on completion (in-place mode only; owner-dm stays silent in the group).
    try {
      if (staged.reactionId) {
        await transport.deleteReaction(staged.messageId, staged.reactionId)
      }
      if (outcome === 'completed' && !staged.ownerDm) {
        await transport.addReaction(staged.messageId, 'DONE')
      }
    } catch (err) {
      this.log(`reaction update failed for ${staged.requestId}: ${errText(err)}`)
    }

    const postedAt = this.now()
    await this.store.updateRequest(staged.requestId, (cur) => ({
      ...cur,
      status: 'posted',
      replyMessageId,
      repliedInThread: repliedInThread ?? cur.repliedInThread,
      deliveryError: undefined,
      postedAt,
      updatedAt: postedAt
    }))
    return { ok: true }
  }

  private async recordDeliveryFailure(staged: BridgeRequestRecord, reason: string): Promise<CallbackOutcome> {
    const message = `结果已记录，但投递到飞书失败（重连后自动重试）：${summarize(reason, 200)}`
    this.log(`terminal delivery failed for ${staged.requestId}: ${reason}`)
    await this.store.updateRequest(staged.requestId, (cur) => ({
      ...cur,
      deliveryError: message,
      updatedAt: this.now()
    }))
    return { ok: false, code: 'delivery_failed', message }
  }
}

function alreadySettled(existing: BridgeRequestRecord): CallbackOutcome {
  return {
    ok: false,
    code: 'already_settled',
    message: `Request ${existing.requestId} is already settled (${existing.outcome ?? existing.status}); send follow-ups with lark_bridge_notify(conversation_key, text).`
  }
}
