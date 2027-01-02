import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-egress-service-test-"))
const envKeys = [
  "XDG_DATA_HOME",
  "LARPCODE_EGRESS",
  "LARPCODE_EGRESS_OWNER",
  "LARPCODE_WARP_PROTOCOL",
  "LARPCODE_AUTO_ROTATE",
  "LARPCODE_AUTO_ROTATE_MAX_PER_HOUR",
  "LARPCODE_WIREPROXY_BIN",
  "LARPCODE_WGCF_BIN",
  "LARPCODE_USQUE_BIN",
  "LARPCODE_TOR_BIN",
  "LARPCODE_DIAG",
] as const
const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]])) as Record<
  (typeof envKeys)[number],
  string | undefined
>
process.env.XDG_DATA_HOME = root
for (const key of envKeys.slice(1)) delete process.env[key]

const service = await import("@opencode/core/larpcode-egress-service")
const state = await import("@opencode/util/larpcode-egress-state")
const router = await import("@opencode/util/larpcode-egress-router")
const rotation = await import("@opencode/util/larpcode-rotation-limit")

const originalArgv = [...process.argv]

afterAll(() => {
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  router.uninstallGlobalEgressFetch()
  fs.rmSync(root, { recursive: true, force: true })
})

beforeEach(async () => {
  process.argv.splice(0, process.argv.length, ...originalArgv)
  for (const key of envKeys.slice(1)) delete process.env[key]
  process.env.XDG_DATA_HOME = root
  router.uninstallGlobalEgressFetch()
  state.resetEgressSnapshot()
  state.resetHybridMetrics()
  state.setRawFetch(undefined)
  rotation.resetRotationLimit()
  service._resetEgressServiceForTests()
})

afterEach(async () => {
  await service.shutdownEgressService()
  service._resetEgressServiceForTests()
  state.resetEgressSnapshot()
  state.resetHybridMetrics()
  state.setRawFetch(undefined)
  rotation.resetRotationLimit()
  router.uninstallGlobalEgressFetch()
})

function rotationsFile(): string {
  return path.join(root, "opencode", "larpcode", "egress", "rotations.json")
}

function writeFullRotationCap(count: number) {
  fs.mkdirSync(path.dirname(rotationsFile()), { recursive: true })
  const now = Date.now()
  const timestamps = Array.from({ length: count }, (_, index) => now - index * 1_000)
  fs.writeFileSync(rotationsFile(), JSON.stringify({ timestamps }), "utf8")
}

async function waitForTest(fn: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("timed out waiting for test condition")
}

describe("egress service ownership and modes", () => {
  test("owner prefers env, then --service, then the CLI pid", () => {
    expect(service.egressOwner()).toBe(`cli-${process.pid}`)
    service._resetEgressServiceForTests()
    process.argv.push("--service")
    expect(service.egressOwner()).toBe("desktop")
    service._resetEgressServiceForTests()
    process.env.LARPCODE_EGRESS_OWNER = "custom-owner"
    expect(service.egressOwner()).toBe("custom-owner")
  })

  test("fixed owner falls back to <owner>-<pid> when another live process holds its lock", () => {
    const dir = path.join(root, "opencode", "larpcode", "egress", "desktop")
    const lockPath = path.join(dir, "owner.lock")
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, at: Date.now(), token: "other" }), "utf8")
    try {
      process.argv.push("--service")
      expect(service.egressOwner()).toBe(`desktop-${process.pid}`)
      expect(JSON.parse(fs.readFileSync(lockPath, "utf8")).token).toBe("other")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("reclaims a dead-pid owner lock and releases its lease on reset", () => {
    const dir = path.join(root, "opencode", "larpcode", "egress", "reclaim-owner")
    const lockPath = path.join(dir, "owner.lock")
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 2_147_483_647, at: Date.now(), token: "stale" }), "utf8")
    try {
      process.env.LARPCODE_EGRESS_OWNER = "reclaim-owner"
      expect(service.egressOwner()).toBe("reclaim-owner")
      expect(JSON.parse(fs.readFileSync(lockPath, "utf8")).pid).toBe(process.pid)
      service._resetEgressServiceForTests()
      expect(fs.existsSync(lockPath)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("reclaims an old unreadable owner lock and releases its lease on shutdown", async () => {
    const dir = path.join(root, "opencode", "larpcode", "egress", "stale-owner")
    const lockPath = path.join(dir, "owner.lock")
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(lockPath, "not-json", "utf8")
    const old = new Date(Date.now() - 120_000)
    fs.utimesSync(lockPath, old, old)
    try {
      process.env.LARPCODE_EGRESS_OWNER = "stale-owner"
      expect(service.egressOwner()).toBe("stale-owner")
      expect(JSON.parse(fs.readFileSync(lockPath, "utf8")).pid).toBe(process.pid)
      await service.shutdownEgressService()
      expect(fs.existsSync(lockPath)).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("Direct starts off, installs the routed fetch, and exposes no credentials", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    expect(await service.startEgressService()).toEqual({ mode: "direct", phase: "off" })
    expect(service.getEgressState()).toEqual({ mode: "direct", phase: "off" })
    const descriptor = service.getClientDescriptor()
    expect(descriptor).toMatchObject({ mode: "direct", phase: "off", ready: false })
    expect(descriptor.warp).toBeUndefined()
    expect(descriptor.tor).toBeUndefined()
    expect(router.isRoutedFetch(globalThis.fetch)).toBe(true)
    expect(await service.startEgressService()).toEqual({ mode: "direct", phase: "off" })
  })

  test("applyEgressMode direct stops tunnels and preserves the last rotation record", async () => {
    const lastRotation = { status: "rotated", ipBefore: "203.0.113.1", ipAfter: "203.0.113.2", at: 10 }
    state.setEgressSnapshot({
      mode: "warp",
      phase: "ready",
      exitIp: "203.0.113.2",
      lastRotation,
      warp: { httpUrl: "http://u:p@127.0.0.1:41001", socksUrl: "socks5://u:p@127.0.0.1:41002" },
    })
    const result = await service.applyEgressMode("direct")
    expect(result).toEqual({ ok: true, state: { mode: "direct", phase: "off", lastRotation } })
    expect(service.getClientDescriptor().ready).toBe(false)
  })

  test("stopEgress keeps the selected mode failed closed and reports honest copy", async () => {
    const direct = await service.stopEgress()
    expect(direct).toEqual({ ok: true, state: { mode: "direct", phase: "off" } })

    state.setEgressSnapshot({
      mode: "warp",
      phase: "ready",
      exitIp: "203.0.113.2",
      warp: { httpUrl: "http://u:p@127.0.0.1:41001", socksUrl: "socks5://u:p@127.0.0.1:41002" },
    })
    const warp = await service.stopEgress()
    expect(warp.ok).toBe(true)
    expect(warp.state).toMatchObject({
      mode: "warp",
      phase: "failed",
      step: "Stopped",
      error: "WARP is stopped. Open Network settings to start it or switch to Direct.",
      retryable: true,
    })

    state.setEgressSnapshot({
      mode: "tor",
      phase: "ready",
      exitIp: "198.51.100.2",
      tor: {
        socksUrl: "socks5://127.0.0.1:42001",
        httpUrl: "http://127.0.0.1:42003",
        controlPort: 42002,
        exitIp: "198.51.100.2",
      },
    })
    const tor = await service.stopEgress()
    expect(tor.state).toMatchObject({
      mode: "tor",
      phase: "failed",
      step: "Stopped",
      error: "Tor is stopped. Open Network settings to start it or switch to Direct.",
    })
  })

  test("testEgress is a no-op for Direct and refuses missing tunnel endpoints", async () => {
    expect(await service.testEgress()).toEqual({ ok: true, state: { mode: "direct", phase: "off" } })

    state.setEgressSnapshot({ mode: "warp", phase: "failed", step: "start", error: "down" })
    expect(await service.testEgress()).toEqual({
      ok: false,
      state: expect.objectContaining({ mode: "warp", phase: "failed" }),
      error: "WARP is not running.",
    })

    state.setEgressSnapshot({ mode: "tor", phase: "failed", step: "start", error: "down" })
    expect(await service.testEgress()).toEqual({
      ok: false,
      state: expect.objectContaining({ mode: "tor", phase: "failed" }),
      error: "Tor is not running.",
    })
  })

  test("Direct testEgress never touches tunnel stop or setup operations", async () => {
    let calls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        calls += 1
        throw new Error("must not stop WARP")
      },
      stopTor: async () => {
        calls += 1
        throw new Error("must not stop Tor")
      },
      setupWarp: async () => {
        calls += 1
        throw new Error("must not start WARP")
      },
      setupTor: async () => {
        calls += 1
        throw new Error("must not start Tor")
      },
    })

    expect(await service.testEgress()).toEqual({ ok: true, state: { mode: "direct", phase: "off" } })
    expect(calls).toBe(0)
  })

  test("switching to Direct isolates a WARP stop failure, still stops Tor, and never starts a tunnel", async () => {
    let torStops = 0
    let setupCalls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        throw new Error("warp stop boom")
      },
      stopTor: async () => {
        torStops += 1
      },
      setupWarp: async () => {
        setupCalls += 1
        throw new Error("must not start WARP")
      },
      setupTor: async () => {
        setupCalls += 1
        throw new Error("must not start Tor")
      },
    })
    state.setEgressSnapshot({
      mode: "warp",
      phase: "ready",
      exitIp: "203.0.113.2",
      warp: { httpUrl: "http://u:p@127.0.0.1:41001", socksUrl: "socks5://u:p@127.0.0.1:41002" },
    })

    const result = await service.applyEgressMode("direct")
    expect(result).toMatchObject({
      ok: false,
      error: "stop: WARP stop failed: warp stop boom",
      state: {
        mode: "direct",
        phase: "failed",
        step: "stop",
        error: "WARP stop failed: warp stop boom",
        retryable: true,
      },
    })
    expect(torStops).toBe(1)
    expect(setupCalls).toBe(0)
    // Direct requests still pass the startup gate instead of hanging on "starting".
    expect(await service.waitEgressReady(10, 10)).toMatchObject({ mode: "direct", phase: "failed" })
  })

  test("keeps Tor warm across Tor and WARP switches, but Direct still stops it", async () => {
    process.env.LARPCODE_EGRESS = "tor"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    const torTunnel = {
      dir: root,
      torrcPath: path.join(root, "torrc"),
      pidFile: path.join(root, "tor.pid"),
      logPath: path.join(root, "tor.log"),
      cookiePath: path.join(root, "control_auth_cookie"),
      socksPort: 42001,
      controlPort: 42002,
      httpPort: 42003,
      socksUrl: "socks5://127.0.0.1:42001",
      httpUrl: "http://127.0.0.1:42003",
      exitIp: "198.51.100.8",
    }
    const warpTunnel = {
      dir: root,
      configPath: path.join(root, "wireproxy.conf"),
      pidFile: path.join(root, "wireproxy.pid"),
      logPath: path.join(root, "wireproxy.log"),
      httpPort: 41001,
      socksPort: 41002,
      healthPort: 41003,
      username: "u:p",
      password: "p",
      httpUrl: "http://u:p@127.0.0.1:41001",
      socksUrl: "socks5://u:p@127.0.0.1:41002",
      exitIp: "203.0.113.5",
    }
    let torStops = 0
    let torSetups = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {},
      stopTor: async () => {
        torStops += 1
      },
      setupTor: async () => {
        torSetups += 1
        return { ok: true as const, tunnel: torTunnel }
      },
      setupWarp: async () => ({ ok: true as const, tunnel: warpTunnel }),
    })

    expect(await service.applyEgressMode("tor")).toMatchObject({ ok: true, state: { mode: "tor", phase: "ready" } })
    expect(torStops).toBe(1)
    expect(torSetups).toBe(1)

    expect(await service.applyEgressMode("warp")).toMatchObject({ ok: true, state: { mode: "warp", phase: "ready" } })
    expect(torStops).toBe(1)

    expect(await service.applyEgressMode("tor")).toMatchObject({ ok: true, state: { mode: "tor", phase: "ready" } })
    expect(torStops).toBe(1)
    expect(torSetups).toBe(2)

    expect(await service.applyEgressMode("direct")).toMatchObject({ ok: true, state: { mode: "direct", phase: "off" } })
    expect(torStops).toBe(2)
  })

  test("WARP startup throw fails closed instead of leaving starting or falling back to Tor", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    let torSetupCalls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopTor: async () => {},
      setupWarp: async () => {
        throw new Error("warp setup boom")
      },
      setupTor: async () => {
        torSetupCalls += 1
        throw new Error("must not start Tor")
      },
    })

    const result = await service.applyEgressMode("warp")
    expect(result).toMatchObject({
      ok: false,
      error: "startup: warp setup boom",
      state: {
        mode: "warp",
        phase: "failed",
        step: "startup",
        error: "warp setup boom",
        retryable: true,
      },
    })
    expect(torSetupCalls).toBe(0)
    try {
      await service.waitEgressReady(10, 10)
      throw new Error("expected EgressNotReadyError")
    } catch (error) {
      expect(error).toBeInstanceOf(state.EgressNotReadyError)
      expect((error as Error).message).toContain("warp setup boom")
    }
  })

  test("Tor startup throw fails closed instead of leaving starting", async () => {
    process.env.LARPCODE_EGRESS = "tor"
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopTor: async () => {},
      setupTor: async () => {
        throw new Error("tor setup boom")
      },
    })

    const result = await service.applyEgressMode("tor")
    expect(result).toMatchObject({
      ok: false,
      error: "startup: tor setup boom",
      state: {
        mode: "tor",
        phase: "failed",
        step: "startup",
        error: "tor setup boom",
        retryable: true,
      },
    })
  })

  test("testEgress settles an unexpected probe throw as failed state", async () => {
    service._resetEgressServiceForTests({
      waitForWarpTrace: async () => {
        throw new Error("trace boom")
      },
      stopWarp: async () => {},
    })
    state.setEgressSnapshot({
      mode: "warp",
      phase: "ready",
      exitIp: "203.0.113.5",
      warp: { httpUrl: "http://u:p@127.0.0.1:41001", socksUrl: "socks5://u:p@127.0.0.1:41002" },
    })

    const result = await service.testEgress()
    expect(result).toMatchObject({
      ok: false,
      error: "trace boom",
      state: {
        mode: "warp",
        phase: "failed",
        step: "test",
        error: "trace boom",
        retryable: true,
      },
    })
  })
})

