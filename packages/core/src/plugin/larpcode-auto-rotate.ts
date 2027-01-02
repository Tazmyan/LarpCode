export * as LarpcodeAutoRotatePlugin from "./larpcode-auto-rotate.js"

import { define, type Context as PluginContext } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { LarpcodeEvent } from "@opencode/schema/larpcode-event"
import { Model } from "@opencode/schema/model"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import * as LarpcodeSettings from "@opencode/util/larpcode-settings"
import { decideRoute, routeUsesEgress } from "@opencode/util/larpcode-egress-router"
import {
  isBurnedIp,
  noteIpTokens,
  noteIpUsage,
  noteLimitEvent,
  recoverLimitEvent,
} from "@opencode/util/larpcode-egress-history"
import { canonicalEgressIdentity } from "@opencode/util/larpcode-egress-identity"
import {
  HYBRID_SPENT_MS,
  failoverHybridTunnel,
  getEgressSnapshot,
  larpcodeDataDir,
  markIpOutcome,
  updateEgressSnapshot,
  writeDiag,
  type EgressMode,
  type EgressSnapshot,
  type TunnelKind,
} from "@opencode/util/larpcode-egress-state"
import { TRACE_VERIFY_TIMEOUT_MS, waitForWarpTrace } from "@opencode/util/larpcode-warp"
import { Cause, Effect, Exit, Option, Stream } from "effect"
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import {
  burnCurrentEgressIp,
  burnEgressIp,
  refreshIdentityForLimit,
  rotateEgress,
  type RotationOutcome,
} from "../larpcode-egress-service.js"
import { resetUsageAndRotate } from "../larpcode-usage-reset.js"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { SessionExecution } from "../session/execution.js"
import { clearLocalLimitState } from "../larpcode-limit-state.js"

// LarpCode auto-rotate on opencode.ai free-pool refusal.
//
// On a 429 or 403 from opencode.ai whose body carries `FreeUsageLimitError`,
// this plugin marks the current exit IP as burned and rotates the configured
// egress so the next request leaves on a fresh address: a new WARP
// registration/tunnel, or a new Tor circuit when the user selected Tor.
//
// Other quota errors (BudgetLimitError, GoUsageLimitError, generic usage-limit
// text) are not free-pool refusals and do not rotate: another IP does not
// change an account's budget or Go allowance.
//
// After a rotation, a normal archived OpenCode chat (reused up to 40 messages
// per UTC day, with the same model/agent/tools as the stopped chat) tests the
// new address (opt out with LARPCODE_AUTO_ROTATE_PROBE=0). The verdict comes
// from the stored assistant message:
//   - answer content or output tokens -> the address works;
//   - `provider.free-limit` -> the address is spent (and its back-at time is
//     recorded; two different addresses reporting the same back-at time mean
//     the probe chat itself is limited, so it is dropped and a fresh one made);
//   - any other error or no answer in time -> unknown: stop rotating and let
//     the waiting chat resume directly, like sending "continue" anyway.
// A spent address that resets within 150 seconds is waited for and re-tested
// instead of burning another rotation immediately.
//
// Rotation failures are retried while chats wait, a few times at most;
// rotations are spaced, consecutive spent/transport failures are capped, and a
// long streak pauses for a few minutes before trying again. WARP failures
// pause/back off with their own status; there is no automatic fallback to Tor.
//
// When `autoContinue` is on (the default; legacy alias `resumeAfterRotation`),
// the session retry hook waits for that rotation and asks the runner to retry
// only when the probe answered (or could not tell). Rotation failures
// (including the shared hourly cap) leave the original free-limit error in
// place. Automatic recovery resumes chats with a synthetic message
// (`metadata.autoResume = true`) so no visible "continue" user bubble is added;
// trailing barren/free-limit retry turns are reverted before resuming, and an
// already-pending resume is not queued twice.
//
// It deliberately does not touch project ids, client labels, or User-Agent
// values: opencode.ai's free gateway rejects non-official request shapes with
// a synthetic `FreeUsageLimitError`. Shape-valid session/cache identity
// rotation is handled by the separate `egressIdentity` plugin (on by default).
// A confirmed free-limit response refreshes that identity and the TLS
// fingerprint before retrying, so a same-IP WARP rotation still gets a fresh
// client-visible identity.
//
// Toggles (persisted in larpcode-settings.json, environment wins):
//   autoRotate=false  disable (default ON).
//   egress=warp|tor  choose app-scoped Cloudflare WARP (all LarpCode traffic
//     except loopback/private/LAN hosts, ignoring ambient NO_PROXY) or Tor
//     (only opencode.ai traffic). Default is direct.
//   autoContinue=false  rotate without prompting/retrying refused chats
//     (legacy alias resumeAfterRotation=false).
//   LARPCODE_AUTO_ROTATE=0 / LARPCODE_AUTO_ROTATE_MAX_PER_HOUR=<n>
//     environment overrides. Hitting the hourly cap lets the 429 pass through.

export const PROBE_MODEL = "opencode/deepseek-v4.1-flash-free"
export const PROBE_TITLE = "IP probe"
export const PROBE_PROMPT = "Reply with exactly the word: pong"
export const PROBE_ID_PREFIX = "ses_probe"
export const PROBE_DONE_MS = 5 * 60_000
export const PROBE_MAX_MESSAGES = 40
export const PROBE_SAME_BACK_MS = 5_000
// After the pong probe passes, warm the fresh exit with three large multi-turn
// requests so a cold address unlocks the gateway's large-payload gate before a
// real (often long) chat resumes. LARPCODE_AUTO_ROTATE_WARM_IP=0 opts out.
export const WARM_TURN_CHARS = 120_000
export const WARM_UNITS = ["alpha beta gamma delta ", "one two three four ", "five six seven eight "] as const
export const WARM_TURN_TIMEOUT_MS = 25_000
export const WARM_TURN_POLL_MS = 450
export const SHORT_RESET_WAIT_MS = 150_000
export const SHORT_RESET_MARGIN_MS = 5_000
export const PENDING_MAX_AGE_MS = 30 * 60_000
export const READINESS_WAIT_MS = 15_000
export const READINESS_POLL_MS = 250

export const ROTATION_BUDGET = 15
export const LIMIT_RETRIES = 3
export const LIMIT_RETRY_MS = 180_000
export const ROTATION_SPACING_MS = 3_000
export const LOCKED_RETRY_MS = 2_000
export const MAX_ROTATION_STREAK = 10
export const STREAK_PAUSE_MS = 180_000
export const STREAK_RESET_MS = 180_000
export const RESUME_DELAY_MS = 250
export const AUTO_WAVE_COOLDOWN_MS = 5_000
export const AUTO_WINDOW_MS = 10 * 60_000
export const AUTO_MAX_WAVES_PER_WINDOW = 120
// Keep trying fresh exits across the available routes until one answers
// instead of giving up after a handful of attempts.
export const AUTO_ROTATE_MAX_ATTEMPTS = 15
export const AUTO_ROTATE_RETRY_DELAY_MS = 1_000
export const AUTO_SETTLE_WAIT_MS = 5_000
export const AUTO_SETTLE_POLL_MS = 100
export const AUTO_PARTICIPANT_CAP = 32
export const AUTO_PARENT_MAX_DEPTH = 16
export const AUTO_PROMPT_TEXT = "continue"
export const IP_COOLDOWN_MS = 10 * 60_000
export const TURN_LATCH_MS = 10 * 60_000
export const AUTO_COMPACT_BARREN_THRESHOLD = 2
export const AUTO_COMPACT_COOLDOWN_MS = 5 * 60_000
export const AUTO_COMPACT_WAIT_MS = 90_000
export const AUTO_COMPACT_POLL_MS = 500
export const AUTO_COMPACT_START_DELAY_MS = 1_200
export const AUTO_COMPACT_SETTLE_MS = 5_000
export const AUTO_COMPACT_MIN_TOKENS = 1
export const PEER_RECOVER_OK = 3
export const PEER_CLEAN_WINDOW_MS = 120_000
export const PEER_BARREN_THRESHOLD = 3
export const STOP_QUIET_MS = 15_000
export const TRACE_VERIFY_WAIT_MS = TRACE_VERIFY_TIMEOUT_MS

export type ProbeState = "ok" | "limit" | "retry" | "unknown" | "failed" | "stopped"
export type ProbeMode = "none" | "pool"

export type AutoRotateOutcome = RotationOutcome & {
  readonly probe?: ProbeState
  readonly tries?: number
}

export type RotationDecision =
  | { readonly run: true }
  | { readonly run: false; readonly retryMs?: number; readonly pause?: boolean }

export type ProbeError = {
  readonly type?: unknown
  readonly message?: unknown
}

export type AutoRotateTiming = {
  readonly lockedRetryMs: number
  readonly rotationSpacingMs: number
  readonly minRetryMs: number
  readonly turnWaitChunkMs: number
  readonly maxStreak: number
  readonly streakPauseMs: number
  readonly streakResetMs: number
  readonly retryWaitMs: number
  readonly retryWaitChunkMs: number
  readonly rotationBudget: number
  readonly attemptPauseMs: number
  readonly probePollMs: number
  readonly probeMaxPolls: number
  readonly probeRetryDelayMs: number
  readonly probeSettleMs: number
  readonly probeDeleteRetryMs: number
  readonly probeDeleteAttempts: number
  readonly probeDoneMs: number
  readonly probeMaxMessages: number
  readonly probeSameBackMs: number
  readonly warmTurnTimeoutMs: number
  readonly warmTurnPollMs: number
  readonly readinessWaitMs: number
  readonly readinessPollMs: number
  readonly shortResetWaitMs: number
  readonly shortResetMarginMs: number
  readonly pendingMaxAgeMs: number
  readonly waiterWaitMs: number
  readonly autoWaveCooldownMs: number
  readonly autoWindowMs: number
  readonly autoMaxWavesPerWindow: number
  readonly autoRotateMaxAttempts: number
  readonly autoRotateRetryDelayMs: number
  readonly autoSettleWaitMs: number
  readonly autoSettlePollMs: number
  readonly autoParticipantCap: number
  readonly autoParentMaxDepth: number
  readonly autoCompactBarrenThreshold: number
  readonly autoCompactCooldownMs: number
  readonly autoCompactWaitMs: number
  readonly autoCompactPollMs: number
  readonly autoCompactStartDelayMs: number
  readonly autoCompactSettleMs: number
  readonly autoCompactMinTokens: number
  readonly peerRecoverOk: number
  readonly peerCleanWindowMs: number
  readonly peerBarrenThreshold: number
  readonly stopQuietMs: number
  readonly probeMode: ProbeMode
  readonly ipCooldownMs: number
  readonly turnLatchMs: number
}

const DEFAULT_TIMING: AutoRotateTiming = {
  lockedRetryMs: LOCKED_RETRY_MS,
  rotationSpacingMs: ROTATION_SPACING_MS,
  minRetryMs: 100,
  turnWaitChunkMs: 250,
  maxStreak: MAX_ROTATION_STREAK,
  streakPauseMs: STREAK_PAUSE_MS,
  streakResetMs: STREAK_RESET_MS,
  retryWaitMs: LIMIT_RETRY_MS,
  retryWaitChunkMs: 500,
  rotationBudget: ROTATION_BUDGET,
  attemptPauseMs: 1_000,
  probePollMs: 500,
  probeMaxPolls: 90,
  probeRetryDelayMs: 700,
  probeSettleMs: 800,
  probeDeleteRetryMs: 300,
  probeDeleteAttempts: 3,
  probeDoneMs: PROBE_DONE_MS,
  probeMaxMessages: PROBE_MAX_MESSAGES,
  probeSameBackMs: PROBE_SAME_BACK_MS,
  warmTurnTimeoutMs: WARM_TURN_TIMEOUT_MS,
  warmTurnPollMs: WARM_TURN_POLL_MS,
  readinessWaitMs: READINESS_WAIT_MS,
  readinessPollMs: READINESS_POLL_MS,
  shortResetWaitMs: SHORT_RESET_WAIT_MS,
  shortResetMarginMs: SHORT_RESET_MARGIN_MS,
  pendingMaxAgeMs: PENDING_MAX_AGE_MS,
  waiterWaitMs: LIMIT_RETRY_MS,
  autoWaveCooldownMs: AUTO_WAVE_COOLDOWN_MS,
  autoWindowMs: AUTO_WINDOW_MS,
  autoMaxWavesPerWindow: AUTO_MAX_WAVES_PER_WINDOW,
  autoRotateMaxAttempts: AUTO_ROTATE_MAX_ATTEMPTS,
  autoRotateRetryDelayMs: AUTO_ROTATE_RETRY_DELAY_MS,
  autoSettleWaitMs: AUTO_SETTLE_WAIT_MS,
  autoSettlePollMs: AUTO_SETTLE_POLL_MS,
  autoParticipantCap: AUTO_PARTICIPANT_CAP,
  autoParentMaxDepth: AUTO_PARENT_MAX_DEPTH,
  autoCompactBarrenThreshold: AUTO_COMPACT_BARREN_THRESHOLD,
  autoCompactCooldownMs: AUTO_COMPACT_COOLDOWN_MS,
  autoCompactWaitMs: AUTO_COMPACT_WAIT_MS,
  autoCompactPollMs: AUTO_COMPACT_POLL_MS,
  autoCompactStartDelayMs: AUTO_COMPACT_START_DELAY_MS,
  autoCompactSettleMs: AUTO_COMPACT_SETTLE_MS,
  autoCompactMinTokens: AUTO_COMPACT_MIN_TOKENS,
  peerRecoverOk: PEER_RECOVER_OK,
  peerCleanWindowMs: PEER_CLEAN_WINDOW_MS,
  peerBarrenThreshold: PEER_BARREN_THRESHOLD,
  stopQuietMs: STOP_QUIET_MS,
  probeMode: "pool",
  ipCooldownMs: IP_COOLDOWN_MS,
  turnLatchMs: TURN_LATCH_MS,
}

// Verify every rotated address with a real probe request before treating
// recovery as successful; otherwise a fresh-looking exit that still answers
// "limit" immediately bounces the resumed chat back into the refusal loop.
// LARPCODE_AUTO_ROTATE_PROBE=0 (or false/no/off/none) restores the cheap
// readiness-only check.
function defaultProbeMode(): ProbeMode {
  const value = process.env.LARPCODE_AUTO_ROTATE_PROBE?.trim().toLowerCase()
  if (value === "0" || value === "false" || value === "no" || value === "off" || value === "none") return "none"
  return "pool"
}

function defaultAutoCompactMinTokens(): number {
  const raw = process.env.LARPCODE_AUTO_COMPACT_TOKENS?.trim()
  if (!raw) return AUTO_COMPACT_MIN_TOKENS
  if (raw === "0") return 0
  const parsed = Number(raw)
  if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed)
  // Non-numeric values mean "compact regardless of token count".
  return AUTO_COMPACT_MIN_TOKENS
}

let timing: AutoRotateTiming = {
  ...DEFAULT_TIMING,
  autoCompactMinTokens: defaultAutoCompactMinTokens(),
  probeMode: defaultProbeMode(),
}

type ProbeContext = Pick<PluginContext, "session">

type Waiter = {
  readonly sessionID: string
  readonly mode: Exclude<EgressMode, "direct">
  readonly createdAt: number
  readonly promise: Promise<AutoRotateOutcome | undefined>
  resolve: (outcome: AutoRotateOutcome | undefined) => void
  settled: boolean
}

type ReadyOutcome = {
  readonly outcome: AutoRotateOutcome
  readonly mode: Exclude<EgressMode, "direct">
  readonly at: number
}

type RoundResult = {
  readonly ok: boolean
  readonly outcome?: AutoRotateOutcome
  readonly probe?: ProbeState
  readonly tries: number
  readonly rateLimited?: boolean
  readonly paused?: boolean
  readonly pauseMs?: number
  readonly stopped?: boolean
}

type EffectResult<A> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: unknown }

type TurnLatchEntry = {
  readonly model?: string
  readonly at: number
  rotated: boolean
}

type TraceCheck = {
  readonly ok: boolean
  readonly ip?: string
  readonly warpOn?: boolean
  readonly error?: string
}

const state = {
  generation: 0,
  last: 0,
  streak: 0,
  retries: 0,
  rotationRequested: false,
  roundActive: false,
  retryWaiting: false,
  cooldownUntil: 0,
  cooldownMode: undefined as string | undefined,
  controller: undefined as Promise<void> | undefined,
  pending: new Map<string, Waiter>(),
  ready: new Map<string, ReadyOutcome>(),
  probing: new Set<string>(),
  probeDone: new Map<string, number>(),
  probeModel: undefined as Model.Ref | undefined,
  turnLatch: new Map<string, TurnLatchEntry>(),
  ipCooldown: new Map<string, number>(),
  roundSessions: new Set<string>(),
}

type ProbeLastSpent = {
  readonly ip?: string
  readonly back_at?: number
}

type ProbeStore = {
  sid?: string
  model?: string
  day?: string
  count: number
  drop?: boolean
  last_spent?: ProbeLastSpent
  recent: string[]
}

type ProbeResult = {
  readonly state: ProbeState
  readonly backAt?: number
  readonly note?: string
  readonly sessionID?: string
}

let probeStore: ProbeStore | undefined

const sleepers = new Set<() => void>()
let rotateOverride: (() => Promise<RotationOutcome>) | undefined
let traceOverride: ((proxyHttpUrl: string) => Promise<TraceCheck>) | undefined
let controllerFailure: string | undefined
let limitsClearedPublisher: ((source: string) => Promise<void>) | undefined

/**
 * Remove cached free-limit markers after a recovery and notify live clients so
 * a persisted banner does not stay locked until its old reset time.
 */
async function clearLimitState(source: string): Promise<void> {
  try {
    const cleared = await clearLocalLimitState()
    diag(
      `limits-cleared source=${source} json=${cleared.json_keys} kv=${cleared.kv_keys} ` +
        `drafts=${cleared.draft_keys} files=${cleared.files}`,
    )
    if (limitsClearedPublisher) {
      try {
        await limitsClearedPublisher(source)
      } catch (error) {
        diag(`limits-cleared-event-failed source=${source} error=${sanitizeDiagValue(errorText(error))}`)
      }
    }
  } catch (error) {
    diag(`limits-clear-failed source=${source} error=${sanitizeDiagValue(errorText(error))}`)
  }
}

type AutoResetServices = {
  readonly db: Database.Interface["db"]
  readonly execution: SessionExecution.Interface
}

type AutoResetTrigger = {
  /** Unique per delivered free-limit response event. Replays keep the same id. */
  readonly id: string
  readonly sessionID: string
  readonly url: string
  readonly at: number
}

type AutoResetRotationResult = {
  readonly egress?: RotationOutcome
  readonly probe?: ProbeState
  readonly rounds: number
  readonly recovered: boolean
  readonly stopped?: boolean
  readonly retryAfterMs?: number
  readonly step?: string
  readonly error?: string
}

type AutoResetPlan =
  | { readonly kind: "counters" }
  | { readonly kind: "rotate"; readonly mode: RotationMode }
  | { readonly kind: "wait" }

