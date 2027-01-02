// Server-owned egress service. This is the only place that starts/stops the
// WARP wireproxy and Tor children, proves readiness, rotates identities, and
// publishes the shared router snapshot. UI/API projections strip credentials;
// the authenticated /_larpcode/egress/client endpoint is the only place
// clients receive loopback proxy URLs.

import { randomBytes } from "node:crypto"
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  EgressNotReadyError,
  HYBRID_SPENT_MS,
  blockHybridTunnel,
  clearHybridTunnelBlock,
  clientDescriptor,
  getEgressSnapshot,
  hybridTunnelBlocked,
  isPidAlive,
  larpcodeDataDir,
  markIpBurned,
  publicEgressState,
  rawFetch,
  recordRotationHistory,
  selectHybridTunnel,
  setEgressSnapshot,
  sleep,
  subscribeEgress,
  updateEgressSnapshot,
  writeDiag,
  type EgressClientDescriptor,
  type EgressMode,
  type EgressPhase,
  type EgressSnapshot,
  type PublicEgressState,
  type RouteMode,
  type RouteReason,
  type RotationHistoryEntry,
} from "@opencode/util/larpcode-egress-state"
import {
  burnIp,
  burnedIps,
  clearBurnedIps,
  ipUsage,
  isBurnedIp,
  recordRotation,
  rotationHistory,
} from "@opencode/util/larpcode-egress-history"
import {
  parseProxyUrl,
  proxyLabel,
  startProxyBridge,
  type ProxyBridge,
} from "@opencode/util/larpcode-proxy"
import { canonicalEgressIdentity } from "@opencode/util/larpcode-egress-identity"
import { bumpEgressIdentityGeneration } from "@opencode/util/larpcode-identity-epoch"
import { rotateFingerprint } from "@opencode/util/larpcode-fingerprint"
import {
  decideRoute,
  installGlobalEgressFetch,
  routeFetch,
  selectTransport,
} from "@opencode/util/larpcode-egress-router"
import { checkWarpRoute } from "@opencode/util/larpcode-egress-route"
import { inspect } from "@opencode/util/larpcode-dependencies"
import { reserveRotation } from "@opencode/util/larpcode-rotation-limit"
import * as LarpcodeSettings from "@opencode/util/larpcode-settings"
import {
  ROTATION_ENDPOINT_ATTEMPTS,
  probeWarpTrace,
  rotateWarp,
  setupWarp,
  stopWarp,
  waitForWarpTrace,
  warpStateDir,
  type WarpTunnel,
} from "@opencode/util/larpcode-warp"
import { rotateMasque, setupMasque, stopMasque } from "@opencode/util/larpcode-masque"
import type { WarpProtocol } from "@opencode/util/larpcode-settings"
import {
  readRegistrationBackoff,
  registrationBackoffRemaining,
} from "@opencode/util/larpcode-warp-pool"
import {
  probeTorExit,
  rotateTor,
  setupTor,
  stopTor,
  torStateDir,
  type TorTunnel,
} from "./larpcode-tor.js"
import {
  probePsiphonExit,
  rotatePsiphon,
  setupPsiphon,
  stopPsiphon,
  type PsiphonTunnel,
} from "./larpcode-psiphon.js"
import {
  probeLanternExit,
  rotateLantern,
  setupLantern,
  stopLantern,
  type LanternTunnel,
} from "./larpcode-lantern.js"

export type Egress = EgressMode

export type RotationOutcome = {
  readonly status: "rotated" | "same_ip" | "unverified" | "failed"
  readonly mode: EgressMode
  readonly ip_before: string | null
  readonly ip_after: string | null
  readonly steps: string[]
  readonly step?: string
  readonly error?: string
  readonly retryAfterMs?: number
  readonly logTail?: string[]
  /** Hybrid only: the tunnel that will actually serve opencode.ai after this rotation. */
  readonly servingTunnel?: "warp" | "psiphon" | "lantern" | "tor"
}

export type EgressProbeResult = {
  readonly url: string
  readonly ok: boolean
  readonly status?: number
  readonly durationMs: number
  readonly error?: string
  readonly exitIp?: string
}

export type EgressOperationResult = {
  readonly ok: boolean
  readonly state: PublicEgressState
  readonly error?: string
  readonly outcome?: RotationOutcome
  readonly probe?: EgressProbeResult
}

export type ReadinessItem = {
  readonly id: "mode" | "dependencies" | "tunnel" | "verified" | "autoRotate"
  readonly ok: boolean
  readonly label: string
  readonly detail: string
  readonly hint?: string
  readonly fix?: "setup" | "test" | "mode"
}

export type EgressReadiness = {
  readonly ready: boolean
  readonly mode: EgressMode
  readonly items: ReadinessItem[]
}

export type RoutePreview = {
  readonly ok: boolean
  readonly url: string
  readonly host?: string
  readonly mode: EgressMode
  readonly route?: RouteMode
  readonly reason?: RouteReason
  readonly needsTunnel?: boolean
  readonly transport?: string
  readonly ready: boolean
  readonly error?: string
}

type OwnerLease = {
  readonly lockPath: string
  readonly token: string
}
let ownerValue: string | undefined
let ownerLease: OwnerLease | undefined
let started = false
let activeWarp: WarpTunnel | undefined
let activeWarpProtocol: WarpProtocol | undefined
let activeTor: TorTunnel | undefined
let activePsiphon: PsiphonTunnel | undefined
let activeLantern: LanternTunnel | undefined
type ActiveProxy = {
  readonly bridge: ProxyBridge
  readonly upstream: string
  readonly label: string
  exitIp?: string
}
let activeProxy: ActiveProxy | undefined
const proxyExitIps = new Map<string, string>()
let proxyBridgeSequence = 0
const PROXY_PROBE_URL = "https://www.cloudflare.com/cdn-cgi/trace"
const PROXY_PROBE_LIMIT = 60
const PROXY_PROBE_TIMEOUT_MS = 15_000
let queue: Promise<unknown> = Promise.resolve()
type OperationToken = {
  readonly preempt: number
  cancelled: boolean
  tunnelSeq: number
  readonly cancel: () => void
  readonly cancelledPromise: Promise<void>
}
let preemptGeneration = 0
let tunnelRequests = 0
let activeToken: OperationToken | undefined
let activeRun: Promise<unknown> | undefined
const operationTokens = new Set<OperationToken>()
let watchdogTimer: ReturnType<typeof setInterval> | undefined
let watchdogFailures = 0
const watchdogTunnelFailures = { warp: 0, tor: 0, psiphon: 0, lantern: 0 }
/** Registration-cooldown window already bypassed by an automatic recovery turn. */
const recoveryBackoffBypass = new Map<string, string>()
let watchdogMode: EgressMode | undefined
let watchdogKey: string | undefined
let watchdogKeySince = 0
let watchdogRunning = false
let watchdogRouteCheckedAt = 0
const WATCHDOG_ROUTE_INTERVAL_MS = 60_000

/** Bounds for real WARP child operations so startup/rotation cannot hang forever. */
const WARP_ENDPOINT_ATTEMPTS = 2
/**
 * Automatic recovery has no user waiting on it, so try the larger part of the
 * anycast pool before paying for another registration cycle.
 */
const WARP_RECOVERY_ENDPOINT_ATTEMPTS = 5
/** Give a cancelled WARP operation a moment to unwind before Direct stops tunnels. */
const PREEMPT_GRACE_MS = 150

const defaultOperations = {
  setupWarp,
  stopWarp,
  rotateWarp,
  setupMasque,
  stopMasque,
  rotateMasque,
  waitForWarpTrace,
  checkWarpRoute,
  setupTor,
  stopTor,
  rotateTor,
  probeTorExit,
  setupPsiphon,
  stopPsiphon,
  rotatePsiphon,
  probePsiphonExit,
  setupLantern,
  stopLantern,
  rotateLantern,
  probeLanternExit,
}

/** Guidance shown when MASQUE identities are limited; never a Tor fallback. */
const MASQUE_SWITCH_HINT = "Try switching the WARP protocol to WireGuard in Network settings."
const MASQUE_TRACE_TIMEOUT_HINT =
  "The WARP tunnel did not complete Cloudflare's readiness trace in time. Retry setup or Test connection; if it keeps timing out, switch the WARP protocol to WireGuard in Network settings, switch to Direct, or copy the diagnostics report for debugging."
const WIREGUARD_TRACE_TIMEOUT_HINT =
  "The WARP tunnel did not complete Cloudflare's readiness trace in time. Retry setup or Test connection; if it keeps timing out, switch to Tor or Direct in Network settings, or copy the diagnostics report for debugging."
const MASQUE_HINT_STEPS = new Set(["register", "burned", "same-ip", "rate-limit", "trace", "dependency", "install-usque"])

function withMasqueHint(protocol: WarpProtocol, step: string | undefined, error: string): string {
  const base = error.replace(/\.+$/, "")
  if (step === "trace" && /trace probe timed out/i.test(error)) {
    if (error.includes("Retry setup or Test connection")) return error
    return `${base}. ${protocol === "masque" ? MASQUE_TRACE_TIMEOUT_HINT : WIREGUARD_TRACE_TIMEOUT_HINT}`
  }
  if (protocol !== "masque") return error
  if (step !== undefined && !MASQUE_HINT_STEPS.has(step)) return error
  if (error.includes("WireGuard")) return error
  return `${base}. ${MASQUE_SWITCH_HINT}`
}

type EgressOperations = typeof defaultOperations

let operations: EgressOperations = { ...defaultOperations }

export type EgressTestOverrides = Partial<EgressOperations> & {
  readonly recoveryBaseMs?: number
  readonly recoveryMaxMs?: number
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function logFailureTail(label: string, tail: unknown): void {
  if (!Array.isArray(tail) || tail.length === 0) return
  const lines = tail.filter((line): line is string => typeof line === "string")
  if (lines.length === 0) return
  writeDiag(`[egress] ${label} last ${lines.length} log line(s):`)
  for (const line of lines) writeDiag(`[egress] ${label}| ${line}`)
}

export const WATCHDOG_INTERVAL_MS = 15_000
export const WATCHDOG_FAILURE_THRESHOLD = 3
export const WARP_RECOVERY_BASE_MS = 5_000
export const WARP_RECOVERY_MAX_MS = 60_000
export const WARP_RECOVERY_MAX_ATTEMPTS = 10

let warpRecoveryTimer: ReturnType<typeof setTimeout> | undefined
let warpRecoveryAttempt = 0
let warpRecoveryBaseMs = WARP_RECOVERY_BASE_MS
let warpRecoveryMaxMs = WARP_RECOVERY_MAX_MS
// A freshly observed tunnel does not count watchdog misses for this long.
export const WATCHDOG_GRACE_MS = 60_000
// Mirrors TRACE_ATTEMPT_TIMEOUT_MS in @opencode/util/larpcode-warp (not exported there).
const WATCHDOG_WARP_PROBE_TIMEOUT_MS = 8_000

function resetWatchdogProgress(): void {
  watchdogFailures = 0
  watchdogTunnelFailures.warp = 0
  watchdogTunnelFailures.tor = 0
  watchdogTunnelFailures.psiphon = 0
  watchdogTunnelFailures.lantern = 0
  watchdogMode = undefined
  watchdogKey = undefined
  watchdogKeySince = 0
  watchdogRouteCheckedAt = 0
}

function clearWarpRecovery(resetAttempts = false): void {
  if (warpRecoveryTimer !== undefined) {
    clearTimeout(warpRecoveryTimer)
    warpRecoveryTimer = undefined
  }
  if (resetAttempts) warpRecoveryAttempt = 0
}

function warpRecoveryEligible(snapshot: EgressSnapshot = getEgressSnapshot()): boolean {
  const settings = LarpcodeSettings.resolved()
  if (snapshot.step === "Stopped" || snapshot.step === "stop") return false
  if (settings.egress === "warp") return snapshot.mode === "warp" && snapshot.phase === "failed"
  if (settings.egress === "hybrid") {
    if (snapshot.mode !== "hybrid") return false
    if (snapshot.phase === "failed") return true
    // Degraded hybrid: Tor is still serving opencode.ai, but WARP is missing.
    return (snapshot.phase === "ready" || snapshot.phase === "active") && !snapshot.warp?.httpUrl && !activeWarp
  }
  return false
}

function scheduleWarpRecovery(reason: string): void {
  if (!warpRecoveryEligible()) return
  if (warpRecoveryTimer !== undefined) return
  if (warpRecoveryAttempt >= WARP_RECOVERY_MAX_ATTEMPTS) {
    writeDiag(`[egress] warp recovery exhausted attempts=${WARP_RECOVERY_MAX_ATTEMPTS} reason=${reason}`)
    return
  }
  const attempt = warpRecoveryAttempt
  warpRecoveryAttempt += 1
  const exp = Math.min(attempt, 10)
  const delay = Math.max(1, Math.min(warpRecoveryMaxMs, warpRecoveryBaseMs * 2 ** exp))
  const gen = preemptGeneration
  warpRecoveryTimer = setTimeout(() => {
    warpRecoveryTimer = undefined
    if (gen !== preemptGeneration) return
    void recoverWarp(reason)
  }, delay)
  ;(warpRecoveryTimer as unknown as { unref?: () => void }).unref?.()
  writeDiag(`[egress] warp recovery scheduled reason=${reason} attempt=${attempt + 1}/${WARP_RECOVERY_MAX_ATTEMPTS} delay_ms=${delay}`)
}

async function recoverWarp(reason: string): Promise<void> {
  if (!warpRecoveryEligible()) return
  const gen = preemptGeneration
  await enqueue(
    async (token) => {
      if (isCancelled(token) || gen !== preemptGeneration) return
      const snapshot = getEgressSnapshot()
      const settings = LarpcodeSettings.resolved()
      if (!warpRecoveryEligible(snapshot)) return
      if (snapshot.mode === "hybrid") {
        writeDiag(`[egress] hybrid warp recovery start reason=${reason} attempt=${warpRecoveryAttempt}`)
        try {
          const result = await applyModeLocked("hybrid", token, { preserveRecovery: true })
          if (!result.ok && !isCancelled(token) && gen === preemptGeneration && warpRecoveryEligible()) {
            scheduleWarpRecovery(reason)
          }
        } catch (error) {
          if (isCancelled(token) || gen !== preemptGeneration) return
          writeDiag(`[egress] hybrid warp recovery failed: ${errorMessage(error)}`)
          setEgressSnapshot({
            mode: "hybrid",
            phase: "failed",
            step: "recovery",
            error: errorMessage(error),
            retryable: true,
            installing: undefined,
            ...historyFields(getEgressSnapshot()),
          })
          scheduleWarpRecovery(reason)
        }
        return
      }
      if (settings.egress !== "warp") return
      const carried = historyFields(snapshot)
      markTunnelOperation(token)
      updateEgressSnapshot((current) => ({
        ...current,
        mode: "warp",
        phase: "starting",
        step: "Recovering WARP",
        error: `Recovering WARP after ${reason}`,
        retryable: true,
        installing: undefined,
        ...carried,
      }))
      writeDiag(`[egress] warp recovery start reason=${reason} attempt=${warpRecoveryAttempt}`)
      try {
        const result = await enqueueFreeSetupWarp(
          carried,
          token,
          settings.warpProtocol,
          WARP_RECOVERY_ENDPOINT_ATTEMPTS,
        )
        if (!result.ok && !isCancelled(token) && gen === preemptGeneration) scheduleWarpRecovery(reason)
      } catch (error) {
        if (isCancelled(token) || gen !== preemptGeneration) return
        activeWarp = undefined
        activeWarpProtocol = undefined
        setEgressSnapshot({
          mode: "warp",
          phase: "failed",
          step: "recovery",
          error: errorMessage(error),
          retryable: true,
          installing: undefined,
          ...carried,
        })
        scheduleWarpRecovery(reason)
      }
    },
    () => undefined,
  )
}

const OWNER_LOCK_FILE = "owner.lock"
const OWNER_LOCK_UNREADABLE_STALE_MS = 90_000

type OwnerLockRecord = {
  readonly pid?: number
  readonly at?: number
  readonly token?: string
}

function readOwnerLock(file: string): OwnerLockRecord | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as OwnerLockRecord
    if (!parsed || typeof parsed !== "object") return undefined
    return parsed
  } catch {
    return undefined
  }
}

function releaseOwnerLease(): void {
  const lease = ownerLease
  ownerLease = undefined
  if (!lease) return
  try {
    if (readOwnerLock(lease.lockPath)?.token === lease.token) rmSync(lease.lockPath, { force: true })
  } catch {
    /* lock already gone */
  }
}

const OWNER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

function uniqueOwner(base: string): string {
  return `${base}-${process.pid}`
}

/**
 * Fixed owner names (`desktop` for --service, or LARPCODE_EGRESS_OWNER) can
 * otherwise be shared by two live server processes. They would race on the
 * same PID/config files and stop each other's tunnel. Claim the stable name
 * atomically; a second live process falls back to a unique owner instead.
 */
function claimOwner(base: string): { readonly owner: string; readonly error?: string } {
  const dir = join(larpcodeDataDir(), "egress", base)
  const lockPath = join(dir, OWNER_LOCK_FILE)
  const token = randomBytes(8).toString("hex")
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      mkdirSync(dir, { recursive: true })
      const fd = openSync(lockPath, "wx", 0o600)
      try {
        try {
          writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token }), "utf8")
        } finally {
          closeSync(fd)
        }
      } catch (error) {
        rmSync(lockPath, { force: true })
        throw error
      }
      ownerLease = { lockPath, token }
      return { owner: base }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "EEXIST") return { owner: uniqueOwner(base), error: errorMessage(error) }
    }
    const record = readOwnerLock(lockPath)
    const pid = typeof record?.pid === "number" && Number.isInteger(record.pid) ? record.pid : undefined
    if (pid !== undefined && pid !== process.pid && isPidAlive(pid)) {
      return { owner: uniqueOwner(base), error: `owner ${base} is held by pid ${pid}` }
    }
    let reclaimable = pid !== undefined
    if (!reclaimable) {
      try {
        reclaimable = Date.now() - statSync(lockPath).mtimeMs > OWNER_LOCK_UNREADABLE_STALE_MS
      } catch {
        continue
      }
    }
    if (reclaimable) {
      // Dead pid / stale lock: claim it atomically. Rename the stale lock to
      // a unique graveyard name and only proceed if the token we move aside
      // is still the stale one we read — a blind rm could delete a fresh
      // lock another process just claimed, letting both believe they own
      // the same fixed owner (the exact race this lease prevents).
      const staleToken = typeof record?.token === "string" ? record.token : undefined
      const graveyard = `${lockPath}.stale-${process.pid}-${token}`
      try {
        renameSync(lockPath, graveyard)
      } catch {
        continue
      }
      const moved = readOwnerLock(graveyard)
      const movedToken = typeof moved?.token === "string" ? moved.token : undefined
      rmSync(graveyard, { force: true })
      if (staleToken !== undefined && movedToken !== staleToken) continue
      continue
    }
    return { owner: uniqueOwner(base), error: `owner ${base} lock is being created` }
  }
  return { owner: uniqueOwner(base), error: `could not claim owner ${base}` }
}

