export * as LarpcodeLantern from "./larpcode-lantern.js"

// Lantern tunnel for Hybrid egress. Mirrors the reference engine: use the
// official connected Lantern app's proxy when present, otherwise run a
// supervised lantern-radiance process with a pinned server tag.

import { spawn } from "node:child_process"
import { createConnection, createServer } from "node:net"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { findLantern } from "@opencode/util/larpcode-dependencies"
import { isPidAlive, larpcodeDataDir, sleep, writeDiag } from "@opencode/util/larpcode-egress-state"
import {
  cleanupStalePid,
  readPidRecord,
  removePidFile,
  spawnSupervisor,
  stopSupervisedPid,
  tailLogLines,
  type SupervisorSpec,
} from "@opencode/util/larpcode-egress-supervisor"
import { probeExitIpThrough } from "./larpcode-psiphon.js"

export const LANTERN_CONNECT_TIMEOUT_MS = 60_000
export const LANTERN_APP_HTTP_PORT = 14986
export const LANTERN_APP_SERVICE = "C:\\Program Files\\Lantern\\LanternSvc.exe"
export const LANTERN_SERVERS_MARKER = "RADIANCE_SERVERS_JSON "
export const LANTERN_MISSING_MESSAGE =
  "Lantern is not installed: the app does not ship it. Put your own lantern-radiance.exe in %LOCALAPPDATA%\\Programs\\Lantern, on PATH, or set OPENCODE_LANTERN_CORE."
export const LANTERN_APP_DISCONNECTED_MESSAGE =
  "The Lantern app is not connected: turn it on in Lantern."
export const LANTERN_APP_OWN_EXIT_MESSAGE =
  "The Lantern app picks its own exit: change the location in the app to get a new IP."

export type LanternTunnel = {
  readonly dir: string
  readonly configPath: string
  readonly pidFile: string
  readonly logPath: string
  readonly httpPort: number
  readonly socksPort: number
  readonly httpUrl: string
  readonly socksUrl: string
  readonly exitIp: string
  readonly server?: string
  readonly usingApp?: boolean
}

export type LanternSetupResult =
  | { ok: true; tunnel: LanternTunnel }
  | { ok: false; step: string; error: string; logTail?: string[] }

export type LanternRotationOutcome =
  | { status: "rotated"; ip_before: string; ip_after: string; steps: string[]; tunnel: LanternTunnel }
  | { status: "same_ip"; ip: string; ip_before: string; ip_after: string; steps: string[]; tunnel: LanternTunnel }
  | { status: "unverified"; ip_before: string | null; ip_after: string | null; steps: string[]; tunnel: LanternTunnel }
  | { status: "failed"; step: string; error: string; ip_before?: string | null; steps: string[] }

export type LanternServer = { readonly tag: string; readonly country: string }

export type LanternSetupOptions = {
  readonly owner?: string
  readonly log?: (line: string) => void
  readonly cancelled?: () => boolean
  readonly readyTimeoutMs?: number
  readonly country?: string
  readonly probeExitIp?: (httpUrl: string, timeoutMs: number) => Promise<string | undefined>
  readonly appConnected?: () => Promise<boolean>
  readonly listServers?: (exe: string, refresh: boolean) => Promise<LanternServer[]>
}

function logLine(options: { log?: (line: string) => void }, line: string): void {
  if (options.log) options.log(line)
  else writeDiag(line)
}

export function lanternStateDir(owner = "default"): string {
  return join(larpcodeDataDir(), "egress", owner, "lantern")
}