// Kept separate from the legacy waiter/controller state so
// resetAutoRotateState() (called by the reset helper during a wave) never
// clears the wave's own guards or generation.
const autoState = {
  generation: 0,
  running: false,
  eventSeq: 0,
  // Ordered queue: a genuinely new limit that lands during recovery stays
  // here until the active wave finishes instead of overwriting or being lost.
  queue: [] as AutoResetTrigger[],
  // Delivery identity: repeated hook calls for the same response/event object
  // (or explicit event id) are duplicates and never create a second cycle.
  seenEvents: new WeakSet<object>(),
  seenResponses: new WeakSet<object>(),
  seenEventKeys: new Set<string>(),
  lastPromptAt: new Map<string, number>(),
  // Primary/root sessions of a recovery wave. Peer/subagent limit events map
  // to the root and must not start another rotation or prompt wave while it is
  // still recovering.
  recoveringRoots: new Map<string, number>(),
  // Same-IP barren limit hits keyed by root session. A new exit identity starts
  // a fresh streak instead of carrying old-IP hits forward.
  barrenStreaks: new Map<string, { readonly exitIp: string; readonly count: number; readonly at: number }>(),
  // Last verified exit identity on which an auto-resume prompt was accepted.
  lastResumedIps: new Map<string, { readonly ip: string; readonly at: number }>(),
  // Per-root compaction attempt timestamps (5-minute cooldown) and the one-shot
  // retry marker set when compaction itself hit a free/shared-pool limit.
  compactAttempts: new Map<string, number>(),
  compactOnNextIp: new Set<string>(),
  // Clean provider responses per exit identity. A burst of clean responses from
  // sessions other than the one that hit the limit proves the current address
  // still has capacity, so the limit can be retried without rotating/burning it.
  peerClean: new Map<string, Array<{ readonly sessionID: string; readonly at: number }>>(),
  // Same-IP peer resumes per root; after enough barren resumes we escalate to
  // the normal rotation/compaction path instead of looping on a spent address.
  peerResumes: new Map<string, { readonly ip: string; readonly count: number; readonly at: number }>(),
  // Explicit user Stop/Cancel quiet window: late failure events for that chat
  // must not immediately restart auto-recovery.
  stopQuiet: new Map<string, number>(),
  waveCooldownUntil: 0,
  waveWindow: [] as number[],
}

type SharedAutoResumeState = {
  readonly inFlight: Set<string>
}

const SHARED_AUTO_RESUME_KEY = Symbol.for("larpcode.autoRotate.resumeState")

// Last cumulative token total seen per session from `session.usage.updated`, so
// only the increase is attributed to the current exit.
const sessionUsageTotals = new Map<string, number>()

function recordEgressOutcome(
  ip: string | undefined | null,
  outcome: "success" | "limit",
  sessionID?: string,
): void {
  if (!ip) return
  try {
    noteIpUsage(ip, { outcome })
  } catch {
    /* usage persistence is best effort */
  }
  try {
    markIpOutcome(ip, outcome)
  } catch {
    /* live usage view is best effort */
  }
  if (sessionID) {
    try {
      if (outcome === "limit") noteLimitEvent(sessionID, { ip })
      else recoverLimitEvent(sessionID)
    } catch {
      /* limit timeline persistence is best effort */
    }
  }
}

function noteSessionUsageTokens(sessionID: string, total: number): void {
  if (!sessionID || !Number.isFinite(total) || total < 0) return
  const previous = sessionUsageTotals.get(sessionID)
  sessionUsageTotals.delete(sessionID)
  sessionUsageTotals.set(sessionID, total)
  while (sessionUsageTotals.size > 500) {
    const oldest = sessionUsageTotals.keys().next().value
    if (oldest === undefined) break
    sessionUsageTotals.delete(oldest)
  }
  if (previous === undefined || total <= previous) return
  const snapshot = getEgressSnapshot()
  if (snapshot.mode === "direct" || !snapshot.exitIp) return
  try {
    noteIpTokens(snapshot.exitIp, total - previous)
  } catch {
    /* usage persistence is best effort */
  }
}

function sharedAutoResumeState(): SharedAutoResumeState {
  const global = globalThis as Record<symbol, SharedAutoResumeState | undefined>
  if (!global[SHARED_AUTO_RESUME_KEY]) {
    global[SHARED_AUTO_RESUME_KEY] = { inFlight: new Set<string>() }
  }
  return global[SHARED_AUTO_RESUME_KEY]!
}

function isStaleAutoResetTrigger(trigger: AutoResetTrigger): boolean {
  const lastPromptAt = autoState.lastPromptAt.get(trigger.sessionID) ?? 0
  return trigger.at <= lastPromptAt
}

function clearAutoResetState(): void {
  autoState.generation += 1
  autoState.running = false
  autoState.eventSeq = 0
  autoState.queue.length = 0
  autoState.seenEvents = new WeakSet<object>()
  autoState.seenResponses = new WeakSet<object>()
  autoState.seenEventKeys.clear()
  autoState.lastPromptAt.clear()
  autoState.recoveringRoots.clear()
  autoState.barrenStreaks.clear()
  autoState.lastResumedIps.clear()
  autoState.compactAttempts.clear()
  autoState.compactOnNextIp.clear()
  autoState.peerClean.clear()
  autoState.peerResumes.clear()
  autoState.stopQuiet.clear()
  autoState.waveCooldownUntil = 0
  autoState.waveWindow.length = 0
  sessionUsageTotals.clear()
}

function recordPeerClean(sessionID: string): void {
  if (!sessionID || isProbeSessionID(sessionID)) return
  const identity = canonicalEgressIdentity(getEgressSnapshot().exitIp) || ""
  if (!identity) return
  const now = Date.now()
  const cutoff = now - Math.max(0, timing.peerCleanWindowMs)
  const list = (autoState.peerClean.get(identity) ?? []).filter((entry) => entry.at >= cutoff)
  list.push({ sessionID, at: now })
  autoState.peerClean.set(identity, list.slice(-64))
  // A clean response from a root that previously needed a same-IP peer resume
  // proves the address recovered; reset that root's barren counter.
  const prior = autoState.peerResumes.get(sessionID)
  if (prior?.ip === identity) autoState.peerResumes.delete(sessionID)
}

function peerRecoveryReady(roots: ReadonlyArray<string>, exitIp: string): boolean {
  const identity = canonicalEgressIdentity(exitIp) || ""
  if (!identity) return false
  const now = Date.now()
  const cutoff = now - Math.max(0, timing.peerCleanWindowMs)
  let peers = 0
  for (const entry of autoState.peerClean.get(identity) ?? []) {
    if (entry.at < cutoff) continue
    if (roots.includes(entry.sessionID)) continue
    peers += 1
  }
  if (peers < Math.max(1, Math.floor(timing.peerRecoverOk))) return false
  const threshold = Math.max(1, Math.floor(timing.peerBarrenThreshold))
  for (const root of roots) {
    const prior = autoState.peerResumes.get(root)
    const count = prior && prior.ip === identity ? prior.count : 0
    if (count >= threshold) return false
  }
  return true
}

function notePeerResume(roots: ReadonlyArray<string>, exitIp: string): void {
  const identity = canonicalEgressIdentity(exitIp) || ""
  if (!identity) return
  const now = Date.now()
  for (const root of roots) {
    const prior = autoState.peerResumes.get(root)
    const count = prior && prior.ip === identity ? prior.count + 1 : 1
    autoState.peerResumes.set(root, { ip: identity, count, at: now })
  }
}

function stopQuietActive(sessionID: string, now = Date.now()): boolean {
  const until = autoState.stopQuiet.get(sessionID)
  if (until === undefined) return false
  if (until <= now) {
    autoState.stopQuiet.delete(sessionID)
    return false
  }
  return true
}

function noteUserStop(sessionID: string): void {
  if (!sessionID) return
  const now = Date.now()
  const quietMs = Math.max(0, timing.stopQuietMs)
  if (quietMs <= 0) return
  autoState.stopQuiet.set(sessionID, now + quietMs)
  autoState.queue = autoState.queue.filter((trigger) => trigger.sessionID !== sessionID)
  autoState.lastPromptAt.delete(sessionID)
  autoState.recoveringRoots.delete(sessionID)
  autoState.barrenStreaks.delete(sessionID)
  autoState.compactOnNextIp.delete(sessionID)
  abandonWaiter(sessionID)
  diag(`stop-quiet session=${sessionID} quiet_ms=${quietMs}`)
}

function plainSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    ;(timer as unknown as { unref?: () => void }).unref?.()
  })
}

function diag(line: string): void {
  writeDiag(`[auto-rotate] ${line}`)
}

function cancellableSleep(ms: number): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(false)
  return new Promise((resolve) => {
    let finished = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (cancelled: boolean) => {
      if (finished) return
      finished = true
      if (timer !== undefined) clearTimeout(timer)
      sleepers.delete(cancel)
      resolve(cancelled)
    }
    const cancel = () => finish(true)
    timer = setTimeout(() => finish(false), ms)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    sleepers.add(cancel)
  })
}

async function runSessionEffect<A>(effect: () => Effect.Effect<A, unknown>): Promise<EffectResult<A>> {
  try {
    const exit = await Effect.runPromiseExit(effect())
    if (Exit.isSuccess(exit)) return { ok: true, value: exit.value }
    return { ok: false, error: Cause.squash(exit.cause) }
  } catch (error) {
    return { ok: false, error }
  }
}

function probeStatePath(): string {
  return join(larpcodeDataDir(), "ip-probe.json")
}

function sanitizeProbeStore(raw: unknown): ProbeStore {
  if (!raw || typeof raw !== "object") return { count: 0, recent: [] }
  const value = raw as Record<string, unknown>
  const recent = Array.isArray(value.recent)
    ? value.recent.filter((item): item is string => typeof item === "string" && item !== "").slice(0, 5)
    : []
  const last = value.last_spent
  const lastIp =
    last && typeof last === "object" && typeof (last as Record<string, unknown>).ip === "string"
      ? ((last as Record<string, unknown>).ip as string)
      : undefined
  const lastSpent =
    last && typeof last === "object"
      ? {
          ...(lastIp !== undefined ? { ip: canonicalEgressIdentity(lastIp) || lastIp } : {}),
          ...(typeof (last as Record<string, unknown>).back_at === "number" &&
          Number.isFinite((last as Record<string, unknown>).back_at as number)
            ? { back_at: (last as Record<string, unknown>).back_at as number }
            : {}),
        }
      : undefined
  const count = typeof value.count === "number" && Number.isFinite(value.count) ? Math.max(0, Math.floor(value.count)) : 0
  return {
    ...(typeof value.sid === "string" && value.sid ? { sid: value.sid } : {}),
    ...(typeof value.model === "string" ? { model: value.model } : {}),
    ...(typeof value.day === "string" ? { day: value.day } : {}),
    count,
    ...(value.drop === true ? { drop: true } : {}),
    ...(lastSpent && Object.keys(lastSpent).length > 0 ? { last_spent: lastSpent } : {}),
    recent,
  }
}

function loadProbeStore(): ProbeStore {
  if (probeStore) return probeStore
  try {
    probeStore = sanitizeProbeStore(JSON.parse(readFileSync(probeStatePath(), "utf8")))
  } catch {
    probeStore = { count: 0, recent: [] }
  }
  return probeStore
}

function saveProbeStore(store: ProbeStore): void {
  probeStore = store
  try {
    const file = probeStatePath()
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
    writeFileSync(temp, JSON.stringify(store, null, 2), { encoding: "utf8", mode: 0o600 })
    renameSync(temp, file)
  } catch {
    /* probe persistence is best effort */
  }
}

function resetProbeStore(): void {
  probeStore = undefined
  try {
    rmSync(probeStatePath(), { force: true })
  } catch {
    /* ignore */
  }
}

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10)
}

function modelKey(model: Model.Ref): string {
  return `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`
}

function isProbeSessionID(sessionID: string): boolean {
  if (!sessionID) return false
  if (sessionID.startsWith(PROBE_ID_PREFIX)) return true
  if (state.probing.has(sessionID)) return true
  const store = loadProbeStore()
  if (store.sid === sessionID) return true
  if (store.recent.includes(sessionID)) return true
  const done = state.probeDone.get(sessionID)
  if (done === undefined) return false
  if (Date.now() - done < timing.probeDoneMs) return true
  state.probeDone.delete(sessionID)
  return false
}

function pruneProbeDone(current: number): void {
  for (const [id, at] of state.probeDone) {
    if (current - at >= timing.probeDoneMs) state.probeDone.delete(id)
  }
}

function pruneTurnLatch(current: number): void {
  for (const [id, entry] of state.turnLatch) {
    if (current - entry.at >= timing.turnLatchMs) state.turnLatch.delete(id)
  }
}

function pruneIpCooldown(current: number): void {
  for (const [key, until] of state.ipCooldown) {
    if (until <= current) state.ipCooldown.delete(key)
  }
}

function ipCooldownKey(sessionID: string, identity: string): string {
  return `${sessionID}\u0000${identity}`
}

function noteIpCooldown(sessionID: string, identity: string | undefined, current = Date.now()): void {
  if (!sessionID || !identity || timing.ipCooldownMs <= 0) return
  const key = ipCooldownKey(sessionID, identity)
  const until = current + timing.ipCooldownMs
  if ((state.ipCooldown.get(key) ?? 0) < until) state.ipCooldown.set(key, until)
}

function ipInCooldown(sessionID: string, identity: string | undefined, current = Date.now()): boolean {
  if (!sessionID || !identity || timing.ipCooldownMs <= 0) return false
  const key = ipCooldownKey(sessionID, identity)
  const until = state.ipCooldown.get(key)
  if (until === undefined) return false
  if (until <= current) {
    state.ipCooldown.delete(key)
    return false
  }
  return true
}

/** Whether a refusal type names opencode.ai's shared free pool (new or legacy wire name). */
export function isFreePoolLimit(type: string | undefined): boolean {
  return type === "provider.free-limit" || type === "provider.shared-pool-limit"
}

/** Whether a refused provider request should be retried once rotation proves a new address. */
export function resumeDecision(
  errorType: string,
  outcome: Pick<RotationOutcome, "status"> & { readonly probe?: ProbeState },
  settings: { readonly resumeAfterRotation: boolean; readonly egress: string },
): { retry: true; delay: number } | undefined {
  if (!isFreePoolLimit(errorType)) return undefined
  if (!settings.resumeAfterRotation) return undefined
  if (settings.egress === "direct") return undefined
  if (outcome.status === "failed") return undefined
  if (outcome.probe !== "ok" && outcome.probe !== "unknown") return undefined
  return { retry: true, delay: RESUME_DELAY_MS }
}

export type RotationMode = Exclude<EgressMode, "direct">

/**
 * Only rotate when the persisted selection and the live snapshot agree on a
 * usable tunnel. A Direct request (including one that routes Direct inside
 * WARP/Tor mode because of a loopback/private host or a host outside Tor) must
 * never start or rotate a tunnel. `allowRotating` lets a request piggyback on
 * the round that is already in flight.
 */
export function rotationMode(
  settings: Pick<LarpcodeSettings.Resolved, "autoRotate" | "egress">,
  snapshot: Pick<EgressSnapshot, "mode" | "phase">,
  options: { readonly allowRotating?: boolean } = {},
): RotationMode | undefined {
  if (!settings.autoRotate) return undefined
  if (settings.egress === "direct") return undefined
  if (snapshot.mode !== settings.egress) return undefined
  if (snapshot.phase === "ready" || snapshot.phase === "active") return settings.egress
  if (options.allowRotating === true && snapshot.phase === "rotating") return settings.egress
  return undefined
}

/** Rotation turn decision: one rotation at a time, spaced, and paused after a long streak. */
export function decideRotation(
  current: {
    readonly now: number
    readonly last: number
    readonly streak: number
    readonly locked: boolean
    readonly pending: boolean
  },
  options: {
    readonly lockedRetryMs?: number
    readonly spacingMs?: number
    readonly maxStreak?: number
    readonly pauseMs?: number
  } = {},
): RotationDecision {
  const lockedRetryMs = options.lockedRetryMs ?? LOCKED_RETRY_MS
  const spacingMs = options.spacingMs ?? ROTATION_SPACING_MS
  const maxStreak = options.maxStreak ?? MAX_ROTATION_STREAK
  const pauseMs = options.pauseMs ?? STREAK_PAUSE_MS
  if (current.locked) {
    return { run: false, ...(current.pending ? { retryMs: lockedRetryMs } : {}) }
  }
  const since = current.now - current.last
  if (since < spacingMs) {
    return { run: false, ...(current.pending ? { retryMs: spacingMs - since } : {}) }
  }
  if (current.streak >= maxStreak) {
    return { run: false, pause: true, ...(current.pending ? { retryMs: pauseMs } : {}) }
  }
  return { run: true }
}

/** Retry a failed rotation only while chats wait, unless it was superseded or stopped, and only a few times. */
export function shouldRetryRotation(
  result: { readonly superseded?: boolean; readonly stopped?: boolean } | undefined | null,
  waiting: boolean,
  retries: number,
): boolean {
  return waiting && result?.superseded !== true && result?.stopped !== true && retries < LIMIT_RETRIES
}

/** "limit" answers in a row before a route is spent: Auto moves on after two, a hand-picked route tries longer. */
export function limitStreakMax(autoRoute: boolean): number {
  return autoRoute ? 2 : 5
}

export function routeIsSpent(fails: number, limitStreak: number, autoRoute: boolean): boolean {
  return autoRoute && (fails >= 2 || limitStreak >= limitStreakMax(autoRoute))
}

export function classifyProbeError(error: ProbeError): "limit" | "retry" | "failed" {
  const type = typeof error?.type === "string" ? error.type : ""
  const message = typeof error?.message === "string" ? error.message.toLowerCase() : ""
  if (
    isFreePoolLimit(type) ||
    message.includes("free usage limit") ||
    message.includes("rate limit") ||
    message.includes("too many requests")
  )
    return "limit"
  if (
    type.includes("transport") ||
    message.includes("econnreset") ||
    message.includes("econnrefused") ||
    message.includes("network error")
  )
    return "retry"
  return "failed"
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error)
    return String((error as { readonly message?: unknown }).message ?? "")
  return String(error)
}

function probeErrorRetryAfter(error: unknown): number {
  if (!error || typeof error !== "object") return 0
  const value = error as { readonly retryAfterMs?: unknown; readonly error?: unknown }
  if (typeof value.retryAfterMs === "number" && Number.isFinite(value.retryAfterMs) && value.retryAfterMs > 0)
    return value.retryAfterMs
  if (value.error && typeof value.error === "object") {
    const nested = (value.error as { readonly retryAfterMs?: unknown }).retryAfterMs
    if (typeof nested === "number" && Number.isFinite(nested) && nested > 0) return nested
  }
  return 0
}

function epochMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (value && typeof value === "object") {
    const object = value as { readonly epochMilliseconds?: unknown; readonly epochMillis?: unknown }
    if (typeof object.epochMilliseconds === "number" && Number.isFinite(object.epochMilliseconds))
      return object.epochMilliseconds
    if (typeof object.epochMillis === "number" && Number.isFinite(object.epochMillis)) return object.epochMillis
  }
  return undefined
}

function probeMessages(messages: unknown): ReadonlyArray<Record<string, unknown>> {
  if (!Array.isArray(messages)) return []
  return messages.filter(
    (item): item is Record<string, unknown> => typeof item === "object" && item !== null,
  )
}

type ProbeBaseline = {
  readonly count: number
  readonly ids: ReadonlySet<string>
}

function probeBaseline(messages: ReadonlyArray<Record<string, unknown>>): ProbeBaseline {
  const ids = new Set<string>()
  for (const message of messages) {
    if (typeof message.id === "string" && message.id) ids.add(message.id)
  }
  return { count: messages.length, ids }
}

