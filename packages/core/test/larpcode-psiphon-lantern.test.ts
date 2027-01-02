import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createServer, type Server } from "node:net"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  PSIPHON_APP_OWN_EXIT_MESSAGE,
  buildPsiphonConfig,
  nextPsiphonRegion,
  parseProxyExitIp,
  parsePsiphonAppPort,
  probePsiphonExit,
  rotatePsiphon,
  setupPsiphon,
} from "@opencode/core/larpcode-psiphon"
import {
  LANTERN_APP_OWN_EXIT_MESSAGE,
  LANTERN_SERVERS_MARKER,
  parseLanternServers,
  pickLanternServer,
  probeLanternExit,
  rotateLantern,
  setupLantern,
} from "@opencode/core/larpcode-lantern"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-psiphon-lantern-test-"))
const envKeys = [
  "XDG_DATA_HOME",
  "LARPCODE_PSIPHON_CORE",
  "LARPCODE_LANTERN_CORE",
  "LARPCODE_PSIPHON_REGION",
  "LARPCODE_LANTERN_COUNTRY",
  "OPENCODE_PSIPHON_CORE",
  "OPENCODE_LANTERN_CORE",
  "OPENCODE_PSIPHON_REGION",
  "OPENCODE_LANTERN_COUNTRY",
] as const
const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]])) as Record<
  (typeof envKeys)[number],
  string | undefined
>
const servers: Server[] = []

function listen(server: Server): Promise<number> {
  servers.push(server)
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (!address || typeof address === "string") reject(new Error("no port"))
      else resolve(address.port)
    })
  })
}

beforeEach(() => {
  for (const key of envKeys) delete process.env[key]
  process.env.XDG_DATA_HOME = root
  // Fail closed on dependency resolution so no real/bundled binary is used.
  process.env.LARPCODE_PSIPHON_CORE = path.join(root, "missing-psiphon.exe")
  process.env.LARPCODE_LANTERN_CORE = path.join(root, "missing-lantern.exe")
})

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  process.env.XDG_DATA_HOME = root
})

afterAll(() => {
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  fs.rmSync(root, { recursive: true, force: true })
})

describe("Psiphon provider", () => {
  test("parses the Psiphon app registry proxy info and ignores invalid ports", () => {
    const running =
      '    PsiphonProxyInfo    REG_SZ    {"proxies":[{"proxy":"http=127.0.0.1:49748;https=127.0.0.1:49748;socks=127.0.0.1:49747"}]}'
    expect(parsePsiphonAppPort(running)).toBe(49748)
    expect(parsePsiphonAppPort('PsiphonProxyInfo REG_SZ {"proxies":[]}')).toBeUndefined()
    expect(parsePsiphonAppPort("http=127.0.0.1:0;")).toBeUndefined()
    expect(parsePsiphonAppPort("http=127.0.0.1:70000;")).toBeUndefined()
  })

  test("builds the pinned core config and only adds EgressRegion when requested", () => {
    const config = buildPsiphonConfig({ dataDir: "/tmp/psiphon", httpPort: 18121 })
    expect(config).toMatchObject({
      ClientPlatform: "Windows",
      ClientVersion: "45",
      DataRootDirectory: "/tmp/psiphon",
      LocalHttpProxyPort: 18121,
      DisableLocalHttpProxy: false,
      LocalSocksProxyPort: 0,
      DisableLocalSocksProxy: true,
      EmitDiagnosticNotices: true,
      UseIndistinguishableTLS: true,
    })
    expect(config).not.toHaveProperty("EgressRegion")
    expect(Array.isArray(config.RemoteServerListURLs)).toBe(true)
    expect(Array.isArray(config.ObfuscatedServerListRootURLs)).toBe(true)
    expect(buildPsiphonConfig({ dataDir: "/tmp/psiphon", httpPort: 18122, region: " de " })).toMatchObject({
      EgressRegion: "DE",
    })
  })

  test("picks a region that differs from the previous one unless configured", () => {
    for (let i = 0; i < 20; i++) {
      const region = nextPsiphonRegion("US", "")
      expect(region).not.toBe("US")
      expect(region.length).toBe(2)
    }
    expect(nextPsiphonRegion("US", "de")).toBe("DE")
  })

  test("parses exit IPs from Cloudflare trace and ipify payloads", () => {
    expect(parseProxyExitIp("ip=198.51.100.4\nhttp=https://www.cloudflare.com\n")).toBe("198.51.100.4")
    expect(parseProxyExitIp("203.0.113.9")).toBe("203.0.113.9")
    expect(parseProxyExitIp("not an ip")).toBeUndefined()
  })

  test("reports a missing binary as a dependency failure without installing it", async () => {
    const result = await setupPsiphon({ owner: "test", appPort: async () => undefined })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.step).toBe("dependency")
    expect(result.error).toContain("Psiphon is not running")
  })

  test("honors cancellation before starting", async () => {
    const result = await setupPsiphon({
      owner: "test",
      cancelled: () => true,
      appPort: async () => undefined,
    })
    expect(result).toMatchObject({ ok: false, step: "cancelled" })
  })

  test("refuses to rotate the person's own running Psiphon app", async () => {
    const port = await listen(createServer())
    const outcome = await rotatePsiphon({
      owner: "test",
      ipBefore: "203.0.113.5",
      appPort: async () => port,
    })
    expect(outcome).toMatchObject({
      status: "failed",
      step: "rotate",
      error: PSIPHON_APP_OWN_EXIT_MESSAGE,
      ip_before: "203.0.113.5",
    })
  })

  test("probes the exit through an injected fetcher", async () => {
    expect(await probePsiphonExit("http://127.0.0.1:1", 100, { probeExitIp: async () => "198.51.100.1" })).toEqual({
      ok: true,
      ip: "198.51.100.1",
    })
    expect(await probePsiphonExit("http://127.0.0.1:1", 100, { probeExitIp: async () => undefined })).toEqual({
      ok: false,
      error: "Psiphon exit probe failed",
    })
  })
})

