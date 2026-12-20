export * as LarpcodeSocksDispatcher from "./larpcode-socks-dispatcher.js"

import { openSocks5, TOR_SOCKS_PORT } from "./larpcode-tor.js"
import { WARP_PROXY_PORT } from "@opencode/util/larpcode-warp"
import { resolved } from "@opencode/util/larpcode-settings"
import { findWarp } from "@opencode/util/larpcode-dependencies"
import * as tlsMod from "node:tls"
import type * as net from "node:net"
import { appendFileSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname as pathDirname, join as pathJoin } from "node:path"

// DIAG writer — write to a dedicated file, since console.log in the sidecar
// goes to a captured stdout that opencode's structured logger ignores. Any
// diagnostic that needs to be visible to the operator goes through diag().
const DIAG_PATH = (() => {
  const data = process.env.XDG_DATA_HOME || pathJoin(homedir(), ".local", "share")
  return pathJoin(data, "opencode", "log", "larpcode-diag.log")
})()
let diagDirOk = false
function diag(line: string): void {
  try {
    if (!diagDirOk) {
      mkdirSync(pathDirname(DIAG_PATH), { recursive: true })
      diagDirOk = true
    }
    appendFileSync(DIAG_PATH, `${new Date().toISOString()} ${line}\n`, { encoding: "utf8" })
  } catch { /* ignore */ }
}

// Routes undici requests through a local SOCKS5 proxy when the destination
// host matches a configured allowlist (just opencode.ai for now) and leaves
// everything else on the direct pool. The SOCKS listener is whichever egress
// route is selected: the bundled Tor (127.0.0.1:9150) or Cloudflare WARP in
// proxy mode (127.0.0.1:40000 — see larpcode-warp.ts; WARP no longer runs as
// a full tunnel, so opencode.ai traffic only rides it when pointed here).
//
// Why a per-request dispatcher and not a global SOCKS: BYOK calls to the
// user's own anthropic / openai keys should NOT ride Tor/WARP — Tor exits
// get Cloudflare-challenged by those providers, add hundreds of ms of
// latency, and defeat keep-alive. We ONLY want opencode.ai traffic (the
// quota-metered path) on the egress proxy; local tools and BYOK keep their
// fast direct route.

type UndiciModule = typeof import("undici")

export type SocksRoute = {
  /** Local SOCKS5 listener port (Tor 9150, WARP proxy mode 40000). */
  port: number
  /** Short label for diagnostics: "TOR" | "WARP". */
  label: string
}

export const TOR_ROUTE: SocksRoute = { port: TOR_SOCKS_PORT, label: "TOR" }
export const WARP_ROUTE: SocksRoute = { port: WARP_PROXY_PORT, label: "WARP" }

// The route the global dispatcher currently forwards opencode.ai traffic to,
// or null when no routing dispatcher is installed. Switching egress
// (Tor <-> WARP) reinstalls the dispatcher with the other port; the old
// agents are destroyed so keep-alive sockets through the old route die.
let installedRoute: SocksRoute | null = null
let installedAgents: { socksAgent: import("undici").Agent; directAgent: import("undici").Agent } | null = null

function shouldRouteThroughSocks(hostname: string): boolean {
  if (!hostname) return false
  const h = hostname.toLowerCase()
  return h === "opencode.ai" || h.endsWith(".opencode.ai")
}

