import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { spawn, type ChildProcess } from "node:child_process"
import { createPrivateKey, createPublicKey } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  ROTATION_ENDPOINT_ATTEMPTS,
  WARP_VERSIONS,
  WGCF_API_VERSION,
  generateWireGuardKeyPair,
  parseTrace,
  parseWgcfAccount,
  rotateWgcfAccountKey,
  updateWgcfAccountPrivateKey,
  portTaken,
  probeWarpReadyz,
  probeWarpTrace,
  randomCredential,
  renderWireproxyConfig,
  restoredWarpRotation,
  rotateWarp,
  setupWarp,
  stopWarp,
  waitForWarpTrace,
  warpHandshakeSeen,
  warpHandshakeTimedOut,
  warpHandshakeUnanswered,
  warpIdentityRejection,
  warpRotationStatus,
  warpStateDir,
  wgcfRegisterFailureMessage,
  wireproxyRunArgs,
  wireproxyTestArgs,
} from "../src/larpcode-warp.js"
import {
  readPidRecord,
  runSupervisor,
  supervisorSpecFromArgv,
  writePidRecord,
} from "../src/larpcode-egress-supervisor.js"
import { burnIp, clearBurnedIps } from "../src/larpcode-egress-history.js"
import { larpcodeDataDir } from "../src/larpcode-egress-state.js"

// Under `bun test`, Bun.main is this test file. When the egress supervisor
// re-executes it with --egress-supervisor=..., run the real supervisor before
// any test registrations and exit with the child's result.
const activeSupervisorSpec = supervisorSpecFromArgv(process.argv)
if (activeSupervisorSpec) process.exit(await runSupervisor(activeSupervisorSpec))

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-warp-test-"))
const envKeys = [
  "XDG_DATA_HOME",
  "LARPCODE_WIREPROXY_BIN",
  "LARPCODE_WGCF_BIN",
  "LARPCODE_EGRESS_OWNER",
  "LARPCODE_WARP_ENDPOINTS",
  "LARPCODE_WARP_UPSTREAM_PROXY",
  "FAKE_WARP_STATE",
  "FAKE_WARP_REGISTER_PLAN",
  "FAKE_WARP_TAG",
  "FAKE_WARP_PROXY_RECORDS",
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
  delete process.env.LARPCODE_WIREPROXY_BIN
  delete process.env.LARPCODE_WGCF_BIN
  delete process.env.LARPCODE_EGRESS_OWNER
  delete process.env.LARPCODE_WARP_ENDPOINTS
  delete process.env.LARPCODE_WARP_UPSTREAM_PROXY
  delete process.env.FAKE_WARP_STATE
  delete process.env.FAKE_WARP_REGISTER_PLAN
  delete process.env.FAKE_WARP_TAG
  delete process.env.FAKE_WARP_PROXY_RECORDS
})

describe("WARP profile and wireproxy config", () => {
  test("detects the handshake response and treats a failed handshake without a response as unanswered", () => {
    expect(warpHandshakeSeen("DEBUG peer - Received handshake response\n")).toBe(true)
    expect(warpHandshakeSeen("DEBUG peer - Sending handshake initiation\n")).toBe(false)
    expect(warpHandshakeUnanswered("DEBUG peer - Handshake did not complete after 5 seconds, retrying (try 2)\n")).toBe(
      true,
    )
    expect(
      warpHandshakeUnanswered(
        "DEBUG peer - Handshake did not complete after 5 seconds\nDEBUG peer - Received handshake response\n",
      ),
    ).toBe(false)
    expect(warpHandshakeUnanswered("DEBUG peer - Sending handshake initiation\n")).toBe(false)
  })

  test("treats a missed handshake as unanswered only after the retry grace window", () => {
    const missed = "DEBUG peer - Handshake did not complete after 5 seconds, retrying (try 2)\n"
    expect(warpHandshakeTimedOut(missed, 4_900)).toBe(false)
    expect(warpHandshakeTimedOut(missed, 5_001)).toBe(true)
    expect(
      warpHandshakeTimedOut(`${missed}DEBUG peer - Received handshake response\n`, 9_000),
    ).toBe(false)
    expect(warpHandshakeTimedOut("DEBUG peer - Sending handshake initiation\n", 9_000)).toBe(false)
  })

  test("detects wireproxy listener port conflicts from Unix and Windows text", () => {
    expect(portTaken("listen tcp 127.0.0.1:40001: bind: address already in use")).toBe(true)
    expect(
      portTaken("bind: Only one usage of each socket address (protocol/network address/port) is normally permitted."),
    ).toBe(true)
    expect(portTaken("Handshake did not complete after 5 seconds")).toBe(false)
  })

  test("renders loopback-only [http] and [Socks5] listeners with distinct ports and credentials", () => {
    const config = renderWireproxyConfig({
      profilePath: "/state/wgcf-profile.conf",
      httpPort: 41001,
      socksPort: 41002,
      httpUsername: "http-user",
      httpPassword: "http-pass",
      socksUsername: "socks-user",
      socksPassword: "socks-pass",
    })
    expect(config).toBe(
      [
        "WGConfig = /state/wgcf-profile.conf",
        "[http]",
        "BindAddress = 127.0.0.1:41001",
        "Username = http-user",
        "Password = http-pass",
        "[Socks5]",
        "BindAddress = 127.0.0.1:41002",
        "Username = socks-user",
        "Password = socks-pass",
        "",
      ].join("\n"),
    )
    expect(config).not.toContain("0.0.0.0")
    expect(config).not.toContain("::")
  })

  test("config test uses -n and never starts a SOCKS-only or daemonized tunnel", () => {
    expect(wireproxyTestArgs("/state/wireproxy.conf")).toEqual(["-c", "/state/wireproxy.conf", "-n"])
    expect(wireproxyTestArgs("/state/wireproxy.conf")).not.toContain("-s")
    expect(wireproxyTestArgs("/state/wireproxy.conf")).not.toContain("-d")
    expect(wireproxyRunArgs("/state/wireproxy.conf", 41003)).toEqual([
      "-c",
      "/state/wireproxy.conf",
      "-i",
      "127.0.0.1:41003",
    ])
    expect(wireproxyRunArgs("/state/wireproxy.conf", 41003)).not.toContain("-s")
    expect(wireproxyRunArgs("/state/wireproxy.conf", 41003)).not.toContain("-d")
    expect(WARP_VERSIONS).toEqual({ wireproxy: "1.1.3", wgcf: "2.3.1" })
  })

  test("randomCredential produces unique 24-character base64url tokens", () => {
    const tokens = new Set(Array.from({ length: 32 }, () => randomCredential()))
    expect(tokens.size).toBe(32)
    for (const token of tokens) {
      expect(token).toMatch(/^[A-Za-z0-9_-]{24}$/)
    }
  })

  test("reports wgcf HTTPS interception without mislabeling it as a Cloudflare rate limit", () => {
    const detail =
      'failed to send request: Post "https://api.cloudflareclient.com/v0a4471/reg": http: server gave HTTP response to HTTPS client'
    const message = wgcfRegisterFailureMessage(1, detail)
    expect(message).toContain("wgcf register failed (1)")
    expect(message).toContain("plain HTTP response")
    expect(message).not.toMatch(/rate-limit/i)
    expect(wgcfRegisterFailureMessage(1, "HTTP 429 Too Many Requests")).toContain(
      "Cloudflare is rate-limiting registrations",
    )
  })
})