function isNewProbeMessage(message: Record<string, unknown>, index: number, baseline: ProbeBaseline): boolean {
  if (baseline.ids.size > 0 && typeof message.id === "string") return !baseline.ids.has(message.id)
  return index >= baseline.count
}

function hasProbeContent(message: Record<string, unknown>): boolean {
  const content = message.content
  if (Array.isArray(content) && content.length > 0) return true
  if (typeof content === "string" && content.trim() !== "") return true
  const tokens = message.tokens
  if (tokens && typeof tokens === "object") {
    const output = (tokens as Record<string, unknown>).output
    if (typeof output === "number" && output > 0) return true
  }
  return false
}

function probeVerdict(
  messages: ReadonlyArray<Record<string, unknown>>,
  baseline: ProbeBaseline,
  sessionID: string,
): ProbeResult | undefined {
  let sawIdle = false
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!
    if (!isNewProbeMessage(message, index, baseline)) continue
    if (message.type === "idle") {
      sawIdle = true
      continue
    }
    if (message.type !== "assistant") continue
    const error = message.error
    if (error && typeof error === "object") {
      const value = error as Record<string, unknown>
      if (isFreePoolLimit(typeof value.type === "string" ? value.type : undefined)) {
        const retry =
          typeof value.retryAfterMs === "number" && value.retryAfterMs > 0
            ? value.retryAfterMs
            : typeof message.retryAfterMs === "number" && message.retryAfterMs > 0
              ? message.retryAfterMs
              : 0
        const time =
          message.time && typeof message.time === "object"
            ? (message.time as Record<string, unknown>).created
            : undefined
        const created = epochMs(time) ?? Date.now()
        return { state: "limit", backAt: retry > 0 ? created + retry : 0, sessionID }
      }
      const type = typeof value.type === "string" ? value.type : ""
      const text = typeof value.message === "string" ? value.message : ""
      return {
        state: "unknown",
        note: `${type}${type && text ? ": " : ""}${text}`.slice(0, 160) || "another error",
        sessionID,
      }
    }
    if (hasProbeContent(message)) return { state: "ok", sessionID }
  }
  if (sawIdle) return { state: "unknown", note: "probe turn ended without an answer", sessionID }
  return undefined
}

type WarmTurnVerdict =
  | { readonly state: "limit"; readonly backAt: number }
  | { readonly state: "retry" | "turn_done" | "proceed" }

function warmTurnVerdict(
  messages: ReadonlyArray<Record<string, unknown>>,
  baseline: ProbeBaseline,
): WarmTurnVerdict | undefined {
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!
    if (!isNewProbeMessage(message, index, baseline)) continue
    if (message.type === "idle") return { state: "proceed" }
    if (message.type !== "assistant") continue
    const error = message.error
    if (error && typeof error === "object") {
      const value = error as Record<string, unknown>
      const classified = classifyProbeError({
        type: typeof value.type === "string" ? value.type : undefined,
        message: typeof value.message === "string" ? value.message : "",
      })
      if (classified === "limit") {
        const retry =
          typeof value.retryAfterMs === "number" && value.retryAfterMs > 0
            ? value.retryAfterMs
            : typeof message.retryAfterMs === "number" && message.retryAfterMs > 0
              ? message.retryAfterMs
              : 0
        const time =
          message.time && typeof message.time === "object"
            ? (message.time as Record<string, unknown>).created
            : undefined
        const created = epochMs(time) ?? Date.now()
        return { state: "limit", backAt: retry > 0 ? created + retry : 0 }
      }
      return { state: classified === "retry" ? "retry" : "proceed" }
    }
    if (hasProbeContent(message)) return { state: "turn_done" }
  }
  return undefined
}

export function buildWarmPrompt(unit: string, chars = WARM_TURN_CHARS): string {
  const seed = unit.length > 0 ? unit : "alpha "
  let out = ""
  while (out.length < chars) {
    const remaining = chars - out.length
    out += remaining >= seed.length ? seed : seed.slice(0, remaining)
  }
  return `${out}\nReply with exactly: ok`
}

export function warmIpEnabledFrom(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase()
  return !(value === "0" || value === "false" || value === "no" || value === "off" || value === "none")
}

function warmIpEnabled(): boolean {
  return warmIpEnabledFrom(process.env.LARPCODE_AUTO_ROTATE_WARM_IP)
}

type WarmResult = {
  readonly state: "ok" | "limit" | "retry" | "stopped"
  readonly backAt?: number
  readonly note?: string
  readonly turns: number
}

/**
 * Send the warmup turns inside the probe chat after pong passes. A limit answer
 * marks the fresh exit spent; a transport error asks the probe loop to retry.
 * Other errors and slow turns proceed, matching the probe's conservative
 * "unknown is not a limit" behavior.
 */
async function warmProbeSession(ctx: ProbeContext, sessionID: string, gen: number): Promise<WarmResult> {
  let turns = 0
  for (const unit of WARM_UNITS) {
    if (gen !== state.generation) return { state: "stopped", turns }
    if (await cancellableSleep(200)) return { state: "stopped", turns }
    if (gen !== state.generation) return { state: "stopped", turns }
    const snapshot = await runSessionEffect(() =>
      ctx.session.context({ sessionID: Session.ID.make(sessionID) }),
    )
    if (gen !== state.generation) return { state: "stopped", turns }
    const baseline = snapshot.ok
      ? probeBaseline(probeMessages(snapshot.value))
      : { count: 0, ids: new Set<string>() }
    const prompted = await runSessionEffect(() =>
      ctx.session.prompt({ sessionID: Session.ID.make(sessionID), text: buildWarmPrompt(unit, WARM_TURN_CHARS) }),
    )
    turns += 1
    if (gen !== state.generation) return { state: "stopped", turns }
    if (!prompted.ok) {
      const classified = classifyProbeError({
        type: (prompted.error as { readonly type?: unknown } | undefined)?.type,
        message: errorText(prompted.error),
      })
      if (classified === "limit") {
        const retryAfter = probeErrorRetryAfter(prompted.error)
        return {
          state: "limit",
          backAt: retryAfter > 0 ? Date.now() + retryAfter : 0,
          note: errorText(prompted.error),
          turns,
        }
      }
      if (classified === "retry") return { state: "retry", note: errorText(prompted.error), turns }
      return { state: "ok", turns }
    }
    const deadline = Date.now() + timing.warmTurnTimeoutMs
    let completed = false
    while (Date.now() < deadline) {
      if (gen !== state.generation) return { state: "stopped", turns }
      const result = await runSessionEffect(() =>
        ctx.session.context({ sessionID: Session.ID.make(sessionID) }),
      )
      if (gen !== state.generation) return { state: "stopped", turns }
      if (result.ok) {
        const verdict = warmTurnVerdict(probeMessages(result.value), baseline)
        if (verdict?.state === "limit") {
          return { state: "limit", backAt: verdict.backAt, note: "warm turn hit free-limit", turns }
        }
        if (verdict?.state === "retry") {
          return { state: "retry", note: "warm turn hit transport error", turns }
        }
        if (verdict?.state === "turn_done") {
          completed = true
          break
        }
        if (verdict?.state === "proceed") return { state: "ok", turns }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      if (await cancellableSleep(Math.min(timing.warmTurnPollMs, remaining))) {
        return { state: "stopped", turns }
      }
    }
    if (!completed) return { state: "ok", turns }
  }
  writeDiag(`[auto-reset] warm ip ok turns=${turns}`)
  return { state: "ok", turns }
}

function isNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const value = error as { readonly _tag?: unknown; readonly name?: unknown; readonly message?: unknown }
  if (value._tag === "NotFoundError" || value.name === "NotFoundError") return true
  return typeof value.message === "string" && /(?:not found|404)/i.test(value.message)
}

async function deleteProbeSession(ctx: ProbeContext, sessionID: string, gen: number): Promise<void> {
  for (let attempt = 0; attempt < timing.probeDeleteAttempts; attempt++) {
    if (attempt > 0) {
      const cancelled = await cancellableSleep(timing.probeDeleteRetryMs)
      if (cancelled || gen !== state.generation) return
    }
    if (gen !== state.generation) return
    const removed = await runSessionEffect(() => ctx.session.remove({ sessionID: Session.ID.make(sessionID) }))
    if (removed.ok || isNotFound(removed.error)) return
  }
  if (gen === state.generation)
    console.warn(`[larpcode-auto-rotate] probe session ${sessionID} was not deleted; cleanup will retry`)
}

function recordProbeSpent(ip: string, backAt: number | undefined): { drop: boolean } {
  const store = loadProbeStore()
  const last = store.last_spent
  const identity = canonicalEgressIdentity(ip) || ip
  if (
    identity &&
    last?.ip &&
    last.ip !== identity &&
    backAt &&
    backAt > 0 &&
    typeof last.back_at === "number" &&
    last.back_at > 0 &&
    Math.abs(last.back_at - backAt) <= timing.probeSameBackMs
  ) {
    // Different identities reporting the same back-at time means the probe
    // chat itself is limited, not the address. Drop it and make a new one next time.
    const next = { ...store, drop: true }
    delete next.sid
    delete next.last_spent
    saveProbeStore(next)
    return { drop: true }
  }
  saveProbeStore({
    ...store,
    last_spent: { ip: identity, ...(backAt !== undefined ? { back_at: backAt } : {}) },
  })
  return { drop: false }
}

function clearProbeLastSpent(): void {
  const store = loadProbeStore()
  if (!store.last_spent) return
  const next = { ...store }
  delete next.last_spent
  saveProbeStore(next)
}

async function pollProbeAnswer(
  ctx: ProbeContext,
  sessionID: string,
  baseline: ProbeBaseline,
  gen: number,
): Promise<ProbeResult> {
  let sawContext = false
  let lastError: unknown
  for (let poll = 0; poll < timing.probeMaxPolls; poll++) {
    const cancelled = await cancellableSleep(timing.probePollMs)
    if (cancelled || gen !== state.generation) return { state: "stopped" }
    const result = await runSessionEffect(() => ctx.session.context({ sessionID: Session.ID.make(sessionID) }))
    if (!result.ok) {
      if (isNotFound(result.error)) return { state: "failed", note: "probe session not found", sessionID }
      lastError = result.error
      continue
    }
    sawContext = true
    const verdict = probeVerdict(probeMessages(result.value), baseline, sessionID)
    if (verdict) return verdict
  }
  if (!sawContext && lastError !== undefined) {
    const classified = classifyProbeError({
      type: (lastError as { readonly type?: unknown } | undefined)?.type,
      message: errorText(lastError),
    })
    if (classified === "retry") return { state: "retry", note: errorText(lastError), sessionID }
  }
  return { state: "unknown", note: "no answer in time", sessionID }
}

async function probeOnce(ctx: ProbeContext, model: Model.Ref, gen: number, ip: string): Promise<ProbeResult> {
  if (gen !== state.generation) return { state: "stopped" }
  const now = Date.now()
  const day = utcDay(now)
  const key = modelKey(model)
  const store = loadProbeStore()
  let sessionID = store.sid
  let baseline: ProbeBaseline = { count: 0, ids: new Set() }
  const reusable =
    Boolean(sessionID) &&
    store.model === key &&
    store.day === day &&
    store.count < timing.probeMaxMessages &&
    !store.drop

  if (reusable && sessionID) {
    const baselineResult = await runSessionEffect(() =>
      ctx.session.context({ sessionID: Session.ID.make(sessionID!) }),
    )
    if (gen !== state.generation) return { state: "stopped" }
    if (baselineResult.ok) {
      baseline = probeBaseline(probeMessages(baselineResult.value))
    } else if (isNotFound(baselineResult.error)) {
      const next = { ...loadProbeStore() }
      delete next.sid
      saveProbeStore(next)
      sessionID = undefined
    } else {
      return { state: "retry", note: errorText(baselineResult.error) }
    }
  } else {
    sessionID = undefined
  }

  if (!sessionID) {
    const previous = loadProbeStore().sid
    if (previous) {
      await deleteProbeSession(ctx, previous, gen)
      if (gen !== state.generation) return { state: "stopped" }
      const next = { ...loadProbeStore() }
      delete next.sid
      saveProbeStore(next)
    }
    const created = await runSessionEffect(() =>
      ctx.session.create({
        title: PROBE_TITLE,
        model,
      }),
    )
    if (!created.ok) return { state: "failed", note: errorText(created.error) }
    const createdID = (created.value as { readonly id?: unknown } | undefined)?.id
    if (typeof createdID !== "string" || !createdID) {
      return { state: "failed", note: "probe session create returned no id" }
    }
    sessionID = createdID
    if (gen !== state.generation) {
      // A reset landed while the probe chat was being created: do not write it
      // back into the probe store or leave an orphaned archived chat.
      await runSessionEffect(() => ctx.session.remove({ sessionID: Session.ID.make(createdID) }))
      return { state: "stopped" }
    }
    const current = loadProbeStore()
    saveProbeStore({
      ...current,
      sid: sessionID,
      model: key,
      day,
      count: 0,
      drop: false,
      recent: [sessionID, ...current.recent.filter((id) => id !== sessionID)].slice(0, 5),
    })
    const archived = await runSessionEffect(() =>
      ctx.session.update({ sessionID: Session.ID.make(sessionID!), archived: true }),
    )
    if (!archived.ok) {
      console.warn(`[larpcode-auto-rotate] could not archive probe session ${sessionID}: ${errorText(archived.error)}`)
    }
    if (gen !== state.generation) return { state: "stopped" }
  }

  const activeID = sessionID!
  state.probing.add(activeID)
  let result: ProbeResult
  let warmTurns = 0
  try {
    const prompted = await runSessionEffect(() =>
      ctx.session.prompt({ sessionID: Session.ID.make(activeID), text: PROBE_PROMPT }),
    )
    if (!prompted.ok) {
      const classified = classifyProbeError({
        type: (prompted.error as { readonly type?: unknown } | undefined)?.type,
        message: errorText(prompted.error),
      })
      const retryAfter = probeErrorRetryAfter(prompted.error)
      result =
        classified === "limit"
          ? {
              state: "limit",
              backAt: retryAfter > 0 ? Date.now() + retryAfter : 0,
              note: errorText(prompted.error),
              sessionID: activeID,
            }
          : {
              state: classified === "retry" ? "retry" : "failed",
              note: errorText(prompted.error),
              sessionID: activeID,
            }
    } else {
      result = await pollProbeAnswer(ctx, activeID, baseline, gen)
      if (result.state === "ok" && gen === state.generation && warmIpEnabled()) {
        const warmed = await warmProbeSession(ctx, activeID, gen)
        warmTurns = warmed.turns
        if (gen !== state.generation || warmed.state === "stopped") {
          result = { state: "stopped" }
        } else if (warmed.state === "limit" || warmed.state === "retry") {
          result = {
            state: warmed.state,
            ...(warmed.backAt !== undefined ? { backAt: warmed.backAt } : {}),
            ...(warmed.note !== undefined ? { note: warmed.note } : {}),
            sessionID: activeID,
          }
        }
      }
    }
  } finally {
    if (gen === state.generation) {
      state.probing.delete(activeID)
      state.probeDone.set(activeID, Date.now())
      pruneProbeDone(Date.now())
    }
  }

  if (gen !== state.generation || result.state === "stopped") return { state: "stopped" }

  const latest = loadProbeStore()
  saveProbeStore(
    latest.sid === activeID ? { ...latest, count: (latest.count ?? 0) + 1 + warmTurns } : latest,
  )

  if (result.state === "limit") {
    const { drop } = recordProbeSpent(ip, result.backAt)
    if (drop) {
      await deleteProbeSession(ctx, activeID, gen)
      if (gen !== state.generation) return { state: "stopped" }
      return {
        state: "unknown",
        note: "the probe chat itself is limited; a new one will be made",
        sessionID: activeID,
      }
    }
    return result
  }
  if (result.state === "ok" || result.state === "unknown") clearProbeLastSpent()
  return result
}

async function waitForProbeReadiness(gen: number): Promise<"ready" | "direct" | "not-ready" | "stopped"> {
  const deadline = Date.now() + timing.readinessWaitMs
  while (gen === state.generation) {
    if (LarpcodeSettings.resolved().egress === "direct") return "direct"
    const snapshot = getEgressSnapshot()
    if (snapshot.mode !== "direct" && (snapshot.phase === "ready" || snapshot.phase === "active")) return "ready"
    if (snapshot.phase === "failed" || snapshot.phase === "off" || snapshot.mode === "direct") return "not-ready"
    // starting / rotating / stopping: wait instead of probing mid-transition
    const remaining = deadline - Date.now()
    if (remaining <= 0) return "not-ready"
    const cancelled = await cancellableSleep(Math.min(timing.readinessPollMs, remaining))
    if (cancelled) return "stopped"
  }
  return "stopped"
}

async function probeOnceGated(
  ctx: ProbeContext,
  model: Model.Ref,
  gen: number,
  ip: string,
): Promise<ProbeResult> {
  const ready = await waitForProbeReadiness(gen)
  if (ready === "stopped") return { state: "stopped" }
  if (ready === "direct") return { state: "failed", note: "Direct mode has no tunnel to rotate." }
  if (ready === "not-ready") return { state: "retry", note: "Egress is not ready" }
  return probeOnce(ctx, model, gen, ip)
}

async function probeState(ctx: ProbeContext, model: Model.Ref, gen: number, ip: string): Promise<ProbeResult> {
  let result = await probeOnceGated(ctx, model, gen, ip)
  if (result.state === "stopped" || gen !== state.generation) return { state: "stopped" }
  if (result.state === "retry") {
    const cancelled = await cancellableSleep(timing.probeRetryDelayMs)
    if (cancelled || gen !== state.generation) return { state: "stopped" }
    result = await probeOnceGated(ctx, model, gen, ip)
    if (result.state === "stopped" || gen !== state.generation) return { state: "stopped" }
    if (result.state === "retry") result = { ...result, state: "failed" }
  }
  return result
}

type AddressVerdict =
  | { readonly ok: true; readonly ip: string }
  | { readonly ok: false; readonly reason: string; readonly stopped?: boolean }

/**
 * Wait until the live snapshot shows the selected tunnel ready, without
 * sending any provider request. Used by the default no-probe rotation path:
 * a fresh exit is verified from the rotation outcome and the WARP trace.
 */
async function waitForVerifiedReadiness(
  mode: RotationMode,
  gen: number,
  generation: () => number = () => state.generation,
): Promise<"ready" | "direct" | "mode" | "not-ready" | "stopped"> {
  const deadline = Date.now() + timing.readinessWaitMs
  while (gen === generation()) {
    const settings = LarpcodeSettings.resolved()
    if (settings.egress === "direct") return "direct"
    if (settings.egress !== mode) return "mode"
    const snapshot = getEgressSnapshot()
    if (snapshot.mode !== mode) return "mode"
    if (snapshot.phase === "ready" || snapshot.phase === "active") return "ready"
    if (snapshot.phase === "failed" || snapshot.phase === "off") return "not-ready"
    const remaining = deadline - Date.now()
    if (remaining <= 0) return "not-ready"
    const cancelled = await cancellableSleep(Math.min(timing.readinessPollMs, remaining))
    if (cancelled) return "stopped"
  }
  return "stopped"
}

