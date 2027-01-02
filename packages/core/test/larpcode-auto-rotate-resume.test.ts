import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-auto-rotate-resume-test-"))
const envKeys = [
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CONFIG_HOME",
  "LARPCODE_DESKTOP_XDG_ROOT",
  "OPENCODE_DESKTOP_TEST_ROOT",
  "LARPCODE_OPENCODE_DB",
  "OPENCODE_DB",
  "LARPCODE_EGRESS",
  "LARPCODE_AUTO_ROTATE",
  "LARPCODE_AUTO_RESET",
  "LARPCODE_AUTO_ROTATE_MAX_PER_HOUR",
  "LARPCODE_AUTO_ROTATE_PROBE",
  "LARPCODE_RESUME_AFTER_ROTATION",
] as const
const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]])) as Record<
  (typeof envKeys)[number],
  string | undefined
>
function applyTestEnv() {
  process.env.XDG_DATA_HOME = root
  process.env.XDG_STATE_HOME = path.join(root, "state")
  process.env.XDG_CONFIG_HOME = path.join(root, "config")
  process.env.LARPCODE_DESKTOP_XDG_ROOT = path.join(root, "desktop", "xdg")
  process.env.OPENCODE_DESKTOP_TEST_ROOT = path.join(root, "desktop-test")
  for (const key of [
    "LARPCODE_OPENCODE_DB",
    "OPENCODE_DB",
    "LARPCODE_EGRESS",
    "LARPCODE_AUTO_ROTATE",
    "LARPCODE_AUTO_ROTATE_MAX_PER_HOUR",
    "LARPCODE_AUTO_ROTATE_PROBE",
    "LARPCODE_RESUME_AFTER_ROTATION",
  ] as const) {
    delete process.env[key]
  }
}
applyTestEnv()

const plugin = await import("@opencode/core/plugin/larpcode-auto-rotate")
const service = await import("@opencode/core/larpcode-egress-service")
const state = await import("@opencode/util/larpcode-egress-state")
const rotation = await import("@opencode/util/larpcode-rotation-limit")
const history = await import("@opencode/util/larpcode-egress-history")
import { Database } from "@opencode/core/database/database"
import { SessionExecution } from "@opencode/core/session/execution"

// Legacy resume suites run with the auto-reset master switch off.
const legacyEnv = (): void => {
  process.env.LARPCODE_AUTO_RESET = "0"
}
const provideAutoResetServices = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(Database.Service, { db: {} as never }),
    Effect.provideService(SessionExecution.Service, { active: Effect.succeed(new Set()) } as never),
  )

type Handler = (event: unknown) => Effect.Effect<void, never, never>
type EffectFactory = (input: any) => Effect.Effect<any, unknown>
type TestMessage = Record<string, any>

const handlers = new Map<string, Handler>()
const calls = {
  create: [] as any[],
  prompt: [] as any[],
  context: [] as any[],
  remove: [] as any[],
  update: [] as any[],
}
let impl: {
  create?: EffectFactory
  prompt?: EffectFactory
  context?: EffectFactory
  remove?: EffectFactory
  update?: EffectFactory
} = {}

const pongMessages: TestMessage[] = [{ type: "assistant", content: [{ type: "text", text: "pong" }] }]
const limitMessages: TestMessage[] = [{ type: "assistant", error: { type: "provider.free-limit", message: "free limit" } }]

let messageSeq = 0
let sessionSeq = 0
const sessionMessages = new Map<string, TestMessage[]>()
let probeOutcomes: TestMessage[][] = []

function nextMessageID() {
  messageSeq += 1
  return `msg_test_${messageSeq}`
}

function currentMessages(sessionID: string): TestMessage[] {
  return (sessionMessages.get(sessionID) ?? []).map((message) => ({ ...message }))
}

function defaultCreate(input: any) {
  sessionSeq += 1
  const id = input?.id ?? `ses_probe_${sessionSeq}`
  sessionMessages.set(String(id), [])
  return Effect.succeed({ id })
}

function appendUserAndOutcome(sessionID: string, text: string) {
  const list = sessionMessages.get(sessionID) ?? []
  list.push({ id: nextMessageID(), type: "user", text })
  const outcome = probeOutcomes.length > 0 ? probeOutcomes.shift()! : pongMessages
  for (const message of outcome) list.push({ id: nextMessageID(), ...message })
  sessionMessages.set(sessionID, list)
}

function defaultPrompt(input: any) {
  appendUserAndOutcome(String(input.sessionID), input.text)
  return Effect.succeed({})
}

function defaultContext(input: any) {
  return Effect.succeed(currentMessages(String(input.sessionID)))
}

const fakeContext = {
  session: {
    hook: (name: string, fn: Handler) => {
      handlers.set(name, fn)
      return Effect.void
    },
    create: (input: any) => {
      calls.create.push(input)
      return (impl.create ?? defaultCreate)(input)
    },
    prompt: (input: any) => {
      calls.prompt.push(input)
      return (impl.prompt ?? defaultPrompt)(input)
    },
    context: (input: any) => {
      calls.context.push(input)
      return (impl.context ?? defaultContext)(input)
    },
    remove: (input: any) => {
      calls.remove.push(input)
      return (impl.remove ?? (() => Effect.succeed(undefined)))(input)
    },
    update: (input: any) => {
      calls.update.push(input)
      return (impl.update ?? (() => Effect.succeed(undefined)))(input)
    },
  },
}

const FAST = {
  rotationSpacingMs: 0,
  turnWaitChunkMs: 1,
  minRetryMs: 1,
  attemptPauseMs: 1,
  probePollMs: 1,
  probeMaxPolls: 5,
  probeRetryDelayMs: 1,
  probeSettleMs: 1,
  probeDeleteRetryMs: 1,
  retryWaitMs: 10,
  retryWaitChunkMs: 1,
  readinessWaitMs: 50,
  readinessPollMs: 1,
  shortResetMarginMs: 1,
  waiterWaitMs: 1_000,
  probeMode: "pool",
} as const

function configure(overrides: {
  timing?: Partial<import("@opencode/core/plugin/larpcode-auto-rotate").AutoRotateTiming>
  rotate?: () => Promise<import("@opencode/core/larpcode-egress-service").RotationOutcome>
  traceOverride?: (
    proxyHttpUrl: string,
  ) => Promise<{ ok: boolean; ip?: string; warpOn?: boolean; error?: string }>
  failController?: string
}) {
  plugin._resetAutoRotateForTests(overrides)
}

function resetSession() {
  calls.create.length = 0
  calls.prompt.length = 0
  calls.context.length = 0
  calls.remove.length = 0
  calls.update.length = 0
  impl = {}
  messageSeq = 0
  sessionSeq = 0
  sessionMessages.clear()
  probeOutcomes = []
}

function probeStoreFile() {
  return path.join(root, "opencode", "larpcode", "ip-probe.json")
}

function writeProbeStore(value: unknown) {
  const file = probeStoreFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value), "utf8")
}

function readProbeStore(): Record<string, any> | undefined {
  try {
    return JSON.parse(fs.readFileSync(probeStoreFile(), "utf8"))
  } catch {
    return undefined
  }
}

