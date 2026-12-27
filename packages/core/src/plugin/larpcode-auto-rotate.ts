export * as LarpcodeAutoRotatePlugin from "./larpcode-auto-rotate.js"

import { define, type Context as PluginContext } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Model } from "@opencode/schema/model"
import { Session } from "@opencode/schema/session"
import * as LarpcodeSettings from "@opencode/util/larpcode-settings"
import { decideRoute } from "@opencode/util/larpcode-egress-router"
import { isBurnedIp } from "@opencode/util/larpcode-egress-history"
import { canonicalEgressIdentity } from "@opencode/util/larpcode-egress-identity"
import {
  getEgressSnapshot,
  larpcodeDataDir,
  writeDiag,
  type EgressMode,
  type EgressSnapshot,
} from "@opencode/util/larpcode-egress-state"
import { Cause, Effect, Exit } from "effect"
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { burnCurrentEgressIp, burnEgressIp, rotateEgress, type RotationOutcome } from "../larpcode-egress-service.js"
import { recycleSystemWarp, type SystemWarpOutcome } from "../larpcode-system-warp.js"
import { resetUsageAndRotate } from "../larpcode-usage-reset.js"
import { Database } from "../database/database.js"
import { SessionExecution } from "../session/execution.js"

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
// new address. The verdict comes from the stored assistant message:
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
// When `resumeAfterRotation` is on (the default), the session retry hook waits
// for that rotation and asks the runner to retry only when the probe answered
// (or could not tell). Rotation failures (including the shared hourly cap)
// leave the original free-limit error in place.
//
// It deliberately does not touch session ids, project ids, client labels, or
// User-Agent values: opencode.ai's free gateway rejects non-official request
// shapes with a synthetic `FreeUsageLimitError`. Shape-valid identity rotation
// is a separate opt-in plugin (`egressIdentity`).
//
// Toggles (persisted in larpcode-settings.json, environment wins):
//   autoRotate=false  disable (default ON).
//   egress=warp|tor  choose app-scoped Cloudflare WARP (all LarpCode traffic
//     except loopback/private/LAN/NO_PROXY hosts) or Tor (only opencode.ai
//     traffic). Default is direct.
//   resumeAfterRotation=false  rotate but let the refused request fail.
//   LARPCODE_AUTO_ROTATE=0 / LARPCODE_AUTO_ROTATE_MAX_PER_HOUR=<n>
//     environment overrides. Hitting the hourly cap lets the 429 pass through.

export const PROBE_MODEL = "opencode/deepseek-v4.1-flash-free"
export const PROBE_TITLE = "IP probe"
export const PROBE_PROMPT = "Reply with exactly the word: pong"
export const PROBE_ID_PREFIX = "ses_probe"
export const PROBE_DONE_MS = 5 * 60_000
export const PROBE_MAX_MESSAGES = 40
export const PROBE_SAME_BACK_MS = 5_000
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
export const AUTO_ROTATE_MAX_ATTEMPTS = 5
export const AUTO_ROTATE_RETRY_DELAY_MS = 1_000
export const AUTO_SETTLE_WAIT_MS = 5_000
export const AUTO_SETTLE_POLL_MS = 100
export const AUTO_PARTICIPANT_CAP = 32
export const AUTO_PARENT_MAX_DEPTH = 16
export const AUTO_PROMPT_TEXT = "continue"

export type ProbeState = "ok" | "limit" | "retry" | "unknown" | "failed" | "stopped"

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
}

let timing: AutoRotateTiming = { ...DEFAULT_TIMING }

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
let systemWarpOverride: ((options?: { cancelled?: () => boolean }) => Promise<SystemWarpOutcome>) | undefined
let controllerFailure: string | undefined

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
  readonly systemWarp?: SystemWarpOutcome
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

// Kept separate from the legacy waiter/controller state so the reset helper
// called inside a wave never clears the wave's own guards or generation.
// An explicit external resetAutoRotateState() call clears both.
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
  waveCooldownUntil: 0,
  waveWindow: [] as number[],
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
  autoState.waveCooldownUntil = 0
  autoState.waveWindow.length = 0
}

function plainSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    ;(timer as unknown as { unref?: () => void }).unref?.()
  })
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

