import { afterAll, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { buildDashboardPayload, buildExportPayload, buildTokensPayload } from "../src/larpcode-dashboard.js"
import { collectUsage, clampUsageDays } from "../src/larpcode-usage.js"
import { parseProxyUrl, proxyLabel } from "../src/larpcode-proxy.js"
import { noteLimitEvent, recoverLimitEvent, limitEvents } from "../src/larpcode-egress-history.js"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-usage-test-"))
const savedData = process.env.XDG_DATA_HOME
process.env.XDG_DATA_HOME = path.join(root, "xdg")

afterAll(() => {
  if (savedData === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = savedData
  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch {
    /* Windows may hold a short-lived handle on the closed SQLite file */
  }
})

describe("local usage aggregation", () => {
  test("clamps day windows", () => {
    expect(clampUsageDays(undefined)).toBe(30)
    expect(clampUsageDays(0)).toBe(30)
    expect(clampUsageDays(-5)).toBe(1)
    expect(clampUsageDays(999)).toBe(366)
  })

  test("aggregates assistant rows from a read-only SQLite database", async () => {
    const dbPath = path.join(root, "opencode.db")
    const db = new Database(dbPath)
    db.exec("CREATE TABLE session_message (type TEXT, time_created INTEGER, data TEXT)")
    const now = Date.now()
    const insert = db.prepare("INSERT INTO session_message (type, time_created, data) VALUES (?, ?, ?)")
    insert.run(
      "assistant",
      now,
      JSON.stringify({
        model: { id: "big-pickle", providerID: "opencode" },
        tokens: { input: 10, output: 20, reasoning: 5, cache: { read: 100, write: 7 } },
      }),
    )
    insert.run(
      "assistant",
      now,
      JSON.stringify({
        model: { id: "big-pickle", providerID: "opencode" },
        tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 3, write: 0 } },
      }),
    )
    insert.run(
      "user",
      now,
      JSON.stringify({
        model: { id: "ignored", providerID: "opencode" },
        tokens: { input: 999, output: 999, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
    )
    db.close()

    const payload = await collectUsage({ days: 30, dbPath })
    expect(payload.ok).toBe(true)
    if (!payload.ok) return
    expect(payload.totals.requests).toBe(2)
    expect(payload.totals.tokens).toBe(148)
    expect(payload.totals.input).toBe(11)
    expect(payload.totals.output).toBe(22)
    expect(payload.totals.reasoning).toBe(5)
    expect(payload.totals.cacheRead).toBe(103)
    expect(payload.totals.cacheWrite).toBe(7)
    expect(payload.models[0]).toMatchObject({ model: "big-pickle", provider: "opencode", tokens: 148, requests: 2 })
    expect(payload.daily).toHaveLength(30)
    expect(payload.daily.at(-1)?.tokens).toBe(148)
  })
})

describe("tokens dashboard projections", () => {
  test("computes token totals, recovery stats, and per-exit rates", () => {
    const localUsage = {
      ok: true as const,
      from: 0,
      to: 1,
      days: 30,
      generatedAt: 1,
      totals: { requests: 0, tokens: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      daily: [],
      models: [],
    }
    const usageEntries = [
      {
        ip: "203.0.113.10",
        requests: 4,
        tokens: 400,
        firstAt: 1,
        lastAt: 4,
        successes: 3,
        limits: 1,
        recoveryMs: 1200,
      },
      { ip: "203.0.113.11", requests: 1, tokens: 100, firstAt: 1, lastAt: 1, successes: 1, limits: 0 },
    ]
    const events = [
      {
        at: 10,
        sessionID: "s1",
        kind: "limit" as const,
        ip: "203.0.113.10",
        recoveredAt: 1210,
        recoveryMs: 1200,
      },
      { at: 20, sessionID: "s2", kind: "limit" as const, ip: "203.0.113.11" },
    ]
    const tokens = buildTokensPayload({ exitIp: "203.0.113.10", usageEntries, limitEvents: events })
    expect(tokens.ok).toBe(true)
    expect(tokens.allTime.total).toBe(500)
    expect(tokens.ip).toBe("203.0.113.10")
    expect(tokens.ipTokens.total).toBe(400)
    expect(tokens.ipCount).toBe(2)
    expect(tokens.openLimitEvents).toBe(1)
    expect(tokens.latestRecoveryMs).toBe(1200)
    expect(tokens.avgRecoveryMs).toBe(1200)
    expect(tokens.perExit[0]).toMatchObject({ ip: "203.0.113.10", tokens: 400, successRate: 0.75, limits: 1 })

    const dashboard = buildDashboardPayload({
      state: { mode: "warp", phase: "ready", exitIp: "203.0.113.10" },
      usageEntries,
      limitEvents: events,
      localUsage,
      now: 123,
    })
    expect(dashboard.generatedAt).toBe(123)
    expect(dashboard.usage).toBe(localUsage)

    const exported = buildExportPayload({
      exitIp: "203.0.113.10",
      usageEntries,
      limitEvents: events,
      rotations: [],
      localUsage,
      now: 456,
    })
    expect(exported.ok).toBe(true)
    expect(exported.exportedAt).toBe(456)
    expect(exported.tokens.ipTokens.total).toBe(400)
    expect(exported.limitEvents).toHaveLength(2)
  })

  test("persists bounded limit events and closes them on recovery", () => {
    const start = Date.now()
    noteLimitEvent("session-a", { ip: "198.51.100.1" }, start)
    noteLimitEvent("session-a", { ip: "198.51.100.1" }, start + 5) // duplicate open event is ignored
    expect(limitEvents().filter((event) => event.sessionID === "session-a" && event.recoveredAt === undefined)).toHaveLength(1)
    recoverLimitEvent("session-a", undefined, start + 500)
    const closed = limitEvents().find((event) => event.sessionID === "session-a")
    expect(closed?.recoveredAt).toBe(start + 500)
    expect(closed?.recoveryMs).toBe(500)
  })
})

describe("custom proxy parsing", () => {
  test("parses supported schemes and hides credentials in labels", () => {
    expect(parseProxyUrl("http://user:pass@proxy.example:8080")).toMatchObject({
      protocol: "http:",
      host: "proxy.example",
      port: 8080,
      username: "user",
      password: "pass",
    })
    expect(parseProxyUrl("socks5://127.0.0.1:1080")).toMatchObject({ protocol: "socks5:", host: "127.0.0.1", port: 1080 })
    expect(parseProxyUrl("ftp://127.0.0.1:21")).toBeUndefined()
    expect(proxyLabel("http://user:pass@proxy.example:8080")).toBe("proxy.example:8080")
  })
})
