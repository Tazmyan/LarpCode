import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  MASQUE_ENDPOINTS,
  _masqueConfigForTests,
  isUsqueConfigKeyRotatable,
  masqueConfigPath,
  masqueEndpointCandidates,
  parseMasqueEndpoint,
  regenerateUsqueDeviceKey,
  rewriteMasqueConfig,
  rotateMasque,
  setupMasque,
  stopMasque,
  usqueEnrollArgs,
  usqueListenerReady,
  usqueProxyArgs,
  usqueRegisterArgs,
  usqueRegisterFailureMessage,
} from "../src/larpcode-masque.js"
import {
  readPidRecord,
  runSupervisor,
  supervisorSpecFromArgv,
  writePidRecord,
} from "../src/larpcode-egress-supervisor.js"
import { warpStateDir, type WarpTunnel } from "../src/larpcode-warp.js"

// Under `bun test`, Bun.main is this test file. When the egress supervisor
// re-executes it with --egress-supervisor=..., run the real supervisor before
// any test registrations and exit with the child's result.
const activeSupervisorSpec = supervisorSpecFromArgv(process.argv)
if (activeSupervisorSpec) process.exit(await runSupervisor(activeSupervisorSpec))

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-masque-test-"))
const envKeys = [
  "XDG_DATA_HOME",
  "LARPCODE_USQUE_BIN",
  "LARPCODE_EGRESS_OWNER",
  "LARPCODE_WARP_UPSTREAM_PROXY",
  "LARPCODE_WARP_ENDPOINTS",
  "FAKE_USQUE_PLAN",
  "FAKE_USQUE_STATE",
  "FAKE_USQUE_TAG",
  "FAKE_USQUE_PROXY_RECORDS",
] as const
const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]])) as Record<
  (typeof envKeys)[number],
  string | undefined
>
process.env.XDG_DATA_HOME = root

afterAll(() => {
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  fs.rmSync(root, { recursive: true, force: true })
})

beforeEach(() => {
  delete process.env.LARPCODE_USQUE_BIN
  delete process.env.LARPCODE_EGRESS_OWNER
  delete process.env.LARPCODE_WARP_UPSTREAM_PROXY
  delete process.env.LARPCODE_WARP_ENDPOINTS
  delete process.env.FAKE_USQUE_PLAN
  delete process.env.FAKE_USQUE_STATE
  delete process.env.FAKE_USQUE_TAG
  delete process.env.FAKE_USQUE_PROXY_RECORDS
})

describe("usque sidecar arguments and readiness marker", () => {
  test("registers into the app-scoped config and binds the proxy to loopback with credentials", () => {
    const configPath = masqueConfigPath("owner-a")
    expect(configPath).toBe(path.join(warpStateDir("owner-a"), "usque-config.json"))
    expect(usqueRegisterArgs(configPath)).toEqual(["register", "--accept-tos", "--config", configPath])

    const proxy = usqueProxyArgs({
      configPath,
      port: 43111,
      username: "proxy-user",
      password: "proxy-pass",
    })
    expect(proxy).toEqual([
      "l4-http-proxy",
      "--config",
      configPath,
      "--bind",
      "127.0.0.1",
      "--port",
      "43111",
      "--username",
      "proxy-user",
      "--password",
      "proxy-pass",
    ])
    expect(proxy).not.toContain("0.0.0.0")
  })

  test("passes a custom connect port to usque when given", () => {
    const proxy = usqueProxyArgs({
      configPath: "/state/usque-config.json",
      port: 43111,
      username: "u",
      password: "p",
      connectPort: 8443,
    })
    expect(proxy.slice(-2)).toEqual(["--connect-port", "8443"])
    expect(usqueProxyArgs({ configPath: "/c", port: 1, username: "u", password: "p" })).not.toContain(
      "--connect-port",
    )
    expect(
      usqueProxyArgs({ configPath: "/c", port: 1, username: "u", password: "p", useIpv6: false }),
    ).not.toContain("--ipv6")
    expect(
      usqueProxyArgs({ configPath: "/c", port: 1, username: "u", password: "p", useIpv6: true }),
    ).toContain("--ipv6")
  })

  test("parses custom endpoints and rewrites only the endpoint fields of a usque config", () => {
    expect(parseMasqueEndpoint("162.159.192.1:2408")).toEqual({
      host: "162.159.192.1",
      port: 2408,
      family: "v4",
    })
    expect(parseMasqueEndpoint("[2606:4700:103::2]:8443")).toEqual({
      host: "2606:4700:103::2",
      port: 8443,
      family: "v6",
    })
    expect(parseMasqueEndpoint("engage.cloudflareclient.com:2408")).toEqual({
      host: "engage.cloudflareclient.com",
      port: 2408,
      family: "host",
    })
    expect(parseMasqueEndpoint("162.159.192.1")).toBeUndefined()
    expect(parseMasqueEndpoint("999.1.1.1:2408")).toBeUndefined()
    expect(parseMasqueEndpoint("host:99999")).toBeUndefined()

    const original = {
      private_key: "secret-key",
      endpoint_v4: "162.159.198.2",
      endpoint_v6: "2606:4700:103::2",
      endpoint_h2_v4: "162.159.198.2",
      endpoint_h2_v6: "",
      id: "identity",
    }
    const v4 = rewriteMasqueConfig(JSON.stringify(original), "162.159.192.1:2408")
    expect(JSON.parse(v4!)).toEqual({
      ...original,
      endpoint_v4: "162.159.192.1",
      endpoint_h2_v4: "162.159.192.1",
    })
    const v6 = rewriteMasqueConfig(JSON.stringify(original), "[2606:4700:103::3]:443")
    expect(JSON.parse(v6!)).toEqual({
      ...original,
      endpoint_v6: "2606:4700:103::3",
      endpoint_h2_v6: "2606:4700:103::3",
      endpoint_v4: "162.159.198.2",
      endpoint_h2_v4: "162.159.198.2",
    })
    expect(rewriteMasqueConfig(JSON.stringify(original), "engage.cloudflareclient.com:2408")).toBeUndefined()
    expect(rewriteMasqueConfig("not json", "162.159.192.1:2408")).toBeUndefined()
  })

  test("orders MASQUE endpoint candidates from explicit override to user settings to defaults", () => {
    process.env.LARPCODE_WARP_ENDPOINTS =
      "162.159.192.1:2408, engage.cloudflareclient.com:2408, [2606:4700:103::3]:8443"
    const list = masqueEndpointCandidates({ endpoint: "162.159.198.2:443" })
    expect(list.slice(0, 3)).toEqual([
      "162.159.198.2:443",
      "162.159.192.1:2408",
      "[2606:4700:103::3]:8443",
    ])
    expect(list).toContain("162.159.199.2:443")
    expect(list).toContain("[2606:4700:103::2]:443")
    expect(list).not.toContain("engage.cloudflareclient.com:2408")
    expect(new Set(list).size).toBe(list.length)
    expect(list.length).toBeGreaterThanOrEqual(MASQUE_ENDPOINTS.length)
  })

  test("only treats the usque listener log line as proxy readiness", () => {
    expect(usqueListenerReady("2026/12/22 10:00:00 L4 HTTP proxy listening on 127.0.0.1:43111\n")).toBe(true)
    expect(usqueListenerReady("starting registration")).toBe(false)
    expect(usqueListenerReady("")).toBe(false)
  })

  test("reports HTTPS interception without mislabeling it as a Cloudflare rate limit", () => {
    const detail =
      'Failed to register: failed to send request: Post "https://api.cloudflareclient.com/v0a4471/reg": http: server gave HTTP response to HTTPS client'
    const message = usqueRegisterFailureMessage(1, detail)
    expect(message).toContain("usque register failed (1)")
    expect(message).toContain("plain HTTP response")
    expect(message).toContain("intercepting api.cloudflareclient.com")
    expect(message).not.toMatch(/rate-limit/i)
    expect(usqueRegisterFailureMessage(1, "HTTP 429 Too Many Requests")).toContain(
      "Cloudflare is rate-limiting registrations",
    )
  })

  test("classifies Cloudflare 1015 plain-text registration errors as rate limiting and strips noise", () => {
    const noisy =
      "Config file not found: /tmp/usque-config.fresh.json\nYou may only use the register command to generate one.\n" +
      "Failed to register: failed to parse error response: invalid character 'e' looking for beginning of value (error code: 1015)"
    const message = usqueRegisterFailureMessage(1, noisy)
    expect(message).toContain("usque register failed (1)")
    expect(message).toContain("Cloudflare is rate-limiting registrations")
    expect(message).not.toContain("Config file not found")
    expect(message).toContain("invalid character 'e'")
  })
})

