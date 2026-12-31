export * as AISDK from "./aisdk.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { httpFetch } from "@opencode/util/effect/app-node-platform"
import { APICallError } from "@ai-sdk/provider"
import { ClientTls } from "#client-tls"
import type {
  JSONSchema7,
  JSONValue,
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FinishReason,
  LanguageModelV3FunctionTool,
  LanguageModelV3Message,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3ToolChoice,
  SharedV3ProviderOptions,
} from "@ai-sdk/provider"
import {
  FinishReason,
  LLMEvent,
  AIError,
  LanguageModel,
  ProviderID,
  ProviderMetadata,
  TransportError,
  ToolResultValue,
  type ContentPart,
  type LLMRequest,
  type Media,
  type ToolDefinition,
  type ToolMessage,
  type UsageInput,
} from "@opencode/ai/effect"
import { Auth, Endpoint, ProviderShared, RequestExecutor, type AnyRoute, type HttpMiddleware } from "@opencode/ai/route"
import { isRecord } from "@opencode/util/record"
import { Cause, Context, Effect, Layer, Option, Schema, Scope, Stream, Struct } from "effect"
import { makeParser } from "effect/encoding/Sse"
import { FetchHttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { AsyncLocalStorage } from "node:async_hooks"
import type { ID, RuntimeInfo } from "./model.js"
import { Provider } from "./provider.js"
import { State } from "./state.js"
import { stringify } from "./tool/runtime.js"
import {
  EgressNotReadyError,
  markEgressRequest,
  diag,
  getEgressSnapshot,
  type RouteReason,
} from "@opencode/util/larpcode-egress-state"
import { noteIpUsage } from "@opencode/util/larpcode-egress-history"
import { tlsFallbackFetch } from "@opencode/util/larpcode-tls-fallback"
import {
  assertCustomFetchUsable,
  routeCertifiedFetch,
  routeFetch,
  type DecidedRoute,
  type RouteInfo,
  type RouteTransport,
} from "@opencode/util/larpcode-egress-router"
import { recordHttp413 } from "./http413-diagnostics.js"
import { recordHttp429 } from "./http429-diagnostics.js"
import { waitEgressReady } from "./larpcode-egress-service.js"
import { coreOnly, forgetTrim, knownTrim, learnTrim } from "./larpcode-tool-trim.js"
import {
  COMPACT_RETRY_BUDGET,
  compactChatBody,
  isCompactRetryEligible,
  isPromptTooLong,
} from "./larpcode-compact-retry.js"

type SDK = any
type UserContent = Extract<LanguageModelV3Message, { role: "user" }>["content"]
type AssistantContent = Extract<LanguageModelV3Message, { role: "assistant" }>["content"]
type ToolResultContent = Extract<AssistantContent[number], { type: "tool-result" }>

const decodeJsonRecord = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)))

export interface SDKEvent {
  readonly model: RuntimeInfo
  readonly package: string
  readonly options: Record<string, unknown>
  sdk?: SDK
}

export interface LanguageEvent {
  readonly model: RuntimeInfo
  readonly sdk: SDK
  readonly options: Record<string, unknown>
  language?: LanguageModelV3
}

function wrapSSE(res: Response, ms: number, ctl: AbortController) {
  if (typeof ms !== "number" || ms <= 0) return res
  if (!res.body) return res
  if (!res.headers.get("content-type")?.includes("text/event-stream")) return res

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let deadline: number | undefined
  const parser = makeParser((event) => {
    if (event._tag === "Event") deadline = Date.now() + ms
  })
  const body = new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      const expires = deadline ?? Date.now() + ms
      deadline = expires
      const part = await new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
        const remaining = Math.max(0, expires - Date.now())
        const id = setTimeout(() => {
          const err = new Error("SSE read timed out")
          ctl.abort(err)
          void reader.cancel(err)
          reject(err)
        }, remaining)

        reader.read().then(
          (part) => {
            clearTimeout(id)
            resolve(part)
          },
          (err) => {
            clearTimeout(id)
            reject(err)
          },
        )
      })

      if (part.done) {
        ctrl.close()
        return
      }

      parser.feed(decoder.decode(part.value, { stream: true }))
      ctrl.enqueue(part.value)
    },
    async cancel(reason) {
      ctl.abort(reason)
      await reader.cancel(reason)
    },
  })

  return new Response(body, {
    headers: new Headers(res.headers),
    status: res.status,
    statusText: res.statusText,
  })
}