// Build an undici Agent whose connections are SOCKS5-tunneled through the
// route's local listener. The custom `connect` opens a raw CONNECT to
// <host>:<port> via 127.0.0.1:<route.port>, then wraps TLS when the request
// is https (which it always is for opencode.ai). undici handles the HTTP
// layering on top.
function buildSocksAgent(undici: UndiciModule, route: SocksRoute): import("undici").Agent {
  const Agent = undici.Agent
  // undici's `connect` option type varies by minor version; cast to the
  // loose Function shape so TS doesn't complain about parameter counts.
  const connect = (async (
    opts: { hostname?: string; host?: string; port?: number | string; protocol?: string; servername?: string },
    cb: (err: Error | null, sock: net.Socket | null) => void,
  ) => {
    try {
      const host = opts.hostname ?? opts.host ?? ""
      const port = Number(opts.port ?? 443)
      const protocol = opts.protocol ?? "https:"
      const servername = opts.servername ?? host
      const rawSock = await openSocks5(host, port, 20_000, route.port)
      if (protocol === "https:") {
        const tls = tlsMod.connect({
          socket: rawSock,
          servername,
          ALPNProtocols: ["http/1.1"],
        })
        const onSecure = () => {
          tls.removeListener("error", onErr)
          cb(null, tls as unknown as net.Socket)
        }
        const onErr = (e: Error) => {
          tls.removeListener("secureConnect", onSecure)
          cb(e, null)
        }
        tls.once("secureConnect", onSecure)
        tls.once("error", onErr)
      } else {
        cb(null, rawSock)
      }
    } catch (e) {
      cb(e as Error, null)
    }
  }) as unknown as import("undici").buildConnector.connector

  return new Agent({
    connect,
    keepAliveTimeout: 10_000,
    keepAliveMaxTimeout: 20_000,
    pipelining: 0,
  })
}