function configuredCountry(): string {
  return (
    process.env.LARPCODE_LANTERN_COUNTRY ??
    process.env.OPENCODE_LANTERN_COUNTRY ??
    ""
  )
    .trim()
    .toUpperCase()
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

export function lanternAppInstalled(): boolean {
  return process.platform === "win32" && existsSync(LANTERN_APP_SERVICE)
}

export async function lanternAppConnected(): Promise<boolean> {
  return lanternAppInstalled() && (await tcpListening(LANTERN_APP_HTTP_PORT))
}

export function parseLanternServers(output: string): LanternServer[] {
  const line = output.split(/\r?\n/).find((entry) => entry.startsWith(LANTERN_SERVERS_MARKER))
  if (!line) return []
  try {
    const parsed = JSON.parse(line.slice(LANTERN_SERVERS_MARKER.length)) as unknown
    if (!Array.isArray(parsed)) return []
    const out: LanternServer[] = []
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue
      const record = item as Record<string, unknown>
      if (typeof record.name !== "string") continue
      out.push({
        tag: record.name,
        country: typeof record.country_code === "string" ? record.country_code : "",
      })
    }
    return out
  } catch {
    return []
  }
}

export function pickLanternServer(
  servers: readonly LanternServer[],
  filter: string,
  previous = "",
  random = Math.random,
): string {
  const want = filter.trim().toUpperCase()
  if (!want) return ""
  const pool = servers.filter(
    (server) => server.tag !== previous && server.country.toUpperCase() === want,
  )
  if (pool.length === 0) return ""
  const index = Math.floor(random() * pool.length)
  return pool[Math.min(index, pool.length - 1)]!.tag
}

export function listLanternServers(
  exe: string,
  dataDir: string,
  refresh: boolean,
  options: { cancelled?: () => boolean; timeoutMs?: number } = {},
): Promise<LanternServer[]> {
  return new Promise((resolve) => {
    const args = ["-data-path", dataDir, "-list-servers", ...(refresh ? ["-refresh"] : [])]
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(exe, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true })
    } catch {
      resolve([])
      return
    }
    let stdout = ""
    let settled = false
    const finish = (servers: LanternServer[]) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearInterval(cancelPoll)
      try {
        if (child.exitCode === null) child.kill()
      } catch {
        /* ignore */
      }
      resolve(servers)
    }
    const timer = setTimeout(() => finish([]), options.timeoutMs ?? 45_000)
    const cancelPoll = setInterval(() => {
      if (options.cancelled?.()) finish([])
    }, 200)
    ;(cancelPoll as unknown as { unref?: () => void }).unref?.()
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString()
    })
    child.once("error", () => finish([]))
    child.once("exit", () => finish(parseLanternServers(stdout)))
  })
}

function tunnelPath(owner: string): string {
  return join(lanternStateDir(owner), "tunnel.json")
}

function readTunnel(owner: string): LanternTunnel | undefined {
  try {
    const raw = JSON.parse(readFileSync(tunnelPath(owner), "utf8")) as LanternTunnel
    if (!raw || typeof raw.httpUrl !== "string" || typeof raw.httpPort !== "number") return undefined
    return raw
  } catch {
    return undefined
  }
}

function writeTunnel(owner: string, tunnel: LanternTunnel): void {
  try {
    writeFileSync(tunnelPath(owner), JSON.stringify(tunnel), { encoding: "utf8", mode: 0o600 })
  } catch {
    /* best effort */
  }
}

function cancelledResult(): LanternSetupResult {
  return { ok: false, step: "cancelled", error: "Lantern setup was cancelled" }
}

function spawnArgs(dataDir: string, httpPort: number, socksPort: number, server: string): string[] {
  const args = [
    "-data-path",
    dataDir,
    "-socks-addr",
    `127.0.0.1:${socksPort}`,
    "-http-addr",
    `127.0.0.1:${httpPort}`,
    "-log-level",
    "warn",
  ]
  if (server) args.push("-server", server)
  return args
}

