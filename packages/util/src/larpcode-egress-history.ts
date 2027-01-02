// Persisted egress rotation history, burned-IP list, and per-IP usage.
//
// The rotation history and burned addresses survive restarts so the Network
// page and CLI can explain what happened and auto-rotate avoids reusing an
// address that just hit a quota wall. All state lives under
// `<data>/egress/history.json`; writes are atomic (temp + rename).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import {
  larpcodeDataDir,
  type BurnedIpEntry,
  type IpUsageEntry,
  type LimitEvent,
  type RotationHistoryEntry,
} from "./larpcode-egress-state.js"
import {
  canonicalEgressIdentity,
  isIpv6EgressIdentity,
  nextFreeReset,
} from "./larpcode-egress-identity.js"

const MAX_ROTATIONS = 100
const MAX_BURNED = 200
const MAX_USAGE = 200
const MAX_LIMIT_EVENTS = 200
export const BURNED_IP_TTL_MS = 24 * 60 * 60 * 1000

type Store = {
  rotations: RotationHistoryEntry[]
  burned: BurnedIpEntry[]
  usage: IpUsageEntry[]
  limits: LimitEvent[]
}

export function historyPath(): string {
  return join(larpcodeDataDir(), "egress", "history.json")
}

function sanitizeRotation(value: unknown): RotationHistoryEntry | undefined {
  if (!value || typeof value !== "object") return undefined
  const item = value as Partial<RotationHistoryEntry>
  if (typeof item.at !== "number" || typeof item.status !== "string" || typeof item.mode !== "string") return undefined
  return {
    at: item.at,
    mode: item.mode,
    status: item.status,
    ipBefore: typeof item.ipBefore === "string" ? item.ipBefore : null,
    ipAfter: typeof item.ipAfter === "string" ? item.ipAfter : null,
    ...(typeof item.step === "string" ? { step: item.step } : {}),
    ...(typeof item.error === "string" ? { error: item.error } : {}),
    ...(typeof item.retryAfterMs === "number" ? { retryAfterMs: item.retryAfterMs } : {}),
  }
}

function identityOf(ip: string): string {
  return canonicalEgressIdentity(ip) || ip.trim()
}

function burnedExpiresAt(entry: Pick<BurnedIpEntry, "ip" | "at">): number {
  return isIpv6EgressIdentity(entry.ip) ? nextFreeReset(entry.at) : entry.at + BURNED_IP_TTL_MS
}

function sanitizeBurned(value: unknown): BurnedIpEntry | undefined {
  if (!value || typeof value !== "object") return undefined
  const item = value as Partial<BurnedIpEntry>
  if (typeof item.ip !== "string" || typeof item.at !== "number" || typeof item.reason !== "string") return undefined
  const ip = identityOf(item.ip)
  if (!ip) return undefined
  return {
    ip,
    at: item.at,
    reason: item.reason,
    ...(typeof item.mode === "string" ? { mode: item.mode } : {}),
  }
}

/** Canonicalize legacy exact-IPv6 entries, merge duplicates, and drop expired burns. */
function normalizeBurned(entries: readonly BurnedIpEntry[], now: number): BurnedIpEntry[] {
  const byIdentity = new Map<string, BurnedIpEntry>()
  for (const entry of entries) {
    if (burnedExpiresAt(entry) <= now) continue
    const existing = byIdentity.get(entry.ip)
    if (!existing || entry.at >= existing.at) byIdentity.set(entry.ip, entry)
  }
  return [...byIdentity.values()].sort((a, b) => b.at - a.at).slice(0, MAX_BURNED)
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined
}

function sanitizeUsage(value: unknown): IpUsageEntry | undefined {
  if (!value || typeof value !== "object") return undefined
  const item = value as Partial<IpUsageEntry>
  if (typeof item.ip !== "string" || typeof item.requests !== "number" || typeof item.firstAt !== "number") return undefined
  const successes = nonNegativeInt(item.successes)
  const limits = nonNegativeInt(item.limits)
  const recoveryMs = nonNegativeInt(item.recoveryMs)
  return {
    ip: item.ip,
    requests: nonNegativeInt(item.requests) ?? 0,
    tokens: nonNegativeInt(item.tokens) ?? 0,
    firstAt: item.firstAt,
    lastAt: typeof item.lastAt === "number" && Number.isFinite(item.lastAt) ? item.lastAt : item.firstAt,
    ...(typeof item.burnedAt === "number" && Number.isFinite(item.burnedAt) ? { burnedAt: item.burnedAt } : {}),
    ...(successes !== undefined ? { successes } : {}),
    ...(limits !== undefined ? { limits } : {}),
    ...(typeof item.lastSuccessAt === "number" && Number.isFinite(item.lastSuccessAt)
      ? { lastSuccessAt: item.lastSuccessAt }
      : {}),
    ...(typeof item.lastLimitAt === "number" && Number.isFinite(item.lastLimitAt) ? { lastLimitAt: item.lastLimitAt } : {}),
    ...(typeof item.recoveredAt === "number" && Number.isFinite(item.recoveredAt)
      ? { recoveredAt: item.recoveredAt }
      : {}),
    ...(recoveryMs !== undefined ? { recoveryMs } : {}),
  }
}

