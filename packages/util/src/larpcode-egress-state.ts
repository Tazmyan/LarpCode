// Shared LarpCode egress state. The server's EgressService writes the live
// snapshot here; the router reads it on every request; clients replace it in
// memory with the server-issued descriptor. Public projections strip proxy
// credentials.

import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { roots } from "#global-roots"
import { canonicalEgressIdentity } from "./larpcode-egress-identity.js"

export type EgressMode = "direct" | "warp" | "tor" | "hybrid" | "proxy"
/** Per-request tunnel route; Psiphon and Lantern are only selected inside Hybrid. */
export type RouteMode = EgressMode | "psiphon" | "lantern"
export type EgressPhase = "off" | "starting" | "ready" | "active" | "rotating" | "failed" | "stopping"
export type RouteReason =
  | "selected"
  | "loopback"
  | "private"
  | "tor-host"
  | "not-tor-host"
  | "not-ready"

export type RouteDecision = {
  readonly route: RouteMode
  readonly reason: RouteReason
}

export type WarpEndpoint = {
  readonly httpUrl: string
  readonly socksUrl?: string
  readonly healthPort?: number
  readonly exitIp?: string
}

export type TorEndpoint = {
  readonly socksUrl: string
  readonly httpUrl: string
  readonly httpPort?: number
  readonly controlPort?: number
  readonly exitIp?: string
}

export type ProxyEndpoint = {
  readonly httpUrl: string
  readonly exitIp?: string
  readonly label?: string
}

export type PsiphonEndpoint = {
  readonly httpUrl: string
  readonly exitIp?: string
  readonly port?: number
  readonly region?: string
  readonly usingApp?: boolean
}

export type LanternEndpoint = {
  readonly httpUrl: string
  readonly socksUrl?: string
  readonly exitIp?: string
  readonly httpPort?: number
  readonly socksPort?: number
  readonly server?: string
  readonly usingApp?: boolean
}

export type LastRequest = {
  readonly host: string
  readonly route: RouteMode
  readonly reason: RouteReason
  readonly at: number
  readonly status?: number
  readonly durationMs?: number
  readonly providerID?: string
  readonly modelID?: string
}

export type RotationHistoryEntry = {
  readonly at: number
  readonly mode: string
  readonly status: string
  readonly ipBefore: string | null
  readonly ipAfter: string | null
  readonly step?: string
  readonly error?: string
  readonly retryAfterMs?: number
}

export type BurnedIpEntry = {
  ip: string
  at: number
  reason: string
  mode?: string
}

export type LimitEvent = {
  readonly at: number
  readonly sessionID: string
  readonly kind: "limit"
  readonly ip?: string
  readonly reason?: string
  recoveredAt?: number
  recoveryMs?: number
}

export type IpUsageEntry = {
  ip: string
  requests: number
  tokens: number
  firstAt: number
  lastAt: number
  burnedAt?: number
  /** Clean (2xx) provider answers attributed to this exit. */
  successes?: number
  /** Confirmed quota refusals attributed to this exit. */
  limits?: number
  lastSuccessAt?: number
  lastLimitAt?: number
  /** Last time a clean answer followed a quota refusal on this exit. */
  recoveredAt?: number
  /** Delay from the last quota refusal to the next clean answer. */
  recoveryMs?: number
}

export type RequestLogEntry = {
  readonly at: number
  readonly host: string
  readonly route: RouteMode
  readonly reason: RouteReason
  readonly status?: number
  readonly durationMs?: number
  readonly providerID?: string
  readonly modelID?: string
  readonly ip?: string
}

export type RequestLogDetail = {
  readonly status?: number
  readonly durationMs?: number
  readonly providerID?: string
  readonly modelID?: string
  readonly tokens?: number
  readonly outcome?: "success" | "limit"
  readonly recoveryMs?: number
}

export type Installing = {
  readonly id: string
  readonly name: string
  readonly version: string
}

export type EgressSnapshot = {
  readonly mode: EgressMode
  readonly phase: EgressPhase
  readonly step?: string
  readonly error?: string
  readonly retryable?: boolean
  readonly exitIp?: string
  readonly verifiedAt?: number
  readonly activeAt?: number
  readonly rotatedAt?: number
  readonly lastRotation?: {
    readonly status: string
    readonly ipBefore: string | null
    readonly ipAfter: string | null
    readonly at: number
  }
  readonly lastRequest?: LastRequest
  readonly history?: readonly RotationHistoryEntry[]
  readonly requestLog?: readonly RequestLogEntry[]
  readonly ipUsage?: readonly IpUsageEntry[]
  readonly installing?: Installing
  readonly warp?: WarpEndpoint
  readonly tor?: TorEndpoint
  readonly psiphon?: PsiphonEndpoint
  readonly lantern?: LanternEndpoint
  readonly proxy?: ProxyEndpoint
  /** Auto-rotate cooldown diagnostics (unix ms until a rotation is allowed). */
  readonly cooldownUntil?: number
  readonly cooldownMode?: string
  /** Persisted identity generation for the current exit (0/undefined before a limit). */
  readonly identityGeneration?: number
}