// `outbound` sends requests for providers whose settings name no `fetch` of their own.
function prepareOptions(model: RuntimeInfo, pkg: string, outbound: Fetch) {
  const projected = mapBodyToProviderOptions(model, pkg)
  const settings = model.settings ?? {}
  const options: Record<string, unknown> = {
    name: model.canonical ?? model.providerID,
    ...Provider.nativeSettings(settings),
    headers: model.headers,
    body: projected.body,
  }

  const customFetch = settings.fetch
  const timeouts = Provider.timeouts(settings)
  const tls = Provider.tls(settings)
  const outboundFetch = withTlsFallback(outbound)
  const customBase = isFetch(customFetch) ? withTlsFallback(customFetch as Fetch) : undefined
  options.fetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const startedAt = Date.now()
    const opts = { ...(init ?? {}) }
    // A plain AbortSignal.timeout would keep running into the body stream, so the header limit uses
    // a timer that is cleared once headers arrive. The whole-request limit is meant to span the body.
    const headers = new AbortController()
    const headerTimer =
      timeouts.headerTimeout === false
        ? undefined
        : setTimeout(() => headers.abort(new Error(HEADER_TIMEOUT_MESSAGE)), timeouts.headerTimeout)
    const chunks = new AbortController()
    opts.signal = AbortSignal.any(
      [
        opts.signal,
        headers.signal,
        chunks.signal,
        timeouts.timeout ? AbortSignal.timeout(timeouts.timeout) : undefined,
      ].filter((item): item is AbortSignal => item !== undefined && item !== null),
    )

    if (typeof opts.body === "string" && model.body !== undefined) {
      const decoded = Option.getOrUndefined(decodeJsonRecord(opts.body))
      if (decoded) {
        opts.body = JSON.stringify(Provider.mergeOverlay(decoded, model.body))
      }
    }

    const https = String(input instanceof Request ? input.url : input).startsWith("https:")
    const certified = tls && https ? ClientTls.sender(tls) : undefined
    if (tls && https && !certified) throw new Error("Client certificates aren't supported on this runtime")
    // A followed redirect keeps the TLS options, so it would present the client certificate to another host.
    if (certified) Object.assign(opts, certified.init, { redirect: "error" })
    let routed: { decision: DecidedRoute; transport: RouteTransport } | undefined
    const markRoute = (decision: DecidedRoute, info?: RouteInfo) => {
      routed = { decision, transport: info?.transport ?? "unknown" }
    }
    const send: Fetch = certified
      ? (url, init) =>
          routeCertifiedFetch(
            { fetch: certified.fetch as unknown as typeof fetch },
            url,
            init as RequestInit,
            undefined,
            { onRoute: markRoute },
          ) as Promise<Response>
      : isFetch(customFetch)
        ? (url, init) => {
            assertCustomFetchUsable(customFetch)
            return routeFetch(url, init as RequestInit, {
              baseFetch: (customBase ?? (customFetch as unknown as typeof fetch)) as unknown as typeof fetch,
              baseTransport: "custom",
              directBase: false,
              allowImpersonate: false,
              onRoute: markRoute,
            }) as Promise<Response>
          }
        : (url, init) =>
            routeFetch(url, init as RequestInit, {
              baseFetch: outboundFetch as unknown as typeof fetch,
              baseTransport: "native",
              onRoute: markRoute,
            }) as Promise<Response>
    const sendWithTrim = withToolTrim(send, String(model.providerID))
    const middleware = httpMiddleware.getStore()
    if (isFetch(customFetch)) assertCustomFetchUsable(customFetch)
    // Startup/readiness gate: while WARP/Tor is selected, a request waits for a
    // proven tunnel or fails closed with an actionable error. Direct passes through.
    await waitEgressReady()
    const response = await (
      middleware
        ? throughMiddleware(middleware, sendWithTrim, input, { ...opts, timeout: false })
        : sendWithTrim(input, { ...opts, timeout: false })
    ).finally(() => clearTimeout(headerTimer))
    const route = routed
    if (route && route.decision.route !== "direct") {
      const snapshot = getEgressSnapshot()
      markEgressRequest(route.decision.route, route.decision.host, route.decision.reason as RouteReason, {
        status: response.status,
        durationMs: Date.now() - startedAt,
        providerID: String(model.providerID),
        modelID: String(model.modelID ?? model.id),
      })
      if (snapshot.mode === route.decision.route && snapshot.exitIp) {
        try {
          noteIpUsage(snapshot.exitIp)
        } catch {
          /* usage persistence is best effort */
        }
      }
    }
    if (response.status === 413 || response.status === 429) {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      let body: string | undefined
      try {
        body = await response.clone().text()
      } catch {
        body = undefined
      }
      if (response.status === 413) {
        recordHttp413({
          url,
          headers: response.headers,
          body: body === undefined ? undefined : body.slice(0, 65_536),
          model: `${model.providerID}/${model.modelID ?? model.id}`,
        })
      } else {
        recordHttp429({
          url,
          headers: response.headers,
          body: body === undefined ? undefined : body.slice(0, 65_536),
          model: `${model.providerID}/${model.modelID ?? model.id}`,
          transport: route?.transport ?? "unknown",
        })
      }
    }
    const res = response
    if (timeouts.chunkTimeout === false) return res
    return wrapSSE(res, timeouts.chunkTimeout, chunks)
  }

  return options
}

type Fetch = (input: Parameters<typeof fetch>[0], init?: BunFetchRequestInit) => Promise<Response>

const isFetch = (value: unknown): value is Fetch => typeof value === "function"

// Per-origin TLS fallback state must survive across requests, so wrap each
// underlying fetch once.
const tlsFallbacks = new WeakMap<object, Fetch>()

function withTlsFallback(fetchImpl: Fetch): Fetch {
  if (typeof Bun === "undefined") return fetchImpl
  const key = fetchImpl as unknown as object
  const existing = tlsFallbacks.get(key)
  if (existing) return existing
  const wrapped = tlsFallbackFetch({
    fetch: fetchImpl as unknown as (input: Request | string | URL, init?: RequestInit) => Promise<Response>,
    onFallback: (origin) => diag(`[tls] classical fallback origin=${origin}`),
  }) as unknown as Fetch
  tlsFallbacks.set(key, wrapped)
  return wrapped
}

const TRIM_REFUSAL_BODY =
  /FreeUsageLimit|BudgetLimit|GoUsageLimit|usage limit|limit reached|too many tools|invalid tools?|tool list|rate.?limit|quota/i

function trimCandidate(status: number): boolean {
  return status === 429 || status === 403 || status === 400 || status === 422
}

function trimRefusal(status: number, body: string): boolean {
  if (status === 429 || status === 403) return TRIM_REFUSAL_BODY.test(body)
  if (status === 400 || status === 422) return /tool/i.test(body) && TRIM_REFUSAL_BODY.test(body)
  return false
}

function requestBodyText(body: unknown): string | undefined {
  if (typeof body === "string") return body
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body))
  if (ArrayBuffer.isView(body)) {
    return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength))
  }
  return undefined
}

