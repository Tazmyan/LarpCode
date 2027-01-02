import { afterAll, afterEach, describe, expect } from "bun:test"
import { Database as BunDatabase } from "bun:sqlite"
import { Context, Effect } from "effect"
import { sql } from "drizzle-orm"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { it } from "../../core/test/lib/effect"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-server-routes-test-"))
const configRoot = path.join(root, "config")
const envKeys = [
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CONFIG_HOME",
  "LARPCODE_DESKTOP_XDG_ROOT",
  "OPENCODE_DESKTOP_TEST_ROOT",
  "LARPCODE_OPENCODE_DB",
  "OPENCODE_DB",
  "LARPCODE_EGRESS",
  "LARPCODE_WARP_PROTOCOL",
  "LARPCODE_AUTO_JB_CATALOG_URL",
  "LARPCODE_AUTO_JB_FREE_MODELS",
  "LARPCODE_AUTO_ROTATE",
  "LARPCODE_AUTO_ROTATE_MAX_PER_HOUR",
] as const
const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]])) as Record<
  (typeof envKeys)[number],
  string | undefined
>
function applyTestEnv() {
  process.env.XDG_DATA_HOME = root
  process.env.XDG_STATE_HOME = path.join(root, "state")
  process.env.XDG_CONFIG_HOME = configRoot
  process.env.LARPCODE_DESKTOP_XDG_ROOT = path.join(root, "desktop", "xdg")
  process.env.OPENCODE_DESKTOP_TEST_ROOT = path.join(root, "desktop-test")
  delete process.env.LARPCODE_OPENCODE_DB
  delete process.env.OPENCODE_DB
  process.env.LARPCODE_EGRESS = "direct"
  process.env.LARPCODE_AUTO_JB_CATALOG_URL = ""
  delete process.env.LARPCODE_AUTO_JB_FREE_MODELS
  delete process.env.LARPCODE_WARP_PROTOCOL
  delete process.env.LARPCODE_AUTO_ROTATE
  delete process.env.LARPCODE_AUTO_ROTATE_MAX_PER_HOUR
}
applyTestEnv()

const { serveRoutes } = await import("./fixture/routes")
const { Database } = await import("@opencode/core/database/database")
const core = await import("@opencode/core/larpcode-abliterated")
const settings = await import("@opencode/util/larpcode-settings")
const state = await import("@opencode/util/larpcode-egress-state")
const history = await import("@opencode/util/larpcode-egress-history")
const router = await import("@opencode/util/larpcode-egress-router")
const service = await import("@opencode/core/larpcode-egress-service")

afterAll(() => {
  router.uninstallGlobalEgressFetch()
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  fs.rmSync(root, { recursive: true, force: true })
})

afterEach(() => {
  applyTestEnv()
  router.uninstallGlobalEgressFetch()
  service._resetEgressServiceForTests()
  state.resetEgressSnapshot()
  history.resetEgressHistory()
  fs.rmSync(path.join(root, "opencode"), { recursive: true, force: true })
  fs.rmSync(path.join(root, "state"), { recursive: true, force: true })
  fs.rmSync(path.join(root, "desktop"), { recursive: true, force: true })
  fs.rmSync(path.join(root, "desktop-test"), { recursive: true, force: true })
})

function boot() {
  fs.mkdirSync(configRoot, { recursive: true })
  return serveRoutes({
    database: { path: ":memory:" },
    models: { fetch: false },
    fs: { filewatcher: false },
    config: { directory: configRoot, project: false },
  })
}

type Routes = Awaited<ReturnType<typeof boot>> extends Effect.Effect<infer A, any, any> ? A : never

async function call(routes: Routes, method: string, route: string, body?: unknown, rawBody?: string) {
  const headers: Record<string, string> = {}
  if (body !== undefined || rawBody !== undefined) headers["content-type"] = "application/json"
  const response = await routes.fetch(`http://localhost${route}`, {
    method,
    headers,
    body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
  })
  const text = await response.text()
  let json: any
  try {
    json = text ? JSON.parse(text) : undefined
  } catch {
    json = text
  }
  return { status: response.status, json }
}

