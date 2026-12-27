// System-scoped Cloudflare One Client recycling for free-limit recovery.
//
// LarpCode's own WARP tunnel is app-scoped (usque/wireproxy). When the user
// also has the installed Cloudflare One Client (system WARP) connected, an
// auto-reset wave recycles that daemon too: verify its exit, disconnect,
// register a fresh free identity, reconnect, and prove a new exit identity.
// Tor mode never calls this module. Failures leave the daemon connected when
// the service still permits it, and every wait is bounded and cancellable.

import { existsSync } from "node:fs"
import { join } from "node:path"
import { findOnPath } from "@opencode/util/larpcode-dependencies"
import { canonicalEgressIdentity } from "@opencode/util/larpcode-egress-identity"
import { runEgressCommand, type EgressRunResult } from "@opencode/util/larpcode-egress-run"
import { rawFetch, writeDiag } from "@opencode/util/larpcode-egress-state"

export const SYSTEM_WARP_DISABLE_ENV = "LARPCODE_SYSTEM_WARP"
export const SYSTEM_WARP_CLI_ENV = "LARPCODE_SYSTEM_WARP_CLI"
export const SYSTEM_WARP_FALLBACK_CLI_ENV = "WARP_CLI"
export const SYSTEM_WARP_TRACE_URL = "https://www.cloudflare.com/cdn-cgi/trace"

const CLI_BASE_ARGS = ["--accept-tos", "--no-ansi"] as const
const CANCELLED_ERROR = "System Cloudflare One Client recovery was cancelled."
const TRACE_BEFORE_ERROR = "Cloudflare trace did not report warp=on with a valid exit IP before recycling."
const TRACE_OFF_ERROR = "Cloudflare trace did not report warp=off with a valid exit IP after disconnect."
const TRACE_ON_ERROR = "Cloudflare trace did not report warp=on with a valid exit IP after reconnect."

export type SystemWarpStatus = "Connected" | "Disconnected"

export type SystemWarpSkipReason =
  | "disabled"
  | "unsupported-platform"
  | "not-installed"
  | "service-unavailable"

export type SystemWarpCleanup = {
  readonly attempted: boolean
  readonly connected: boolean
  readonly error?: string
}

export type SystemWarpOutcome =
  | {
      readonly status: "skipped"
      readonly reason: SystemWarpSkipReason
      readonly steps: readonly string[]
      readonly cli?: string
      readonly error?: string
    }
  | {
      readonly status: "rotated"
      readonly steps: readonly string[]
      readonly cli: string
      readonly ipBefore?: string
      readonly ipAfter: string
    }
  | {
      readonly status: "same_ip"
      readonly steps: readonly string[]
      readonly cli: string
      readonly ipBefore: string
      readonly ipAfter: string
    }
  | {
      readonly status: "failed"
      readonly step: string
      readonly error: string
      readonly steps: readonly string[]
      readonly cli?: string
      readonly ipBefore?: string
      readonly ipAfter?: string
      readonly cancelled?: boolean
      readonly cleanup: SystemWarpCleanup
    }

export type SystemWarpTimings = {
  readonly statusTimeoutMs: number
  readonly commandTimeoutMs: number
  readonly registerTimeoutMs: number
  readonly traceTimeoutMs: number
  readonly pollIntervalMs: number
  readonly disconnectWaitMs: number
  readonly traceOffWaitMs: number
  readonly registerRetryDelayMs: number
  readonly connectRetryDelayMs: number
  readonly connectWaitMs: number
  readonly traceOnWaitMs: number
  readonly sameIpConfirmMs: number
  readonly cleanupRetryDelayMs: number
  readonly cleanupConnectWaitMs: number
}

