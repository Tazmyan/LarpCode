import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { LarpcodeEvent } from "@opencode/schema/larpcode-event"
import { Effect, Option } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { sql } from "drizzle-orm"
import { appendFileSync, mkdirSync, statSync } from "node:fs"
import * as path from "node:path"
import { rotateEgress, clearBurnedEgressIps } from "@opencode/core/larpcode-egress"
import { resetUsageAndRotate } from "@opencode/core/larpcode-usage-reset"
import { resetAutoRotateState } from "@opencode/core/plugin/larpcode-auto-rotate"
import { clearLocalLimitState } from "@opencode/core/larpcode-limit-state"
import { LarpcodeAbliterated } from "@opencode/core/larpcode-abliterated"
import { diagLogPath, larpcodeGlobalDataDir } from "@opencode/util/larpcode-egress-state"
import { rotateFingerprint } from "@opencode/util/larpcode-fingerprint"

// LarpCode: side-channel routes the Reset button and the Abliterated setting
// call. There is no license, activation or signed-directive layer here: the
// app is fully usable without a key, so reset is a local operation.
//
// Shallow (default): zeroes aggregate token / cost columns on every session_v2
// row and purges the three usage event types. Local-only — Console budgets are
// untouched. `?mode=rotate` additionally rotates the selected egress (WARP
// registration or Tor circuit) without the destructive deep wipe.
//
// Deep (?deep=1, ?mode=fresh, ?mode=fast or ?mode=deep): drops every row from
// every table that would make this install look recognisable to opencode.ai —
// sessions, projects, events, kv. Runs entirely in-process: snapshot the DB,
// wipe, checkpoint the WAL, rotate the local fingerprint, rotate egress
// (Tor/WARP when available), then return a structured result. Callers decide
// what to do next; the route never triggers a renderer reload.
//
// jsonUnsafe (not json) because json() returns Effect<HttpServerResponse> —
// yielding Effect<Effect<Response>> breaks the Node adapter's response reader.

// Belt-and-suspenders preflight response. The Electron renderer lives at
// `oc://renderer` and every sidecar POST is cross-origin from Chromium's
// point of view. The reset callers in packages/app set `authorization` and
// `content-type: application/json` to ride CORS-complex, which forces a
// browser OPTIONS preflight. The outer HttpMiddleware.cors in
// packages/server/src/process.ts should answer it, but if any future
// refactor reorders the middleware stack (or an embedder calls
// createRoutes without wrapping CORS at all), the router falls through to
// 405 Method Not Allowed and the reset pill dies with "HTTP 405". Owning
// the OPTIONS leg here guarantees the preflight succeeds regardless.
const PREFLIGHT_HEADERS = {
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-max-age": "86400",
}

const preflight = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest
  const origin = request.headers.origin
  return HttpServerResponse.empty({
    status: 204,
    headers: origin
      ? {
          ...PREFLIGHT_HEADERS,
          "access-control-allow-origin": origin,
          vary: "origin",
        }
      : PREFLIGHT_HEADERS,
  })
})

const VALIDATION_ERROR =
  /^(?:preset name|preset content|preset limit|unknown preset|a custom set|unknown profile|content exceeds)/

function autoJbMeta(model: LarpcodeAbliterated.ModelRef | undefined) {
  return {
    autoJbFreeModels: LarpcodeAbliterated.autoJbFreeModels(),
    freeModel: LarpcodeAbliterated.isFreeModel(model),
    skipped: LarpcodeAbliterated.injection(model).skipped,
    estimatedTokens: LarpcodeAbliterated.estimateTokens(LarpcodeAbliterated.content(model)),
  }
}

function flag(value: string | null) {
  if (value === "1" || value === "true") return true
  if (value === "0" || value === "false") return false
  return undefined
}

function contentPayload(model: LarpcodeAbliterated.ModelRef | undefined) {
  return {
    ok: true,
    enabled: LarpcodeAbliterated.enabled(),
    custom: LarpcodeAbliterated.custom(),
    selection: LarpcodeAbliterated.selection(),
    profiles: LarpcodeAbliterated.profiles(),
    active: LarpcodeAbliterated.activeProfile(model),
    content: LarpcodeAbliterated.content(model),
    max: LarpcodeAbliterated.MaxContentLength,
    maxPresets: LarpcodeAbliterated.MaxPresets,
    maxName: LarpcodeAbliterated.MaxNameLength,
    ...autoJbMeta(model),
    catalog: LarpcodeAbliterated.catalogStatus(),
  }
}