function sanitizeLimitEvent(value: unknown): LimitEvent | undefined {
  if (!value || typeof value !== "object") return undefined
  const item = value as Partial<LimitEvent>
  if (typeof item.at !== "number" || !Number.isFinite(item.at)) return undefined
  if (typeof item.sessionID !== "string" || !item.sessionID) return undefined
  const recoveredAt =
    typeof item.recoveredAt === "number" && Number.isFinite(item.recoveredAt) ? item.recoveredAt : undefined
  const recoveryMs =
    typeof item.recoveryMs === "number" && Number.isFinite(item.recoveryMs) && item.recoveryMs >= 0
      ? Math.floor(item.recoveryMs)
      : undefined
  return {
    at: item.at,
    sessionID: item.sessionID,
    kind: "limit",
    ...(typeof item.ip === "string" ? { ip: item.ip } : {}),
    ...(typeof item.reason === "string" ? { reason: item.reason } : {}),
    ...(recoveredAt !== undefined ? { recoveredAt } : {}),
    ...(recoveryMs !== undefined ? { recoveryMs } : {}),
  }
}

function readStore(now = Date.now()): Store {
  try {
    const raw = JSON.parse(readFileSync(historyPath(), "utf8")) as Partial<Store>
    const rotations = Array.isArray(raw.rotations)
      ? raw.rotations.map(sanitizeRotation).filter((item): item is RotationHistoryEntry => item !== undefined)
      : []
    const burned = Array.isArray(raw.burned)
      ? normalizeBurned(
          raw.burned.map(sanitizeBurned).filter((item): item is BurnedIpEntry => item !== undefined),
          now,
        )
      : []
    const usage = Array.isArray(raw.usage)
      ? raw.usage.map(sanitizeUsage).filter((item): item is IpUsageEntry => item !== undefined)
      : []
    const limits = Array.isArray(raw.limits)
      ? raw.limits.map(sanitizeLimitEvent).filter((item): item is LimitEvent => item !== undefined)
      : []
    return {
      rotations: rotations.slice(0, MAX_ROTATIONS),
      burned: burned.slice(0, MAX_BURNED),
      usage: usage.slice(0, MAX_USAGE),
      limits: limits.slice(-MAX_LIMIT_EVENTS),
    }
  } catch {
    return { rotations: [], burned: [], usage: [], limits: [] }
  }
}

function writeStore(store: Store): void {
  const file = historyPath()
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  writeFileSync(temp, JSON.stringify(store, null, 2), "utf8")
  renameSync(temp, file)
}

export function rotationHistory(limit = 20, now = Date.now()): RotationHistoryEntry[] {
  return readStore(now).rotations.slice(0, Math.max(1, limit))
}

export function recordRotation(entry: RotationHistoryEntry, now = Date.now()): RotationHistoryEntry[] {
  const store = readStore(now)
  store.rotations = [entry, ...store.rotations].slice(0, MAX_ROTATIONS)
  writeStore(store)
  return store.rotations
}

export function burnedIps(now = Date.now()): BurnedIpEntry[] {
  return readStore(now).burned
}

export function isBurnedIp(ip: string | undefined | null, now = Date.now()): boolean {
  const identity = identityOf(ip ?? "")
  if (!identity) return false
  return readStore(now).burned.some((entry) => entry.ip === identity)
}

export function burnIp(ip: string | undefined | null, reason: string, mode?: string, now = Date.now()): BurnedIpEntry[] {
  const identity = identityOf(ip ?? "")
  if (!identity) return burnedIps(now)
  const store = readStore(now)
  const existing = store.burned.find((entry) => entry.ip === identity)
  if (existing) {
    existing.at = now
    existing.reason = reason
    if (mode) existing.mode = mode
  } else {
    store.burned.unshift({ ip: identity, at: now, reason, ...(mode ? { mode } : {}) })
  }
  store.burned = normalizeBurned(store.burned, now)
  // Keep the usage view's burned marker in sync, matching canonical identity
  // so legacy exact IPv6 usage rows still reflect their /64 burn.
  for (const usage of store.usage) {
    if (identityOf(usage.ip) === identity) usage.burnedAt = now
  }
  writeStore(store)
  return store.burned
}