describe("Direct preemption of WARP startup and rotation", () => {
  beforeEach(() => {
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
  })

  const tunnel = {
    dir: root,
    configPath: path.join(root, "wireproxy.conf"),
    pidFile: path.join(root, "wireproxy.pid"),
    logPath: path.join(root, "wireproxy.log"),
    httpPort: 41001,
    socksPort: 41002,
    healthPort: 41003,
    username: "u:p",
    password: "p",
    httpUrl: "http://u:p@127.0.0.1:41001",
    socksUrl: "socks5://u:p@127.0.0.1:41002",
    exitIp: "203.0.113.9",
  }

  test("switching to Direct cancels a hung WARP startup instead of waiting for it", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    let releaseSetup!: (result: { ok: true; tunnel: typeof tunnel }) => void
    const setupGate = new Promise<{ ok: true; tunnel: typeof tunnel }>((resolve) => {
      releaseSetup = resolve
    })
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    let captured: any
    let stopWarpCalls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        stopWarpCalls += 1
      },
      stopTor: async () => {},
      setupWarp: (async (options: any) => {
        captured = options
        markStarted()
        return await setupGate
      }) as never,
    })

    try {
      const starting = service.applyEgressMode("warp")
      await started
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "starting" })
      expect(captured).toMatchObject({ maxEndpointAttempts: 2 })
      expect(captured?.cancelled?.()).toBe(false)

      const began = Date.now()
      const direct = await service.applyEgressMode("direct")
      expect(Date.now() - began).toBeLessThan(1_000)
      expect(direct).toEqual({ ok: true, state: { mode: "direct", phase: "off" } })
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "direct", phase: "off" })
      expect(captured?.cancelled?.()).toBe(true)

      // The startup promise resolves promptly even though setupWarp is still hung.
      const startedResult = await starting
      expect(startedResult.ok).toBe(false)
      expect(startedResult.error).toContain("cancelled")

      releaseSetup({ ok: true, tunnel })
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(stopWarpCalls).toBeGreaterThanOrEqual(2)
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "direct", phase: "off" })
    } finally {
      releaseSetup({ ok: true, tunnel })
    }
  })

  test("switching to Direct cancels a hung WARP rotation and keeps Direct active", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({
      mode: "warp",
      phase: "ready",
      exitIp: "203.0.113.5",
      warp: { httpUrl: "http://u:p@127.0.0.1:41001", socksUrl: "socks5://u:p@127.0.0.1:41002" },
    })
    let releaseRotate!: (outcome: any) => void
    const rotateGate = new Promise<any>((resolve) => {
      releaseRotate = resolve
    })
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    let captured: any
    let stopWarpCalls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        stopWarpCalls += 1
      },
      stopTor: async () => {},
      rotateWarp: (async (options: any) => {
        captured = options
        markStarted()
        return await rotateGate
      }) as never,
    })

    try {
      const rotating = service.rotateEgress(undefined, { manual: true })
      await started
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "rotating" })
      expect(captured).toMatchObject({ maxEndpointAttempts: 8, ipBefore: "203.0.113.5" })
      expect(captured?.cancelled?.()).toBe(false)

      const began = Date.now()
      const direct = await service.applyEgressMode("direct")
      expect(Date.now() - began).toBeLessThan(1_000)
      expect(direct).toEqual({ ok: true, state: { mode: "direct", phase: "off" } })
      expect(captured?.cancelled?.()).toBe(true)

      const outcome = await rotating
      expect(outcome).toMatchObject({
        status: "failed",
        mode: "warp",
        step: "cancelled",
        ip_before: "203.0.113.5",
        ip_after: null,
      })

      releaseRotate({
        status: "rotated",
        ip_before: "203.0.113.5",
        ip_after: "203.0.113.9",
        steps: [],
        tunnel,
      })
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(stopWarpCalls).toBeGreaterThanOrEqual(2)
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "direct", phase: "off" })
    } finally {
      releaseRotate({ status: "failed", step: "setup", error: "released", steps: [] })
    }
  })

  test("a late cancelled WARP startup cannot stop or overwrite a newer WARP tunnel", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    let resolveFirst!: (result: { ok: true; tunnel: typeof tunnel }) => void
    const first = new Promise<{ ok: true; tunnel: typeof tunnel }>((resolve) => {
      resolveFirst = resolve
    })
    let resolveSecond!: (result: { ok: true; tunnel: typeof tunnel }) => void
    const second = new Promise<{ ok: true; tunnel: typeof tunnel }>((resolve) => {
      resolveSecond = resolve
    })
    let setupCalls = 0
    let secondStarted!: () => void
    const startedSecond = new Promise<void>((resolve) => {
      secondStarted = resolve
    })
    let stopWarpCalls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        stopWarpCalls += 1
      },
      stopTor: async () => {},
      setupWarp: (async () => {
        setupCalls += 1
        if (setupCalls === 1) return await first
        secondStarted()
        return await second
      }) as never,
    })

    try {
      const firstStart = service.applyEgressMode("warp")
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(setupCalls).toBe(1)

      await service.applyEgressMode("direct")
      expect(await firstStart).toMatchObject({ ok: false })

      const secondStart = service.applyEgressMode("warp")
      await startedSecond
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "starting" })

      // The old startup finally resolves after a new WARP startup has begun.
      resolveFirst({ ok: true, tunnel })
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "starting" })
      // Only the three stopActive calls ran; the old startup's late cleanup was skipped.
      expect(stopWarpCalls).toBe(3)

      const freshTunnel = { ...tunnel, exitIp: "203.0.113.10" }
      resolveSecond({ ok: true, tunnel: freshTunnel })
      const applied = await secondStart
      expect(applied).toMatchObject({ ok: true, state: { mode: "warp", phase: "ready", exitIp: "203.0.113.10" } })
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.10" })
    } finally {
      resolveFirst({ ok: true, tunnel })
      resolveSecond({ ok: true, tunnel })
    }
  })
})

describe("egress startup gate", () => {
  test("Direct passes immediately and ready/active tunnels pass without waiting", async () => {
    expect(await service.waitEgressReady(10, 10)).toEqual({ mode: "direct", phase: "off" })

    await service.applyEgressMode("direct")
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.2" })
    expect(await service.waitEgressReady(10, 10)).toMatchObject({ mode: "warp", phase: "ready" })
    state.setEgressSnapshot({ mode: "warp", phase: "active", exitIp: "203.0.113.2" })
    expect(await service.waitEgressReady(10, 10)).toMatchObject({ mode: "warp", phase: "active" })
  })

  test("fails closed with the tunnel step and error when the tunnel failed", async () => {
    await service.applyEgressMode("direct")
    state.setEgressSnapshot({ mode: "warp", phase: "failed", step: "trace", error: "warp=off" })
    try {
      await service.waitEgressReady(10, 10)
      throw new Error("expected EgressNotReadyError")
    } catch (error) {
      expect(error).toBeInstanceOf(state.EgressNotReadyError)
      expect((error as InstanceType<typeof state.EgressNotReadyError>).message).toBe(
        "WARP is not ready: trace: warp=off. Open Network settings or switch to Direct.",
      )
      expect((error as InstanceType<typeof state.EgressNotReadyError>).step).toBe("trace")
    }
  })

  test("waits for a starting tunnel to become ready", async () => {
    await service.applyEgressMode("direct")
    state.setEgressSnapshot({ mode: "tor", phase: "starting", step: "Starting Tor" })
    const waiting = service.waitEgressReady(2_000, 2_000)
    setTimeout(() => {
      state.setEgressSnapshot({ mode: "tor", phase: "ready", exitIp: "198.51.100.7" })
    }, 25)
    expect(await waiting).toMatchObject({ mode: "tor", phase: "ready", exitIp: "198.51.100.7" })
  })

  test("times out while starting and during rotation with actionable errors", async () => {
    await service.applyEgressMode("direct")
    state.setEgressSnapshot({
      mode: "tor",
      phase: "starting",
      step: "Starting Tor",
      error: "Waiting for Tor to become ready",
    })
    try {
      await service.waitEgressReady(30, 30)
      throw new Error("expected timeout")
    } catch (error) {
      expect(error).toBeInstanceOf(state.EgressNotReadyError)
      expect((error as Error).message).toContain("timed out waiting for readiness")
    }

    state.setEgressSnapshot({ mode: "warp", phase: "rotating", step: "Rotating WARP" })
    try {
      await service.waitEgressReady(30, 30)
      throw new Error("expected timeout")
    } catch (error) {
      expect(error).toBeInstanceOf(state.EgressNotReadyError)
      expect((error as InstanceType<typeof state.EgressNotReadyError>).step).toBe("Rotating WARP")
      expect((error as Error).message).toBe(
        "WARP is not ready: Rotating WARP. Open Network settings or switch to Direct.",
      )
    }
  })

  test("a rotating tunnel can finish within the rotation window", async () => {
    await service.applyEgressMode("direct")
    state.setEgressSnapshot({ mode: "warp", phase: "rotating", step: "Rotating WARP" })
    const waiting = service.waitEgressReady(20, 2_000)
    setTimeout(() => {
      state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.99" })
    }, 25)
    expect(await waiting).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.99" })
  })
})

