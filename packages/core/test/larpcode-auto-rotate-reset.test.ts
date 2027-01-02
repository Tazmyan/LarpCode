import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { SessionExecution } from "@opencode/core/session/execution"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-auto-rotate-reset-test-"))
const envKeys = [
  "XDG_DATA_HOME",
  "LARPCODE_EGRESS",
  "LARPCODE_AUTO_ROTATE",
  "LARPCODE_AUTO_RESET",
  "LARPCODE_AUTO_CONTINUE",
  "LARPCODE_WARP_PROTOCOL",
  "LARPCODE_AUTO_ROTATE_MAX_PER_HOUR",
  "LARPCODE_AUTO_ROTATE_PROBE",
  "LARPCODE_AUTO_ROTATE_WARM_IP",
  "LARPCODE_RESUME_AFTER_ROTATION",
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
const fingerprint = await import("@opencode/util/larpcode-fingerprint")
const identityEpoch = await import("@opencode/util/larpcode-identity-epoch")

type Handler = (event: unknown) => Effect.Effect<void, never, never>

const handlers = new Map<string, Handler>()
const sessions = new Map<string, { parentID?: string }>()
let activeSessions = new Set<string>()
const syntheticCalls: Array<{ sessionID: string; text: string }> = []
const syntheticMetadata: Array<Record<string, unknown> | undefined> = []
const goalCommands: Array<{ sessionID: string; name: string; text: string }> = []
let goalCommandFails = false
let promptFailures = new Set<string>()
let promptHook: ((sessionID: string, text: string) => Promise<void> | undefined) | undefined
const dbRuns: string[] = []
let dbFail = false
let rotateWarpCalls = 0
let rotateWarpOverride: ((options: any) => Promise<any>) | undefined
type ProbeReply = "ok" | "limit" | "unknown"
let probeReplies: ProbeReply[] = []
let probeSeq = 0
let probeMessageSeq = 0
const probeOutcomes = new Map<string, ProbeReply>()
const probeMessages = new Map<string, Array<Record<string, unknown>>>()
const warmPrompts: string[] = []
let warmOutcomes: ProbeReply[] = []
const probeCreated: string[] = []
const probeRemoved: string[] = []
const sessionMessages = new Map<string, Array<Record<string, any>>>()
const compactCalls: Array<{ sessionID: string; id: string }> = []
let compactSeq = 0
let compactHook: ((sessionID: string, id: string) => Promise<void> | void) | undefined
const revertStageCalls: Array<{ sessionID: string; messageID: string; files?: boolean }> = []
const revertClearCalls: string[] = []
const revertCommitCalls: string[] = []
const stagedReverts = new Map<string, string>()
let switchModelCalls = 0
let switchAgentCalls = 0
let sessionMessageSeq = 0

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
function appendProbeReply(sessionID: string, outcome: ProbeReply | undefined) {
  const message =
    outcome === "limit"
      ? {
          id: `msg_probe_${++probeMessageSeq}`,
          type: "assistant",
          // Distinct back-at times model independent per-address limits
          // (a repeated back-at means the probe chat itself is limited).
          error: { type: "provider.free-limit", retryAfterMs: 60_000 + probeMessageSeq * 10_000 },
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
}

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
        if (sessionID.startsWith("ses_probe") && input.text.endsWith("\nReply with exactly: ok")) {
          warmPrompts.push(input.text)
          appendProbeReply(sessionID, warmOutcomes.shift() ?? "ok")
          return Effect.succeed({})
        }
        if (probeOutcomes.has(sessionID)) {
          appendProbeReply(sessionID, probeOutcomes.get(sessionID))
          // A reused probe chat advances to the next scripted reply.
          probeOutcomes.set(sessionID, probeReplies.shift() ?? "ok")
        }
        return Effect.succeed({})
      }
      return Effect.succeed({})
    },
    command: (input: { sessionID: string; name: string; text: string }) => {
      goalCommands.push({ sessionID: String(input.sessionID), name: input.name, text: input.text })
      if (goalCommandFails) return Effect.fail(new Error("No paused goal to resume."))
      return Effect.succeed(undefined)
    },
    synthetic: (input: { sessionID: string; text: string; metadata?: Record<string, unknown> }) => {
      const sessionID = String(input.sessionID)
      syntheticMetadata.push(input.metadata)
      syntheticCalls.push({ sessionID, text: input.text })
      const gate = promptHook?.(sessionID, input.text)
      if (gate) return Effect.promise(() => gate).pipe(Effect.as({}))
      if (promptFailures.has(sessionID)) return Effect.fail(new Error(`resume refused: ${sessionID}`))
      const list = sessionMessages.get(sessionID) ?? []
      list.push({
        id: `msg_synthetic_${++sessionMessageSeq}`,
        type: "synthetic",
        text: input.text,
        ...(input.metadata ? { metadata: input.metadata } : {}),
        time: { created: Date.now() },
      })
      sessionMessages.set(sessionID, list)
      return Effect.succeed({})
    },
    context: (input: { sessionID: string }) => {
      const sessionID = String(input.sessionID)
      return Effect.succeed(probeMessages.get(sessionID) ?? sessionMessages.get(sessionID) ?? [])
    },
    compact: (input: { sessionID: string; id?: string }) => {
      const sessionID = String(input.sessionID)
      const id = String(input.id ?? `msg_compact_${++compactSeq}`)
      compactCalls.push({ sessionID, id })
      if (compactHook) return Effect.tryPromise(() => Promise.resolve(compactHook!(sessionID, id))).pipe(Effect.as({}))
      const list = sessionMessages.get(sessionID) ?? []
      list.push({
        id,
        type: "compaction",
        status: "completed",
        reason: "manual",
        summary: "compacted",
        time: { created: Date.now() },
      })
      sessionMessages.set(sessionID, list)
      return Effect.succeed({})
    },
    revert: {
      stage: (input: { sessionID: string; messageID: string; files?: boolean }) => {
        const sessionID = String(input.sessionID)
        const messageID = String(input.messageID)
        revertStageCalls.push({ sessionID, messageID, files: input.files })
        const list = sessionMessages.get(sessionID) ?? []
        if (!list.some((message) => message.id === messageID)) {
          return Effect.fail(new Error(`message not found: ${messageID}`))
        }
        stagedReverts.set(sessionID, messageID)
        return Effect.succeed({ messageID })
      },
      clear: (input: { sessionID: string }) => {
        const sessionID = String(input.sessionID)
        revertClearCalls.push(sessionID)
        stagedReverts.delete(sessionID)
        return Effect.succeed(undefined)
      },
      commit: (input: { sessionID: string }) => {
        const sessionID = String(input.sessionID)
        revertCommitCalls.push(sessionID)
        const boundary = stagedReverts.get(sessionID)
        if (!boundary) return Effect.succeed(undefined)
        const list = sessionMessages.get(sessionID) ?? []
        const index = list.findIndex((message) => message.id === boundary)
        if (index >= 0) list.splice(index)
        stagedReverts.delete(sessionID)
        return Effect.succeed(undefined)
      },
    },
    switchModel: () => {
      switchModelCalls += 1
      return Effect.void
    },
    switchAgent: () => {
      switchAgentCalls += 1
      return Effect.void
    },
    update: (_input: unknown) => Effect.succeed(undefined),
    remove: (input: { sessionID: string }) => {
      const sessionID = String(input.sessionID)
      probeRemoved.push(sessionID)
      probeOutcomes.delete(sessionID)
      probeMessages.delete(sessionID)
      sessionMessages.delete(sessionID)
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

const hybridTorTunnel = {
  dir: root,
  torrcPath: path.join(root, "hybrid-torrc"),
  pidFile: path.join(root, "hybrid-tor.pid"),
  logPath: path.join(root, "hybrid-tor.log"),
  cookiePath: path.join(root, "hybrid-cookie"),
  socksPort: 45001,
  controlPort: 45002,
  httpPort: 45003,
  socksUrl: "socks5://127.0.0.1:45001",
  httpUrl: "http://127.0.0.1:45003",
  exitIp: "198.51.100.8",
}

async function hybridReady(warpIps: string[], torIps: string[]) {
  process.env.LARPCODE_EGRESS = "hybrid"
  process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
  const calls = { warp: [] as string[], tor: [] as string[] }
  let warpIndex = 0
  let torIndex = 0
  const warpInitial = { ...rotatedTunnel, exitIp: "203.0.113.5" }
  service._resetEgressServiceForTests({
    stopWarp: async () => {},
    stopMasque: async () => {},
    stopTor: async () => {},
    setupWarp: async () => ({ ok: true as const, tunnel: warpInitial }),
    setupTor: async () => ({ ok: true as const, tunnel: hybridTorTunnel }),
    rotateWarp: async (options: any) => {
      const ip = warpIps[Math.min(warpIndex++, warpIps.length - 1)] ?? "203.0.113.99"
      calls.warp.push(ip)
      return {
        status: "rotated" as const,
        ip_before: options?.ipBefore ?? null,
        ip_after: ip,
        steps: ["register fresh wgcf identity"],
        tunnel: { ...warpInitial, exitIp: ip },
      }
    },
    rotateTor: async (options: any) => {
      const ip = torIps[Math.min(torIndex++, torIps.length - 1)] ?? "198.51.100.99"
      calls.tor.push(ip)
      return {
        status: "rotated" as const,
        ip_before: options?.ipBefore ?? "198.51.100.8",
        ip_after: ip,
        steps: ["new identity"],
      }
    },
  })
  const applied = await service.applyEgressMode("hybrid")
  expect(applied).toMatchObject({ ok: true, state: { phase: "ready" } })
  return calls
}

async function hybridAllReady() {
  process.env.LARPCODE_EGRESS = "hybrid"
  process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
  const calls = { warp: [] as string[], tor: [] as string[], psiphon: [] as string[], lantern: [] as string[] }
  const warpInitial = { ...rotatedTunnel, exitIp: "203.0.113.5" }
  const psiphonInitial = {
    dir: root,
    configPath: path.join(root, "hybrid-psiphon", "config.json"),
    pidFile: path.join(root, "hybrid-psiphon", "psiphon.pid"),
    logPath: path.join(root, "hybrid-psiphon", "psiphon.log"),
    httpPort: 46001,
    httpUrl: "http://127.0.0.1:46001",
    exitIp: "192.0.2.10",
    region: "US",
  }
  const lanternInitial = {
    dir: root,
    configPath: path.join(root, "hybrid-lantern"),
    pidFile: path.join(root, "hybrid-lantern", "lantern.pid"),
    logPath: path.join(root, "hybrid-lantern", "lantern.log"),
    httpPort: 46003,
    socksPort: 46002,
    httpUrl: "http://127.0.0.1:46003",
    socksUrl: "socks5://127.0.0.1:46002",
    exitIp: "192.0.2.20",
    server: "us-1",
  }
  service._resetEgressServiceForTests({
    stopWarp: async () => {},
    stopMasque: async () => {},
    stopTor: async () => {},
    stopPsiphon: async () => {},
    stopLantern: async () => {},
    setupWarp: async () => ({ ok: true as const, tunnel: warpInitial }),
    setupTor: async () => ({ ok: true as const, tunnel: hybridTorTunnel }),
    setupPsiphon: async () => ({ ok: true as const, tunnel: psiphonInitial }),
    setupLantern: async () => ({ ok: true as const, tunnel: lanternInitial }),
    rotateWarp: async (options: any) => {
      const ip = `203.0.113.${50 + calls.warp.length}`
      calls.warp.push(ip)
      return {
        status: "rotated" as const,
        ip_before: options?.ipBefore ?? null,
        ip_after: ip,
        steps: ["register fresh wgcf identity"],
        tunnel: { ...warpInitial, exitIp: ip },
      }
    },
    rotateTor: async (options: any) => {
      const ip = `198.51.100.${20 + calls.tor.length}`
      calls.tor.push(ip)
      return {
        status: "rotated" as const,
        ip_before: options?.ipBefore ?? "198.51.100.8",
        ip_after: ip,
        steps: ["new identity"],
      }
    },
    rotatePsiphon: async (options: any) => {
      const ip = `192.0.2.${30 + calls.psiphon.length}`
      calls.psiphon.push(ip)
      return {
        status: "rotated" as const,
        ip_before: options?.ipBefore ?? null,
        ip_after: ip,
        steps: ["new psiphon region"],
        tunnel: { ...psiphonInitial, exitIp: ip },
      }
    },
    rotateLantern: async (options: any) => {
      const ip = `192.0.2.${80 + calls.lantern.length}`
      calls.lantern.push(ip)
      return {
        status: "rotated" as const,
        ip_before: options?.ipBefore ?? null,
        ip_after: ip,
        steps: ["new lantern exit"],
        tunnel: { ...lanternInitial, exitIp: ip },
      }
    },
  })
  const applied = await service.applyEgressMode("hybrid")
  expect(applied).toMatchObject({ ok: true, state: { phase: "ready" } })
  return calls
}

const QUOTA = '{"error":"FreeUsageLimitError"}'

const FAST_RESET = {
  probeMode: "pool",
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
  autoCompactBarrenThreshold: 2,
  autoCompactCooldownMs: 600_000,
  autoCompactWaitMs: 20,
  autoCompactPollMs: 1,
  autoCompactStartDelayMs: 0,
  autoCompactSettleMs: 10,
  autoCompactMinTokens: 1,
} as const

function seedSessionContext(sessionID: string, tokens = 2_000) {
  const list = sessionMessages.get(sessionID) ?? []
  list.push({
    id: `msg_user_${++sessionMessageSeq}`,
    type: "user",
    content: [{ type: "text", text: "question" }],
    time: { created: Date.now() },
  })
  list.push({
    id: `msg_assistant_${++sessionMessageSeq}`,
    type: "assistant",
    status: "completed",
    content: [{ type: "text", text: "answer" }],
    tokens: { input: tokens, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: Date.now() },
  })
  sessionMessages.set(sessionID, list)
}

function appendAssistantContext(sessionID: string, tokens = 2_000) {
  const list = sessionMessages.get(sessionID) ?? []
  list.push({
    id: `msg_assistant_${++sessionMessageSeq}`,
    type: "assistant",
    status: "completed",
    content: [{ type: "text", text: "answer" }],
    tokens: { input: tokens, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: Date.now() },
  })
  sessionMessages.set(sessionID, list)
}

async function registerPlugin(bus?: unknown) {
  let effect = Effect.scoped(plugin.Plugin.effect(fakeContext as never)).pipe(
    Effect.provideService(Database.Service, { db: fakeDb as never }),
    Effect.provideService(SessionExecution.Service, {
      active: Effect.sync(() => new Set(activeSessions)),
    } as never),
  )
  if (bus !== undefined) effect = effect.pipe(Effect.provideService(Bus.Service, bus as never))
  await Effect.runPromise(effect)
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
  syntheticCalls.length = 0
  syntheticMetadata.length = 0
  goalCommands.length = 0
  goalCommandFails = false
  promptFailures = new Set()
  promptHook = undefined
  dbRuns.length = 0
  dbFail = false
  rotateWarpCalls = 0
  rotateWarpOverride = undefined
  probeReplies = []
  probeSeq = 0
  probeMessageSeq = 0
  probeOutcomes.clear()
  probeMessages.clear()
  warmPrompts.length = 0
  warmOutcomes = []
  probeCreated.length = 0
  probeRemoved.length = 0
  sessionMessages.clear()
  compactCalls.length = 0
  compactSeq = 0
  compactHook = undefined
  revertStageCalls.length = 0
  revertClearCalls.length = 0
  revertCommitCalls.length = 0
  stagedReverts.clear()
  switchModelCalls = 0
  switchAgentCalls = 0
  sessionMessageSeq = 0
  plugin._resetAutoRotateForTests({ timing: FAST_RESET })
  for (const key of envKeys.slice(1)) delete process.env[key]
  process.env.LARPCODE_AUTO_ROTATE_WARM_IP = "0"
  process.env.XDG_DATA_HOME = root
  rotation.resetRotationLimit()
  history.resetEgressHistory()
  state.resetEgressSnapshot()
  state.resetHybridMetrics()
  identityEpoch.resetEgressIdentityGenerationsForTests()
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
  state.resetHybridMetrics()
  rotation.resetRotationLimit()
  await sleep(10)
})