async function verifyRotatedAddress(
  mode: RotationMode,
  outcome: RotationOutcome,
  before: ReadonlySet<string>,
  gen: number,
  generation: () => number = () => state.generation,
): Promise<AddressVerdict> {
  const ready = await waitForVerifiedReadiness(mode, gen, generation)
  if (gen !== generation() || ready === "stopped") return { ok: false, reason: "verification stopped", stopped: true }
  if (ready === "direct") return { ok: false, reason: "Direct mode has no tunnel to verify." }
  if (ready === "mode") return { ok: false, reason: `Egress changed while verifying ${mode}.` }
  if (ready === "not-ready") return { ok: false, reason: "Egress is not ready after rotation." }

  const snapshot = getEgressSnapshot()
  const candidate = outcome.ip_after ?? snapshot.exitIp ?? ""
  let identity = canonicalEgressIdentity(candidate)
  if (!identity) return { ok: false, reason: "Rotation reported no exit address." }
  if (before.has(identity)) return { ok: false, reason: `Exit address ${identity} was already used this round.` }
  if (isBurnedIp(identity)) return { ok: false, reason: `Exit address ${identity} is burned.` }

  const verifyWarp =
    snapshot.mode === "warp" ||
    (snapshot.mode === "hybrid" && (outcome.servingTunnel ?? "warp") === "warp")
  if (verifyWarp && snapshot.warp?.httpUrl) {
    let trace: TraceCheck
    try {
      trace = traceOverride
        ? await traceOverride(snapshot.warp.httpUrl)
        : await waitForWarpTrace(snapshot.warp.httpUrl, TRACE_VERIFY_WAIT_MS)
    } catch (error) {
      return { ok: false, reason: `WARP trace failed: ${errorText(error)}` }
    }
    if (gen !== generation()) return { ok: false, reason: "verification stopped", stopped: true }
    if (!trace.ok) return { ok: false, reason: `WARP trace did not confirm the new exit: ${trace.error ?? "unknown"}` }
    if (trace.warpOn === false) return { ok: false, reason: "WARP trace reported warp=off." }
    if (trace.ip) {
      const traced = canonicalEgressIdentity(trace.ip)
      if (!traced) return { ok: false, reason: "WARP trace reported an invalid exit address." }
      if (before.has(traced) || isBurnedIp(traced)) {
        return { ok: false, reason: `WARP trace still reports spent address ${traced}.` }
      }
      identity = traced
    }
  }
  return { ok: true, ip: identity }
}

function fallbackFailure(mode: RotationMode, error: unknown): RotationOutcome {
  return {
    status: "failed",
    mode,
    ip_before: null,
    ip_after: null,
    steps: [],
    error: error instanceof Error ? error.message : String(error),
  }
}

async function safeRotate(mode: RotationMode, recovery = false): Promise<RotationOutcome> {
  try {
    const outcome = rotateOverride
      ? await rotateOverride()
      : await rotateEgress(mode, recovery ? { recovery: true } : undefined)
    if (outcome.status === "failed" && outcome.step === "rate-limit") {
      // The hourly cap is expected; the controller settles immediately without a warning.
    } else if (outcome.status === "failed" && outcome.retryAfterMs !== undefined) {
      // WARP registration backoff (Cloudflare 429): stop the round instead of
      // burning the budget on immediate backoff failures; the live tunnel stays up.
      console.warn(`[larpcode-auto-rotate] ${outcome.mode} rotation paused: ${outcome.error ?? "backoff"}`)
    } else if (outcome.status === "failed" && (outcome.step === "same-ip" || outcome.step === "burned")) {
      // No fresh /64 is available right now; pause instead of spinning.
      console.warn(`[larpcode-auto-rotate] ${outcome.mode} rotation paused: ${outcome.error ?? outcome.step}`)
    } else if (outcome.status === "failed") {
      console.warn(`[larpcode-auto-rotate] ${outcome.mode} ${outcome.status}: ${JSON.stringify(outcome)}`)
    }
    return outcome
  } catch (error) {
    console.warn(`[larpcode-auto-rotate] rotation threw: ${String(error)}`)
    return fallbackFailure(mode, error)
  }
}

async function waitForShortReset(backAt: number | undefined, gen: number): Promise<boolean> {
  if (!backAt || !Number.isFinite(backAt)) return false
  const remaining = backAt - Date.now()
  if (remaining > timing.shortResetWaitMs) return false
  if (remaining > 0) {
    const cancelled = await cancellableSleep(remaining + timing.shortResetMarginMs)
    if (cancelled || gen !== state.generation) return false
  }
  // A reset time that has already passed should be re-tested immediately
  // instead of burning another rotation on a possibly fresh address.
  return gen === state.generation
}

async function rotateUntilAnswer(ctx: ProbeContext, gen: number, mode: RotationMode): Promise<RoundResult> {
  const settings = LarpcodeSettings.resolved()
  if (settings.egress === "direct") {
    const outcome: AutoRotateOutcome = {
      status: "failed",
      mode: "direct",
      ip_before: null,
      ip_after: null,
      steps: [],
      step: "mode",
      error: "Direct mode has no tunnel to rotate.",
      probe: "failed",
      tries: 0,
    }
    return { ok: false, outcome, probe: "failed", tries: 0, stopped: true }
  }
  if (settings.egress !== mode || getEgressSnapshot().mode !== mode) {
    const outcome: AutoRotateOutcome = {
      status: "failed",
      mode,
      ip_before: null,
      ip_after: null,
      steps: [],
      step: "mode",
      error: `Egress changed to ${settings.egress} while rotating ${mode}.`,
      probe: "failed",
      tries: 0,
    }
    return { ok: false, outcome, probe: "failed", tries: 0, stopped: true }
  }
  const budget = Math.max(1, Math.floor(timing.rotationBudget))
  const model = state.probeModel ?? Model.Ref.parse(PROBE_MODEL)
  const autoRoute = settings.autoRotate
  let tries = 0
  let fails = 0
  let limitStreak = 0
  let lastOutcome: RotationOutcome | undefined
  let lastProbe: ProbeState | undefined
  const seen = new Set<string>()
  const initialIdentity = canonicalEgressIdentity(getEgressSnapshot().exitIp)
  if (initialIdentity) seen.add(initialIdentity)

  const stoppedWith = (outcome: RotationOutcome, probe: ProbeState | undefined): RoundResult => ({
    ok: false,
    outcome: { ...outcome, ...(probe ? { probe } : {}), tries },
    probe,
    tries,
    stopped: true,
  })

  const pauseBeforeNext = async (outcome: RotationOutcome): Promise<RoundResult | undefined> => {
    if (tries >= budget) return undefined
    const cancelled = await cancellableSleep(timing.attemptPauseMs)
    if (cancelled || gen !== state.generation) return stoppedWith(outcome, lastProbe)
    return undefined
  }

  while (tries < budget) {
    if (gen !== state.generation) {
      return {
        ok: false,
        outcome: lastOutcome ? { ...lastOutcome, ...(lastProbe ? { probe: lastProbe } : {}), tries } : undefined,
        probe: lastProbe,
        tries,
        stopped: true,
      }
    }
    const currentSettings = LarpcodeSettings.resolved()
    if (currentSettings.egress === "direct") {
      const outcome: AutoRotateOutcome = {
        status: "failed",
        mode: "direct",
        ip_before: lastOutcome?.ip_before ?? null,
        ip_after: null,
        steps: [],
        step: "mode",
        error: "Direct mode has no tunnel to rotate.",
        ...(lastProbe ? { probe: lastProbe } : {}),
        tries,
      }
      return { ok: false, outcome, probe: lastProbe, tries, stopped: true }
    }
    if (currentSettings.egress !== mode || getEgressSnapshot().mode !== mode) {
      const outcome: AutoRotateOutcome = {
        status: "failed",
        mode,
        ip_before: lastOutcome?.ip_before ?? null,
        ip_after: null,
        steps: [],
        step: "mode",
        error: `Egress changed to ${currentSettings.egress} while rotating ${mode}.`,
        ...(lastProbe ? { probe: lastProbe } : {}),
        tries,
      }
      return { ok: false, outcome, probe: lastProbe, tries, stopped: true }
    }
    tries += 1
    // Only the first attempt after a verified provider limit may bypass a WARP
    // registration cooldown; retries after transient tunnel failures honor it.
    const outcome = await safeRotate(mode, tries === 1)
    if (gen !== state.generation) {
      return {
        ok: false,
        outcome: { ...outcome, ...(lastProbe ? { probe: lastProbe } : {}), tries },
        probe: lastProbe,
        tries,
        stopped: true,
      }
    }
    lastOutcome = outcome
    const beforeIdentity = canonicalEgressIdentity(outcome.ip_before)
    if (beforeIdentity) seen.add(beforeIdentity)
    if (outcome.status === "failed") {
      if (outcome.step === "rate-limit" || outcome.retryAfterMs !== undefined) {
        const result: AutoRotateOutcome = { ...outcome, ...(lastProbe ? { probe: lastProbe } : {}), tries }
        return { ok: false, outcome: result, probe: lastProbe, tries, rateLimited: true }
      }
      if (outcome.step === "mode" || outcome.step === "cancelled") {
        return stoppedWith(outcome, lastProbe)
      }
      if (outcome.step === "same-ip" || outcome.step === "burned") {
        const result: AutoRotateOutcome = { ...outcome, ...(lastProbe ? { probe: lastProbe } : {}), tries }
        return {
          ok: false,
          outcome: result,
          probe: lastProbe,
          tries,
          paused: true,
          pauseMs: timing.streakPauseMs,
        }
      }
      fails += 1
      limitStreak = 0
      if (routeIsSpent(fails, limitStreak, autoRoute)) break
      const paused = await pauseBeforeNext(outcome)
      if (paused) return paused
      continue
    }
    if (outcome.status === "same_ip") {
      // The exit address did not change, so there is nothing new to probe.
      const sameIdentity = canonicalEgressIdentity(outcome.ip_after ?? outcome.ip_before)
      if (sameIdentity) seen.add(sameIdentity)
      fails += 1
      limitStreak = 0
      if (routeIsSpent(fails, limitStreak, autoRoute)) break
      const paused = await pauseBeforeNext(outcome)
      if (paused) return paused
      continue
    }

    const ip = outcome.ip_after ?? getEgressSnapshot().exitIp ?? ""
    const identity = canonicalEgressIdentity(ip)
    if (identity && (seen.has(identity) || isBurnedIp(identity))) {
      // A fresh-looking rotation that still lands in a spent /64 (or reuses an
      // address from this round) must not be probed; move on instead.
      seen.add(identity)
      fails += 1
      limitStreak = 0
      if (routeIsSpent(fails, limitStreak, autoRoute)) break
      const paused = await pauseBeforeNext(outcome)
      if (paused) return paused
      continue
    }
    if (timing.probeMode === "none") {
      // Opt-out path (LARPCODE_AUTO_ROTATE_PROBE=0): do not spend a probe chat
      // request. Confirm the tunnel is ready and the exit identity changed, and
      // let a WARP trace prove the new address before the refused chat is resumed.
      const verified = await verifyRotatedAddress(mode, outcome, seen, gen)
      if ((!verified.ok && verified.stopped === true) || gen !== state.generation) return stoppedWith(outcome, "stopped")
      if (verified.ok) {
        if (identity) seen.add(identity)
        seen.add(verified.ip)
        lastProbe = "unknown"
        diag(`verified mode=${mode} ip_before=${outcome.ip_before ?? "none"} ip_after=${verified.ip}`)
        return { ok: true, outcome: { ...outcome, probe: "unknown", tries }, probe: "unknown", tries }
      }
      if (identity) seen.add(identity)
      diag(`verify-failed mode=${mode} ip=${identity ?? "unknown"} reason=${verified.reason}`)
      lastProbe = "failed"
      const failedVerify: RotationOutcome = {
        ...outcome,
        status: "failed",
        step: "verify",
        error: verified.reason,
      }
      lastOutcome = failedVerify
      fails += 1
      limitStreak = 0
      if (routeIsSpent(fails, limitStreak, autoRoute)) break
      const paused = await pauseBeforeNext(failedVerify)
      if (paused) return paused
      continue
    }
    if (identity) seen.add(identity)
    let probe = await probeState(ctx, model, gen, ip)
    if (gen !== state.generation || probe.state === "stopped") return stoppedWith(outcome, "stopped")
    if (probe.state === "limit" && (await waitForShortReset(probe.backAt, gen))) {
      if (gen !== state.generation) return stoppedWith(outcome, "stopped")
      probe = await probeState(ctx, model, gen, ip)
      if (gen !== state.generation || probe.state === "stopped") return stoppedWith(outcome, "stopped")
    }
    // Any error or missing answer from the probe is treated as unknown: resume the
    // waiting chats directly instead of rotating further.
    const verdict: ProbeState = probe.state === "failed" || probe.state === "retry" ? "unknown" : probe.state
    lastProbe = verdict
    if (verdict === "ok") {
      return { ok: true, outcome: { ...outcome, probe: "ok", tries }, probe: "ok", tries }
    }
    if (verdict === "unknown") {
      const latest = LarpcodeSettings.resolved()
      if (latest.egress !== mode || getEgressSnapshot().mode !== mode) {
        const direct: AutoRotateOutcome = {
          ...outcome,
          status: "failed",
          mode: latest.egress,
          step: "mode",
          error:
            latest.egress === "direct"
              ? "Direct mode has no tunnel to rotate."
              : `Egress changed to ${latest.egress} while rotating ${mode}.`,
          probe: "unknown",
          tries,
        }
        return { ok: false, outcome: direct, probe: "unknown", tries, stopped: true }
      }
      return { ok: true, outcome: { ...outcome, probe: "unknown", tries }, probe: "unknown", tries }
    }
    if (verdict === "limit") burnEgressIp(ip, "quota limit", mode)
    limitStreak += 1
    fails = 0
    if (routeIsSpent(fails, limitStreak, autoRoute)) break
    const paused = await pauseBeforeNext(outcome)
    if (paused) return paused
  }

  const finalProbe: ProbeState = lastProbe ?? "failed"
  const base: RotationOutcome =
    lastOutcome ??
    {
      status: "failed",
      mode,
      ip_before: null,
      ip_after: null,
      steps: [],
      error: "No rotation attempt ran.",
    }
  const result: AutoRotateOutcome = { ...base, probe: finalProbe, tries }
  return { ok: false, outcome: result, probe: finalProbe, tries }
}

function hasPending(): boolean {
  return state.pending.size > 0
}

function hasWork(): boolean {
  return hasPending() || state.rotationRequested
}

function syncCooldownDiagnostics(): void {
  updateEgressSnapshot(
    {
      ...(state.cooldownUntil > 0 ? { cooldownUntil: state.cooldownUntil } : { cooldownUntil: undefined }),
      ...(state.cooldownMode !== undefined ? { cooldownMode: state.cooldownMode } : { cooldownMode: undefined }),
    },
    false,
  )
}

function clearStaleCooldown(now: number): void {
  if (state.cooldownUntil === 0) return
  const mode = LarpcodeSettings.resolved().egress
  if ((state.cooldownMode !== undefined && state.cooldownMode !== mode) || now >= state.cooldownUntil) {
    state.cooldownUntil = 0
    state.cooldownMode = undefined
    syncCooldownDiagnostics()
  }
}

function inCooldown(now: number): boolean {
  clearStaleCooldown(now)
  return state.cooldownUntil > now
}

function noteCooldown(mode: string, retryAfterMs: number | undefined): void {
  if (retryAfterMs === undefined || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return
  state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + retryAfterMs)
  state.cooldownMode = mode
  syncCooldownDiagnostics()
}

function pruneReady(current: number): void {
  for (const [sessionID, entry] of state.ready) {
    if (current - entry.at >= timing.probeDoneMs) state.ready.delete(sessionID)
  }
}

function settlePending(outcome: AutoRotateOutcome | undefined, mode?: RotationMode): void {
  const waiters = [...state.pending.values()]
  const at = Date.now()
  if (waiters.length > 0) {
    state.pending.clear()
    for (const waiter of waiters) {
      if (waiter.settled) continue
      waiter.settled = true
      // Never hand a different tunnel's outcome to a waiter: that would resume
      // the chat under the wrong egress mode.
      if (outcome && (mode === undefined || waiter.mode === mode)) {
        state.ready.set(waiter.sessionID, { outcome, mode: waiter.mode, at })
        waiter.resolve(outcome)
      } else {
        waiter.resolve(undefined)
      }
    }
    pruneReady(at)
  }
  const freshIdentity =
    outcome && outcome.status !== "failed"
      ? canonicalEgressIdentity(outcome.ip_after ?? getEgressSnapshot().exitIp)
      : undefined
  for (const sessionID of state.roundSessions) {
    const latch = state.turnLatch.get(sessionID)
    if (latch && outcome) latch.rotated = true
    if (freshIdentity) noteIpCooldown(sessionID, freshIdentity, at)
  }
  state.roundSessions.clear()
}

function abandonWaiter(sessionID: string): void {
  const waiter = state.pending.get(sessionID)
  if (waiter) {
    state.pending.delete(sessionID)
    if (!waiter.settled) {
      waiter.settled = true
      waiter.resolve(undefined)
    }
  }
  state.ready.delete(sessionID)
}

function createWaiter(sessionID: string, mode: RotationMode): Waiter {
  let resolve!: (outcome: AutoRotateOutcome | undefined) => void
  const promise = new Promise<AutoRotateOutcome | undefined>((res) => {
    resolve = res
  })
  return { sessionID, mode, createdAt: Date.now(), promise, resolve, settled: false }
}

/** Bound how long a retry hook can block on a rotation so a session never stays WORKING forever. */
function waitForWaiter(waiter: Waiter): Promise<AutoRotateOutcome | undefined> {
  const max = Math.max(1, timing.waiterWaitMs)
  return new Promise((resolve) => {
    let done = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (outcome: AutoRotateOutcome | undefined) => {
      if (done) return
      done = true
      if (timer !== undefined) clearTimeout(timer)
      // A timed-out retry hook must not leave its waiter pending: the session
      // has already failed and gone idle, so a stale waiter would keep the
      // controller rotating and retrying with nobody left to resume.
      if (state.pending.get(waiter.sessionID) === waiter) {
        state.pending.delete(waiter.sessionID)
        if (!waiter.settled) {
          waiter.settled = true
          waiter.resolve(undefined)
        }
      }
      resolve(outcome)
    }
    timer = setTimeout(() => finish(undefined), max)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    waiter.promise.then(finish)
  })
}

function prunePending(current: number): void {
  for (const [sessionID, waiter] of state.pending) {
    if (current - waiter.createdAt < timing.pendingMaxAgeMs) continue
    state.pending.delete(sessionID)
    if (!waiter.settled) {
      waiter.settled = true
      waiter.resolve(undefined)
    }
  }
}

async function waitForTurn(gen: number, waitMs: number): Promise<boolean> {
  let elapsed = 0
  while (elapsed < waitMs) {
    if (gen !== state.generation) return false
    if (!hasWork()) return false
    const chunk = Math.min(waitMs - elapsed, Math.max(1, timing.turnWaitChunkMs))
    const cancelled = await cancellableSleep(chunk)
    if (cancelled || gen !== state.generation) return false
    elapsed += chunk
  }
  return gen === state.generation && hasWork()
}

async function waitForRetry(gen: number): Promise<"done" | "empty" | "cancelled"> {
  let waited = 0
  while (waited < timing.retryWaitMs) {
    if (gen !== state.generation) return "cancelled"
    if (!hasPending()) return "empty"
    const step = Math.min(timing.retryWaitMs - waited, Math.max(1, timing.retryWaitChunkMs))
    const cancelled = await cancellableSleep(step)
    if (cancelled || gen !== state.generation) return "cancelled"
    waited += step
  }
  if (gen !== state.generation) return "cancelled"
  if (!hasPending()) return "empty"
  return "done"
}

