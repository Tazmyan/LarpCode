// App-scoped Cloudflare WARP tunnel management.
//
// The server's EgressService is the only owner: it registers a wgcf identity,
// generates a wireproxy config with loopback-only HTTP CONNECT + SOCKS5
// listeners and random credentials, starts wireproxy through the parent-death
// supervisor, waits for the WireGuard handshake in wireproxy's log, and proves
// readiness with a real trace through the proxy reporting warp=on + an exit IP.
// No external WARP daemon, TUN, admin rights, or system network changes are
// involved.

import { createServer } from "node:net"
import { generateKeyPairSync, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ensureDependencies, findWgcf, findWireproxy } from "./larpcode-dependencies.js"
import { withNoProxyCleared, withUpstreamProxyEnv } from "./larpcode-egress-env.js"
import { runEgressCommand as run } from "./larpcode-egress-run.js"
import { checkWarpRoute } from "./larpcode-egress-route.js"
import { larpcodeDataDir, rawFetch, sleep, writeDiag } from "./larpcode-egress-state.js"
import * as LarpcodeSettings from "./larpcode-settings.js"
import { isBurnedIp } from "./larpcode-egress-history.js"
import {
  canonicalEgressIdentity,
  isIpv6EgressIdentity,
} from "./larpcode-egress-identity.js"
import {
  cleanupStalePid,
  foreignLiveOwnerPid,
  readPidRecord,
  removePidFile,
  spawnSupervisor,
  stopSupervisedPid,
  tailLogLines,
  writePidRecord,
  type SupervisorSpec,
} from "./larpcode-egress-supervisor.js"
import { WGCF_VERSION, WIREPROXY_VERSION, missingAssetMessage, resolveAsset } from "./larpcode-egress-manifest.js"
import {
  DEFAULT_WARP_ENDPOINT,
  WARP_KEEPALIVE_SECS,
  acquireRegistrationLock,
  chooseWarpEndpoint,
  classifyRegistrationFailure,
  clearRegistrationBackoff,
  noteRegistrationBackoff,
  registrationBackoffDuration,
  registrationBackoffRemaining,
  tuneWarpProfile,
  validWarpEndpoint,
  warpEndpointPool,
} from "./larpcode-warp-pool.js"

export type WarpInstalling = { id: string; name: string; version: string }

export type WarpTunnel = {
  readonly dir: string
  readonly configPath: string
  readonly pidFile: string
  readonly logPath: string
  readonly httpPort: number
  readonly socksPort?: number
  readonly healthPort?: number
  readonly username: string
  readonly password: string
  readonly httpUrl: string
  readonly socksUrl?: string
  readonly exitIp: string
}

export type WarpSetupResult =
  | { ok: true; tunnel: WarpTunnel }
  | { ok: false; step: string; error: string; retryAfterMs?: number; logTail?: string[] }

export type WarpRotationOutcome =
  | { status: "rotated"; ip_before: string; ip_after: string; steps: string[]; tunnel?: WarpTunnel }
  | { status: "same_ip"; ip: string; ip_before: string; ip_after: string; steps: string[]; tunnel?: WarpTunnel }
  | { status: "unverified"; ip_before: string | null; ip_after: string | null; steps: string[]; tunnel?: WarpTunnel }
  | {
      status: "failed"
      step: string
      error: string
      ip_before?: string | null
      steps: string[]
      retryAfterMs?: number
      /** Present when the previous profile was restored and WARP is still on. */
      tunnel?: WarpTunnel
      /** True when the live tunnel was never stopped and is still on. */
      keptPrevious?: boolean
    }

export type WarpSetupOptions = {
  readonly owner?: string
  readonly freshIdentity?: boolean
  readonly skipDependencies?: boolean
  readonly log?: (line: string) => void
  readonly onInstalling?: (info: WarpInstalling | undefined) => void
  readonly readyTimeoutMs?: number
  readonly traceTimeoutMs?: number
  readonly probeFetch?: typeof fetch
  /** Test seam for the Cloudflare device-key rotation API call. */
  readonly keyRotateFetch?: typeof fetch
  /** Override the first WARP anycast endpoint (host:port) to try. */
  readonly endpoint?: string
  /** Maximum endpoint candidates to try before reporting failure. */
  readonly maxEndpointAttempts?: number
  /** Stop trying endpoints and clean up when the caller no longer wants this tunnel. */
  readonly cancelled?: () => boolean
  /**
   * Rotation only: skip fresh/backup registrations while Cloudflare's
   * registration cooldown is active. In-place key rotation and endpoint
   * candidates still run, so recovery can try for a fresh exit without
   * hammering registration.
   */
  readonly skipFreshRegistration?: boolean
}

const TRACE_TIMEOUT_MS = 15_000
const TUNNEL_DEADLINE_MS = 10_000
// Working WARP handshakes reply in roughly 45-415ms; networks that blackhole
// ~50% of UDP 5-tuples never answer on a dead ephemeral source port, so rotate
// quickly instead of stalling 5.5-8s per endpoint.
const HANDSHAKE_WAIT_MS = 1_500
const HANDSHAKE_UNANSWERED_AFTER_MS = 5_000
const IO_TIMEOUT_AFTER_MS = 7_000
export const TRACE_VERIFY_TIMEOUT_MS = 30_000
const TRACE_ATTEMPT_TIMEOUT_MS = 8_000
const TRACE_RETRY_DELAY_MS = 500
const MAX_ENDPOINT_ATTEMPTS = 5
/** Rotation may sample more Anycast entry points before burning a registration. */
export const ROTATION_ENDPOINT_ATTEMPTS = 8
const MAX_IN_PLACE_KEY_ROTATIONS = 2
const KEY_ROTATION_TIMEOUT_MS = 12_000
export const WGCF_API_VERSION = "v0a5641"
const WGCF_API_URL = "https://api.cloudflareclient.com"
const WGCF_USER_AGENT = "1.1.1.1/6.38.9-5641 (Android 16.0.0)"
const WGCF_CLIENT_VERSION = "a-6.38.9-5641"
const PORT_TAKEN_RETRY_DELAY_MS = 500
const HANDSHAKE_RESPONSE_MARKER = "Received handshake response"
const HANDSHAKE_FAILED_MARKER = "Handshake did not complete"
const IO_TIMEOUT_MARKER = "i/o timeout"
const PORT_TAKEN_MARKERS = ["address already in use", "Only one usage of each socket address"] as const

function logTo(log: ((line: string) => void) | undefined, line: string): void {
  if (log) log(line)
  else writeDiag(line)
}

export function warpStateDir(owner = "default"): string {
  return join(larpcodeDataDir(), "egress", owner, "warp")
}

function clean(value: string): string {
  return value.replace(/\u001b\[[0-9;]*m/g, "").trim()
}

export function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

async function pickDistinctPorts(count: number): Promise<number[]> {
  const ports = new Set<number>()
  const deadline = Date.now() + 10_000
  while (ports.size < count && Date.now() < deadline) {
    const port = await pickFreePort()
    if (port > 0) ports.add(port)
  }
  if (ports.size < count) throw new Error("could not allocate distinct loopback ports")
  return [...ports]
}

export function randomCredential(): string {
  return randomBytes(18).toString("base64url")
}

export function renderWireproxyConfig(options: {
  profilePath: string
  httpPort: number
  socksPort: number
  httpUsername: string
  httpPassword: string
  socksUsername: string
  socksPassword: string
}): string {
  return [
    `WGConfig = ${options.profilePath}`,
    "[http]",
    `BindAddress = 127.0.0.1:${options.httpPort}`,
    `Username = ${options.httpUsername}`,
    `Password = ${options.httpPassword}`,
    "[Socks5]",
    `BindAddress = 127.0.0.1:${options.socksPort}`,
    `Username = ${options.socksUsername}`,
    `Password = ${options.socksPassword}`,
    "",
  ].join("\n")
}

/** wireproxy flags for validating a generated config without starting a tunnel. */
export function wireproxyTestArgs(configPath: string): string[] {
  return ["-c", configPath, "-n"]
}

/** wireproxy flags for running the supervised userspace tunnel. */
export function wireproxyRunArgs(configPath: string, healthPort: number): string[] {
  return ["-c", configPath, "-i", `127.0.0.1:${healthPort}`]
}

export function parseTrace(text: string): { ip?: string; warp?: string } {
  let ip: string | undefined
  let warp: string | undefined
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("ip=")) ip = line.slice(3).trim()
    if (line.startsWith("warp=")) warp = line.slice(5).trim()
  }
  return { ip: ip || undefined, warp: warp || undefined }
}

