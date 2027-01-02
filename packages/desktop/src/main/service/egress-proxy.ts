// Thin desktop-main driver for the egress proxy lifecycle machine. It polls the
// sidecar's public egress state, reads the authenticated client descriptor only
// while WARP or Tor is ready, and points the Electron session at either the
// sidecar's loopback wireproxy listener, its Tor HTTP bridge (app-scoped via
// PAC), or a fail-closed reject listener. It never starts a tunnel and never
// falls back to a direct connection for routed hosts while WARP/Tor is selected.

import { app, BrowserWindow, ipcMain, Notification, session, type ProxyConfig, type Session } from "electron"
import { createServer, type Server } from "node:net"
import {
  EGRESS_PROXY_CHANNEL,
  EGRESS_PROXY_RETRY_CHANNEL,
  EGRESS_PROXY_STATUS_CHANNEL,
  type EgressProxyPublic,
} from "../../shared/egress-proxy"
import { nativeT } from "../native/translations"
import { SidecarCredentials } from "./sidecar-credentials"
import {
  initialState,
  loginCredentials,
  publicState,
  targetFor,
  transition,
  type Observation,
  type State,
  type TorEndpoint,
  type WarpEndpoint,
} from "./egress-proxy-machine"
import { dependencyFailureNotice } from "./egress-dependency"

const POLL_INTERVAL_MS = 1_000
const FETCH_TIMEOUT_MS = 2_000
const LOOPBACK_BYPASS = "localhost;127.0.0.1;[::1]"

type Sidecar = SidecarCredentials.Data

type SidecarState = {
  readonly mode?: string
  readonly phase?: string
  readonly step?: string
  readonly error?: string
  readonly exitIp?: string
}

type ClientDescriptor = {
  readonly ok?: boolean
  readonly mode?: string
  readonly phase?: string
  readonly ready?: boolean
  readonly step?: string
  readonly error?: string
  readonly exitIp?: string
  readonly warp?: { readonly httpUrl?: string; readonly socksUrl?: string }
  readonly tor?: { readonly socksUrl?: string; readonly httpUrl?: string; readonly httpPort?: number }
  readonly psiphon?: { readonly httpUrl?: string }
  readonly lantern?: { readonly httpUrl?: string; readonly socksUrl?: string }
}

export type Handle = {
  stop(): Promise<void>
}