describe("WARP readiness and trace probes", () => {
  test("parseTrace reads ip and warp from CRLF or LF trace output", () => {
    expect(parseTrace("fl=1\nh=www.cloudflare.com\nip=203.0.113.7\nwarp=on\n")).toEqual({
      ip: "203.0.113.7",
      warp: "on",
    })
    expect(parseTrace("ip=198.51.100.2\r\nwarp=off\r\n")).toEqual({ ip: "198.51.100.2", warp: "off" })
    expect(parseTrace("")).toEqual({ ip: undefined, warp: undefined })
  })

  test("probeWarpReadyz requires HTTP 200 on loopback with proxy disabled", async () => {
    const calls: Array<{ url: string; init: Record<string, unknown> }> = []
    const ok = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init: init as Record<string, unknown> })
      return new Response("ok", { status: 200 })
    }) as unknown as typeof fetch
    expect(await probeWarpReadyz(41003, 500, ok)).toBe(true)
    expect(calls[0]?.url).toBe("http://127.0.0.1:41003/readyz")
    expect(calls[0]?.init).toMatchObject({ proxy: false })

    const notReady = (async () => new Response("nope", { status: 503 })) as unknown as typeof fetch
    expect(await probeWarpReadyz(41003, 500, notReady)).toBe(false)

    const offline = (async () => {
      throw new Error("ECONNREFUSED")
    }) as unknown as typeof fetch
    expect(await probeWarpReadyz(41003, 500, offline)).toBe(false)
  })

  test("probeWarpTrace requires warp=on and an exit IP through the HTTP proxy", async () => {
    const calls: Array<{ url: string; init: Record<string, unknown> }> = []
    const respond = (body: string, status = 200) =>
      (async (url: string, init?: RequestInit) => {
        calls.push({ url, init: init as Record<string, unknown> })
        return new Response(body, { status })
      }) as unknown as typeof fetch

    const proxy = "http://user:pass@127.0.0.1:41001"
    expect(await probeWarpTrace(proxy, 500, respond("ip=203.0.113.9\nwarp=on\n"))).toEqual({
      ok: true,
      ip: "203.0.113.9",
      warpOn: true,
    })
    expect(calls[0]?.url).toBe("https://www.cloudflare.com/cdn-cgi/trace")
    expect(calls[0]?.init).toMatchObject({ proxy, redirect: "follow" })

    expect(await probeWarpTrace(proxy, 500, respond("ip=203.0.113.9\nwarp=off\n"))).toEqual({
      ok: false,
      error: "Tunnel is up but Cloudflare reports warp=off",
      warp: "off",
      ip: "203.0.113.9",
    })
    expect(await probeWarpTrace(proxy, 500, respond("ip=203.0.113.9\nwarp=plus\n"))).toMatchObject({
      ok: false,
      warp: "plus",
      ip: "203.0.113.9",
    })
    expect(await probeWarpTrace(proxy, 500, respond("warp=on\n"))).toEqual({
      ok: false,
      error: "Tunnel trace did not report an exit IP",
      warp: "on",
    })
    expect(await probeWarpTrace(proxy, 500, respond("error", 502))).toEqual({
      ok: false,
      error: "trace returned HTTP 502",
    })
    const offline = (async () => {
      throw new Error("proxy refused")
    }) as unknown as typeof fetch
    expect(await probeWarpTrace(proxy, 500, offline)).toEqual({
      ok: false,
      error: "trace probe failed: proxy refused",
    })
    const timedOut = (async () => {
      throw new DOMException("The operation timed out.", "TimeoutError")
    }) as unknown as typeof fetch
    expect(await probeWarpTrace(proxy, 500, timedOut)).toEqual({
      ok: false,
      error: "trace probe timed out",
    })
    const timedOutMessage = (async () => {
      throw new Error("The operation timed out.")
    }) as unknown as typeof fetch
    expect(await probeWarpTrace(proxy, 500, timedOutMessage)).toEqual({
      ok: false,
      error: "trace probe timed out",
    })
  })

  test("waitForWarpTrace retries transient failures until the tunnel carries warp=on traffic", async () => {
    let attempts = 0
    const flaky = (async () => {
      attempts += 1
      if (attempts < 3) return new Response("error", { status: 502 })
      return new Response("ip=203.0.113.12\nwarp=on\n", { status: 200 })
    }) as unknown as typeof fetch
    expect(
      await waitForWarpTrace("http://127.0.0.1:41001", 1_000, flaky, { retryDelayMs: 5, attemptTimeoutMs: 100 }),
    ).toEqual({ ok: true, ip: "203.0.113.12", warpOn: true })
    expect(attempts).toBe(3)

    const failing = (async () => new Response("error", { status: 502 })) as unknown as typeof fetch
    expect(
      await waitForWarpTrace("http://127.0.0.1:41001", 40, failing, { retryDelayMs: 5, attemptTimeoutMs: 20 }),
    ).toEqual({ ok: false, error: "trace returned HTTP 502" })
  })

  test("waitForWarpTrace logs attempts and stops promptly when cancelled", async () => {
    let attempts = 0
    const log: string[] = []
    const failing = (async () => {
      attempts += 1
      return new Response("error", { status: 502 })
    }) as unknown as typeof fetch
    expect(
      await waitForWarpTrace("http://127.0.0.1:41001", 500, failing, {
        retryDelayMs: 5,
        attemptTimeoutMs: 20,
        log: (line) => log.push(line),
        cancelled: () => attempts >= 2,
      }),
    ).toEqual({ ok: false, error: "trace probe cancelled" })
    expect(attempts).toBe(2)
    expect(log.some((line) => line.includes("[trace] start"))).toBeTrue()
    expect(log.some((line) => line.includes("[trace] attempt=2 failed error=trace returned HTTP 502"))).toBeTrue()
    expect(log.some((line) => line.includes("[trace] cancelled attempts=2"))).toBeTrue()
  })
})

describe("WARP rotation classification", () => {
  test.each([
    ["rotated", "203.0.113.10", "203.0.113.20"],
    ["same_ip", "203.0.113.10", "203.0.113.10"],
    ["rotated", "2a09:bac5:509:2e6::4a:6f", "2a09:bac5:50a:36e6::578:6"],
    ["same_ip", "2a09:bac5:509:2e6::4a:6f", "2a09:bac5:509:2e6::4a:8e"],
    ["unverified", null, "203.0.113.20"],
    ["unverified", "203.0.113.10", null],
    ["unverified", undefined, undefined],
  ] as const)("classifies %s for %s -> %s", (expected, before, after) => {
    expect(warpRotationStatus(before, after)).toBe(expected)
  })

  test("rejects the same IPv6 /64, burned /64 prefixes, and burned IPv4 addresses", () => {
    const now = Date.UTC(2026, 11, 22, 10, 0, 0)
    try {
      expect(
        warpIdentityRejection("2a09:bac5:509:2e6::4a:6f", "2a09:bac5:509:2e6::4a:8e", { now }),
      ).toMatchObject({ step: "same-ip" })
      expect(
        warpIdentityRejection("2a09:bac5:509:2e6::4a:6f", "2a09:bac5:50a:36e6::578:6", { now }),
      ).toBeUndefined()

      burnIp("2a09:bac5:50a:36e6::578:6", "quota limit", "warp", now)
      expect(
        warpIdentityRejection("2a09:bac5:509:2e6::4a:6f", "2a09:bac5:50a:36e6::578:99", { now }),
      ).toMatchObject({ step: "burned" })
      expect(
        warpIdentityRejection(null, "2a09:bac5:50a:36e6::578:99", { now }),
      ).toMatchObject({ step: "burned" })

      burnIp("203.0.113.9", "quota limit", "warp", now)
      expect(warpIdentityRejection("203.0.113.5", "203.0.113.9", { now })).toMatchObject({ step: "burned" })
    } finally {
      clearBurnedIps()
    }
  })
})

describe("WARP rotation failure honesty", () => {
  test("reports failed registration without claiming a new IP and keeps ip_before", async () => {
    const dir = path.join(larpcodeDataDir(), "egress", "owner-fail", "warp")
    fs.mkdirSync(dir, { recursive: true })
    const fakeWireproxy = path.join(root, "wireproxy.exe")
    const fakeWgcf = path.join(root, "wgcf.exe")
    fs.writeFileSync(fakeWireproxy, "not an executable")
    fs.writeFileSync(fakeWgcf, "not an executable")
    process.env.LARPCODE_WIREPROXY_BIN = fakeWireproxy
    process.env.LARPCODE_WGCF_BIN = fakeWgcf

    const outcome = await rotateWarp({
      owner: "owner-fail",
      ipBefore: "203.0.113.55",
      skipDependencies: true,
      log: () => undefined,
      readyTimeoutMs: 500,
      traceTimeoutMs: 500,
    })
    expect(outcome.status).toBe("failed")
    if (outcome.status !== "failed") throw new Error("expected failed outcome")
    expect(outcome.step).toBe("register")
    expect(outcome.ip_before).toBe("203.0.113.55")
    expect(outcome.steps[0]).toBe("ip_before=203.0.113.55")
    expect(outcome.steps).toContain("register fresh wgcf identity")
    expect(outcome.steps).not.toContain("stop current tunnel")
    expect(outcome.steps.some((line) => line.startsWith("register failed step=register"))).toBe(true)
    expect(outcome.steps.some((line) => line.startsWith("ip_after="))).toBe(false)
    expect(outcome.error).toContain("wgcf register failed")
    expect(outcome.keptPrevious).toBeUndefined()
  })

  test("keeps the live tunnel running when fresh registration fails before rotation stops it", async () => {
    const dir = path.join(larpcodeDataDir(), "egress", "owner-live", "warp")
    fs.mkdirSync(dir, { recursive: true })
    const fakeWireproxy = path.join(root, "wireproxy-live.exe")
    const fakeWgcf = path.join(root, "wgcf-live.exe")
    fs.writeFileSync(fakeWireproxy, "not an executable")
    fs.writeFileSync(fakeWgcf, "not an executable")
    process.env.LARPCODE_WIREPROXY_BIN = fakeWireproxy
    process.env.LARPCODE_WGCF_BIN = fakeWgcf
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      windowsHide: true,
    })
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", () => resolve())
        child.once("error", reject)
      })
      fs.writeFileSync(
        path.join(dir, "wireproxy.pid"),
        JSON.stringify({
          childPid: child.pid,
          command: fakeWireproxy,
          configPath: path.join(dir, "wireproxy.conf"),
        }),
      )
      const outcome = await rotateWarp({
        owner: "owner-live",
        ipBefore: "203.0.113.55",
        skipDependencies: true,
        log: () => undefined,
        readyTimeoutMs: 500,
        traceTimeoutMs: 500,
      })
      expect(outcome.status).toBe("failed")
      if (outcome.status !== "failed") throw new Error("expected failed outcome")
      expect(outcome.keptPrevious).toBe(true)
      expect(outcome.tunnel).toBeUndefined()
      expect(outcome.steps).not.toContain("stop current tunnel")
      expect(() => process.kill(child.pid!, 0)).not.toThrow()
    } finally {
      try {
        child.kill()
      } catch {
        /* already exited */
      }
    }
  })

  test("rotation cancelled before registering stops immediately", async () => {
    const dir = path.join(larpcodeDataDir(), "egress", "owner-cancel", "warp")
    fs.mkdirSync(dir, { recursive: true })
    const fakeWireproxy = path.join(root, "wireproxy-cancel.exe")
    const fakeWgcf = path.join(root, "wgcf-cancel.exe")
    fs.writeFileSync(fakeWireproxy, "not an executable")
    fs.writeFileSync(fakeWgcf, "not an executable")
    process.env.LARPCODE_WIREPROXY_BIN = fakeWireproxy
    process.env.LARPCODE_WGCF_BIN = fakeWgcf

    const outcome = await rotateWarp({
      owner: "owner-cancel",
      ipBefore: "203.0.113.55",
      skipDependencies: true,
      log: () => undefined,
      cancelled: () => true,
    })
    expect(outcome).toMatchObject({
      status: "failed",
      step: "cancelled",
      error: "WARP rotation was cancelled",
      ip_before: "203.0.113.55",
    })
    expect(outcome.steps).toEqual(["ip_before=203.0.113.55"])
  })
})

