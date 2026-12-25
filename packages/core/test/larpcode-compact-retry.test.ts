import { describe, expect, test } from "bun:test"
import { COMPACT_RETRY_BUDGET, compactChatBody, isCompactRetryEligible } from "@opencode/core/larpcode-compact-retry"

describe("compact retry body", () => {
  test("keeps the whole compact body under the prompt budget", () => {
    const big = "x".repeat(20000)
    const tool = (name: string) => ({
      type: "function",
      function: {
        name,
        description: "d".repeat(800),
        parameters: { type: "object", properties: { path: { type: "string", description: "p".repeat(400) } } },
      },
    })
    const body = {
      model: "free-model",
      messages: [
        { role: "system", content: big },
        ...Array.from({ length: 10 }, (_, index) => ({ role: "user", content: `${index} ${big}` })),
        { role: "user", content: "the actual last question" },
      ],
      tools: ["read", "write", "edit", "glob", "grep", "shell", "list", "patch", "todowrite", "todoread"].map(tool),
      max_tokens: 8000,
    }

    const out = compactChatBody(body) ?? ""
    // The provider limit this budget guards is 16,000 characters counting
    // messages and tools; the serialized body must stay under our budget
    // with headroom, and the newest question must survive intact.
    expect(out.length).toBeLessThanOrEqual(COMPACT_RETRY_BUDGET)
    expect(out.length).toBeLessThan(16000)
    const parsed = JSON.parse(out) as { messages: Array<{ role: string; content: string }> }
    expect(parsed.messages.at(-1)?.content).toContain("the actual last question")
  })

  test("half-size budget shrinks further", () => {
    const big = "y".repeat(20000)
    const body = {
      messages: [
        { role: "system", content: big },
        { role: "user", content: big },
        { role: "user", content: "last question" },
      ],
    }
    const out = compactChatBody(body, Math.floor(COMPACT_RETRY_BUDGET / 2)) ?? ""
    expect(out.length).toBeLessThanOrEqual(Math.floor(COMPACT_RETRY_BUDGET / 2))
    expect(out).toContain("last question")
  })

  test("returns undefined when nothing can be made smaller", () => {
    expect(compactChatBody({ messages: [{ role: "user", content: "hi" }] })).toBeUndefined()
    expect(compactChatBody({ model: "x" })).toBeUndefined()
    expect(compactChatBody(null)).toBeUndefined()
  })
})

describe("compact retry eligibility", () => {
  test("retries 413 and quota-shaped 400s, surfaces bare 400s", () => {
    expect(isCompactRetryEligible(413, "Payload Too Large")).toBe(true)
    expect(isCompactRetryEligible(413, "")).toBe(true)
    expect(isCompactRetryEligible(400, '{"error":{"type":"FreeUsageLimitError"}}')).toBe(true)
    expect(isCompactRetryEligible(400, "Prompt too long for the free Classic API")).toBe(true)
    expect(isCompactRetryEligible(400, "context length exceeded")).toBe(true)
    expect(isCompactRetryEligible(400, '{"error":"invalid model"}')).toBe(false)
    // 403/429 quota refusals belong to auto-rotate and the tool-list trim.
    expect(isCompactRetryEligible(429, "usage limit reached")).toBe(false)
    expect(isCompactRetryEligible(403, "FreeUsageLimit")).toBe(false)
    expect(isCompactRetryEligible(401, "FreeUsageLimit")).toBe(false)
    expect(isCompactRetryEligible(200, "FreeUsageLimit")).toBe(false)
  })
})