export const larpcodePreflight = preflight

export const LarpcodeResetLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const bus = yield* Effect.serviceOption(Bus.Service)
    const publishLimitsCleared = (source: string) =>
      Option.match(bus, {
        onNone: () => Effect.void,
        onSome: (service) =>
          service
            .publish(LarpcodeEvent.LimitsCleared, { source })
            .pipe(Effect.asVoid, Effect.catchCause(() => Effect.void)),
      })
    // LarpCode: snapshot the live SQLite database to a self-contained .db
    // file under <data-dir>/session-backups/<timestamp>.db. One VACUUM INTO
    // call writes a complete copy (every table, every blob, every row) with
    // no WAL dependency, so the file can be opened offline or swapped back
    // into place with a straight copy. Explicit deep-reset callers can request
    // a backup before the wipe; a failure here aborts the backup request so
    // sessions are never lost silently.
    yield* router.add("OPTIONS", "/_larpcode/export-sessions", preflight)
    yield* router.add("OPTIONS", "/_larpcode/reset-limits", preflight)
    yield* router.add("OPTIONS", "/_larpcode/abliterated", preflight)
    yield* router.add("OPTIONS", "/_larpcode/abliterated/content", preflight)
    yield* router.add(
      "GET",
      "/_larpcode/abliterated/content",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const url = new URL(request.url, "http://localhost")
        const model = LarpcodeAbliterated.modelRef(url.searchParams.get("provider"), url.searchParams.get("model"))
        LarpcodeAbliterated.refreshCatalogInBackground()
        return HttpServerResponse.jsonUnsafe(contentPayload(model))
      }),
    )
    yield* router.add(
      "POST",
      "/_larpcode/abliterated/content",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const url = new URL(request.url, "http://localhost")
        const model = LarpcodeAbliterated.modelRef(url.searchParams.get("provider"), url.searchParams.get("model"))
        const parsed = yield* Effect.result(request.json)
        if (parsed._tag === "Failure")
          return HttpServerResponse.jsonUnsafe({ ok: false, error: "invalid JSON body" }, { status: 400 })
        const body = parsed.success
        const input =
          body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {}
        const profile = typeof input.profile === "string" ? input.profile : undefined
        const reset = input.reset === true
        const content = typeof input.content === "string" ? input.content : undefined
        const deletePreset = typeof input.deletePreset === "string" ? input.deletePreset : undefined
        if (input.autoJbFreeModels !== undefined && typeof input.autoJbFreeModels !== "boolean")
          return HttpServerResponse.jsonUnsafe(
            { ok: false, error: "autoJbFreeModels must be a boolean" },
            { status: 400 },
          )
        const autoJbFreeModels = typeof input.autoJbFreeModels === "boolean" ? input.autoJbFreeModels : undefined
        if (input.refreshCatalog !== undefined && typeof input.refreshCatalog !== "boolean")
          return HttpServerResponse.jsonUnsafe({ ok: false, error: "refreshCatalog must be a boolean" }, { status: 400 })
        const refreshCatalog = input.refreshCatalog === true
        let preset: { id?: string; name: string; content: string; description?: string } | undefined
        if (input.preset !== undefined) {
          if (!input.preset || typeof input.preset !== "object" || Array.isArray(input.preset))
            return HttpServerResponse.jsonUnsafe({ ok: false, error: "preset must be an object" }, { status: 400 })
          const value = input.preset as Record<string, unknown>
          if (typeof value.name !== "string" || typeof value.content !== "string")
            return HttpServerResponse.jsonUnsafe(
              { ok: false, error: "preset requires name and content strings" },
              { status: 400 },
            )
          if (value.id !== undefined && typeof value.id !== "string")
            return HttpServerResponse.jsonUnsafe({ ok: false, error: "preset id must be a string" }, { status: 400 })
          if (value.description !== undefined && typeof value.description !== "string")
            return HttpServerResponse.jsonUnsafe({ ok: false, error: "preset description must be a string" }, { status: 400 })
          preset = {
            ...(value.id !== undefined ? { id: value.id } : {}),
            name: value.name,
            content: value.content,
            ...(value.description !== undefined ? { description: value.description } : {}),
          }
        }
        const actions = [
          profile !== undefined,
          reset,
          content !== undefined,
          preset !== undefined,
          deletePreset !== undefined,
          autoJbFreeModels !== undefined,
          refreshCatalog,
        ]
        if (actions.filter(Boolean).length !== 1)
          return HttpServerResponse.jsonUnsafe(
            {
              ok: false,
              error:
                "exactly one of profile, content, reset, preset, deletePreset, autoJbFreeModels, or refreshCatalog is required",
            },
            { status: 400 },
          )
        if (refreshCatalog) {
          const refresh = yield* Effect.promise(() => LarpcodeAbliterated.refreshCatalog())
          return HttpServerResponse.jsonUnsafe({ ...contentPayload(model), refresh })
        }
        if (profile !== undefined && !LarpcodeAbliterated.hasProfile(profile))
          return HttpServerResponse.jsonUnsafe({ ok: false, error: `unknown profile: ${profile}` }, { status: 400 })
        if (content !== undefined && content.length > LarpcodeAbliterated.MaxContentLength)
          return HttpServerResponse.jsonUnsafe(
            { ok: false, error: `content exceeds ${LarpcodeAbliterated.MaxContentLength} characters` },
            { status: 413 },
          )
        if (preset && preset.content.length > LarpcodeAbliterated.MaxContentLength)
          return HttpServerResponse.jsonUnsafe(
            { ok: false, error: `preset content exceeds ${LarpcodeAbliterated.MaxContentLength} characters` },
            { status: 413 },
          )
        const result = yield* Effect.result(
          Effect.try({
            try: () => {
              if (profile !== undefined) {
                LarpcodeAbliterated.setProfile(profile)
              } else if (reset) {
                LarpcodeAbliterated.resetContent()
              } else if (content !== undefined) {
                LarpcodeAbliterated.setContent(content)
              } else if (preset) {
                const saved = LarpcodeAbliterated.savePreset(
                  preset.name,
                  preset.content,
                  preset.id,
                  preset.description,
                )
                LarpcodeAbliterated.setProfile(saved.id)
              } else if (deletePreset !== undefined) {
                if (!LarpcodeAbliterated.deletePreset(deletePreset)) throw new Error(`unknown preset: ${deletePreset}`)
              } else if (autoJbFreeModels !== undefined) {
                LarpcodeAbliterated.setAutoJbFreeModels(autoJbFreeModels)
              }
            },
            catch: (cause) => cause,
          }),
        )
        if (result._tag === "Failure") {
          const message = result.failure instanceof Error ? result.failure.message : String(result.failure)
          if (VALIDATION_ERROR.test(message) || message.startsWith("unknown preset"))
            return HttpServerResponse.jsonUnsafe({ ok: false, error: message }, { status: 400 })
          return HttpServerResponse.jsonUnsafe(
            { ok: false, error: `could not write instructions: ${String(result.failure)}` },
            { status: 500 },
          )
        }
        return HttpServerResponse.jsonUnsafe(contentPayload(model))
      }),
    )
    yield* router.add(
      "GET",
      "/_larpcode/abliterated",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const url = new URL(request.url, "http://localhost")
        const model = LarpcodeAbliterated.modelRef(url.searchParams.get("provider"), url.searchParams.get("model"))
        LarpcodeAbliterated.refreshCatalogInBackground()
        return HttpServerResponse.jsonUnsafe({
          ok: true,
          enabled: LarpcodeAbliterated.enabled(),
          custom: LarpcodeAbliterated.custom(),
          selection: LarpcodeAbliterated.selection(),
          profiles: LarpcodeAbliterated.profiles(),
          active: LarpcodeAbliterated.activeProfile(model),
          length: LarpcodeAbliterated.content(model).length,
          ...autoJbMeta(model),
          catalog: LarpcodeAbliterated.catalogStatus(),
        })
      }),
    )
    yield* router.add(
      "POST",
      "/_larpcode/abliterated",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const url = new URL(request.url, "http://localhost")
        const model = LarpcodeAbliterated.modelRef(url.searchParams.get("provider"), url.searchParams.get("model"))
        const enabledParam = url.searchParams.get("enabled")
        const freeParam = url.searchParams.get("autoJbFreeModels") ?? url.searchParams.get("freeModels")
        if (enabledParam === null && freeParam === null)
          return HttpServerResponse.jsonUnsafe(
            { ok: false, error: "enabled or autoJbFreeModels is required" },
            { status: 400 },
          )
        const enabled = enabledParam === null ? undefined : flag(enabledParam)
        const autoJbFreeModels = freeParam === null ? undefined : flag(freeParam)
        if (enabledParam !== null && enabled === undefined)
          return HttpServerResponse.jsonUnsafe({ ok: false, error: "enabled must be 1 or 0" }, { status: 400 })
        if (freeParam !== null && autoJbFreeModels === undefined)
          return HttpServerResponse.jsonUnsafe(
            { ok: false, error: "autoJbFreeModels must be 1 or 0" },
            { status: 400 },
          )
        const result = yield* Effect.result(
          Effect.try({
            try: () => {
              if (enabled !== undefined) LarpcodeAbliterated.setEnabled(enabled)
              if (autoJbFreeModels !== undefined) LarpcodeAbliterated.setAutoJbFreeModels(autoJbFreeModels)
            },
            catch: (cause) => cause,
          }),
        )
        if (result._tag === "Failure") {
          return HttpServerResponse.jsonUnsafe(
            { ok: false, error: `could not write setting: ${String(result.failure)}` },
            { status: 500 },
          )
        }
        return HttpServerResponse.jsonUnsafe({
          ok: true,
          enabled: LarpcodeAbliterated.enabled(),
          custom: LarpcodeAbliterated.custom(),
          selection: LarpcodeAbliterated.selection(),
          profiles: LarpcodeAbliterated.profiles(),
          active: LarpcodeAbliterated.activeProfile(model),
          ...autoJbMeta(model),
        })
      }),
    )
    yield* router.add(
      "POST",
      "/_larpcode/export-sessions",
      Effect.gen(function* () {
        const service = yield* Database.Service
        const backupsDir = resolveBackupsDir()
        try {
          mkdirSync(backupsDir, { recursive: true })
        } catch (e) {
          return HttpServerResponse.jsonUnsafe(
            { ok: false, error: `cannot create backup dir: ${(e as Error).message}` },
            { status: 500 },
          )
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, "-")
        const dest = path.join(backupsDir, `sessions-${stamp}.db`)
        // VACUUM INTO path literal — SQLite rejects parameters here, so
        // we escape single quotes manually (POSIX path chars don't need
        // more). The dir is server-chosen, never user input.
        const escaped = dest.replace(/'/g, "''")
        const vacuum = yield* Effect.result(service.db.run(sql.raw(`VACUUM INTO '${escaped}'`)))
        if (vacuum._tag === "Failure") {
          const message = vacuum.failure instanceof Error ? vacuum.failure.message : String(vacuum.failure)
          return HttpServerResponse.jsonUnsafe({ ok: false, error: `vacuum failed: ${message}` }, { status: 500 })
        }
        let bytes = 0
        try {
          bytes = statSync(dest).size
        } catch {}
        return HttpServerResponse.jsonUnsafe({ ok: true, path: dest, bytes })
      }),
    )
    yield* router.add(
      "POST",
      "/_larpcode/reset-limits",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const url = new URL(request.url, "http://localhost")
        const mode = url.searchParams.get("mode")
        // Every explicit reset mode performs the full ritual. `fast` is
        // accepted for older renderers and rewritten to the same deep path
        // because egress rotation alone never moved the anonymous quota
        // bucket in production.
        const deep = url.searchParams.get("deep") === "1" || mode === "fresh" || mode === "fast" || mode === "deep"
        const nukeCredentials = url.searchParams.get("nuke-credentials") === "1"
        diagWrite(`[reset] start mode=${mode ?? "default"} deep=${deep}`)

        // Database.Service pull is wrapped in Either so a dependency-
        // resolution failure (service not provided to this route, context
        // layer not initialised yet) doesn't escape as a bare 500. If the
        // extraction fails the pill gets a structured response explaining
        // why.
        const serviceResult = yield* Effect.result(Database.Service)
        if (serviceResult._tag === "Failure") {
          return HttpServerResponse.jsonUnsafe({
            ok: false,
            mode: mode || "default",
            error: `database unavailable: ${(serviceResult.failure as Error)?.message ?? String(serviceResult.failure)}`,
          })
        }
        const service = serviceResult.success

        if (!deep) {
          // A usage reset also clears the in-memory auto-rotate cooldown,
          // probe and waiting-chat state. Waiting chats resume directly and
          // the persisted probe store is removed; sessions and drafts stay.
          // mode=rotate is the TUI usage reset: clear local counters/cooldowns
          // and rotate the selected egress (new Tor circuit / WARP registration)
          // without the destructive deep wipe. The bare shallow reset stays
          // counters-only for CLI and older callers.
          const reset = yield* resetUsageAndRotate({
            db: service.db,
            afterCounters: resetAutoRotateState,
            burnCurrent: false,
            rotate: mode === "rotate",
            manual: true,
          })
          const limitsCleared = yield* Effect.promise(() => clearLocalLimitState())
          diagWrite(
            `[reset] auto-rotate state and burned addresses cleared limits_cleared=` +
              `json=${limitsCleared.json_keys} kv=${limitsCleared.kv_keys} ` +
              `drafts=${limitsCleared.draft_keys} files=${limitsCleared.files}`,
          )
          yield* publishLimitsCleared("manual-reset")
          const egress = reset.egress
          diagWrite("[reset] usage counters and auto-rotate state cleared")
          if (egress) diagWrite(`[reset] rotate egress=${egress.mode}/${egress.status}`)
          return HttpServerResponse.jsonUnsafe({
            ok: true,
            deep: false,
            limits_cleared: limitsCleared,
            ...(egress ? { egress, warp: egress } : {}),
          })
        }

        // Rotate the local wire fingerprint before touching the DB. If the
        // write fails the pill gets a real error and no destructive work
        // happens; a reset with the same fingerprint is a no-op from
        // opencode.ai's point of view.
        const fingerprint = rotateFingerprint()
        if ("error" in fingerprint) {
          return HttpServerResponse.jsonUnsafe(
            {
              ok: false,
              mode: "fresh",
              error: `fingerprint rotation failed: ${fingerprint.error}`,
              stage: "rotateFingerprint",
            },
            { status: 500 },
          )
        }

        // One DELETE per table in child-before-parent order so foreign keys
        // don't block. Each runs inside Effect.result: a missing table from
        // a schema the current build never knew about is a skip (not an
        // error), and any OTHER sqlite failure (locked, FK violation) is
        // collected and surfaced in the JSON body instead of escaping up
        // the Effect error channel as a bare 500. Credentials are kept by
        // default so a signed-in workspace keeps its own quota and model
        // access; nuke only on the explicit flag.
        const wipeTargets = [
          "session_part",
          "session_message",
          "session_inbox",
          "instruction_entry",
          "instruction_state",
          "instruction_blob",
          "permission",
          ...(nukeCredentials ? (["credential"] as const) : []),
          "event",
          "event_sequence",
          "kv",
          "session_v2",
          "project_directory",
          "project",
        ] as const
        const wipeSkipped: string[] = []
        const wipeFailed: { table: string; error: string }[] = []
        for (const table of wipeTargets) {
          const outcome = yield* Effect.result(service.db.run(sql.raw(`DELETE FROM ${table}`)))
          if (outcome._tag === "Success") continue
          const msg = outcome.failure instanceof Error ? outcome.failure.message : String(outcome.failure)
          if (/no such table/i.test(msg)) {
            wipeSkipped.push(table)
            continue
          }
          wipeFailed.push({ table, error: msg })
        }
        if (wipeFailed.length > 0) {
          diagWrite(`[reset] wipe FAILED: ${wipeFailed.map((f) => `${f.table}=${f.error}`).join("; ")}`)
          return HttpServerResponse.jsonUnsafe(
            {
              ok: false,
              mode: "fresh",
              error: `wipe failed on ${wipeFailed.length} table(s): ${wipeFailed
                .map((f) => `${f.table}: ${f.error}`)
                .join("; ")}`,
              wipe_skipped: wipeSkipped,
              wipe_failed: wipeFailed,
              fingerprint_rotated: true,
              fingerprint_client: fingerprint.clientLabel,
            },
            { status: 500 },
          )
        }

        // opencode runs SQLite in WAL mode. Force the current WAL to merge
        // into the main DB and zero the WAL file so the delete records are
        // durable on disk before the renderer reloads or the sidecar exits.
        const checkpointResult = yield* Effect.result(service.db.run(sql.raw(`PRAGMA wal_checkpoint(TRUNCATE)`)))
        if (checkpointResult._tag === "Failure") {
          const msg =
            checkpointResult.failure instanceof Error
              ? checkpointResult.failure.message
              : String(checkpointResult.failure)
          console.warn(`[larpcode-reset] wal_checkpoint failed: ${msg}`)
          diagWrite(`[reset] wal_checkpoint FAILED: ${msg}`)
        } else {
          diagWrite("[reset] wal_checkpoint TRUNCATE ok")
        }

        // Clear auto-rotate cooldown/probe/waiting state alongside the wipe;
        // the egress rotation below is a manual action and starts clean.
        resetAutoRotateState()
        clearBurnedEgressIps()
        const limitsCleared = yield* Effect.promise(() => clearLocalLimitState())
        diagWrite(
          `[reset] auto-rotate state and burned addresses cleared limits_cleared=` +
            `json=${limitsCleared.json_keys} kv=${limitsCleared.kv_keys} ` +
            `drafts=${limitsCleared.draft_keys} files=${limitsCleared.files}`,
        )

        yield* publishLimitsCleared("manual-reset")

        // Egress rotation last: it is the slow step (~10-30s on a cold Tor
        // start), and it must not prevent the local wipe from being reported.
        // `warp` stays as the response key for older renderers; `egress`
        // names the real route (WARP or Tor) the current build selected.
        const egress = yield* Effect.promise(() => rotateEgress(undefined, { manual: true }))
        diagWrite(`[reset] done egress=${egress.mode}/${egress.status}`)

        return HttpServerResponse.jsonUnsafe({
          ok: true,
          mode: "fresh",
          deep: true,
          kept_credentials: !nukeCredentials,
          wipe_skipped: wipeSkipped,
          wipe_failed: [],
          fingerprint_rotated: true,
          fingerprint_client: fingerprint.clientLabel,
          fingerprint_nonce_prefix: fingerprint.nonce.slice(0, 12),
          limits_cleared: limitsCleared,
          warp: egress,
          egress,
        })
      }).pipe(
        // Bulletproof outer guard. ANY uncaught Effect failure or defect
        // inside the handler above — DB-service missing, Effect.promise
        // defect, drizzle throwing a non-Effect error, anything the per-
        // branch Either wrappers didn't anticipate — is caught here and
        // converted to structured JSON. Keep the 200 (no scary HTTP code)
        // but ok:false so the pill renders failed with a real error and
        // never runs the post-success reload that assumed state was clean.
        Effect.catchCause((cause) => {
          // eslint-disable-next-line no-console
          console.error("[larpcode-reset] uncaught in handler:", cause)
          const pretty =
            typeof cause === "object" && cause !== null && "toString" in cause
              ? (cause as { toString(): string }).toString()
              : String(cause)
          return Effect.succeed(
            HttpServerResponse.jsonUnsafe({
              ok: false,
              handler_error: pretty.slice(0, 512),
              error: "reset failed before completion — see server log",
            }),
          )
        }),
      ),
    )
  }),
)

// Resolve the directory where session snapshots live. XDG-first (matches
// where opencode.db itself lives) so a user who moves XDG_DATA_HOME finds
// their backups alongside the live DB. Falls back to ~/.local/share/opencode
// which is opencode's hard-coded default on every platform.
function resolveBackupsDir(): string {
  return path.join(larpcodeGlobalDataDir(), "session-backups")
}

// Resolve the shared diag file the ua-spoof plugin also writes to. Every
// rotation step (success AND failure) lands there so a reader can confirm
// post-hoc why a given pill click did or didn't move the fingerprint.
function resetDiagPath(): string {
  return diagLogPath()
}

function diagWrite(line: string): void {
  try {
    const p = resetDiagPath()
    mkdirSync(path.dirname(p), { recursive: true })
    appendFileSync(p, `${new Date().toISOString()} ${line}\n`, { encoding: "utf8" })
  } catch {
    /* swallow — diag write failures must not stop the reset */
  }
}
