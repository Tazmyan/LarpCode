import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  EgressNotReadyError,
  blockHybridTunnel,
  clearHybridTunnelBlock,
  failoverHybridTunnel,
  getEgressSnapshot,
  hybridTunnelBlocked,
  recordTunnelOutcome,
  resetEgressSnapshot,
  resetHybridMetrics,
  selectHybridTunnel,
  setEgressSnapshot,
  type EgressSnapshot,
} from "../src/larpcode-egress-state.js"
import {
  assertCustomFetchUsable,
  classifyHost,
  decideRoute,
  installGlobalEgressFetch,
  isRoutedFetch,
  markRoutedFetch,
  matchesNoProxy,
  routeCertifiedFetch,
  routeFetch,
  routeUsesEgress,
  seedEgressSnapshot,
  selectTransport,
  supportsCertifiedProxy,
  uninstallGlobalEgressFetch,
  wrapEgressFetch,
} from "../src/larpcode-egress-router.js"

const warpUrl = "http://user:pass@127.0.0.1:41001"
const warpSocks = "socks5://suser:spass@127.0.0.1:41002"
const torSocks = "socks5h://127.0.0.1:42001"
const torHttp = "http://127.0.0.1:42003"

const warpReady: EgressSnapshot = {
  mode: "warp",
  phase: "ready",
  exitIp: "203.0.113.10",
  warp: { httpUrl: warpUrl, socksUrl: warpSocks, healthPort: 41003, exitIp: "203.0.113.10" },
}
const warpStarting: EgressSnapshot = { mode: "warp", phase: "starting", step: "Starting WARP" }
const warpFailed: EgressSnapshot = { mode: "warp", phase: "failed", step: "trace", error: "warp=off" }
const psiphonReady: EgressSnapshot = {
  mode: "hybrid",
  phase: "ready",
  exitIp: "192.0.2.10",
  psiphon: { httpUrl: "http://127.0.0.1:44001", exitIp: "192.0.2.10", port: 44001, region: "US" },
}
const lanternReady: EgressSnapshot = {
  mode: "hybrid",
  phase: "ready",
  exitIp: "192.0.2.20",
  lantern: {
    httpUrl: "http://127.0.0.1:44003",
    socksUrl: "socks5://127.0.0.1:44002",
    exitIp: "192.0.2.20",
    httpPort: 44003,
    socksPort: 44002,
  },
}
const torReady: EgressSnapshot = {
  mode: "tor",
  phase: "active",
  exitIp: "198.51.100.8",
  tor: { socksUrl: torSocks, httpUrl: torHttp, httpPort: 42003, controlPort: 42002, exitIp: "198.51.100.8" },
}
const torStarting: EgressSnapshot = { mode: "tor", phase: "starting", step: "Starting Tor" }
const direct: EgressSnapshot = { mode: "direct", phase: "off" }

const noProxyBefore = process.env.NO_PROXY
const lowerNoProxyBefore = process.env.no_proxy

beforeEach(() => {
  delete process.env.NO_PROXY
  delete process.env.no_proxy
  resetEgressSnapshot()
})

afterEach(() => {
  resetEgressSnapshot()
  if (noProxyBefore === undefined) delete process.env.NO_PROXY
  else process.env.NO_PROXY = noProxyBefore
  if (lowerNoProxyBefore === undefined) delete process.env.no_proxy
  else process.env.no_proxy = lowerNoProxyBefore
})

