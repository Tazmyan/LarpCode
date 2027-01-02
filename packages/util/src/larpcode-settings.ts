import fs from "node:fs"
import path from "node:path"
import { roots } from "#global-roots"
import { resolveWarpProtocol } from "./larpcode-egress-manifest.js"
import { validWarpEndpoint } from "./larpcode-warp-pool.js"

// Persistent LarpCode switches that are not part of OpenCode's config schema.
// Environment variables win when set, so existing launch scripts keep working;
// otherwise the file lets the desktop and TUI change behavior without a
// restart. Missing file means the defaults below.
function file() {
  return path.join(roots("opencode").data, "larpcode-settings.json")
}

export type Egress = "direct" | "warp" | "tor" | "hybrid" | "proxy"
export type WarpProtocol = "wireguard" | "masque"
export type Key = "autoRotate" | "autoReset" | "forceTor" | "egress" | "warpProtocol" | "goFallback"
export type Source = "env" | "file" | "default"

export const DEFAULT_AUTO_JB_CATALOG_URL =
  "https://raw.githubusercontent.com/Tazmyan/LarpCode/main/auto-jb/catalog.json"

export const TOR_BRIDGE_TRANSPORT_IDS = ["obfs4", "snowflake", "meek_lite", "meek", "webtunnel"] as const
export const MAX_TOR_BRIDGES = 64
export const MAX_TOR_BRIDGE_LENGTH = 1024
export const MAX_WARP_ENDPOINTS = 16
export const MAX_CUSTOM_PROXIES = 500
export const MAX_PROXY_LENGTH = 2048

export type Stored = {
  autoRotate?: boolean
  autoReset?: boolean
  autoContinue?: boolean
  autoRotateMaxPerHour?: number
  forceTor?: boolean
  egress?: Egress
  warpProtocol?: WarpProtocol
  resumeAfterRotation?: boolean
  egressIdentity?: boolean
  fingerprintRotation?: boolean
  autoJbCatalogUrl?: string
  autoJbCatalogTtlHours?: number
  torBridges?: string[]
  warpUpstreamProxy?: string
  warpEndpoints?: string[]
  rotateUrl?: string
  customProxies?: string[]
  chainProxiesViaWarp?: boolean
  streamFirstByteTimeoutMs?: number
  streamIdleTimeoutMs?: number
  toolWaitTimeoutMs?: number
  goFallback?: boolean
}

export type Resolved = {
  autoRotate: boolean
  autoReset: boolean
  autoContinue: boolean
  autoRotateMaxPerHour: number
  forceTor: boolean
  egress: Egress
  warpProtocol: WarpProtocol
  resumeAfterRotation: boolean
  egressIdentity: boolean
  fingerprintRotation: boolean
  autoJbCatalogUrl: string
  autoJbCatalogTtlHours: number
  torBridges: string[]
  warpUpstreamProxy: string
  warpEndpoints: string[]
  rotateUrl: string
  customProxies: string[]
  chainProxiesViaWarp: boolean
  streamFirstByteTimeoutMs: number
  streamIdleTimeoutMs: number
  toolWaitTimeoutMs: number
  goFallback: boolean
}

export type Patch = Partial<Resolved>

/**
 * One user-facing switch for automatic limit handling. The settings file keeps
 * `autoReset` (counters/resume recovery) and `autoRotate` (rotation permission
 * and legacy recovery) separately for backwards compatibility, but the UI and
 * CLI present them together: either flag on means automatic recovery is on.
 */
export function autoRecoveryEnabled(settings: Pick<Resolved, "autoReset" | "autoRotate">): boolean {
  return settings.autoReset || settings.autoRotate
}

export const Defaults: Resolved = {
  autoRotate: true,
  autoReset: true,
  autoContinue: true,
  autoRotateMaxPerHour: 30,
  forceTor: false,
  egress: "direct",
  warpProtocol: "masque",
  resumeAfterRotation: true,
  egressIdentity: true,
  fingerprintRotation: true,
  autoJbCatalogUrl: DEFAULT_AUTO_JB_CATALOG_URL,
  autoJbCatalogTtlHours: 6,
  torBridges: [],
  warpUpstreamProxy: "",
  warpEndpoints: [],
  rotateUrl: "",
  customProxies: [],
  chainProxiesViaWarp: true,
  streamFirstByteTimeoutMs: 90_000,
  streamIdleTimeoutMs: 120_000,
  toolWaitTimeoutMs: 600_000,
  goFallback: true,
}

