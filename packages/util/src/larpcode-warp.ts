import { execFile } from "node:child_process"
import { appendFileSync, mkdirSync } from "node:fs"
import { createConnection as netConnect } from "node:net"
import { homedir } from "node:os"
import path from "node:path"
import * as tlsMod from "node:tls"
import { findWarp } from "./larpcode-dependencies.js"

// Cloudflare WARP control used by both the automatic free-limit rotation and
// the manual Reset action.
//
// WARP always runs in proxy mode here, never as a full tunnel. The daemon's
// default mode captures all system traffic, which on a server also captures
// (and drops) the operator's own remote access. Proxy mode instead opens a
// local SOCKS5 listener at 127.0.0.1:WARP_PROXY_PORT and leaves the routing
// table untouched; only traffic explicitly pointed at that port (the
// opencode.ai dispatcher/fetch in @opencode/core) rides WARP. The mode must
// be set BEFORE connecting, so every connect in this module goes through
// connectWarp(), and a daemon found already connected in some other mode is
// disconnected and reconnected rather than left carrying the whole system.
// WARP itself is officially supported on Linux (`warp-svc` + `warp-cli`, no
// GUI), so proxy mode is available on every platform this runs on.
//
// The previous automatic path deleted the registration and created a new one
// without ever reconnecting. WARP therefore stayed down, every request left on
// the raw ISP address, and the rotation looked like it did nothing. This module
// treats "connected" as the contract: every path either leaves WARP connected
// (in proxy mode) or reports the exact step that failed.
//
// The sequence is deliberately ordered:
//   1. make sure WARP is connected in proxy mode before measuring the
//      "before" address;
//   2. disconnect fully and wait for the daemon to report it;
//   3. replace the free registration (or rotate tunnel keys when the account is
//      not a free consumer registration);
//   4. set proxy mode, connect again and poll until the daemon reports
//      Connected;
//   5. probe the egress address through the SOCKS5 listener and report
//      whether it actually changed.
//
// `warp-cli connect` returns before the tunnel is usable, so every wait is a
// poll on `warp-cli status`, never a fixed sleep.

/** Local SOCKS5 port WARP listens on in proxy mode. */
export const WARP_PROXY_PORT = 40000
export const WARP_PROXY_HOST = "127.0.0.1"

export type WarpState = "connected" | "connecting" | "disconnected" | "unknown"

export type WarpCycleOutcome =
  | { status: "rotated"; ip_before: string; ip_after: string; steps: string[] }
  | { status: "same_ip"; ip: string; ip_before: string; ip_after: string; steps: string[] }
  | { status: "unverified"; ip_before: string | null; ip_after: string | null; steps: string[] }
  | { status: "skipped"; reason: string }
  | { status: "failed"; step: string; error: string; ip_before?: string | null; steps: string[] }

export type WarpRotationOptions = {
  /** Diagnostic sink. Defaults to <data>/opencode/log/larpcode-diag.log. */
  log?: (line: string) => void
  /** How long to wait for `warp-cli status` to report Connected. */
  connectTimeoutMs?: number
  /** How long to retry the egress probe after the tunnel reports Connected. */
  probeTimeoutMs?: number
}

type CommandResult = {
  code: number
  stdout: string
  stderr: string
  error?: string
}

const CONNECT_TIMEOUT_MS = 45_000
const PROBE_TIMEOUT_MS = 20_000
const STATUS_TIMEOUT_MS = 10_000
const COMMAND_TIMEOUT_MS = 25_000
const ANSI = /\u001b\[[0-9;]*m/g

function diagPath(): string {
  const data = process.env.XDG_DATA_HOME || path.join(homedir(), ".local", "share")
  return path.join(data, "opencode", "log", "larpcode-diag.log")
}

function defaultLog(line: string): void {
  try {
    const file = diagPath()
    mkdirSync(path.dirname(file), { recursive: true })
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { encoding: "utf8" })
  } catch {
    /* diagnostics must never break rotation */
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function clean(value: string): string {
  return value.replace(ANSI, "").trim()
}

function oneLine(value: string): string {
  const text = clean(value).replace(/\r?\n/g, " | ")
  return text.length > 240 ? `${text.slice(0, 240)}…` : text
}

function runWarp(warp: string, args: string[], timeoutMs = COMMAND_TIMEOUT_MS): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(
      warp,
      ["--accept-tos", ...args],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        const code =
          error === null
            ? 0
            : typeof (error as { code?: unknown }).code === "number"
              ? (error as { code: number }).code
              : 1
        resolve({
          code,
          stdout: clean(String(stdout ?? "")),
          stderr: clean(String(stderr ?? "")),
          error: error?.message,
        })
      },
    )
  })
}

