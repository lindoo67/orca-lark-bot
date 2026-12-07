import { createHash, randomInt } from 'node:crypto'
import type { LarkIncomingMessage } from './lark/types'
import { isReservedBotRouteName } from './routes'
import type {
  BotRouteEntry,
  ConversationBinding,
  DispatchMode,
  FeishuChatType,
  OwnerPairingState,
  PendingPairingCode
} from './types'

export const PAIRING_TTL_MS = 10 * 60 * 1000
export const PAIRING_MAX_ATTEMPTS = 5

export function generatePairingCode(now: number): PendingPairingCode {
  const code = String(randomInt(100000, 1000000))
  return {
    code,
    createdAt: now,
    expiresAt: now + PAIRING_TTL_MS,
    attempts: 0,
    maxAttempts: PAIRING_MAX_ATTEMPTS
  }
}

export const WILDCARD_CHAT_ID = '*'

export function parseAllowedChatIds(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\s,;]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    )
  )
}

/**
 * True when `chatId` is a non-empty Feishu group chat ID permitted by `allowedChatIds`
 * (either an exact `chat_id` match or the `*` wildcard token). Empty strings never match.
 */
export function isGroupChatAllowed(allowedChatIds: readonly string[], chatId: string): boolean {
  const clean = chatId.trim()
  if (!clean) return false
  return allowedChatIds.includes(WILDCARD_CHAT_ID) || allowedChatIds.includes(clean)
}

/** Strips leading Feishu @mention placeholders (`@_user_1` or `@Name`) from text. */
export function stripLeadingMentions(text: string): string {
  let out = text.trim()
  while (/^@[^\s]+\s*/.test(out)) {
    out = out.replace(/^@[^\s]+\s*/, '').trimStart()
  }
  return out.trim()
}

/** Matches `/pair` command regardless of whether a code argument is attached. */
export function isPairCommand(text: string): boolean {
  return /^\/pair(?=$|[\s:：])/i.test(text.trim())
}

/** Matches `/pair 123456` or raw `123456` in a DM. */
export function extractPairingAttempt(text: string): string | null {
  const clean = text.trim()
  const cmdMatch = /^\/pair\s+(\d{6})$/i.exec(clean)
  if (cmdMatch) return cmdMatch[1]
  if (/^\d{6}$/.test(clean)) return clean
  return null
}

export type BotRouteMatchResult =
  | {
      matched: true
      route: BotRouteEntry
      /** Resolved real Orca Bot name (`route.targetBot ?? route.name`). */
      targetBot: string
      /** Canonical route alias or real Bot name that matched after `/`. */
      matchedTrigger: string
      prompt: string
    }
  | { matched: false; prompt: string }

/**
 * Matches `/<AliasOrBotName>` path-style prefix using case-insensitive longest-prefix matching
 * across configured routes (matching both route alias `name` and real `targetBot`, including names
 * with internal spaces such as `/充电专家 Volt hello`).
 * Requires end-of-message, whitespace, or colon (`:` / `：`) immediately after the prefix so
 * `/Volt2` or `/MyBot2` never false-matches `/Volt` or `/MyBot`.
 */
