import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  BURNED_IP_TTL_MS,
  burnedIps,
  burnIp,
  clearBurnedIps,
  historyPath,
  ipUsage,
  isBurnedIp,
  noteIpTokens,
  noteIpUsage,
  recordRotation,
  resetEgressHistory,
  rotationHistory,
} from "../src/larpcode-egress-history.js"
import { nextFreeReset } from "../src/larpcode-egress-identity.js"

const savedData = process.env.XDG_DATA_HOME
const tempDirs: string[] = []

function isolate() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-egress-history-test-"))
  tempDirs.push(dir)
  process.env.XDG_DATA_HOME = dir
  return dir
}

afterEach(() => {
  if (savedData === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = savedData
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("persisted egress history", () => {
  test("records rotations newest-first and caps the file at 100 entries", () => {
    const dir = isolate()
    expect(historyPath()).toBe(path.join(dir, "opencode", "larpcode", "egress", "history.json"))
    expect(rotationHistory()).toEqual([])

    const now = 1_700_000_000_000
    for (let i = 0; i < 105; i++) {
      recordRotation(
        {
          at: now + i,
          mode: i % 2 === 0 ? "warp" : "tor",
          status: "rotated",
          ipBefore: `203.0.113.${i}`,
          ipAfter: `198.51.100.${i}`,
        },
        now + i,
      )
    }
    const all = rotationHistory(200, now + 200)
    expect(all).toHaveLength(100)
    expect(all[0]?.at).toBe(now + 104)
    expect(all.at(-1)?.at).toBe(now + 5)
    expect(rotationHistory(3, now + 200).map((entry) => entry.at)).toEqual([now + 104, now + 103, now + 102])
  })

  test("sanitizes corrupt and malformed history entries", () => {
    isolate()
    const file = historyPath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(
      file,
      JSON.stringify({
        rotations: [
          { at: 1, mode: "warp", status: "failed", ipBefore: null, ipAfter: null, error: "boom", retryAfterMs: 500 },
          { at: "bad", mode: "warp", status: "failed" },
          null,
        ],
        burned: [{ ip: "203.0.113.9", at: Date.now(), reason: "quota", mode: "warp" }, { ip: 4 }],
        usage: [
          { ip: "203.0.113.9", requests: 2.8, tokens: -5, firstAt: 10, lastAt: 20 },
          { ip: "missing-requests", firstAt: 1 },
        ],
      }),
      "utf8",
    )
    expect(rotationHistory(10)).toEqual([
      {
        at: 1,
        mode: "warp",
        status: "failed",
        ipBefore: null,
        ipAfter: null,
        error: "boom",
        retryAfterMs: 500,
      },
    ])
    expect(burnedIps()).toEqual([{ ip: "203.0.113.9", at: expect.any(Number), reason: "quota", mode: "warp" }])
    expect(ipUsage()).toEqual([
      { ip: "203.0.113.9", requests: 2, tokens: 0, firstAt: 10, lastAt: 20 },
    ])
  })

  test("burns IPs for 24 hours, updates duplicates, and keeps usage markers in sync", () => {
    isolate()
    const now = 1_700_000_000_000
    noteIpUsage("203.0.113.7", { tokens: 120 }, now)
    expect(burnIp("203.0.113.7", "quota limit", "warp", now)).toEqual([
      { ip: "203.0.113.7", at: now, reason: "quota limit", mode: "warp" },
    ])
    expect(isBurnedIp("203.0.113.7", now + 1_000)).toBe(true)
    expect(ipUsage(now)[0]?.burnedAt).toBe(now)

    // Updating an existing entry refreshes its timestamp and reason without duplicating.
    burnIp("203.0.113.7", "same ip", "tor", now + 5_000)
    expect(burnedIps(now + 5_000)).toEqual([
      { ip: "203.0.113.7", at: now + 5_000, reason: "same ip", mode: "tor" },
    ])
    expect(isBurnedIp("203.0.113.7", now + 5_000 + BURNED_IP_TTL_MS - 1)).toBe(true)
    expect(isBurnedIp("203.0.113.7", now + 5_000 + BURNED_IP_TTL_MS)).toBe(false)
    expect(isBurnedIp(undefined, now)).toBe(false)
    expect(isBurnedIp("", now)).toBe(false)

    clearBurnedIps()
    expect(burnedIps(now + 5_000)).toEqual([])
    expect(ipUsage(now)[0]?.burnedAt).toBeUndefined()
  })

  test("burns IPv6 /64 prefixes until the daily reset and dedupes legacy exact addresses", () => {
    isolate()
    const now = Date.UTC(2026, 11, 22, 10, 0, 0)
    const reset = nextFreeReset(now)
    noteIpUsage("2a09:bac5:509:2e6::4a:6f", { tokens: 5 }, now)
    expect(burnIp("2a09:bac5:509:2e6::4a:6f", "quota limit", "warp", now)).toEqual([
      { ip: "2a09:bac5:509:2e6::", at: now, reason: "quota limit", mode: "warp" },
    ])
    expect(isBurnedIp("2a09:bac5:509:2e6::4a:8e", now + 1_000)).toBe(true)
    expect(isBurnedIp("2a09:bac5:509:2e6::4a:8e", reset - 1)).toBe(true)
    expect(isBurnedIp("2a09:bac5:509:2e6::4a:8e", reset)).toBe(false)
    expect(isBurnedIp("2a09:bac5:50a:36e6::578:6", now)).toBe(false)
    expect(ipUsage(now)[0]?.burnedAt).toBe(now)

    burnIp("2a09:bac5:509:2e6::4a:8e", "same prefix", "warp", now + 5_000)
    expect(burnedIps(now + 5_000)).toEqual([
      { ip: "2a09:bac5:509:2e6::", at: now + 5_000, reason: "same prefix", mode: "warp" },
    ])

    const file = historyPath()
    fs.writeFileSync(
      file,
      JSON.stringify({
        burned: [
          { ip: "2a09:bac5:509:2e6::4a:6f", at: now - 2_000, reason: "old", mode: "warp" },
          { ip: "2a09:bac5:509:2e6::4a:8e", at: now - 1_000, reason: "new", mode: "warp" },
          { ip: "2a09:bac5:50a:36e6::578:6", at: now - 3_000, reason: "other", mode: "warp" },
        ],
      }),
      "utf8",
    )
    expect(burnedIps(now)).toEqual([
      { ip: "2a09:bac5:509:2e6::", at: now - 1_000, reason: "new", mode: "warp" },
      { ip: "2a09:bac5:50a:36e6::", at: now - 3_000, reason: "other", mode: "warp" },
    ])
  })

  test("counts per-IP requests and tokens, preserving firstAt and updating lastAt", () => {
    isolate()
    const now = 1_700_000_000_000
    noteIpUsage(undefined, {}, now)
    noteIpUsage("", {}, now)
    expect(ipUsage(now)).toEqual([])

    noteIpUsage("203.0.113.5", { tokens: 100 }, now)
    noteIpUsage("203.0.113.5", { tokens: 50.9 }, now + 100)
    noteIpUsage("203.0.113.5", {}, now + 200)
    expect(ipUsage(now + 300)).toEqual([
      { ip: "203.0.113.5", requests: 3, tokens: 150, firstAt: now, lastAt: now + 200 },
    ])
  })

  test("records per-exit success/limit counts and recovery timing without changing legacy rows", () => {
    isolate()
    const now = 1_700_000_000_000
    noteIpUsage("203.0.113.5", { outcome: "limit" }, now)
    expect(ipUsage(now)[0]).toMatchObject({ ip: "203.0.113.5", requests: 1, limits: 1, lastLimitAt: now })
    expect(ipUsage(now)[0]?.successes).toBeUndefined()
    noteIpUsage("203.0.113.5", { outcome: "success" }, now + 2_500)
    expect(ipUsage(now + 3_000)[0]).toEqual({
      ip: "203.0.113.5",
      requests: 2,
      tokens: 0,
      firstAt: now,
      lastAt: now + 2_500,
      successes: 1,
      limits: 1,
      lastSuccessAt: now + 2_500,
      lastLimitAt: now,
      recoveredAt: now + 2_500,
      recoveryMs: 2_500,
    })
    // Repeated clean answers keep the recorded recovery but increment successes.
    noteIpUsage("203.0.113.5", { outcome: "success" }, now + 4_000)
    expect(ipUsage(now + 5_000)[0]).toMatchObject({
      successes: 2,
      limits: 1,
      recoveryMs: 2_500,
      lastSuccessAt: now + 4_000,
    })
    // Streaming token deltas do not count as another request.
    noteIpTokens("203.0.113.5", 1_200, now + 5_000)
    expect(ipUsage(now + 6_000)[0]).toMatchObject({ requests: 3, tokens: 1_200, lastAt: now + 5_000 })
    noteIpTokens("203.0.113.6", 300, now + 6_000)
    expect(ipUsage(now + 7_000).find((entry) => entry.ip === "203.0.113.6")).toMatchObject({
      requests: 0,
      tokens: 300,
    })
  })

  test("resetEgressHistory clears rotations, burned IPs, and usage", () => {
    isolate()
    recordRotation({ at: 1, mode: "warp", status: "rotated", ipBefore: "1.1.1.1", ipAfter: "2.2.2.2" })
    burnIp("2.2.2.2", "quota", "warp")
    noteIpUsage("2.2.2.2")
    resetEgressHistory()
    expect(rotationHistory()).toEqual([])
    expect(burnedIps()).toEqual([])
    expect(ipUsage()).toEqual([])
  })
})