function withRequestBody(init: BunFetchRequestInit | undefined, body: string): BunFetchRequestInit {
  const next: BunFetchRequestInit = { ...(init ?? {}), body }
  if (init?.headers !== undefined) {
    const headers = new Headers(init.headers as RequestInit["headers"])
    headers.delete("content-length")
    next.headers = headers
  }
  return next
}

async function cloneText(response: Response): Promise<string> {
  try {
    return (await response.clone().text()).slice(0, 16_384)
  } catch {
    return ""
  }
}

// OpenCode Free sometimes refuses a request only because of the tool list.
// Retry once with the core coding tools, remember the trimmed list, and forget
// it if the trimmed request is refused too.
function withToolTrim(send: Fetch, providerID: string): Fetch {
  if (providerID !== "opencode") return send
  return async (input, init) => {
    const raw = requestBodyText(init?.body)
    if (raw === undefined) return send(input, init)
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      return send(input, init)
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return send(input, init)
    const original = parsed
    let trimmed = knownTrim(providerID, original) ? coreOnly(original) : undefined
    let response = await send(input, trimmed ? withRequestBody(init, JSON.stringify(trimmed.chat)) : init)
    if (!trimmed && trimCandidate(response.status)) {
      const text = await cloneText(response)
      if (trimRefusal(response.status, text)) {
        const next = coreOnly(original)
        if (next) {
          await response.body?.cancel().catch(() => undefined)
          learnTrim(providerID, original)
          trimmed = next
          response = await send(input, withRequestBody(init, JSON.stringify(next.chat)))
        }
      }
    }
    if (trimmed && trimCandidate(response.status)) {
      const text = await cloneText(response)
      if (trimRefusal(response.status, text)) forgetTrim(providerID, original)
    }
    // A 413, or a 400 naming a quota/size limit, means the request itself was
    // too large for the free tier. Retry once with a compact body under the
    // 14,000-character budget instead of surfacing the refusal; a bare 400
    // surfaces unchanged. If the provider still counts the compact body as
    // too long, retry once more at half size.
    if (response.status === 413 || response.status === 400) {
      const text = await cloneText(response)
      if (isCompactRetryEligible(response.status, text)) {
        const compact = compactChatBody(original)
        if (compact) {
          await response.body?.cancel().catch(() => undefined)
          diag(`[compact-retry] status=${response.status} retrying with ${compact.length}-character body`)
          response = await send(input, withRequestBody(init, compact))
          if (response.status === 400 && isPromptTooLong(await cloneText(response))) {
            const smaller = compactChatBody(original, Math.floor(COMPACT_RETRY_BUDGET / 2))
            if (smaller && smaller !== compact) {
              await response.body?.cancel().catch(() => undefined)
              diag(`[compact-retry] prompt too long; retrying with half-size ${smaller.length}-character body`)
              response = await send(input, withRequestBody(init, smaller))
            }
          }
        }
      }
    }
    return response
  }
}

// HTTP hook middleware is scoped to one model request, but the SDK's fetch is baked into the
// cached language model, so the active middleware rides along in async context instead.
const httpMiddleware = new AsyncLocalStorage<{ http: HttpMiddleware; context: Context.Context<never> }>()

function throughMiddleware(
  store: { http: HttpMiddleware; context: Context.Context<never> },
  send: Fetch,
  input: Parameters<typeof fetch>[0],
  init: BunFetchRequestInit,
) {
  const toError = (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause)))
  const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init)
  return Effect.runPromiseWith(store.context)(
    Effect.gen(function* () {
      // Hooks see a byte body like on the native route, so they may convert it to a web Request
      // as many times as they like without contending for one stream.
      const body = request.body ? new Uint8Array(yield* Effect.promise(() => request.arrayBuffer())) : undefined
      const response = yield* store.http(
        body
          ? HttpClientRequest.bodyUint8Array(
              HttpClientRequest.fromWeb(request),
              body,
              request.headers.get("content-type") ?? undefined,
            )
          : HttpClientRequest.fromWeb(request),
        (sent) =>
          Effect.gen(function* () {
            const web = yield* HttpClientRequest.toWeb(sent)
            const response = yield* Effect.tryPromise(async () =>
              send(web.url, {
                ...init,
                method: web.method,
                headers: web.headers,
                body: web.body ? await web.arrayBuffer() : undefined,
              }),
            )
            return HttpClientResponse.fromWeb(sent, response)
          }).pipe(Effect.mapError(toError)),
      )
      const stream = [204, 205, 304].includes(response.status)
        ? null
        : yield* Stream.toReadableStreamEffect(response.stream)
      return new Response(stream, { status: response.status, headers: response.headers })
    }),
    { signal: init.signal ?? undefined },
  )
}

const HEADER_TIMEOUT_MESSAGE = "Response headers timed out"

export class InitError extends Schema.TaggedError<InitError>()("AISDK.InitError", {
  providerID: Provider.ID,
  cause: Schema.Defect(),
}) {}

function initError(providerID: Provider.ID) {
  return Effect.catchCause((cause) => Effect.fail(new InitError({ providerID, cause: Cause.squash(cause) })))
}

export interface Interface {
  readonly hook: {
    readonly sdk: (
      callback: (event: SDKEvent) => Effect.Effect<void> | void,
    ) => Effect.Effect<State.Registration, never, Scope.Scope>
    readonly language: (
      callback: (event: LanguageEvent) => Effect.Effect<void> | void,
    ) => Effect.Effect<State.Registration, never, Scope.Scope>
  }
  readonly runSDK: (event: SDKEvent) => Effect.Effect<SDKEvent>
  readonly runLanguage: (event: LanguageEvent) => Effect.Effect<LanguageEvent>
  readonly language: (model: RuntimeInfo) => Effect.Effect<LanguageModelV3, InitError>
  readonly model: (model: RuntimeInfo) => Effect.Effect<LanguageModel, InitError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/AISDK") {}

export const locationLayer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const outbound = yield* FetchHttpClient.Fetch
    let sdkHooks: ((event: SDKEvent) => Effect.Effect<void> | void)[] = []
    let languageHooks: ((event: LanguageEvent) => Effect.Effect<void> | void)[] = []
    const languages = new Map<string, LanguageModelV3>()
    const sdks = new Map<string, SDK>()
    const functionIDs = new WeakMap<object, number>()
    let nextFunctionID = 0
    const cacheKey = (input: unknown) =>
      JSON.stringify(input, (_key, value: unknown) => {
        if (typeof value !== "function") return value
        const existing = functionIDs.get(value)
        if (existing !== undefined) return `function:${existing}`
        const id = nextFunctionID++
        functionIDs.set(value, id)
        return `function:${id}`
      }) ?? ""

