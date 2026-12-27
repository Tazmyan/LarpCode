import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Database } from "@opencode/core/database/database"
import { SessionExecution } from "@opencode/core/session/execution"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-auto-rotate-reset-test-"))
const envKeys = [
  "XDG_DATA_HOME",
  "LARPCODE_EGRESS",
  "LARPCODE_AUTO_ROTATE",
  "LARPCODE_AUTO_RESET",
  "LARPCODE_WARP_PROTOCOL",
  "LARPCODE_AUTO_ROTATE_MAX_PER_HOUR",
  "LARPCODE_RESUME_AFTER_ROTATION",
  "LARPCODE_SYSTEM_WARP",
  "NO_PROXY",
  "no_proxy",
] as const
const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]])) as Record<
  (typeof envKeys)[number],
  string | undefined
>
process.env.XDG_DATA_HOME = root
for (const key of envKeys.slice(1)) delete process.env[key]

const plugin = await import("@opencode/core/plugin/larpcode-auto-rotate")
const service = await import("@opencode/core/larpcode-egress-service")
const state = await import("@opencode/util/larpcode-egress-state")
const rotation = await import("@opencode/util/larpcode-rotation-limit")
const history = await import("@opencode/util/larpcode-egress-history")

type Handler = (event: unknown) => Effect.Effect<void, never, never>

const handlers = new Map<string, Handler>()
const sessions = new Map<string, { parentID?: string }>()
let activeSessions = new Set<string>()
const promptCalls: Array<{ sessionID: string; text: string }> = []
let promptFailures = new Set<string>()
let promptHook: ((sessionID: string, text: string) => Promise<void> | undefined) | undefined
const dbRuns: string[] = []
let dbFail = false
let rotateWarpCalls = 0
let rotateWarpOverride: ((options: any) => Promise<any>) | undefined
let systemWarpCalls = 0
let systemWarpOptions: Array<{ cancelled?: () => boolean } | undefined> = []
let systemWarpOverride: ((options?: { cancelled?: () => boolean }) => Promise<any>) | undefined
const order: string[] = []
const diagFile = path.join(root, "opencode", "log", "larpcode-diag.log")
type ProbeReply = "ok" | "limit" | "unknown"
let probeReplies: ProbeReply[] = []
let probeSeq = 0
let probeMessageSeq = 0
const probeOutcomes = new Map<string, ProbeReply>()
const probeMessages = new Map<string, Array<Record<string, unknown>>>()
const probeCreated: string[] = []
const probeRemoved: string[] = []

const rotatedTunnel = {
  dir: root,
  configPath: path.join(root, "wireproxy.conf"),
  pidFile: path.join(root, "wireproxy.pid"),
  logPath: path.join(root, "wireproxy.log"),
  httpPort: 41001,
  socksPort: 41002,
  healthPort: 41003,
  username: "u",
  password: "p",
  httpUrl: "http://u:p@127.0.0.1:41001",
  socksUrl: "socks5://u:p@127.0.0.1:41002",
  exitIp: "203.0.113.9",
}

function sqlText(query: any): string {
  return (query?.queryChunks ?? [])
    .map((chunk: any) => (Array.isArray(chunk?.value) ? chunk.value.join("") : String(chunk?.value ?? "")))
    .join(" ")
}

const fakeDb = {
  run: (query: any) => {
    if (dbFail) return Effect.fail(new Error("database is locked"))
    return Effect.sync(() => {
      dbRuns.push(sqlText(query))
    })
  },
}

// `ctx.session.prompt` is typed with the branded Session.ID / session input
// shapes; the fake records both fields the plugin passes.
const fakeContext = {
  session: {
    hook: (name: string, fn: Handler) => {
      handlers.set(name, fn)
      return Effect.void
    },
    get: (input: { sessionID: string }) => {
      const sessionID = String(input.sessionID)
      const info = sessions.get(sessionID)
      if (!info) return Effect.fail(new Error(`session not found: ${sessionID}`))
      return Effect.succeed({ id: sessionID, ...(info.parentID ? { parentID: info.parentID } : {}) })
    },
    create: (_input: unknown) => {
      const id = `ses_probe_${++probeSeq}`
      probeOutcomes.set(id, probeReplies.shift() ?? "ok")
      probeMessages.set(id, [])
      probeCreated.push(id)
      return Effect.succeed({ id })
    },
    prompt: (input: { sessionID: string; text: string }) => {
      const sessionID = String(input.sessionID)
      if (probeOutcomes.has(sessionID) || sessionID.startsWith("ses_probe")) {
        if (probeOutcomes.has(sessionID)) {
          const outcome = probeOutcomes.get(sessionID)
          const message =
            outcome === "limit"
              ? {
                  id: `msg_probe_${++probeMessageSeq}`,
                  type: "assistant",
                  error: { type: "provider.free-limit", retryAfterMs: 60_000 },
                  time: { created: Date.now() },
                }
              : outcome === "unknown"
                ? {
                    id: `msg_probe_${++probeMessageSeq}`,
                    type: "assistant",
                    error: { type: "provider.error", message: "boom" },
                    time: { created: Date.now() },
                  }
                : {
                    id: `msg_probe_${++probeMessageSeq}`,
                    type: "assistant",
                    content: [{ type: "text", text: "pong" }],
                    time: { created: Date.now() },
                  }
          probeMessages.get(sessionID)?.push(message)
          // A reused probe chat advances to the next scripted reply; limit
          // replies delete the chat and the next create pulls from the queue.
          if (outcome === "unknown") probeOutcomes.set(sessionID, probeReplies.shift() ?? "ok")
        }
        return Effect.succeed({})
      }
      promptCalls.push({ sessionID, text: input.text })
      const gate = promptHook?.(sessionID, input.text)
      if (gate) return Effect.promise(() => gate).pipe(Effect.as({}))
      if (promptFailures.has(sessionID)) return Effect.fail(new Error(`prompt refused: ${sessionID}`))
      return Effect.succeed({})
    },
    context: (input: { sessionID: string }) => Effect.succeed(probeMessages.get(String(input.sessionID)) ?? []),
    update: (_input: unknown) => Effect.succeed(undefined),
    remove: (input: { sessionID: string }) => {
      const sessionID = String(input.sessionID)
      probeRemoved.push(sessionID)
      probeOutcomes.delete(sessionID)
      probeMessages.delete(sessionID)
      return Effect.succeed(undefined)
    },
  },
}

