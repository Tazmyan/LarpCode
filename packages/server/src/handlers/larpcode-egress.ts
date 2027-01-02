import { Bus } from "@opencode/core/bus"
import {
  clearBurnedEgressIps,
  egressOwner,
  getBurnedIps,
  getClientDescriptor,
  getEgressState,
  getIpUsage,
  getRotationHistory,
  previewEgressRoute,
  readinessEgress,
  rotateEgress,
  setupEgress,
  shutdownEgressService,
  startEgressService,
  stopEgress,
  testEgress,
} from "@opencode/core/larpcode-egress"
import { verifyTorConfig } from "@opencode/core/larpcode-tor"
import { LarpcodeEvent } from "@opencode/schema/larpcode-event"
import {
  buildEgressDebugReport,
  diagLogPath,
  publicEgressState,
  readDiagTail,
  redactDiagnosticText,
  subscribeEgress,
  type EgressSnapshot,
} from "@opencode/util/larpcode-egress-state"
import { inspect, torTransportBinaryStatus } from "@opencode/util/larpcode-dependencies"
import { egressDiagnosticsExtra } from "@opencode/util/larpcode-diagnostics"
import {
  limitEvents,
  noteIpTokens,
} from "@opencode/util/larpcode-egress-history"
import {
  buildDashboardPayload,
  buildExportPayload,
  buildTokensPayload,
} from "@opencode/util/larpcode-dashboard"
import { collectUsage } from "@opencode/util/larpcode-usage"
import * as LarpcodeSettings from "@opencode/util/larpcode-settings"
import { Effect, Option, Queue, Schema } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { ServerAuth } from "../auth"
import { authorizedRequest, unauthorizedResponse } from "../middleware/authorization"
import { larpcodePreflight } from "./larpcode-reset"

function json(body: unknown, status?: number) {
  return HttpServerResponse.jsonUnsafe(body, status === undefined ? undefined : { status })
}

function loopbackRequest(request: HttpServerRequest.HttpServerRequest): boolean {
  return Option.match(request.remoteAddress, {
    onNone: () => true,
    onSome: (address) => {
      const host = address.replace(/^::ffff:/i, "").toLowerCase()
      return host === "::1" || host === "127.0.0.1" || host.startsWith("127.")
    },
  })
}

function authorize(request: HttpServerRequest.HttpServerRequest, config: ServerAuth.Info) {
  if (!ServerAuth.required(config)) return Effect.succeed(true)
  return authorizedRequest(request, config)
}

function eventState(snapshot: EgressSnapshot): Schema.Json {
  return JSON.parse(JSON.stringify(publicEgressState(snapshot))) as Schema.Json
}