describe("egress routing decision table", () => {
  test("Direct passes every valid target through without a tunnel", () => {
    for (const target of ["https://api.kilo.ai/v1", "http://127.0.0.1:4096", "https://api.opencode.ai/v1"]) {
      expect(decideRoute("direct", target, warpReady)).toMatchObject({
        route: "direct",
        reason: "selected",
        needsTunnel: false,
      })
    }
  })

  test("WARP carries external hosts and keeps loopback, private, and LAN direct while ignoring NO_PROXY", () => {
    expect(decideRoute("warp", "https://api.kilo.ai/api/gateway", warpReady)).toEqual({
      route: "warp",
      reason: "selected",
      host: "api.kilo.ai",
      needsTunnel: true,
    })
    expect(decideRoute("warp", "https://opencode.ai/v1", warpReady)).toMatchObject({
      route: "warp",
      reason: "selected",
      needsTunnel: true,
    })
    expect(decideRoute("warp", new Request("https://example.com/path"), warpReady)).toMatchObject({
      route: "warp",
      reason: "selected",
      host: "example.com",
      needsTunnel: true,
    })

    const loopback = [
      "http://localhost:4096/",
      "http://api.localhost/",
      "http://127.0.0.1:8080/",
      "http://127.42.0.1/",
      "http://0.0.0.0/",
      "http://[::1]/",
      "http://[::]/",
    ]
    for (const target of loopback) {
      expect(decideRoute("warp", target, warpReady), target).toMatchObject({
        route: "direct",
        reason: "loopback",
        needsTunnel: false,
      })
    }

    const privateHosts = [
      "http://10.0.0.5/",
      "http://172.16.0.5/",
      "http://172.31.255.255/",
      "http://192.168.1.5/",
      "http://169.254.1.5/",
      "http://100.64.0.5/",
      "http://198.18.0.5/",
      "http://printer.local/",
      "http://service.internal/",
      "http://nas.lan/",
      "http://router.home.arpa/",
      "http://[fd00::1]/",
      "http://[fe80::1]/",
    ]
    for (const target of privateHosts) {
      expect(decideRoute("warp", target, warpReady), target).toMatchObject({
        route: "direct",
        reason: "private",
        needsTunnel: false,
      })
    }

    process.env.NO_PROXY = "kilo.ai"
    process.env.no_proxy = "api.kilo.ai"
    expect(decideRoute("warp", "https://api.kilo.ai/v1", warpReady)).toMatchObject({
      route: "warp",
      reason: "selected",
      needsTunnel: true,
    })
    expect(decideRoute("warp", "https://api.kilo.ai:8443/v1", warpReady)).toMatchObject({
      route: "warp",
      reason: "selected",
      needsTunnel: true,
    })
  })

  test("Tor only carries opencode.ai hosts and leaves everything else direct", () => {
    for (const target of ["https://opencode.ai/v1", "https://api.opencode.ai/v1", "https://models.opencode.ai/"]) {
      expect(decideRoute("tor", target, torReady), target).toEqual({
        route: "tor",
        reason: "tor-host",
        host: new URL(target).hostname,
        needsTunnel: true,
      })
    }
    for (const target of ["https://api.kilo.ai/v1", "https://notopencode.ai/", "https://opencode.ai.example.com/"]) {
      expect(decideRoute("tor", target, torReady), target).toMatchObject({
        route: "direct",
        reason: "not-tor-host",
        needsTunnel: false,
      })
    }
    expect(decideRoute("tor", "http://127.0.0.1/", torReady)).toMatchObject({ route: "direct", reason: "loopback" })
    process.env.NO_PROXY = "api.opencode.ai"
    expect(decideRoute("tor", "https://api.opencode.ai/v1", torReady)).toMatchObject({
      route: "tor",
      reason: "tor-host",
      needsTunnel: true,
    })
  })

  test("unready tunnels fail closed for the hosts they must carry", () => {
    expect(decideRoute("warp", "https://api.kilo.ai/v1", warpStarting)).toMatchObject({
      route: "warp",
      reason: "not-ready",
      needsTunnel: true,
    })
    expect(decideRoute("warp", "https://api.kilo.ai/v1", warpFailed)).toMatchObject({
      route: "warp",
      reason: "not-ready",
    })
    expect(decideRoute("warp", "https://api.kilo.ai/v1", torReady)).toMatchObject({
      route: "warp",
      reason: "not-ready",
    })
    expect(decideRoute("warp", "http://127.0.0.1/", warpStarting)).toMatchObject({
      route: "direct",
      reason: "loopback",
    })
    expect(decideRoute("tor", "https://opencode.ai/v1", torStarting)).toMatchObject({
      route: "tor",
      reason: "not-ready",
      needsTunnel: true,
    })
    expect(decideRoute("tor", "https://api.kilo.ai/v1", torStarting)).toMatchObject({
      route: "direct",
      reason: "not-tor-host",
    })
  })

  test("invalid targets and host classification are deterministic", () => {
    expect(decideRoute("warp", "not a url", warpReady)).toEqual({
      route: "direct",
      reason: "selected",
      host: "",
      needsTunnel: false,
    })
    expect(classifyHost("LOCALHOST.")).toBe("loopback")
    expect(classifyHost("10.1.2.3")).toBe("private")
    expect(classifyHost("fd12::1")).toBe("private")
    expect(classifyHost("example.com")).toBeUndefined()
  })
})