/**
 * Normalize pasted/imported bridge lines: one per line, comments and blanks
 * dropped, optional leading `Bridge ` stripped, transport prefix required.
 * Returns errors instead of silently discarding invalid entries.
 */
export function normalizeTorBridges(input: string | readonly string[]): { bridges: string[]; errors: string[] } {
  const raw = typeof input === "string" ? input.split(/\r?\n|;/) : input.flatMap((line) => line.split(/\r?\n/))
  const bridges: string[] = []
  const errors: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    let line = item.trim()
    if (!line || line.startsWith("#")) continue
    line = line.replace(/^bridge\s+/i, "").trim()
    if (line.length > MAX_TOR_BRIDGE_LENGTH) {
      errors.push(`bridge line exceeds ${MAX_TOR_BRIDGE_LENGTH} characters`)
      continue
    }
    if (/[\u0000-\u001f\u007f]/.test(line)) {
      errors.push("bridge line contains control characters")
      continue
    }
    const parts = line.split(/\s+/)
    const transport = parts[0] ?? ""
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(transport) || parts.length < 2) {
      errors.push(`bridge line must start with a transport and arguments: ${line.slice(0, 48)}`)
      continue
    }
    if (seen.has(line)) continue
    seen.add(line)
    bridges.push(line)
    if (bridges.length > MAX_TOR_BRIDGES) {
      errors.push(`at most ${MAX_TOR_BRIDGES} bridges are supported`)
      break
    }
  }
  return { bridges, errors }
}

/**
 * Normalize custom WARP endpoint entries (host:port). Accepts an array or a
 * comma/newline separated string; invalid entries are reported, not silently
 * dropped. The same list feeds WireGuard endpoints and MASQUE IP endpoints.
 */
export function normalizeWarpEndpoints(input: string | readonly string[]): { endpoints: string[]; errors: string[] } {
  const raw = typeof input === "string" ? input.split(/[\s,]+/) : input.flatMap((item) => item.split(/[\s,]+/))
  const endpoints: string[] = []
  const errors: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const value = item.trim()
    if (!value) continue
    if (!validWarpEndpoint(value)) {
      errors.push(`invalid WARP endpoint (expected host:port, e.g. 162.159.192.1:2408): ${value.slice(0, 64)}`)
      continue
    }
    if (seen.has(value)) continue
    seen.add(value)
    endpoints.push(value)
    if (endpoints.length > MAX_WARP_ENDPOINTS) {
      errors.push(`at most ${MAX_WARP_ENDPOINTS} WARP endpoints are supported`)
      break
    }
  }
  return { endpoints, errors }
}

/** Empty, or an http/https/socks5/socks5h URL with a host. */
export function validWarpUpstreamProxy(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed === "") return true
  try {
    const url = new URL(trimmed)
    return (
      (url.protocol === "http:" || url.protocol === "https:" || url.protocol === "socks5:" || url.protocol === "socks5h:") &&
      url.hostname.length > 0
    )
  } catch {
    return false
  }
}

function storedWarpEndpoints(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const { endpoints } = normalizeWarpEndpoints(value.filter((item): item is string => typeof item === "string"))
  return endpoints.length > 0 ? endpoints : undefined
}

function envWarpEndpoints(): string[] | undefined {
  const value = process.env.LARPCODE_WARP_ENDPOINTS
  if (!value || !value.trim()) return undefined
  const { endpoints } = normalizeWarpEndpoints(value)
  return endpoints.length > 0 ? endpoints : undefined
}

/**
 * Normalize user-supplied proxy entries. Accepts an array or a
 * whitespace/comma/semicolon separated string. Bare `host:port` entries are
 * treated as `http://host:port`; only explicit user configuration is accepted
 * (never an automatic/public proxy pool).
 */