async function runController(ctx: ProbeContext, gen: number): Promise<void> {
  if (controllerFailure) {
    const message = controllerFailure
    controllerFailure = undefined
    throw new Error(message)
  }
  while (gen === state.generation && hasWork()) {
    let shouldRun = false
    while (gen === state.generation && hasWork()) {
      const current = Date.now()
      if (inCooldown(current)) {
        // A rate limit or WARP registration backoff is still active. Release
        // waiting chats immediately instead of leaving them paused or
        // retrying into the same cooldown.
        state.rotationRequested = false
        settlePending(undefined)
        return
      }
      if (current - state.last > timing.streakResetMs) state.streak = 0
      const decision = decideRotation(
        {
          now: current,
          last: state.last,
          streak: state.streak,
          locked: false,
          pending: hasWork(),
        },
        {
          lockedRetryMs: timing.lockedRetryMs,
          spacingMs: timing.rotationSpacingMs,
          maxStreak: timing.maxStreak,
          pauseMs: timing.streakPauseMs,
        },
      )
      if (decision.run) {
        shouldRun = true
        break
      }
      if (decision.pause) {
        console.warn("[larpcode-auto-rotate] auto-rotate paused: 10 rotations in a row, it tries again in 3 minutes")
      }
      if (decision.retryMs === undefined) return
      const waitMs = Math.max(timing.minRetryMs, Math.ceil(decision.retryMs))
      const ok = await waitForTurn(gen, waitMs)
      if (!ok) return
    }
    if (!shouldRun || gen !== state.generation) return

    // Re-check at round start: a Direct or mismatched snapshot must never
    // start or rotate a tunnel, and waiters must not stay unresolved.
    const mode = rotationMode(LarpcodeSettings.resolved(), getEgressSnapshot())
    if (!mode) {
      state.rotationRequested = false
      settlePending(undefined)
      return
    }

    state.rotationRequested = false
    state.last = Date.now()
    state.streak += 1
    state.roundActive = true
    diag(`rotate-start mode=${mode} streak=${state.streak} pending=${state.pending.size}`)
    let result: RoundResult
    try {
      result = await rotateUntilAnswer(ctx, gen, mode)
    } finally {
      state.roundActive = false
    }
    if (gen !== state.generation) return
    if (result.ok) {
      state.retries = 0
      diag(
        `rotate-outcome ok=true status=${result.outcome?.status ?? "unknown"} mode=${mode} ` +
          `probe=${result.probe ?? result.outcome?.probe ?? "unknown"} tries=${result.tries} ` +
          `ip_before=${result.outcome?.ip_before ?? "none"} ip_after=${result.outcome?.ip_after ?? "none"}`,
      )
      await clearLimitState("auto-rotate")
      if (gen !== state.generation) return
      settlePending(result.outcome, mode)
      return
    }
    diag(
      `rotate-outcome ok=false status=${result.outcome?.status ?? "none"} mode=${mode} ` +
        `probe=${result.probe ?? result.outcome?.probe ?? "unknown"} tries=${result.tries} ` +
        `step=${result.outcome?.step ?? "none"} rateLimited=${result.rateLimited === true} ` +
        `paused=${result.paused === true} error=${result.outcome?.error ?? "none"}`,
    )
    if (result.rateLimited || result.paused) {
      state.rotationRequested = false
      state.retries = 0
      noteCooldown(result.outcome?.mode ?? mode, result.outcome?.retryAfterMs ?? result.pauseMs)
    }
    const retry = !result.rateLimited && !result.paused && shouldRetryRotation(result, hasPending(), state.retries)
    if (retry) {
      state.retries += 1
      console.warn("[larpcode-auto-rotate] no working address yet; waiting chats stay paused, trying again in 3 minutes")
      state.retryWaiting = true
      let waited: "done" | "empty" | "cancelled"
      try {
        waited = await waitForRetry(gen)
      } finally {
        state.retryWaiting = false
      }
      if (waited === "cancelled") return
      if (waited === "empty") {
        settlePending(result.outcome, mode)
        return
      }
      continue
    }
    settlePending(result.outcome, mode)
    return
  }
}

function ensureController(ctx: ProbeContext): void {
  if (state.controller) return
  const gen = state.generation
  const run = runController(ctx, gen)
    .catch((error: unknown) => {
      console.warn(`[larpcode-auto-rotate] controller failed: ${String(error)}`)
      if (gen !== state.generation) return
      // Never leave chats waiting on a controller that is gone: release them
      // so their retry hooks fall through to the original provider error.
      state.rotationRequested = false
      state.retries = 0
      settlePending(undefined)
    })
    .finally(() => {
      if (state.controller === run) state.controller = undefined
      if (gen === state.generation && hasWork() && !state.controller) ensureController(ctx)
    })
  state.controller = run
}

function requestRotation(
  ctx: ProbeContext,
  sessionID: string,
  model: Model.Ref | undefined,
  resume: boolean,
  mode: RotationMode,
): void {
  const current = Date.now()
  pruneReady(current)
  pruneProbeDone(current)
  prunePending(current)
  pruneTurnLatch(current)
  pruneIpCooldown(current)
  if (model) state.probeModel = model
  const live = rotationMode(LarpcodeSettings.resolved(), getEgressSnapshot(), {
    allowRotating: state.roundActive,
  })
  if (live !== mode) {
    // A Direct request, a settings/snapshot mismatch, or a non-ready tunnel
    // must not start or rotate anything, and must not leave a stale waiter
    // that a retry hook could resume from.
    abandonWaiter(sessionID)
    return
  }
  if (inCooldown(current)) {
    // Do not queue another doomed rotation or leave chats waiting while a
    // WARP registration backoff or hourly cap is active.
    state.rotationRequested = false
    settlePending(undefined)
    return
  }
  if (resume && sessionID) {
    const existing = state.pending.get(sessionID)
    if (existing && existing.mode !== mode) abandonWaiter(sessionID)
    if (!state.pending.has(sessionID)) {
      state.ready.delete(sessionID)
      state.pending.set(sessionID, createWaiter(sessionID, mode))
    }
  }
  // Coalesce triggers that arrive while a rotation round or retry wait is
  // already running: waiting chats share the outcome and retries are not
  // reset. Without resume, queue at most one follow-up round.
  if (state.controller) {
    if (state.roundActive || state.retryWaiting) {
      if (!resume || !sessionID) state.rotationRequested = true
      return
    }
    state.rotationRequested = true
    return
  }
  state.rotationRequested = true
  state.retries = 0
  ensureController(ctx)
}

function isOpencodeURL(url: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase()
    return h === "opencode.ai" || h.endsWith(".opencode.ai")
  } catch {
    return false
  }
}

async function readBody(response: Response): Promise<string> {
  try {
    const clone = response.clone()
    return await clone.text()
  } catch {
    return ""
  }
}

const QUOTA_BODY = /FreeUsageLimitError/

/**
 * Decide how one auto-reset wave should recover. The live gate mirrors the
 * legacy waiter: Direct, a mismatched snapshot, a failed/stopped tunnel, or a
 * request that actually left Direct (loopback/private/non-Tor host) only
 * resets counters and never starts or rotates a tunnel. A tunnel that is
 * already starting/rotating is allowed to settle before the plan is chosen.
 */
function autoResetPlan(url: string): AutoResetPlan {
  const settings = LarpcodeSettings.resolved()
  if (!settings.autoRotate || settings.egress === "direct") return { kind: "counters" }
  const mode: RotationMode = settings.egress
  const snapshot = getEgressSnapshot()
  if (snapshot.mode !== mode) return { kind: "counters" }
  const decision = decideRoute(snapshot.mode, url, snapshot)
  if (!routeUsesEgress(mode, decision)) return { kind: "counters" }
  if (snapshot.phase === "ready" || snapshot.phase === "active") return { kind: "rotate", mode }
  if (snapshot.phase === "starting" || snapshot.phase === "rotating") return { kind: "wait" }
  return { kind: "counters" }
}

function pruneAutoResetState(now: number): void {
  const cutoff = now - Math.max(0, timing.autoWindowMs)
  for (const [id, at] of autoState.lastPromptAt) {
    if (at <= cutoff) autoState.lastPromptAt.delete(id)
  }
  const rootCutoff = now - Math.max(0, timing.autoWindowMs, timing.turnLatchMs)
  for (const [id, at] of autoState.recoveringRoots) {
    if (at <= rootCutoff) autoState.recoveringRoots.delete(id)
  }
  for (const [id, entry] of autoState.barrenStreaks) {
    if (entry.at <= rootCutoff) autoState.barrenStreaks.delete(id)
  }
  for (const [id, entry] of autoState.lastResumedIps) {
    if (entry.at <= rootCutoff) autoState.lastResumedIps.delete(id)
  }
  const cooldownMs = Math.max(0, timing.autoCompactCooldownMs)
  for (const [id, at] of autoState.compactAttempts) {
    if (now - at >= cooldownMs) autoState.compactAttempts.delete(id)
  }
  while (autoState.waveWindow.length > 0 && autoState.waveWindow[0]! <= cutoff) autoState.waveWindow.shift()
}

function autoResetWindowExhausted(now: number): boolean {
  pruneAutoResetState(now)
  return autoState.waveWindow.length >= Math.max(1, timing.autoMaxWavesPerWindow)
}

/** Extract an explicit, replay-stable event identifier from a hook event, if one is supplied. */
function autoResetEventKey(event: unknown): string | undefined {
  if (!event || typeof event !== "object") return undefined
  const record = event as Record<string, unknown>
  for (const field of ["eventID", "eventId", "eventKey", "key", "id"] as const) {
    const value = record[field]
    if (typeof value === "string" && value.trim()) return `${field}:${value.trim()}`
    if (typeof value === "number" && Number.isFinite(value)) return `${field}:${value}`
  }
  return undefined
}

function rememberAutoResetEventKey(key: string): void {
  // Bound the explicit-key memory so a long-running app cannot grow it forever.
  if (autoState.seenEventKeys.size >= 4096) {
    const oldest = autoState.seenEventKeys.values().next().value
    if (oldest !== undefined) autoState.seenEventKeys.delete(oldest)
  }
  autoState.seenEventKeys.add(key)
}

/**
 * Entry point from the http.response hook. Admission is deliberately cheap:
 * one delivered response/event object (or explicit event key) is admitted at
 * most once, a spent rolling window is logged and ignored, anything else gets
 * a unique event id and is queued with its arrival time for the single
 * in-flight wave loop. A genuinely new free-limit event that lands while a
 * wave is running stays queued and is drained in order afterwards.
 */
function scheduleAutoReset(
  ctx: ProbeContext,
  services: AutoResetServices,
  sessionID: string,
  url: string,
  event: object,
): void {
  const now = Date.now()
  pruneAutoResetState(now)
  const response = (event as { readonly response?: unknown }).response
  const explicitKey = autoResetEventKey(event)
  const markSeen = () => {
    autoState.seenEvents.add(event)
    if (response && typeof response === "object") autoState.seenResponses.add(response)
    if (explicitKey) rememberAutoResetEventKey(explicitKey)
  }
  if (autoState.seenEvents.has(event)) {
    writeDiag(`[auto-reset] duplicate event ignored session=${sessionID} key=${explicitKey ?? "object"}`)
    return
  }
  if (response && typeof response === "object" && autoState.seenResponses.has(response)) {
    markSeen()
    writeDiag(`[auto-reset] duplicate event ignored session=${sessionID} key=${explicitKey ?? "response"}`)
    return
  }
  if (explicitKey && autoState.seenEventKeys.has(explicitKey)) {
    markSeen()
    writeDiag(`[auto-reset] duplicate event ignored session=${sessionID} key=${explicitKey}`)
    return
  }
  // Mark delivery identity before the window check so a replay of the same
  // response can never be admitted later once the rolling window resets.
  markSeen()
  if (autoResetWindowExhausted(now)) {
    writeDiag(
      `[auto-reset] wave window exhausted max=${Math.max(1, timing.autoMaxWavesPerWindow)} window_ms=${Math.max(0, timing.autoWindowMs)} session=${sessionID}`,
    )
    return
  }
  const id = `auto-${++autoState.eventSeq}-${now}`
  autoState.queue.push({ id, sessionID, url, at: now })
  writeDiag(`[auto-reset] event queued id=${id} session=${sessionID}`)
  startAutoResetLoop(ctx, services)
}

function startAutoResetLoop(ctx: ProbeContext, services: AutoResetServices): void {
  if (autoState.running) return
  autoState.running = true
  const gen = autoState.generation
  void runAutoResetLoop(ctx, services, gen)
}

function autoResetReset(services: AutoResetServices) {
  return resetUsageAndRotate({
    db: services.db,
    // Only the legacy controller state resets here; clearing autoState would advance its generation and cancel the active wave from inside itself.
    afterCounters: clearAutoRotateState,
    burnCurrent: false,
    rotate: false,
    manual: false,
  })
}

async function runAutoResetLoop(ctx: ProbeContext, services: AutoResetServices, gen: number): Promise<void> {
  try {
    while (gen === autoState.generation) {
      if (autoState.queue.length === 0) return
      // One wave at a time: triggers that land during a pass stay queued and
      // are drained by a follow-up pass after the wave cooldown elapses.
      const wait = autoState.waveCooldownUntil - Date.now()
      if (wait > 0) {
        const cancelled = await cancellableSleep(wait)
        if (gen !== autoState.generation) return
        if (cancelled) continue
      }
      const at = Date.now()
      if (autoResetWindowExhausted(at)) {
        writeDiag(
          `[auto-reset] wave window exhausted max=${Math.max(1, timing.autoMaxWavesPerWindow)} window_ms=${Math.max(0, timing.autoWindowMs)}`,
        )
        autoState.queue.length = 0
        return
      }
      const queued = autoState.queue.splice(0, autoState.queue.length)
      if (queued.length === 0) continue
      const batch: AutoResetTrigger[] = []
      for (const trigger of queued) {
        if (isStaleAutoResetTrigger(trigger)) {
          writeDiag(`[auto-reset] stale trigger skipped id=${trigger.id} session=${trigger.sessionID}`)
          continue
        }
        batch.push(trigger)
      }
      if (batch.length === 0) continue
      autoState.waveWindow.push(at)
      let retryAfterMs = 0
      try {
        const result = await runAutoResetPass(ctx, services, gen, batch)
        if (gen !== autoState.generation) return
        const value = result?.retryAfterMs
        if (typeof value === "number" && Number.isFinite(value) && value > 0) retryAfterMs = value
      } catch (error) {
        console.warn(`[larpcode-auto-rotate] auto reset wave failed: ${String(error)}`)
        writeDiag(`[auto-reset] wave error=${sanitizeDiagValue(String(error))}`)
      }
      // A rate-limit outcome (hourly cap, registration backoff) pushes the next
      // queued wave out by at least the remaining retry window instead of
      // spinning another rotation in the same pass.
      autoState.waveCooldownUntil =
        Date.now() + Math.max(0, timing.autoWaveCooldownMs, retryAfterMs)
    }
  } catch (error) {
    console.warn(`[larpcode-auto-rotate] auto reset loop failed: ${String(error)}`)
    writeDiag(`[auto-reset] loop error=${sanitizeDiagValue(String(error))}`)
  } finally {
    // clearAutoResetState()/gen change resets `running` itself; only the
    // owning generation may touch it here.
    if (gen === autoState.generation) autoState.running = false
  }
}

function sanitizeDiagValue(value: string | undefined): string {
  if (!value) return "none"
  return value.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 240) || "none"
}

/** Which tunnel a hybrid snapshot is actually serving opencode.ai through. */
function hybridServingTunnel(snapshot: EgressSnapshot): TunnelKind | undefined {
  if (snapshot.mode !== "hybrid") return undefined
  const route = snapshot.lastRequest?.route
  if (route === "warp" || route === "psiphon" || route === "lantern" || route === "tor") return route
  const exit = canonicalEgressIdentity(snapshot.exitIp)
  const endpoints: Array<{ tunnel: TunnelKind; ip?: string; url?: string }> = [
    { tunnel: "warp", ip: canonicalEgressIdentity(snapshot.warp?.exitIp), url: snapshot.warp?.httpUrl },
    { tunnel: "psiphon", ip: canonicalEgressIdentity(snapshot.psiphon?.exitIp), url: snapshot.psiphon?.httpUrl },
    { tunnel: "lantern", ip: canonicalEgressIdentity(snapshot.lantern?.exitIp), url: snapshot.lantern?.httpUrl },
    { tunnel: "tor", ip: canonicalEgressIdentity(snapshot.tor?.exitIp), url: snapshot.tor?.httpUrl },
  ]
  if (exit) {
    const match = endpoints.find((entry) => entry.ip === exit)
    if (match) return match.tunnel
  }
  return endpoints.find((entry) => entry.url)?.tunnel ?? "warp"
}