export const DEFAULT_SYSTEM_WARP_TIMINGS: SystemWarpTimings = {
  statusTimeoutMs: 10_000,
  commandTimeoutMs: 30_000,
  registerTimeoutMs: 60_000,
  traceTimeoutMs: 8_000,
  pollIntervalMs: 300,
  disconnectWaitMs: 10_000,
  traceOffWaitMs: 8_000,
  registerRetryDelayMs: 8_000,
  connectRetryDelayMs: 3_000,
  connectWaitMs: 25_000,
  traceOnWaitMs: 10_000,
  sameIpConfirmMs: 1_500,
  cleanupRetryDelayMs: 2_000,
  cleanupConnectWaitMs: 15_000,
}

export type SystemWarpCommandRunner = (
  binary: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
  cancelled?: () => boolean,
) => Promise<EgressRunResult>

export type SystemWarpSleep = (ms: number, cancelled?: () => boolean) => Promise<void>

export type SystemWarpOptions = {
  readonly run?: SystemWarpCommandRunner
  readonly fetch?: typeof fetch
  readonly exists?: (path: string) => boolean
  readonly which?: (names: readonly string[]) => string | undefined
  readonly platform?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly now?: () => number
  readonly sleep?: SystemWarpSleep
  readonly cancelled?: () => boolean
  readonly timings?: Partial<SystemWarpTimings>
}

export type SystemWarpTrace = {
  readonly ip: string
  readonly warp: string
  readonly identity: string
}

function singleLine(value: string | undefined, max = 400): string {
  if (!value) return ""
  return value.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function isSystemWarpDisabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const raw = env[SYSTEM_WARP_DISABLE_ENV]
  if (raw === undefined) return false
  const value = raw.trim().toLowerCase()
  if (!value) return false
  return value === "0" || value === "false" || value === "off" || value === "no" || value === "disabled"
}

export function systemWarpCliCandidates(
  platform: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  const candidates: string[] = []
  const add = (value: string | undefined) => {
    const trimmed = value?.trim()
    if (trimmed && !candidates.includes(trimmed)) candidates.push(trimmed)
  }
  if (platform === "win32") {
    for (const key of ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)", "LOCALAPPDATA"]) {
      const root = env[key]?.trim()
      if (root) add(join(root, "Cloudflare", "Cloudflare WARP", "warp-cli.exe"))
    }
  } else if (platform === "darwin") {
    add("/Applications/Cloudflare WARP.app/Contents/Resources/warp-cli")
    add("/usr/local/bin/warp-cli")
    add("/opt/homebrew/bin/warp-cli")
  } else if (platform === "linux") {
    add("/usr/bin/warp-cli")
    add("/usr/local/bin/warp-cli")
    add("/opt/cloudflare-warp/bin/warp-cli")
  }
  return candidates
}

function cliOverride(env: Readonly<Record<string, string | undefined>>): string | undefined {
  for (const key of [SYSTEM_WARP_CLI_ENV, SYSTEM_WARP_FALLBACK_CLI_ENV]) {
    const value = env[key]?.trim()
    if (value) return value
  }
  return undefined
}

type CliDiscovery = { readonly cli?: string; readonly missingOverride?: boolean }

function discoverCli(
  platform: string,
  env: Readonly<Record<string, string | undefined>>,
  exists: (path: string) => boolean,
  which: (names: readonly string[]) => string | undefined,
): CliDiscovery {
  const override = cliOverride(env)
  if (override) {
    if (exists(override)) return { cli: override }
    return { cli: override, missingOverride: true }
  }
  for (const candidate of systemWarpCliCandidates(platform, env)) {
    if (exists(candidate)) return { cli: candidate }
  }
  const onPath = which(["warp-cli", "warp-cli.exe"])?.trim()
  if (onPath) return { cli: onPath }
  return {}
}

function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
}

function normalizeStatus(value: unknown): SystemWarpStatus | undefined {
  if (typeof value !== "string") return undefined
  const normalized = value.trim().toLowerCase()
  if (normalized === "connected") return "Connected"
  if (normalized === "disconnected") return "Disconnected"
  return undefined
}