function responseEvent(url: string, status: number, body: string, sessionID = "ses_chat") {
  return {
    sessionID,
    request: new Request(url, { method: "POST" }),
    response: new Response(body, { status }),
  }
}

async function runResponse(url: string, status: number, body: string, sessionID = "ses_chat") {
  await Effect.runPromise(handlers.get("http.response")!(responseEvent(url, status, body, sessionID)))
}

async function runRetry(event: Record<string, any>) {
  await Effect.runPromise(handlers.get("retry")!(event))
}

async function sleep(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(check: () => boolean, label = "condition", timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await sleep(5)
  }
  if (check()) return
  throw new Error(`timed out waiting for ${label}`)
}

function warpReady(exitIp = "203.0.113.5") {
  process.env.LARPCODE_EGRESS = "warp"
  process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
  state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp })
}

const QUOTA = '{"error":"FreeUsageLimitError"}'

const FAST_RESET = {
  autoWaveCooldownMs: 0,
  autoSettleWaitMs: 0,
  autoSettlePollMs: 1,
  autoWindowMs: 600_000,
  autoMaxWavesPerWindow: 120,
  autoRotateMaxAttempts: 3,
  autoRotateRetryDelayMs: 0,
  probePollMs: 1,
  probeMaxPolls: 5,
  probeRetryDelayMs: 0,
  probeDeleteRetryMs: 1,
  autoParticipantCap: 32,
  autoParentMaxDepth: 16,
} as const

async function registerPlugin() {
  await Effect.runPromise(
    Effect.scoped(plugin.Plugin.effect(fakeContext as never)).pipe(
      Effect.provideService(Database.Service, { db: fakeDb as never }),
      Effect.provideService(SessionExecution.Service, {
        active: Effect.sync(() => new Set(activeSessions)),
      } as never),
    ),
  )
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
  sessions.clear()
  activeSessions = new Set()
  promptCalls.length = 0
  promptFailures = new Set()
  promptHook = undefined
  dbRuns.length = 0
  dbFail = false
  rotateWarpCalls = 0
  rotateWarpOverride = undefined
  systemWarpCalls = 0
  systemWarpOptions = []
  systemWarpOverride = undefined
  order.length = 0
  fs.rmSync(diagFile, { force: true })
  probeReplies = []
  probeSeq = 0
  probeMessageSeq = 0
  probeOutcomes.clear()
  probeMessages.clear()
  probeCreated.length = 0
  probeRemoved.length = 0
  plugin._resetAutoRotateForTests({
    timing: FAST_RESET,
    systemWarp: async (options) => {
      systemWarpCalls += 1
      systemWarpOptions.push(options)
      if (systemWarpOverride) return await systemWarpOverride(options)
      return { status: "skipped", reason: "disabled", steps: [] }
    },
  })
  for (const key of envKeys.slice(1)) delete process.env[key]
  process.env.LARPCODE_SYSTEM_WARP = "0"
  process.env.XDG_DATA_HOME = root
  rotation.resetRotationLimit()
  history.resetEgressHistory()
  state.resetEgressSnapshot()
  service._resetEgressServiceForTests({
    rotateWarp: async (options: any) => {
      rotateWarpCalls += 1
      if (rotateWarpOverride) return await rotateWarpOverride(options)
      return {
        status: "rotated",
        ip_before: options?.ipBefore ?? null,
        ip_after: "203.0.113.9",
        steps: ["register fresh wgcf identity"],
        tunnel: rotatedTunnel,
      }
    },
  })
  await registerPlugin()
})

afterEach(async () => {
  plugin._resetAutoRotateForTests()
  await service.shutdownEgressService()
  service._resetEgressServiceForTests()
  history.resetEgressHistory()
  state.resetEgressSnapshot()
  rotation.resetRotationLimit()
  await sleep(10)
})