describe("Lantern provider", () => {
  test("parses the -list-servers marker and tolerates malformed output", () => {
    const output = [
      "some startup log",
      `${LANTERN_SERVERS_MARKER}[{"name":"us-1","country_code":"US"},{"name":7},null,{"name":"de-1","country_code":"DE"}]`,
      "done",
    ].join("\n")
    expect(parseLanternServers(output)).toEqual([
      { tag: "us-1", country: "US" },
      { tag: "de-1", country: "DE" },
    ])
    expect(parseLanternServers("no marker")).toEqual([])
    expect(parseLanternServers(`${LANTERN_SERVERS_MARKER}{"not":"an array"}`)).toEqual([])
    expect(parseLanternServers(`${LANTERN_SERVERS_MARKER}not-json`)).toEqual([])
  })

  test("picks a server in the requested country and skips the previous tag", () => {
    const servers = [
      { tag: "us-1", country: "US" },
      { tag: "us-2", country: "US" },
      { tag: "de-1", country: "DE" },
    ]
    expect(pickLanternServer(servers, "", "", () => 0)).toBe("")
    expect(pickLanternServer(servers, "us", "us-1", () => 0)).toBe("us-2")
    expect(pickLanternServer(servers, "us", "us-2", () => 0)).toBe("us-1")
    expect(pickLanternServer(servers, "US", "us-1", () => 0.9)).toBe("us-2")
    expect(pickLanternServer(servers, "jp", "", () => 0)).toBe("")
  })

  test("reports a missing binary or disconnected app as a dependency failure without installing it", async () => {
    const result = await setupLantern({ owner: "test", appConnected: async () => false })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.step).toBe("dependency")
    expect(result.error).toMatch(/Lantern is not (installed|connected)/)
  })

  test("honors cancellation before starting", async () => {
    const result = await setupLantern({
      owner: "test",
      cancelled: () => true,
      appConnected: async () => false,
    })
    expect(result).toMatchObject({ ok: false, step: "cancelled" })
  })

  test("refuses to rotate the person's own connected Lantern app", async () => {
    const outcome = await rotateLantern({
      owner: "test",
      ipBefore: "203.0.113.5",
      appConnected: async () => true,
    })
    expect(outcome).toMatchObject({
      status: "failed",
      step: "rotate",
      error: LANTERN_APP_OWN_EXIT_MESSAGE,
      ip_before: "203.0.113.5",
    })
  })

  test("probes the exit through an injected fetcher", async () => {
    expect(await probeLanternExit("http://127.0.0.1:1", 100, { probeExitIp: async () => "198.51.100.2" })).toEqual({
      ok: true,
      ip: "198.51.100.2",
    })
    expect(await probeLanternExit("http://127.0.0.1:1", 100, { probeExitIp: async () => undefined })).toEqual({
      ok: false,
      error: "Lantern exit probe failed",
    })
  })
})
