import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import {
  EGRESS_PROXY_CHANNEL,
  EGRESS_PROXY_RETRY_CHANNEL,
  EGRESS_PROXY_STATUS_CHANNEL,
  type EgressProxyPublic,
} from "../../shared/egress-proxy"
import { electronMock, electronMockState } from "../../../test/electron-mock"

type FakeWindow = {
  destroyed: boolean
  sent: Array<{ channel: string; value: EgressProxyPublic }>
  isDestroyed(): boolean
  webContents: { send(channel: string, value: EgressProxyPublic): void }
}

const { windows, appListeners, ipcHandlers, proxyCalls, notifications } = electronMockState

function emitLogin(authInfo: { isProxy: boolean; host: string; port: number }) {
  let prevented = false
  let credentials: { username?: string; password?: string } | undefined
  const event = {
    preventDefault() {
      prevented = true
    },
  }
  for (const listener of appListeners.get("login") ?? []) {
    listener(event, null, {}, authInfo, (username, password) => {
      credentials = { username, password }
    })
  }
  return { prevented, credentials }
}

mock.module("electron", () => electronMock)

const SidecarCredentials = await import("./sidecar-credentials")
const { startEgressProxy } = await import("./egress-proxy")

const originalFetch = globalThis.fetch
const fetchCalls: Array<{ url: string; init: Record<string, unknown> | undefined }> = []
let fetchHandler: (url: string, init: Record<string, unknown> | undefined) => Response | Promise<Response> = () =>
  Response.json({ ok: true, state: { mode: "direct", phase: "off" } })
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url
  fetchCalls.push({ url, init: init as Record<string, unknown> | undefined })
  return fetchHandler(url, init as Record<string, unknown> | undefined)
}) as unknown as typeof fetch

afterAll(() => {
  globalThis.fetch = originalFetch
})

const SIDECAR = { url: "http://127.0.0.1:4096", password: "secret" }
const AUTH = `Basic ${Buffer.from("opencode:secret").toString("base64")}`
const WARP_HTTP_URL = "http://warpuser:warppass@127.0.0.1:43123"

let handle: { stop(): Promise<void> } | undefined

beforeEach(() => {
  windows.length = 0
  const sent: FakeWindow["sent"] = []
  const win: FakeWindow = {
    destroyed: false,
    sent,
    isDestroyed() {
      return this.destroyed
    },
    webContents: {
      send(channel, value) {
        sent.push({ channel, value })
      },
    },
  }
  windows.push(win)
  appListeners.clear()
  ipcHandlers.clear()
  proxyCalls.length = 0
  notifications.length = 0
  fetchCalls.length = 0
  electronMockState.setProxyImpl = async (config) => {
    proxyCalls.push(config)
  }
  electronMockState.resolveProxyResult = "DIRECT"
  fetchHandler = () => Response.json({ ok: true, state: { mode: "direct", phase: "off" } })
  SidecarCredentials.set({ ...SIDECAR })
})

afterEach(async () => {
  if (handle) {
    await handle.stop()
    handle = undefined
  }
  for (const listener of [...(appListeners.get("login") ?? [])]) {
    appListeners.get("login")?.delete(listener)
  }
})

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = fn()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("timed out waiting for condition")
}

function published(): EgressProxyPublic[] {
  return windows[0]!.sent.filter((entry) => entry.channel === EGRESS_PROXY_CHANNEL).map((entry) => entry.value)
}

function latestPublished(): EgressProxyPublic | undefined {
  return published().at(-1)
}

function warpState(phase: string, extra: Record<string, unknown> = {}) {
  return { ok: true, state: { mode: "warp", phase, exitIp: "203.0.113.5", ...extra } }
}

function warpDescriptor(httpUrl = WARP_HTTP_URL, extra: Record<string, unknown> = {}) {
  return {
    ok: true,
    mode: "warp",
    phase: "ready",
    ready: true,
    exitIp: "203.0.113.5",
    warp: { httpUrl },
    ...extra,
  }
}