// Install the global dispatcher as a router that picks the route's SOCKS
// proxy vs direct per request. Idempotent for the same route; calling with
// the other route (egress switched Tor <-> WARP) tears the old agents down
// and reinstalls with the new port. Safe to call from any plugin's init hook.
export async function installSocksRoutingDispatcher(
  route: SocksRoute,
): Promise<{ installed: boolean; reason?: string }> {
  if (installedRoute?.port === route.port) return { installed: true }
  let undici: UndiciModule
  try {
    undici = (await import("undici")) as UndiciModule
  } catch (e) {
    return { installed: false, reason: `undici not available: ${(e as Error).message}` }
  }
  if (!undici.Agent || !undici.setGlobalDispatcher) {
    return { installed: false, reason: "undici Agent/setGlobalDispatcher missing" }
  }

  const directAgent = new undici.Agent({
    keepAliveTimeout: 10_000,
    keepAliveMaxTimeout: 20_000,
  })
  const socksAgent = buildSocksAgent(undici, route)

  // Router: a Dispatcher that forwards per-request to either the SOCKS agent
  // or the direct agent, keyed on the request's host. undici's Dispatcher is
  // an abstract class — we subclass and override dispatch/close/destroy.
  const DispatcherBase = undici.Dispatcher as unknown as { new (): import("undici").Dispatcher }
  type DispatchOptions = Parameters<import("undici").Dispatcher["dispatch"]>[0]
  type DispatchHandler = Parameters<import("undici").Dispatcher["dispatch"]>[1]
  // DIAG: counter so we can tell separate calls apart in the log stream.
  let dispatchSeq = 0
  class RouterDispatcher extends DispatcherBase {
    override dispatch(opts: DispatchOptions, handler: DispatchHandler): boolean {
      try {
        const origin = (opts.origin ?? "") as string
        let hostname = ""
        if (origin) {
          try {
            hostname = new URL(origin.toString()).hostname
          } catch {
            hostname = ""
          }
        }
        const isOC = shouldRouteThroughSocks(hostname)
        const target = isOC ? socksAgent : directAgent
        if (hostname) {
          const seq = ++dispatchSeq
          const method = (opts as { method?: string }).method ?? "?"
          const path = (opts as { path?: string }).path ?? "/"
          // Only log the first 80 chars of path so query params with secrets don't flood.
          const shortPath = path.length > 80 ? path.slice(0, 80) + "…" : path
          diag(`[dispatcher] #${seq} ${method} ${hostname}${shortPath} -> ${isOC ? route.label : "DIRECT"}`)
          // Wrap the handler to log response status + response headers + body excerpt.
          // Only wrap opencode.ai paths — too noisy otherwise.
          if (isOC) {
            const start = handler.onResponseStart?.bind(handler)
            const data = handler.onResponseData?.bind(handler)
            const end = handler.onResponseEnd?.bind(handler)
            let status = 0
            const respHeaders: Record<string, string | string[]> = {}
            let bodyBuf = ""
            handler.onResponseStart = (controller, statusCode, headers, statusMessage) => {
              status = statusCode
              // undici 7 passes IncomingHttpHeaders; older builds passed a
              // Buffer[] of alternating name/value pairs. Accept both.
              try {
                if (Array.isArray(headers)) {
                  const list = headers as unknown as Array<Buffer | string>
                  for (let i = 0; i < list.length; i += 2) {
                    const name = (list[i] as Buffer).toString("utf8").toLowerCase()
                    const val = (list[i + 1] as Buffer).toString("utf8")
                    respHeaders[name] = val
                  }
                } else if (headers && typeof headers === "object") {
                  for (const [name, value] of Object.entries(headers)) {
                    if (value !== undefined) respHeaders[name.toLowerCase()] = value as string | string[]
                  }
                }
              } catch { /* ignore */ }
              start?.(controller, statusCode, headers, statusMessage)
            }
            handler.onResponseData = (controller, chunk) => {
              try {
                if (bodyBuf.length < 2048) bodyBuf += chunk.toString("utf8")
              } catch { /* ignore */ }
              data?.(controller, chunk)
            }
            handler.onResponseEnd = (controller, trailers) => {
              try {
                const rl = JSON.stringify({
                  "cf-ray": respHeaders["cf-ray"],
                  "x-request-id": respHeaders["x-request-id"],
                  "x-ratelimit-remaining": respHeaders["x-ratelimit-remaining"],
                  "x-ratelimit-limit": respHeaders["x-ratelimit-limit"],
                  "x-ratelimit-reset": respHeaders["x-ratelimit-reset"],
                  "ratelimit-remaining": respHeaders["ratelimit-remaining"],
                  "ratelimit-limit": respHeaders["ratelimit-limit"],
                  "retry-after": respHeaders["retry-after"],
                  "content-type": respHeaders["content-type"],
                  "cf-cache-status": respHeaders["cf-cache-status"],
                  "server": respHeaders["server"],
                })
                diag(`[dispatcher] #${seq} response status=${status} ${rl}`)
                const excerpt = bodyBuf.length > 800 ? bodyBuf.slice(0, 800) + "…" : bodyBuf
                diag(`[dispatcher] #${seq} body: ${excerpt.replace(/\n/g, " ")}`)
              } catch { /* ignore */ }
              end?.(controller, trailers)
            }
          }
        }
        return target.dispatch(opts, handler)
      } catch (e) {
        diag(`[dispatcher] ERROR routing: ${(e as Error).message}`)
        return directAgent.dispatch(opts, handler)
      }
    }
    override async close(): Promise<void> {
      await Promise.all([socksAgent.close(), directAgent.close()])
    }
    // undici declares destroy with both callback and promise overloads. One
    // signature accepting either argument shape satisfies all of them.
    override async destroy(arg?: Error | null | (() => void)): Promise<void> {
      if (typeof arg === "function") {
        arg()
        return
      }
      await Promise.all([socksAgent.destroy(arg ?? null), directAgent.destroy(arg ?? null)])
    }
  }

  const previous = installedAgents
  undici.setGlobalDispatcher(new RouterDispatcher())
  installedRoute = route
  installedAgents = { socksAgent, directAgent }
  if (previous) {
    // Egress switched routes: kill keep-alive sockets through the old SOCKS
    // listener so no request keeps leaving via the previous route.
    try { await previous.socksAgent.destroy() } catch { /* ignore */ }
    try { await previous.directAgent.destroy() } catch { /* ignore */ }
  }
  diag(`[dispatcher] routing opencode.ai via ${route.label} socks5 127.0.0.1:${route.port}`)
  return { installed: true }
}

export function installTorRoutingDispatcher(): Promise<{ installed: boolean; reason?: string }> {
  return installSocksRoutingDispatcher(TOR_ROUTE)
}

export function installWarpRoutingDispatcher(): Promise<{ installed: boolean; reason?: string }> {
  return installSocksRoutingDispatcher(WARP_ROUTE)
}

