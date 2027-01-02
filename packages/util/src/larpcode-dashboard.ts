// Token, limit-recovery, and per-exit dashboard/export projections over the
// persisted egress history and local OpenCode usage database.

import type {
  IpUsageEntry,
  LimitEvent,
  PublicEgressState,
  RotationHistoryEntry,
} from "./larpcode-egress-state.js"
import type { UsagePayload } from "./larpcode-usage.js"

export type TokenCounts = {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  total: number
}

export type PerExitStats = {
  ip: string
  requests: number
  tokens: number
  ok: number
  total: number
  successRate: number
  limits: number
  lastAt: number
  recoveryMs?: number
  burnedAt?: number
}

export type TokensPayload = {
  ok: true
  allTime: TokenCounts
  ip: string
  ipTokens: TokenCounts
  ipCount: number
  limitEvents: LimitEvent[]
  openLimitEvents: number
  latestRecoveryMs: number | null
  avgRecoveryMs: number | null
  perExit: PerExitStats[]
}

export type DashboardPayload = TokensPayload & {
  generatedAt: number
  state: PublicEgressState
  usage: UsagePayload
}

export type ExportPayload = {
  ok: true
  exportedAt: number
  tokens: {
    allTime: TokenCounts
    ip: string
    ipTokens: TokenCounts
    ipCount: number
  }
  history: RotationHistoryEntry[]
  limitEvents: LimitEvent[]
  perExit: PerExitStats[]
  usage: UsagePayload
}

function emptyCounts(): TokenCounts {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
}

function identity(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase()
}

function findUsage(entries: readonly IpUsageEntry[], ip: string | undefined): IpUsageEntry | undefined {
  const target = identity(ip)
  if (!target) return undefined
  return entries.find((entry) => identity(entry.ip) === target)
}

function recoveryStats(events: readonly LimitEvent[]): {
  openLimitEvents: number
  latestRecoveryMs: number | null
  avgRecoveryMs: number | null
} {
  let openLimitEvents = 0
  const recovered: number[] = []
  for (const event of events) {
    if (event.recoveredAt === undefined) openLimitEvents += 1
    if (typeof event.recoveryMs === "number" && Number.isFinite(event.recoveryMs)) recovered.push(event.recoveryMs)
  }
  const latestRecoveryMs = recovered.length > 0 ? recovered[recovered.length - 1]! : null
  const avgRecoveryMs =
    recovered.length > 0 ? Math.round(recovered.reduce((sum, value) => sum + value, 0) / recovered.length) : null
  return { openLimitEvents, latestRecoveryMs, avgRecoveryMs }
}

export function buildPerExit(entries: readonly IpUsageEntry[]): PerExitStats[] {
  return [...entries]
    .map((entry) => {
      const total = entry.requests
      const ok = entry.successes ?? 0
      const successRate = total > 0 ? Math.min(1, Math.max(0, ok / total)) : 0
      return {
        ip: entry.ip,
        requests: entry.requests,
        tokens: entry.tokens,
        ok,
        total,
        successRate,
        limits: entry.limits ?? 0,
        lastAt: entry.lastAt,
        ...(entry.recoveryMs !== undefined ? { recoveryMs: entry.recoveryMs } : {}),
        ...(entry.burnedAt !== undefined ? { burnedAt: entry.burnedAt } : {}),
      }
    })
    .sort((a, b) => b.tokens - a.tokens || b.requests - a.requests || b.lastAt - a.lastAt)
}

export function buildTokensPayload(input: {
  exitIp?: string
  usageEntries: readonly IpUsageEntry[]
  limitEvents: readonly LimitEvent[]
}): TokensPayload {
  const allTime = emptyCounts()
  for (const entry of input.usageEntries) allTime.total += Math.max(0, entry.tokens ?? 0)
  const ip = input.exitIp ?? ""
  const current = findUsage(input.usageEntries, ip)
  const ipTokens = emptyCounts()
  if (current) ipTokens.total = Math.max(0, current.tokens ?? 0)
  const recovery = recoveryStats(input.limitEvents)
  return {
    ok: true,
    allTime,
    ip,
    ipTokens,
    ipCount: input.usageEntries.length,
    limitEvents: [...input.limitEvents],
    ...recovery,
    perExit: buildPerExit(input.usageEntries),
  }
}

export function buildDashboardPayload(input: {
  state: PublicEgressState
  usageEntries: readonly IpUsageEntry[]
  limitEvents: readonly LimitEvent[]
  localUsage: UsagePayload
  now?: number
}): DashboardPayload {
  const tokens = buildTokensPayload({
    exitIp: input.state.exitIp,
    usageEntries: input.usageEntries,
    limitEvents: input.limitEvents,
  })
  return {
    ...tokens,
    generatedAt: input.now ?? Date.now(),
    state: input.state,
    usage: input.localUsage,
  }
}

export function buildExportPayload(input: {
  exitIp?: string
  usageEntries: readonly IpUsageEntry[]
  limitEvents: readonly LimitEvent[]
  rotations: readonly RotationHistoryEntry[]
  localUsage: UsagePayload
  now?: number
}): ExportPayload {
  const tokens = buildTokensPayload({
    exitIp: input.exitIp,
    usageEntries: input.usageEntries,
    limitEvents: input.limitEvents,
  })
  return {
    ok: true,
    exportedAt: input.now ?? Date.now(),
    tokens: {
      allTime: tokens.allTime,
      ip: tokens.ip,
      ipTokens: tokens.ipTokens,
      ipCount: tokens.ipCount,
    },
    history: [...input.rotations],
    limitEvents: [...input.limitEvents],
    perExit: tokens.perExit,
    usage: input.localUsage,
  }
}