export type PublicEgressState = {
  readonly mode: EgressMode
  readonly phase: EgressPhase
  readonly step?: string
  readonly error?: string
  readonly retryable?: boolean
  readonly exitIp?: string
  readonly verifiedAt?: number
  readonly activeAt?: number
  readonly rotatedAt?: number
  readonly lastRotation?: EgressSnapshot["lastRotation"]
  readonly lastRequest?: LastRequest
  readonly history?: readonly RotationHistoryEntry[]
  readonly requestLog?: readonly RequestLogEntry[]
  readonly ipUsage?: readonly IpUsageEntry[]
  readonly installing?: Installing
  readonly cooldownUntil?: number
  readonly cooldownMode?: string
  readonly identityGeneration?: number
  readonly warp?: { readonly host: string; readonly httpPort?: number; readonly socksPort?: number; readonly ready: boolean }
  readonly tor?: {
    readonly host: string
    readonly socksPort?: number
    readonly httpPort?: number
    readonly controlPort?: number
    readonly ready: boolean
  }
  readonly psiphon?: { readonly host: string; readonly port?: number; readonly ready: boolean }
  readonly lantern?: { readonly host: string; readonly port?: number; readonly socksPort?: number; readonly ready: boolean }
  readonly proxy?: { readonly host: string; readonly port?: number; readonly ready: boolean }
}

export class EgressNotReadyError extends Error {
  readonly mode: EgressMode
  readonly phase: EgressPhase
  readonly step: string | undefined
  readonly retryable: boolean

  constructor(snapshot: EgressSnapshot, detail?: string) {
    const label =
      snapshot.mode === "warp"
        ? "WARP"
        : snapshot.mode === "tor"
          ? "Tor"
          : snapshot.mode === "hybrid"
            ? "Hybrid"
            : snapshot.mode === "proxy"
              ? "Custom proxy"
              : "Egress"
    const parts: string[] = []
    if (snapshot.step) parts.push(snapshot.step)
    if (snapshot.error && snapshot.error !== snapshot.step) parts.push(snapshot.error)
    if (detail) parts.push(detail)
    const reason = parts
      .join(": ")
      .trim()
      .replace(/\.+$/, "")
    const hasActionableGuidance = /Network settings|switch to Direct|use Direct/i.test(reason)
    super(
      reason
        ? `${label} is not ready: ${reason}.${hasActionableGuidance ? "" : " Open Network settings or switch to Direct."}`
        : `${label} is not ready. Open Network settings or switch to Direct.`,
    )
    this.name = "EgressNotReadyError"
    this.mode = snapshot.mode
    this.phase = snapshot.phase
    this.step = snapshot.step
    this.retryable = snapshot.retryable !== false
  }
}

let snapshot: EgressSnapshot = { mode: "direct", phase: "off" }
const listeners = new Set<(value: EgressSnapshot) => void>()
let rawFetchImpl: typeof fetch | undefined

export function getEgressSnapshot(): EgressSnapshot {
  return snapshot
}

function stateLine(value: EgressSnapshot): string {
  return (
    "[egress] state mode=" + value.mode + " phase=" + value.phase +
    (value.step ? " step=" + JSON.stringify(value.step) : "") +
    (value.error ? " error=" + JSON.stringify(value.error) : "") +
    (value.exitIp ? " ip=" + value.exitIp : "")
  )
}

export function setEgressSnapshot(next: EgressSnapshot, notify = true): EgressSnapshot {
  const changed =
    snapshot.mode !== next.mode ||
    snapshot.phase !== next.phase ||
    snapshot.step !== next.step ||
    snapshot.error !== next.error ||
    snapshot.exitIp !== next.exitIp ||
    snapshot.lastRequest?.host !== next.lastRequest?.host ||
    snapshot.lastRequest?.at !== next.lastRequest?.at ||
    snapshot.lastRotation?.at !== next.lastRotation?.at ||
    snapshot.history?.length !== next.history?.length ||
    snapshot.history?.[0]?.at !== next.history?.[0]?.at ||
    snapshot.requestLog?.length !== next.requestLog?.length ||
    snapshot.requestLog?.[0]?.at !== next.requestLog?.[0]?.at ||
    snapshot.rotatedAt !== next.rotatedAt ||
    snapshot.verifiedAt !== next.verifiedAt ||
    snapshot.cooldownUntil !== next.cooldownUntil ||
    snapshot.cooldownMode !== next.cooldownMode ||
    snapshot.identityGeneration !== next.identityGeneration
  snapshot = next
  if (changed) writeDiag(stateLine(next))
  if (notify) {
    for (const listener of listeners) {
      try {
        listener(snapshot)
      } catch {
        /* observers must never break routing */
      }
    }
  }
  return snapshot
}