export function extractBotRouteCommand(
  text: string,
  routes: readonly BotRouteEntry[],
  options: { stripMentions?: boolean } = {}
): BotRouteMatchResult {
  const clean = options.stripMentions === false ? text.trim() : stripLeadingMentions(text)
  if (!clean.startsWith('/') || clean.length <= 1) {
    return { matched: false, prompt: clean }
  }

  interface RoutePrefixCandidate {
    trigger: string
    triggerLower: string
    route: BotRouteEntry
    targetBot: string
    isExplicitName: boolean
  }

  const candidates: RoutePrefixCandidate[] = []
  for (const route of routes) {
    const name = route.name.trim()
    const targetBot = route.targetBot?.trim() || name
    if (name && !isReservedBotRouteName(name)) {
      candidates.push({
        trigger: name,
        triggerLower: name.toLowerCase(),
        route,
        targetBot,
        isExplicitName: true
      })
    }
    if (targetBot && !isReservedBotRouteName(targetBot) && targetBot.toLowerCase() !== name.toLowerCase()) {
      candidates.push({
        trigger: targetBot,
        triggerLower: targetBot.toLowerCase(),
        route,
        targetBot,
        isExplicitName: false
      })
    }
  }

  candidates.sort((a, b) => {
    const lenDiff = b.trigger.length - a.trigger.length
    if (lenDiff !== 0) return lenDiff
    return Number(b.isExplicitName) - Number(a.isExplicitName)
  })

  const body = clean.slice(1)
  for (const cand of candidates) {
    if (body.length < cand.trigger.length) continue
    if (body.slice(0, cand.trigger.length).toLowerCase() !== cand.triggerLower) continue
    const rest = body.slice(cand.trigger.length)
    if (rest !== '' && !/^[\s:：]/.test(rest)) continue
    const prompt = rest.replace(/^(?:[:：]\s*|\s+)/, '').trim()
    return {
      matched: true,
      route: cand.route,
      targetBot: cand.targetBot,
      matchedTrigger: cand.trigger,
      prompt
    }
  }

  return { matched: false, prompt: clean }
}

export type NewCommandMatchResult =
  | { matched: true; prompt: string }
  | { matched: false; prompt: string }

/**
 * Matches `/new` command prefix (case-insensitive), requiring end-of-message, whitespace, or
 * colon (`:` / `：`) immediately after `/new` so `/new2` or `/newbie` never false-matches.
 */
export function extractNewCommand(
  text: string,
  options: { stripMentions?: boolean } = {}
): NewCommandMatchResult {
  const clean = options.stripMentions === false ? text.trim() : stripLeadingMentions(text)
  if (!/^\/new(?=$|[\s:：])/i.test(clean)) {
    return { matched: false, prompt: clean }
  }
  const rest = clean.slice(4)
  const prompt = rest.replace(/^(?:[:：]\s*|\s+)/, '').trim()
  return { matched: true, prompt }
}

export function buildSessionResetReplyText(targetBot: string, dispatchMode?: DispatchMode): string {
  if (dispatchMode === 'webhook') {
    return `当前为 webhook 派发模式，每次请求默认都会开启全新的 Orca 会话，无需手动重置（目标 Bot：${targetBot}）。`
  }
  return `已重置与 ${targetBot} 的 Orca 会话，下一条消息将开启全新会话。`
}

interface ResolvedRouteAndCommand {
  routeMatched: boolean
  isNewSession: boolean
  selectedRoute: BotRouteEntry
  targetBot: string
  matchedTrigger?: string
  promptText: string
}

function resolveCommandAndRoute(
  text: string,
  routes: readonly BotRouteEntry[],
  defaultRoute: BotRouteEntry,
  options: { stripMentions: boolean }
): ResolvedRouteAndCommand {
  const defaultTargetBot = defaultRoute.targetBot?.trim() || defaultRoute.name
  const routeMatch = extractBotRouteCommand(text, routes, { stripMentions: options.stripMentions })
  if (routeMatch.matched) {
    const subNew = extractNewCommand(routeMatch.prompt, { stripMentions: false })
    return {
      routeMatched: true,
      isNewSession: subNew.matched,
      selectedRoute: routeMatch.route,
      targetBot: routeMatch.targetBot,
      matchedTrigger: routeMatch.matchedTrigger,
      promptText: subNew.matched ? subNew.prompt : routeMatch.prompt
    }
  }

  const newMatch = extractNewCommand(text, { stripMentions: options.stripMentions })
  if (newMatch.matched) {
    const subRoute = extractBotRouteCommand(newMatch.prompt, routes, { stripMentions: false })
    if (subRoute.matched) {
      return {
        routeMatched: true,
        isNewSession: true,
        selectedRoute: subRoute.route,
        targetBot: subRoute.targetBot,
        matchedTrigger: subRoute.matchedTrigger,
        promptText: subRoute.prompt
      }
    }
    return {
      routeMatched: false,
      isNewSession: true,
      selectedRoute: defaultRoute,
      targetBot: defaultTargetBot,
      matchedTrigger: 'new',
      promptText: newMatch.prompt
    }
  }

  return {
    routeMatched: false,
    isNewSession: false,
    selectedRoute: defaultRoute,
    targetBot: defaultTargetBot,
    promptText: text.trim()
  }
}