describe("NO_PROXY matching", () => {
  test("matches wildcard, suffix, port, scheme, CIDR, and IPv6 entries", () => {
    expect(matchesNoProxy("example.com", "443", "*")).toBe(true)
    expect(matchesNoProxy("api.example.com", "443", "example.com")).toBe(true)
    expect(matchesNoProxy("badexample.com", "443", "example.com")).toBe(false)
    expect(matchesNoProxy("api.example.com", "443", ".example.com")).toBe(true)
    expect(matchesNoProxy("example.com", "443", ".example.com")).toBe(true)
    expect(matchesNoProxy("api.example.com", "443", "*.example.com")).toBe(true)
    expect(matchesNoProxy("api.example.com", "443", "api.example.com:443")).toBe(true)
    expect(matchesNoProxy("api.example.com", "8443", "api.example.com:443")).toBe(false)
    expect(matchesNoProxy("api.example.com", "443", "https://api.example.com")).toBe(true)
    expect(matchesNoProxy("api.example.com", "8443", "https://api.example.com:8443")).toBe(true)
    expect(matchesNoProxy("203.0.113.42", "443", "203.0.113.0/24")).toBe(true)
    expect(matchesNoProxy("203.0.114.42", "443", "203.0.113.0/24")).toBe(false)
    expect(matchesNoProxy("203.0.113.42", "443", "0.0.0.0/0")).toBe(true)
    expect(matchesNoProxy("::1", "8080", "[::1]:8080")).toBe(true)
    expect(matchesNoProxy("::1", "443", "[::1]:8080")).toBe(false)
    expect(matchesNoProxy("api.example.com", "443", "")).toBe(false)
    expect(matchesNoProxy("api.example.com", "443", " , api.example.com , ")).toBe(true)
  })
})