export function egressOwner(): string {
  if (ownerValue) return ownerValue
  const envOwner = process.env.LARPCODE_EGRESS_OWNER
  if (!envOwner && !process.argv.includes("--service")) {
    ownerValue = `cli-${process.pid}`
    return ownerValue
  }
  const rawBase = envOwner || "desktop"
  // The owner becomes a directory name under egress/: never let an env value
  // traverse out of it (defense in depth; the env is the user's own).
  const base = OWNER_NAME.test(rawBase) ? rawBase : "desktop"
  if (base !== rawBase) writeDiag(`[egress] ignoring invalid LARPCODE_EGRESS_OWNER ${JSON.stringify(rawBase)}; using desktop`)
  const claimed = claimOwner(base)
  if (claimed.error) writeDiag(`[egress] owner ${base} unavailable (${claimed.error}); using ${claimed.owner}`)
  ownerValue = claimed.owner
  return ownerValue
}

function createOperationToken(preempt: number): OperationToken {
  let cancel!: () => void
  const cancelledPromise = new Promise<void>((resolve) => {
    cancel = resolve
  })
  return { preempt, cancelled: false, tunnelSeq: tunnelRequests, cancel, cancelledPromise }
}

/** Record that this operation is about to start or rotate a tunnel. */
function markTunnelOperation(token: OperationToken): void {
  tunnelRequests += 1
  token.tunnelSeq = tunnelRequests
}

/**
 * A cancelled operation's late cleanup must not stop a tunnel that a newer
 * WARP/Tor operation has since started. Direct preemption does not count as a
 * new tunnel request, so leftover children still get stopped when no newer
 * tunnel operation exists.
 */
function supersededTunnelCleanup(token: OperationToken): boolean {
  return token.tunnelSeq !== tunnelRequests
}

function cancelOperationTokens(): void {
  for (const token of operationTokens) {
    token.cancelled = true
    token.cancel()
  }
}

function enqueue<T>(task: (token: OperationToken) => Promise<T>, skipped: () => T): Promise<T> {
  const token = createOperationToken(preemptGeneration)
  operationTokens.add(token)
  const run = async (): Promise<T> => {
    if (token.cancelled || token.preempt !== preemptGeneration) {
      token.cancelled = true
      return skipped()
    }
    activeToken = token
    const taskPromise = task(token)
    activeRun = taskPromise
    try {
      return await taskPromise
    } finally {
      if (activeToken === token) activeToken = undefined
      if (activeRun === taskPromise) activeRun = undefined
    }
  }
  const next = queue.then(run, run)
  const settled = next.finally(() => {
    operationTokens.delete(token)
  })
  queue = settled.then(
    () => undefined,
    () => undefined,
  )
  return Promise.race([settled, token.cancelledPromise.then(() => skipped())])
}

/**
 * Cancel anything in flight and run a Direct switch immediately instead of
 * waiting behind a WARP startup/rotation that may take a long time (or hang).
 * The cancelled task is expected to unwind on its own; its state writes are
 * guarded by its token so it cannot overwrite the Direct snapshot.
 */
function enqueuePreempting<T>(task: (token: OperationToken) => Promise<T>, skipped: () => T): Promise<T> {
  clearWarpRecovery(true)
  preemptGeneration += 1
  cancelOperationTokens()
  const previous = activeRun
  const token = createOperationToken(preemptGeneration)
  operationTokens.add(token)
  const run = async (): Promise<T> => {
    if (token.cancelled || token.preempt !== preemptGeneration) {
      token.cancelled = true
      return skipped()
    }
    if (previous) {
      await Promise.race([
        previous.then(
          () => undefined,
          () => undefined,
        ),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, PREEMPT_GRACE_MS)
          ;(timer as unknown as { unref?: () => void }).unref?.()
        }),
      ])
    }
    if (token.cancelled || token.preempt !== preemptGeneration) {
      token.cancelled = true
      return skipped()
    }
    activeToken = token
    const taskPromise = task(token)
    activeRun = taskPromise
    try {
      return await taskPromise
    } finally {
      if (activeToken === token) activeToken = undefined
      if (activeRun === taskPromise) activeRun = undefined
    }
  }
  const next = run()
  const settled = next.finally(() => {
    operationTokens.delete(token)
  })
  queue = settled.then(
    () => undefined,
    () => undefined,
  )
  return Promise.race([settled, token.cancelledPromise.then(() => skipped())])
}

function isCancelled(token: OperationToken): boolean {
  return token.cancelled || token.preempt !== preemptGeneration
}

const CANCELLED_REASON = "because egress mode changed or the tunnel was stopped."

function cancelledOperation(mode: EgressMode): EgressOperationResult {
  return {
    ok: false,
    state: getEgressState(),
    error: `mode: ${badge(mode)} operation was cancelled ${CANCELLED_REASON}`,
  }
}

function badge(mode: EgressMode): string {
  return mode === "warp"
    ? "WARP"
    : mode === "tor"
      ? "Tor"
      : mode === "hybrid"
        ? "Hybrid"
        : mode === "proxy"
          ? "Custom proxy"
          : "Direct"
}

/** Snapshot fields that must survive mode switches, stops, and failures. */
function historyFields(current: EgressSnapshot) {
  return {
    lastRotation: current.lastRotation,
    history: current.history,
    requestLog: current.requestLog,
    ipUsage: current.ipUsage,
  }
}

function logRotation(entry: RotationHistoryEntry): void {
  recordRotationHistory(entry)
  try {
    recordRotation(entry)
  } catch {
    /* history persistence is best effort */
  }
  if (entry.status === "same_ip" && entry.ipAfter) {
    burnIp(entry.ipAfter, "rotation returned the same IP", entry.mode, entry.at)
    markIpBurned(entry.ipAfter, entry.at)
  }
}

/** Mark an exit IP (or IPv6 /64 prefix) as burned, for example after a quota refusal. */
export function burnEgressIp(
  ip: string | undefined | null,
  reason = "quota limit",
  mode?: EgressMode,
): string | undefined {
  if (!ip) return undefined
  const identity = canonicalEgressIdentity(ip) || ip.trim()
  if (!identity) return undefined
  const current = getEgressSnapshot()
  const burnMode = mode ?? (current.mode === "direct" ? undefined : current.mode)
  burnIp(identity, reason, burnMode)
  markIpBurned(identity)
  return identity
}

/** Mark the current verified exit IP as burned (for example after a quota refusal). */
export function burnCurrentEgressIp(reason = "quota limit"): string | undefined {
  const current = getEgressSnapshot()
  if (current.mode === "direct" || !current.exitIp) return undefined
  return burnEgressIp(current.exitIp, reason, current.mode)
}

export function getRotationHistory(limit = 20) {
  return rotationHistory(limit)
}

export function getBurnedIps() {
  return burnedIps()
}

export function clearBurnedEgressIps(): void {
  clearBurnedIps()
  updateEgressSnapshot((current) => ({
    ...current,
    ipUsage: current.ipUsage?.map((item) => {
      const { burnedAt: _burnedAt, ...rest } = item
      return rest
    }),
  }), false)
}

export function getIpUsage() {
  return ipUsage()
}

/** Readiness checklist for the current mode: mode, deps, tunnel, verification, auto-rotate. */
export function readinessEgress(): EgressReadiness {
  const current = getEgressSnapshot()
  const settings = LarpcodeSettings.resolved()
  const mode = current.mode
  const report = inspect()
  const protocol = activeWarpProtocol ?? settings.warpProtocol
  const needed =
    mode === "tor"
      ? ["tor"]
      : mode === "warp"
        ? protocol === "masque"
          ? ["usque"]
          : ["wireproxy", "wgcf"]
        : mode === "hybrid"
          ? protocol === "masque"
            ? ["usque", "tor"]
            : ["wireproxy", "wgcf", "tor"]
          : []
  const relevant = report.dependencies.filter((dependency) => needed.includes(dependency.id))
  const missing = relevant.filter((dependency) => !dependency.installed)
  const tunnelReady = current.phase === "ready" || current.phase === "active"
  const verified = tunnelReady && Boolean(current.exitIp && current.verifiedAt)
  const items: ReadinessItem[] = [
    {
      id: "mode",
      ok: true,
      label: "Mode selected",
      detail: mode === "direct" ? "Direct — no tunnel" : badge(mode),
      ...(mode === "direct" ? { hint: "Select WARP, Tor, Hybrid, or a custom proxy to route traffic." } : {}),
    },
  ]
  if (mode !== "direct") {
    items.push(
      {
        id: "dependencies",
        ok: missing.length === 0,
        label: "Dependencies",
        detail:
          missing.length === 0
            ? relevant.map((dependency) => `${dependency.name} installed`).join(", ") || "Installed"
            : `Missing: ${missing.map((dependency) => dependency.name).join(", ")}`,
        ...(missing.length > 0 ? { hint: "Run `larpcode egress setup` or open Settings › Network.", fix: "setup" as const } : {}),
      },
      {
        id: "tunnel",
        ok: tunnelReady,
        label: `${badge(mode)} tunnel`,
        detail: tunnelReady ? "Ready" : [current.phase, current.step].filter(Boolean).join(" — "),
        ...(!tunnelReady
          ? { hint: current.error ?? "Start the tunnel from Settings › Network or run `larpcode egress setup`.", fix: "setup" as const }
          : {}),
      },
      {
        id: "verified",
        ok: verified,
        label: "Exit verified",
        detail: verified
          ? `${current.exitIp}${
              mode === "warp"
                ? " · WARP on"
                : mode === "hybrid"
                  ? " · Hybrid (Auto)"
                  : mode === "proxy"
                    ? " · Custom proxy"
                    : " · Tor circuit"
            }`
          : "No verified exit IP yet",
        ...(!verified ? { hint: "Run a connection test.", fix: "test" as const } : {}),
      },
      {
        id: "autoRotate",
        ok: true,
        label: "Automatic recovery",
        detail:
          settings.autoReset || settings.autoRotate
            ? `On · rotates up to ${settings.autoRotateMaxPerHour}/hour${settings.autoContinue ? " · continues chats" : ""}`
            : "Off",
      },
    )
  }
  return {
    ready: mode === "direct" || (missing.length === 0 && tunnelReady && verified),
    mode,
    items,
  }
}

/** Pure routing preview: which route a URL would take with the current snapshot. */
export function previewEgressRoute(target: string): RoutePreview {
  const current = getEgressSnapshot()
  const ready = current.mode === "direct" || current.phase === "ready" || current.phase === "active"
  let url: URL
  try {
    url = new URL(target)
  } catch {
    return { ok: false, url: target, mode: current.mode, ready, error: "Enter a valid http(s) URL." }
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, url: target, host: url.hostname, mode: current.mode, ready, error: "Only http and https URLs can be previewed." }
  }
  const decision = decideRoute(current.mode, url, current)
  let transport: string | undefined
  let error: string | undefined
  try {
    transport = selectTransport(decision, current)
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause)
  }
  if (decision.route === "warp" && url.protocol === "http:") {
    error = "Plain HTTP URLs cannot use WARP; the WARP proxy only carries HTTPS CONNECT."
  }
  return {
    ok: error === undefined,
    url: url.href,
    host: decision.host,
    mode: current.mode,
    route: decision.route,
    reason: decision.reason,
    needsTunnel: decision.needsTunnel,
    transport,
    ready,
    error,
  }
}