function statusFromJsonText(text: string): SystemWarpStatus | undefined {
  const clean = stripAnsi(text).trim()
  if (!clean) return undefined
  const candidates = new Set<string>([clean])
  for (const line of clean.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.startsWith("{")) candidates.add(trimmed)
  }
  const start = clean.indexOf("{")
  const end = clean.lastIndexOf("}")
  if (start !== -1 && end > start) candidates.add(clean.slice(start, end + 1))
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue
      const status = normalizeStatus((parsed as { status?: unknown }).status)
      if (status) return status
    } catch {
      /* try the next candidate */
    }
  }
  return undefined
}

function statusFromPlainText(text: string): SystemWarpStatus | undefined {
  const clean = stripAnsi(text)
  const matches = [...clean.matchAll(/\b(Disconnected|Connected)\b/gi)]
  if (matches.length === 0) return undefined
  return normalizeStatus(matches[matches.length - 1]?.[1])
}

export function parseWarpCliStatus(text: string): SystemWarpStatus | undefined {
  return statusFromJsonText(text) ?? statusFromPlainText(text)
}

export function parseSystemWarpTrace(text: string): {
  readonly ip?: string
  readonly warp?: string
  readonly identity?: string
} {
  let ip: string | undefined
  let warp: string | undefined
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.startsWith("ip=")) ip = trimmed.slice(3).trim()
    else if (trimmed.startsWith("warp=")) warp = trimmed.slice(5).trim().toLowerCase()
  }
  const identity = canonicalEgressIdentity(ip)
  return {
    ...(ip ? { ip } : {}),
    ...(warp ? { warp } : {}),
    ...(identity ? { identity } : {}),
  }
}

function resolveTimings(partial: Partial<SystemWarpTimings> | undefined): SystemWarpTimings {
  const pick = (key: keyof SystemWarpTimings, min: number): number => {
    const value = partial?.[key]
    if (value === undefined || !Number.isFinite(value)) return DEFAULT_SYSTEM_WARP_TIMINGS[key]
    return Math.max(min, value)
  }
  return {
    statusTimeoutMs: pick("statusTimeoutMs", 1),
    commandTimeoutMs: pick("commandTimeoutMs", 1),
    registerTimeoutMs: pick("registerTimeoutMs", 1),
    traceTimeoutMs: pick("traceTimeoutMs", 1),
    pollIntervalMs: pick("pollIntervalMs", 1),
    disconnectWaitMs: pick("disconnectWaitMs", 0),
    traceOffWaitMs: pick("traceOffWaitMs", 0),
    registerRetryDelayMs: pick("registerRetryDelayMs", 0),
    connectRetryDelayMs: pick("connectRetryDelayMs", 0),
    connectWaitMs: pick("connectWaitMs", 0),
    traceOnWaitMs: pick("traceOnWaitMs", 0),
    sameIpConfirmMs: pick("sameIpConfirmMs", 0),
    cleanupRetryDelayMs: pick("cleanupRetryDelayMs", 0),
    cleanupConnectWaitMs: pick("cleanupConnectWaitMs", 0),
  }
}

function defaultSleep(ms: number, cancelled?: () => boolean): Promise<void> {
  const total = Math.max(0, ms)
  if (total <= 0 || cancelled?.()) return Promise.resolve()
  return new Promise((resolve) => {
    let remaining = total
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = () => {
      if (timer !== undefined) clearTimeout(timer)
      resolve()
    }
    const tick = () => {
      if (cancelled?.() || remaining <= 0) {
        finish()
        return
      }
      const chunk = Math.min(remaining, 50)
      remaining -= chunk
      timer = setTimeout(() => {
        if (cancelled?.() || remaining <= 0) {
          finish()
          return
        }
        tick()
      }, chunk)
      ;(timer as unknown as { unref?: () => void }).unref?.()
    }
    tick()
  })
}