describe("egress rotation", () => {
  test("rotates the device fingerprint only when a verified rotation changes the exit epoch", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    const { fingerprintPath } = await import("@opencode/util/larpcode-fingerprint")
    fs.rmSync(fingerprintPath(), { force: true })
    const tunnel = {
      dir: root,
      configPath: path.join(root, "wireproxy.conf"),
      pidFile: path.join(root, "wireproxy.pid"),
      logPath: path.join(root, "wireproxy.log"),
      httpPort: 41101,
      socksPort: 41102,
      healthPort: 41103,
      username: "u",
      password: "p",
      httpUrl: "http://u:p@127.0.0.1:41101",
      socksUrl: "socks5://u:p@127.0.0.1:41102",
      exitIp: "203.0.113.9",
    }
    let nextIp = "203.0.113.9"
    service._resetEgressServiceForTests({
      rotateWarp: (async () => ({
        status: "rotated",
        ip_before: "203.0.113.5",
        ip_after: nextIp,
        steps: [],
        tunnel: { ...tunnel, exitIp: nextIp },
      })) as never,
    })
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })

    const first = await service.rotateEgress(undefined, { manual: true })
    expect(first.status).toBe("rotated")
    const written = JSON.parse(fs.readFileSync(fingerprintPath(), "utf8")) as { nonce: string }
    expect(written.nonce).toHaveLength(64)

    // Same canonical exit keeps the fingerprint stable.
    const second = await service.rotateEgress(undefined, { manual: true })
    expect(second.status).toBe("rotated")
    expect((JSON.parse(fs.readFileSync(fingerprintPath(), "utf8")) as { nonce: string }).nonce).toBe(written.nonce)

    // Opt-out leaves the fingerprint untouched even on a new exit.
    nextIp = "203.0.113.10"
    process.env.LARPCODE_FINGERPRINT_ROTATION = "0"
    try {
      const third = await service.rotateEgress(undefined, { manual: true })
      expect(third.status).toBe("rotated")
      expect((JSON.parse(fs.readFileSync(fingerprintPath(), "utf8")) as { nonce: string }).nonce).toBe(written.nonce)
    } finally {
      delete process.env.LARPCODE_FINGERPRINT_ROTATION
      fs.rmSync(fingerprintPath(), { force: true })
    }
  })

  test("Direct has no tunnel to rotate and consumes no cap", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    const outcome = await service.rotateEgress()
    expect(outcome).toMatchObject({
      status: "failed",
      mode: "direct",
      step: "mode",
      error: "Direct mode has no tunnel to rotate.",
      ip_before: null,
      ip_after: null,
      steps: [],
    })
    expect(fs.existsSync(rotationsFile())).toBe(false)
  })

  test("prefers the live tunnel over a stale settings mode when rotating", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "tor", phase: "ready", exitIp: "198.51.100.8" })

    const outcome = await service.rotateEgress(undefined, { manual: true })
    expect(outcome).toMatchObject({
      status: "failed",
      mode: "tor",
      step: "not-running",
      ip_before: "198.51.100.8",
    })
  })

  test("auto-rotation enforces the shared persisted hourly cap before touching the tunnel", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_AUTO_ROTATE_MAX_PER_HOUR = "2"
    writeFullRotationCap(2)
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })

    const outcome = await service.rotateEgress()
    expect(outcome).toMatchObject({
      status: "failed",
      mode: "warp",
      step: "rate-limit",
      ip_before: "203.0.113.5",
      ip_after: null,
      steps: ["rate_limit used=2 limit=2"],
    })
    expect(outcome.error).toContain("Rotation limit reached (2/2 in the last hour). Try again in ")
    expect(outcome.error).toMatch(/Try again in (59|60) min\.$/)
    expect(outcome.retryAfterMs).toBeGreaterThan(0)
    expect(outcome.retryAfterMs).toBeLessThanOrEqual(3_600_000)
    expect(state.getEgressSnapshot().lastRotation).toMatchObject({
      status: "failed",
      ipBefore: "203.0.113.5",
      ipAfter: null,
    })
    expect(state.getEgressSnapshot().phase).toBe("ready")
  })

  test("auto Tor rotation without a running tunnel fails honestly and records the cap use", async () => {
    process.env.LARPCODE_EGRESS = "tor"
    state.setEgressSnapshot({ mode: "tor", phase: "ready", exitIp: "198.51.100.8" })
    const outcome = await service.rotateEgress()
    expect(outcome).toMatchObject({
      status: "failed",
      mode: "tor",
      step: "not-running",
      error: "Tor is not running. Enable Tor before rotating its circuit.",
      ip_before: "198.51.100.8",
      ip_after: null,
    })
    expect(outcome.steps[0]).toBe("cap used=1/30")
    expect(rotation.rotationTimestamps()).toHaveLength(1)
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "tor",
      phase: "failed",
      step: "not-running",
      lastRotation: { status: "failed", ipBefore: "198.51.100.8", ipAfter: null },
    })
  })

  test("manual rotation bypasses a full auto-rotate cap without consuming it", async () => {
    process.env.LARPCODE_EGRESS = "tor"
    process.env.LARPCODE_AUTO_ROTATE_MAX_PER_HOUR = "2"
    writeFullRotationCap(2)
    state.setEgressSnapshot({ mode: "tor", phase: "ready", exitIp: "198.51.100.8" })

    const outcome = await service.rotateEgress(undefined, { manual: true })
    expect(outcome).toMatchObject({
      status: "failed",
      mode: "tor",
      step: "not-running",
      error: "Tor is not running. Enable Tor before rotating its circuit.",
      ip_before: "198.51.100.8",
      ip_after: null,
      steps: [],
    })
    expect(rotation.rotationTimestamps()).toHaveLength(2)
  })

  test("WARP rotation honors a persisted registration backoff without consuming the hourly cap", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    const backoffFile = path.join(
      root,
      "opencode",
      "larpcode",
      "egress",
      service.egressOwner(),
      "warp",
      "registration-backoff.json",
    )
    fs.mkdirSync(path.dirname(backoffFile), { recursive: true })
    fs.writeFileSync(
      backoffFile,
      JSON.stringify({ at: Date.now(), until: Date.now() + 10 * 60_000, reason: "429" }),
      "utf8",
    )
    try {
      const outcome = await service.rotateEgress(undefined, { manual: true })
      expect(outcome).toMatchObject({
        status: "failed",
        mode: "warp",
        step: "register",
        ip_before: "203.0.113.5",
        ip_after: null,
      })
      expect(outcome.retryAfterMs).toBeGreaterThan(0)
      expect(outcome.error).toContain("wgcf register is cooling down")
      expect(fs.existsSync(rotationsFile())).toBe(false)
      expect(state.getEgressSnapshot()).toMatchObject({
        mode: "warp",
        phase: "ready",
        exitIp: "203.0.113.5",
        lastRotation: { status: "failed", ipBefore: "203.0.113.5", ipAfter: null },
      })
    } finally {
      fs.rmSync(path.join(root, "opencode", "larpcode", "egress", service.egressOwner()), {
        recursive: true,
        force: true,
      })
    }
  })

  test("automatic recovery bypasses WARP registration backoff once without fresh registration", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    const backoffFile = path.join(
      root,
      "opencode",
      "larpcode",
      "egress",
      service.egressOwner(),
      "warp",
      "registration-backoff.json",
    )
    fs.mkdirSync(path.dirname(backoffFile), { recursive: true })
    const now = Date.now()
    fs.writeFileSync(
      backoffFile,
      JSON.stringify({ at: now, until: now + 10 * 60_000, reason: "429" }),
      "utf8",
    )
    const calls: any[] = []
    service._resetEgressServiceForTests({
      rotateWarp: async (options: any) => {
        calls.push(options)
        return {
          status: "rotated",
          ip_before: "203.0.113.5",
          ip_after: "203.0.113.6",
          steps: ["rotate wgcf device key"],
          tunnel: {
            dir: root,
            configPath: path.join(root, "wireproxy.conf"),
            pidFile: path.join(root, "wireproxy.pid"),
            logPath: path.join(root, "wireproxy.log"),
            httpPort: 41001,
            socksPort: 41002,
            healthPort: 41003,
            username: "u",
            password: "p",
            httpUrl: "http://u:p@127.0.0.1:41001",
            socksUrl: "socks5://u:p@127.0.0.1:41002",
            exitIp: "203.0.113.6",
          },
        }
      },
    })
    try {
      const outcome = await service.rotateEgress(undefined, { recovery: true })
      expect(outcome.status).toBe("rotated")
      expect(outcome.steps.some((step) => step.includes("registration_cooldown bypass=recovery"))).toBe(true)
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ skipFreshRegistration: true })

      // The same cooldown window allows only one recovery bypass.
      const second = await service.rotateEgress(undefined, { recovery: true })
      expect(second).toMatchObject({
        status: "failed",
        mode: "warp",
        step: "register",
      })
      expect(second.retryAfterMs).toBeGreaterThan(0)
      expect(calls).toHaveLength(1)
    } finally {
      fs.rmSync(path.join(root, "opencode", "larpcode", "egress", service.egressOwner()), {
        recursive: true,
        force: true,
      })
    }
  })

  test("manual WARP rotation still honors registration backoff during recovery", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    const backoffFile = path.join(
      root,
      "opencode",
      "larpcode",
      "egress",
      service.egressOwner(),
      "warp",
      "registration-backoff.json",
    )
    fs.mkdirSync(path.dirname(backoffFile), { recursive: true })
    fs.writeFileSync(
      backoffFile,
      JSON.stringify({ at: Date.now(), until: Date.now() + 10 * 60_000, reason: "429" }),
      "utf8",
    )
    let calls = 0
    service._resetEgressServiceForTests({
      rotateWarp: async () => {
        calls += 1
        throw new Error("manual rotation must not bypass backoff")
      },
    })
    try {
      const outcome = await service.rotateEgress(undefined, { manual: true })
      expect(outcome).toMatchObject({ status: "failed", mode: "warp", step: "register" })
      expect(outcome.error).toContain("wgcf register is cooling down")
      expect(calls).toBe(0)
    } finally {
      fs.rmSync(path.join(root, "opencode", "larpcode", "egress", service.egressOwner()), {
        recursive: true,
        force: true,
      })
    }
  })

  test("recovery bypass is not consumed when the hourly cap blocks the attempt", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    const backoffFile = path.join(
      root,
      "opencode",
      "larpcode",
      "egress",
      service.egressOwner(),
      "warp",
      "registration-backoff.json",
    )
    fs.mkdirSync(path.dirname(backoffFile), { recursive: true })
    fs.writeFileSync(
      backoffFile,
      JSON.stringify({ at: Date.now(), until: Date.now() + 10 * 60_000, reason: "429" }),
      "utf8",
    )
    writeFullRotationCap(30)
    const calls: any[] = []
    service._resetEgressServiceForTests({
      rotateWarp: async (options: any) => {
        calls.push(options)
        return {
          status: "rotated",
          ip_before: "203.0.113.5",
          ip_after: "203.0.113.6",
          steps: [],
          tunnel: {
            dir: root,
            configPath: path.join(root, "wireproxy.conf"),
            pidFile: path.join(root, "wireproxy.pid"),
            logPath: path.join(root, "wireproxy.log"),
            httpPort: 41001,
            socksPort: 41002,
            healthPort: 41003,
            username: "u",
            password: "p",
            httpUrl: "http://u:p@127.0.0.1:41001",
            socksUrl: "socks5://u:p@127.0.0.1:41002",
            exitIp: "203.0.113.6",
          },
        }
      },
    })
    try {
      const capped = await service.rotateEgress(undefined, { recovery: true })
      expect(capped).toMatchObject({ status: "failed", mode: "warp", step: "rate-limit" })
      expect(calls).toHaveLength(0)

      rotation.resetRotationLimit()
      const retried = await service.rotateEgress(undefined, { recovery: true })
      expect(retried.status).toBe("rotated")
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ skipFreshRegistration: true })
    } finally {
      fs.rmSync(path.join(root, "opencode", "larpcode", "egress", service.egressOwner()), {
        recursive: true,
        force: true,
      })
    }
  })

  test("WARP rotation failure updates state and lastRotation without claiming success", async () => {
    const fakeWireproxy = path.join(root, "fake-wireproxy.exe")
    const fakeWgcf = path.join(root, "fake-wgcf.exe")
    fs.writeFileSync(fakeWireproxy, "not executable")
    fs.writeFileSync(fakeWgcf, "not executable")
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    process.env.LARPCODE_WIREPROXY_BIN = fakeWireproxy
    process.env.LARPCODE_WGCF_BIN = fakeWgcf
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })

    const outcome = await service.rotateEgress(undefined, { manual: true })
    expect(outcome.status).toBe("failed")
    expect(outcome.mode).toBe("warp")
    expect(outcome.ip_before).toBe("203.0.113.5")
    expect(outcome.ip_after).toBeNull()
    expect(outcome.step).toBe("register")
    expect(outcome.error).toContain("wgcf register failed")
    expect(outcome.steps.some((step) => step.startsWith("cap used="))).toBe(false)
    expect(fs.existsSync(rotationsFile())).toBe(false)
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "warp",
      phase: "failed",
      step: "register",
      retryable: true,
      lastRotation: { status: "failed", ipBefore: "203.0.113.5", ipAfter: null },
    })
  })

  test("WARP rotation throw settles as a failed rotation and never stays rotating or switches to Tor", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    let torSetupCalls = 0
    service._resetEgressServiceForTests({
      rotateWarp: async () => {
        throw new Error("warp rotate boom")
      },
      setupTor: async () => {
        torSetupCalls += 1
        throw new Error("must not start Tor")
      },
    })
    state.setEgressSnapshot({
      mode: "warp",
      phase: "ready",
      exitIp: "203.0.113.5",
      warp: { httpUrl: "http://u:p@127.0.0.1:41001", socksUrl: "socks5://u:p@127.0.0.1:41002" },
    })

    const outcome = await service.rotateEgress(undefined, { manual: true })
    expect(outcome).toMatchObject({
      status: "failed",
      mode: "warp",
      step: "rotate",
      error: "warp rotate boom",
      ip_before: "203.0.113.5",
      ip_after: null,
      steps: [],
    })
    expect(torSetupCalls).toBe(0)
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "warp",
      phase: "failed",
      step: "rotate",
      error: "warp rotate boom",
      retryable: true,
      lastRotation: { status: "failed", ipBefore: "203.0.113.5", ipAfter: null },
    })
    try {
      await service.waitEgressReady(10, 10)
      throw new Error("expected EgressNotReadyError")
    } catch (error) {
      expect(error).toBeInstanceOf(state.EgressNotReadyError)
      expect((error as InstanceType<typeof state.EgressNotReadyError>).step).toBe("rotate")
    }
  })

  test("Tor rotation throw settles as a failed rotation instead of staying rotating", async () => {
    process.env.LARPCODE_EGRESS = "tor"
    const tunnel = {
      dir: root,
      torrcPath: path.join(root, "torrc"),
      pidFile: path.join(root, "tor.pid"),
      logPath: path.join(root, "tor.log"),
      cookiePath: path.join(root, "control_auth_cookie"),
      socksPort: 42001,
      controlPort: 42002,
      httpPort: 42003,
      socksUrl: "socks5://127.0.0.1:42001",
      httpUrl: "http://127.0.0.1:42003",
      exitIp: "198.51.100.8",
    }
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopTor: async () => {},
      setupTor: async () => ({ ok: true, tunnel }),
      rotateTor: async () => {
        throw new Error("tor rotate boom")
      },
    })
    expect(await service.applyEgressMode("tor")).toMatchObject({
      ok: true,
      state: { mode: "tor", phase: "ready", exitIp: "198.51.100.8" },
    })

    const outcome = await service.rotateEgress(undefined, { manual: true })
    expect(outcome).toMatchObject({
      status: "failed",
      mode: "tor",
      step: "rotate",
      error: "tor rotate boom",
      ip_before: "198.51.100.8",
      ip_after: null,
      steps: [],
    })
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "tor",
      phase: "failed",
      step: "rotate",
      error: "tor rotate boom",
      retryable: true,
      lastRotation: { status: "failed", ipBefore: "198.51.100.8", ipAfter: null },
    })
  })

  test("an explicit rotation mode that disagrees with the live tunnel is refused without touching it", async () => {
    process.env.LARPCODE_EGRESS = "tor"
    let rotateCalls = 0
    service._resetEgressServiceForTests({
      rotateWarp: async () => {
        rotateCalls += 1
        throw new Error("must not rotate WARP")
      },
      rotateTor: async () => {
        rotateCalls += 1
        throw new Error("must not rotate Tor")
      },
    })
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })

    const outcome = await service.rotateEgress("tor")
    expect(outcome).toMatchObject({
      status: "failed",
      mode: "tor",
      step: "mode-mismatch",
      ip_before: "203.0.113.5",
      ip_after: null,
      steps: [],
    })
    expect(outcome.error).toContain("active egress mode is WARP")
    expect(rotateCalls).toBe(0)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    expect(rotation.rotationTimestamps()).toHaveLength(0)
  })

  test("explicit rotation after switching to Direct is refused without starting a tunnel", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    let rotateCalls = 0
    service._resetEgressServiceForTests({
      rotateWarp: async () => {
        rotateCalls += 1
        throw new Error("must not rotate WARP")
      },
    })
    state.setEgressSnapshot({ mode: "direct", phase: "off" })

    const outcome = await service.rotateEgress("warp")
    expect(outcome).toMatchObject({
      status: "failed",
      mode: "warp",
      step: "mode-mismatch",
      ip_before: null,
      ip_after: null,
      steps: [],
    })
    expect(outcome.error).toContain("active egress mode is Direct")
    expect(rotateCalls).toBe(0)
    expect(state.getEgressSnapshot()).toEqual({ mode: "direct", phase: "off" })
    expect(rotation.rotationTimestamps()).toHaveLength(0)
  })
})