    const register = <Event>(
      hooks: () => ((event: Event) => Effect.Effect<void> | void)[],
      update: (hooks: ((event: Event) => Effect.Effect<void> | void)[]) => void,
    ) =>
      Effect.fn("AISDK.hook")(function* (callback: (event: Event) => Effect.Effect<void> | void) {
        const scope = yield* Scope.Scope
        let active = true
        update([...hooks(), callback])
        const dispose = Effect.sync(() => {
          if (!active) return
          active = false
          update(hooks().filter((item) => item !== callback))
        })
        yield* Scope.addFinalizer(scope, dispose)
        return { dispose }
      })

    const run = Effect.fnUntraced(function* <Event>(
      hooks: readonly ((event: Event) => Effect.Effect<void> | void)[],
      event: Event,
    ) {
      for (const hook of hooks) {
        const result = hook(event)
        if (Effect.isEffect(result)) yield* result
      }
      return event
    })

    const service = Service.of({
      hook: {
        sdk: register(
          () => sdkHooks,
          (next) => (sdkHooks = next),
        ),
        language: register(
          () => languageHooks,
          (next) => (languageHooks = next),
        ),
      },
      runSDK: (event) => run(sdkHooks, event),
      runLanguage: (event) => run(languageHooks, event),
      language: Effect.fn("AISDK.language")(function* (model) {
        const key = cacheKey({
          providerID: model.providerID,
          canonical: model.canonical,
          id: model.id,
          modelID: model.modelID,
          package: model.package,
          settings: model.settings,
          headers: model.headers,
          body: model.body,
          limit: model.limit,
        })
        const existing = languages.get(key)
        if (existing) return existing
        if (!Provider.isAISDK(model.package))
          return yield* new InitError({
            providerID: model.providerID,
            cause: new Error(`Unsupported package ${model.package}`),
          })

        const packageName = Provider.packageName(model.package)
        const options = prepareOptions(model, packageName, outbound)
        const sdkKey = cacheKey({
          providerID: model.providerID,
          canonical: model.canonical,
          package: packageName,
          settings: model.settings,
          headers: model.headers,
          body: model.body,
        })
        const sdk =
          sdks.get(sdkKey) ??
          (yield* service.runSDK({ model, package: packageName, options }).pipe(initError(model.providerID))).sdk
        if (!sdk)
          return yield* new InitError({
            providerID: model.providerID,
            cause: new Error("No AISDK provider plugin returned an SDK"),
          })
        sdks.set(sdkKey, sdk)
        const result = yield* service.runLanguage({ model, sdk, options }).pipe(initError(model.providerID))
        const language = yield* Effect.sync(() => result.language ?? sdk.languageModel(model.modelID ?? model.id)).pipe(
          initError(model.providerID),
        )
        languages.set(key, language)
        return language
      }),
      model: Effect.fn("AISDK.model")(function* (model) {
        return modelFromLanguage(model, yield* service.language(model))
      }),
    })
    return service
  }),
)

function modelFromLanguage(info: RuntimeInfo, language: LanguageModelV3) {
  const packageName = Provider.packageName(info.package!)
  const projected = mapBodyToProviderOptions(info, packageName)
  const providerID = info.canonical ?? info.providerID
  const optionKey = providerOptionKey(packageName, providerID)
  const route: AnyRoute = {
    compact: undefined,
    id: `ai-sdk:${packageName}`,
    provider: ProviderID.make(providerID),
    providerMetadataKey: optionKey,
    protocol: "ai-sdk",
    // AI SDK providers convert tool schemas themselves, so model-family sanitizers stay off here.
    sanitizer: "none",
    endpoint: Endpoint.path("/", { baseURL: "https://ai-sdk.local" }),
    auth: Auth.none,
    transport: {
      id: "ai-sdk",
      prepare: (input) => Effect.succeed(input.body),
      execute: () => Effect.succeed({ frames: Stream.empty }),
    },
    options: {
      headers: info.headers,
      http: projected.body === undefined ? undefined : { body: { ...projected.body } },
      providerOptions: projected.settings,
    },
    body: {
      schema: Schema.Unknown,
      from: (request) =>
        Effect.try({
          try: () => callOptions(request, packageName, info.modelID ?? info.id, optionKey),
          catch: (cause) =>
            cause instanceof AIError ? cause : ProviderShared.invalidRequest("Invalid AI SDK request", cause),
        }),
    },
    with: () => route,
    model: (input) =>
      LanguageModel.make({ ...input, provider: "provider" in input ? input.provider : providerID, route }),
    prepareTransport: (body) => Effect.succeed(body),
    streamPrepared: (prepared, _request, _runtime, options) =>
      streamLanguage(language, prepared as LanguageModelV3CallOptions, options?.http),
  }
  return LanguageModel.make({
    id: info.modelID ?? info.id,
    provider: providerID,
    route,
    compatibility: info.compatibility,
  })
}