async function probeTarget(target: string): Promise<EgressProbeResult> {
  const started = Date.now()
  let url: URL
  try {
    url = new URL(target)
  } catch {
    return { url: target, ok: false, durationMs: 0, error: "Enter a valid http(s) URL." }
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { url: target, ok: false, durationMs: 0, error: "Only http and https URLs can be probed." }
  }
  try {
    const snapshot = getEgressSnapshot()
    const response = await routeFetch(url, { method: "GET", signal: AbortSignal.timeout(15_000) }, { snapshot })
    const durationMs = Date.now() - started
    let exitIp: string | undefined
    if (url.hostname === "www.cloudflare.com" && url.pathname.includes("/cdn-cgi/trace")) {
      try {
        const text = await response.text()
        exitIp = /^ip=(.+)$/m.exec(text)?.[1]?.trim()
      } catch {
        /* body is optional */
      }
    }
    return {
      url: url.href,
      ok: response.ok,
      status: response.status,
      durationMs,
      ...(response.ok ? {} : { error: `HTTP ${response.status}` }),
      ...(exitIp ? { exitIp } : {}),
    }
  } catch (error) {
    return {
      url: url.href,
      ok: false,
      durationMs: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function warpSnapshotEndpoint(tunnel: WarpTunnel) {
  return {
    httpUrl: tunnel.httpUrl,
    ...(tunnel.socksUrl ? { socksUrl: tunnel.socksUrl } : {}),
    ...(tunnel.healthPort !== undefined ? { healthPort: tunnel.healthPort } : {}),
    exitIp: tunnel.exitIp,
  }
}

function torSnapshotEndpoint(tunnel: TorTunnel) {
  return {
    socksUrl: tunnel.socksUrl,
    httpUrl: tunnel.httpUrl,
    httpPort: tunnel.httpPort,
    controlPort: tunnel.controlPort,
    exitIp: tunnel.exitIp,
  }
}

function psiphonSnapshotEndpoint(tunnel: PsiphonTunnel) {
  return {
    httpUrl: tunnel.httpUrl,
    exitIp: tunnel.exitIp,
    port: tunnel.httpPort,
    ...(tunnel.region ? { region: tunnel.region } : {}),
    ...(tunnel.usingApp ? { usingApp: true } : {}),
  }
}

function lanternSnapshotEndpoint(tunnel: LanternTunnel) {
  return {
    httpUrl: tunnel.httpUrl,
    ...(tunnel.socksUrl ? { socksUrl: tunnel.socksUrl } : {}),
    exitIp: tunnel.exitIp,
    httpPort: tunnel.httpPort,
    ...(tunnel.socksPort ? { socksPort: tunnel.socksPort } : {}),
    ...(tunnel.server ? { server: tunnel.server } : {}),
    ...(tunnel.usingApp ? { usingApp: true } : {}),
  }
}

function optionalTunnelUnavailable(error: string): boolean {
  return /is not running|is not installed|is not connected|not found|not available/i.test(error)
}

export function getEgressState(): PublicEgressState {
  return publicEgressState(getEgressSnapshot())
}

export function getClientDescriptor(): EgressClientDescriptor {
  return clientDescriptor(getEgressSnapshot())
}

export function waitForEgressChange(listener: (state: EgressSnapshot) => void): () => void {
  return subscribeEgress(listener)
}

function waitForPhase(phases: ReadonlyArray<EgressPhase>, timeoutMs: number): Promise<EgressSnapshot> {
  const current = getEgressSnapshot()
  if (phases.includes(current.phase)) return Promise.resolve(current)
  return new Promise((resolve) => {
    let done = false
    const finish = (snapshot: EgressSnapshot) => {
      if (done) return
      done = true
      clearTimeout(timer)
      unsubscribe()
      resolve(snapshot)
    }
    const timer = setTimeout(() => finish(getEgressSnapshot()), timeoutMs)
    const unsubscribe = subscribeEgress((snapshot) => {
      if (phases.includes(snapshot.phase)) finish(snapshot)
    })
  })
}

/** Startup gate for model requests: wait briefly, then fail closed with an actionable error. */
export async function waitEgressReady(timeoutMs = 35_000, rotationTimeoutMs = 40_000): Promise<EgressSnapshot> {
  let snapshot = getEgressSnapshot()
  if (snapshot.mode === "direct") return snapshot
  if (snapshot.phase === "ready" || snapshot.phase === "active") return snapshot
  if (!started) await startEgressService()
  snapshot = getEgressSnapshot()
  if (snapshot.mode === "direct") return snapshot
  if (snapshot.phase === "ready" || snapshot.phase === "active") return snapshot
  if (snapshot.phase === "starting" || snapshot.phase === "stopping" || snapshot.phase === "off") {
    snapshot = await waitForPhase(["ready", "active", "failed", "off"], timeoutMs)
  } else if (snapshot.phase === "rotating") {
    snapshot = await waitForPhase(["ready", "active", "failed", "off"], rotationTimeoutMs)
  }
  if (snapshot.mode === "direct") return snapshot
  if (snapshot.phase === "ready" || snapshot.phase === "active") return snapshot
  throw new EgressNotReadyError(snapshot, snapshot.phase === "starting" ? "timed out waiting for readiness" : undefined)
}

async function stopActive(options: { keepTor?: boolean } = {}): Promise<void> {
  const owner = egressOwner()
  activeWarp = undefined
  activeWarpProtocol = undefined
  if (!options.keepTor) activeTor = undefined
  activePsiphon = undefined
  activeLantern = undefined
  const proxy = activeProxy
  activeProxy = undefined
  if (proxy) {
    try {
      await proxy.bridge.close()
    } catch {
      /* bridge close is best effort */
    }
  }
  const errors: string[] = []
  try {
    await operations.stopWarp(owner)
  } catch (error) {
    errors.push(`WARP stop failed: ${errorMessage(error)}`)
  }
  try {
    await operations.stopMasque(owner)
  } catch (error) {
    errors.push(`WARP MASQUE stop failed: ${errorMessage(error)}`)
  }
  if (!options.keepTor) {
    try {
      await operations.stopTor(owner)
    } catch (error) {
      errors.push(`Tor stop failed: ${errorMessage(error)}`)
    }
  }
  try {
    await operations.stopPsiphon(owner)
  } catch (error) {
    errors.push(`Psiphon stop failed: ${errorMessage(error)}`)
  }
  try {
    await operations.stopLantern(owner)
  } catch (error) {
    errors.push(`Lantern stop failed: ${errorMessage(error)}`)
  }
  if (errors.length > 0) throw new Error(errors.join("; "))
}

function failedOperation(
  mode: EgressMode,
  step: string,
  error: string,
  carried: ReturnType<typeof historyFields>,
): EgressOperationResult {
  setEgressSnapshot({
    mode,
    phase: "failed",
    step,
    error,
    retryable: true,
    installing: undefined,
    ...carried,
  })
  writeDiag(`[egress] ${mode} ${step} failed: ${error}`)
  if (mode === "warp" || mode === "hybrid") scheduleWarpRecovery(step)
  return { ok: false, state: getEgressState(), error: `${step}: ${error}` }
}

function shuffleProxies<T>(items: readonly T[]): T[] {
  const copy = [...items]
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    const tmp = copy[i]!
    copy[i] = copy[j]!
    copy[j] = tmp
  }
  return copy
}

async function probeProxyBridge(httpUrl: string, timeoutMs = PROXY_PROBE_TIMEOUT_MS): Promise<{ ok: true; ip?: string } | { ok: false; error: string }> {
  const snapshot: EgressSnapshot = { mode: "proxy", phase: "ready", proxy: { httpUrl } }
  try {
    const response = await routeFetch(
      PROXY_PROBE_URL,
      { method: "GET", signal: AbortSignal.timeout(timeoutMs) },
      { snapshot },
    )
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}` }
    const text = await response.text()
    const ip = /^ip=(.+)$/m.exec(text)?.[1]?.trim()
    return { ok: true, ...(ip ? { ip } : {}) }
  } catch (error) {
    return { ok: false, error: errorMessage(error) }
  }
}

async function startProxyCandidate(options: {
  readonly upstream: string
  readonly chainVia?: string
}): Promise<{ bridge: ProxyBridge; exitIp?: string }> {
  proxyBridgeSequence += 1
  const owner = `${egressOwner()}:proxy:${proxyBridgeSequence}`
  const bridge = await startProxyBridge({
    owner,
    upstream: options.upstream,
    ...(options.chainVia ? { chainVia: options.chainVia } : {}),
  })
  const probe = await probeProxyBridge(bridge.url)
  if (!probe.ok) {
    await bridge.close().catch(() => undefined)
    throw new Error(probe.error)
  }
  return { bridge, ...(probe.ip ? { exitIp: probe.ip } : {}) }
}

async function selectProxy(options: {
  readonly currentIp?: string
  readonly skipSameIp?: boolean
  readonly steps?: string[]
} = {}): Promise<{ proxy: ActiveProxy; endIp?: string } | undefined> {
  const settings = LarpcodeSettings.resolved()
  const candidates = settings.customProxies
  if (candidates.length === 0) return undefined
  let chainVia: string | undefined
  if (settings.chainProxiesViaWarp) {
    chainVia = activeWarp?.httpUrl
    if (!chainVia) throw new Error("WARP is not running for proxy chaining")
  }
  const currentIdentity = canonicalEgressIdentity(options.currentIp ?? "")
  let attempts = 0
  for (const upstream of shuffleProxies(candidates)) {
    if (attempts >= PROXY_PROBE_LIMIT) break
    attempts += 1
    const parsed = parseProxyUrl(upstream)
    if (!parsed) continue
    const knownIp = proxyExitIps.get(upstream)
    if (knownIp && isBurnedIp(knownIp)) {
      options.steps?.push(`skip burned proxy=${proxyLabel(upstream)}`)
      continue
    }
    try {
      const started = await startProxyCandidate({ upstream, ...(chainVia ? { chainVia } : {}) })
      const exitIp = started.exitIp
      if (exitIp && isBurnedIp(exitIp)) {
        options.steps?.push(`skip burned ip=${exitIp} proxy=${proxyLabel(upstream)}`)
        await started.bridge.close().catch(() => undefined)
        continue
      }
      if (
        options.skipSameIp &&
        exitIp &&
        currentIdentity &&
        (canonicalEgressIdentity(exitIp) || exitIp) === currentIdentity
      ) {
        options.steps?.push(`skip same ip=${exitIp} proxy=${proxyLabel(upstream)}`)
        await started.bridge.close().catch(() => undefined)
        continue
      }
      if (exitIp) proxyExitIps.set(upstream, exitIp)
      options.steps?.push(`proxy=${proxyLabel(upstream)} ip=${exitIp ?? "unverified"}`)
      return {
        proxy: { bridge: started.bridge, upstream, label: proxyLabel(upstream), ...(exitIp ? { exitIp } : {}) },
        ...(exitIp ? { endIp: exitIp } : {}),
      }
    } catch (error) {
      options.steps?.push(`proxy failed=${proxyLabel(upstream)} error=${errorMessage(error)}`)
    }
  }
  return undefined
}

async function runRotateUrlHook(settings: { readonly rotateUrl: string }): Promise<void> {
  const value = settings.rotateUrl.trim()
  if (!value) return
  let response: Response
  try {
    response = await rawFetch()(value, {
      method: "GET",
      proxy: false,
      signal: AbortSignal.timeout(15_000),
    } as RequestInit)
  } catch {
    throw new Error("The change-IP URL did not answer.")
  }
  if (!response.ok) throw new Error("The change-IP URL did not answer.")
  // Give the user's router/VPN provider a moment to apply the new address.
  await sleep(2_000)
}

async function applyModeLocked(
  mode: EgressMode,
  token: OperationToken,
  options: { keepRotation?: boolean; preserveRecovery?: boolean } = {},
): Promise<EgressOperationResult> {
  const previous = getEgressSnapshot()
  const carried = historyFields(previous)
  if (!options.preserveRecovery) clearWarpRecovery(true)
  if (isCancelled(token)) return cancelledOperation(mode)
  // Keep the supervised Tor daemon (and its HTTP bridge) warm across Tor and
  // WARP switches so switching back does not pay bootstrap again. Direct,
  // explicit stop, and shutdown still tear it down.
  const keepTor = mode !== "direct" && (previous.mode === "tor" || activeTor !== undefined)
  try {
    await stopActive({ keepTor })
  } catch (error) {
    if (isCancelled(token)) return cancelledOperation(mode)
    return failedOperation(mode, "stop", errorMessage(error), carried)
  }
  if (isCancelled(token)) return cancelledOperation(mode)
  if (mode === "direct") {
    setEgressSnapshot({ mode: "direct", phase: "off", ...carried })
    return { ok: true, state: getEgressState() }
  }
  markTunnelOperation(token)
  if (mode === "warp") {
    const protocol = LarpcodeSettings.resolved().warpProtocol
    setEgressSnapshot({
      mode: "warp",
      phase: "starting",
      step: "Starting WARP",
      error: undefined,
      installing: undefined,
      ...carried,
    })
    try {
      return await enqueueFreeSetupWarp(carried, token, protocol)
    } catch (error) {
      if (isCancelled(token)) {
        if (supersededTunnelCleanup(token)) return cancelledOperation("warp")
        // A thrown cancelled startup can still own a partial child; stop it
        // unless a newer tunnel request has taken over.
        const stop = protocol === "masque" ? operations.stopMasque : operations.stopWarp
        try {
          await stop(egressOwner())
        } catch {
          /* cancelled startup cleanup is best effort */
        }
        activeWarp = undefined
        activeWarpProtocol = undefined
        return cancelledOperation("warp")
      }
      activeWarp = undefined
      return failedOperation("warp", "startup", errorMessage(error), carried)
    }
  }
  if (mode === "hybrid") {
    const protocol = LarpcodeSettings.resolved().warpProtocol
    setEgressSnapshot({
      mode: "hybrid",
      phase: "starting",
      step: "Starting Hybrid (Auto)",
      error: undefined,
      installing: undefined,
      ...carried,
    })
    const errors: string[] = []
    const cleanupCancelled = async () => {
      if (supersededTunnelCleanup(token)) return
      const stop = protocol === "masque" ? operations.stopMasque : operations.stopWarp
      activeWarp = undefined
      activeWarpProtocol = undefined
      activeTor = undefined
      activePsiphon = undefined
      activeLantern = undefined
      await Promise.allSettled([
        stop(egressOwner()),
        operations.stopTor(egressOwner()),
        operations.stopPsiphon(egressOwner()),
        operations.stopLantern(egressOwner()),
      ])
    }
    const onInstalling = (info: { id: string; name: string; version: string } | undefined) => {
      if (isCancelled(token)) return
      updateEgressSnapshot((current) => ({
        ...current,
        installing: info,
        step: info ? `Installing ${info.name} ${info.version}` : current.step,
      }))
    }
    const setupWarpFn = protocol === "masque" ? operations.setupMasque : operations.setupWarp
    try {
      const warpRes = await setupWarpFn({
        owner: egressOwner(),
        log: (line) => writeDiag(line),
        onInstalling,
        cancelled: () => isCancelled(token),
        maxEndpointAttempts: WARP_ENDPOINT_ATTEMPTS,
      })
      if (isCancelled(token) || (!warpRes.ok && warpRes.step === "cancelled")) {
        await cleanupCancelled()
        return cancelledOperation("hybrid")
      }
      if (warpRes.ok) {
        activeWarp = warpRes.tunnel
        activeWarpProtocol = protocol
      } else {
        activeWarp = undefined
        activeWarpProtocol = undefined
        errors.push(`WARP: ${withMasqueHint(protocol, warpRes.step, warpRes.error)}`)
        writeDiag(`[egress] hybrid warp setup failed step=${warpRes.step} error=${warpRes.error}`)
        logFailureTail("warp-setup", warpRes.logTail)
      }
    } catch (error) {
      activeWarp = undefined
      activeWarpProtocol = undefined
      if (isCancelled(token)) {
        await cleanupCancelled()
        return cancelledOperation("hybrid")
      }
      errors.push(`WARP: ${withMasqueHint(protocol, "startup", errorMessage(error))}`)
    }
    if (isCancelled(token)) {
      await cleanupCancelled()
      return cancelledOperation("hybrid")
    }
    // Start the remaining available tunnels together so one slow bootstrap
    // does not delay the others. Tor reuses its warm daemon across switches.
    const settle = async <T,>(task: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> => {
      try {
        return { ok: true, value: await task() }
      } catch (error) {
        return { ok: false, error }
      }
    }
    const [torSettled, psiphonSettled, lanternSettled] = await Promise.all([
      activeTor
        ? Promise.resolve(undefined)
        : settle(() =>
            operations.setupTor({
              owner: egressOwner(),
              log: (line) => writeDiag(line),
              onInstalling,
              cancelled: () => isCancelled(token),
            }),
          ),
      settle(() =>
        operations.setupPsiphon({
          owner: egressOwner(),
          log: (line) => writeDiag(line),
          onInstalling,
          cancelled: () => isCancelled(token),
        }),
      ),
      settle(() =>
        operations.setupLantern({
          owner: egressOwner(),
          log: (line) => writeDiag(line),
          cancelled: () => isCancelled(token),
        }),
      ),
    ])
    if (isCancelled(token)) {
      await cleanupCancelled()
      return cancelledOperation("hybrid")
    }
    if (torSettled) {
      if (!torSettled.ok) {
        activeTor = undefined
        errors.push(`Tor: ${errorMessage(torSettled.error)}`)
      } else {
        const torRes = torSettled.value
        if (torRes.ok) {
          activeTor = torRes.tunnel
        } else {
          activeTor = undefined
          errors.push(`Tor: ${torRes.error}`)
        }
      }
    }
    if (psiphonSettled.ok) {
      const res = psiphonSettled.value
      if (res.ok) {
        activePsiphon = res.tunnel
      } else if (!optionalTunnelUnavailable(res.error)) {
        activePsiphon = undefined
        errors.push(`Psiphon: ${res.error}`)
        writeDiag(`[egress] hybrid psiphon setup failed step=${res.step} error=${res.error}`)
      } else {
        writeDiag(`[egress] hybrid psiphon unavailable: ${res.error}`)
      }
    } else {
      errors.push(`Psiphon: ${errorMessage(psiphonSettled.error)}`)
    }
    if (lanternSettled.ok) {
      const res = lanternSettled.value
      if (res.ok) {
        activeLantern = res.tunnel
      } else if (!optionalTunnelUnavailable(res.error)) {
        activeLantern = undefined
        errors.push(`Lantern: ${res.error}`)
        writeDiag(`[egress] hybrid lantern setup failed step=${res.step} error=${res.error}`)
      } else {
        writeDiag(`[egress] hybrid lantern unavailable: ${res.error}`)
      }
    } else {
      errors.push(`Lantern: ${errorMessage(lanternSettled.error)}`)
    }
    if (isCancelled(token)) {
      await cleanupCancelled()
      return cancelledOperation("hybrid")
    }
    if (!activeWarp && !activeTor && !activePsiphon && !activeLantern) {
      return failedOperation(
        "hybrid",
        "startup",
        errors.join("; ") || "All Hybrid tunnels failed to start",
        carried,
      )
    }
    if (!options.preserveRecovery) clearWarpRecovery(true)
    setEgressSnapshot({
      mode: "hybrid",
      phase: "ready",
      ...(activeWarp ? { warp: warpSnapshotEndpoint(activeWarp) } : {}),
      ...(activeTor ? { tor: torSnapshotEndpoint(activeTor) } : {}),
      ...(activePsiphon ? { psiphon: psiphonSnapshotEndpoint(activePsiphon) } : {}),
      ...(activeLantern ? { lantern: lanternSnapshotEndpoint(activeLantern) } : {}),
      exitIp: activeWarp?.exitIp ?? activePsiphon?.exitIp ?? activeLantern?.exitIp ?? activeTor?.exitIp,
      verifiedAt: Date.now(),
      step: undefined,
      error: errors.length > 0 ? errors.join("; ") : undefined,
      retryable: undefined,
      installing: undefined,
      ...carried,
    })
    if (!activeWarp && (activeTor || activePsiphon || activeLantern)) {
      scheduleWarpRecovery(options.preserveRecovery ? "recovery" : "startup")
    }
    return { ok: true, state: getEgressState() }
  }

  if (mode === "proxy") {
    const settings = LarpcodeSettings.resolved()
    if (settings.customProxies.length === 0) {
      return failedOperation(
        "proxy",
        "config",
        "No custom proxies are configured. Add at least one http(s) or socks5 proxy URL in Network settings.",
        carried,
      )
    }
    const protocol = settings.warpProtocol
    setEgressSnapshot({
      mode: "proxy",
      phase: "starting",
      step: "Starting custom proxy",
      error: undefined,
      installing: undefined,
      ...carried,
    })
    const cleanupChain = async () => {
      if (!settings.chainProxiesViaWarp) return
      const stop = protocol === "masque" ? operations.stopMasque : operations.stopWarp
      activeWarp = undefined
      activeWarpProtocol = undefined
      try {
        await stop(egressOwner())
      } catch {
        /* best effort */
      }
    }
    if (settings.chainProxiesViaWarp) {
      const setupWarpFn = protocol === "masque" ? operations.setupMasque : operations.setupWarp
      try {
        const warpRes = await setupWarpFn({
          owner: egressOwner(),
          log: (line) => writeDiag(line),
          onInstalling: (info) => {
            if (isCancelled(token)) return
            updateEgressSnapshot((current) => ({
              ...current,
              installing: info,
              step: info ? `Installing ${info.name} ${info.version}` : current.step,
            }))
          },
          cancelled: () => isCancelled(token),
          maxEndpointAttempts: WARP_ENDPOINT_ATTEMPTS,
        })
        if (isCancelled(token) || (!warpRes.ok && warpRes.step === "cancelled")) {
          await cleanupChain()
          return cancelledOperation("proxy")
        }
        if (!warpRes.ok) {
          const error = `WARP (required for proxy chaining): ${withMasqueHint(protocol, warpRes.step, warpRes.error)}`
          await cleanupChain()
          return failedOperation("proxy", warpRes.step ?? "startup", error, carried)
        }
        activeWarp = warpRes.tunnel
        activeWarpProtocol = protocol
      } catch (error) {
        if (isCancelled(token)) {
          await cleanupChain()
          return cancelledOperation("proxy")
        }
        await cleanupChain()
        return failedOperation("proxy", "startup", `WARP (required for proxy chaining): ${errorMessage(error)}`, carried)
      }
    }
    if (isCancelled(token)) {
      await cleanupChain()
      return cancelledOperation("proxy")
    }
    try {
      const selected = await selectProxy()
      if (isCancelled(token)) {
        if (selected) await selected.proxy.bridge.close().catch(() => undefined)
        await cleanupChain()
        return cancelledOperation("proxy")
      }
      if (!selected) {
        await cleanupChain()
        return failedOperation(
          "proxy",
          "startup",
          "No configured custom proxy answered the readiness probe.",
          carried,
        )
      }
      activeProxy = selected.proxy
      setEgressSnapshot({
        mode: "proxy",
        phase: "ready",
        proxy: {
          httpUrl: selected.proxy.bridge.url,
          ...(selected.proxy.exitIp ? { exitIp: selected.proxy.exitIp } : {}),
          label: selected.proxy.label,
        },
        exitIp: selected.proxy.exitIp,
        verifiedAt: Date.now(),
        step: undefined,
        error: undefined,
        retryable: undefined,
        installing: undefined,
        ...carried,
      })
      return { ok: true, state: getEgressState() }
    } catch (error) {
      await cleanupChain()
      return failedOperation("proxy", "startup", errorMessage(error), carried)
    }
  }

  setEgressSnapshot({
    mode: "tor",
    phase: "starting",
    step: "Starting Tor",
    error: undefined,
    installing: undefined,
    ...carried,
  })
  try {
    const outcome = await operations.setupTor({
      owner: egressOwner(),
      log: (line) => writeDiag(line),
      onInstalling: (info) => {
        if (isCancelled(token)) return
        updateEgressSnapshot((current) => ({
          ...current,
          installing: info,
          step: info ? `Installing ${info.name} ${info.version}` : current.step,
        }))
      },
      cancelled: () => isCancelled(token),
    })
    if (isCancelled(token)) {
      // A newer WARP operation never uses Tor, so a late Tor child from this
      // cancelled startup must still be stopped. Newer Tor/Hybrid operations
      // own Tor themselves and clean up or reuse it.
      if (supersededTunnelCleanup(token)) {
        if (getEgressSnapshot().mode === "warp") {
          try {
            await operations.stopTor(egressOwner())
          } catch {
            /* cancelled startup cleanup is best effort */
          }
        }
        return cancelledOperation("tor")
      }
      try {
        await operations.stopTor(egressOwner())
      } catch {
        /* cancelled startup cleanup is best effort */
      }
      activeTor = undefined
      return cancelledOperation("tor")
    }
    if (!outcome.ok) {
      activeTor = undefined
      setEgressSnapshot({
        mode: "tor",
        phase: "failed",
        step: outcome.step,
        error: outcome.error,
        retryable: true,
        installing: undefined,
        ...carried,
      })
      return { ok: false, state: getEgressState(), error: `${outcome.step}: ${outcome.error}` }
    }
    activeTor = outcome.tunnel
    setEgressSnapshot({
      mode: "tor",
      phase: "ready",
      tor: {
        socksUrl: outcome.tunnel.socksUrl,
        httpUrl: outcome.tunnel.httpUrl,
        httpPort: outcome.tunnel.httpPort,
        controlPort: outcome.tunnel.controlPort,
        exitIp: outcome.tunnel.exitIp,
      },
      exitIp: outcome.tunnel.exitIp,
      verifiedAt: Date.now(),
      step: undefined,
      error: undefined,
      retryable: undefined,
      installing: undefined,
      ...carried,
    })
    return { ok: true, state: getEgressState() }
  } catch (error) {
    if (isCancelled(token)) {
      if (supersededTunnelCleanup(token)) {
        if (getEgressSnapshot().mode === "warp") {
          try {
            await operations.stopTor(egressOwner())
          } catch {
            /* cancelled startup cleanup is best effort */
          }
        }
        return cancelledOperation("tor")
      }
      // A thrown cancelled startup can still own a partial child; stop it
      // unless a newer tunnel request has taken over.
      try {
        await operations.stopTor(egressOwner())
      } catch {
        /* cancelled startup cleanup is best effort */
      }
      activeTor = undefined
      return cancelledOperation("tor")
    }
    activeTor = undefined
    return failedOperation("tor", "startup", errorMessage(error), carried)
  }
}

async function enqueueFreeSetupWarp(
  carried: ReturnType<typeof historyFields>,
  token: OperationToken,
  protocol: WarpProtocol,
  endpointAttempts = WARP_ENDPOINT_ATTEMPTS,
): Promise<EgressOperationResult> {
  const setup = protocol === "masque" ? operations.setupMasque : operations.setupWarp
  const outcome = await setup({
    owner: egressOwner(),
    log: (line) => writeDiag(line),
    onInstalling: (info) => {
      if (isCancelled(token)) return
      updateEgressSnapshot((current) => ({
        ...current,
        installing: info,
        step: info ? `Installing ${info.name} ${info.version}` : current.step,
      }))
    },
    cancelled: () => isCancelled(token),
    maxEndpointAttempts: endpointAttempts,
  })
  if (isCancelled(token) || (!outcome.ok && outcome.step === "cancelled")) {
    if (supersededTunnelCleanup(token)) return cancelledOperation("warp")
    // A cancelled setup can leave a partial child even when it reported a
    // failure, so always stop our tunnel unless a newer request owns it now.
    const stop = protocol === "masque" ? operations.stopMasque : operations.stopWarp
    try {
      await stop(egressOwner())
    } catch {
      /* cancelled startup cleanup is best effort */
    }
    activeWarp = undefined
    activeWarpProtocol = undefined
    return cancelledOperation("warp")
  }
  if (!outcome.ok) {
    const error = withMasqueHint(protocol, outcome.step, outcome.error)
    activeWarp = undefined
    activeWarpProtocol = undefined
    setEgressSnapshot({
      mode: "warp",
      phase: "failed",
      step: outcome.step,
      error,
      retryable: true,
      installing: undefined,
      ...carried,
    })
    writeDiag(`[egress] warp setup failed step=${outcome.step} error=${error}`)
    logFailureTail("warp-setup", outcome.logTail)
    scheduleWarpRecovery("setup")
    return { ok: false, state: getEgressState(), error: `${outcome.step}: ${error}` }
  }
  clearWarpRecovery(true)
  activeWarp = outcome.tunnel
  activeWarpProtocol = protocol
  setEgressSnapshot({
    mode: "warp",
    phase: "ready",
    warp: warpSnapshotEndpoint(outcome.tunnel),
    exitIp: outcome.tunnel.exitIp,
    verifiedAt: Date.now(),
    step: undefined,
    error: undefined,
    retryable: undefined,
    installing: undefined,
    ...carried,
  })
  return { ok: true, state: getEgressState() }
}

/**
 * Start the server's egress lifecycle from persisted settings. Seed the
 * snapshot synchronously before any model request can run; setup proceeds in
 * the background and requests fail closed until readiness is proven.
 */
export function startEgressWatchdog(intervalMs = WATCHDOG_INTERVAL_MS): void {
  if (watchdogTimer) return
  watchdogTimer = setInterval(() => {
    void watchdogTick()
  }, intervalMs)
  const timer = watchdogTimer as unknown as { unref?: () => void }
  timer.unref?.()
}

export function stopEgressWatchdog(): void {
  resetWatchdogProgress()
  clearWarpRecovery(true)
  if (!watchdogTimer) return
  clearInterval(watchdogTimer)
  watchdogTimer = undefined
}

type WatchdogTunnel = {
  readonly mode: "warp" | "tor" | "psiphon" | "lantern"
  readonly tunnelSeq: number
  readonly protocol?: WarpProtocol
  readonly httpUrl?: string
  readonly socksPort?: number
}

function snapshotPort(url: string | undefined): number | undefined {
  if (!url) return undefined
  try {
    const parsed = new URL(url)
    const port = parsed.port ? Number(parsed.port) : NaN
    return Number.isInteger(port) && port > 0 ? port : undefined
  } catch {
    return undefined
  }
}

function watchdogTunnelFromSnapshot(snapshot: EgressSnapshot): WatchdogTunnel | undefined {
  if (snapshot.mode === "warp" || (snapshot.mode === "hybrid" && (activeWarp || snapshot.warp?.httpUrl))) {
    const httpUrl = activeWarp?.httpUrl ?? snapshot.warp?.httpUrl
    if (!httpUrl) return undefined
    const socksUrl = activeWarp?.socksUrl ?? snapshot.warp?.socksUrl
    return {
      mode: "warp",
      tunnelSeq: tunnelRequests,
      protocol: activeWarpProtocol,
      httpUrl,
      socksPort: activeWarp?.socksPort ?? snapshotPort(socksUrl),
    }
  }
  if (snapshot.mode === "tor" || snapshot.mode === "hybrid") {
    const tor = activeTor ?? parseTorFromSnapshot(snapshot)
    if (tor) return { mode: "tor", tunnelSeq: tunnelRequests, socksPort: tor.socksPort }
  }
  if (snapshot.mode === "hybrid") {
    const psiphon = activePsiphon?.httpUrl ?? snapshot.psiphon?.httpUrl
    if (psiphon) return { mode: "psiphon", tunnelSeq: tunnelRequests, httpUrl: psiphon }
    const lantern = activeLantern?.httpUrl ?? snapshot.lantern?.httpUrl
    if (lantern) return { mode: "lantern", tunnelSeq: tunnelRequests, httpUrl: lantern }
  }
  return undefined
}

/** True only while the exact tunnel generation the probe started against is still live. */
function matchesWatchdogTunnel(captured: WatchdogTunnel, snapshot: EgressSnapshot): boolean {
  if (snapshot.mode !== captured.mode && snapshot.mode !== "hybrid") return false
  if (snapshot.phase !== "ready" && snapshot.phase !== "active") return false
  if (tunnelRequests !== captured.tunnelSeq) return false
  if (captured.mode === "warp") {
    if (activeWarpProtocol !== captured.protocol) return false
    const httpUrl = activeWarp?.httpUrl ?? snapshot.warp?.httpUrl
    if (httpUrl !== captured.httpUrl) return false
    const socksUrl = activeWarp?.socksUrl ?? snapshot.warp?.socksUrl
    const socksPort = activeWarp?.socksPort ?? snapshotPort(socksUrl)
    return socksPort === captured.socksPort
  }
  if (captured.mode === "tor") {
    const tor = activeTor ?? parseTorFromSnapshot(snapshot)
    return tor?.socksPort === captured.socksPort
  }
  if (captured.mode === "psiphon") {
    return (activePsiphon?.httpUrl ?? snapshot.psiphon?.httpUrl) === captured.httpUrl
  }
  return (activeLantern?.httpUrl ?? snapshot.lantern?.httpUrl) === captured.httpUrl
}

/**
 * Serialize watchdog failure cleanup behind tunnel operations and re-check the
 * tunnel generation before stopping children and before writing the snapshot,
 * so a stale probe cannot kill or overwrite a newer tunnel or Direct switch.
 */
function scheduleWatchdogFailure(captured: WatchdogTunnel, error: string, detail: string): Promise<void> {
  return enqueue(
    async (token) => {
      if (isCancelled(token)) return
      if (!matchesWatchdogTunnel(captured, getEgressSnapshot())) return
      if (captured.mode === "warp") {
        try {
          await operations.stopWarp(egressOwner())
        } catch {
          /* watchdog cleanup is best effort */
        }
        try {
          await operations.stopMasque(egressOwner())
        } catch {
          /* watchdog cleanup is best effort */
        }
      } else if (captured.mode === "tor") {
        try {
          await operations.stopTor(egressOwner())
        } catch {
          /* watchdog cleanup is best effort */
        }
      } else if (captured.mode === "psiphon") {
        try {
          await operations.stopPsiphon(egressOwner())
        } catch {
          /* watchdog cleanup is best effort */
        }
      } else {
        try {
          await operations.stopLantern(egressOwner())
        } catch {
          /* watchdog cleanup is best effort */
        }
      }
      if (isCancelled(token)) return
      const current = getEgressSnapshot()
      if (!matchesWatchdogTunnel(captured, current)) return
      if (current.mode === "hybrid") {
        let applied = false
        updateEgressSnapshot((snap) => {
          if (!matchesWatchdogTunnel(captured, snap)) return snap
          applied = true
          const hasWarp = captured.mode === "warp" ? false : Boolean(activeWarp || snap.warp?.httpUrl)
          const hasTor = captured.mode === "tor" ? false : Boolean(activeTor || snap.tor?.socksUrl)
          const hasPsiphon = captured.mode === "psiphon" ? false : Boolean(activePsiphon || snap.psiphon?.httpUrl)
          const hasLantern = captured.mode === "lantern" ? false : Boolean(activeLantern || snap.lantern?.httpUrl)
          if (!hasWarp && !hasTor && !hasPsiphon && !hasLantern) {
            return {
              ...snap,
              phase: "failed",
              step: "watchdog",
              error,
              retryable: true,
            }
          }
          const exitIp =
            hasWarp
              ? (activeWarp?.exitIp ?? snap.warp?.exitIp ?? snap.exitIp)
              : hasPsiphon
                ? (activePsiphon?.exitIp ?? snap.psiphon?.exitIp ?? snap.exitIp)
                : hasLantern
                  ? (activeLantern?.exitIp ?? snap.lantern?.exitIp ?? snap.exitIp)
                  : (activeTor?.exitIp ?? snap.tor?.exitIp ?? snap.exitIp)
          const next = { ...snap, exitIp, error, step: undefined, retryable: undefined }
          if (!hasWarp) next.warp = undefined
          if (!hasTor) next.tor = undefined
          if (!hasPsiphon) next.psiphon = undefined
          if (!hasLantern) next.lantern = undefined
          return next
        })
        if (!applied) return
        if (captured.mode === "warp") {
          activeWarp = undefined
          activeWarpProtocol = undefined
        } else if (captured.mode === "tor") {
          activeTor = undefined
        } else if (captured.mode === "psiphon") {
          activePsiphon = undefined
        } else {
          activeLantern = undefined
        }
        writeDiag(`[egress] watchdog ${captured.mode} failed in hybrid: ${detail}`)
        if (captured.mode === "warp") scheduleWarpRecovery("watchdog")
        return
      }
      let applied = false
      updateEgressSnapshot((snap) => {
        if (!matchesWatchdogTunnel(captured, snap)) return snap
        applied = true
        return {
          ...snap,
          phase: "failed",
          step: "watchdog",
          error,
          retryable: true,
        }
      })
      if (!applied) return
      if (captured.mode === "warp") {
        activeWarp = undefined
        activeWarpProtocol = undefined
      } else if (captured.mode === "tor") {
        activeTor = undefined
      } else if (captured.mode === "psiphon") {
        activePsiphon = undefined
      } else {
        activeLantern = undefined
      }
      if (captured.mode === "warp") {
        writeDiag(`[egress] watchdog warp failed: ${detail}`)
        scheduleWarpRecovery("watchdog")
      } else {
        writeDiag(`[egress] watchdog ${captured.mode} failed: ${detail}`)
      }
    },
    () => undefined,
  )
}

async function watchdogHybridTick(snapshot: EgressSnapshot): Promise<void> {
  const warpHttp = activeWarp?.httpUrl ?? snapshot.warp?.httpUrl
  const warpCaptured: WatchdogTunnel | undefined = warpHttp
    ? {
        mode: "warp",
        tunnelSeq: tunnelRequests,
        protocol: activeWarpProtocol,
        httpUrl: warpHttp,
        socksPort: activeWarp?.socksPort ?? snapshotPort(activeWarp?.socksUrl ?? snapshot.warp?.socksUrl),
      }
    : undefined
  const torCurrent = activeTor ?? parseTorFromSnapshot(snapshot)
  const torCaptured: WatchdogTunnel | undefined = torCurrent
    ? { mode: "tor", tunnelSeq: tunnelRequests, socksPort: torCurrent.socksPort }
    : undefined
  const psiphonHttp = activePsiphon?.httpUrl ?? snapshot.psiphon?.httpUrl
  const psiphonCaptured: WatchdogTunnel | undefined = psiphonHttp
    ? { mode: "psiphon", tunnelSeq: tunnelRequests, httpUrl: psiphonHttp }
    : undefined
  const lanternHttp = activeLantern?.httpUrl ?? snapshot.lantern?.httpUrl
  const lanternCaptured: WatchdogTunnel | undefined = lanternHttp
    ? { mode: "lantern", tunnelSeq: tunnelRequests, httpUrl: lanternHttp }
    : undefined
  if (!warpCaptured && !torCaptured && !psiphonCaptured && !lanternCaptured) {
    resetWatchdogProgress()
    return
  }
  const key = `hybrid:${tunnelRequests}:${warpCaptured?.httpUrl ?? ""}:${torCaptured?.socksPort ?? ""}:${psiphonCaptured?.httpUrl ?? ""}:${lanternCaptured?.httpUrl ?? ""}`
  if (watchdogMode !== "hybrid" || watchdogKey !== key) {
    watchdogMode = "hybrid"
    watchdogKey = key
    watchdogKeySince = Date.now()
    watchdogFailures = 0
    watchdogTunnelFailures.warp = 0
    watchdogTunnelFailures.tor = 0
    watchdogTunnelFailures.psiphon = 0
    watchdogTunnelFailures.lantern = 0
  }
  if (warpCaptured) {
    const trace = await probeWarpTrace(warpCaptured.httpUrl!, WATCHDOG_WARP_PROBE_TIMEOUT_MS)
    const current = getEgressSnapshot()
    if (!matchesWatchdogTunnel(warpCaptured, current)) return
    if (!trace.ok) {
      if (Date.now() - watchdogKeySince < WATCHDOG_GRACE_MS) {
        writeDiag(`[egress] watchdog hybrid warp probe failed during grace window (not counted): ${trace.error}`)
      } else {
        watchdogTunnelFailures.warp += 1
        writeDiag(
          `[egress] watchdog hybrid warp probe failed (${watchdogTunnelFailures.warp}/${WATCHDOG_FAILURE_THRESHOLD}): ${trace.error}`,
        )
        if (watchdogTunnelFailures.warp >= WATCHDOG_FAILURE_THRESHOLD) {
          watchdogTunnelFailures.warp = 0
          await scheduleWatchdogFailure(warpCaptured, `WARP health check failed: ${trace.error}`, trace.error)
          if (getEgressSnapshot().phase === "failed") return
        }
      }
    } else {
      watchdogTunnelFailures.warp = 0
      clearWarpRecovery(true)
      if (trace.ip !== current.exitIp) {
        let applied = false
        updateEgressSnapshot((snap) => {
          if (!matchesWatchdogTunnel(warpCaptured, snap) || snap.exitIp === trace.ip) return snap
          applied = true
          return {
            ...snap,
            exitIp: trace.ip,
            verifiedAt: Date.now(),
            warp: snap.warp ? { ...snap.warp, exitIp: trace.ip } : snap.warp,
          }
        })
        if (applied) {
          writeDiag(`[egress] watchdog hybrid warp ip changed ${current.exitIp ?? "unknown"} -> ${trace.ip}`)
          if (activeWarp) activeWarp = { ...activeWarp, exitIp: trace.ip }
        }
      }
      if (Date.now() - watchdogRouteCheckedAt >= WATCHDOG_ROUTE_INTERVAL_MS) {
        watchdogRouteCheckedAt = Date.now()
        const route = await operations.checkWarpRoute(trace.ip, { log: (line) => writeDiag(line) })
        const after = getEgressSnapshot()
        if (after.mode !== "hybrid" || (after.phase !== "ready" && after.phase !== "active")) return
        if (!route.ok) {
          watchdogTunnelFailures.warp = 0
          await scheduleWatchdogFailure(warpCaptured, route.problem.error, route.problem.error)
          writeDiag(`[egress] watchdog hybrid wrong warp route: ${route.problem.error}`)
          if (getEgressSnapshot().phase === "failed") return
        }
      }
    }
  }
  const mid = getEgressSnapshot()
  const torNow = activeTor ?? parseTorFromSnapshot(mid)
  if (
    torCaptured &&
    torNow &&
    mid.mode === "hybrid" &&
    mid.tor?.socksUrl &&
    matchesWatchdogTunnel(torCaptured, mid)
  ) {
    const proof = await probeTorExit(torCaptured.socksPort ?? torNow.socksPort, 5_000)
    const current = getEgressSnapshot()
    if (!matchesWatchdogTunnel(torCaptured, current)) return
    if (!proof.ok) {
      watchdogTunnelFailures.tor += 1
      writeDiag(
        `[egress] watchdog hybrid tor probe failed (${watchdogTunnelFailures.tor}/${WATCHDOG_FAILURE_THRESHOLD}): ${proof.error}`,
      )
      if (watchdogTunnelFailures.tor >= WATCHDOG_FAILURE_THRESHOLD) {
        watchdogTunnelFailures.tor = 0
        await scheduleWatchdogFailure(torCaptured, `Tor health check failed: ${proof.error}`, proof.error)
      }
      return
    }
    watchdogTunnelFailures.tor = 0
    const torIsPrimary =
      !activeWarp &&
      !current.warp?.httpUrl &&
      !activePsiphon &&
      !current.psiphon?.httpUrl &&
      !activeLantern &&
      !current.lantern?.httpUrl
    const nextExitIp = torIsPrimary ? proof.ip : current.exitIp
    if (proof.ip !== current.tor?.exitIp || nextExitIp !== current.exitIp) {
      let applied = false
      updateEgressSnapshot((snap) => {
        if (!matchesWatchdogTunnel(torCaptured, snap)) return snap
        if (snap.tor?.exitIp === proof.ip && snap.exitIp === nextExitIp) return snap
        applied = true
        return {
          ...snap,
          exitIp: nextExitIp,
          verifiedAt: Date.now(),
          tor: snap.tor ? { ...snap.tor, exitIp: proof.ip } : snap.tor,
        }
      })
      if (applied) {
        writeDiag(`[egress] watchdog hybrid tor ip changed ${current.tor?.exitIp ?? "unknown"} -> ${proof.ip}`)
      }
      if (activeTor) activeTor = { ...activeTor, exitIp: proof.ip }
    }
  }
  for (const captured of [psiphonCaptured, lanternCaptured]) {
    if (!captured) continue
    const current = getEgressSnapshot()
    if (!matchesWatchdogTunnel(captured, current) || current.mode !== "hybrid") continue
    const label = captured.mode === "psiphon" ? "Psiphon" : "Lantern"
    const proof =
      captured.mode === "psiphon"
        ? await operations.probePsiphonExit(captured.httpUrl!)
        : await operations.probeLanternExit(captured.httpUrl!)
    const after = getEgressSnapshot()
    if (!matchesWatchdogTunnel(captured, after) || after.mode !== "hybrid") continue
    if (!proof.ok) {
      watchdogTunnelFailures[captured.mode] += 1
      writeDiag(
        `[egress] watchdog hybrid ${captured.mode} probe failed (${watchdogTunnelFailures[captured.mode]}/${WATCHDOG_FAILURE_THRESHOLD}): ${proof.error}`,
      )
      if (watchdogTunnelFailures[captured.mode] >= WATCHDOG_FAILURE_THRESHOLD) {
        watchdogTunnelFailures[captured.mode] = 0
        await scheduleWatchdogFailure(captured, `${label} health check failed: ${proof.error}`, proof.error)
      }
      continue
    }
    watchdogTunnelFailures[captured.mode] = 0
    const oldIp = captured.mode === "psiphon" ? after.psiphon?.exitIp : after.lantern?.exitIp
    const hasWarp = Boolean(activeWarp || after.warp?.httpUrl)
    const hasPsiphon = captured.mode === "psiphon" || Boolean(activePsiphon || after.psiphon?.httpUrl)
    const updatesPrimary =
      captured.mode === "psiphon" ? !hasWarp : !hasWarp && !hasPsiphon
    const nextExitIp = updatesPrimary ? proof.ip : after.exitIp
    if (proof.ip !== oldIp || nextExitIp !== after.exitIp) {
      let applied = false
      updateEgressSnapshot((snap) => {
        if (!matchesWatchdogTunnel(captured, snap)) return snap
        applied = true
        const primary = captured.mode === "psiphon" ? snap.psiphon : snap.lantern
        if (!primary || (primary.exitIp === proof.ip && snap.exitIp === nextExitIp)) return snap
        if (captured.mode === "psiphon") {
          return {
            ...snap,
            exitIp: updatesPrimary ? proof.ip : snap.exitIp,
            psiphon: { ...primary, exitIp: proof.ip },
          }
        }
        return {
          ...snap,
          exitIp: updatesPrimary ? proof.ip : snap.exitIp,
          lantern: { ...primary, exitIp: proof.ip },
        }
      })
      if (applied) {
        if (captured.mode === "psiphon" && activePsiphon) activePsiphon = { ...activePsiphon, exitIp: proof.ip }
        if (captured.mode === "lantern" && activeLantern) activeLantern = { ...activeLantern, exitIp: proof.ip }
      }
    }
  }
}

export async function watchdogTick(): Promise<void> {
  if (watchdogRunning) return
  watchdogRunning = true
  try {
    const snapshot = getEgressSnapshot()
    if (snapshot.mode === "direct" || (snapshot.phase !== "ready" && snapshot.phase !== "active")) {
      resetWatchdogProgress()
      return
    }
    if (snapshot.mode === "hybrid") {
      await watchdogHybridTick(snapshot)
      return
    }
    const captured = watchdogTunnelFromSnapshot(snapshot)
    if (!captured) {
      resetWatchdogProgress()
      return
    }
    const key = `${captured.mode}:${captured.tunnelSeq}:${captured.protocol ?? ""}:${captured.httpUrl ?? ""}:${captured.socksPort ?? ""}`
    if (watchdogMode !== snapshot.mode || watchdogKey !== key) {
      watchdogMode = snapshot.mode
      watchdogKey = key
      watchdogKeySince = Date.now()
      watchdogFailures = 0
    }
    if (captured.mode === "warp") {
      const trace = await probeWarpTrace(captured.httpUrl!, WATCHDOG_WARP_PROBE_TIMEOUT_MS)
      const current = getEgressSnapshot()
      if (!matchesWatchdogTunnel(captured, current)) return
      if (!trace.ok) {
        if (Date.now() - watchdogKeySince < WATCHDOG_GRACE_MS) {
          writeDiag(`[egress] watchdog warp probe failed during grace window (not counted): ${trace.error}`)
          return
        }
        watchdogFailures += 1
        writeDiag(
          `[egress] watchdog warp probe failed (${watchdogFailures}/${WATCHDOG_FAILURE_THRESHOLD}): ${trace.error}`,
        )
        if (watchdogFailures < WATCHDOG_FAILURE_THRESHOLD) return
        watchdogFailures = 0
        await scheduleWatchdogFailure(captured, `WARP health check failed: ${trace.error}`, trace.error)
        return
      }
      watchdogFailures = 0
      clearWarpRecovery(true)
      if (trace.ip !== current.exitIp) {
        let applied = false
        updateEgressSnapshot((snap) => {
          if (!matchesWatchdogTunnel(captured, snap) || snap.exitIp === trace.ip) return snap
          applied = true
          return {
            ...snap,
            exitIp: trace.ip,
            verifiedAt: Date.now(),
            warp: snap.warp ? { ...snap.warp, exitIp: trace.ip } : snap.warp,
          }
        })
        if (applied) {
          writeDiag(`[egress] watchdog warp ip changed ${current.exitIp ?? "unknown"} -> ${trace.ip}`)
          if (activeWarp) activeWarp = { ...activeWarp, exitIp: trace.ip }
        }
      }
      if (Date.now() - watchdogRouteCheckedAt >= WATCHDOG_ROUTE_INTERVAL_MS) {
        watchdogRouteCheckedAt = Date.now()
        const route = await operations.checkWarpRoute(trace.ip, { log: (line) => writeDiag(line) })
        const after = getEgressSnapshot()
        if (after.mode !== "warp" || (after.phase !== "ready" && after.phase !== "active")) return
        if (!route.ok) {
          watchdogFailures = 0
          activeWarp = undefined
          activeWarpProtocol = undefined
          await Promise.allSettled([operations.stopWarp(egressOwner()), operations.stopMasque(egressOwner())])
          updateEgressSnapshot((snap) => ({
            ...snap,
            phase: "failed",
            step: "route",
            error: route.problem.error,
            retryable: true,
            exitIp: undefined,
            verifiedAt: undefined,
            warp: undefined,
          }))
          writeDiag(`[egress] watchdog wrong route: ${route.problem.error}`)
          return
        }
      }
      return
    }
    if (!captured.socksPort) return
    const proof = await probeTorExit(captured.socksPort, 5_000)
    const current = getEgressSnapshot()
    if (!matchesWatchdogTunnel(captured, current)) return
    if (!proof.ok) {
      watchdogFailures += 1
      writeDiag(
        `[egress] watchdog tor probe failed (${watchdogFailures}/${WATCHDOG_FAILURE_THRESHOLD}): ${proof.error}`,
      )
      if (watchdogFailures < WATCHDOG_FAILURE_THRESHOLD) return
      watchdogFailures = 0
      await scheduleWatchdogFailure(captured, `Tor health check failed: ${proof.error}`, proof.error)
      return
    }
    watchdogFailures = 0
    if (proof.ip !== current.exitIp) {
      let applied = false
      updateEgressSnapshot((snap) => {
        if (!matchesWatchdogTunnel(captured, snap) || snap.exitIp === proof.ip) return snap
        applied = true
        return {
          ...snap,
          exitIp: proof.ip,
          verifiedAt: Date.now(),
          tor: snap.tor ? { ...snap.tor, exitIp: proof.ip } : snap.tor,
        }
      })
      if (applied) {
        writeDiag(`[egress] watchdog tor ip changed ${current.exitIp ?? "unknown"} -> ${proof.ip}`)
        if (activeTor) activeTor = { ...activeTor, exitIp: proof.ip }
      }
    }
  } finally {
    watchdogRunning = false
  }
}

export async function startEgressService(): Promise<PublicEgressState> {
  if (started) return getEgressState()
  started = true
  installGlobalEgressFetch()
  startEgressWatchdog()
  const mode = LarpcodeSettings.resolved().egress
  if (mode === "direct") {
    clearWarpRecovery(true)
    setEgressSnapshot({ mode: "direct", phase: "off" })
    return getEgressState()
  }
  setEgressSnapshot({
    mode,
    phase: "starting",
    step:
      mode === "warp"
        ? "Starting WARP"
        : mode === "hybrid"
          ? "Starting Hybrid (Auto)"
          : mode === "proxy"
            ? "Starting custom proxy"
            : "Starting Tor",
    error: `Waiting for ${badge(mode)} to become ready`,
  })
  void enqueue(
    (token) => applyModeLocked(mode, token),
    () => cancelledOperation(mode),
  ).catch((error: unknown) => {
    writeDiag(`[egress] startup failed: ${errorMessage(error)}`)
    updateEgressSnapshot({
      phase: "failed",
      step: "startup",
      error: errorMessage(error),
      retryable: true,
      installing: undefined,
    })
  })
  return getEgressState()
}

export async function applyEgressMode(
  mode: EgressMode,
  options: { force?: boolean } = {},
): Promise<EgressOperationResult> {
  started = true
  const task = async (token: OperationToken): Promise<EgressOperationResult> => {
    if (isCancelled(token)) return cancelledOperation(mode)
    try {
      const current = getEgressSnapshot()
      if (!options.force && current.mode === mode && (mode === "direct" || current.phase === "ready" || current.phase === "active")) {
        return { ok: true, state: getEgressState() }
      }
      writeDiag(`[egress] apply mode=${mode}`)
      return await applyModeLocked(mode, token)
    } catch (error) {
      if (isCancelled(token)) return cancelledOperation(mode)
      return failedOperation(mode, "apply", errorMessage(error), historyFields(getEgressSnapshot()))
    }
  }
  // Same-mode non-Direct calls keep their old serialized behavior (a ready
  // mode is a no-op behind any in-flight rotation). Real mode switches,
  // forced restarts, and Direct preempt and cancel the current operation.
  const current = getEgressSnapshot()
  if (mode === "direct" || options.force || current.mode !== mode) {
    return enqueuePreempting(task, () => cancelledOperation(mode))
  }
  return enqueue(task, () => cancelledOperation(mode))
}

export async function setupEgress(): Promise<EgressOperationResult> {
  started = true
  let fallbackMode: EgressMode = getEgressSnapshot().mode
  return enqueue(
    async (token) => {
      let mode: EgressMode = getEgressSnapshot().mode
      try {
        mode = LarpcodeSettings.resolved().egress
        fallbackMode = mode
        if (isCancelled(token)) return cancelledOperation(mode)
        if (mode === "direct") {
          return { ok: false, state: getEgressState(), error: "Select Cloudflare WARP, Tor, or Hybrid first." }
        }
        return await applyModeLocked(mode, token)
      } catch (error) {
        if (isCancelled(token)) return cancelledOperation(mode)
        return failedOperation(mode, "setup", errorMessage(error), historyFields(getEgressSnapshot()))
      }
    },
    () => cancelledOperation(fallbackMode),
  )
}

export async function stopEgress(): Promise<EgressOperationResult> {
  started = true
  let fallbackMode: EgressMode = getEgressSnapshot().mode
  return enqueuePreempting(
    async (token) => {
      const current = getEgressSnapshot()
      const mode = current.mode
      fallbackMode = mode
      if (isCancelled(token)) return cancelledOperation(mode)
      const carried = historyFields(current)
      try {
        await stopActive()
      } catch (error) {
        if (isCancelled(token)) return cancelledOperation(mode)
        const message = errorMessage(error)
        writeDiag(`[egress] stop failed mode=${mode}: ${message}`)
        setEgressSnapshot({
          mode,
          phase: "failed",
          step: "stop",
          error: message,
          retryable: true,
          installing: undefined,
          ...carried,
        })
        return { ok: false, state: getEgressState(), error: `stop: ${message}` }
      }
      if (isCancelled(token)) return cancelledOperation(mode)
      if (mode === "direct") {
        setEgressSnapshot({ mode: "direct", phase: "off", ...carried })
        return { ok: true, state: getEgressState() }
      }
      const label = badge(mode)
      setEgressSnapshot({
        mode,
        phase: "failed",
        step: "Stopped",
        error: `${label} is stopped. Open Network settings to start it or switch to Direct.`,
        retryable: true,
        ...carried,
      })
      return { ok: true, state: getEgressState() }
    },
    () => cancelledOperation(fallbackMode),
  )
}

export async function testEgress(target?: string): Promise<EgressOperationResult> {
  started = true
  let fallbackMode: EgressMode = getEgressSnapshot().mode
  return enqueue(
    async (token) => {
      const initial = getEgressSnapshot()
      fallbackMode = initial.mode
      if (isCancelled(token)) return cancelledOperation(initial.mode)
      try {
        const current = getEgressSnapshot()
        if (current.mode === "direct") {
          const probe = target ? await probeTarget(target) : undefined
          if (isCancelled(token)) return cancelledOperation("direct")
          if (probe && !probe.ok) {
            return { ok: false, state: getEgressState(), error: probe.error, probe }
          }
          return { ok: true, state: getEgressState(), ...(probe ? { probe } : {}) }
        }
        if (current.mode === "hybrid") {
          const carried = historyFields(current)
          const errors: string[] = []
          const warpHttp = activeWarp?.httpUrl ?? current.warp?.httpUrl
          const tor = activeTor ?? parseTorFromSnapshot(current)
          const psiphonHttp = activePsiphon?.httpUrl ?? current.psiphon?.httpUrl
          const lanternHttp = activeLantern?.httpUrl ?? current.lantern?.httpUrl
          if (!warpHttp && !tor && !psiphonHttp && !lanternHttp) {
            const error = "No Hybrid tunnel is running."
            setEgressSnapshot({
              mode: "hybrid",
              phase: "failed",
              step: "test",
              error,
              retryable: true,
              ...carried,
            })
            scheduleWarpRecovery("test")
            return { ok: false, state: getEgressState(), error }
          }
          let warpIp: string | undefined
          let torIp: string | undefined
          let psiphonIp: string | undefined
          let lanternIp: string | undefined
          if (warpHttp) {
            const trace = await operations.waitForWarpTrace(warpHttp, 10_000)
            if (isCancelled(token)) return cancelledOperation("hybrid")
            if (!trace.ok) {
              const protocol = activeWarpProtocol ?? LarpcodeSettings.resolved().warpProtocol
              const stop = protocol === "masque" ? operations.stopMasque : operations.stopWarp
              activeWarp = undefined
              activeWarpProtocol = undefined
              try {
                await stop(egressOwner())
              } catch (error) {
                writeDiag(`[egress] test stop WARP failed: ${errorMessage(error)}`)
              }
              errors.push(`WARP: ${trace.error}`)
            } else {
              const route = await operations.checkWarpRoute(trace.ip, { log: (line) => writeDiag(line) })
              if (isCancelled(token)) return cancelledOperation("hybrid")
              if (!route.ok) {
                const protocol = activeWarpProtocol ?? LarpcodeSettings.resolved().warpProtocol
                const stop = protocol === "masque" ? operations.stopMasque : operations.stopWarp
                activeWarp = undefined
                activeWarpProtocol = undefined
                try {
                  await stop(egressOwner())
                } catch (error) {
                  writeDiag(`[egress] test stop WARP failed: ${errorMessage(error)}`)
                }
                errors.push(`WARP: ${route.problem.error}`)
              } else {
                warpIp = trace.ip
              }
            }
          }
          if (tor) {
            const proof = await operations.probeTorExit(tor.socksPort)
            if (isCancelled(token)) return cancelledOperation("hybrid")
            if (!proof.ok) {
              activeTor = undefined
              try {
                await operations.stopTor(egressOwner())
              } catch (error) {
                writeDiag(`[egress] test stop Tor failed: ${errorMessage(error)}`)
              }
              errors.push(`Tor: ${proof.error}`)
            } else {
              torIp = proof.ip
            }
          }
          if (psiphonHttp) {
            const proof = await operations.probePsiphonExit(psiphonHttp)
            if (isCancelled(token)) return cancelledOperation("hybrid")
            if (!proof.ok) {
              activePsiphon = undefined
              try {
                await operations.stopPsiphon(egressOwner())
              } catch (error) {
                writeDiag(`[egress] test stop Psiphon failed: ${errorMessage(error)}`)
              }
              errors.push(`Psiphon: ${proof.error}`)
            } else {
              psiphonIp = proof.ip
            }
          }
          if (lanternHttp) {
            const proof = await operations.probeLanternExit(lanternHttp)
            if (isCancelled(token)) return cancelledOperation("hybrid")
            if (!proof.ok) {
              activeLantern = undefined
              try {
                await operations.stopLantern(egressOwner())
              } catch (error) {
                writeDiag(`[egress] test stop Lantern failed: ${errorMessage(error)}`)
              }
              errors.push(`Lantern: ${proof.error}`)
            } else {
              lanternIp = proof.ip
            }
          }
          if (isCancelled(token)) return cancelledOperation("hybrid")
          if (warpIp !== undefined && activeWarp) activeWarp = { ...activeWarp, exitIp: warpIp }
          if (torIp !== undefined && activeTor) activeTor = { ...activeTor, exitIp: torIp }
          if (psiphonIp !== undefined && activePsiphon) activePsiphon = { ...activePsiphon, exitIp: psiphonIp }
          if (lanternIp !== undefined && activeLantern) activeLantern = { ...activeLantern, exitIp: lanternIp }
          const hasWarp = warpIp !== undefined
          const hasPsiphon = psiphonIp !== undefined
          const hasLantern = lanternIp !== undefined
          const hasTor = torIp !== undefined
          if (!hasWarp && !hasTor && !hasPsiphon && !hasLantern) {
            const error = errors.join("; ") || "Hybrid health check failed"
            setEgressSnapshot({
              mode: "hybrid",
              phase: "failed",
              step: "test",
              error,
              retryable: true,
              ...carried,
            })
            scheduleWarpRecovery("test")
            return { ok: false, state: getEgressState(), error }
          }
          const now = Date.now()
          const warpEndpoint =
            hasWarp && activeWarp
              ? warpSnapshotEndpoint(activeWarp)
              : hasWarp && current.warp
                ? { ...current.warp, exitIp: warpIp }
                : undefined
          const torEndpoint =
            hasTor && activeTor
              ? {
                  socksUrl: activeTor.socksUrl,
                  httpUrl: activeTor.httpUrl,
                  httpPort: activeTor.httpPort,
                  controlPort: activeTor.controlPort,
                  exitIp: torIp ?? activeTor.exitIp,
                }
              : hasTor && current.tor
                ? { ...current.tor, exitIp: torIp }
                : undefined
          const psiphonEndpoint =
            hasPsiphon && activePsiphon
              ? psiphonSnapshotEndpoint({ ...activePsiphon, exitIp: psiphonIp ?? activePsiphon.exitIp })
              : hasPsiphon && current.psiphon
                ? { ...current.psiphon, exitIp: psiphonIp }
                : undefined
          const lanternEndpoint =
            hasLantern && activeLantern
              ? lanternSnapshotEndpoint({ ...activeLantern, exitIp: lanternIp ?? activeLantern.exitIp })
              : hasLantern && current.lantern
                ? { ...current.lantern, exitIp: lanternIp }
                : undefined
          const updated = setEgressSnapshot({
            mode: "hybrid",
            phase: current.phase === "active" ? "active" : "ready",
            ...(warpEndpoint ? { warp: warpEndpoint } : {}),
            ...(torEndpoint ? { tor: torEndpoint } : {}),
            ...(psiphonEndpoint ? { psiphon: psiphonEndpoint } : {}),
            ...(lanternEndpoint ? { lantern: lanternEndpoint } : {}),
            exitIp: warpIp ?? psiphonIp ?? lanternIp ?? torIp,
            verifiedAt: now,
            step: undefined,
            error: errors.length > 0 ? errors.join("; ") : undefined,
            retryable: undefined,
            ...carried,
          })
          if (!hasWarp && (hasTor || hasPsiphon || hasLantern)) scheduleWarpRecovery("test")
          const probe = target ? await probeTarget(target) : undefined
          if (isCancelled(token)) return cancelledOperation("hybrid")
          if (probe && !probe.ok) {
            return { ok: false, state: publicEgressState(updated), error: probe.error, probe }
          }
          if (errors.length > 0) {
            return {
              ok: false,
              state: publicEgressState(updated),
              error: errors.join("; "),
              ...(probe ? { probe } : {}),
            }
          }
          return { ok: true, state: publicEgressState(updated), ...(probe ? { probe } : {}) }
        }
        if (current.mode === "proxy") {
          const httpUrl = activeProxy?.bridge.url ?? current.proxy?.httpUrl
          if (!httpUrl) {
            return { ok: false, state: getEgressState(), error: "Custom proxy is not running." }
          }
          const trace = await probeProxyBridge(httpUrl, 10_000)
          if (isCancelled(token)) return cancelledOperation("proxy")
          if (!trace.ok) {
            setEgressSnapshot({
              mode: "proxy",
              phase: "failed",
              step: "test",
              error: trace.error,
              retryable: true,
              ...historyFields(current),
            })
            return { ok: false, state: getEgressState(), error: trace.error }
          }
          const now = Date.now()
          if (activeProxy && trace.ip) activeProxy = { ...activeProxy, exitIp: trace.ip }
          const updated = updateEgressSnapshot({
            ...current,
            phase: current.phase === "active" ? "active" : "ready",
            step: undefined,
            error: undefined,
            ...(trace.ip ? { exitIp: trace.ip } : {}),
            verifiedAt: now,
            proxy: current.proxy
              ? { ...current.proxy, ...(trace.ip ? { exitIp: trace.ip } : {}) }
              : current.proxy,
          })
          const probe = target ? await probeTarget(target) : undefined
          if (isCancelled(token)) return cancelledOperation("proxy")
          if (probe && !probe.ok) {
            return { ok: false, state: publicEgressState(updated), error: probe.error, probe }
          }
          return { ok: true, state: publicEgressState(updated), ...(probe ? { probe } : {}) }
        }
        if (current.mode === "warp") {
          const httpUrl = activeWarp?.httpUrl ?? current.warp?.httpUrl
          if (!httpUrl) {
            return { ok: false, state: getEgressState(), error: "WARP is not running." }
          }
          const trace = await operations.waitForWarpTrace(httpUrl, 10_000)
          if (isCancelled(token)) return cancelledOperation("warp")
          if (!trace.ok) {
            const protocol = activeWarpProtocol ?? LarpcodeSettings.resolved().warpProtocol
            const stop = protocol === "masque" ? operations.stopMasque : operations.stopWarp
            activeWarp = undefined
            activeWarpProtocol = undefined
            try {
              await stop(egressOwner())
            } catch (error) {
              writeDiag(`[egress] test stop WARP failed: ${errorMessage(error)}`)
            }
            if (isCancelled(token)) return cancelledOperation("warp")
            setEgressSnapshot({
              mode: "warp",
              phase: "failed",
              step: "test",
              error: trace.error,
              retryable: true,
              ...historyFields(current),
            })
            scheduleWarpRecovery("test")
            return { ok: false, state: getEgressState(), error: trace.error }
          }
          const route = await operations.checkWarpRoute(trace.ip, { log: (line) => writeDiag(line) })
          if (isCancelled(token)) return cancelledOperation("warp")
          if (!route.ok) {
            const protocol = activeWarpProtocol ?? LarpcodeSettings.resolved().warpProtocol
            const stop = protocol === "masque" ? operations.stopMasque : operations.stopWarp
            activeWarp = undefined
            activeWarpProtocol = undefined
            try {
              await stop(egressOwner())
            } catch (error) {
              writeDiag(`[egress] test stop WARP failed: ${errorMessage(error)}`)
            }
            if (isCancelled(token)) return cancelledOperation("warp")
            setEgressSnapshot({
              mode: "warp",
              phase: "failed",
              step: "route",
              error: route.problem.error,
              retryable: true,
              installing: undefined,
              ...historyFields(current),
            })
            return { ok: false, state: getEgressState(), error: route.problem.error }
          }
          clearWarpRecovery(true)
          const updated = updateEgressSnapshot({
            ...current,
            phase: current.phase === "active" ? "active" : "ready",
            step: undefined,
            error: undefined,
            exitIp: trace.ip,
            verifiedAt: Date.now(),
            warp: current.warp ? { ...current.warp, exitIp: trace.ip } : current.warp,
          })
          if (activeWarp) activeWarp = { ...activeWarp, exitIp: trace.ip }
          const probe = target ? await probeTarget(target) : undefined
          if (isCancelled(token)) return cancelledOperation("warp")
          if (probe && !probe.ok) {
            return { ok: false, state: publicEgressState(updated), error: probe.error, probe }
          }
          return { ok: true, state: publicEgressState(updated), ...(probe ? { probe } : {}) }
        }
        const tor = activeTor ?? parseTorFromSnapshot(current)
        if (!tor) {
          return { ok: false, state: getEgressState(), error: "Tor is not running." }
        }
        const proof = await operations.probeTorExit(tor.socksPort)
        if (isCancelled(token)) return cancelledOperation("tor")
        if (!proof.ok) {
          activeTor = undefined
          try {
            await operations.stopTor(egressOwner())
          } catch (error) {
            writeDiag(`[egress] test stop Tor failed: ${errorMessage(error)}`)
          }
          if (isCancelled(token)) return cancelledOperation("tor")
          setEgressSnapshot({
            mode: "tor",
            phase: "failed",
            step: "test",
            error: proof.error,
            retryable: true,
            ...historyFields(current),
          })
          return { ok: false, state: getEgressState(), error: proof.error }
        }
        if (activeTor) activeTor = { ...activeTor, exitIp: proof.ip }
        const updated = updateEgressSnapshot({
          ...current,
          phase: current.phase === "active" ? "active" : "ready",
          step: undefined,
          error: undefined,
          exitIp: proof.ip,
          verifiedAt: Date.now(),
          tor: current.tor ? { ...current.tor, exitIp: proof.ip } : current.tor,
        })
        const probe = target ? await probeTarget(target) : undefined
        if (isCancelled(token)) return cancelledOperation("tor")
        if (probe && !probe.ok) {
          return { ok: false, state: publicEgressState(updated), error: probe.error, probe }
        }
        return { ok: true, state: publicEgressState(updated), ...(probe ? { probe } : {}) }
      } catch (error) {
        if (isCancelled(token)) return cancelledOperation(fallbackMode)
        const message = errorMessage(error)
        const latest = getEgressSnapshot()
        const mode = latest.mode
        writeDiag(`[egress] test failed mode=${mode}: ${message}`)
        setEgressSnapshot({
          mode,
          phase: "failed",
          step: "test",
          error: message,
          retryable: true,
          installing: undefined,
          ...historyFields(initial.mode === mode ? initial : latest),
        })
        if (mode === "warp" || mode === "hybrid") scheduleWarpRecovery("test")
        return { ok: false, state: getEgressState(), error: message }
      }
    },
    () => cancelledOperation(fallbackMode),
  )
}

function parseTorFromSnapshot(snapshot: EgressSnapshot):
  | { socksPort: number; controlPort: number; cookiePath: string; httpUrl?: string; httpPort?: number }
  | undefined {
  if (!snapshot.tor?.socksUrl) return undefined
  try {
    const url = new URL(snapshot.tor.socksUrl)
    const socksPort = Number(url.port)
    if (!socksPort || !snapshot.tor.controlPort) return undefined
    let httpUrl: string | undefined
    let httpPort: number | undefined
    if (snapshot.tor.httpUrl) {
      try {
        const parsed = new URL(snapshot.tor.httpUrl)
        const port = parsed.port ? Number(parsed.port) : undefined
        if (port && Number.isInteger(port) && port > 0 && port <= 65_535) {
          httpUrl = snapshot.tor.httpUrl
          httpPort = snapshot.tor.httpPort ?? port
        }
      } catch {
        /* missing bridge endpoint is tolerated for probes; rotation needs it */
      }
    }
    return {
      socksPort,
      controlPort: snapshot.tor.controlPort,
      cookiePath: join(torStateDir(egressOwner()), "tordata", "control_auth_cookie"),
      ...(httpUrl ? { httpUrl } : {}),
      ...(httpPort ? { httpPort } : {}),
    }
  } catch {
    return undefined
  }
}

function rotationFailure(
  mode: EgressMode,
  step: string,
  error: string,
  current: EgressSnapshot,
  steps: string[],
  extra: { retryAfterMs?: number; logTail?: string[]; ip_before?: string | null } = {},
): RotationOutcome {
  return {
    status: "failed",
    mode,
    ip_before: extra.ip_before ?? current.exitIp ?? null,
    ip_after: null,
    steps,
    step,
    error,
    retryAfterMs: extra.retryAfterMs,
    logTail: extra.logTail,
  }
}

export type RotateEgressOptions = {
  /** Manual rotations (Rotate now, reset) bypass the auto-rotate hourly cap. */
  readonly manual?: boolean
  /**
   * Automatic recovery after a verified provider limit. May bypass the WARP
   * registration backoff once per cooldown window to try in-place key rotation
   * and endpoint candidates without registering a fresh identity.
   */
  readonly recovery?: boolean
}

/**
 * Advance everything a confirmed free-limit refusal should make fresh before
 * the next attempt. WARP can rotate and return the same exit IP, so identity
 * must not depend only on the IP changing. The persisted per-exit generation
 * changes the session/cache hash epoch; fingerprint rotation (when enabled)
 * selects a new curl-impersonate TLS profile even on the same address.
 */
export function refreshIdentityForLimit(now = Date.now()): {
  readonly ip: string | undefined
  readonly generation: number
  readonly fingerprintRotated: boolean
} {
  const snapshot = getEgressSnapshot()
  const ip = snapshot.exitIp
  const generation = bumpEgressIdentityGeneration(ip, now)
  if (generation > 0) updateEgressSnapshot({ identityGeneration: generation }, false)
  let fingerprintRotated = false
  if (LarpcodeSettings.resolved().fingerprintRotation) {
    const result = rotateFingerprint()
    if ("error" in result) {
      writeDiag(`[egress] limit fingerprint rotate failed: ${result.error}`)
    } else {
      fingerprintRotated = true
      writeDiag(
        `[egress] limit fingerprint rotated nonce=${result.nonce.slice(0, 12)} client=${result.clientLabel} exit=${ip ?? "unknown"}`,
      )
    }
  }
  writeDiag(
    `[egress] limit identity refresh ip=${ip ?? "none"} generation=${generation} fingerprint=${fingerprintRotated ? "rotated" : "kept"}`,
  )
  return { ip, generation, fingerprintRotated }
}

/**
 * Rotate the local device fingerprint when a verified rotation lands on a
 * new exit-IP epoch. Same-IP rotations keep the current fingerprint stable so
 * prompt/session identity does not churn without a new address.
 */
function rotateFingerprintForNewExit(previousIp: string | undefined, nextIp: string | undefined): void {
  if (!LarpcodeSettings.resolved().fingerprintRotation) return
  const before = canonicalEgressIdentity(previousIp ?? "")
  const after = canonicalEgressIdentity(nextIp ?? "")
  if (!after || before === after) return
  const result = rotateFingerprint()
  if ("error" in result) {
    writeDiag(`[egress] fingerprint rotate failed: ${result.error}`)
    return
  }
  writeDiag(
    `[egress] fingerprint rotated nonce=${result.nonce.slice(0, 12)} client=${result.clientLabel} exit=${after}`,
  )
}

export async function rotateEgress(
  modeOverride?: EgressMode,
  options: RotateEgressOptions = {},
): Promise<RotationOutcome> {
  started = true
  const skipped = (steps: string[] = []): RotationOutcome => {
    const current = getEgressSnapshot()
    const mode = modeOverride ?? (current.mode === "direct" ? "warp" : current.mode)
    return rotationFailure(
      mode,
      "cancelled",
      `Rotation was cancelled ${CANCELLED_REASON}`,
      current,
      steps,
    )
  }
  return enqueue(
    async (token) => {
    const current = getEgressSnapshot()
    let mode: EgressMode = current.mode
    const steps: string[] = []
    if (isCancelled(token)) return skipped(steps)
    try {
      const settings = LarpcodeSettings.resolved()
      const warpProtocol = activeWarpProtocol ?? settings.warpProtocol
      // Prefer the tunnel that is actually live when the persisted file and the
      // snapshot disagree; otherwise a manual/auto rotation could stop the live
      // tunnel and start a different mode.
      const live =
        current.mode !== "direct" &&
        (current.phase === "ready" || current.phase === "active" || current.phase === "rotating")
      const requested = modeOverride ?? (live ? current.mode : settings.egress)
      mode = requested === "direct" ? "direct" : requested
      const manual = options.manual === true
      if (mode === "direct") {
        return rotationFailure("direct", "mode", "Direct mode has no tunnel to rotate.", current, steps)
      }
      if (modeOverride !== undefined && current.mode !== mode) {
        writeDiag(`[egress] rotate refused mode=${mode} active=${current.mode}`)
        return rotationFailure(
          mode,
          "mode-mismatch",
          `Cannot rotate ${badge(mode)} while the active egress mode is ${badge(current.mode)}.`,
          current,
          steps,
        )
      }
      if (mode === "warp" && !live) {
        // A stopped/failed/direct snapshot has no tunnel to rotate; leave its
        // honest stopped state alone instead of starting a replacement.
        return rotationFailure(
          "warp",
          "not-running",
          "WARP is not running. Start WARP before rotating its identity.",
          current,
          steps,
        )
      }
      if (mode === "hybrid" && !live) {
        return rotationFailure(
          "hybrid",
          "not-running",
          "Hybrid is not running. Start Hybrid before rotating its identity.",
          current,
          steps,
        )
      }
      if (mode === "proxy" && !live) {
        return rotationFailure(
          "proxy",
          "not-running",
          "Custom proxy is not running. Start the custom proxy before rotating its identity.",
          current,
          steps,
        )
      }
      if (mode === "warp" || mode === "hybrid") clearWarpRecovery(true)
      let skipFreshRegistration = false
      let fallbackToTor = false
      let recoveryBypassKey: string | undefined
      let recoveryBypassBackoff = 0
      if (mode === "warp" || mode === "hybrid") {
        const warpDir = warpStateDir(egressOwner())
        const backoff = registrationBackoffRemaining(warpDir)
        if (backoff > 0 && mode === "hybrid" && (activeTor || activePsiphon || activeLantern)) {
          // WARP registration is cooling down in hybrid mode: rotate the healthy
          // Tor fallback instead of failing or waiting, and never consume the
          // recovery bypass. The live WARP tunnel (if any) stays untouched.
          fallbackToTor = true
          steps.push(`registration_backoff fallback=tor remaining=${Math.ceil(backoff / 1000)}s`)
          writeDiag(
            `[egress] hybrid registration-backoff fallback=tor protocol=${warpProtocol} remaining_ms=${backoff}`,
          )
        } else if (backoff > 0) {
          const record = readRegistrationBackoff(warpDir)
          const bypassKey = `${record?.at ?? 0}:${record?.until ?? Date.now() + backoff}`
          const canBypass =
            options.recovery === true && !manual && recoveryBackoffBypass.get(warpProtocol) !== bypassKey
          if (canBypass) {
            // Automatic recovery may try in-place key rotation and endpoint
            // candidates during the registration cooldown, but never fresh
            // registration. The bypass is consumed only once the hourly cap
            // and cancellation checks allow the attempt, and at most once per
            // cooldown window.
            skipFreshRegistration = true
            recoveryBypassKey = bypassKey
            recoveryBypassBackoff = backoff
          } else {
            writeDiag(
              `[egress] registration-backoff honored protocol=${warpProtocol} remaining_ms=${backoff} recovery=${options.recovery === true} already_bypassed=${recoveryBackoffBypass.get(warpProtocol) === bypassKey}`,
            )
            const minutes = Math.max(1, Math.ceil(backoff / 60_000))
            const registrar = warpProtocol === "masque" ? "usque register" : "wgcf register"
            const guidance =
              warpProtocol === "masque"
                ? "You can switch the WARP protocol to WireGuard in Network settings, or use Direct."
                : mode === "hybrid"
                  ? "You can rotate another Hybrid tunnel or switch to Direct."
                  : "You can use Tor or Direct."
            const outcome = rotationFailure(
              mode,
              "register",
              `${registrar} is cooling down after Cloudflare rate limiting. Try again in ${minutes} min. ${guidance}`,
              current,
              [`registration_backoff remaining=${Math.ceil(backoff / 1000)}s`],
              { retryAfterMs: backoff },
            )
            const at = Date.now()
            logRotation({
              at,
              mode,
              status: "failed",
              ipBefore: current.exitIp ?? null,
              ipAfter: null,
              step: "register",
              error: outcome.error,
              retryAfterMs: backoff,
            })
            return outcome
          }
        }
      }
      if (!manual) {
        const cap = settings.autoRotateMaxPerHour ?? 30
        const reservation = await reserveRotation(cap)
        if (isCancelled(token)) return skipped(steps)
        if (!reservation.ok) {
          const minutes = Math.max(1, Math.ceil(reservation.retryAfterMs / 60_000))
          const limitSteps = [`rate_limit used=${reservation.used} limit=${reservation.limit}`]
          const outcome = rotationFailure(
            mode,
            "rate-limit",
            `Rotation limit reached (${reservation.used}/${reservation.limit} in the last hour). Try again in ${minutes} min.`,
            current,
            limitSteps,
            { retryAfterMs: reservation.retryAfterMs },
          )
          const at = Date.now()
          logRotation({
            at,
            mode,
            status: "failed",
            ipBefore: current.exitIp ?? null,
            ipAfter: null,
            step: "rate-limit",
            error: outcome.error,
            retryAfterMs: reservation.retryAfterMs,
          })
          return outcome
        }
        steps.push(`cap used=${reservation.used}/${reservation.limit}`)
      }
    if (isCancelled(token)) return skipped(steps)
    if (settings.rotateUrl.trim()) {
      try {
        await runRotateUrlHook(settings)
        steps.push(`rotate_url answered`)
      } catch (error) {
        const message = errorMessage(error)
        const at = Date.now()
        logRotation({
          at,
          mode,
          status: "failed",
          ipBefore: current.exitIp ?? null,
          ipAfter: null,
          step: "rotate-url",
          error: message,
        })
        return rotationFailure(
          mode,
          "rotate-url",
          message,
          current,
          [...steps, "rotate_url failed"],
        )
      }
      if (isCancelled(token)) return skipped(steps)
    }
    if (recoveryBypassKey !== undefined) {
      recoveryBackoffBypass.set(warpProtocol, recoveryBypassKey)
      steps.push(`registration_cooldown bypass=recovery remaining=${Math.ceil(recoveryBypassBackoff / 1000)}s`)
      writeDiag(
        `[egress] recovery bypass registration-backoff protocol=${warpProtocol} remaining_ms=${recoveryBypassBackoff}`,
      )
    }
    markTunnelOperation(token)
    const label = badge(mode)
    updateEgressSnapshot((snap) => ({
      ...snap,
      mode,
      phase: "rotating",
      step: `Rotating ${label}`,
      error: undefined,
      installing: undefined,
    }))
    writeDiag(`[egress] rotate start mode=${mode}`)

    if (mode === "hybrid") {
      const subSteps = [...steps]
      const warpBefore = activeWarp
      const torBefore = activeTor
      const psiphonBefore = activePsiphon
      const lanternBefore = activeLantern
      let warpFailure: { step: string; error: string; retryAfterMs?: number } | undefined
      let torFailure: { step: string; error: string } | undefined
      let psiphonFailure: { step: string; error: string } | undefined
      let lanternFailure: { step: string; error: string } | undefined
      let warpStatus: string | undefined
      let torStatus: string | undefined
      let psiphonStatus: string | undefined
      let lanternStatus: string | undefined
      const hadWarp = Boolean(warpBefore) || Boolean(current.warp?.httpUrl)
      const hadTor = Boolean(torBefore) || Boolean(current.tor?.socksUrl)
      const hadPsiphon = Boolean(psiphonBefore) || Boolean(current.psiphon?.httpUrl)
      const hadLantern = Boolean(lanternBefore) || Boolean(current.lantern?.httpUrl)
      const hybridHost = "opencode.ai"
      const warpBlocked = hybridTunnelBlocked("warp", hybridHost)
      const torBlocked = hybridTunnelBlocked("tor", hybridHost)
      const psiphonBlocked = hybridTunnelBlocked("psiphon", hybridHost)
      const lanternBlocked = hybridTunnelBlocked("lantern", hybridHost)
      const live: Array<"warp" | "psiphon" | "lantern" | "tor"> = [
        ...(hadWarp ? (["warp"] as const) : []),
        ...(hadTor ? (["tor"] as const) : []),
        ...(hadPsiphon ? (["psiphon"] as const) : []),
        ...(hadLantern ? (["lantern"] as const) : []),
      ]
      const blocked: Record<"warp" | "psiphon" | "lantern" | "tor", boolean> = {
        warp: warpBlocked,
        psiphon: psiphonBlocked,
        lantern: lanternBlocked,
        tor: torBlocked,
      }
      // When a tunnel is already blocked/spent for opencode.ai, fail over to
      // another healthy tunnel instead of rotating the blocked one (and
      // consuming its registration budget). All live tunnels still rotate when
      // none is blocked.
      const shouldSkip = (tunnel: "warp" | "psiphon" | "lantern" | "tor"): boolean => {
        if (tunnel === "warp" && fallbackToTor) return hadWarp
        if (!blocked[tunnel]) return false
        if (live.length <= 1) return false
        return live.some((other) => other !== tunnel && !blocked[other])
      }
      const skipWarp = shouldSkip("warp")
      const skipTor = shouldSkip("tor")
      const skipPsiphon = shouldSkip("psiphon")
      const skipLantern = shouldSkip("lantern")
      if (skipWarp && hadWarp) subSteps.push("hybrid skip=warp reason=blocked")
      if (skipTor && hadTor) subSteps.push("hybrid skip=tor reason=blocked")
      if (skipPsiphon && hadPsiphon) subSteps.push("hybrid skip=psiphon reason=blocked")
      if (skipLantern && hadLantern) subSteps.push("hybrid skip=lantern reason=blocked")
      if (hadWarp && !skipWarp) {
        if (!warpBefore) {
          warpFailure = { step: "not-running", error: "WARP is not running." }
        } else {
          const rotate = warpProtocol === "masque" ? operations.rotateMasque : operations.rotateWarp
          const outcome = await rotate({
            owner: egressOwner(),
            ipBefore: warpBefore.exitIp ?? current.warp?.exitIp ?? current.exitIp ?? null,
            log: (line) => writeDiag(line),
            onInstalling: (info) => {
              if (isCancelled(token)) return
              updateEgressSnapshot((snap) => ({
                ...snap,
                installing: info,
                step: info ? `Installing ${info.name} ${info.version}` : snap.step,
              }))
            },
            cancelled: () => isCancelled(token),
            maxEndpointAttempts: ROTATION_ENDPOINT_ATTEMPTS,
            skipFreshRegistration,
          })
          subSteps.push(...outcome.steps)
          if (isCancelled(token) || (outcome.status === "failed" && outcome.step === "cancelled")) {
            if (!supersededTunnelCleanup(token)) {
              const stop = warpProtocol === "masque" ? operations.stopMasque : operations.stopWarp
              activeWarp = undefined
              activeWarpProtocol = undefined
              try {
                await stop(egressOwner())
              } catch {
                /* cancelled rotation cleanup is best effort */
              }
            }
            return rotationFailure(
              "hybrid",
              "cancelled",
              `Hybrid rotation was cancelled ${CANCELLED_REASON}`,
              current,
              subSteps,
              { ip_before: outcome.ip_before },
            )
          }
          if (outcome.status === "failed") {
            const failureError = withMasqueHint(warpProtocol, outcome.step, outcome.error)
            logFailureTail("warp-rotate", "logTail" in outcome ? outcome.logTail : undefined)
            const kept = outcome.tunnel ?? (outcome.keptPrevious ? activeWarp : undefined)
            if (kept) {
              activeWarp = kept
              activeWarpProtocol = warpProtocol
            } else {
              activeWarp = undefined
              activeWarpProtocol = undefined
              try {
                await operations.stopWarp(egressOwner())
              } catch {
                /* best effort */
              }
              try {
                await operations.stopMasque(egressOwner())
              } catch {
                /* best effort */
              }
            }
            warpFailure = {
              step: outcome.step,
              error: failureError,
              ...(outcome.retryAfterMs !== undefined ? { retryAfterMs: outcome.retryAfterMs } : {}),
            }
          } else {
            activeWarp = outcome.tunnel
            activeWarpProtocol = warpProtocol
            warpStatus = outcome.status
            if (outcome.status === "rotated") clearHybridTunnelBlock("warp", hybridHost)
          }
        }
      }
      if (hadTor && torBefore && !skipTor) {
        const outcome = await operations.rotateTor({
          owner: egressOwner(),
          tunnel: torBefore,
          ipBefore: torBefore.exitIp ?? current.tor?.exitIp ?? null,
          log: (line) => writeDiag(line),
        })
        subSteps.push(...outcome.steps)
        if (isCancelled(token)) {
          return rotationFailure(
            "hybrid",
            "cancelled",
            `Hybrid rotation was cancelled ${CANCELLED_REASON}`,
            current,
            subSteps,
            { ip_before: outcome.ip_before },
          )
        }
        if (outcome.status === "failed") {
          activeTor = undefined
          try {
            await operations.stopTor(egressOwner())
          } catch {
            /* best effort */
          }
          torFailure = { step: outcome.step, error: outcome.error }
        } else {
          torStatus = outcome.status
          if (outcome.status === "rotated") clearHybridTunnelBlock("tor", hybridHost)
          if (outcome.ip_after && activeTor) activeTor = { ...activeTor, exitIp: outcome.ip_after }
        }
      }
      if (hadPsiphon && psiphonBefore && !skipPsiphon) {
        const outcome = await operations.rotatePsiphon({
          owner: egressOwner(),
          ipBefore: psiphonBefore.exitIp ?? current.psiphon?.exitIp ?? null,
          log: (line) => writeDiag(line),
          cancelled: () => isCancelled(token),
        })
        subSteps.push(...outcome.steps)
        if (isCancelled(token) || (outcome.status === "failed" && outcome.step === "cancelled")) {
          activePsiphon = undefined
          try {
            await operations.stopPsiphon(egressOwner())
          } catch {
            /* best effort */
          }
          return rotationFailure(
            "hybrid",
            "cancelled",
            `Hybrid rotation was cancelled ${CANCELLED_REASON}`,
            current,
            subSteps,
            { ip_before: outcome.ip_before },
          )
        }
        if (outcome.status === "failed") {
          activePsiphon = undefined
          try {
            await operations.stopPsiphon(egressOwner())
          } catch {
            /* best effort */
          }
          psiphonFailure = { step: outcome.step, error: outcome.error }
        } else {
          activePsiphon = outcome.tunnel
          psiphonStatus = outcome.status
          if (outcome.status === "rotated") clearHybridTunnelBlock("psiphon", hybridHost)
        }
      }
      if (hadLantern && lanternBefore && !skipLantern) {
        const outcome = await operations.rotateLantern({
          owner: egressOwner(),
          ipBefore: lanternBefore.exitIp ?? current.lantern?.exitIp ?? null,
          log: (line) => writeDiag(line),
          cancelled: () => isCancelled(token),
        })
        subSteps.push(...outcome.steps)
        if (isCancelled(token) || (outcome.status === "failed" && outcome.step === "cancelled")) {
          activeLantern = undefined
          try {
            await operations.stopLantern(egressOwner())
          } catch {
            /* best effort */
          }
          return rotationFailure(
            "hybrid",
            "cancelled",
            `Hybrid rotation was cancelled ${CANCELLED_REASON}`,
            current,
            subSteps,
            { ip_before: outcome.ip_before },
          )
        }
        if (outcome.status === "failed") {
          activeLantern = undefined
          try {
            await operations.stopLantern(egressOwner())
          } catch {
            /* best effort */
          }
          lanternFailure = { step: outcome.step, error: outcome.error }
        } else {
          activeLantern = outcome.tunnel
          lanternStatus = outcome.status
          if (outcome.status === "rotated") clearHybridTunnelBlock("lantern", hybridHost)
        }
      }
      // A tunnel that could not produce a fresh address must not keep serving
      // opencode.ai while another tunnel did rotate.
      if (warpFailure || warpStatus === "same_ip" || warpStatus === "unverified") {
        blockHybridTunnel("warp", hybridHost, HYBRID_SPENT_MS)
      }
      if (torFailure || torStatus === "same_ip" || torStatus === "unverified") {
        blockHybridTunnel("tor", hybridHost, HYBRID_SPENT_MS)
      }
      if (psiphonFailure || psiphonStatus === "same_ip" || psiphonStatus === "unverified") {
        blockHybridTunnel("psiphon", hybridHost, HYBRID_SPENT_MS)
      }
      if (lanternFailure || lanternStatus === "same_ip" || lanternStatus === "unverified") {
        blockHybridTunnel("lantern", hybridHost, HYBRID_SPENT_MS)
      }
      if (isCancelled(token)) {
        return rotationFailure(
          "hybrid",
          "cancelled",
          `Hybrid rotation was cancelled ${CANCELLED_REASON}`,
          current,
          subSteps,
        )
      }
      const now = Date.now()
      const hasWarp = Boolean(activeWarp)
      const hasTor = Boolean(activeTor)
      const hasPsiphon = Boolean(activePsiphon)
      const hasLantern = Boolean(activeLantern)
      if (!hasWarp && !hasTor && !hasPsiphon && !hasLantern) {
        const primaryFailure = warpFailure ?? torFailure ?? psiphonFailure ?? lanternFailure
        const error =
          [
            warpFailure ? `WARP: ${warpFailure.error}` : undefined,
            torFailure ? `Tor: ${torFailure.error}` : undefined,
            psiphonFailure ? `Psiphon: ${psiphonFailure.error}` : undefined,
            lanternFailure ? `Lantern: ${lanternFailure.error}` : undefined,
          ]
            .filter(Boolean)
            .join("; ") || "Hybrid rotation failed"
        const step = primaryFailure?.step ?? "rotate"
        setEgressSnapshot({
          mode: "hybrid",
          phase: "failed",
          step,
          error,
          retryable: true,
          installing: undefined,
          ...historyFields(current),
        })
        logRotation({
          at: now,
          mode: "hybrid",
          status: "failed",
          ipBefore: current.exitIp ?? null,
          ipAfter: null,
          step,
          error,
          ...(warpFailure?.retryAfterMs !== undefined ? { retryAfterMs: warpFailure.retryAfterMs } : {}),
        })
        scheduleWarpRecovery("rotate")
        return {
          status: "failed",
          mode: "hybrid",
          ip_before: current.exitIp ?? null,
          ip_after: null,
          steps: subSteps,
          step,
          error,
          ...(warpFailure?.retryAfterMs !== undefined ? { retryAfterMs: warpFailure.retryAfterMs } : {}),
        }
      }
      // Report the exit IP of the tunnel the router will actually use for
      // opencode.ai after this rotation, respecting the same block/latency
      // selection as live requests.
      const chosen = selectHybridTunnel(hybridHost, {
        warp: hasWarp,
        psiphon: hasPsiphon,
        lantern: hasLantern,
        tor: hasTor,
      })
      const exitFor = (tunnel: "warp" | "psiphon" | "lantern" | "tor"): string | undefined =>
        tunnel === "warp"
          ? activeWarp?.exitIp
          : tunnel === "psiphon"
            ? activePsiphon?.exitIp
            : tunnel === "lantern"
              ? activeLantern?.exitIp
              : activeTor?.exitIp
      const finalIp =
        exitFor(chosen) ?? activeWarp?.exitIp ?? activePsiphon?.exitIp ?? activeLantern?.exitIp ?? activeTor?.exitIp ?? current.exitIp
      const partialFailure = warpFailure ?? torFailure ?? psiphonFailure ?? lanternFailure
      const partialError = partialFailure
        ? [
            warpFailure ? `WARP: ${warpFailure.error}` : undefined,
            torFailure ? `Tor: ${torFailure.error}` : undefined,
            psiphonFailure ? `Psiphon: ${psiphonFailure.error}` : undefined,
            lanternFailure ? `Lantern: ${lanternFailure.error}` : undefined,
          ]
            .filter(Boolean)
            .join("; ")
        : undefined
      const chosenStatus =
        chosen === "warp"
          ? warpStatus
          : chosen === "tor"
            ? torStatus
            : chosen === "psiphon"
              ? psiphonStatus
              : lanternStatus
      const chosenBefore =
        chosen === "warp"
          ? (warpBefore?.exitIp ?? current.warp?.exitIp ?? current.exitIp)
          : chosen === "tor"
            ? (torBefore?.exitIp ?? current.tor?.exitIp)
            : chosen === "psiphon"
              ? (psiphonBefore?.exitIp ?? current.psiphon?.exitIp)
              : (lanternBefore?.exitIp ?? current.lantern?.exitIp)
      // The outcome status describes the tunnel that will actually serve the
      // next request. A failure on another live tunnel is reported through
      // `error`/`step` and the snapshot, but must not hide a fresh, verified
      // serving exit from auto-recovery probing and resume.
      const status =
        chosenStatus === "rotated"
          ? finalIp && chosenBefore && finalIp === chosenBefore
            ? "same_ip"
            : "rotated"
          : chosenStatus === "unverified"
            ? "unverified"
            : chosenStatus === "same_ip"
              ? "same_ip"
              : "failed"
      setEgressSnapshot({
        mode: "hybrid",
        phase: "ready",
        ...(activeWarp ? { warp: warpSnapshotEndpoint(activeWarp) } : {}),
        ...(activeTor ? { tor: torSnapshotEndpoint(activeTor) } : {}),
        ...(activePsiphon ? { psiphon: psiphonSnapshotEndpoint(activePsiphon) } : {}),
        ...(activeLantern ? { lantern: lanternSnapshotEndpoint(activeLantern) } : {}),
        exitIp: finalIp,
        verifiedAt: now,
        rotatedAt: now,
        step: undefined,
        error: partialError,
        retryable: undefined,
        installing: undefined,
        ...historyFields(current),
      })
      rotateFingerprintForNewExit(current.exitIp, finalIp)
      logRotation({
        at: now,
        mode: "hybrid",
        status,
        ipBefore: current.exitIp ?? null,
        ipAfter: finalIp ?? null,
        ...(partialFailure ? { step: partialFailure.step, error: partialError } : {}),
      })
      if (warpFailure && (hasTor || hasPsiphon || hasLantern)) scheduleWarpRecovery("rotate")
      return {
        status: status as RotationOutcome["status"],
        mode: "hybrid",
        ip_before: current.exitIp ?? null,
        ip_after: finalIp ?? null,
        steps: subSteps,
        servingTunnel: chosen,
        ...(partialFailure ? { step: partialFailure.step, error: partialError } : {}),
        ...(warpFailure?.retryAfterMs !== undefined ? { retryAfterMs: warpFailure.retryAfterMs } : {}),
      }
    }

    if (mode === "warp") {
      const rotate = warpProtocol === "masque" ? operations.rotateMasque : operations.rotateWarp
      const outcome = await rotate({
        owner: egressOwner(),
        ipBefore: current.exitIp ?? null,
        log: (line) => writeDiag(line),
        onInstalling: (info) => {
          if (isCancelled(token)) return
          updateEgressSnapshot((snap) => ({
            ...snap,
            installing: info,
            step: info ? `Installing ${info.name} ${info.version}` : snap.step,
          }))
        },
        cancelled: () => isCancelled(token),
        maxEndpointAttempts: ROTATION_ENDPOINT_ATTEMPTS,
        skipFreshRegistration,
      })
      if (isCancelled(token) || (outcome.status === "failed" && outcome.step === "cancelled")) {
        if (!supersededTunnelCleanup(token)) {
          const stop = warpProtocol === "masque" ? operations.stopMasque : operations.stopWarp
          activeWarp = undefined
          activeWarpProtocol = undefined
          try {
            await stop(egressOwner())
          } catch {
            /* cancelled rotation cleanup is best effort */
          }
        }
        return rotationFailure(
          "warp",
          "cancelled",
          `WARP rotation was cancelled ${CANCELLED_REASON}`,
          current,
          [...steps, ...outcome.steps],
          { ip_before: outcome.ip_before },
        )
      }
      const now = Date.now()
      if (outcome.status === "failed") {
        const failureError = withMasqueHint(warpProtocol, outcome.step, outcome.error)
        logFailureTail("warp-rotate", "logTail" in outcome ? outcome.logTail : undefined)
        const kept = outcome.tunnel ?? (outcome.keptPrevious ? activeWarp : undefined)
        if (kept) {
          // The previous WARP connection survived a failed rotation; keep WARP
          // ready and report the rotation failure instead of dropping the tunnel.
          clearWarpRecovery(true)
          activeWarp = kept
          activeWarpProtocol = warpProtocol
          setEgressSnapshot({
            mode: "warp",
            phase: "ready",
            warp: warpSnapshotEndpoint(kept),
            exitIp: kept.exitIp || current.exitIp,
            step: undefined,
            error: failureError,
            retryable: undefined,
            installing: undefined,
            ...historyFields(current),
          })
        } else {
          activeWarp = undefined
          activeWarpProtocol = undefined
          setEgressSnapshot({
            mode: "warp",
            phase: "failed",
            step: outcome.step,
            error: failureError,
            retryable: true,
            installing: undefined,
            ...historyFields(current),
          })
          scheduleWarpRecovery(outcome.step)
        }
        logRotation({
          at: now,
          mode: "warp",
          status: "failed",
          ipBefore: outcome.ip_before ?? null,
          ipAfter: null,
          step: outcome.step,
          error: failureError,
          ...(outcome.retryAfterMs !== undefined ? { retryAfterMs: outcome.retryAfterMs } : {}),
        })
        return {
          status: "failed",
          mode: "warp",
          ip_before: outcome.ip_before ?? null,
          ip_after: null,
          steps: [...steps, ...outcome.steps],
          step: outcome.step,
          error: failureError,
          ...(outcome.retryAfterMs !== undefined ? { retryAfterMs: outcome.retryAfterMs } : {}),
        }
      }
      clearWarpRecovery(true)
      activeWarp = outcome.tunnel
      activeWarpProtocol = warpProtocol
      const endpoint = outcome.tunnel ? warpSnapshotEndpoint(outcome.tunnel) : current.warp
      const ipAfter = outcome.ip_after ?? null
      setEgressSnapshot({
        mode: "warp",
        phase: "ready",
        warp: endpoint,
        exitIp: ipAfter ?? undefined,
        verifiedAt: now,
        rotatedAt: now,
        step: undefined,
        error: undefined,
        retryable: undefined,
        installing: undefined,
        ...historyFields(current),
      })
      rotateFingerprintForNewExit(current.exitIp, ipAfter ?? undefined)
      logRotation({
        at: now,
        mode: "warp",
        status: outcome.status,
        ipBefore: outcome.ip_before,
        ipAfter,
      })
      return {
        status: outcome.status,
        mode: "warp",
        ip_before: outcome.ip_before,
        ip_after: ipAfter,
        steps: [...steps, ...outcome.steps],
      }
    }

    if (mode === "proxy") {
      const previous = activeProxy
      let selected: Awaited<ReturnType<typeof selectProxy>>
      try {
        selected = await selectProxy({ currentIp: current.exitIp, skipSameIp: true, steps })
      } catch (error) {
        const message = errorMessage(error)
        const at = Date.now()
        setEgressSnapshot({
          ...current,
          mode: "proxy",
          phase: previous ? (current.phase === "active" ? "active" : "ready") : "failed",
          step: previous ? undefined : "rotate",
          error: message,
          retryable: previous ? undefined : true,
          installing: undefined,
        })
        logRotation({
          at,
          mode: "proxy",
          status: "failed",
          ipBefore: current.exitIp ?? null,
          ipAfter: null,
          step: "rotate",
          error: message,
        })
        return rotationFailure("proxy", "rotate", message, current, steps)
      }
      if (isCancelled(token)) {
        if (selected) await selected.proxy.bridge.close().catch(() => undefined)
        return skipped(steps)
      }
      const now = Date.now()
      if (!selected) {
        const message = "No configured custom proxy answered the readiness probe."
        // Restore the previous selection when it is still alive.
        setEgressSnapshot({
          ...current,
          mode: "proxy",
          phase: previous ? (current.phase === "active" ? "active" : "ready") : "failed",
          step: previous ? undefined : "rotate",
          error: message,
          retryable: previous ? undefined : true,
          installing: undefined,
        })
        logRotation({
          at: now,
          mode: "proxy",
          status: "failed",
          ipBefore: current.exitIp ?? null,
          ipAfter: null,
          step: "rotate",
          error: message,
        })
        return rotationFailure("proxy", "rotate", message, current, steps)
      }
      activeProxy = selected.proxy
      const ipAfter = selected.endIp ?? null
      const previousEndpoint = current.proxy
      setEgressSnapshot({
        mode: "proxy",
        phase: "ready",
        proxy: {
          httpUrl: selected.proxy.bridge.url,
          ...(ipAfter ? { exitIp: ipAfter } : {}),
          label: selected.proxy.label,
        },
        exitIp: ipAfter ?? undefined,
        verifiedAt: now,
        rotatedAt: now,
        step: undefined,
        error: undefined,
        retryable: undefined,
        installing: undefined,
        ...historyFields({ ...current, proxy: previousEndpoint }),
      })
      if (previous) await previous.bridge.close().catch(() => undefined)
      rotateFingerprintForNewExit(current.exitIp, ipAfter ?? undefined)
      const status = ipAfter && current.exitIp && canonicalEgressIdentity(ipAfter) === canonicalEgressIdentity(current.exitIp)
        ? "same_ip"
        : "rotated"
      logRotation({
        at: now,
        mode: "proxy",
        status,
        ipBefore: current.exitIp ?? null,
        ipAfter,
      })
      return {
        status,
        mode: "proxy",
        ip_before: current.exitIp ?? null,
        ip_after: ipAfter,
        steps,
      }
    }

    if (!activeTor) {
      const error = "Tor is not running. Enable Tor before rotating its circuit."
      const at = Date.now()
      setEgressSnapshot({
        mode: "tor",
        phase: "failed",
        step: "not-running",
        error,
        retryable: true,
        ...historyFields(current),
      })
      logRotation({ at, mode: "tor", status: "failed", ipBefore: current.exitIp ?? null, ipAfter: null, step: "not-running", error })
      return {
        status: "failed",
        mode: "tor",
        ip_before: current.exitIp ?? null,
        ip_after: null,
        steps,
        step: "not-running",
        error,
      }
    }
    const outcome = await operations.rotateTor({
      owner: egressOwner(),
      tunnel: activeTor,
      ipBefore: current.exitIp ?? null,
      log: (line) => writeDiag(line),
    })
    if (isCancelled(token)) return skipped([...steps, ...outcome.steps])
    const now = Date.now()
    if (outcome.status === "failed") {
      setEgressSnapshot({
        ...current,
        mode: "tor",
        phase: "failed",
        step: outcome.step,
        error: outcome.error,
        retryable: true,
      })
      logRotation({
        at: now,
        mode: "tor",
        status: "failed",
        ipBefore: outcome.ip_before ?? null,
        ipAfter: null,
        step: outcome.step,
        error: outcome.error,
      })
      return {
        status: "failed",
        mode: "tor",
        ip_before: outcome.ip_before ?? null,
        ip_after: null,
        steps: [...steps, ...outcome.steps],
        step: outcome.step,
        error: outcome.error,
      }
    }
    const ipAfter = outcome.ip_after
    if (ipAfter) activeTor = { ...activeTor, exitIp: ipAfter }
    setEgressSnapshot({
      mode: "tor",
      phase: "ready",
      tor: {
        socksUrl: activeTor.socksUrl,
        httpUrl: activeTor.httpUrl,
        httpPort: activeTor.httpPort,
        controlPort: activeTor.controlPort,
        exitIp: ipAfter ?? activeTor.exitIp,
      },
      exitIp: ipAfter ?? undefined,
      verifiedAt: now,
      rotatedAt: now,
      step: undefined,
      error: undefined,
      retryable: undefined,
      ...historyFields(current),
    })
    logRotation({ at: now, mode: "tor", status: outcome.status, ipBefore: outcome.ip_before, ipAfter })
    rotateFingerprintForNewExit(current.exitIp, ipAfter ?? undefined)
    return {
      status: outcome.status,
      mode: "tor",
      ip_before: outcome.ip_before,
      ip_after: ipAfter,
      steps: [...steps, ...outcome.steps],
    }
    } catch (error) {
      if (isCancelled(token)) return skipped(steps)
      const message = errorMessage(error)
      const at = Date.now()
      writeDiag(`[egress] rotate failed mode=${mode}: ${message}`)
      if (mode === "direct") {
        return rotationFailure("direct", "rotate", message, current, steps)
      }
      if (mode === "warp") {
        activeWarp = undefined
        activeWarpProtocol = undefined
        setEgressSnapshot({
          mode: "warp",
          phase: "failed",
          step: "rotate",
          error: message,
          retryable: true,
          installing: undefined,
          ...historyFields(current),
        })
        scheduleWarpRecovery("rotate")
        logRotation({
          at,
          mode: "warp",
          status: "failed",
          ipBefore: current.exitIp ?? null,
          ipAfter: null,
          step: "rotate",
          error: message,
        })
        return rotationFailure("warp", "rotate", message, current, steps)
      }
      if (mode === "hybrid") {
        setEgressSnapshot({
          mode: "hybrid",
          phase: "failed",
          step: "rotate",
          error: message,
          retryable: true,
          installing: undefined,
          ...historyFields(current),
        })
        scheduleWarpRecovery("rotate")
        logRotation({
          at,
          mode: "hybrid",
          status: "failed",
          ipBefore: current.exitIp ?? null,
          ipAfter: null,
          step: "rotate",
          error: message,
        })
        return rotationFailure("hybrid", "rotate", message, current, steps)
      }
      if (mode === "proxy") {
        setEgressSnapshot({
          ...current,
          mode: "proxy",
          phase: "failed",
          step: "rotate",
          error: message,
          retryable: true,
          installing: undefined,
        })
        logRotation({
          at,
          mode: "proxy",
          status: "failed",
          ipBefore: current.exitIp ?? null,
          ipAfter: null,
          step: "rotate",
          error: message,
        })
        return rotationFailure("proxy", "rotate", message, current, steps)
      }
      setEgressSnapshot({
        ...current,
        mode: "tor",
        phase: "failed",
        step: "rotate",
        error: message,
        retryable: true,
        installing: undefined,
      })
      logRotation({
        at,
        mode: "tor",
        status: "failed",
        ipBefore: current.exitIp ?? null,
        ipAfter: null,
        step: "rotate",
        error: message,
      })
      return rotationFailure("tor", "rotate", message, current, steps)
    }
    },
    () => skipped(),
  )
}

/** Called on server shutdown. Stops both children and clears proxy state. */
export async function shutdownEgressService(): Promise<void> {
  stopEgressWatchdog()
  preemptGeneration += 1
  cancelOperationTokens()
  try {
    await stopActive()
  } catch (error) {
    writeDiag(`[egress] shutdown stop failed: ${errorMessage(error)}`)
  }
  activeWarp = undefined
  activeWarpProtocol = undefined
  activeTor = undefined
  activePsiphon = undefined
  activeLantern = undefined
  activeProxy = undefined
  proxyExitIps.clear()
  releaseOwnerLease()
  ownerValue = undefined
  started = false
  setEgressSnapshot({ mode: "direct", phase: "off" })
}

/** Test seam: reset internal lifecycle state without touching processes. */
/** Test-only: pretend the watched tunnel has been up longer than the grace window. */
export function _ageWatchdogTunnelForTests(): void {
  watchdogKeySince -= WATCHDOG_GRACE_MS + 1
}

export function _resetEgressServiceForTests(overrides: EgressTestOverrides = {}): void {
  stopEgressWatchdog()
  releaseOwnerLease()
  ownerValue = undefined
  started = false
  activeWarp = undefined
  activeWarpProtocol = undefined
  activeTor = undefined
  activePsiphon = undefined
  activeLantern = undefined
  activeProxy = undefined
  proxyExitIps.clear()
  queue = Promise.resolve()
  preemptGeneration += 1
  tunnelRequests = 0
  activeToken = undefined
  activeRun = undefined
  cancelOperationTokens()
  operationTokens.clear()
  recoveryBackoffBypass.clear()
  watchdogFailures = 0
  watchdogMode = undefined
  watchdogKey = undefined
  watchdogKeySince = 0
  watchdogRunning = false
  watchdogRouteCheckedAt = 0
  warpRecoveryBaseMs = Math.max(1, overrides.recoveryBaseMs ?? WARP_RECOVERY_BASE_MS)
  warpRecoveryMaxMs = Math.max(warpRecoveryBaseMs, overrides.recoveryMaxMs ?? WARP_RECOVERY_MAX_MS)
  const unavailablePsiphon = async () => ({
    ok: false as const,
    step: "dependency",
    error: "Psiphon is not running: start the Psiphon app, or put your own psiphon-tunnel-core.exe in %LOCALAPPDATA%\\Programs\\Psiphon3, on PATH, or set OPENCODE_PSIPHON_CORE.",
  })
  const unavailableLantern = async () => ({
    ok: false as const,
    step: "dependency",
    error: "Lantern is not installed: the app does not ship it. Put your own lantern-radiance.exe in %LOCALAPPDATA%\\Programs\\Lantern, on PATH, or set OPENCODE_LANTERN_CORE.",
  })
  const failedRotation = async () => ({
    status: "failed" as const,
    step: "rotate",
    error: "Tunnel is not running.",
    ip_before: null,
    steps: [],
  })
  operations = {
    ...defaultOperations,
    setupPsiphon: unavailablePsiphon,
    stopPsiphon: async () => {},
    rotatePsiphon: failedRotation,
    probePsiphonExit: async () => ({ ok: false as const, error: "Psiphon is not running." }),
    setupLantern: unavailableLantern,
    stopLantern: async () => {},
    rotateLantern: failedRotation,
    probeLanternExit: async () => ({ ok: false as const, error: "Lantern is not installed." }),
    ...overrides,
  } as EgressOperations
}