function parseStatus(raw: string): WarpState {
  const text = clean(raw)
  if (/Status update:\s*Connected/i.test(text) && !/Connecting/i.test(text)) return "connected"
  if (/Status update:\s*Connecting/i.test(text) || /Performing connectivity checks/i.test(text)) return "connecting"
  if (/Status update:\s*Disconnected/i.test(text)) return "disconnected"
  return "unknown"
}

export type WarpStatus = {
  state: WarpState
  raw: string
}

export async function readWarpStatus(): Promise<WarpStatus | undefined> {
  const warp = findWarp()
  if (!warp) return undefined
  const result = await runWarp(warp, ["status"], STATUS_TIMEOUT_MS)
  const raw = result.stdout || result.stderr
  return { state: parseStatus(raw), raw: oneLine(raw) }
}

async function readStatus(warp: string): Promise<WarpStatus> {
  const result = await runWarp(warp, ["status"], STATUS_TIMEOUT_MS)
  const raw = result.stdout || result.stderr
  return { state: parseStatus(raw), raw: oneLine(raw) }
}

async function waitForState(warp: string, wanted: WarpState, timeoutMs: number): Promise<WarpStatus> {
  const deadline = Date.now() + timeoutMs
  let status = await readStatus(warp)
  while (status.state !== wanted && Date.now() < deadline) {
    await sleep(750)
    status = await readStatus(warp)
  }
  return status
}

// Minimal SOCKS5 CONNECT handshake against the WARP proxy-mode listener.
// No auth. Returns a socket already tunneled to <host>:<port>; the caller
// wraps it with TLS. (Same pattern as openSocks5 in @opencode/core's
// larpcode-tor.ts, duplicated because util must not import core.)
function openWarpSocks5(host: string, port: number, timeoutMs: number): Promise<import("node:net").Socket> {
  return new Promise((resolve, reject) => {
    const sock = netConnect({ host: WARP_PROXY_HOST, port: WARP_PROXY_PORT })
    let step: "greet" | "connect" = "greet"
    let buf = Buffer.alloc(0)
    const t = setTimeout(() => {
      sock.destroy()
      reject(new Error("warp socks5 timeout"))
    }, timeoutMs)
    sock.once("connect", () => {
      // Greet: ver=5, nmethods=1, method=0 (no auth).
      sock.write(Buffer.from([0x05, 0x01, 0x00]))
    })
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk])
      if (step === "greet") {
        if (buf.length < 2) return
        if (buf[0] !== 0x05 || buf[1] !== 0x00) {
          clearTimeout(t)
          sock.destroy()
          return reject(new Error(`warp socks5 greet rejected: ${buf.slice(0, 2).toString("hex")}`))
        }
        buf = buf.slice(2)
        // CONNECT: ver=5, cmd=1 (connect), rsv=0, atyp=3 (domain), len, domain, port.
        const domainBuf = Buffer.from(host, "ascii")
        const req = Buffer.concat([
          Buffer.from([0x05, 0x01, 0x00, 0x03, domainBuf.length]),
          domainBuf,
          Buffer.from([(port >> 8) & 0xff, port & 0xff]),
        ])
        sock.write(req)
        step = "connect"
        return
      }
      // Response: ver, rep, rsv, atyp, bnd.addr, bnd.port.
      if (buf.length < 10) return
      if (buf[0] !== 0x05 || buf[1] !== 0x00) {
        clearTimeout(t)
        sock.destroy()
        return reject(new Error(`warp socks5 connect rejected: rep=${buf[1]}`))
      }
      const atyp = buf[3]
      let addrLen = 0
      if (atyp === 0x01) addrLen = 4
      else if (atyp === 0x04) addrLen = 16
      else if (atyp === 0x03) addrLen = 1 + buf[4]
      else {
        clearTimeout(t)
        sock.destroy()
        return reject(new Error(`warp socks5 unknown atyp: ${atyp}`))
      }
      const total = 4 + addrLen + 2
      if (buf.length < total) return
      const tail = buf.slice(total)
      clearTimeout(t)
      sock.removeAllListeners("data")
      if (tail.length > 0) sock.unshift(tail)
      resolve(sock)
    })
    sock.on("error", (e) => {
      clearTimeout(t)
      reject(e)
    })
  })
}