describe("autoReset on opencode.ai free-pool refusal", () => {
  test.each([
    ["429", 429],
    ["403", 403],
  ])("resets counters, rotates WARP, then prompts continue on status %s", async (_, status) => {
    warpReady()
    sessions.set("ses_chat", {})
    const order: Array<{ dbRuns: number; exitIp: string | undefined; phase: string }> = []
    promptHook = () => {
      order.push({
        dbRuns: dbRuns.length,
        exitIp: state.getEgressSnapshot().exitIp,
        phase: state.getEgressSnapshot().phase,
      })
      return undefined
    }

    await runResponse("https://opencode.ai/v1/messages", status, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 1, "auto reset prompt")

    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(dbRuns).toHaveLength(2)
    expect(dbRuns[0]).toContain("UPDATE session_v2")
    expect(dbRuns[0]).toContain("cost = 0")
    expect(dbRuns[1]).toContain("DELETE FROM event")
    expect(dbRuns[1]).toContain("session.usage.recorded@1")
    expect(rotateWarpCalls).toBe(1)
    expect(history.isBurnedIp("203.0.113.5")).toBe(true)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.9" })
    expect(rotation.rotationTimestamps()).toHaveLength(1)
    // Reset and rotation both finished before the prompt was sent.
    expect(order).toEqual([{ dbRuns: 2, exitIp: "203.0.113.9", phase: "ready" }])
  })

  test.each([
    ["Direct", () => {
      process.env.LARPCODE_EGRESS = "direct"
      state.setEgressSnapshot({ mode: "direct", phase: "off" })
    }],
    ["a settings/snapshot mismatch", () => {
      process.env.LARPCODE_EGRESS = "tor"
      process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
      state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    }],
    ["NO_PROXY covering the host", () => {
      warpReady()
      process.env.NO_PROXY = "opencode.ai"
    }],
    ["autoRotate off", () => {
      warpReady()
      process.env.LARPCODE_AUTO_ROTATE = "0"
    }],
    ["a failed tunnel", () => {
      process.env.LARPCODE_EGRESS = "warp"
      process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
      state.setEgressSnapshot({ mode: "warp", phase: "failed", exitIp: "203.0.113.5" })
    }],
  ])("with %s does a counters-only reset and still prompts continue", async (_name, arrange) => {
    arrange()
    sessions.set("ses_chat", {})
    rotateWarpOverride = async () => {
      throw new Error("must not rotate WARP when the gate fails")
    }

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 1, "auto reset prompt")

    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(dbRuns).toHaveLength(2)
    expect(dbRuns[0]).toContain("UPDATE session_v2")
    expect(dbRuns[1]).toContain("DELETE FROM event")
    expect(rotateWarpCalls).toBe(0)
    expect(history.burnedIps()).toHaveLength(0)
    expect(rotation.rotationTimestamps()).toHaveLength(0)
  })

  test("rotation respects the shared hourly cap and withholds continue until the limit clears", async () => {
    warpReady()
    process.env.LARPCODE_AUTO_ROTATE_MAX_PER_HOUR = "1"
    const rotationsFile = path.join(root, "opencode", "larpcode", "egress", "rotations.json")
    fs.mkdirSync(path.dirname(rotationsFile), { recursive: true })
    fs.writeFileSync(rotationsFile, JSON.stringify({ timestamps: [Date.now()] }), "utf8")
    sessions.set("ses_chat", {})

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => dbRuns.length === 2, "counters reset before the capped rotation")
    await sleep(80)

    // Recovery never completed, so the chat must not be told to continue.
    expect(promptCalls).toHaveLength(0)
    expect(dbRuns).toHaveLength(2)
    expect(rotateWarpCalls).toBe(0)
    expect(history.isBurnedIp("203.0.113.5")).toBe(true)
    expect(state.getEgressSnapshot().lastRotation).toMatchObject({
      status: "failed",
      ipBefore: "203.0.113.5",
      ipAfter: null,
    })
    expect(state.getEgressSnapshot().history?.[0]).toMatchObject({
      status: "failed",
      mode: "warp",
      step: "rate-limit",
    })
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
  })

  test("rotates again when the probe still sees the limit, then stops once the new IP answers ok", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    probeReplies = ["limit", "ok"]
    const ips = ["203.0.113.9", "203.0.113.10", "203.0.113.11"]
    rotateWarpOverride = async (options: any) => {
      const ip = ips[rotateWarpCalls - 1]!
      return {
        status: "rotated",
        ip_before: options?.ipBefore ?? null,
        ip_after: ip,
        steps: ["register fresh wgcf identity"],
        tunnel: { ...rotatedTunnel, exitIp: ip },
      }
    }

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 1, "auto reset prompt after retry")
    await sleep(20)

    expect(rotateWarpCalls).toBe(2)
    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(dbRuns).toHaveLength(2)
    expect(history.isBurnedIp("203.0.113.5")).toBe(true)
    expect(history.isBurnedIp("203.0.113.9")).toBe(true)
    expect(history.isBurnedIp("203.0.113.10")).toBe(false)
    expect(probeCreated).toHaveLength(2)
    expect(probeRemoved).toEqual(["ses_probe_1"])
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.10" })
    expect(rotation.rotationTimestamps()).toHaveLength(2)
  })

  test("stops after the max rotation attempts if the limit never clears and withholds continue", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    plugin._resetAutoRotateForTests({ timing: { ...FAST_RESET, autoRotateMaxAttempts: 3 } })
    await registerPlugin()
    probeReplies = ["limit", "limit", "limit"]
    const ips = ["203.0.113.9", "203.0.113.10", "203.0.113.11", "203.0.113.12"]
    rotateWarpOverride = async (options: any) => {
      const ip = ips[rotateWarpCalls - 1]!
      return {
        status: "rotated",
        ip_before: options?.ipBefore ?? null,
        ip_after: ip,
        steps: ["register fresh wgcf identity"],
        tunnel: { ...rotatedTunnel, exitIp: ip },
      }
    }

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(
      () => rotation.rotationTimestamps().length === 3 && probeRemoved.length === 2,
      "three capped rotation attempts",
    )
    await sleep(80)

    expect(rotateWarpCalls).toBe(3)
    expect(probeCreated).toHaveLength(3)
    expect(probeRemoved).toEqual(["ses_probe_1", "ses_probe_2"])
    expect(promptCalls).toHaveLength(0)
    expect(history.isBurnedIp("203.0.113.11")).toBe(true)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.11" })
    expect(rotation.rotationTimestamps()).toHaveLength(3)
  })

  test("treats a same_ip rotation as still limited and rotates again", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    rotateWarpOverride = async (options: any) => {
      if (rotateWarpCalls === 1) {
        return {
          status: "same_ip",
          ip_before: "203.0.113.5",
          ip_after: "203.0.113.5",
          steps: ["register fresh wgcf identity"],
          tunnel: { ...rotatedTunnel, exitIp: "203.0.113.5" },
        }
      }
      return {
        status: "rotated",
        ip_before: options?.ipBefore ?? null,
        ip_after: "203.0.113.10",
        steps: ["register fresh wgcf identity"],
        tunnel: { ...rotatedTunnel, exitIp: "203.0.113.10" },
      }
    }

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 1, "prompt after same_ip retry")
    await sleep(20)

    expect(rotateWarpCalls).toBe(2)
    expect(probeCreated).toHaveLength(1)
    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(history.isBurnedIp("203.0.113.5")).toBe(true)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.10" })
  })

  test("a failed rotation attempt retries inside the same wave without an early prompt", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    plugin._resetAutoRotateForTests({ timing: { ...FAST_RESET, autoRotateRetryDelayMs: 60 } })
    await registerPlugin()
    rotateWarpOverride = async (options: any) => {
      if (rotateWarpCalls === 1) {
        return {
          status: "failed",
          mode: "warp",
          ip_before: "203.0.113.5",
          ip_after: null,
          step: "connect",
          error: "candidate failed",
          steps: [],
          keptPrevious: true,
          tunnel: { ...rotatedTunnel, exitIp: "203.0.113.5" },
        }
      }
      return {
        status: "rotated",
        ip_before: options?.ipBefore ?? "203.0.113.5",
        ip_after: "203.0.113.9",
        steps: ["register fresh wgcf identity"],
        tunnel: { ...rotatedTunnel, exitIp: "203.0.113.9" },
      }
    }

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => rotateWarpCalls === 1, "first rotation attempt")
    await sleep(15)
    expect(promptCalls).toHaveLength(0)
    expect(rotateWarpCalls).toBe(1)
    await waitFor(() => promptCalls.length === 1, "prompt after the retry succeeds")
    await sleep(20)

    expect(rotateWarpCalls).toBe(2)
    expect(probeCreated).toHaveLength(1)
    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(dbRuns).toHaveLength(2)
    // Both rotation reservations (the failed attempt and the successful retry)
    // are recorded against the shared hourly cap.
    expect(rotation.rotationTimestamps()).toHaveLength(2)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.9" })
  })

  test("an unknown probe answer is not recovery and triggers another rotation", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    probeReplies = ["unknown", "ok"]
    const ips = ["203.0.113.9", "203.0.113.10"]
    rotateWarpOverride = async (options: any) => {
      const ip = ips[rotateWarpCalls - 1]!
      return {
        status: "rotated",
        ip_before: options?.ipBefore ?? null,
        ip_after: ip,
        steps: ["register fresh wgcf identity"],
        tunnel: { ...rotatedTunnel, exitIp: ip },
      }
    }

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 1, "prompt after unknown probe then ok")
    await sleep(20)

    expect(rotateWarpCalls).toBe(2)
    expect(probeCreated).toHaveLength(1)
    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(history.isBurnedIp("203.0.113.9")).toBe(false)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.10" })
  })

  test("never prompts when every probe answer is unknown", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    probeReplies = ["unknown", "unknown", "unknown"]
    const ips = ["203.0.113.9", "203.0.113.10", "203.0.113.11"]
    rotateWarpOverride = async (options: any) => {
      const ip = ips[rotateWarpCalls - 1]!
      return {
        status: "rotated",
        ip_before: options?.ipBefore ?? null,
        ip_after: ip,
        steps: ["register fresh wgcf identity"],
        tunnel: { ...rotatedTunnel, exitIp: ip },
      }
    }

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => rotation.rotationTimestamps().length === 3, "three rotations against unknown probes")
    await sleep(80)

    expect(rotateWarpCalls).toBe(3)
    expect(probeCreated).toHaveLength(1)
    expect(promptCalls).toHaveLength(0)
    expect(history.isBurnedIp("203.0.113.9")).toBe(false)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.11" })
  })

  test("autoReset=false leaves the auto path off", async () => {
    warpReady()
    process.env.LARPCODE_AUTO_RESET = "0"
    process.env.LARPCODE_AUTO_ROTATE = "0"
    sessions.set("ses_chat", {})

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await sleep(40)

    expect(promptCalls).toHaveLength(0)
    expect(dbRuns).toHaveLength(0)
    expect(rotateWarpCalls).toBe(0)
    expect(history.burnedIps()).toHaveLength(0)
  })

  test("autoReset=false still uses the legacy waiter/rotation flow when autoRotate is on", async () => {
    warpReady()
    process.env.LARPCODE_AUTO_RESET = "0"
    sessions.set("ses_chat", {})

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => rotateWarpCalls === 1, "legacy rotation attempt")

    expect(history.isBurnedIp("203.0.113.5")).toBe(true)
    // The legacy path never sends the auto-reset "continue" prompt; it resumes
    // through the retry hook instead.
    expect(promptCalls).toHaveLength(0)
    expect(dbRuns).toHaveLength(0)
  })

  test("the retry hook leaves the retry decision untouched under autoReset", async () => {
    const decision = { retry: false as const }
    const event = {
      sessionID: "ses_chat",
      agent: "build",
      model: { providerID: "opencode", modelID: "deepseek-v4.1-flash-free" },
      error: { type: "provider.free-limit", message: "free limit" },
      attempt: 1,
      decision,
    }
    await runRetry(event)
    expect(event.decision).toBe(decision)
    expect(event.decision).toEqual({ retry: false })

    const retryDecision = { retry: true as const, delay: 12 }
    const retryEvent = { ...event, decision: retryDecision }
    await runRetry(retryEvent)
    expect(retryEvent.decision).toBe(retryDecision)
    expect(promptCalls).toHaveLength(0)
    expect(dbRuns).toHaveLength(0)
  })

  test("ignores probes, other quota errors, other statuses, and other hosts", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    sessions.set("ses_chat", {})
    sessions.set("ses_probe_abc", {})

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_probe_abc")
    await runResponse("https://opencode.ai/v1/messages", 429, '{"error":"BudgetLimitError"}', "ses_chat")
    await runResponse("https://opencode.ai/v1/messages", 429, '{"error":"GoUsageLimitError"}', "ses_chat")
    await runResponse("https://opencode.ai/v1/messages", 429, "rate limit exceeded", "ses_chat")
    await runResponse("https://opencode.ai/v1/messages", 500, QUOTA, "ses_chat")
    await runResponse("https://notopencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await runResponse("https://api.example.com/v1/messages", 429, QUOTA, "ses_chat")
    await sleep(40)

    expect(promptCalls).toHaveLength(0)
    expect(dbRuns).toHaveLength(0)
  })
})