export async function startEgressProxy(): Promise<Handle> {
  const ses = session.defaultSession
  const reject = await startRejectProxy()
  const prior = await capturePriorProxy(ses)
  let current = initialState(prior)
  let appliedKey = JSON.stringify(prior)
  let publicKey = JSON.stringify(publicState(current))
  let seq = 0
  let stopped = false
  let polling = false
  let pollAgain = false
  let pollTimer: ReturnType<typeof setInterval> | undefined
  let syncChain: Promise<void> = Promise.resolve()
  let notifiedDependency: string | undefined

  const publish = (value: EgressProxyPublic) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue
      try {
        win.webContents.send(EGRESS_PROXY_CHANNEL, value)
      } catch {
        /* a window can close between the check and the send */
      }
    }
  }

  const commit = (next: State) => {
    if (next === current) return
    current = next
    const value = publicState(current)
    const key = JSON.stringify(value)
    if (key !== publicKey) {
      publicKey = key
      publish(value)
    }
    scheduleSync()
  }

  const configFor = (host: string, port: number): ProxyConfig => ({
    mode: "fixed_servers",
    proxyRules: `http=${host}:${port};https=${host}:${port}`,
    proxyBypassRules: LOOPBACK_BYPASS,
  })

  // Tor is app-scoped: only opencode.ai hosts go through the sidecar's HTTP
  // CONNECT bridge; every other Electron request stays direct.
  const configForTor = (host: string, port: number): ProxyConfig => ({
    mode: "pac_script",
    pacScript: pacScriptUrl(host, port),
  })

  const desiredFor = (state: State) => {
    if (state.status === "waiting" && state.reason === "applying" && state.pending) {
      const endpoint = state.pending.endpoint
      return {
        config:
          state.pending.kind === "warp"
            ? configFor(endpoint.host, endpoint.port)
            : configForTor(endpoint.host, endpoint.port),
        attempt: state.attempt,
      }
    }
    const target = targetFor(state)
    if (target.kind === "warp") return { config: configFor(target.host, target.port) }
    if (target.kind === "tor") return { config: configForTor(target.host, target.port) }
    if (target.kind === "reject") return { config: configFor(reject.host, reject.port) }
    if (target.kind === "tor-reject") return { config: configForTor(reject.host, reject.port) }
    return { config: target.config }
  }

  const syncOnce = async () => {
    for (let step = 0; step < 5 && !stopped; step += 1) {
      const desired = desiredFor(current)
      const key = JSON.stringify(desired.config)
      if (key === appliedKey) return
      if (desired.attempt !== undefined) {
        try {
          await ses.setProxy(desired.config)
          appliedKey = key
          commit(
            transition(current, {
              type: "proxy.applied",
              attempt: desired.attempt,
            }),
          )
        } catch (error) {
          commit(
            transition(current, {
              type: "proxy.failed",
              attempt: desired.attempt,
              error: nativeT("desktop.egress.proxyFailed", {
                error: error instanceof Error ? error.message : String(error),
              }),
            }),
          )
        }
        continue
      }
      try {
        await ses.setProxy(desired.config)
        appliedKey = key
      } catch (error) {
        // The reject listener and the captured prior config are the only
        // remaining fail-safe targets. Leave the current proxy untouched and
        // retry on the next observation rather than falling back direct.
        console.warn("[egress-proxy] setProxy failed", error)
        return
      }
    }
  }

  const scheduleSync = () => {
    if (stopped) return
    syncChain = syncChain.then(syncOnce).catch((error) => console.warn("[egress-proxy] sync failed", error))
  }

  const notifyDependency = (notice: { message: string; hint: string }) => {
    try {
      if (!Notification.isSupported()) return
      const notification = new Notification({
        title: nativeT("desktop.egress.dependencyTitle"),
        body: nativeT("desktop.egress.dependencyMessage", notice),
      })
      notification.on("click", () => {
        const win = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed())
        win?.show()
        win?.focus()
      })
      notification.show()
    } catch (error) {
      console.warn("[egress-proxy] dependency notification failed", error)
    }
  }

  const observe = (observation: Observation) => {
    seq += 1
    const failed = observation.kind === "warp" || observation.kind === "tor" ? observation : undefined
    const notice =
      failed && failed.phase === "failed" ? dependencyFailureNotice({ step: failed.step, error: failed.error }) : undefined
    if (notice) {
      const key = `${failed?.kind ?? ""}|${failed?.step ?? ""}|${failed?.error ?? ""}`
      if (key !== notifiedDependency) {
        notifiedDependency = key
        notifyDependency(notice)
      }
    } else {
      notifiedDependency = undefined
    }
    commit(transition(current, { type: "observed", seq, observation }))
  }

  const readSidecar = async (sidecar: Sidecar): Promise<Observation> => {
    const authorization = SidecarCredentials.authorization(sidecar, `${sidecar.url}/_larpcode/egress`)
    const headers: Record<string, string> = authorization ? { authorization } : {}
    let stateResponse: Response
    try {
      stateResponse = await directFetch(`${sidecar.url}/_larpcode/egress`, headers)
    } catch (error) {
      return { kind: "unavailable", error: error instanceof Error ? error.message : String(error) }
    }
    if (!stateResponse.ok) return { kind: "unavailable", error: `egress state returned HTTP ${stateResponse.status}` }
    let body: { ok?: boolean; state?: SidecarState }
    try {
      body = (await stateResponse.json()) as { ok?: boolean; state?: SidecarState }
    } catch {
      return { kind: "unavailable", error: "egress state was not valid JSON" }
    }
    if (!body.ok || !body.state) return { kind: "unavailable", error: "egress state was malformed" }
    const state = body.state
    if (state.mode === "direct") return { kind: "direct" }
    if (state.mode === "tor") {
      if (state.phase === "starting" || state.phase === "rotating" || state.phase === "failed") {
        return {
          kind: "tor",
          phase: state.phase,
          step: state.step,
          error: state.error,
          exitIp: state.exitIp,
        }
      }
      if (state.phase !== "ready" && state.phase !== "active") {
        return {
          kind: "tor",
          phase: "starting",
          step: state.step ?? state.phase,
          error: state.error,
          exitIp: state.exitIp,
        }
      }
      const fetched = await fetchDescriptor(sidecar)
      if (!fetched.descriptor) {
        return {
          kind: "tor",
          phase: state.phase,
          step: "desktop proxy descriptor",
          error: fetched.error,
          exitIp: state.exitIp,
        }
      }
      const descriptor = fetched.descriptor
      const endpoint = parseTorEndpoint(descriptor)
      if (!descriptor.ok || !descriptor.ready || descriptor.mode !== "tor" || !endpoint) {
        return {
          kind: "tor",
          phase: state.phase,
          step: "desktop proxy descriptor",
          error: descriptor.error ?? "Tor HTTP bridge endpoint is missing",
          exitIp: descriptor.exitIp ?? state.exitIp,
        }
      }
      return {
        kind: "tor",
        phase: state.phase,
        step: descriptor.step,
        error: descriptor.error,
        exitIp: descriptor.exitIp ?? state.exitIp,
        endpoint,
      }
    }
    if (state.mode === "hybrid") {
      if (state.phase === "starting" || state.phase === "rotating" || state.phase === "failed") {
        return {
          kind: "warp",
          phase: state.phase,
          step: state.step,
          error: state.error,
          exitIp: state.exitIp,
        }
      }
      if (state.phase !== "ready" && state.phase !== "active") {
        return {
          kind: "warp",
          phase: "starting",
          step: state.step ?? state.phase,
          error: state.error,
          exitIp: state.exitIp,
        }
      }
      const fetched = await fetchDescriptor(sidecar)
      if (!fetched.descriptor) {
        return {
          kind: "warp",
          phase: state.phase,
          step: "desktop proxy descriptor",
          error: fetched.error,
          exitIp: state.exitIp,
        }
      }
      const descriptor = fetched.descriptor
      const warpEndpoint = parseWarpEndpoint(descriptor)
      if (descriptor.ok && descriptor.ready && warpEndpoint) {
        return {
          kind: "warp",
          phase: state.phase,
          step: descriptor.step,
          error: descriptor.error,
          exitIp: descriptor.exitIp ?? state.exitIp,
          endpoint: warpEndpoint,
        }
      }
      // Psiphon, Lantern, and Tor are app-scoped in Hybrid: only opencode.ai
      // hosts route through their loopback HTTP proxies; other hosts stay direct.
      for (const value of [descriptor.psiphon?.httpUrl, descriptor.lantern?.httpUrl]) {
        const fallbackEndpoint = parseLoopbackHttpEndpoint(value)
        if (descriptor.ok && descriptor.ready && fallbackEndpoint) {
          return {
            kind: "tor",
            phase: state.phase,
            step: descriptor.step,
            error: descriptor.error,
            exitIp: descriptor.exitIp ?? state.exitIp,
            endpoint: fallbackEndpoint,
          }
        }
      }
      const torEndpoint = parseTorEndpoint(descriptor)
      if (descriptor.ok && descriptor.ready && torEndpoint) {
        return {
          kind: "tor",
          phase: state.phase,
          step: descriptor.step,
          error: descriptor.error,
          exitIp: descriptor.exitIp ?? state.exitIp,
          endpoint: torEndpoint,
        }
      }
      return {
        kind: "warp",
        phase: state.phase,
        step: "desktop proxy descriptor",
        error: descriptor.error ?? "Hybrid proxy endpoint is missing",
        exitIp: descriptor.exitIp ?? state.exitIp,
      }
    }
    if (state.mode !== "warp") return { kind: "unavailable", error: "egress state has an unknown mode" }

    if (state.phase === "starting" || state.phase === "rotating" || state.phase === "failed") {
      return {
        kind: "warp",
        phase: state.phase,
        step: state.step,
        error: state.error,
        exitIp: state.exitIp,
      }
    }
    if (state.phase !== "ready" && state.phase !== "active") {
      return {
        kind: "warp",
        phase: "starting",
        step: state.step ?? state.phase,
        error: state.error,
        exitIp: state.exitIp,
      }
    }

    // Read the credential-bearing descriptor only while the server says WARP is
    // ready. The endpoint stays in memory and never reaches the renderer.
    const fetched = await fetchDescriptor(sidecar)
    if (!fetched.descriptor) {
      return {
        kind: "warp",
        phase: state.phase,
        step: "desktop proxy descriptor",
        error: fetched.error,
        exitIp: state.exitIp,
      }
    }
    const descriptor = fetched.descriptor
    const endpoint = parseWarpEndpoint(descriptor)
    if (!descriptor.ok || !descriptor.ready || !endpoint) {
      return {
        kind: "warp",
        phase: state.phase,
        step: "desktop proxy descriptor",
        error: descriptor.error ?? "WARP proxy endpoint is missing",
        exitIp: descriptor.exitIp ?? state.exitIp,
      }
    }
    return {
      kind: "warp",
      phase: state.phase,
      step: descriptor.step,
      error: descriptor.error,
      exitIp: descriptor.exitIp ?? state.exitIp,
      endpoint,
    }
  }

  const fetchDescriptor = async (
    sidecar: Sidecar,
  ): Promise<{ descriptor?: ClientDescriptor; error?: string }> => {
    const clientUrl = `${sidecar.url}/_larpcode/egress/client`
    const clientAuthorization = SidecarCredentials.authorization(sidecar, clientUrl)
    let response: Response
    try {
      response = await directFetch(clientUrl, clientAuthorization ? { authorization: clientAuthorization } : {})
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
    if (!response.ok) return { error: `egress client returned HTTP ${response.status}` }
    try {
      return { descriptor: (await response.json()) as ClientDescriptor }
    } catch {
      return { error: "egress client was not valid JSON" }
    }
  }

  const poll = async () => {
    if (stopped) return
    if (polling) {
      pollAgain = true
      return
    }
    polling = true
    try {
      const sidecar = SidecarCredentials.get()
      if (!sidecar) {
        observe({ kind: "unavailable", error: nativeT("desktop.egress.sidecarUnavailable") })
        return
      }
      const observation = await readSidecar(sidecar)
      if (!stopped) observe(observation)
    } finally {
      polling = false
      if (pollAgain && !stopped) {
        pollAgain = false
        void poll()
      }
    }
  }

  const onLogin = (
    event: Electron.Event,
    _webContents: Electron.WebContents | null,
    _details: Electron.AuthenticationResponseDetails,
    authInfo: Electron.AuthInfo,
    callback: (username?: string, password?: string) => void,
  ) => {
    const credentials = loginCredentials(current, authInfo)
    if (!credentials) return
    event.preventDefault()
    callback(credentials.username, credentials.password)
  }

  const unsubscribe = SidecarCredentials.onChange(() => void poll())
  app.on("login", onLogin)

  try {
    ipcMain.removeHandler(EGRESS_PROXY_STATUS_CHANNEL)
  } catch {
    /* no prior handler */
  }
  try {
    ipcMain.removeHandler(EGRESS_PROXY_RETRY_CHANNEL)
  } catch {
    /* no prior handler */
  }
  ipcMain.handle(EGRESS_PROXY_STATUS_CHANNEL, () => publicState(current))
  ipcMain.handle(EGRESS_PROXY_RETRY_CHANNEL, () => {
    commit(transition(current, { type: "retry" }))
  })

  publish(publicState(current))
  pollTimer = setInterval(() => void poll(), POLL_INTERVAL_MS)
  void poll()

  return {
    async stop() {
      if (stopped) return
      stopped = true
      if (pollTimer) clearInterval(pollTimer)
      unsubscribe()
      app.off("login", onLogin)
      ipcMain.removeHandler(EGRESS_PROXY_STATUS_CHANNEL)
      ipcMain.removeHandler(EGRESS_PROXY_RETRY_CHANNEL)
      await syncChain.catch(() => undefined)
      try {
        await ses.setProxy(prior)
      } catch (error) {
        console.warn("[egress-proxy] failed to restore the prior proxy config", error)
      }
      await new Promise<void>((resolve) => reject.server.close(() => resolve()))
    },
  }
}