function torState(phase: string, extra: Record<string, unknown> = {}) {
  return { ok: true, state: { mode: "tor", phase, exitIp: "198.51.100.7", ...extra } }
}

function torDescriptor(httpUrl = "http://127.0.0.1:43125", extra: Record<string, unknown> = {}) {
  return {
    ok: true,
    mode: "tor",
    phase: "ready",
    ready: true,
    exitIp: "198.51.100.7",
    tor: { httpUrl, httpPort: 43125 },
    ...extra,
  }
}

function hybridState(phase: string, extra: Record<string, unknown> = {}) {
  return { ok: true, state: { mode: "hybrid", phase, exitIp: "203.0.113.5", ...extra } }
}

function hybridDescriptor(extra: Record<string, unknown> = {}) {
  return {
    ok: true,
    mode: "hybrid",
    phase: "ready",
    ready: true,
    exitIp: "203.0.113.5",
    warp: { httpUrl: WARP_HTTP_URL },
    tor: { httpUrl: "http://127.0.0.1:43125", httpPort: 43125 },
    ...extra,
  }
}

function pacScriptOf(config: Record<string, unknown>): string {
  expect(config.mode).toBe("pac_script")
  const value = String(config.pacScript)
  const prefix = "data:application/x-ns-proxy-autoconfig;base64,"
  expect(value.startsWith(prefix)).toBe(true)
  return Buffer.from(value.slice(prefix.length), "base64").toString("utf8")
}

function installRoutes(options: { state: () => unknown; client?: () => unknown }) {
  fetchHandler = (url) => {
    if (url === `${SIDECAR.url}/_larpcode/egress`) return Response.json(options.state())
    if (url === `${SIDECAR.url}/_larpcode/egress/client`) {
      return options.client ? Response.json(options.client()) : Response.json(warpDescriptor())
    }
    return new Response("not found", { status: 404 })
  }
}

function triggerPoll() {
  SidecarCredentials.set({ ...SIDECAR })
}

async function startWithRoutes(options: { state: () => unknown; client?: () => unknown }) {
  installRoutes(options)
  handle = await startEgressProxy()
}