async function autoResetRotateUntilClear(
  ctx: ProbeContext,
  url: string,
  mode: RotationMode,
  gen: number,
): Promise<AutoResetRotationResult> {
  const maxAttempts = Math.max(1, Math.floor(timing.autoRotateMaxAttempts))
  const model = state.probeModel ?? Model.Ref.parse(PROBE_MODEL)
  const retryDelayMs = Math.max(0, timing.autoRotateRetryDelayMs)
  // Only Hybrid has a second live tunnel to fail over to: a route that keeps
  // failing or answering "limit" hands over to the other tunnel under Auto.
  // Single-route WARP/Tor has nowhere to move, so it keeps its whole budget.
  const autoRoute = mode === "hybrid" && LarpcodeSettings.resolved().autoRotate
  let egress: RotationOutcome | undefined
  let probe: ProbeState | undefined
  let rounds = 0
  let step: string | undefined
  let error: string | undefined
  let fails = 0
  let limitStreak = 0
  const seen = new Set<string>()
  const initialSnapshot = getEgressSnapshot()
  const initial = canonicalEgressIdentity(initialSnapshot.exitIp)
  if (initial) seen.add(initial)
  let servingTunnel = hybridServingTunnel(initialSnapshot)

  // The address that hit the limit is spent before the first rotation attempt.
  burnCurrentEgressIp("quota limit")

  const stoppedResult = (): AutoResetRotationResult => ({
    ...(egress ? { egress } : {}),
    ...(probe ? { probe } : {}),
    rounds,
    recovered: false,
    stopped: true,
    ...(step ? { step } : {}),
    ...(error ? { error } : {}),
  })
  const waitRetry = async (): Promise<boolean> => {
    if (retryDelayMs <= 0) return gen === autoState.generation
    const cancelled = await cancellableSleep(retryDelayMs)
    return !cancelled && gen === autoState.generation
  }
  /** Hand over to the other hybrid tunnel when the serving route is spent. */
  const failoverIfSpent = (): boolean => {
    if (!autoRoute || !routeIsSpent(fails, limitStreak, autoRoute)) return false
    if (mode !== "hybrid" || !servingTunnel) return false
    const spent = servingTunnel
    const snapshot = getEgressSnapshot()
    const available = {
      warp: Boolean(snapshot.warp?.httpUrl),
      psiphon: Boolean(snapshot.psiphon?.httpUrl),
      lantern: Boolean(snapshot.lantern?.httpUrl),
      tor: Boolean(snapshot.tor?.httpUrl),
    }
    servingTunnel = failoverHybridTunnel(
      spent,
      "opencode.ai",
      HYBRID_SPENT_MS,
      Date.now(),
      Object.values(available).some(Boolean) ? available : undefined,
    )
    writeDiag(`[auto-reset] failover from=${spent} to=${servingTunnel} reason=route-spent`)
    fails = 0
    limitStreak = 0
    return true
  }

  while (rounds < maxAttempts) {
    if (gen !== autoState.generation) return stoppedResult()
    const plan = autoResetPlan(url)
    if (plan.kind !== "rotate" || plan.mode !== mode) return stoppedResult()
    rounds += 1
    // rotateEgress uses blue/green candidate verification and only adopts after
    // the replacement tunnel is healthy; it also registers a fresh identity.
    // Only the first recovery attempt may bypass a WARP registration cooldown.
    const outcome = await safeRotate(mode, rounds === 1)
    egress = outcome
    step = outcome.step
    error = outcome.error
    if (mode === "hybrid" && outcome.servingTunnel) servingTunnel = outcome.servingTunnel
    if (gen !== autoState.generation) return stoppedResult()
    if (outcome.status === "failed") {
      if (outcome.step === "mode" || outcome.step === "cancelled") return stoppedResult()
      if (outcome.step === "rate-limit" || outcome.retryAfterMs !== undefined) {
        // Hourly cap or registration backoff: report the wait to the wave loop
        // instead of burning the remaining budget against the same limit.
        return {
          egress,
          ...(probe ? { probe } : {}),
          rounds,
          recovered: false,
          ...(outcome.retryAfterMs !== undefined ? { retryAfterMs: outcome.retryAfterMs } : {}),
          ...(step ? { step } : {}),
          ...(error ? { error } : {}),
        }
      }
      fails += 1
      limitStreak = 0
      probe = "failed"
      const failedOver = failoverIfSpent()
      if (rounds >= maxAttempts) break
      if (!failedOver && !(await waitRetry())) return stoppedResult()
      continue
    }
    if (outcome.status === "same_ip" || outcome.status === "unverified") {
      // No fresh address was proven. A same-IP result means the spent exit is
      // still in use; unverified means the replacement route was not proven.
      const sameIdentity = canonicalEgressIdentity(outcome.ip_after ?? outcome.ip_before)
      if (sameIdentity) seen.add(sameIdentity)
      fails += 1
      limitStreak = 0
      probe = outcome.status === "unverified" ? "failed" : "limit"
      const failedOver = failoverIfSpent()
      if (rounds >= maxAttempts) break
      if (!failedOver && !(await waitRetry())) return stoppedResult()
      continue
    }
    const ip = outcome.ip_after ?? getEgressSnapshot().exitIp ?? ""
    const identity = canonicalEgressIdentity(ip)
    if (!identity) {
      // A missing externally observed IP is not a successful recovery.
      fails += 1
      limitStreak = 0
      probe = "failed"
      const failedOver = failoverIfSpent()
      if (rounds >= maxAttempts) break
      if (!failedOver && !(await waitRetry())) return stoppedResult()
      continue
    }
    if (seen.has(identity) || isBurnedIp(identity)) {
      seen.add(identity)
      fails += 1
      limitStreak = 0
      probe = "limit"
      const failedOver = failoverIfSpent()
      if (rounds >= maxAttempts) break
      if (!failedOver && !(await waitRetry())) return stoppedResult()
      continue
    }
    if (timing.probeMode === "none") {
      // Opt-out path (LARPCODE_AUTO_ROTATE_PROBE=0): verify readiness and the
      // changed exit (plus the WARP trace for WARP/Hybrid-WARP) without spending
      // a probe chat request. `seen` must not contain the candidate yet, or the
      // trace check would reject the address it is verifying.
      const verified = await verifyRotatedAddress(mode, outcome, seen, gen, () => autoState.generation)
      if (gen !== autoState.generation || verified.stopped === true) {
        probe = "stopped"
        return stoppedResult()
      }
      if (verified.ok) {
        seen.add(identity)
        seen.add(verified.ip)
        writeDiag(
          `[auto-reset] verified mode=${mode} ip=${verified.ip} serving=${servingTunnel ?? mode} rounds=${rounds}`,
        )
        return { egress, probe: "unknown", rounds, recovered: true }
      }
      seen.add(identity)
      writeDiag(`[auto-reset] verify-failed mode=${mode} ip=${identity} reason=${verified.reason}`)
      const failedVerify: RotationOutcome = {
        ...outcome,
        status: "failed",
        step: "verify",
        error: verified.reason,
      }
      egress = failedVerify
      step = failedVerify.step
      error = failedVerify.error
      fails += 1
      limitStreak = 0
      probe = "failed"
      const failedOver = failoverIfSpent()
      if (rounds >= maxAttempts) break
      if (!failedOver && !(await waitRetry())) return stoppedResult()
      continue
    }
    seen.add(identity)
    const result = await probeState(ctx, model, state.generation, ip)
    if (gen !== autoState.generation) {
      return {
        egress,
        ...(result.state ? { probe: result.state } : {}),
        rounds,
        recovered: false,
        stopped: true,
        ...(step ? { step } : {}),
        ...(error ? { error } : {}),
      }
    }
    if (result.state === "stopped") {
      probe = "stopped"
      return stoppedResult()
    }
    probe = result.state
    if (result.state === "ok") {
      return { egress, probe: "ok", rounds, recovered: true }
    }
    if (result.state === "limit") {
      // Still limited on the fresh address: burn it. The probe chat is reused
      // across addresses; probeOnce drops it only when two addresses report the
      // same back-at time (the chat itself is limited).
      burnEgressIp(ip, "quota limit", mode)
      fails = 0
      limitStreak += 1
      const failedOver = failoverIfSpent()
      if (rounds >= maxAttempts) break
      if (!failedOver && !(await waitRetry())) return stoppedResult()
      continue
    }
    // failed / unknown / retry: never treat an unanswered or errored probe as
    // success. Count it as a route failure so Hybrid can fail over.
    fails += 1
    limitStreak = 0
    const failedOver = failoverIfSpent()
    if (rounds >= maxAttempts) break
    if (!failedOver && !(await waitRetry())) return stoppedResult()
  }
  return {
    ...(egress ? { egress } : {}),
    ...(probe ? { probe } : {}),
    rounds,
    recovered: false,
    ...(step ? { step } : {}),
    ...(error ? { error } : {}),
  }
}

type AutoResetPassResult = { readonly retryAfterMs?: number }

type AutoCompactOutcome = "skipped" | "succeeded" | "failed-limit" | "failed-other" | "still-running"

type CompactionObservation = {
  readonly found: boolean
  readonly status?: "running" | "failed-limit" | "failed-other" | "succeeded"
}

function messageRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined
}

function messageInfo(raw: unknown): Record<string, unknown> | undefined {
  const record = messageRecord(raw)
  return record ? messageRecord(record.info) ?? record : undefined
}

function messageType(message: Record<string, unknown>): string {
  return typeof message.type === "string" ? message.type : typeof message.role === "string" ? message.role : ""
}

function isAutoResumeMarker(message: Record<string, unknown>, text: string): boolean {
  if (messageRecord(message.metadata)?.autoResume === true) return true
  return text.trim().toLowerCase() === AUTO_PROMPT_TEXT
}

function assistantHasOutput(raw: Record<string, unknown>, message: Record<string, unknown>): boolean {
  const parts = Array.isArray(message.content)
    ? message.content
    : Array.isArray(raw.parts)
      ? raw.parts
      : null
  const tokens = messageRecord(message.tokens)
  const output =
    (typeof tokens?.output === "number" ? tokens.output : 0) +
    (typeof tokens?.reasoning === "number" ? tokens.reasoning : 0)
  const hasContent =
    parts !== null &&
    parts.some((item) => {
      const part = messageRecord(item)
      if (!part) return false
      const type = typeof part.type === "string" ? part.type : ""
      return (
        type === "tool" ||
        ((type === "text" || type === "reasoning") && typeof part.text === "string" && part.text.trim().length > 0)
      )
    })
  const hasText = typeof message.text === "string" && message.text.trim().length > 0
  return output > 0 || hasContent || hasText
}

/**
 * Find the oldest trailing auto-resume/free-limit row to revert. A failed
 * assistant or idle row carrying a free-limit error is reverted together with
 * any trailing visible "continue" messages that followed it.
 */
export function findTrailingFreeLimitErrorId(messages: ReadonlyArray<unknown>): string | null {
  let earliest: string | null = null
  let sawFreeLimit = false
  for (let index = messages.length - 1; index >= 0; index--) {
    const raw = messageRecord(messages[index])
    if (!raw) break
    const message = messageInfo(raw)
    if (!message) break
    const type = messageType(message)
    const rawText = typeof message.text === "string" ? message.text.trim() : ""
    const text = rawText.toLowerCase()

    if (type === "user") {
      const hasExtras =
        (Array.isArray(message.files) && message.files.length > 0) ||
        (Array.isArray(message.agents) && message.agents.length > 0) ||
        (Array.isArray(message.skills) && message.skills.length > 0)
      if (text === AUTO_PROMPT_TEXT && !hasExtras && sawFreeLimit) {
        if (typeof message.id === "string" && message.id.length > 0) earliest = message.id
        continue
      }
      break
    }

    if (type === "synthetic") {
      if (isAutoResumeMarker(message, rawText) && sawFreeLimit) {
        if (typeof message.id === "string" && message.id.length > 0) earliest = message.id
        continue
      }
      break
    }

    if (type === "assistant") {
      if (assistantHasOutput(raw, message)) break
      if (isFreeLimitCompactionError(message.error)) {
        sawFreeLimit = true
        if (typeof message.id === "string" && message.id.length > 0) earliest = message.id
        continue
      }
      break
    }

    if (type === "idle") {
      if (isFreeLimitCompactionError(message.error)) {
        sawFreeLimit = true
        if (typeof message.id === "string" && message.id.length > 0) earliest = message.id
        continue
      }
      break
    }

    if (type === "system") continue
    break
  }
  return sawFreeLimit ? earliest : null
}

/**
 * Find the oldest trailing auto-resume row followed only by failed/barren turns
 * and no assistant output. Reverting from that marker removes the
 * synthetic/legacy "continue" rows that made a chat look full of retries.
 */
export function findTrailingBarrenResumeId(messages: ReadonlyArray<unknown>): string | null {
  let earliest: string | null = null
  let sawFailure = false
  for (let index = messages.length - 1; index >= 0; index--) {
    const raw = messageRecord(messages[index])
    if (!raw) break
    const message = messageInfo(raw)
    if (!message) break
    const type = messageType(message)
    const rawText = typeof message.text === "string" ? message.text.trim() : ""
    const text = rawText.toLowerCase()

    if (type === "user") {
      const hasExtras =
        (Array.isArray(message.files) && message.files.length > 0) ||
        (Array.isArray(message.agents) && message.agents.length > 0) ||
        (Array.isArray(message.skills) && message.skills.length > 0)
      if (text === AUTO_PROMPT_TEXT && !hasExtras) {
        if (!sawFailure) break
        if (typeof message.id === "string" && message.id.length > 0) earliest = message.id
        continue
      }
      break
    }

    if (type === "synthetic") {
      if (isAutoResumeMarker(message, rawText) && typeof message.id === "string" && message.id.length > 0) {
        earliest = message.id
        continue
      }
      break
    }

    if (type === "assistant") {
      if (assistantHasOutput(raw, message)) break
      const error = message.error
      const retry = message.retry
      const failed =
        (error !== undefined && error !== null && error !== false) ||
        (retry !== undefined && retry !== null && retry !== false) ||
        message.finish === "error"
      if (failed) {
        sawFailure = true
        continue
      }
      break
    }

    if (type === "idle") {
      const error = message.error
      if (message.outcome === "failed" || (error !== undefined && error !== null && error !== false)) {
        sawFailure = true
        continue
      }
      break
    }

    if (type === "system") continue
    break
  }
  return earliest
}

function hasTrailingPendingAutoResume(messages: ReadonlyArray<unknown>): boolean {
  for (let index = messages.length - 1; index >= 0; index--) {
    const raw = messageRecord(messages[index])
    if (!raw) return false
    const message = messageInfo(raw)
    if (!message) return false
    const type = messageType(message)
    if (type === "system") continue
    if (type === "synthetic") {
      const text = typeof message.text === "string" ? message.text.trim() : ""
      return isAutoResumeMarker(message, text)
    }
    return false
  }
  return false
}

function barrenResumeHitLimit(messages: ReadonlyArray<unknown>, targetID: string): boolean {
  const index = messages.findIndex((raw) => messageInfo(raw)?.id === targetID)
  if (index < 0) return false
  for (let cursor = index + 1; cursor < messages.length; cursor++) {
    const message = messageInfo(messages[cursor])
    if (!message) continue
    const type = messageType(message)
    if ((type === "assistant" || type === "idle") && isFreeLimitCompactionError(message.error)) return true
  }
  return false
}

function trailingFailedCompactionHitLimit(messages: ReadonlyArray<unknown>): boolean {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messageInfo(messages[index])
    if (!message) return false
    const type = messageType(message)
    if (type === "idle" || type === "system") continue
    if (type === "compaction") {
      const failed = message.status === "failed" || (message.error !== undefined && message.error !== null)
      return failed && isFreeLimitCompactionError(message.error)
    }
    return false
  }
  return false
}

type CleanTrailingRetriesResult = {
  readonly outcome: "ok" | "failed" | "cancelled"
  readonly reverted: boolean
  readonly pendingResume: boolean
  readonly burnedAfterResume: boolean
  readonly failedCompaction: boolean
}

const CLEAN_FAILED: CleanTrailingRetriesResult = {
  outcome: "failed",
  reverted: false,
  pendingResume: false,
  burnedAfterResume: false,
  failedCompaction: false,
}

/**
 * Clean trailing barren retry/free-limit rows before resuming a chat. When
 * the tail is a chain of failed turns and old "continue" rows (visible legacy
 * prompts or synthetic auto-resumes), revert from the oldest such marker so the
 * chat stays clean.
 */
async function cleanTrailingRetries(
  ctx: ProbeContext,
  sessionID: string,
  gen: number,
): Promise<CleanTrailingRetriesResult> {
  if (gen !== autoState.generation) {
    return { outcome: "cancelled", reverted: false, pendingResume: false, burnedAfterResume: false, failedCompaction: false }
  }
  const contextResult = await runSessionEffect(() =>
    ctx.session.context({ sessionID: Session.ID.make(sessionID) }),
  )
  if (gen !== autoState.generation) {
    return { outcome: "cancelled", reverted: false, pendingResume: false, burnedAfterResume: false, failedCompaction: false }
  }
  if (!contextResult.ok) return CLEAN_FAILED
  const ordered = Array.isArray(contextResult.value) ? contextResult.value : []
  if (ordered.length === 0) {
    return { outcome: "ok", reverted: false, pendingResume: false, burnedAfterResume: false, failedCompaction: false }
  }

  const failedCompaction = trailingFailedCompactionHitLimit(ordered)
  const pendingResume = hasTrailingPendingAutoResume(ordered)
  const barrenTarget = findTrailingBarrenResumeId(ordered)
  const burnedAfterResume = barrenTarget ? barrenResumeHitLimit(ordered, barrenTarget) : false
  const limitTarget = findTrailingFreeLimitErrorId(ordered)
  const targets: string[] = []
  if (limitTarget) targets.push(limitTarget)
  if (barrenTarget && !targets.includes(barrenTarget)) targets.push(barrenTarget)
  if (targets.length === 0) {
    return { outcome: "ok", reverted: false, pendingResume, burnedAfterResume: false, failedCompaction }
  }

  let stagedID: string | undefined
  for (const candidate of targets) {
    if (gen !== autoState.generation) {
      return { outcome: "cancelled", reverted: false, pendingResume, burnedAfterResume: false, failedCompaction }
    }
    const staged = await runSessionEffect(() =>
      ctx.session.revert.stage({
        sessionID: Session.ID.make(sessionID),
        messageID: SessionMessage.ID.make(candidate),
        files: false,
      }),
    )
    if (gen !== autoState.generation) {
      if (staged.ok) {
        await runSessionEffect(() => ctx.session.revert.clear({ sessionID: Session.ID.make(sessionID) }))
      }
      return { outcome: "cancelled", reverted: false, pendingResume, burnedAfterResume: false, failedCompaction }
    }
    if (staged.ok) {
      stagedID = candidate
      break
    }
  }
  if (!stagedID) {
    return { outcome: "failed", reverted: false, pendingResume, burnedAfterResume: false, failedCompaction }
  }
  const committed = await runSessionEffect(() =>
    ctx.session.revert.commit({ sessionID: Session.ID.make(sessionID) }),
  )
  if (!committed.ok || gen !== autoState.generation) {
    if (gen === autoState.generation) {
      await runSessionEffect(() => ctx.session.revert.clear({ sessionID: Session.ID.make(sessionID) }))
    }
    return { outcome: "failed", reverted: false, pendingResume, burnedAfterResume: false, failedCompaction }
  }
  return { outcome: "ok", reverted: true, pendingResume: false, burnedAfterResume, failedCompaction }
}

function messageTokensTotal(message: Record<string, unknown>): number {
  const tokens = messageRecord(message.tokens)
  if (!tokens) return 0
  const cache = messageRecord(tokens.cache)
  const count = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
  return count(tokens.input) + count(cache?.read) + count(cache?.write)
}

/**
 * Whether the session has uncompacted context worth compacting before another
 * same-IP resume. Completed/running compactions and contexts below the minimum
 * token count are skipped; failed compaction rows do not count as compacted.
 */
export function sessionNeedsCompact(messages: ReadonlyArray<unknown>, minTokens: number): number | undefined {
  if (!(minTokens > 0)) return undefined
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messageRecord(messages[index])
    if (!message) continue
    const type = typeof message.type === "string" ? message.type : ""
    if (type === "idle" || type === "synthetic") continue
    if (type === "compaction") {
      if (message.status === "failed") continue
      return undefined
    }
    if (type === "assistant") {
      const tokens = messageTokensTotal(message)
      if (tokens <= 0) continue
      return tokens >= minTokens ? tokens : undefined
    }
  }
  return undefined
}

function isFreeLimitCompactionError(error: unknown): boolean {
  const record = messageRecord(error)
  if (!record) return false
  const type = typeof record.type === "string" ? record.type.toLowerCase() : ""
  if (isFreePoolLimit(type) || type.includes("free-limit") || type.includes("shared-pool-limit")) return true
  const name = typeof record.name === "string" ? record.name.toLowerCase() : ""
  if (name.includes("freeusagelimit")) return true
  const data = messageRecord(record.data)
  const text = `${typeof record.message === "string" ? record.message : ""} ${
    typeof data?.message === "string" ? data.message : ""
  }`.toLowerCase()
  return (
    text.includes("free usage limit") ||
    text.includes("free limit") ||
    text.includes("free-limit") ||
    text.includes("rate limit") ||
    text.includes("too many requests")
  )
}

function observeCompaction(messages: unknown, inputID: string): CompactionObservation {
  if (!Array.isArray(messages)) return { found: false }
  for (const raw of messages) {
    const message = messageRecord(raw)
    if (!message || message.type !== "compaction" || message.id !== inputID) continue
    if (message.status === "completed") return { found: true, status: "succeeded" }
    if (message.status === "failed") {
      return {
        found: true,
        status: isFreeLimitCompactionError(message.error) ? "failed-limit" : "failed-other",
      }
    }
    return { found: true, status: "running" }
  }
  return { found: false }
}

function compactionModeValid(url: string, mode: RotationMode): boolean {
  const plan = autoResetPlan(url)
  return plan.kind === "rotate" && plan.mode === mode
}

type IdleWait = "idle" | "busy" | "stopped" | "mode"