function rotated(overrides: Partial<import("@opencode/core/larpcode-egress-service").RotationOutcome> = {}) {
  return {
    status: "rotated" as const,
    mode: "warp" as const,
    ip_before: "203.0.113.5",
    ip_after: "203.0.113.6",
    steps: [],
    ...overrides,
  }
}

function failed(overrides: Partial<import("@opencode/core/larpcode-egress-service").RotationOutcome> = {}) {
  return {
    status: "failed" as const,
    mode: "warp" as const,
    ip_before: "203.0.113.5",
    ip_after: null,
    steps: [],
    step: "connect",
    error: "no handshake",
    ...overrides,
  }
}

async function waitFor(check: () => boolean, label = "condition") {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function runResponse(
  sessionID: string,
  options: { status?: number; body?: string; url?: string; model?: unknown } = {},
) {
  await Effect.runPromise(
    handlers.get("http.response")!({
      sessionID,
      ...(options.model ? { model: options.model } : {}),
      request: new Request(options.url ?? "https://opencode.ai/v1/chat", { method: "POST" }),
      response: new Response(options.body ?? '{"error":"FreeUsageLimitError"}', {
        status: options.status ?? 429,
      }),
    }),
  )
}

type RetryEvent = {
  sessionID: string
  error: { type: string; message?: string }
  decision: { retry: false } | { retry: true; delay: number }
}

function retryEvent(sessionID: string, type = "provider.free-limit"): RetryEvent {
  return { sessionID, error: { type }, decision: { retry: false } }
}

async function runRetry(event: RetryEvent) {
  await Effect.runPromise(handlers.get("retry")!(event))
}

async function runPrompt(sessionID: string) {
  await Effect.runPromise(handlers.get("prompt")!({ sessionID }))
}

async function runIdle(sessionID: string) {
  await Effect.runPromise(handlers.get("experimental.idle")!({ sessionID, background: [] }))
}

function diagLog(): string {
  try {
    return fs.readFileSync(path.join(root, "opencode", "log", "larpcode-diag.log"), "utf8")
  } catch {
    return ""
  }
}

function seedLimitStore() {
  const file = path.join(root, "opencode", "kv.json")
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(
    file,
    JSON.stringify({ "free-limit": "1", "rate-limit-until": 123, "session-history": { keep: true } }),
    "utf8",
  )
  return file
}

afterAll(() => {
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  fs.rmSync(root, { recursive: true, force: true })
})

beforeEach(async () => {
  handlers.clear()
  resetSession()
  plugin._resetAutoRotateForTests()
  for (const key of envKeys.slice(1)) delete process.env[key]
  applyTestEnv()
  legacyEnv()
  rotation.resetRotationLimit()
  history.resetEgressHistory()
  state.resetEgressSnapshot()
  service._resetEgressServiceForTests()
  await Effect.runPromise(provideAutoResetServices(Effect.scoped(plugin.Plugin.effect(fakeContext as never))))
})

afterEach(async () => {
  plugin._resetAutoRotateForTests()
  await service.shutdownEgressService()
  service._resetEgressServiceForTests()
  history.resetEgressHistory()
  state.resetEgressSnapshot()
  rotation.resetRotationLimit()
})

function writeFullCap() {
  const file = path.join(root, "opencode", "larpcode", "egress", "rotations.json")
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ timestamps: [Date.now()] }), "utf8")
}

