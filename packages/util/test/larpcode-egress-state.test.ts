import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import {
  EgressNotReadyError,
  buildEgressDebugReport,
  clientDescriptor,
  diagLogPath,
  getEgressSnapshot,
  larpcodeDataDir,
  logEgressDecision,
  markEgressRequest,
  markIpOutcome,
  publicEgressState,
  readDiagTail,
  redactDiagnosticText,
  resetEgressSnapshot,
  safeEndpoint,
  setEgressSnapshot,
  subscribeEgress,
  updateEgressSnapshot,
  writeDiag,
  type EgressSnapshot,
} from "../src/larpcode-egress-state.js"

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-egress-state-test-"))
const envKeys = ["XDG_DATA_HOME", "LARPCODE_DIAG"] as const
const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]])) as Record<
  (typeof envKeys)[number],
  string | undefined
>
process.env.XDG_DATA_HOME = dataRoot

afterAll(() => {
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  fs.rmSync(dataRoot, { recursive: true, force: true })
})

beforeEach(() => {
  resetEgressSnapshot()
  delete process.env.LARPCODE_DIAG
  fs.rmSync(diagLogPath(), { force: true })
})

afterEach(() => {
  resetEgressSnapshot()
  delete process.env.LARPCODE_DIAG
})

const warpSnapshot: EgressSnapshot = {
  mode: "warp",
  phase: "ready",
  exitIp: "203.0.113.20",
  verifiedAt: 1_000,
  rotatedAt: 900,
  step: "probe",
  error: "note",
  retryable: false,
  installing: { id: "wireproxy", name: "wireproxy", version: "1.1.3" },
  lastRotation: { status: "rotated", ipBefore: "203.0.113.10", ipAfter: "203.0.113.20", at: 900 },
  lastRequest: { host: "api.kilo.ai", route: "warp", reason: "selected", at: 950 },
  warp: {
    httpUrl: "http://httpuser:httppass@127.0.0.1:41001",
    socksUrl: "socks5://socksuser:sockspass@127.0.0.1:41002",
    healthPort: 41003,
    exitIp: "203.0.113.20",
  },
  tor: { socksUrl: "socks5://127.0.0.1:42001", httpUrl: "http://127.0.0.1:42003", controlPort: 42002 },
}

const torSnapshot: EgressSnapshot = {
  mode: "tor",
  phase: "active",
  exitIp: "198.51.100.30",
  verifiedAt: 2_000,
  activeAt: 2_100,
  tor: {
    socksUrl: "socks5://127.0.0.1:43001",
    httpUrl: "http://127.0.0.1:43003",
    httpPort: 43003,
    controlPort: 43002,
    exitIp: "198.51.100.30",
  },
}