describe("transport selection and routing guards", () => {
  test("never selects curl-impersonate for opencode.ai or any other tunnel request", () => {
    const warpOpencode = decideRoute("warp", "https://api.opencode.ai/v1", warpReady)
    const warpKilo = decideRoute("warp", "https://api.kilo.ai/v1", warpReady)
    const torOpencode = decideRoute("tor", "https://api.opencode.ai/v1", torReady)
    const directDecision = decideRoute("direct", "https://api.opencode.ai/v1", direct)
    expect(selectTransport(warpOpencode, warpReady, { impersonate: true })).toBe("bun-proxy")
    expect(selectTransport(warpOpencode, warpReady, { impersonate: false })).toBe("bun-proxy")
    expect(selectTransport(warpKilo, warpReady, { impersonate: true })).toBe("bun-proxy")
    expect(selectTransport(torOpencode, torReady, { impersonate: true })).toBe("bun-proxy")
    expect(selectTransport(directDecision, direct, { impersonate: true })).toBe("bun-proxy")
  })

  test("not-ready decisions throw EgressNotReadyError before dispatch", () => {
    const decision = decideRoute("warp", "https://api.kilo.ai/v1", warpFailed)
    expect(() => selectTransport(decision, warpFailed, { impersonate: true })).toThrow(EgressNotReadyError)
    try {
      selectTransport(decision, warpFailed)
      throw new Error("expected EgressNotReadyError")
    } catch (error) {
      expect(error).toBeInstanceOf(EgressNotReadyError)
      expect((error as EgressNotReadyError).message).toContain("WARP is not ready")
      expect((error as EgressNotReadyError).step).toBe("trace")
    }
  })

  test("onRoute reports actual transport as a second argument while keeping the decision payload", async () => {
    const base = (async () => new Response("ok")) as unknown as typeof fetch
    const observed: Array<{ decision: string; transport?: string }> = []
    const observe = (decision: { route: string; reason: string }, info?: { transport?: string }) =>
      observed.push({ decision: `${decision.route}:${decision.reason}`, transport: info?.transport })

    await routeFetch("https://api.kilo.ai/v1", undefined, {
      baseFetch: base,
      baseTransport: "native",
      snapshot: direct,
      allowImpersonate: false,
      onRoute: observe,
    })
    await routeFetch("https://api.opencode.ai/v1", undefined, {
      baseFetch: base,
      baseTransport: "custom",
      snapshot: direct,
      directBase: false,
      allowImpersonate: false,
      onRoute: observe,
    })
    await routeFetch("https://api.kilo.ai/v1", undefined, {
      baseFetch: base,
      baseTransport: "native",
      snapshot: warpReady,
      allowImpersonate: false,
      onRoute: observe,
    })
    const certified = { fetch: base }
    await routeCertifiedFetch(certified, "https://api.kilo.ai/v1", undefined, direct, { onRoute: observe })
    await routeCertifiedFetch(certified, "https://api.kilo.ai/v1", undefined, warpReady, { onRoute: observe })

    expect(observed).toEqual([
      { decision: "direct:selected", transport: "native" },
      { decision: "direct:selected", transport: "custom" },
      { decision: "warp:selected", transport: "native" },
      { decision: "direct:selected", transport: "native" },
      { decision: "warp:selected", transport: "native" },
    ])
  })

  test("routeFetch passes proxy URLs only for tunnel routes and proxy:false only for direct decisions", async () => {
    const calls: Array<{ input: unknown; init: Record<string, unknown> | undefined }> = []
    const base = (async (input: unknown, init?: RequestInit) => {
      calls.push({ input, init: init as Record<string, unknown> | undefined })
      return new Response("ok")
    }) as unknown as typeof fetch

    const routes: string[] = []
    const directResponse = await routeFetch("https://api.kilo.ai/v1", { method: "POST" }, {
      baseFetch: base,
      snapshot: direct,
      allowImpersonate: false,
      onRoute: (decision) => routes.push(`${decision.route}:${decision.reason}`),
    })
    expect(directResponse.ok).toBe(true)
    expect(calls.at(-1)?.init).toEqual({ method: "POST" })
    expect(routes).toEqual(["direct:selected"])

    await routeFetch("https://api.kilo.ai/v1", { method: "POST" }, {
      baseFetch: base,
      snapshot: warpReady,
      allowImpersonate: false,
      onRoute: (decision) => routes.push(`${decision.route}:${decision.reason}`),
    })
    expect(calls.at(-1)?.init).toMatchObject({ method: "POST", proxy: warpUrl })
    expect(calls.at(-1)?.init).not.toHaveProperty("proxy", false)

    await routeFetch("http://127.0.0.1:4096/", { method: "GET" }, {
      baseFetch: base,
      snapshot: warpReady,
      allowImpersonate: false,
      onRoute: (decision) => routes.push(`${decision.route}:${decision.reason}`),
    })
    expect(calls.at(-1)?.init).toMatchObject({ method: "GET", proxy: false })

    process.env.NO_PROXY = "api.kilo.ai"
    process.env.no_proxy = "kilo.ai"
    const expectedUpper = process.env.NO_PROXY
    const expectedLower = process.env.no_proxy
    await routeFetch("https://api.kilo.ai/v1", undefined, {
      baseFetch: base,
      snapshot: warpReady,
      allowImpersonate: false,
      onRoute: (decision) => routes.push(`${decision.route}:${decision.reason}`),
    })
    expect(calls.at(-1)?.init).toMatchObject({ proxy: warpUrl })
    expect(process.env.NO_PROXY).toBe(expectedUpper)
    expect(process.env.no_proxy).toBe(expectedLower)
    delete process.env.NO_PROXY
    delete process.env.no_proxy

    await routeFetch("https://api.opencode.ai/v1", undefined, {
      baseFetch: base,
      snapshot: torReady,
      allowImpersonate: false,
      onRoute: (decision) => routes.push(`${decision.route}:${decision.reason}`),
    })
    expect(calls.at(-1)?.init).toMatchObject({ proxy: torHttp })

    await routeFetch("https://api.kilo.ai/v1", undefined, {
      baseFetch: base,
      snapshot: torReady,
      allowImpersonate: false,
      onRoute: (decision) => routes.push(`${decision.route}:${decision.reason}`),
    })
    expect(calls.at(-1)?.init).toMatchObject({ proxy: false })
    expect(routes).toEqual([
      "direct:selected",
      "warp:selected",
      "direct:loopback",
      "warp:selected",
      "tor:tor-host",
      "direct:not-tor-host",
    ])
  })

  test("routeFetch fails closed before dispatch when the tunnel is not ready and rejects plain HTTP under WARP", async () => {
    let dispatched = 0
    let routed = 0
    const base = (async () => {
      dispatched += 1
      return new Response("unexpected")
    }) as unknown as typeof fetch

    await expect(
      routeFetch("https://api.kilo.ai/v1", undefined, {
        baseFetch: base,
        snapshot: warpStarting,
        allowImpersonate: false,
        onRoute: () => {
          routed += 1
        },
      }),
    ).rejects.toBeInstanceOf(EgressNotReadyError)
    expect(dispatched).toBe(0)
    expect(routed).toBe(0)

    await expect(
      routeFetch("http://api.kilo.ai/v1", undefined, {
        baseFetch: base,
        snapshot: warpReady,
        allowImpersonate: false,
      }),
    ).rejects.toThrow("Plain HTTP URLs cannot use WARP")
    expect(dispatched).toBe(0)
  })

  test("opaque custom fetch is rejected under tunnels while routed fetch is allowed", () => {
    const opaque = (async () => new Response("ok")) as unknown as typeof fetch
    const routed = markRoutedFetch((async () => new Response("ok")) as unknown as typeof fetch)
    expect(isRoutedFetch(routed)).toBe(true)
    expect(isRoutedFetch(opaque)).toBe(false)

    expect(() => assertCustomFetchUsable(opaque, direct)).not.toThrow()
    expect(() => assertCustomFetchUsable(opaque, warpReady)).toThrow("cannot use WARP")
    expect(() => assertCustomFetchUsable(opaque, torReady)).toThrow("cannot use Tor")
    expect(() => assertCustomFetchUsable(routed, warpReady)).not.toThrow()
  })

  test("wrapped embedder fetch passes through in Direct and fails closed for tunnel traffic", async () => {
    const calls: Array<{ input: unknown; init: Record<string, unknown> | undefined }> = []
    const opaque = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input, init: init as Record<string, unknown> | undefined })
      return new Response("ok")
    }) as unknown as typeof fetch
    const wrapped = wrapEgressFetch(opaque)
    expect(isRoutedFetch(wrapped)).toBe(true)

    setEgressSnapshot(direct)
    expect((await wrapped("https://api.kilo.ai/v1")).ok).toBe(true)
    expect(calls).toHaveLength(1)

    setEgressSnapshot(warpReady)
    await expect(wrapped("https://api.kilo.ai/v1")).rejects.toThrow("cannot use WARP")
    expect(calls).toHaveLength(1)
    // Direct decisions inside tunnel mode (loopback) still pass through.
    await wrapped("http://127.0.0.1:4096/health")
    expect(calls).toHaveLength(2)

    const routedCalls: Array<Record<string, unknown> | undefined> = []
    const routed = markRoutedFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
      routedCalls.push(init as Record<string, unknown> | undefined)
      return new Response("ok")
    }) as unknown as typeof fetch)
    const wrappedRouted = wrapEgressFetch(routed)
    await wrappedRouted("https://api.kilo.ai/v1")
    expect(routedCalls.at(-1)).toMatchObject({ proxy: warpUrl })
  })

  test("installed global fetch is marked as routed and restores cleanly", () => {
    const before = globalThis.fetch
    try {
      expect(installGlobalEgressFetch()).toBe(true)
      expect(installGlobalEgressFetch()).toBe(true)
      expect(isRoutedFetch(globalThis.fetch)).toBe(true)
      expect(() => assertCustomFetchUsable(globalThis.fetch, warpReady)).not.toThrow()
      expect(uninstallGlobalEgressFetch()).toBe(true)
      expect(isRoutedFetch(globalThis.fetch)).toBe(false)
      expect(uninstallGlobalEgressFetch()).toBe(false)
    } finally {
      uninstallGlobalEgressFetch()
      globalThis.fetch = before
    }
  })

  test("certified TLS runtime gate fails closed when proxy and TLS cannot be combined", () => {
    expect(supportsCertifiedProxy({ Bun: {} })).toBe(true)
    expect(supportsCertifiedProxy({})).toBe(false)
    expect(supportsCertifiedProxy({ Bun: undefined })).toBe(false)
    expect(supportsCertifiedProxy()).toBe(true)
  })

  test("certified TLS passes direct and tunnel proxy through when the runtime supports it", async () => {
    const calls: Array<{ input: unknown; init: Record<string, unknown> | undefined }> = []
    const certified = {
      fetch: (async (input: unknown, init?: RequestInit) => {
        calls.push({ input, init: init as Record<string, unknown> | undefined })
        return new Response("ok")
      }) as unknown as typeof fetch,
      init: { method: "GET" },
    }
    await routeCertifiedFetch(certified, "https://api.kilo.ai/v1", undefined, direct)
    expect(calls.at(-1)?.init).toEqual({ method: "GET" })
    await routeCertifiedFetch(certified, "https://api.kilo.ai/v1", { method: "POST" }, warpReady)
    expect(calls.at(-1)?.init).toMatchObject({ method: "POST", proxy: warpUrl })
    await expect(routeCertifiedFetch(certified, "https://api.kilo.ai/v1", undefined, warpStarting)).rejects.toBeInstanceOf(
      EgressNotReadyError,
    )
  })
})

