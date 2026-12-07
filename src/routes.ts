import type { BotRouteEntry, BotRouteSummary, DispatchMode } from './types'

/**
 * Valid Orca Bot name or route alias:
 * - Allows internal ASCII spaces (e.g. `充电专家 Volt`, `大元帅 Boss`).
 * - Forbids leading/trailing whitespace, `/`, `:` / `：`, newlines, tabs, and control chars.
 */
export const VALID_BOT_NAME_RE =
  /^[^\s/:：\u0000-\u001f\u007f-\u009f]+(?: +[^\s/:：\u0000-\u001f\u007f-\u009f]+)*$/

/**
 * Built-in slash command keywords reserved by the bridge (case-insensitive) so they can never be
 * configured as a Bot route trigger, alias, or targetBot name.
 */
export const RESERVED_BOT_ROUTE_NAMES = new Set(['new'])

export function isReservedBotRouteName(name: string): boolean {
  return RESERVED_BOT_ROUTE_NAMES.has(name.trim().toLowerCase())
}

export function isValidBotRouteName(name: string): boolean {
  const trimmed = name.trim()
  return Boolean(trimmed) && VALID_BOT_NAME_RE.test(trimmed) && !isReservedBotRouteName(trimmed)
}

const HTTP_WEBHOOK_URL_RE = /^https?:\/\/\S+$/i

interface ParsedRoutePair {
  name: string
  targetBot: string
  webhookUrl: string
}

/** Masks a webhook URL to protocol + host only so secrets/keys are never echoed. */
export function maskWebhookUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    const u = new URL(trimmed)
    return `${u.protocol}//${u.host}/…`
  } catch {
    return 'configured'
  }
}

function parseRouteKeyValue(
  rawKey: string,
  rawVal: string,
  allowEmptyWebhook: boolean
): ParsedRoutePair | null {
  const name = rawKey.trim()
  if (!isValidBotRouteName(name)) return null

  const val = rawVal.trim()
  if (HTTP_WEBHOOK_URL_RE.test(val)) {
    return { name, targetBot: name, webhookUrl: val }
  }

  // Optional `Alias=Real Bot Name=https://...` form (usable in both modes without breaking URL query `=`).
  const nestedEq = val.indexOf('=')
  if (nestedEq > 0) {
    const maybeTarget = val.slice(0, nestedEq).trim()
    const maybeUrl = val.slice(nestedEq + 1).trim()
    if (isValidBotRouteName(maybeTarget) && HTTP_WEBHOOK_URL_RE.test(maybeUrl)) {
      return { name, targetBot: maybeTarget, webhookUrl: maybeUrl }
    }
  }

  if (!allowEmptyWebhook) {
    return null
  }

  if (!val) {
    return { name, targetBot: name, webhookUrl: '' }
  }
  if (isValidBotRouteName(val)) {
    return { name, targetBot: val, webhookUrl: '' }
  }
  return null
}