function directFetch(url: string, headers: Record<string, string>): Promise<Response> {
  return fetch(url, {
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    // Node's fetch ignores this field; keeping it explicit documents that the
    // sidecar control request must not pick up a route decision.
    proxy: false,
  } as RequestInit & { proxy: boolean })
}

function parseWarpEndpoint(descriptor: ClientDescriptor): WarpEndpoint | undefined {
  const value = descriptor.warp?.httpUrl
  if (!value || !URL.canParse(value)) return undefined
  const url = new URL(value)
  if (url.protocol !== "http:") return undefined
  const port = Number(url.port)
  if (!url.hostname || !Number.isInteger(port) || port <= 0 || port > 65_535) return undefined
  const username = decodeURIComponent(url.username)
  const password = decodeURIComponent(url.password)
  if (!username || !password) return undefined
  return { host: url.hostname, port, username, password }
}

function parseLoopbackHttpEndpoint(value: string | undefined): TorEndpoint | undefined {
  if (!value || !URL.canParse(value)) return undefined
  const url = new URL(value)
  if (url.protocol !== "http:") return undefined
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost" && url.hostname !== "[::1]") return undefined
  if (url.username || url.password) return undefined
  const port = Number(url.port)
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return undefined
  return { host: url.hostname, port }
}