describe("MASQUE same-registration key rotation", () => {
  const rotatableConfig = JSON.stringify({
    id: "device-id",
    access_token: "access-token",
    private_key: "old-private-key",
    endpoint_v4: "162.159.198.2",
  })

  test("uses usque enroll --regen-key and only accepts configs with identity fields", () => {
    expect(usqueEnrollArgs("/state/usque-config.json")).toEqual([
      "enroll",
      "--regen-key",
      "--config",
      "/state/usque-config.json",
    ])
    expect(isUsqueConfigKeyRotatable(rotatableConfig)).toBe(true)
    expect(isUsqueConfigKeyRotatable(JSON.stringify({ id: "only", access_token: "tok" }))).toBe(false)
    expect(isUsqueConfigKeyRotatable(JSON.stringify({ ...JSON.parse(rotatableConfig), private_key: "" }))).toBe(false)
    expect(isUsqueConfigKeyRotatable("[]")).toBe(false)
    expect(isUsqueConfigKeyRotatable("not json")).toBe(false)
  })

  test("re-enrolls the existing device into the temp config and forwards the upstream proxy", async () => {
    const dir = makeTestDir("regen-success")
    const configPath = path.join(dir, "rotate.json")
    fs.writeFileSync(configPath, rotatableConfig)
    process.env.LARPCODE_WARP_UPSTREAM_PROXY = "http://127.0.0.1:8080"
    const calls: Array<{
      binary: string
      args: ReadonlyArray<string>
      env?: Record<string, string>
    }> = []
    const rotatedConfig = JSON.stringify({
      id: "device-id",
      access_token: "access-token",
      private_key: "new-private-key",
      endpoint_v4: "162.159.198.2",
    })
    const logs: string[] = []
    const result = await regenerateUsqueDeviceKey("usque-bin", configPath, (line) => logs.push(line), {
      runCommand: async (binary, args, _timeout, _cancelled, env) => {
        calls.push({ binary, args, env })
        fs.writeFileSync(configPath, rotatedConfig)
        return { code: 0, stdout: "", stderr: "" }
      },
    })
    expect(result).toEqual({ ok: true, configText: rotatedConfig })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.binary).toBe("usque-bin")
    expect(calls[0]!.args).toEqual(["enroll", "--regen-key", "--config", configPath])
    expect(calls[0]!.env?.HTTPS_PROXY).toBe("http://127.0.0.1:8080")
    expect(logs.some((line) => line.includes("usque enroll --regen-key"))).toBe(true)
  })

  test("reports enroll failures, unchanged keys, missing configs, and cancellation", async () => {
    const dir = makeTestDir("regen-fail")
    const configPath = path.join(dir, "rotate.json")
    const logs = () => undefined

    const missing = await regenerateUsqueDeviceKey("usque-bin", configPath, logs, {
      runCommand: async () => {
        throw new Error("should not run without a saved config")
      },
    })
    expect(missing).toMatchObject({ ok: false, step: "key-rotate" })

    fs.writeFileSync(configPath, rotatableConfig)
    const nonzero = await regenerateUsqueDeviceKey("usque-bin", configPath, logs, {
      runCommand: async () => ({ code: 1, stdout: "", stderr: "enroll rejected" }),
    })
    expect(nonzero).toMatchObject({ ok: false, step: "key-rotate" })
    if (!nonzero.ok) expect(nonzero.error).toContain("enroll rejected")

    const cancelledRun = await regenerateUsqueDeviceKey("usque-bin", configPath, logs, {
      runCommand: async () => ({ code: 1, stdout: "", stderr: "", cancelled: true }),
    })
    expect(cancelledRun).toMatchObject({ ok: false, step: "cancelled", retryable: true })

    const unchanged = await regenerateUsqueDeviceKey("usque-bin", configPath, logs, {
      runCommand: async () => {
        fs.writeFileSync(configPath, rotatableConfig)
        return { code: 0, stdout: "", stderr: "" }
      },
    })
    expect(unchanged).toMatchObject({ ok: false, step: "key-rotate" })
    if (!unchanged.ok) expect(unchanged.error).toContain("unchanged")

    let ran = false
    const preCancelled = await regenerateUsqueDeviceKey("usque-bin", configPath, logs, {
      cancelled: () => true,
      runCommand: async () => {
        ran = true
        return { code: 0, stdout: "", stderr: "" }
      },
    })
    expect(preCancelled).toMatchObject({ ok: false, step: "cancelled" })
    expect(ran).toBe(false)
  })

  test("registers fresh first and only falls back to key rotation when fresh fails, preserving the live tunnel", async () => {
    const owner = "rotate-rekey-fail"
    const dir = warpStateDir(owner)
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true })
    const usque = path.join(dir, "usque.exe")
    fs.writeFileSync(usque, "not an executable")
    process.env.LARPCODE_USQUE_BIN = usque
    const savedPath = path.join(dir, helpers.CONFIG_FILE)
    const cachedPath = path.join(dir, helpers.CACHED_CONFIG_FILE)
    const savedText = rotatableConfig
    const cachedText = JSON.stringify({
      id: "device-id",
      access_token: "access-token",
      private_key: "cached-private-key",
    })
    fs.writeFileSync(savedPath, savedText)
    fs.writeFileSync(cachedPath, cachedText)
    const child = spawnSleeper()
    await waitForSpawn(child)
    const pidFile = path.join(dir, "usque.pid")
    try {
      writePidRecord(pidFile, {
        childPid: child.pid!,
        configPath: savedPath,
        command: "usque",
        kind: "masque",
      })
      const outcome = await rotateMasque({
        owner,
        skipDependencies: true,
        ipBefore: "203.0.113.5",
        log: () => undefined,
      })
      expect(outcome.status).toBe("failed")
      if (outcome.status !== "failed") throw new Error("expected failed outcome")
      expect(outcome.step).toBe("register")
      expect(outcome.keptPrevious).toBe(true)
      const freshIndex = outcome.steps.indexOf("register fresh usque identity")
      const rekeyIndex = outcome.steps.indexOf("rotate usque device key")
      expect(freshIndex).toBeGreaterThanOrEqual(0)
      expect(rekeyIndex).toBeGreaterThan(freshIndex)
      expect(outcome.steps.some((line) => line.includes("device key rotation failed step=key-rotate"))).toBe(true)
      expect(outcome.steps).not.toContain("stop current tunnel")
      expect(readPidRecord(pidFile)).toMatchObject({ childPid: child.pid })
      expect(() => process.kill(child.pid!, 0)).not.toThrow()
      expect(fs.readFileSync(savedPath, "utf8")).toBe(savedText)
      expect(fs.readFileSync(cachedPath, "utf8")).toBe(cachedText)
      expect(fs.existsSync(path.join(dir, "usque-config.rotate.json"))).toBe(false)
      expect(fs.existsSync(path.join(dir, "usque-config.fresh.json"))).toBe(false)
    } finally {
      try {
        child.kill()
      } catch {
        /* already exited */
      }
    }
  }, 15_000)
})