describe("egress snapshot seeding", () => {
  test("seeds Direct off and tunnel modes as starting and fail-closed", () => {
    expect(seedEgressSnapshot("direct")).toEqual({ mode: "direct", phase: "off" })
    expect(seedEgressSnapshot("warp")).toMatchObject({
      mode: "warp",
      phase: "starting",
      step: "Starting WARP",
      error: "Waiting for WARP to become ready",
    })
    expect(getEgressSnapshot().mode).toBe("warp")
    expect(seedEgressSnapshot("tor")).toMatchObject({
      mode: "tor",
      phase: "starting",
      step: "Starting Tor",
      error: "Waiting for Tor to become ready",
    })
    expect(seedEgressSnapshot("direct")).toEqual({ mode: "direct", phase: "off" })
    expect(setEgressSnapshot(warpReady).mode).toBe("warp")
  })
})

describe("hybrid dual WARP/Tor routing", () => {
  const hybridBoth: EgressSnapshot = {
    mode: "hybrid",
    phase: "ready",
    exitIp: "203.0.113.10",
    warp: { httpUrl: warpUrl, socksUrl: warpSocks, healthPort: 41003, exitIp: "203.0.113.10" },
    tor: { socksUrl: torSocks, httpUrl: torHttp, httpPort: 42003, controlPort: 42002, exitIp: "198.51.100.20" },
  }

  beforeEach(() => resetHybridMetrics())

  test("prefers WARP by default when both are healthy and keeps non-opencode hosts on WARP", () => {
    expect(decideRoute("hybrid", "https://opencode.ai/zen/v1/chat/completions", hybridBoth)).toMatchObject({
      route: "warp",
      reason: "selected",
      needsTunnel: true,
    })
    expect(decideRoute("hybrid", "https://api.kilo.ai/v1/chat", hybridBoth)).toMatchObject({
      route: "warp",
      reason: "selected",
      needsTunnel: true,
    })
  })

  test("fails over to Tor for opencode.ai when WARP is blocked (429/403) and keeps non-opencode on WARP", () => {
    const now = Date.now()
    recordTunnelOutcome("warp", "opencode.ai", { status: 429, durationMs: 120 }, now)
    expect(selectHybridTunnel("opencode.ai", { warp: true, tor: true }, now + 100)).toBe("tor")
    expect(decideRoute("hybrid", "https://opencode.ai/zen/v1/chat/completions", hybridBoth)).toMatchObject({
      route: "tor",
      reason: "selected",
    })
    expect(decideRoute("hybrid", "https://api.kilo.ai/v1/chat", hybridBoth)).toMatchObject({
      route: "warp",
      reason: "selected",
    })
  })

  test("routes to whichever unblocked tunnel is fastest by EWMA latency", () => {
    const now = 20_000
    recordTunnelOutcome("warp", "opencode.ai", { status: 200, durationMs: 900 }, now)
    recordTunnelOutcome("tor", "opencode.ai", { status: 200, durationMs: 250 }, now)
    expect(selectHybridTunnel("opencode.ai", { warp: true, tor: true }, now + 50)).toBe("tor")

    // WARP recovers and becomes faster than Tor again
    for (let i = 0; i < 6; i++) {
      recordTunnelOutcome("warp", "opencode.ai", { status: 200, durationMs: 80 }, now + 100 + i)
    }
    expect(selectHybridTunnel("opencode.ai", { warp: true, tor: true }, now + 200)).toBe("warp")
  })

  test("fails over across WARP, Psiphon, Lantern, and Tor in order as routes become blocked", () => {
    const hybridAll: EgressSnapshot = {
      ...hybridBoth,
      psiphon: psiphonReady.psiphon,
      lantern: lanternReady.lantern,
    }
    const now = Date.now()
    const available = { warp: true, psiphon: true, lantern: true, tor: true }
    expect(selectHybridTunnel("opencode.ai", available, now)).toBe("warp")
    blockHybridTunnel("warp", "opencode.ai", 60_000, now)
    expect(selectHybridTunnel("opencode.ai", available, now + 1)).toBe("psiphon")
    expect(decideRoute("hybrid", "https://opencode.ai/zen/v1/chat/completions", hybridAll)).toMatchObject({
      route: "psiphon",
      reason: "selected",
    })
    blockHybridTunnel("psiphon", "opencode.ai", 60_000, now)
    expect(selectHybridTunnel("opencode.ai", available, now + 1)).toBe("lantern")
    blockHybridTunnel("lantern", "opencode.ai", 60_000, now)
    expect(selectHybridTunnel("opencode.ai", available, now + 1)).toBe("tor")
    expect(decideRoute("hybrid", "https://opencode.ai/zen/v1/chat/completions", hybridAll)).toMatchObject({
      route: "tor",
      reason: "selected",
    })
    // Non-opencode hosts never use Tor, so they stay on another tunnel.
    expect(decideRoute("hybrid", "https://api.kilo.ai/v1/chat", hybridAll).route).not.toBe("tor")
  })

  test("routes through Psiphon or Lantern when only that tunnel is available", () => {
    expect(decideRoute("hybrid", "https://opencode.ai/zen/v1/chat/completions", psiphonReady)).toMatchObject({
      route: "psiphon",
      reason: "selected",
      needsTunnel: true,
    })
    expect(decideRoute("hybrid", "https://opencode.ai/zen/v1/chat/completions", lanternReady)).toMatchObject({
      route: "lantern",
      reason: "selected",
      needsTunnel: true,
    })
    expect(decideRoute("hybrid", "https://api.kilo.ai/v1/chat", psiphonReady)).toMatchObject({
      route: "psiphon",
      reason: "selected",
    })
    expect(decideRoute("hybrid", "https://api.kilo.ai/v1/chat", lanternReady)).toMatchObject({
      route: "lantern",
      reason: "selected",
    })
  })

  test("failoverHybridTunnel cycles unblocked tunnels before lifting cooling ones", () => {
    const now = 200_000
    blockHybridTunnel("psiphon", "opencode.ai", 60_000, now)
    const next = failoverHybridTunnel("warp", "opencode.ai", 60_000, now, {
      warp: true,
      psiphon: true,
      lantern: false,
      tor: true,
    })
    expect(next).toBe("tor")
    expect(hybridTunnelBlocked("warp", "opencode.ai", now + 1)).toBe(true)
    expect(hybridTunnelBlocked("psiphon", "opencode.ai", now + 1)).toBe(true)
    expect(hybridTunnelBlocked("tor", "opencode.ai", now + 1)).toBe(false)

    // Once every other available tunnel is cooling down, lift the earliest one
    // so failover keeps rotating across all routes instead of ping-ponging.
    blockHybridTunnel("tor", "opencode.ai", 60_000, now + 2_000)
    const afterAll = failoverHybridTunnel("lantern", "opencode.ai", 60_000, now + 3_000, {
      warp: true,
      psiphon: true,
      lantern: true,
      tor: true,
    })
    expect(afterAll).toBe("warp")
    expect(hybridTunnelBlocked("warp", "opencode.ai", now + 3_001)).toBe(false)
    expect(hybridTunnelBlocked("psiphon", "opencode.ai", now + 3_001)).toBe(true)

    // Legacy call without an availability set keeps the WARP <-> Tor swap.
    expect(failoverHybridTunnel("warp", "other.host", 60_000, now)).toBe("tor")
    expect(failoverHybridTunnel("tor", "other.host", 60_000, now)).toBe("warp")
    expect(failoverHybridTunnel("psiphon", "other.host", 60_000, now, { psiphon: true, lantern: true })).toBe("lantern")
  })

  test("routeUsesEgress recognizes hybrid per-request tunnel routes and rejects Direct", () => {
    expect(routeUsesEgress("hybrid", { route: "warp" })).toBe(true)
    expect(routeUsesEgress("hybrid", { route: "psiphon" })).toBe(true)
    expect(routeUsesEgress("hybrid", { route: "lantern" })).toBe(true)
    expect(routeUsesEgress("hybrid", { route: "tor" })).toBe(true)
    expect(routeUsesEgress("hybrid", { route: "direct" })).toBe(false)
    expect(routeUsesEgress("warp", { route: "warp" })).toBe(true)
    expect(routeUsesEgress("tor", { route: "tor" })).toBe(true)
    expect(routeUsesEgress("tor", { route: "direct" })).toBe(false)
    expect(routeUsesEgress("direct", { route: "direct" })).toBe(false)
    // In hybrid mode a request decision never reports "hybrid"; it reports the tunnel chosen.
    expect(routeUsesEgress("hybrid", decideRoute("hybrid", "https://opencode.ai/zen/v1", hybridBoth))).toBe(true)
  })

  test("blockHybridTunnel and clearHybridTunnelBlock manage per-host cooldowns", () => {
    const now = 50_000
    blockHybridTunnel("warp", "opencode.ai", 60_000, now)
    expect(selectHybridTunnel("opencode.ai", { warp: true, tor: true }, now + 1)).toBe("tor")
    expect(selectHybridTunnel("api.kilo.ai", { warp: true, tor: true }, now + 1)).toBe("warp")
    expect(selectHybridTunnel("opencode.ai", { warp: true, tor: true }, now + 60_001)).toBe("warp")
    blockHybridTunnel("warp", "opencode.ai", 60_000, now)
    clearHybridTunnelBlock("warp", "opencode.ai")
    expect(selectHybridTunnel("opencode.ai", { warp: true, tor: true }, now + 1)).toBe("warp")
  })

  test("falls back to whichever single tunnel is ready in hybrid mode", () => {
    const torOnly: EgressSnapshot = { mode: "hybrid", phase: "ready", tor: hybridBoth.tor }
    expect(decideRoute("hybrid", "https://opencode.ai/zen/v1", torOnly)).toMatchObject({
      route: "tor",
      reason: "selected",
    })
    const notReady: EgressSnapshot = { mode: "hybrid", phase: "starting" }
    expect(decideRoute("hybrid", "https://opencode.ai/zen/v1", notReady)).toMatchObject({
      route: "warp",
      reason: "not-ready",
    })
  })
})