export function normalizeCustomProxies(input: string | readonly string[]): { proxies: string[]; errors: string[] } {
  const raw = typeof input === "string" ? input.split(/[\s,;]+/) : input.flatMap((item) => item.split(/[\s,;]+/))
  const proxies: string[] = []
  const errors: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    let value = item.trim()
    if (!value) continue
    if (value.length > MAX_PROXY_LENGTH) {
      errors.push(`proxy entry exceeds ${MAX_PROXY_LENGTH} characters`)
      continue
    }
    if (/[\u0000-\u001f\u007f]/.test(value)) {
      errors.push("proxy entry contains control characters")
      continue
    }
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `http://${value}`
    let url: URL
    try {
      url = new URL(value)
    } catch {
      errors.push(`invalid proxy URL: ${value.slice(0, 64)}`)
      continue
    }
    const protocol = url.protocol.toLowerCase()
    if (protocol !== "http:" && protocol !== "https:" && protocol !== "socks5:" && protocol !== "socks5h:") {
      errors.push(`unsupported proxy scheme (use http, https, socks5, or socks5h): ${value.slice(0, 64)}`)
      continue
    }
    if (!url.hostname || !url.port) {
      errors.push(`proxy URL must include a host and port: ${value.slice(0, 64)}`)
      continue
    }
    const normalized = url.href
    if (seen.has(normalized)) continue
    seen.add(normalized)
    proxies.push(normalized)
    if (proxies.length > MAX_CUSTOM_PROXIES) {
      errors.push(`at most ${MAX_CUSTOM_PROXIES} custom proxies are supported`)
      break
    }
  }
  return { proxies, errors }
}

/** Empty, or an http(s) URL. Used for the opt-in change-IP webhook. */
export function validRotateUrl(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed === "") return true
  try {
    const url = new URL(trimmed)
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname.length > 0
  } catch {
    return false
  }
}

function storedCustomProxies(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const { proxies } = normalizeCustomProxies(value.filter((item): item is string => typeof item === "string"))
  return proxies.length > 0 ? proxies : undefined
}

function envCustomProxies(): string[] | undefined {
  const value = process.env.LARPCODE_CUSTOM_PROXIES
  if (!value || !value.trim()) return undefined
  const { proxies } = normalizeCustomProxies(value)
  return proxies.length > 0 ? proxies : undefined
}

function storedWarpUpstreamProxy(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return validWarpUpstreamProxy(trimmed) ? trimmed : undefined
}

function envWarpUpstreamProxy(): string | undefined {
  const value = envString("LARPCODE_WARP_UPSTREAM_PROXY")
  if (value === undefined) return undefined
  return validWarpUpstreamProxy(value) ? value : undefined
}

export function filePath() {
  return file()
}

function read(): Stored {
  try {
    const value = JSON.parse(fs.readFileSync(file(), "utf8")) as unknown
    return value && typeof value === "object" ? (value as Stored) : {}
  } catch {
    return {}
  }
}

function write(state: Stored) {
  const target = file()
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const temp = `${target}.${process.pid}.tmp`
  fs.writeFileSync(temp, JSON.stringify(state, null, 2), "utf8")
  fs.renameSync(temp, target)
}

function envBool(name: string): boolean | undefined {
  const value = process.env[name]?.trim().toLowerCase()
  if (!value) return undefined
  if (["1", "true", "yes", "on"].includes(value)) return true
  if (["0", "false", "no", "off"].includes(value)) return false
  return undefined
}

function envNumber(name: string): number | undefined {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : undefined
}

function isEgress(value: unknown): value is Egress {
  return value === "direct" || value === "warp" || value === "tor" || value === "hybrid" || value === "proxy"
}

function envEgress(name: string): Egress | undefined {
  const value = process.env[name]?.trim().toLowerCase()
  return isEgress(value) ? value : undefined
}

function isWarpProtocol(value: unknown): value is WarpProtocol {
  return value === "wireguard" || value === "masque"
}

function envWarpProtocol(name: string): WarpProtocol | undefined {
  const value = process.env[name]?.trim().toLowerCase()
  return isWarpProtocol(value) ? value : undefined
}

function storedWarpProtocol(value: unknown): WarpProtocol | undefined {
  return isWarpProtocol(value) ? value : undefined
}

function storedBool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined
}

function storedNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : undefined
}

function storedEgress(value: unknown): Egress | undefined {
  return isEgress(value) ? value : undefined
}

function storedString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function envString(name: string): string | undefined {
  const value = process.env[name]
  return value === undefined ? undefined : value.trim()
}

function storedTorBridges(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const { bridges } = normalizeTorBridges(value.filter((item): item is string => typeof item === "string"))
  return bridges.length > 0 ? bridges : undefined
}