export async function recycleSystemWarp(options: SystemWarpOptions = {}): Promise<SystemWarpOutcome> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const exists = options.exists ?? existsSync
  const which = options.which ?? ((names: readonly string[]) => findOnPath(names))
  const run = options.run ?? runEgressCommand
  const timings = resolveTimings(options.timings)
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? defaultSleep
  const fetchImpl = options.fetch ?? rawFetch()
  const isCancelled = () => options.cancelled?.() === true
  const cancellationCallback = options.cancelled ? isCancelled : undefined
  const log = (line: string) => writeDiag(`[system-warp] ${line}`)
  const steps: string[] = []
  let mutated = false
  let ipBefore: string | undefined
  let ipAfter: string | undefined

  if (isSystemWarpDisabled(env)) {
    log("skipped reason=disabled")
    return { status: "skipped", reason: "disabled", steps: [] }
  }
  if (platform !== "win32" && platform !== "darwin" && platform !== "linux") {
    log(`skipped reason=unsupported-platform platform=${singleLine(platform, 80) || "unknown"}`)
    return { status: "skipped", reason: "unsupported-platform", steps: [] }
  }
  const discovered = discoverCli(platform, env, exists, which)
  if (!discovered.cli) {
    log(`skipped reason=not-installed platform=${platform}`)
    return { status: "skipped", reason: "not-installed", steps: [] }
  }
  const cli = discovered.cli
  if (discovered.missingOverride) {
    const error = singleLine(`System WARP CLI override not found: ${cli}`, 400)
    log(`skipped reason=not-installed cli=${singleLine(cli, 200)} error=${error}`)
    return { status: "skipped", reason: "not-installed", steps: [], cli, error }
  }

  const runCli = async (
    args: ReadonlyArray<string>,
    timeoutMs: number,
    cancellable: boolean,
  ): Promise<EgressRunResult> => {
    if (cancellable && isCancelled()) {
      return { code: 1, stdout: "", stderr: "", error: "cancelled", cancelled: true }
    }
    try {
      return await run(cli, args, timeoutMs, cancellable ? cancellationCallback : undefined)
    } catch (error) {
      return {
        code: 1,
        stdout: "",
        stderr: "",
        error: errorText(error),
        ...(cancellable && isCancelled() ? { cancelled: true } : {}),
      }
    }
  }

  const readStatus = async (cancellable: boolean): Promise<SystemWarpStatus | undefined> => {
    const json = await runCli([...CLI_BASE_ARGS, "--json", "status"], timings.statusTimeoutMs, cancellable)
    if (json.cancelled) return undefined
    if (json.code === 0) {
      const parsed = statusFromJsonText(json.stdout)
      if (parsed) return parsed
    }
    if (cancellable && isCancelled()) return undefined
    const plain = await runCli([...CLI_BASE_ARGS, "status"], timings.statusTimeoutMs, cancellable)
    if (plain.cancelled || plain.code !== 0) return undefined
    return statusFromPlainText(plain.stdout)
  }

  const readTrace = async (): Promise<SystemWarpTrace | undefined> => {
    if (isCancelled()) return undefined
    try {
      const response = await fetchImpl(SYSTEM_WARP_TRACE_URL, {
        signal: AbortSignal.timeout(timings.traceTimeoutMs),
        cache: "no-store",
      } as RequestInit)
      if (!response.ok) return undefined
      const text = await response.text()
      const parsed = parseSystemWarpTrace(text)
      if (!parsed.ip || !parsed.warp || !parsed.identity) return undefined
      return { ip: parsed.ip, warp: parsed.warp, identity: parsed.identity }
    } catch {
      return undefined
    }
  }

  type PollResult<T> = { readonly value?: T; readonly cancelled: boolean }

  const pollUntil = async <T>(
    probe: () => Promise<T | undefined>,
    timeoutMs: number,
    cancellable: boolean,
  ): Promise<PollResult<T>> => {
    const deadline = now() + Math.max(0, timeoutMs)
    const maxAttempts = Math.ceil(Math.max(0, timeoutMs) / timings.pollIntervalMs) + 3
    let attempts = 0
    while (attempts < maxAttempts) {
      if (cancellable && isCancelled()) return { cancelled: true }
      const value = await probe()
      if (cancellable && isCancelled()) return { cancelled: true }
      if (value !== undefined) return { value, cancelled: false }
      attempts += 1
      const remaining = deadline - now()
      if (remaining <= 0) return { cancelled: false }
      await sleep(Math.min(timings.pollIntervalMs, remaining), cancellable ? cancellationCallback : undefined)
    }
    return { cancelled: cancellable && isCancelled() }
  }

  const commandError = (label: string, result: EgressRunResult): string => {
    const detail =
      [result.stderr, result.stdout, result.error].find((value) => typeof value === "string" && value.trim().length > 0) ??
      `exit code ${result.code}`
    return singleLine(`${label} failed (exit ${result.code}): ${detail}`, 400)
  }

  const runWithRetry = async (
    args: ReadonlyArray<string>,
    timeoutMs: number,
    retryDelayMs: number,
    label: string,
  ): Promise<{ readonly result?: EgressRunResult; readonly cancelled: boolean }> => {
    let last: EgressRunResult | undefined
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (isCancelled()) return { cancelled: true }
      const result = await runCli(args, timeoutMs, true)
      last = result
      if (result.cancelled || isCancelled()) return { cancelled: true, result }
      if (result.code === 0) return { cancelled: false, result }
      log(`${label} attempt=${attempt + 1} exit=${result.code} error=${commandError(label, result)}`)
      if (attempt === 0) {
        if (retryDelayMs > 0) await sleep(retryDelayMs, cancellationCallback)
        if (isCancelled()) return { cancelled: true, result }
      }
    }
    return { cancelled: false, ...(last ? { result: last } : {}) }
  }

  const runCleanup = async (): Promise<SystemWarpCleanup> => {
    log("cleanup begin")
    let lastError: string | undefined
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await runCli([...CLI_BASE_ARGS, "connect"], timings.commandTimeoutMs, false)
      if (result.code === 0) {
        lastError = undefined
        break
      }
      lastError = commandError("warp-cli connect", result)
      log(`cleanup connect attempt=${attempt + 1} exit=${result.code} error=${lastError}`)
      if (attempt === 0 && timings.cleanupRetryDelayMs > 0) {
        await sleep(timings.cleanupRetryDelayMs, undefined)
      }
    }
    const polled = await pollUntil(async () => ((await readStatus(false)) === "Connected" ? true : undefined), timings.cleanupConnectWaitMs, false)
    if (polled.value) {
      steps.push("cleanup-connected")
      log("cleanup-connected")
      return { attempted: true, connected: true }
    }
    steps.push("cleanup-failed")
    const reason = lastError
      ? `${lastError}; status not Connected after cleanup`
      : `warp-cli did not report Connected within ${timings.cleanupConnectWaitMs}ms during cleanup`
    const error = singleLine(reason, 400)
    log(`cleanup-failed error=${error}`)
    return { attempted: true, connected: false, error }
  }

  const failed = async (
    step: string,
    error: string,
    extra: { readonly cancelled?: boolean } = {},
  ): Promise<SystemWarpOutcome> => {
    const cleanup = mutated ? await runCleanup() : { attempted: false, connected: false }
    const message = singleLine(error, 400) || "System Cloudflare One Client recovery failed."
    const outcome: SystemWarpOutcome = {
      status: "failed",
      step,
      error: message,
      steps: [...steps],
      cli,
      ...(ipBefore ? { ipBefore } : {}),
      ...(ipAfter ? { ipAfter } : {}),
      ...(extra.cancelled ? { cancelled: true } : {}),
      cleanup,
    }
    log(
      `result=failed step=${step} cancelled=${extra.cancelled ? "true" : "false"} cleanup_attempted=${cleanup.attempted} cleanup_connected=${cleanup.connected} ip_before=${ipBefore ?? "none"} ip_after=${ipAfter ?? "none"} error=${message}`,
    )
    return outcome
  }

  const initial = await readStatus(true)
  if (isCancelled()) return failed("cancelled", CANCELLED_ERROR, { cancelled: true })
  if (!initial) {
    const error = "warp-cli status did not report Connected or Disconnected."
    log(`skipped reason=service-unavailable cli=${singleLine(cli, 200)} error=${error}`)
    return { status: "skipped", reason: "service-unavailable", steps: [], cli, error }
  }
  steps.push("status")
  log(`recycle cli=${singleLine(cli, 200)} platform=${platform} initial=${initial}`)

  if (initial === "Connected") {
    const baseline = await readTrace()
    if (isCancelled()) return failed("cancelled", CANCELLED_ERROR, { cancelled: true })
    if (!baseline || baseline.warp !== "on") return failed("trace-before", TRACE_BEFORE_ERROR)
    ipBefore = baseline.ip
    steps.push("trace-before")
    log(`trace-before ip=${baseline.ip} identity=${baseline.identity}`)
  } else {
    log("initial-disconnected baseline=skipped")
  }
  if (isCancelled()) return failed("cancelled", CANCELLED_ERROR, { cancelled: true })

  // From here on the daemon may be disconnected: every failure must attempt
  // cleanup, even when cancellation was the trigger.
  mutated = true
  const disconnect = await runCli([...CLI_BASE_ARGS, "disconnect"], timings.commandTimeoutMs, true)
  if (disconnect.cancelled || isCancelled()) return failed("cancelled", CANCELLED_ERROR, { cancelled: true })
  const disconnected = await pollUntil(
    async () => ((await readStatus(true)) === "Disconnected" ? true : undefined),
    timings.disconnectWaitMs,
    true,
  )
  if (disconnected.cancelled) return failed("cancelled", CANCELLED_ERROR, { cancelled: true })
  if (!disconnected.value) {
    const detail =
      disconnect.code === 0
        ? `warp-cli did not report Disconnected within ${timings.disconnectWaitMs}ms.`
        : commandError("warp-cli disconnect", disconnect)
    return failed("disconnect", detail)
  }
  steps.push("disconnect", "disconnected")
  if (disconnect.code !== 0) log(`disconnect exit=${disconnect.code} tolerated; status=Disconnected`)
  log("disconnected")

  const offPoll = await pollUntil(
    async () => {
      const trace = await readTrace()
      return trace && trace.warp === "off" ? trace : undefined
    },
    timings.traceOffWaitMs,
    true,
  )
  if (offPoll.cancelled) return failed("cancelled", CANCELLED_ERROR, { cancelled: true })
  if (!offPoll.value) return failed("trace-off", TRACE_OFF_ERROR)
  steps.push("trace-off")
  log(`trace-off ip=${offPoll.value.ip} identity=${offPoll.value.identity}`)

  const deletion = await runCli([...CLI_BASE_ARGS, "registration", "delete"], timings.commandTimeoutMs, true)
  if (deletion.cancelled || isCancelled()) return failed("cancelled", CANCELLED_ERROR, { cancelled: true })
  if (deletion.code !== 0) {
    log(`registration delete exit=${deletion.code} tolerated error=${commandError("warp-cli registration delete", deletion)}`)
  }
  steps.push("registration-delete")

  const registration = await runWithRetry(
    [...CLI_BASE_ARGS, "registration", "new"],
    timings.registerTimeoutMs,
    timings.registerRetryDelayMs,
    "warp-cli registration new",
  )
  if (registration.cancelled) return failed("cancelled", CANCELLED_ERROR, { cancelled: true })
  if (!registration.result || registration.result.code !== 0) {
    const detail = registration.result
      ? commandError("warp-cli registration new", registration.result)
      : "warp-cli registration new failed."
    return failed("register", detail)
  }
  steps.push("register")
  log("register ok")

  const connection = await runWithRetry(
    [...CLI_BASE_ARGS, "connect"],
    timings.commandTimeoutMs,
    timings.connectRetryDelayMs,
    "warp-cli connect",
  )
  if (connection.cancelled) return failed("cancelled", CANCELLED_ERROR, { cancelled: true })
  if (!connection.result || connection.result.code !== 0) {
    const detail = connection.result
      ? commandError("warp-cli connect", connection.result)
      : "warp-cli connect failed."
    return failed("connect", detail)
  }

  const connected = await pollUntil(
    async () => ((await readStatus(true)) === "Connected" ? true : undefined),
    timings.connectWaitMs,
    true,
  )
  if (connected.cancelled) return failed("cancelled", CANCELLED_ERROR, { cancelled: true })
  if (!connected.value) {
    return failed("connected", `warp-cli did not report Connected within ${timings.connectWaitMs}ms after connect.`)
  }
  steps.push("connect", "connected")
  log("connected")

  const onPoll = await pollUntil(
    async () => {
      const trace = await readTrace()
      return trace && trace.warp === "on" ? trace : undefined
    },
    timings.traceOnWaitMs,
    true,
  )
  if (onPoll.cancelled) return failed("cancelled", CANCELLED_ERROR, { cancelled: true })
  if (!onPoll.value) return failed("trace-on", TRACE_ON_ERROR)
  let finalTrace = onPoll.value
  ipAfter = finalTrace.ip
  steps.push("trace-on")
  log(`trace-on ip=${finalTrace.ip} identity=${finalTrace.identity}`)
  if (isCancelled()) return failed("cancelled", CANCELLED_ERROR, { cancelled: true })

  const priorIp = ipBefore
  const beforeIdentity = canonicalEgressIdentity(priorIp)
  if (priorIp && beforeIdentity && finalTrace.identity === beforeIdentity) {
    const confirmDeadline = now() + timings.sameIpConfirmMs
    const maxConfirmPolls = Math.ceil(timings.sameIpConfirmMs / timings.pollIntervalMs) + 1
    for (let poll = 0; poll < maxConfirmPolls; poll += 1) {
      if (isCancelled()) return failed("cancelled", CANCELLED_ERROR, { cancelled: true })
      const remaining = confirmDeadline - now()
      if (remaining <= 0) break
      await sleep(Math.min(timings.pollIntervalMs, remaining), cancellationCallback)
      if (isCancelled()) return failed("cancelled", CANCELLED_ERROR, { cancelled: true })
      const trace = await readTrace()
      if (isCancelled()) return failed("cancelled", CANCELLED_ERROR, { cancelled: true })
      if (trace && trace.warp === "on" && trace.identity !== beforeIdentity) {
        finalTrace = trace
        ipAfter = trace.ip
        break
      }
      if (now() >= confirmDeadline) break
    }
  }

  const afterIdentity = canonicalEgressIdentity(finalTrace.ip)
  if (priorIp && beforeIdentity && afterIdentity === beforeIdentity) {
    const outcome: SystemWarpOutcome = {
      status: "same_ip",
      steps: [...steps],
      cli,
      ipBefore: priorIp,
      ipAfter: finalTrace.ip,
    }
    log(`result=same_ip ip_before=${priorIp} ip_after=${finalTrace.ip} identity=${beforeIdentity}`)
    return outcome
  }
  const outcome: SystemWarpOutcome = {
    status: "rotated",
    steps: [...steps],
    cli,
    ...(priorIp ? { ipBefore: priorIp } : {}),
    ipAfter: finalTrace.ip,
  }
  log(`result=rotated ip_before=${priorIp ?? "none"} ip_after=${finalTrace.ip}`)
  return outcome
}