describe("autoReset participants", () => {
  test("prompts the triggering session plus active roots, resolving children and skipping probes/missing/cycles", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    sessions.set("ses_chat", {})
    sessions.set("ses_root2", {})
    sessions.set("ses_child", { parentID: "ses_root2" })
    sessions.set("ses_grandchild", { parentID: "ses_child" })
    sessions.set("ses_root3", {})
    sessions.set("ses_orphan", { parentID: "ses_gone" })
    sessions.set("ses_loop_a", { parentID: "ses_loop_b" })
    sessions.set("ses_loop_b", { parentID: "ses_loop_a" })
    // ses_probe_1 and ses_missing have no session record.
    activeSessions = new Set([
      "ses_probe_1",
      "ses_missing",
      "ses_root2",
      "ses_child",
      "ses_grandchild",
      "ses_orphan",
      "ses_loop_a",
      "ses_loop_b",
      "ses_root3",
    ])

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length >= 3, "participant prompts")
    await sleep(40)

    expect(promptCalls).toEqual([
      { sessionID: "ses_chat", text: "continue" },
      { sessionID: "ses_root2", text: "continue" },
      { sessionID: "ses_root3", text: "continue" },
    ])
    expect(dbRuns).toHaveLength(2)
  })

  test("a child session that triggered the limit is prompted itself", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    sessions.set("ses_sub", { parentID: "ses_root9" })
    sessions.set("ses_root9", {})

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_sub")
    await waitFor(() => promptCalls.length === 1, "child trigger prompt")
    await sleep(40)

    expect(promptCalls).toEqual([{ sessionID: "ses_sub", text: "continue" }])
  })

  test("waits for the triggering session to leave the active set and includes roots that became active", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    plugin._resetAutoRotateForTests({
      timing: { ...FAST_RESET, autoSettleWaitMs: 400, autoSettlePollMs: 10 },
    })
    await Effect.runPromise(
      Effect.scoped(plugin.Plugin.effect(fakeContext as never)).pipe(
        Effect.provideService(Database.Service, { db: fakeDb as never }),
        Effect.provideService(SessionExecution.Service, {
          active: Effect.sync(() => new Set(activeSessions)),
        } as never),
      ),
    )
    sessions.set("ses_chat", {})
    sessions.set("ses_late", {})
    activeSessions = new Set(["ses_chat"])
    setTimeout(() => {
      activeSessions = new Set(["ses_late"])
    }, 40)

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length >= 2, "settled participants")
    await sleep(30)

    expect(promptCalls.map((call) => call.sessionID).sort()).toEqual(["ses_chat", "ses_late"])
  })

  test("bounds the settle wait when the triggering session never leaves the active set", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    plugin._resetAutoRotateForTests({
      timing: { ...FAST_RESET, autoSettleWaitMs: 120, autoSettlePollMs: 10 },
    })
    await Effect.runPromise(
      Effect.scoped(plugin.Plugin.effect(fakeContext as never)).pipe(
        Effect.provideService(Database.Service, { db: fakeDb as never }),
        Effect.provideService(SessionExecution.Service, {
          active: Effect.sync(() => new Set(activeSessions)),
        } as never),
      ),
    )
    sessions.set("ses_chat", {})
    activeSessions = new Set(["ses_chat"])
    const began = Date.now()

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 1, "bounded settle prompt")
    const elapsed = Date.now() - began

    expect(elapsed).toBeGreaterThanOrEqual(100)
    expect(elapsed).toBeLessThan(1_500)
    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
  })

  test("caps the number of prompted participants", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    plugin._resetAutoRotateForTests({ timing: { ...FAST_RESET, autoParticipantCap: 3 } })
    await Effect.runPromise(
      Effect.scoped(plugin.Plugin.effect(fakeContext as never)).pipe(
        Effect.provideService(Database.Service, { db: fakeDb as never }),
        Effect.provideService(SessionExecution.Service, {
          active: Effect.sync(() => new Set(activeSessions)),
        } as never),
      ),
    )
    for (const id of ["ses_chat", "ses_a", "ses_b", "ses_c", "ses_d"]) sessions.set(id, {})
    activeSessions = new Set(["ses_a", "ses_b", "ses_c", "ses_d"])

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length >= 3, "capped prompts")
    await sleep(40)

    expect(promptCalls.map((call) => call.sessionID)).toEqual(["ses_chat", "ses_a", "ses_b"])
  })

  test("one failing prompt does not stop the other prompts or the reset", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    sessions.set("ses_chat", {})
    sessions.set("ses_root2", {})
    activeSessions = new Set(["ses_root2"])
    promptFailures.add("ses_chat")

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length >= 2, "resilient prompts")
    await sleep(30)

    expect(promptCalls).toEqual([
      { sessionID: "ses_chat", text: "continue" },
      { sessionID: "ses_root2", text: "continue" },
    ])
    expect(dbRuns).toHaveLength(2)
  })

  test("a failed local reset is logged and the sessions are still prompted", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    sessions.set("ses_chat", {})
    dbFail = true

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 1, "prompt after reset failure")

    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(dbRuns).toHaveLength(0)
  })
})