function parseExtraRoutePairs(raw: string, allowEmptyWebhook: boolean): ParsedRoutePair[] {
  const trimmed = raw.trim()
  if (!trimmed) return []

  // JSON array format (orca-cli mode): ["充电专家 Volt", "Volt=充电专家 Volt"]
  if (allowEmptyWebhook && trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (Array.isArray(parsed)) {
        const entries: ParsedRoutePair[] = []
        for (const item of parsed) {
          if (typeof item !== 'string') continue
          const token = item.trim()
          if (!token) continue
          const eqIndex = token.indexOf('=')
          if (eqIndex > 0) {
            const pair = parseRouteKeyValue(token.slice(0, eqIndex), token.slice(eqIndex + 1), true)
            if (pair) entries.push(pair)
          } else if (isValidBotRouteName(token)) {
            entries.push({ name: token, targetBot: token, webhookUrl: '' })
          }
        }
        return entries
      }
    } catch {
      // Fall through to line-based parser if JSON is malformed.
    }
  }

  // JSON object format:
  // - orca-cli mode: { "Volt": "充电专家 Volt", "Coder": "" } (or webhook URL value)
  // - webhook mode:  { "Coder": "https://...", "充电专家 Volt": "https://..." }
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const entries: ParsedRoutePair[] = []
        for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof val !== 'string') continue
          const pair = parseRouteKeyValue(key, val, allowEmptyWebhook)
          if (pair) entries.push(pair)
        }
        return entries
      }
    } catch {
      // Fall through to line-based parser if JSON is malformed.
    }
  }

  // Line-based format:
  // - `Alias=Real Bot Name` (orca-cli mode) or `BotName=https://...` (both modes)
  // - Bare Bot names separated by newlines or commas/semicolons (orca-cli mode; internal spaces preserved)
  const entries: ParsedRoutePair[] = []
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eqIndex = line.indexOf('=')
    if (eqIndex > 0) {
      const pair = parseRouteKeyValue(line.slice(0, eqIndex), line.slice(eqIndex + 1), allowEmptyWebhook)
      if (pair) entries.push(pair)
      continue
    }
    if (allowEmptyWebhook && eqIndex < 0) {
      for (const token of line.split(/[,;，；\t]+/)) {
        const name = token.trim()
        if (isValidBotRouteName(name)) {
          entries.push({ name, targetBot: name, webhookUrl: '' })
        }
      }
    }
  }
  return entries
}

/**
 * Builds the normalized multi-bot routing table from default `targetBot`/`webhookUrl`
 * plus optional `botRoutes`. Matching is case-insensitive while preserving canonical names.
 * In `orca-cli` mode, routes do not require a Webhook URL and support `Alias=Real Bot Name`
 * mappings as well as direct Bot names (including names with internal spaces).
 */
export function resolveBotRoutes(params: {
  targetBot: string
  webhookUrl: string
  botRoutes: string
  dispatchMode?: DispatchMode
}): { defaultRoute: BotRouteEntry; routes: BotRouteEntry[] } {
  const rawDefault = params.targetBot.trim()
  const defaultName = isValidBotRouteName(rawDefault) ? rawDefault : 'MyBot'
  const defaultUrl = params.webhookUrl.trim()
  const allowEmptyWebhook = params.dispatchMode === 'orca-cli'

  const byLower = new Map<string, BotRouteEntry>()
  const defaultRoute: BotRouteEntry = {
    name: defaultName,
    targetBot: defaultName,
    webhookUrl: defaultUrl,
    isDefault: true
  }
  byLower.set(defaultName.toLowerCase(), defaultRoute)

  for (const extra of parseExtraRoutePairs(params.botRoutes, allowEmptyWebhook)) {
    const key = extra.name.toLowerCase()
    const existing = byLower.get(key)
    if (existing) {
      // Allow botRoutes to fill in or override URL / alias target for the same route while keeping default flag.
      if (extra.webhookUrl) {
        existing.webhookUrl = extra.webhookUrl
      }
      if (extra.targetBot) {
        existing.targetBot = extra.targetBot
      }
    } else {
      byLower.set(key, {
        name: extra.name,
        targetBot: extra.targetBot,
        webhookUrl: extra.webhookUrl,
        isDefault: false
      })
    }
  }

  return {
    defaultRoute,
    routes: Array.from(byLower.values())
  }
}

export function findBotRouteByName(
  routes: readonly BotRouteEntry[],
  candidateName: string
): BotRouteEntry | undefined {
  const target = candidateName.trim().toLowerCase()
  if (!target || isReservedBotRouteName(target)) return undefined
  return (
    routes.find((r) => r.name.toLowerCase() === target) ??
    routes.find((r) => r.targetBot?.trim().toLowerCase() === target)
  )
}

export function summarizeBotRoutes(routes: readonly BotRouteEntry[]): BotRouteSummary[] {
  return routes.map((r) => {
    const resolvedTarget = r.targetBot?.trim() || r.name
    return {
      name: r.name,
      ...(resolvedTarget !== r.name ? { targetBot: resolvedTarget } : {}),
      webhookConfigured: r.webhookUrl.trim().length > 0,
      webhookUrlPreview: maskWebhookUrl(r.webhookUrl),
      isDefault: r.isDefault
    }
  })
}