async function waitForCompactionIdle(
  services: AutoResetServices,
  root: string,
  url: string,
  mode: RotationMode,
  gen: number,
): Promise<IdleWait> {
  let active = await readActiveSessions(services)
  if (gen !== autoState.generation) return "stopped"
  if (!active.has(root)) return "idle"
  if (!compactionModeValid(url, mode)) return "mode"
  const waitMs = Math.max(0, timing.autoSettleWaitMs)
  if (waitMs <= 0) return "busy"
  const pollMs = Math.max(1, timing.autoSettlePollMs)
  const deadline = Date.now() + waitMs
  while (true) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) return "busy"
    const cancelled = await cancellableSleep(Math.min(pollMs, remaining))
    if (cancelled || gen !== autoState.generation) return "stopped"
    if (!compactionModeValid(url, mode)) return "mode"
    active = await readActiveSessions(services)
    if (gen !== autoState.generation) return "stopped"
    if (!active.has(root)) return "idle"
  }
}

async function revertFailedCompaction(
  ctx: ProbeContext,
  services: AutoResetServices,
  root: string,
  compactionID: string,
  gen: number,
): Promise<boolean> {
  if (gen !== autoState.generation) return false
  const active = await readActiveSessions(services)
  if (gen !== autoState.generation || active.has(root)) return false
  const contextResult = await runSessionEffect(() =>
    ctx.session.context({ sessionID: Session.ID.make(root) }),
  )
  if (gen !== autoState.generation || !contextResult.ok) return false
  const messages = Array.isArray(contextResult.value) ? contextResult.value : []
  const index = messages.findIndex((raw) => messageRecord(raw)?.id === compactionID)
  if (index < 0) return false
  const row = messageRecord(messages[index])
  if (!row || row.type !== "compaction" || row.status !== "failed") return false
  if (index !== messages.length - 1) {
    // Committing a revert boundary deletes that row and everything after it.
    // Never risk newer user/assistant history: only remove a trailing failed row.
    writeDiag(`[auto-reset] compact revert skipped session=${root} reason=not-last`)
    return false
  }
  const sessionID = Session.ID.make(root)
  let staged = false
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (gen !== autoState.generation) return false
    const stagedResult = await runSessionEffect(() =>
      ctx.session.revert.stage({
        sessionID,
        messageID: SessionMessage.ID.make(compactionID),
        files: false,
      }),
    )
    if (gen !== autoState.generation) {
      if (stagedResult.ok) await clearStagedCompactionRevert(ctx, root)
      return false
    }
    if (stagedResult.ok) {
      staged = true
      break
    }
    const cancelled = await cancellableSleep(Math.max(1, Math.min(timing.autoCompactPollMs, 1_000)))
    if (cancelled || gen !== autoState.generation) return false
  }
  if (!staged) return false
  const committed = await runSessionEffect(() => ctx.session.revert.commit({ sessionID }))
  if (!committed.ok || gen !== autoState.generation) {
    await clearStagedCompactionRevert(ctx, root)
    return false
  }
  writeDiag(`[auto-reset] compact reverted session=${root} row=${compactionID}`)
  return true
}

async function clearStagedCompactionRevert(ctx: ProbeContext, root: string): Promise<void> {
  await runSessionEffect(() =>
    ctx.session.revert.clear({ sessionID: Session.ID.make(root) }),
  )
}

async function maybeAutoCompactRoot(
  ctx: ProbeContext,
  services: AutoResetServices,
  target: { readonly root: string; readonly url: string; readonly mode: RotationMode },
  gen: number,
): Promise<AutoCompactOutcome> {
  const { root, url, mode } = target
  if (gen !== autoState.generation) return "skipped"
  const minTokens = timing.autoCompactMinTokens
  if (!(minTokens > 0)) return "skipped"
  const cooldownMs = Math.max(0, timing.autoCompactCooldownMs)
  const lastAttempt = autoState.compactAttempts.get(root)
  if (cooldownMs > 0 && lastAttempt !== undefined && Date.now() - lastAttempt < cooldownMs) {
    writeDiag(`[auto-reset] compact skipped session=${root} reason=cooldown`)
    return "skipped"
  }
  if (!compactionModeValid(url, mode)) {
    writeDiag(`[auto-reset] compact skipped session=${root} reason=mode`)
    return "skipped"
  }
  const idle = await waitForCompactionIdle(services, root, url, mode, gen)
  if (idle === "stopped") return "skipped"
  if (idle === "mode") {
    writeDiag(`[auto-reset] compact skipped session=${root} reason=mode`)
    return "skipped"
  }
  if (idle === "busy") {
    writeDiag(`[auto-reset] compact skipped session=${root} reason=session-active`)
    return "skipped"
  }
  const before = await runSessionEffect(() =>
    ctx.session.context({ sessionID: Session.ID.make(root) }),
  )
  if (gen !== autoState.generation) return "skipped"
  if (!before.ok) {
    writeDiag(`[auto-reset] compact skipped session=${root} reason=context`)
    return "skipped"
  }
  const tokens = sessionNeedsCompact(Array.isArray(before.value) ? before.value : [], minTokens)
  if (tokens === undefined) {
    writeDiag(`[auto-reset] compact skipped session=${root} reason=no-context`)
    return "skipped"
  }
  if (!compactionModeValid(url, mode)) {
    writeDiag(`[auto-reset] compact skipped session=${root} reason=mode`)
    return "skipped"
  }
  autoState.compactAttempts.set(root, Date.now())
  const inputID = SessionMessage.ID.create()
  const started = await runSessionEffect(() =>
    ctx.session.compact({ sessionID: Session.ID.make(root), id: inputID }),
  )
  if (gen !== autoState.generation) return "skipped"
  if (!started.ok) {
    // The request never reached the inbox; clear the cooldown so a later limit
    // can retry without waiting five minutes for a compaction that never ran.
    autoState.compactAttempts.delete(root)
    writeDiag(`[auto-reset] compact session=${root} outcome=request-failed tokens=${tokens}`)
    return "failed-other"
  }
  const delay = Math.max(0, timing.autoCompactStartDelayMs)
  if (delay > 0) {
    const cancelled = await cancellableSleep(delay)
    if (cancelled || gen !== autoState.generation) return "skipped"
  }
  const waitMs = Math.max(0, timing.autoCompactWaitMs)
  const pollMs = Math.max(1, timing.autoCompactPollMs)
  const deadline = Date.now() + waitMs
  let observed: CompactionObservation = { found: false }
  let stillRunning = false
  let modeAborted = false
  while (true) {
    if (gen !== autoState.generation) return "skipped"
    if (!compactionModeValid(url, mode)) {
      modeAborted = true
      break
    }
    const read = await runSessionEffect(() =>
      ctx.session.context({ sessionID: Session.ID.make(root) }),
    )
    if (gen !== autoState.generation) return "skipped"
    if (read.ok) {
      observed = observeCompaction(read.value, inputID)
      if (
        observed.status === "succeeded" ||
        observed.status === "failed-limit" ||
        observed.status === "failed-other"
      )
        break
    }
    const active = await readActiveSessions(services)
    if (gen !== autoState.generation) return "skipped"
    if (!active.has(root)) break
    if (Date.now() >= deadline) {
      stillRunning = true
      break
    }
    const cancelled = await cancellableSleep(Math.max(1, Math.min(pollMs, deadline - Date.now())))
    if (cancelled || gen !== autoState.generation) return "skipped"
  }
  if (modeAborted) {
    autoState.compactAttempts.delete(root)
    writeDiag(`[auto-reset] compact session=${root} outcome=aborted reason=mode`)
    return "skipped"
  }
  if (!observed.status || observed.status === "running" || !observed.found) {
    if (!stillRunning) {
      const settleMs = Math.max(0, timing.autoCompactSettleMs)
      const settleDeadline = Date.now() + settleMs
      while (!observed.status || observed.status === "running" || !observed.found) {
        if (gen !== autoState.generation) return "skipped"
        if (!compactionModeValid(url, mode)) {
          modeAborted = true
          break
        }
        const read = await runSessionEffect(() =>
          ctx.session.context({ sessionID: Session.ID.make(root) }),
        )
        if (gen !== autoState.generation) return "skipped"
        if (read.ok) {
          observed = observeCompaction(read.value, inputID)
          if (
            observed.status === "succeeded" ||
            observed.status === "failed-limit" ||
            observed.status === "failed-other"
          )
            break
        }
        if (Date.now() >= settleDeadline) {
          const active = await readActiveSessions(services)
          if (gen !== autoState.generation) return "skipped"
          if (active.has(root)) stillRunning = true
          break
        }
        const cancelled = await cancellableSleep(
          Math.max(1, Math.min(pollMs, settleDeadline - Date.now())),
        )
        if (cancelled || gen !== autoState.generation) return "skipped"
      }
    }
  }
  if (modeAborted) {
    autoState.compactAttempts.delete(root)
    writeDiag(`[auto-reset] compact session=${root} outcome=aborted reason=mode`)
    return "skipped"
  }
  if (observed.status === "succeeded") {
    autoState.compactOnNextIp.delete(root)
    writeDiag(`[auto-reset] compact session=${root} outcome=succeeded tokens=${tokens}`)
    return "succeeded"
  }
  if (observed.status === "failed-limit" || observed.status === "failed-other") {
    const active = await readActiveSessions(services)
    if (gen !== autoState.generation) return "skipped"
    const stillActive = active.has(root)
    if (observed.status === "failed-limit") {
      autoState.compactAttempts.delete(root)
      autoState.compactOnNextIp.add(root)
      const reverted = stillActive
        ? false
        : await revertFailedCompaction(ctx, services, root, inputID, gen)
      if (gen !== autoState.generation) return "skipped"
      writeDiag(
        `[auto-reset] compact session=${root} outcome=failed-limit tokens=${tokens} reverted=${reverted} still_active=${stillActive}`,
      )
      return "failed-limit"
    }
    autoState.compactOnNextIp.delete(root)
    const reverted = stillActive
      ? false
      : await revertFailedCompaction(ctx, services, root, inputID, gen)
    if (gen !== autoState.generation) return "skipped"
    writeDiag(
      `[auto-reset] compact session=${root} outcome=failed-other tokens=${tokens} reverted=${reverted} still_active=${stillActive}`,
    )
    return "failed-other"
  }
  if (stillRunning || observed.status === "running") {
    writeDiag(`[auto-reset] compact session=${root} outcome=still-running tokens=${tokens}`)
    return "still-running"
  }
  autoState.compactOnNextIp.delete(root)
  writeDiag(`[auto-reset] compact session=${root} outcome=no-row tokens=${tokens}`)
  return "failed-other"
}

async function waitForAutoResetPlan(url: string, gen: number): Promise<AutoResetPlan | undefined> {
  let plan = autoResetPlan(url)
  if (plan.kind !== "wait") return plan
  const waitMs = Math.max(0, timing.autoSettleWaitMs)
  const pollMs = Math.max(1, timing.autoSettlePollMs)
  const deadline = Date.now() + waitMs
  while (plan.kind === "wait") {
    if (gen !== autoState.generation) return undefined
    const remaining = deadline - Date.now()
    if (remaining <= 0) return plan
    await cancellableSleep(Math.min(pollMs, remaining))
    if (gen !== autoState.generation) return undefined
    plan = autoResetPlan(url)
  }
  return plan
}

/**
 * Whether a chat carries a goal and its trailing failure was this free-pool
 * refusal. The goal plugin pauses an active goal with "The session failed: ..."
 * on that failure; calling `goal resume` then continues through the goal loop
 * instead of adding a plain synthetic "continue" on top of a paused goal.
 */
async function goalPausedByFreeLimit(ctx: ProbeContext, sessionID: string, gen: number): Promise<boolean> {
  if (typeof (ctx.session as { readonly command?: unknown }).command !== "function") return false
  const result = await runSessionEffect(() =>
    ctx.session.context({ sessionID: Session.ID.make(sessionID) }),
  )
  if (gen !== autoState.generation || !result.ok) return false
  const ordered = Array.isArray(result.value) ? result.value : []
  const hasGoal = ordered.some((raw) => {
    const info = messageInfo(raw)
    const metadata = messageRecord(info?.metadata) ?? messageRecord(messageRecord(raw)?.metadata)
    return metadata?.source === "goal" || typeof metadata?.goalID === "string"
  })
  if (!hasGoal) return false
  return findTrailingFreeLimitErrorId(ordered) !== null
}

async function runAutoResetPass(
  ctx: ProbeContext,
  services: AutoResetServices,
  gen: number,
  triggers: ReadonlyArray<AutoResetTrigger>,
): Promise<AutoResetPassResult> {
  if (gen !== autoState.generation) return {}
  const url = triggers[0]?.url ?? ""
  const triggerIDs = triggers.map((trigger) => trigger.sessionID)
  const eventIDs = triggers.map((trigger) => trigger.id)
  const plan = await waitForAutoResetPlan(url, gen)
  if (gen !== autoState.generation || !plan) return {}
  if (plan.kind === "wait") {
    writeDiag(
      `[auto-reset] events=${eventIDs.join(",")} triggers=${triggerIDs.join(",")} plan=wait egress=none probe=none rounds=0 recovered=false step=none error=egress_not_settled retry_after_ms=0 participants=none suppressed_peers=0`,
    )
    return {}
  }

  const resolvedTriggers = await resolveAutoResetTriggerRoots(ctx, gen, triggers, Date.now())
  if (gen !== autoState.generation) return {}
  const triggerRoots = resolvedTriggers.roots
  const suppressedPeers = resolvedTriggers.suppressedPeers
  if (triggerRoots.length === 0) {
    writeDiag(
      `[auto-reset] events=${eventIDs.join(",")} triggers=${triggerIDs.join(",")} plan=suppressed suppressed_peers=${suppressedPeers}`,
    )
    return {}
  }
  const recoveringAt = Date.now()
  for (const root of triggerRoots) autoState.recoveringRoots.set(root, recoveringAt)

  let egress: RotationOutcome | undefined
  let probe: ProbeState | undefined
  let rounds = 0
  let recovered = false
  let step: string | undefined
  let error: string | undefined
  let retryAfterMs: number | undefined
  let resetOk = true
  let resetError: string | undefined
  try {
    const result = await Effect.runPromise(autoResetReset(services))
    egress = result.egress
  } catch (caught) {
    resetOk = false
    resetError = sanitizeDiagValue(errorText(caught))
    console.warn(`[larpcode-auto-rotate] auto reset counters failed: ${String(caught)}`)
  }
  if (gen !== autoState.generation) return {}
  if (resetOk) {
    await clearLimitState("auto-reset")
    if (gen !== autoState.generation) return {}
  }

  let compacted: string | undefined
  let peerRecovered = false
  const exitIp = canonicalEgressIdentity(getEgressSnapshot().exitIp) || ""
  peerRecovered =
    plan.kind === "rotate" &&
    exitIp !== "" &&
    !isBurnedIp(exitIp) &&
    peerRecoveryReady(triggerRoots, exitIp)
  if (peerRecovered) {
    // Other sessions are still getting clean answers from this exit: resume
    // on the same IP instead of burning an address that still has capacity.
    notePeerResume(triggerRoots, exitIp)
    recovered = true
    step = "peer-recovery"
    probe = "ok"
    writeDiag(
      `[auto-reset] events=${eventIDs.join(",")} triggers=${triggerIDs.join(",")} plan=peer-recovery ip=${exitIp} recovered=true`,
    )
  }
  if (plan.kind === "rotate" && !peerRecovered) {
    const threshold = Math.max(1, Math.floor(timing.autoCompactBarrenThreshold))
    for (const root of triggerRoots) {
      if (gen !== autoState.generation) return {}
      const retryCompact = autoState.compactOnNextIp.delete(root)
      const previous = autoState.barrenStreaks.get(root)
      const count = previous && previous.exitIp === (exitIp || "unknown") ? previous.count + 1 : 1
      autoState.barrenStreaks.set(root, { exitIp: exitIp || "unknown", count, at: Date.now() })
      if (!retryCompact && count < threshold) continue
      const outcome = await maybeAutoCompactRoot(ctx, services, { root, url, mode: plan.mode }, gen)
      if (gen !== autoState.generation) return {}
      autoState.barrenStreaks.delete(root)
      if (outcome !== "skipped") {
        const entry = `${root}:${outcome}`
        compacted = compacted ? `${compacted},${entry}` : entry
      }
    }
  }

  if (plan.kind === "rotate" && !peerRecovered) {
    const quiet = triggerRoots.every((root) => stopQuietActive(root))
    if (!quiet) {
      const rotated = await autoResetRotateUntilClear(ctx, url, plan.mode, gen)
      if (gen !== autoState.generation) return {}
      egress = rotated.egress ?? egress
      probe = rotated.probe ?? probe
      rounds = rotated.rounds
      recovered = rotated.recovered
      step = rotated.step ?? step
      error = rotated.error ?? error
      retryAfterMs = rotated.retryAfterMs
    }
    if (!recovered) {
      if (quiet) {
        writeDiag(
          `[auto-reset] events=${eventIDs.join(",")} triggers=${triggerIDs.join(",")} plan=stopped step=stop-quiet`,
        )
        return {}
      }
      const retryValue =
        typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0
          ? retryAfterMs
          : undefined
      writeDiag(
        `[auto-reset] events=${eventIDs.join(",")} triggers=${triggerIDs.join(",")} plan=rotate:${plan.mode} egress=${egress?.status ?? "skipped"} probe=${probe ?? "none"} rounds=${rounds} recovered=false reset=${resetOk ? "ok" : "failed"} step=${step ?? "none"} error=${sanitizeDiagValue(error ?? resetError)} retry_after_ms=${retryValue ?? 0} participants=none suppressed_peers=${suppressedPeers}`,
      )
      return retryValue !== undefined ? { retryAfterMs: retryValue } : {}
    }
  }

  const active = await waitForAutoResetSettle(services, gen, triggerIDs)
  if (gen !== autoState.generation) return {}
  const participants = await collectAutoResetParticipants(ctx, gen, triggerRoots, active)
  if (gen !== autoState.generation) return {}
  const markedAt = Date.now()
  for (const participant of participants) autoState.recoveringRoots.set(participant, markedAt)
  const autoContinue = LarpcodeSettings.resolved().autoContinue
  writeDiag(
    `[auto-reset] events=${eventIDs.join(",")} triggers=${triggerIDs.join(",")} plan=${peerRecovered ? "peer-recovery" : plan.kind === "rotate" ? `rotate:${plan.mode}` : "counters"} egress=${egress?.status ?? "skipped"} probe=${probe ?? "none"} rounds=${rounds} recovered=${plan.kind === "rotate" ? recovered : "counters"} reset=${resetOk ? "ok" : "failed"} step=${step ?? "none"} error=${sanitizeDiagValue(error ?? resetError)} retry_after_ms=${retryAfterMs ?? 0} participants=${participants.join(",") || "none"} continues=${autoContinue ? "on" : "off"} suppressed_peers=${suppressedPeers}`,
  )
  if (!autoContinue) return {}

  const resumeState = sharedAutoResumeState()
  for (const sessionID of participants) {
    if (gen !== autoState.generation) return {}
    if (stopQuietActive(sessionID)) {
      writeDiag(`[auto-reset] prompt skipped session=${sessionID} reason=stop-quiet`)
      continue
    }
    if (resumeState.inFlight.has(sessionID)) {
      writeDiag(`[auto-reset] prompt skipped in-flight session=${sessionID}`)
      continue
    }
    resumeState.inFlight.add(sessionID)
    try {
      const goalPaused = await goalPausedByFreeLimit(ctx, sessionID, gen)
      if (gen !== autoState.generation) return {}
      // Revert trailing barren/free-limit retry rows before resuming so old
      // visible "continue" prompts or failed re-runs do not pile up in the chat.
      const cleaned = await cleanTrailingRetries(ctx, sessionID, gen)
      if (gen !== autoState.generation) return {}
      if (cleaned.outcome === "cancelled") return {}
      if (cleaned.outcome === "failed") {
        writeDiag(`[auto-reset] prompt skipped session=${sessionID} reason=cleanup-failed`)
        continue
      }
      if (cleaned.pendingResume && !cleaned.reverted) {
        writeDiag(`[auto-reset] prompt skipped session=${sessionID} reason=resume-pending`)
        continue
      }
      if (cleaned.reverted) {
        writeDiag(`[auto-reset] trailing retries reverted session=${sessionID}`)
      }
      if ((cleaned.reverted && cleaned.burnedAfterResume) || cleaned.failedCompaction) {
        if (plan.kind === "rotate") {
          const compacted = await maybeAutoCompactRoot(ctx, services, { root: sessionID, url, mode: plan.mode }, gen)
          if (gen !== autoState.generation) return {}
          if (compacted === "failed-limit" || compacted === "failed-other") {
            writeDiag(`[auto-reset] prompt skipped session=${sessionID} reason=compact-${compacted}`)
            continue
          }
        }
      }
      if (stopQuietActive(sessionID)) {
        writeDiag(`[auto-reset] prompt skipped session=${sessionID} reason=stop-quiet`)
        continue
      }
      if (goalPaused) {
        const resumedGoal = await runSessionEffect(() =>
          ctx.session.command({
            sessionID: Session.ID.make(sessionID),
            name: "goal",
            text: "resume",
          }),
        )
        if (gen !== autoState.generation) return {}
        if (resumedGoal.ok) {
          autoState.lastPromptAt.set(sessionID, Date.now())
          writeDiag(`[auto-reset] resumed session=${sessionID} goal=true`)
          continue
        }
        console.warn(
          `[larpcode-auto-rotate] goal resume failed for ${sessionID}, falling back to continue: ${errorText(resumedGoal.error)}`,
        )
      }
      // Resume through a synthetic message: it wakes the session without
      // adding a visible user "continue" bubble to the transcript.
      const resumed = await runSessionEffect(() =>
        ctx.session.synthetic({
          sessionID: Session.ID.make(sessionID),
          text: AUTO_PROMPT_TEXT,
          metadata: { autoResume: true },
        }),
      )
      if (gen !== autoState.generation) return {}
      if (!resumed.ok) {
        // One chat refusing the resume must not stop the rest of the wave.
        console.warn(
          `[larpcode-auto-rotate] auto reset synthetic resume failed for ${sessionID}: ${errorText(resumed.error)}`,
        )
        continue
      }
      // Record only after the synthetic resume was accepted; a refused resume
      // is not a delivered continuation.
      autoState.lastPromptAt.set(sessionID, Date.now())
      writeDiag(`[auto-reset] resumed session=${sessionID} synthetic=true`)
    } catch (caught) {
      // One chat refusing the prompt must not stop the rest of the wave.
      console.warn(`[larpcode-auto-rotate] auto reset prompt failed for ${sessionID}: ${String(caught)}`)
    } finally {
      resumeState.inFlight.delete(sessionID)
    }
  }
  return {}
}