/** `<domain>|<appId>` prefix shared by every conversation of the currently configured Feishu app. */
export function buildAppScope(domain: string, appId: string): string {
  return `${domain.replace(/\/+$/, '')}|${appId || 'local-app'}`
}

/**
 * Derives the per-conversation binding scope and the opaque `conversation_key` handed to the Bot.
 * The key is a stable SHA-256 digest of `<app scope>|<bot>|<chat_id>|<thread/root>` so it survives
 * restarts while never exposing `chat_id` or `app_id` to the Bot, its automations, or logs.
 */
export function buildConversationKey(params: {
  domain: string
  appId: string
  targetBot?: string
  chatId: string
  chatType: FeishuChatType
  threadId?: string
  rootId?: string
  messageId: string
}): { tenantAppScope: string; threadOrRootId: string; conversationKey: string } {
  const botScope = params.targetBot?.trim()
  const baseScope = buildAppScope(params.domain, params.appId)
  const tenantAppScope = botScope ? `${baseScope}|${botScope.toLowerCase()}` : baseScope
  const threadOrRootId = params.threadId
    ? `thread:${params.threadId}`
    : params.rootId
      ? `root:${params.rootId}`
      : params.chatType === 'p2p'
        ? `dm:${params.chatId}`
        : `msg:${params.messageId}`
  const digest = createHash('sha256')
    .update(`${tenantAppScope}|${params.chatId}|${threadOrRootId}`)
    .digest('hex')
    .slice(0, 32)
  return {
    tenantAppScope,
    threadOrRootId,
    conversationKey: `conv_${digest}`
  }
}

export type NotifyTargetDecision =
  | { allowed: true }
  | { allowed: false; reason: 'owner_unpaired' | 'not_owner_dm' | 'group_not_allowed' | 'app_changed'; message: string }

/**
 * Re-checks, at send time, that a persisted conversation may still receive Bot-initiated messages
 * (`lark_bridge_notify` and late complete/fail): only the paired Owner's DM, or a group that is still
 * permitted by `allowedChatIds` (exact `chat_id` or `*`), under the currently configured Feishu app.
 * Messages never echo `chat_id`.
 */
export function evaluateNotifyTarget(
  target: Pick<ConversationBinding, 'chatId' | 'chatType' | 'tenantAppScope'>,
  ctx: { ownerState: OwnerPairingState; allowedChatIds: readonly string[]; appScope: string }
): NotifyTargetDecision {
  if (!ctx.ownerState.ownerOpenId) {
    return {
      allowed: false,
      reason: 'owner_unpaired',
      message: 'No Owner is paired with this bridge; proactive messages are disabled until pairing is completed.'
    }
  }
  if (target.tenantAppScope !== ctx.appScope && !target.tenantAppScope.startsWith(`${ctx.appScope}|`)) {
    return {
      allowed: false,
      reason: 'app_changed',
      message: 'This conversation belongs to a previously configured Feishu app and can no longer be messaged.'
    }
  }
  if (target.chatType === 'p2p') {
    if (!ctx.ownerState.ownerDmChatId || target.chatId !== ctx.ownerState.ownerDmChatId) {
      return {
        allowed: false,
        reason: 'not_owner_dm',
        message: 'This direct-message conversation is not the paired Owner\'s DM (the Owner may have been re-paired or revoked).'
      }
    }
    return { allowed: true }
  }
  if (!isGroupChatAllowed(ctx.allowedChatIds, target.chatId)) {
    return {
      allowed: false,
      reason: 'group_not_allowed',
      message: 'This group conversation is no longer in the allowedChatIds allowlist.'
    }
  }
  return { allowed: true }
}

