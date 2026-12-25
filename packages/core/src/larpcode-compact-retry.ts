// Compact-body retry for size/quota refusals from opencode.ai's free tier.
//
// Port of the fix first proposed in Tazmyan/LarpCode#38. That version
// rerouted refusals to a Pollinations fallback whose free Classic API rejects
// prompts over 16,000 characters counting messages and tools, and capped the
// fallback body at 14,000 serialized characters so it could not die with the
// "Prompt too long" it was meant to recover from. The fallback provider is
// gone in the current architecture, but the refusal cluster behind #12, #18,
// #20, #28, #29, #32, #33, #35 and #37 is not: a 413 means the gateway
// rejected the request size outright, and a 400 whose body names a quota or
// size limit is the same bucket wearing another code. For those, retry once
// against the same endpoint with a compact body under the same 14,000
// character budget. A bare 400 with no such signature is a genuinely invalid
// request and must surface unchanged. 403/429 quota refusals are already
// handled by auto-rotate and the tool-list trim, so they are not retried
// here.

export const COMPACT_RETRY_BUDGET = 14_000

const REFUSAL_BODY =
  /FreeUsageLimit|free usage limit|BudgetLimit|GoUsageLimit|usage limit|limit reached|payload too large|request too large|prompt too long|too many tokens|context (?:length|limit|window)/i

export function isCompactRetryEligible(status: number, bodyText: string): boolean {
  if (status === 413) return true
  if (status !== 400) return false
  return REFUSAL_BODY.test(bodyText)
}

export function isPromptTooLong(bodyText: string): boolean {
  return /prompt too long/i.test(bodyText)
}

type ChatBody = Record<string, unknown>

function truncateText(text: string, max: number): string {
  if (text.length <= max) return text
  if (max <= 0) return ""
  return text.slice(0, max)
}

function messageTextLength(message: unknown): number {
  const content = (message as { content?: unknown } | null)?.content
  if (typeof content === "string") return content.length
  if (Array.isArray(content))
    return content.reduce(
      (sum, part) =>
        sum + (part && typeof part === "object" ? String((part as { text?: unknown }).text ?? "").length : 0),
      0,
    )
  return 0
}

function shrinkMessage(message: unknown, max: number): unknown {
  if (!message || typeof message !== "object") return message
  const value = message as Record<string, unknown>
  if (typeof value.content === "string") return { ...value, content: truncateText(value.content, Math.max(0, max)) }
  if (!Array.isArray(value.content)) return value
  let remaining = Math.max(0, max)
  return {
    ...value,
    content: value.content.map((part) => {
      if (!part || typeof part !== "object" || (part as { type?: unknown }).type !== "text") return part
      const text = String((part as { text?: unknown }).text ?? "")
      const kept = truncateText(text, remaining)
      remaining = Math.max(0, remaining - kept.length)
      return { ...part, text: kept }
    }),
  }
}

function stripDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripDescriptions)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => key !== "description")
      .map(([key, entry]) => [key, stripDescriptions(entry)]),
  )
}

/**
 * The request body compacted until its serialized size fits the budget:
 * tool-schema descriptions are stripped first (ten kept tools with full
 * descriptions can exceed the whole budget on their own), then tools are
 * dropped if they still dominate, then the oldest tail messages go, then the
 * longest remaining message is truncated. The system message and the newest
 * message survive as long as possible, so the actual last question stays
 * intact. Returns undefined when the body cannot be made smaller.
 */
export function compactChatBody(body: unknown, budget = COMPACT_RETRY_BUDGET): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined
  const original = JSON.stringify(body)
  const out: ChatBody = { ...(body as ChatBody) }
  const key = Array.isArray(out.messages) ? "messages" : Array.isArray(out.input) ? "input" : undefined
  if (!key) return undefined
  // Keep the system message plus the newest tail; older history is what made
  // the second message in a session fail while the first one worked.
  const all = out[key] as unknown[]
  const system = all.filter((message) => (message as { role?: unknown } | null)?.role === "system")
  const rest = all.filter((message) => (message as { role?: unknown } | null)?.role !== "system")
  out[key] = [...system.slice(0, 1), ...rest.slice(-6).map((message) => shrinkMessage(message, 2500))]
  const messages = out[key] as unknown[]
  if (system.length && messages.length) messages[0] = shrinkMessage(messages[0], 3200)

  const size = () => JSON.stringify(out).length
  let guard = 0
  while (size() > budget && guard++ < 64) {
    const excess = size() - budget
    if (out.tools !== undefined) {
      const toolsSize = JSON.stringify(out.tools).length
      if (toolsSize > 4000) {
        const stripped = stripDescriptions(out.tools)
        if (JSON.stringify(stripped).length < toolsSize) {
          out.tools = stripped
          continue
        }
      }
      if (toolsSize > budget * 0.6) {
        delete out.tools
        delete out.tool_choice
        continue
      }
    }
    const droppable = messages.findIndex(
      (message, index) => index < messages.length - 1 && (message as { role?: unknown })?.role !== "system",
    )
    if (droppable !== -1 && messages.length > 2) {
      messages.splice(droppable, 1)
      continue
    }
    let longest = -1
    let longestLen = 0
    messages.forEach((message, index) => {
      const len = messageTextLength(message)
      if (len > longestLen) {
        longest = index
        longestLen = len
      }
    })
    if (longest !== -1 && longestLen > 200) {
      messages[longest] = shrinkMessage(messages[longest], Math.max(200, longestLen - excess - 16))
      continue
    }
    if (out.tools !== undefined) {
      delete out.tools
      delete out.tool_choice
      continue
    }
    break
  }
  const compact = JSON.stringify(out)
  return compact.length < original.length ? compact : undefined
}