function parseTorEndpoint(descriptor: ClientDescriptor): TorEndpoint | undefined {
  return parseLoopbackHttpEndpoint(descriptor.tor?.httpUrl)
}

function pacScriptUrl(proxyHost: string, proxyPort: number): string {
  const proxy = JSON.stringify(`PROXY ${proxyHost}:${proxyPort}`)
  const script =
    "function FindProxyForURL(url, host) {\n" +
    "  var h = String(host).toLowerCase();\n" +
    "  while (h.length > 0 && h.charAt(h.length - 1) === '.') h = h.slice(0, -1);\n" +
    `  if (h === 'opencode.ai' || (h.length > 12 && h.slice(-12) === '.opencode.ai')) return ${proxy};\n` +
    "  return 'DIRECT';\n" +
    "}\n"
  return `data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(script, "utf8").toString("base64")}`
}

async function startRejectProxy(): Promise<{ host: string; port: number; server: Server }> {
  const server = createServer((socket) => socket.destroy())
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === "string") {
    server.close()
    throw new Error("Failed to bind the desktop egress reject listener")
  }
  return { host: address.address, port: address.port, server }
}

async function capturePriorProxy(ses: Session): Promise<ProxyConfig> {
  try {
    const resolved = (await ses.resolveProxy("https://opencode.ai/")).trim()
    // Chromium's session starts in system mode. DIRECT is equivalent to the
    // normal connection, while a system proxy/PAC must be restored as system.
    return resolved === "DIRECT" ? { mode: "direct" } : { mode: "system" }
  } catch {
    return { mode: "system" }
  }
}
