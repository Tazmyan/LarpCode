import { OpenCode } from "@opencode/client"
import { Service, type Endpoint } from "@opencode/client/effect/service"
import { dependencyFailureNotice, formatDependencyNotice, inspect } from "@opencode/util/larpcode-dependencies"
import { egressDiagnosticsExtra } from "@opencode/util/larpcode-diagnostics"
import { burnedIps, ipUsage, rotationHistory } from "@opencode/util/larpcode-egress-history"
import {
  buildEgressDebugReport,
  diagLogPath,
  getEgressSnapshot,
  rawFetch,
  redactDiagnosticText,
  type EgressMode,
  type PublicEgressState,
} from "@opencode/util/larpcode-egress-state"
import * as LarpcodeSettings from "@opencode/util/larpcode-settings"
import type { WarpProtocol } from "@opencode/util/larpcode-settings"
import { Effect, Option, Redacted } from "effect"
import { spawnSync } from "node:child_process"
import { EOL } from "node:os"
import { Server as ServerFlag } from "../../commands"
import { Env } from "../../../env"
import { ServiceConfig } from "../../../services/service-config"
import { request } from "../stats"

// Shared plumbing for `larpcode egress ...`. The command is a client: it reads
// or drives the reachable server's EgressService and never starts a tunnel
// itself. Without a server it reports the persisted choice and local
// dependencies; only `setup` touches the managed dependency install.

export type Target = {
  readonly endpoint: Endpoint
  readonly url: string
}

/** Find a reachable server without starting one. `--server` is honored. */
export const discover = Effect.fn("cli.egress.discover")(function* () {
  const explicit = Option.getOrUndefined(yield* Effect.serviceOption(ServerFlag).pipe(Effect.map(Option.flatten)))
  if (explicit !== undefined) {
    const password = yield* Env.password
    const endpoint: Endpoint = {
      url: explicit,
      auth: password ? { type: "basic", username: "opencode", password: Redacted.value(password) } : undefined,
    }
    const client = OpenCode.make({ baseUrl: explicit, headers: Service.headers(endpoint) })
    yield* request(explicit, (signal) => client.server.info({ signal }))
    return { endpoint, url: explicit } satisfies Target
  }
  const options = yield* ServiceConfig.options({ checkVersion: false })
  const endpoint = yield* Service.discover(options)
  if (!endpoint) return undefined
  return { endpoint, url: endpoint.url } satisfies Target
})

type FetchOptions = {
  readonly method?: "GET" | "POST"
  readonly body?: unknown
  readonly timeoutMs?: number
}

export type FetchResult = {
  readonly status: number
  readonly body: Record<string, unknown>
}

/** Talk to the server's loopback egress endpoints with the discoverable auth. */
export async function fetchJson(target: Target, path: string, options: FetchOptions = {}): Promise<FetchResult> {
  const headers: Record<string, string> = { ...(Service.headers(target.endpoint) ?? {}) }
  if (options.body !== undefined) headers["content-type"] = "application/json"
  const response = await rawFetch()(new URL(path, target.url), {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
  })
  let body: Record<string, unknown> = {}
  try {
    const parsed = (await response.json()) as unknown
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>
  } catch {
    // An empty or non-JSON failure body is reported through the HTTP status.
  }
  return { status: response.status, body }
}

export function isEgressState(value: unknown): value is PublicEgressState {
  if (!value || typeof value !== "object") return false
  const state = value as Record<string, unknown>
  return (
    (state.mode === "direct" ||
      state.mode === "warp" ||
      state.mode === "tor" ||
      state.mode === "hybrid" ||
      state.mode === "proxy") &&
    typeof state.phase === "string"
  )
}

export async function readState(target: Target): Promise<PublicEgressState> {
  const { status, body } = await fetchJson(target, "/_larpcode/egress")
  if (status !== 200 || body.ok !== true || !isEgressState(body.state)) {
    throw new Error(`Egress state request failed (HTTP ${status})`)
  }
  return body.state
}

