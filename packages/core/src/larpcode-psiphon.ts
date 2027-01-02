export * as LarpcodePsiphon from "./larpcode-psiphon.js"

// Psiphon tunnel for Hybrid egress. Mirrors the reference engine: use the
// official Psiphon app's local HTTP proxy when it is running, otherwise run a
// supervised psiphon-tunnel-core with the public client bootstrap values.

import { spawnSync } from "node:child_process"
import { createConnection, createServer } from "node:net"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { findPsiphon } from "@opencode/util/larpcode-dependencies"
import { larpcodeDataDir, rawFetch, sleep, writeDiag } from "@opencode/util/larpcode-egress-state"
import {
  cleanupStalePid,
  readPidRecord,
  removePidFile,
  spawnSupervisor,
  stopSupervisedPid,
  tailLogLines,
  type SupervisorSpec,
} from "@opencode/util/larpcode-egress-supervisor"
import { isPidAlive } from "@opencode/util/larpcode-egress-state"
import { parseIpifyIp, parseTorTraceIp } from "./larpcode-tor.js"

export const PSIPHON_CONNECT_TIMEOUT_MS = 60_000
const CLIENT_VERSION = "45"
const PROPAGATION_CHANNEL_ID = "92AACC5BABE0944C"
const SPONSOR_ID = "1BC527D3D09985CF"
const REMOTE_SERVER_LIST_SIGNATURE_PUBLIC_KEY =
  "MIICIDANBgkqhkiG9w0BAQEFAAOCAg0AMIICCAKCAgEAt7Ls+/39r+T6zNW7GiVpJfzq/xvL9SBH5rIFnk0RXYEYavax3WS6HOD35eTAqn8AniOwiH+DOkvgSKF2caqk/y1dfq47Pdymtwzp9ikpB1C5OfAysXzBiwVJlCdajBKvBZDerV1cMvRzCKvKwRmvDmHgphQQ7WfXIGbRbmmk6opMBh3roE42KcotLFtqp0RRwLtcBRNtCdsrVsjiI1Lqz/lH+T61sGjSjQ3CHMuZYSQJZo/KrvzgQXpkaCTdbObxHqb6/+i1qaVOfEsvjoiyzTxJADvSytVtcTjijhPEV6XskJVHE1Zgl+7rATr/pDQkw6DPCNBS1+Y6fy7GstZALQXwEDN/qhQI9kWkHijT8ns+i1vGg00Mk/6J75arLhqcodWsdeG/M/moWgqQAnlZAGVtJI1OgeF5fsPpXu4kctOfuZlGjVZXQNW34aOzm8r8S0eVZitPlbhcPiR4gT/aSMz/wd8lZlzZYsje/Jr8u/YtlwjjreZrGRmG8KMOzukV3lLmMppXFMvl4bxv6YFEmIuTsOhbLTwFgh7KYNjodLj/LsqRVfwz31PgWQFTEPICV7GCvgVlPRxnofqKSjgTWI4mxDhBpVcATvaoBl1L/6WLbFvBsoAUBItWwctO2xalKxF5szhGm8lccoc5MZr8kfE0uxMgsxz4er68iCID+rsCAQM="