// One HTTPS GET through the WARP SOCKS5 listener. HTTP/1.0 so the response
// body is never chunked and ends with the connection.
async function probeViaWarp(host: string, path: string, timeoutMs: number): Promise<string | null> {
  try {
    const sock = await openWarpSocks5(host, 443, timeoutMs)
    const tls = tlsMod.connect({ socket: sock, servername: host, ALPNProtocols: ["http/1.1"] })
    return await new Promise<string | null>((resolve) => {
      let buf = ""
      const t = setTimeout(() => {
        tls.destroy()
        resolve(null)
      }, timeoutMs)
      tls.on("secureConnect", () => {
        tls.write(
          `GET ${path} HTTP/1.0\r\n` +
            `Host: ${host}\r\n` +
            "User-Agent: larpcode-warp-probe/1\r\n" +
            "Cache-Control: no-cache\r\n" +
            "Accept: */*\r\n\r\n",
        )
      })
      tls.on("data", (d: Buffer) => {
        buf += d.toString("utf8")
      })
      tls.on("end", () => {
        clearTimeout(t)
        const idx = buf.indexOf("\r\n\r\n")
        if (idx === -1) return resolve(null)
        if (!/^HTTP\/\d\.\d 200/.test(buf)) return resolve(null)
        resolve(buf.slice(idx + 4).trim())
      })
      tls.on("error", () => {
        clearTimeout(t)
        resolve(null)
      })
    })
  } catch {
    return null
  }
}

// Probe the address the outside world sees THROUGH WARP. In proxy mode a
// plain fetch would leave on the raw connection and measure the ISP address,
// so every probe goes through the SOCKS5 listener. 1.1.1.1's trace endpoint
// is the most reliable through WARP, with the other two as fallbacks.
async function probeEgressIp(timeoutMs: number): Promise<string | null> {
  const targets: Array<{ host: string; path: string; parse: (text: string) => string | null }> = [
    {
      host: "1.1.1.1",
      path: "/cdn-cgi/trace",
      parse: (text) => /(?:^|\n)ip=([^\r\n]+)/.exec(text)?.[1].trim() ?? null,
    },
    {
      host: "www.cloudflare.com",
      path: "/cdn-cgi/trace",
      parse: (text) => /(?:^|\n)ip=([^\r\n]+)/.exec(text)?.[1].trim() ?? null,
    },
    {
      host: "api.ipify.org",
      path: "/",
      parse: (text) => (/^[0-9a-fA-F:.]+$/.test(text) ? text : null),
    },
  ]
  for (const target of targets) {
    const text = await probeViaWarp(target.host, target.path, timeoutMs)
    if (!text) continue
    const ip = target.parse(text)
    if (ip) return ip
  }
  return null
}

async function registrationMissing(warp: string): Promise<boolean> {
  const result = await runWarp(warp, ["registration", "show"], STATUS_TIMEOUT_MS)
  return result.code !== 0 && /missing registration/i.test(`${result.stdout}\n${result.stderr}`)
}