describe("MASQUE lifecycle without a live Cloudflare connection", () => {
  test("reports the missing usque dependency when installs are skipped", async () => {
    const result = await setupMasque({ owner: "missing", skipDependencies: true })
    expect(result).toEqual({
      ok: false,
      step: "dependency",
      error: "Missing WARP MASQUE dependency: usque=missing",
    })
  })

  test("honors cancellation before registering or starting the proxy", async () => {
    process.env.LARPCODE_USQUE_BIN = process.execPath
    const result = await setupMasque({
      owner: "cancelled",
      skipDependencies: true,
      cancelled: () => true,
    })
    expect(result).toEqual({
      ok: false,
      step: "cancelled",
      error: "WARP setup was cancelled",
    })
    expect(fs.existsSync(path.join(warpStateDir("cancelled"), "usque.pid"))).toBe(false)

    const rotation = await rotateMasque({
      owner: "cancelled",
      skipDependencies: true,
      ipBefore: "2a09:bac5:50a:36e6::578:6",
      cancelled: () => true,
    })
    expect(rotation).toMatchObject({
      status: "failed",
      step: "cancelled",
      error: "WARP rotation was cancelled",
      ip_before: "2a09:bac5:50a:36e6::578:6",
    })
  })

  test("surfaces persisted registration backoff without launching usque", async () => {
    process.env.LARPCODE_USQUE_BIN = process.execPath
    const dir = warpStateDir("backoff")
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, "registration-backoff.json"),
      JSON.stringify({ at: Date.now(), until: Date.now() + 10 * 60_000, reason: "429" }),
      "utf8",
    )
    const result = await setupMasque({ owner: "backoff", skipDependencies: true })
    if (result.ok) throw new Error("expected setup failure during registration backoff")
    expect(result).toMatchObject({
      ok: false,
      step: "register",
      retryAfterMs: expect.any(Number),
    })
    expect(result.error).toContain("usque register is cooling down after Cloudflare rate limiting")
    expect(result.error).toContain("switch the WARP protocol to WireGuard")
    expect(fs.existsSync(path.join(dir, "usque.pid"))).toBe(false)
  })

  test("stopMasque removes a stale pid record for its owner", async () => {
    const pidFile = path.join(warpStateDir("stop"), "usque.pid")
    fs.mkdirSync(path.dirname(pidFile), { recursive: true })
    writePidRecord(pidFile, {
      childPid: 999_999_999,
      configPath: path.join(warpStateDir("stop"), "usque-config.json"),
      command: "usque",
      kind: "masque",
    })
    expect(readPidRecord(pidFile)?.kind).toBe("masque")

    await stopMasque("stop")
    expect(fs.existsSync(pidFile)).toBe(false)
  })
})

const helpers = _masqueConfigForTests

function makeTestDir(name: string): string {
  const dir = path.join(root, name)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function spawnSleeper(): ChildProcess {
  return spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    windowsHide: true,
  })
}

async function waitForSpawn(child: ChildProcess): Promise<void> {
  if (child.pid) return
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", () => resolve())
    child.once("error", reject)
  })
}

describe("MASQUE stable config lifecycle", () => {
  test("writeConfigAtomic replaces content without leaving temp files", () => {
    const dir = makeTestDir("atomic")
    const target = path.join(dir, helpers.CONFIG_FILE)
    helpers.writeConfigAtomic(target, "first")
    helpers.writeConfigAtomic(target, "second")
    expect(fs.readFileSync(target, "utf8")).toBe("second")
    expect(fs.readdirSync(dir)).toEqual([helpers.CONFIG_FILE])
  })

  test("writeConfigAtomic cleans up its temp file when the rename fails", () => {
    const dir = makeTestDir("atomic-fail")
    const target = path.join(dir, "blocked.json")
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(target, "keep.txt"), "keep")
    expect(() => helpers.writeConfigAtomic(target, "payload")).toThrow()
    expect(fs.readdirSync(dir)).toEqual(["blocked.json"])
    expect(fs.statSync(target).isDirectory()).toBe(true)
    expect(fs.readFileSync(path.join(target, "keep.txt"), "utf8")).toBe("keep")
  })

  test("stageTrialConfig writes only the cached stable slot and reports write failures", () => {
    const dir = makeTestDir("stage")
    const saved = path.join(dir, helpers.CONFIG_FILE)
    fs.writeFileSync(saved, "saved")
    const staged = helpers.stageTrialConfig(dir, "fresh", "trial-config")
    expect(staged).toEqual({ ok: true, configPath: path.join(dir, helpers.CACHED_CONFIG_FILE) })
    expect(fs.readFileSync(path.join(dir, helpers.CACHED_CONFIG_FILE), "utf8")).toBe("trial-config")
    expect(fs.readFileSync(saved, "utf8")).toBe("saved")
    expect(fs.readdirSync(dir).sort()).toEqual([helpers.CONFIG_FILE, helpers.CACHED_CONFIG_FILE])

    const blockedDir = makeTestDir("stage-fail")
    fs.mkdirSync(path.join(blockedDir, helpers.CACHED_CONFIG_FILE))
    const failed = helpers.stageTrialConfig(blockedDir, "backup", "trial-config")
    expect(failed.ok).toBe(false)
    if (failed.ok) throw new Error("expected stageTrialConfig failure")
    expect(failed.error).toContain("could not prepare MASQUE backup config")
    expect(fs.readdirSync(blockedDir)).toEqual([helpers.CACHED_CONFIG_FILE])
  })

  test("rollbackConfig restores the cached slot text or removes a newly created trial slot", () => {
    const dir = makeTestDir("rollback")
    const cached = path.join(dir, helpers.CACHED_CONFIG_FILE)
    fs.writeFileSync(cached, "trial")
    helpers.rollbackConfig(cached, "previous")
    expect(fs.readFileSync(cached, "utf8")).toBe("previous")
    helpers.rollbackConfig(cached, undefined)
    expect(fs.existsSync(cached)).toBe(false)
    expect(() => helpers.rollbackConfig(cached, undefined)).not.toThrow()
  })

  test("promoteConfig writes both stable files and ignores empty text", () => {
    const dir = makeTestDir("promote")
    helpers.promoteConfig(dir, "")
    expect(fs.readdirSync(dir)).toEqual([])
    helpers.promoteConfig(dir, "verified-config")
    expect(fs.readFileSync(path.join(dir, helpers.CONFIG_FILE), "utf8")).toBe("verified-config")
    expect(fs.readFileSync(path.join(dir, helpers.CACHED_CONFIG_FILE), "utf8")).toBe("verified-config")
    expect(fs.readdirSync(dir).sort()).toEqual([helpers.CONFIG_FILE, helpers.CACHED_CONFIG_FILE])
  })
})