async function waitLantern(
  options: {
    owner: string
    dir: string
    configPath: string
    pidFile: string
    logPath: string
    httpPort: number
    socksPort: number
    server: string
    filter: string
    probe: (httpUrl: string, timeoutMs: number) => Promise<string | undefined>
    cancelled: () => boolean
    readyTimeoutMs?: number
    log: (line: string) => void
  },
): Promise<LanternSetupResult> {
  const httpUrl = `http://127.0.0.1:${options.httpPort}`
  const socksUrl = `socks5://127.0.0.1:${options.socksPort}`
  const deadline = Date.now() + (options.readyTimeoutMs ?? LANTERN_CONNECT_TIMEOUT_MS)
  let lastProbe = 0
  let seenChild = false
  while (Date.now() < deadline) {
    if (options.cancelled()) {
      await stopSupervisedPid(options.pidFile)
      removePidFile(options.pidFile)
      return cancelledResult()
    }
    const record = readPidRecord(options.pidFile)
    if (record && record.childPid > 0) {
      seenChild = true
      if (!isPidAlive(record.childPid)) {
        const tail = tailLogLines(options.logPath, 5)
        await stopSupervisedPid(options.pidFile)
        removePidFile(options.pidFile)
        return { ok: false, step: "start", error: "Lantern exited before connecting.", ...(tail.length ? { logTail: tail } : {}) }
      }
    } else if (seenChild) {
      const tail = tailLogLines(options.logPath, 5)
      await stopSupervisedPid(options.pidFile)
      removePidFile(options.pidFile)
      return { ok: false, step: "start", error: "Lantern exited before connecting.", ...(tail.length ? { logTail: tail } : {}) }
    }
    if ((await tcpListening(options.httpPort)) && Date.now() - lastProbe >= 2_000) {
      lastProbe = Date.now()
      const remaining = Math.max(500, Math.min(15_000, deadline - Date.now()))
      const ip = await options.probe(httpUrl, remaining)
      if (options.cancelled()) {
        await stopSupervisedPid(options.pidFile)
        removePidFile(options.pidFile)
        return cancelledResult()
      }
      if (ip) {
        const tunnel: LanternTunnel = {
          dir: options.dir,
          configPath: options.configPath,
          pidFile: options.pidFile,
          logPath: options.logPath,
          httpPort: options.httpPort,
          socksPort: options.socksPort,
          httpUrl,
          socksUrl,
          exitIp: ip,
          ...(options.server ? { server: options.server } : {}),
        }
        writeTunnel(options.owner, tunnel)
        options.log(`[lantern] connected ip=${ip} server=${options.server || "best"}`)
        return { ok: true, tunnel }
      }
    }
    await sleep(400)
  }
  if (options.cancelled()) return cancelledResult()
  const tail = tailLogLines(options.logPath, 5)
  await stopSupervisedPid(options.pidFile)
  removePidFile(options.pidFile)
  return { ok: false, step: "connect", error: "Lantern did not connect in 60 s.", ...(tail.length ? { logTail: tail } : {}) }
}

async function startLanternCore(
  options: LanternSetupOptions,
  filter: string,
  server: string,
): Promise<LanternSetupResult> {
  const owner = options.owner ?? "default"
  const cancelled = () => options.cancelled?.() === true
  const probe = options.probeExitIp ?? probeExitIpThrough
  const log = (line: string) => logLine(options, line)
  if (cancelled()) return cancelledResult()
  const dir = lanternStateDir(owner)
  mkdirSync(dir, { recursive: true })
  const pidFile = join(dir, "lantern.pid")
  const logPath = join(dir, "lantern.log")
  const exe = findLantern()
  if (!exe) {
    if (lanternAppInstalled()) return { ok: false, step: "dependency", error: LANTERN_APP_DISCONNECTED_MESSAGE }
    return { ok: false, step: "dependency", error: LANTERN_MISSING_MESSAGE }
  }
  await stopSupervisedPid(pidFile)
  removePidFile(pidFile)
  if (cancelled()) return cancelledResult()
  const httpPort = await pickFreePort()
  let socksPort = await pickFreePort()
  while (socksPort === httpPort) socksPort = await pickFreePort()
  if (!httpPort || !socksPort) return { ok: false, step: "ports", error: "Could not allocate Lantern loopback ports" }
  const args = spawnArgs(dir, httpPort, socksPort, server)
  const spec: SupervisorSpec = {
    kind: "lantern",
    binary: exe,
    args,
    // The data directory appears in the child command line and proves ownership.
    configPath: dir,
    parentPid: process.pid,
    pidFile,
    logPath,
  }
  rmSync(pidFile, { force: true })
  writeFileSync(logPath, "", { encoding: "utf8", mode: 0o600 })
  cleanupStalePid(pidFile, dir)
  log(`[lantern] starting country=${filter || "best"} server=${server || "best"}`)
  spawnSupervisor(spec)
  return waitLantern({
    owner,
    dir,
    configPath: dir,
    pidFile,
    logPath,
    httpPort,
    socksPort,
    server,
    filter,
    probe,
    cancelled,
    readyTimeoutMs: options.readyTimeoutMs,
    log,
  })
}