describe("egress snapshot registry", () => {
  test("starts in Direct off and notifies subscribers of updates", () => {
    expect(getEgressSnapshot()).toEqual({ mode: "direct", phase: "off" })
    const seen: string[] = []
    const unsubscribe = subscribeEgress((value) => seen.push(`${value.mode}:${value.phase}`))
    setEgressSnapshot({ mode: "warp", phase: "starting" })
    updateEgressSnapshot({ phase: "ready", exitIp: "203.0.113.1" })
    updateEgressSnapshot((current) => ({ ...current, phase: "active" }))
    unsubscribe()
    setEgressSnapshot({ mode: "direct", phase: "off" })
    expect(seen).toEqual(["warp:starting", "warp:ready", "warp:active"])
    expect(getEgressSnapshot()).toEqual({ mode: "direct", phase: "off" })
  })

  test("a failing subscriber cannot break routing updates", () => {
    const seen: string[] = []
    const unsubscribeBad = subscribeEgress(() => {
      throw new Error("observer failed")
    })
    const unsubscribeGood = subscribeEgress((value) => seen.push(value.phase))
    expect(() => setEgressSnapshot({ mode: "tor", phase: "starting" })).not.toThrow()
    expect(seen).toEqual(["starting"])
    unsubscribeBad()
    unsubscribeGood()
  })

  test("public projection strips credentials and marks readiness from phase", () => {
    const state = publicEgressState(warpSnapshot)
    expect(state).toMatchObject({
      mode: "warp",
      phase: "ready",
      exitIp: "203.0.113.20",
      step: "probe",
      error: "note",
      retryable: false,
      warp: { host: "127.0.0.1", httpPort: 41001, socksPort: 41002, ready: true },
      tor: { host: "127.0.0.1", socksPort: 42001, httpPort: 42003, controlPort: 42002, ready: true },
      installing: { id: "wireproxy", name: "wireproxy", version: "1.1.3" },
      lastRotation: warpSnapshot.lastRotation,
      lastRequest: warpSnapshot.lastRequest,
    })
    const serialized = JSON.stringify(state)
    expect(serialized).not.toContain("httpuser")
    expect(serialized).not.toContain("httppass")
    expect(serialized).not.toContain("socksuser")
    expect(serialized).not.toContain("sockspass")
    expect(state.warp).not.toHaveProperty("httpUrl")
    expect(state.warp).not.toHaveProperty("socksUrl")
    expect(state.tor).not.toHaveProperty("socksUrl")
    expect(state.tor).not.toHaveProperty("httpUrl")

    expect(publicEgressState({ ...warpSnapshot, phase: "starting" }).warp?.ready).toBe(false)
    expect(publicEgressState({ ...warpSnapshot, phase: "failed" }).warp?.ready).toBe(false)
    expect(publicEgressState({ ...warpSnapshot, phase: "active" }).warp?.ready).toBe(true)
  })

  test("client descriptor exposes proxy credentials only for the selected ready tunnel", () => {
    const warp = clientDescriptor(warpSnapshot)
    expect(warp.ready).toBe(true)
    expect(warp.warp).toEqual({
      httpUrl: "http://httpuser:httppass@127.0.0.1:41001",
      socksUrl: "socks5://socksuser:sockspass@127.0.0.1:41002",
      healthPort: 41003,
    })
    expect(warp.tor).toBeUndefined()

    const tor = clientDescriptor(torSnapshot)
    expect(tor.ready).toBe(true)
    expect(tor.warp).toBeUndefined()
    expect(tor.tor).toEqual({
      socksUrl: "socks5://127.0.0.1:43001",
      httpUrl: "http://127.0.0.1:43003",
      httpPort: 43003,
      controlPort: 43002,
    })

    expect(clientDescriptor({ ...warpSnapshot, phase: "starting" }).ready).toBe(false)
    expect(clientDescriptor({ ...warpSnapshot, phase: "rotating" }).ready).toBe(false)
    expect(clientDescriptor({ ...warpSnapshot, phase: "failed" }).ready).toBe(false)
    expect(clientDescriptor({ ...torSnapshot, phase: "stopping" }).ready).toBe(false)
    expect(clientDescriptor({ mode: "direct", phase: "off", warp: warpSnapshot.warp }).ready).toBe(false)
  })

  test("projects Psiphon and Lantern endpoints without credentials and exposes them only in Hybrid", () => {
    const hybrid: EgressSnapshot = {
      mode: "hybrid",
      phase: "ready",
      exitIp: "192.0.2.10",
      warp: warpSnapshot.warp,
      psiphon: { httpUrl: "http://psuser:pspass@127.0.0.1:44001", exitIp: "192.0.2.10", port: 44001, region: "US" },
      lantern: {
        httpUrl: "http://lanuser:lanpass@127.0.0.1:44003",
        socksUrl: "socks5://lanuser:lanpass@127.0.0.1:44002",
        exitIp: "192.0.2.20",
        httpPort: 44003,
        socksPort: 44002,
        server: "us-1",
      },
    }
    const state = publicEgressState(hybrid)
    expect(state.psiphon).toEqual({ host: "127.0.0.1", port: 44001, ready: true })
    expect(state.lantern).toEqual({ host: "127.0.0.1", port: 44003, socksPort: 44002, ready: true })
    const serialized = JSON.stringify(state)
    expect(serialized).not.toContain("psuser")
    expect(serialized).not.toContain("pspass")
    expect(serialized).not.toContain("lanuser")
    expect(serialized).not.toContain("lanpass")

    const descriptor = clientDescriptor(hybrid)
    expect(descriptor.psiphon).toEqual({ httpUrl: "http://psuser:pspass@127.0.0.1:44001" })
    expect(descriptor.lantern).toEqual({
      httpUrl: "http://lanuser:lanpass@127.0.0.1:44003",
      socksUrl: "socks5://lanuser:lanpass@127.0.0.1:44002",
    })
    const warpDescriptor = clientDescriptor({ ...hybrid, mode: "warp" })
    expect(warpDescriptor.psiphon).toBeUndefined()
    expect(warpDescriptor.lantern).toBeUndefined()
  })

  test("attributes Hybrid requests to the Psiphon or Lantern tunnel that served them", () => {
    setEgressSnapshot({
      mode: "hybrid",
      phase: "ready",
      exitIp: "192.0.2.10",
      warp: { httpUrl: "http://u:p@127.0.0.1:41001", exitIp: "203.0.113.20" },
      psiphon: { httpUrl: "http://127.0.0.1:44001", exitIp: "192.0.2.10", port: 44001 },
      lantern: { httpUrl: "http://127.0.0.1:44003", exitIp: "192.0.2.20", httpPort: 44003 },
      tor: { socksUrl: "socks5://127.0.0.1:42001", httpUrl: "http://127.0.0.1:42003", controlPort: 42002, exitIp: "198.51.100.30" },
    })
    const psiphon = markEgressRequest("psiphon", "opencode.ai", "selected", { status: 200 })
    expect(psiphon).toMatchObject({
      phase: "active",
      exitIp: "192.0.2.10",
      lastRequest: { host: "opencode.ai", route: "psiphon", status: 200 },
    })
    expect(psiphon.requestLog?.[0]).toMatchObject({ route: "psiphon", ip: "192.0.2.10" })
    expect(psiphon.ipUsage?.find((entry) => entry.ip === "192.0.2.10")).toBeDefined()
    expect(psiphon.ipUsage?.find((entry) => entry.ip === "203.0.113.20")).toBeUndefined()

    const lantern = markEgressRequest("lantern", "opencode.ai", "selected", { status: 200 })
    expect(lantern).toMatchObject({
      exitIp: "192.0.2.20",
      lastRequest: { host: "opencode.ai", route: "lantern", status: 200 },
    })
    expect(lantern.requestLog?.[0]).toMatchObject({ route: "lantern", ip: "192.0.2.20" })
    expect(lantern.ipUsage?.find((entry) => entry.ip === "192.0.2.20")).toBeDefined()

    setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.20" })
    expect(markEgressRequest("psiphon", "opencode.ai")).toMatchObject({ mode: "warp", phase: "ready" })
    expect(getEgressSnapshot().lastRequest).toBeUndefined()
  })

  test("active is entered only after a model request through the ready matching tunnel", () => {
    setEgressSnapshot(warpSnapshot)
    expect(markEgressRequest("direct", "api.kilo.ai")).toMatchObject({ phase: "ready" })
    expect(markEgressRequest("tor", "api.opencode.ai")).toMatchObject({ phase: "ready" })
    expect(getEgressSnapshot().phase).toBe("ready")

    const active = markEgressRequest("warp", "api.kilo.ai", "selected")
    expect(active.phase).toBe("active")
    expect(active.activeAt).toBeNumber()
    expect(active.lastRequest).toMatchObject({ host: "api.kilo.ai", route: "warp", reason: "selected" })
    const activeAt = active.activeAt

    const second = markEgressRequest("warp", "api.opencode.ai", "tor-host")
    expect(second.phase).toBe("active")
    expect(second.activeAt).toBe(activeAt)
    expect(second.lastRequest?.host).toBe("api.opencode.ai")

    setEgressSnapshot({ mode: "warp", phase: "starting" })
    expect(markEgressRequest("warp", "api.kilo.ai")).toMatchObject({ phase: "starting" })
  })

  test("records per-exit outcomes and exposes cooldown/identity diagnostics publicly", () => {
    setEgressSnapshot({ ...warpSnapshot, cooldownUntil: 5_000, cooldownMode: "warp", identityGeneration: 2 })
    const projected = publicEgressState()
    expect(projected.cooldownUntil).toBe(5_000)
    expect(projected.cooldownMode).toBe("warp")
    expect(projected.identityGeneration).toBe(2)

    markIpOutcome("203.0.113.20", "limit", undefined, 1_000)
    const afterLimit = getEgressSnapshot().ipUsage?.[0]
    expect(afterLimit).toMatchObject({ ip: "203.0.113.20", limits: 1, lastLimitAt: 1_000 })
    markIpOutcome("203.0.113.20", "success", undefined, 4_000)
    expect(getEgressSnapshot().ipUsage?.[0]).toMatchObject({
      successes: 1,
      limits: 1,
      lastSuccessAt: 4_000,
      recoveredAt: 4_000,
      recoveryMs: 3_000,
    })

    const marked = markEgressRequest("warp", "api.opencode.ai", "selected", {
      status: 200,
      outcome: "success",
    })
    const entry = marked.ipUsage?.find((item) => item.ip === "203.0.113.20") as
      | (Record<string, unknown> | undefined)
      | undefined
    expect(entry).toMatchObject({ ip: "203.0.113.20", successes: 2 })
    expect(entry?.outcome).toBeUndefined()
  })

  test("not-ready errors carry the tunnel label, step, error, and retryability", () => {
    const error = new EgressNotReadyError({
      mode: "warp",
      phase: "failed",
      step: "trace",
      error: "warp=off",
    })
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe("EgressNotReadyError")
    expect(error.message).toBe(
      "WARP is not ready: trace: warp=off. Open Network settings or switch to Direct.",
    )
    expect(error.mode).toBe("warp")
    expect(error.phase).toBe("failed")
    expect(error.step).toBe("trace")
    expect(error.retryable).toBe(true)

    const detail = new EgressNotReadyError({ mode: "tor", phase: "starting", retryable: false }, "timed out")
    expect(detail.message).toBe("Tor is not ready: timed out. Open Network settings or switch to Direct.")
    expect(detail.retryable).toBe(false)

    const period = new EgressNotReadyError({
      mode: "warp",
      phase: "failed",
      step: "trace",
      error: "trace probe timed out.",
    })
    expect(period.message).toBe(
      "WARP is not ready: trace: trace probe timed out. Open Network settings or switch to Direct.",
    )

    const bare = new EgressNotReadyError({ mode: "warp", phase: "starting" })
    expect(bare.message).toBe("WARP is not ready. Open Network settings or switch to Direct.")

    const guided = new EgressNotReadyError({
      mode: "warp",
      phase: "failed",
      step: "trace",
      error:
        "trace probe timed out. The WARP tunnel did not complete Cloudflare's readiness trace in time. Retry setup or Test connection; if it keeps timing out, switch the WARP protocol to WireGuard in Network settings, switch to Direct, or copy the diagnostics report for debugging.",
    })
    expect(guided.message).toBe(
      "WARP is not ready: trace: trace probe timed out. The WARP tunnel did not complete Cloudflare's readiness trace in time. Retry setup or Test connection; if it keeps timing out, switch the WARP protocol to WireGuard in Network settings, switch to Direct, or copy the diagnostics report for debugging.",
    )
    expect(guided.message).not.toContain("Open Network settings or switch to Direct.")
  })
})