export function clearBurnedIps(): void {
  const store = readStore()
  store.burned = []
  for (const entry of store.usage) delete entry.burnedAt
  writeStore(store)
}

export function ipUsage(now = Date.now()): IpUsageEntry[] {
  return readStore(now).usage
}

export type NoteIpUsageOptions = {
  tokens?: number
  outcome?: "success" | "limit"
  recoveryMs?: number
}

function applyUsageOutcome(entry: IpUsageEntry, options: NoteIpUsageOptions, now: number): void {
  if (options.outcome === "success") {
    const priorLimit = entry.lastLimitAt
    const priorSuccess = entry.lastSuccessAt
    entry.successes = (entry.successes ?? 0) + 1
    entry.lastSuccessAt = now
    if (priorLimit !== undefined && (priorSuccess === undefined || priorLimit >= priorSuccess)) {
      entry.recoveredAt = now
      const recovered = options.recoveryMs ?? now - priorLimit
      if (Number.isFinite(recovered) && recovered >= 0) entry.recoveryMs = Math.floor(recovered)
    }
  } else if (options.outcome === "limit") {
    entry.limits = (entry.limits ?? 0) + 1
    entry.lastLimitAt = now
  }
}

export function noteIpUsage(
  ip: string | undefined | null,
  options: NoteIpUsageOptions = {},
  now = Date.now(),
): void {
  if (!ip) return
  const store = readStore(now)
  const existing = store.usage.find((entry) => entry.ip === ip)
  if (existing) {
    existing.requests += 1
    if (options.tokens) existing.tokens += Math.max(0, Math.floor(options.tokens))
    existing.lastAt = now
    applyUsageOutcome(existing, options, now)
  } else {
    const entry: IpUsageEntry = {
      ip,
      requests: 1,
      tokens: options.tokens ? Math.max(0, Math.floor(options.tokens)) : 0,
      firstAt: now,
      lastAt: now,
    }
    applyUsageOutcome(entry, options, now)
    store.usage.unshift(entry)
  }
  store.usage = store.usage.slice(0, MAX_USAGE)
  writeStore(store)
}

/** Add streaming token counts to an exit without counting another request. */
export function noteIpTokens(ip: string | undefined | null, tokens: number, now = Date.now()): void {
  if (!ip || !Number.isFinite(tokens) || tokens <= 0) return
  const amount = Math.floor(tokens)
  if (amount <= 0) return
  const store = readStore(now)
  const existing = store.usage.find((entry) => entry.ip === ip)
  if (existing) {
    existing.tokens += amount
    existing.lastAt = Math.max(existing.lastAt, now)
  } else {
    store.usage.unshift({ ip, requests: 0, tokens: amount, firstAt: now, lastAt: now })
  }
  store.usage = store.usage.slice(0, MAX_USAGE)
  writeStore(store)
}

export function limitEvents(limit = MAX_LIMIT_EVENTS): LimitEvent[] {
  const events = readStore().limits
  return events.slice(-Math.max(1, Math.min(MAX_LIMIT_EVENTS, limit)))
}

/** Record a confirmed quota refusal. At most one open event per session. */
export function noteLimitEvent(
  sessionID: string,
  options: { ip?: string; reason?: string } = {},
  now = Date.now(),
): void {
  if (!sessionID) return
  const store = readStore(now)
  const open = store.limits.find((event) => event.sessionID === sessionID && event.recoveredAt === undefined)
  if (open) return
  store.limits.push({
    at: now,
    sessionID,
    kind: "limit",
    ...(options.ip ? { ip: options.ip } : {}),
    ...(options.reason ? { reason: options.reason } : {}),
  })
  store.limits = store.limits.slice(-MAX_LIMIT_EVENTS)
  writeStore(store)
}

/** Close the latest open limit event for a session after a clean answer. */
export function recoverLimitEvent(sessionID: string, recoveryMs?: number, now = Date.now()): void {
  if (!sessionID) return
  const store = readStore(now)
  let target: LimitEvent | undefined
  for (let i = store.limits.length - 1; i >= 0; i -= 1) {
    const event = store.limits[i]!
    if (event.sessionID === sessionID && event.recoveredAt === undefined) {
      target = event
      break
    }
  }
  if (!target) return
  target.recoveredAt = now
  const recovered = recoveryMs !== undefined && Number.isFinite(recoveryMs) && recoveryMs >= 0 ? recoveryMs : now - target.at
  target.recoveryMs = Math.floor(Math.max(0, recovered))
  writeStore(store)
}

export function resetEgressHistory(): void {
  try {
    writeStore({ rotations: [], burned: [], usage: [], limits: [] })
  } catch {
    /* ignore */
  }
}