// Is the daemon already configured for proxy mode on our port? `warp-cli
// settings` reports e.g. "Mode: WarpProxy on port 40000" on current builds;
// older builds spell the mode differently, so anything unparseable counts as
// "not confirmed" and the caller cycles the connection through connectWarp()
// instead of trusting it.
async function proxyModeConfirmed(warp: string): Promise<boolean> {
  const result = await runWarp(warp, ["settings"], STATUS_TIMEOUT_MS)
  if (result.code !== 0) return false
  const text = `${result.stdout}\n${result.stderr}`
  const match = /WarpProxy on port (\d+)/i.exec(text) ?? /mode:\s*proxy[^\n]*?(\d{2,5})/i.exec(text)
  return match !== null && Number(match[1]) === WARP_PROXY_PORT
}

// The ONLY way this module connects. Sets proxy mode and the SOCKS port
// before `connect` — connecting first would bring up the full tunnel, even
// if only until the mode change lands. Assumes the daemon is disconnected
// (or that a mode change while connected is acceptable to it; callers that
// find it connected in an unconfirmed mode disconnect first).
async function connectWarp(
  warp: string,
  log: (line: string) => void,
  steps: string[],
  timeoutMs: number,
): Promise<WarpStatus> {
  let mode = await runWarp(warp, ["mode", "proxy"], 15_000)
  if (mode.code !== 0) {
    // Older warp-cli builds use the set-* spellings.
    const legacy = await runWarp(warp, ["set-mode", "proxy"], 15_000)
    steps.push(`mode proxy (legacy set-mode) code=${legacy.code} out=${oneLine(legacy.stdout || legacy.stderr)}`)
    mode = legacy
  } else {
    steps.push(`mode proxy code=${mode.code} out=${oneLine(mode.stdout || mode.stderr)}`)
  }
  log(`[warp] mode proxy code=${mode.code}`)

  let port = await runWarp(warp, ["proxy", "port", String(WARP_PROXY_PORT)], 15_000)
  if (port.code !== 0) {
    const legacy = await runWarp(warp, ["set-proxy-port", String(WARP_PROXY_PORT)], 15_000)
    steps.push(`proxy port ${WARP_PROXY_PORT} (legacy set-proxy-port) code=${legacy.code} out=${oneLine(legacy.stdout || legacy.stderr)}`)
    port = legacy
  } else {
    steps.push(`proxy port ${WARP_PROXY_PORT} code=${port.code} out=${oneLine(port.stdout || port.stderr)}`)
  }
  log(`[warp] proxy port ${WARP_PROXY_PORT} code=${port.code}`)

  if (mode.code !== 0 || port.code !== 0) {
    // Fail closed: connecting now would bring up the full tunnel this
    // module exists to avoid (old warp-cli without proxy mode, or port
    // 40000 already taken by another app). Leave WARP disconnected and
    // report the exact step instead.
    const failed = mode.code !== 0 ? "mode proxy" : `proxy port ${WARP_PROXY_PORT}`
    const detail = oneLine((mode.code !== 0 ? mode : port).stdout || (mode.code !== 0 ? mode : port).stderr)
    steps.push(`connect aborted: ${failed} failed (${detail})`)
    log(`[warp] connect aborted: ${failed} failed; not connecting full-tunnel`)
    return { state: "disconnected", raw: `${failed} failed: ${detail}` }
  }

  const connected = await runWarp(warp, ["connect"], 20_000)
  steps.push(`connect code=${connected.code} out=${oneLine(connected.stdout || connected.stderr)}`)
  log(`[warp] connect code=${connected.code}`)

  const status = await waitForState(warp, "connected", timeoutMs)
  steps.push(`status after connect=${status.state}`)
  log(`[warp] status after connect=${status.state}`)
  return status
}