function envTorBridges(): string[] | undefined {
  const inline = process.env.LARPCODE_TOR_BRIDGES
  const file = process.env.LARPCODE_TOR_BRIDGES_FILE
  let text = inline
  if (file) {
    try {
      text = (text ?? "") + "\n" + fs.readFileSync(file, "utf8")
    } catch {
      /* missing bridge file falls back to inline entries */
    }
  }
  if (!text || !text.trim()) return undefined
  const { bridges } = normalizeTorBridges(text)
  return bridges.length > 0 ? bridges : undefined
}

function validCatalogUrl(value: string): boolean {
  if (value === "") return true
  try {
    const url = new URL(value)
    return url.protocol === "https:" || url.protocol === "http:"
  } catch {
    return false
  }
}

export function resolved(): Resolved {
  const state = read()
  // `egress` is the public choice. `forceTor` stays as a compatibility alias
  // because the bootstrap and Tor dispatcher installed before this setting
  // existed, and older larpcode-settings.json files only carry forceTor.
  const forced = envBool("LARPCODE_FORCE_TOR")
  const egress =
    envEgress("LARPCODE_EGRESS") ??
    (forced === true ? "tor" : forced === false ? "warp" : undefined) ??
    storedEgress(state.egress) ??
    (storedBool(state.forceTor) === true ? "tor" : storedBool(state.forceTor) === false ? "warp" : Defaults.egress)
  const envCatalogUrl = envString("LARPCODE_AUTO_JB_CATALOG_URL")
  const storedCatalogUrl = storedString(state.autoJbCatalogUrl)
  const catalogUrl =
    envCatalogUrl !== undefined && validCatalogUrl(envCatalogUrl)
      ? envCatalogUrl
      : storedCatalogUrl !== undefined && validCatalogUrl(storedCatalogUrl)
        ? storedCatalogUrl
        : Defaults.autoJbCatalogUrl
  // One user-facing recovery switch. `resumeAfterRotation` is the legacy name
  // and env spelling; it resolves to the same value so older settings/backups
  // and callers keep working.
  const autoContinue =
    envBool("LARPCODE_AUTO_CONTINUE") ??
    envBool("LARPCODE_RESUME_AFTER_ROTATION") ??
    storedBool(state.autoContinue) ??
    storedBool(state.resumeAfterRotation) ??
    Defaults.autoContinue
  return {
    autoRotate: envBool("LARPCODE_AUTO_ROTATE") ?? storedBool(state.autoRotate) ?? Defaults.autoRotate,
    autoReset: envBool("LARPCODE_AUTO_RESET") ?? storedBool(state.autoReset) ?? Defaults.autoReset,
    autoContinue,
    autoRotateMaxPerHour:
      envNumber("LARPCODE_AUTO_ROTATE_MAX_PER_HOUR") ??
      storedNumber(state.autoRotateMaxPerHour) ??
      Defaults.autoRotateMaxPerHour,
    forceTor: egress === "tor",
    egress,
    warpProtocol: resolveWarpProtocol(
      envWarpProtocol("LARPCODE_WARP_PROTOCOL") ?? storedWarpProtocol(state.warpProtocol) ?? Defaults.warpProtocol,
    ),
    resumeAfterRotation: autoContinue,
    egressIdentity:
      envBool("LARPCODE_EGRESS_IDENTITY") ?? storedBool(state.egressIdentity) ?? Defaults.egressIdentity,
    fingerprintRotation:
      envBool("LARPCODE_FINGERPRINT_ROTATION") ?? storedBool(state.fingerprintRotation) ?? Defaults.fingerprintRotation,
    autoJbCatalogUrl: catalogUrl,
    autoJbCatalogTtlHours:
      envNumber("LARPCODE_AUTO_JB_CATALOG_TTL_HOURS") ??
      storedNumber(state.autoJbCatalogTtlHours) ??
      Defaults.autoJbCatalogTtlHours,
    torBridges: envTorBridges() ?? storedTorBridges(state.torBridges) ?? Defaults.torBridges,
    warpUpstreamProxy:
      envWarpUpstreamProxy() ?? storedWarpUpstreamProxy(state.warpUpstreamProxy) ?? Defaults.warpUpstreamProxy,
    warpEndpoints: envWarpEndpoints() ?? storedWarpEndpoints(state.warpEndpoints) ?? Defaults.warpEndpoints,
    rotateUrl:
      envString("LARPCODE_ROTATE_URL") !== undefined && validRotateUrl(envString("LARPCODE_ROTATE_URL") ?? "")
        ? (envString("LARPCODE_ROTATE_URL") ?? "")
        : storedString(state.rotateUrl) !== undefined && validRotateUrl(storedString(state.rotateUrl) ?? "")
          ? (storedString(state.rotateUrl) ?? "").trim()
          : Defaults.rotateUrl,
    customProxies: envCustomProxies() ?? storedCustomProxies(state.customProxies) ?? Defaults.customProxies,
    chainProxiesViaWarp:
      envBool("LARPCODE_CHAIN_PROXIES_VIA_WARP") ??
      storedBool(state.chainProxiesViaWarp) ??
      Defaults.chainProxiesViaWarp,
    streamFirstByteTimeoutMs:
      envNumber("LARPCODE_STREAM_FIRST_BYTE_TIMEOUT_MS") ??
      storedNumber(state.streamFirstByteTimeoutMs) ??
      Defaults.streamFirstByteTimeoutMs,
    streamIdleTimeoutMs:
      envNumber("LARPCODE_STREAM_IDLE_TIMEOUT_MS") ??
      storedNumber(state.streamIdleTimeoutMs) ??
      Defaults.streamIdleTimeoutMs,
    toolWaitTimeoutMs:
      envNumber("LARPCODE_TOOL_WAIT_TIMEOUT_MS") ??
      storedNumber(state.toolWaitTimeoutMs) ??
      Defaults.toolWaitTimeoutMs,
    goFallback: envBool("LARPCODE_GO_FALLBACK") ?? storedBool(state.goFallback) ?? Defaults.goFallback,
  }
}