export function updateEgressSnapshot(
  patch: Partial<EgressSnapshot> | ((current: EgressSnapshot) => EgressSnapshot),
  notify = true,
): EgressSnapshot {
  if (typeof patch === "function") return setEgressSnapshot(patch(snapshot), notify)
  return setEgressSnapshot({ ...snapshot, ...patch }, notify)
}

export function subscribeEgress(listener: (value: EgressSnapshot) => void): () => void {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

export function resetEgressSnapshot(): EgressSnapshot {
  return setEgressSnapshot({ mode: "direct", phase: "off" })
}

// Route diagnostics (never include credentials). LARPCODE_DIAG gates the
// per-request route line so normal installs do not grow the log on every call.
export function logEgressDecision(host: string, decision: RouteDecision, endpoint?: string): void {
  if (process.env.LARPCODE_DIAG !== "1") return
  writeDiag("[egress] host=" + host + " route=" + decision.route + " reason=" + decision.reason + (endpoint ? " proxy=" + endpoint : ""))
}

function redactEndpoint(value: string | undefined): string | undefined {
  if (!value) return undefined
  try {
    const url = new URL(value)
    return url.host
  } catch {
    return undefined
  }
}

// Called by the provider request path only after response headers arrive
// through a verified tunnel. This is what upgrades ready -> active. The
// optional detail appends to the bounded per-request log and per-IP usage.
export function markEgressRequest(
  route: RouteMode,
  host: string,
  reason: RouteReason = "selected",
  detail: RequestLogDetail = {},
): EgressSnapshot {
  if (route === "direct") return snapshot
  if ((route === "psiphon" || route === "lantern") && snapshot.mode !== "hybrid") return snapshot
  if (snapshot.mode !== route && snapshot.mode !== "hybrid") return snapshot
  if (snapshot.phase !== "ready" && snapshot.phase !== "active") return snapshot
  if (route === "warp" || route === "tor" || route === "psiphon" || route === "lantern") {
    recordTunnelOutcome(route, host, {
      ...(detail.status !== undefined ? { status: detail.status } : {}),
      ...(detail.durationMs !== undefined ? { durationMs: detail.durationMs } : {}),
    })
  }
  const now = Date.now()
  // Hybrid routes each request through one of its tunnels; attribute usage and
  // the latest exit to the tunnel that actually served the request, not always
  // the primary tunnel.
  const hybridExit =
    route === "warp"
      ? snapshot.warp?.exitIp
      : route === "tor"
        ? snapshot.tor?.exitIp
        : route === "psiphon"
          ? snapshot.psiphon?.exitIp
          : route === "lantern"
            ? snapshot.lantern?.exitIp
            : undefined
  const routeExitIp =
    snapshot.mode === "hybrid" && (route === "warp" || route === "tor" || route === "psiphon" || route === "lantern")
      ? (hybridExit ?? snapshot.exitIp)
      : snapshot.exitIp
  const entry: RequestLogEntry = {
    at: now,
    host,
    route,
    reason,
    ...(detail.status !== undefined ? { status: detail.status } : {}),
    ...(detail.durationMs !== undefined ? { durationMs: detail.durationMs } : {}),
    ...(detail.providerID !== undefined ? { providerID: detail.providerID } : {}),
    ...(detail.modelID !== undefined ? { modelID: detail.modelID } : {}),
    ...(routeExitIp ? { ip: routeExitIp } : {}),
  }
  const ipUsage = routeExitIp ? updateUsage(snapshot.ipUsage, routeExitIp, detail, now) : snapshot.ipUsage
  return setEgressSnapshot({
    ...snapshot,
    ...(routeExitIp ? { exitIp: routeExitIp } : {}),
    phase: "active",
    activeAt: snapshot.activeAt ?? now,
    lastRequest: {
      host,
      route,
      reason,
      at: now,
      ...(detail.status !== undefined ? { status: detail.status } : {}),
      ...(detail.durationMs !== undefined ? { durationMs: detail.durationMs } : {}),
      ...(detail.providerID !== undefined ? { providerID: detail.providerID } : {}),
      ...(detail.modelID !== undefined ? { modelID: detail.modelID } : {}),
    },
    requestLog: [entry, ...(snapshot.requestLog ?? [])].slice(0, 50),
    ...(ipUsage ? { ipUsage } : {}),
  })
}

function applyUsageOutcome(entry: IpUsageEntry, detail: Pick<RequestLogDetail, "outcome" | "recoveryMs">, now: number): void {
  if (detail.outcome === "success") {
    const priorLimit = entry.lastLimitAt
    const priorSuccess = entry.lastSuccessAt
    entry.successes = (entry.successes ?? 0) + 1
    entry.lastSuccessAt = now
    if (priorLimit !== undefined && (priorSuccess === undefined || priorLimit >= priorSuccess)) {
      entry.recoveredAt = now
      const recovered = detail.recoveryMs ?? now - priorLimit
      if (Number.isFinite(recovered) && recovered >= 0) entry.recoveryMs = Math.floor(recovered)
    }
  } else if (detail.outcome === "limit") {
    entry.limits = (entry.limits ?? 0) + 1
    entry.lastLimitAt = now
  }
}

function updateUsage(
  current: readonly IpUsageEntry[] | undefined,
  ip: string,
  detail: Pick<RequestLogDetail, "tokens" | "outcome" | "recoveryMs">,
  now: number,
): IpUsageEntry[] {
  const list = [...(current ?? [])]
  const existing = list.find((item) => item.ip === ip)
  if (existing) {
    existing.requests += 1
    if (detail.tokens) existing.tokens += Math.max(0, Math.floor(detail.tokens))
    existing.lastAt = now
    applyUsageOutcome(existing, detail, now)
  } else {
    const entry: IpUsageEntry = {
      ip,
      requests: 1,
      tokens: detail.tokens ? Math.max(0, Math.floor(detail.tokens)) : 0,
      firstAt: now,
      lastAt: now,
    }
    applyUsageOutcome(entry, detail, now)
    list.unshift(entry)
  }
  return list.slice(0, 50)
}

/** Update only outcome counters (success/limit/recovery) for an exit in the live snapshot. */
export function markIpOutcome(
  ip: string | undefined | null,
  outcome: "success" | "limit",
  recoveryMs?: number,
  now = Date.now(),
): EgressSnapshot {
  const target = canonicalEgressIdentity(ip) || (typeof ip === "string" ? ip.trim() : "")
  if (!target) return snapshot
  const list = [...(snapshot.ipUsage ?? [])]
  let entry = list.find((item) => (canonicalEgressIdentity(item.ip) || item.ip) === target)
  if (entry) {
    entry = { ...entry }
    applyUsageOutcome(entry, { outcome, ...(recoveryMs !== undefined ? { recoveryMs } : {}) }, now)
    entry.lastAt = Math.max(entry.lastAt, now)
    const index = list.findIndex((item) => (canonicalEgressIdentity(item.ip) || item.ip) === target)
    list[index] = entry
  } else {
    entry = { ip: target, requests: 0, tokens: 0, firstAt: now, lastAt: now }
    applyUsageOutcome(entry, { outcome, ...(recoveryMs !== undefined ? { recoveryMs } : {}) }, now)
    list.unshift(entry)
  }
  return updateEgressSnapshot({ ...snapshot, ipUsage: list.slice(0, 50) }, false)
}

/** Append one rotation record to `lastRotation` and the bounded history ring. */
export function recordRotationHistory(entry: RotationHistoryEntry): EgressSnapshot {
  return updateEgressSnapshot((current) => ({
    ...current,
    lastRotation: {
      status: entry.status,
      ipBefore: entry.ipBefore,
      ipAfter: entry.ipAfter,
      at: entry.at,
    },
    history: [entry, ...(current.history ?? [])].slice(0, 50),
  }))
}

/** Mark an exit IP burned in the in-memory usage view. */
export function markIpBurned(ip: string | undefined | null, now = Date.now()): EgressSnapshot {
  const target = canonicalEgressIdentity(ip) || (typeof ip === "string" ? ip.trim() : "")
  if (!target) return snapshot
  const usage = (snapshot.ipUsage ?? []).map((item) =>
    (canonicalEgressIdentity(item.ip) || item.ip) === target ? { ...item, burnedAt: item.burnedAt ?? now } : item,
  )
  return updateEgressSnapshot({ ...snapshot, ipUsage: usage }, false)
}

// The client-only descriptor includes the per-install proxy credentials so
// desktop main / CLI commands can use the server's single tunnel. Never expose
// this through the public UI projection or logs.
export type EgressClientDescriptor = {
  readonly mode: EgressMode
  readonly phase: EgressPhase
  readonly ready: boolean
  readonly exitIp?: string
  readonly step?: string
  readonly error?: string
  readonly warp?: { readonly httpUrl: string; readonly socksUrl?: string; readonly healthPort?: number }
  readonly tor?: {
    readonly socksUrl: string
    readonly httpUrl: string
    readonly httpPort?: number
    readonly controlPort?: number
  }
  readonly psiphon?: { readonly httpUrl: string }
  readonly lantern?: { readonly httpUrl: string; readonly socksUrl?: string }
  readonly proxy?: { readonly httpUrl: string }
  readonly lastRequest?: LastRequest
}

export function clientDescriptor(value: EgressSnapshot = snapshot): EgressClientDescriptor {
  const ready = (value.phase === "ready" || value.phase === "active") && value.mode !== "direct"
  // `proxy` is a user-configured exit (HTTP/SOCKS); its loopback bridge URL is
  // still only handed to authenticated loopback clients like WARP/Tor.
  return {
    mode: value.mode,
    phase: value.phase,
    ready,
    exitIp: value.exitIp,
    step: value.step,
    error: value.error,
    lastRequest: value.lastRequest,
    warp:
      value.warp && (value.mode === "warp" || value.mode === "hybrid")
        ? {
            httpUrl: value.warp.httpUrl,
            ...(value.warp.socksUrl ? { socksUrl: value.warp.socksUrl } : {}),
            healthPort: value.warp.healthPort,
          }
        : undefined,
    tor:
      value.tor && (value.mode === "tor" || value.mode === "hybrid")
        ? {
            socksUrl: value.tor.socksUrl,
            httpUrl: value.tor.httpUrl,
            httpPort: value.tor.httpPort,
            controlPort: value.tor.controlPort,
          }
        : undefined,
    psiphon:
      value.psiphon && value.mode === "hybrid" ? { httpUrl: value.psiphon.httpUrl } : undefined,
    lantern:
      value.lantern && value.mode === "hybrid"
        ? { httpUrl: value.lantern.httpUrl, ...(value.lantern.socksUrl ? { socksUrl: value.lantern.socksUrl } : {}) }
        : undefined,
    proxy: value.proxy && value.mode === "proxy" ? { httpUrl: value.proxy.httpUrl } : undefined,
  }
}

/** Safe endpoint label for logs: host:port with credentials stripped. */
export function safeEndpoint(value: string | undefined): string | undefined {
  return redactEndpoint(value)
}

export function setRawFetch(fetcher: typeof fetch | undefined): void {
  rawFetchImpl = fetcher
}

export function rawFetch(): typeof fetch {
  return rawFetchImpl ?? fetch
}

export function larpcodeGlobalDataDir(): string {
  return roots("opencode").data
}

export function larpcodeDataDir(): string {
  return join(larpcodeGlobalDataDir(), "larpcode")
}

export function diagLogPath(): string {
  return join(larpcodeGlobalDataDir(), "log", "larpcode-diag.log")
}

export function diag(line: string): void {
  if (process.env.LARPCODE_DIAG !== "1") return
  writeDiag(line)
}

export function writeDiag(line: string): void {
  try {
    const file = diagLogPath()
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { encoding: "utf8" })
  } catch {
    /* diagnostics must never break the request */
  }
}