export async function probeWarpReadyz(port: number, timeoutMs = 1_000, fetchImpl: typeof fetch = rawFetch()): Promise<boolean> {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/readyz`, {
      proxy: false,
      signal: AbortSignal.timeout(timeoutMs),
    } as RequestInit)
    return response.status === 200
  } catch {
    return false
  }
}

export function warpHandshakeSeen(log: string): boolean {
  return log.includes(HANDSHAKE_RESPONSE_MARKER)
}

/** wireproxy logged a missed handshake and never received a response. */
export function warpHandshakeUnanswered(log: string): boolean {
  return log.includes(HANDSHAKE_FAILED_MARKER) && !warpHandshakeSeen(log)
}

/**
 * wireproxy logs "Handshake did not complete after 5 seconds" on the first
 * miss and then retries. Only treat that as unanswered once the grace window
 * has passed, otherwise the retry can never succeed.
 */
export function warpHandshakeTimedOut(log: string, elapsedMs: number): boolean {
  return elapsedMs > HANDSHAKE_UNANSWERED_AFTER_MS && warpHandshakeUnanswered(log)
}

/** wireproxy's own words when its HTTP/SOCKS port is held. */
export function portTaken(log: string): boolean {
  return PORT_TAKEN_MARKERS.some((marker) => log.includes(marker))
}

export type WarpTraceProbe =
  | { ok: true; ip: string; warpOn: true }
  | { ok: false; error: string; warp?: string; ip?: string }

function traceErrorMessage(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).trim().replace(/\.+$/, "")
  return message.length > 0 ? message : "unknown error"
}

function isTraceTimeout(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const name = (error as { name?: unknown }).name
  const message = (error as { message?: unknown }).message
  return (
    name === "TimeoutError" ||
    name === "AbortError" ||
    (typeof message === "string" && /timed? ?out|timeout/i.test(message))
  )
}

export async function probeWarpTrace(
  proxyHttpUrl: string,
  timeoutMs = TRACE_TIMEOUT_MS,
  fetchImpl: typeof fetch = rawFetch(),
): Promise<WarpTraceProbe> {
  try {
    const response = await withNoProxyCleared(() =>
      fetchImpl("https://www.cloudflare.com/cdn-cgi/trace", {
        proxy: proxyHttpUrl,
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
        headers: { "cache-control": "no-cache" },
      } as RequestInit),
    )
    if (!response.ok) return { ok: false, error: `trace returned HTTP ${response.status}` }
    const parsed = parseTrace(await response.text())
    if (parsed.warp !== "on") {
      return {
        ok: false,
        error: `Tunnel is up but Cloudflare reports warp=${parsed.warp ?? "unknown"}`,
        warp: parsed.warp,
        ip: parsed.ip,
      }
    }
    if (!parsed.ip) return { ok: false, error: "Tunnel trace did not report an exit IP", warp: parsed.warp }
    return { ok: true, ip: parsed.ip, warpOn: true }
  } catch (error) {
    if (isTraceTimeout(error)) return { ok: false, error: "trace probe timed out" }
    return { ok: false, error: `trace probe failed: ${traceErrorMessage(error)}` }
  }
}

/**
 * Retry the trace probe until it reports warp=on + an exit IP or the overall
 * timeout elapses. A route change can drop the first CONNECT while the tunnel
 * itself is still coming up, so readiness waits for a real successful trace.
 */
export async function waitForWarpTrace(
  proxyHttpUrl: string,
  timeoutMs = TRACE_VERIFY_TIMEOUT_MS,
  fetchImpl: typeof fetch = rawFetch(),
  options: {
    retryDelayMs?: number
    attemptTimeoutMs?: number
    log?: (line: string) => void
    cancelled?: () => boolean
  } = {},
): Promise<WarpTraceProbe> {
  const log = (line: string) => logTo(options.log, line)
  const startedAt = Date.now()
  const deadline = startedAt + Math.max(0, timeoutMs)
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? TRACE_RETRY_DELAY_MS)
  const attemptTimeoutMs = Math.max(100, options.attemptTimeoutMs ?? TRACE_ATTEMPT_TIMEOUT_MS)
  let last: WarpTraceProbe = { ok: false, error: "trace probe timed out" }
  let first = true
  let attempts = 0
  log(
    `[trace] start timeout=${Math.max(0, timeoutMs)}ms attemptTimeout=${attemptTimeoutMs}ms retryDelay=${retryDelayMs}ms`,
  )
  const cancelledProbe = (): WarpTraceProbe => {
    if (attempts <= 1) return { ok: false, error: "trace probe was cancelled" }
    log(`[trace] cancelled attempts=${attempts} elapsed=${Date.now() - startedAt}ms`)
    return { ok: false, error: "trace probe cancelled" }
  }
  while (first || Date.now() < deadline) {
    if (options.cancelled?.()) return cancelledProbe()
    first = false
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    attempts += 1
    log(`[trace] attempt=${attempts} elapsed=${Date.now() - startedAt}ms`)
    last = await probeWarpTrace(proxyHttpUrl, Math.min(attemptTimeoutMs, remaining), fetchImpl)
    if (last.ok) {
      if (options.cancelled?.()) return cancelledProbe()
      log(`[trace] ok attempts=${attempts} elapsed=${Date.now() - startedAt}ms ip=${last.ip}`)
      return last
    }
    log(`[trace] attempt=${attempts} failed error=${last.error} elapsed=${Date.now() - startedAt}ms`)
    if (options.cancelled?.()) return cancelledProbe()
    if (Date.now() + retryDelayMs >= deadline) break
    await sleep(retryDelayMs)
  }
  log(`[trace] failed attempts=${attempts} elapsed=${Date.now() - startedAt}ms error=${last.error}`)
  return last
}

async function resolveDeps(
  options: WarpSetupOptions,
): Promise<{ ok: true; wireproxy: string; wgcf: string } | { ok: false; step: string; error: string }> {
  let wireproxy = findWireproxy()
  let wgcf = findWgcf()
  if (options.skipDependencies) {
    if (!wireproxy || !wgcf) {
      return {
        ok: false,
        step: "dependency",
        error: `Missing WARP dependency: wireproxy=${wireproxy ?? "missing"} wgcf=${wgcf ?? "missing"}`,
      }
    }
    return { ok: true, wireproxy, wgcf }
  }
  const missing: ("wireproxy" | "wgcf")[] = []
  if (!wireproxy) missing.push("wireproxy")
  if (!wgcf) missing.push("wgcf")
  if (missing.length > 0) {
    for (const id of missing) {
      if (!resolveAsset(id)) return { ok: false, step: "dependency", error: missingAssetMessage(id) }
    }
    const ensured = await ensureDependencies(missing, {
      onInstalling: (info) => options.onInstalling?.(info),
    })
    for (const result of ensured.results) {
      if (!result.ok || !result.path) {
        return {
          ok: false,
          step: `install-${result.id}`,
          error: result.error ?? `Could not install ${result.id}`,
        }
      }
      if (result.id === "wireproxy") wireproxy = result.path
      else wgcf = result.path
    }
  }
  return { ok: true, wireproxy: wireproxy!, wgcf: wgcf! }
}

const ACCOUNT_FILE = "wgcf-account.toml"
const PROFILE_FILE = "wgcf-profile.conf"
const CACHED_PROFILE_FILE = "wgcf-profile.last-good.conf"
const ACTIVE_PROFILE_FILE = "wgcf-profile.active.conf"
const CONFIG_FILE = "wireproxy.conf"
const PID_FILE = "wireproxy.pid"
const LOG_FILE = "wireproxy.log"

type Failure = {
  readonly ok: false
  readonly step: string
  readonly error: string
  readonly retryAfterMs?: number
  readonly logTail?: string[]
  readonly retryable?: boolean
}

type ProfileCandidate = {
  readonly profileText: string
  readonly label: string
  readonly accountPath?: string
}

type ProfileEndpointPaths = {
  readonly configPath: string
  readonly profilePath: string
  readonly pidFile: string
  readonly logPath: string
  readonly cleanupPidFiles?: ReadonlyArray<string>
  /** Publish profile/cache immediately; rotation candidates are promoted only on adoption. */
  readonly promoteOnSuccess: boolean
}

type ProfileEndpointSuccess = {
  readonly ok: true
  readonly tunnel: WarpTunnel
  readonly tunedProfile: string
  readonly accountPath?: string
}

type TunnelDeps = { readonly wireproxy: string; readonly wgcf: string }

type FreshIdentity = {
  readonly ok: true
  readonly accountPath: string
  readonly profilePath: string
  readonly profileText: string
}

function tempIdentityPaths(dir: string, tag: string): { accountPath: string; profilePath: string } {
  return {
    accountPath: join(dir, `wgcf-account.${tag}.toml`),
    profilePath: join(dir, `wgcf-profile.${tag}.conf`),
  }
}

const ROTATION_CANDIDATE_TAGS = ["fresh", "backup", "rotated"] as const

type RotationCandidatePaths = {
  readonly configPath: string
  readonly profilePath: string
  readonly pidFile: string
  readonly logPath: string
}

function rotationCandidatePaths(dir: string, tag: string): RotationCandidatePaths {
  return {
    configPath: join(dir, `wireproxy.rotate.${tag}.conf`),
    profilePath: join(dir, `wgcf-profile.rotate.${tag}.conf`),
    pidFile: join(dir, `wireproxy.rotate.${tag}.pid`),
    logPath: join(dir, `wireproxy.rotate.${tag}.log`),
  }
}

/**
 * Remove rotation candidates left by a crash or an earlier attempt. A fixed
 * pid record may point at a candidate config after adoption; keep that pair
 * while the adopted child is still alive so restart never deletes its files.
 */
async function cleanupStaleRotationCandidates(dir: string): Promise<void> {
  const fixed = readPidRecord(join(dir, PID_FILE))
  const fixedAlive = fixed !== undefined && fixed.childPid > 0 && isAlive(fixed.childPid)
  for (const tag of ROTATION_CANDIDATE_TAGS) {
    const paths = rotationCandidatePaths(dir, tag)
    const record = readPidRecord(paths.pidFile)
    const adopted =
      fixedAlive &&
      fixed !== undefined &&
      record !== undefined &&
      fixed.childPid === record.childPid &&
      fixed.supervisorPid === record.supervisorPid
    if (!adopted) {
      await stopSupervisedPid(paths.pidFile)
      removePidFile(paths.pidFile)
    }
    if (fixedAlive && fixed?.configPath === paths.configPath) continue
    if (!adopted) {
      rmSync(paths.configPath, { force: true })
      rmSync(paths.profilePath, { force: true })
      rmSync(paths.logPath, { force: true })
    }
  }
}

function cleanupTempIdentity(dir: string, tag: string): void {
  const paths = tempIdentityPaths(dir, tag)
  rmSync(paths.accountPath, { force: true })
  rmSync(paths.profilePath, { force: true })
}

function readProfileText(file: string): string | undefined {
  try {
    const text = readFileSync(file, "utf8")
    return text.trim().length > 0 ? text : undefined
  } catch {
    return undefined
  }
}

function profileEndpointFromText(text: string): string | undefined {
  const match = /^\s*Endpoint\s*=\s*(.+)$/mi.exec(text)
  const endpoint = match?.[1]?.trim()
  return endpoint && validWarpEndpoint(endpoint) ? endpoint : undefined
}

async function generateProfile(
  wgcfBin: string,
  accountPath: string,
  outProfilePath: string,
  log: (line: string) => void,
  endpoint?: string,
  cancelled?: () => boolean,
): Promise<{ ok: true; profileText: string } | Failure> {
  if (cancelled?.()) {
    return { ok: false, step: "cancelled", error: "WARP profile generation was cancelled", retryable: true }
  }
  rmSync(outProfilePath, { force: true })
  log("[warp] wgcf generate")
  const generated = await run(
    wgcfBin,
    ["generate", "--config", accountPath, "--profile", outProfilePath, "--keepalive", String(WARP_KEEPALIVE_SECS)],
    45_000,
    cancelled,
  )
  if (generated.cancelled || cancelled?.()) {
    rmSync(outProfilePath, { force: true })
    return { ok: false, step: "cancelled", error: "WARP profile generation was cancelled", retryable: true }
  }
  if (generated.code !== 0 || !existsSync(outProfilePath)) {
    const detail = clean(generated.stderr || generated.stdout || generated.error || "generate failed")
    log(`[warp] generate failed code=${generated.code} ${detail.slice(0, 300)}`)
    return { ok: false, step: "generate", error: `wgcf generate failed (${generated.code}): ${detail}` }
  }
  const profileText = tuneWarpProfile(readFileSync(outProfilePath, "utf8"), endpoint)
  writeFileSync(outProfilePath, profileText, { encoding: "utf8", mode: 0o600 })
  return { ok: true, profileText }
}

/** User-facing error for a failed `wgcf register`, distinguishing rate limits from HTTPS interception. */
export function wgcfRegisterFailureMessage(code: number, detail: string): string {
  const kind = classifyRegistrationFailure(detail)
  const hint =
    kind === "rate-limit"
      ? "Cloudflare is rate-limiting registrations; try again later, or use Tor or Direct."
      : kind === "https-interception"
        ? "The HTTPS registration request received a plain HTTP response, so a proxy, VPN, antivirus HTTPS scan, or captive portal is intercepting api.cloudflareclient.com. Disable HTTPS interception or complete the captive-portal login, then retry."
        : kind === "proxy"
          ? "The proxy connection to Cloudflare failed before reaching the API; check proxy/VPN settings, then retry or use Direct."
          : "Cloudflare did not report a rate limit; check the error above, retry, or use Tor or Direct."
  return `wgcf register failed (${code}): ${detail}. ${hint}`
}

export type WgcfAccountInfo = {
  readonly deviceId: string
  readonly accessToken: string
  readonly privateKey: string
}

export type WireGuardKeyPair = {
  readonly privateKey: string
  readonly publicKey: string
}

function wgcfTomlString(text: string, key: string): string | undefined {
  const match = new RegExp(`^\\s*${key}\\s*=\\s*(.+?)\\s*$`, "m").exec(text)
  if (!match) return undefined
  const raw = match[1]!.replace(/\s+#.*$/, "").trim()
  if (raw.startsWith('"')) {
    try {
      const parsed = JSON.parse(raw)
      if (typeof parsed === "string" && parsed.length > 0) return parsed
    } catch {
      /* fall through to a simple quote strip for malformed TOML escapes */
    }
    const unquoted = raw.replace(/^"(.*)"$/, "$1")
    return unquoted.length > 0 ? unquoted : undefined
  }
  if (raw.startsWith("'")) {
    const unquoted = raw.replace(/^'(.*)'$/, "$1")
    return unquoted.length > 0 ? unquoted : undefined
  }
  return raw.length > 0 ? raw : undefined
}

/** Parse the account fields wgcf needs for same-registration key rotation. */
export function parseWgcfAccount(text: string): WgcfAccountInfo | undefined {
  const deviceId = wgcfTomlString(text, "device_id")
  const accessToken = wgcfTomlString(text, "access_token")
  const privateKey = wgcfTomlString(text, "private_key")
  if (!deviceId || !accessToken || !privateKey) return undefined
  return { deviceId, accessToken, privateKey }
}

/** Replace only the private_key value so comments and CRLF formatting survive. */
export function updateWgcfAccountPrivateKey(text: string, privateKey: string): string | undefined {
  const pattern = /^(\s*private_key\s*=\s*)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\r\n#]*)/mi
  if (!pattern.test(text)) return undefined
  return text.replace(pattern, `$1"${privateKey}"`)
}

/** Generate a WireGuard-compatible X25519 key pair (raw 32-byte base64 keys). */
export function generateWireGuardKeyPair(): WireGuardKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync("x25519")
  const priv = privateKey.export({ format: "jwk" }) as { d?: string }
  const pub = publicKey.export({ format: "jwk" }) as { x?: string }
  const raw = (value: string | undefined): string | undefined => {
    if (!value) return undefined
    const bytes = Buffer.from(value, "base64url")
    return bytes.length === 32 ? bytes.toString("base64") : undefined
  }
  const privB64 = raw(priv.d)
  const pubB64 = raw(pub.x)
  if (!privB64 || !pubB64) throw new Error("could not generate an X25519 WireGuard key pair")
  return { privateKey: privB64, publicKey: pubB64 }
}

/**
 * Rotate the WireGuard device key on an existing Cloudflare registration,
 * mirroring `warp-cli tunnel rotate-keys`. The device id and access token are
 * preserved; the caller verifies the resulting tunnel and only then promotes
 * the updated account, so a failed API call leaves the old registration intact.
 */
export async function rotateWgcfAccountKey(
  accountText: string,
  options: {
    readonly fetchImpl?: typeof fetch
    readonly cancelled?: () => boolean
    readonly log?: (line: string) => void
    readonly timeoutMs?: number
  } = {},
): Promise<{ ok: true; accountText: string; privateKey: string; publicKey: string } | Failure> {
  const log = (line: string) => options.log?.(line)
  const account = parseWgcfAccount(accountText)
  if (!account) {
    return {
      ok: false,
      step: "key-rotate",
      error: "The saved wgcf account is missing device_id, access_token, or private_key.",
    }
  }
  if (options.cancelled?.()) {
    return { ok: false, step: "cancelled", error: "WARP device key rotation was cancelled", retryable: true }
  }
  let pair: WireGuardKeyPair
  try {
    pair = generateWireGuardKeyPair()
  } catch (error) {
    return {
      ok: false,
      step: "key-rotate",
      error: error instanceof Error ? error.message : String(error),
    }
  }
  const fetchImpl = options.fetchImpl ?? rawFetch()
  const timeoutMs = Math.max(250, options.timeoutMs ?? KEY_ROTATION_TIMEOUT_MS)
  const controller = new AbortController()
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined
  let cancelPoll: ReturnType<typeof setInterval> | undefined
  let cancelledByCaller = false
  let abortReject: ((error: Error) => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    abortReject = reject
  })
  const timeout = new Promise<never>((_, reject) => {
    timeoutTimer = setTimeout(() => {
      controller.abort()
      reject(new Error(`timed out after ${timeoutMs}ms`))
    }, timeoutMs)
  })
  if (options.cancelled) {
    cancelPoll = setInterval(() => {
      if (!options.cancelled?.()) return
      cancelledByCaller = true
      controller.abort()
      abortReject?.(new Error("cancelled"))
    }, 100)
    ;(cancelPoll as { unref?: () => void }).unref?.()
  }
  const unrefTimer = (timeoutTimer as { unref?: () => void } | undefined)?.unref?.bind(timeoutTimer)
  unrefTimer?.()
  const url = `${WGCF_API_URL}/${WGCF_API_VERSION}/reg/${encodeURIComponent(account.deviceId)}`
  try {
    log("[warp] PATCH device key on existing registration")
    const response = await Promise.race([
      fetchImpl(url, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${account.accessToken}`,
          "User-Agent": WGCF_USER_AGENT,
          "CF-Client-Version": WGCF_CLIENT_VERSION,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          key: pair.publicKey,
          key_type: "curve25519",
          tunnel_type: "wireguard",
        }),
        signal: controller.signal,
      }),
      timeout,
      aborted,
    ])
    let bodyText = ""
    try {
      bodyText = await response.text()
    } catch {
      /* a successful PATCH with an unreadable body still changed the key */
    }
    if (cancelledByCaller || options.cancelled?.()) {
      return { ok: false, step: "cancelled", error: "WARP device key rotation was cancelled", retryable: true }
    }
    if (!response.ok) {
      const detail = clean(bodyText).slice(0, 300)
      const error = `Cloudflare device key rotation failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`
      log(`[warp] key rotation failed status=${response.status} ${detail.slice(0, 300)}`)
      return { ok: false, step: "key-rotate", error }
    }
    if (bodyText.trim()) {
      try {
        const parsed = JSON.parse(bodyText) as { success?: unknown; errors?: unknown }
        if (parsed?.success === false || (Array.isArray(parsed?.errors) && parsed.errors.length > 0)) {
          const error = `Cloudflare device key rotation was rejected: ${clean(bodyText).slice(0, 300)}`
          log(`[warp] key rotation rejected ${clean(bodyText).slice(0, 300)}`)
          return { ok: false, step: "key-rotate", error }
        }
      } catch {
        /* non-JSON success bodies are fine */
      }
    }
    const updated = updateWgcfAccountPrivateKey(accountText, pair.privateKey)
    if (!updated) {
      return {
        ok: false,
        step: "key-rotate",
        error: "The saved wgcf account has no private_key field to update.",
      }
    }
    return { ok: true, accountText: updated, privateKey: pair.privateKey, publicKey: pair.publicKey }
  } catch (error) {
    if (cancelledByCaller || options.cancelled?.()) {
      return { ok: false, step: "cancelled", error: "WARP device key rotation was cancelled", retryable: true }
    }
    const message = error instanceof Error ? error.message : String(error)
    log(`[warp] key rotation request failed: ${message}`)
    return { ok: false, step: "key-rotate", error: `Cloudflare device key rotation failed: ${message}` }
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer)
    if (cancelPoll) clearInterval(cancelPoll)
  }
}