const SERVER_ENTRY_SIGNATURE_PUBLIC_KEY = "sHuUVTWaRyh5pZwy4UguSgkwmBe0EHtJJkoF5WrxmvA="
const REMOTE_SERVER_LIST_URLS: ReadonlyArray<readonly [string, number, boolean]> = [
  ["aHR0cHM6Ly9zMy5hbWF6b25hd3MuY29tL3BzaXBob24vd2ViL21qcjQtcDIzci1wdXdsL3NlcnZlcl9saXN0X2NvbXByZXNzZWQ=", 0, false],
  ["aHR0cHM6Ly93d3cucmFjZWVnZ3V4ZGFzLmNvbS93ZWIvbWpyNC1wMjNyLXB1d2wvc2VydmVyX2xpc3RfY29tcHJlc3NlZA==", 2, true],
  ["aHR0cHM6Ly93d3cuc3lzdGVtc2FmYXJpdW5pdmVyc2l0eWRlYnQuY29tL3dlYi9tanI0LXAyM3ItcHV3bC9zZXJ2ZXJfbGlzdF9jb21wcmVzc2Vk", 2, true],
  ["aHR0cHM6Ly93d3cuYmxvZ3NmbWNhbmNlcmNpdGl6ZW4uY29tL3dlYi9tanI0LXAyM3ItcHV3bC9zZXJ2ZXJfbGlzdF9jb21wcmVzc2Vk", 2, true],
]
const OBFUSCATED_SERVER_LIST_ROOT_URLS: ReadonlyArray<readonly [string, number, boolean]> = [
  ["aHR0cHM6Ly9zMy5hbWF6b25hd3MuY29tL3BzaXBob24vd2ViL21qcjQtcDIzci1wdXdsL29zbA==", 0, false],
  ["aHR0cHM6Ly93d3cucmFjZWVnZ3V4ZGFzLmNvbS93ZWIvbWpyNC1wMjNyLXB1d2wvb3Ns", 2, true],
  ["aHR0cHM6Ly93d3cuc3lzdGVtc2FmYXJpdW5pdmVyc2l0eWRlYnQuY29tL3dlYi9tanI0LXAyM3ItcHV3bC9vc2w=", 2, true],
  ["aHR0cHM6Ly93d3cuYmxvZ3NmbWNhbmNlcmNpdGl6ZW4uY29tL3dlYi9tanI0LXAyM3ItcHV3bC9vc2w=", 2, true],
]
export const PSIPHON_REGIONS: readonly string[] = [
  "AT", "AU", "BE", "BR", "CA", "CH", "CZ", "DE", "DK", "ES", "FI", "FR", "GB", "HK", "IE", "IN",
  "IT", "JP", "KR", "MX", "NL", "NO", "NZ", "PL", "RO", "RS", "SE", "SG", "SK", "US", "ZA",
]
export const PSIPHON_MISSING_MESSAGE =
  "Psiphon is not running: start the Psiphon app, or put your own psiphon-tunnel-core.exe in %LOCALAPPDATA%\\Programs\\Psiphon3, on PATH, or set OPENCODE_PSIPHON_CORE."
export const PSIPHON_APP_OWN_EXIT_MESSAGE =
  "The Psiphon app picks its own exit: change the region in the app to get a new IP."

export type PsiphonTunnel = {
  readonly dir: string
  readonly configPath: string
  readonly pidFile: string
  readonly logPath: string
  readonly httpPort: number
  readonly httpUrl: string
  readonly exitIp: string
  readonly region?: string
  readonly usingApp?: boolean
}

export type PsiphonSetupResult =
  | { ok: true; tunnel: PsiphonTunnel }
  | { ok: false; step: string; error: string; logTail?: string[] }

export type PsiphonRotationOutcome =
  | { status: "rotated"; ip_before: string; ip_after: string; steps: string[]; tunnel: PsiphonTunnel }
  | { status: "same_ip"; ip: string; ip_before: string; ip_after: string; steps: string[]; tunnel: PsiphonTunnel }
  | { status: "unverified"; ip_before: string | null; ip_after: string | null; steps: string[]; tunnel: PsiphonTunnel }
  | { status: "failed"; step: string; error: string; ip_before?: string | null; steps: string[] }

export type PsiphonSetupOptions = {
  readonly owner?: string
  readonly log?: (line: string) => void
  readonly onInstalling?: (info: { id: string; name: string; version: string } | undefined) => void
  readonly cancelled?: () => boolean
  readonly readyTimeoutMs?: number
  readonly skipDependencies?: boolean
  readonly region?: string
  /** Test seam: override the exit-IP probe through the local HTTP proxy. */
  readonly probeExitIp?: (httpUrl: string, timeoutMs: number) => Promise<string | undefined>
  readonly appPort?: () => Promise<number | undefined>
}

