import { LarpcodeAbliterated } from "@opencode/core/larpcode-abliterated"
import { applyEgressMode, getEgressState } from "@opencode/core/larpcode-egress"
import { inspect, torTransportBinaryStatus } from "@opencode/util/larpcode-dependencies"
import * as LarpcodeSettings from "@opencode/util/larpcode-settings"
import { Effect } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { larpcodePreflight } from "./larpcode-reset"

function payload(model?: LarpcodeAbliterated.ModelRef) {
  const report = inspect()
  return {
    ok: true,
    settings: LarpcodeSettings.resolved(),
    sources: LarpcodeSettings.sources(),
    settingsPath: LarpcodeSettings.filePath(),
    egressState: getEgressState(),
    autoJb: {
      enabled: LarpcodeAbliterated.enabled(),
      custom: LarpcodeAbliterated.custom(),
      selection: LarpcodeAbliterated.selection(),
      profiles: LarpcodeAbliterated.profiles(),
      active: LarpcodeAbliterated.activeProfile(model),
      length: LarpcodeAbliterated.content(model).length,
      autoJbFreeModels: LarpcodeAbliterated.autoJbFreeModels(),
      freeModel: LarpcodeAbliterated.isFreeModel(model),
      skipped: LarpcodeAbliterated.injection(model).skipped,
      estimatedTokens: LarpcodeAbliterated.estimateTokens(LarpcodeAbliterated.content(model)),
      max: LarpcodeAbliterated.MaxContentLength,
      catalog: LarpcodeAbliterated.catalogStatus(),
    },
    dependencies: report.dependencies,
    torTransports: torTransportBinaryStatus(),
    proxy: report.proxy,
    missing: report.missing,
  }
}

function queryModel(url: URL) {
  return LarpcodeAbliterated.modelRef(url.searchParams.get("provider"), url.searchParams.get("model"))
}