async function ensureConnected(
  warp: string,
  log: (line: string) => void,
  steps: string[],
  timeoutMs: number,
): Promise<WarpStatus> {
  const current = await readStatus(warp)
  steps.push(`status before connect=${current.state}`)
  if (current.state === "connected" && (await proxyModeConfirmed(warp))) {
    steps.push(`already connected in proxy mode on port ${WARP_PROXY_PORT}`)
    return current
  }
  if (current.state === "connected" || current.state === "connecting") {
    // Connected (or on its way) in a mode we cannot confirm is proxy mode:
    // that is the full tunnel capturing the whole system. Take it down and
    // reconnect through connectWarp() rather than leaving it up.
    steps.push("connected in unconfirmed mode; cycling through proxy mode")
    log("[warp] connected in unconfirmed mode; disconnecting to set proxy mode")
    await runWarp(warp, ["disconnect"], 15_000)
    const down = await waitForState(warp, "disconnected", 15_000)
    steps.push(`disconnected status=${down.state}`)
  }

  if (await registrationMissing(warp)) {
    const created = await runWarp(warp, ["registration", "new"], 35_000)
    steps.push(`registration new (bootstrap) code=${created.code} out=${oneLine(created.stdout || created.stderr)}`)
    log(`[warp] bootstrap registration code=${created.code}`)
  }

  return connectWarp(warp, log, steps, timeoutMs)
}

export type WarpEnsureOutcome =
  | { status: "connected"; wasConnected: boolean; raw: string }
  | { status: "failed"; reason: string; raw: string }
  | { status: "skipped"; reason: string }

// Idempotent "make sure WARP is up in proxy mode" used at sidecar startup
// and before a rotation. It never deletes the registration. A daemon found
// connected in an unconfirmed (presumably full-tunnel) mode is cycled into
// proxy mode; see ensureConnected().
export async function ensureWarpConnected(log = defaultLog): Promise<WarpEnsureOutcome> {
  const warp = findWarp()
  if (!warp) {
    log("[warp] ensure skipped: warp-cli not installed")
    return { status: "skipped", reason: "warp-cli not installed" }
  }
  const steps: string[] = []
  try {
    const before = await readStatus(warp)
    const status = await ensureConnected(warp, log, steps, CONNECT_TIMEOUT_MS)
    if (status.state === "connected") {
      log(`[warp] ensure connected was=${before.state}`)
      return { status: "connected", wasConnected: before.state === "connected", raw: status.raw }
    }
    log(`[warp] ensure failed was=${before.state} now=${status.state}`)
    return { status: "failed", reason: `WARP status is ${status.state}`, raw: status.raw }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log(`[warp] ensure threw: ${message}`)
    return { status: "failed", reason: message, raw: steps.join(" | ") }
  }
}