describe("auto-rotate resume after rotation", () => {
  test("registers response, retry, prompt and idle hooks", () => {
    expect([...handlers.keys()].sort()).toEqual(["experimental.idle", "http.response", "prompt", "retry"])
  })

  test("resumeDecision only retries free-limit errors after a probe proved the new address or was unknown", () => {
    const settings = { resumeAfterRotation: true, egress: "warp" }
    expect(plugin.resumeDecision("provider.free-limit", { status: "rotated", probe: "ok" }, settings)).toEqual({
      retry: true,
      delay: 250,
    })
    expect(plugin.resumeDecision("provider.shared-pool-limit", { status: "rotated", probe: "ok" }, settings)).toEqual({
      retry: true,
      delay: 250,
    })
    expect(plugin.resumeDecision("provider.free-limit", { status: "rotated", probe: "unknown" }, settings)).toEqual({
      retry: true,
      delay: 250,
    })
    expect(plugin.resumeDecision("provider.free-limit", { status: "same_ip", probe: "ok" }, settings)).toEqual({
      retry: true,
      delay: 250,
    })
    for (const type of ["provider.quota", "provider.budget-limit", "provider.generic", "unknown"]) {
      expect(plugin.resumeDecision(type, { status: "rotated", probe: "ok" }, settings)).toBeUndefined()
    }
    expect(plugin.resumeDecision("provider.free-limit", { status: "rotated" }, settings)).toBeUndefined()
    for (const probe of ["limit", "retry", "failed", "stopped"] as const) {
      expect(plugin.resumeDecision("provider.free-limit", { status: "rotated", probe }, settings)).toBeUndefined()
    }
    expect(plugin.resumeDecision("provider.free-limit", { status: "failed", probe: "ok" }, settings)).toBeUndefined()
    expect(
      plugin.resumeDecision(
        "provider.free-limit",
        { status: "rotated", probe: "ok" },
        { resumeAfterRotation: false, egress: "warp" },
      ),
    ).toBeUndefined()
    expect(
      plugin.resumeDecision(
        "provider.free-limit",
        { status: "rotated", probe: "ok" },
        { resumeAfterRotation: true, egress: "direct" },
      ),
    ).toBeUndefined()
  })

  test("a quota refusal marks the exit IP burned and a failed rotation leaves the retry decision alone", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_AUTO_ROTATE_MAX_PER_HOUR = "1"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    writeFullCap()

    await runResponse("ses_quota")

    expect(history.isBurnedIp("203.0.113.5")).toBe(true)
    expect(history.burnedIps()[0]).toMatchObject({ ip: "203.0.113.5", reason: "quota limit" })

    const event = retryEvent("ses_quota")
    await runRetry(event)
    // The rotation hit the hourly cap, so the original quota error passes through.
    expect(event.decision).toEqual({ retry: false })
    expect(rotation.rotationTimestamps()).toHaveLength(1)
  })

  test("the retry hook ignores sessions without a pending rotation and non-provider errors", async () => {
    const noPending = retryEvent("ses_none")
    await runRetry(noPending)
    expect(noPending.decision).toEqual({ retry: false })

    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_AUTO_ROTATE_MAX_PER_HOUR = "1"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    writeFullCap()
    await runResponse("ses_other")
    const otherError = retryEvent("ses_other", "unknown")
    await runRetry(otherError)
    expect(otherError.decision).toEqual({ retry: false })
  })

  test.each(["provider.quota", "provider.budget-limit", "provider.generic"])(
    "the retry hook abandons waiting for %s without retrying",
    async (type) => {
      process.env.LARPCODE_EGRESS = "warp"
      process.env.LARPCODE_AUTO_ROTATE_MAX_PER_HOUR = "1"
      state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
      writeFullCap()
      await runResponse("ses_other_quota")
      const event = retryEvent("ses_other_quota", type)
      await runRetry(event)
      expect(event.decision).toEqual({ retry: false })
    },
  )

  test("resumeAfterRotation=false leaves the quota error in place", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_AUTO_ROTATE_MAX_PER_HOUR = "1"
    process.env.LARPCODE_RESUME_AFTER_ROTATION = "0"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    writeFullCap()
    await runResponse("ses_no_resume")
    const event = retryEvent("ses_no_resume")
    await runRetry(event)
    expect(event.decision).toEqual({ retry: false })
  })

  test("rotates until the probe answers pong, reusing and archiving the probe chat", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    configure({
      timing: FAST,
      rotate: async () => {
        rotateCalls += 1
        return rotated({ ip_after: rotateCalls === 1 ? "203.0.113.6" : "203.0.113.7" })
      },
    })
    probeOutcomes = [limitMessages, pongMessages]

    await runResponse("ses_chat")
    const event = retryEvent("ses_chat")
    await runRetry(event)

    expect(event.decision).toEqual({ retry: true, delay: 250 })
    expect(rotateCalls).toBe(2)
    expect(calls.create).toHaveLength(1)
    expect(calls.update).toHaveLength(1)
    expect(calls.prompt).toHaveLength(2)
    expect(calls.remove).toHaveLength(0)
    const probeID = calls.prompt[0].sessionID
    expect(calls.update[0]).toEqual({ sessionID: probeID, archived: true })
    expect(calls.prompt[1].sessionID).toBe(probeID)
    for (const prompted of calls.prompt) {
      expect(prompted.text).toBe(plugin.PROBE_PROMPT)
    }
    expect(calls.create[0].title).toBe(plugin.PROBE_TITLE)
    expect(calls.create[0].model).toMatchObject({ providerID: "opencode", id: "deepseek-v4.1-flash-free" })
    // The second probe reuses the chat, so it reads the existing context as a baseline first.
    expect(calls.context.length).toBeGreaterThanOrEqual(3)
    expect(calls.context[1].sessionID).toBe(probeID)

    const store = readProbeStore()
    expect(store).toMatchObject({
      sid: probeID,
      model: plugin.PROBE_MODEL,
      count: 2,
    })
    expect(store!.day).toBe(new Date().toISOString().slice(0, 10))
    expect(store!.recent[0]).toBe(probeID)
    expect(store!.last_spent).toBeUndefined()
  })

  test("a failed rotation uses another attempt before probing", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    configure({
      timing: { ...FAST, rotationBudget: 2 },
      rotate: async () => {
        rotateCalls += 1
        return rotateCalls === 1 ? failed() : rotated()
      },
    })

    await runResponse("ses_chat")
    const event = retryEvent("ses_chat")
    await runRetry(event)

    expect(event.decision).toEqual({ retry: true, delay: 250 })
    expect(rotateCalls).toBe(2)
    expect(calls.create).toHaveLength(1)
    expect(calls.update).toHaveLength(1)
    expect(calls.prompt).toHaveLength(1)
    expect(calls.remove).toHaveLength(0)
  })

  test("a same-IP rotation counts as a failed attempt and is not probed", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    configure({
      timing: { ...FAST, rotationBudget: 5 },
      rotate: async () => {
        rotateCalls += 1
        if (rotateCalls === 1) return rotated({ status: "same_ip", ip_after: "203.0.113.6" })
        return rotated({ ip_after: "203.0.113.7" })
      },
    })

    await runResponse("ses_chat")
    const event = retryEvent("ses_chat")
    await runRetry(event)

    expect(event.decision).toEqual({ retry: true, delay: 250 })
    expect(rotateCalls).toBe(2)
    expect(calls.create).toHaveLength(1)
    expect(calls.prompt).toHaveLength(1)
  })

  test("a same-/64 IPv6 rotation counts as failed and is not probed", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({
      mode: "warp",
      phase: "ready",
      exitIp: "2a09:bac5:509:2e6::4a:6f",
    })
    let rotateCalls = 0
    configure({
      timing: { ...FAST, rotationBudget: 5 },
      rotate: async () => {
        rotateCalls += 1
        if (rotateCalls === 1) {
          return rotated({
            ip_before: "2a09:bac5:509:2e6::4a:6f",
            ip_after: "2a09:bac5:509:2e6::4a:8e",
          })
        }
        return rotated({
          ip_before: "2a09:bac5:509:2e6::4a:8e",
          ip_after: "2a09:bac5:50a:36e6::578:6",
        })
      },
    })

    await runResponse("ses_chat")
    const event = retryEvent("ses_chat")
    await runRetry(event)

    expect(event.decision).toEqual({ retry: true, delay: 250 })
    expect(rotateCalls).toBe(2)
    expect(calls.create).toHaveLength(1)
    expect(calls.prompt).toHaveLength(1)
    // The refusal burned the original /64, so the same-/64 result was skipped.
    expect(history.isBurnedIp("2a09:bac5:509:2e6::4a:8e")).toBe(true)
  })

  test("a probe limit burns the canonical /64 and skips another address in that prefix", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({
      mode: "warp",
      phase: "ready",
      exitIp: "2a09:bac5:509:2e6::4a:6f",
    })
    let rotateCalls = 0
    configure({
      timing: { ...FAST, rotationBudget: 5 },
      rotate: async () => {
        rotateCalls += 1
        if (rotateCalls === 1) {
          return rotated({
            ip_before: "2a09:bac5:509:2e6::4a:6f",
            ip_after: "2a09:bac5:50a:36e6::578:6",
          })
        }
        if (rotateCalls === 2) {
          return rotated({
            ip_before: "2a09:bac5:50a:36e6::578:6",
            ip_after: "2a09:bac5:50a:36e6::578:99",
          })
        }
        return rotated({
          ip_before: "2a09:bac5:50a:36e6::578:99",
          ip_after: "2a09:bac5:50b:36e6::578:7",
        })
      },
    })
    probeOutcomes = [limitMessages, pongMessages]

    await runResponse("ses_chat")
    const event = retryEvent("ses_chat")
    await runRetry(event)

    expect(event.decision).toEqual({ retry: true, delay: 250 })
    expect(rotateCalls).toBe(3)
    expect(calls.create).toHaveLength(1)
    expect(calls.prompt).toHaveLength(2)
    expect(history.isBurnedIp("2a09:bac5:50a:36e6::578:99")).toBe(true)
    expect(history.burnedIps()[0]).toMatchObject({
      ip: "2a09:bac5:50a:36e6::",
      reason: "quota limit",
      mode: "warp",
    })
  })

  test("a same-ip WARP rotation failure pauses and settles waiting chats", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({
      mode: "warp",
      phase: "ready",
      exitIp: "2a09:bac5:509:2e6::4a:6f",
    })
    let rotateCalls = 0
    configure({
      timing: { ...FAST, rotationBudget: 5, retryWaitMs: 5_000, streakPauseMs: 60_000 },
      rotate: async () => {
        rotateCalls += 1
        return failed({
          ip_before: "2a09:bac5:509:2e6::4a:6f",
          step: "same-ip",
          error: "WARP returned the same egress IPv6 /64 prefix (2a09:bac5:509:2e6::) as before rotation.",
        })
      },
    })

    await runResponse("ses_chat")
    const started = Date.now()
    const event = retryEvent("ses_chat")
    await runRetry(event)
    expect(event.decision).toEqual({ retry: false })
    expect(rotateCalls).toBe(1)
    expect(Date.now() - started).toBeLessThan(500)

    // A new refusal during the cooldown must not immediately start another hop.
    await runResponse("ses_other")
    const other = retryEvent("ses_other")
    await runRetry(other)
    expect(other.decision).toEqual({ retry: false })
    expect(rotateCalls).toBe(1)
  })

  test("probe retries a transport error once, then answers pong", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    configure({ timing: FAST, rotate: async () => rotated() })
    let failures = 0
    impl.context = (input) => {
      if (failures < 5) {
        failures += 1
        return Effect.fail(new Error("network error"))
      }
      return defaultContext(input)
    }

    await runResponse("ses_chat")
    const event = retryEvent("ses_chat")
    await runRetry(event)

    expect(event.decision).toEqual({ retry: true, delay: 250 })
    expect(calls.create).toHaveLength(1)
    expect(calls.update).toHaveLength(1)
    expect(calls.prompt).toHaveLength(2)
    expect(calls.remove).toHaveLength(0)
    expect(calls.context.length).toBeGreaterThanOrEqual(7)
  })

  test("a probe that keeps failing infrastructure becomes unknown and resumes without another rotation", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    configure({
      timing: { ...FAST, rotationBudget: 5 },
      rotate: async () => {
        rotateCalls += 1
        return rotated()
      },
    })
    impl.prompt = () => Effect.fail(new Error("network error"))

    await runResponse("ses_chat")
    const event = retryEvent("ses_chat")
    await runRetry(event)

    expect(event.decision).toEqual({ retry: true, delay: 250 })
    expect(rotateCalls).toBe(1)
    expect(calls.create).toHaveLength(1)
    expect(calls.prompt).toHaveLength(2)
    expect(calls.remove).toHaveLength(0)
    expect(readProbeStore()!.count).toBe(2)
  })

  test("stops after the rotation budget while addresses still answer limit", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_RESUME_AFTER_ROTATION = "0"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    configure({
      timing: { ...FAST, rotationBudget: 2 },
      rotate: async () => {
        rotateCalls += 1
        return rotated({ ip_after: `203.0.113.${5 + rotateCalls}` })
      },
    })
    probeOutcomes = [limitMessages, limitMessages]

    await runResponse("ses_chat")
    await waitFor(() => rotateCalls === 2 && calls.prompt.length === 2, "budget exhaustion")
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(rotateCalls).toBe(2)
    expect(calls.create).toHaveLength(1)
    expect(calls.update).toHaveLength(1)
    expect(calls.prompt).toHaveLength(2)
    expect(calls.remove).toHaveLength(0)
  })

  test("limited addresses keep chats paused, retry failed rounds at most 3 times, then let the error through", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    configure({
      timing: { ...FAST, rotationBudget: 2 },
      rotate: async () => {
        rotateCalls += 1
        return rotated({ ip_after: `203.0.113.${5 + rotateCalls}` })
      },
    })
    probeOutcomes = Array.from({ length: 8 }, () => limitMessages)

    await runResponse("ses_chat")
    const event = retryEvent("ses_chat")
    await runRetry(event)

    expect(event.decision).toEqual({ retry: false })
    expect(rotateCalls).toBe(8)
    expect(calls.create).toHaveLength(1)
    expect(calls.prompt).toHaveLength(8)
    expect(calls.remove).toHaveLength(0)
  })

  test("a probe prompt-level free-limit error is classified as a limit and drops a reused probe chat when back_at repeats", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    configure({
      timing: FAST,
      rotate: async () => {
        rotateCalls += 1
        return rotated({ ip_after: `203.0.113.${5 + rotateCalls}` })
      },
    })
    impl.prompt = () =>
      Effect.fail(
        Object.assign(new Error("free usage limit reached"), {
          type: "provider.free-limit",
          retryAfterMs: 600_000,
        }),
      )

    await runResponse("ses_prompt_limit")
    const event = retryEvent("ses_prompt_limit")
    await runRetry(event)

    // The first prompt-level limit burned that address and kept rotating.
    expect(event.decision).toEqual({ retry: true, delay: 250 })
    expect(rotateCalls).toBe(2)
    expect(calls.prompt).toHaveLength(2)
    expect(history.isBurnedIp("203.0.113.6")).toBe(true)
    // The second address reported the same back_at, so the probe chat itself
    // is limited: it was deleted and the answer is treated as unknown.
    expect(calls.remove).toHaveLength(1)
    expect(readProbeStore()).toMatchObject({ count: 2, drop: true })
    expect(readProbeStore()!.sid).toBeUndefined()
    expect(readProbeStore()!.last_spent).toBeUndefined()
  })

  test("a timed-out retry waiter is removed so the controller stops retrying failed rounds", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    configure({
      timing: { ...FAST, rotationBudget: 1, retryWaitMs: 5_000, retryWaitChunkMs: 5, waiterWaitMs: 30 },
      rotate: async () => {
        rotateCalls += 1
        return failed()
      },
    })

    await runResponse("ses_waiter_timeout")
    const event = retryEvent("ses_waiter_timeout")
    const started = Date.now()
    await runRetry(event)

    expect(event.decision).toEqual({ retry: false })
    expect(Date.now() - started).toBeLessThan(500)
    expect(rotateCalls).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(rotateCalls).toBe(1)
  })

  test("a failed rotation is retried while chats wait, up to 3 times, then gives up", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "))
    }
    try {
      configure({
        timing: { ...FAST, rotationBudget: 1, retryWaitMs: 12 },
        rotate: async () => {
          rotateCalls += 1
          return failed()
        },
      })

      await runResponse("ses_chat")
      const event = retryEvent("ses_chat")
      await runRetry(event)

      expect(event.decision).toEqual({ retry: false })
      expect(rotateCalls).toBe(4)
      expect(warnings.some((line) => line.includes("no working address yet; waiting chats stay paused"))).toBe(true)
    } finally {
      console.warn = originalWarn
    }
  })

  test("a rate-limited rotation fails immediately without waiting or retrying", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    configure({
      timing: { ...FAST, rotationBudget: 1, retryWaitMs: 5_000 },
      rotate: async () => {
        rotateCalls += 1
        return failed({ step: "rate-limit", error: "Rotation limit reached" })
      },
    })

    const started = Date.now()
    await runResponse("ses_chat")
    const event = retryEvent("ses_chat")
    await runRetry(event)

    expect(event.decision).toEqual({ retry: false })
    expect(rotateCalls).toBe(1)
    expect(Date.now() - started).toBeLessThan(500)
  })

  test("a WARP registration backoff stops the round without spending the budget or retrying", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "))
    }
    try {
      configure({
        timing: { ...FAST, rotationBudget: 5, retryWaitMs: 5_000 },
        rotate: async () => {
          rotateCalls += 1
          return failed({
            step: "register",
            retryAfterMs: 900_000,
            error: "wgcf register is cooling down after Cloudflare rate limiting.",
          })
        },
      })

      const started = Date.now()
      await runResponse("ses_chat")
      const event = retryEvent("ses_chat")
      await runRetry(event)

      expect(event.decision).toEqual({ retry: false })
      expect(rotateCalls).toBe(1)
      expect(Date.now() - started).toBeLessThan(500)
      expect(warnings.filter((line) => line.includes("[larpcode-auto-rotate]"))).toHaveLength(1)
      expect(warnings.some((line) => line.includes("no working address yet"))).toBe(false)
    } finally {
      console.warn = originalWarn
    }
  })

  test("repeated limit refusals during WARP registration backoff do not queue more rotations", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    configure({
      timing: { ...FAST, rotationBudget: 5, rotationSpacingMs: 20, turnWaitChunkMs: 5, retryWaitMs: 5_000 },
      rotate: async () => {
        rotateCalls += 1
        return failed({
          step: "register",
          retryAfterMs: 900_000,
          error: "wgcf register is cooling down after Cloudflare rate limiting.",
        })
      },
    })

    await runResponse("ses_first")
    const first = retryEvent("ses_first")
    await runRetry(first)
    expect(first.decision).toEqual({ retry: false })
    expect(rotateCalls).toBe(1)

    for (const id of ["ses_second", "ses_third", "ses_fourth"]) {
      await runResponse(id)
      const event = retryEvent(id)
      await runRetry(event)
      expect(event.decision).toEqual({ retry: false })
    }
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(rotateCalls).toBe(1)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
  })

  test("limit refusals during an active rotation share one rotation and resume together", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    configure({
      timing: { ...FAST, rotationBudget: 1, rotationSpacingMs: 20, turnWaitChunkMs: 5 },
      rotate: async () => {
        rotateCalls += 1
        await gate
        return rotated()
      },
    })

    await runResponse("ses_one")
    await waitFor(() => rotateCalls === 1, "rotation start")
    await runResponse("ses_two")
    await runResponse("ses_three")
    const events = [retryEvent("ses_one"), retryEvent("ses_two"), retryEvent("ses_three")]
    const waits = events.map((event) => runRetry(event))
    release()
    await Promise.all(waits)

    for (const event of events) expect(event.decision).toEqual({ retry: true, delay: 250 })
    expect(rotateCalls).toBe(1)
    expect(calls.create).toHaveLength(1)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(rotateCalls).toBe(1)
  })

  test("new limit refusals during failed-rotation retries do not reset the retry budget", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    configure({
      timing: { ...FAST, rotationBudget: 1, retryWaitMs: 40, retryWaitChunkMs: 5, rotationSpacingMs: 1 },
      rotate: async () => {
        rotateCalls += 1
        return failed()
      },
    })

    await runResponse("ses_one")
    await waitFor(() => rotateCalls === 1, "first failed rotation")
    const one = retryEvent("ses_one")
    const oneWait = runRetry(one)
    await new Promise((resolve) => setTimeout(resolve, 10))
    await runResponse("ses_two")
    const two = retryEvent("ses_two")
    const twoWait = runRetry(two)
    await Promise.all([oneWait, twoWait])

    expect(one.decision).toEqual({ retry: false })
    expect(two.decision).toEqual({ retry: false })
    expect(rotateCalls).toBe(4)
  })

  test("rotations are spaced at least 3 seconds apart", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_RESUME_AFTER_ROTATION = "0"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    const starts: number[] = []
    configure({
      timing: { ...FAST, rotationSpacingMs: 60, turnWaitChunkMs: 5, rotationBudget: 1 },
      rotate: async () => {
        starts.push(Date.now())
        return rotated()
      },
    })

    await runResponse("ses_first")
    await waitFor(() => starts.length === 1 && calls.prompt.length === 1, "first rotation")
    await runResponse("ses_second")
    await waitFor(() => starts.length === 2, "second rotation")
    const gap = starts[1]! - starts[0]!
    expect(gap).toBeGreaterThanOrEqual(50)
    expect(gap).toBeLessThan(500)
  })

  test("a long rotation streak pauses before trying again", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_RESUME_AFTER_ROTATION = "0"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    const starts: number[] = []
    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "))
    }
    try {
      configure({
        timing: {
          ...FAST,
          maxStreak: 2,
          streakPauseMs: 120,
          streakResetMs: 100,
          turnWaitChunkMs: 10,
          rotationBudget: 1,
        },
        rotate: async () => {
          starts.push(Date.now())
          return rotated()
        },
      })

      await runResponse("ses_one")
      await waitFor(() => starts.length === 1 && calls.prompt.length === 1, "first rotation")
      await runResponse("ses_two")
      await waitFor(() => starts.length === 2, "second rotation")
      const beforeThird = Date.now()
      await runResponse("ses_three")
      await waitFor(() => starts.length === 3, "third rotation")

      expect(starts[2]! - beforeThird).toBeGreaterThanOrEqual(100)
      expect(
        warnings.some((line) =>
          line.includes("auto-rotate paused: 10 rotations in a row, it tries again in 3 minutes"),
        ),
      ).toBe(true)
    } finally {
      console.warn = originalWarn
    }
  })

  test("probe sessions are archived and stay ignored after the probe", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_RESUME_AFTER_ROTATION = "0"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    configure({
      timing: { ...FAST, rotationBudget: 1, probePollMs: 5, probeMaxPolls: 50 },
      rotate: async () => {
        rotateCalls += 1
        return rotated()
      },
    })
    const customID = "ses_custom_child_1"
    impl.create = () => {
      sessionMessages.set(customID, [])
      return Effect.succeed({ id: customID })
    }
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let gated = true
    impl.context = (input) => {
      if (gated) {
        return Effect.promise(async () => {
          await gate
          return currentMessages(String(input.sessionID))
        })
      }
      return defaultContext(input)
    }

    await runResponse("ses_chat")
    await waitFor(() => calls.context.length === 1, "probe poll start")
    expect(calls.prompt[0].sessionID).toBe(customID)

    // While probing: the response hook must ignore the probe's own session.
    await runResponse(customID)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(rotateCalls).toBe(1)

    gated = false
    release()
    await waitFor(() => readProbeStore()?.count === 1, "probe finish")
    expect(calls.update).toEqual([{ sessionID: customID, archived: true }])
    expect(calls.remove).toHaveLength(0)

    // After the probe: the id stays blocked because it is the persisted probe chat.
    await runResponse(customID)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(rotateCalls).toBe(1)

    // A normal session still triggers rotation.
    await runResponse("ses_other")
    await waitFor(() => readProbeStore()?.count === 2, "probe for another session")
    expect(rotateCalls).toBe(2)
  })

  test("a probe chat at the message cap is deleted with retries before a fresh one is archived", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    configure({ timing: { ...FAST, rotationBudget: 1 }, rotate: async () => rotated() })
    const oldID = "ses_probe_old"
    writeProbeStore({
      sid: oldID,
      model: plugin.PROBE_MODEL,
      day: new Date().toISOString().slice(0, 10),
      count: plugin.PROBE_MAX_MESSAGES,
      recent: [oldID],
    })
    let removeCalls = 0
    impl.remove = () => {
      removeCalls += 1
      if (removeCalls < 3) return Effect.fail(new Error("temporary delete failure"))
      return Effect.succeed(undefined)
    }

    await runResponse("ses_chat")
    const event = retryEvent("ses_chat")
    await runRetry(event)

    expect(event.decision).toEqual({ retry: true, delay: 250 })
    expect(removeCalls).toBe(3)
    expect(calls.remove).toHaveLength(3)
    expect(calls.remove.every((call) => call.sessionID === oldID)).toBe(true)
    expect(calls.create).toHaveLength(1)
    expect(calls.update).toHaveLength(1)
    expect(calls.prompt).toHaveLength(1)
    const store = readProbeStore()!
    expect(store.sid).not.toBe(oldID)
    expect(store.count).toBe(1)
    expect(store.recent[0]).toBe(store.sid)
    expect(store.recent).toContain(oldID)
  })

  test("a not-found probe delete is treated as already deleted", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    configure({ timing: { ...FAST, rotationBudget: 1 }, rotate: async () => rotated() })
    const oldID = "ses_probe_gone"
    writeProbeStore({
      sid: oldID,
      model: plugin.PROBE_MODEL,
      day: new Date().toISOString().slice(0, 10),
      count: plugin.PROBE_MAX_MESSAGES,
      recent: [oldID],
    })
    impl.remove = () => Effect.fail({ _tag: "NotFoundError", message: "session not found" })

    await runResponse("ses_chat")
    const event = retryEvent("ses_chat")
    await runRetry(event)

    expect(event.decision).toEqual({ retry: true, delay: 250 })
    expect(calls.remove).toHaveLength(1)
    expect(calls.create).toHaveLength(1)
  })

  test("two different addresses reporting the same back-at time drop the probe chat and resume directly", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    configure({
      timing: { ...FAST, rotationBudget: 5 },
      rotate: async () => {
        rotateCalls += 1
        return rotated({ ip_after: rotateCalls === 1 ? "203.0.113.6" : "203.0.113.7" })
      },
    })
    const shared: TestMessage = {
      type: "assistant",
      error: { type: "provider.free-limit", message: "free limit", retryAfterMs: 600_000 },
      time: { created: Date.now() - 1_000 },
    }
    probeOutcomes = [[shared], [shared]]

    await runResponse("ses_chat")
    const event = retryEvent("ses_chat")
    await runRetry(event)

    expect(event.decision).toEqual({ retry: true, delay: 250 })
    expect(rotateCalls).toBe(2)
    expect(calls.create).toHaveLength(1)
    expect(calls.prompt).toHaveLength(2)
    expect(calls.remove).toHaveLength(1)
    expect(calls.remove[0].sessionID).toBe(calls.prompt[0].sessionID)
    const store = readProbeStore()!
    expect(store.drop).toBe(true)
    expect(store.sid).toBeUndefined()
    expect(store.last_spent).toBeUndefined()
  })

  test("a spent address that resets within the short wait is re-probed without another rotation", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    configure({
      timing: { ...FAST, rotationBudget: 5 },
      rotate: async () => {
        rotateCalls += 1
        return rotated({ ip_after: "203.0.113.6" })
      },
    })
    const soon: TestMessage = {
      type: "assistant",
      error: { type: "provider.free-limit", message: "free limit", retryAfterMs: 100 },
      time: { created: Date.now() },
    }
    probeOutcomes = [[soon], pongMessages]

    const started = Date.now()
    await runResponse("ses_chat")
    const event = retryEvent("ses_chat")
    await runRetry(event)

    expect(event.decision).toEqual({ retry: true, delay: 250 })
    expect(rotateCalls).toBe(1)
    expect(calls.create).toHaveLength(1)
    expect(calls.prompt).toHaveLength(2)
    expect(calls.prompt[0].sessionID).toBe(calls.prompt[1].sessionID)
    expect(Date.now() - started).toBeGreaterThanOrEqual(50)
  })

  test("a spent address that is still spent after the short wait moves on to the next rotation", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    configure({
      timing: { ...FAST, rotationBudget: 5 },
      rotate: async () => {
        rotateCalls += 1
        return rotated({ ip_after: rotateCalls === 1 ? "203.0.113.6" : "203.0.113.7" })
      },
    })
    const soon: TestMessage = {
      type: "assistant",
      error: { type: "provider.free-limit", message: "free limit", retryAfterMs: 100 },
      time: { created: Date.now() },
    }
    probeOutcomes = [[soon], limitMessages, pongMessages]

    await runResponse("ses_chat")
    const event = retryEvent("ses_chat")
    await runRetry(event)

    expect(event.decision).toEqual({ retry: true, delay: 250 })
    expect(rotateCalls).toBe(2)
    expect(calls.create).toHaveLength(1)
    expect(calls.prompt).toHaveLength(3)
    expect(calls.prompt[0].sessionID).toBe(calls.prompt[1].sessionID)
  })

  test.each([
    [
      "another assistant error",
      [{ type: "assistant", error: { type: "provider.auth", message: "bad key" } }],
    ],
    [
      "an idle failure",
      [{ type: "idle", outcome: "failed", error: { type: "provider.transport", message: "network error" } }],
    ],
    ["no answer in time", []],
  ])("a probe with %s is unknown and resumes directly", async (_, outcome) => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    configure({
      timing: { ...FAST, rotationBudget: 5, probeMaxPolls: 2 },
      rotate: async () => {
        rotateCalls += 1
        return rotated()
      },
    })
    probeOutcomes = [outcome]

    await runResponse("ses_chat")
    const event = retryEvent("ses_chat")
    await runRetry(event)

    expect(event.decision).toEqual({ retry: true, delay: 250 })
    expect(rotateCalls).toBe(1)
    expect(calls.create).toHaveLength(1)
    expect(calls.prompt).toHaveLength(1)
    expect(calls.remove).toHaveLength(0)
  })

  test.each(["starting", "rotating"] as const)("waits for egress readiness before probing while %s", async (phase) => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let readyAt = 0
    let createdAt = 0
    const timer = setTimeout(() => {
      readyAt = Date.now()
      state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.6" })
    }, 25)
    let rotateCalls = 0
    configure({
      timing: { ...FAST, rotationBudget: 1, readinessWaitMs: 500, readinessPollMs: 5 },
      rotate: async () => {
        rotateCalls += 1
        // A rotation can leave the tunnel starting or rotating while the probe
        // waits for readiness before sending its own request.
        state.setEgressSnapshot({ mode: "warp", phase, exitIp: "203.0.113.5" })
        return rotated({ ip_after: "203.0.113.6" })
      },
    })
    impl.create = (input) => {
      createdAt = Date.now()
      return defaultCreate(input)
    }

    try {
      await runResponse("ses_chat")
      const event = retryEvent("ses_chat")
      await runRetry(event)

      expect(event.decision).toEqual({ retry: true, delay: 250 })
      expect(rotateCalls).toBe(1)
      expect(calls.create).toHaveLength(1)
      expect(createdAt).toBeGreaterThanOrEqual(readyAt)
    } finally {
      clearTimeout(timer)
    }
  })

  test("the test reset clears the persisted probe store", () => {
    writeProbeStore({ sid: "ses_probe_old", count: 3, recent: ["ses_probe_old"] })
    plugin._resetAutoRotateForTests()
    expect(fs.existsSync(probeStoreFile())).toBe(false)
  })

  test("resetAutoRotateState clears the probe store and rotation cooldown without touching sessions", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    let rotationMode: "rate-limit" | "ok" = "rate-limit"
    configure({
      timing: { ...FAST, rotationBudget: 1, retryWaitMs: 5_000 },
      rotate: async () => {
        rotateCalls += 1
        if (rotationMode === "rate-limit") {
          return failed({ step: "rate-limit", retryAfterMs: 60_000, error: "Rotation limit reached" })
        }
        return rotated()
      },
    })

    await runResponse("ses_cooling")
    const cooled = retryEvent("ses_cooling")
    await runRetry(cooled)
    expect(cooled.decision).toEqual({ retry: false })
    expect(rotateCalls).toBe(1)

    // While the cooldown is active another refusal does not queue a rotation.
    await runResponse("ses_still_cooling")
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(rotateCalls).toBe(1)

    writeProbeStore({
      sid: "ses_probe_kept",
      model: plugin.PROBE_MODEL,
      count: 3,
      last_spent: { ip: "203.0.113.9", back_at: Date.now() + 60_000 },
      recent: ["ses_probe_kept"],
    })

    plugin.resetAutoRotateState()
    expect(readProbeStore()).toBeUndefined()
    expect(calls.remove).toHaveLength(0)

    // The cooldown is gone: the next refusal starts a fresh rotation and probe.
    rotationMode = "ok"
    probeOutcomes = [pongMessages]
    await runResponse("ses_after_reset")
    const after = retryEvent("ses_after_reset")
    await runRetry(after)
    expect(after.decision).toEqual({ retry: true, delay: 250 })
    expect(rotateCalls).toBe(2)
    expect(calls.remove).toHaveLength(0)
  })

  test("resetAutoRotateState resolves waiting chats directly without retrying them", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    configure({
      timing: { ...FAST, rotationBudget: 1 },
      rotate: async () => {
        await gate
        return rotated()
      },
    })

    await runResponse("ses_waiting")
    const waiting = retryEvent("ses_waiting")
    const pendingRetry = runRetry(waiting)
    await new Promise((resolve) => setTimeout(resolve, 20))
    plugin.resetAutoRotateState()
    await pendingRetry
    expect(waiting.decision).toEqual({ retry: false })
    expect(calls.remove).toHaveLength(0)
    release()
    await new Promise((resolve) => setTimeout(resolve, 10))
  })

  test("an unexpected controller failure releases waiting chats so they fail instead of sticking", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "))
    }
    try {
      configure({
        timing: { ...FAST, waiterWaitMs: 2_000 },
        failController: "controller exploded",
        rotate: async () => {
          rotateCalls += 1
          return rotated()
        },
      })

      await runResponse("ses_controller_failure")
      const event = retryEvent("ses_controller_failure")
      const started = Date.now()
      await runRetry(event)
      expect(event.decision).toEqual({ retry: false })
      expect(Date.now() - started).toBeLessThan(500)
      expect(rotateCalls).toBe(0)
      expect(warnings.some((line) => line.includes("controller failed: Error: controller exploded"))).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(rotateCalls).toBe(0)
    } finally {
      console.warn = originalWarn
    }
  })

  test("retry does not resume a stale rotation after the snapshot switches to Direct", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    configure({
      timing: FAST,
      rotate: async () => {
        rotateCalls += 1
        return rotated()
      },
    })

    await runResponse("ses_stale_ready")
    await waitFor(() => rotateCalls === 1 && calls.prompt.length === 1, "rotation settle")
    await new Promise((resolve) => setTimeout(resolve, 10))
    state.setEgressSnapshot({ mode: "direct", phase: "off" })

    const event = retryEvent("ses_stale_ready")
    await runRetry(event)
    expect(event.decision).toEqual({ retry: false })
  })

  test("a hung rotation cannot keep a session waiting forever", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let release!: (outcome: import("@opencode/core/larpcode-egress-service").RotationOutcome) => void
    const gate = new Promise<import("@opencode/core/larpcode-egress-service").RotationOutcome>((resolve) => {
      release = resolve
    })
    configure({
      timing: { ...FAST, waiterWaitMs: 40 },
      rotate: () => gate,
    })

    await runResponse("ses_hung")
    const event = retryEvent("ses_hung")
    const started = Date.now()
    await runRetry(event)
    const elapsed = Date.now() - started
    expect(event.decision).toEqual({ retry: false })
    expect(elapsed).toBeGreaterThanOrEqual(30)
    expect(elapsed).toBeLessThan(500)

    release(rotated())
    await waitFor(() => calls.prompt.length === 1, "late probe finish")
    await new Promise((resolve) => setTimeout(resolve, 10))
  })

  test("rotates Tor when both settings and the live snapshot select Tor", async () => {
    process.env.LARPCODE_EGRESS = "tor"
    state.setEgressSnapshot({ mode: "tor", phase: "ready", exitIp: "198.51.100.8" })
    let rotateCalls = 0
    configure({
      timing: FAST,
      rotate: async () => {
        rotateCalls += 1
        return rotated({ mode: "tor", ip_before: "198.51.100.8", ip_after: "198.51.100.9" })
      },
    })

    await runResponse("ses_tor")
    const event = retryEvent("ses_tor")
    await runRetry(event)
    expect(event.decision).toEqual({ retry: true, delay: 250 })
    expect(rotateCalls).toBe(1)
    expect(calls.prompt).toHaveLength(1)
  })

  test("no-probe rotation verifies the fresh exit, clears local limit state, resumes and logs each step", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({
      mode: "warp",
      phase: "ready",
      exitIp: "203.0.113.5",
      warp: { httpUrl: "http://127.0.0.1:40001" },
    })
    const limitFile = seedLimitStore()
    let rotateCalls = 0
    configure({
      timing: { ...FAST, probeMode: "none", rotationBudget: 1 },
      rotate: async () => {
        rotateCalls += 1
        state.setEgressSnapshot({
          mode: "warp",
          phase: "ready",
          exitIp: "203.0.113.6",
          warp: { httpUrl: "http://127.0.0.1:40001" },
        })
        return rotated({ ip_after: "203.0.113.6" })
      },
      traceOverride: async (url) => {
        expect(url).toBe("http://127.0.0.1:40001")
        return { ok: true, ip: "203.0.113.6", warpOn: true }
      },
    })

    await runResponse("ses_verified")
    await waitFor(() => rotateCalls === 1 && state.getEgressSnapshot().exitIp === "203.0.113.6", "rotation")
    const event = retryEvent("ses_verified")
    await runRetry(event)

    expect(event.decision).toEqual({ retry: true, delay: 250 })
    expect(rotateCalls).toBe(1)
    expect(calls.create).toHaveLength(0)
    expect(calls.prompt).toHaveLength(0)
    expect(JSON.parse(fs.readFileSync(limitFile, "utf8"))).toEqual({ "session-history": { keep: true } })
    const log = diagLog()
    expect(log).toContain("[auto-rotate] trigger session=ses_verified mode=warp ip=203.0.113.5")
    expect(log).toContain("[auto-rotate] rotate-start mode=warp")
    expect(log).toContain("[auto-rotate] rotate-outcome ok=true status=rotated mode=warp probe=unknown tries=1")
    expect(log).toContain("[auto-rotate] verified mode=warp ip_before=203.0.113.5 ip_after=203.0.113.6")
    expect(log).toContain("[auto-rotate] limits-cleared source=auto-rotate json=2 kv=0 drafts=0 files=1")
    expect(log).toContain("[auto-rotate] resume session=ses_verified mode=warp status=rotated probe=unknown")
  })

  test("a failed WARP trace verification does not resume the refused request", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({
      mode: "warp",
      phase: "ready",
      exitIp: "203.0.113.5",
      warp: { httpUrl: "http://127.0.0.1:40002" },
    })
    let rotateCalls = 0
    configure({
      timing: {
        ...FAST,
        probeMode: "none",
        rotationBudget: 1,
        attemptPauseMs: 1,
        rotationSpacingMs: 0,
        retryWaitMs: 5_000,
        waiterWaitMs: 40,
      },
      rotate: async () => {
        rotateCalls += 1
        return rotated({ ip_after: "203.0.113.6" })
      },
      traceOverride: async () => ({ ok: false, error: "warp=off" }),
    })

    await runResponse("ses_bad_trace")
    await waitFor(() => rotateCalls === 1, "rotation")
    const event = retryEvent("ses_bad_trace")
    await runRetry(event)

    expect(event.decision).toEqual({ retry: false })
    expect(rotateCalls).toBe(1)
    expect(calls.create).toHaveLength(0)
    const log = diagLog()
    expect(log).toContain("[auto-rotate] verify-failed mode=warp ip=203.0.113.6")
    expect(log).toContain("[auto-rotate] rotate-outcome ok=false status=failed mode=warp probe=failed tries=1 step=verify")
    expect(log).not.toContain("[auto-rotate] resume session=ses_bad_trace")
  })

  test("the same-turn latch suppresses repeat refusals until the prompt, idle or a different model", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    configure({
      timing: { ...FAST, probeMode: "none", rotationBudget: 1, ipCooldownMs: 60_000 },
      rotate: async () => {
        rotateCalls += 1
        const next = `203.0.113.${5 + rotateCalls}`
        state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: next })
        return rotated({ ip_after: next, ip_before: `203.0.113.${4 + rotateCalls}` })
      },
    })
    const modelA = { providerID: "opencode", id: "model-a" }
    const modelB = { providerID: "opencode", id: "model-b" }

    await runResponse("ses_latch", { model: modelA })
    await waitFor(() => rotateCalls === 1 && state.getEgressSnapshot().exitIp === "203.0.113.6", "first rotate")
    await new Promise((resolve) => setTimeout(resolve, 10))

    // Same session and model within the turn: no second rotation.
    await runResponse("ses_latch", { model: modelA })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(rotateCalls).toBe(1)
    expect(diagLog()).toContain("[auto-rotate] suppress session=ses_latch reason=turn-latch")

    // A different model in the same turn is a separate refusal event; put a
    // fresh (not cooling) address live first so the cooldown cannot intercept it.
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.9" })
    await runResponse("ses_latch", { model: modelB })
    await waitFor(() => rotateCalls === 2 && state.getEgressSnapshot().exitIp === "203.0.113.7", "model switch rotate")
    await new Promise((resolve) => setTimeout(resolve, 10))

    // A new prompt clears the latch for the same model with a fresh address.
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.20" })
    await runPrompt("ses_latch")
    expect(diagLog()).toContain("[auto-rotate] reset session=ses_latch reason=prompt")
    await runResponse("ses_latch", { model: modelB })
    await waitFor(() => rotateCalls === 3, "prompt rotate")
    await new Promise((resolve) => setTimeout(resolve, 10))

    // Idle also ends the turn latch.
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.30" })
    await runIdle("ses_latch")
    expect(diagLog()).toContain("[auto-rotate] reset session=ses_latch reason=idle")
    await runResponse("ses_latch", { model: modelB })
    await waitFor(() => rotateCalls === 4, "idle rotate")
  })

  test("per-session IP cooldown suppresses the same address after a prompt and allows a fresh one", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    let rotateCalls = 0
    configure({
      timing: { ...FAST, probeMode: "none", rotationBudget: 1, ipCooldownMs: 60_000 },
      rotate: async () => {
        rotateCalls += 1
        const next = `203.0.113.${5 + rotateCalls * 10}`
        state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: next })
        return rotated({ ip_after: next })
      },
    })

    await runResponse("ses_cool")
    await waitFor(() => rotateCalls === 1 && state.getEgressSnapshot().exitIp === "203.0.113.15", "first rotate")
    await new Promise((resolve) => setTimeout(resolve, 10))

    // A new prompt clears the turn latch, but the freshly recorded exit is cooling.
    await runPrompt("ses_cool")
    await runResponse("ses_cool")
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(rotateCalls).toBe(1)
    expect(diagLog()).toContain("[auto-rotate] suppress session=ses_cool reason=ip-cooldown ip=203.0.113.15")

    // A fresh address for the same session triggers a new rotation.
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.40" })
    await runPrompt("ses_cool")
    await runResponse("ses_cool")
    await waitFor(() => rotateCalls === 2, "fresh address rotate")
  })

  test("the legacy pool probe is opt-in through LARPCODE_AUTO_ROTATE_PROBE=1", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_AUTO_ROTATE_PROBE = "1"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    configure({
      timing: {
        rotationSpacingMs: 0,
        turnWaitChunkMs: 1,
        minRetryMs: 1,
        attemptPauseMs: 1,
        probePollMs: 1,
        probeMaxPolls: 5,
        probeRetryDelayMs: 1,
        probeSettleMs: 1,
        probeDeleteRetryMs: 1,
        retryWaitMs: 10,
        retryWaitChunkMs: 1,
        readinessWaitMs: 50,
        readinessPollMs: 1,
        shortResetMarginMs: 1,
        waiterWaitMs: 1_000,
      },
      rotate: async () => rotated({ ip_after: "203.0.113.6" }),
    })
    probeOutcomes = [pongMessages]

    await runResponse("ses_legacy_probe")
    const event = retryEvent("ses_legacy_probe")
    await runRetry(event)

    expect(event.decision).toEqual({ retry: true, delay: 250 })
    expect(calls.create).toHaveLength(1)
    expect(calls.prompt).toHaveLength(1)
    expect(calls.prompt[0].text).toBe(plugin.PROBE_PROMPT)
  })

  test("the pool probe defaults to off without an explicit opt-in", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    configure({
      timing: {
        rotationSpacingMs: 0,
        turnWaitChunkMs: 1,
        minRetryMs: 1,
        attemptPauseMs: 1,
        probePollMs: 1,
        probeMaxPolls: 5,
        probeRetryDelayMs: 1,
        probeSettleMs: 1,
        probeDeleteRetryMs: 1,
        retryWaitMs: 10,
        retryWaitChunkMs: 1,
        readinessWaitMs: 50,
        readinessPollMs: 1,
        shortResetMarginMs: 1,
        waiterWaitMs: 1_000,
      },
      rotate: async () => rotated({ ip_after: "203.0.113.6" }),
    })
    await runResponse("ses_no_probe_default")
    const event = retryEvent("ses_no_probe_default")
    await runRetry(event)
    expect(event.decision).toEqual({ retry: true, delay: 250 })
    expect(calls.create).toHaveLength(0)
    expect(calls.prompt).toHaveLength(0)
    expect(diagLog()).toContain("[auto-rotate] rotate-outcome ok=true status=rotated mode=warp probe=unknown tries=1")
  })
})