describe("autoReset on opencode.ai free-pool refusal", () => {
  test("refreshes identity generation and TLS fingerprint before retrying a refusal", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    const beforeNonce = fingerprint.readFingerprint()?.nonce

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 1, "auto reset prompt")

    expect(identityEpoch.egressIdentityEpoch("203.0.113.5")).toBe("203.0.113.5\u0000g1")
    const afterNonce = fingerprint.readFingerprint()?.nonce
    expect(afterNonce).toBeTruthy()
    expect(afterNonce).not.toBe(beforeNonce)
  })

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
    await waitFor(() => syntheticCalls.length === 1, "auto reset prompt")

    expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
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

  test("autoContinue=false still resets counters and rotates but sends no continue prompts", async () => {
    warpReady()
    process.env.LARPCODE_AUTO_CONTINUE = "0"
    sessions.set("ses_chat", {})

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => rotation.rotationTimestamps().length === 1, "rotation without auto continue")
    await sleep(80)

    expect(syntheticCalls).toHaveLength(0)
    expect(dbRuns).toHaveLength(2)
    expect(dbRuns[0]).toContain("UPDATE session_v2")
    expect(rotateWarpCalls).toBe(1)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.9" })
  })

  test("clears persisted free-limit markers and notifies clients when auto-reset resets counters", async () => {
    warpReady()
    process.env.LARPCODE_AUTO_CONTINUE = "0"
    sessions.set("ses_chat", {})
    const published: Array<{ type: string; data: unknown }> = []
    await registerPlugin({
      publish: (definition: { type: string }, data: unknown) =>
        Effect.sync(() => {
          published.push({ type: definition.type, data })
          return {}
        }),
    })
    const kvFile = path.join(root, "opencode", "kv.json")
    fs.mkdirSync(path.dirname(kvFile), { recursive: true })
    fs.writeFileSync(
      kvFile,
      JSON.stringify({ "free-limit": { resetAt: Date.now() + 60_000 }, "theme-mode": "dark" }),
      "utf8",
    )

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => rotation.rotationTimestamps().length === 1, "auto-reset rotation")
    await waitFor(() => {
      const stored = JSON.parse(fs.readFileSync(kvFile, "utf8")) as Record<string, unknown>
      return !("free-limit" in stored)
    }, "free-limit marker cleared")

    const stored = JSON.parse(fs.readFileSync(kvFile, "utf8")) as Record<string, unknown>
    expect(stored["free-limit"]).toBeUndefined()
    expect(stored["theme-mode"]).toBe("dark")
    expect(published).toContainEqual({ type: "larpcode.limits.cleared", data: { source: "auto-reset" } })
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
    await waitFor(() => syntheticCalls.length === 1, "auto reset prompt")

    expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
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
    expect(syntheticCalls).toHaveLength(0)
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
    await waitFor(() => syntheticCalls.length === 1, "auto reset prompt after retry")
    await sleep(20)

    expect(rotateWarpCalls).toBe(2)
    expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(dbRuns).toHaveLength(2)
    expect(history.isBurnedIp("203.0.113.5")).toBe(true)
    expect(history.isBurnedIp("203.0.113.9")).toBe(true)
    expect(history.isBurnedIp("203.0.113.10")).toBe(false)
    // The probe chat is reused across addresses; only a repeated back-at time
    // (the chat itself being limited) drops it.
    expect(probeCreated).toHaveLength(1)
    expect(probeRemoved).toEqual([])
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
      () =>
        rotation.rotationTimestamps().length === 3 &&
        (probeMessages.get("ses_probe_1")?.length ?? 0) === 3,
      "three capped rotation attempts",
    )
    await sleep(80)

    expect(rotateWarpCalls).toBe(3)
    expect(probeCreated).toEqual(["ses_probe_1"])
    expect(probeRemoved).toEqual([])
    expect(syntheticCalls).toHaveLength(0)
    expect(history.isBurnedIp("203.0.113.11")).toBe(true)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.11" })
    expect(rotation.rotationTimestamps()).toHaveLength(3)
  })

  test("the default no-probe path verifies the rotated address without spending a probe chat", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    plugin._resetAutoRotateForTests({
      timing: { ...FAST_RESET, probeMode: "none" },
      traceOverride: async () => ({ ok: true, ip: "203.0.113.9", warpOn: true }),
    })
    await registerPlugin()

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 1, "prompt after verified rotation")
    await sleep(20)

    expect(rotateWarpCalls).toBe(1)
    expect(probeCreated).toEqual([])
    expect(probeRemoved).toEqual([])
    expect(history.isBurnedIp("203.0.113.5")).toBe(true)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.9" })
    expect(state.readDiagTail(200).lines.join("\n")).toContain(
      "[auto-reset] verified mode=warp ip=203.0.113.9 serving=warp",
    )
  })

  test("auto-reset probes the rotated exit by default and keeps rotating until an address answers", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    const { probeMode: _optOut, ...fastWithoutProbe } = FAST_RESET
    plugin._resetAutoRotateForTests({ timing: fastWithoutProbe })
    await registerPlugin()
    probeReplies = ["limit", "unknown", "ok"]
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
    await waitFor(() => syntheticCalls.length === 1, "prompt only after the probed exit answers ok")
    await sleep(20)

    expect(rotateWarpCalls).toBe(3)
    expect(probeCreated).toHaveLength(1)
    expect(history.isBurnedIp("203.0.113.9")).toBe(true)
    expect(history.isBurnedIp("203.0.113.10")).toBe(false)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.11" })
    expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
  })

  test("LARPCODE_AUTO_ROTATE_PROBE=0 opts out of probing in auto-reset", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    process.env.LARPCODE_AUTO_ROTATE_PROBE = "0"
    const { probeMode: _optOut, ...fastWithoutProbe } = FAST_RESET
    plugin._resetAutoRotateForTests({
      timing: fastWithoutProbe,
      traceOverride: async () => ({ ok: true, ip: "203.0.113.9", warpOn: true }),
    })
    await registerPlugin()

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 1, "prompt after verified no-probe rotation")
    await sleep(20)

    expect(rotateWarpCalls).toBe(1)
    expect(probeCreated).toEqual([])
    expect(state.readDiagTail(200).lines.join("\n")).toContain(
      "[auto-reset] verified mode=warp ip=203.0.113.9 serving=warp",
    )
  })

  test("warms a fresh exit with three large turns after pong before resuming", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    process.env.LARPCODE_AUTO_ROTATE_WARM_IP = "1"
    plugin._resetAutoRotateForTests({
      timing: { ...FAST_RESET, warmTurnPollMs: 1, warmTurnTimeoutMs: 200 },
    })
    await registerPlugin()

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 1, "prompt after warmup turns")

    expect(rotateWarpCalls).toBe(1)
    expect(warmPrompts).toHaveLength(3)
    for (const prompt of warmPrompts) {
      expect(prompt.endsWith("\nReply with exactly: ok")).toBe(true)
      expect(prompt.length).toBe(120_000 + "\nReply with exactly: ok".length)
    }
    expect(warmPrompts[0]!.startsWith("alpha beta gamma delta ")).toBe(true)
    expect(warmPrompts[1]!.startsWith("one two three four ")).toBe(true)
    expect(warmPrompts[2]!.startsWith("five six seven eight ")).toBe(true)
    expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(state.readDiagTail(200).lines.join("\n")).toContain("[auto-reset] warm ip ok turns=3")
  })

  test("a free-limit during warmup marks the fresh exit spent and rotates again", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    process.env.LARPCODE_AUTO_ROTATE_WARM_IP = "1"
    plugin._resetAutoRotateForTests({
      timing: { ...FAST_RESET, autoRotateMaxAttempts: 3, warmTurnPollMs: 1, warmTurnTimeoutMs: 200 },
    })
    await registerPlugin()
    warmOutcomes = ["limit"]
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
    await waitFor(() => syntheticCalls.length === 1, "prompt after warmed exit clears")
    await sleep(20)

    expect(rotateWarpCalls).toBe(2)
    expect(warmPrompts).toHaveLength(4)
    expect(history.isBurnedIp("203.0.113.9")).toBe(true)
    expect(history.isBurnedIp("203.0.113.10")).toBe(false)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.10" })
    expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
  })

  test("LARPCODE_AUTO_ROTATE_WARM_IP=0 opts out of post-pong warmup", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    plugin._resetAutoRotateForTests({
      timing: { ...FAST_RESET, warmTurnPollMs: 1, warmTurnTimeoutMs: 200 },
    })
    await registerPlugin()

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 1, "prompt without warmup")
    await sleep(20)

    expect(rotateWarpCalls).toBe(1)
    expect(warmPrompts).toHaveLength(0)
    expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
  })

  test("Hybrid fails over from a spent Tor exit to a fresh WARP exit and reports the serving route", async () => {
    sessions.set("ses_chat", {})
    const calls = await hybridReady(["203.0.113.50", "203.0.113.51"], ["198.51.100.20", "198.51.100.21"])
    // Simulate the free-limit response arriving through WARP: it blocks WARP
    // for opencode.ai, so recovery first rotates the Tor tunnel.
    state.markEgressRequest("warp", "opencode.ai", "selected", { status: 429 })
    probeReplies = ["limit", "limit", "ok"]

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 1, "prompt after hybrid failover")
    await sleep(20)

    expect(calls.warp).toEqual(["203.0.113.50"])
    expect(calls.tor).toEqual(["198.51.100.20", "198.51.100.21"])
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "hybrid",
      phase: "ready",
      exitIp: "203.0.113.50",
      tor: { exitIp: "198.51.100.21" },
    })
    expect(history.isBurnedIp("203.0.113.5")).toBe(true)
    expect(history.isBurnedIp("198.51.100.20")).toBe(true)
    expect(history.isBurnedIp("198.51.100.21")).toBe(true)
    expect(history.isBurnedIp("203.0.113.50")).toBe(false)
    expect(probeCreated).toHaveLength(1)
    const log = state.readDiagTail(400).lines.join("\n")
    expect(log).toContain("[auto-reset] failover from=tor to=warp reason=route-spent")
    expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
  })

  test("Hybrid probes across every live tunnel until one exit answers ok", async () => {
    sessions.set("ses_chat", {})
    const calls = await hybridAllReady()
    // The refused request left WARP cooling down for opencode.ai, so recovery
    // starts with the other routes and cycles through all of them.
    state.markEgressRequest("warp", "opencode.ai", "selected", { status: 429 })
    probeReplies = ["limit", "limit", "limit", "limit", "limit", "limit", "ok"]
    plugin._resetAutoRotateForTests({ timing: { ...FAST_RESET, autoRotateMaxAttempts: 10 } })
    await registerPlugin()

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 1, "prompt after all four tunnels were probed")
    await sleep(20)

    expect(calls.psiphon.length).toBeGreaterThan(0)
    expect(calls.lantern.length).toBeGreaterThan(0)
    expect(calls.tor.length).toBeGreaterThan(0)
    expect(calls.warp).toHaveLength(1)
    expect(probeCreated).toHaveLength(1)
    const finalIp = calls.warp[0]!
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "hybrid",
      phase: "ready",
      exitIp: finalIp,
      warp: { exitIp: finalIp },
    })
    expect(history.isBurnedIp(finalIp)).toBe(false)
    expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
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
    await waitFor(() => syntheticCalls.length === 1, "prompt after same_ip retry")
    await sleep(20)

    expect(rotateWarpCalls).toBe(2)
    expect(probeCreated).toHaveLength(1)
    expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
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
    expect(syntheticCalls).toHaveLength(0)
    expect(rotateWarpCalls).toBe(1)
    await waitFor(() => syntheticCalls.length === 1, "prompt after the retry succeeds")
    await sleep(20)

    expect(rotateWarpCalls).toBe(2)
    expect(probeCreated).toHaveLength(1)
    expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(dbRuns).toHaveLength(2)
    // Both rotation reservations (the failed attempt and the successful retry)
    // are recorded against the shared hourly cap.
    expect(rotation.rotationTimestamps()).toHaveLength(2)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.9" })
  })

  test("automatic limit recovery bypasses WARP registration cooldown once without fresh registration", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    const backoffFile = path.join(
      root,
      "opencode",
      "larpcode",
      "egress",
      service.egressOwner(),
      "warp",
      "registration-backoff.json",
    )
    fs.mkdirSync(path.dirname(backoffFile), { recursive: true })
    fs.writeFileSync(
      backoffFile,
      JSON.stringify({ at: Date.now(), until: Date.now() + 10 * 60_000, reason: "429" }),
      "utf8",
    )
    const rotateOptions: any[] = []
    rotateWarpOverride = async (options: any) => {
      rotateOptions.push(options)
      return {
        status: "rotated",
        ip_before: options?.ipBefore ?? "203.0.113.5",
        ip_after: "203.0.113.9",
        steps: [],
        tunnel: { ...rotatedTunnel, exitIp: "203.0.113.9" },
      }
    }
    try {
      await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
      await waitFor(() => syntheticCalls.length === 1, "prompt after recovery bypass")
      await sleep(20)
      expect(rotateWarpCalls).toBe(1)
      expect(rotateOptions[0]).toMatchObject({ skipFreshRegistration: true })
      expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
      expect(state.readDiagTail(200).lines.join("\n")).toContain(
        `[egress] recovery bypass registration-backoff protocol=wireguard`,
      )
    } finally {
      fs.rmSync(path.join(root, "opencode", "larpcode", "egress", service.egressOwner()), {
        recursive: true,
        force: true,
      })
    }
  })

  test("a retry after a transient rotation failure honors the registration cooldown", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    plugin._resetAutoRotateForTests({ timing: { ...FAST_RESET, autoRotateRetryDelayMs: 1 } })
    await registerPlugin()
    const backoffFile = path.join(
      root,
      "opencode",
      "larpcode",
      "egress",
      service.egressOwner(),
      "warp",
      "registration-backoff.json",
    )
    fs.mkdirSync(path.dirname(backoffFile), { recursive: true })
    fs.writeFileSync(
      backoffFile,
      JSON.stringify({ at: Date.now(), until: Date.now() + 10 * 60_000, reason: "429" }),
      "utf8",
    )
    const rotateOptions: any[] = []
    rotateWarpOverride = async (options: any) => {
      rotateOptions.push(options)
      return {
        status: "failed",
        mode: "warp",
        ip_before: "203.0.113.5",
        ip_after: null,
        step: "connect",
        error: "transient candidate failure",
        steps: [],
        keptPrevious: true,
        tunnel: { ...rotatedTunnel, exitIp: "203.0.113.5" },
      }
    }
    try {
      await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
      await waitFor(() => rotateWarpCalls === 1, "first recovery attempt")
      await sleep(80)
      expect(rotateOptions).toHaveLength(1)
      expect(rotateOptions[0]).toMatchObject({ skipFreshRegistration: true })
      expect(rotateWarpCalls).toBe(1)
      expect(syntheticCalls).toHaveLength(0)
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    } finally {
      fs.rmSync(path.join(root, "opencode", "larpcode", "egress", service.egressOwner()), {
        recursive: true,
        force: true,
      })
    }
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
    await waitFor(() => syntheticCalls.length === 1, "prompt after unknown probe then ok")
    await sleep(20)

    expect(rotateWarpCalls).toBe(2)
    expect(probeCreated).toHaveLength(1)
    expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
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
    expect(syntheticCalls).toHaveLength(0)
    expect(history.isBurnedIp("203.0.113.9")).toBe(false)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.11" })
  })

  test("clean peer responses resume the limited chat on the same IP without rotating", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    sessions.set("ses_peer1", {})
    sessions.set("ses_peer2", {})
    sessions.set("ses_peer3", {})

    await runResponse("https://opencode.ai/v1/messages", 200, '{"ok":true}', "ses_peer1")
    await runResponse("https://opencode.ai/v1/messages", 200, '{"ok":true}', "ses_peer2")
    await runResponse("https://opencode.ai/v1/messages", 200, '{"ok":true}', "ses_peer3")
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 1, "peer-resumed prompt")

    expect(rotateWarpCalls).toBe(0)
    expect(history.burnedIps()).toHaveLength(0)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
  })

  test("repeated barren same-IP peer resumes escalate to rotation", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    sessions.set("ses_peer", {})
    plugin._resetAutoRotateForTests({
      timing: { ...FAST_RESET, peerBarrenThreshold: 2 },
    })

    for (let index = 0; index < 3; index++) {
      await runResponse("https://opencode.ai/v1/messages", 200, '{"ok":true}', "ses_peer")
      await runResponse("https://opencode.ai/v1/messages", 200, '{"ok":true}', "ses_peer")
      await runResponse("https://opencode.ai/v1/messages", 200, '{"ok":true}', "ses_peer")
      await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
      await waitFor(() => syntheticCalls.length === index + 1, `resume ${index + 1}`)
    }
    await sleep(40)

    expect(rotateWarpCalls).toBe(1)
    expect(history.isBurnedIp("203.0.113.5")).toBe(true)
    expect(state.getEgressSnapshot().exitIp).toBe("203.0.113.9")
  })

  test("explicit user Stop opens a quiet window that ignores late limit events", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    plugin._noteUserStopForTests("ses_chat")

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await sleep(80)

    expect(syntheticCalls).toHaveLength(0)
    expect(rotateWarpCalls).toBe(0)
    expect(history.burnedIps()).toHaveLength(0)
  })

  test("resumes a goal paused by the free limit through goal resume", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    const list = sessionMessages.get("ses_chat") ?? []
    list.push({
      id: "msg_goal_1",
      type: "synthetic",
      text: "goal kickoff",
      metadata: { source: "goal", goalID: "goal-1" },
      time: { created: Date.now() },
    })
    list.push({
      id: "msg_limit_1",
      type: "assistant",
      status: "error",
      error: { type: "provider.free-limit", message: "Free usage limit reached." },
      time: { created: Date.now() },
    })
    sessionMessages.set("ses_chat", list)

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => goalCommands.length === 1, "goal resume")
    await sleep(40)

    expect(goalCommands).toEqual([{ sessionID: "ses_chat", name: "goal", text: "resume" }])
    expect(syntheticCalls).toHaveLength(0)
  })

  test("goal resume failure falls back to a synthetic continue", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    goalCommandFails = true
    const list = sessionMessages.get("ses_chat") ?? []
    list.push({
      id: "msg_goal_1",
      type: "synthetic",
      text: "goal kickoff",
      metadata: { source: "goal", goalID: "goal-1" },
      time: { created: Date.now() },
    })
    list.push({
      id: "msg_limit_1",
      type: "assistant",
      status: "error",
      error: { type: "provider.free-limit", message: "Free usage limit reached." },
      time: { created: Date.now() },
    })
    sessionMessages.set("ses_chat", list)

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 1, "fallback continue")
    await sleep(40)

    expect(goalCommands).toHaveLength(1)
    expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
  })

  test("autoReset=false leaves the auto path off", async () => {
    warpReady()
    process.env.LARPCODE_AUTO_RESET = "0"
    process.env.LARPCODE_AUTO_ROTATE = "0"
    sessions.set("ses_chat", {})

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await sleep(40)

    expect(syntheticCalls).toHaveLength(0)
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
    expect(syntheticCalls).toHaveLength(0)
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
    expect(syntheticCalls).toHaveLength(0)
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

    expect(syntheticCalls).toHaveLength(0)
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
    await waitFor(() => syntheticCalls.length >= 3, "participant prompts")
    await sleep(40)

    expect(syntheticCalls).toEqual([
      { sessionID: "ses_chat", text: "continue" },
      { sessionID: "ses_root2", text: "continue" },
      { sessionID: "ses_root3", text: "continue" },
    ])
    expect(dbRuns).toHaveLength(2)
  })

  test("a child session that triggered the limit prompts its root instead", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    sessions.set("ses_sub", { parentID: "ses_root9" })
    sessions.set("ses_root9", {})

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_sub")
    await waitFor(() => syntheticCalls.length === 1, "root trigger prompt")
    await sleep(40)

    expect(syntheticCalls).toEqual([{ sessionID: "ses_root9", text: "continue" }])
  })

  test("a peer limit during root recovery does not trigger another rotation or prompt", async () => {
    warpReady()
    sessions.set("ses_root9", {})
    sessions.set("ses_sub", { parentID: "ses_root9" })

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_root9")
    await waitFor(() => syntheticCalls.length === 1, "root recovery prompt")
    expect(rotateWarpCalls).toBe(1)
    expect(syntheticCalls).toEqual([{ sessionID: "ses_root9", text: "continue" }])

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_sub")
    await sleep(80)

    expect(rotateWarpCalls).toBe(1)
    expect(syntheticCalls).toEqual([{ sessionID: "ses_root9", text: "continue" }])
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
    await waitFor(() => syntheticCalls.length >= 2, "settled participants")
    await sleep(30)

    expect(syntheticCalls.map((call) => call.sessionID).sort()).toEqual(["ses_chat", "ses_late"])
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
    await waitFor(() => syntheticCalls.length === 1, "bounded settle prompt")
    const elapsed = Date.now() - began

    expect(elapsed).toBeGreaterThanOrEqual(100)
    expect(elapsed).toBeLessThan(1_500)
    expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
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
    await waitFor(() => syntheticCalls.length >= 3, "capped prompts")
    await sleep(40)

    expect(syntheticCalls.map((call) => call.sessionID)).toEqual(["ses_chat", "ses_a", "ses_b"])
  })

  test("one failing prompt does not stop the other prompts or the reset", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    sessions.set("ses_chat", {})
    sessions.set("ses_root2", {})
    activeSessions = new Set(["ses_root2"])
    promptFailures.add("ses_chat")

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length >= 2, "resilient prompts")
    await sleep(30)

    expect(syntheticCalls).toEqual([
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
    await waitFor(() => syntheticCalls.length === 1, "prompt after reset failure")

    expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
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
    await waitFor(() => syntheticCalls.length === 1, "single prompt for replayed event")
    await sleep(60)

    expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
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
    await waitFor(() => syntheticCalls.length === 1, "single prompt for shared response")
    await sleep(60)

    expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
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
    await waitFor(() => syntheticCalls.length === 1, "single prompt for keyed replay")
    await sleep(60)

    expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(dbRuns).toHaveLength(2)
  })

  test("sends another continue when a limit repeats after the previous prompt", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    sessions.set("ses_chat", {})

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 1, "first prompt")
    await sleep(20)
    expect(dbRuns).toHaveLength(2)

    // Simulate the resumed turn failing on the same limit again: the failed
    // row and the prior synthetic resume are reverted together before resuming.
    sessionMessages.set("ses_chat", [
      ...(sessionMessages.get("ses_chat") ?? []),
      {
        id: `msg_assistant_${++sessionMessageSeq}`,
        type: "assistant",
        error: { type: "provider.free-limit", message: "free limit" },
        time: { created: Date.now() },
      },
    ])
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 2, "repeat prompt")
    await sleep(20)

    expect(syntheticCalls).toEqual([
      { sessionID: "ses_chat", text: "continue" },
      { sessionID: "ses_chat", text: "continue" },
    ])
    expect(syntheticMetadata).toEqual([{ autoResume: true }, { autoResume: true }])
    expect(revertCommitCalls).toEqual(["ses_chat"])
    expect(dbRuns).toHaveLength(4)
  })

  test("a queued trigger at or before the session's last continue prompt is skipped", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    sessions.set("ses_chat", {})
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    promptHook = (sessionID) => (sessionID === "ses_chat" ? gate : undefined)

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 1, "first prompt blocked")
    // A distinct response from the same failed turn arrives before the
    // continue prompt is accepted; it must not trigger a second wave/prompt.
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await sleep(20)
    release()
    await sleep(60)

    expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    expect(dbRuns).toHaveLength(2)
  })

  test("stale queued triggers are filtered without dropping a newer session from the same batch", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    sessions.set("ses_a", {})
    sessions.set("ses_b", {})
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    promptHook = (sessionID) => (sessionID === "ses_a" ? gate : undefined)

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_a")
    await waitFor(() => syntheticCalls.length === 1, "first prompt blocked")
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_a")
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_b")
    await sleep(20)
    release()
    await waitFor(() => syntheticCalls.length >= 2, "fresh session prompt")
    await sleep(40)

    expect(syntheticCalls).toEqual([
      { sessionID: "ses_a", text: "continue" },
      { sessionID: "ses_b", text: "continue" },
    ])
    expect(dbRuns).toHaveLength(4)
  })

  test("skips a continue that is already in flight in another plugin instance", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    sessions.set("ses_chat", {})
    const key = Symbol.for("larpcode.autoRotate.resumeState")
    const host = globalThis as Record<symbol, { inFlight: Set<string> } | undefined>
    const previous = host[key]
    host[key] = { inFlight: new Set(["ses_chat"]) }
    try {
      await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
      await sleep(60)
      expect(syntheticCalls).toHaveLength(0)
      expect(dbRuns).toHaveLength(2)

      host[key]!.inFlight.delete("ses_chat")
      await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
      await waitFor(() => syntheticCalls.length === 1, "prompt after in-flight guard cleared")
      expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
    } finally {
      if (previous === undefined) delete host[key]
      else host[key] = previous
    }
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
      await waitFor(() => syntheticCalls.length === 1, "wave A prompt (blocked)")
      // Wave A is still in flight waiting on its prompt; this trigger must
      // queue on the pending map rather than start a second concurrent wave.
      await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_b")
      await sleep(20)
      expect(dbRuns).toHaveLength(2)
      expect(syntheticCalls.map((call) => call.sessionID)).toEqual(["ses_a"])

      releaseA()
      await waitFor(() => syntheticCalls.length >= 2, "wave B prompt")
      await sleep(40)

      expect(syntheticCalls.map((call) => call.sessionID)).toEqual(["ses_a", "ses_b"])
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
    expect(syntheticCalls).toHaveLength(0)

    releaseFirst()
    await waitFor(() => syntheticCalls.length === 2, "both queued prompts")
    await sleep(60)

    expect(syntheticCalls).toEqual([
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
    await waitFor(() => syntheticCalls.length === 1, "prompt after tunnel settled")
    await sleep(20)

    expect(rotateWarpCalls).toBe(1)
    expect(dbRuns).toHaveLength(2)
    expect(syntheticCalls).toEqual([{ sessionID: "ses_chat", text: "continue" }])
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
    expect(syntheticCalls).toHaveLength(0)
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
    await waitFor(() => syntheticCalls.length === 1, "wave A")
    await sleep(20)
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_b")
    await waitFor(() => syntheticCalls.length === 2, "wave B")
    await sleep(20)

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_c")
    await sleep(60)

    expect(syntheticCalls.map((call) => call.sessionID)).toEqual(["ses_a", "ses_b"])
    expect(dbRuns).toHaveLength(4)
  })
})