export function compactStatus(state: PublicEgressState): string {
  if (state.mode === "direct") return "net:direct"
  if (state.phase === "ready" || state.phase === "active") {
    return `net:${state.mode}${state.exitIp ? ` ${state.exitIp}` : ""}`
  }
  if (state.phase === "failed") return `net:${state.mode}:failed`
  return `net:${state.mode}:${state.phase}`
}

function row(label: string, value: string) {
  return `  ${label.padEnd(14)} ${value}`
}

function time(value: number) {
  return new Date(value).toLocaleString()
}

/** Human report for a server-owned tunnel state. */
export function renderState(state: PublicEgressState, server?: string): string {
  const lines = [compactStatus(state)]
  if (server) lines.push(row("server", server))
  lines.push(row("mode", state.mode))
  lines.push(
    row(
      "state",
      [state.phase, state.exitIp ? `exit ${state.exitIp}` : undefined, state.step].filter(Boolean).join(" · "),
    ),
  )
  if (state.verifiedAt) lines.push(row("verified", time(state.verifiedAt)))
  if (state.lastRotation) {
    lines.push(
      row(
        "rotation",
        `${state.lastRotation.status} · ${state.lastRotation.ipBefore ?? "—"} → ${
          state.lastRotation.ipAfter ?? "—"
        } · ${time(state.lastRotation.at)}`,
      ),
    )
  }
  if (state.lastRequest) {
    lines.push(row("last request", `${state.lastRequest.host} · ${state.lastRequest.route} · ${time(state.lastRequest.at)}`))
  }
  if (state.installing) lines.push(row("installing", `${state.installing.name} ${state.installing.version}`))
  if (state.error) lines.push(row("error", state.error))
  return lines.join(EOL)
}

export type LocalReport = {
  readonly mode: EgressMode
  readonly source: string
  readonly protocol?: WarpProtocol
  readonly settingsPath: string
  readonly dependencies: ReadonlyArray<{ readonly name: string; readonly installed: boolean; readonly detail: string }>
  readonly proxy?: string
  readonly missing: number
}

export function renderDependencies(
  dependencies: ReadonlyArray<{ readonly name: string; readonly version?: string; readonly installed: boolean }>,
): string {
  return row(
    "dependencies",
    dependencies
      .map((dependency) => `${dependency.name}${dependency.version ? ` ${dependency.version}` : ""} ${dependency.installed ? "ok" : "missing"}`)
      .join(" · "),
  )
}

/** Rotation outcome lines from `POST /_larpcode/egress/rotate`. */
export function renderRotation(outcome: unknown): string[] {
  if (!outcome || typeof outcome !== "object") return []
  const value = outcome as Record<string, unknown>
  const lines = [
    row("rotation", `${value.status ?? "unknown"} · ${value.ip_before ?? "—"} → ${value.ip_after ?? "—"}`),
  ]
  if (typeof value.error === "string" && value.error) lines.push(row("error", value.error))
  if (Array.isArray(value.steps)) lines.push(row("steps", value.steps.map(String).join(" · ")))
  return lines
}

/** Human report when no server is running: persisted choice plus deps. */
export function renderLocal(report: LocalReport): string {
  const lines = [
    `net:${report.mode}:local`,
    row("mode", `${report.mode} (${report.source})`),
    row("server", "not running"),
    row("settings", report.settingsPath),
  ]
  if ((report.mode === "warp" || report.mode === "hybrid") && report.protocol) {
    lines.push(row("protocol", report.protocol))
  }
  if (report.proxy) lines.push(row("proxy", report.proxy))
  for (const dependency of report.dependencies) {
    lines.push(row(dependency.name, dependency.installed ? dependency.detail : `MISSING · ${dependency.detail}`))
  }
  lines.push("", "Start LarpCode or run `larpcode serve` to apply the selected mode.")
  return lines.join(EOL)
}