const MAX_TAIL_BYTES = 256 * 1024

export type DiagLogTail = {
  readonly path: string
  readonly lines: string[]
  readonly bytes: number
  readonly dropped: boolean
}

/** Last `limit` diagnostic log lines, read from the tail without loading the whole file. */
export function readDiagTail(limit = 200): DiagLogTail {
  const file = diagLogPath()
  const maxLines = Math.max(1, Math.min(2000, Math.floor(limit)))
  let fd: number | undefined
  try {
    fd = openSync(file, "r")
    const size = fstatSync(fd).size
    const start = Math.max(0, size - MAX_TAIL_BYTES)
    const buffer = Buffer.alloc(size - start)
    let offset = 0
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, start + offset)
      if (read <= 0) break
      offset += read
    }
    const text = buffer.subarray(0, offset).toString("utf8")
    let lines = text.split(/\r?\n/).filter((line) => line.length > 0)
    // A window that starts mid-line leaves a partial first entry; drop it.
    if (start > 0 && lines.length > 0) lines = lines.slice(1)
    const dropped = lines.length > maxLines || start > 0
    return {
      path: file,
      lines: lines.slice(-maxLines).map(redactDiagnosticText),
      bytes: size,
      dropped,
    }
  } catch {
    return { path: file, lines: [], bytes: 0, dropped: false }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        /* diagnostics must never break the request */
      }
    }
  }
}