/**
 * Register a fresh wgcf identity into temp files without touching the live
 * account/profile. The caller promotes the files only after a tunnel verifies,
 * so a failed registration leaves the previous working tunnel untouched.
 */
async function registerFreshIdentity(
  wgcfBin: string,
  dir: string,
  tag: string,
  log: (line: string) => void,
  endpoint?: string,
  cancelled?: () => boolean,
): Promise<FreshIdentity | Failure> {
  const paths = tempIdentityPaths(dir, tag)
  rmSync(paths.accountPath, { force: true })
  rmSync(paths.profilePath, { force: true })
  if (cancelled?.()) {
    return { ok: false, step: "cancelled", error: "WARP registration was cancelled", retryable: true }
  }
  const lock = await acquireRegistrationLock(dir)
  if (!lock.ok) {
    log(`[warp] registration lock busy: ${lock.error}`)
    return { ok: false, step: "register", error: lock.error }
  }
  try {
    if (cancelled?.()) {
      return { ok: false, step: "cancelled", error: "WARP registration was cancelled", retryable: true }
    }
    const backoff = registrationBackoffRemaining(dir)
    if (backoff > 0) {
      const minutes = Math.max(1, Math.ceil(backoff / 60_000))
      return {
        ok: false,
        step: "register",
        retryAfterMs: backoff,
        error: `wgcf register is cooling down after Cloudflare rate limiting. Try again in ${minutes} min, or use Tor or Direct.`,
      }
    }
    log("[warp] wgcf register")
    const upstreamProxy = LarpcodeSettings.resolved().warpUpstreamProxy
    if (upstreamProxy) log("[warp] register via configured upstream proxy")
    const registered = await run(
      wgcfBin,
      ["register", "--accept-tos", "--config", paths.accountPath],
      45_000,
      cancelled,
      withUpstreamProxyEnv(upstreamProxy),
    )
    if (registered.cancelled || cancelled?.()) {
      cleanupTempIdentity(dir, tag)
      return { ok: false, step: "cancelled", error: "WARP registration was cancelled", retryable: true }
    }
    if (registered.code !== 0) {
      cleanupTempIdentity(dir, tag)
      const detail = clean(registered.stderr || registered.stdout || registered.error || "register failed")
      const kind = classifyRegistrationFailure(detail)
      const duration = registrationBackoffDuration(detail)
      if (kind === "rate-limit") noteRegistrationBackoff(dir, undefined, duration, detail.slice(0, 200))
      log(`[warp] register failed kind=${kind} code=${registered.code} ${detail.slice(0, 300)}`)
      return {
        ok: false,
        step: "register",
        ...(kind === "rate-limit" ? { retryAfterMs: duration } : {}),
        error: wgcfRegisterFailureMessage(registered.code, detail),
      }
    }
    clearRegistrationBackoff(dir)
  } finally {
    lock.release()
  }
  const generated = await generateProfile(wgcfBin, paths.accountPath, paths.profilePath, log, endpoint, cancelled)
  if (!generated.ok) {
    cleanupTempIdentity(dir, tag)
    return generated
  }
  return {
    ok: true,
    accountPath: paths.accountPath,
    profilePath: paths.profilePath,
    profileText: generated.profileText,
  }
}