describe("WARP protocol selection (MASQUE default)", () => {
  const masqueTunnel = {
    dir: root,
    configPath: path.join(root, "usque-config.json"),
    pidFile: path.join(root, "usque.pid"),
    logPath: path.join(root, "usque.log"),
    httpPort: 43001,
    username: "u",
    password: "p",
    httpUrl: "http://u:p@127.0.0.1:43001",
    exitIp: "2a09:bac5:50a:36e6::578:6",
  }

  test("defaults to MASQUE setup and appends the WireGuard switch hint to identity failures", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    let setupWarpCalls = 0
    let setupMasqueCalls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {},
      setupWarp: async () => {
        setupWarpCalls += 1
        throw new Error("must not use WireGuard")
      },
      setupMasque: async () => {
        setupMasqueCalls += 1
        return { ok: false as const, step: "burned", error: "WARP returned an already burned IPv6 /64 prefix." }
      },
    })

    const result = await service.applyEgressMode("warp")
    expect(setupWarpCalls).toBe(0)
    expect(setupMasqueCalls).toBe(1)
    expect(result).toMatchObject({
      ok: false,
      state: {
        mode: "warp",
        phase: "failed",
        step: "burned",
        error:
          "WARP returned an already burned IPv6 /64 prefix. Try switching the WARP protocol to WireGuard in Network settings.",
        retryable: true,
      },
    })
    expect(result.error).toContain("Try switching the WARP protocol to WireGuard in Network settings.")
  })

  test("does not append the protocol switch hint to unrelated startup failures", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {},
      setupMasque: async () => ({ ok: false as const, step: "start", error: "usque proxy exited" }),
    })

    const result = await service.applyEgressMode("warp")
    expect(result).toMatchObject({
      ok: false,
      state: { mode: "warp", phase: "failed", step: "start", error: "usque proxy exited" },
    })
  })

  test("MASQUE trace timeouts explain retry and diagnostics paths", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {},
      setupMasque: async () => ({ ok: false as const, step: "trace", error: "trace probe timed out" }),
    })

    const result = await service.applyEgressMode("warp")
    expect(result).toMatchObject({
      ok: false,
      state: { mode: "warp", phase: "failed", step: "trace" },
    })
    const message = (result.state as { error?: string }).error ?? ""
    expect(message).toContain("trace probe timed out")
    expect(message).toContain("Retry setup or Test connection")
    expect(message).toContain("switch the WARP protocol to WireGuard in Network settings")
    expect(message).toContain("switch to Direct")
    expect(message).toContain("copy the diagnostics report for debugging")
  })

  test("WireGuard trace timeouts give protocol-appropriate guidance", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {},
      setupWarp: async () => ({ ok: false as const, step: "trace", error: "trace probe timed out" }),
      setupMasque: async () => {
        throw new Error("must not use MASQUE")
      },
    })

    const result = await service.applyEgressMode("warp")
    expect(result).toMatchObject({
      ok: false,
      state: { mode: "warp", phase: "failed", step: "trace" },
    })
    const message = (result.state as { error?: string }).error ?? ""
    expect(message).toContain("Retry setup or Test connection")
    expect(message).toContain("switch to Tor or Direct in Network settings")
    expect(message).toContain("copy the diagnostics report for debugging")
    expect(message).not.toContain("switch the WARP protocol to WireGuard")
  })

  test("uses WireGuard setup when LARPCODE_WARP_PROTOCOL=wireguard", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    const wireTunnel = {
      ...masqueTunnel,
      configPath: path.join(root, "wireproxy.conf"),
      pidFile: path.join(root, "wireproxy.pid"),
      logPath: path.join(root, "wireproxy.log"),
      socksPort: 43002,
      socksUrl: "socks5://u:p@127.0.0.1:43002",
      exitIp: "203.0.113.10",
    }
    let setupMasqueCalls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {},
      setupWarp: async () => ({ ok: true as const, tunnel: wireTunnel }),
      setupMasque: async () => {
        setupMasqueCalls += 1
        throw new Error("must not use MASQUE")
      },
    })

    const result = await service.applyEgressMode("warp")
    expect(setupMasqueCalls).toBe(0)
    expect(result).toMatchObject({
      ok: true,
      state: { mode: "warp", phase: "ready", exitIp: "203.0.113.10" },
    })
  })

  test("rotation keeps using the live tunnel protocol even if settings change", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    let rotateMasqueCalls = 0
    let rotateWarpCalls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {},
      setupMasque: async () => ({ ok: true as const, tunnel: masqueTunnel }),
      rotateMasque: async () => {
        rotateMasqueCalls += 1
        const exitIp = "2a09:bac5:50b:36e6::578:7"
        return {
          status: "rotated" as const,
          ip_before: masqueTunnel.exitIp,
          ip_after: exitIp,
          steps: [],
          tunnel: { ...masqueTunnel, exitIp },
        }
      },
      rotateWarp: async () => {
        rotateWarpCalls += 1
        throw new Error("must not rotate WireGuard")
      },
    })

    expect(await service.applyEgressMode("warp")).toMatchObject({
      ok: true,
      state: { phase: "ready", exitIp: masqueTunnel.exitIp },
    })
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"

    const outcome = await service.rotateEgress(undefined, { manual: true })
    expect(rotateMasqueCalls).toBe(1)
    expect(rotateWarpCalls).toBe(0)
    expect(outcome).toMatchObject({
      status: "rotated",
      mode: "warp",
      ip_before: masqueTunnel.exitIp,
      ip_after: "2a09:bac5:50b:36e6::578:7",
    })
  })

  test("MASQUE rotation failures on identity limits include the protocol switch hint", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({
      mode: "warp",
      phase: "ready",
      exitIp: masqueTunnel.exitIp,
      warp: { httpUrl: masqueTunnel.httpUrl, exitIp: masqueTunnel.exitIp },
    })
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {},
      rotateMasque: async () => ({
        status: "failed" as const,
        step: "same-ip",
        error: "WARP returned the same egress IPv6 /64 prefix as before rotation.",
        ip_before: masqueTunnel.exitIp,
        steps: [],
      }),
    })

    const outcome = await service.rotateEgress(undefined, { manual: true })
    const expected =
      "WARP returned the same egress IPv6 /64 prefix as before rotation. Try switching the WARP protocol to WireGuard in Network settings."
    expect(outcome).toMatchObject({
      status: "failed",
      mode: "warp",
      step: "same-ip",
      ip_before: masqueTunnel.exitIp,
      ip_after: null,
    })
    expect(outcome.error).toBe(expected)
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "warp",
      phase: "failed",
      step: "same-ip",
      error: expected,
    })
  })

  test("MASQUE registration backoff names usque and suggests switching to WireGuard", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: masqueTunnel.exitIp })
    const backoffFile = path.join(
      root,
      "opencode",
      "larpcode",
      "egress",
      service.egressOwner(),
      "warp",
      "registration-backoff.json",
    )
    fs.mkdirSync(path.dirname(backoffFile), { recursive: true })
    fs.writeFileSync(
      backoffFile,
      JSON.stringify({ at: Date.now(), until: Date.now() + 10 * 60_000, reason: "429" }),
      "utf8",
    )
    try {
      const outcome = await service.rotateEgress(undefined, { manual: true })
      expect(outcome).toMatchObject({
        status: "failed",
        mode: "warp",
        step: "register",
        ip_before: masqueTunnel.exitIp,
        ip_after: null,
      })
      expect(outcome.error).toContain("usque register is cooling down")
      expect(outcome.error).toContain("switch the WARP protocol to WireGuard in Network settings")
      expect(outcome.retryAfterMs).toBeGreaterThan(0)
      expect(state.getEgressSnapshot()).toMatchObject({
        mode: "warp",
        phase: "ready",
        exitIp: masqueTunnel.exitIp,
      })
    } finally {
      fs.rmSync(path.join(root, "opencode", "larpcode", "egress", service.egressOwner()), {
        recursive: true,
        force: true,
      })
    }
  })
})