async function readActiveSessions(services: AutoResetServices): Promise<ReadonlySet<string>> {
  try {
    const active = await Effect.runPromise(services.execution.active)
    return new Set(Array.from(active, (id) => String(id)))
  } catch {
    return new Set()
  }
}

async function waitForAutoResetSettle(
  services: AutoResetServices,
  gen: number,
  triggerIDs: ReadonlyArray<string>,
): Promise<ReadonlySet<string>> {
  const waitMs = Math.max(0, timing.autoSettleWaitMs)
  const pollMs = Math.max(1, timing.autoSettlePollMs)
  const deadline = Date.now() + waitMs
  const waiting = new Set(triggerIDs)
  let active = await readActiveSessions(services)
  while (gen === autoState.generation) {
    let busy = false
    for (const id of waiting) {
      if (active.has(id)) {
        busy = true
        break
      }
    }
    if (!busy) return active
    const remaining = deadline - Date.now()
    if (remaining <= 0) return active
    await plainSleep(Math.min(pollMs, remaining))
    if (gen !== autoState.generation) return active
    active = await readActiveSessions(services)
  }
  return active
}

/** Walk parentID up to the root; skip probes, missing sessions and cycles. */
async function resolveAutoResetRoot(ctx: ProbeContext, sessionID: string): Promise<string | undefined> {
  if (isProbeSessionID(sessionID)) return undefined
  const maxDepth = Math.max(0, timing.autoParentMaxDepth)
  let current = sessionID
  for (let depth = 0; ; depth += 1) {
    const result = await runSessionEffect(() => ctx.session.get({ sessionID: Session.ID.make(current) }))
    if (!result.ok) return undefined
    const info = result.value as { readonly parentID?: unknown } | undefined
    const parentID = info?.parentID
    if (parentID === undefined || parentID === null) return current
    if (depth >= maxDepth) return undefined
    const parent = String(parentID)
    if (parent === current || isProbeSessionID(parent)) return undefined
    current = parent
  }
}

type AutoResetTriggerRoots = {
  readonly roots: string[]
  readonly suppressedPeers: number
}

/**
 * Map each triggering chat to its primary/root session and drop peer/subagent
 * triggers while that root is already recovering. A child limit never rotates
 * or prompts the child in place of the chat the user sees.
 */
async function resolveAutoResetTriggerRoots(
  ctx: ProbeContext,
  gen: number,
  triggers: ReadonlyArray<AutoResetTrigger>,
  now: number,
): Promise<AutoResetTriggerRoots> {
  const roots: string[] = []
  const seen = new Set<string>()
  let suppressedPeers = 0
  const rootWindowMs = Math.max(0, timing.autoWindowMs, timing.turnLatchMs)
  for (const trigger of triggers) {
    const root = await resolveAutoResetRoot(ctx, trigger.sessionID)
    if (gen !== autoState.generation) return { roots, suppressedPeers }
    if (root === undefined) continue
    const isPeer = root !== trigger.sessionID
    const recoveringAt = autoState.recoveringRoots.get(root)
    const recovering = recoveringAt !== undefined && now - recoveringAt <= rootWindowMs
    if (isPeer && (recovering || seen.has(root))) {
      suppressedPeers += 1
      writeDiag(`[auto-reset] peer trigger suppressed session=${trigger.sessionID} root=${root}`)
      continue
    }
    if (seen.has(root)) continue
    seen.add(root)
    roots.push(root)
  }
  return { roots, suppressedPeers }
}

async function collectAutoResetParticipants(
  ctx: ProbeContext,
  gen: number,
  triggerRoots: ReadonlyArray<string>,
  active: ReadonlySet<string>,
): Promise<string[]> {
  const cap = Math.max(1, timing.autoParticipantCap)
  const participants: string[] = []
  const seen = new Set<string>()
  const add = (id: string): void => {
    if (participants.length >= cap || seen.has(id)) return
    seen.add(id)
    participants.push(id)
  }

  // Triggering chats are already resolved to their primary/root session.
  for (const sessionID of triggerRoots) {
    if (participants.length >= cap) break
    if (isProbeSessionID(sessionID) || seen.has(sessionID)) continue
    add(sessionID)
  }

  // Every other executing chat is represented by its root session so a
  // subagent is never prompted in place of the chat the user sees.
  for (const id of active) {
    if (participants.length >= cap) break
    const root = await resolveAutoResetRoot(ctx, id)
    if (gen !== autoState.generation) return participants
    if (root === undefined) continue
    add(root)
  }
  return participants
}

export type AutoRotateTestOverrides = {
  readonly timing?: Partial<AutoRotateTiming>
  readonly rotate?: () => Promise<RotationOutcome>
  readonly traceOverride?: (proxyHttpUrl: string) => Promise<TraceCheck>
  readonly failController?: string
}

function clearAutoRotateState(): void {
  for (const cancel of [...sleepers]) cancel()
  sleepers.clear()
  state.generation += 1
  state.last = 0
  state.streak = 0
  state.retries = 0
  state.rotationRequested = false
  state.roundActive = false
  state.retryWaiting = false
  state.cooldownUntil = 0
  state.cooldownMode = undefined
  syncCooldownDiagnostics()
  state.controller = undefined
  state.probeModel = undefined
  controllerFailure = undefined
  const waiters = [...state.pending.values()]
  state.pending.clear()
  for (const waiter of waiters) {
    if (!waiter.settled) {
      waiter.settled = true
      waiter.resolve(undefined)
    }
  }
  state.ready.clear()
  state.probing.clear()
  state.probeDone.clear()
  state.turnLatch.clear()
  state.ipCooldown.clear()
  state.roundSessions.clear()
  resetProbeStore()
}

/**
 * Clear auto-rotate cooldown, probe and waiting-chat state after a usage-limit
 * reset. Waiting chats resume directly, the persisted probe store (including
 * its reused session and last spent address) is removed, and any controller
 * still running (legacy or auto-reset) is invalidated without touching tunnels
 * or sessions.
 */
export function resetAutoRotateState(): void {
  clearAutoRotateState()
  clearAutoResetState()
}

/** Test seam: simulate an explicit Stop/Cancel quiet-window event. */
export function _noteUserStopForTests(sessionID: string): void {
  noteUserStop(sessionID)
}

/** Test seam: clear module state and pending waits without touching processes. */
export function _resetAutoRotateForTests(overrides: AutoRotateTestOverrides = {}): void {
  clearAutoRotateState()
  clearAutoResetState()
  sharedAutoResumeState().inFlight.clear()
  timing = { ...DEFAULT_TIMING, probeMode: defaultProbeMode(), ...overrides.timing }
  rotateOverride = overrides.rotate
  traceOverride = overrides.traceOverride
  controllerFailure = overrides.failController
}

export const Plugin = define({
  id: "larpcode.auto-rotate",
  effect: Effect.fn("LarpcodeAutoRotatePlugin")(function* (ctx) {
    const database = yield* Database.Service
    const execution = yield* SessionExecution.Service
    const bus = Option.getOrUndefined(yield* Effect.serviceOption(Bus.Service))
    limitsClearedPublisher = bus
      ? async (source) => {
          await Effect.runPromise(bus.publish(LarpcodeEvent.LimitsCleared, { source }))
        }
      : undefined
    const autoServices: AutoResetServices = { db: database.db, execution }

    const hook = (event: SessionHooks["http.response"]) =>
      Effect.gen(function* () {
        const sessionID = String(event.sessionID)
        if (isProbeSessionID(sessionID)) return
        if (!isOpencodeURL(event.request.url)) return
        const status = event.response.status
        if (status >= 200 && status < 300) {
          // Clean provider answers from another chat prove the current exit IP
          // still has capacity; count them for same-IP peer recovery and the
          // persisted per-exit success/recovery statistics.
          recordEgressOutcome(getEgressSnapshot().exitIp, "success", sessionID)
          recordPeerClean(sessionID)
          return
        }
        if (status !== 429 && status !== 403) return
        if (stopQuietActive(sessionID)) {
          diag(`suppress session=${sessionID} reason=stop-quiet`)
          return
        }

        const body = yield* Effect.promise(() => readBody(event.response))
        if (!QUOTA_BODY.test(body)) return
        recordEgressOutcome(getEgressSnapshot().exitIp, "limit", sessionID)

        const settings = LarpcodeSettings.resolved()
        if (settings.autoReset) {
          // Default path: reset usage counters (+ rotate egress when the live
          // gate allows it), then send "continue" to the triggering chat and
          // active roots. Refresh identity/tls first so the retry is fresh even
          // when rotation returns the same exit IP. The hook returns
          // immediately so the failed request can settle before the wave
          // prompts those sessions.
          refreshIdentityForLimit()
          scheduleAutoReset(ctx, autoServices, sessionID, event.request.url, event)
          return
        }
        if (!settings.autoRotate) return
        const snapshot = getEgressSnapshot()
        const mode = rotationMode(settings, snapshot, { allowRotating: state.roundActive })
        if (!mode) {
          // Direct mode, a settings/snapshot mismatch, or a failed/off tunnel:
          // never burn the current IP or start/rotate a tunnel from here.
          abandonWaiter(sessionID)
          return
        }
        const decision = decideRoute(snapshot.mode, event.request.url, snapshot)
        if (!routeUsesEgress(mode, decision) || decision.reason === "not-ready") {
          // The request actually left Direct (loopback/private or a non-Tor
          // host), so rotating the tunnel would burn the wrong mode.
          abandonWaiter(sessionID)
          return
        }

        const current = Date.now()
        pruneTurnLatch(current)
        pruneIpCooldown(current)
        const eventModel = (event as { readonly model?: Model.Ref }).model
        const modelName = eventModel ? modelKey(eventModel) : undefined

        const latched = state.turnLatch.get(sessionID)
        if (latched && current - latched.at < timing.turnLatchMs) {
          if (!latched.model || !modelName || latched.model === modelName) {
            diag(
              `suppress session=${sessionID} reason=turn-latch model=${modelName ?? "unknown"} ` +
                `rotated=${latched.rotated}`,
            )
            return
          }
          // A different model in the same turn is a separate refusal event.
          state.turnLatch.delete(sessionID)
        } else if (latched) {
          state.turnLatch.delete(sessionID)
        }

        const triggerIdentity = canonicalEgressIdentity(snapshot.exitIp)
        if (ipInCooldown(sessionID, triggerIdentity, current)) {
          diag(`suppress session=${sessionID} reason=ip-cooldown ip=${triggerIdentity} mode=${mode}`)
          abandonWaiter(sessionID)
          return
        }

        state.turnLatch.set(sessionID, {
          ...(modelName ? { model: modelName } : {}),
          at: current,
          rotated: false,
        })
        if (triggerIdentity) noteIpCooldown(sessionID, triggerIdentity, current)
        state.roundSessions.add(sessionID)
        diag(`trigger session=${sessionID} mode=${mode} ip=${triggerIdentity ?? "unknown"} model=${modelName ?? "unknown"}`)

        refreshIdentityForLimit()
        burnCurrentEgressIp("quota limit")
        requestRotation(ctx, sessionID, eventModel, settings.resumeAfterRotation, mode)
      }).pipe(Effect.catch(() => Effect.void))

    const retry = (event: SessionHooks["retry"]) =>
      Effect.gen(function* () {
        const sessionID = String(event.sessionID)
        if (isProbeSessionID(sessionID)) return
        if (stopQuietActive(sessionID)) {
          abandonWaiter(sessionID)
          return
        }
        if (LarpcodeSettings.resolved().autoReset) {
          // Auto reset drives recovery by prompting "continue" after the wave
          // settles; the retry hook only drops any legacy waiter and never
          // touches the provider retry decision.
          abandonWaiter(sessionID)
          return
        }
        if (!isFreePoolLimit(event.error.type)) {
          abandonWaiter(sessionID)
          return
        }
        const settings = LarpcodeSettings.resolved()
        if (!settings.resumeAfterRotation || settings.egress === "direct") {
          abandonWaiter(sessionID)
          return
        }
        const snapshot = getEgressSnapshot()
        if (snapshot.mode !== settings.egress) {
          abandonWaiter(sessionID)
          return
        }
        const waiter = state.pending.get(sessionID)
        if (waiter) {
          if (waiter.mode !== settings.egress) {
            abandonWaiter(sessionID)
            return
          }
          const outcome = yield* Effect.promise(() => waitForWaiter(waiter))
          const ready = state.ready.get(sessionID)
          if (ready && ready.outcome === outcome) state.ready.delete(sessionID)
          if (!outcome) {
            diag(`resume-skipped session=${sessionID} mode=${waiter.mode} reason=no-outcome source=waiter`)
            return
          }
          const latest = LarpcodeSettings.resolved()
          const live = getEgressSnapshot()
          if (!latest.resumeAfterRotation || latest.egress !== waiter.mode || live.mode !== waiter.mode) {
            diag(`resume-skipped session=${sessionID} mode=${waiter.mode} reason=mode-changed source=waiter`)
            abandonWaiter(sessionID)
            return
          }
          const decision = resumeDecision(event.error.type, outcome, latest)
          if (decision) {
            event.decision = decision
            diag(
              `resume session=${sessionID} mode=${waiter.mode} status=${outcome.status} ` +
                `probe=${outcome.probe ?? "unknown"} source=waiter`,
            )
          } else {
            diag(
              `resume-skipped session=${sessionID} mode=${waiter.mode} status=${outcome.status} ` +
                `probe=${outcome.probe ?? "unknown"} source=waiter`,
            )
          }
          return
        }
        const mode = rotationMode(settings, snapshot)
        if (!mode) {
          abandonWaiter(sessionID)
          return
        }
        const ready = state.ready.get(sessionID)
        if (!ready) return
        if (ready.mode !== mode) {
          state.ready.delete(sessionID)
          return
        }
        state.ready.delete(sessionID)
        const decision = resumeDecision(event.error.type, ready.outcome, settings)
        if (decision) {
          event.decision = decision
          diag(
            `resume session=${sessionID} mode=${ready.mode} status=${ready.outcome.status} ` +
              `probe=${ready.outcome.probe ?? "unknown"} source=ready`,
          )
        } else {
          diag(
            `resume-skipped session=${sessionID} mode=${ready.mode} status=${ready.outcome.status} ` +
              `probe=${ready.outcome.probe ?? "unknown"} source=ready`,
          )
        }
      }).pipe(Effect.catch(() => Effect.void))

    const prompt = (event: SessionHooks["prompt"]) =>
      Effect.sync(() => {
        const sessionID = String(event.sessionID)
        state.turnLatch.delete(sessionID)
        state.ready.delete(sessionID)
        diag(`reset session=${sessionID} reason=prompt`)
      }).pipe(Effect.catch(() => Effect.void))

    const idle = (event: SessionHooks["experimental.idle"]) =>
      Effect.sync(() => {
        const sessionID = String(event.sessionID)
        state.turnLatch.delete(sessionID)
        diag(`reset session=${sessionID} reason=idle`)
      }).pipe(Effect.catch(() => Effect.void))

    yield* ctx.session.hook("http.response", hook)
    yield* ctx.session.hook("retry", retry)
    yield* ctx.session.hook("prompt", prompt)
    yield* ctx.session.hook("experimental.idle", idle)

    // Explicit user Stop/Cancel opens a short quiet window so late failure
    // events for that chat cannot immediately restart auto-recovery or resume.
    const eventDomain = (ctx as { readonly event?: PluginContext["event"] }).event
    if (eventDomain) {
      yield* eventDomain
        .subscribe({ types: ["session.execution.interrupted"] })
        .pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              if (event.type === "session.execution.interrupted" && event.data.reason === "user") {
                noteUserStop(String(event.data.sessionID))
              }
            }),
          ),
          Effect.catchCause(() => Effect.void),
          Effect.forkScoped({ startImmediately: true }),
        )
      // `session.usage.updated` carries cumulative session tokens; attribute
      // only the delta to the exit that served it.
      yield* eventDomain
        .subscribe({ types: ["session.usage.updated"] })
        .pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              if (event.type !== "session.usage.updated") return
              const tokens = event.data.tokens
              const total = tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
              noteSessionUsageTokens(String(event.data.sessionID), total)
            }),
          ),
          Effect.catchCause(() => Effect.void),
          Effect.forkScoped({ startImmediately: true }),
        )
    }
  }),
})