describe("autoReset loop guards", () => {
  test("the same response event delivered twice is admitted once", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    sessions.set("ses_chat", {})
    const event = responseEvent("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")

    await Effect.runPromise(handlers.get("http.response")!(event))
    await Effect.runPromise(handlers.get("http.response")!(event))
    await waitFor(() => promptCalls.length === 1, "single prompt for replayed event")
    await sleep(60)

    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(dbRuns).toHaveLength(2)
  })

  test("two distinct events sharing one Response object are admitted once", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    sessions.set("ses_chat", {})
    const shared = new Response(QUOTA, { status: 429 })
    const first = {
      sessionID: "ses_chat",
      request: new Request("https://opencode.ai/v1/messages", { method: "POST" }),
      response: shared,
    }
    const second = {
      sessionID: "ses_chat",
      request: new Request("https://opencode.ai/v1/messages", { method: "POST" }),
      response: shared,
    }

    await Effect.runPromise(handlers.get("http.response")!(first))
    await Effect.runPromise(handlers.get("http.response")!(second))
    await waitFor(() => promptCalls.length === 1, "single prompt for shared response")
    await sleep(60)

    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(dbRuns).toHaveLength(2)
  })

  test("an explicit event key dedupes distinct requests and responses", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    sessions.set("ses_chat", {})
    const first = { ...responseEvent("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat"), eventID: "evt-1" }
    const second = { ...responseEvent("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat"), eventID: "evt-1" }

    await Effect.runPromise(handlers.get("http.response")!(first))
    await Effect.runPromise(handlers.get("http.response")!(second))
    await waitFor(() => promptCalls.length === 1, "single prompt for keyed replay")
    await sleep(60)

    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(dbRuns).toHaveLength(2)
  })

  test("sends another continue when a limit repeats after the previous prompt", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    sessions.set("ses_chat", {})

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 1, "first prompt")
    await sleep(20)
    expect(dbRuns).toHaveLength(2)

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 2, "repeat prompt")
    await sleep(20)

    expect(promptCalls).toEqual([
      { sessionID: "ses_chat", text: "continue" },
      { sessionID: "ses_chat", text: "continue" },
    ])
    expect(dbRuns).toHaveLength(4)
  })

  test("a trigger during an in-flight wave is drained by one follow-up pass after the wave cooldown", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    plugin._resetAutoRotateForTests({ timing: { ...FAST_RESET, autoWaveCooldownMs: 90 } })
    await Effect.runPromise(
      Effect.scoped(plugin.Plugin.effect(fakeContext as never)).pipe(
        Effect.provideService(Database.Service, { db: fakeDb as never }),
        Effect.provideService(SessionExecution.Service, {
          active: Effect.sync(() => new Set(activeSessions)),
        } as never),
      ),
    )
    sessions.set("ses_a", {})
    sessions.set("ses_b", {})
    let releaseA!: () => void
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve
    })
    promptHook = (sessionID) => (sessionID === "ses_a" ? gateA : undefined)
    const dbRunTimes: number[] = []
    const originalRun = fakeDb.run
    fakeDb.run = (query: any) => {
      dbRunTimes.push(Date.now())
      return originalRun(query)
    }

    try {
      await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_a")
      await waitFor(() => promptCalls.length === 1, "wave A prompt (blocked)")
      // Wave A is still in flight waiting on its prompt; this trigger must
      // queue on the pending map rather than start a second concurrent wave.
      await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_b")
      await sleep(20)
      expect(dbRuns).toHaveLength(2)
      expect(promptCalls.map((call) => call.sessionID)).toEqual(["ses_a"])

      releaseA()
      await waitFor(() => promptCalls.length >= 2, "wave B prompt")
      await sleep(40)

      expect(promptCalls.map((call) => call.sessionID)).toEqual(["ses_a", "ses_b"])
      expect(dbRuns).toHaveLength(4)
      // The follow-up pass waited for the wave cooldown before running.
      expect(dbRunTimes[2]! - dbRunTimes[0]!).toBeGreaterThanOrEqual(70)
    } finally {
      fakeDb.run = originalRun
    }
  })

  test("a new event arriving during an active rotation is queued and processed after it finishes", async () => {
    warpReady()
    sessions.set("ses_chat_a", {})
    sessions.set("ses_chat_b", {})
    let releaseFirst!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const ips = ["203.0.113.9", "203.0.113.10"]
    rotateWarpOverride = async (options: any) => {
      const call = rotateWarpCalls
      if (call === 1) await gate
      const ip = ips[call - 1]!
      return {
        status: "rotated",
        ip_before: options?.ipBefore ?? null,
        ip_after: ip,
        steps: ["register fresh wgcf identity"],
        tunnel: { ...rotatedTunnel, exitIp: ip },
      }
    }

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat_a")
    await waitFor(() => rotateWarpCalls === 1, "first rotation in flight")
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat_b")
    await sleep(40)
    expect(rotateWarpCalls).toBe(1)
    expect(promptCalls).toHaveLength(0)

    releaseFirst()
    await waitFor(() => promptCalls.length === 2, "both queued prompts")
    await sleep(60)

    expect(promptCalls).toEqual([
      { sessionID: "ses_chat_a", text: "continue" },
      { sessionID: "ses_chat_b", text: "continue" },
    ])
    expect(rotateWarpCalls).toBe(2)
    expect(dbRuns).toHaveLength(4)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.10" })
  })

  test("waits for a starting tunnel to settle, then rotates and prompts", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    state.setEgressSnapshot({ mode: "warp", phase: "starting", exitIp: "203.0.113.5" })
    plugin._resetAutoRotateForTests({ timing: { ...FAST_RESET, autoSettleWaitMs: 400, autoSettlePollMs: 10 } })
    await registerPlugin()
    sessions.set("ses_chat", {})
    setTimeout(() => warpReady(), 40)

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 1, "prompt after tunnel settled")
    await sleep(20)

    expect(rotateWarpCalls).toBe(1)
    expect(dbRuns).toHaveLength(2)
    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.9" })
  })

  test("a tunnel still starting past the settle wait neither rotates nor prompts", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    state.setEgressSnapshot({ mode: "warp", phase: "starting", exitIp: "203.0.113.5" })
    plugin._resetAutoRotateForTests({ timing: { ...FAST_RESET, autoSettleWaitMs: 80, autoSettlePollMs: 10 } })
    await registerPlugin()
    sessions.set("ses_chat", {})

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await sleep(160)

    expect(rotateWarpCalls).toBe(0)
    expect(promptCalls).toHaveLength(0)
    expect(dbRuns).toHaveLength(0)
  })

  test("the rolling window cap stops further waves", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    plugin._resetAutoRotateForTests({ timing: { ...FAST_RESET, autoMaxWavesPerWindow: 2 } })
    await Effect.runPromise(
      Effect.scoped(plugin.Plugin.effect(fakeContext as never)).pipe(
        Effect.provideService(Database.Service, { db: fakeDb as never }),
        Effect.provideService(SessionExecution.Service, {
          active: Effect.sync(() => new Set(activeSessions)),
        } as never),
      ),
    )
    sessions.set("ses_a", {})
    sessions.set("ses_b", {})
    sessions.set("ses_c", {})

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_a")
    await waitFor(() => promptCalls.length === 1, "wave A")
    await sleep(20)
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_b")
    await waitFor(() => promptCalls.length === 2, "wave B")
    await sleep(20)

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_c")
    await sleep(60)

    expect(promptCalls.map((call) => call.sessionID)).toEqual(["ses_a", "ses_b"])
    expect(dbRuns).toHaveLength(4)
  })
})