export function sources(): Record<Key, Source> {
  const state = read()
  const source = (env: string, value: unknown): Source =>
    envBool(env) !== undefined ? "env" : storedBool(value) !== undefined ? "file" : "default"
  const egressSource: Source =
    envEgress("LARPCODE_EGRESS") !== undefined || envBool("LARPCODE_FORCE_TOR") !== undefined
      ? "env"
      : storedEgress(state.egress) !== undefined || storedBool(state.forceTor) !== undefined
        ? "file"
        : "default"
  const warpProtocolSource: Source =
    envWarpProtocol("LARPCODE_WARP_PROTOCOL") !== undefined
      ? "env"
      : storedWarpProtocol(state.warpProtocol) !== undefined
        ? "file"
        : "default"
  return {
    autoRotate: source("LARPCODE_AUTO_ROTATE", state.autoRotate),
    autoReset: source("LARPCODE_AUTO_RESET", state.autoReset),
    forceTor: egressSource,
    egress: egressSource,
    warpProtocol: warpProtocolSource,
    goFallback: source("LARPCODE_GO_FALLBACK", state.goFallback),
  }
}

export function set(patch: Patch): Resolved {
  const current = read()
  // Copy only recognized fields so stale or removed keys disappear from the
  // file on the next write.
  const next: Stored = {
    autoRotate: storedBool(current.autoRotate),
    autoReset: storedBool(current.autoReset),
    autoContinue: storedBool(current.autoContinue) ?? storedBool(current.resumeAfterRotation),
    autoRotateMaxPerHour: storedNumber(current.autoRotateMaxPerHour),
    forceTor: storedBool(current.forceTor),
    egress: storedEgress(current.egress),
    warpProtocol: storedWarpProtocol(current.warpProtocol),
    egressIdentity: storedBool(current.egressIdentity),
    fingerprintRotation: storedBool(current.fingerprintRotation),
    autoJbCatalogUrl: storedString(current.autoJbCatalogUrl),
    autoJbCatalogTtlHours: storedNumber(current.autoJbCatalogTtlHours),
    torBridges: storedTorBridges(current.torBridges),
    warpUpstreamProxy: storedString(current.warpUpstreamProxy),
    warpEndpoints: storedWarpEndpoints(current.warpEndpoints),
    rotateUrl: storedString(current.rotateUrl),
    customProxies: storedCustomProxies(current.customProxies),
    chainProxiesViaWarp: storedBool(current.chainProxiesViaWarp),
    streamFirstByteTimeoutMs: storedNumber(current.streamFirstByteTimeoutMs),
    streamIdleTimeoutMs: storedNumber(current.streamIdleTimeoutMs),
    toolWaitTimeoutMs: storedNumber(current.toolWaitTimeoutMs),
    goFallback: storedBool(current.goFallback),
  }
  if (patch.autoRotate !== undefined) next.autoRotate = Boolean(patch.autoRotate)
  if (patch.autoReset !== undefined) next.autoReset = Boolean(patch.autoReset)
  if (patch.autoContinue !== undefined) next.autoContinue = Boolean(patch.autoContinue)
  else if (patch.resumeAfterRotation !== undefined) next.autoContinue = Boolean(patch.resumeAfterRotation)
  if (patch.torBridges !== undefined) {
    if (!Array.isArray(patch.torBridges)) throw new Error("torBridges must be an array of bridge lines")
    const normalized = normalizeTorBridges(patch.torBridges)
    if (normalized.errors.length > 0) throw new Error(`invalid torBridges: ${normalized.errors[0]}`)
    next.torBridges = normalized.bridges
  }
  if (patch.egressIdentity !== undefined) next.egressIdentity = Boolean(patch.egressIdentity)
  if (patch.fingerprintRotation !== undefined) next.fingerprintRotation = Boolean(patch.fingerprintRotation)
  if (patch.autoJbCatalogUrl !== undefined) {
    const value = String(patch.autoJbCatalogUrl).trim()
    if (!validCatalogUrl(value)) throw new Error("autoJbCatalogUrl must be an http(s) URL or empty")
    next.autoJbCatalogUrl = value
  }
  if (patch.autoJbCatalogTtlHours !== undefined) {
    const value = Number(patch.autoJbCatalogTtlHours)
    if (!Number.isFinite(value) || value < 1) throw new Error("autoJbCatalogTtlHours must be at least 1")
    next.autoJbCatalogTtlHours = Math.floor(value)
  }
  if (patch.egress !== undefined) {
    if (!isEgress(patch.egress)) throw new Error("egress must be direct, warp, tor, hybrid, or proxy")
    next.egress = patch.egress
    next.forceTor = patch.egress === "tor"
  } else if (patch.forceTor !== undefined) {
    next.forceTor = Boolean(patch.forceTor)
    next.egress = patch.forceTor ? "tor" : "warp"
  }
  if (patch.warpProtocol !== undefined) {
    if (!isWarpProtocol(patch.warpProtocol)) throw new Error("warpProtocol must be wireguard or masque")
    next.warpProtocol = patch.warpProtocol
  }
  if (patch.warpUpstreamProxy !== undefined) {
    const value = String(patch.warpUpstreamProxy).trim()
    if (!validWarpUpstreamProxy(value))
      throw new Error("warpUpstreamProxy must be empty or an http(s), socks5, or socks5h proxy URL")
    next.warpUpstreamProxy = value
  }
  if (patch.warpEndpoints !== undefined) {
    if (!Array.isArray(patch.warpEndpoints)) throw new Error("warpEndpoints must be an array of host:port entries")
    const normalized = normalizeWarpEndpoints(patch.warpEndpoints)
    if (normalized.errors.length > 0) throw new Error(`invalid warpEndpoints: ${normalized.errors[0]}`)
    next.warpEndpoints = normalized.endpoints
  }
  if (patch.rotateUrl !== undefined) {
    const value = String(patch.rotateUrl).trim()
    if (!validRotateUrl(value)) throw new Error("rotateUrl must be empty or an http(s) URL")
    next.rotateUrl = value
  }
  if (patch.customProxies !== undefined) {
    if (!Array.isArray(patch.customProxies)) throw new Error("customProxies must be an array of proxy URLs")
    const normalized = normalizeCustomProxies(patch.customProxies)
    if (normalized.errors.length > 0) throw new Error(`invalid customProxies: ${normalized.errors[0]}`)
    next.customProxies = normalized.proxies
  }
  if (patch.chainProxiesViaWarp !== undefined) next.chainProxiesViaWarp = Boolean(patch.chainProxiesViaWarp)
  if (patch.autoRotateMaxPerHour !== undefined) {
    const value = Number(patch.autoRotateMaxPerHour)
    if (!Number.isFinite(value) || value < 1) throw new Error("autoRotateMaxPerHour must be at least 1")
    next.autoRotateMaxPerHour = Math.floor(value)
  }
  for (const key of ["streamFirstByteTimeoutMs", "streamIdleTimeoutMs", "toolWaitTimeoutMs"] as const) {
    const raw = patch[key]
    if (raw === undefined) continue
    const value = Number(raw)
    if (!Number.isFinite(value) || value < 1) throw new Error(`${key} must be at least 1`)
    next[key] = Math.floor(value)
  }
  if (patch.goFallback !== undefined) next.goFallback = Boolean(patch.goFallback)
  write(next)
  return resolved()
}