export function write(text: string) {
  process.stdout.write(text + EOL)
}

/** Actionable notice for failures caused by a missing tunnel dependency. */
export function dependencyNoticeText(input: {
  mode?: string
  protocol?: WarpProtocol
  step?: string
  error?: string
}): string | undefined {
  const notice = dependencyFailureNotice(input)
  return notice ? formatDependencyNotice(notice) : undefined
}

/** Print the missing-dependency notice to stderr; returns true when one was printed. */
export function writeDependencyNotice(input: {
  mode?: string
  protocol?: WarpProtocol
  step?: string
  error?: string
}): boolean {
  const text = dependencyNoticeText(input)
  if (!text) return false
  process.stderr.write(text + EOL)
  return true
}

/** Turn a rejected promise into a typed Effect failure so the CLI reports it. */
export function attempt<A>(run: () => Promise<A>) {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  })
}

export type DebugReportBundle = {
  readonly report: string
  readonly logPath?: string
  readonly settingsPath?: string
}

/** Build the redacted debug report locally without a running server. */
export function localDebugReport(includeBridges: boolean): DebugReportBundle {
  const settings = LarpcodeSettings.resolved()
  const safeSettings = includeBridges
    ? settings
    : {
        ...settings,
        torBridges: settings.torBridges.map((line) => `${line.trim().split(/\s+/)[0] ?? "bridge"} [redacted]`),
      }
  const snapshot = getEgressSnapshot()
  const dependencies = inspect().dependencies
  const report = buildEgressDebugReport({
    app: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      pid: process.pid,
      dataDir: diagLogPath(),
    },
    settings: { ...safeSettings },
    dependencies,
    snapshot,
    rotations: rotationHistory(50),
    burned: burnedIps(),
    requestLog: snapshot.requestLog ?? [],
    ipUsage: ipUsage(),
    extra: {
      logPath: diagLogPath(),
      settingsPath: LarpcodeSettings.filePath(),
      ...egressDiagnosticsExtra(),
    },
  })
  return { report, logPath: diagLogPath(), settingsPath: LarpcodeSettings.filePath() }
}

/** Ask a reachable server for its report; undefined when the server cannot answer. */
export async function remoteDebugReport(
  target: Target,
  includeBridges: boolean,
): Promise<DebugReportBundle | undefined> {
  const query = includeBridges ? "?includeBridges=1" : ""
  const { status, body } = await fetchJson(target, `/_larpcode/egress/diagnostics${query}`)
  if (status !== 200 || body.ok !== true || typeof body.report !== "string") return undefined
  return {
    report: body.report,
    logPath: typeof body.logPath === "string" ? body.logPath : undefined,
    settingsPath: typeof body.settingsPath === "string" ? body.settingsPath : undefined,
  }
}

/** Prefer the running server's snapshot, falling back to the local builder offline. */
export async function collectDebugReport(
  includeBridges: boolean,
  target?: Target,
): Promise<DebugReportBundle> {
  const remote = target ? await remoteDebugReport(target, includeBridges).catch(() => undefined) : undefined
  const result = remote ?? localDebugReport(includeBridges)
  return { ...result, report: redactDiagnosticText(result.report) }
}

/** Best-effort clipboard copy for CLI output; returns false when no tool works. */
export function copyToClipboard(text: string): boolean {
  const candidates =
    process.platform === "win32"
      ? [{ command: "clip.exe", args: [] as string[] }]
      : process.platform === "darwin"
        ? [{ command: "pbcopy", args: [] as string[] }]
        : [
            { command: "wl-copy", args: [] as string[] },
            { command: "xclip", args: ["-selection", "clipboard"] },
          ]
  for (const candidate of candidates) {
    try {
      const result = spawnSync(candidate.command, candidate.args, { input: text, timeout: 3_000 })
      if (result.status === 0) return true
    } catch {
      /* try the next clipboard tool */
    }
  }
  return false
}