describe("WARP same-registration key rotation", () => {
  const accountToml = [
    "# saved account",
    'device_id = "device-123"',
    'access_token = "token-abc"',
    'private_key = "old-private-key"',
    "",
  ].join("\r\n")

  const savedAccountToml = accountToml

  const fakeResponse = (body: string, status = 200) =>
    new Response(body, { status, headers: { "content-type": "application/json" } })

  test("parses wgcf account fields from quoted and bare TOML values", () => {
    expect(parseWgcfAccount(accountToml)).toEqual({
      deviceId: "device-123",
      accessToken: "token-abc",
      privateKey: "old-private-key",
    })
    expect(
      parseWgcfAccount("device_id = bare-id\naccess_token = 'single-token'\nprivate_key = bare-key\n"),
    ).toEqual({
      deviceId: "bare-id",
      accessToken: "single-token",
      privateKey: "bare-key",
    })
    expect(parseWgcfAccount("device_id = \"only-device\"\n")).toBeUndefined()
    expect(parseWgcfAccount("")).toBeUndefined()
  })

  test("replaces only private_key while preserving CRLF, comments, and other values", () => {
    const updated = updateWgcfAccountPrivateKey(accountToml, "new-private-key")
    expect(updated).toBe(accountToml.replace('"old-private-key"', '"new-private-key"'))
    expect(updated).toContain("\r\n")
    expect(updated).toContain("# saved account")
    expect(parseWgcfAccount(updated!)?.deviceId).toBe("device-123")
    expect(updateWgcfAccountPrivateKey("device_id = \"x\"\r\n", "key")).toBeUndefined()
  })

  test("generates a valid X25519 key pair", () => {
    const pair = generateWireGuardKeyPair()
    const decode = (value: string) =>
      Buffer.from(value.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""), "base64url")
    expect(decode(pair.privateKey)).toHaveLength(32)
    expect(decode(pair.publicKey)).toHaveLength(32)
    const toBase64Url = (value: string) => value.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
    const priv = createPrivateKey({
      key: {
        kty: "OKP",
        crv: "X25519",
        d: toBase64Url(pair.privateKey),
        x: toBase64Url(pair.publicKey),
      },
      format: "jwk",
    })
    const pub = createPublicKey(priv).export({ format: "jwk" }) as { x?: string }
    expect(Buffer.from(pub.x ?? "", "base64url").toString("base64")).toBe(pair.publicKey)
    expect(generateWireGuardKeyPair().privateKey).not.toBe(pair.privateKey)
  })

  test("PATCHes the existing device registration and updates the saved account", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      return fakeResponse(JSON.stringify({ success: true, result: {} }))
    }) as unknown as typeof fetch
    const logs: string[] = []
    const result = await rotateWgcfAccountKey(accountToml, {
      fetchImpl,
      log: (line) => logs.push(line),
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected rotation to succeed")
    expect(result.privateKey).not.toBe("old-private-key")
    expect(result.accountText).toBe(accountToml.replace('"old-private-key"', `"${result.privateKey}"`))
    expect(result.accountText).toContain("\r\n")
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(`https://api.cloudflareclient.com/${WGCF_API_VERSION}/reg/device-123`)
    expect(calls[0]!.init?.method).toBe("PATCH")
    const headers = new Headers(calls[0]!.init?.headers)
    expect(headers.get("authorization")).toBe("Bearer token-abc")
    expect(headers.get("user-agent")).toBe("1.1.1.1/6.38.9-5641 (Android 16.0.0)")
    expect(headers.get("cf-client-version")).toBe("a-6.38.9-5641")
    expect(headers.get("content-type")).toBe("application/json")
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      key: result.publicKey,
      key_type: "curve25519",
      tunnel_type: "wireguard",
    })
    expect(logs.some((line) => line.includes("PATCH device key"))).toBe(true)
  })

  test("leaves the account unchanged and reports the failure on HTTP errors or rejections", async () => {
    const httpFailure = (async () => fakeResponse("device not found", 404)) as unknown as typeof fetch
    const failed = await rotateWgcfAccountKey(accountToml, { fetchImpl: httpFailure })
    expect(failed).toMatchObject({ ok: false, step: "key-rotate" })
    if (failed.ok) throw new Error("expected failure")
    expect(failed.error).toContain("HTTP 404")
    expect("accountText" in failed).toBe(false)

    const rejected = (async () =>
      fakeResponse(JSON.stringify({ success: false, errors: [{ message: "bad key" }] }), 200)) as unknown as typeof fetch
    const rejectedResult = await rotateWgcfAccountKey(accountToml, { fetchImpl: rejected })
    expect(rejectedResult).toMatchObject({ ok: false, step: "key-rotate" })
    if (!rejectedResult.ok) expect(rejectedResult.error).toContain("rejected")
  })

  test("rejects malformed accounts and pre-cancelled calls without issuing a request", async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      return fakeResponse("{}")
    }) as unknown as typeof fetch

    const missing = await rotateWgcfAccountKey("device_id = \"only\"\r\n", { fetchImpl })
    expect(missing).toMatchObject({ ok: false, step: "key-rotate" })
    const cancelled = await rotateWgcfAccountKey(accountToml, {
      fetchImpl,
      cancelled: () => true,
    })
    expect(cancelled).toMatchObject({ ok: false, step: "cancelled", retryable: true })
    expect(calls).toBe(0)
  })

  test("tries more rotation endpoints than the normal setup budget", () => {
    expect(ROTATION_ENDPOINT_ATTEMPTS).toBe(8)
  })

  const writeFakeBinaries = (dir: string, tag: string) => {
    fs.mkdirSync(dir, { recursive: true })
    const fakeWireproxy = path.join(root, `wireproxy-${tag}.exe`)
    const fakeWgcf = path.join(root, `wgcf-${tag}.exe`)
    fs.writeFileSync(fakeWireproxy, "not an executable")
    fs.writeFileSync(fakeWgcf, "not an executable")
    process.env.LARPCODE_WIREPROXY_BIN = fakeWireproxy
    process.env.LARPCODE_WGCF_BIN = fakeWgcf
    return { fakeWireproxy, fakeWgcf }
  }

  test("registers fresh first and only falls back to key rotation when fresh fails, without stopping or mutating state", async () => {
    const owner = "owner-rekey-api-fail"
    const dir = path.join(larpcodeDataDir(), "egress", owner, "warp")
    fs.rmSync(dir, { recursive: true, force: true })
    writeFakeBinaries(dir, "rekey-api-fail")
    const profile = "[Interface]\nPrivateKey = old-private-key\n\n[Peer]\nEndpoint = 162.159.192.1:2408\n"
    fs.writeFileSync(path.join(dir, "wgcf-account.toml"), savedAccountToml)
    fs.writeFileSync(path.join(dir, "wgcf-profile.conf"), profile)
    let fetchCalls = 0
    const keyRotateFetch = (async () => {
      fetchCalls += 1
      return fakeResponse("keep out", 403)
    }) as unknown as typeof fetch

    const outcome = await rotateWarp({
      owner,
      ipBefore: "203.0.113.55",
      skipDependencies: true,
      keyRotateFetch,
      log: () => undefined,
      readyTimeoutMs: 500,
      traceTimeoutMs: 500,
    })
    expect(outcome.status).toBe("failed")
    if (outcome.status !== "failed") throw new Error("expected failed outcome")
    expect(fetchCalls).toBe(1)
    const freshIndex = outcome.steps.indexOf("register fresh wgcf identity")
    const rekeyIndex = outcome.steps.indexOf("rotate wgcf device key")
    expect(freshIndex).toBeGreaterThanOrEqual(0)
    expect(rekeyIndex).toBeGreaterThan(freshIndex)
    expect(outcome.steps.some((line) => line.includes("device key rotation failed step=key-rotate"))).toBe(true)
    expect(outcome.steps).not.toContain("stop current tunnel")
    expect(outcome.keptPrevious).toBeUndefined()
    expect(fs.readFileSync(path.join(dir, "wgcf-account.toml"), "utf8")).toBe(savedAccountToml)
    expect(fs.readFileSync(path.join(dir, "wgcf-profile.conf"), "utf8")).toBe(profile)
    for (const name of [
      "wgcf-account.rotate.toml",
      "wgcf-profile.rotate.conf",
      "wgcf-account.fresh.toml",
      "wgcf-profile.fresh.conf",
    ]) {
      expect(fs.existsSync(path.join(dir, name)), name).toBe(false)
    }
  })

  test("does not promote a rotated key when the generated profile cannot be verified", async () => {
    const owner = "owner-rekey-generate-fail"
    const dir = path.join(larpcodeDataDir(), "egress", owner, "warp")
    fs.rmSync(dir, { recursive: true, force: true })
    writeFakeBinaries(dir, "rekey-generate-fail")
    const profile = "[Interface]\nPrivateKey = old-private-key\n\n[Peer]\nEndpoint = 162.159.192.1:2408\n"
    fs.writeFileSync(path.join(dir, "wgcf-account.toml"), savedAccountToml)
    fs.writeFileSync(path.join(dir, "wgcf-profile.conf"), profile)
    let fetchCalls = 0
    const keyRotateFetch = (async () => {
      fetchCalls += 1
      return fakeResponse(JSON.stringify({ success: true }))
    }) as unknown as typeof fetch

    const outcome = await rotateWarp({
      owner,
      ipBefore: "203.0.113.55",
      skipDependencies: true,
      keyRotateFetch,
      log: () => undefined,
      readyTimeoutMs: 500,
      traceTimeoutMs: 500,
    })
    expect(outcome.status).toBe("failed")
    if (outcome.status !== "failed") throw new Error("expected failed outcome")
    expect(fetchCalls).toBe(1)
    expect(outcome.steps).toContain("rotate wgcf device key")
    expect(outcome.steps.some((line) => line.includes("rotated profile generation failed"))).toBe(true)
    expect(outcome.steps).not.toContain("stop current tunnel")
    expect(fs.readFileSync(path.join(dir, "wgcf-account.toml"), "utf8")).toBe(savedAccountToml)
    expect(fs.readFileSync(path.join(dir, "wgcf-profile.conf"), "utf8")).toBe(profile)
    expect(fs.existsSync(path.join(dir, "wgcf-account.rotate.toml"))).toBe(false)
    expect(fs.existsSync(path.join(dir, "wgcf-profile.rotate.conf"))).toBe(false)
  })

  test("skips native key rotation when an upstream proxy is configured", async () => {
    const owner = "owner-rekey-upstream-proxy"
    const dir = path.join(larpcodeDataDir(), "egress", owner, "warp")
    fs.rmSync(dir, { recursive: true, force: true })
    writeFakeBinaries(dir, "rekey-upstream-proxy")
    process.env.LARPCODE_WARP_UPSTREAM_PROXY = "http://127.0.0.1:8080"
    fs.writeFileSync(path.join(dir, "wgcf-account.toml"), savedAccountToml)
    fs.writeFileSync(path.join(dir, "wgcf-profile.conf"), "[Interface]\n[Peer]\nEndpoint = 162.159.192.1:2408\n")
    let fetchCalls = 0
    const keyRotateFetch = (async () => {
      fetchCalls += 1
      return fakeResponse(JSON.stringify({ success: true }))
    }) as unknown as typeof fetch
    const logs: string[] = []

    const outcome = await rotateWarp({
      owner,
      ipBefore: "203.0.113.55",
      skipDependencies: true,
      keyRotateFetch,
      log: (line) => logs.push(line),
      readyTimeoutMs: 500,
      traceTimeoutMs: 500,
    })
    expect(outcome.status).toBe("failed")
    expect(fetchCalls).toBe(0)
    expect(outcome.steps).not.toContain("rotate wgcf device key")
    expect(outcome.steps).toContain("register fresh wgcf identity")
    expect(logs.some((line) => line.includes("skipping in-place key rotation"))).toBe(true)
  })
})