function readResetDiag(): string {
  return fs.existsSync(diagFile) ? fs.readFileSync(diagFile, "utf8") : ""
}

function rotatedSystem(ipBefore = "203.0.113.50", ipAfter = "203.0.113.60") {
  return {
    status: "rotated" as const,
    steps: ["status", "trace-before", "disconnect", "trace-off", "register", "connect", "trace-on"],
    cli: "C:\\Program Files\\Cloudflare\\Cloudflare WARP\\warp-cli.exe",
    ipBefore,
    ipAfter,
  }
}

function failedSystem(step: string, extra: Record<string, unknown> = {}) {
  return {
    status: "failed" as const,
    step,
    error: `system ${step} failed`,
    steps: ["status"],
    cli: "C:\\Program Files\\Cloudflare\\Cloudflare WARP\\warp-cli.exe",
    cleanup: { attempted: true, connected: true },
    ...extra,
  }
}

function sameIpSystem(ip = "2a09:bac5:40f7:7eb::ca:1d2") {
  return {
    status: "same_ip" as const,
    steps: ["status", "trace-before", "disconnect", "trace-off", "register", "connect", "trace-on"],
    cli: "C:\\Program Files\\Cloudflare\\Cloudflare WARP\\warp-cli.exe",
    ipBefore: ip,
    ipAfter: ip,
  }
}