describe("hybrid WARP/Tor mode", () => {
  const warpTunnel = {
    dir: root,
    configPath: path.join(root, "usque-config.json"),
    pidFile: path.join(root, "usque.pid"),
    logPath: path.join(root, "usque.log"),
    httpPort: 43001,
    username: "u",
    password: "p",
    httpUrl: "http://u:p@127.0.0.1:43001",
    exitIp: "203.0.113.5",
  }
  const torTunnel = {
    dir: root,
    torrcPath: path.join(root, "torrc"),
    pidFile: path.join(root, "tor.pid"),
    logPath: path.join(root, "tor.log"),
    cookiePath: path.join(root, "control_auth_cookie"),
    socksPort: 42001,
    controlPort: 42002,
    httpPort: 42003,
    socksUrl: "socks5://127.0.0.1:42001",
    httpUrl: "http://127.0.0.1:42003",
    exitIp: "198.51.100.8",
  }

  test("starts degraded when WARP fails but Tor succeeds, and reports why WARP failed", async () => {
    process.env.LARPCODE_EGRESS = "hybrid"
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {},
      stopTor: async () => {},
      setupMasque: async () => ({
        ok: false as const,
        step: "register",
        error: "usque register failed (429)",
      }),
      setupTor: async () => ({ ok: true as const, tunnel: torTunnel }),
    })

    const result = await service.applyEgressMode("hybrid")
    expect(result.ok).toBe(true)
    expect(result.state).toMatchObject({
      mode: "hybrid",
      phase: "ready",
      exitIp: torTunnel.exitIp,
      tor: { host: "127.0.0.1", socksPort: 42001, httpPort: 42003, controlPort: 42002, ready: true },
    })
    expect((result.state as { warp?: unknown }).warp).toBeUndefined()
    expect(result.state.error).toContain("WARP: usque register failed (429)")
    expect(result.state.error).toContain("Try switching the WARP protocol to WireGuard")
    const descriptor = service.getClientDescriptor()
    expect(descriptor).toMatchObject({ mode: "hybrid", ready: true })
    expect(descriptor.warp).toBeUndefined()
    expect(descriptor.tor?.httpUrl).toBe(torTunnel.httpUrl)
  })

  test("testEgress degrades only the failed WARP tunnel and keeps Tor serving", async () => {
    process.env.LARPCODE_EGRESS = "hybrid"
    let warpStops = 0
    let torStops = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {
        warpStops += 1
      },
      stopTor: async () => {
        torStops += 1
      },
      setupMasque: async () => ({ ok: true as const, tunnel: warpTunnel }),
      setupTor: async () => ({ ok: true as const, tunnel: torTunnel }),
      waitForWarpTrace: async () => ({ ok: false as const, error: "trace probe timed out" }),
      probeTorExit: async () => ({ ok: true as const, ip: "198.51.100.9" }),
    })
    expect(await service.applyEgressMode("hybrid")).toMatchObject({ ok: true, state: { phase: "ready" } })
    warpStops = 0
    torStops = 0

    const result = await service.testEgress()
    expect(result.ok).toBe(false)
    expect(result.error).toBe("WARP: trace probe timed out")
    expect(result.state).toMatchObject({
      mode: "hybrid",
      phase: "ready",
      exitIp: "198.51.100.9",
      error: "WARP: trace probe timed out",
      tor: { host: "127.0.0.1", socksPort: 42001, httpPort: 42003, ready: true },
    })
    expect((result.state as { warp?: unknown }).warp).toBeUndefined()
    expect(warpStops).toBe(1)
    expect(torStops).toBe(0)
    const descriptor = service.getClientDescriptor()
    expect(descriptor).toMatchObject({ mode: "hybrid", ready: true })
    expect(descriptor.warp).toBeUndefined()
    expect(descriptor.tor?.httpUrl).toBe(torTunnel.httpUrl)
  })

  test("rotation records a partial failure while keeping the surviving tunnel", async () => {
    process.env.LARPCODE_EGRESS = "hybrid"
    const torAfter = "198.51.100.9"
    let torRotations = 0
    let torIpBefore: string | null | undefined
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {},
      stopTor: async () => {},
      setupMasque: async () => ({ ok: true as const, tunnel: warpTunnel }),
      setupTor: async () => ({ ok: true as const, tunnel: torTunnel }),
      rotateMasque: async () => ({
        status: "failed" as const,
        step: "same-ip",
        error: "WARP returned the same egress address as before rotation.",
        ip_before: warpTunnel.exitIp,
        steps: [],
      }),
      rotateTor: async (options: any) => {
        torRotations += 1
        torIpBefore = options?.ipBefore
        return {
          status: "rotated" as const,
          ip_before: options?.ipBefore ?? torTunnel.exitIp,
          ip_after: torAfter,
          steps: ["new identity"],
        }
      },
      probeTorExit: async () => ({ ok: true as const, ip: "198.51.100.10" }),
      waitForWarpTrace: async () => ({ ok: false as const, error: "trace down" }),
    })
    expect(await service.applyEgressMode("hybrid")).toMatchObject({ ok: true, state: { phase: "ready" } })

    const outcome = await service.rotateEgress(undefined, { manual: true })
    expect(torRotations).toBe(1)
    // Tor is checked against its own previous exit, not the global WARP exit.
    expect(torIpBefore).toBe(torTunnel.exitIp)
    expect(outcome).toMatchObject({
      status: "rotated",
      mode: "hybrid",
      ip_before: warpTunnel.exitIp,
      ip_after: torAfter,
      servingTunnel: "tor",
      step: "same-ip",
    })
    expect(outcome.error).toContain("WARP: WARP returned the same egress address as before rotation.")
    expect(outcome.error).toContain("Try switching the WARP protocol to WireGuard")
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "hybrid",
      phase: "ready",
      exitIp: torAfter,
      error: outcome.error,
      tor: { exitIp: torAfter },
    })
    expect(state.getEgressSnapshot().warp).toBeUndefined()
    expect(state.getEgressSnapshot().lastRotation).toMatchObject({
      status: "rotated",
      ipBefore: warpTunnel.exitIp,
      ipAfter: torAfter,
    })
  })

  test("hybrid attributes request exit and usage to the tunnel that actually served the request", async () => {
    process.env.LARPCODE_EGRESS = "hybrid"
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {},
      stopTor: async () => {},
      setupMasque: async () => ({ ok: true as const, tunnel: warpTunnel }),
      setupTor: async () => ({ ok: true as const, tunnel: torTunnel }),
    })
    expect(await service.applyEgressMode("hybrid")).toMatchObject({ ok: true, state: { phase: "ready" } })

    const served = state.markEgressRequest("tor", "opencode.ai", "selected", { status: 429, outcome: "limit" })
    expect(served).toMatchObject({
      mode: "hybrid",
      exitIp: torTunnel.exitIp,
      lastRequest: { host: "opencode.ai", route: "tor", status: 429 },
    })
    expect(served.requestLog?.[0]).toMatchObject({ route: "tor", ip: torTunnel.exitIp })
    expect(served.ipUsage?.find((entry) => entry.ip === torTunnel.exitIp)?.limits).toBe(1)
    expect(served.ipUsage?.some((entry) => entry.ip === warpTunnel.exitIp)).toBe(false)
    // A 429 through Tor blocks only Tor for opencode.ai, so the router fails over to WARP.
    expect(router.decideRoute("hybrid", "https://opencode.ai/v1/messages", served)).toMatchObject({
      route: "warp",
      host: "opencode.ai",
    })
  })

  test("hybrid rotation fails over to the unblocked tunnel and reports it as serving", async () => {
    process.env.LARPCODE_EGRESS = "hybrid"
    const torAfter = "198.51.100.9"
    let warpRotations = 0
    let torRotations = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {},
      stopTor: async () => {},
      setupMasque: async () => ({ ok: true as const, tunnel: warpTunnel }),
      setupTor: async () => ({ ok: true as const, tunnel: torTunnel }),
      rotateWarp: async () => {
        warpRotations += 1
        throw new Error("must not rotate a blocked WARP tunnel")
      },
      rotateMasque: async () => {
        warpRotations += 1
        throw new Error("must not rotate a blocked WARP tunnel")
      },
      rotateTor: async () => {
        torRotations += 1
        return {
          status: "rotated" as const,
          ip_before: torTunnel.exitIp,
          ip_after: torAfter,
          steps: ["new identity"],
        }
      },
    })
    expect(await service.applyEgressMode("hybrid")).toMatchObject({ ok: true, state: { phase: "ready" } })
    // The free-limit refusal came through WARP and blocked it for opencode.ai.
    state.markEgressRequest("warp", "opencode.ai", "selected", { status: 429 })

    const outcome = await service.rotateEgress(undefined, { manual: true })
    expect(warpRotations).toBe(0)
    expect(torRotations).toBe(1)
    expect(outcome).toMatchObject({
      status: "rotated",
      mode: "hybrid",
      ip_before: warpTunnel.exitIp,
      ip_after: torAfter,
      servingTunnel: "tor",
    })
    expect(outcome.steps).toContain("hybrid skip=warp reason=blocked")
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "hybrid",
      phase: "ready",
      exitIp: torAfter,
      tor: { exitIp: torAfter },
    })
  })
})