function logLine(options: { log?: (line: string) => void }, line: string): void {
  if (options.log) options.log(line)
  else writeDiag(line)
}

export function psiphonStateDir(owner = "default"): string {
  return join(larpcodeDataDir(), "egress", owner, "psiphon")
}

export function parsePsiphonAppPort(text: string): number | undefined {
  const key = "http=127.0.0.1:"
  const at = text.indexOf(key)
  if (at === -1) return undefined
  const rest = text.slice(at + key.length)
  const match = /^\d+/.exec(rest)
  if (!match) return undefined
  const port = Number(match[0])
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined
}

function tcpListening(port: number, timeoutMs = 150): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port })
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeAllListeners()
      socket.destroy()
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    socket.once("connect", () => finish(true))
    socket.once("error", () => finish(false))
  })
}

function queryPsiphonAppPort(): number | undefined {
  if (process.platform !== "win32") return undefined
  try {
    const result = spawnSync("reg", ["query", "HKCU\\Software\\Psiphon3", "/v", "PsiphonProxyInfo"], {
      encoding: "utf8",
      timeout: 3_000,
      windowsHide: true,
    })
    if (result.status !== 0) return undefined
    return parsePsiphonAppPort(`${result.stdout ?? ""}\n${result.stderr ?? ""}`)
  } catch {
    return undefined
  }
}

async function psiphonAppPort(options: PsiphonSetupOptions): Promise<number | undefined> {
  const port = options.appPort ? await options.appPort() : queryPsiphonAppPort()
  if (!port) return undefined
  return (await tcpListening(port)) ? port : undefined
}

export function parseProxyExitIp(body: string): string | undefined {
  return parseTorTraceIp(body) ?? parseIpifyIp(body)
}

/** Query the exit IP through a local HTTP proxy: Cloudflare trace, then ipify. */
export async function probeExitIpThrough(httpUrl: string, timeoutMs = 15_000): Promise<string | undefined> {
  const deadline = Date.now() + Math.max(250, timeoutMs)
  const targets: Array<{ url: string; parse: (body: string) => string | undefined }> = [
    { url: "https://www.cloudflare.com/cdn-cgi/trace", parse: parseTorTraceIp },
    { url: "https://api.ipify.org/", parse: parseIpifyIp },
  ]
  for (let index = 0; index < targets.length; index++) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    const target = targets[index]!
    const budget = Math.max(250, Math.floor(remaining / (targets.length - index)))
    try {
      const response = await rawFetch()(target.url, {
        method: "GET",
        proxy: httpUrl,
        signal: AbortSignal.timeout(budget),
        headers: { accept: "*/*" },
      } as RequestInit)
      if (!response.ok) continue
      const ip = target.parse(await response.text())
      if (ip) return ip
    } catch {
      /* try the next independent endpoint */
    }
  }
  return undefined
}

export function buildPsiphonConfig(options: {
  dataDir: string
  httpPort: number
  region?: string
}): Record<string, unknown> {
  const entries = (list: ReadonlyArray<readonly [string, number, boolean]>) =>
    list.map(([URL, OnlyAfterAttempts, SkipVerify]) => ({ URL, OnlyAfterAttempts, SkipVerify }))
  const config: Record<string, unknown> = {
    ClientPlatform: "Windows",
    ClientVersion: CLIENT_VERSION,
    PropagationChannelId: PROPAGATION_CHANNEL_ID,
    SponsorId: SPONSOR_ID,
    RemoteServerListURLs: entries(REMOTE_SERVER_LIST_URLS),
    ObfuscatedServerListRootURLs: entries(OBFUSCATED_SERVER_LIST_ROOT_URLS),
    RemoteServerListSignaturePublicKey: REMOTE_SERVER_LIST_SIGNATURE_PUBLIC_KEY,
    ServerEntrySignaturePublicKey: SERVER_ENTRY_SIGNATURE_PUBLIC_KEY,
    DataRootDirectory: options.dataDir,
    EmitDiagnosticNotices: true,
    UseIndistinguishableTLS: true,
    DisableTactics: false,
    LocalHttpProxyPort: options.httpPort,
    DisableLocalHttpProxy: false,
    LocalSocksProxyPort: 0,
    DisableLocalSocksProxy: true,
  }
  const region = (options.region ?? "").trim().toUpperCase()
  if (region) config.EgressRegion = region
  return config
}

