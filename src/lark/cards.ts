import type { ProgressEntry } from '../types'
import { truncateRunes } from './message-content'

/**
 * Upper bound for the whole serialized card (UTF-8 bytes). Feishu rejects card content above
 * 30 KB on send / reply / patch; the margin covers request envelope differences.
 */
export const MAX_CARD_BYTES = 28 * 1024
/** Display cap for the (user-configurable) bot name on cards. */
export const MAX_BOT_NAME_RUNES = 64
export const CARD_TEXT_LIMITS = {
  prompt: 180,
  progressEntries: 5,
  progressStage: 80,
  progressText: 2000,
  answer: 12000,
  error: 2000
} as const
const encoder = new TextEncoder()

export function buildWaitingInputCard(record: import('../types').BridgeRequestRecord): Record<string, unknown> {
  const value = (action: string) => ({ action, requestId: record.requestId, nonce: record.nonce, revision: record.revision })
  const button = (label: string, action: string, submit = false): Record<string, unknown> => ({
    tag: 'button', text: { tag: 'plain_text', content: label }, type: submit ? 'primary' : 'default',
    ...(submit ? { form_action_type: 'submit', name: 'submit_links' } : {}), behaviors: [{ type: 'callback', value: value(action) }]
  })
  const safe = (text: string) => truncateUtf8(text.replace(/https?:\/\/\S+/g, '[云文件链接]').replace(/(?:\/[\w.~-]+){2,}/g, '[路径]').replace(/[<>]/g, ''), 300)
  const elements: Record<string, unknown>[] = []
  for (const file of record.oversizedFiles ?? []) {
    const size = file.actualBytes === undefined ? '未知大小' : `${(file.actualBytes / 1048576).toFixed(1)} MB`
    elements.push({ tag: 'markdown', content: `${safe(file.fileName)} · ${size} / 上限 ${(file.maxBytes / 1048576).toFixed(0)} MB · ${safe(file.location)}\n${file.status === 'ready' ? '✅ 已就绪' : file.error ? `<font color="red">${safe(file.error)}</font>` : '请提供飞书云文件链接或白名单共享文件路径'}` })
    if (file.status !== 'ready') elements.push({ tag: 'input', name: `f_${file.slot}`, required: false,
      placeholder: { tag: 'plain_text', content: '飞书云文件链接 / 白名单共享文件路径' }, default_value: truncateUtf8(file.inputValue ?? '', 1000) })
  }
  elements.push(button('继续执行', 'submit_links', true))
  const card: Record<string, unknown> = { schema: '2.0', header: { template: 'orange', title: { tag: 'plain_text', content: '等待补充超限文件 · WAITING_INPUT' } },
    body: { elements: [{ tag: 'form', name: 'oversized_files', elements }, button('忽略超限文件直接执行', 'ignore_continue'), button('取消任务', 'cancel')] } }
  if (jsonByteLength(card) > MAX_CARD_BYTES) throw new Error('等待输入卡片超过大小限制')
  return card
}

/** UTF-8 byte length of the JSON-serialized value. */
export function jsonByteLength(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length
}

/** Truncates to at most `maxBytes` UTF-8 bytes (including the `…` marker) on code-point boundaries. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (encoder.encode(text).length <= maxBytes) return text
  const budget = Math.max(0, maxBytes - 3) // `…` is 3 bytes
  let used = 0
  let out = ''
  for (const rune of text) {
    const size = encoder.encode(rune).length
    if (used + size > budget) break
    used += size
    out += rune
  }
  return `${out}…`
}

/**
 * Renders a card around one variable-size body text and shrinks only that text until the whole
 * serialized card (header, source block, footer, AppLink included) fits `MAX_CARD_BYTES`.
 */
function fitCard(text: string, render: (body: string) => Record<string, unknown>): Record<string, unknown> {
  let body = text
  let card = render(body)
  for (let i = 0; i < 4; i++) {
    const over = jsonByteLength(card) - MAX_CARD_BYTES
    if (over <= 0) break
    // Each removed source byte removes at least one serialized byte (JSON never shrinks text).
    body = truncateUtf8(body, Math.max(0, encoder.encode(body).length - over - 16))
    card = render(body)
  }
  return card
}

export type CardStage = 'received' | 'preparing' | 'processing' | 'completed' | 'failed' | 'timeout'

export interface BuildProgressCardParams {
  stage: CardStage
  botName: string
  requestId: string
  promptPreview: string
  progressHistory?: readonly ProgressEntry[]
  preparationLines?: readonly string[]
  preparationDispatching?: boolean
  finalAnswer?: string
  errorMessage?: string
  /** Optional grey note shown above the body (e.g. late delivery after timeout). */
  note?: string
  /** Set for group requests answered in the Owner DM: adds a source note + jump-back button. */
  source?: { chatId: string; domain: string }
}

/**
 * Feishu / Lark AppLink (`/client/chat/open?openChatId=`) that opens a chat by `chat_id`
 * in the desktop or mobile client.
 */
export function buildChatAppLink(domain: string, chatId: string): string {
  const host = /larksuite\.com/i.test(domain) ? 'applink.larksuite.com' : 'applink.feishu.cn'
  return `https://${host}/client/chat/open?openChatId=${encodeURIComponent(chatId)}`
}

const STAGE_META: Record<CardStage, { title: string; template: string; badge: string }> = {
  preparing: { title: '正在准备请求', template: 'wathet', badge: 'PREPARING' },
  received: {
    title: '已收到请求',
    template: 'wathet',
    badge: 'QUEUED'
  },
  processing: {
    title: '正在处理中',
    template: 'blue',
    badge: 'WORKING'
  },
  completed: {
    title: '处理完成',
    template: 'green',
    badge: 'DONE'
  },
  failed: {
    title: '处理失败',
    template: 'red',
    badge: 'FAILED'
  },
  timeout: {
    title: '处理超时',
    template: 'orange',
    badge: 'TIMEOUT'
  }
}