/** Whether a refused provider request should be retried once rotation proves a new address. */
export function resumeDecision(
  errorType: string,
  outcome: Pick<RotationOutcome, "status"> & { readonly probe?: ProbeState },
  settings: { readonly resumeAfterRotation: boolean; readonly egress: string },
): { retry: true; delay: number } | undefined {
  if (errorType !== "provider.free-limit") return undefined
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
 * WARP/Tor mode because of NO_PROXY or a loopback/private host) must never
 * start or rotate a tunnel. `allowRotating` lets a request piggyback on the
 * round that is already in flight.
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
    type.includes("free-limit") ||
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
      if (value.type === "provider.free-limit") {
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
  saveProbeStore(latest.sid === activeID ? { ...latest, count: (latest.count ?? 0) + 1 } : latest)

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

function systemWarpSummary(outcome: SystemWarpOutcome | undefined): string {
  if (!outcome) return "none"
  if (outcome.status === "skipped") return `skipped:${outcome.reason}`
  if (outcome.status === "failed") return `failed:${outcome.step}`
  return outcome.status
}

function systemWarpCleanupLabel(outcome: SystemWarpOutcome): string {
  if (outcome.status !== "failed") return "none"
  if (!outcome.cleanup.attempted) return "not-attempted"
  return outcome.cleanup.connected ? "connected" : "failed"
}

async function safeSystemWarp(options: { cancelled?: () => boolean }): Promise<SystemWarpOutcome> {
  try {
    const outcome = systemWarpOverride
      ? await systemWarpOverride(options)
      : await recycleSystemWarp(options)
    if (
      outcome &&
      (outcome.status === "skipped" ||
        outcome.status === "rotated" ||
        outcome.status === "same_ip" ||
        outcome.status === "failed")
    ) {
      return outcome
    }
    return {
      status: "failed",
      step: "exception",
      error: "System Cloudflare One Client controller returned an invalid outcome.",
      steps: [],
      cleanup: { attempted: false, connected: false },
    }
  } catch (error) {
    const cancelled = options.cancelled?.() === true
    return {
      status: "failed",
      step: cancelled ? "cancelled" : "exception",
      error: `System Cloudflare One Client controller failed: ${error instanceof Error ? error.message : String(error)}`,
      steps: [],
      ...(cancelled ? { cancelled: true } : {}),
      cleanup: { attempted: false, connected: false },
    }
  }
}

async function safeRotate(mode: RotationMode): Promise<RotationOutcome> {
  try {
    const outcome = rotateOverride ? await rotateOverride() : await rotateEgress(mode)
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
    const outcome = await safeRotate(mode)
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

function clearStaleCooldown(now: number): void {
  if (state.cooldownUntil === 0) return
  const mode = LarpcodeSettings.resolved().egress
  if ((state.cooldownMode !== undefined && state.cooldownMode !== mode) || now >= state.cooldownUntil) {
    state.cooldownUntil = 0
    state.cooldownMode = undefined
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
}

function pruneReady(current: number): void {
  for (const [sessionID, entry] of state.ready) {
    if (current - entry.at >= timing.probeDoneMs) state.ready.delete(sessionID)
  }
}

function settlePending(outcome: AutoRotateOutcome | undefined, mode?: RotationMode): void {
  if (state.pending.size === 0) return
  const waiters = [...state.pending.values()]
  state.pending.clear()
  const at = Date.now()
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
    let result: RoundResult
    try {
      result = await rotateUntilAnswer(ctx, gen, mode)
    } finally {
      state.roundActive = false
    }
    if (gen !== state.generation) return
    if (result.ok) {
      state.retries = 0
      settlePending(result.outcome, mode)
      return
    }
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
 * request that actually left Direct (NO_PROXY/loopback/private/non-Tor host)
 * only resets counters and never starts or rotates a tunnel. A tunnel that is
 * already starting/rotating is allowed to settle before the plan is chosen.
 */
function autoResetPlan(url: string): AutoResetPlan {
  const settings = LarpcodeSettings.resolved()
  if (!settings.autoRotate || settings.egress === "direct") return { kind: "counters" }
  const mode: RotationMode = settings.egress
  const snapshot = getEgressSnapshot()
  if (snapshot.mode !== mode) return { kind: "counters" }
  const decision = decideRoute(snapshot.mode, url, snapshot)
  if (decision.route !== mode) return { kind: "counters" }
  if (snapshot.phase === "ready" || snapshot.phase === "active") return { kind: "rotate", mode }
  if (snapshot.phase === "starting" || snapshot.phase === "rotating") return { kind: "wait" }
  return { kind: "counters" }
}

function pruneAutoResetState(now: number): void {
  const cutoff = now - Math.max(0, timing.autoWindowMs)
  for (const [id, at] of autoState.lastPromptAt) {
    if (at <= cutoff) autoState.lastPromptAt.delete(id)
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
    // Only the legacy controller state resets here; clearing autoState would
    // advance its generation and cancel the active wave from inside itself.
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
      const batch = autoState.queue.splice(0, autoState.queue.length)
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

async function autoResetRotateUntilClear(
  ctx: ProbeContext,
  url: string,
  mode: RotationMode,
  gen: number,
): Promise<AutoResetRotationResult> {
  const maxAttempts = Math.max(1, Math.floor(timing.autoRotateMaxAttempts))
  const model = state.probeModel ?? Model.Ref.parse(PROBE_MODEL)
  const retryDelayMs = Math.max(0, timing.autoRotateRetryDelayMs)
  let egress: RotationOutcome | undefined
  let systemWarp: SystemWarpOutcome | undefined
  let probe: ProbeState | undefined
  let rounds = 0
  let step: string | undefined
  let error: string | undefined
  const seen = new Set<string>()
  const initial = canonicalEgressIdentity(getEgressSnapshot().exitIp)
  if (initial) seen.add(initial)

  // The address that hit the limit is spent before the first rotation attempt.
  burnCurrentEgressIp("quota limit")

  const stoppedResult = (): AutoResetRotationResult => ({
    ...(egress ? { egress } : {}),
    ...(systemWarp ? { systemWarp } : {}),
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

  while (rounds < maxAttempts) {
    if (gen !== autoState.generation) return stoppedResult()
    const plan = autoResetPlan(url)
    if (plan.kind !== "rotate" || plan.mode !== mode) return stoppedResult()
    rounds += 1
    if (mode === "warp") {
      // The installed Cloudflare One Client is a separate exit from the
      // app-scoped WARP tunnel. Recycle it first and keep that order strict so
      // a failure never burns an app-scoped identity or prompts early.
      const warp = await safeSystemWarp({ cancelled: () => gen !== autoState.generation })
      systemWarp = warp
      writeDiag(
        `[auto-reset] system-warp round=${rounds} mode=${mode} result=${systemWarpSummary(warp)} step=${warp.status === "failed" ? warp.step : "none"} cleanup=${systemWarpCleanupLabel(warp)} error=${sanitizeDiagValue("error" in warp ? warp.error : undefined)}`,
      )
      if (gen !== autoState.generation) return stoppedResult()
      if (warp.status === "failed") {
        step = `system-warp-${warp.step}`
        error = warp.error
        probe = "failed"
        if (warp.cancelled || warp.step === "cancelled") return stoppedResult()
        if (rounds >= maxAttempts) break
        if (!(await waitRetry())) return stoppedResult()
        continue
      }
      if (warp.status === "same_ip") {
        step = "system-warp-same_ip"
        error = "System Cloudflare One Client reconnected with the same exit identity."
        probe = "limit"
        if (rounds >= maxAttempts) break
        if (!(await waitRetry())) return stoppedResult()
        continue
      }
    }
    // rotateEgress uses blue/green candidate verification and only adopts after
    // the replacement tunnel is healthy; it also registers a fresh identity.
    const outcome = await safeRotate(mode)
    egress = outcome
    step = outcome.step
    error = outcome.error
    if (gen !== autoState.generation) return stoppedResult()
    if (outcome.status === "failed") {
      if (outcome.step === "mode" || outcome.step === "cancelled") return stoppedResult()
      if (outcome.step === "rate-limit" || outcome.retryAfterMs !== undefined) {
        // Hourly cap or registration backoff: report the wait to the wave loop
        // instead of burning the remaining budget against the same limit.
        return {
          egress,
          ...(systemWarp ? { systemWarp } : {}),
          ...(probe ? { probe } : {}),
          rounds,
          recovered: false,
          ...(outcome.retryAfterMs !== undefined ? { retryAfterMs: outcome.retryAfterMs } : {}),
          ...(step ? { step } : {}),
          ...(error ? { error } : {}),
        }
      }
      probe = "failed"
      if (rounds >= maxAttempts) break
      if (!(await waitRetry())) return stoppedResult()
      continue
    }
    if (outcome.status === "same_ip") {
      // No new address to test; the exit IP is still the spent one.
      probe = "limit"
      if (rounds >= maxAttempts) break
      if (!(await waitRetry())) return stoppedResult()
      continue
    }
    if (outcome.status === "unverified") {
      // Process exit alone never proves the replacement route works.
      probe = "failed"
      if (rounds >= maxAttempts) break
      if (!(await waitRetry())) return stoppedResult()
      continue
    }
    const ip = outcome.ip_after ?? getEgressSnapshot().exitIp ?? ""
    const identity = canonicalEgressIdentity(ip)
    if (!identity) {
      // A missing externally observed IP is not a successful recovery.
      probe = "failed"
      if (rounds >= maxAttempts) break
      if (!(await waitRetry())) return stoppedResult()
      continue
    }
    if (seen.has(identity) || isBurnedIp(identity)) {
      probe = "limit"
      if (rounds >= maxAttempts) break
      if (!(await waitRetry())) return stoppedResult()
      continue
    }
    seen.add(identity)
    const result = await probeState(ctx, model, state.generation, ip)
    if (gen !== autoState.generation) {
      return {
        egress,
        ...(systemWarp ? { systemWarp } : {}),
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
      return {
        egress,
        ...(systemWarp ? { systemWarp } : {}),
        probe: "ok",
        rounds,
        recovered: true,
      }
    }
    if (result.state === "limit") {
      // Still limited on the fresh address: burn it, drop the spent probe chat
      // and retest on a clean chat after the next rotation.
      burnEgressIp(ip, "quota limit", mode)
      if (rounds >= maxAttempts) break
      const previousProbe = loadProbeStore().sid
      resetProbeStore()
      if (previousProbe) await deleteProbeSession(ctx, previousProbe, state.generation)
      if (gen !== autoState.generation) return stoppedResult()
      if (!(await waitRetry())) return stoppedResult()
      continue
    }
    // failed / unknown: never treat an unanswered or errored probe as success.
    if (rounds >= maxAttempts) break
    if (!(await waitRetry())) return stoppedResult()
  }
  return {
    ...(egress ? { egress } : {}),
    ...(systemWarp ? { systemWarp } : {}),
    ...(probe ? { probe } : {}),
    rounds,
    recovered: false,
    ...(step ? { step } : {}),
    ...(error ? { error } : {}),
  }
}

type AutoResetPassResult = { readonly retryAfterMs?: number }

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
      `[auto-reset] events=${eventIDs.join(",")} triggers=${triggerIDs.join(",")} plan=wait egress=none system_warp=none probe=none rounds=0 recovered=false step=none error=egress_not_settled retry_after_ms=0 participants=none`,
    )
    return {}
  }

  let egress: RotationOutcome | undefined
  let systemWarp: SystemWarpOutcome | undefined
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

  if (plan.kind === "rotate") {
    const rotated = await autoResetRotateUntilClear(ctx, url, plan.mode, gen)
    if (gen !== autoState.generation) return {}
    egress = rotated.egress ?? egress
    systemWarp = rotated.systemWarp ?? systemWarp
    probe = rotated.probe ?? probe
    rounds = rotated.rounds
    recovered = rotated.recovered
    step = rotated.step ?? step
    error = rotated.error ?? error
    retryAfterMs = rotated.retryAfterMs
    if (!recovered) {
      const retryValue =
        typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0
          ? retryAfterMs
          : undefined
      writeDiag(
        `[auto-reset] events=${eventIDs.join(",")} triggers=${triggerIDs.join(",")} plan=rotate:${plan.mode} egress=${egress?.status ?? "skipped"} system_warp=${systemWarpSummary(systemWarp)} probe=${probe ?? "none"} rounds=${rounds} recovered=false reset=${resetOk ? "ok" : "failed"} step=${step ?? "none"} error=${sanitizeDiagValue(error ?? resetError)} retry_after_ms=${retryValue ?? 0} participants=none`,
      )
      return retryValue !== undefined ? { retryAfterMs: retryValue } : {}
    }
  }

  const active = await waitForAutoResetSettle(services, gen, triggerIDs)
  if (gen !== autoState.generation) return {}
  const participants = await collectAutoResetParticipants(ctx, gen, triggers, active)
  if (gen !== autoState.generation) return {}
  writeDiag(
    `[auto-reset] events=${eventIDs.join(",")} triggers=${triggerIDs.join(",")} plan=${plan.kind === "rotate" ? `rotate:${plan.mode}` : "counters"} egress=${egress?.status ?? "skipped"} system_warp=${systemWarpSummary(systemWarp)} probe=${probe ?? "none"} rounds=${rounds} recovered=${plan.kind === "rotate" ? recovered : "counters"} reset=${resetOk ? "ok" : "failed"} step=${step ?? "none"} error=${sanitizeDiagValue(error ?? resetError)} retry_after_ms=${retryAfterMs ?? 0} participants=${participants.join(",") || "none"}`,
  )

  for (const sessionID of participants) {
    if (gen !== autoState.generation) return {}
    try {
      await Effect.runPromise(ctx.session.prompt({ sessionID: Session.ID.make(sessionID), text: AUTO_PROMPT_TEXT }))
      // Record only after the prompt was accepted; a refused prompt is not a
      // delivered continuation.
      autoState.lastPromptAt.set(sessionID, Date.now())
    } catch (caught) {
      // One chat refusing the prompt must not stop the rest of the wave.
      console.warn(`[larpcode-auto-rotate] auto reset prompt failed for ${sessionID}: ${String(caught)}`)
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

async function collectAutoResetParticipants(
  ctx: ProbeContext,
  gen: number,
  triggers: ReadonlyArray<AutoResetTrigger>,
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

  // The chats that actually hit the limit are prompted as they are (a child
  // subagent session gets its own "continue"; only the active sweep roots).
  for (const trigger of triggers) {
    if (participants.length >= cap) break
    const sessionID = trigger.sessionID
    if (isProbeSessionID(sessionID) || seen.has(sessionID)) continue
    const existing = await runSessionEffect(() => ctx.session.get({ sessionID: Session.ID.make(sessionID) }))
    if (gen !== autoState.generation) return participants
    if (!existing.ok) continue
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
  readonly systemWarp?: (options?: { cancelled?: () => boolean }) => Promise<SystemWarpOutcome>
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
  resetProbeStore()
}

/**
 * Clear auto-rotate cooldown, probe and waiting-chat state after a usage-limit
 * reset. Waiting chats resume directly, the persisted probe store (including
 * its reused session and last spent address) is removed, and any controller
 * still running (legacy or auto-reset, including a system WARP recycle) is
 * invalidated without touching tunnels or sessions.
 */
export function resetAutoRotateState(): void {
  clearAutoRotateState()
  clearAutoResetState()
}

/** Test seam: clear module state and pending waits without touching processes. */
export function _resetAutoRotateForTests(overrides: AutoRotateTestOverrides = {}): void {
  clearAutoRotateState()
  clearAutoResetState()
  timing = { ...DEFAULT_TIMING, ...overrides.timing }
  rotateOverride = overrides.rotate
  systemWarpOverride = overrides.systemWarp
  controllerFailure = overrides.failController
}

export const Plugin = define({
  id: "larpcode.auto-rotate",
  effect: Effect.fn("LarpcodeAutoRotatePlugin")(function* (ctx) {
    const database = yield* Database.Service
    const execution = yield* SessionExecution.Service
    const autoServices: AutoResetServices = { db: database.db, execution }

    const hook = (event: SessionHooks["http.response"]) =>
      Effect.gen(function* () {
        const sessionID = String(event.sessionID)
        if (isProbeSessionID(sessionID)) return
        if (!isOpencodeURL(event.request.url)) return
        const status = event.response.status
        if (status !== 429 && status !== 403) return

        const body = yield* Effect.promise(() => readBody(event.response))
        if (!QUOTA_BODY.test(body)) return

        const settings = LarpcodeSettings.resolved()
        if (settings.autoReset) {
          // Default path: reset usage counters (+ rotate egress when the live
          // gate allows it), then send "continue" to the triggering chat and
          // active roots. The hook returns immediately so the failed request
          // can settle before the wave prompts those sessions.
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
        if (decision.route !== mode || decision.reason === "not-ready") {
          // The request actually left Direct (NO_PROXY, loopback/private, or
          // a non-Tor host), so rotating the tunnel would burn the wrong mode.
          abandonWaiter(sessionID)
          return
        }

        burnCurrentEgressIp("quota limit")
        requestRotation(
          ctx,
          sessionID,
          (event as { readonly model?: Model.Ref }).model,
          settings.resumeAfterRotation,
          mode,
        )
      }).pipe(Effect.catch(() => Effect.void))

    const retry = (event: SessionHooks["retry"]) =>
      Effect.gen(function* () {
        const sessionID = String(event.sessionID)
        if (isProbeSessionID(sessionID)) return
        if (LarpcodeSettings.resolved().autoReset) {
          // Auto reset drives recovery by prompting "continue" after the wave
          // settles; the retry hook only drops any legacy waiter and never
          // touches the provider retry decision.
          abandonWaiter(sessionID)
          return
        }
        if (event.error.type !== "provider.free-limit") {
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
          if (!outcome) return
          const latest = LarpcodeSettings.resolved()
          const live = getEgressSnapshot()
          if (!latest.resumeAfterRotation || latest.egress !== waiter.mode || live.mode !== waiter.mode) {
            abandonWaiter(sessionID)
            return
          }
          const decision = resumeDecision(event.error.type, outcome, latest)
          if (decision) event.decision = decision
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
        if (decision) event.decision = decision
      }).pipe(Effect.catch(() => Effect.void))

    yield* ctx.session.hook("http.response", hook)
    yield* ctx.session.hook("retry", retry)
  }),
})