describe("desktop egress proxy driver", () => {
  test("applies the WARP proxy, answers login auth, follows rotations, and restores on Direct", async () => {
    let mode: "ready" | "active" = "ready"
    let clientUrl = WARP_HTTP_URL
    await startWithRoutes({
      state: () => warpState(mode, { phase: mode }),
      client: () => warpDescriptor(clientUrl),
    })

    const applied = await waitFor(() => {
      const value = latestPublished()
      return value?.status === "applied" ? value : undefined
    })
    expect(applied).toEqual({
      status: "applied",
      host: "127.0.0.1",
      port: 43123,
      exitIp: "203.0.113.5",
      phase: "ready",
    })
    expect(JSON.stringify(published())).not.toContain("warppass")
    expect(JSON.stringify(published())).not.toContain("warpuser")
    expect(proxyCalls.at(-1)).toEqual({
      mode: "fixed_servers",
      proxyRules: "http=127.0.0.1:43123;https=127.0.0.1:43123",
      proxyBypassRules: "localhost;127.0.0.1;[::1]",
    })

    const stateCalls = fetchCalls.filter((call) => call.url.endsWith("/_larpcode/egress"))
    const clientCalls = fetchCalls.filter((call) => call.url.endsWith("/_larpcode/egress/client"))
    expect(stateCalls.length).toBeGreaterThan(0)
    expect(clientCalls.length).toBeGreaterThan(0)
    expect(stateCalls[0]!.init).toMatchObject({
      headers: { authorization: AUTH },
      redirect: "error",
      proxy: false,
    })
    expect(clientCalls[0]!.init).toMatchObject({
      headers: { authorization: AUTH },
      redirect: "error",
      proxy: false,
    })

    const accepted = emitLogin({ isProxy: true, host: "127.0.0.1", port: 43123 })
    expect(accepted).toEqual({ prevented: true, credentials: { username: "warpuser", password: "warppass" } })
    expect(emitLogin({ isProxy: true, host: "127.0.0.1", port: 1 })).toEqual({
      prevented: false,
      credentials: undefined,
    })
    expect(emitLogin({ isProxy: false, host: "127.0.0.1", port: 43123 })).toEqual({
      prevented: false,
      credentials: undefined,
    })

    mode = "active"
    triggerPoll()
    await waitFor(() => {
      const value = latestPublished()
      return value?.status === "applied" && value.phase === "active" ? value : undefined
    })

    clientUrl = "http://warpuser:warppass@127.0.0.1:43124"
    triggerPoll()
    await waitFor(() => {
      const value = latestPublished()
      return value?.status === "applied" && value.port === 43124 ? value : undefined
    })
    expect(proxyCalls.at(-1)).toMatchObject({
      mode: "fixed_servers",
      proxyRules: "http=127.0.0.1:43124;https=127.0.0.1:43124",
    })

    fetchHandler = () => Response.json({ ok: true, state: { mode: "direct", phase: "off" } })
    triggerPoll()
    await waitFor(() => (latestPublished()?.status === "no-proxy" ? true : undefined))
    expect(proxyCalls.at(-1)).toEqual({ mode: "direct" })
  })

  test("fails closed while WARP starts or fails, reads client credentials only when ready, and restores a system proxy", async () => {
    electronMockState.resolveProxyResult = "PROXY 10.0.0.1:8080"
    let state: Record<string, unknown> = warpState("starting", { step: "Starting WARP" })
    await startWithRoutes({ state: () => state })

    const waiting = await waitFor(() => {
      const value = latestPublished()
      return value?.status === "waiting" ? value : undefined
    })
    expect(waiting).toMatchObject({ status: "waiting", reason: "server-starting", step: "Starting WARP" })
    const rejectConfig = proxyCalls.at(-1)!
    expect(rejectConfig.mode).toBe("fixed_servers")
    expect(rejectConfig.proxyRules).toMatch(/^http=127\.0\.0\.1:\d+;https=127\.0\.0\.1:\d+$/)
    expect(rejectConfig.proxyRules).not.toContain("43123")
    expect(rejectConfig.proxyBypassRules).toBe("localhost;127.0.0.1;[::1]")
    expect(fetchCalls.some((call) => call.url.endsWith("/client"))).toBe(false)

    state = warpState("failed", { step: "trace", error: "warp=off" })
    triggerPoll()
    await waitFor(() => {
      const value = latestPublished()
      return value?.status === "waiting" && value.reason === "server-failed" ? value : undefined
    })
    expect(fetchCalls.some((call) => call.url.endsWith("/client"))).toBe(false)

    state = warpState("ready")
    triggerPoll()
    const applied = await waitFor(() => {
      const value = latestPublished()
      return value?.status === "applied" ? value : undefined
    })
    expect(applied).toMatchObject({ status: "applied", port: 43123 })
    expect(fetchCalls.some((call) => call.url.endsWith("/client"))).toBe(true)

    fetchHandler = () => Response.json({ ok: true, state: { mode: "direct", phase: "off" } })
    triggerPoll()
    await waitFor(() => (latestPublished()?.status === "no-proxy" ? true : undefined))
    expect(proxyCalls.at(-1)).toEqual({ mode: "system" })

    await handle!.stop()
    handle = undefined
    expect(proxyCalls.at(-1)).toEqual({ mode: "system" })
    expect(ipcHandlers.has(EGRESS_PROXY_STATUS_CHANNEL)).toBe(false)
    expect(ipcHandlers.has(EGRESS_PROXY_RETRY_CHANNEL)).toBe(false)
    expect(appListeners.get("login")?.size ?? 0).toBe(0)
  })

  test("routes only opencode.ai through the Tor HTTP bridge and rejects while Tor is not ready", async () => {
    let state: Record<string, unknown> = torState("starting", { step: "Bootstrapping Tor" })
    let client = torDescriptor()
    await startWithRoutes({ state: () => state, client: () => client })

    const waiting = await waitFor(() => {
      const value = latestPublished()
      return value?.status === "waiting" ? value : undefined
    })
    expect(waiting).toMatchObject({ status: "waiting", reason: "server-starting", step: "Bootstrapping Tor" })
    const rejectScript = pacScriptOf(proxyCalls.at(-1)!)
    expect(rejectScript).toContain("opencode.ai")
    expect(rejectScript).not.toContain("43125")
    expect(rejectScript).toMatch(/PROXY 127\.0\.0\.1:\d+/)
    expect(rejectScript).toContain("DIRECT")
    expect(fetchCalls.some((call) => call.url.endsWith("/_larpcode/egress/client"))).toBe(false)

    state = torState("ready")
    triggerPoll()
    const applied = await waitFor(() => {
      const value = latestPublished()
      return value?.status === "applied" ? value : undefined
    })
    expect(applied).toEqual({
      status: "applied",
      host: "127.0.0.1",
      port: 43125,
      exitIp: "198.51.100.7",
      phase: "ready",
    })
    const script = pacScriptOf(proxyCalls.at(-1)!)
    expect(script).toContain("return 'DIRECT';")
    expect(script).toContain("PROXY 127.0.0.1:43125")
    expect(script).toContain("'.opencode.ai'")
    expect(script).not.toContain("password")

    // Rotation moves the PAC to the new bridge port.
    client = torDescriptor("http://127.0.0.1:43126", { tor: { httpUrl: "http://127.0.0.1:43126", httpPort: 43126 } })
    triggerPoll()
    await waitFor(() => {
      const value = latestPublished()
      return value?.status === "applied" && value.port === 43126 ? value : undefined
    })
    expect(pacScriptOf(proxyCalls.at(-1)!)).toContain("PROXY 127.0.0.1:43126")

    fetchHandler = () => Response.json({ ok: true, state: { mode: "direct", phase: "off" } })
    triggerPoll()
    await waitFor(() => (latestPublished()?.status === "no-proxy" ? true : undefined))
    expect(proxyCalls.at(-1)).toEqual({ mode: "direct" })
  })

  test("prefers WARP in Hybrid and falls back to the Tor bridge when only Tor survived", async () => {
    await startWithRoutes({
      state: () => hybridState("ready"),
      client: () => hybridDescriptor(),
    })
    const applied = await waitFor(() => {
      const value = latestPublished()
      return value?.status === "applied" ? value : undefined
    })
    expect(applied).toEqual({
      status: "applied",
      host: "127.0.0.1",
      port: 43123,
      exitIp: "203.0.113.5",
      phase: "ready",
    })
    expect(proxyCalls.at(-1)).toEqual({
      mode: "fixed_servers",
      proxyRules: "http=127.0.0.1:43123;https=127.0.0.1:43123",
      proxyBypassRules: "localhost;127.0.0.1;[::1]",
    })

    fetchHandler = (url) => {
      if (url.endsWith("/_larpcode/egress")) return Response.json(hybridState("ready"))
      return Response.json(
        hybridDescriptor({
          warp: undefined,
          tor: { httpUrl: "http://127.0.0.1:43126", httpPort: 43126 },
        }),
      )
    }
    triggerPoll()
    await waitFor(() => {
      const value = latestPublished()
      return value?.status === "applied" && value.port === 43126 ? value : undefined
    })
    expect(pacScriptOf(proxyCalls.at(-1)!)).toContain("PROXY 127.0.0.1:43126")

    fetchHandler = (url) => {
      if (url.endsWith("/_larpcode/egress")) {
        return Response.json(hybridState("failed", { step: "trace", error: "WARP and Tor both failed" }))
      }
      return Response.json({ ok: false, error: "not ready" })
    }
    triggerPoll()
    await waitFor(() => {
      const value = latestPublished()
      return value?.status === "waiting" && value.reason === "server-failed" ? value : undefined
    })
  })

  test("falls back to Psiphon, then Lantern, then Tor loopback endpoints in Hybrid when WARP is unavailable", async () => {
    await startWithRoutes({
      state: () => hybridState("ready"),
      client: () => hybridDescriptor({
        warp: undefined,
        psiphon: { httpUrl: "http://127.0.0.1:43201" },
        lantern: { httpUrl: "http://127.0.0.1:43202", socksUrl: "socks5://127.0.0.1:43203" },
      }),
    })
    const psiphon = await waitFor(() => {
      const value = latestPublished()
      return value?.status === "applied" ? value : undefined
    })
    expect(psiphon).toMatchObject({ status: "applied", port: 43201 })
    expect(pacScriptOf(proxyCalls.at(-1)!)).toContain("PROXY 127.0.0.1:43201")

    fetchHandler = (url) => {
      if (url.endsWith("/_larpcode/egress")) return Response.json(hybridState("ready"))
      return Response.json(
        hybridDescriptor({
          warp: undefined,
          lantern: { httpUrl: "http://127.0.0.1:43202", socksUrl: "socks5://127.0.0.1:43203" },
        }),
      )
    }
    triggerPoll()
    await waitFor(() => {
      const value = latestPublished()
      return value?.status === "applied" && value.port === 43202 ? value : undefined
    })
    expect(pacScriptOf(proxyCalls.at(-1)!)).toContain("PROXY 127.0.0.1:43202")

    fetchHandler = (url) => {
      if (url.endsWith("/_larpcode/egress")) return Response.json(hybridState("ready"))
      return Response.json(
        hybridDescriptor({
          warp: undefined,
          psiphon: { httpUrl: "http://198.51.100.1:43201" },
          tor: { httpUrl: "http://127.0.0.1:43204", httpPort: 43204 },
        }),
      )
    }
    triggerPoll()
    await waitFor(() => {
      const value = latestPublished()
      return value?.status === "applied" && value.port === 43204 ? value : undefined
    })
    const pac = pacScriptOf(proxyCalls.at(-1)!)
    expect(pac).toContain("PROXY 127.0.0.1:43204")
    expect(pac).not.toContain("198.51.100.1")
  })

  test.each([
    ["missing", undefined],
    ["non-loopback", "http://198.51.100.1:43125"],
    ["SOCKS", "socks5://127.0.0.1:43125"],
    ["authenticated", "http://user:pass@127.0.0.1:43125"],
  ])("fails closed when the Tor descriptor has an invalid %s bridge endpoint", async (_, httpUrl) => {
    await startWithRoutes({
      state: () => torState("ready"),
      client: () => ({ ...torDescriptor(), tor: httpUrl === undefined ? {} : { httpUrl } }),
    })
    const failed = await waitFor(() => {
      const value = latestPublished()
      return value?.status === "failed" && value.code === "descriptor-failed" ? value : undefined
    })
    expect(failed).toMatchObject({
      status: "failed",
      code: "descriptor-failed",
      error: "Tor HTTP bridge endpoint is missing",
    })
    expect(pacScriptOf(proxyCalls.at(-1)!)).not.toContain("198.51.100.1")
  })

  test("fails closed on sidecar loss, recovers on reconnect, and reports descriptor failures", async () => {
    await startWithRoutes({
      state: () => warpState("ready"),
      client: () => warpDescriptor(),
    })
    await waitFor(() => (latestPublished()?.status === "applied" ? true : undefined))

    fetchHandler = () => {
      throw new Error("connect ECONNREFUSED")
    }
    triggerPoll()
    const down = await waitFor(() => {
      const value = latestPublished()
      return value?.status === "failed" ? value : undefined
    })
    expect(down).toMatchObject({ status: "failed", code: "sidecar-down", error: "connect ECONNREFUSED" })
    const rejectConfig = proxyCalls.at(-1)
    expect(rejectConfig?.mode).toBe("fixed_servers")
    expect(rejectConfig?.proxyRules).not.toContain("43123")

    fetchHandler = (url) => {
      if (url.endsWith("/_larpcode/egress")) return Response.json(warpState("ready"))
      return Response.json({ ok: true, ready: true, mode: "warp", phase: "ready" })
    }
    triggerPoll()
    const descriptorFailed = await waitFor(() => {
      const value = latestPublished()
      return value?.status === "failed" && value.code === "descriptor-failed" ? value : undefined
    })
    expect(descriptorFailed).toMatchObject({
      status: "failed",
      code: "descriptor-failed",
      error: "WARP proxy endpoint is missing",
    })

    const retry = ipcHandlers.get(EGRESS_PROXY_RETRY_CHANNEL)
    expect(retry).toBeDefined()
    retry!()
    const status = ipcHandlers.get(EGRESS_PROXY_STATUS_CHANNEL)
    expect(status!()).toMatchObject({ status: "waiting", reason: "server-starting" })

    fetchHandler = (url) => {
      if (url.endsWith("/_larpcode/egress")) return Response.json(warpState("ready"))
      return Response.json(warpDescriptor())
    }
    triggerPoll()
    const recovered = await waitFor(() => {
      const value = latestPublished()
      return value?.status === "applied" ? value : undefined
    })
    expect(recovered).toMatchObject({ status: "applied", port: 43123 })
  })

  test("reports setProxy failures with localized copy and retries only after an explicit retry", async () => {
    let fail = true
    electronMockState.setProxyImpl = async (config) => {
      proxyCalls.push(config)
      if (fail && config.mode === "fixed_servers" && String(config.proxyRules).includes("43123")) {
        throw new Error("boom")
      }
    }
    await startWithRoutes({
      state: () => warpState("ready"),
      client: () => warpDescriptor(),
    })

    const failed = await waitFor(() => {
      const value = latestPublished()
      return value?.status === "failed" ? value : undefined
    })
    expect(failed).toMatchObject({
      status: "failed",
      code: "apply-failed",
      error: "WARP proxy failed: boom. Retry in Network settings or switch to Direct.",
    })
    expect(proxyCalls.at(-1)).toMatchObject({ mode: "fixed_servers" })
    expect(proxyCalls.at(-1)?.proxyRules).not.toContain("43123")

    fail = false
    ipcHandlers.get(EGRESS_PROXY_RETRY_CHANNEL)!()
    expect(latestPublished()).toMatchObject({ status: "waiting", reason: "server-starting" })
    triggerPoll()
    const applied = await waitFor(() => {
      const value = latestPublished()
      return value?.status === "applied" ? value : undefined
    })
    expect(applied).toMatchObject({ status: "applied", port: 43123 })
  })

  test("ignores client descriptors with invalid endpoint URLs", async () => {
    await startWithRoutes({
      state: () => warpState("ready"),
      client: () => warpDescriptor("http://127.0.0.1:43123"),
    })
    const failed = await waitFor(() => {
      const value = latestPublished()
      return value?.status === "failed" ? value : undefined
    })
    expect(failed).toMatchObject({ status: "failed", code: "descriptor-failed" })
  })

  test("notifies once when WARP fails because a dependency is missing and again after recovery", async () => {
    let state: Record<string, unknown> = warpState("failed", {
      step: "dependency",
      error: "Missing WARP dependency: wireproxy=missing wgcf=missing",
    })
    await startWithRoutes({ state: () => state })
    await waitFor(() => (notifications.length > 0 ? true : undefined))
    expect(notifications).toHaveLength(1)
    expect(notifications[0]).toMatchObject({
      title: "Network dependency missing",
      shown: true,
    })
    expect(notifications[0]!.body).toContain("wireproxy and wgcf")
    expect(notifications[0]!.body).toContain("larpcode egress setup")

    // Repeated polls of the same failure do not spam the user.
    triggerPoll()
    await new Promise((resolve) => setTimeout(resolve, 50))
    triggerPoll()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(notifications).toHaveLength(1)

    state = { ok: true, state: { mode: "direct", phase: "off" } }
    triggerPoll()
    await waitFor(() => (latestPublished()?.status === "no-proxy" ? true : undefined))

    state = warpState("failed", {
      step: "install-wireproxy",
      error: "Could not install wireproxy 1.1.3: download failed with HTTP 500.",
    })
    triggerPoll()
    await waitFor(() => (notifications.length === 2 ? true : undefined))
    expect(notifications[1]!.body).toContain("wireproxy")
    expect(notifications[1]!.body).not.toContain("wgcf")
  })
})