describe("hybrid auto mode with Psiphon and Lantern", () => {
  const warpTunnel = {
    dir: root,
    configPath: path.join(root, "usque-config.json"),
    pidFile: path.join(root, "usque.pid"),
    logPath: path.join(root, "usque.log"),
    httpPort: 43001,
    username: "u",
    password: "p",
    httpUrl: "http://u:p@127.0.0.1:43001",
    exitIp: "203.0.113.5",
  }
  const torTunnel = {
    dir: root,
    torrcPath: path.join(root, "torrc"),
    pidFile: path.join(root, "tor.pid"),
    logPath: path.join(root, "tor.log"),
    cookiePath: path.join(root, "control_auth_cookie"),
    socksPort: 42001,
    controlPort: 42002,
    httpPort: 42003,
    socksUrl: "socks5://127.0.0.1:42001",
    httpUrl: "http://127.0.0.1:42003",
    exitIp: "198.51.100.8",
  }
  const psiphonTunnel = {
    dir: path.join(root, "psiphon"),
    configPath: path.join(root, "psiphon", "psiphon.config.json"),
    pidFile: path.join(root, "psiphon", "psiphon.pid"),
    logPath: path.join(root, "psiphon", "psiphon.log"),
    httpPort: 44001,
    httpUrl: "http://127.0.0.1:44001",
    exitIp: "192.0.2.10",
    region: "US",
  }
  const lanternTunnel = {
    dir: path.join(root, "lantern"),
    configPath: path.join(root, "lantern"),
    pidFile: path.join(root, "lantern", "lantern.pid"),
    logPath: path.join(root, "lantern", "lantern.log"),
    httpPort: 44003,
    socksPort: 44002,
    httpUrl: "http://127.0.0.1:44003",
    socksUrl: "socks5://127.0.0.1:44002",
    exitIp: "192.0.2.20",
    server: "us-1",
  }

  const allReady = (extra: Parameters<typeof service._resetEgressServiceForTests>[0] = {}) =>
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {},
      stopTor: async () => {},
      stopPsiphon: async () => {},
      stopLantern: async () => {},
      setupMasque: async () => ({ ok: true as const, tunnel: warpTunnel }),
      setupTor: async () => ({ ok: true as const, tunnel: torTunnel }),
      setupPsiphon: async () => ({ ok: true as const, tunnel: psiphonTunnel }),
      setupLantern: async () => ({ ok: true as const, tunnel: lanternTunnel }),
      ...extra,
    })

  test("starts all four tunnels and exposes them in state and the client descriptor", async () => {
    process.env.LARPCODE_EGRESS = "hybrid"
    allReady()
    const result = await service.applyEgressMode("hybrid")
    expect(result.ok).toBe(true)
    expect(result.state).toMatchObject({
      mode: "hybrid",
      phase: "ready",
      exitIp: warpTunnel.exitIp,
      warp: { ready: true },
      tor: { ready: true },
      psiphon: { host: "127.0.0.1", port: 44001, ready: true },
      lantern: { host: "127.0.0.1", port: 44003, socksPort: 44002, ready: true },
    })
    expect((result.state as { error?: string }).error).toBeUndefined()
    const descriptor = service.getClientDescriptor()
    expect(descriptor).toMatchObject({
      mode: "hybrid",
      ready: true,
      psiphon: { httpUrl: psiphonTunnel.httpUrl },
      lantern: { httpUrl: lanternTunnel.httpUrl, socksUrl: lanternTunnel.socksUrl },
    })

    const snapshot = state.getEgressSnapshot()
    expect(router.decideRoute("hybrid", "https://opencode.ai/v1/messages", snapshot)).toMatchObject({
      route: "warp",
    })
    state.blockHybridTunnel("warp", "opencode.ai", 60_000)
    expect(router.decideRoute("hybrid", "https://opencode.ai/v1/messages", state.getEgressSnapshot())).toMatchObject({
      route: "psiphon",
    })
  })

  test("silently skips unavailable optional tunnels and reports real optional failures", async () => {
    process.env.LARPCODE_EGRESS = "hybrid"
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {},
      stopTor: async () => {},
      setupMasque: async () => ({ ok: true as const, tunnel: warpTunnel }),
      setupTor: async () => ({ ok: true as const, tunnel: torTunnel }),
    })
    const skipped = await service.applyEgressMode("hybrid")
    expect(skipped.ok).toBe(true)
    expect(skipped.state).toMatchObject({ mode: "hybrid", phase: "ready", exitIp: warpTunnel.exitIp })
    expect((skipped.state as { error?: string }).error).toBeUndefined()
    expect((skipped.state as { psiphon?: unknown }).psiphon).toBeUndefined()
    expect((skipped.state as { lantern?: unknown }).lantern).toBeUndefined()

    state.resetEgressSnapshot()
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {},
      stopTor: async () => {},
      setupMasque: async () => ({ ok: true as const, tunnel: warpTunnel }),
      setupTor: async () => ({ ok: true as const, tunnel: torTunnel }),
      setupPsiphon: async () => ({
        ok: false as const,
        step: "connect",
        error: "Psiphon did not connect in 60 s.",
      }),
      setupLantern: async () => ({ ok: true as const, tunnel: lanternTunnel }),
    })
    const partial = await service.applyEgressMode("hybrid")
    expect(partial.ok).toBe(true)
    expect(partial.state).toMatchObject({
      mode: "hybrid",
      phase: "ready",
      exitIp: warpTunnel.exitIp,
      lantern: { host: "127.0.0.1", port: 44003, ready: true },
    })
    expect((partial.state as { error?: string }).error).toContain("Psiphon: Psiphon did not connect in 60 s.")
    expect((partial.state as { error?: string }).error).not.toContain("Lantern")
    expect((partial.state as { psiphon?: unknown }).psiphon).toBeUndefined()
  })

  test("testEgress probes every Hybrid tunnel and degrades only the failed optional one", async () => {
    process.env.LARPCODE_EGRESS = "hybrid"
    let lanternStops = 0
    let psiphonStops = 0
    allReady({
      stopLantern: async () => {
        lanternStops += 1
      },
      stopPsiphon: async () => {
        psiphonStops += 1
      },
      waitForWarpTrace: async () => ({ ok: true as const, ip: "203.0.113.5", warpOn: true }),
      checkWarpRoute: async () => ({ ok: true as const }),
      probeTorExit: async () => ({ ok: true as const, ip: torTunnel.exitIp }),
      probePsiphonExit: async () => ({ ok: true as const, ip: "192.0.2.11" }),
      probeLanternExit: async () => ({ ok: false as const, error: "Lantern exit probe failed" }),
    })
    expect(await service.applyEgressMode("hybrid")).toMatchObject({ ok: true, state: { phase: "ready" } })
    lanternStops = 0
    psiphonStops = 0

    const result = await service.testEgress()
    expect(result.ok).toBe(false)
    expect(result.error).toBe("Lantern: Lantern exit probe failed")
    expect(result.state).toMatchObject({
      mode: "hybrid",
      phase: "ready",
      exitIp: "203.0.113.5",
      psiphon: { host: "127.0.0.1", port: 44001, ready: true },
      warp: { ready: true },
      tor: { ready: true },
    })
    expect((result.state as { psiphon?: { exitIp?: string } }).psiphon?.exitIp ?? state.getEgressSnapshot().psiphon?.exitIp).toBe(
      "192.0.2.11",
    )
    expect((result.state as { lantern?: unknown }).lantern).toBeUndefined()
    expect(lanternStops).toBe(1)
    expect(psiphonStops).toBe(0)
  })

  test("rotation rotates unblocked optional tunnels and skips blocked ones", async () => {
    process.env.LARPCODE_EGRESS = "hybrid"
    let warpRotations = 0
    let torRotations = 0
    let psiphonRotations = 0
    let lanternRotations = 0
    const psiphonAfter = { ...psiphonTunnel, exitIp: "192.0.2.11", region: "DE" }
    const lanternAfter = { ...lanternTunnel, exitIp: "192.0.2.21", server: "de-1" }
    allReady({
      rotateWarp: async () => {
        warpRotations += 1
        throw new Error("must not rotate blocked WARP")
      },
      rotateMasque: async () => {
        warpRotations += 1
        throw new Error("must not rotate blocked WARP")
      },
      rotateTor: async () => {
        torRotations += 1
        throw new Error("must not rotate blocked Tor")
      },
      rotatePsiphon: async () => {
        psiphonRotations += 1
        return {
          status: "rotated" as const,
          ip_before: psiphonTunnel.exitIp,
          ip_after: psiphonAfter.exitIp,
          steps: ["new region"],
          tunnel: psiphonAfter,
        }
      },
      rotateLantern: async () => {
        lanternRotations += 1
        return {
          status: "rotated" as const,
          ip_before: lanternTunnel.exitIp,
          ip_after: lanternAfter.exitIp,
          steps: ["new server"],
          tunnel: lanternAfter,
        }
      },
    })
    expect(await service.applyEgressMode("hybrid")).toMatchObject({ ok: true, state: { phase: "ready" } })
    state.markEgressRequest("warp", "opencode.ai", "selected", { status: 429 })
    state.markEgressRequest("tor", "opencode.ai", "selected", { status: 429 })

    const outcome = await service.rotateEgress(undefined, { manual: true })
    expect(warpRotations).toBe(0)
    expect(torRotations).toBe(0)
    expect(psiphonRotations).toBe(1)
    expect(lanternRotations).toBe(1)
    expect(outcome).toMatchObject({
      status: "rotated",
      mode: "hybrid",
      ip_after: psiphonAfter.exitIp,
      servingTunnel: "psiphon",
    })
    expect(outcome.steps).toContain("hybrid skip=warp reason=blocked")
    expect(outcome.steps).toContain("hybrid skip=tor reason=blocked")
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "hybrid",
      phase: "ready",
      exitIp: psiphonAfter.exitIp,
      psiphon: { exitIp: psiphonAfter.exitIp },
      lantern: { exitIp: lanternAfter.exitIp },
    })
  })

  test("a failed Psiphon rotation is reported honestly while Lantern survives", async () => {
    process.env.LARPCODE_EGRESS = "hybrid"
    const lanternAfter = { ...lanternTunnel, exitIp: "192.0.2.21" }
    allReady({
      rotateMasque: async () => ({
        status: "rotated" as const,
        ip_before: warpTunnel.exitIp,
        ip_after: "203.0.113.6",
        steps: [],
        tunnel: { ...warpTunnel, exitIp: "203.0.113.6" },
      }),
      rotateTor: async () => ({
        status: "rotated" as const,
        ip_before: torTunnel.exitIp,
        ip_after: "198.51.100.9",
        steps: [],
      }),
      rotatePsiphon: async () => ({
        status: "failed" as const,
        step: "connect",
        error: "Psiphon did not connect in 60 s.",
        ip_before: psiphonTunnel.exitIp,
        steps: [],
      }),
      rotateLantern: async () => ({
        status: "rotated" as const,
        ip_before: lanternTunnel.exitIp,
        ip_after: lanternAfter.exitIp,
        steps: [],
        tunnel: lanternAfter,
      }),
    })
    expect(await service.applyEgressMode("hybrid")).toMatchObject({ ok: true, state: { phase: "ready" } })

    const outcome = await service.rotateEgress(undefined, { manual: true })
    // The surviving serving tunnel (WARP) rotated fresh, so the round is
    // adopted by auto-reset; the Psiphon failure is still reported honestly.
    expect(outcome).toMatchObject({
      status: "rotated",
      mode: "hybrid",
      servingTunnel: "warp",
      ip_after: "203.0.113.6",
      step: "connect",
    })
    expect(outcome.error).toContain("Psiphon: Psiphon did not connect in 60 s.")
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "hybrid",
      phase: "ready",
      error: "Psiphon: Psiphon did not connect in 60 s.",
      exitIp: "203.0.113.6",
      lantern: { exitIp: lanternAfter.exitIp },
    })
    expect(state.getEgressSnapshot().psiphon).toBeUndefined()
  })

  test("stopEgress stops Psiphon and Lantern along with the other tunnels", async () => {
    process.env.LARPCODE_EGRESS = "hybrid"
    const stopped: string[] = []
    allReady({
      stopWarp: async () => {
        stopped.push("warp")
      },
      stopMasque: async () => {
        stopped.push("masque")
      },
      stopTor: async () => {
        stopped.push("tor")
      },
      stopPsiphon: async () => {
        stopped.push("psiphon")
      },
      stopLantern: async () => {
        stopped.push("lantern")
      },
    })
    expect(await service.applyEgressMode("hybrid")).toMatchObject({ ok: true, state: { phase: "ready" } })
    const result = await service.stopEgress()
    expect(result.ok).toBe(true)
    expect(stopped).toContain("psiphon")
    expect(stopped).toContain("lantern")
    expect(stopped).toContain("tor")
  })
})

describe("egress watchdog", () => {
  const warpSnapshot = {
    mode: "warp" as const,
    phase: "ready" as const,
    exitIp: "203.0.113.5",
    warp: { httpUrl: "http://u:p@127.0.0.1:41001", socksUrl: "socks5://u:p@127.0.0.1:41002" },
  }

  test("tolerates transient WARP trace failures, resets on success, and fails closed after consecutive failures", async () => {
    expect(service.WATCHDOG_FAILURE_THRESHOLD).toBe(3)
    state.setEgressSnapshot(warpSnapshot)
    let healthy = false
    state.setRawFetch((async (_url: string, init?: RequestInit) => {
      if ((init as (RequestInit & { proxy?: boolean }) | undefined)?.proxy === false)
        return new Response("ip=198.51.100.7\nwarp=off\n", { status: 200 })
      if (healthy) return new Response("ip=203.0.113.5\nwarp=on\n", { status: 200 })
      return new Response("error", { status: 502 })
    }) as unknown as typeof fetch)

    await service.watchdogTick()
    service._ageWatchdogTunnelForTests()
    await service.watchdogTick()
    expect(state.getEgressSnapshot().phase).toBe("ready")

    healthy = true
    await service.watchdogTick()
    healthy = false
    await service.watchdogTick()
    await service.watchdogTick()
    expect(state.getEgressSnapshot().phase).toBe("ready")

    await service.watchdogTick()
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "warp",
      phase: "failed",
      step: "watchdog",
      error: "WARP health check failed: trace returned HTTP 502",
      retryable: true,
    })
  })

  test("a healthy WARP probe refreshes a changed exit IP without flipping to active", async () => {
    state.setEgressSnapshot(warpSnapshot)
    state.setRawFetch((async (_url: string, init?: RequestInit) =>
      (init as (RequestInit & { proxy?: boolean }) | undefined)?.proxy === false
        ? new Response("ip=198.51.100.7\nwarp=off\n", { status: 200 })
        : new Response("ip=203.0.113.77\nwarp=on\n", { status: 200 })) as unknown as typeof fetch)
    await service.watchdogTick()
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "warp",
      phase: "ready",
      exitIp: "203.0.113.77",
      warp: { exitIp: "203.0.113.77" },
    })
    expect(state.getEgressSnapshot().verifiedAt).toBeNumber()
  })

  test("fails closed with an actionable route error when another WARP client owns the system route", async () => {
    state.setEgressSnapshot(warpSnapshot)
    let stopCalls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        stopCalls += 1
      },
      stopMasque: async () => {},
    })
    state.setRawFetch((async () => new Response("ip=203.0.113.77\nwarp=on\n", { status: 200 })) as unknown as typeof fetch)
    await service.watchdogTick()
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "warp",
      phase: "failed",
      step: "route",
      retryable: true,
    })
    expect(state.getEgressSnapshot().error).toContain("Cloudflare One / WARP")
    expect(stopCalls).toBe(1)
  })

  test("fails closed when the direct probe is unavailable and does not claim a verified route", async () => {
    state.setEgressSnapshot({
      ...warpSnapshot,
      verifiedAt: Date.now(),
      warp: { ...warpSnapshot.warp, exitIp: "203.0.113.5" },
    })
    let stopCalls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        stopCalls += 1
      },
      stopMasque: async () => {},
    })
    state.setRawFetch((async (_url: string, init?: RequestInit) => {
      if ((init as (RequestInit & { proxy?: boolean }) | undefined)?.proxy === false) {
        throw new Error("direct probe blocked")
      }
      return new Response("ip=203.0.113.5\nwarp=on\n", { status: 200 })
    }) as unknown as typeof fetch)
    await service.watchdogTick()
    const snapshot = state.getEgressSnapshot()
    expect(snapshot).toMatchObject({
      mode: "warp",
      phase: "failed",
      step: "route",
      retryable: true,
    })
    expect(snapshot.exitIp).toBeUndefined()
    expect(snapshot.verifiedAt).toBeUndefined()
    expect(snapshot.warp).toBeUndefined()
    expect(snapshot.error).toContain("Could not verify the normal system route")
    expect(snapshot.error).toContain("Cloudflare One / WARP")
    expect(state.readDiagTail(200).lines.join("\n")).toContain("[route] direct-unverified")
    expect(service.getClientDescriptor().ready).toBe(false)
    const readiness = service.readinessEgress()
    expect(readiness.ready).toBe(false)
    expect(readiness.items.find((item) => item.id === "verified")?.ok).toBe(false)
    expect(stopCalls).toBe(1)
  })
})