// Exposed for the opencode provider: `fetch`-compatible functions that
// route every request through a local SOCKS5 listener. The AI SDK uses
// `FetchHttpClient.Fetch` (effect/http) for outbound inference requests,
// which bypasses undici.setGlobalDispatcher — so the only reliable way to
// get opencode.ai traffic through Tor/WARP is to inject one of these into
// the opencode provider's `settings.fetch`, which the SDK then calls per
// request. egressFetch() picks based on the persisted egress setting, so a
// settings switch applies without rebuilding the provider.
const _socksFetchAgents = new Map<number, import("undici").Agent>()
async function socksFetch(
  route: SocksRoute,
  input: Parameters<typeof globalThis.fetch>[0],
  init?: RequestInit,
): Promise<Response> {
  const undici = (await import("undici")) as typeof import("undici")
  let agent = _socksFetchAgents.get(route.port)
  if (!agent) {
    agent = (
      undici.Agent
        ? new undici.Agent({
            connect: async (
              opts: { hostname?: string; host?: string; port?: number | string; protocol?: string; servername?: string },
              cb: (err: Error | null, sock: import("node:net").Socket | null) => void,
            ) => {
              try {
                const host = opts.hostname ?? opts.host ?? ""
                const port = Number(opts.port ?? 443)
                const protocol = opts.protocol ?? "https:"
                const servername = opts.servername ?? host
                const rawSock = await openSocks5(host, port, 20_000, route.port)
                if (protocol === "https:") {
                  const tls = tlsMod.connect({
                    socket: rawSock,
                    servername,
                    ALPNProtocols: ["http/1.1"],
                  })
                  const onSecure = () => {
                    tls.removeListener("error", onErr)
                    cb(null, tls as unknown as import("node:net").Socket)
                  }
                  const onErr = (e: Error) => {
                    tls.removeListener("secureConnect", onSecure)
                    cb(e, null)
                  }
                  tls.once("secureConnect", onSecure)
                  tls.once("error", onErr)
                } else {
                  cb(null, rawSock)
                }
              } catch (e) {
                cb(e as Error, null)
              }
            },
            keepAliveTimeout: 10_000,
            keepAliveMaxTimeout: 20_000,
            pipelining: 0,
          } as never)
        : null
    ) as import("undici").Agent
    _socksFetchAgents.set(route.port, agent)
  }
  const tag = route.label.toLowerCase()
  try {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    diag(`[${tag}Fetch] -> ${url}`)
  } catch { /* ignore */ }
  // undici.fetch accepts a dispatcher option that overrides the global.
  // Pass our SOCKS agent so this exact call goes through the route's
  // listener regardless of what the global dispatcher is set to.
  const res = (await (undici as unknown as {
    fetch: (
      u: Parameters<typeof globalThis.fetch>[0],
      init?: Omit<RequestInit, "dispatcher"> & { dispatcher?: unknown },
    ) => Promise<Response>
  }).fetch(input, { ...init, dispatcher: agent })) as Response
  try {
    diag(`[${tag}Fetch] <- status=${res.status} url=${res.url}`)
  } catch { /* ignore */ }
  return res
}

export function torFetch(input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit): Promise<Response> {
  return socksFetch(TOR_ROUTE, input, init)
}

export function warpFetch(input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit): Promise<Response> {
  return socksFetch(WARP_ROUTE, input, init)
}

// Route through whichever egress the settings select right now. This is what
// provider/bootstrap call sites should use: in WARP mode opencode.ai must
// ride the WARP proxy-mode SOCKS listener, not Tor's.
export async function egressFetch(input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit): Promise<Response> {
  if (resolved().egress === "tor") return socksFetch(TOR_ROUTE, input, init)
  if (!findWarp()) {
    // WARP is optional: without warp-cli there is no proxy-mode listener,
    // and the pre-proxy-mode behavior was a direct connection. Keep that
    // instead of pointing opencode.ai at a dead port.
    diag("[egressFetch] warp-cli not installed; direct connection")
    const undici = (await import("undici")) as typeof import("undici")
    return undici.fetch(input as never, init as never) as Promise<Response>
  }
  return socksFetch(WARP_ROUTE, input, init)
}

// Reset a route's fetch agent so the next call opens a fresh tunnel (useful
// after SIGNAL NEWNYM / a WARP registration rotation).
export function resetSocksFetchAgent(route: SocksRoute): void {
  try { _socksFetchAgents.get(route.port)?.destroy() } catch { /* ignore */ }
  _socksFetchAgents.delete(route.port)
}