describe("restored WARP rotation outcome", () => {
  const tunnel = (exitIp: string) =>
    ({
      dir: "/state",
      configPath: "/state/wireproxy.conf",
      pidFile: "/state/wireproxy.pid",
      logPath: "/state/wireproxy.log",
      httpPort: 41001,
      socksPort: 41002,
      healthPort: 41003,
      username: "u:p",
      password: "p",
      httpUrl: "http://u:p@127.0.0.1:41001",
      socksUrl: "socks5://u:p@127.0.0.1:41002",
      exitIp,
    }) as const

  test("a restored previous profile on a fresh identity counts as a successful rotation", () => {
    const outcome = restoredWarpRotation(
      "2a09:bac5:509:2e6::4a:6f",
      tunnel("2a09:bac5:50c:1937::283:17") as never,
      { step: "burned", error: "fresh profile landed on a burned prefix" },
      undefined,
      [],
      undefined,
    )
    expect(outcome).toMatchObject({
      status: "rotated",
      ip_before: "2a09:bac5:509:2e6::4a:6f",
      ip_after: "2a09:bac5:50c:1937::283:17",
    })
    expect(outcome.steps).toContain("previous restored ip=2a09:bac5:50c:1937::283:17")
    expect(outcome.steps).toContain("previous profile has a fresh identity")
    expect(outcome.steps).toContain("ip_after=2a09:bac5:50c:1937::283:17")
  })

  test("a restored previous profile on the same or a burned identity keeps the tunnel and reports failure", () => {
    const rejection = {
      step: "same-ip" as const,
      error: "WARP returned the same egress IPv6 /64 prefix (2a09:bac5:509:2e6::) as before rotation.",
    }
    const outcome = restoredWarpRotation(
      "2a09:bac5:509:2e6::4a:6f",
      tunnel("2a09:bac5:509:2e6::4a:8e") as never,
      { step: "burned", error: "fresh profile landed on a burned prefix" },
      120_000,
      [],
      rejection,
    )
    expect(outcome).toMatchObject({
      status: "failed",
      step: "burned",
      keptPrevious: true,
      retryAfterMs: 120_000,
      ip_before: "2a09:bac5:509:2e6::4a:6f",
      tunnel: { exitIp: "2a09:bac5:509:2e6::4a:8e" },
    })
    if (outcome.status !== "failed") throw new Error("expected failed outcome")
    expect(outcome.error).toContain("previous WARP connection is still on")
    expect(outcome.steps).toContain("previous restored ip=2a09:bac5:509:2e6::4a:8e")
    expect(outcome.steps).not.toContain("previous profile has a fresh identity")
  })
})

describe("WARP cancellation and endpoint continuity", () => {
  test("waitForWarpTrace stops before probing when already cancelled", async () => {
    let fetchCalls = 0
    const fetchImpl = (async () => {
      fetchCalls += 1
      return new Response("ip=203.0.113.12\nwarp=on\n", { status: 200 })
    }) as unknown as typeof fetch
    const result = await waitForWarpTrace("http://127.0.0.1:41001", 1_000, fetchImpl, {
      retryDelayMs: 5,
      attemptTimeoutMs: 100,
      cancelled: () => true,
    })
    expect(result).toEqual({ ok: false, error: "trace probe was cancelled" })
    expect(fetchCalls).toBe(0)
  })

  test("waitForWarpTrace reports cancellation when cancelled during an in-flight probe", async () => {
    let cancelled = false
    let attempts = 0
    let releaseProbe!: (response: Response) => void
    let probeStarted!: () => void
    const started = new Promise<void>((resolve) => {
      probeStarted = resolve
    })
    const fetchImpl = (async () => {
      attempts += 1
      probeStarted()
      return await new Promise<Response>((resolve) => {
        releaseProbe = resolve
      })
    }) as unknown as typeof fetch

    const pending = waitForWarpTrace("http://127.0.0.1:41001", 5_000, fetchImpl, {
      retryDelayMs: 5,
      attemptTimeoutMs: 2_000,
      cancelled: () => cancelled,
    })
    await started
    cancelled = true
    releaseProbe(new Response("error", { status: 502 }))
    expect(await pending).toEqual({ ok: false, error: "trace probe was cancelled" })
    expect(attempts).toBe(1)
  })

  test("setupWarp returns cancelled before spawning wgcf when cancelled up front", async () => {
    const dir = path.join(root, "early-cancel")
    fs.mkdirSync(dir, { recursive: true })
    const fakeWireproxy = path.join(dir, "wireproxy.exe")
    const fakeWgcf = path.join(dir, "wgcf.exe")
    fs.writeFileSync(fakeWireproxy, "not an executable")
    fs.writeFileSync(fakeWgcf, "not an executable")
    process.env.LARPCODE_WIREPROXY_BIN = fakeWireproxy
    process.env.LARPCODE_WGCF_BIN = fakeWgcf
    const logs: string[] = []

    const result = await setupWarp({
      owner: "cancel-early",
      skipDependencies: true,
      cancelled: () => true,
      log: (line) => logs.push(line),
    })
    expect(result).toEqual({ ok: false, step: "cancelled", error: "WARP setup was cancelled" })
    expect(logs.some((line) => line.includes("wgcf"))).toBe(false)
  })

  test("setupWarp tries every remaining endpoint when the wireproxy config test fails", async () => {
    const owner = "owner-config-test"
    const dir = path.join(larpcodeDataDir(), "egress", owner, "warp")
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true })
    const fakeWireproxy = path.join(dir, "wireproxy.exe")
    const fakeWgcf = path.join(dir, "wgcf.exe")
    fs.writeFileSync(fakeWireproxy, "not an executable")
    fs.writeFileSync(fakeWgcf, "not an executable")
    const savedProfile = "[Interface]\nEndpoint = 198.51.100.7:2408\n"
    const savedAccount = 'device_id = "saved"\n'
    fs.writeFileSync(path.join(dir, "wgcf-profile.conf"), savedProfile)
    fs.writeFileSync(path.join(dir, "wgcf-account.toml"), savedAccount)
    process.env.LARPCODE_WIREPROXY_BIN = fakeWireproxy
    process.env.LARPCODE_WGCF_BIN = fakeWgcf
    process.env.LARPCODE_WARP_ENDPOINTS = "198.51.100.8:2408"
    const logs: string[] = []

    const result = await setupWarp({
      owner,
      skipDependencies: true,
      endpoint: "198.51.100.6:2408",
      log: (line) => logs.push(line),
      readyTimeoutMs: 500,
      traceTimeoutMs: 500,
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected setup failure")
    expect(result.step).toBe("config-test")
    expect(result.error).toContain("wireproxy config test failed")
    expect(logs.some((line) => line.includes("endpoint=198.51.100.6:2408 attempt=1/3"))).toBe(true)
    expect(logs.some((line) => line.includes("endpoint=198.51.100.7:2408 attempt=2/3"))).toBe(true)
    expect(logs.some((line) => line.includes("endpoint=198.51.100.8:2408 attempt=3/3"))).toBe(true)
    expect(fs.existsSync(path.join(dir, "wgcf-account.fresh.toml"))).toBe(false)
    expect(fs.existsSync(path.join(dir, "wgcf-profile.fresh.conf"))).toBe(false)
    expect(fs.readFileSync(path.join(dir, "wgcf-profile.conf"), "utf8")).toBe(savedProfile)
    expect(fs.readFileSync(path.join(dir, "wgcf-account.toml"), "utf8")).toBe(savedAccount)
  })
})

// Real supervised wgcf + wireproxy stand-in. `execFile` rejects .cmd shims on
// Windows, so the script is compiled once to a real executable. The same binary
// dispatches on argv for both tools and is spawned by the production supervisor
// and command runner exactly like the bundled binaries.
const FAKE_WARP_SOURCE = String.raw`
const fs = require("node:fs")
const path = require("node:path")
const args = process.argv.slice(2)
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
if (args[0] === "register") {
  const configPath = flag("--config")
  if (!configPath) die("register: missing --config")
  const statePath = process.env.FAKE_WARP_STATE
  const plan = String(process.env.FAKE_WARP_REGISTER_PLAN || "ok")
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
  const tag = process.env.FAKE_WARP_TAG || "fake"
  const deviceId = tag + "-" + process.pid + "-" + Date.now() + "-" + Math.random().toString(36).slice(2, 10)
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  fs.writeFileSync(configPath, 'device_id = "' + deviceId + '"\n')
  writeLine(1, "registered " + configPath)
  process.exit(0)
}
if (args[0] === "generate") {
  const accountPath = flag("--config")
  const profilePath = flag("--profile")
  if (!accountPath || !profilePath) die("generate: missing --config or --profile")
  const account = fs.existsSync(accountPath) ? fs.readFileSync(accountPath, "utf8") : ""
  const match = /device_id = "([^"]+)"/.exec(account)
  const identity = match ? match[1] : "missing"
  const profile = [
    "[Interface]",
    "PrivateKey = " + identity,
    "Address = 172.16.0.2/32",
    "DNS = 1.1.1.1",
    "[Peer]",
    "PublicKey = fake-public-key",
    "AllowedIPs = 0.0.0.0/0",
    "Endpoint = engage.cloudflareclient.com:2408",
    "",
  ].join("\n")
  fs.mkdirSync(path.dirname(profilePath), { recursive: true })
  fs.writeFileSync(profilePath, profile)
  writeLine(1, "generated " + profilePath)
  process.exit(0)
}
if (args[0] === "-c") {
  const configPath = args[1]
  if (!configPath) die("wireproxy: missing config")
  if (args.includes("-n")) {
    writeLine(1, "config test ok")
    process.exit(0)
  }
  const config = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : ""
  const profileMatch = /^WGConfig = (.+)$/m.exec(config)
  const profilePath = profileMatch ? profileMatch[1].trim() : ""
  const httpMatch = /\[http\][\s\S]*?BindAddress = 127\.0\.0\.1:(\d+)/.exec(config)
  const socksMatch = /\[Socks5\][\s\S]*?BindAddress = 127\.0\.0\.1:(\d+)/.exec(config)
  const index = args.indexOf("-i")
  const health = index >= 0 && index + 1 < args.length ? args[index + 1] : ""
  const healthPort = Number(String(health).split(":").pop()) || 0
  const recordDir = process.env.FAKE_WARP_PROXY_RECORDS
  if (recordDir) {
    try {
      fs.mkdirSync(recordDir, { recursive: true })
      fs.writeFileSync(
        path.join(recordDir, String(process.pid) + ".json"),
        JSON.stringify({
          pid: process.pid,
          configPath,
          config,
          profilePath,
          healthPort,
          httpPort: httpMatch ? Number(httpMatch[1]) : 0,
          socksPort: socksMatch ? Number(socksMatch[1]) : 0,
        }),
      )
    } catch {}
  }
  writeLine(1, "DEBUG peer - Received handshake response")
  writeLine(1, "wireproxy ready")
  setInterval(() => {}, 1000)
} else {
  die("fake warp: unsupported args " + args.join(" "))
}
`