describe("WARP recovery timer", () => {
  const warpSnapshot = {
    mode: "warp" as const,
    phase: "ready" as const,
    exitIp: "203.0.113.5",
    warp: { httpUrl: "http://u:p@127.0.0.1:41001", socksUrl: "socks5://u:p@127.0.0.1:41002" },
  }
  const recoveredTunnel = {
    dir: root,
    configPath: path.join(root, "wireproxy.conf"),
    pidFile: path.join(root, "wireproxy.pid"),
    logPath: path.join(root, "wireproxy.log"),
    httpPort: 41001,
    socksPort: 41002,
    healthPort: 41003,
    username: "u",
    password: "p",
    httpUrl: "http://u:p@127.0.0.1:41001",
    socksUrl: "socks5://u:p@127.0.0.1:41002",
    exitIp: "203.0.113.9",
  }
  const waitMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  test("recovers WARP after a failed trace and stops once the tunnel is healthy again", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    let setupCalls = 0
    let setupOptions: any
    service._resetEgressServiceForTests({
      recoveryBaseMs: 5,
      recoveryMaxMs: 20,
      stopWarp: async () => {},
      stopMasque: async () => {},
      waitForWarpTrace: async () => ({ ok: false, error: "trace down" }),
      setupWarp: async (options: any) => {
        setupCalls += 1
        setupOptions = options
        return { ok: true, tunnel: { ...recoveredTunnel } }
      },
    })
    state.setEgressSnapshot(warpSnapshot)

    const tested = await service.testEgress()
    expect(tested.ok).toBe(false)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "failed", step: "test" })

    await waitForTest(() => setupCalls === 1 && state.getEgressSnapshot().phase === "ready")
    // Recovery spends more of the endpoint pool before another fresh registration.
    expect(setupOptions?.maxEndpointAttempts).toBe(5)
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "warp",
      phase: "ready",
      exitIp: "203.0.113.9",
      step: undefined,
      error: undefined,
    })
    await waitMs(60)
    expect(setupCalls).toBe(1)
  })

  test("bounds recovery attempts with exponential backoff after repeated failures", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    const callTimes: number[] = []
    service._resetEgressServiceForTests({
      recoveryBaseMs: 20,
      recoveryMaxMs: 80,
      stopWarp: async () => {},
      stopMasque: async () => {},
      waitForWarpTrace: async () => ({ ok: false, error: "trace down" }),
      setupWarp: async () => {
        callTimes.push(Date.now())
        return { ok: false, step: "connect", error: "still down" }
      },
    })
    state.setEgressSnapshot(warpSnapshot)

    const tested = await service.testEgress()
    expect(tested.ok).toBe(false)
    await waitForTest(() => callTimes.length === service.WARP_RECOVERY_MAX_ATTEMPTS, 4_000)
    await waitMs(160)

    expect(service.WARP_RECOVERY_MAX_ATTEMPTS).toBe(10)
    expect(callTimes).toHaveLength(10)
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "warp",
      phase: "failed",
      step: "connect",
      error: "still down",
    })
    const firstGap = callTimes[1]! - callTimes[0]!
    const lastGap = callTimes[9]! - callTimes[8]!
    expect(firstGap).toBeGreaterThanOrEqual(25)
    expect(lastGap).toBeGreaterThanOrEqual(55)
    expect(lastGap).toBeGreaterThanOrEqual(firstGap)
  })

  test("switching to Direct cancels a pending WARP recovery", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    let setupCalls = 0
    service._resetEgressServiceForTests({
      recoveryBaseMs: 80,
      recoveryMaxMs: 80,
      stopWarp: async () => {},
      stopMasque: async () => {},
      stopTor: async () => {},
      waitForWarpTrace: async () => ({ ok: false, error: "trace down" }),
      setupWarp: async () => {
        setupCalls += 1
        return { ok: true, tunnel: { ...recoveredTunnel } }
      },
    })
    state.setEgressSnapshot(warpSnapshot)

    await service.testEgress()
    await service.applyEgressMode("direct")
    await waitMs(160)

    expect(setupCalls).toBe(0)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "direct", phase: "off" })
  })

  test("a stopped tunnel and service shutdown cancel pending WARP recovery", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    let setupCalls = 0
    const configure = () => {
      service._resetEgressServiceForTests({
        recoveryBaseMs: 80,
        recoveryMaxMs: 80,
        stopWarp: async () => {},
        stopMasque: async () => {},
        stopTor: async () => {},
        waitForWarpTrace: async () => ({ ok: false, error: "trace down" }),
        setupWarp: async () => {
          setupCalls += 1
          return { ok: true, tunnel: { ...recoveredTunnel } }
        },
      })
    }

    configure()
    state.setEgressSnapshot(warpSnapshot)
    await service.testEgress()
    await service.stopEgress()
    await waitMs(160)
    expect(setupCalls).toBe(0)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "failed", step: "Stopped" })

    configure()
    state.setEgressSnapshot(warpSnapshot)
    await service.testEgress()
    await service.shutdownEgressService()
    await waitMs(160)
    expect(setupCalls).toBe(0)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "direct", phase: "off" })
  })
})

describe("egress rotation not-running guard", () => {
  const warpEndpoint = { httpUrl: "http://u:p@127.0.0.1:41001", socksUrl: "socks5://u:p@127.0.0.1:41002" }

  test("refuses to rotate a stopped WARP snapshot without touching cap, history, or state", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    let rotateCalls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {},
      stopTor: async () => {},
      rotateWarp: async () => {
        rotateCalls += 1
        throw new Error("must not rotate a stopped WARP tunnel")
      },
    })
    state.setEgressSnapshot({
      mode: "warp",
      phase: "failed",
      step: "Stopped",
      error: "WARP is stopped. Open Network settings to start it or switch to Direct.",
      retryable: true,
      exitIp: "203.0.113.5",
      warp: warpEndpoint,
      lastRotation: { status: "rotated", ipBefore: "203.0.113.4", ipAfter: "203.0.113.5", at: 123 },
    })
    const before = state.getEgressSnapshot()

    for (const options of [{}, { manual: true }]) {
      const outcome = await service.rotateEgress(undefined, options)
      expect(outcome).toMatchObject({
        status: "failed",
        mode: "warp",
        step: "not-running",
        error: "WARP is not running. Start WARP before rotating its identity.",
        ip_before: "203.0.113.5",
        ip_after: null,
        steps: [],
      })
      expect(state.getEgressSnapshot()).toEqual(before)
      expect(rotation.rotationTimestamps()).toHaveLength(0)
      expect(fs.existsSync(rotationsFile())).toBe(false)
    }
    expect(rotateCalls).toBe(0)
  })

  test("refuses settings-selected WARP while the snapshot is Direct and leaves Direct untouched", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    let rotateCalls = 0
    service._resetEgressServiceForTests({
      rotateWarp: async () => {
        rotateCalls += 1
        throw new Error("must not rotate when Direct is active")
      },
    })
    state.setEgressSnapshot({ mode: "direct", phase: "off" })

    const outcome = await service.rotateEgress()
    expect(outcome).toMatchObject({
      status: "failed",
      mode: "warp",
      step: "not-running",
      error: "WARP is not running. Start WARP before rotating its identity.",
      ip_before: null,
      ip_after: null,
      steps: [],
    })
    expect(rotateCalls).toBe(0)
    expect(state.getEgressSnapshot()).toEqual({ mode: "direct", phase: "off" })
    expect(rotation.rotationTimestamps()).toHaveLength(0)
    expect(fs.existsSync(rotationsFile())).toBe(false)
  })
})

describe("cancelled tunnel startup cleanup", () => {
  test("cancelled MASQUE startup stops partial children when setup later reports failure", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    let releaseSetup!: (result: { ok: false; step: string; error: string }) => void
    const gate = new Promise<{ ok: false; step: string; error: string }>((resolve) => {
      releaseSetup = resolve
    })
    let startedSetup!: () => void
    const setupStarted = new Promise<void>((resolve) => {
      startedSetup = resolve
    })
    const stops = { warp: 0, masque: 0, tor: 0 }
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        stops.warp += 1
      },
      stopMasque: async () => {
        stops.masque += 1
      },
      stopTor: async () => {
        stops.tor += 1
      },
      setupMasque: (async () => {
        startedSetup()
        return await gate
      }) as never,
      setupWarp: async () => {
        throw new Error("must use MASQUE")
      },
    })
    state.setEgressSnapshot({ mode: "direct", phase: "off" })

    try {
      const pending = service.applyEgressMode("warp")
      await setupStarted
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "starting" })
      expect(stops.masque).toBe(1)

      const direct = await service.applyEgressMode("direct")
      expect(direct).toEqual({ ok: true, state: { mode: "direct", phase: "off" } })
      expect(stops.masque).toBe(2)
      const cancelled = await pending
      expect(cancelled.ok).toBe(false)
      expect(cancelled.error).toContain("cancelled")

      releaseSetup({ ok: false, step: "setup", error: "partial masque sidecar failure" })
      await waitForTest(() => stops.masque >= 3)
      expect(stops).toEqual({ warp: 2, masque: 3, tor: 2 })
      expect(state.getEgressSnapshot()).toEqual({ mode: "direct", phase: "off" })
    } finally {
      releaseSetup({ ok: false, step: "setup", error: "released" })
    }
  })

  test("cancelled WireGuard startup stops partial children when setup later throws", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    let rejectSetup!: (error: Error) => void
    const gate = new Promise<never>((_, reject) => {
      rejectSetup = reject
    })
    let startedSetup!: () => void
    const setupStarted = new Promise<void>((resolve) => {
      startedSetup = resolve
    })
    const stops = { warp: 0, masque: 0, tor: 0 }
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        stops.warp += 1
      },
      stopMasque: async () => {
        stops.masque += 1
      },
      stopTor: async () => {
        stops.tor += 1
      },
      setupWarp: (async () => {
        startedSetup()
        return await gate
      }) as never,
      setupMasque: async () => {
        throw new Error("must use WireGuard")
      },
    })
    state.setEgressSnapshot({ mode: "direct", phase: "off" })

    try {
      const pending = service.applyEgressMode("warp")
      await setupStarted
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "starting" })
      expect(stops.warp).toBe(1)

      const direct = await service.applyEgressMode("direct")
      expect(direct).toEqual({ ok: true, state: { mode: "direct", phase: "off" } })
      expect(stops.warp).toBe(2)
      const cancelled = await pending
      expect(cancelled.ok).toBe(false)
      expect(cancelled.error).toContain("cancelled")

      rejectSetup(new Error("partial wireproxy crashed"))
      await waitForTest(() => stops.warp >= 3)
      expect(stops).toEqual({ warp: 3, masque: 2, tor: 2 })
      expect(state.getEgressSnapshot()).toEqual({ mode: "direct", phase: "off" })
    } finally {
      rejectSetup(new Error("released"))
    }
  })

  test("cancelled Tor startup stops partial children when setup later reports failure", async () => {
    process.env.LARPCODE_EGRESS = "tor"
    let releaseSetup!: (result: { ok: false; step: string; error: string }) => void
    const gate = new Promise<{ ok: false; step: string; error: string }>((resolve) => {
      releaseSetup = resolve
    })
    let startedSetup!: () => void
    const setupStarted = new Promise<void>((resolve) => {
      startedSetup = resolve
    })
    const stops = { warp: 0, masque: 0, tor: 0 }
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        stops.warp += 1
      },
      stopMasque: async () => {
        stops.masque += 1
      },
      stopTor: async () => {
        stops.tor += 1
      },
      setupTor: (async () => {
        startedSetup()
        return await gate
      }) as never,
    })
    state.setEgressSnapshot({ mode: "direct", phase: "off" })

    try {
      const pending = service.applyEgressMode("tor")
      await setupStarted
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "tor", phase: "starting" })
      expect(stops.tor).toBe(1)

      const direct = await service.applyEgressMode("direct")
      expect(direct).toEqual({ ok: true, state: { mode: "direct", phase: "off" } })
      expect(stops.tor).toBe(2)
      const cancelled = await pending
      expect(cancelled.ok).toBe(false)
      expect(cancelled.error).toContain("cancelled")

      releaseSetup({ ok: false, step: "setup", error: "partial tor process failure" })
      await waitForTest(() => stops.tor >= 3)
      expect(stops).toEqual({ warp: 2, masque: 2, tor: 3 })
      expect(state.getEgressSnapshot()).toEqual({ mode: "direct", phase: "off" })
    } finally {
      releaseSetup({ ok: false, step: "setup", error: "released" })
    }
  })

  test("cancelled Tor startup stops partial children when setup later throws", async () => {
    process.env.LARPCODE_EGRESS = "tor"
    let rejectSetup!: (error: Error) => void
    const gate = new Promise<never>((_, reject) => {
      rejectSetup = reject
    })
    let startedSetup!: () => void
    const setupStarted = new Promise<void>((resolve) => {
      startedSetup = resolve
    })
    const stops = { warp: 0, masque: 0, tor: 0 }
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        stops.warp += 1
      },
      stopMasque: async () => {
        stops.masque += 1
      },
      stopTor: async () => {
        stops.tor += 1
      },
      setupTor: (async () => {
        startedSetup()
        return await gate
      }) as never,
    })
    state.setEgressSnapshot({ mode: "direct", phase: "off" })

    try {
      const pending = service.applyEgressMode("tor")
      await setupStarted
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "tor", phase: "starting" })
      expect(stops.tor).toBe(1)

      const direct = await service.applyEgressMode("direct")
      expect(direct).toEqual({ ok: true, state: { mode: "direct", phase: "off" } })
      expect(stops.tor).toBe(2)
      const cancelled = await pending
      expect(cancelled.ok).toBe(false)
      expect(cancelled.error).toContain("cancelled")

      rejectSetup(new Error("partial tor startup threw"))
      await waitForTest(() => stops.tor >= 3)
      expect(stops).toEqual({ warp: 2, masque: 2, tor: 3 })
      expect(state.getEgressSnapshot()).toEqual({ mode: "direct", phase: "off" })
    } finally {
      rejectSetup(new Error("released"))
    }
  })
})