function gatewayProviderOptions(modelID: ID, settings: Readonly<Record<string, JSONValue>>) {
  const gateway = isRecord(settings.gateway) ? { ...settings.gateway } : undefined
  const model = Object.fromEntries(Object.entries(settings).filter(([key]) => key !== "gateway"))
  if (Object.keys(model).length === 0) return gateway === undefined ? undefined : { gateway }

  const separator = modelID.indexOf("/")
  const prefix = separator > 0 ? modelID.slice(0, separator) : undefined
  if (prefix)
    return { ...(gateway === undefined ? {} : { gateway }), [prefix === "amazon" ? "bedrock" : prefix]: model }
  if (gateway !== undefined) return { gateway: { ...gateway, ...model } }
  return { gateway: model }
}

function providerOptionKey(packageName: string | undefined, providerID: Provider.ID) {
  if (packageName === "@ai-sdk/google") return "google"
  if (packageName === "@ai-sdk/google-vertex") return "vertex"
  if (packageName === "@ai-sdk/google-vertex/anthropic") return "anthropic"
  if (packageName === "@ai-sdk/amazon-bedrock") return "bedrock"
  if (packageName === "@ai-sdk/amazon-bedrock/mantle") return "openai"
  if (packageName === "@ai-sdk/azure") return "azure"
  if (packageName === "@jerome-benoit/sap-ai-provider-v2") return "sap-ai"
  if (packageName === "@ai-sdk/openai-compatible") return providerID.split(".")[0]
  if (packageName === "@openrouter/ai-sdk-provider") return "openrouter"
  if (packageName === "ai-gateway-provider") return "openaiCompatible"
  if (packageName?.startsWith("@ai-sdk/")) return packageName.slice("@ai-sdk/".length)
  return providerID
}

function requestSettings(settings: Provider.Settings | undefined) {
  if (settings === undefined) return undefined
  // These configure the SDK provider when it is created, not each request.
  const result = Struct.omit(Provider.nativeSettings(settings), [
    "accessToken",
    "apiKey",
    "authToken",
    "baseURL",
    "fetch",
  ])
  return Object.keys(result).length === 0 ? undefined : result
}

function mapBodyToProviderOptions(model: RuntimeInfo, packageName: string) {
  const settings = requestSettings(model.settings)
  const pro = Schema.is(Schema.Struct({ mode: Schema.Literal("pro") }))(model.body?.reasoning)
  const forceReasoning =
    ["@ai-sdk/openai", "@ai-sdk/azure", "@ai-sdk/amazon-bedrock/mantle"].includes(packageName) &&
    (pro || settings?.reasoningEffort !== undefined || settings?.reasoningSummary !== undefined)
  const normalized = forceReasoning ? Provider.mergeOverlay(settings, { forceReasoning: true }) : settings
  if (!pro) return { settings: normalized, body: model.body }
  const body = { ...model.body }
  delete body.reasoning
  return {
    settings: Provider.mergeOverlay(normalized, { reasoningMode: "pro" }),
    body: Object.keys(body).length === 0 ? undefined : body,
  }
}

function callOptions(
  request: LLMRequest,
  packageName: string | undefined,
  modelID: ID,
  optionKey: string,
): LanguageModelV3CallOptions {
  const flattened = ProviderShared.flattenToolRequest(request)
  return {
    prompt: prompt(flattened.request),
    maxOutputTokens: request.maxTokens,
    temperature: request.temperature,
    stopSequences: request.stop === undefined ? undefined : [...request.stop],
    topP: request.topP,
    topK: request.topK,
    presencePenalty: request.presencePenalty,
    frequencyPenalty: request.frequencyPenalty,
    seed: request.seed,
    tools: flattened.tools.map(tool),
    toolChoice: toolChoice(request.toolChoice),
    headers: request.headers,
    providerOptions: requestProviderOptions(request.providerOptions, packageName, modelID, optionKey),
  }
}

function prompt(request: LLMRequest): LanguageModelV3Prompt {
  const system = request.system
    .map((part) => part.text)
    .filter(Boolean)
    .join("\n\n")
  const pending: UserContent = []
  const messages = request.messages.flatMap((input, index) => {
    if (input.role !== "tool") return message(input)
    const lowered = toolMessage(input)
    pending.push(...lowered.media)
    if (request.messages[index + 1]?.role === "tool" || pending.length === 0) return lowered.messages
    const media = [...pending]
    pending.length = 0
    return [
      ...lowered.messages,
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: "Attached media from tool result:" }, ...media],
      },
    ]
  })
  if (!system.length) return messages
  return [{ role: "system", content: system }, ...messages]
}

function message(input: Exclude<LLMRequest["messages"][number], ToolMessage>): LanguageModelV3Message[] {
  switch (input.role) {
    case "system":
      // The initial privileged prompt lives in `request.system` and is prepended above. A system message here is a
      // chronological instruction update, but opaque AI SDK providers do not uniformly allow the system role after
      // conversation history, so preserve its position using the safe wrapped-user fallback.
      return [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: ProviderShared.wrapSystemUpdate(input.content.filter((part) => part.type === "text")),
            },
          ],
        },
      ]
    case "user":
      return [{ role: "user", content: input.content.flatMap(userPart) }]
    case "assistant":
      return [{ role: "assistant", content: input.content.flatMap(assistantPart) }]
  }
}

function toolMessage(input: ToolMessage) {
  const media: UserContent = []
  const content = input.content.flatMap((part) => {
    if (part.type !== "tool-result" || part.result.type !== "content") return toolResultPart(part)
    const value = part.result.value.filter((item) => {
      if (item.type !== "file") return true
      if (!item.mime.startsWith("image/") && item.mime !== "application/pdf") return true
      media.push({
        type: "file",
        mediaType: item.mime,
        data: fileData(ProviderShared.toolFileMedia(item).media),
        filename: item.name,
      })
      return false
    })
    return toolResultPart({
      ...part,
      result:
        value.length === 0
          ? { type: "text", value: "Media attached in the following user message." }
          : { ...part.result, value },
    })
  })
  return {
    messages: content.length ? ([{ role: "tool", content }] satisfies LanguageModelV3Message[]) : [],
    media,
  }
}