const REDACTIONS: ReadonlyArray<
  readonly [RegExp, string | ((match: string, ...groups: string[]) => string)]
> = [
  [/(scheme:\/\/|\/\/)[^/\s@]+@/gi, "$1[redacted]@"],
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]"],
  [/\b(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|token)\b(["']?)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi, "$1$2$3[redacted]"],
  [/\b(https?:\/\/[^/\s?#]+[^?#\s]*)\?([^\s#]*)\b/gi, (_match, base, query) => {
    const scrubbed = query
      .split("&")
      .map((part) =>
        /^(?:token|key|api[_-]?key|secret|password|passwd|auth|signature|sig)=/i.test(part) ? `${part.split("=")[0]}=[redacted]` : part,
      )
      .join("&")
    return `${base}?${scrubbed}`
  }],
]

/** Scrub credentials and home paths from diagnostic text before it leaves the machine. */
export function redactDiagnosticText(input: string): string {
  let text = input
  for (const [pattern, replacement] of REDACTIONS) {
    text = text.replace(pattern, replacement as never)
  }
  const home = homedir()
  if (home && home.length > 1) {
    text = text.split(home).join("~").split(home.replace(/\\/g, "/")).join("~")
  }
  return text
}

export type DebugReportInput = {
  readonly app?: Record<string, unknown>
  readonly settings?: Record<string, unknown>
  readonly dependencies?: unknown
  readonly snapshot?: unknown
  readonly rotations?: unknown
  readonly burned?: unknown
  readonly requestLog?: unknown
  readonly ipUsage?: unknown
  readonly logTail?: readonly string[]
  readonly extra?: Record<string, unknown>
}

/** Redacted text report the user can paste into a support thread. */
export function buildEgressDebugReport(input: DebugReportInput = {}): string {
  const tail = input.logTail ?? readDiagTail(200).lines
  const reportId = randomUUID()
  const sections: Array<[string, unknown]> = [
    ["app", input.app ?? { version: process.env.LARPCODE_VERSION ?? "unknown", platform: process.platform, arch: process.arch, node: process.version }],
    ["settings", input.settings ?? {}],
    ["dependencies", input.dependencies ?? []],
    ["egress", input.snapshot ?? getEgressSnapshot()],
    ["rotations", input.rotations ?? []],
    ["burned", input.burned ?? []],
    ["requestLog", input.requestLog ?? []],
    ["ipUsage", input.ipUsage ?? []],
    ["extra", input.extra ?? {}],
  ]
  const lines = [
    `LarpCode debug report ${reportId}`,
    `generated ${new Date().toISOString()}`,
    `diagLog ${diagLogPath()}`,
    "",
  ]
  for (const [name, value] of sections) {
    lines.push(`## ${name}`)
    let rendered: string
    try {
      rendered = JSON.stringify(value, null, 2) ?? String(value)
    } catch {
      rendered = String(value)
    }
    lines.push(rendered)
    lines.push("")
  }
  lines.push(`## logTail (${tail.length} lines)`)
  lines.push(...tail)
  lines.push("")
  return redactDiagnosticText(lines.join("\n")).slice(0, 512 * 1024)
}

function parseProxyUrl(value: string | undefined): { host: string; port?: number } | undefined {
  if (!value) return undefined
  try {
    const url = new URL(value)
    return { host: url.hostname, port: url.port ? Number(url.port) : undefined }
  } catch {
    return undefined
  }
}

export function publicEgressState(value: EgressSnapshot = snapshot): PublicEgressState {
  const warp = parseProxyUrl(value.warp?.httpUrl) ?? parseProxyUrl(value.warp?.socksUrl)
  const torHttp = parseProxyUrl(value.tor?.httpUrl)
  const torSocks = parseProxyUrl(value.tor?.socksUrl)
  const proxy = parseProxyUrl(value.proxy?.httpUrl)
  const psiphon = parseProxyUrl(value.psiphon?.httpUrl)
  const lanternHttp = parseProxyUrl(value.lantern?.httpUrl)
  const lanternSocks = parseProxyUrl(value.lantern?.socksUrl)
  return {
    mode: value.mode,
    phase: value.phase,
    step: value.step,
    error: value.error,
    retryable: value.retryable,
    exitIp: value.exitIp,
    verifiedAt: value.verifiedAt,
    activeAt: value.activeAt,
    rotatedAt: value.rotatedAt,
    lastRotation: value.lastRotation,
    lastRequest: value.lastRequest,
    history: value.history,
    requestLog: value.requestLog,
    ipUsage: value.ipUsage,
    installing: value.installing,
    ...(value.cooldownUntil !== undefined ? { cooldownUntil: value.cooldownUntil } : {}),
    ...(value.cooldownMode !== undefined ? { cooldownMode: value.cooldownMode } : {}),
    ...(value.identityGeneration !== undefined ? { identityGeneration: value.identityGeneration } : {}),
    warp: value.warp
      ? {
          host: warp?.host ?? "127.0.0.1",
          httpPort: parseProxyUrl(value.warp.httpUrl)?.port,
          socksPort: parseProxyUrl(value.warp.socksUrl)?.port,
          ready: value.phase === "ready" || value.phase === "active",
        }
      : undefined,
    tor: value.tor
      ? {
          host: torHttp?.host ?? torSocks?.host ?? "127.0.0.1",
          socksPort: torSocks?.port,
          httpPort: torHttp?.port,
          controlPort: value.tor.controlPort,
          ready: value.phase === "ready" || value.phase === "active",
        }
      : undefined,
    psiphon: value.psiphon
      ? {
          host: psiphon?.host ?? "127.0.0.1",
          port: psiphon?.port,
          ready: value.phase === "ready" || value.phase === "active",
        }
      : undefined,
    lantern: value.lantern
      ? {
          host: lanternHttp?.host ?? lanternSocks?.host ?? "127.0.0.1",
          port: lanternHttp?.port,
          socksPort: lanternSocks?.port,
          ready: value.phase === "ready" || value.phase === "active",
        }
      : undefined,
    proxy: value.proxy
      ? {
          host: proxy?.host ?? "127.0.0.1",
          port: proxy?.port,
          ready: value.phase === "ready" || value.phase === "active",
        }
      : undefined,
  }
}

export function commandLineForPid(pid: number): string | undefined {
  try {
    if (process.platform === "linux") {
      const raw = require("node:fs").readFileSync(`/proc/${pid}/cmdline`, "utf8") as string
      return raw.replace(/\0/g, " ").trim()
    }
    const { execFileSync } = require("node:child_process") as typeof import("node:child_process")
    if (process.platform === "win32") {
      const out = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
        ],
        { encoding: "utf8", timeout: 15_000, windowsHide: true },
      )
      return String(out).trim()
    }
    const out = execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 15_000 })
    return String(out).trim()
  } catch {
    return undefined
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export function killPid(pid: number, signal: NodeJS.Signals = "SIGTERM"): boolean {
  if (!isPidAlive(pid)) return false
  try {
    process.kill(pid, signal)
    return true
  } catch {
    return false
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export type TunnelKind = "warp" | "psiphon" | "lantern" | "tor"
export type HybridAvailability = { readonly warp?: boolean; readonly psiphon?: boolean; readonly lantern?: boolean; readonly tor?: boolean }

type TunnelMetrics = {
  ewmaLatencyMs?: number
  blockedUntil: number
  failures: number
}

const HYBRID_BLOCK_MS = 60_000
/** How long a hybrid tunnel that could not produce a fresh address stays disfavored for opencode.ai. */
export const HYBRID_SPENT_MS = 15 * 60_000
const HYBRID_FAILURE_COOLDOWN_MS = 30_000
const HYBRID_DEFAULT_LATENCY: Record<TunnelKind, number> = { warp: 200, psiphon: 350, lantern: 450, tor: 800 }
const HYBRID_TUNNEL_ORDER: readonly TunnelKind[] = ["warp", "psiphon", "lantern", "tor"]
const HYBRID_SWITCH_HYSTERESIS_MS = 100
const tunnelMetrics = new Map<string, TunnelMetrics>()

function metricKey(tunnel: TunnelKind, host: string): string {
  return `${tunnel}:${host.toLowerCase()}`
}

export function resetHybridMetrics(): void {
  tunnelMetrics.clear()
}

export function recordTunnelOutcome(
  tunnel: TunnelKind,
  host: string,
  outcome: { readonly status?: number; readonly durationMs?: number; readonly error?: boolean },
  now: number = Date.now(),
): void {
  const key = metricKey(tunnel, host)
  const entry = tunnelMetrics.get(key) ?? { blockedUntil: 0, failures: 0 }
  if (outcome.status === 403 || outcome.status === 429) {
    entry.failures += 1
    entry.blockedUntil = Math.max(entry.blockedUntil, now + HYBRID_BLOCK_MS * Math.min(entry.failures, 3))
  } else if (outcome.error === true || (outcome.status !== undefined && outcome.status >= 500)) {
    entry.failures += 1
    if (entry.failures >= 2) {
      entry.blockedUntil = Math.max(entry.blockedUntil, now + HYBRID_FAILURE_COOLDOWN_MS)
    }
  } else if (outcome.status !== undefined && outcome.status < 400) {
    entry.failures = 0
    entry.blockedUntil = 0
  }
  if (outcome.durationMs !== undefined && Number.isFinite(outcome.durationMs) && outcome.durationMs >= 0) {
    entry.ewmaLatencyMs =
      entry.ewmaLatencyMs === undefined ? outcome.durationMs : entry.ewmaLatencyMs * 0.7 + outcome.durationMs * 0.3
  }
  tunnelMetrics.set(key, entry)
}

/** Block one hybrid tunnel for a host for a bounded cooldown (e.g. a gateway limit). */
export function blockHybridTunnel(
  tunnel: TunnelKind,
  host: string,
  durationMs: number,
  now: number = Date.now(),
): void {
  const key = metricKey(tunnel, host)
  const entry = tunnelMetrics.get(key) ?? { blockedUntil: 0, failures: 0 }
  const duration = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0
  entry.blockedUntil = Math.max(entry.blockedUntil, now + duration)
  tunnelMetrics.set(key, entry)
}

/** Clear a previously set hybrid tunnel block for one host. */
export function clearHybridTunnelBlock(tunnel: TunnelKind, host: string): void {
  const key = metricKey(tunnel, host)
  const entry = tunnelMetrics.get(key)
  if (!entry) return
  entry.blockedUntil = 0
  entry.failures = 0
  tunnelMetrics.set(key, entry)
}

/**
 * Fail over away from a spent hybrid tunnel: block it for a bounded cooldown
 * and choose the next available tunnel that is not already cooling down. Only
 * when every other available tunnel is cooling down does it lift the earliest
 * cooldown so the routes cycle instead of ping-ponging between two of them.
 * Returns the tunnel that should serve next.
 */
export function failoverHybridTunnel(
  spent: TunnelKind,
  host: string,
  durationMs: number,
  now: number = Date.now(),
  available?: HybridAvailability,
): TunnelKind {
  blockHybridTunnel(spent, host, durationMs, now)
  if (!available) {
    const other: TunnelKind = spent === "warp" ? "tor" : "warp"
    clearHybridTunnelBlock(other, host)
    return other
  }
  const ready = HYBRID_TUNNEL_ORDER.filter((tunnel) => tunnel !== spent && available[tunnel])
  const unblocked = ready.find((tunnel) => !hybridTunnelBlocked(tunnel, host, now))
  if (unblocked) return unblocked
  if (ready.length > 0) {
    const next = [...ready].sort((a, b) => {
      const aUntil = tunnelMetrics.get(metricKey(a, host))?.blockedUntil ?? 0
      const bUntil = tunnelMetrics.get(metricKey(b, host))?.blockedUntil ?? 0
      return aUntil - bUntil || HYBRID_TUNNEL_ORDER.indexOf(a) - HYBRID_TUNNEL_ORDER.indexOf(b)
    })[0]!
    clearHybridTunnelBlock(next, host)
    return next
  }
  const fallback: TunnelKind = spent === "warp" ? "tor" : "warp"
  clearHybridTunnelBlock(fallback, host)
  return fallback
}

/** Whether a hybrid tunnel is currently blocked for one host. */
export function hybridTunnelBlocked(tunnel: TunnelKind, host: string, now: number = Date.now()): boolean {
  const entry = tunnelMetrics.get(metricKey(tunnel, host))
  return entry !== undefined && entry.blockedUntil > now
}

export function selectHybridTunnel(
  host: string,
  available: HybridAvailability,
  now: number = Date.now(),
): TunnelKind {
  const ready = HYBRID_TUNNEL_ORDER.filter((tunnel) => available[tunnel])
  if (ready.length === 0) return "warp"
  if (ready.length === 1) return ready[0]!

  // Blocked tunnels are avoided while any available tunnel is unblocked.
  let candidates = ready.filter((tunnel) => !hybridTunnelBlocked(tunnel, host, now))
  if (candidates.length === 0) {
    const blocked = ready
      .map((tunnel) => ({ tunnel, until: tunnelMetrics.get(metricKey(tunnel, host))?.blockedUntil ?? 0 }))
      .sort((a, b) => a.until - b.until || HYBRID_TUNNEL_ORDER.indexOf(a.tunnel) - HYBRID_TUNNEL_ORDER.indexOf(b.tunnel))
    candidates = [blocked[0]!.tunnel]
  }
  const latency = (tunnel: TunnelKind): number =>
    tunnelMetrics.get(metricKey(tunnel, host))?.ewmaLatencyMs ?? HYBRID_DEFAULT_LATENCY[tunnel]
  const ranked = [...candidates].sort(
    (a, b) => latency(a) - latency(b) || HYBRID_TUNNEL_ORDER.indexOf(a) - HYBRID_TUNNEL_ORDER.indexOf(b),
  )
  let winner = ranked[0]!
  // Keep WARP sticky unless another tunnel is clearly faster (existing WARP/Tor behavior).
  if (winner !== "warp" && candidates.includes("warp")) {
    if (latency(winner) + HYBRID_SWITCH_HYSTERESIS_MS >= latency("warp")) winner = "warp"
  }
  return winner
}