function configuredRegion(): string {
  return (
    process.env.LARPCODE_PSIPHON_REGION ??
    process.env.OPENCODE_PSIPHON_REGION ??
    ""
  )
    .trim()
    .toUpperCase()
}

function lastRegionPath(owner: string): string {
  return join(psiphonStateDir(owner), "last-region.txt")
}

function readLastRegion(owner: string): string {
  try {
    return readFileSync(lastRegionPath(owner), "utf8").trim()
  } catch {
    return ""
  }
}

function writeLastRegion(owner: string, region: string): void {
  try {
    const path = lastRegionPath(owner)
    if (!region) rmSync(path, { force: true })
    else writeFileSync(path, region, { encoding: "utf8", mode: 0o600 })
  } catch {
    /* best effort */
  }
}

export function nextPsiphonRegion(previous: string, configured = configuredRegion()): string {
  const fixed = configured.trim().toUpperCase()
  if (fixed) return fixed
  const pool = PSIPHON_REGIONS.filter((region) => region !== previous)
  if (pool.length === 0) return ""
  const index = Math.floor(Math.random() * pool.length)
  return pool[Math.min(index, pool.length - 1)]!
}

function pickFreePort(): Promise<number> {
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

function tunnelPath(owner: string): string {
  return join(psiphonStateDir(owner), "tunnel.json")
}

function readTunnel(owner: string): PsiphonTunnel | undefined {
  try {
    const raw = JSON.parse(readFileSync(tunnelPath(owner), "utf8")) as PsiphonTunnel
    if (!raw || typeof raw.httpUrl !== "string" || typeof raw.httpPort !== "number") return undefined
    return raw
  } catch {
    return undefined
  }
}

function writeTunnel(owner: string, tunnel: PsiphonTunnel): void {
  try {
    writeFileSync(tunnelPath(owner), JSON.stringify(tunnel), { encoding: "utf8", mode: 0o600 })
  } catch {
    /* best effort */
  }
}

function cancelledResult(): PsiphonSetupResult {
  return { ok: false, step: "cancelled", error: "Psiphon setup was cancelled" }
}

export async function setupPsiphon(options: PsiphonSetupOptions = {}): Promise<PsiphonSetupResult> {
  const owner = options.owner ?? "default"
  const cancelled = () => options.cancelled?.() === true
  const probe = options.probeExitIp ?? probeExitIpThrough
  const log = (line: string) => logLine(options, line)
  if (cancelled()) return cancelledResult()
  const dir = psiphonStateDir(owner)
  mkdirSync(dir, { recursive: true })
  const configPath = join(dir, "psiphon.config.json")
  const pidFile = join(dir, "psiphon.pid")
  const logPath = join(dir, "psiphon.log")
  const region = (options.region ?? "").trim().toUpperCase()

  // The person's own running app comes first; it picks its own region.
  const appPort = await psiphonAppPort(options)
  if (cancelled()) return cancelledResult()
  if (appPort) {
    const httpUrl = `http://127.0.0.1:${appPort}`
    const ip = await probe(httpUrl, 15_000)
    if (cancelled()) return cancelledResult()
    if (ip) {
      await stopPsiphon(owner)
      if (cancelled()) return cancelledResult()
      const tunnel: PsiphonTunnel = {
        dir,
        configPath,
        pidFile,
        logPath,
        httpPort: appPort,
        httpUrl,
        exitIp: ip,
        usingApp: true,
      }
      writeTunnel(owner, tunnel)
      log(`[psiphon] using app port=${appPort} ip=${ip}`)
      return { ok: true, tunnel }
    }
  }

  // Reuse a warm supervised core when its port still answers.
  const warm = readTunnel(owner)
  if (warm && !warm.usingApp) {
    const record = readPidRecord(pidFile)
    if (record && record.childPid > 0 && isPidAlive(record.childPid) && (await tcpListening(warm.httpPort))) {
      const ip = await probe(warm.httpUrl, 10_000)
      if (cancelled()) return cancelledResult()
      if (ip) {
        const tunnel = { ...warm, exitIp: ip, ...(region ? { region } : {}) }
        writeTunnel(owner, tunnel)
        log(`[psiphon] reusing warm core ip=${ip}`)
        return { ok: true, tunnel }
      }
    }
  }
  await stopSupervisedPid(pidFile)
  removePidFile(pidFile)
  if (cancelled()) return cancelledResult()

  const binary = findPsiphon()
  if (!binary) return { ok: false, step: "dependency", error: PSIPHON_MISSING_MESSAGE }
  if (cancelled()) return cancelledResult()

  const httpPort = await pickFreePort()
  if (!httpPort) return { ok: false, step: "ports", error: "Could not allocate Psiphon loopback port" }
  const config = buildPsiphonConfig({ dataDir: dir, httpPort, region })
  try {
    writeFileSync(configPath, JSON.stringify(config), { encoding: "utf8", mode: 0o600 })
  } catch (error) {
    return { ok: false, step: "config", error: `Psiphon config: ${error instanceof Error ? error.message : String(error)}` }
  }
  const httpUrl = `http://127.0.0.1:${httpPort}`
  const spec: SupervisorSpec = {
    kind: "psiphon",
    binary,
    args: ["-config", configPath, "-formatNotices"],
    configPath,
    parentPid: process.pid,
    pidFile,
    logPath,
  }
  rmSync(pidFile, { force: true })
  writeFileSync(logPath, "", { encoding: "utf8", mode: 0o600 })
  cleanupStalePid(pidFile, dir)
  log(`[psiphon] starting region=${region || "best"}`)
  spawnSupervisor(spec)

  const deadline = Date.now() + (options.readyTimeoutMs ?? PSIPHON_CONNECT_TIMEOUT_MS)
  let lastProbe = 0
  let seenChild = false
  while (Date.now() < deadline) {
    if (cancelled()) {
      await stopSupervisedPid(pidFile)
      removePidFile(pidFile)
      return cancelledResult()
    }
    const record = readPidRecord(pidFile)
    if (record && record.childPid > 0) {
      seenChild = true
      if (!isPidAlive(record.childPid)) {
        const tail = tailLogLines(logPath, 5)
        await stopSupervisedPid(pidFile)
        removePidFile(pidFile)
        return { ok: false, step: "start", error: "Psiphon exited before connecting.", ...(tail.length ? { logTail: tail } : {}) }
      }
    } else if (seenChild) {
      const tail = tailLogLines(logPath, 5)
      await stopSupervisedPid(pidFile)
      removePidFile(pidFile)
      return { ok: false, step: "start", error: "Psiphon exited before connecting.", ...(tail.length ? { logTail: tail } : {}) }
    }
    if ((await tcpListening(httpPort)) && Date.now() - lastProbe >= 2_000) {
      lastProbe = Date.now()
      const remaining = Math.max(500, Math.min(15_000, deadline - Date.now()))
      const ip = await probe(httpUrl, remaining)
      if (cancelled()) {
        await stopSupervisedPid(pidFile)
        removePidFile(pidFile)
        return cancelledResult()
      }
      if (ip) {
        const tunnel: PsiphonTunnel = {
          dir,
          configPath,
          pidFile,
          logPath,
          httpPort,
          httpUrl,
          exitIp: ip,
          ...(region ? { region } : {}),
        }
        writeTunnel(owner, tunnel)
        if (region) writeLastRegion(owner, region)
        log(`[psiphon] connected ip=${ip} region=${region || "best"}`)
        return { ok: true, tunnel }
      }
    }
    await sleep(400)
  }
  if (cancelled()) return cancelledResult()
  const tail = tailLogLines(logPath, 5)
  await stopSupervisedPid(pidFile)
  removePidFile(pidFile)
  return { ok: false, step: "connect", error: "Psiphon did not connect in 60 s.", ...(tail.length ? { logTail: tail } : {}) }
}

export async function stopPsiphon(owner = "default"): Promise<void> {
  const dir = psiphonStateDir(owner)
  await stopSupervisedPid(join(dir, "psiphon.pid"))
  removePidFile(join(dir, "psiphon.pid"))
  rmSync(tunnelPath(owner), { force: true })
  writeDiag(`[psiphon] stopped owner=${owner}`)
}

export async function probePsiphonExit(
  httpUrl: string,
  timeoutMs = 15_000,
  options: { probeExitIp?: (httpUrl: string, timeoutMs: number) => Promise<string | undefined> } = {},
): Promise<{ ok: true; ip: string } | { ok: false; error: string }> {
  const ip = await (options.probeExitIp ?? probeExitIpThrough)(httpUrl, timeoutMs)
  return ip ? { ok: true, ip } : { ok: false, error: "Psiphon exit probe failed" }
}

export async function rotatePsiphon(options: {
  owner?: string
  ipBefore: string | null
  log?: (line: string) => void
  readyTimeoutMs?: number
  skipDependencies?: boolean
  probeExitIp?: (httpUrl: string, timeoutMs: number) => Promise<string | undefined>
  appPort?: () => Promise<number | undefined>
  cancelled?: () => boolean
}): Promise<PsiphonRotationOutcome> {
  const owner = options.owner ?? "default"
  const steps: string[] = []
  const step = (line: string) => {
    steps.push(line)
    logLine(options, line)
  }
  step(`ip_before=${options.ipBefore ?? "unknown"}`)
  if ((await psiphonAppPort(options)) !== undefined) {
    step("app=connected")
    return { status: "failed", step: "rotate", error: PSIPHON_APP_OWN_EXIT_MESSAGE, ip_before: options.ipBefore, steps }
  }
  const previous = readLastRegion(owner)
  const region = nextPsiphonRegion(previous, configuredRegion())
  step(`region=${region || "best"} previous=${previous || "none"}`)
  await stopPsiphon(owner)
  const result = await setupPsiphon({
    owner,
    region,
    log: options.log,
    readyTimeoutMs: options.readyTimeoutMs,
    skipDependencies: options.skipDependencies,
    probeExitIp: options.probeExitIp,
    appPort: options.appPort,
    cancelled: options.cancelled,
  })
  let final: PsiphonSetupResult = result
  if (!result.ok && result.step !== "cancelled" && region && !configuredRegion()) {
    step(`fallback=best`)
    await stopPsiphon(owner)
    final = await setupPsiphon({
      owner,
      region: "",
      log: options.log,
      readyTimeoutMs: options.readyTimeoutMs,
      skipDependencies: options.skipDependencies,
      probeExitIp: options.probeExitIp,
      appPort: options.appPort,
      cancelled: options.cancelled,
    })
    if (final.ok) writeLastRegion(owner, "")
  }
  if (!final.ok) {
    if (final.step === "cancelled") {
      return { status: "failed", step: "cancelled", error: final.error, ip_before: options.ipBefore, steps }
    }
    return { status: "failed", step: final.step, error: final.error, ip_before: options.ipBefore, steps }
  }
  const ipAfter = final.tunnel.exitIp
  step(`ip_after=${ipAfter}`)
  if (!options.ipBefore)
    return { status: "unverified", ip_before: null, ip_after: ipAfter, steps, tunnel: final.tunnel }
  if (options.ipBefore === ipAfter) {
    return { status: "same_ip", ip: ipAfter, ip_before: options.ipBefore, ip_after: ipAfter, steps, tunnel: final.tunnel }
  }
  return { status: "rotated", ip_before: options.ipBefore, ip_after: ipAfter, steps, tunnel: final.tunnel }
}