/** Code-point safe (never splits a surrogate pair). */
function truncate(text: string, maxRunes: number): string {
  return truncateRunes(text.trim(), maxRunes)
}

/** Source note + AppLink jump-back button shown on cards delivered privately to the Owner DM. */
function sourceElements(source: { chatId: string; domain: string }): Record<string, unknown>[] {
  return [
    {
      tag: 'markdown',
      content: '<font color="grey">来源：白名单群聊 · 私密回复（群内不展示进度与结果）</font>'
    },
    {
      tag: 'button',
      text: { tag: 'plain_text', content: '回到来源群聊' },
      type: 'default',
      size: 'small',
      behaviors: [{ type: 'open_url', default_url: buildChatAppLink(source.domain, source.chatId) }]
    }
  ]
}

/** Minimal card for a private guard notice (e.g. empty prompt) sent to the Owner DM. */
export function buildNoticeCard(text: string, source: { chatId: string; domain: string }): Record<string, unknown> {
  return fitCard(truncate(text, 2000), (content) => ({
    schema: '2.0',
    body: { elements: [{ tag: 'markdown', content }, ...sourceElements(source)] }
  }))
}

/**
 * Builds a Feishu Interactive Card (JSON 2.0) for each stage of the Bot request lifecycle.
 */
export function buildStageCard(input: BuildProgressCardParams): Record<string, unknown> {
  // Bound configurable metadata before fitting the body: the bot name repeats in header,
  // footer and text, and must not be able to exhaust the card byte budget on its own.
  const params = { ...input, botName: truncate(input.botName, MAX_BOT_NAME_RUNES) }
  const meta = STAGE_META[params.stage]
  const requestFooter = params.stage === 'failed' || params.stage === 'timeout'
    ? ` · Request: \`${params.requestId}\``
    : ''
  let mainText: string

  if (params.stage === 'received') {
    mainText = `**${params.botName}** 已接收请求，正在派发处理…\n> ${truncate(params.promptPreview, CARD_TEXT_LIMITS.prompt)}`
  } else if (params.stage === 'preparing') {
    mainText = `> ${truncate(params.promptPreview, CARD_TEXT_LIMITS.prompt)}\n\n**准备进展**\n${[...(params.preparationLines ?? []), ...(params.preparationDispatching ? [`⏳ 正在唤醒 **${params.botName}**…`] : [])].slice(-4).map((line) => truncate(line, 350)).join('\n')}`
  } else if (params.stage === 'processing') {
    const recentSteps = (params.progressHistory ?? []).slice(-CARD_TEXT_LIMITS.progressEntries)
    const lines =
      recentSteps.length > 0
        ? recentSteps.map((entry) => {
            const text = truncate(entry.text, CARD_TEXT_LIMITS.progressText)
            return entry.stage ? `- **${truncate(entry.stage, CARD_TEXT_LIMITS.progressStage)}**：${text}` : `- ${text}`
          })
        : [`- 已交由 **${params.botName}** 推进中，等待阶段汇报…`]
    mainText = `**当前进展**\n${lines.join('\n')}`
  } else if (params.stage === 'completed') {
    mainText = truncate(params.finalAnswer?.trim() || '（Bot 已完成处理，但未返回正文）', CARD_TEXT_LIMITS.answer)
  } else if (params.stage === 'timeout') {
    mainText = truncate(
      params.errorMessage?.trim() ||
        `等待 **${params.botName}** 回传结果超时。可在 Orca 中检查对应自动化运行记录，或重新发送消息重试。`,
      CARD_TEXT_LIMITS.error
    )
  } else {
    mainText = `**执行出错**：${truncate(params.errorMessage?.trim() || '未知错误', CARD_TEXT_LIMITS.error)}`
  }

  return fitCard(mainText, (content) => {
    const elements: Record<string, unknown>[] = []
    if (params.note?.trim()) {
      elements.push({ tag: 'markdown', content: `<font color="grey">${truncate(params.note, 300)}</font>` })
    }
    elements.push({ tag: 'markdown', content })
    if (params.source) {
      elements.push(...sourceElements(params.source))
    }
    elements.push({ tag: 'hr' })
    elements.push({
      tag: 'markdown',
      content: `<font color="grey">Bot: ${params.botName}${requestFooter} · Status: ${meta.badge}</font>`
    })
    return {
      schema: '2.0',
      config: {
        wide_screen_mode: true,
        update_multi: true
      },
      header: {
        template: meta.template,
        title: {
          tag: 'plain_text',
          content: `${params.botName} · ${meta.title}`
        }
      },
      body: {
        elements
      }
    }
  })
}

/**
 * Builds the card for a proactive Bot -> Feishu push (`lark_bridge_notify`), styled like the
 * final-answer card so async results read the same as synchronous ones.
 */
export function buildNotifyCard(params: {
  botName: string
  notifyId: string
  text: string
}): Record<string, unknown> {
  return {
    schema: '2.0',
    config: {
      wide_screen_mode: true,
      update_multi: true
    },
    header: {
      template: 'indigo',
      title: {
        tag: 'plain_text',
        content: `${params.botName} · 消息推送`
      }
    },
    body: {
      elements: [
        { tag: 'markdown', content: truncate(params.text, CARD_TEXT_LIMITS.answer) },
        { tag: 'hr' },
        {
          tag: 'markdown',
          content: `<font color="grey">Bot: ${params.botName} · Notify: \`${params.notifyId}\` · Status: NOTIFY</font>`
        }
      ]
    }
  }
}