describe("stopEgress preemption", () => {
  test("stopEgress preempts a hung WARP rotation and keeps the stopped state", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    const tunnel = {
      dir: root,
      configPath: path.join(root, "wireproxy.conf"),
      pidFile: path.join(root, "wireproxy.pid"),
      logPath: path.join(root, "wireproxy.log"),
      httpPort: 41001,
      socksPort: 41002,
      healthPort: 41003,
      username: "u:p",
      password: "p",
      httpUrl: "http://u:p@127.0.0.1:41001",
      socksUrl: "socks5://u:p@127.0.0.1:41002",
      exitIp: "203.0.113.9",
    }
    state.setEgressSnapshot({
      mode: "warp",
      phase: "ready",
      exitIp: "203.0.113.5",
      warp: { httpUrl: tunnel.httpUrl, socksUrl: tunnel.socksUrl },
    })
    let releaseRotate!: (outcome: any) => void
    const rotateGate = new Promise<any>((resolve) => {
      releaseRotate = resolve
    })
    let captured: any
    let startedRotate!: () => void
    const rotateStarted = new Promise<void>((resolve) => {
      startedRotate = resolve
    })
    let stopWarpCalls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        stopWarpCalls += 1
      },
      stopMasque: async () => {},
      stopTor: async () => {},
      rotateWarp: (async (options: any) => {
        captured = options
        startedRotate()
        return await rotateGate
      }) as never,
    })

    try {
      const rotating = service.rotateEgress(undefined, { manual: true })
      await rotateStarted
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "rotating" })
      expect(captured?.cancelled?.()).toBe(false)

      const began = Date.now()
      const stopped = await service.stopEgress()
      expect(Date.now() - began).toBeLessThan(1_000)
      expect(stopped).toMatchObject({
        ok: true,
        state: {
          mode: "warp",
          phase: "failed",
          step: "Stopped",
          error: "WARP is stopped. Open Network settings to start it or switch to Direct.",
          retryable: true,
        },
      })
      expect(captured?.cancelled?.()).toBe(true)
      expect(stopWarpCalls).toBe(1)

      const outcome = await rotating
      expect(outcome).toMatchObject({
        status: "failed",
        mode: "warp",
        step: "cancelled",
        ip_before: "203.0.113.5",
        ip_after: null,
      })

      releaseRotate({
        status: "rotated",
        ip_before: "203.0.113.5",
        ip_after: "203.0.113.9",
        steps: [],
        tunnel,
      })
      await waitForTest(() => stopWarpCalls >= 2)
      expect(stopWarpCalls).toBe(2)
      expect(state.getEgressSnapshot()).toMatchObject({
        mode: "warp",
        phase: "failed",
        step: "Stopped",
        error: "WARP is stopped. Open Network settings to start it or switch to Direct.",
      })
    } finally {
      releaseRotate({ status: "failed", step: "setup", error: "released", steps: [] })
    }
  })
})

describe("egress watchdog generation guards", () => {
  const proxy = "http://u:p@127.0.0.1:41001"
  const warpSnapshot = {
    mode: "warp" as const,
    phase: "ready" as const,
    exitIp: "203.0.113.5",
    warp: { httpUrl: proxy, socksUrl: "socks5://u:p@127.0.0.1:41002" },
    lastRotation: { status: "rotated", ipBefore: "203.0.113.1", ipAfter: "203.0.113.5", at: 10 },
  }
  const warpTunnel = {
    dir: root,
    configPath: path.join(root, "wireproxy.conf"),
    pidFile: path.join(root, "wireproxy.pid"),
    logPath: path.join(root, "wireproxy.log"),
    httpPort: 41001,
    socksPort: 41002,
    healthPort: 41003,
    username: "u:p",
    password: "p",
    httpUrl: proxy,
    socksUrl: "socks5://u:p@127.0.0.1:41002",
    exitIp: "203.0.113.5",
  }

  test("ignores a stale probe result after switching to Direct", async () => {
    let resolveProbe!: (response: Response) => void
    let probeStarted!: () => void
    const started = new Promise<void>((resolve) => {
      probeStarted = resolve
    })
    state.setRawFetch((() => {
      probeStarted()
      return new Promise<Response>((resolve) => {
        resolveProbe = resolve
      })
    }) as unknown as typeof fetch)
    const stops = { warp: 0, masque: 0, tor: 0 }
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        stops.warp += 1
      },
      stopMasque: async () => {
        stops.masque += 1
      },
      stopTor: async () => {
        stops.tor += 1
      },
    })
    state.setEgressSnapshot(warpSnapshot)

    const tick = service.watchdogTick()
    await started
    const direct = await service.applyEgressMode("direct")
    expect(direct).toMatchObject({ ok: true, state: { mode: "direct", phase: "off" } })
    expect(stops).toEqual({ warp: 1, masque: 1, tor: 1 })

    resolveProbe(new Response("error", { status: 502 }))
    await tick
    const afterProbe = state.getEgressSnapshot()
    expect(afterProbe.mode).toBe("direct")
    expect(afterProbe.phase).toBe("off")
    expect(afterProbe.step).toBeUndefined()
    expect(afterProbe.error).toBeUndefined()
    expect(afterProbe.lastRotation).toEqual(warpSnapshot.lastRotation)
    expect(stops).toEqual({ warp: 1, masque: 1, tor: 1 })
  })

  test("ignores a stale probe result after a newer WARP tunnel replaces the probed one", async () => {
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    let resolveProbe!: (response: Response) => void
    let probeStarted!: () => void
    const started = new Promise<void>((resolve) => {
      probeStarted = resolve
    })
    state.setRawFetch((() => {
      probeStarted()
      return new Promise<Response>((resolve) => {
        resolveProbe = resolve
      })
    }) as unknown as typeof fetch)
    const fresh = {
      ...warpTunnel,
      httpPort: 42001,
      socksPort: 42002,
      healthPort: 42003,
      httpUrl: "http://u:p@127.0.0.1:42001",
      socksUrl: "socks5://u:p@127.0.0.1:42002",
      exitIp: "203.0.113.20",
    }
    const stops = { warp: 0, masque: 0, tor: 0 }
    let setupWarpCalls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        stops.warp += 1
      },
      stopMasque: async () => {
        stops.masque += 1
      },
      stopTor: async () => {
        stops.tor += 1
      },
      setupWarp: async () => {
        setupWarpCalls += 1
        return { ok: true as const, tunnel: fresh }
      },
    })
    state.setEgressSnapshot(warpSnapshot)

    const tick = service.watchdogTick()
    await started
    const applied = await service.applyEgressMode("warp", { force: true })
    expect(applied).toMatchObject({
      ok: true,
      state: { mode: "warp", phase: "ready", exitIp: "203.0.113.20" },
    })
    expect(setupWarpCalls).toBe(1)
    expect(stops).toEqual({ warp: 1, masque: 1, tor: 1 })

    resolveProbe(new Response("error", { status: 502 }))
    await tick
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "warp",
      phase: "ready",
      exitIp: "203.0.113.20",
      warp: { httpUrl: "http://u:p@127.0.0.1:42001", exitIp: "203.0.113.20" },
      lastRotation: warpSnapshot.lastRotation,
    })
    expect(stops).toEqual({ warp: 1, masque: 1, tor: 1 })
  })

  test("a freshly ready WARP tunnel is not torn down by probe failures inside the grace window", async () => {
    state.setRawFetch((async () => new Response("error", { status: 502 })) as unknown as typeof fetch)
    const stops = { warp: 0, masque: 0, tor: 0 }
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        stops.warp += 1
      },
      stopMasque: async () => {
        stops.masque += 1
      },
      stopTor: async () => {
        stops.tor += 1
      },
    })
    state.setEgressSnapshot(warpSnapshot)
    for (let i = 0; i < 5; i += 1) await service.watchdogTick()
    expect(state.getEgressSnapshot().phase).toBe("ready")
    expect(stops).toEqual({ warp: 0, masque: 0, tor: 0 })
  })

  test("resets consecutive watchdog failures when the tunnel URL changes", async () => {
    state.setRawFetch((async () => new Response("error", { status: 502 })) as unknown as typeof fetch)
    const stops = { warp: 0, masque: 0, tor: 0 }
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        stops.warp += 1
      },
      stopMasque: async () => {
        stops.masque += 1
      },
      stopTor: async () => {
        stops.tor += 1
      },
    })
    state.setEgressSnapshot(warpSnapshot)
    await service.watchdogTick()
    service._ageWatchdogTunnelForTests()
    await service.watchdogTick()
    expect(state.getEgressSnapshot().phase).toBe("ready")
    expect(stops).toEqual({ warp: 0, masque: 0, tor: 0 })

    state.setEgressSnapshot({
      mode: "warp",
      phase: "ready",
      exitIp: "203.0.113.5",
      warp: { httpUrl: "http://u:p@127.0.0.1:42001", socksUrl: "socks5://u:p@127.0.0.1:42002" },
    })
    await service.watchdogTick()
    service._ageWatchdogTunnelForTests()
    await service.watchdogTick()
    expect(state.getEgressSnapshot().phase).toBe("ready")
    expect(stops).toEqual({ warp: 0, masque: 0, tor: 0 })

    await service.watchdogTick()
    await service.watchdogTick()
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "warp",
      phase: "failed",
      step: "watchdog",
      error: "WARP health check failed: trace returned HTTP 502",
      retryable: true,
    })
    expect(stops).toEqual({ warp: 1, masque: 1, tor: 0 })
  })

  test("switching to Direct preempts a hung watchdog cleanup and keeps Direct", async () => {
    state.setRawFetch((async () => new Response("error", { status: 502 })) as unknown as typeof fetch)
    let releaseWatchdogStop!: () => void
    const watchdogStopGate = new Promise<void>((resolve) => {
      releaseWatchdogStop = resolve
    })
    const stops = { warp: 0, masque: 0, tor: 0 }
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        stops.warp += 1
        if (stops.warp === 1) await watchdogStopGate
      },
      stopMasque: async () => {
        stops.masque += 1
      },
      stopTor: async () => {
        stops.tor += 1
      },
    })
    state.setEgressSnapshot(warpSnapshot)

    await service.watchdogTick()
    service._ageWatchdogTunnelForTests()
    await service.watchdogTick()
    await service.watchdogTick()
    const thresholdTick = service.watchdogTick()
    await waitForTest(() => stops.warp === 1)
    expect(state.getEgressSnapshot().phase).toBe("ready")

    const began = Date.now()
    const direct = await service.applyEgressMode("direct")
    expect(Date.now() - began).toBeLessThan(1_000)
    expect(direct).toMatchObject({ ok: true, state: { mode: "direct", phase: "off" } })
    expect(stops).toEqual({ warp: 2, masque: 1, tor: 1 })

    await thresholdTick
    const afterPreempt = state.getEgressSnapshot()
    expect(afterPreempt.mode).toBe("direct")
    expect(afterPreempt.phase).toBe("off")
    expect(afterPreempt.step).toBeUndefined()
    expect(afterPreempt.error).toBeUndefined()

    releaseWatchdogStop()
    await waitForTest(() => stops.masque >= 2)
    const afterCleanup = state.getEgressSnapshot()
    expect(afterCleanup.mode).toBe("direct")
    expect(afterCleanup.phase).toBe("off")
    expect(afterCleanup.step).toBeUndefined()
    expect(afterCleanup.error).toBeUndefined()
    expect(stops.tor).toBe(1)
  })
})