describe("MASQUE cancellation and registration failure preservation", () => {
  test("setupMasque early cancellation leaves the saved and cached stable configs untouched", async () => {
    process.env.LARPCODE_USQUE_BIN = process.execPath
    const dir = warpStateDir("cancel-stable")
    fs.mkdirSync(dir, { recursive: true })
    const savedPath = path.join(dir, helpers.CONFIG_FILE)
    const cachedPath = path.join(dir, helpers.CACHED_CONFIG_FILE)
    fs.writeFileSync(savedPath, "saved-config")
    fs.writeFileSync(cachedPath, "cached-config")

    const result = await setupMasque({
      owner: "cancel-stable",
      skipDependencies: true,
      cancelled: () => true,
    })
    expect(result).toEqual({ ok: false, step: "cancelled", error: "WARP setup was cancelled" })
    expect(fs.readFileSync(savedPath, "utf8")).toBe("saved-config")
    expect(fs.readFileSync(cachedPath, "utf8")).toBe("cached-config")
    expect(fs.existsSync(path.join(dir, "usque.pid"))).toBe(false)
  })

  test("setupMasque cancels during registration, removes the fresh temp config, and never spawns usque", async () => {
    const dir = warpStateDir("cancel-register")
    fs.mkdirSync(dir, { recursive: true })
    const usque = path.join(dir, "usque.exe")
    fs.writeFileSync(usque, "not an executable")
    process.env.LARPCODE_USQUE_BIN = usque
    const freshTemp = path.join(dir, "usque-config.fresh.json")
    fs.writeFileSync(freshTemp, "stale-temp")
    const logs: string[] = []
    let calls = 0

    const result = await setupMasque({
      owner: "cancel-register",
      skipDependencies: true,
      cancelled: () => ++calls >= 2,
      log: (line) => logs.push(line),
    })
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(result).toEqual({ ok: false, step: "cancelled", error: "WARP setup was cancelled" })
    expect(fs.existsSync(freshTemp)).toBe(false)
    expect(logs.some((line) => line.includes("usque register"))).toBe(false)
    expect(fs.existsSync(path.join(dir, "usque.pid"))).toBe(false)
    expect(fs.existsSync(path.join(dir, helpers.CONFIG_FILE))).toBe(false)
  }, 15_000)

  test("rotateMasque early cancellation keeps the live pid record and saved config", async () => {
    const owner = "rotate-cancel"
    const dir = warpStateDir(owner)
    fs.mkdirSync(dir, { recursive: true })
    const usque = path.join(dir, "usque.exe")
    fs.writeFileSync(usque, "not an executable")
    process.env.LARPCODE_USQUE_BIN = usque
    const savedPath = path.join(dir, helpers.CONFIG_FILE)
    fs.writeFileSync(savedPath, "saved-config")
    const child = spawnSleeper()
    await waitForSpawn(child)
    const pidFile = path.join(dir, "usque.pid")
    try {
      writePidRecord(pidFile, {
        childPid: child.pid!,
        configPath: savedPath,
        command: "usque",
        kind: "masque",
      })
      const outcome = await rotateMasque({
        owner,
        skipDependencies: true,
        ipBefore: "203.0.113.5",
        cancelled: () => true,
      })
      expect(outcome).toMatchObject({
        status: "failed",
        step: "cancelled",
        error: "WARP rotation was cancelled",
        ip_before: "203.0.113.5",
        keptPrevious: true,
      })
      expect(outcome.steps).toEqual(["ip_before=203.0.113.5"])
      expect(readPidRecord(pidFile)).toMatchObject({ childPid: child.pid })
      expect(() => process.kill(child.pid!, 0)).not.toThrow()
      expect(fs.readFileSync(savedPath, "utf8")).toBe("saved-config")
    } finally {
      try {
        child.kill()
      } catch {
        /* already exited */
      }
    }
  }, 15_000)

  test("rotateMasque skipFreshRegistration avoids registration during a persisted backoff", async () => {
    const owner = "rotate-skip-fresh-backoff"
    const dir = warpStateDir(owner)
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true })
    const usque = path.join(dir, "usque.exe")
    fs.writeFileSync(usque, "not an executable")
    process.env.LARPCODE_USQUE_BIN = usque
    const backoffPath = path.join(dir, "registration-backoff.json")
    fs.writeFileSync(
      backoffPath,
      JSON.stringify({ at: Date.now(), until: Date.now() + 10 * 60_000, reason: "429" }),
      "utf8",
    )
    const outcome = await rotateMasque({
      owner,
      skipDependencies: true,
      ipBefore: "203.0.113.5",
      skipFreshRegistration: true,
    })
    expect(outcome.status).toBe("failed")
    if (outcome.status !== "failed") throw new Error("expected failed outcome")
    expect(outcome.step).toBe("register")
    expect(outcome.retryAfterMs).toBeGreaterThan(0)
    expect(outcome.error).toContain("cooling down")
    expect(outcome.steps.some((line) => line.includes("fresh registration skipped"))).toBe(true)
    expect(outcome.steps).not.toContain("register fresh usque identity")
    expect(outcome.error).not.toContain("usque register failed")
  }, 15_000)

  test("rotateMasque keeps the live tunnel, pid record, and stable configs when fresh registration fails", async () => {
    const owner = "rotate-register-fail"
    const dir = warpStateDir(owner)
    fs.mkdirSync(dir, { recursive: true })
    const usque = path.join(dir, "usque.exe")
    fs.writeFileSync(usque, "not an executable")
    process.env.LARPCODE_USQUE_BIN = usque
    const savedPath = path.join(dir, helpers.CONFIG_FILE)
    const cachedPath = path.join(dir, helpers.CACHED_CONFIG_FILE)
    fs.writeFileSync(savedPath, "saved-config")
    fs.writeFileSync(cachedPath, "cached-config")
    const freshTemp = path.join(dir, "usque-config.fresh.json")
    fs.writeFileSync(freshTemp, "stale-temp")
    const child = spawnSleeper()
    await waitForSpawn(child)
    const pidFile = path.join(dir, "usque.pid")
    const logs: string[] = []
    try {
      writePidRecord(pidFile, {
        childPid: child.pid!,
        configPath: savedPath,
        command: "usque",
        kind: "masque",
      })
      const outcome = await rotateMasque({
        owner,
        skipDependencies: true,
        ipBefore: "203.0.113.5",
        log: (line) => logs.push(line),
      })
      expect(outcome.status).toBe("failed")
      if (outcome.status !== "failed") throw new Error("expected failed outcome")
      expect(outcome.step).toBe("register")
      expect(outcome.ip_before).toBe("203.0.113.5")
      expect(outcome.keptPrevious).toBe(true)
      expect(outcome.error).toContain("usque register failed (")
      expect(outcome.steps).toContain("register fresh usque identity")
      expect(outcome.steps.some((line) => line.includes("register failed step=register"))).toBe(true)
      expect(outcome.steps).not.toContain("stop current tunnel")
      expect(logs.some((line) => line.includes("stop current tunnel"))).toBe(false)
      expect(readPidRecord(pidFile)).toMatchObject({ childPid: child.pid })
      expect(() => process.kill(child.pid!, 0)).not.toThrow()
      expect(fs.existsSync(freshTemp)).toBe(false)
      expect(fs.readFileSync(savedPath, "utf8")).toBe("saved-config")
      expect(fs.readFileSync(cachedPath, "utf8")).toBe("cached-config")
    } finally {
      try {
        child.kill()
      } catch {
        /* already exited */
      }
    }
  }, 15_000)
})

// Real supervised usque stand-in. `execFile` rejects .cmd shims on Windows, so
// the tiny script is compiled once to a real executable. The supervisor spawns
// it exactly like the production binary and captures its stdout into the log.
const FAKE_USQUE_SOURCE = String.raw`
const fs = require("node:fs")
const path = require("node:path")
const args = process.argv.slice(2)
const command = args[0]
const flag = (name) => {
  const index = args.indexOf(name)
  return index >= 0 && index + 1 < args.length ? args[index + 1] : undefined
}
const writeLine = (fd, text) => {
  try {
    fs.writeSync(fd, text + "\n")
  } catch {}
}
const die = (message, code = 1) => {
  writeLine(2, message)
  process.exit(code)
}
if (command === "register") {
  const configPath = flag("--config")
  if (!configPath) die("register: missing --config")
  const statePath = process.env.FAKE_USQUE_STATE
  const plan = String(process.env.FAKE_USQUE_PLAN || "ok")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
  let calls = 0
  if (statePath) {
    try {
      calls = Number(fs.readFileSync(statePath, "utf8")) || 0
    } catch {}
    try {
      fs.writeFileSync(statePath, String(calls + 1))
    } catch {}
  }
  const action = plan.length === 0 ? "ok" : plan[Math.min(calls, plan.length - 1)]
  if (action === "fail") die("Failed to register: HTTP 500 upstream unavailable")
  if (action === "429") die("Failed to register: HTTP 429 Too Many Requests")
  if (action === "1015") die("Failed to register: failed to send request: invalid character 'e' looking for beginning of value")
  if (action === "empty") process.exit(0)
  const tag = process.env.FAKE_USQUE_TAG || "fake"
  const identity = {
    identity: tag + "-" + process.pid + "-" + Date.now() + "-" + Math.random().toString(36).slice(2, 10),
    configPath,
    endpoint_v4: "162.159.198.2",
    endpoint_v6: "2606:4700:103::2",
    endpoint_h2_v4: "162.159.198.2",
    endpoint_h2_v6: "2606:4700:103::2",
  }
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  fs.writeFileSync(configPath, JSON.stringify(identity))
  writeLine(1, "registered " + configPath)
  process.exit(0)
}
if (command === "l4-http-proxy") {
  const configPath = flag("--config")
  const port = Number(flag("--port") || "0")
  if (!configPath || !port) die("l4-http-proxy: missing --config or --port")
  const recordDir = process.env.FAKE_USQUE_PROXY_RECORDS
  if (recordDir) {
    try {
      fs.mkdirSync(recordDir, { recursive: true })
      const config = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : ""
      fs.writeFileSync(
        path.join(recordDir, String(process.pid) + ".json"),
        JSON.stringify({ pid: process.pid, configPath, config, port, args }),
      )
    } catch {}
  }
  writeLine(1, "2026/12/31 00:00:00 L4 HTTP proxy listening on 127.0.0.1:" + port)
  setInterval(() => {}, 1000)
} else {
  die("fake usque: unsupported command " + String(command))
}
`

let fakeUsquePromise: Promise<string> | undefined