/** Persist a verified profile (and its account, when freshly registered). */
function promoteProfile(dir: string, profileText: string, accountPath?: string): void {
  const profile = join(dir, PROFILE_FILE)
  const cached = join(dir, CACHED_PROFILE_FILE)
  const account = join(dir, ACCOUNT_FILE)
  try {
    writeFileSync(profile, profileText, { encoding: "utf8", mode: 0o600 })
    writeFileSync(cached, profileText, { encoding: "utf8", mode: 0o600 })
  } catch {
    /* the tunnel is already up from the active profile file; caching is best effort */
  }
  if (accountPath && accountPath !== account) {
    try {
      const accountText = readFileSync(accountPath, "utf8")
      writeFileSync(account, accountText, { encoding: "utf8", mode: 0o600 })
    } catch {
      /* best effort */
    }
  }
}

function warpEndpointCandidates(options: WarpSetupOptions, preferred: ReadonlyArray<string | undefined>): string[] {
  const seen = new Set<string>()
  const candidates: string[] = []
  const push = (value: string | undefined) => {
    const endpoint = value?.trim()
    if (!endpoint || !validWarpEndpoint(endpoint) || seen.has(endpoint)) return
    seen.add(endpoint)
    candidates.push(endpoint)
  }
  const custom = LarpcodeSettings.resolved().warpEndpoints
  const pool = custom.length > 0 ? custom : warpEndpointPool()
  push(options.endpoint)
  for (const endpoint of preferred) {
    const trimmed = endpoint?.trim()
    if (!trimmed || trimmed === DEFAULT_WARP_ENDPOINT) continue
    push(trimmed)
  }
  push(chooseWarpEndpoint(Math.random, pool))
  for (const endpoint of pool) push(endpoint)
  return candidates
}

function attemptLimit(options: WarpSetupOptions, desired: number): number {
  return Math.max(1, Math.min(desired, options.maxEndpointAttempts ?? desired))
}

/** Reset the per-attempt wireproxy log and return the byte offset for new lines. */
function resetAttemptLog(path: string): number {
  try {
    writeFileSync(path, "", { encoding: "utf8", mode: 0o600 })
    return 0
  } catch {
    try {
      return statSync(path).size
    } catch {
      return 0
    }
  }
}

function readLogSince(path: string, offset: number): string {
  try {
    const raw = readFileSync(path)
    return raw.subarray(Math.min(offset, raw.length)).toString("utf8")
  } catch {
    return ""
  }
}

type HandshakeWait =
  | { readonly kind: "seen"; readonly startedAt: number }
  | { readonly kind: "cancelled" }
  | { readonly kind: "exited" | "unanswered" | "timeout"; readonly tail: string[] }

async function waitForWarpHandshake(
  pidFile: string,
  logPath: string,
  logOffset: number,
  overallTimeoutMs: number,
  cancelled?: () => boolean,
): Promise<HandshakeWait> {
  const startedAt = Date.now()
  const overallDeadline = startedAt + overallTimeoutMs
  const handshakeDeadline = startedAt + Math.min(HANDSHAKE_WAIT_MS, overallTimeoutMs)
  while (Date.now() < overallDeadline) {
    if (cancelled?.()) return { kind: "cancelled" }
    const pidRecord = readPidRecord(pidFile)
    if (pidRecord && (pidRecord.childPid <= 0 || !isAlive(pidRecord.childPid))) {
      return { kind: "exited", tail: tailLogLines(logPath, 5) }
    }
    const logText = readLogSince(logPath, logOffset)
    if (warpHandshakeSeen(logText)) return { kind: "seen", startedAt }
    const elapsed = Date.now() - startedAt
    if (warpHandshakeTimedOut(logText, elapsed)) return { kind: "unanswered", tail: tailLogLines(logPath, 5) }
    if (elapsed > IO_TIMEOUT_AFTER_MS && logText.includes(IO_TIMEOUT_MARKER)) {
      return { kind: "unanswered", tail: tailLogLines(logPath, 5) }
    }
    if (Date.now() >= handshakeDeadline) return { kind: "timeout", tail: tailLogLines(logPath, 5) }
    await sleep(100)
  }
  return { kind: "timeout", tail: tailLogLines(logPath, 5) }
}