export type GuardDecision =
  | {
      action: 'dispatch'
      targetBot: string
      webhookUrl: string
      promptText: string
      replyInThreadPreferred: boolean
      /** True when Owner prefixed the prompt with `/new` so the old Orca session must be cleared first. */
      resetSession?: boolean
    }
  | {
      action: 'reset_session'
      targetBot: string
      replyText: string
      replyInThreadPreferred: boolean
    }
  | {
      action: 'pair_success'
      nextOwnerState: OwnerPairingState
      replyText: string
      /** `code`: a valid `/pair` code; `prebound`: sender matched the one-click creator's open_id. */
      via: 'code' | 'prebound'
    }
  | {
      action: 'reply_only'
      nextOwnerState?: OwnerPairingState
      replyText: string
      reason:
        | 'pairing_required'
        | 'pairing_invalid'
        | 'pairing_expired'
        | 'pairing_locked'
        | 'already_paired'
        | 'unauthorized_sender'
        | 'empty_prompt'
    }
  | {
      action: 'ignore'
      reason: 'non_user_sender' | 'group_not_allowed' | 'group_missing_mention_or_prefix'
    }

export interface GuardContext {
  ownerState: OwnerPairingState
  allowedChatIds: readonly string[]
  defaultRoute: BotRouteEntry
  routes: readonly BotRouteEntry[]
  botOpenId?: string
  /** Lets the paired Owner trigger `/<BotName>` in allowed groups without @bot (opt-in). */
  allowGroupPrefixWithoutMention?: boolean
  /** Currently configured Feishu App ID; a pre-bound expected Owner only counts for this app. */
  appId?: string
  /** Current Bot dispatch mode (`orca-cli` session reuse vs `webhook` per-request run). */
  dispatchMode?: DispatchMode
  now: number
}

/**
 * True only for a verified self-mention. Without a known bot open_id (bot info lookup failed)
 * mention routing is disabled: Feishu permissions granted for other features (e.g.
 * `im:message.group_msg`) would otherwise let `@Alice` count as `@bot`.
 */
function messageMentionsBot(msg: LarkIncomingMessage, botOpenId: string | undefined): boolean {
  if (!botOpenId || !msg.mentions || msg.mentions.length === 0) return false
  return msg.mentions.some((m) => m.openId === botOpenId)
}

function evaluatePairingVerification(
  msg: LarkIncomingMessage,
  ownerState: OwnerPairingState,
  now: number,
  defaultBotName: string
): GuardDecision {
  const attempt = extractPairingAttempt(msg.text)
  const pending = ownerState.pendingCode
  if (!attempt) {
    return {
      action: 'reply_only',
      reason: 'pairing_required',
      replyText:
        '当前 Orca Bot 尚未完成 Owner 认主。请在 Orca 右侧「Lark Bot」面板点击「生成配对码」，然后在本私聊发送 `/pair <6位配对码>` 完成绑定。'
    }
  }
  if (!pending) {
    return {
      action: 'reply_only',
      reason: 'pairing_required',
      replyText:
        '当前没有有效的配对码。请先在 Orca 右侧「Lark Bot」面板生成新的 6 位配对码后再发送。'
    }
  }
  if (now > pending.expiresAt) {
    return {
      action: 'reply_only',
      reason: 'pairing_expired',
      nextOwnerState: { ...ownerState, pendingCode: undefined },
      replyText: '该配对码已过期（有效期 10 分钟）。请在 Orca「Lark Bot」面板重新生成配对码。'
    }
  }
  if (attempt === pending.code) {
    return {
      action: 'pair_success',
      via: 'code',
      nextOwnerState: {
        ownerOpenId: msg.senderOpenId,
        ownerDmChatId: msg.chatId,
        pairedAt: now,
        pendingCode: undefined
      },
      replyText: `配对成功！已将当前飞书账号绑定为本机 Orca Bot 的唯一 Owner。现在可直接私聊发送需求，或在白名单群内 \`@机器人 /${defaultBotName} <需求>\` 触发。`
    }
  }
  const nextAttempts = pending.attempts + 1
  if (nextAttempts >= pending.maxAttempts) {
    return {
      action: 'reply_only',
      reason: 'pairing_locked',
      nextOwnerState: { ...ownerState, pendingCode: undefined },
      replyText: `配对码错误次数已达上限（${pending.maxAttempts} 次），当前配对码已作废。请在 Orca 面板重新生成。`
    }
  }
  return {
    action: 'reply_only',
    reason: 'pairing_invalid',
    nextOwnerState: {
      ...ownerState,
      pendingCode: { ...pending, attempts: nextAttempts }
    },
    replyText: `配对码不正确（剩余 ${pending.maxAttempts - nextAttempts} 次机会）。`
  }
}