let fakeWarpPromise: Promise<string> | undefined

function fakeWarpExe(): Promise<string> {
  if (!fakeWarpPromise) {
    fakeWarpPromise = (async () => {
      const script = path.join(root, "fake-warp.js")
      const exe = path.join(root, process.platform === "win32" ? "fake-warp.exe" : "fake-warp")
      fs.writeFileSync(script, FAKE_WARP_SOURCE, "utf8")
      const build = Bun.spawnSync([process.execPath, "build", "--compile", script, "--outfile", exe], {
        stdout: "pipe",
        stderr: "pipe",
      })
      if (build.exitCode !== 0) {
        throw new Error(`fake warp build failed: ${build.stderr.toString()}`)
      }
      return exe
    })()
  }
  return fakeWarpPromise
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

type FakeWarpProxyRecord = {
  readonly pid: number
  readonly configPath: string
  readonly config: string
  readonly profilePath: string
  readonly healthPort: number
  readonly httpPort: number
  readonly socksPort: number
}

function proxyRecords(dir: string): FakeWarpProxyRecord[] {
  const recordDir = path.join(dir, "fake-proxy-records")
  if (!fs.existsSync(recordDir)) return []
  return fs
    .readdirSync(recordDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(fs.readFileSync(path.join(recordDir, name), "utf8")) as FakeWarpProxyRecord)
    .sort((left, right) => left.pid - right.pid)
}

type WarpProbeSnapshot = {
  readonly proxy: string
  readonly fixed: ReturnType<typeof readPidRecord>
  readonly fresh: ReturnType<typeof readPidRecord>
  readonly backup: ReturnType<typeof readPidRecord>
  readonly fixedAlive: boolean
  readonly freshAlive: boolean
  readonly backupAlive: boolean
}

function makeWarpProbe(options: {
  readonly owner: string
  readonly traceIp: (snapshot: WarpProbeSnapshot) => string | "fail"
}): { readonly fetchImpl: typeof fetch; readonly calls: WarpProbeSnapshot[] } {
  const dir = warpStateDir(options.owner)
  const calls: WarpProbeSnapshot[] = []
  const fetchImpl = (async (input: unknown, init?: RequestInit & { proxy?: unknown }) => {
    if (init?.proxy === false) return new Response("ok", { status: 200 })
    const proxy = typeof init?.proxy === "string" ? init.proxy : ""
    const fixed = readPidRecord(path.join(dir, "wireproxy.pid"))
    const fresh = readPidRecord(path.join(dir, "wireproxy.rotate.fresh.pid"))
    const backup = readPidRecord(path.join(dir, "wireproxy.rotate.backup.pid"))
    const snapshot: WarpProbeSnapshot = {
      proxy,
      fixed,
      fresh,
      backup,
      fixedAlive: aliveRecord(fixed),
      freshAlive: aliveRecord(fresh),
      backupAlive: aliveRecord(backup),
    }
    calls.push(snapshot)
    const ip = options.traceIp(snapshot)
    if (ip === "fail") throw new Error("simulated trace failure")
    return new Response(`fl=test\nip=${ip}\nwarp=on\n`, {
      status: 200,
      headers: { "content-type": "text/plain" },
    })
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

async function configureFakeWarp(
  owner: string,
  options: { readonly plan?: string } = {},
): Promise<{ readonly exe: string; readonly dir: string; readonly statePath: string }> {
  const exe = await fakeWarpExe()
  const dir = warpStateDir(owner)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  const statePath = path.join(dir, "fake-register-calls.txt")
  fs.rmSync(statePath, { force: true })
  process.env.LARPCODE_WIREPROXY_BIN = exe
  process.env.LARPCODE_WGCF_BIN = exe
  process.env.FAKE_WARP_STATE = statePath
  process.env.FAKE_WARP_REGISTER_PLAN = options.plan ?? "ok"
  process.env.FAKE_WARP_TAG = owner
  const records = path.join(dir, "fake-proxy-records")
  fs.rmSync(records, { recursive: true, force: true })
  process.env.FAKE_WARP_PROXY_RECORDS = records
  return { exe, dir, statePath }
}

const ROTATE_ENDPOINT = "198.51.100.7:2408"
const OLD_WARP_PROFILE = [
  "[Interface]",
  "PrivateKey = old-private-key",
  "Address = 172.16.0.2/32",
  "DNS = 1.1.1.1",
  "[Peer]",
  "PublicKey = old-public-key",
  "AllowedIPs = 0.0.0.0/0",
  "Endpoint = 162.159.192.1:2408",
  "",
].join("\n")
const OLD_WARP_ACCOUNT = 'device_id = "old-account"\n'

type LiveOldWarp = {
  readonly dir: string
  readonly savedPath: string
  readonly cachedPath: string
  readonly accountPath: string
  readonly pidFile: string
  readonly fixedConfigPath: string
  readonly activeProfilePath: string
  readonly tunnel: Extract<Awaited<ReturnType<typeof setupWarp>>, { ok: true }>["tunnel"]
}

async function startOldWarp(owner: string, options: { readonly ip?: string } = {}): Promise<LiveOldWarp> {
  const dir = warpStateDir(owner)
  fs.mkdirSync(dir, { recursive: true })
  const savedPath = path.join(dir, "wgcf-profile.conf")
  const cachedPath = path.join(dir, "wgcf-profile.last-good.conf")
  const accountPath = path.join(dir, "wgcf-account.toml")
  fs.writeFileSync(savedPath, OLD_WARP_PROFILE)
  fs.writeFileSync(cachedPath, OLD_WARP_PROFILE)
  fs.writeFileSync(accountPath, OLD_WARP_ACCOUNT)
  const ip = options.ip ?? "203.0.113.5"
  const probe = makeWarpProbe({ owner, traceIp: () => ip })
  const setup = await setupWarp({
    owner,
    skipDependencies: true,
    probeFetch: probe.fetchImpl,
    endpoint: ROTATE_ENDPOINT,
    maxEndpointAttempts: 1,
    readyTimeoutMs: 5_000,
    traceTimeoutMs: 1_000,
  })
  if (!setup.ok) throw new Error(`old tunnel setup failed: ${setup.step}: ${setup.error}`)
  return {
    dir,
    savedPath,
    cachedPath,
    accountPath,
    pidFile: path.join(dir, "wireproxy.pid"),
    fixedConfigPath: path.join(dir, "wireproxy.conf"),
    activeProfilePath: path.join(dir, "wgcf-profile.active.conf"),
    tunnel: setup.tunnel,
  }
}

describe("WARP blue/green rotation with supervised fake wgcf + wireproxy", () => {
  test("verifies a candidate on its own config and ports before stopping the live tunnel and promotes it", async () => {
    const owner = "warp-blue-green-success"
    const { dir, statePath } = await configureFakeWarp(owner)
    const old = await startOldWarp(owner)
    const oldRecord = readPidRecord(old.pidFile)
    if (!oldRecord) throw new Error("missing old pid record")
    const oldChild = oldRecord.childPid
    const oldFixedConfig = fs.readFileSync(old.fixedConfigPath, "utf8")
    const oldSaved = fs.readFileSync(old.savedPath, "utf8")
    const oldActiveProfile = fs.readFileSync(old.activeProfilePath, "utf8")
    const freshConfigPath = path.join(dir, "wireproxy.rotate.fresh.conf")
    const freshProfilePath = path.join(dir, "wgcf-profile.rotate.fresh.conf")
    const freshLogPath = path.join(dir, "wireproxy.rotate.fresh.log")
    try {
      let fixedDuringCandidate: string | undefined
      let savedDuringCandidate: string | undefined
      let activeDuringCandidate: string | undefined
      let keyRotateCalls = 0
      const probe = makeWarpProbe({
        owner,
        traceIp: (snapshot) => {
          if (snapshot.freshAlive) {
            fixedDuringCandidate = fs.readFileSync(old.fixedConfigPath, "utf8")
            savedDuringCandidate = fs.readFileSync(old.savedPath, "utf8")
            activeDuringCandidate = fs.readFileSync(old.activeProfilePath, "utf8")
            return "198.51.100.9"
          }
          return "203.0.113.5"
        },
      })
      const logs: string[] = []
      const outcome = await rotateWarp({
        owner,
        skipDependencies: true,
        ipBefore: "203.0.113.5",
        probeFetch: probe.fetchImpl,
        endpoint: ROTATE_ENDPOINT,
        maxEndpointAttempts: 1,
        readyTimeoutMs: 5_000,
        traceTimeoutMs: 250,
        keyRotateFetch: (async () => {
          keyRotateCalls += 1
          return new Response("denied", { status: 403 })
        }) as unknown as typeof fetch,
        log: (line) => logs.push(line),
      })

      expect(keyRotateCalls).toBe(0)
      expect(outcome.status).toBe("rotated")
      if (outcome.status !== "rotated") throw new Error("expected rotated outcome")
      const candidate = probe.calls.find((call) => call.freshAlive)
      expect(candidate).toBeDefined()
      const freshPidRecord = candidate!.fresh
      if (!freshPidRecord) throw new Error("missing fresh candidate pid record")
      // Candidate runs on separate config/profile/ports while the old tunnel
      // and its saved/cached config remain untouched and alive.
      expect(candidate!.fixed).toMatchObject({ childPid: oldChild, configPath: old.fixedConfigPath })
      expect(candidate!.fixedAlive).toBe(true)
      expect(candidate!.backup).toBeUndefined()
      expect(freshPidRecord.configPath).toBe(freshConfigPath)
      expect(freshPidRecord.childPid).toBeGreaterThan(0)
      expect(fixedDuringCandidate).toBe(oldFixedConfig)
      expect(savedDuringCandidate).toBe(oldSaved)
      expect(activeDuringCandidate).toBe(oldActiveProfile)

      const freshProxy = proxyRecords(dir).find((record) => record.pid === freshPidRecord.childPid)
      if (!freshProxy) throw new Error("missing fresh proxy record")
      expect(freshProxy).toMatchObject({
        configPath: freshConfigPath,
        profilePath: freshProfilePath,
      })
      expect(freshProxy.httpPort).toBeGreaterThan(0)
      expect(freshProxy.httpPort).not.toBe(old.tunnel.httpPort)
      expect(new URL(candidate!.proxy).port).toBe(String(freshProxy.httpPort))
      expect(freshProxy.config).toContain(`WGConfig = ${freshProfilePath}`)
      expect(freshProxy.profilePath).not.toBe(path.join(dir, "wgcf-profile.active.conf"))
      expect(logs.some((line) => line.includes("profile=fresh"))).toBe(true)
      expect(logs.some((line) => line.includes("profile=previous"))).toBe(false)

      expect(outcome.ip_before).toBe("203.0.113.5")
      expect(outcome.ip_after).toBe("198.51.100.9")
      expect(outcome.steps).toEqual([
        "ip_before=203.0.113.5",
        "register fresh wgcf identity",
        "stop current tunnel",
        "ip_after=198.51.100.9",
      ])
      expect(outcome.tunnel).toMatchObject({
        configPath: old.fixedConfigPath,
        pidFile: old.pidFile,
        exitIp: "198.51.100.9",
        httpPort: freshProxy.httpPort,
      })

      await waitForExit(oldChild)
      const fixed = readPidRecord(old.pidFile)
      expect(fixed).toMatchObject({
        childPid: freshPidRecord.childPid,
        supervisorPid: freshPidRecord.supervisorPid,
        kind: "warp",
        command: process.env.LARPCODE_WIREPROXY_BIN,
        configPath: freshConfigPath,
      })
      expect(aliveRecord(fixed)).toBe(true)
      expect(readPidRecord(path.join(dir, "wireproxy.rotate.fresh.pid"))).toBeUndefined()

      const freshProfileText = fs.readFileSync(freshProfilePath, "utf8")
      expect(freshProfileText).toContain(owner)
      expect(freshProfileText).not.toContain("old-private-key")
      expect(freshProfileText).toContain(`Endpoint = ${ROTATE_ENDPOINT}`)
      expect(fs.readFileSync(old.activeProfilePath, "utf8")).toBe(freshProfileText)
      expect(fs.readFileSync(old.savedPath, "utf8")).toBe(freshProfileText)
      expect(fs.readFileSync(old.cachedPath, "utf8")).toBe(freshProfileText)
      expect(fs.readFileSync(old.accountPath, "utf8")).toContain(owner)
      expect(fs.readFileSync(old.fixedConfigPath, "utf8")).toContain(`WGConfig = ${old.activeProfilePath}`)
      expect(fs.readFileSync(old.fixedConfigPath, "utf8")).not.toBe(oldFixedConfig)
      expect(fs.existsSync(path.join(dir, "wgcf-account.fresh.toml"))).toBe(false)
      expect(fs.existsSync(path.join(dir, "wgcf-profile.fresh.conf"))).toBe(false)
      // Candidate files stay while the adopted live tunnel references them.
      expect(fs.existsSync(freshConfigPath)).toBe(true)
      expect(fs.existsSync(freshProfilePath)).toBe(true)
      expect(fs.existsSync(freshLogPath)).toBe(true)
      expect(registerCalls(statePath)).toBe(1)

      await stopWarp(owner)
      await waitForExit(freshPidRecord.childPid)
      expect(fs.existsSync(old.pidFile)).toBe(false)
      expect(fs.existsSync(freshConfigPath)).toBe(false)
      expect(fs.existsSync(freshProfilePath)).toBe(false)
      expect(fs.existsSync(freshLogPath)).toBe(false)
    } finally {
      await stopWarp(owner)
    }
  }, 20_000)

  test("falls back to a backup candidate when the fresh trace fails and keeps the old tunnel until then", async () => {
    const owner = "warp-blue-green-backup"
    const { dir, statePath } = await configureFakeWarp(owner)
    const old = await startOldWarp(owner)
    const oldRecord = readPidRecord(old.pidFile)
    if (!oldRecord) throw new Error("missing old pid record")
    const oldChild = oldRecord.childPid
    const oldSaved = fs.readFileSync(old.savedPath, "utf8")
    const freshConfigPath = path.join(dir, "wireproxy.rotate.fresh.conf")
    const freshProfilePath = path.join(dir, "wgcf-profile.rotate.fresh.conf")
    const backupConfigPath = path.join(dir, "wireproxy.rotate.backup.conf")
    const backupProfilePath = path.join(dir, "wgcf-profile.rotate.backup.conf")
    const backupLogPath = path.join(dir, "wireproxy.rotate.backup.log")
    try {
      const probe = makeWarpProbe({
        owner,
        traceIp: (snapshot) => {
          if (snapshot.freshAlive) return "fail"
          if (snapshot.backupAlive) return "198.51.100.10"
          return "203.0.113.5"
        },
      })
      const outcome = await rotateWarp({
        owner,
        skipDependencies: true,
        ipBefore: "203.0.113.5",
        probeFetch: probe.fetchImpl,
        endpoint: ROTATE_ENDPOINT,
        maxEndpointAttempts: 1,
        readyTimeoutMs: 5_000,
        traceTimeoutMs: 200,
      })

      expect(outcome.status).toBe("rotated")
      if (outcome.status !== "rotated") throw new Error("expected rotated outcome")
      expect(outcome.ip_before).toBe("203.0.113.5")
      expect(outcome.ip_after).toBe("198.51.100.10")
      expect(outcome.steps).toEqual([
        "ip_before=203.0.113.5",
        "register fresh wgcf identity",
        "fresh profile failed step=trace error=trace probe failed: simulated trace failure",
        "register backup wgcf identity",
        "stop current tunnel",
        "ip_after=198.51.100.10",
      ])
      const freshCalls = probe.calls.filter((call) => call.freshAlive)
      const backupCalls = probe.calls.filter((call) => call.backupAlive)
      expect(freshCalls.length).toBeGreaterThanOrEqual(1)
      expect(backupCalls.length).toBeGreaterThanOrEqual(1)
      // Old tunnel stays alive during both candidate verification attempts.
      expect(freshCalls.every((call) => call.fixedAlive && call.fixed?.childPid === oldChild)).toBe(true)
      expect(backupCalls.every((call) => call.fixedAlive && call.fixed?.childPid === oldChild)).toBe(true)
      // Fresh candidate was stopped and cleaned before backup verification.
      expect(backupCalls.every((call) => !call.freshAlive)).toBe(true)
      const freshPidRecord = freshCalls[0]!.fresh
      const backupPidRecord = backupCalls[0]!.backup
      if (!freshPidRecord || !backupPidRecord) throw new Error("missing candidate pid records")
      expect(pidAlive(freshPidRecord.childPid)).toBe(false)
      for (const name of [
        "wireproxy.rotate.fresh.pid",
        "wireproxy.rotate.fresh.conf",
        "wgcf-profile.rotate.fresh.conf",
        "wireproxy.rotate.fresh.log",
        "wgcf-account.fresh.toml",
        "wgcf-profile.fresh.conf",
      ]) {
        expect(fs.existsSync(path.join(dir, name)), name).toBe(false)
      }

      await waitForExit(oldChild)
      const fixed = readPidRecord(old.pidFile)
      expect(fixed).toMatchObject({
        childPid: backupPidRecord.childPid,
        supervisorPid: backupPidRecord.supervisorPid,
        configPath: backupConfigPath,
      })
      expect(aliveRecord(fixed)).toBe(true)
      expect(readPidRecord(path.join(dir, "wireproxy.rotate.backup.pid"))).toBeUndefined()
      const backupProfileText = fs.readFileSync(backupProfilePath, "utf8")
      expect(backupProfileText).toContain(owner)
      expect(fs.readFileSync(old.savedPath, "utf8")).toBe(backupProfileText)
      expect(fs.readFileSync(old.cachedPath, "utf8")).toBe(backupProfileText)
      expect(fs.readFileSync(old.savedPath, "utf8")).not.toBe(oldSaved)
      expect(fs.readFileSync(old.accountPath, "utf8")).toContain(owner)
      expect(outcome.tunnel).toMatchObject({
        configPath: old.fixedConfigPath,
        pidFile: old.pidFile,
        exitIp: "198.51.100.10",
      })
      const records = proxyRecords(dir)
      const freshProxy = records.find((record) => record.pid === freshPidRecord.childPid)
      const backupProxy = records.find((record) => record.pid === backupPidRecord.childPid)
      expect(freshProxy?.configPath).toBe(freshConfigPath)
      expect(backupProxy).toMatchObject({
        configPath: backupConfigPath,
        profilePath: backupProfilePath,
      })
      expect(freshProxy?.profilePath).toBe(freshProfilePath)
      expect(backupProxy?.config).toContain(`WGConfig = ${backupProfilePath}`)
      expect(backupProxy?.httpPort).not.toBe(old.tunnel.httpPort)
      expect(freshCalls.every((call) => call.fresh?.configPath === freshConfigPath)).toBe(true)
      expect(registerCalls(statePath)).toBe(2)
      expect(fs.existsSync(backupConfigPath)).toBe(true)
      expect(fs.existsSync(backupProfilePath)).toBe(true)
      expect(fs.existsSync(backupLogPath)).toBe(true)

      await stopWarp(owner)
      await waitForExit(backupPidRecord.childPid)
      expect(fs.existsSync(backupConfigPath)).toBe(false)
      expect(fs.existsSync(backupProfilePath)).toBe(false)
      expect(fs.existsSync(backupLogPath)).toBe(false)
    } finally {
      await stopWarp(owner)
    }
  }, 20_000)

  test("keeps the live tunnel, pid record, and saved profile untouched when every candidate fails", async () => {
    const owner = "warp-blue-green-all-fail"
    const { dir, statePath } = await configureFakeWarp(owner)
    const old = await startOldWarp(owner)
    const oldRecord = readPidRecord(old.pidFile)
    if (!oldRecord) throw new Error("missing old pid record")
    const oldChild = oldRecord.childPid
    const oldSaved = fs.readFileSync(old.savedPath, "utf8")
    const oldCached = fs.readFileSync(old.cachedPath, "utf8")
    const oldAccount = fs.readFileSync(old.accountPath, "utf8")
    const oldFixedConfig = fs.readFileSync(old.fixedConfigPath, "utf8")
    const oldActiveProfile = fs.readFileSync(old.activeProfilePath, "utf8")
    try {
      const probe = makeWarpProbe({ owner, traceIp: () => "fail" })
      const outcome = await rotateWarp({
        owner,
        skipDependencies: true,
        ipBefore: "203.0.113.5",
        probeFetch: probe.fetchImpl,
        endpoint: ROTATE_ENDPOINT,
        maxEndpointAttempts: 1,
        readyTimeoutMs: 5_000,
        traceTimeoutMs: 200,
      })
      expect(outcome.status).toBe("failed")
      if (outcome.status !== "failed") throw new Error("expected failed outcome")
      expect(outcome.step).toBe("trace")
      expect(outcome.error).toBe("trace probe failed: simulated trace failure")
      expect(outcome.ip_before).toBe("203.0.113.5")
      expect(outcome.keptPrevious).toBe(true)
      expect(outcome.steps).toEqual([
        "ip_before=203.0.113.5",
        "register fresh wgcf identity",
        "fresh profile failed step=trace error=trace probe failed: simulated trace failure",
        "register backup wgcf identity",
        "backup profile failed step=trace error=trace probe failed: simulated trace failure",
      ])
      const freshCalls = probe.calls.filter((call) => call.freshAlive)
      const backupCalls = probe.calls.filter((call) => call.backupAlive)
      expect(freshCalls.length).toBeGreaterThanOrEqual(1)
      expect(backupCalls.length).toBeGreaterThanOrEqual(1)
      expect(backupCalls.every((call) => !call.freshAlive)).toBe(true)
      expect(probe.calls.every((call) => call.fixedAlive && call.fixed?.childPid === oldChild)).toBe(true)

      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(pidAlive(oldChild)).toBe(true)
      expect(readPidRecord(old.pidFile)).toMatchObject({
        childPid: oldChild,
        supervisorPid: oldRecord.supervisorPid,
        kind: "warp",
        configPath: old.fixedConfigPath,
      })
      expect(fs.readFileSync(old.savedPath, "utf8")).toBe(oldSaved)
      expect(fs.readFileSync(old.cachedPath, "utf8")).toBe(oldCached)
      expect(fs.readFileSync(old.accountPath, "utf8")).toBe(oldAccount)
      expect(fs.readFileSync(old.fixedConfigPath, "utf8")).toBe(oldFixedConfig)
      expect(fs.readFileSync(old.activeProfilePath, "utf8")).toBe(oldActiveProfile)
      for (const name of [
        "wireproxy.rotate.fresh.pid",
        "wireproxy.rotate.fresh.conf",
        "wgcf-profile.rotate.fresh.conf",
        "wireproxy.rotate.fresh.log",
        "wireproxy.rotate.backup.pid",
        "wireproxy.rotate.backup.conf",
        "wgcf-profile.rotate.backup.conf",
        "wireproxy.rotate.backup.log",
        "wgcf-account.fresh.toml",
        "wgcf-profile.fresh.conf",
        "wgcf-account.backup.toml",
        "wgcf-profile.backup.conf",
      ]) {
        expect(fs.existsSync(path.join(dir, name)), name).toBe(false)
      }
      expect(registerCalls(statePath)).toBe(2)
      const records = proxyRecords(dir)
      expect(records.find((record) => record.pid === oldChild)).toMatchObject({
        configPath: old.fixedConfigPath,
        profilePath: old.activeProfilePath,
        httpPort: old.tunnel.httpPort,
      })
      const surviving = records.filter((record) => pidAlive(record.pid))
      expect(surviving.map((record) => record.pid)).toEqual([oldChild])
    } finally {
      await stopWarp(owner)
    }
  }, 20_000)

  test("cancelling after a candidate trace succeeds rejects the candidate and keeps the old tunnel", async () => {
    const owner = "warp-blue-green-cancel"
    const { dir, statePath } = await configureFakeWarp(owner)
    const old = await startOldWarp(owner)
    const oldRecord = readPidRecord(old.pidFile)
    if (!oldRecord) throw new Error("missing old pid record")
    const oldChild = oldRecord.childPid
    const oldSaved = fs.readFileSync(old.savedPath, "utf8")
    const oldFixedConfig = fs.readFileSync(old.fixedConfigPath, "utf8")
    try {
      let cancelled = false
      const probe = makeWarpProbe({
        owner,
        traceIp: (snapshot) => {
          if (!snapshot.freshAlive) return "203.0.113.5"
          cancelled = true
          return "198.51.100.9"
        },
      })
      const outcome = await rotateWarp({
        owner,
        skipDependencies: true,
        ipBefore: "203.0.113.5",
        probeFetch: probe.fetchImpl,
        endpoint: ROTATE_ENDPOINT,
        maxEndpointAttempts: 1,
        readyTimeoutMs: 5_000,
        traceTimeoutMs: 1_000,
        cancelled: () => cancelled,
      })
      expect(outcome).toMatchObject({
        status: "failed",
        step: "cancelled",
        error: "WARP rotation was cancelled",
        ip_before: "203.0.113.5",
        keptPrevious: true,
      })
      expect(outcome.steps).toEqual(["ip_before=203.0.113.5", "register fresh wgcf identity"])
      const candidate = probe.calls.find((call) => call.freshAlive)
      expect(candidate).toBeDefined()
      const freshPidRecord = candidate!.fresh
      if (!freshPidRecord) throw new Error("missing fresh candidate pid record")
      await waitForExit(freshPidRecord.childPid)
      expect(pidAlive(oldChild)).toBe(true)
      expect(readPidRecord(old.pidFile)).toMatchObject({
        childPid: oldChild,
        supervisorPid: oldRecord.supervisorPid,
        configPath: old.fixedConfigPath,
      })
      expect(fs.readFileSync(old.savedPath, "utf8")).toBe(oldSaved)
      expect(fs.readFileSync(old.fixedConfigPath, "utf8")).toBe(oldFixedConfig)
      for (const name of [
        "wireproxy.rotate.fresh.pid",
        "wireproxy.rotate.fresh.conf",
        "wgcf-profile.rotate.fresh.conf",
        "wireproxy.rotate.fresh.log",
        "wireproxy.rotate.backup.pid",
        "wireproxy.rotate.backup.conf",
        "wgcf-profile.rotate.backup.conf",
        "wireproxy.rotate.backup.log",
        "wgcf-account.fresh.toml",
        "wgcf-profile.fresh.conf",
      ]) {
        expect(fs.existsSync(path.join(dir, name)), name).toBe(false)
      }
      expect(registerCalls(statePath)).toBe(1)
    } finally {
      await stopWarp(owner)
    }
  }, 20_000)

  test("restores the previous profile when the old tunnel is dead and reports when that restore also fails", async () => {
    const owner = "warp-blue-green-restore-fail"
    const { dir, statePath } = await configureFakeWarp(owner, { plan: "ok,fail" })
    const savedPath = path.join(dir, "wgcf-profile.conf")
    const cachedPath = path.join(dir, "wgcf-profile.last-good.conf")
    const accountPath = path.join(dir, "wgcf-account.toml")
    const fixedConfigPath = path.join(dir, "wireproxy.conf")
    const pidFile = path.join(dir, "wireproxy.pid")
    fs.writeFileSync(savedPath, OLD_WARP_PROFILE)
    fs.writeFileSync(cachedPath, OLD_WARP_PROFILE)
    fs.writeFileSync(accountPath, OLD_WARP_ACCOUNT)
    const dead = spawnSleeper()
    await waitForSpawn(dead)
    const deadPid = dead.pid!
    await new Promise<void>((resolve) => {
      dead.once("exit", () => resolve())
      dead.kill()
    })
    writePidRecord(pidFile, {
      childPid: deadPid,
      configPath: fixedConfigPath,
      command: process.env.LARPCODE_WIREPROXY_BIN ?? "wireproxy",
      kind: "warp",
    })
    try {
      const probe = makeWarpProbe({ owner, traceIp: () => "fail" })
      const outcome = await rotateWarp({
        owner,
        skipDependencies: true,
        ipBefore: "203.0.113.5",
        probeFetch: probe.fetchImpl,
        endpoint: ROTATE_ENDPOINT,
        maxEndpointAttempts: 1,
        readyTimeoutMs: 5_000,
        traceTimeoutMs: 200,
      })
      expect(outcome.status).toBe("failed")
      if (outcome.status !== "failed") throw new Error("expected failed outcome")
      expect(outcome.step).toBe("trace")
      expect(outcome.error).toBe("trace probe failed: simulated trace failure")
      expect(outcome.ip_before).toBe("203.0.113.5")
      expect(outcome.keptPrevious).toBeUndefined()
      expect(outcome.steps).toContain("register fresh wgcf identity")
      expect(
        outcome.steps.some((line) => line.startsWith("fresh profile failed step=trace")),
      ).toBe(true)
      expect(outcome.steps).toContain("register backup wgcf identity")
      expect(outcome.steps.some((line) => line.startsWith("backup register failed step=register"))).toBe(true)
      expect(outcome.steps).toContain("restore previous profile")
      expect(
        outcome.steps.some((line) => line.startsWith("previous profile failed step=trace")),
      ).toBe(true)
      expect(outcome.steps).not.toContain("stop current tunnel")
      expect(fs.existsSync(pidFile)).toBe(false)
      expect(readPidRecord(pidFile)).toBeUndefined()
      expect(fs.readFileSync(savedPath, "utf8")).toBe(OLD_WARP_PROFILE)
      expect(fs.readFileSync(cachedPath, "utf8")).toBe(OLD_WARP_PROFILE)
      expect(fs.readFileSync(accountPath, "utf8")).toBe(OLD_WARP_ACCOUNT)
      expect(registerCalls(statePath)).toBe(2)
      for (const name of [
        "wireproxy.rotate.fresh.pid",
        "wireproxy.rotate.fresh.conf",
        "wgcf-profile.rotate.fresh.conf",
        "wireproxy.rotate.fresh.log",
        "wireproxy.rotate.backup.pid",
        "wireproxy.rotate.backup.conf",
        "wgcf-profile.rotate.backup.conf",
        "wireproxy.rotate.backup.log",
        "wgcf-account.fresh.toml",
        "wgcf-profile.fresh.conf",
        "wgcf-account.backup.toml",
        "wgcf-profile.backup.conf",
      ]) {
        expect(fs.existsSync(path.join(dir, name)), name).toBe(false)
      }
      // Fresh candidate ran while the old tunnel was dead (no fixed child),
      // the backup registration failed, then restore ran on the fixed config.
      expect(probe.calls.some((call) => call.freshAlive && !call.fixedAlive)).toBe(true)
      expect(probe.calls.every((call) => !call.backupAlive)).toBe(true)
      expect(
        probe.calls.some(
          (call) =>
            !call.freshAlive &&
            !call.backupAlive &&
            call.fixedAlive &&
            call.fixed?.configPath === fixedConfigPath,
        ),
      ).toBe(true)
    } finally {
      await stopWarp(owner)
    }
  }, 20_000)

  test("cleans stale candidates without deleting files adopted by the live tunnel", async () => {
    const owner = "warp-stale-candidates"
    const { dir } = await configureFakeWarp(owner)
    const old = await startOldWarp(owner)
    const oldRecord = readPidRecord(old.pidFile)
    if (!oldRecord) throw new Error("missing old pid record")
    const stale = spawnSleeper()
    await waitForSpawn(stale)
    const stalePid = stale.pid!
    const freshConfig = path.join(dir, "wireproxy.rotate.fresh.conf")
    const freshProfile = path.join(dir, "wgcf-profile.rotate.fresh.conf")
    const freshLog = path.join(dir, "wireproxy.rotate.fresh.log")
    const backupConfig = path.join(dir, "wireproxy.rotate.backup.conf")
    const backupProfile = path.join(dir, "wgcf-profile.rotate.backup.conf")
    const backupLog = path.join(dir, "wireproxy.rotate.backup.log")
    try {
      // Adopted live candidate files referenced by the live fixed pid record.
      fs.writeFileSync(freshConfig, "adopted config")
      fs.writeFileSync(freshProfile, "adopted profile")
      fs.writeFileSync(freshLog, "adopted log")
      writePidRecord(old.pidFile, { ...oldRecord, configPath: freshConfig })
      // Even a dead leftover record for the adopted tag must not delete its files.
      writePidRecord(path.join(dir, "wireproxy.rotate.fresh.pid"), {
        childPid: 999_999_999,
        configPath: freshConfig,
        command: "wireproxy",
        kind: "warp",
      })
      // Live stale backup candidate from an interrupted rotation.
      writePidRecord(path.join(dir, "wireproxy.rotate.backup.pid"), {
        childPid: stalePid,
        configPath: backupConfig,
        command: "wireproxy",
        kind: "warp",
      })
      fs.writeFileSync(backupConfig, "stale backup config")
      fs.writeFileSync(backupProfile, "stale backup profile")
      fs.writeFileSync(backupLog, "stale backup log")

      process.env.FAKE_WARP_REGISTER_PLAN = "fail"
      const outcome = await rotateWarp({
        owner,
        skipDependencies: true,
        ipBefore: "203.0.113.5",
        probeFetch: makeWarpProbe({ owner, traceIp: () => "fail" }).fetchImpl,
        endpoint: ROTATE_ENDPOINT,
        maxEndpointAttempts: 1,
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
      expect(fs.existsSync(backupProfile)).toBe(false)
      expect(fs.existsSync(backupLog)).toBe(false)
      expect(fs.existsSync(path.join(dir, "wireproxy.rotate.backup.pid"))).toBe(false)
      expect(fs.existsSync(path.join(dir, "wireproxy.rotate.fresh.pid"))).toBe(false)
      // Adopted fresh candidate files stay while the live tunnel references them.
      expect(fs.readFileSync(freshConfig, "utf8")).toBe("adopted config")
      expect(fs.readFileSync(freshProfile, "utf8")).toBe("adopted profile")
      expect(fs.readFileSync(freshLog, "utf8")).toBe("adopted log")
      expect(pidAlive(oldRecord.childPid)).toBe(true)
      expect(readPidRecord(old.pidFile)).toMatchObject({
        childPid: oldRecord.childPid,
        configPath: freshConfig,
      })
      expect(registerCalls(path.join(dir, "fake-register-calls.txt"))).toBe(1)
    } finally {
      try {
        stale.kill()
      } catch {
        /* already exited */
      }
      await stopWarp(owner)
    }
  }, 20_000)

  test("skipFreshRegistration avoids fresh registration during a persisted backoff", async () => {
    const owner = "warp-blue-green-skip-fresh"
    const { dir, statePath } = await configureFakeWarp(owner, { plan: "429" })
    const old = await startOldWarp(owner)
    const oldRecord = readPidRecord(old.pidFile)
    if (!oldRecord) throw new Error("missing old pid record")
    const backoffPath = path.join(dir, "registration-backoff.json")
    fs.writeFileSync(
      backoffPath,
      JSON.stringify({ at: Date.now(), until: Date.now() + 10 * 60_000, reason: "429" }),
      "utf8",
    )
    try {
      const outcome = await rotateWarp({
        owner,
        skipDependencies: true,
        ipBefore: "203.0.113.5",
        skipFreshRegistration: true,
        keyRotateFetch: (async () => new Response("denied", { status: 403 })) as unknown as typeof fetch,
        endpoint: ROTATE_ENDPOINT,
        maxEndpointAttempts: 1,
        readyTimeoutMs: 5_000,
        traceTimeoutMs: 1_000,
      })
      expect(outcome.status).toBe("failed")
      if (outcome.status !== "failed") throw new Error("expected failed outcome")
      expect(outcome.step).toBe("register")
      expect(outcome.retryAfterMs).toBeGreaterThan(0)
      expect(outcome.error).toContain("cooling down")
      expect(outcome.keptPrevious).toBe(true)
      expect(outcome.steps.some((line) => line.includes("fresh registration skipped"))).toBe(true)
      expect(outcome.steps).not.toContain("register fresh wgcf identity")
      expect(registerCalls(statePath)).toBe(0)
    } finally {
      await stopWarp(owner)
    }
  }, 20_000)

  test("keeps the live tunnel when registration is rate-limited and persists the 429 backoff", async () => {
    const owner = "warp-blue-green-429"
    const { dir, statePath } = await configureFakeWarp(owner, { plan: "429" })
    const old = await startOldWarp(owner)
    const oldRecord = readPidRecord(old.pidFile)
    if (!oldRecord) throw new Error("missing old pid record")
    const oldChild = oldRecord.childPid
    const oldSaved = fs.readFileSync(old.savedPath, "utf8")
    const oldFixedConfig = fs.readFileSync(old.fixedConfigPath, "utf8")
    try {
      const probe = makeWarpProbe({ owner, traceIp: () => "203.0.113.5" })
      const outcome = await rotateWarp({
        owner,
        skipDependencies: true,
        ipBefore: "203.0.113.5",
        probeFetch: probe.fetchImpl,
        endpoint: ROTATE_ENDPOINT,
        maxEndpointAttempts: 1,
        readyTimeoutMs: 5_000,
        traceTimeoutMs: 1_000,
      })
      expect(outcome.status).toBe("failed")
      if (outcome.status !== "failed") throw new Error("expected failed outcome")
      expect(outcome.step).toBe("register")
      expect(outcome.keptPrevious).toBe(true)
      expect(outcome.error).toContain("Cloudflare is rate-limiting registrations")
      expect(outcome.retryAfterMs).toBeGreaterThanOrEqual(14 * 60_000)
      expect(outcome.steps).not.toContain("stop current tunnel")
      expect(outcome.steps.some((line) => line.startsWith("register failed step=register"))).toBe(true)
      expect(probe.calls.length).toBe(0)
      const backoffPath = path.join(dir, "registration-backoff.json")
      expect(fs.existsSync(backoffPath)).toBe(true)
      const backoff = JSON.parse(fs.readFileSync(backoffPath, "utf8")) as { until: number; reason?: string }
      expect(backoff.until - Date.now()).toBeGreaterThan(14 * 60_000)
      expect(backoff.reason).toContain("429")
      expect(fs.existsSync(path.join(dir, "wgcf-account.fresh.toml"))).toBe(false)
      expect(fs.existsSync(path.join(dir, "wgcf-profile.fresh.conf"))).toBe(false)
      expect(registerCalls(statePath)).toBe(1)
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(pidAlive(oldChild)).toBe(true)
      expect(readPidRecord(old.pidFile)).toMatchObject({
        childPid: oldChild,
        supervisorPid: oldRecord.supervisorPid,
        configPath: old.fixedConfigPath,
      })
      expect(fs.readFileSync(old.savedPath, "utf8")).toBe(oldSaved)
      expect(fs.readFileSync(old.fixedConfigPath, "utf8")).toBe(oldFixedConfig)
    } finally {
      await stopWarp(owner)
    }
  }, 20_000)
})