export async function setupLantern(options: LanternSetupOptions = {}): Promise<LanternSetupResult> {
  const owner = options.owner ?? "default"
  const cancelled = () => options.cancelled?.() === true
  const probe = options.probeExitIp ?? probeExitIpThrough
  const log = (line: string) => logLine(options, line)
  if (cancelled()) return cancelledResult()
  const dir = lanternStateDir(owner)
  mkdirSync(dir, { recursive: true })
  const filter = (options.country ?? configuredCountry()).trim().toUpperCase()

  const appConnected = options.appConnected ? await options.appConnected() : await lanternAppConnected()
  if (cancelled()) return cancelledResult()
  if (appConnected) {
    const httpUrl = `http://127.0.0.1:${LANTERN_APP_HTTP_PORT}`
    const ip = await probe(httpUrl, 15_000)
    if (cancelled()) return cancelledResult()
    if (ip) {
      await stopSupervisedPid(join(dir, "lantern.pid"))
      removePidFile(join(dir, "lantern.pid"))
      rmSync(tunnelPath(owner), { force: true })
      if (cancelled()) return cancelledResult()
      const tunnel: LanternTunnel = {
        dir,
        configPath: dir,
        pidFile: join(dir, "lantern.pid"),
        logPath: join(dir, "lantern.log"),
        httpPort: LANTERN_APP_HTTP_PORT,
        socksPort: 0,
        httpUrl,
        socksUrl: "",
        exitIp: ip,
        usingApp: true,
      }
      writeTunnel(owner, tunnel)
      log(`[lantern] using app port=${LANTERN_APP_HTTP_PORT} ip=${ip}`)
      return { ok: true, tunnel }
    }
  }

  const warm = readTunnel(owner)
  if (warm && !warm.usingApp) {
    const pidFile = join(dir, "lantern.pid")
    const record = readPidRecord(pidFile)
    if (record && record.childPid > 0 && isPidAlive(record.childPid) && (await tcpListening(warm.httpPort))) {
      const ip = await probe(warm.httpUrl, 10_000)
      if (cancelled()) return cancelledResult()
      if (ip) {
        const tunnel = { ...warm, exitIp: ip }
        writeTunnel(owner, tunnel)
        log(`[lantern] reusing warm core ip=${ip}`)
        return { ok: true, tunnel }
      }
    }
  }
  await stopSupervisedPid(join(dir, "lantern.pid"))
  removePidFile(join(dir, "lantern.pid"))
  if (cancelled()) return cancelledResult()

  const exe = findLantern()
  if (!exe) {
    if (lanternAppInstalled()) return { ok: false, step: "dependency", error: LANTERN_APP_DISCONNECTED_MESSAGE }
    return { ok: false, step: "dependency", error: LANTERN_MISSING_MESSAGE }
  }
  let server = ""
  if (filter) {
    const listed = await (options.listServers ?? ((path, refresh) => listLanternServers(path, dir, refresh, { cancelled })))(exe, false)
    if (cancelled()) return cancelledResult()
    server = pickLanternServer(listed, filter, "")
  }
  return startLanternCore(options, filter, server)
}