describe("egress diagnostics", () => {
  test("data and diagnostic paths follow the resolved XDG root", () => {
    expect(larpcodeDataDir()).toBe(path.join(dataRoot, "opencode", "larpcode"))
    expect(diagLogPath()).toBe(path.join(dataRoot, "opencode", "log", "larpcode-diag.log"))
  })

  test.skipIf(process.platform !== "win32")("standalone Windows CLI uses the desktop data root", () => {
    const appData = path.join(os.tmpdir(), "larpcode-egress-standalone-appdata")
    const root = path.join(appData, "ai.larpcode.desktop", "xdg")
    const module = pathToFileURL(path.join(import.meta.dir, "../src/larpcode-egress-state.ts")).href
    const result = Bun.spawnSync({
      cmd: [
        process.execPath,
        "--define",
        'LARPCODE_CLI_DISTRIBUTION="1"',
        "-e",
        `const m = await import(${JSON.stringify(module)}); console.log(JSON.stringify({ data: m.larpcodeDataDir(), diag: m.diagLogPath() }))`,
      ],
      env: { ...process.env, APPDATA: appData, XDG_DATA_HOME: "" },
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    expect(JSON.parse(result.stdout.toString())).toEqual({
      data: path.join(root, "data", "opencode", "larpcode"),
      diag: path.join(root, "data", "opencode", "log", "larpcode-diag.log"),
    })
  })

  test("safeEndpoint strips credentials and rejects malformed URLs", () => {
    expect(safeEndpoint("http://user:secret@127.0.0.1:41001/path?q=1")).toBe("127.0.0.1:41001")
    expect(safeEndpoint("not a url")).toBeUndefined()
    expect(safeEndpoint(undefined)).toBeUndefined()
  })

  test("per-request route lines require LARPCODE_DIAG=1 while state lines always write", () => {
    setEgressSnapshot({ mode: "warp", phase: "starting", step: "Starting WARP" })
    expect(fs.readFileSync(diagLogPath(), "utf8")).toContain("[egress] state mode=warp phase=starting")

    logEgressDecision("api.kilo.ai", { route: "warp", reason: "selected" }, "127.0.0.1:41001")
    expect(fs.readFileSync(diagLogPath(), "utf8")).not.toContain("host=api.kilo.ai")

    process.env.LARPCODE_DIAG = "1"
    logEgressDecision("api.kilo.ai", { route: "warp", reason: "selected" }, "127.0.0.1:41001")
    const line = fs.readFileSync(diagLogPath(), "utf8")
    expect(line).toContain("[egress] host=api.kilo.ai route=warp reason=selected proxy=127.0.0.1:41001")
    expect(line).not.toContain("secret")

    writeDiag("[test] explicit line")
    expect(fs.readFileSync(diagLogPath(), "utf8")).toContain("[test] explicit line")
  })

  test("redactDiagnosticText scrubs credentials, query secrets, and home paths", () => {
    const home = os.homedir()
    const text = [
      "Authorization: Bearer abc.def.ghi",
      "cookie: session=supersecret; other=1",
      "proxy=http://user:pass@127.0.0.1:41001",
      "url https://example.test/cb?token=abc123&ok=1",
      `config ${path.join(home, "opencode", "settings.json")}`,
      `win ${home.replace(/\\/g, "/")}/opencode`,
    ].join("\n")
    const redacted = redactDiagnosticText(text)
    expect(redacted).not.toContain("abc.def.ghi")
    expect(redacted).not.toContain("supersecret")
    expect(redacted).not.toContain("user:pass")
    expect(redacted).not.toContain("abc123")
    expect(redacted).toContain("token=[redacted]")
    expect(redacted).toContain("ok=1")
    expect(redacted).not.toContain(home)
    expect(redacted).toContain("config ~")
  })

  test("readDiagTail returns the newest lines redacted and flags dropped entries", () => {
    for (let i = 0; i < 6; i++) writeDiag(`[test] line ${i} Authorization: Bearer secret-${i}`)
    const tail = readDiagTail(3)
    expect(tail.path).toBe(diagLogPath())
    expect(tail.lines).toHaveLength(3)
    expect(tail.lines[2]).toContain("[test] line 5")
    expect(tail.lines[0]).toContain("[redacted]")
    expect(tail.lines.join("\n")).not.toContain("secret-")
    expect(tail.dropped).toBe(true)
    expect(tail.bytes).toBeGreaterThan(0)

    fs.rmSync(diagLogPath(), { force: true })
    expect(readDiagTail()).toEqual({
      path: diagLogPath(),
      lines: [],
      bytes: 0,
      dropped: false,
    })
  })

  test("buildEgressDebugReport includes sections and redacts secrets in settings and logs", () => {
    writeDiag("[test] Bearer topsecret")
    const report = buildEgressDebugReport({
      app: { version: "1.1.0" },
      settings: { egress: "warp", token: "set-me-not" },
      dependencies: [{ id: "usque", ok: true }],
      snapshot: { mode: "warp", phase: "ready", exitIp: "203.0.113.9" },
      rotations: [],
      burned: [],
      requestLog: [],
      ipUsage: [],
    })
    expect(report).toContain("LarpCode debug report ")
    expect(report).toContain("## app")
    expect(report).toContain('"version": "1.1.0"')
    expect(report).toContain("## dependencies")
    expect(report).toContain('"exitIp": "203.0.113.9"')
    expect(report).toContain("## logTail")
    expect(report).not.toContain("topsecret")
    expect(report).not.toContain("set-me-not")
  })
})