/**
 * DM while no Owner is paired. A one-click creator's open_id (`expectedOwnerOpenId`) is only a
 * hint: it becomes the Owner solely when this DM's authenticated sender is exactly that open_id
 * under the same configured app. Anyone else gets the normal `/pair` flow (and the mismatch is
 * recorded so the panel can tell the user to pair with a code); nobody is paired implicitly.
 */
function evaluateUnpairedDm(msg: LarkIncomingMessage, ctx: GuardContext): GuardDecision {
  const { ownerState, now, defaultRoute } = ctx
  const expected = ownerState.expectedOwnerOpenId
  const sameApp = Boolean(expected && ctx.appId && ownerState.expectedOwnerAppId === ctx.appId)
  if (sameApp && msg.senderOpenId === expected) {
    return {
      action: 'pair_success',
      via: 'prebound',
      nextOwnerState: {
        ownerOpenId: msg.senderOpenId,
        ownerDmChatId: msg.chatId,
        pairedAt: now
      },
      replyText: `已自动完成 Owner 认主：你就是一键创建这个飞书机器人的账号。请重新发送你的需求，或在白名单群内 \`@机器人 /${defaultRoute.name} <需求>\` 触发。`
    }
  }
  const decision = evaluatePairingVerification(msg, ownerState, now, defaultRoute.name)
  if (sameApp && decision.action === 'reply_only') {
    return {
      ...decision,
      nextOwnerState: { ...(decision.nextOwnerState ?? ownerState), expectedOwnerMismatchAt: now }
    }
  }
  return decision
}

/**
 * Evaluates access control, 6-digit DM owner pairing, already-paired `/pair` interception,
 * DM direct passthrough + `/<BotName>` multi-bot routing, and opt-in group allowlist
 * (`@bot /<BotName> ...`, or Owner-only `/<BotName> ...` when `allowGroupPrefixWithoutMention`) rules.
 */
