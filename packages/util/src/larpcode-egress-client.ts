// Client-side egress helper for CLI commands and desktop main. It reads the
// authenticated loopback descriptor from a reachable LarpCode server and
// replaces only the in-memory router snapshot (credentials never logged or
// persisted). It never starts a tunnel or child process. When the server or
// tunnel is unavailable while WARP/Tor is selected, external hosts fail closed;
// loopback calls to the server stay direct.

import * as LarpcodeSettings from "./larpcode-settings.js"
import { rawFetch, setEgressSnapshot, type EgressClientDescriptor, type EgressMode } from "./larpcode-egress-state.js"

export type RefreshOptions = {
  readonly baseUrl: string
  readonly headers?: Record<string, string>
  readonly timeoutMs?: number
  readonly fetch?: typeof fetch
}

export type RefreshResult =
  | { readonly ok: true; readonly descriptor: EgressClientDescriptor }
  | { readonly ok: false; readonly error: string; readonly descriptor?: EgressClientDescriptor }

function basicAuth(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`
}

export function authHeaders(options: { password?: string; headers?: Record<string, string> }): Record<string, string> {
  if (options.headers) return options.headers
  if (options.password) return { authorization: basicAuth(options.password) }
  const env = process.env.OPENCODE_SERVER_PASSWORD
  if (env) return { authorization: basicAuth(env) }
  return {}
}

function failClosed(reason: string, mode?: EgressMode): RefreshResult {
  const selected = mode ?? LarpcodeSettings.resolved().egress
  if (selected === "direct") {
    setEgressSnapshot({ mode: "direct", phase: "off" }, false)
    return { ok: false, error: reason }
  }
  const label = selected === "warp" ? "WARP" : selected === "hybrid" ? "Hybrid" : selected === "proxy" ? "Custom proxy" : "Tor"
  setEgressSnapshot(
    {
      mode: selected,
      phase: "failed",
      step: "Server unavailable",
      error: `${label} is not ready: ${reason}. Start LarpCode or switch to Direct.`,
      retryable: true,
    },
    false,
  )
  return { ok: false, error: reason }
}

export function applyClientDescriptor(descriptor: EgressClientDescriptor): void {
  if (!descriptor.ready || descriptor.mode === "direct") {
    setEgressSnapshot(
      {
        mode: descriptor.mode,
        phase: descriptor.phase,
        step: descriptor.step,
        error: descriptor.error ?? (descriptor.mode === "direct" ? undefined : "Tunnel is not ready"),
        exitIp: descriptor.exitIp,
        lastRequest: descriptor.lastRequest,
      },
      false,
    )
    return
  }
  setEgressSnapshot(
    {
      mode: descriptor.mode,
      phase: descriptor.phase,
      step: descriptor.step,
      error: descriptor.error,
      exitIp: descriptor.exitIp,
      lastRequest: descriptor.lastRequest,
      warp: descriptor.warp
        ? {
            httpUrl: descriptor.warp.httpUrl,
            ...(descriptor.warp.socksUrl ? { socksUrl: descriptor.warp.socksUrl } : {}),
            healthPort: descriptor.warp.healthPort,
            exitIp: descriptor.exitIp,
          }
        : undefined,
      tor: descriptor.tor
        ? {
            socksUrl: descriptor.tor.socksUrl,
            httpUrl: descriptor.tor.httpUrl,
            httpPort: descriptor.tor.httpPort,
            controlPort: descriptor.tor.controlPort,
            exitIp: descriptor.exitIp,
          }
        : undefined,
      psiphon: descriptor.psiphon?.httpUrl
        ? { httpUrl: descriptor.psiphon.httpUrl, ...(descriptor.exitIp ? { exitIp: descriptor.exitIp } : {}) }
        : undefined,
      lantern: descriptor.lantern?.httpUrl
        ? {
            httpUrl: descriptor.lantern.httpUrl,
            ...(descriptor.lantern.socksUrl ? { socksUrl: descriptor.lantern.socksUrl } : {}),
            ...(descriptor.exitIp ? { exitIp: descriptor.exitIp } : {}),
          }
        : undefined,
      proxy: descriptor.proxy?.httpUrl
        ? { httpUrl: descriptor.proxy.httpUrl, ...(descriptor.exitIp ? { exitIp: descriptor.exitIp } : {}) }
        : undefined,
    },
    false,
  )
}

export async function refreshEgressClient(options: RefreshOptions): Promise<RefreshResult> {
  const fetcher = options.fetch ?? rawFetch()
  const base = options.baseUrl.replace(/\/$/, "")
  let response: Response
  try {
    response = await fetcher(`${base}/_larpcode/egress/client`, {
      headers: authHeaders({ headers: options.headers }),
      proxy: false,
      signal: AbortSignal.timeout(options.timeoutMs ?? 2_500),
    } as RequestInit)
  } catch (error) {
    return failClosed(error instanceof Error ? error.message : String(error))
  }
  if (!response.ok) return failClosed(`egress descriptor returned HTTP ${response.status}`)
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return failClosed("egress descriptor was not valid JSON")
  }
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : undefined
  if (
    !record ||
    record.ok !== true ||
    (record.mode !== "direct" &&
      record.mode !== "warp" &&
      record.mode !== "tor" &&
      record.mode !== "hybrid" &&
      record.mode !== "proxy")
  ) {
    return failClosed("egress descriptor was malformed")
  }
  const descriptor: EgressClientDescriptor = {
    mode: record.mode,
    phase: typeof record.phase === "string" ? (record.phase as EgressClientDescriptor["phase"]) : "failed",
    ready: record.ready === true,
    exitIp: typeof record.exitIp === "string" ? record.exitIp : undefined,
    step: typeof record.step === "string" ? record.step : undefined,
    error: typeof record.error === "string" ? record.error : undefined,
    lastRequest:
      record.lastRequest && typeof record.lastRequest === "object"
        ? (record.lastRequest as EgressClientDescriptor["lastRequest"])
        : undefined,
    warp:
      record.warp && typeof record.warp === "object"
        ? {
            httpUrl: String((record.warp as Record<string, unknown>).httpUrl ?? ""),
            socksUrl: String((record.warp as Record<string, unknown>).socksUrl ?? ""),
            healthPort:
              typeof (record.warp as Record<string, unknown>).healthPort === "number"
                ? ((record.warp as Record<string, unknown>).healthPort as number)
                : undefined,
          }
        : undefined,
    tor:
      record.tor && typeof record.tor === "object"
        ? {
            socksUrl: String((record.tor as Record<string, unknown>).socksUrl ?? ""),
            httpUrl: String((record.tor as Record<string, unknown>).httpUrl ?? ""),
            httpPort:
              typeof (record.tor as Record<string, unknown>).httpPort === "number"
                ? ((record.tor as Record<string, unknown>).httpPort as number)
                : undefined,
            controlPort:
              typeof (record.tor as Record<string, unknown>).controlPort === "number"
                ? ((record.tor as Record<string, unknown>).controlPort as number)
                : undefined,
          }
        : undefined,
    psiphon:
      record.psiphon && typeof record.psiphon === "object"
        ? { httpUrl: String((record.psiphon as Record<string, unknown>).httpUrl ?? "") }
        : undefined,
    lantern:
      record.lantern && typeof record.lantern === "object"
        ? {
            httpUrl: String((record.lantern as Record<string, unknown>).httpUrl ?? ""),
            socksUrl:
              typeof (record.lantern as Record<string, unknown>).socksUrl === "string"
                ? String((record.lantern as Record<string, unknown>).socksUrl)
                : undefined,
          }
        : undefined,
    proxy:
      record.proxy && typeof record.proxy === "object"
        ? { httpUrl: String((record.proxy as Record<string, unknown>).httpUrl ?? "") }
        : undefined,
  }
  const hasWarpEndpoint = Boolean(descriptor.warp?.httpUrl)
  const hasTorEndpoint = Boolean(descriptor.tor?.socksUrl && descriptor.tor?.httpUrl)
  const hasPsiphonEndpoint = Boolean(descriptor.psiphon?.httpUrl)
  const hasLanternEndpoint = Boolean(descriptor.lantern?.httpUrl)
  const hasProxyEndpoint = Boolean(descriptor.proxy?.httpUrl)
  if (
    (descriptor.mode === "warp" && descriptor.ready && !hasWarpEndpoint) ||
    (descriptor.mode === "tor" && descriptor.ready && !hasTorEndpoint) ||
    (descriptor.mode === "proxy" && descriptor.ready && !hasProxyEndpoint) ||
    (descriptor.mode === "hybrid" &&
      descriptor.ready &&
      !hasWarpEndpoint &&
      !hasTorEndpoint &&
      !hasPsiphonEndpoint &&
      !hasLanternEndpoint)
  ) {
    return failClosed("egress descriptor was missing its proxy endpoint", descriptor.mode)
  }
  applyClientDescriptor(descriptor)
  return { ok: true, descriptor }
}