describe("autoReset same-IP barren compaction", () => {
  const completedCompaction = (id: string) => ({
    id,
    type: "compaction",
    status: "completed",
    reason: "manual",
    summary: "compacted",
    time: { created: Date.now() },
  })
  const useRotatingIps = () => {
    let next = 9
    rotateWarpOverride = async (options: any) => {
      const ip = `203.0.113.${next++}`
      return {
        status: "rotated",
        ip_before: options?.ipBefore ?? null,
        ip_after: ip,
        steps: ["register fresh wgcf identity"],
        tunnel: { ...rotatedTunnel, exitIp: ip },
      }
    }
  }

  test("threshold=2 compacts once on the same exit IP, then rotates", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    seedSessionContext("ses_chat")
    plugin._resetAutoRotateForTests({ timing: { ...FAST_RESET, autoRotateMaxAttempts: 1 } })
    await registerPlugin()
    const order: string[] = []
    compactHook = (_sessionID, id) => {
      order.push("compact")
      const list = sessionMessages.get("ses_chat") ?? []
      list.push(completedCompaction(id))
      sessionMessages.set("ses_chat", list)
    }
    rotateWarpOverride = async (options: any) => {
      order.push("rotate")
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
        ip_after: "203.0.113.9",
        steps: ["register fresh wgcf identity"],
        tunnel: { ...rotatedTunnel, exitIp: "203.0.113.9" },
      }
    }

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => rotateWarpCalls === 1, "failed same-IP rotation")
    await sleep(40)

    expect(compactCalls).toHaveLength(0)
    expect(syntheticCalls).toHaveLength(0)

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 1, "prompt after compaction and rotation")
    await sleep(20)

    expect(compactCalls).toHaveLength(1)
    expect(compactCalls[0]?.sessionID).toBe("ses_chat")
    expect(order).toEqual(["rotate", "compact", "rotate"])
    expect(rotateWarpCalls).toBe(2)
    expect(sessionMessages.get("ses_chat")?.filter((message) => message.type === "compaction")).toHaveLength(1)
    expect(switchModelCalls).toBe(0)
    expect(switchAgentCalls).toBe(0)
  })

  test("compaction cooldown prevents a second compaction", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    seedSessionContext("ses_chat")
    plugin._resetAutoRotateForTests({ timing: { ...FAST_RESET, autoCompactBarrenThreshold: 1 } })
    await registerPlugin()
    useRotatingIps()

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 1, "first prompt")
    await sleep(20)
    expect(compactCalls).toHaveLength(1)

    appendAssistantContext("ses_chat")
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 2, "second prompt")
    await sleep(20)

    expect(rotateWarpCalls).toBe(2)
    expect(compactCalls).toHaveLength(1)
  })

  test("compacts only the primary root and leaves peer sessions untouched", async () => {
    warpReady()
    sessions.set("ses_root", {})
    sessions.set("ses_child", { parentID: "ses_root" })
    sessions.set("ses_peer", {})
    seedSessionContext("ses_root")
    seedSessionContext("ses_child")
    seedSessionContext("ses_peer")
    activeSessions = new Set(["ses_peer"])
    plugin._resetAutoRotateForTests({ timing: { ...FAST_RESET, autoCompactBarrenThreshold: 1 } })
    await registerPlugin()

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_child")
    await waitFor(() => syntheticCalls.length === 2, "root and peer prompts")
    await sleep(20)

    expect(compactCalls).toHaveLength(1)
    expect(compactCalls[0]?.sessionID).toBe("ses_root")
    expect(sessionMessages.get("ses_root")?.some((message) => message.type === "compaction")).toBe(true)
    expect(sessionMessages.get("ses_child")?.some((message) => message.type === "compaction")).toBe(false)
    expect(sessionMessages.get("ses_peer")?.some((message) => message.type === "compaction")).toBe(false)
  })

  test("reverts a free-limit failed compaction row and clears cooldown for the next hit", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    seedSessionContext("ses_chat")
    plugin._resetAutoRotateForTests({ timing: { ...FAST_RESET, autoCompactBarrenThreshold: 1 } })
    await registerPlugin()
    useRotatingIps()
    let failLimit = true
    compactHook = (_sessionID, id) => {
      const list = sessionMessages.get("ses_chat") ?? []
      if (failLimit) {
        list.push({
          id,
          type: "compaction",
          status: "failed",
          reason: "manual",
          error: { type: "provider.free-limit", message: "free usage limit reached" },
          time: { created: Date.now() },
        })
      } else {
        list.push(completedCompaction(id))
      }
      sessionMessages.set("ses_chat", list)
    }

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 1, "prompt after failed-limit compaction")
    await sleep(20)

    expect(compactCalls).toHaveLength(1)
    expect(revertStageCalls).toEqual([
      { sessionID: "ses_chat", messageID: compactCalls[0]!.id, files: false },
    ])
    expect(revertCommitCalls).toEqual(["ses_chat"])
    const rows = sessionMessages.get("ses_chat") ?? []
    expect(rows.some((message) => message.type === "compaction")).toBe(false)
    expect(rows.some((message) => message.type === "user")).toBe(true)
    expect(rows.some((message) => message.type === "assistant")).toBe(true)
    expect(rotateWarpCalls).toBe(1)
    expect(switchModelCalls).toBe(0)
    expect(switchAgentCalls).toBe(0)

    failLimit = false
    appendAssistantContext("ses_chat")
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 2, "second prompt")
    await sleep(20)

    expect(compactCalls).toHaveLength(2)
    expect(revertCommitCalls).toEqual(["ses_chat"])
    expect(
      sessionMessages.get("ses_chat")?.filter((message) => message.type === "compaction"),
    ).toHaveLength(1)
  })

  test("a transient compaction request failure clears the cooldown", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    seedSessionContext("ses_chat")
    plugin._resetAutoRotateForTests({ timing: { ...FAST_RESET, autoCompactBarrenThreshold: 1 } })
    await registerPlugin()
    useRotatingIps()
    let failRequest = true
    compactHook = (sessionID, id) => {
      if (failRequest) {
        failRequest = false
        throw new Error("transient compact request failure")
      }
      const list = sessionMessages.get(sessionID) ?? []
      list.push(completedCompaction(id))
      sessionMessages.set(sessionID, list)
    }

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 1, "prompt after request failure")
    await sleep(20)
    expect(compactCalls).toHaveLength(1)
    expect(revertCommitCalls).toHaveLength(0)

    appendAssistantContext("ses_chat")
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 2, "second prompt")
    await sleep(20)

    expect(compactCalls).toHaveLength(2)
  })

  test("a non-limit failed compaction row is reverted and keeps the cooldown", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    seedSessionContext("ses_chat")
    plugin._resetAutoRotateForTests({ timing: { ...FAST_RESET, autoCompactBarrenThreshold: 1 } })
    await registerPlugin()
    useRotatingIps()
    compactHook = (_sessionID, id) => {
      const list = sessionMessages.get("ses_chat") ?? []
      list.push({
        id,
        type: "compaction",
        status: "failed",
        reason: "manual",
        error: { type: "provider.error", message: "transient upstream error" },
        time: { created: Date.now() },
      })
      sessionMessages.set("ses_chat", list)
    }

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 1, "prompt after failed compaction")
    await sleep(20)
    expect(compactCalls).toHaveLength(1)
    expect(revertCommitCalls).toEqual(["ses_chat"])
    expect(
      sessionMessages.get("ses_chat")?.some((message) => message.type === "compaction"),
    ).toBe(false)

    appendAssistantContext("ses_chat")
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 2, "second prompt")
    await sleep(20)

    expect(compactCalls).toHaveLength(1)
  })

  test("a still-running compaction retains cooldown and is not reverted", async () => {
    warpReady()
    sessions.set("ses_chat", {})
    seedSessionContext("ses_chat")
    plugin._resetAutoRotateForTests({
      timing: { ...FAST_RESET, autoCompactBarrenThreshold: 1, autoCompactWaitMs: 15, autoCompactSettleMs: 5 },
    })
    await registerPlugin()
    useRotatingIps()
    compactHook = (sessionID, id) => {
      const list = sessionMessages.get(sessionID) ?? []
      list.push({
        id,
        type: "compaction",
        status: "running",
        reason: "manual",
        summary: "",
        time: { created: Date.now() },
      })
      sessionMessages.set(sessionID, list)
      activeSessions.add(sessionID)
    }

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 1 && rotateWarpCalls === 1, "prompt after still-running compaction")
    await sleep(20)
    expect(compactCalls).toHaveLength(1)
    expect(revertStageCalls).toHaveLength(0)
    expect(revertClearCalls).toHaveLength(0)
    expect(revertCommitCalls).toHaveLength(0)

    activeSessions.delete("ses_chat")
    sessionMessages.set(
      "ses_chat",
      (sessionMessages.get("ses_chat") ?? []).filter((message) => message.type !== "compaction"),
    )
    appendAssistantContext("ses_chat")
    compactHook = (sessionID, id) => {
      const list = sessionMessages.get(sessionID) ?? []
      list.push(completedCompaction(id))
      sessionMessages.set(sessionID, list)
    }
    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 2, "second prompt")
    await sleep(20)

    expect(rotateWarpCalls).toBe(2)
    expect(compactCalls).toHaveLength(1)
  })

  test("Direct mode never compacts or switches models on a free-pool refusal", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    state.setEgressSnapshot({ mode: "direct", phase: "off" })
    sessions.set("ses_chat", {})
    seedSessionContext("ses_chat")
    plugin._resetAutoRotateForTests({ timing: { ...FAST_RESET, autoCompactBarrenThreshold: 1 } })
    await registerPlugin()

    await runResponse("https://opencode.ai/v1/messages", 429, QUOTA, "ses_chat")
    await waitFor(() => syntheticCalls.length === 1, "Direct prompt")
    await sleep(20)

    expect(compactCalls).toHaveLength(0)
    expect(rotateWarpCalls).toBe(0)
    expect(switchModelCalls).toBe(0)
    expect(switchAgentCalls).toBe(0)
    expect(
      sessionMessages.get("ses_chat")?.some((message) => message.type === "compaction"),
    ).toBe(false)
  })
})
