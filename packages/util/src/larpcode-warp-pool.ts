// Cloudflare WARP endpoint pool, profile tuning, and registration backoff.
//
// Cloudflare exposes several anycast WireGuard endpoints/ports. wgcf writes a
// single `engage.cloudflareclient.com:2408` endpoint, which can be blocked or
// slow on some networks; rotating across the known anycast endpoints keeps a
// fresh registration usable. Profiles also get a conservative MTU (1280) and a
// 15 second keepalive so the userspace tunnel survives NAT timeouts.
//
// Older LarpCode builds wrote wireproxy's `CheckAlive` / `CheckAliveInterval`
// health pings into the profile. Those ICMP pings can time out while the
// tunnel itself is healthy (and make wireproxy leak ping sockets), so tuning
// strips them and readiness is proven with the WireGuard handshake log plus a
// real HTTPS trace through the proxy instead.
//
// Registration can be rate-limited (HTTP 429). The backoff timestamp persists
// in the owner's WARP state directory so a restart cannot hammer Cloudflare.

import { randomBytes } from "node:crypto"
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const WARP_MTU = 1280
export const WARP_KEEPALIVE_SECS = 15
export const DEFAULT_WARP_ENDPOINT = "engage.cloudflareclient.com:2408"

/** Cloudflare anycast WireGuard endpoints observed in the wild. */
export const WARP_ENDPOINTS = [
  "162.159.192.1:2408",
  "162.159.195.1:2408",
  "162.159.192.1:4198",
  "162.159.192.1:4500",
  "188.114.97.1:4500",
  "162.159.192.1:854",
  "162.159.192.1:1701",
  "188.114.96.1:2408",
  "162.159.192.1:500",
  "162.159.193.1:2408",
  "162.159.193.1:500",
  "162.159.193.1:4500",
  // Additional clean Anycast hosts/ports. More entry points give rotation
  // more distinct paths without registering a new Cloudflare device.
  "162.159.192.2:2408",
  "162.159.193.5:2408",
  "188.114.98.1:2408",
  "188.114.99.1:2408",
  "188.114.96.1:500",
  "188.114.97.1:500",
  "188.114.96.1:4500",
  "188.114.98.1:4500",
  "162.159.193.1:1701",
  "162.159.193.1:854",
  "162.159.192.1:880",
  "162.159.193.1:880",
] as const

/** The four endpoints the older LarpCode builds tried in order. */
export const LEGACY_WARP_ENDPOINTS = [
  "162.159.192.1:2408",
  "162.159.192.1:500",
  "162.159.192.1:1701",
  "162.159.192.1:4500",
] as const

export const REGISTRATION_BACKOFF_MS = 15 * 60_000
/** Cloudflare 1015 (and the plain-text parse error usque reports for it) clears faster than a 429 ban. */
export const TRANSIENT_RATE_LIMIT_BACKOFF_MS = 60_000

const ENDPOINT_PATTERN = /^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?):\d{1,5}$/

export function validWarpEndpoint(value: string): boolean {
  const trimmed = value.trim()
  if (!ENDPOINT_PATTERN.test(trimmed)) return false
  const port = Number(trimmed.slice(trimmed.lastIndexOf(":") + 1))
  return Number.isInteger(port) && port > 0 && port <= 65_535
}

/** Endpoint pool, with `LARPCODE_WARP_ENDPOINTS` (comma separated) as an override. */
export function warpEndpointPool(): string[] {
  const env = process.env.LARPCODE_WARP_ENDPOINTS
  if (env !== undefined) {
    const custom = env
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value.length > 0 && validWarpEndpoint(value))
    if (custom.length > 0) return custom
  }
  return [...WARP_ENDPOINTS]
}

/** Pick one endpoint from the pool. Random by default; injectable for tests. */
export function chooseWarpEndpoint(random: () => number = Math.random, pool = warpEndpointPool()): string {
  if (pool.length === 0) return DEFAULT_WARP_ENDPOINT
  const index = Math.min(pool.length - 1, Math.max(0, Math.floor(random() * pool.length)))
  return pool[index]!
}

function sectionRange(lines: string[], name: string): { start: number; end: number } | undefined {
  const header = new RegExp(`^\\s*\\[${name}\\]\\s*$`)
  const start = lines.findIndex((line) => header.test(line))
  if (start === -1) return undefined
  let end = lines.length
  for (let index = start + 1; index < lines.length; index++) {
    if (/^\s*\[[^\]]+\]\s*$/.test(lines[index]!)) {
      end = index
      break
    }
  }
  return { start, end }
}