function fakeUsqueExe(): Promise<string> {
  if (!fakeUsquePromise) {
    fakeUsquePromise = (async () => {
      const script = path.join(root, "fake-usque.js")
      const exe = path.join(root, process.platform === "win32" ? "fake-usque.exe" : "fake-usque")
      fs.writeFileSync(script, FAKE_USQUE_SOURCE, "utf8")
      const build = Bun.spawnSync([process.execPath, "build", "--compile", script, "--outfile", exe], {
        stdout: "pipe",
        stderr: "pipe",
      })
      if (build.exitCode !== 0) {
        throw new Error(`fake usque build failed: ${build.stderr.toString()}`)
      }
      return exe
    })()
  }
  return fakeUsquePromise
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForExit(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  if (pidAlive(pid)) throw new Error(`process ${pid} is still alive`)
}

function aliveRecord(record: ReturnType<typeof readPidRecord>): boolean {
  return record !== undefined && record.childPid > 0 && pidAlive(record.childPid)
}

function registerCalls(statePath: string): number {
  try {
    return Number(fs.readFileSync(statePath, "utf8")) || 0
  } catch {
    return 0
  }
}

type FakeProxyRecord = {
  readonly pid: number
  readonly configPath: string
  readonly config: string
  readonly port: number
  readonly args: ReadonlyArray<string>
}

function proxyRecords(dir: string): FakeProxyRecord[] {
  const recordDir = path.join(dir, "fake-proxy-records")
  if (!fs.existsSync(recordDir)) return []
  return fs
    .readdirSync(recordDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(fs.readFileSync(path.join(recordDir, name), "utf8")) as FakeProxyRecord)
    .sort((left, right) => left.pid - right.pid)
}

type ProbeSnapshot = {
  readonly port: number
  readonly proxy: string
  readonly fixed: ReturnType<typeof readPidRecord>
  readonly fresh: ReturnType<typeof readPidRecord>
  readonly backup: ReturnType<typeof readPidRecord>
  readonly fixedAlive: boolean
  readonly freshAlive: boolean
  readonly backupAlive: boolean
}

function makeMasqueProbe(options: {
  readonly owner: string
  readonly ip: (port: number, snapshot: ProbeSnapshot) => string | "fail"
}): { readonly fetchImpl: typeof fetch; readonly calls: ProbeSnapshot[] } {
  const dir = warpStateDir(options.owner)
  const calls: ProbeSnapshot[] = []
  const fetchImpl = (async (_input: unknown, init?: RequestInit & { proxy?: string }) => {
    const proxy = typeof init?.proxy === "string" ? init.proxy : ""
    const port = Number(new URL(proxy).port)
    const fixed = readPidRecord(path.join(dir, "usque.pid"))
    const fresh = readPidRecord(path.join(dir, "usque.rotate.fresh.pid"))
    const backup = readPidRecord(path.join(dir, "usque.rotate.backup.pid"))
    const snapshot: ProbeSnapshot = {
      port,
      proxy,
      fixed,
      fresh,
      backup,
      fixedAlive: aliveRecord(fixed),
      freshAlive: aliveRecord(fresh),
      backupAlive: aliveRecord(backup),
    }
    calls.push(snapshot)
    const ip = options.ip(port, snapshot)
    if (ip === "fail") throw new Error("simulated trace failure")
    return new Response(`fl=test\nip=${ip}\nwarp=on\n`, {
      status: 200,
      headers: { "content-type": "text/plain" },
    })
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

async function configureFakeUsque(
  owner: string,
  options: { readonly plan?: string } = {},
): Promise<{ readonly exe: string; readonly dir: string; readonly statePath: string }> {
  const exe = await fakeUsqueExe()
  const dir = warpStateDir(owner)
  fs.mkdirSync(dir, { recursive: true })
  const statePath = path.join(dir, "fake-register-calls.txt")
  fs.rmSync(statePath, { force: true })
  process.env.LARPCODE_USQUE_BIN = exe
  process.env.FAKE_USQUE_STATE = statePath
  process.env.FAKE_USQUE_PLAN = options.plan ?? "ok"
  process.env.FAKE_USQUE_TAG = owner
  const records = path.join(dir, "fake-proxy-records")
  fs.rmSync(records, { recursive: true, force: true })
  process.env.FAKE_USQUE_PROXY_RECORDS = records
  return { exe, dir, statePath }
}

type LiveOldTunnel = {
  readonly dir: string
  readonly savedPath: string
  readonly cachedPath: string
  readonly pidFile: string
  readonly tunnel: WarpTunnel
}

async function startOldMasque(
  owner: string,
  options: { readonly config?: string; readonly ip?: string } = {},
): Promise<LiveOldTunnel> {
  const dir = warpStateDir(owner)
  fs.mkdirSync(dir, { recursive: true })
  const savedPath = path.join(dir, helpers.CONFIG_FILE)
  const cachedPath = path.join(dir, helpers.CACHED_CONFIG_FILE)
  const config = options.config ?? "old-config"
  fs.writeFileSync(savedPath, config)
  fs.writeFileSync(cachedPath, config)
  const ip = options.ip ?? "203.0.113.5"
  const probe = makeMasqueProbe({ owner, ip: () => ip })
  const setup = await setupMasque({
    owner,
    skipDependencies: true,
    probeFetch: probe.fetchImpl,
    readyTimeoutMs: 5_000,
    traceTimeoutMs: 1_000,
  })
  if (!setup.ok) throw new Error(`old tunnel setup failed: ${setup.step}: ${setup.error}`)
  return { dir, savedPath, cachedPath, pidFile: path.join(dir, "usque.pid"), tunnel: setup.tunnel }
}

describe("MASQUE blue/green rotation with a supervised fake usque", () => {
  test("tries successive default MASQUE endpoints until a rejected exit gets a genuinely new IP", async () => {
    const owner = "rotate-endpoint-budget"
    await configureFakeUsque(owner)
    const config = JSON.stringify({
      id: "old-device",
      access_token: "old-token",
      private_key: "",
      endpoint_v4: "162.159.198.2",
      endpoint_v6: "2606:4700:103::2",
    })
    const old = await startOldMasque(owner, { config, ip: "203.0.113.5" })
    let candidateCalls = 0
    try {
      const logs: string[] = []
      const probe = makeMasqueProbe({
        owner,
        ip: () => {
          candidateCalls += 1
          return candidateCalls < 4 ? "203.0.113.5" : "198.51.100.42"
        },
      })
      const outcome = await rotateMasque({
        owner,
        skipDependencies: true,
        ipBefore: "203.0.113.5",
        probeFetch: probe.fetchImpl,
        readyTimeoutMs: 5_000,
        traceTimeoutMs: 1_000,
        maxEndpointAttempts: 4,
        log: (line) => logs.push(line),
      })
      expect(outcome.status).toBe("rotated")
      if (outcome.status !== "rotated") throw new Error("expected rotated outcome")
      expect(outcome.ip_after).toBe("198.51.100.42")
      expect(candidateCalls).toBe(4)
      expect(logs.some((line) => line.includes("[masque] endpoint=162.159.199.1:443 attempt=4/4 identity=fresh"))).toBe(
        true,
      )
      expect(logs.some((line) => line.includes("[masque] rejected ip=203.0.113.5 step=same-ip"))).toBe(true)
      expect(fs.readFileSync(old.savedPath, "utf8")).not.toBe(config)
    } finally {
      await stopMasque(owner)
    }
  }, 30_000)

  test("passes --ipv6 and the custom port to usque for an IPv6 endpoint candidate", async () => {
    const owner = "rotate-ipv6-flag"
    const { dir } = await configureFakeUsque(owner)
    const config = JSON.stringify({
      id: "old-device",
      access_token: "old-token",
      private_key: "",
      endpoint_v4: "162.159.198.2",
      endpoint_v6: "2606:4700:103::2",
      endpoint_h2_v4: "162.159.198.2",
      endpoint_h2_v6: "2606:4700:103::2",
    })
    const old = await startOldMasque(owner, { config, ip: "203.0.113.5" })
    try {
      process.env.LARPCODE_WARP_ENDPOINTS = "[2606:4700:103::3]:8443"
      const probe = makeMasqueProbe({
        owner,
        ip: (port) => (port === old.tunnel.httpPort ? "203.0.113.5" : "2001:db8::42"),
      })
      const outcome = await rotateMasque({
        owner,
        skipDependencies: true,
        ipBefore: "203.0.113.5",
        probeFetch: probe.fetchImpl,
        readyTimeoutMs: 5_000,
        traceTimeoutMs: 1_000,
        maxEndpointAttempts: 1,
      })
      expect(outcome.status).toBe("rotated")
      if (outcome.status !== "rotated") throw new Error("expected rotated outcome")
      expect(outcome.ip_after).toBe("2001:db8::42")
      const records = proxyRecords(dir)
      const freshProxy = records.find((record) => record.args.includes("--ipv6"))
      expect(freshProxy).toBeDefined()
      expect(freshProxy!.args).toContain("--ipv6")
      expect(freshProxy!.args).toContain("--connect-port")
      expect(freshProxy!.args).toContain("8443")
      const written = JSON.parse(freshProxy!.config) as Record<string, unknown>
      expect(written.endpoint_v6).toBe("2606:4700:103::3")
      expect(written.endpoint_v4).toBe("162.159.198.2")
    } finally {
      await stopMasque(owner)
    }
  }, 30_000)

  test("exhausting the rotation endpoint budget reports same-ip and keeps the live tunnel", async () => {
    const owner = "rotate-endpoint-same-ip"
    const { statePath } = await configureFakeUsque(owner)
    const config = JSON.stringify({
      id: "old-device",
      access_token: "old-token",
      private_key: "",
      endpoint_v4: "162.159.198.2",
    })
    const old = await startOldMasque(owner, { config, ip: "203.0.113.5" })
    const oldRecord = readPidRecord(old.pidFile)
    if (!oldRecord) throw new Error("missing old pid record")
    const startedConfig = fs.readFileSync(old.savedPath, "utf8")
    try {
      const probe = makeMasqueProbe({ owner, ip: () => "203.0.113.5" })
      const outcome = await rotateMasque({
        owner,
        skipDependencies: true,
        ipBefore: "203.0.113.5",
        probeFetch: probe.fetchImpl,
        readyTimeoutMs: 5_000,
        traceTimeoutMs: 1_000,
        maxEndpointAttempts: 1,
      })
      expect(outcome).toMatchObject({
        status: "failed",
        step: "same-ip",
        ip_before: "203.0.113.5",
        keptPrevious: true,
      })
      expect(outcome.steps).toContain("register fresh usque identity")
      expect(outcome.steps).toContain("register backup usque identity")
      expect(pidAlive(oldRecord.childPid)).toBe(true)
      expect(readPidRecord(old.pidFile)).toMatchObject({ childPid: oldRecord.childPid })
      expect(fs.readFileSync(old.savedPath, "utf8")).toBe(startedConfig)
      expect(fs.readFileSync(old.cachedPath, "utf8")).toBe(startedConfig)
      expect(registerCalls(statePath)).toBe(2)
    } finally {
      await stopMasque(owner)
    }
  }, 30_000)

  test("verifies a candidate on its own port before stopping the live tunnel and promotes it", async () => {
    const owner = "rotate-blue-green-success"
    const { dir, statePath } = await configureFakeUsque(owner)
    const old = await startOldMasque(owner, { config: "old-config", ip: "203.0.113.5" })
    const oldRecord = readPidRecord(old.pidFile)
    if (!oldRecord) throw new Error("missing old pid record")
    const oldChild = oldRecord.childPid
    try {
      const probe = makeMasqueProbe({
        owner,
        ip: (port) => (port === old.tunnel.httpPort ? "203.0.113.5" : "198.51.100.9"),
      })
      const logs: string[] = []
      const outcome = await rotateMasque({
        owner,
        skipDependencies: true,
        ipBefore: "203.0.113.5",
        probeFetch: probe.fetchImpl,
        readyTimeoutMs: 5_000,
        traceTimeoutMs: 1_000,
        log: (line) => logs.push(line),
      })

      expect(outcome.status).toBe("rotated")
      if (outcome.status !== "rotated") throw new Error("expected rotated outcome")
      const candidate = probe.calls.find((call) => call.freshAlive)
      expect(candidate).toBeDefined()
      const candidatePort = candidate!.port
      // The old tunnel stays alive while the replacement is verified.
      expect(candidatePort).not.toBe(old.tunnel.httpPort)
      expect(candidate!.fixed).toMatchObject({ childPid: oldChild })
      expect(candidate!.fixedAlive).toBe(true)
      expect(candidate!.fresh?.childPid).toBeGreaterThan(0)
      expect(probe.calls.every((call) => call.port === candidatePort)).toBe(true)

      expect(outcome.ip_before).toBe("203.0.113.5")
      expect(outcome.ip_after).toBe("198.51.100.9")
      expect(outcome.steps).toEqual([
        "ip_before=203.0.113.5",
        "register fresh usque identity",
        "stop current tunnel",
        "ip_after=198.51.100.9",
      ])
      expect(logs.some((line) => line.includes("start identity=fresh port="))).toBe(true)

      await waitForExit(oldChild)
      const fixed = readPidRecord(old.pidFile)
      expect(fixed).toMatchObject({
        childPid: candidate!.fresh!.childPid,
        supervisorPid: candidate!.fresh!.supervisorPid,
        kind: "masque",
        command: process.env.LARPCODE_USQUE_BIN,
        configPath: path.join(dir, "usque-config.rotate.fresh.json"),
      })
      expect(aliveRecord(fixed)).toBe(true)
      expect(readPidRecord(path.join(dir, "usque.rotate.fresh.pid"))).toBeUndefined()
      const freshText = fs.readFileSync(path.join(dir, "usque-config.rotate.fresh.json"), "utf8")
      expect(JSON.parse(freshText).identity).toContain(owner)
      expect(fs.readFileSync(old.savedPath, "utf8")).toBe(freshText)
      expect(fs.readFileSync(old.cachedPath, "utf8")).toBe(freshText)
      expect(fs.existsSync(path.join(dir, "usque.rotate.fresh.log"))).toBe(true)
      expect(outcome.tunnel).toMatchObject({
        configPath: path.join(dir, "usque-config.rotate.fresh.json"),
        pidFile: old.pidFile,
        exitIp: "198.51.100.9",
        httpPort: candidatePort,
      })
      const freshProxy = proxyRecords(dir).find((record) => record.pid === candidate!.fresh!.childPid)
      expect(freshProxy).toMatchObject({
        configPath: path.join(dir, "usque-config.rotate.fresh.json"),
        config: freshText,
        port: candidatePort,
      })
      expect(registerCalls(statePath)).toBe(1)

      await stopMasque(owner)
      await waitForExit(candidate!.fresh!.childPid)
      expect(fs.existsSync(old.pidFile)).toBe(false)
      expect(fs.existsSync(path.join(dir, "usque-config.rotate.fresh.json"))).toBe(false)
      expect(fs.existsSync(path.join(dir, "usque.rotate.fresh.log"))).toBe(false)
      expect(fs.readFileSync(old.savedPath, "utf8")).toBe(freshText)
    } finally {
      await stopMasque(owner)
    }
  }, 20_000)

  test("falls back to a backup candidate when the fresh trace fails and keeps the old tunnel until then", async () => {
    const owner = "rotate-blue-green-backup"
    const { dir, statePath } = await configureFakeUsque(owner)
    const old = await startOldMasque(owner, { config: "old-config", ip: "203.0.113.5" })
    const oldRecord = readPidRecord(old.pidFile)
    if (!oldRecord) throw new Error("missing old pid record")
    const oldChild = oldRecord.childPid
    try {
      const probe = makeMasqueProbe({
        owner,
        ip: (port, snapshot) => {
          if (port === old.tunnel.httpPort) return "203.0.113.5"
          if (snapshot.freshAlive) return "fail"
          if (snapshot.backupAlive) return "198.51.100.10"
          return "fail"
        },
      })
      const outcome = await rotateMasque({
        owner,
        skipDependencies: true,
        ipBefore: "203.0.113.5",
        probeFetch: probe.fetchImpl,
        readyTimeoutMs: 5_000,
        traceTimeoutMs: 300,
      })

      expect(outcome.status).toBe("rotated")
      if (outcome.status !== "rotated") throw new Error("expected rotated outcome")
      expect(outcome.ip_before).toBe("203.0.113.5")
      expect(outcome.ip_after).toBe("198.51.100.10")
      expect(outcome.steps).toEqual([
        "ip_before=203.0.113.5",
        "register fresh usque identity",
        "fresh identity failed step=trace error=trace probe failed: simulated trace failure",
        "register backup usque identity",
        "stop current tunnel",
        "ip_after=198.51.100.10",
      ])
      const freshCalls = probe.calls.filter((call) => call.freshAlive)
      const backupCalls = probe.calls.filter((call) => call.backupAlive)
      expect(freshCalls.length).toBeGreaterThanOrEqual(1)
      expect(backupCalls.length).toBeGreaterThanOrEqual(1)
      // The old tunnel is alive during both candidate verification attempts.
      expect(freshCalls.every((call) => call.fixedAlive && call.fixed?.childPid === oldChild)).toBe(true)
      expect(
        backupCalls.every((call) => call.fixedAlive && call.fixed?.childPid === oldChild),
      ).toBe(true)
      // The failed fresh candidate was cleaned up before the backup ran.
      expect(backupCalls.every((call) => !call.freshAlive)).toBe(true)
      const freshChild = freshCalls[0]!.fresh!.childPid
      const backupChild = backupCalls[0]!.backup!.childPid
      expect(pidAlive(freshChild)).toBe(false)
      expect(fs.existsSync(path.join(dir, "usque.rotate.fresh.pid"))).toBe(false)
      expect(fs.existsSync(path.join(dir, "usque-config.rotate.fresh.json"))).toBe(false)
      expect(fs.existsSync(path.join(dir, "usque.rotate.fresh.log"))).toBe(false)

      await waitForExit(oldChild)
      const fixed = readPidRecord(old.pidFile)
      expect(fixed).toMatchObject({
        childPid: backupChild,
        supervisorPid: backupCalls[0]!.backup!.supervisorPid,
        configPath: path.join(dir, "usque-config.rotate.backup.json"),
      })
      expect(aliveRecord(fixed)).toBe(true)
      expect(readPidRecord(path.join(dir, "usque.rotate.backup.pid"))).toBeUndefined()
      const backupText = fs.readFileSync(path.join(dir, "usque-config.rotate.backup.json"), "utf8")
      expect(fs.readFileSync(old.savedPath, "utf8")).toBe(backupText)
      expect(fs.readFileSync(old.cachedPath, "utf8")).toBe(backupText)
      expect(outcome.tunnel).toMatchObject({
        configPath: path.join(dir, "usque-config.rotate.backup.json"),
        pidFile: old.pidFile,
        exitIp: "198.51.100.10",
        httpPort: backupCalls[0]!.port,
      })
      const records = proxyRecords(dir)
      const freshProxy = records.find((record) => record.pid === freshChild)
      const backupProxy = records.find((record) => record.pid === backupChild)
      expect(freshProxy?.configPath).toBe(path.join(dir, "usque-config.rotate.fresh.json"))
      expect(backupProxy).toMatchObject({
        configPath: path.join(dir, "usque-config.rotate.backup.json"),
        config: backupText,
        port: backupCalls[0]!.port,
      })
      expect(freshProxy?.config).not.toBe(backupText)
      expect(registerCalls(statePath)).toBe(2)

      await stopMasque(owner)
      await waitForExit(backupChild)
      expect(fs.existsSync(path.join(dir, "usque-config.rotate.backup.json"))).toBe(false)
    } finally {
      await stopMasque(owner)
    }
  }, 20_000)

  test("keeps the live tunnel, pid record, and stable configs when every candidate fails", async () => {
    const owner = "rotate-blue-green-all-fail"
    const { dir, statePath } = await configureFakeUsque(owner)
    const old = await startOldMasque(owner, { config: "old-config", ip: "203.0.113.5" })
    const oldRecord = readPidRecord(old.pidFile)
    if (!oldRecord) throw new Error("missing old pid record")
    const oldChild = oldRecord.childPid
    try {
      const probe = makeMasqueProbe({
        owner,
        ip: (port) => (port === old.tunnel.httpPort ? "203.0.113.5" : "fail"),
      })
      const outcome = await rotateMasque({
        owner,
        skipDependencies: true,
        ipBefore: "203.0.113.5",
        probeFetch: probe.fetchImpl,
        readyTimeoutMs: 5_000,
        traceTimeoutMs: 300,
      })
      expect(outcome.status).toBe("failed")
      if (outcome.status !== "failed") throw new Error("expected failed outcome")
      expect(outcome.step).toBe("trace")
      expect(outcome.error).toBe("trace probe failed: simulated trace failure")
      expect(outcome.ip_before).toBe("203.0.113.5")
      expect(outcome.keptPrevious).toBe(true)
      expect(outcome.steps).toEqual([
        "ip_before=203.0.113.5",
        "register fresh usque identity",
        "fresh identity failed step=trace error=trace probe failed: simulated trace failure",
        "register backup usque identity",
        "backup identity failed step=trace error=trace probe failed: simulated trace failure",
      ])
      const freshCalls = probe.calls.filter((call) => call.freshAlive)
      const backupCalls = probe.calls.filter((call) => call.backupAlive)
      expect(freshCalls.length).toBeGreaterThanOrEqual(1)
      expect(backupCalls.length).toBeGreaterThanOrEqual(1)
      expect(probe.calls.every((call) => call.fixedAlive && call.fixed?.childPid === oldChild)).toBe(true)

      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(pidAlive(oldChild)).toBe(true)
      expect(readPidRecord(old.pidFile)).toMatchObject({
        childPid: oldChild,
        supervisorPid: oldRecord.supervisorPid,
        configPath: old.savedPath,
      })
      expect(fs.readFileSync(old.savedPath, "utf8")).toBe("old-config")
      expect(fs.readFileSync(old.cachedPath, "utf8")).toBe("old-config")
      for (const name of [
        "usque.rotate.fresh.pid",
        "usque.rotate.fresh.log",
        "usque-config.rotate.fresh.json",
        "usque.rotate.backup.pid",
        "usque.rotate.backup.log",
        "usque-config.rotate.backup.json",
        "usque-config.fresh.json",
        "usque-config.backup.json",
      ]) {
        expect(fs.existsSync(path.join(dir, name)), name).toBe(false)
      }
      expect(registerCalls(statePath)).toBe(2)
      const records = proxyRecords(dir)
      expect(records.find((record) => record.pid === oldChild)).toMatchObject({
        configPath: old.savedPath,
        config: "old-config",
        port: old.tunnel.httpPort,
      })
      const surviving = records.filter((record) => pidAlive(record.pid))
      expect(surviving.map((record) => record.pid)).toEqual([oldChild])
    } finally {
      await stopMasque(owner)
    }
  }, 20_000)

  test("cancelling after a candidate trace succeeds rejects the candidate and keeps the old tunnel", async () => {
    const owner = "rotate-blue-green-cancel"
    const { dir, statePath } = await configureFakeUsque(owner)
    const old = await startOldMasque(owner, { config: "old-config", ip: "203.0.113.5" })
    const oldRecord = readPidRecord(old.pidFile)
    if (!oldRecord) throw new Error("missing old pid record")
    const oldChild = oldRecord.childPid
    try {
      let cancelled = false
      const probe = makeMasqueProbe({
        owner,
        ip: (port) => {
          if (port === old.tunnel.httpPort) return "203.0.113.5"
          cancelled = true
          return "198.51.100.9"
        },
      })
      const outcome = await rotateMasque({
        owner,
        skipDependencies: true,
        ipBefore: "203.0.113.5",
        probeFetch: probe.fetchImpl,
        cancelled: () => cancelled,
        readyTimeoutMs: 5_000,
        traceTimeoutMs: 1_000,
      })
      expect(outcome).toMatchObject({
        status: "failed",
        step: "cancelled",
        error: "WARP rotation was cancelled",
        ip_before: "203.0.113.5",
        keptPrevious: true,
      })
      expect(outcome.steps).toEqual(["ip_before=203.0.113.5", "register fresh usque identity"])
      const candidate = probe.calls.find((call) => call.freshAlive)
      expect(candidate).toBeDefined()
      const freshChild = candidate!.fresh!.childPid
      await waitForExit(freshChild)
      expect(pidAlive(oldChild)).toBe(true)
      expect(readPidRecord(old.pidFile)).toMatchObject({
        childPid: oldChild,
        supervisorPid: oldRecord.supervisorPid,
        configPath: old.savedPath,
      })
      expect(fs.readFileSync(old.savedPath, "utf8")).toBe("old-config")
      expect(fs.readFileSync(old.cachedPath, "utf8")).toBe("old-config")
      for (const name of [
        "usque.rotate.fresh.pid",
        "usque.rotate.fresh.log",
        "usque-config.rotate.fresh.json",
        "usque.rotate.backup.pid",
        "usque.rotate.backup.log",
        "usque-config.rotate.backup.json",
      ]) {
        expect(fs.existsSync(path.join(dir, name)), name).toBe(false)
      }
      expect(registerCalls(statePath)).toBe(1)
    } finally {
      await stopMasque(owner)
    }
  }, 20_000)

  test("restores from the saved config when the old tunnel is dead and reports when that restore also fails", async () => {
    const owner = "rotate-blue-green-restore-fail"
    const { dir, statePath } = await configureFakeUsque(owner, { plan: "ok,fail" })
    const savedPath = path.join(dir, helpers.CONFIG_FILE)
    const cachedPath = path.join(dir, helpers.CACHED_CONFIG_FILE)
    fs.writeFileSync(savedPath, "old-config")
    fs.writeFileSync(cachedPath, "old-config")
    const dead = spawnSleeper()
    await waitForSpawn(dead)
    const deadPid = dead.pid!
    await new Promise<void>((resolve) => {
      dead.once("exit", () => resolve())
      dead.kill()
    })
    const pidFile = path.join(dir, "usque.pid")
    writePidRecord(pidFile, {
      childPid: deadPid,
      configPath: savedPath,
      command: process.env.LARPCODE_USQUE_BIN ?? "usque",
      kind: "masque",
    })
    try {
      const probe = makeMasqueProbe({ owner, ip: () => "fail" })
      const outcome = await rotateMasque({
        owner,
        skipDependencies: true,
        ipBefore: "203.0.113.5",
        probeFetch: probe.fetchImpl,
        readyTimeoutMs: 5_000,
        traceTimeoutMs: 300,
      })
      expect(outcome.status).toBe("failed")
      if (outcome.status !== "failed") throw new Error("expected failed outcome")
      expect(outcome.ip_before).toBe("203.0.113.5")
      expect(outcome.keptPrevious).toBeUndefined()
      expect(outcome.steps).toContain("register fresh usque identity")
      expect(outcome.steps.some((line) => line.startsWith("fresh identity failed step=trace"))).toBe(true)
      expect(outcome.steps).toContain("register backup usque identity")
      expect(outcome.steps.some((line) => line.startsWith("backup register failed step=register"))).toBe(true)
      expect(outcome.steps).toContain("restore previous identity")
      expect(outcome.steps.some((line) => line.startsWith("previous identity failed step=trace"))).toBe(true)
      expect(outcome.steps).not.toContain("stop current tunnel")
      expect(readPidRecord(pidFile)).toBeUndefined()
      expect(fs.existsSync(pidFile)).toBe(false)
      expect(fs.readFileSync(savedPath, "utf8")).toBe("old-config")
      expect(fs.readFileSync(cachedPath, "utf8")).toBe("old-config")
      expect(registerCalls(statePath)).toBe(2)
      // Candidate fresh ran, the backup registration failed, then the saved
      // config restore ran on its own port.
      expect(probe.calls.some((call) => call.freshAlive)).toBe(true)
      expect(probe.calls.every((call) => !call.backupAlive)).toBe(true)
      expect(
        probe.calls.some(
          (call) => !call.freshAlive && call.fixedAlive && call.fixed?.configPath === savedPath,
        ),
      ).toBe(true)
    } finally {
      await stopMasque(owner)
    }
  }, 20_000)

  test("cleans stale candidates without deleting files adopted by the live tunnel", async () => {
    const owner = "rotate-stale-candidates"
    const { dir } = await configureFakeUsque(owner)
    const old = await startOldMasque(owner, { config: "old-config", ip: "203.0.113.5" })
    const oldRecord = readPidRecord(old.pidFile)
    if (!oldRecord) throw new Error("missing old pid record")
    const stale = spawnSleeper()
    await waitForSpawn(stale)
    const stalePid = stale.pid!
    const freshConfig = path.join(dir, "usque-config.rotate.fresh.json")
    const freshLog = path.join(dir, "usque.rotate.fresh.log")
    const backupConfig = path.join(dir, "usque-config.rotate.backup.json")
    const backupLog = path.join(dir, "usque.rotate.backup.log")
    try {
      // Adopted live candidate file: referenced by the live fixed pid record.
      fs.writeFileSync(freshConfig, "old-config")
      fs.writeFileSync(freshLog, "adopted log")
      writePidRecord(old.pidFile, { ...oldRecord, configPath: freshConfig })
      // Live stale backup candidate from an interrupted rotation.
      writePidRecord(path.join(dir, "usque.rotate.backup.pid"), {
        childPid: stalePid,
        configPath: backupConfig,
        command: "usque",
        kind: "masque",
      })
      fs.writeFileSync(backupConfig, "stale-backup")
      fs.writeFileSync(backupLog, "stale log")
      // Even a dead leftover record for the adopted tag must not delete its files.
      writePidRecord(path.join(dir, "usque.rotate.fresh.pid"), {
        childPid: 999_999_999,
        configPath: freshConfig,
        command: "usque",
        kind: "masque",
      })

      process.env.FAKE_USQUE_PLAN = "fail"
      const outcome = await rotateMasque({
        owner,
        skipDependencies: true,
        ipBefore: "203.0.113.5",
        probeFetch: makeMasqueProbe({ owner, ip: () => "fail" }).fetchImpl,
        readyTimeoutMs: 5_000,
        traceTimeoutMs: 1_000,
      })
      expect(outcome).toMatchObject({
        status: "failed",
        step: "register",
        keptPrevious: true,
      })
      // Stale backup candidate was stopped and cleaned.
      await waitForExit(stalePid)
      expect(fs.existsSync(backupConfig)).toBe(false)
      expect(fs.existsSync(backupLog)).toBe(false)
      expect(fs.existsSync(path.join(dir, "usque.rotate.backup.pid"))).toBe(false)
      // Adopted fresh candidate files stay while the live tunnel references them.
      expect(fs.existsSync(freshConfig)).toBe(true)
      expect(fs.existsSync(freshLog)).toBe(true)
      expect(fs.readFileSync(freshConfig, "utf8")).toBe("old-config")
      expect(pidAlive(oldRecord.childPid)).toBe(true)
      expect(readPidRecord(old.pidFile)).toMatchObject({
        childPid: oldRecord.childPid,
        configPath: freshConfig,
      })
    } finally {
      try {
        stale.kill()
      } catch {
        /* already exited */
      }
      await stopMasque(owner)
    }
  }, 20_000)

  test("retries a transient 1015 registration failure and persists the recovered identity", async () => {
    const owner = "rotate-soft-1015"
    const { dir, statePath } = await configureFakeUsque(owner, { plan: "1015,ok" })
    const logs: string[] = []
    try {
      const probe = makeMasqueProbe({ owner, ip: () => "198.51.100.20" })
      const setup = await setupMasque({
        owner,
        skipDependencies: true,
        probeFetch: probe.fetchImpl,
        readyTimeoutMs: 5_000,
        traceTimeoutMs: 1_000,
        log: (line) => logs.push(line),
      })
      expect(setup.ok).toBe(true)
      if (!setup.ok) throw new Error(`expected setup success: ${setup.step}: ${setup.error}`)
      expect(registerCalls(statePath)).toBe(2)
      expect(logs).toContain("[masque] register soft rate-limit attempt=1/3")
      expect(logs).toContain("[masque] usque register retry=1/2")
      expect(fs.existsSync(path.join(dir, "registration-backoff.json"))).toBe(false)
      const savedText = fs.readFileSync(path.join(dir, helpers.CONFIG_FILE), "utf8")
      expect(JSON.parse(savedText).identity).toContain(owner)
      expect(fs.readFileSync(path.join(dir, helpers.CACHED_CONFIG_FILE), "utf8")).toBe(savedText)
      expect(setup.tunnel.configPath).toBe(path.join(dir, helpers.CACHED_CONFIG_FILE))
      expect(readPidRecord(setup.tunnel.pidFile)).toMatchObject({
        configPath: path.join(dir, helpers.CACHED_CONFIG_FILE),
        childPid: expect.any(Number),
      })
      expect(setup.tunnel.exitIp).toBe("198.51.100.20")
    } finally {
      await stopMasque(owner)
    }
  }, 20_000)
})