export function evaluateIncomingMessage(
  msg: LarkIncomingMessage,
  ctx: GuardContext
): GuardDecision {
  // Never process bot/app self-messages to avoid echo loops.
  if (msg.senderType && msg.senderType !== 'user') {
    return { action: 'ignore', reason: 'non_user_sender' }
  }

  const { ownerState, now, defaultRoute, routes } = ctx

  if (msg.chatType === 'p2p') {
    // Unpaired state: only accept 6-digit pairing code in DM; never wake Bot.
    if (!ownerState.ownerOpenId) {
      return evaluateUnpairedDm(msg, ctx)
    }

    // Already paired: non-owner DM either validates an active pairing code (if generated) or is rejected.
    if (msg.senderOpenId !== ownerState.ownerOpenId) {
      if (isPairCommand(msg.text) && ownerState.pendingCode) {
        return evaluatePairingVerification(msg, ownerState, now, defaultRoute.name)
      }
      return {
        action: 'reply_only',
        reason: 'unauthorized_sender',
        replyText: '抱歉，本机 Orca Bot 已绑定其他 Owner，未授权的私聊消息不会唤醒 Bot。'
      }
    }

    // Paired Owner sending `/pair` (with or without code): intercept directly without waking Bot.
    if (isPairCommand(msg.text)) {
      return {
        action: 'reply_only',
        reason: 'already_paired',
        replyText:
          '你的飞书账号已完成 Owner 配对，直接发消息即可与机器人对话；如需换绑请在 Orca 右侧「Lark Bot」面板撤销配对。'
      }
    }

    // Paired Owner DM: match `/<BotName>` route and/or `/new` session reset, otherwise route to default `targetBot`.
    const resolved = resolveCommandAndRoute(msg.text, routes, defaultRoute, { stripMentions: true })
    if (resolved.isNewSession && !resolved.promptText) {
      return {
        action: 'reset_session',
        targetBot: resolved.targetBot,
        replyText: buildSessionResetReplyText(resolved.targetBot, ctx.dispatchMode),
        replyInThreadPreferred: Boolean(msg.threadId || msg.rootId)
      }
    }
    if (!resolved.promptText) {
      return {
        action: 'reply_only',
        reason: 'empty_prompt',
        replyText: resolved.routeMatched
          ? `请在 \`/${resolved.matchedTrigger}\` 后附带具体任务内容。`
          : '请输入具体需求内容后再发送给 Orca Bot。'
      }
    }
    return {
      action: 'dispatch',
      targetBot: resolved.targetBot,
      webhookUrl: resolved.selectedRoute.webhookUrl,
      promptText: resolved.promptText,
      replyInThreadPreferred: Boolean(msg.threadId || msg.rootId),
      ...(resolved.isNewSession ? { resetSession: true } : {})
    }
  }

  // Group chat: opt-in allowlist (exact `chat_id` or `*`) + (@bot | Owner prefix-only opt-in) + `/<BotName>` (or `/new`) prefix + owner check.
  if (!isGroupChatAllowed(ctx.allowedChatIds, msg.chatId)) {
    return { action: 'ignore', reason: 'group_not_allowed' }
  }

  const mentioned = messageMentionsBot(msg, ctx.botOpenId)
  // Bare-prefix routing needs the original text itself to start with `/<BotName>` or `/new`: stripping
  // other people's leading mentions would turn `@Alice /Rotta ...` into a bot command.
  const resolved = resolveCommandAndRoute(msg.text, routes, defaultRoute, { stripMentions: mentioned })
  if (!resolved.routeMatched && !resolved.isNewSession) {
    return { action: 'ignore', reason: 'group_missing_mention_or_prefix' }
  }
  if (!mentioned) {
    // Without @bot only the paired Owner may trigger (when opted in); everyone else is ignored
    // silently so the bot never replies to ordinary group chatter.
    const isOwner = Boolean(ownerState.ownerOpenId) && msg.senderOpenId === ownerState.ownerOpenId
    if (!ctx.allowGroupPrefixWithoutMention || !isOwner) {
      return { action: 'ignore', reason: 'group_missing_mention_or_prefix' }
    }
  }

  if (!ownerState.ownerOpenId || msg.senderOpenId !== ownerState.ownerOpenId) {
    return {
      action: 'reply_only',
      reason: 'unauthorized_sender',
      replyText: `仅已配对的本机 Owner 可在白名单群内通过 \`@机器人 /${resolved.matchedTrigger ?? defaultRoute.name}\` 唤醒 Orca Bot。`
    }
  }

  if (resolved.isNewSession && !resolved.promptText) {
    return {
      action: 'reset_session',
      targetBot: resolved.targetBot,
      replyText: buildSessionResetReplyText(resolved.targetBot, ctx.dispatchMode),
      replyInThreadPreferred: Boolean(msg.threadId || msg.rootId)
    }
  }

  if (!resolved.promptText) {
    return {
      action: 'reply_only',
      reason: 'empty_prompt',
      replyText: `请在 \`/${resolved.matchedTrigger}\` 后附带具体任务内容，例如：\`${mentioned ? '@机器人 ' : ''}/${resolved.matchedTrigger} 帮我看下当前分支改动\`。`
    }
  }

  return {
    action: 'dispatch',
    targetBot: resolved.targetBot,
    webhookUrl: resolved.selectedRoute.webhookUrl,
    promptText: resolved.promptText,
    replyInThreadPreferred: true,
    ...(resolved.isNewSession ? { resetSession: true } : {})
  }
}