function upsertLine(lines: string[], section: { start: number; end: number }, key: string, value: string): void {
  const pattern = new RegExp(`^\\s*${key}\\s*=`, "i")
  for (let index = section.start + 1; index < section.end; index++) {
    if (pattern.test(lines[index]!)) {
      lines[index] = `${key} = ${value}`
      return
    }
  }
  // Insert after the last non-empty line in the section so blank separators
  // between sections stay intact.
  let insertAt = section.end
  while (insertAt > section.start + 1 && lines[insertAt - 1]!.trim() === "") insertAt--
  lines.splice(insertAt, 0, `${key} = ${value}`)
}

/** Rewrite the WireGuard `Endpoint` in a wgcf profile. */
export function rewriteWarpEndpoint(profile: string, endpoint: string): string {
  if (!validWarpEndpoint(endpoint)) return profile
  const lines = profile.split(/\r?\n/)
  const peer = sectionRange(lines, "Peer")
  if (!peer) return profile
  upsertLine(lines, peer, "Endpoint", endpoint.trim())
  return lines.join("\n")
}

/**
 * Apply LarpCode's WireGuard tuning: MTU 1280, 15s keepalive, and the chosen
 * endpoint. Existing values are replaced, not appended, and legacy wireproxy
 * `CheckAlive` / `CheckAliveInterval` health-check keys are stripped.
 */
export function tuneWarpProfile(profile: string, endpoint?: string): string {
  const lines = profile
    .split(/\r?\n/)
    .filter((line) => !/^\s*CheckAlive(?:Interval)?\s*=/i.test(line))
  const iface = sectionRange(lines, "Interface")
  if (iface) {
    upsertLine(lines, iface, "MTU", String(WARP_MTU))
  }
  const peer = sectionRange(lines, "Peer")
  if (peer) {
    upsertLine(lines, peer, "PersistentKeepalive", String(WARP_KEEPALIVE_SECS))
    if (endpoint && validWarpEndpoint(endpoint)) upsertLine(lines, peer, "Endpoint", endpoint.trim())
  }
  return lines.join("\n")
}

export type RegistrationBackoff = {
  readonly until: number
  readonly at: number
  readonly reason?: string
}

function backoffFile(dir: string): string {
  return join(dir, "registration-backoff.json")
}

export function readRegistrationBackoff(dir: string, now = Date.now()): RegistrationBackoff | undefined {
  try {
    const file = backoffFile(dir)
    if (!existsSync(file)) return undefined
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<RegistrationBackoff>
    if (typeof value.until !== "number" || !Number.isFinite(value.until)) return undefined
    if (value.until <= now) return undefined
    return {
      until: value.until,
      at: typeof value.at === "number" ? value.at : now,
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
    }
  } catch {
    return undefined
  }
}

export function registrationBackoffRemaining(dir: string, now = Date.now()): number {
  const backoff = readRegistrationBackoff(dir, now)
  return backoff ? Math.max(0, backoff.until - now) : 0
}

export function noteRegistrationBackoff(
  dir: string,
  now = Date.now(),
  durationMs = REGISTRATION_BACKOFF_MS,
  reason?: string,
): RegistrationBackoff {
  const record: RegistrationBackoff = {
    at: now,
    until: now + Math.max(1_000, Math.floor(durationMs)),
    ...(reason ? { reason } : {}),
  }
  try {
    mkdirSync(dir, { recursive: true })
    const file = backoffFile(dir)
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(record, null, 2), { encoding: "utf8", mode: 0o600 })
    const { renameSync } = require("node:fs") as typeof import("node:fs")
    renameSync(temp, file)
  } catch {
    /* best effort; in-memory callers still see the failure */
  }
  return record
}

export function clearRegistrationBackoff(dir: string): void {
  try {
    rmSync(backoffFile(dir), { force: true })
  } catch {
    /* ignore */
  }
}

export const REGISTRATION_LOCK_FILE = "register.lock"
export const REGISTRATION_LOCK_STALE_MS = 90_000
export const REGISTRATION_LOCK_TIMEOUT_MS = 55_000
const REGISTRATION_LOCK_POLL_MS = 150

type RegistrationLockRecord = {
  readonly pid?: number
  readonly at?: number
  readonly token?: string
}

export type RegistrationLockOptions = {
  readonly timeoutMs?: number
  readonly staleMs?: number
  readonly pollMs?: number
  readonly now?: () => number
  readonly pid?: number
}

export type RegistrationLockResult =
  | { readonly ok: true; readonly path: string; readonly release: () => void }
  | { readonly ok: false; readonly pid?: number; readonly error: string }

function registrationLockFile(dir: string): string {
  return join(dir, REGISTRATION_LOCK_FILE)
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function readLockRecord(file: string): RegistrationLockRecord | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as RegistrationLockRecord
    if (!value || typeof value !== "object") return undefined
    return {
      ...(typeof value.pid === "number" ? { pid: value.pid } : {}),
      ...(typeof value.at === "number" ? { at: value.at } : {}),
      ...(typeof value.token === "string" ? { token: value.token } : {}),
    }
  } catch {
    return undefined
  }
}