describe("LarpCode server routes", () => {
  it.live("exports and restores encrypted backups and validates the backup routes", () =>
    Effect.gen(function* () {
      const routes = yield* boot()
      const pass = "correct horse battery"

      const initial = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/backup"))
      expect(initial.status).toBe(200)
      expect(initial.json).toEqual({
        ok: true,
        summary: {
          settings: { egress: "direct", autoRotate: true, keys: 0 },
          autoJb: { enabled: false, custom: false, presets: 0, localFiles: 0 },
          maxBytes: 8 * 1024 * 1024,
        },
      })

      // Seed state that must survive the round trip.
      const preset = core.savePreset("Server preset", "server preset instructions")
      core.setEnabled(true)
      core.setProfile(preset.id)
      const localDir = core.localProfilesDir()
      fs.mkdirSync(localDir, { recursive: true })
      fs.writeFileSync(path.join(localDir, "local.md"), "---\nid: local-one\nname: Local One\n---\nlocal body", "utf8")
      settings.set({ egress: "direct", autoRotate: false, autoRotateMaxPerHour: 12, resumeAfterRotation: false, egressIdentity: true })

      const summary = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/backup"))
      expect(summary.json.summary).toMatchObject({
        settings: { egress: "direct", autoRotate: false, keys: 6 },
        autoJb: { enabled: true, custom: false, presets: 1, localFiles: 1 },
      })

      const invalidJson = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/backup/export", undefined, "{"))
      expect(invalidJson.status).toBe(400)
      expect(invalidJson.json).toEqual({ ok: false, error: "invalid JSON body" })
      const arrayBody = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/backup/export", []))
      expect(arrayBody.status).toBe(400)
      expect(arrayBody.json).toEqual({ ok: false, error: "JSON object required" })
      const shortPass = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/backup/export", { passphrase: "short" }))
      expect(shortPass.status).toBe(400)
      expect(shortPass.json).toEqual({ ok: false, error: "Passphrase must be at least 8 characters" })

      const exported = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/backup/export", { passphrase: pass }))
      expect(exported.status).toBe(200)
      expect(exported.json).toMatchObject({
        ok: true,
        filename: expect.stringMatching(/^larpcode-backup-\d{4}-\d{2}-\d{2}\.lcbak$/),
        settings: { egress: "direct", autoRotate: false, keys: 6 },
        autoJb: { enabled: true, custom: false, presets: 1, localFiles: 1 },
      })
      expect(exported.json.content).not.toContain("server preset instructions")
      expect(typeof exported.json.bytes).toBe("number")

      // Change state, then restore the export.
      core.setEnabled(false)
      core.deletePreset(preset.id)
      settings.set({ egress: "direct", autoRotate: true })
      fs.rmSync(localDir, { recursive: true, force: true })

      const missingContent = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/backup/restore", { passphrase: pass }),
      )
      expect(missingContent.status).toBe(400)
      expect(missingContent.json).toEqual({ ok: false, error: "backup content is required" })

      const tooLarge = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/backup/restore", { passphrase: pass, content: "x".repeat(10 * 1024 * 1024 + 1) }),
      )
      expect(tooLarge.status).toBe(413)
      expect(tooLarge.json).toEqual({ ok: false, error: "backup file is too large" })

      const wrongPass = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/backup/restore", { passphrase: "wrong passphrase", content: exported.json.content }),
      )
      expect(wrongPass.status).toBe(400)
      expect(wrongPass.json).toEqual({ ok: false, error: "Wrong passphrase, or the backup file is damaged" })

      const restored = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/backup/restore", { passphrase: pass, content: exported.json.content }),
      )
      expect(restored.status).toBe(200)
      expect(restored.json).toMatchObject({
        ok: true,
        restored: {
          settings: { keys: 6, egress: "direct" },
          autoJb: { enabled: true, presets: 1, localFiles: 1 },
        },
        egress: { ok: true, state: { mode: "direct", phase: "off" } },
      })
      expect(restored.json.restored.kept.length).toBe(2)
      expect(core.enabled()).toBe(true)
      expect(core.selection()).toBe(preset.id)
      expect(settings.resolved()).toMatchObject({ autoRotate: false, autoRotateMaxPerHour: 12, resumeAfterRotation: false, egressIdentity: true })
      expect(fs.existsSync(path.join(localDir, "local.md"))).toBe(true)
    }),
  )

  it.live("serves the egress readiness, preview, history, log, and burned-IP routes", () =>
    Effect.gen(function* () {
      const routes = yield* boot()

      const readiness = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/egress/readiness"))
      expect(readiness.status).toBe(200)
      expect(readiness.json).toMatchObject({
        ok: true,
        ready: true,
        mode: "direct",
        items: [{ id: "mode", ok: true, label: "Mode selected" }],
      })

      const missingPreview = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/egress/preview", {}))
      expect(missingPreview.status).toBe(400)
      expect(missingPreview.json).toEqual({ ok: false, error: "url is required" })
      const badPreview = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/egress/preview", { url: "not a url" }),
      )
      expect(badPreview.status).toBe(400)
      expect(badPreview.json).toMatchObject({ ok: false, error: "Enter a valid http(s) URL." })
      const ftpPreview = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/egress/preview", { url: "ftp://example.com/file" }),
      )
      expect(ftpPreview.status).toBe(400)
      expect(ftpPreview.json).toMatchObject({ ok: false, error: "Only http and https URLs can be previewed." })
      const preview = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/egress/preview", { url: "https://opencode.ai/v1" }),
      )
      expect(preview.status).toBe(200)
      expect(preview.json).toMatchObject({
        ok: true,
        host: "opencode.ai",
        mode: "direct",
        route: "direct",
        reason: "selected",
        needsTunnel: false,
        transport: "bun-proxy",
        ready: true,
      })

      const missingProbe = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/egress/probe", {}))
      expect(missingProbe.status).toBe(400)
      expect(missingProbe.json).toEqual({ ok: false, error: "url is required" })
      const invalidProbe = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/egress/probe", { url: "not a url" }),
      )
      expect(invalidProbe.status).toBe(200)
      expect(invalidProbe.json).toMatchObject({ ok: false, error: "Enter a valid http(s) URL." })

      // History persistence is surfaced by the history route and clearing works.
      const now = Date.now()
      history.recordRotation({ status: "rotated", mode: "warp", ipBefore: "203.0.113.1", ipAfter: "203.0.113.2", at: now }, now)
      history.burnIp("203.0.113.1", "quota limit", "warp", now)
      history.noteIpUsage("203.0.113.2", { tokens: 42 }, now)
      const historyResponse = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/egress/history"))
      expect(historyResponse.status).toBe(200)
      expect(historyResponse.json.rotations).toEqual([
        { status: "rotated", mode: "warp", ipBefore: "203.0.113.1", ipAfter: "203.0.113.2", at: now },
      ])
      expect(historyResponse.json.burned).toEqual([{ ip: "203.0.113.1", at: now, reason: "quota limit", mode: "warp" }])
      expect(historyResponse.json.usage).toEqual([
        { ip: "203.0.113.2", requests: 1, tokens: 42, firstAt: now, lastAt: now },
      ])

      const cleared = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/egress/burned/clear"))
      expect(cleared.status).toBe(200)
      expect(cleared.json).toMatchObject({ ok: true, burned: [] })
      expect(history.burnedIps()).toEqual([])

      // The per-request log comes from the live snapshot, and the public
      // state never exposes tunnel credentials.
      state.setEgressSnapshot({
        mode: "warp",
        phase: "ready",
        exitIp: "203.0.113.2",
        warp: { httpUrl: "http://user:pass@127.0.0.1:41001", socksUrl: "socks5://user:pass@127.0.0.1:41002" },
      })
      state.markEgressRequest("warp", "api.opencode.ai", "selected", {
        status: 200,
        durationMs: 12,
        providerID: "opencode",
        modelID: "deepseek-v4.1-flash-free",
      })
      const log = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/egress/log"))
      expect(log.status).toBe(200)
      expect(log.json.entries).toHaveLength(1)
      expect(log.json.entries[0]).toMatchObject({
        host: "api.opencode.ai",
        route: "warp",
        reason: "selected",
        status: 200,
        providerID: "opencode",
        modelID: "deepseek-v4.1-flash-free",
        ip: "203.0.113.2",
      })
      const publicState = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/egress"))
      expect(publicState.status).toBe(200)
      expect(publicState.json.state).toMatchObject({ mode: "warp", phase: "active", exitIp: "203.0.113.2" })
      expect(publicState.json.state.warp).toEqual({
        host: "127.0.0.1",
        httpPort: 41001,
        socksPort: 41002,
        ready: true,
      })
      expect(JSON.stringify(publicState.json)).not.toContain("user:pass")

      // The loopback-only client descriptor carries connection details.
      const client = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/egress/client"))
      expect(client.status).toBe(200)
      expect(client.json).toMatchObject({
        ok: true,
        mode: "warp",
        phase: "active",
        ready: true,
        exitIp: "203.0.113.2",
        warp: { httpUrl: "http://user:pass@127.0.0.1:41001" },
      })
      expect(client.json.lastRotation).toBeUndefined()

      const stopped = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/egress/stop"))
      expect(stopped.status).toBe(200)
      expect(stopped.json.state).toMatchObject({ mode: "warp", phase: "failed", step: "Stopped" })
    }),
  )

  it.live("rotates the selected egress on a mode=rotate usage reset while a bare reset stays shallow", () =>
    Effect.gen(function* () {
      const routes = yield* boot()

      const shallow = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/reset-limits"))
      expect(shallow.status).toBe(200)
      expect(shallow.json).toEqual({
        ok: true,
        deep: false,
        limits_cleared: { json_keys: 0, kv_keys: 0, draft_keys: 0, files: 0 },
      })

      process.env.LARPCODE_EGRESS = "tor"
      const rotated = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/reset-limits?mode=rotate"))
      expect(rotated.status).toBe(200)
      expect(rotated.json).toMatchObject({
        ok: true,
        deep: false,
        egress: {
          status: "failed",
          mode: "tor",
          step: "not-running",
        },
        warp: {
          status: "failed",
          mode: "tor",
          step: "not-running",
        },
      })
      expect(rotated.json.egress.error).toContain("Tor is not running")
    }),
  )

  it.live("usage resets clear the auto-rotate probe store without deleting sessions", () =>
    Effect.gen(function* () {
      const routes = yield* boot()
      const { db } = Context.get(routes.context, Database.Service)
      const now = Date.now()
      yield* db.run(sql`INSERT INTO project (id, worktree, time_created, time_updated, sandboxes)
        VALUES ('prj_probe_keep', '/tmp/probe-keep', ${now}, ${now}, '[]')`)
      yield* db.run(sql`INSERT INTO session_v2 (
          id, project_id, slug, directory, version, title,
          cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
          time_created, time_updated
        ) VALUES (
          'ses_probe_keep', 'prj_probe_keep', 'probe-keep', '/tmp/probe-keep', '1', 'Keep me too',
          1, 1, 1, 1, 1, 1, ${now}, ${now}
        )`)
      const probeFile = path.join(root, "opencode", "larpcode", "ip-probe.json")
      const seedProbe = () => {
        fs.mkdirSync(path.dirname(probeFile), { recursive: true })
        fs.writeFileSync(
          probeFile,
          JSON.stringify({
            sid: "ses_probe_old",
            count: 2,
            last_spent: { ip: "203.0.113.9", back_at: now + 60_000 },
            recent: ["ses_probe_old"],
          }),
          "utf8",
        )
      }

      seedProbe()
      history.burnIp("203.0.113.9", "quota limit", "warp")
      const shallow = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/reset-limits"))
      expect(shallow.status).toBe(200)
      expect(shallow.json).toEqual({
        ok: true,
        deep: false,
        limits_cleared: { json_keys: 0, kv_keys: 0, draft_keys: 0, files: 0 },
      })
      expect(fs.existsSync(probeFile)).toBe(false)
      expect(history.burnedIps()).toEqual([])

      seedProbe()
      history.burnIp("203.0.113.9", "quota limit", "warp")
      const rotated = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/reset-limits?mode=rotate"))
      expect(rotated.status).toBe(200)
      expect(rotated.json).toMatchObject({
        ok: true,
        deep: false,
        egress: { status: "failed", mode: "direct", step: "mode" },
      })
      expect(fs.existsSync(probeFile)).toBe(false)
      expect(history.burnedIps()).toEqual([])

      const kept = yield* db.get(sql`SELECT id, title FROM session_v2 WHERE id = 'ses_probe_keep'`)
      expect(kept).toEqual({ id: "ses_probe_keep", title: "Keep me too" })
      const project = yield* db.get(sql`SELECT id, worktree FROM project WHERE id = 'prj_probe_keep'`)
      expect(project).toEqual({ id: "prj_probe_keep", worktree: "/tmp/probe-keep" })
    }),
  )

  it.live("usage resets clear cached local limit markers while leaving unrelated state intact", () =>
    Effect.gen(function* () {
      const routes = yield* boot()
      const kvFile = path.join(root, "opencode", "kv.json")
      fs.mkdirSync(path.dirname(kvFile), { recursive: true })
      fs.writeFileSync(
        kvFile,
        JSON.stringify({ "free-limit": "1", "rate-limit-until": 42, theme: "dark" }),
        "utf8",
      )
      const dbFile = path.join(root, "opencode", "opencode-dev.db")
      const db = new BunDatabase(dbFile)
      db.run("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)")
      db.run("INSERT INTO kv VALUES ('quota_exceeded', '1'), ('sidebar', 'open')")
      db.close()
      const draftsFile = path.join(root, "desktop", "drafts.sqlite")
      fs.mkdirSync(path.dirname(draftsFile), { recursive: true })
      const drafts = new BunDatabase(draftsFile)
      drafts.run("CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
      drafts.run("INSERT INTO state VALUES ('free-limit', '{}'), ('draft:ses_keep', '{\"text\":\"keep\"}')")
      drafts.close()

      const shallow = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/reset-limits"))
      expect(shallow.status).toBe(200)
      expect(shallow.json.limits_cleared).toEqual({ json_keys: 2, kv_keys: 1, draft_keys: 1, files: 3 })
      expect(JSON.parse(fs.readFileSync(kvFile, "utf8"))).toEqual({ theme: "dark" })

      const checkDb = new BunDatabase(dbFile, { readonly: true })
      expect(checkDb.query("SELECT key FROM kv ORDER BY key").all()).toEqual([{ key: "sidebar" }])
      checkDb.close()
      const checkDrafts = new BunDatabase(draftsFile, { readonly: true })
      expect(checkDrafts.query("SELECT key FROM state ORDER BY key").all()).toEqual([{ key: "draft:ses_keep" }])
      checkDrafts.close()
    }),
  )

  it.live("mode=rotate clears usage counters without deleting sessions or projects", () =>
    Effect.gen(function* () {
      const routes = yield* boot()
      const { db } = Context.get(routes.context, Database.Service)
      const now = Date.now()
      yield* db.run(sql`INSERT INTO project (id, worktree, time_created, time_updated, sandboxes)
        VALUES ('prj_reset_keep', '/tmp/reset-keep', ${now}, ${now}, '[]')`)
      yield* db.run(sql`INSERT INTO session_v2 (
          id, project_id, slug, directory, version, title,
          cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
          time_created, time_updated
        ) VALUES (
          'ses_reset_keep', 'prj_reset_keep', 'reset-keep', '/tmp/reset-keep', '1', 'Keep me',
          12.5, 100, 50, 10, 5, 5, ${now}, ${now}
        )`)

      const rotated = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/reset-limits?mode=rotate"))
      expect(rotated.status).toBe(200)
      expect(rotated.json).toMatchObject({
        ok: true,
        deep: false,
        egress: { status: "failed", mode: "direct", step: "mode" },
      })

      const project = yield* db.get(sql`SELECT id, worktree FROM project WHERE id = 'prj_reset_keep'`)
      const session = yield* db.get(sql`SELECT id, title, cost, tokens_input, tokens_output, tokens_reasoning,
        tokens_cache_read, tokens_cache_write FROM session_v2 WHERE id = 'ses_reset_keep'`)
      expect(project).toEqual({ id: "prj_reset_keep", worktree: "/tmp/reset-keep" })
      expect(session).toEqual({
        id: "ses_reset_keep",
        title: "Keep me",
        cost: 0,
        tokens_input: 0,
        tokens_output: 0,
        tokens_reasoning: 0,
        tokens_cache_read: 0,
        tokens_cache_write: 0,
      })
    }),
  )

  it.live("validates warpProtocol and restarts an active WARP tunnel when the protocol changes", () =>
    Effect.gen(function* () {
      const routes = yield* boot()
      delete process.env.LARPCODE_EGRESS
      const masqueTunnel = {
        dir: root,
        configPath: path.join(root, "usque-config.json"),
        pidFile: path.join(root, "usque.pid"),
        logPath: path.join(root, "usque.log"),
        httpPort: 43011,
        username: "u",
        password: "p",
        httpUrl: "http://u:p@127.0.0.1:43011",
        exitIp: "2a09:bac5:50a:36e6::578:6",
      }
      const wireTunnel = {
        ...masqueTunnel,
        configPath: path.join(root, "wireproxy.conf"),
        pidFile: path.join(root, "wireproxy.pid"),
        logPath: path.join(root, "wireproxy.log"),
        socksPort: 43012,
        socksUrl: "socks5://u:p@127.0.0.1:43012",
        exitIp: "203.0.113.20",
      }
      let setupMasqueCalls = 0
      let setupWarpCalls = 0
      service._resetEgressServiceForTests({
        stopWarp: async () => {},
        stopMasque: async () => {},
        stopTor: async () => {},
        setupMasque: async () => {
          setupMasqueCalls += 1
          return { ok: true as const, tunnel: masqueTunnel }
        },
        setupWarp: async () => {
          setupWarpCalls += 1
          return { ok: true as const, tunnel: wireTunnel }
        },
      })

      const initial = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/settings"))
      expect(initial.status).toBe(200)
      expect(initial.json.settings.warpProtocol).toBe("masque")
      expect(initial.json.sources.warpProtocol).toBe("default")
      expect(initial.json.egressState).toMatchObject({ mode: "direct", phase: "off" })

      const bad = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { warpProtocol: "quic" }),
      )
      expect(bad.status).toBe(400)
      expect(bad.json).toEqual({ ok: false, error: "warpProtocol must be wireguard or masque" })
      expect(settings.resolved().warpProtocol).toBe("masque")

      const startMasque = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { egress: "warp" }),
      )
      expect(startMasque.status).toBe(200)
      expect(startMasque.json).toMatchObject({
        ok: true,
        settings: { egress: "warp", warpProtocol: "masque" },
        egressState: { mode: "warp", phase: "ready", exitIp: masqueTunnel.exitIp },
      })
      expect(setupMasqueCalls).toBe(1)
      expect(setupWarpCalls).toBe(0)

      const toWireguard = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { warpProtocol: "wireguard" }),
      )
      expect(toWireguard.status).toBe(200)
      expect(toWireguard.json).toMatchObject({
        ok: true,
        settings: { egress: "warp", warpProtocol: "wireguard" },
        sources: { warpProtocol: "file" },
        egressState: { mode: "warp", phase: "ready", exitIp: wireTunnel.exitIp },
      })
      expect(setupWarpCalls).toBe(1)

      // Re-posting the same protocol does not restart the live tunnel.
      const same = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { warpProtocol: "wireguard" }),
      )
      expect(same.status).toBe(200)
      expect(same.json.ok).toBe(true)
      expect(setupWarpCalls).toBe(1)

      yield* Effect.promise(() => call(routes, "POST", "/_larpcode/settings", { egress: "direct" }))
      const savedOnly = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { warpProtocol: "masque" }),
      )
      expect(savedOnly.status).toBe(200)
      expect(savedOnly.json.settings).toMatchObject({ egress: "direct", warpProtocol: "masque" })
      expect(savedOnly.json.egressState).toMatchObject({ mode: "direct", phase: "off" })
      expect(setupMasqueCalls).toBe(1)

      // A protocol change while persisted egress is WARP restarts WARP even if
      // the in-memory snapshot was seeded as Direct.
      settings.set({ egress: "warp", warpProtocol: "wireguard" })
      state.setEgressSnapshot({ mode: "direct", phase: "off" })
      const restartMasque = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { warpProtocol: "masque" }),
      )
      expect(restartMasque.status).toBe(200)
      expect(restartMasque.json).toMatchObject({
        ok: true,
        settings: { egress: "warp", warpProtocol: "masque" },
        egressState: { mode: "warp", phase: "ready", exitIp: masqueTunnel.exitIp },
      })
      expect(setupMasqueCalls).toBe(2)
    }),
  )

  it.live("validates new settings fields and refreshes the Auto JB catalog through the content route", () =>
    Effect.gen(function* () {
      const routes = yield* boot()
      delete process.env.LARPCODE_AUTO_JB_CATALOG_URL

      const badBool = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { resumeAfterRotation: "yes" }),
      )
      expect(badBool.status).toBe(400)
      expect(badBool.json).toEqual({ ok: false, error: "resumeAfterRotation must be a boolean" })

      const badContinue = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { autoContinue: "yes" }),
      )
      expect(badContinue.status).toBe(400)
      expect(badContinue.json).toEqual({ ok: false, error: "autoContinue must be a boolean" })

      const badNumber = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { autoJbCatalogTtlHours: 0 }),
      )
      expect(badNumber.status).toBe(400)
      expect(badNumber.json).toEqual({ ok: false, error: "autoJbCatalogTtlHours must be at least 1" })

      const badUrl = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { autoJbCatalogUrl: "ftp://example.com/catalog.json" }),
      )
      expect(badUrl.status).toBe(400)
      expect(badUrl.json).toEqual({ ok: false, error: "autoJbCatalogUrl must be an http(s) URL or empty" })

      const saved = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", {
          resumeAfterRotation: false,
          egressIdentity: true,
          autoContinue: false,
          autoJbCatalogUrl: "https://example.test/catalog.json",
          autoJbCatalogTtlHours: 3,
        }),
      )
      expect(saved.status).toBe(200)
      expect(saved.json.settings).toMatchObject({
        resumeAfterRotation: false,
        egressIdentity: true,
        autoContinue: false,
        autoJbCatalogUrl: "https://example.test/catalog.json",
        autoJbCatalogTtlHours: 3,
      })
      expect(saved.json.autoJb.catalog).toMatchObject({ url: "https://example.test/catalog.json", ttlHours: 3 })

      // Restore the catalog URL to the empty (disabled) override for the
      // content route refresh check below.
      settings.set({ autoJbCatalogUrl: "" })
      const both = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/abliterated/content", { profile: "auto", refreshCatalog: true }),
      )
      expect(both.status).toBe(400)
      expect(both.json.error).toContain(
        "exactly one of profile, content, reset, preset, deletePreset, autoJbFreeModels, or refreshCatalog",
      )

      const refresh = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/abliterated/content", { refreshCatalog: true }),
      )
      expect(refresh.status).toBe(200)
      expect(refresh.json.refresh).toMatchObject({ ok: false, source: "none", error: "Auto JB catalog URL is empty" })
      expect(refresh.json.catalog).toMatchObject({ url: "", ttlHours: 3 })

      const content = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/abliterated/content"))
      expect(content.status).toBe(200)
      expect(content.json.catalog.url).toBe("")
      expect(Array.isArray(content.json.profiles)).toBe(true)
    }),
  )

  it.live("exposes the Auto JB free-model opt-in and enforces it on both routes", () =>
    Effect.gen(function* () {
      const routes = yield* boot()
      core.setEnabled(true)
      core.setContent("free model instructions")
      core.setAutoJbFreeModels(false)

      const freeQuery = "?provider=opencode&model=big-pickle"
      const beforeContent = yield* Effect.promise(() =>
        call(routes, "GET", `/_larpcode/abliterated/content${freeQuery}`),
      )
      expect(beforeContent.status).toBe(200)
      expect(beforeContent.json).toMatchObject({
        enabled: true,
        autoJbFreeModels: false,
        freeModel: true,
        skipped: "free-model",
        estimatedTokens: Math.ceil("free model instructions".length / 4),
      })
      const beforeAbliterated = yield* Effect.promise(() =>
        call(routes, "GET", `/_larpcode/abliterated${freeQuery}`),
      )
      expect(beforeAbliterated.json).toMatchObject({
        enabled: true,
        autoJbFreeModels: false,
        freeModel: true,
        skipped: "free-model",
      })
      const beforeSettings = yield* Effect.promise(() =>
        call(routes, "GET", `/_larpcode/settings${freeQuery}`),
      )
      expect(beforeSettings.json.autoJb).toMatchObject({
        autoJbFreeModels: false,
        freeModel: true,
        skipped: "free-model",
      })

      const badFlag = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/abliterated?autoJbFreeModels=maybe", undefined),
      )
      expect(badFlag.status).toBe(400)
      expect(badFlag.json).toEqual({ ok: false, error: "autoJbFreeModels must be 1 or 0" })
      const missingFlag = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/abliterated", undefined))
      expect(missingFlag.status).toBe(400)
      expect(missingFlag.json).toEqual({ ok: false, error: "enabled or autoJbFreeModels is required" })

      // Opt-in only must not change the master Auto JB switch.
      const optedIn = yield* Effect.promise(() =>
        call(routes, "POST", `/_larpcode/abliterated?autoJbFreeModels=1${freeQuery.replace("?", "&")}`),
      )
      expect(optedIn.status).toBe(200)
      expect(optedIn.json).toMatchObject({
        ok: true,
        enabled: true,
        autoJbFreeModels: true,
        freeModel: true,
      })
      expect(optedIn.json.skipped).toBeUndefined()

      const badSetting = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { autoJbFreeModels: "yes" }),
      )
      expect(badSetting.status).toBe(400)
      expect(badSetting.json).toEqual({ ok: false, error: "autoJbFreeModels must be a boolean" })

      const viaSettings = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { autoJbFreeModels: false }),
      )
      expect(viaSettings.status).toBe(200)
      expect(viaSettings.json.autoJb).toMatchObject({ autoJbFreeModels: false })
      expect(core.enabled()).toBe(true)

      const badContent = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/abliterated/content", { autoJbFreeModels: "yes" }),
      )
      expect(badContent.status).toBe(400)
      expect(badContent.json).toEqual({ ok: false, error: "autoJbFreeModels must be a boolean" })
      const viaContent = yield* Effect.promise(() =>
        call(routes, "POST", `/_larpcode/abliterated/content${freeQuery}`, { autoJbFreeModels: true }),
      )
      expect(viaContent.status).toBe(200)
      expect(viaContent.json).toMatchObject({ ok: true, enabled: true, autoJbFreeModels: true, freeModel: true })

      core.setAutoJbFreeModels(false)
      core.setEnabled(false)
      core.resetContent()
    }),
  )

  it.live("validates Tor bridges, restarts Tor on change, and serves redacted diagnostics and logs", () =>
    Effect.gen(function* () {
      const routes = yield* boot()
      const bridgeLine = "obfs4 192.0.2.1:443 AA cert=abc iat-mode=0"
      let setupTorCalls = 0
      service._resetEgressServiceForTests({
        stopWarp: async () => {},
        stopMasque: async () => {},
        stopTor: async () => {},
        setupTor: async () => {
          setupTorCalls += 1
          return {
            ok: true as const,
            tunnel: {
              dir: root,
              torrcPath: path.join(root, "torrc"),
              pidFile: path.join(root, "tor.pid"),
              logPath: path.join(root, "tor.log"),
              cookiePath: path.join(root, "cookie"),
              socksPort: 43001,
              controlPort: 43002,
              httpPort: 43003,
              socksUrl: "socks5://127.0.0.1:43001",
              httpUrl: "http://127.0.0.1:43003",
              exitIp: `203.0.113.${76 + setupTorCalls}`,
            },
          }
        },
      })

      const bad = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { torBridges: ["nonsense"] }),
      )
      expect(bad.status).toBe(400)
      expect(bad.json.error).toContain("invalid torBridges")
      expect(settings.resolved().torBridges).toEqual([])

      const started = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { egress: "tor" }),
      )
      expect(started.status).toBe(200)
      expect(started.json.ok).toBe(true)
      expect(started.json.egressState).toMatchObject({ mode: "tor", phase: "ready", exitIp: "203.0.113.77" })
      expect(setupTorCalls).toBe(1)

      const saved = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { torBridges: [bridgeLine] }),
      )
      expect(saved.status).toBe(200)
      expect(saved.json.ok).toBe(true)
      expect(saved.json.settings.torBridges).toEqual([bridgeLine])
      expect(saved.json.egressState).toMatchObject({ mode: "tor", phase: "ready", exitIp: "203.0.113.78" })
      expect(setupTorCalls).toBe(2)

      // Re-posting the same bridges does not restart the live Tor process.
      const same = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { torBridges: [bridgeLine] }),
      )
      expect(same.status).toBe(200)
      expect(setupTorCalls).toBe(2)

      // Diagnostics mask bridge lines by default; includeBridges=1 shows them.
      const diag = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/egress/diagnostics?format=json"))
      expect(diag.status).toBe(200)
      expect(diag.json.ok).toBe(true)
      expect(diag.json.report).toContain("LarpCode debug report")
      expect(diag.json.report).toContain("obfs4 [redacted]")
      expect(diag.json.report).not.toContain("cert=abc")
      const full = yield* Effect.promise(() =>
        call(routes, "GET", "/_larpcode/egress/diagnostics?format=json&includeBridges=1"),
      )
      expect(full.status).toBe(200)
      expect(full.json.report).toContain(bridgeLine)

      state.writeDiag("[test] Authorization: Bearer topsecret")
      const logs = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/egress/logs?tail=5"))
      expect(logs.status).toBe(200)
      expect(logs.json.ok).toBe(true)
      expect(logs.json.path).toBe(state.diagLogPath())
      expect(logs.json.lines[logs.json.lines.length - 1]).toContain("[test]")
      expect(logs.json.lines.join("\n")).not.toContain("topsecret")

      yield* Effect.promise(() => call(routes, "POST", "/_larpcode/settings", { egress: "direct" }))
    }),
  )

  it.live("validates WARP upstream proxy and custom endpoints and restarts WARP when they change", () =>
    Effect.gen(function* () {
      const routes = yield* boot()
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
        exitIp: "203.0.113.40",
      }
      let setupWarpCalls = 0
      service._resetEgressServiceForTests({
        setupWarp: async () => {
          setupWarpCalls += 1
          return { ok: true, tunnel: { ...tunnel, exitIp: `203.0.113.${40 + setupWarpCalls}` } }
        },
        stopWarp: async () => {},
        stopMasque: async () => {},
      })

      const badProxyType = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { warpUpstreamProxy: 42 }),
      )
      expect(badProxyType.status).toBe(400)
      expect(badProxyType.json.ok).toBe(false)

      const badProxy = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { warpUpstreamProxy: "ftp://proxy.local" }),
      )
      expect(badProxy.status).toBe(400)
      expect(badProxy.json.error).toContain("warpUpstreamProxy must be")

      const badEndpointsShape = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { warpEndpoints: "162.159.192.1:2408" }),
      )
      expect(badEndpointsShape.status).toBe(400)
      expect(badEndpointsShape.json.ok).toBe(false)

      const badEndpoint = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { warpEndpoints: ["nonsense"] }),
      )
      expect(badEndpoint.status).toBe(400)
      expect(badEndpoint.json.error).toContain("invalid warpEndpoints")

      const saved = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", {
          warpUpstreamProxy: "http://127.0.0.1:8080",
          warpEndpoints: ["162.159.192.1:2408", "[2606:4700:103::2]:2408"],
        }),
      )
      expect(saved.status).toBe(200)
      expect(saved.json.ok).toBe(true)
      expect(saved.json.settings).toMatchObject({
        warpUpstreamProxy: "http://127.0.0.1:8080",
        warpEndpoints: ["162.159.192.1:2408", "[2606:4700:103::2]:2408"],
      })
      expect(setupWarpCalls).toBe(0)

      const started = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { egress: "warp", warpProtocol: "wireguard" }),
      )
      expect(started.status).toBe(200)
      expect(started.json.ok).toBe(true)
      expect(setupWarpCalls).toBe(1)

      const endpointChanged = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { warpEndpoints: ["162.159.192.2:2408"] }),
      )
      expect(endpointChanged.status).toBe(200)
      expect(endpointChanged.json.ok).toBe(true)
      expect(setupWarpCalls).toBe(2)

      // Re-posting identical routing values leaves the live tunnel alone.
      const same = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { warpEndpoints: ["162.159.192.2:2408"] }),
      )
      expect(same.status).toBe(200)
      expect(setupWarpCalls).toBe(2)

      const proxyChanged = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { warpUpstreamProxy: "socks5://127.0.0.1:1080" }),
      )
      expect(proxyChanged.status).toBe(200)
      expect(proxyChanged.json.ok).toBe(true)
      expect(setupWarpCalls).toBe(3)

      const fetched = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/settings"))
      expect(fetched.status).toBe(200)
      expect(fetched.json.settings).toMatchObject({
        warpUpstreamProxy: "socks5://127.0.0.1:1080",
        warpEndpoints: ["162.159.192.2:2408"],
      })

      yield* Effect.promise(() => call(routes, "POST", "/_larpcode/settings", { egress: "direct" }))
    }),
  )

  it.live("tests Tor bridges via the egress route and surfaces pluggable transport status", () =>
    Effect.gen(function* () {
      const routes = yield* boot()
      const savedTor = process.env.LARPCODE_TOR_BIN
      const fakeDir = path.join(root, "fake-bridge-tor")
      try {
        const badShape = yield* Effect.promise(() =>
          call(routes, "POST", "/_larpcode/egress/bridges/test", { bridges: "not-an-array" }),
        )
        expect(badShape.status).toBe(400)
        expect(badShape.json.ok).toBe(false)

        const badLine = yield* Effect.promise(() =>
          call(routes, "POST", "/_larpcode/egress/bridges/test", { bridges: ["nonsense"] }),
        )
        expect(badLine.status).toBe(400)
        expect(badLine.json.error).toContain("invalid torBridges")

        fs.mkdirSync(fakeDir, { recursive: true })
        const source = path.join(fakeDir, "fake-tor.ts")
        fs.writeFileSync(
          source,
          [
            'import fs from "node:fs"',
            "const args = process.argv.slice(2)",
            'const file = args[args.indexOf("-f") + 1]',
            'if (args[0] !== "--verify-config" || !file) process.exit(2)',
            'const torrc = fs.readFileSync(file, "utf8")',
            'if (!torrc.includes("UseBridges 1")) process.exit(1)',
            'console.log("configuration OK")',
            "",
          ].join("\n"),
        )
        const torName = process.platform === "win32" ? "tor.exe" : "tor"
        const fakeTor = path.join(fakeDir, torName)
        const built = Bun.spawnSync([process.execPath, "build", "--compile", source, "--outfile", fakeTor], {
          stdout: "ignore",
          stderr: "pipe",
        })
        if (built.exitCode !== 0) throw new Error(built.stderr.toString())
        const ptName = process.platform === "win32" ? "lyrebird.exe" : "lyrebird"
        const lyrebird = path.join(fakeDir, ptName)
        fs.writeFileSync(lyrebird, "")
        process.env.LARPCODE_TOR_BIN = fakeTor

        const tested = yield* Effect.promise(() =>
          call(routes, "POST", "/_larpcode/egress/bridges/test", {
            bridges: ["obfs4 192.0.2.1:443 AA cert=abc", "snowflake 192.0.2.2:80 BB url=https://x"],
          }),
        )
        expect(tested.status).toBe(200)
        expect(tested.json.ok).toBe(true)
        expect(tested.json.bridges).toBe(2)
        expect(tested.json.transports).toEqual({ obfs4: lyrebird, snowflake: lyrebird })
        expect(tested.json.torTransports.obfs4).toEqual({ found: true, path: lyrebird })
        expect(tested.json.torTransports.snowflake).toEqual({ found: true, path: lyrebird })
        expect(tested.json.torrcPath).toBeString()

        const settingsRes = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/settings"))
        expect(settingsRes.status).toBe(200)
        expect(settingsRes.json.torTransports.obfs4.found).toBe(true)
      } finally {
        if (savedTor === undefined) delete process.env.LARPCODE_TOR_BIN
        else process.env.LARPCODE_TOR_BIN = savedTor
        fs.rmSync(fakeDir, { recursive: true, force: true })
      }
    }),
  )

  it.live("validates custom proxy settings and serves tokens, dashboard, and export routes", () =>
    Effect.gen(function* () {
      const routes = yield* boot()

      const saved = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", {
          customProxies: ["proxy.local:3128", "socks5://127.0.0.1:1080"],
          rotateUrl: "https://router.local/rotate",
          chainProxiesViaWarp: false,
        }),
      )
      expect(saved.status).toBe(200)
      expect(saved.json.ok).toBe(true)
      expect(saved.json.settings).toMatchObject({
        customProxies: ["http://proxy.local:3128/", "socks5://127.0.0.1:1080"],
        rotateUrl: "https://router.local/rotate",
        chainProxiesViaWarp: false,
      })

      const badUrl = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { rotateUrl: "not a url" }),
      )
      expect(badUrl.status).toBe(400)
      expect(badUrl.json.ok).toBe(false)

      const badProxy = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { customProxies: ["ftp://example.com:21"] }),
      )
      expect(badProxy.status).toBe(400)
      expect(badProxy.json.error).toContain("invalid customProxies")

      const tokens = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/egress/tokens"))
      expect(tokens.status).toBe(200)
      expect(tokens.json).toMatchObject({
        ok: true,
        ip: "",
        ipCount: 0,
        openLimitEvents: 0,
        latestRecoveryMs: null,
        avgRecoveryMs: null,
        perExit: [],
        limitEvents: [],
      })
      expect(tokens.json.allTime.total).toBe(0)
      expect(tokens.json.ipTokens.total).toBe(0)

      const recorded = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/egress/tokens/record", {
          sessionID: "ses_test",
          tokens: { input: 10, output: 5 },
        }),
      )
      expect(recorded.status).toBe(200)
      expect(recorded.json).toEqual({ ok: true, applied: 0 })

      const badRecord = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/egress/tokens/record", { sessionID: "", tokens: { input: 1 } }),
      )
      expect(badRecord.status).toBe(400)
      expect(badRecord.json.ok).toBe(false)

      const dashboard = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/egress/dashboard"))
      expect(dashboard.status).toBe(200)
      expect(dashboard.json).toMatchObject({ ok: true, perExit: [], openLimitEvents: 0 })
      expect(dashboard.json.usage).toBeDefined()

      const exported = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/egress/export"))
      expect(exported.status).toBe(200)
      expect(exported.json).toMatchObject({
        ok: true,
        tokens: { ip: "", ipCount: 0, allTime: { total: 0 }, ipTokens: { total: 0 } },
        history: [],
        limitEvents: [],
        perExit: [],
      })
      expect(exported.json.exportedAt).toBeNumber()
      expect(exported.json.usage).toBeDefined()

      yield* Effect.promise(() => call(routes, "POST", "/_larpcode/settings", { egress: "direct" }))
    }),
  )
})