export const LarpcodeSettingsLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    yield* router.add("OPTIONS", "/_larpcode/settings", larpcodePreflight)
    yield* router.add(
      "GET",
      "/_larpcode/settings",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const url = new URL(request.url, "http://localhost")
        LarpcodeAbliterated.refreshCatalogInBackground()
        return HttpServerResponse.jsonUnsafe(payload(queryModel(url)))
      }),
    )
    yield* router.add(
      "POST",
      "/_larpcode/settings",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const parsed = yield* Effect.result(request.json)
        if (parsed._tag === "Failure")
          return HttpServerResponse.jsonUnsafe({ ok: false, error: "invalid JSON body" }, { status: 400 })

        const body = parsed.success
        if (body === null || typeof body !== "object" || Array.isArray(body))
          return HttpServerResponse.jsonUnsafe({ ok: false, error: "JSON object required" }, { status: 400 })

        const input = body as Record<string, unknown>
        const patch: LarpcodeSettings.Patch = {}
        for (const key of [
          "autoRotate",
          "autoReset",
          "autoContinue",
          "forceTor",
          "resumeAfterRotation",
          "egressIdentity",
          "fingerprintRotation",
          "goFallback",
          "chainProxiesViaWarp",
        ] as const) {
          if (!(key in input)) continue
          if (typeof input[key] !== "boolean")
            return HttpServerResponse.jsonUnsafe({ ok: false, error: `${key} must be a boolean` }, { status: 400 })
          patch[key] = input[key]
        }
        for (const key of [
          "autoRotateMaxPerHour",
          "autoJbCatalogTtlHours",
          "streamFirstByteTimeoutMs",
          "streamIdleTimeoutMs",
          "toolWaitTimeoutMs",
        ] as const) {
          if (!(key in input)) continue
          if (typeof input[key] !== "number" || !Number.isFinite(input[key]))
            return HttpServerResponse.jsonUnsafe({ ok: false, error: `${key} must be a number` }, { status: 400 })
          if (input[key] < 1)
            return HttpServerResponse.jsonUnsafe({ ok: false, error: `${key} must be at least 1` }, { status: 400 })
          patch[key] = input[key]
        }
        if ("autoJbCatalogUrl" in input) {
          if (typeof input.autoJbCatalogUrl !== "string")
            return HttpServerResponse.jsonUnsafe({ ok: false, error: "autoJbCatalogUrl must be a string" }, { status: 400 })
          const trimmed = input.autoJbCatalogUrl.trim()
          let valid = trimmed === ""
          if (!valid) {
            try {
              const url = new URL(trimmed)
              valid = url.protocol === "https:" || url.protocol === "http:"
            } catch {
              valid = false
            }
          }
          if (!valid)
            return HttpServerResponse.jsonUnsafe(
              { ok: false, error: "autoJbCatalogUrl must be an http(s) URL or empty" },
              { status: 400 },
            )
          patch.autoJbCatalogUrl = trimmed
        }
        if ("egress" in input) {
          if (
            input.egress !== "direct" &&
            input.egress !== "warp" &&
            input.egress !== "tor" &&
            input.egress !== "hybrid" &&
            input.egress !== "proxy"
          )
            return HttpServerResponse.jsonUnsafe(
              { ok: false, error: "egress must be direct, warp, tor, hybrid, or proxy" },
              { status: 400 },
            )
          patch.egress = input.egress
        }
        if ("rotateUrl" in input) {
          if (typeof input.rotateUrl !== "string")
            return HttpServerResponse.jsonUnsafe(
              { ok: false, error: "rotateUrl must be a string" },
              { status: 400 },
            )
          const trimmed = input.rotateUrl.trim()
          if (!LarpcodeSettings.validRotateUrl(trimmed))
            return HttpServerResponse.jsonUnsafe(
              { ok: false, error: "rotateUrl must be empty or an http(s) URL" },
              { status: 400 },
            )
          patch.rotateUrl = trimmed
        }
        if ("customProxies" in input) {
          if (!Array.isArray(input.customProxies) || input.customProxies.some((item) => typeof item !== "string"))
            return HttpServerResponse.jsonUnsafe(
              { ok: false, error: "customProxies must be an array of proxy URLs" },
              { status: 400 },
            )
          const normalized = LarpcodeSettings.normalizeCustomProxies(input.customProxies as string[])
          if (normalized.errors.length > 0)
            return HttpServerResponse.jsonUnsafe(
              { ok: false, error: `invalid customProxies: ${normalized.errors[0]}` },
              { status: 400 },
            )
          patch.customProxies = normalized.proxies
        }
        if ("chainProxiesViaWarp" in input) {
          if (typeof input.chainProxiesViaWarp !== "boolean")
            return HttpServerResponse.jsonUnsafe(
              { ok: false, error: "chainProxiesViaWarp must be a boolean" },
              { status: 400 },
            )
          patch.chainProxiesViaWarp = input.chainProxiesViaWarp
        }
        if ("torBridges" in input) {
          if (!Array.isArray(input.torBridges) || input.torBridges.some((item) => typeof item !== "string"))
            return HttpServerResponse.jsonUnsafe(
              { ok: false, error: "torBridges must be an array of bridge lines" },
              { status: 400 },
            )
          const normalized = LarpcodeSettings.normalizeTorBridges(input.torBridges as string[])
          if (normalized.errors.length > 0)
            return HttpServerResponse.jsonUnsafe(
              { ok: false, error: `invalid torBridges: ${normalized.errors[0]}` },
              { status: 400 },
            )
          patch.torBridges = normalized.bridges
        }
        if ("autoJbFreeModels" in input) {
          if (typeof input.autoJbFreeModels !== "boolean")
            return HttpServerResponse.jsonUnsafe(
              { ok: false, error: "autoJbFreeModels must be a boolean" },
              { status: 400 },
            )
        }
        const autoJbFreeModels = typeof input.autoJbFreeModels === "boolean" ? input.autoJbFreeModels : undefined
        if ("warpProtocol" in input) {
          if (input.warpProtocol !== "wireguard" && input.warpProtocol !== "masque")
            return HttpServerResponse.jsonUnsafe(
              { ok: false, error: "warpProtocol must be wireguard or masque" },
              { status: 400 },
            )
          patch.warpProtocol = input.warpProtocol
        }
        if ("warpUpstreamProxy" in input) {
          if (typeof input.warpUpstreamProxy !== "string")
            return HttpServerResponse.jsonUnsafe(
              { ok: false, error: "warpUpstreamProxy must be a string" },
              { status: 400 },
            )
          const trimmed = input.warpUpstreamProxy.trim()
          if (!LarpcodeSettings.validWarpUpstreamProxy(trimmed))
            return HttpServerResponse.jsonUnsafe(
              { ok: false, error: "warpUpstreamProxy must be empty or an http(s), socks5, or socks5h proxy URL" },
              { status: 400 },
            )
          patch.warpUpstreamProxy = trimmed
        }
        if ("warpEndpoints" in input) {
          if (!Array.isArray(input.warpEndpoints) || input.warpEndpoints.some((item) => typeof item !== "string"))
            return HttpServerResponse.jsonUnsafe(
              { ok: false, error: "warpEndpoints must be an array of host:port entries" },
              { status: 400 },
            )
          const normalized = LarpcodeSettings.normalizeWarpEndpoints(input.warpEndpoints as string[])
          if (normalized.errors.length > 0)
            return HttpServerResponse.jsonUnsafe(
              { ok: false, error: `invalid warpEndpoints: ${normalized.errors[0]}` },
              { status: 400 },
            )
          patch.warpEndpoints = normalized.endpoints
        }
        if (Object.keys(patch).length === 0 && autoJbFreeModels === undefined)
          return HttpServerResponse.jsonUnsafe({ ok: false, error: "no settings supplied" }, { status: 400 })

        const before = LarpcodeSettings.resolved()
        const written = yield* Effect.result(
          Effect.try({
            try: () => {
              if (autoJbFreeModels !== undefined) LarpcodeAbliterated.setAutoJbFreeModels(autoJbFreeModels)
              if (Object.keys(patch).length > 0) LarpcodeSettings.set(patch)
            },
            catch: (cause) => cause,
          }),
        )
        if (written._tag === "Failure")
          return HttpServerResponse.jsonUnsafe(
            { ok: false, error: `could not write settings: ${String(written.failure)}` },
            { status: 500 },
          )

        // Apply the new route without waiting for a restart. Switching to
        // Direct stops the tunnel; selecting WARP/Tor starts the setup and
        // returns its resulting state (ready or a structured failure). Changing
        // the WARP protocol while WARP is configured restarts WARP with the
        // newly selected protocol.
        const after = LarpcodeSettings.resolved()
        const currentMode = getEgressState().mode
        const protocolChanged = patch.warpProtocol !== undefined && patch.warpProtocol !== before.warpProtocol
        const proxyChanged =
          patch.warpUpstreamProxy !== undefined && patch.warpUpstreamProxy !== before.warpUpstreamProxy
        const endpointsChanged =
          patch.warpEndpoints !== undefined &&
          (patch.warpEndpoints.length !== before.warpEndpoints.length ||
            patch.warpEndpoints.some((endpoint, index) => endpoint !== before.warpEndpoints[index]))
        const restartWarp =
          patch.egress === undefined &&
          patch.forceTor === undefined &&
          (protocolChanged || proxyChanged || endpointsChanged) &&
          (currentMode === "warp" || (currentMode === "direct" && after.egress === "warp"))
        const bridgesChanged =
          patch.torBridges !== undefined &&
          (patch.torBridges.length !== before.torBridges.length ||
            patch.torBridges.some((line, index) => line !== before.torBridges[index]))
        const restartTor =
          bridgesChanged && (currentMode === "tor" || (currentMode === "direct" && after.egress === "tor"))
        const proxiesChanged =
          (patch.customProxies !== undefined &&
            (patch.customProxies.length !== before.customProxies.length ||
              patch.customProxies.some((entry, index) => entry !== before.customProxies[index]))) ||
          (patch.rotateUrl !== undefined && patch.rotateUrl !== before.rotateUrl) ||
          (patch.chainProxiesViaWarp !== undefined && patch.chainProxiesViaWarp !== before.chainProxiesViaWarp)
        const restartProxy =
          currentMode === "proxy" &&
          patch.egress === undefined &&
          patch.forceTor === undefined &&
          proxiesChanged
        const applied =
          patch.egress !== undefined || patch.forceTor !== undefined
            ? yield* Effect.promise(() =>
                applyEgressMode(patch.egress ?? (patch.forceTor ? "tor" : "warp")),
              )
            : restartWarp
              ? yield* Effect.promise(() => applyEgressMode("warp", { force: true }))
              : restartTor
                ? yield* Effect.promise(() => applyEgressMode("tor", { force: true }))
                : restartProxy
                  ? yield* Effect.promise(() => applyEgressMode("proxy", { force: true }))
                  : undefined

        const response = payload()
        if (!applied) return HttpServerResponse.jsonUnsafe(response)
        return HttpServerResponse.jsonUnsafe({
          ...response,
          egressState: applied.state,
          ok: applied.ok,
          error: applied.error,
        })
      }),
    )
  }),
)