function lockIsStale(file: string, now: number, staleMs: number): boolean {
  const record = readLockRecord(file)
  if (record?.pid !== undefined && !pidAlive(record.pid)) return true
  if (record?.at !== undefined && now - record.at > staleMs) return true
  if (record) return false
  try {
    return now - statSync(file).mtimeMs > staleMs
  } catch {
    return true
  }
}

/**
 * Cross-process registration lock shared by `wgcf register` and `usque register`
 * so concurrent rotations cannot burn rate limits or race identity files. The
 * lock file holds the owner pid, time, and a token; broken or dead-owner locks
 * are reclaimed after a bounded check.
 */
export async function acquireRegistrationLock(
  dir: string,
  options?: RegistrationLockOptions,
): Promise<RegistrationLockResult> {
  const timeoutMs = options?.timeoutMs ?? REGISTRATION_LOCK_TIMEOUT_MS
  const staleMs = options?.staleMs ?? REGISTRATION_LOCK_STALE_MS
  const pollMs = Math.max(1, options?.pollMs ?? REGISTRATION_LOCK_POLL_MS)
  const now = options?.now ?? Date.now
  const pid = options?.pid ?? process.pid
  const file = registrationLockFile(dir)
  const started = now()

  for (;;) {
    try {
      mkdirSync(dir, { recursive: true })
      const fd = openSync(file, "wx", 0o600)
      const token = randomBytes(8).toString("hex")
      try {
        try {
          writeFileSync(fd, JSON.stringify({ pid, at: now(), token }), "utf8")
        } finally {
          closeSync(fd)
        }
      } catch (error) {
        rmSync(file, { force: true })
        throw error
      }
      let released = false
      return {
        ok: true,
        path: file,
        release: () => {
          if (released) return
          released = true
          try {
            if (readLockRecord(file)?.token === token) rmSync(file, { force: true })
          } catch {
            /* already gone or unreadable; nothing else owns this token */
          }
        },
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "EEXIST")
        return {
          ok: false,
          error: `Could not create the WARP registration lock: ${error instanceof Error ? error.message : String(error)}`,
        }
    }

    if (lockIsStale(file, now(), staleMs)) {
      rmSync(file, { force: true })
      continue
    }
    if (now() - started >= timeoutMs) {
      const holder = readLockRecord(file)
      return {
        ok: false,
        ...(holder?.pid !== undefined ? { pid: holder.pid } : {}),
        error: `Another WARP registration is already running${holder?.pid !== undefined ? ` (pid ${holder.pid})` : ""}. Wait for it to finish and try again.`,
      }
    }
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs))
  }
}

/**
 * Cloudflare 1015 is a soft rate limit. usque tries to JSON-decode the plain
 * text "error code: 1015" response and reports a parse error instead, so both
 * shapes must classify as rate-limit rather than a permanent failure.
 */
export function isTransientRegistrationRateLimit(text: string): boolean {
  return /\b1015\b|error code:\s*1015|failed to parse error response|invalid character 'e' looking for beginning of value/i.test(
    text,
  )
}

/** wgcf/usque report Cloudflare 429 and 1015 rate limits as text on stderr or stdout. */
export function isRegistrationRateLimit(text: string): boolean {
  return (
    /\b429\b|too many requests|rate[ -]?limit|try again later/i.test(text) ||
    isTransientRegistrationRateLimit(text)
  )
}

/** 1015/parse soft limits back off briefly; 429 bans keep the full 15 minute backoff. */
export function registrationBackoffDuration(text: string): number {
  return isTransientRegistrationRateLimit(text) ? TRANSIENT_RATE_LIMIT_BACKOFF_MS : REGISTRATION_BACKOFF_MS
}

export type RegistrationFailureKind = "rate-limit" | "https-interception" | "proxy" | "other"

const HTTPS_INTERCEPTION =
  /http: server gave HTTP response to HTTPS client|first record does not look like a TLS handshake/i
const PROXY_CONNECT_FAILURE = /proxyconnect tcp:/i

/**
 * Distinguish Cloudflare rate limits from local TLS/proxy interception so a
 * broken proxy path never starts the 15-minute registration backoff or gets
 * mislabeled as Cloudflare throttling.
 */
export function classifyRegistrationFailure(text: string): RegistrationFailureKind {
  if (HTTPS_INTERCEPTION.test(text)) return "https-interception"
  if (PROXY_CONNECT_FAILURE.test(text)) return "proxy"
  if (isRegistrationRateLimit(text)) return "rate-limit"
  return "other"
}