function userPart(part: ContentPart): UserContent {
  if (part.type === "text") return [{ type: "text", text: part.text }]
  if (part.type === "media")
    return [{ type: "file", mediaType: part.media.mediaType, data: fileData(part.media), filename: part.filename }]
  return []
}

function assistantPart(part: ContentPart): AssistantContent {
  switch (part.type) {
    case "compaction":
      throw ProviderShared.unsupportedOperation({
        operation: "compaction-replay",
        provider: part.provider,
        message: "AI SDK routes cannot replay native provider compaction state",
      })
    case "text":
      return [{ type: "text", text: part.text, providerOptions: metadataProviderOptions(part.providerMetadata) }]
    case "media":
      return [{ type: "file", mediaType: part.media.mediaType, data: fileData(part.media), filename: part.filename }]
    case "reasoning":
      return [{ type: "reasoning", text: part.text, providerOptions: metadataProviderOptions(part.providerMetadata) }]
    case "tool-call":
      return [
        {
          type: "tool-call",
          toolCallId: part.id,
          toolName: part.name,
          input: part.input,
          providerExecuted: part.providerExecuted,
          providerOptions: metadataProviderOptions(part.providerMetadata),
        },
      ]
    case "tool-result":
      return toolResultPart(part)
    case "effort":
      throw ProviderShared.unsupportedContent("AI SDK", "assistant", [
        "text",
        "media",
        "reasoning",
        "tool-call",
        "tool-result",
      ])
  }
}

function fileData(media: Media.Asset) {
  const source = media.source
  if (source.type === "bytes" || source.type === "base64") return source.data
  if (source.type === "url") return new URL(source.url)
  throw ProviderShared.unsupportedOperation({
    operation: "media-ref",
    provider: source.provider,
    message: "AI SDK routes cannot forward provider media references",
  })
}

function toolResultPart(part: ContentPart): ToolResultContent[] {
  if (part.type !== "tool-result") return []
  return [
    {
      type: "tool-result",
      toolCallId: part.id,
      toolName: part.name,
      output: toolOutput(part.result),
      providerOptions: metadataProviderOptions(part.providerMetadata),
    },
  ]
}

function toolOutput(result: ToolResultValue) {
  switch (result.type) {
    case "text":
    case "error":
      return { type: "text" as const, value: stringify(result.value) }
    case "content":
      return {
        type: "content" as const,
        value: result.value.map((item) => {
          if (item.type === "text") return { type: "text" as const, text: item.text }
          const data = /^data:[^;,]+(?:;[^,]*)*;base64,(.*)$/s.exec(item.uri)?.[1]
          const image = item.mime.toLowerCase().startsWith("image/")
          if (data !== undefined)
            return image
              ? { type: "image-data" as const, data, mediaType: item.mime }
              : { type: "file-data" as const, data, mediaType: item.mime, filename: item.name }
          return image ? { type: "image-url" as const, url: item.uri } : { type: "file-url" as const, url: item.uri }
        }),
      }
    case "json":
      return { type: "json" as const, value: jsonValue(result.value) }
  }
}

function tool(input: ToolDefinition): LanguageModelV3FunctionTool {
  return {
    type: "function",
    name: input.name,
    description: input.description,
    inputSchema: input.inputSchema as JSONSchema7,
  }
}

function toolChoice(input: LLMRequest["toolChoice"]): LanguageModelV3ToolChoice | undefined {
  if (!input) return undefined
  if (input.type === "tool") return input.name === undefined ? undefined : { type: "tool", toolName: input.name }
  return { type: input.type }
}

function requestProviderOptions(
  input: LLMRequest["providerOptions"],
  packageName: string | undefined,
  modelID: ID,
  optionKey: string,
): SharedV3ProviderOptions | undefined {
  if (!input) return undefined
  const options = jsonObject(input)
  if (packageName === "@ai-sdk/gateway") return gatewayProviderOptions(modelID, options)
  if (packageName === "@ai-sdk/azure") return { openai: options, azure: options }
  return { [optionKey]: options }
}

function metadataProviderOptions(input: ProviderMetadata | undefined): SharedV3ProviderOptions | undefined {
  if (!input) return undefined
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, jsonObject(value)]))
}

function streamLanguage(language: LanguageModelV3, options: LanguageModelV3CallOptions, http?: HttpMiddleware) {
  const state: StreamState = { step: 0, toolNames: {}, open: {} }
  return Stream.concat(
    Stream.make(LLMEvent.stepStart({ index: state.step })),
    Stream.unwrap(
      Effect.gen(function* () {
        const context = yield* Effect.context<never>()
        return yield* Effect.tryPromise({
          try: () =>
            http ? httpMiddleware.run({ http, context }, () => language.doStream(options)) : language.doStream(options),
          catch: (error) => llmError(error, "request"),
        })
      }).pipe(
        Effect.map((result) =>
          Stream.fromReadableStream({
            evaluate: () => result.stream,
            onError: (error) => llmError(error, "read"),
          }).pipe(
            Stream.mapEffect((event) => streamPartEvents(state, event)),
            Stream.flatMap((events) => Stream.fromIterable(events)),
          ),
        ),
      ),
    ),
  )
}

type Fragment = "text" | "reasoning"

type StreamState = {
  step: number
  toolNames: Record<string, string>
  open: Partial<Record<Fragment, string>>
}

