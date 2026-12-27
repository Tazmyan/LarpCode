import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-system-warp-test-"))
const savedXdg = process.env.XDG_DATA_HOME
process.env.XDG_DATA_HOME = root
const diagPath = path.join(root, "opencode", "log", "larpcode-diag.log")
const warp = await import("@opencode/core/larpcode-system-warp")

afterAll(() => {
  if (savedXdg === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = savedXdg
  fs.rmSync(root, { recursive: true, force: true })
})

beforeEach(() => {
  fs.rmSync(diagPath, { force: true })
})

const CLI = "C:\\Fake\\Cloudflare\\Cloudflare WARP\\warp-cli.exe"
const OLD_IP = "203.0.113.5"
const DIRECT_IP = "198.51.100.7"
const NEW_IP = "203.0.113.9"
const OLD_V6 = "2a09:bac5:40f7:7eb::ca:1d2"
const SAME_PREFIX_V6 = "2a09:bac5:40f7:7eb::ca:1d3"
const NEW_V6 = "2a09:bac5:40f8:1::1"

const FAST = {
  statusTimeoutMs: 50,
  commandTimeoutMs: 60,
  registerTimeoutMs: 70,
  traceTimeoutMs: 80,
  pollIntervalMs: 10,
  disconnectWaitMs: 100,
  traceOffWaitMs: 100,
  registerRetryDelayMs: 40,
  connectRetryDelayMs: 20,
  connectWaitMs: 100,
  traceOnWaitMs: 100,
  sameIpConfirmMs: 30,
  cleanupRetryDelayMs: 15,
  cleanupConnectWaitMs: 100,
} as const

function makeClock() {
  let t = 1_000_000
  const sleeps: number[] = []
  return {
    sleeps,
    now: () => t,
    advance: (ms: number) => {
      t += ms
    },
    sleep: async (ms: number) => {
      sleeps.push(ms)
      t += Math.max(0, ms)
    },
  }
}

type FakeStatus = "Connected" | "Disconnected"
type TraceView = { readonly status: FakeStatus; readonly warp: string; readonly ip: string }
type BackendConfig = {
  readonly initial?: FakeStatus
  readonly initialIp?: string
  readonly directIp?: string
  readonly newIp?: string
  readonly statusFails?: boolean
  readonly statusJsonMode?: "ok" | "exit" | "garbage"
  readonly disconnectExit?: number
  readonly disconnectChanges?: boolean
  readonly deleteExit?: number
  readonly registerExits?: readonly number[]
  readonly connectExits?: readonly number[]
  readonly connectChanges?: boolean
  readonly traceOverride?: (call: number, view: TraceView) => string | undefined
}

function makeBackend(config: BackendConfig = {}) {
  const initial = config.initial ?? "Connected"
  const directIp = config.directIp ?? DIRECT_IP
  const state = {
    status: initial as FakeStatus,
    warp: initial === "Connected" ? "on" : "off",
    ip: initial === "Connected" ? (config.initialIp ?? OLD_IP) : directIp,
  }
  const calls: Array<{ binary: string; args: string[]; timeoutMs: number; cancellable: boolean }> = []
  let traceCount = 0
  let registerCount = 0
  let connectCount = 0
  const pickExit = (sequence: readonly number[] | undefined, index: number): number => {
    if (!sequence || sequence.length === 0) return 0
    return sequence[Math.min(index, sequence.length - 1)] ?? 0
  }
  const traceText = (view: TraceView): string => `fl=1\nh=www.cloudflare.com\nip=${view.ip}\nwarp=${view.warp}\ncolo=BOM\n`
  const run = async (binary: string, args: ReadonlyArray<string>, timeoutMs: number, cancelled?: () => boolean) => {
    const argv = [...args]
    calls.push({ binary, args: argv, timeoutMs, cancellable: typeof cancelled === "function" })
    const last = argv[argv.length - 1]
    if (last === "status") {
      const json = argv.includes("--json")
      if (config.statusFails) return { code: 1, stdout: "", stderr: "service unavailable" }
      if (json) {
        const mode = config.statusJsonMode ?? "ok"
        if (mode === "exit") return { code: 1, stdout: "", stderr: "unknown flag --json" }
        if (mode === "garbage") return { code: 0, stdout: "this is not json", stderr: "" }
        return { code: 0, stdout: JSON.stringify({ status: state.status, reason: "NetworkHealthy" }), stderr: "" }
      }
      return { code: 0, stdout: `Status update: ${state.status}`, stderr: "" }
    }
    const command =
      last === "disconnect"
        ? "disconnect"
        : last === "connect"
          ? "connect"
          : argv.includes("registration") && last === "delete"
            ? "registration delete"
            : argv.includes("registration") && last === "new"
              ? "registration new"
              : "unknown"
    if (command === "disconnect") {
      const code = config.disconnectExit ?? 0
      if (config.disconnectChanges !== false) {
        state.status = "Disconnected"
        state.warp = "off"
        state.ip = directIp
      }
      return { code, stdout: "", stderr: code === 0 ? "" : "disconnect refused" }
    }
    if (command === "registration delete") {
      const code = config.deleteExit ?? 0
      return { code, stdout: "", stderr: code === 0 ? "" : "delete failed" }
    }
    if (command === "registration new") {
      const code = pickExit(config.registerExits, registerCount)
      registerCount += 1
      return { code, stdout: "", stderr: code === 0 ? "" : "register failed" }
    }
    if (command === "connect") {
      const code = pickExit(config.connectExits, connectCount)
      connectCount += 1
      if (code === 0 && config.connectChanges !== false) {
        state.status = "Connected"
        state.warp = "on"
        state.ip = config.newIp ?? NEW_IP
      }
      return { code, stdout: "", stderr: code === 0 ? "" : "connect failed" }
    }
    return { code: 1, stdout: "", stderr: `unexpected command ${argv.join(" ")}` }
  }
  const fetchFake = (async (_input: Parameters<typeof fetch>[0], _init?: RequestInit) => {
    traceCount += 1
    const view: TraceView = { status: state.status, warp: state.warp, ip: state.ip }
    const text = config.traceOverride?.(traceCount, view) ?? traceText(view)
    return new Response(text, { status: 200 })
  }) as unknown as typeof fetch
  return {
    state,
    calls,
    get traces() {
      return traceCount
    },
    run,
    fetch: fetchFake,
    commands: () =>
      calls
        .map((call) => call.args[call.args.length - 1])
        .filter((last) => last !== "status"),
  }
}

async function recycle(
  backend: ReturnType<typeof makeBackend>,
  extra: Partial<Parameters<typeof warp.recycleSystemWarp>[0]> = {},
) {
  const clock = makeClock()
  const outcome = await warp.recycleSystemWarp({
    env: { LARPCODE_SYSTEM_WARP_CLI: CLI },
    platform: "win32",
    exists: (candidate: string) => candidate === CLI,
    which: () => undefined,
    run: backend.run,
    fetch: backend.fetch,
    now: clock.now,
    sleep: clock.sleep,
    timings: FAST,
    ...extra,
  })
  return { outcome, clock }
}

function readDiag(): string {
  return fs.existsSync(diagPath) ? fs.readFileSync(diagPath, "utf8") : ""
}

describe("system WARP helpers", () => {
  test("disable env accepts the documented falsey values and keeps unset/empty enabled", () => {
    for (const value of ["0", "false", "off", "no", "disabled", " FALSE ", "Off"]) {
      expect(warp.isSystemWarpDisabled({ LARPCODE_SYSTEM_WARP: value })).toBe(true)
    }
    for (const value of [undefined, "", "  ", "1", "true", "on", "yes", "enabled"]) {
      expect(warp.isSystemWarpDisabled({ LARPCODE_SYSTEM_WARP: value })).toBe(false)
    }
    expect(warp.isSystemWarpDisabled({})).toBe(false)
  })

  test("CLI candidates follow platform-specific discovery order", () => {
    const env = {
      ProgramFiles: "C:\\Program Files",
      ProgramW6432: "C:\\Program Files",
      "ProgramFiles(x86)": "C:\\Program Files (x86)",
      LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local",
    }
    expect(warp.systemWarpCliCandidates("win32", env)).toEqual([
      path.join("C:\\Program Files", "Cloudflare", "Cloudflare WARP", "warp-cli.exe"),
      path.join("C:\\Program Files (x86)", "Cloudflare", "Cloudflare WARP", "warp-cli.exe"),
      path.join("C:\\Users\\me\\AppData\\Local", "Cloudflare", "Cloudflare WARP", "warp-cli.exe"),
    ])
    expect(warp.systemWarpCliCandidates("darwin", {})).toEqual([
      "/Applications/Cloudflare WARP.app/Contents/Resources/warp-cli",
      "/usr/local/bin/warp-cli",
      "/opt/homebrew/bin/warp-cli",
    ])
    expect(warp.systemWarpCliCandidates("linux", {})).toEqual([
      "/usr/bin/warp-cli",
      "/usr/local/bin/warp-cli",
      "/opt/cloudflare-warp/bin/warp-cli",
    ])
    expect(warp.systemWarpCliCandidates("freebsd", env)).toEqual([])
  })

  test("status parser handles JSON, ANSI plain text and the Disconnected substring", () => {
    expect(warp.parseWarpCliStatus('{"status":"Connected","reason":"NetworkHealthy"}')).toBe("Connected")
    expect(warp.parseWarpCliStatus('{"status":"Disconnected"}')).toBe("Disconnected")
    expect(warp.parseWarpCliStatus("\u001b[32mStatus update: Connected\u001b[0m")).toBe("Connected")
    expect(warp.parseWarpCliStatus("Status update: Disconnected")).toBe("Disconnected")
    expect(warp.parseWarpCliStatus("\u001b[31mDisconnected\u001b[0m")).toBe("Disconnected")
    expect(warp.parseWarpCliStatus('{"status":"Unknown"}')).toBeUndefined()
    expect(warp.parseWarpCliStatus("Starting...")).toBeUndefined()
    expect(warp.parseWarpCliStatus("")).toBeUndefined()
  })

  test("trace parser extracts ip/warp and canonicalizes IPv4 and IPv6 /64 identities", () => {
    expect(warp.parseSystemWarpTrace(`fl=1\nip=${OLD_IP}\nwarp=on\n`)).toEqual({
      ip: OLD_IP,
      warp: "on",
      identity: OLD_IP,
    })
    const v6 = warp.parseSystemWarpTrace(`ip=${OLD_V6}\nwarp=ON\r\n`)
    expect(v6.ip).toBe(OLD_V6)
    expect(v6.warp).toBe("on")
    expect(v6.identity).toBe("2a09:bac5:40f7:7eb::")
    expect(warp.parseSystemWarpTrace(`ip=${SAME_PREFIX_V6}\nwarp=on\n`).identity).toBe(v6.identity)
    expect(warp.parseSystemWarpTrace("ip=not-an-ip\nwarp=on\n")).toEqual({ ip: "not-an-ip", warp: "on" })
    expect(warp.parseSystemWarpTrace("")).toEqual({})
  })
})

describe("system WARP discovery and preflight", () => {
  test("disabled mode skips before any CLI, process or network work", async () => {
    let touched = 0
    const outcome = await warp.recycleSystemWarp({
      env: { LARPCODE_SYSTEM_WARP: "off" },
      platform: "win32",
      exists: () => {
        touched += 1
        return true
      },
      which: () => {
        touched += 1
        return CLI
      },
      run: async () => {
        touched += 1
        return { code: 0, stdout: "", stderr: "" }
      },
      fetch: (async () => {
        touched += 1
        return new Response("")
      }) as unknown as typeof fetch,
    })
    expect(outcome).toEqual({ status: "skipped", reason: "disabled", steps: [] })
    expect(touched).toBe(0)
    expect(readDiag()).toContain("[system-warp] skipped reason=disabled")
  })

  test("unsupported platforms and missing installs skip cleanly", async () => {
    let touched = 0
    const unsupported = await warp.recycleSystemWarp({
      env: {},
      platform: "freebsd",
      exists: () => {
        touched += 1
        return true
      },
      which: () => {
        touched += 1
        return CLI
      },
    })
    expect(unsupported).toEqual({ status: "skipped", reason: "unsupported-platform", steps: [] })
    expect(touched).toBe(0)

    const searched: Array<readonly string[]> = []
    const checked: string[] = []
    const missing = await warp.recycleSystemWarp({
      env: { ProgramFiles: "C:\\PF" },
      platform: "win32",
      exists: (candidate) => {
        checked.push(candidate)
        return false
      },
      which: (names) => {
        searched.push(names)
        return undefined
      },
      run: async () => {
        touched += 1
        return { code: 0, stdout: "", stderr: "" }
      },
    })
    expect(missing).toEqual({ status: "skipped", reason: "not-installed", steps: [] })
    expect(checked).toEqual([path.join("C:\\PF", "Cloudflare", "Cloudflare WARP", "warp-cli.exe")])
    expect(searched).toEqual([["warp-cli", "warp-cli.exe"]])
    expect(touched).toBe(0)
  })

  test("CLI env overrides are authoritative and fail closed when missing", async () => {
    let whichCalls = 0
    const missing = await warp.recycleSystemWarp({
      env: {
        LARPCODE_SYSTEM_WARP_CLI: "C:\\missing\\warp-cli.exe",
        WARP_CLI: "C:\\fallback\\warp-cli.exe",
      },
      platform: "win32",
      exists: (candidate) => candidate !== "C:\\missing\\warp-cli.exe",
      which: () => {
        whichCalls += 1
        return CLI
      },
      run: async () => {
        throw new Error("must not run a missing override")
      },
    })
    expect(missing).toEqual({
      status: "skipped",
      reason: "not-installed",
      steps: [],
      cli: "C:\\missing\\warp-cli.exe",
      error: "System WARP CLI override not found: C:\\missing\\warp-cli.exe",
    })
    expect(whichCalls).toBe(0)

    const backend = makeBackend()
    const second = await warp.recycleSystemWarp({
      env: { LARPCODE_SYSTEM_WARP_CLI: "  ", WARP_CLI: CLI },
      platform: "win32",
      exists: (candidate) => candidate === CLI,
      which: () => undefined,
      run: backend.run,
      fetch: backend.fetch,
      now: makeClock().now,
      sleep: makeClock().sleep,
      timings: FAST,
    })
    expect(second.status).toBe("rotated")
    expect(backend.calls.every((call) => call.binary === CLI)).toBe(true)
  })

  test("service-unavailable status fails closed before any mutation", async () => {
    const backend = makeBackend({ statusFails: true })
    const { outcome } = await recycle(backend)
    expect(outcome).toEqual({
      status: "skipped",
      reason: "service-unavailable",
      steps: [],
      cli: CLI,
      error: "warp-cli status did not report Connected or Disconnected.",
    })
    expect(backend.calls.map((call) => call.args)).toEqual([
      ["--accept-tos", "--no-ansi", "--json", "status"],
      ["--accept-tos", "--no-ansi", "status"],
    ])
    expect(backend.traces).toBe(0)
    expect(backend.commands()).toEqual([])
  })
})

describe("system WARP recycle sequence", () => {
  test("connected client disconnects, re-registers, reconnects and proves a new IPv4 exit", async () => {
    const backend = makeBackend({ initialIp: OLD_IP, newIp: NEW_IP, directIp: DIRECT_IP })
    const { outcome } = await recycle(backend)
    expect(outcome).toMatchObject({
      status: "rotated",
      cli: CLI,
      ipBefore: OLD_IP,
      ipAfter: NEW_IP,
    })
    expect(outcome.status === "rotated" ? outcome.steps : []).toEqual([
      "status",
      "trace-before",
      "disconnect",
      "disconnected",
      "trace-off",
      "registration-delete",
      "register",
      "connect",
      "connected",
      "trace-on",
    ])
    expect(backend.calls.map((call) => call.args)).toEqual([
      ["--accept-tos", "--no-ansi", "--json", "status"],
      ["--accept-tos", "--no-ansi", "disconnect"],
      ["--accept-tos", "--no-ansi", "--json", "status"],
      ["--accept-tos", "--no-ansi", "registration", "delete"],
      ["--accept-tos", "--no-ansi", "registration", "new"],
      ["--accept-tos", "--no-ansi", "connect"],
      ["--accept-tos", "--no-ansi", "--json", "status"],
    ])
    expect(backend.calls.map((call) => call.timeoutMs)).toEqual([
      FAST.statusTimeoutMs,
      FAST.commandTimeoutMs,
      FAST.statusTimeoutMs,
      FAST.commandTimeoutMs,
      FAST.registerTimeoutMs,
      FAST.commandTimeoutMs,
      FAST.statusTimeoutMs,
    ])
    expect(backend.traces).toBe(3)
    const diag = readDiag()
    expect(diag).toContain("[system-warp] result=rotated")
    expect(diag).toContain("[system-warp] trace-before")
    expect(diag).toContain(`ip_after=${NEW_IP}`)
  })

  test.each([
    ["exit failure", "exit"],
    ["unparseable output", "garbage"],
  ] as const)("status JSON %s falls back to plain status", async (_label, mode) => {
    const backend = makeBackend({ statusJsonMode: mode, newIp: NEW_IP })
    const { outcome } = await recycle(backend)
    expect(outcome.status).toBe("rotated")
    const statusCalls = backend.calls.filter((call) => call.args[call.args.length - 1] === "status")
    expect(statusCalls).toHaveLength(6)
    for (let index = 0; index < statusCalls.length; index += 2) {
      expect(statusCalls[index]?.args).toEqual(["--accept-tos", "--no-ansi", "--json", "status"])
      expect(statusCalls[index + 1]?.args).toEqual(["--accept-tos", "--no-ansi", "status"])
    }
    expect(backend.state.status).toBe("Connected")
  })

  test("already Disconnected client skips the baseline trace but still disconnects", async () => {
    const backend = makeBackend({ initial: "Disconnected", newIp: NEW_IP, directIp: DIRECT_IP })
    const { outcome } = await recycle(backend)
    expect(outcome.status).toBe("rotated")
    if (outcome.status !== "rotated") return
    expect("ipBefore" in outcome).toBe(false)
    expect(outcome.ipAfter).toBe(NEW_IP)
    expect(outcome.steps).not.toContain("trace-before")
    expect(outcome.steps).toContain("disconnect")
    expect(outcome.steps).toContain("trace-off")
    expect(backend.traces).toBe(2)
    expect(backend.commands()).toEqual([
      "disconnect",
      "delete",
      "new",
      "connect",
    ])
  })

  test("nonzero disconnect exit is tolerated once status reaches Disconnected", async () => {
    const backend = makeBackend({ disconnectExit: 1, newIp: NEW_IP })
    const { outcome } = await recycle(backend)
    expect(outcome.status).toBe("rotated")
    if (outcome.status === "rotated") expect(outcome.steps).toContain("disconnect")
    expect(backend.commands()).toContain("disconnect")
    expect(backend.state.status).toBe("Connected")
    expect(readDiag()).toContain("disconnect exit=1 tolerated; status=Disconnected")
  })

  test("registration new retries once after registerRetryDelayMs", async () => {
    const backend = makeBackend({ registerExits: [1, 0], newIp: NEW_IP })
    const { outcome, clock } = await recycle(backend)
    expect(outcome.status).toBe("rotated")
    expect(backend.calls.filter((call) => call.args.at(-1) === "new")).toHaveLength(2)
    expect(clock.sleeps).toContain(FAST.registerRetryDelayMs)
    expect(readDiag()).toContain("warp-cli registration new attempt=1 exit=1")
  })

  test("connect retries once after connectRetryDelayMs", async () => {
    const backend = makeBackend({ connectExits: [1, 0], newIp: NEW_IP })
    const { outcome, clock } = await recycle(backend)
    expect(outcome.status).toBe("rotated")
    expect(backend.calls.filter((call) => call.args.at(-1) === "connect")).toHaveLength(2)
    expect(clock.sleeps).toContain(FAST.connectRetryDelayMs)
    expect(readDiag()).toContain("warp-cli connect attempt=1 exit=1")
  })
})

describe("system WARP failure cleanup and verification", () => {
  test("invalid trace before mutation fails without disconnect or cleanup", async () => {
    const backend = makeBackend({ initialIp: "not-an-ip" })
    const { outcome } = await recycle(backend)
    expect(outcome).toMatchObject({
      status: "failed",
      step: "trace-before",
      steps: ["status"],
      cli: CLI,
      cleanup: { attempted: false, connected: false },
    })
    expect(backend.commands()).toEqual([])
    expect(backend.traces).toBe(1)
  })

  test("disconnect timeout cleans up by reconnecting", async () => {
    const backend = makeBackend({ disconnectExit: 1, disconnectChanges: false })
    const { outcome } = await recycle(backend)
    expect(outcome).toMatchObject({
      status: "failed",
      step: "disconnect",
      cli: CLI,
      ipBefore: OLD_IP,
      cleanup: { attempted: true, connected: true },
    })
    if (outcome.status !== "failed") return
    expect(outcome.error).toContain("disconnect failed (exit 1)")
    expect(outcome.steps).toContain("cleanup-connected")
    expect(backend.commands()).toContain("disconnect")
    expect(backend.commands()).toContain("connect")
    expect(backend.state.status).toBe("Connected")
    const diag = readDiag()
    expect(diag).toContain("[system-warp] cleanup begin")
    expect(diag).toContain("result=failed step=disconnect cancelled=false cleanup_attempted=true cleanup_connected=true")
  })

  test("trace-off failure cleans up and never deletes the registration", async () => {
    const backend = makeBackend({
      traceOverride: (call, view) =>
        call === 1
          ? `ip=${OLD_IP}\nwarp=on\n`
          : `ip=${DIRECT_IP}\nwarp=on\n`,
    })
    const { outcome } = await recycle(backend)
    expect(outcome).toMatchObject({
      status: "failed",
      step: "trace-off",
      cleanup: { attempted: true, connected: true },
    })
    expect(backend.commands()).toEqual(["disconnect", "connect"])
    expect(backend.state.status).toBe("Connected")
  })

  test("registration new failure retries once, fails closed and cleans up", async () => {
    const backend = makeBackend({ registerExits: [1, 1] })
    const { outcome, clock } = await recycle(backend)
    expect(outcome).toMatchObject({
      status: "failed",
      step: "register",
      cleanup: { attempted: true, connected: true },
    })
    if (outcome.status !== "failed") return
    expect(outcome.error).toContain("warp-cli registration new failed (exit 1)")
    expect(backend.calls.filter((call) => call.args.at(-1) === "new")).toHaveLength(2)
    expect(clock.sleeps).toContain(FAST.registerRetryDelayMs)
    expect(backend.commands()).toEqual(["disconnect", "delete", "new", "new", "connect"])
  })

  test("connect command failure retries once and reports cleanup failure", async () => {
    const backend = makeBackend({ connectExits: [1, 1] })
    const { outcome } = await recycle(backend)
    expect(outcome).toMatchObject({
      status: "failed",
      step: "connect",
      cleanup: { attempted: true, connected: false },
    })
    if (outcome.status !== "failed") return
    expect(outcome.cleanup.error).toContain("status not Connected after cleanup")
    expect(outcome.steps).toContain("cleanup-failed")
    expect(backend.calls.filter((call) => call.args.at(-1) === "connect")).toHaveLength(4)
    const cleanupCalls = backend.calls.slice(-3)
    expect(cleanupCalls.every((call) => call.cancellable === false)).toBe(true)
    expect(readDiag()).toContain("cleanup_attempted=true cleanup_connected=false")
  })

  test("connect status timeout fails at connected and reports cleanup failure", async () => {
    const backend = makeBackend({ connectChanges: false })
    const { outcome } = await recycle(backend)
    expect(outcome).toMatchObject({
      status: "failed",
      step: "connected",
      cleanup: { attempted: true, connected: false },
    })
    if (outcome.status !== "failed") return
    expect(outcome.error).toContain("did not report Connected within")
    expect(outcome.steps).toContain("cleanup-failed")
    expect(backend.state.status).toBe("Disconnected")
  })

  test("trace-on failure after reconnect cleans up and reports trace-on", async () => {
    const backend = makeBackend({
      traceOverride: (call) => {
        if (call === 1) return `ip=${OLD_IP}\nwarp=on\n`
        if (call === 2) return `ip=${DIRECT_IP}\nwarp=off\n`
        return `ip=${DIRECT_IP}\nwarp=off\n`
      },
    })
    const { outcome } = await recycle(backend)
    expect(outcome).toMatchObject({
      status: "failed",
      step: "trace-on",
      cleanup: { attempted: true, connected: true },
    })
    if (outcome.status !== "failed") return
    expect(outcome.steps).toContain("connected")
    expect(outcome.steps).not.toContain("trace-on")
    expect(outcome.steps).toContain("cleanup-connected")
    expect(outcome.error).toContain("warp=on")
    expect(backend.state.status).toBe("Connected")
  })
})

describe("system WARP same-IP confirmation and cancellation", () => {
  test("same IPv4 exit is reported as same_ip after the confirmation window", async () => {
    const backend = makeBackend({ initialIp: OLD_IP, newIp: OLD_IP })
    const { outcome, clock } = await recycle(backend)
    expect(outcome).toEqual({
      status: "same_ip",
      cli: CLI,
      ipBefore: OLD_IP,
      ipAfter: OLD_IP,
      steps: [
        "status",
        "trace-before",
        "disconnect",
        "disconnected",
        "trace-off",
        "registration-delete",
        "register",
        "connect",
        "connected",
        "trace-on",
      ],
    })
    expect(backend.traces).toBeGreaterThanOrEqual(5)
    expect(clock.sleeps.filter((ms) => ms === FAST.pollIntervalMs).length).toBeGreaterThanOrEqual(3)
    expect(readDiag()).toContain("result=same_ip")
  })

  test("different IPv6 suffix in the same /64 is same_ip, not a rotation", async () => {
    const backend = makeBackend({ initialIp: OLD_V6, newIp: SAME_PREFIX_V6 })
    const { outcome } = await recycle(backend)
    expect(outcome).toMatchObject({
      status: "same_ip",
      ipBefore: OLD_V6,
      ipAfter: SAME_PREFIX_V6,
    })
  })

  test("a different IPv6 /64 is rotated", async () => {
    const backend = makeBackend({ initialIp: OLD_V6, newIp: NEW_V6 })
    const { outcome } = await recycle(backend)
    expect(outcome).toMatchObject({
      status: "rotated",
      ipBefore: OLD_V6,
      ipAfter: NEW_V6,
    })
  })

  test("same-IP confirmation accepts a new identity observed inside the window", async () => {
    const traces = [
      `ip=${OLD_IP}\nwarp=on\n`,
      `ip=${DIRECT_IP}\nwarp=off\n`,
      `ip=${OLD_IP}\nwarp=on\n`,
      `ip=${NEW_IP}\nwarp=on\n`,
    ]
    const backend = makeBackend({
      initialIp: OLD_IP,
      traceOverride: (call) => traces[call - 1],
    })
    const { outcome, clock } = await recycle(backend)
    expect(outcome).toMatchObject({
      status: "rotated",
      ipBefore: OLD_IP,
      ipAfter: NEW_IP,
    })
    expect(backend.traces).toBe(4)
    expect(clock.sleeps).toContain(FAST.pollIntervalMs)
  })

  test("cleanup runs uncancelled after cancellation during registration retry", async () => {
    const backend = makeBackend({ registerExits: [1, 0], newIp: NEW_IP })
    let cancelled = false
    let cancelCallIndex = -1
    const clock = makeClock()
    const sleep = async (ms: number, stop?: () => boolean) => {
      if (!cancelled && stop && ms === FAST.registerRetryDelayMs) {
        cancelCallIndex = backend.calls.length
        cancelled = true
      }
      await clock.sleep(ms)
    }
    const { outcome } = await recycle(backend, {
      sleep,
      cancelled: () => cancelled,
    })
    expect(outcome).toMatchObject({
      status: "failed",
      step: "cancelled",
      cancelled: true,
      cli: CLI,
      ipBefore: OLD_IP,
      cleanup: { attempted: true, connected: true },
    })
    if (outcome.status !== "failed") return
    expect(cancelCallIndex).toBeGreaterThan(0)
    expect(outcome.steps).toContain("cleanup-connected")
    expect(backend.commands()).toEqual(["disconnect", "delete", "new", "connect"])
    const cleanupConnectIndex = backend.calls.findIndex((call) => call.args.at(-1) === "connect")
    expect(cleanupConnectIndex).toBeGreaterThanOrEqual(cancelCallIndex)
    expect(backend.calls[cleanupConnectIndex]?.cancellable).toBe(false)
    expect(backend.state.status).toBe("Connected")
    expect(readDiag()).toContain("cleanup begin")
    expect(readDiag()).toContain("result=failed step=cancelled cancelled=true cleanup_attempted=true cleanup_connected=true")
  })

  test("cancellation before mutation reports cancelled with no cleanup", async () => {
    const backend = makeBackend()
    const { outcome } = await recycle(backend, { cancelled: () => true })
    expect(outcome).toMatchObject({
      status: "failed",
      step: "cancelled",
      cancelled: true,
      steps: [],
      cleanup: { attempted: false, connected: false },
    })
    expect(backend.calls).toHaveLength(0)
    expect(backend.traces).toBe(0)
  })
})