// Rotate the WARP identity and leave the tunnel connected. Returns a structured
// outcome instead of throwing so callers can report it without failing the
// surrounding request or reset.
export async function rotateWarpEgress(options: WarpRotationOptions = {}): Promise<WarpCycleOutcome> {
  const warp = findWarp()
  const log = options.log ?? defaultLog
  if (!warp) {
    log("[warp] rotation skipped: warp-cli not installed")
    return { status: "skipped", reason: "warp-cli not installed" }
  }

  const steps: string[] = []
  const step = (line: string) => {
    steps.push(line)
    log(`[warp] ${line}`)
  }
  const connectTimeout = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
  const probeTimeout = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS

  let ipBefore: string | null = null
  let lastStep = "prepare"

  try {
    // Measure only after WARP is up. If it was disconnected, the "before"
    // address would be the raw ISP address and a successful WARP connect would
    // look like a rotation even though no identity changed.
    const initial = await ensureConnected(warp, log, steps, connectTimeout)
    step(`initial status=${initial.state}`)
    if (initial.state !== "connected") {
      return {
        status: "failed",
        step: "connect",
        error: `WARP did not reach Connected (status: ${initial.state})`,
        steps,
      }
    }

    ipBefore = await probeEgressIp(8_000)
    step(`ip_before=${ipBefore ?? "unknown"}`)

    // Disconnect fully. `warp-cli` accepts commands while the tunnel is still
    // tearing down, and deleting a registration before the daemon notices is
    // exactly how the old code produced "Old registration is still around".
    lastStep = "disconnect"
    await runWarp(warp, ["disconnect"], 15_000)
    const down = await waitForState(warp, "disconnected", 15_000)
    step(`disconnected status=${down.state}`)

    lastStep = "registration"
    const show = await runWarp(warp, ["registration", "show"], STATUS_TIMEOUT_MS)
    const freeAccount = /Account type:\s*Free/i.test(`${show.stdout}\n${show.stderr}`)
    let registrationRotated = false

    if (!freeAccount) {
      // Deleting a Zero Trust registration would remove the user's
      // organization binding. Rotate tunnel keys instead and leave the
      // registration untouched.
      step("registration keep: account is not a free consumer registration")
    } else {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const deleted = await runWarp(warp, ["registration", "delete"], 20_000)
        step(
          `registration delete attempt=${attempt} code=${deleted.code} out=${oneLine(deleted.stdout || deleted.stderr)}`,
        )
        if (await registrationMissing(warp)) {
          registrationRotated = true
          break
        }
        await sleep(1_000)
      }

      if (registrationRotated) {
        const created = await runWarp(warp, ["registration", "new"], 35_000)
        step(`registration new code=${created.code} out=${oneLine(created.stdout || created.stderr)}`)
        if (created.code !== 0 && !/already/i.test(`${created.stdout}\n${created.stderr}`)) {
          registrationRotated = false
        }
      }
    }

    if (!registrationRotated) {
      lastStep = "rotate-keys"
      const rotated = await runWarp(warp, ["tunnel", "rotate-keys"], 20_000)
      step(`rotate-keys code=${rotated.code} out=${oneLine(rotated.stdout || rotated.stderr)}`)
      if (rotated.code !== 0) {
        // The delete may have succeeded while `registration new` failed. Do
        // not return with WARP down: recreate a registration, then reconnect
        // below. The egress probe still decides whether the identity moved.
        step("rotate-keys failed; attempting registration recovery")
        if (await registrationMissing(warp)) {
          const recovered = await runWarp(warp, ["registration", "new"], 35_000)
          step(`registration recovery code=${recovered.code} out=${oneLine(recovered.stdout || recovered.stderr)}`)
        }
      }
    }

    lastStep = "connect"
    // connectWarp() re-asserts proxy mode before connecting: replacing the
    // registration above may have reset the daemon's mode to the full-tunnel
    // default.
    let up = await connectWarp(warp, log, steps, connectTimeout)

    if (up.state !== "connected") {
      // One bounded retry. A protocol handshake can lose the first attempt
      // without leaving the daemon in a bad state.
      await runWarp(warp, ["disconnect"], 10_000)
      up = await connectWarp(warp, log, steps, connectTimeout)
      step(`retry status=${up.state}`)
    }

    if (up.state !== "connected") {
      // Never return with WARP down. Leave the daemon trying (in proxy mode)
      // even when the rotation is reported as failed.
      await connectWarp(warp, log, steps, 10_000)
      return {
        status: "failed",
        step: "connect",
        error: `WARP status is ${up.state} after reconnect`,
        ip_before: ipBefore,
        steps,
      }
    }

    // The tunnel reports Connected before the egress route always settles.
    let ipAfter: string | null = null
    const deadline = Date.now() + probeTimeout
    while (Date.now() < deadline) {
      ipAfter = await probeEgressIp(6_000)
      if (ipAfter) break
      await sleep(1_500)
    }
    step(`ip_after=${ipAfter ?? "unknown"}`)

    if (!ipAfter) return { status: "unverified", ip_before: ipBefore, ip_after: null, steps }
    if (!ipBefore) return { status: "unverified", ip_before: null, ip_after: ipAfter, steps }
    if (ipBefore === ipAfter) {
      return { status: "same_ip", ip: ipAfter, ip_before: ipBefore, ip_after: ipAfter, steps }
    }
    return { status: "rotated", ip_before: ipBefore, ip_after: ipAfter, steps }
  } catch (error) {
    // A thrown step (spawn failure, timeout, unexpected output) must not leave
    // WARP down. Try one last proxy-mode connect before reporting.
    const message = error instanceof Error ? error.message : String(error)
    step(`exception step=${lastStep} error=${message}`)
    try {
      await connectWarp(warp, log, steps, 10_000)
    } catch {
      /* best effort */
    }
    return { status: "failed", step: lastStep, error: message, ip_before: ipBefore, steps }
  }
}