export async function stopLantern(owner = "default"): Promise<void> {
  const dir = lanternStateDir(owner)
  await stopSupervisedPid(join(dir, "lantern.pid"))
  removePidFile(join(dir, "lantern.pid"))
  rmSync(tunnelPath(owner), { force: true })
  writeDiag(`[lantern] stopped owner=${owner}`)
}

export async function probeLanternExit(
  httpUrl: string,
  timeoutMs = 15_000,
  options: { probeExitIp?: (httpUrl: string, timeoutMs: number) => Promise<string | undefined> } = {},
): Promise<{ ok: true; ip: string } | { ok: false; error: string }> {
  const ip = await (options.probeExitIp ?? probeExitIpThrough)(httpUrl, timeoutMs)
  return ip ? { ok: true, ip } : { ok: false, error: "Lantern exit probe failed" }
}

export async function rotateLantern(options: {
  owner?: string
  ipBefore: string | null
  log?: (line: string) => void
  readyTimeoutMs?: number
  probeExitIp?: (httpUrl: string, timeoutMs: number) => Promise<string | undefined>
  appConnected?: () => Promise<boolean>
  listServers?: (exe: string, refresh: boolean) => Promise<LanternServer[]>
  cancelled?: () => boolean
}): Promise<LanternRotationOutcome> {
  const owner = options.owner ?? "default"
  const steps: string[] = []
  const step = (line: string) => {
    steps.push(line)
    logLine(options, line)
  }
  step(`ip_before=${options.ipBefore ?? "unknown"}`)
  const appConnected = options.appConnected ? await options.appConnected() : await lanternAppConnected()
  if (appConnected) {
    step("app=connected")
    return { status: "failed", step: "rotate", error: LANTERN_APP_OWN_EXIT_MESSAGE, ip_before: options.ipBefore, steps }
  }
  const previous = readTunnel(owner)?.server ?? ""
  await stopLantern(owner)
  const dir = lanternStateDir(owner)
  const filter = configuredCountry()
  const exe = findLantern()
  let server = ""
  if (exe) {
    const listed = await (options.listServers ?? ((path, refresh) => listLanternServers(path, dir, refresh)))(exe, false)
    const pool = listed.filter(
      (entry) => entry.tag !== previous && (!filter || entry.country.toUpperCase() === filter),
    )
    const index = Math.floor(Math.random() * pool.length)
    server = pool[Math.min(index, pool.length - 1)]?.tag ?? ""
  }
  step(`server=${server || "best"} previous=${previous || "none"}`)
  let result: LanternSetupResult = server
    ? await startLanternCore(
        { ...options, owner, country: filter },
        filter,
        server,
      )
    : await setupLantern({ ...options, owner, country: filter })
  if (!result.ok && result.step !== "cancelled" && server) {
    step("fallback=best")
    result = await setupLantern({ ...options, owner, country: filter })
  }
  if (!result.ok) {
    return {
      status: "failed",
      step: result.step,
      error: result.error,
      ip_before: options.ipBefore,
      steps,
    }
  }
  const ipAfter = result.tunnel.exitIp
  step(`ip_after=${ipAfter}`)
  if (!options.ipBefore)
    return { status: "unverified", ip_before: null, ip_after: ipAfter, steps, tunnel: result.tunnel }
  if (options.ipBefore === ipAfter) {
    return { status: "same_ip", ip: ipAfter, ip_before: options.ipBefore, ip_after: ipAfter, steps, tunnel: result.tunnel }
  }
  return { status: "rotated", ip_before: options.ipBefore, ip_after: ipAfter, steps, tunnel: result.tunnel }
}