export const LarpcodeEgressLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const auth = yield* ServerAuth.Config

    const queue = yield* Queue.unbounded<EgressSnapshot>()
    const unsubscribe = subscribeEgress((snapshot) => Queue.offerUnsafe(queue, snapshot))
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe))
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        while (true) {
          const snapshot = yield* Queue.take(queue)
          yield* bus.publish(LarpcodeEvent.EgressUpdated, { state: eventState(snapshot) })
        }
      }).pipe(
        Effect.catchCause((cause) => Effect.logError("larpcode egress event publish failed", { cause })),
      ),
    )

    yield* Effect.promise(() => startEgressService())
    yield* Effect.addFinalizer(() => Effect.promise(() => shutdownEgressService()))

    const guard = (request: HttpServerRequest.HttpServerRequest, options: { readonly loopback?: boolean } = {}) =>
      Effect.gen(function* () {
        if (!(yield* authorize(request, auth))) return unauthorizedResponse(request)
        if (options.loopback && !loopbackRequest(request))
          return json({ ok: false, error: "The egress client descriptor is only available on loopback." }, 403)
        return undefined
      })

    yield* router.add("OPTIONS", "/_larpcode/egress", larpcodePreflight)
    yield* router.add("OPTIONS", "/_larpcode/egress/client", larpcodePreflight)
    yield* router.add("OPTIONS", "/_larpcode/egress/setup", larpcodePreflight)
    yield* router.add("OPTIONS", "/_larpcode/egress/test", larpcodePreflight)
    yield* router.add("OPTIONS", "/_larpcode/egress/rotate", larpcodePreflight)
    yield* router.add("OPTIONS", "/_larpcode/egress/stop", larpcodePreflight)
    yield* router.add("OPTIONS", "/_larpcode/egress/readiness", larpcodePreflight)
    yield* router.add("OPTIONS", "/_larpcode/egress/preview", larpcodePreflight)
    yield* router.add("OPTIONS", "/_larpcode/egress/probe", larpcodePreflight)
    yield* router.add("OPTIONS", "/_larpcode/egress/history", larpcodePreflight)
    yield* router.add("OPTIONS", "/_larpcode/egress/log", larpcodePreflight)
    yield* router.add("OPTIONS", "/_larpcode/egress/logs", larpcodePreflight)
    yield* router.add("OPTIONS", "/_larpcode/egress/diagnostics", larpcodePreflight)
    yield* router.add("OPTIONS", "/_larpcode/egress/burned/clear", larpcodePreflight)
    yield* router.add("OPTIONS", "/_larpcode/egress/bridges/test", larpcodePreflight)
    yield* router.add("OPTIONS", "/_larpcode/egress/tokens", larpcodePreflight)
    yield* router.add("OPTIONS", "/_larpcode/egress/tokens/record", larpcodePreflight)
    yield* router.add("OPTIONS", "/_larpcode/egress/dashboard", larpcodePreflight)
    yield* router.add("OPTIONS", "/_larpcode/egress/usage", larpcodePreflight)
    yield* router.add("OPTIONS", "/_larpcode/egress/export", larpcodePreflight)

    yield* router.add(
      "GET",
      "/_larpcode/egress",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        return json({ ok: true, state: getEgressState() })
      }),
    )

    yield* router.add(
      "GET",
      "/_larpcode/egress/client",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request, { loopback: true })
        if (rejected) return rejected
        return json({ ok: true, ...getClientDescriptor() })
      }),
    )

    yield* router.add(
      "POST",
      "/_larpcode/egress/setup",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const result = yield* Effect.promise(() => setupEgress())
        return json(result)
      }),
    )

    yield* router.add(
      "POST",
      "/_larpcode/egress/test",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const parsed = yield* Effect.result(request.json)
        const input =
          parsed._tag === "Success" && parsed.success !== null && typeof parsed.success === "object" && !Array.isArray(parsed.success)
            ? (parsed.success as Record<string, unknown>)
            : {}
        const target = typeof input.url === "string" && input.url.trim() ? input.url.trim() : undefined
        const result = yield* Effect.promise(() => testEgress(target))
        return json(result)
      }),
    )

    yield* router.add(
      "POST",
      "/_larpcode/egress/rotate",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const outcome = yield* Effect.promise(() => rotateEgress(undefined, { manual: true }))
        return json({
          ok: outcome.status !== "failed",
          state: getEgressState(),
          outcome,
          error: outcome.error,
        })
      }),
    )

    yield* router.add(
      "POST",
      "/_larpcode/egress/stop",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const result = yield* Effect.promise(() => stopEgress())
        return json(result)
      }),
    )

    yield* router.add(
      "GET",
      "/_larpcode/egress/readiness",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        return json({ ok: true, ...readinessEgress() })
      }),
    )

    yield* router.add(
      "POST",
      "/_larpcode/egress/preview",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const parsed = yield* Effect.result(request.json)
        const input =
          parsed._tag === "Success" && parsed.success !== null && typeof parsed.success === "object" && !Array.isArray(parsed.success)
            ? (parsed.success as Record<string, unknown>)
            : {}
        if (typeof input.url !== "string" || !input.url.trim())
          return json({ ok: false, error: "url is required" }, 400)
        const preview = previewEgressRoute(input.url.trim())
        return json(preview, preview.ok ? 200 : 400)
      }),
    )

    yield* router.add(
      "POST",
      "/_larpcode/egress/probe",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const parsed = yield* Effect.result(request.json)
        const input =
          parsed._tag === "Success" && parsed.success !== null && typeof parsed.success === "object" && !Array.isArray(parsed.success)
            ? (parsed.success as Record<string, unknown>)
            : {}
        const target = typeof input.url === "string" ? input.url.trim() : ""
        if (!target) return json({ ok: false, error: "url is required" }, 400)
        const result = yield* Effect.promise(() => testEgress(target))
        return json({ ok: result.ok, state: result.state, probe: result.probe, error: result.error })
      }),
    )

    yield* router.add(
      "GET",
      "/_larpcode/egress/history",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        return json({
          ok: true,
          rotations: getRotationHistory(50),
          burned: getBurnedIps(),
          usage: getIpUsage(),
        })
      }),
    )

    yield* router.add(
      "GET",
      "/_larpcode/egress/log",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        return json({ ok: true, entries: getEgressState().requestLog ?? [] })
      }),
    )

    yield* router.add(
      "GET",
      "/_larpcode/egress/logs",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const url = new URL(request.url, "http://localhost")
        const raw = Number(url.searchParams.get("tail"))
        const limit = Number.isFinite(raw) && raw > 0 ? Math.min(2000, Math.floor(raw)) : 200
        const tail = readDiagTail(limit)
        return json({
          ok: true,
          path: tail.path,
          lines: tail.lines,
          bytes: tail.bytes,
          dropped: tail.dropped,
        })
      }),
    )

    yield* router.add(
      "GET",
      "/_larpcode/egress/diagnostics",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const url = new URL(request.url, "http://localhost")
        const report = inspect()
        const settings = LarpcodeSettings.resolved()
        const snapshot = getEgressState()
        const safeSettings = {
          ...settings,
          torBridges: settings.torBridges.map((line) => {
            const transport = line.trim().split(/\s+/)[0] ?? "bridge"
            return `${transport} [redacted]`
          }),
          customProxies: settings.customProxies.map((entry) => entry.replace(/\/\/[^/@\s]+@/, "//[redacted]@")),
          rotateUrl: settings.rotateUrl.replace(/([?&](?:token|key|api[_-]?key|secret|password|auth|signature|sig)=)[^&]*/gi, "$1[redacted]"),
        }
        const includeBridges = url.searchParams.get("includeBridges") === "1"
        const reportText = buildEgressDebugReport({
          app: {
            platform: process.platform,
            arch: process.arch,
            node: process.version,
            pid: process.pid,
            dataDir: diagLogPath(),
          },
          settings: includeBridges ? settings : safeSettings,
          dependencies: report.dependencies,
          snapshot,
          rotations: getRotationHistory(50),
          burned: getBurnedIps(),
          requestLog: snapshot.requestLog ?? [],
          ipUsage: snapshot.ipUsage ?? [],
          extra: {
            logPath: diagLogPath(),
            settingsPath: LarpcodeSettings.filePath(),
            ...egressDiagnosticsExtra({ owner: egressOwner() }),
          },
        })
        if (url.searchParams.get("format") === "json") {
          return json({
            ok: true,
            report: redactDiagnosticText(reportText),
            logPath: diagLogPath(),
            settingsPath: LarpcodeSettings.filePath(),
          })
        }
        return json({
          ok: true,
          report: reportText,
          logPath: diagLogPath(),
          settingsPath: LarpcodeSettings.filePath(),
        })
      }),
    )

    yield* router.add(
      "POST",
      "/_larpcode/egress/bridges/test",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const parsed = yield* Effect.result(request.json)
        const input =
          parsed._tag === "Success" && parsed.success !== null && typeof parsed.success === "object" && !Array.isArray(parsed.success)
            ? (parsed.success as Record<string, unknown>)
            : {}
        let bridges: string[] | undefined
        if ("bridges" in input && input.bridges !== undefined) {
          if (!Array.isArray(input.bridges) || input.bridges.some((item) => typeof item !== "string"))
            return json({ ok: false, error: "bridges must be an array of bridge lines" }, 400)
          const normalized = LarpcodeSettings.normalizeTorBridges(input.bridges as string[])
          if (normalized.errors.length > 0)
            return json({ ok: false, error: `invalid torBridges: ${normalized.errors[0]}` }, 400)
          bridges = normalized.bridges
        }
        const result = yield* Effect.promise(() => verifyTorConfig(bridges ? { bridges } : {}))
        return json({ ...result, torTransports: torTransportBinaryStatus() })
      }),
    )

    yield* router.add(
      "GET",
      "/_larpcode/egress/tokens",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const state = getEgressState()
        return json(
          buildTokensPayload({
            exitIp: state.exitIp,
            usageEntries: getIpUsage(),
            limitEvents: limitEvents(200),
          }),
        )
      }),
    )

    yield* router.add(
      "POST",
      "/_larpcode/egress/tokens/record",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const parsed = yield* Effect.result(request.json)
        const input =
          parsed._tag === "Success" && parsed.success !== null && typeof parsed.success === "object" && !Array.isArray(parsed.success)
            ? (parsed.success as Record<string, unknown>)
            : {}
        const tokens = input.tokens
        if (typeof input.sessionID !== "string" || !input.sessionID.trim())
          return json({ ok: false, error: "sessionID is required" }, 400)
        if (!tokens || typeof tokens !== "object" || Array.isArray(tokens))
          return json({ ok: false, error: "tokens must be an object" }, 400)
        const counts = tokens as Record<string, unknown>
        const components: number[] = []
        for (const key of ["input", "output", "reasoning", "cacheRead", "cacheWrite"]) {
          const raw = counts[key]
          if (raw === undefined) continue
          if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0)
            return json({ ok: false, error: `tokens.${key} must be a non-negative number` }, 400)
          components.push(Math.floor(raw))
        }
        if (
          counts.total !== undefined &&
          (typeof counts.total !== "number" || !Number.isFinite(counts.total) || counts.total < 0)
        )
          return json({ ok: false, error: "tokens.total must be a non-negative number" }, 400)
        const total =
          counts.total !== undefined
            ? Math.floor(counts.total as number)
            : components.reduce((sum, value) => sum + value, 0)
        const state = getEgressState()
        if (total > 0 && state.exitIp) noteIpTokens(state.exitIp, total)
        return json({ ok: true, applied: total > 0 && Boolean(state.exitIp) ? total : 0 })
      }),
    )

    yield* router.add(
      "GET",
      "/_larpcode/egress/usage",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const url = new URL(request.url, "http://localhost")
        const usage = yield* Effect.promise(() => collectUsage({ days: url.searchParams.get("days") ?? undefined }))
        return json(usage)
      }),
    )

    yield* router.add(
      "GET",
      "/_larpcode/egress/dashboard",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const url = new URL(request.url, "http://localhost")
        const localUsage = yield* Effect.promise(() =>
          collectUsage({ days: url.searchParams.get("days") ?? undefined }),
        )
        const state = getEgressState()
        return json(
          buildDashboardPayload({
            state,
            usageEntries: getIpUsage(),
            limitEvents: limitEvents(200),
            localUsage,
          }),
        )
      }),
    )

    yield* router.add(
      "GET",
      "/_larpcode/egress/export",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        const url = new URL(request.url, "http://localhost")
        const localUsage = yield* Effect.promise(() =>
          collectUsage({ days: url.searchParams.get("days") ?? undefined }),
        )
        const state = getEgressState()
        return json(
          buildExportPayload({
            exitIp: state.exitIp,
            usageEntries: getIpUsage(),
            limitEvents: limitEvents(200),
            rotations: getRotationHistory(100),
            localUsage,
          }),
        )
      }),
    )

    yield* router.add(
      "POST",
      "/_larpcode/egress/burned/clear",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const rejected = yield* guard(request)
        if (rejected) return rejected
        clearBurnedEgressIps()
        return json({ ok: true, state: getEgressState(), burned: getBurnedIps() })
      }),
    )

  }),
)