export function resetTorFetchAgent(): void {
  resetSocksFetchAgent(TOR_ROUTE)
}

export function resetWarpFetchAgent(): void {
  resetSocksFetchAgent(WARP_ROUTE)
}

// Monkey-patch globalThis.fetch so EVERY fetch call in the sidecar goes
// through our router.
//
// Why this is necessary: @opencode/ai's RequestExecutor uses
// FetchHttpClient.Fetch, which by default is bound to globalThis.fetch.
// Node's built-in globalThis.fetch is backed by Node's INTERNAL undici
// (not the "undici" npm package). Calling setGlobalDispatcher on the
// imported undici does not affect Node's built-in fetch, which is why
// our dispatcher plumbing never saw opencode.ai traffic.
//
// Replacing globalThis.fetch itself makes every consumer (effect/http
// FetchHttpClient, the AI SDK, random utility code, the auto-updater)
// go through our routing decision. opencode.ai hosts go through egressFetch
// (SOCKS5 to bundled Tor or to WARP's proxy-mode listener, per the egress
// setting); everything else falls through to the original native fetch
// untouched, so BYOK calls, R2 downloads, model catalog fetches, etc. are
// not slowed down by the egress proxy.
let _globalFetchOverridden = false
let _originalGlobalFetch: typeof globalThis.fetch | null = null
export function installGlobalFetchOverride(): { installed: boolean; reason?: string } {
  if (_globalFetchOverridden) return { installed: true }
  if (typeof globalThis.fetch !== "function") return { installed: false, reason: "globalThis.fetch not a function" }
  _originalGlobalFetch = globalThis.fetch.bind(globalThis)
  const routed: typeof globalThis.fetch = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit): Promise<Response> => {
    try {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : (input as Request).url
      const host = new URL(url).hostname.toLowerCase()
      if (shouldRouteThroughSocks(host)) {
        diag(`[global-fetch] routing ${host} through egressFetch (${resolved().egress})`)
        return (await egressFetch(input, init)) as Response
      }
    } catch (e) {
      diag(`[global-fetch] ERROR extracting url: ${(e as Error).message}, using original fetch`)
    }
    return _originalGlobalFetch!(input as Parameters<typeof globalThis.fetch>[0], init)
  }) as typeof globalThis.fetch
  ;(globalThis as { fetch: typeof globalThis.fetch }).fetch = routed
  _globalFetchOverridden = true
  diag(`[global-fetch] globalThis.fetch replaced with router`)
  return { installed: true }
}

// Remove the process-level egress router. The caller reinstalls the
// TLS-impersonation wrapper afterwards (see larpcode-egress.ts).
export function uninstallGlobalFetchOverride(): { removed: boolean } {
  if (!_globalFetchOverridden || !_originalGlobalFetch) return { removed: false }
  ;(globalThis as { fetch: typeof globalThis.fetch }).fetch = _originalGlobalFetch
  _globalFetchOverridden = false
  _originalGlobalFetch = null
  diag(`[global-fetch] override removed`)
  return { removed: true }
}

// For the reset handler: tear down the global dispatcher so idle keep-alive
// sockets through the OLD route identity are dropped, then rebuild it fresh
// so the next request opens a new SOCKS tunnel (which lands on the new Tor
// circuit after NEWNYM, or on the new WARP registration after rotation).
export async function recycleSocksPool(route: SocksRoute): Promise<void> {
  try {
    const undici = (await import("undici")) as UndiciModule
    const current = undici.getGlobalDispatcher()
    try {
      await (current as unknown as { destroy?: (e?: Error) => Promise<void> }).destroy?.()
    } catch { /* ignore */ }
    installedRoute = null
    installedAgents = null
    await installSocksRoutingDispatcher(route)
  } catch {
    /* non-fatal: next request opens a fresh tunnel anyway */
  }
  // Also tear down the standalone fetch agent so provider-level fetch calls
  // open a fresh tunnel through the new identity.
  resetSocksFetchAgent(route)
}

export function recycleTorPool(): Promise<void> {
  return recycleSocksPool(TOR_ROUTE)
}

export function recycleWarpPool(): Promise<void> {
  return recycleSocksPool(WARP_ROUTE)
}