function streamPartEvents(
  state: StreamState,
  event: LanguageModelV3StreamPart,
): Effect.Effect<ReadonlyArray<LLMEvent>, AIError> {
  switch (event.type) {
    case "stream-start":
    case "response-metadata":
    case "raw":
    case "file":
    case "source":
    case "tool-approval-request":
      return Effect.succeed([])
    case "text-start":
      return Effect.succeed(openFragment(state, "text", event.id, providerMetadata(event.providerMetadata)))
    case "text-delta":
      return Effect.succeed([
        ...openFragment(state, "text", event.id),
        LLMEvent.textDelta({
          id: event.id,
          text: event.delta,
          providerMetadata: providerMetadata(event.providerMetadata),
        }),
      ])
    case "text-end":
      return Effect.succeed(closeFragment(state, "text", event.id, providerMetadata(event.providerMetadata)))
    case "reasoning-start":
      return Effect.succeed(openFragment(state, "reasoning", event.id, providerMetadata(event.providerMetadata)))
    case "reasoning-delta":
      return Effect.succeed([
        ...openFragment(state, "reasoning", event.id),
        LLMEvent.reasoningDelta({
          id: event.id,
          text: event.delta,
          providerMetadata: providerMetadata(event.providerMetadata),
        }),
      ])
    case "reasoning-end":
      return Effect.succeed(closeFragment(state, "reasoning", event.id, providerMetadata(event.providerMetadata)))
    case "tool-input-start":
      state.toolNames[event.id] = event.toolName
      return Effect.succeed([
        LLMEvent.toolInputStart({
          id: event.id,
          name: event.toolName,
          providerExecuted: event.providerExecuted,
          providerMetadata: providerMetadata(event.providerMetadata),
        }),
      ])
    case "tool-input-delta":
      return Effect.succeed([
        LLMEvent.toolInputDelta({ id: event.id, name: state.toolNames[event.id] ?? "unknown", text: event.delta }),
      ])
    case "tool-input-end":
      return Effect.succeed([
        LLMEvent.toolInputEnd({
          id: event.id,
          name: state.toolNames[event.id] ?? "unknown",
          providerMetadata: providerMetadata(event.providerMetadata),
        }),
      ])
    case "tool-call":
      state.toolNames[event.toolCallId] = event.toolName
      return ProviderShared.parseToolInput("aisdk", event.toolName, event.input).pipe(
        Effect.map((input) => [
          LLMEvent.toolCall({
            id: event.toolCallId,
            name: event.toolName,
            input,
            providerExecuted: event.providerExecuted,
            providerMetadata: providerMetadata(event.providerMetadata),
          }),
        ]),
        Effect.catch((error) =>
          event.providerExecuted
            ? Effect.fail(error)
            : Effect.succeed([
                LLMEvent.toolInputError({
                  id: event.toolCallId,
                  name: event.toolName,
                  raw: event.input,
                }),
              ]),
        ),
      )
    case "tool-result":
      delete state.toolNames[event.toolCallId]
      return Effect.succeed([
        LLMEvent.toolResult({
          id: event.toolCallId,
          name: event.toolName,
          result: ToolResultValue.make(event.result, event.isError ? "error" : "json"),
          providerExecuted: true,
          providerMetadata: providerMetadata(event.providerMetadata),
        }),
      ])
    case "finish": {
      const finish = {
        reason: { normalized: finishReason(event.finishReason), raw: event.finishReason.raw },
        usage: usage(event.usage),
        providerMetadata: providerMetadata(event.providerMetadata),
      }
      return Effect.succeed([LLMEvent.stepFinish({ index: state.step++, ...finish }), LLMEvent.finish(finish)])
    }
    case "error":
      return Effect.fail(llmError(event.error, "read"))
  }
}

// Session persists one open text and one open reasoning fragment at a time, while AI SDK providers may overlap,
// repeat, or omit fragment boundaries. Like the native protocol lifecycles, a start or delta for another fragment
// closes the open one, repeated starts are ignored, and ends for fragments that are not open are dropped.
function openFragment(state: StreamState, kind: Fragment, id: string, providerMetadata?: ProviderMetadata) {
  const open = state.open[kind]
  if (open === id) return []
  state.open[kind] = id
  const start =
    kind === "text" ? LLMEvent.textStart({ id, providerMetadata }) : LLMEvent.reasoningStart({ id, providerMetadata })
  if (open === undefined) return [start]
  return [fragmentEnd(kind, open), start]
}

function closeFragment(state: StreamState, kind: Fragment, id: string, providerMetadata?: ProviderMetadata) {
  if (state.open[kind] !== id) return []
  state.open[kind] = undefined
  return [fragmentEnd(kind, id, providerMetadata)]
}

function fragmentEnd(kind: Fragment, id: string, providerMetadata?: ProviderMetadata) {
  return kind === "text" ? LLMEvent.textEnd({ id, providerMetadata }) : LLMEvent.reasoningEnd({ id, providerMetadata })
}

function usage(input: Extract<LanguageModelV3StreamPart, { type: "finish" }>["usage"]): UsageInput | undefined {
  const output = {
    inputTokens: input.inputTokens.total,
    nonCachedInputTokens: input.inputTokens.noCache,
    cacheReadInputTokens: input.inputTokens.cacheRead,
    cacheWriteInputTokens: input.inputTokens.cacheWrite,
    outputTokens: input.outputTokens.total,
    reasoningTokens: input.outputTokens.reasoning,
    totalTokens:
      input.inputTokens.total === undefined || input.outputTokens.total === undefined
        ? undefined
        : input.inputTokens.total + input.outputTokens.total,
  }
  return Object.values(output).some((value) => value !== undefined) ? output : undefined
}

function finishReason(value: LanguageModelV3FinishReason): FinishReason {
  return value.unified === "other" ? "unknown" : value.unified
}

function providerMetadata(value: unknown) {
  return Schema.is(ProviderMetadata)(value) ? value : undefined
}

function jsonObject(input: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, jsonValue(value)]))
}

function jsonValue(input: unknown): JSONValue {
  try {
    const encoded = JSON.stringify(input)
    return encoded === undefined ? null : (JSON.parse(encoded) as JSONValue)
  } catch {
    return stringify(input)
  }
}