async function tryProfileEndpoints(
  deps: TunnelDeps,
  options: WarpSetupOptions,
  dir: string,
  candidates: readonly string[],
  profile: ProfileCandidate,
  limit: number,
  log: (line: string) => void,
  reject?: (ip: string) => WarpIdentityRejection | undefined,
  paths?: ProfileEndpointPaths,
): Promise<ProfileEndpointSuccess | Failure> {
  const { wireproxy } = deps
  const pidFile = paths?.pidFile ?? join(dir, PID_FILE)
  const logPath = paths?.logPath ?? join(dir, LOG_FILE)
  const configPath = paths?.configPath ?? join(dir, CONFIG_FILE)
  const attemptProfilePath = paths?.profilePath ?? join(dir, ACTIVE_PROFILE_FILE)
  const promoteOnSuccess = paths?.promoteOnSuccess ?? true
  const endpoints = candidates.slice(0, attemptLimit(options, limit))
  const fetchImpl = options.probeFetch ?? rawFetch()
  const overallTimeoutMs = Math.max(250, options.readyTimeoutMs ?? TUNNEL_DEADLINE_MS)
  const traceTimeoutMs = options.traceTimeoutMs ?? TRACE_VERIFY_TIMEOUT_MS
  let lastFailure: Failure = { ok: false, step: "setup", error: "WARP setup failed", retryable: true }

  for (let attempt = 0; attempt < endpoints.length; attempt++) {
    if (options.cancelled?.()) {
      await stopSupervisedPid(pidFile)
      return { ok: false, step: "cancelled", error: "WARP setup was cancelled", retryable: true }
    }
    const endpoint = endpoints[attempt]!
    log(`[warp] endpoint=${endpoint} attempt=${attempt + 1}/${endpoints.length} profile=${profile.label}`)
    await stopSupervisedPid(pidFile)
    const tunedProfile = tuneWarpProfile(profile.profileText, endpoint)
    try {
      writeFileSync(attemptProfilePath, tunedProfile, { encoding: "utf8", mode: 0o600 })
    } catch (error) {
      const message = `could not prepare WARP profile: ${error instanceof Error ? error.message : String(error)}`
      log(`[warp] profile: ${message}`)
      return { ok: false, step: "profile", error: message }
    }

    try {
      const [httpPort, socksPort, healthPort] = await pickDistinctPorts(3)
      const httpUsername = randomCredential()
      const httpPassword = randomCredential()
      const socksUsername = randomCredential()
      const socksPassword = randomCredential()
      writeFileSync(
        configPath,
        renderWireproxyConfig({
          profilePath: attemptProfilePath,
          httpPort: httpPort!,
          socksPort: socksPort!,
          httpUsername,
          httpPassword,
          socksUsername,
          socksPassword,
        }),
        { encoding: "utf8", mode: 0o600 },
      )

      const tested = await run(wireproxy, wireproxyTestArgs(configPath), 15_000, options.cancelled)
      if (tested.cancelled || options.cancelled?.()) {
        await stopSupervisedPid(pidFile)
        return { ok: false, step: "cancelled", error: "WARP setup was cancelled", retryable: true }
      }
      if (tested.code !== 0) {
        const detail = clean(tested.stderr || tested.stdout || tested.error || "config test failed")
        log(`[warp] config test failed endpoint=${endpoint}: ${detail.slice(0, 300)}`)
        lastFailure = { ok: false, step: "config-test", error: `wireproxy config test failed (${tested.code}): ${detail}` }
        // A bad endpoint candidate must not abort the remaining candidates.
        continue
      }

      const spec: SupervisorSpec = {
        kind: "warp",
        binary: wireproxy,
        args: wireproxyRunArgs(configPath, healthPort!),
        configPath,
        parentPid: process.pid,
        pidFile,
        logPath,
        ...(paths?.cleanupPidFiles && paths.cleanupPidFiles.length > 0
          ? { cleanupPidFiles: paths.cleanupPidFiles }
          : {}),
      }

      let handshakeStarted = 0
      let handshakeSeen = false
      let activeLogOffset = 0
      for (let spawnAttempt = 0; spawnAttempt < 2; spawnAttempt++) {
        rmSync(pidFile, { force: true })
        const logOffset = resetAttemptLog(logPath)
        try {
          spawnSupervisor(spec)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          log(`[warp] start threw: ${message}`)
          return { ok: false, step: "start", error: message }
        }
        const wait = await waitForWarpHandshake(pidFile, logPath, logOffset, overallTimeoutMs, options.cancelled)
        if (wait.kind === "cancelled") {
          await stopSupervisedPid(pidFile)
          return { ok: false, step: "cancelled", error: "WARP setup was cancelled", retryable: true }
        }
        if (wait.kind === "seen") {
          handshakeStarted = wait.startedAt
          handshakeSeen = true
          activeLogOffset = logOffset
          break
        }
        const tail = wait.tail
        const portHeld = portTaken(tail.join("\n"))
        await stopSupervisedPid(pidFile)
        if (wait.kind === "exited" && portHeld && spawnAttempt === 0) {
          log("[warp] local listener port was taken, retrying once")
          await sleep(PORT_TAKEN_RETRY_DELAY_MS)
          continue
        }
        lastFailure = {
          ok: false,
          step: "handshake",
          retryable: !(wait.kind === "exited" && portHeld),
          error:
            wait.kind === "exited"
              ? portHeld
                ? `WARP local listener port is in use by another program${tail.length ? `: ${tail[tail.length - 1]}` : ""}`
                : `wireproxy exited before completing the WARP handshake${tail.length ? `: ${tail[tail.length - 1]}` : ""}`
              : `WARP handshake did not complete on ${endpoint}${tail.length ? `: ${tail[tail.length - 1]}` : ""}`,
          ...(tail.length > 0 ? { logTail: tail } : {}),
        }
        log(`[warp] ${lastFailure.error}`)
        break
      }
      if (!handshakeSeen) {
        if (lastFailure.retryable === false) return lastFailure
        continue
      }

      const overallDeadline = handshakeStarted + overallTimeoutMs
      let ready = false
      while (Date.now() < overallDeadline) {
        if (options.cancelled?.()) {
          await stopSupervisedPid(pidFile)
          return { ok: false, step: "cancelled", error: "WARP setup was cancelled", retryable: true }
        }
        const remaining = overallDeadline - Date.now()
        if (await probeWarpReadyz(healthPort!, Math.max(100, Math.min(800, remaining)), fetchImpl)) {
          ready = true
          break
        }
        const elapsed = Date.now() - handshakeStarted
        const logText = readLogSince(logPath, activeLogOffset)
        if (elapsed > IO_TIMEOUT_AFTER_MS && logText.includes(IO_TIMEOUT_MARKER)) break
        await sleep(150)
      }
      if (!ready) {
        const tail = tailLogLines(logPath, 5)
        await stopSupervisedPid(pidFile)
        lastFailure = {
          ok: false,
          step: "ready",
          error: `WARP tunnel did not become ready on ${endpoint}${tail.length ? `: ${tail[tail.length - 1]}` : ""}`,
          retryable: true,
          ...(tail.length > 0 ? { logTail: tail } : {}),
        }
        log(`[warp] ${lastFailure.error}`)
        continue
      }

      const httpUrl = `http://${encodeURIComponent(httpUsername)}:${encodeURIComponent(httpPassword)}@127.0.0.1:${httpPort}`
      const socksUrl = `socks5://${encodeURIComponent(socksUsername)}:${encodeURIComponent(socksPassword)}@127.0.0.1:${socksPort}`
      const trace = await waitForWarpTrace(httpUrl, traceTimeoutMs, fetchImpl, {
        log,
        cancelled: options.cancelled,
      })
      if (options.cancelled?.()) {
        await stopSupervisedPid(pidFile)
        return { ok: false, step: "cancelled", error: "WARP setup was cancelled", retryable: true }
      }
      if (!trace.ok) {
        const tail = tailLogLines(logPath, 5)
        await stopSupervisedPid(pidFile)
        if (options.cancelled?.()) {
          return { ok: false, step: "cancelled", error: "WARP setup was cancelled", retryable: true }
        }
        lastFailure = {
          ok: false,
          step: "trace",
          error: trace.error,
          retryable: true,
          ...(tail.length > 0 ? { logTail: tail } : {}),
        }
        log(`[warp] trace failed endpoint=${endpoint}: ${trace.error}`)
        continue
      }

      if (options.cancelled?.()) {
        await stopSupervisedPid(pidFile)
        return { ok: false, step: "cancelled", error: "WARP setup was cancelled", retryable: true }
      }
      const route = await checkWarpRoute(trace.ip, { log })
      if (options.cancelled?.()) {
        await stopSupervisedPid(pidFile)
        return { ok: false, step: "cancelled", error: "WARP setup was cancelled", retryable: true }
      }
      if (!route.ok) {
        const tail = tailLogLines(logPath, 5)
        await stopSupervisedPid(pidFile)
        lastFailure = {
          ok: false,
          step: "route",
          error: route.problem.error,
          retryable: true,
          ...(tail.length > 0 ? { logTail: tail } : {}),
        }
        log(`[warp] wrong route ip=${trace.ip} kind=${route.problem.kind}`)
        return lastFailure
      }
      const rejection = reject?.(trace.ip)
      if (rejection) {
        const tail = tailLogLines(logPath, 5)
        await stopSupervisedPid(pidFile)
        lastFailure = {
          ok: false,
          step: rejection.step,
          error: rejection.error,
          retryable: true,
          ...(tail.length > 0 ? { logTail: tail } : {}),
        }
        log(`[warp] rejected ip=${trace.ip} endpoint=${endpoint} step=${rejection.step}: ${rejection.error}`)
        continue
      }

      if (promoteOnSuccess) promoteProfile(dir, tunedProfile, profile.accountPath)
      log(`[warp] ready ip=${trace.ip} endpoint=${endpoint}`)
      return {
        ok: true,
        tunedProfile,
        ...(profile.accountPath ? { accountPath: profile.accountPath } : {}),
        tunnel: {
          dir,
          configPath,
          pidFile,
          logPath,
          httpPort: httpPort!,
          socksPort: socksPort!,
          healthPort: healthPort!,
          username: `${httpUsername}:${httpPassword}`,
          password: httpPassword,
          httpUrl,
          socksUrl,
          exitIp: trace.ip,
        },
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log(`[warp] attempt threw: ${message}`)
      await stopSupervisedPid(pidFile)
      lastFailure = { ok: false, step: "setup", error: message, retryable: true }
      continue
    }
  }
  await stopSupervisedPid(pidFile)
  return lastFailure
}

export async function setupWarp(options: WarpSetupOptions = {}): Promise<WarpSetupResult> {
  const log = (line: string) => logTo(options.log, line)
  const dir = warpStateDir(options.owner)
  mkdirSync(dir, { recursive: true })
  const pidFile = join(dir, PID_FILE)
  cleanupStalePid(pidFile, dir)
  await stopSupervisedPid(pidFile)
  removePidFile(pidFile)
  await cleanupStaleRotationCandidates(dir)

  const deps = await resolveDeps(options)
  if (!deps.ok) return deps
  const cancelledResult = (): WarpSetupResult => ({
    ok: false,
    step: "cancelled",
    error: "WARP setup was cancelled",
  })
  if (options.cancelled?.()) {
    await stopSupervisedPid(pidFile)
    return cancelledResult()
  }
  const { wgcf } = deps

  const profilePath = join(dir, PROFILE_FILE)
  const accountPath = join(dir, ACCOUNT_FILE)
  const cachedProfilePath = join(dir, CACHED_PROFILE_FILE)
  const savedProfile = readProfileText(profilePath)
  const cachedProfile = readProfileText(cachedProfilePath)
  const preferredEndpoint =
    (savedProfile ? profileEndpointFromText(savedProfile) : undefined) ??
    (cachedProfile ? profileEndpointFromText(cachedProfile) : undefined)
  const candidates = warpEndpointCandidates(options, [preferredEndpoint])

  let existing: ProfileCandidate | undefined
  if (options.freshIdentity !== true) {
    if (savedProfile && existsSync(accountPath)) {
      existing = { profileText: savedProfile, label: "saved", accountPath }
    } else if (cachedProfile) {
      existing = {
        profileText: cachedProfile,
        label: "cached",
        ...(existsSync(accountPath) ? { accountPath } : {}),
      }
    } else if (existsSync(accountPath)) {
      const tag = "regen"
      const paths = tempIdentityPaths(dir, tag)
      const generated = await generateProfile(
        wgcf,
        accountPath,
        paths.profilePath,
        log,
        preferredEndpoint,
        options.cancelled,
      )
      cleanupTempIdentity(dir, tag)
      if (generated.ok) existing = { profileText: generated.profileText, label: "regenerated", accountPath }
      else if (generated.step === "cancelled" || options.cancelled?.()) {
        await stopSupervisedPid(pidFile)
        return cancelledResult()
      }
    }
  }

  let firstFailure: Failure | undefined
  if (existing) {
    const result = await tryProfileEndpoints(deps, options, dir, candidates, existing, MAX_ENDPOINT_ATTEMPTS, log)
    if (result.ok) return { ok: true, tunnel: result.tunnel }
    firstFailure = result
    if (result.step === "cancelled" || options.cancelled?.()) {
      await stopSupervisedPid(pidFile)
      return cancelledResult()
    }
  }

  // Do not seed fresh profiles with the saved endpoint: it may be the one that
  // just failed on the existing profile. Candidates still try it later.
  const fresh = await registerFreshIdentity(wgcf, dir, "fresh", log, undefined, options.cancelled)
  if (fresh.ok) {
    try {
      const result = await tryProfileEndpoints(
        deps,
        options,
        dir,
        candidates,
        { profileText: fresh.profileText, label: "fresh", accountPath: fresh.accountPath },
        MAX_ENDPOINT_ATTEMPTS,
        log,
      )
      if (result.ok) return { ok: true, tunnel: result.tunnel }
      if (result.step === "cancelled" || options.cancelled?.()) {
        await stopSupervisedPid(pidFile)
        return cancelledResult()
      }
      if (!firstFailure) firstFailure = result
    } finally {
      cleanupTempIdentity(dir, "fresh")
    }
  } else if (!existing || fresh.step === "cancelled" || options.cancelled?.()) {
    await stopSupervisedPid(pidFile)
    if (fresh.step === "cancelled" || options.cancelled?.()) return cancelledResult()
    return {
      ok: false,
      step: fresh.step,
      error: fresh.error,
      ...(fresh.retryAfterMs !== undefined ? { retryAfterMs: fresh.retryAfterMs } : {}),
    }
  }

  if (options.cancelled?.()) {
    await stopSupervisedPid(pidFile)
    return cancelledResult()
  }

  if (existing && candidates.length > attemptLimit(options, MAX_ENDPOINT_ATTEMPTS)) {
    const result = await tryProfileEndpoints(
      deps,
      options,
      dir,
      candidates,
      existing,
      Math.min(candidates.length, MAX_ENDPOINT_ATTEMPTS * 2),
      log,
    )
    if (result.ok) return { ok: true, tunnel: result.tunnel }
    if (result.step === "cancelled" || options.cancelled?.()) {
      await stopSupervisedPid(pidFile)
      return cancelledResult()
    }
    if (!firstFailure) firstFailure = result
  }

  await stopSupervisedPid(pidFile)
  const failure = firstFailure ?? { ok: false, step: "setup", error: "WARP setup failed" }
  return {
    ok: false,
    step: failure.step,
    error: failure.error,
    ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
    ...(failure.logTail && failure.logTail.length > 0 ? { logTail: failure.logTail } : {}),
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export async function stopWarp(owner = "default"): Promise<void> {
  const dir = warpStateDir(owner)
  const pidFile = join(dir, PID_FILE)
  const live = foreignLiveOwnerPid(pidFile)
  if (live) {
    writeDiag(`[warp] keep tunnel owner=${live} requested-by=${process.pid} dir-owner=${owner}`)
    return
  }
  await stopSupervisedPid(pidFile)
  removePidFile(pidFile)
  await cleanupStaleRotationCandidates(dir)
  writeDiag(`[warp] stopped owner=${owner}`)
}

export type WarpRotationOptions = WarpSetupOptions & {
  /** Current exit IP before rotation, when the current tunnel is verified. */
  readonly ipBefore?: string | null
  /** Extra identities to reject in addition to the current and burned ones. */
  readonly rejectIdentities?: ReadonlyArray<string>
}

export type WarpRotationStatus = "rotated" | "same_ip" | "unverified"

export type WarpIdentityRejection = {
  readonly step: "same-ip" | "burned"
  readonly error: string
}

/**
 * Reject a candidate WARP exit identity when it is the same canonical identity
 * as the previous one (including another address in the same IPv6 /64) or a
 * burned identity. Burned IPv6 /64 prefixes stay rejected until the daily reset.
 */
export function warpIdentityRejection(
  ipBefore: string | null | undefined,
  ipAfter: string | null | undefined,
  options: { readonly rejectIdentities?: ReadonlyArray<string>; readonly now?: number } = {},
): WarpIdentityRejection | undefined {
  const after = canonicalEgressIdentity(ipAfter)
  if (!after) return undefined
  const before = canonicalEgressIdentity(ipBefore)
  if (before && before === after) {
    const scope = isIpv6EgressIdentity(after) ? "IPv6 /64 prefix" : "address"
    return {
      step: "same-ip",
      error: `WARP returned the same egress ${scope} (${after}) as before rotation.`,
    }
  }
  const rejected = (options.rejectIdentities ?? []).some((value) => canonicalEgressIdentity(value) === after)
  if (rejected || isBurnedIp(after, options.now)) {
    const scope = isIpv6EgressIdentity(after) ? "IPv6 /64 prefix" : "address"
    const reset = isIpv6EgressIdentity(after) ? " until the daily reset (~01:05 UTC)" : ""
    return {
      step: "burned",
      error: `WARP returned a burned egress ${scope} (${after})${reset}.`,
    }
  }
  return undefined
}

/** Classify a completed WARP setup by comparing the verified exit identities. */
export function warpRotationStatus(
  ipBefore: string | null | undefined,
  ipAfter: string | null | undefined,
): WarpRotationStatus {
  if (!ipAfter || !ipBefore) return "unverified"
  const before = canonicalEgressIdentity(ipBefore)
  const after = canonicalEgressIdentity(ipAfter)
  if (!before || !after) return ipBefore === ipAfter ? "same_ip" : "rotated"
  return before === after ? "same_ip" : "rotated"
}

function rotationResult(ipBefore: string | null, tunnel: WarpTunnel, steps: string[]): WarpRotationOutcome {
  const ipAfter = tunnel.exitIp
  steps.push(`ip_after=${ipAfter}`)
  const status = warpRotationStatus(ipBefore, ipAfter)
  if (status === "unverified") return { status, ip_before: ipBefore, ip_after: ipAfter || null, steps, tunnel }
  if (status === "same_ip") {
    return { status, ip: ipAfter, ip_before: ipBefore!, ip_after: ipAfter, steps, tunnel }
  }
  return { status, ip_before: ipBefore!, ip_after: ipAfter, steps, tunnel }
}

/**
 * Decide the rotation outcome after the previous profile was restored. A
 * restored tunnel that landed on a different, non-burned identity counts as a
 * successful rotation; otherwise WARP stays on the previous connection and
 * reports why no fresh address was available.
 */
export function restoredWarpRotation(
  ipBefore: string | null,
  tunnel: WarpTunnel,
  failure: { readonly step: string; readonly error: string } | undefined,
  retryAfterMs: number | undefined,
  steps: string[],
  rejection: WarpIdentityRejection | undefined,
): WarpRotationOutcome {
  steps.push(`previous restored ip=${tunnel.exitIp}`)
  if (!rejection) {
    steps.push("previous profile has a fresh identity")
    return rotationResult(ipBefore, tunnel, steps)
  }
  const finalFailure = failure ?? { step: "setup", error: "WARP rotation failed" }
  return {
    status: "failed",
    step: finalFailure.step,
    error: `Could not get a new WARP address (${finalFailure.error}). The previous WARP connection is still on.`,
    ip_before: ipBefore,
    steps,
    tunnel,
    keptPrevious: true,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  }
}

export async function rotateWarp(options: WarpRotationOptions = {}): Promise<WarpRotationOutcome> {
  const log = (line: string) => logTo(options.log, line)
  const steps: string[] = []
  const step = (line: string) => {
    steps.push(line)
    log(`[warp] ${line}`)
  }
  const dir = warpStateDir(options.owner)
  mkdirSync(dir, { recursive: true })
  const pidFile = join(dir, PID_FILE)
  const profilePath = join(dir, PROFILE_FILE)
  const accountPath = join(dir, ACCOUNT_FILE)
  const cachedProfilePath = join(dir, CACHED_PROFILE_FILE)
  await cleanupStaleRotationCandidates(dir)
  const hadLiveTunnel = (() => {
    const record = readPidRecord(pidFile)
    return record !== undefined && record.childPid > 0 && isAlive(record.childPid)
  })()

  let ipBefore = options.ipBefore ?? null
  if (ipBefore === null && existsSync(pidFile)) {
    const record = readPidRecord(pidFile)
    const configPath = join(dir, CONFIG_FILE)
    if (record && existsSync(configPath)) {
      const parsed = parseConfig(configPath)
      if (parsed) {
        const trace = await waitForWarpTrace(
          `http://${parsed.httpUser}:${parsed.httpPass}@127.0.0.1:${parsed.httpPort}`,
          options.traceTimeoutMs ?? TRACE_VERIFY_TIMEOUT_MS,
          options.probeFetch ?? rawFetch(),
          { log, cancelled: options.cancelled },
        )
        if (trace.ok) ipBefore = trace.ip
        if (options.cancelled?.()) {
          return {
            status: "failed",
            step: "cancelled",
            error: "WARP rotation was cancelled",
            ip_before: ipBefore,
            steps,
            ...(hadLiveTunnel ? { keptPrevious: true } : {}),
          }
        }
      }
    }
  }
  step(`ip_before=${ipBefore ?? "unknown"}`)

  const deps = await resolveDeps(options)
  if (!deps.ok) {
    step(`setup failed step=${deps.step} error=${deps.error}`)
    return {
      status: "failed",
      step: deps.step,
      error: deps.error,
      ip_before: ipBefore,
      steps,
      ...(hadLiveTunnel ? { keptPrevious: true } : {}),
    }
  }
  const cancelledOutcome = (keptPrevious = false): WarpRotationOutcome => ({
    status: "failed",
    step: "cancelled",
    error: "WARP rotation was cancelled",
    ip_before: ipBefore,
    steps,
    ...(hadLiveTunnel && keptPrevious ? { keptPrevious: true } : {}),
  })
  if (options.cancelled?.()) return cancelledOutcome(true)
  const { wgcf } = deps

  const savedProfile = readProfileText(profilePath)
  const cachedProfile = readProfileText(cachedProfilePath)
  const previous: ProfileCandidate | undefined =
    savedProfile && existsSync(accountPath)
      ? { profileText: savedProfile, label: "previous", accountPath }
      : cachedProfile
        ? {
            profileText: cachedProfile,
            label: "cached",
            ...(existsSync(accountPath) ? { accountPath } : {}),
          }
        : savedProfile
          ? { profileText: savedProfile, label: "previous" }
          : undefined
  const preferredEndpoint =
    (previous ? profileEndpointFromText(previous.profileText) : undefined) ??
    (savedProfile ? profileEndpointFromText(savedProfile) : undefined) ??
    (cachedProfile ? profileEndpointFromText(cachedProfile) : undefined)
  // Keep the saved endpoint first when restoring a working profile, but let
  // rotation start with a randomized Anycast endpoint (Cloudflare's Anycast
  // still routes it to the nearest colo) instead of pinning the same ingress
  // endpoint on every hop.
  const restoreCandidates = warpEndpointCandidates(options, [preferredEndpoint])
  const rotationCandidates = warpEndpointCandidates(options, [])
  const rejectIdentity = (ip: string) =>
    warpIdentityRejection(ipBefore, ip, { rejectIdentities: options.rejectIdentities })

  let firstFailure: Failure | undefined
  let identityFailure: Failure | undefined
  let retryAfterMs: number | undefined
  let skippedBackoff = 0
  const isIdentityFailure = (failure: Failure) => failure.step === "same-ip" || failure.step === "burned"
  let rekeyed = false
  let lastRotated: ProfileCandidate | undefined
  const rotatePaths = tempIdentityPaths(dir, "rotate")
  const oldAlive = (): boolean => {
    const record = readPidRecord(pidFile)
    return record !== undefined && record.childPid > 0 && isAlive(record.childPid)
  }
  const keptPrevious = () => hadLiveTunnel && oldAlive()
  const cleanupCandidate = async (tag: string): Promise<void> => {
    const paths = rotationCandidatePaths(dir, tag)
    await stopSupervisedPid(paths.pidFile)
    removePidFile(paths.pidFile)
    rmSync(paths.configPath, { force: true })
    rmSync(paths.profilePath, { force: true })
    rmSync(paths.logPath, { force: true })
  }
  const runCandidate = async (
    tag: string,
    profile: ProfileCandidate,
  ): Promise<ProfileEndpointSuccess | Failure> => {
    const paths = rotationCandidatePaths(dir, tag)
    try {
      rmSync(paths.configPath, { force: true })
      rmSync(paths.profilePath, { force: true })
      rmSync(paths.logPath, { force: true })
      rmSync(paths.pidFile, { force: true })
    } catch {
      /* best effort before a fresh attempt */
    }
    const result = await tryProfileEndpoints(
      deps,
      options,
      dir,
      rotationCandidates,
      profile,
      ROTATION_ENDPOINT_ATTEMPTS,
      log,
      rejectIdentity,
      {
        configPath: paths.configPath,
        profilePath: paths.profilePath,
        pidFile: paths.pidFile,
        logPath: paths.logPath,
        cleanupPidFiles: [pidFile],
        promoteOnSuccess: false,
      },
    )
    if (!result.ok) {
      await cleanupCandidate(tag)
      return result
    }
    const record = readPidRecord(paths.pidFile)
    if (!record || record.childPid <= 0 || !isAlive(record.childPid)) {
      await cleanupCandidate(tag)
      return {
        ok: false,
        step: "start",
        error: `WARP ${tag} candidate verified but its pid record is missing or stale`,
        retryable: true,
      }
    }
    return result
  }
  const adoptCandidate = async (tag: string, result: ProfileEndpointSuccess): Promise<WarpRotationOutcome> => {
    const paths = rotationCandidatePaths(dir, tag)
    if (options.cancelled?.()) {
      await cleanupCandidate(tag)
      return cancelledOutcome(true)
    }
    // The candidate is verified on its own loopback ports and files. Only now
    // stop the previous tunnel and publish the winner to the fixed paths.
    step("stop current tunnel")
    await stopSupervisedPid(pidFile)
    removePidFile(pidFile)
    const activeProfilePath = join(dir, ACTIVE_PROFILE_FILE)
    try {
      writeFileSync(activeProfilePath, result.tunedProfile, { encoding: "utf8", mode: 0o600 })
      const candidateConfig = readFileSync(paths.configPath, "utf8")
      const fixedConfig = candidateConfig.replace(/^WGConfig = .*$/m, `WGConfig = ${activeProfilePath}`)
      writeFileSync(join(dir, CONFIG_FILE), fixedConfig, { encoding: "utf8", mode: 0o600 })
      promoteProfile(dir, result.tunedProfile, result.accountPath)
    } catch (error) {
      // The candidate is still serving; failing to rewrite the fixed config
      // must not pretend the old tunnel is still the active one.
      step(`promote config error=${error instanceof Error ? error.message : String(error)}`)
      await cleanupCandidate(tag)
      return {
        status: "failed",
        step: "promote",
        error: `Could not publish the verified WARP profile: ${error instanceof Error ? error.message : String(error)}`,
        ip_before: ipBefore,
        steps,
      }
    }
    try {
      if (existsSync(paths.pidFile)) {
        rmSync(pidFile, { force: true })
        renameSync(paths.pidFile, pidFile)
      }
    } catch (error) {
      const record = readPidRecord(paths.pidFile)
      if (record) {
        try {
          writePidRecord(pidFile, record)
          rmSync(paths.pidFile, { force: true })
        } catch {
          /* keep the candidate pid path so the supervisor can still stop it */
        }
      }
      step(`candidate pid swap error=${error instanceof Error ? error.message : String(error)}`)
    }
    return rotationResult(
      ipBefore,
      { ...result.tunnel, configPath: join(dir, CONFIG_FILE), pidFile },
      steps,
    )
  }
  const handleFailure = async (tag: string, result: Failure): Promise<WarpRotationOutcome | undefined> => {
    if (result.step === "cancelled" || options.cancelled?.()) {
      await cleanupCandidate(tag)
      return cancelledOutcome(true)
    }
    firstFailure ??= result
    if (isIdentityFailure(result)) identityFailure ??= result
    if (result.retryAfterMs !== undefined) retryAfterMs ??= result.retryAfterMs
    step(`${tag} profile failed step=${result.step} error=${result.error}`)
    return undefined
  }

  try {
    // Fresh registration is the primary path: a new WARP identity is what
    // actually yields a new exit prefix, while re-enrolling a device key on
    // the existing account often stays on the same /64 (and costs a fresh
    // candidate attempt). Register BEFORE stopping the live tunnel or replacing
    // the saved profile: a 429 or outage keeps the working tunnel alive
    // instead of dropping WARP.
    let freshRegistered = false
    skippedBackoff = options.skipFreshRegistration === true ? registrationBackoffRemaining(dir) : 0
    if (options.skipFreshRegistration === true) {
      step(
        skippedBackoff > 0
          ? `fresh registration skipped reason=registration-backoff remaining_ms=${skippedBackoff}`
          : "fresh registration skipped reason=recovery-bypass",
      )
    } else {
      step("register fresh wgcf identity")
      // Do not re-seed the just-failed preferred endpoint into fresh/backup
      // profiles; endpoint candidates still cover the saved endpoint later.
      const fresh = await registerFreshIdentity(wgcf, dir, "fresh", log, undefined, options.cancelled)
      if ((!fresh.ok && fresh.step === "cancelled") || options.cancelled?.()) {
        cleanupTempIdentity(dir, "fresh")
        return cancelledOutcome(keptPrevious())
      }
      if (!fresh.ok) {
        cleanupTempIdentity(dir, "fresh")
        step(`register failed step=${fresh.step} error=${fresh.error}`)
        firstFailure ??= {
          ok: false,
          step: fresh.step,
          error: fresh.error,
          ...(fresh.retryAfterMs !== undefined ? { retryAfterMs: fresh.retryAfterMs } : {}),
        }
        if (fresh.retryAfterMs !== undefined) retryAfterMs ??= fresh.retryAfterMs
      } else {
        freshRegistered = true
        const freshResult = await runCandidate("fresh", {
          profileText: fresh.profileText,
          label: "fresh",
          accountPath: fresh.accountPath,
        })
        if (freshResult.ok) return await adoptCandidate("fresh", freshResult)
        const freshStopped = await handleFailure("fresh", freshResult)
        if (freshStopped) return freshStopped

        step("register backup wgcf identity")
        const backup = await registerFreshIdentity(wgcf, dir, "backup", log, undefined, options.cancelled)
        if ((!backup.ok && backup.step === "cancelled") || options.cancelled?.()) {
          cleanupTempIdentity(dir, "backup")
          return cancelledOutcome(keptPrevious())
        }
        if (backup.ok) {
          try {
            const backupResult = await runCandidate("backup", {
              profileText: backup.profileText,
              label: "backup",
              accountPath: backup.accountPath,
            })
            if (backupResult.ok) return await adoptCandidate("backup", backupResult)
            const backupStopped = await handleFailure("backup", backupResult)
            if (backupStopped) return backupStopped
          } finally {
            cleanupTempIdentity(dir, "backup")
          }
        } else {
          if (backup.retryAfterMs !== undefined) retryAfterMs ??= backup.retryAfterMs
          step(`backup register failed step=${backup.step} error=${backup.error}`)
        }
      }
    }

    if (options.cancelled?.()) return cancelledOutcome(keptPrevious())

    // In-place key rotation is only a fallback when fresh registration was
    // skipped (backoff/recovery bypass) or failed. Like `warp-cli tunnel
    // rotate-keys`, it enrolls a fresh device key on the existing registration
    // and can still yield a new /64 while registration is rate-limited.
    const previousAccountText =
      previous?.accountPath && existsSync(previous.accountPath)
        ? readFileSync(previous.accountPath, "utf8")
        : undefined
    const canRekey = !!previousAccountText && parseWgcfAccount(previousAccountText) !== undefined
    if (canRekey && !freshRegistered) {
      if (LarpcodeSettings.resolved().warpUpstreamProxy) {
        log("[warp] skipping in-place key rotation while warpUpstreamProxy is configured")
      } else {
        let accountText = previousAccountText!
        for (let attempt = 1; attempt <= MAX_IN_PLACE_KEY_ROTATIONS; attempt++) {
          if (options.cancelled?.()) return cancelledOutcome(keptPrevious())
          step(attempt === 1 ? "rotate wgcf device key" : `rotate wgcf device key attempt=${attempt}`)
          const lock = await acquireRegistrationLock(dir)
          if (!lock.ok) {
            log(`[warp] registration lock busy during key rotation: ${lock.error}`)
            step(`device key rotation skipped step=register error=${lock.error}`)
            break
          }
          let rotated:
            | { ok: true; accountText: string; privateKey: string; publicKey: string }
            | Failure
          try {
            if (options.cancelled?.()) return cancelledOutcome(keptPrevious())
            rotated = await rotateWgcfAccountKey(accountText, {
              fetchImpl: options.keyRotateFetch,
              cancelled: options.cancelled,
              log,
            })
            if (rotated.ok) {
              rmSync(rotatePaths.profilePath, { force: true })
              writeFileSync(rotatePaths.accountPath, rotated.accountText, { encoding: "utf8", mode: 0o600 })
            }
          } catch (error) {
            rotated = {
              ok: false,
              step: "key-rotate",
              error: error instanceof Error ? error.message : String(error),
            }
          } finally {
            lock.release()
          }
          if (!rotated.ok) {
            if (rotated.step === "cancelled" || options.cancelled?.()) return cancelledOutcome(keptPrevious())
            step(`device key rotation failed step=${rotated.step} error=${rotated.error}`)
            break
          }
          rekeyed = true
          accountText = rotated.accountText
          const generated = await generateProfile(
            wgcf,
            rotatePaths.accountPath,
            rotatePaths.profilePath,
            log,
            preferredEndpoint,
            options.cancelled,
          )
          if (!generated.ok) {
            if (generated.step === "cancelled" || options.cancelled?.()) return cancelledOutcome(keptPrevious())
            step(`rotated profile generation failed step=${generated.step} error=${generated.error}`)
            break
          }
          lastRotated = {
            profileText: generated.profileText,
            label: "rotated-key",
            accountPath: rotatePaths.accountPath,
          }
          const rotatedResult = await runCandidate("rotated", lastRotated)
          if (rotatedResult.ok) return await adoptCandidate("rotated", rotatedResult)
          const rotatedStopped = await handleFailure("rotated", rotatedResult)
          if (rotatedStopped) return rotatedStopped
          // Another key rotation only makes sense when the identity itself was
          // rejected; a network/config failure will not be fixed by a new key.
          if (!isIdentityFailure(rotatedResult)) break
        }
      }
    }

    if (options.cancelled?.()) return cancelledOutcome(keptPrevious())
    // After a successful in-place key rotation the old account key is no
    // longer valid server-side, so restore the latest rotated profile instead.
    const restoreProfile = rekeyed && lastRotated ? lastRotated : previous
    if (restoreProfile && (rekeyed || !oldAlive())) {
      const restoredRotated = rekeyed && lastRotated !== undefined
      step(restoredRotated ? "restore rotated profile" : "restore previous profile")
      const candidates = restoredRotated ? rotationCandidates : restoreCandidates
      const restored = await tryProfileEndpoints(deps, options, dir, candidates, restoreProfile, 3, log)
      if (restored.ok) {
        const restoredRejection = rejectIdentity(restored.tunnel.exitIp)
        return restoredWarpRotation(
          ipBefore,
          restored.tunnel,
          identityFailure ?? firstFailure,
          retryAfterMs,
          steps,
          restoredRejection,
        )
      }
      if (restored.step === "cancelled" || options.cancelled?.()) return cancelledOutcome(keptPrevious())
      if (restored.retryAfterMs !== undefined) retryAfterMs ??= restored.retryAfterMs
      step(
        `${restoredRotated ? "rotated" : "previous"} profile failed step=${restored.step} error=${restored.error}`,
      )
    }
  } finally {
    cleanupTempIdentity(dir, "fresh")
    cleanupTempIdentity(dir, "rotate")
  }

  const failure = identityFailure ?? firstFailure
  const skippedFailure =
    skippedBackoff > 0
      ? {
          step: "register",
          error: `Fresh WARP registration is cooling down after Cloudflare rate limiting; try again in ${Math.max(1, Math.ceil(skippedBackoff / 60_000))} min.`,
          retryAfterMs: skippedBackoff,
        }
      : undefined
  const retry = retryAfterMs ?? failure?.retryAfterMs ?? skippedFailure?.retryAfterMs
  const kept = hadLiveTunnel && oldAlive()
  if (!kept) await stopSupervisedPid(pidFile)
  return {
    status: "failed",
    step: failure?.step ?? skippedFailure?.step ?? "setup",
    error: failure?.error ?? skippedFailure?.error ?? "WARP rotation failed",
    ip_before: ipBefore,
    steps,
    ...(retry !== undefined ? { retryAfterMs: retry } : {}),
    ...(kept ? { keptPrevious: true } : {}),
  }
}

function parseConfig(path: string):
  | { httpPort: number; httpUser: string; httpPass: string; socksPort: number }
  | undefined {
  try {
    const text = readFileSync(path, "utf8")
    const section = (name: string) => {
      const re = new RegExp(`\\[${name}\\]\\s*([\\s\\S]*?)(?=\\n\\[|$)`)
      return re.exec(text)?.[1] ?? ""
    }
    const value = (block: string, key: string) =>
      new RegExp(`^\\s*${key}\\s*=\\s*(.+)$`, "m").exec(block)?.[1]?.trim()
    const http = section("http")
    const socks = section("Socks5")
    const httpPort = Number(value(http, "BindAddress")?.split(":")[1])
    const socksPort = Number(value(socks, "BindAddress")?.split(":")[1])
    const httpUser = value(http, "Username")
    const httpPass = value(http, "Password")
    if (!httpPort || !socksPort || !httpUser || !httpPass) return undefined
    return { httpPort, httpUser, httpPass, socksPort }
  } catch {
    return undefined
  }
}

export const WARP_VERSIONS = { wireproxy: WIREPROXY_VERSION, wgcf: WGCF_VERSION } as const