describe("autoReset system Cloudflare One Client recycle", () => {
  test("recycles system WARP before the app-scoped rotation, probes once and sends one continue", async () => {
    warpReady("203.0.113.5")
    sessions.set("ses_chat", {})
    systemWarpOverride = async () => {
      order.push("system")
      return rotatedSystem()
    }
    rotateWarpOverride = async (options: any) => {
      order.push("rotate")
      return {
        status: "rotated",
        ip_before: options?.ipBefore ?? null,
        ip_after: "203.0.113.9",
        steps: ["register fresh wgcf identity"],
        tunnel: { ...rotatedTunnel, exitIp: "203.0.113.9" },
      }
    }
    promptHook = () => {
      order.push("prompt")
      return undefined
    }

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 1, "auto reset prompt")
    await sleep(30)

    expect(order).toEqual(["system", "rotate", "prompt"])
    expect(systemWarpCalls).toBe(1)
    expect(rotateWarpCalls).toBe(1)
    expect(probeCreated).toHaveLength(1)
    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(typeof systemWarpOptions[0]?.cancelled).toBe("function")
    expect(systemWarpOptions[0]?.cancelled?.()).toBe(false)
    const diag = readResetDiag()
    expect(diag).toContain("[auto-reset] system-warp round=1 mode=warp result=rotated step=none cleanup=none error=none")
    expect(diag).toContain("plan=rotate:warp egress=rotated system_warp=rotated probe=ok rounds=1 recovered=true")
  })

  test("system WARP failure retries inside the wave before app rotation and one probe", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    plugin._resetAutoRotateForTests({
      timing: { ...FAST_RESET, autoRotateMaxAttempts: 2 },
      systemWarp: async () => {
        systemWarpCalls += 1
        return systemWarpCalls === 1 ? failedSystem("disconnect") : rotatedSystem()
      },
    })

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 1, "prompt after system retry")
    await sleep(20)

    expect(systemWarpCalls).toBe(2)
    expect(rotateWarpCalls).toBe(1)
    expect(probeCreated).toHaveLength(1)
    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    const diag = readResetDiag()
    expect(diag).toContain("round=1 mode=warp result=failed:disconnect step=disconnect cleanup=connected error=system disconnect failed")
    expect(diag).toContain("round=2 mode=warp result=rotated step=none")
  })

  test("system WARP same_ip retries inside the wave before app rotation", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    plugin._resetAutoRotateForTests({
      timing: { ...FAST_RESET, autoRotateMaxAttempts: 2 },
      systemWarp: async () => {
        systemWarpCalls += 1
        return systemWarpCalls === 1 ? sameIpSystem() : rotatedSystem()
      },
    })

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 1, "prompt after same_ip retry")
    await sleep(20)

    expect(systemWarpCalls).toBe(2)
    expect(rotateWarpCalls).toBe(1)
    expect(probeCreated).toHaveLength(1)
    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(readResetDiag()).toContain("round=1 mode=warp result=same_ip step=none cleanup=none")
  })

  test("system WARP failures block app rotation and exhaust the attempt budget without continue", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    plugin._resetAutoRotateForTests({
      timing: { ...FAST_RESET, autoRotateMaxAttempts: 2 },
      systemWarp: async () => {
        systemWarpCalls += 1
        return failedSystem("register", { cleanup: { attempted: true, connected: false, error: "still down" } })
      },
    })

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => systemWarpCalls === 2, "two system attempts")
    await sleep(60)

    expect(systemWarpCalls).toBe(2)
    expect(rotateWarpCalls).toBe(0)
    expect(probeCreated).toHaveLength(0)
    expect(promptCalls).toHaveLength(0)
    const diag = readResetDiag()
    expect(diag).toContain("round=2 mode=warp result=failed:register step=register cleanup=failed error=system register failed")
    expect(diag).toContain("plan=rotate:warp egress=skipped system_warp=failed:register probe=failed rounds=2 recovered=false")
    expect(diag).toContain("step=system-warp-register")
  })

  test("system WARP same_ip blocks app rotation and withholds continue when it never changes", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    plugin._resetAutoRotateForTests({
      timing: { ...FAST_RESET, autoRotateMaxAttempts: 2 },
      systemWarp: async () => {
        systemWarpCalls += 1
        return sameIpSystem()
      },
    })

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => systemWarpCalls === 2, "two same_ip attempts")
    await sleep(60)

    expect(systemWarpCalls).toBe(2)
    expect(rotateWarpCalls).toBe(0)
    expect(probeCreated).toHaveLength(0)
    expect(promptCalls).toHaveLength(0)
    const diag = readResetDiag()
    expect(diag).toContain("plan=rotate:warp egress=skipped system_warp=same_ip probe=limit rounds=2 recovered=false")
    expect(diag).toContain("step=system-warp-same_ip")
  })

  test("cancelled system WARP recovery stops the wave and never rotates, probes or prompts", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    let afterCancel = false
    let beforeCancel = true
    plugin._resetAutoRotateForTests({
      timing: FAST_RESET,
      systemWarp: async (options) => {
        systemWarpCalls += 1
        beforeCancel = options?.cancelled?.() === true
        plugin.resetAutoRotateState()
        afterCancel = options?.cancelled?.() === true
        return failedSystem("cancelled", { cancelled: true, cleanup: { attempted: true, connected: true } })
      },
    })

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => systemWarpCalls === 1, "cancelled system attempt")
    await sleep(60)

    expect(beforeCancel).toBe(false)
    expect(afterCancel).toBe(true)
    expect(systemWarpCalls).toBe(1)
    expect(rotateWarpCalls).toBe(0)
    expect(probeCreated).toHaveLength(0)
    expect(promptCalls).toHaveLength(0)
    expect(readResetDiag()).toContain("result=failed:cancelled step=cancelled cleanup=connected")
  })

  test("Tor auto-reset never invokes the system WARP controller", async () => {
    process.env.LARPCODE_EGRESS = "tor"
    state.setEgressSnapshot({ mode: "tor", phase: "ready", exitIp: "198.51.100.8" })
    sessions.set("ses_chat", {})
    let torRotations = 0
    plugin._resetAutoRotateForTests({
      timing: FAST_RESET,
      rotate: async () => {
        torRotations += 1
        order.push("tor")
        return {
          status: "rotated",
          mode: "tor",
          ip_before: "198.51.100.8",
          ip_after: "203.0.113.77",
          steps: ["new tor circuit"],
        }
      },
      systemWarp: async () => {
        systemWarpCalls += 1
        return rotatedSystem()
      },
    })
    promptHook = () => {
      order.push("prompt")
      return undefined
    }

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => promptCalls.length === 1, "tor prompt")
    await sleep(20)

    expect(systemWarpCalls).toBe(0)
    expect(torRotations).toBe(1)
    expect(order).toEqual(["tor", "prompt"])
    expect(promptCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(readResetDiag()).not.toContain("system-warp round=")
  })
})