function egressNotReady(error: unknown, depth = 0): EgressNotReadyError | undefined {
  if (depth > 6 || error === null || typeof error !== "object") return undefined
  if (error instanceof EgressNotReadyError) return error
  if ((error as { name?: unknown }).name === "EgressNotReadyError") return error as EgressNotReadyError
  return egressNotReady((error as { cause?: unknown }).cause, depth + 1)
}

function llmError(error: unknown, operation: "request" | "read") {
  if (error instanceof AIError) return error
  const egress = egressNotReady(error)
  if (egress) {
    return new AIError({
      reason: new TransportError({
        message: egress.message,
        cause: error,
        transport: "http",
        operation,
        phase: "prepare",
        delivery: "rejected",
        recovery: "fail",
      }),
    })
  }
  if (APICallError.isInstance(error)) return apiCallError(error)
  const network = networkFailure(error)
  if (network)
    return new AIError({
      reason: new TransportError({
        message: network.message.trim() === "" ? unknownErrorMessage(error) : network.message,
        cause: error,
        transport: "http",
        operation,
        code: network.code,
      }),
    })
  return RequestExecutor.httpFailure({
    message: unknownErrorMessage(error),
    data: errorValue(error) ?? error,
    responseBody: errorBody(error),
    cause: error,
  })
}

// AI SDK stream errors can arrive as plain objects. A gateway's type validation error keeps the provider's error
// response in `value`, which carries the message and codes.
const errorValue = (error: unknown) => (isRecord(error) ? error.value : undefined)

// Runtime-generated network failure shapes. The codes mirror the AI SDK's own
// Bun network error list in handleFetchError, plus the unreachable-host codes that list leaves out and
// ModelRetry gives a longer budget; the messages are undici's fetch
// TypeError and stream termination strings plus our header and chunk timeout errors.
// Unrecognized shapes still retry via the UnknownProvider default; this match
// only adds transport semantics (continuation eligibility, display).
const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ConnectionRefused",
  "ConnectionClosed",
  "FailedToOpenSocket",
])
const NETWORK_ERROR_MESSAGES = new Set([
  "fetch failed",
  "failed to fetch",
  "terminated",
  "other side closed",
  "sse read timed out",
  HEADER_TIMEOUT_MESSAGE.toLowerCase(),
])

const NativeErrorShape = Schema.Struct({
  message: Schema.String,
  code: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Unknown),
})
const decodeNativeErrorShape = Schema.decodeUnknownOption(NativeErrorShape)

function networkFailure(error: unknown, depth = 0): { message: string; code?: string } | undefined {
  if (depth > 4) return undefined
  const shape = Option.getOrUndefined(decodeNativeErrorShape(error))
  if (!shape) return undefined
  // Prefer the deepest match: wrappers like undici's "fetch failed" TypeError
  // carry the specific network code on their cause.
  const cause = networkFailure(shape.cause, depth + 1)
  if (cause) return cause
  if (shape.code !== undefined && (NETWORK_ERROR_CODES.has(shape.code) || shape.code.startsWith("UND_ERR")))
    return { message: shape.message, code: shape.code }
  if (NETWORK_ERROR_MESSAGES.has(shape.message.trim().toLowerCase()))
    return { message: shape.message, code: shape.code }
  return undefined
}

function apiCallError(error: APICallError) {
  const failure = RequestExecutor.httpFailure({
    message: providerErrorMessage(error),
    url: error.url,
    status: error.statusCode,
    data: error.data,
    responseHeaders: error.responseHeaders,
    responseBody: error.responseBody ?? errorBody(error.data),
    cause: error,
  })
  if (error.statusCode !== undefined || !error.isRetryable) return failure
  // "Cannot connect to API" wraps the runtime's error; keep its code so retry and display can tell why.
  const code = networkFailure(error.cause)?.code
  return new AIError({
    reason: new TransportError({
      message: failure.message,
      body: failure.reason.body,
      http: failure.reason.http,
      cause: failure.reason.cause,
      transport: "http",
      operation: "request",
      url: error.url,
      ...(code === undefined ? {} : { code }),
    }),
  })
}

function errorBody(value: unknown) {
  if (typeof value === "string") return value
  if (value instanceof Error || !Schema.is(Schema.Json)(value)) return undefined
  return ProviderShared.encodeJson(value)
}

const ProviderErrorDetail = Schema.Struct({
  message: Schema.optionalKey(Schema.String),
  code: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
})
const ProviderErrorBody = Schema.Struct({
  ...ProviderErrorDetail.fields,
  error: Schema.optionalKey(ProviderErrorDetail),
})
const decodeProviderError = Schema.decodeUnknownOption(
  Schema.Union([ProviderErrorBody, Schema.fromJsonString(ProviderErrorBody)]),
)

function unknownErrorMessage(error: unknown) {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : ([error, errorValue(error)]
            .map((value) => Option.getOrUndefined(decodeProviderError(value)))
            .flatMap((decoded) => [decoded?.error?.message, decoded?.message])
            .find((value) => value?.trim()) ?? "")
  return message.trim() === "" ? "Provider request failed" : message
}

function providerErrorMessage(error: APICallError) {
  const data = Option.getOrUndefined(decodeProviderError(error.data))
  const body = Option.getOrUndefined(decodeProviderError(error.responseBody))
  const details = [data?.error, data, body?.error, body]
  const message = details.map((detail) => detail?.message).find((value) => value?.trim())
  const value = details.map((detail) => detail?.code).find((value) => value !== undefined)
  const code = value === undefined ? undefined : String(value)
  const prefix =
    error.statusCode === undefined ? "Provider request failed" : `Provider request failed with HTTP ${error.statusCode}`
  return error.message.trim() !== "" ? error.message : (message ?? (code === undefined ? prefix : `${prefix}: ${code}`))
}

export const node = makeLocationNode({ service: Service, layer: locationLayer, deps: [httpFetch] })
