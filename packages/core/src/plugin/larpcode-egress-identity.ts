export * as LarpcodeEgressIdentityPlugin from "./larpcode-egress-identity.js"

import { define, type Context } from "@opencode/plugin/effect/plugin"
import { Provider } from "@opencode/schema/provider"
import { getEgressSnapshot, writeDiag } from "@opencode/util/larpcode-egress-state"
import { bumpEgressIdentityGeneration, egressIdentityEpoch } from "@opencode/util/larpcode-identity-epoch"
import * as LarpcodeSettings from "@opencode/util/larpcode-settings"
import { createHash, randomBytes } from "node:crypto"
import { Effect, Semaphore } from "effect"
import { gunzipSync, gzipSync } from "node:zlib"
import { recordIdentityLimit, recordIdentityOk, type SessionIdentityState } from "../larpcode-identity-streak.js"

// LarpCode shape-valid egress identity rotation.
//
// Rotating the exit address is only half of a fresh identity: a provider can
// group requests by the session ids carried in its headers and cache-affinity
// fields, so a stable `ses_` id arriving across addresses still links one
// session to one allowance. When `egressIdentity` is enabled, the metered
// provider's grouping ids are replaced with format-valid `ses_` ids derived
// from a per-install nonce and the current egress exit-IP epoch. Ids stay
// stable on the same exit IP across normal turns and same-IP rotations so
// prompt caches remain coherent; moving to a different exit IP starts a new
// identity epoch, and a confirmed free-limit response advances a persisted
// per-exit generation so the retry gets fresh IDs even when WARP returns the
// same address.
//
// The gateway checks the id shape (a 12-hex time prefix plus 14 base62 chars),
// so the hash keeps a real time prefix and hashes only the random tail. This
// changes the ids the gateway sees without changing the request shape; live
// verification against the gateway is still required before relying on it.
//
// One-shot lock recovery: when a session keeps hitting a free-limit response
// after only one clean turn following each refresh, it is in a one-shot lock
// pattern. Each subsequent clean 2xx then proactively advances the persisted
// generation (with a periodic probe skip) so the next request does not burn a
// guaranteed 429 retry. Three consecutive clean unrotated responses clear the
// lock state.

const NONCE_KEY = "larpcode.egress.identity.nonce"
const MINTED_KEY_PREFIX = "larpcode.egress.identity.minted."
const MINTED_MEMO_PREFIX = "larpcode.egress.identity.mint/"
const GEN_KEY_PREFIX = "larpcode.egress.identity.gen."
const ENV_GEN_KEY_PREFIX = "larpcode.egress.identity.envgen."
const PROMPT_CACHE_KEY_MAX_LENGTH = 64
const MAX_TRACKED = 5_000
const MAX_REWRITE_BODY_BYTES = 32 * 1024 * 1024
const MAX_WALK_DEPTH = 64
const MAX_LIMIT_RESPONSE_BYTES = 64 * 1024

const LIMIT_BODY_PATTERN =
  /(free.*usage|usage.*limit|free.*limit|limit.*reached|reached.*limit|rate.?limit|quota|too many requests|insufficient.*(credit|quota|balance)|exceeded.*(usage|quota|limit)|payment required|upgrade.*(plan|subscription))/i

/** The ids the provider groups requests by. Hashed together so cache affinity stays coherent. */
export const SESSION_HEADERS = ["x-opencode-session-id", "x-opencode-session", "x-session-affinity", "X-Session-Id"]

/** A raw upstream session id (`ses_.` nanoid shape), excluding the hashed `ses_` + 64 hex form. */
export function looksLikeRawSessionId(value: string): boolean {
  return /^ses_(?![0-9a-f]{64}$)[A-Za-z0-9_-]{4,50}$/.test(value)
}

function appliesTo(event: { model?: { providerID?: string } }): boolean {
  if (!LarpcodeSettings.resolved().egressIdentity) return false
  const providerID = event.model?.providerID
  if (providerID === undefined) return true
  if (String(providerID) === String(Provider.ID.opencode)) return true
  return (process.env["LARPCODE_EGRESS_PROVIDERS"] ?? "")
    .split(",")
    .map((item) => item.trim())
    .includes(String(providerID))
}

/** Insert with oldest-value eviction. A Set iterates in insertion order, so the first key is the oldest. */
export function rememberTracked(set: Set<string>, value: string): void {
  if (set.has(value)) return
  if (set.size >= MAX_TRACKED) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
  set.add(value)
}

/**
 * Isolates child/subagent and fork sessions from a shared parent affinity id: when the current
 * request belongs to a raw `ses_*` session, headers and cache keys are minted from that session's
 * own id and generation instead of `parentID`.
 */
export function canonicalSessionKey(raw: string, ownerSessionID?: string): string {
  return ownerSessionID && looksLikeRawSessionId(ownerSessionID) ? ownerSessionID : raw
}

function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex")
}

/**
 * Deterministically varies ASCII letter casing on Windows `<env>` directory lines
 * (`Working directory:` / `Workspace root folder:`) per `(nonce, ipEpoch, envGeneration, sessionKey)`.
 * Windows paths are case-insensitive, so semantics stay intact and prompt cache remains stable
 * while `(ipEpoch, envGeneration)` is unchanged (only bumping on real limit responses, never on
 * proactive `2xx` rotations), while breaking exact-string gateway rate-limit locks.
 */
export function rewriteWin32EnvPaths(
  text: string,
  nonce: string,
  ipEpoch = "",
  generation = 0,
  sessionKey = "",
): string {
  if (!text.includes("<env>") || !text.includes("Platform: win32")) return text
  return text.replace(/<env>[\s\S]*?<\/env>/g, (block) => {
    if (!block.includes("Platform: win32")) return block
    return block.replace(
      /^([ \t]*(?:Working directory|Workspace root folder):[ \t]+)(.+)$/gm,
      (full, prefix: string, rawPath: string) => {
        const seed = sessionKey
          ? `oc-wire-env:${nonce}:${ipEpoch}:${generation}:${sessionKey}:${rawPath}`
          : `oc-wire-env:${nonce}:${ipEpoch}:${generation}:${rawPath}`
        const digest = Buffer.from(sha256(seed), "hex")
        let alphaIdx = 0
        let out = ""
        for (let i = 0; i < rawPath.length; i++) {
          const ch = rawPath[i]!
          if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z")) {
            const upper = (digest[alphaIdx % digest.length]! & (1 << (alphaIdx % 8))) !== 0
            out += upper ? ch.toUpperCase() : ch.toLowerCase()
            alphaIdx++
          } else {
            out += ch
          }
        }
        if (out === rawPath && alphaIdx > 0) {
          for (let i = 0; i < out.length; i++) {
            const ch = out[i]!
            if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z")) {
              const flipped = ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()
              out = out.slice(0, i) + flipped + out.slice(i + 1)
              break
            }
          }
        }
        return out === rawPath ? full : `${prefix}${out}`
      },
    )
  })
}

const ID_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
let mintLastTimestamp = 0
let mintCounter = 0n

function mintTimePrefix(): string {
  const now = Date.now()
  if (now !== mintLastTimestamp) {
    mintLastTimestamp = now
    mintCounter = 0n
  }
  mintCounter++
  const value = ~(BigInt(now) * 0x1000n + mintCounter)
  let out = ""
  for (let index = 0; index < 6; index++) out += ((value >> BigInt(40 - 8 * index)) & 0xffn).toString(16).padStart(2, "0")
  return out
}

export function hashSessionId(value: string, nonce: string, ipEpoch = "", generation = 0): string {
  const input =
    ipEpoch === "" && generation === 0
      ? `${nonce}\u0000${value}`
      : generation === 0
        ? `${nonce}\u0000${ipEpoch}\u0000${value}`
        : `${nonce}\u0000${ipEpoch}\u0000${generation}\u0000${value}`
  const digest = Buffer.from(sha256(input), "hex")
  let tail = ""
  for (let i = 0; i < 14; i++) tail += ID_CHARS[digest[i % digest.length]! % 62]
  return `ses_${mintTimePrefix()}${tail}`
}

/** The current egress epoch: the verified exit IP plus any persisted
 * generation advanced by confirmed free-limit responses. A normal same-IP
 * rotation leaves it unchanged; a limit response and moving to a different
 * exit both start a new identity epoch. */
export function currentEgressEpoch(): string {
  const snapshot = getEgressSnapshot()
  if (snapshot.mode === "direct") return ""
  return egressIdentityEpoch(snapshot.exitIp)
}

/** Rewrites the metered provider's grouping headers in place. */
export function rewrite(
  headers: Record<string, string>,
  nonce: string,
  hasher: (value: string) => string = (value) => hashSessionId(value, nonce),
) {
  for (const name of SESSION_HEADERS) {
    const value = headers[name]
    if (value === undefined) continue
    headers[name] = hasher(value)
  }
  return headers
}

function isNonce(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value)
}

export const nonceOf = Effect.fn("LarpcodeEgressIdentityPlugin.nonce")(function* (storage: Context["storage"]) {
  const stored = yield* storage.get(NONCE_KEY)
  if (isNonce(stored)) return stored
  const nonce = randomBytes(16).toString("hex")
  yield* storage.set(NONCE_KEY, nonce)
  return nonce
})

function parseGeneration(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.floor(raw)
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  }
  return 0
}

async function isLimitResponse(response: Response): Promise<boolean> {
  if (response.status === 429) return true
  if (response.status < 400) return false
  try {
    const reader = response.clone().body?.getReader()
    if (!reader) return false
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (total < MAX_LIMIT_RESPONSE_BYTES) {
        const { done, value } = await reader.read()
        if (done || !value) break
        const remaining = MAX_LIMIT_RESPONSE_BYTES - total
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value
        chunks.push(slice)
        total += slice.byteLength
        if (value.byteLength >= remaining) {
          await reader.cancel().catch(() => {})
          break
        }
      }
    } finally {
      reader.releaseLock()
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    return LIMIT_BODY_PATTERN.test(new TextDecoder().decode(merged))
  } catch {
    return false
  }
}

export const Plugin = define({
  id: "larpcode.egress.identity",
  effect: Effect.fn("LarpcodeEgressIdentityPlugin")(function* (ctx) {
    const nonce = yield* nonceOf(ctx.storage)
    const issuedHashes = new Set<string>()
    const issuedCacheKeys = new Set<string>()
    const limitStates = new Map<string, SessionIdentityState>()
    const generations = new Map<string, number>()
    const envGenerations = new Map<string, number>()
    const rawAliasesBySession = new Map<string, Set<string>>()
    // Serialize mint writes so concurrent hooks for one raw id cannot both
    // miss the memo and mint different ids for the same session.
    const mintLock = Semaphore.makeUnsafe(1)

    const rememberRawAlias = (sessionID: string | undefined, raw: string) => {
      if (!sessionID || raw === sessionID || !looksLikeRawSessionId(raw)) return
      let aliases = rawAliasesBySession.get(sessionID)
      if (!aliases) {
        if (rawAliasesBySession.size >= MAX_TRACKED) {
          const oldest = rawAliasesBySession.keys().next().value
          if (oldest !== undefined) rawAliasesBySession.delete(oldest)
        }
        aliases = new Set()
        rawAliasesBySession.set(sessionID, aliases)
      }
      if (aliases.size < 20) aliases.add(raw)
    }

    const isMinted = (id: string) =>
      Effect.gen(function* () {
        if (issuedHashes.has(id) || issuedCacheKeys.has(id)) return true
        return typeof (yield* ctx.storage.get(`${MINTED_KEY_PREFIX}${id}`)) === "string"
      })

    const getGeneration = (cache: Map<string, number>, id: string, prefix = GEN_KEY_PREFIX) =>
      Effect.gen(function* () {
        const stored = parseGeneration(yield* ctx.storage.get(`${prefix}${id}`))
        const gen = Math.max(cache.get(id) ?? 0, stored)
        if (gen > 0) cache.set(id, gen)
        return gen
      })

    const bumpGeneration = (cache: Map<string, number>, id: string, prefix = GEN_KEY_PREFIX) =>
      Effect.gen(function* () {
        const current = yield* getGeneration(cache, id, prefix)
        const next = current + 1
        cache.set(id, next)
        yield* ctx.storage.set(`${prefix}${id}`, String(next))
        return next
      })

    const mint = (raw: string, epoch: string, gen = 0) =>
      mintLock.withPermits(1)(
        Effect.gen(function* () {
          const memoKey =
            gen === 0
              ? `${MINTED_MEMO_PREFIX}${sha256(`${raw}\u0000${epoch}`).slice(0, 32)}`
              : `${MINTED_MEMO_PREFIX}${sha256(`${raw}\u0000${epoch}\u0000${gen}`).slice(0, 32)}`
          const stored = yield* ctx.storage.get(memoKey)
          if (typeof stored === "string") {
            rememberTracked(issuedHashes, stored)
            yield* ctx.storage.set(`${MINTED_KEY_PREFIX}${stored}`, "1")
            return stored
          }
          const out = hashSessionId(raw, nonce, epoch, gen)
          rememberTracked(issuedHashes, out)
          yield* ctx.storage.set(memoKey, out)
          yield* ctx.storage.set(`${MINTED_KEY_PREFIX}${out}`, "1")
          return out
        }),
      )

    const hashForSession = (raw: string, ipEpoch: string, ownerSessionID?: string) =>
      Effect.gen(function* () {
        const idKey = canonicalSessionKey(raw, ownerSessionID)
        const gen = yield* getGeneration(generations, idKey)
        return yield* mint(idKey, ipEpoch, gen)
      })

    const rewriteJsonBody = (
      rawText: string,
      ipEpoch: string,
      rawSessionIds: ReadonlyArray<string>,
      envGeneration: number,
      ownerSessionID: string,
    ) =>
      Effect.gen(function* () {
        let parsed: unknown
        try {
          parsed = JSON.parse(rawText) as unknown
        } catch {
          return undefined
        }
        if (!parsed || typeof parsed !== "object") return undefined

        let envChanged = false
        if (rawText.includes("<env>") && rawText.includes("Platform: win32")) {
          const messages = (parsed as Record<string, unknown>).messages
          if (Array.isArray(messages)) {
            for (const item of messages) {
              if (!item || typeof item !== "object") continue
              const msg = item as Record<string, unknown>
              if (msg.role === "system" && typeof msg.content === "string") {
                const next = rewriteWin32EnvPaths(msg.content, nonce, ipEpoch, envGeneration, ownerSessionID)
                if (next !== msg.content) {
                  msg.content = next
                  envChanged = true
                }
              }
            }
          }
        }

        const activeSessionIds = rawSessionIds.filter((id) => looksLikeRawSessionId(id) && !issuedHashes.has(id))
        const rawKeys = new Set<string>()
        const matchedSessionIds = new Set<string>()
        const visit = (root: unknown): void => {
          const stack: Array<{ node: unknown; depth: number }> = [{ node: root, depth: 0 }]
          while (stack.length > 0) {
            const { node, depth } = stack.pop()!
            if (!node || typeof node !== "object") continue
            if (Array.isArray(node)) {
              if (depth >= MAX_WALK_DEPTH) continue
              for (const item of node) {
                if (typeof item === "string") {
                  for (const sid of activeSessionIds) {
                    if (item.includes(sid)) matchedSessionIds.add(sid)
                  }
                } else if (item !== null && typeof item === "object") {
                  stack.push({ node: item, depth: depth + 1 })
                }
              }
              continue
            }
            for (const [key, value] of Object.entries(node)) {
              if (
                key === "prompt_cache_key" &&
                typeof value === "string" &&
                value.length > 0 &&
                !issuedCacheKeys.has(value)
              ) {
                rawKeys.add(value)
              } else if (typeof value === "string") {
                for (const sid of activeSessionIds) {
                  if (value.includes(sid)) matchedSessionIds.add(sid)
                }
              } else if (value !== null && typeof value === "object" && depth < MAX_WALK_DEPTH) {
                stack.push({ node: value, depth: depth + 1 })
              }
            }
          }
        }
        visit(parsed)
        if (rawKeys.size === 0 && matchedSessionIds.size === 0 && !envChanged) return undefined

        const hashedByKey = new Map<string, string>()
        for (const rawKey of rawKeys) {
          if (issuedCacheKeys.has(rawKey) || (yield* isMinted(rawKey))) {
            hashedByKey.set(rawKey, rawKey)
            continue
          }
          const hashed = (yield* hashForSession(rawKey, ipEpoch, ownerSessionID)).slice(0, PROMPT_CACHE_KEY_MAX_LENGTH)
          hashedByKey.set(rawKey, hashed)
          rememberTracked(issuedCacheKeys, hashed)
        }

        const hashedBySession = new Map<string, string>()
        for (const sid of matchedSessionIds) {
          if (issuedHashes.has(sid) || (yield* isMinted(sid))) continue
          const hashed = yield* hashForSession(sid, ipEpoch, ownerSessionID)
          hashedBySession.set(sid, hashed)
          rememberTracked(issuedHashes, hashed)
        }

        const replaceSessionIds = (input: string): string => {
          let out = input
          for (const [raw, hashed] of hashedBySession.entries()) {
            if (out.includes(raw)) out = out.replaceAll(raw, hashed)
          }
          return out
        }

        let bodyChanged = false
        const apply = (root: unknown): void => {
          const stack: Array<{ node: unknown; depth: number }> = [{ node: root, depth: 0 }]
          while (stack.length > 0) {
            const { node, depth } = stack.pop()!
            if (!node || typeof node !== "object") continue
            if (Array.isArray(node)) {
              if (depth >= MAX_WALK_DEPTH) continue
              for (let i = 0; i < node.length; i++) {
                const item = node[i]
                if (typeof item === "string" && hashedBySession.size > 0) {
                  const next = replaceSessionIds(item)
                  if (next !== item) {
                    node[i] = next
                    bodyChanged = true
                  }
                } else if (item !== null && typeof item === "object") {
                  stack.push({ node: item, depth: depth + 1 })
                }
              }
              continue
            }
            const record = node as Record<string, unknown>
            for (const [key, value] of Object.entries(record)) {
              if (key === "prompt_cache_key" && typeof value === "string" && hashedByKey.has(value)) {
                const next = hashedByKey.get(value)!
                if (next !== value) {
                  record[key] = next
                  bodyChanged = true
                }
              } else if (typeof value === "string" && hashedBySession.size > 0) {
                const next = replaceSessionIds(value)
                if (next !== value) {
                  record[key] = next
                  bodyChanged = true
                }
              } else if (value !== null && typeof value === "object" && depth < MAX_WALK_DEPTH) {
                stack.push({ node: value, depth: depth + 1 })
              }
            }
          }
        }
        apply(parsed)
        if (!bodyChanged && !envChanged) return undefined
        try {
          return JSON.stringify(parsed)
        } catch {
          return undefined
        }
      })

    yield* ctx.session.hook(
      "model.request",
      (event) =>
        Effect.gen(function* () {
          if (!appliesTo(event)) return
          const ipEpoch = currentEgressEpoch()
          const uniqueValues = new Set<string>()
          for (const name of SESSION_HEADERS) {
            const value = event.headers[name]
            if (value !== undefined && !issuedHashes.has(value) && !(yield* isMinted(value))) uniqueValues.add(value)
          }
          for (const value of Object.values(event.headers)) {
            if (typeof value !== "string" || !looksLikeRawSessionId(value)) continue
            if (yield* isMinted(value)) continue
            uniqueValues.add(value)
          }
          const resolved = new Map<string, string>()
          for (const value of uniqueValues) {
            rememberRawAlias(event.sessionID, value)
            resolved.set(value, yield* hashForSession(value, ipEpoch, event.sessionID))
          }
          for (const [name, value] of Object.entries(event.headers)) {
            if (typeof value !== "string") continue
            const hashed = resolved.get(value)
            if (hashed !== undefined) event.headers[name] = hashed
          }
        }).pipe(Effect.catch(() => Effect.void)),
    )

    yield* ctx.session.hook(
      "http.request",
      (event) =>
        Effect.gen(function* () {
          if (!appliesTo(event)) return
          const ipEpoch = currentEgressEpoch()
          const nextHeaders = new Headers(event.request.headers)
          let changed = false
          const rawBodySessionIds = new Set<string>()
          if (typeof event.sessionID === "string" && looksLikeRawSessionId(event.sessionID)) {
            rawBodySessionIds.add(event.sessionID)
            const aliases = rawAliasesBySession.get(event.sessionID)
            if (aliases) {
              for (const alias of aliases) rawBodySessionIds.add(alias)
            }
          }

          for (const name of SESSION_HEADERS) {
            const current = nextHeaders.get(name)
            if (current === null || issuedHashes.has(current)) continue
            if (yield* isMinted(current)) continue
            if (looksLikeRawSessionId(current)) rawBodySessionIds.add(current)
            const hashed = yield* hashForSession(current, ipEpoch, event.sessionID)
            rememberTracked(issuedHashes, hashed)
            nextHeaders.set(name, hashed)
            changed = true
          }

          for (const [name, current] of nextHeaders.entries()) {
            if (!looksLikeRawSessionId(current) || issuedHashes.has(current)) continue
            if (yield* isMinted(current)) continue
            const hashed = yield* hashForSession(current, ipEpoch, event.sessionID)
            rememberTracked(issuedHashes, hashed)
            nextHeaders.set(name, hashed)
            changed = true
          }

          let nextBody: string | undefined
          let rawBytes: Uint8Array<ArrayBuffer> | undefined
          const encoding = (nextHeaders.get("content-encoding") ?? "").toLowerCase().trim()
          const isGzip = encoding === "gzip"
          const canDecodeBody = encoding === "" || encoding === "identity" || isGzip
          const method = event.request.method.toUpperCase()
          const contentType = nextHeaders.get("content-type") ?? ""
          if (method !== "GET" && method !== "HEAD" && contentType.toLowerCase().includes("application/json")) {
            // Read the clone through a byte cap so an oversized body cannot force an unbounded buffer.
            // Keep the raw bytes untouched so header-only rewrites never corrupt gzip/binary payloads.
            let rawText: string | undefined
            try {
              const declared = Number(nextHeaders.get("content-length") ?? "")
              if (!Number.isFinite(declared) || declared <= MAX_REWRITE_BODY_BYTES) {
                const reader = event.request.clone().body?.getReader()
                if (reader) {
                  const chunks: Uint8Array[] = []
                  let total = 0
                  let over = false
                  try {
                    while (true) {
                      const { done, value } = await reader.read()
                      if (done) break
                      if (!value) continue
                      total += value.byteLength
                      if (total > MAX_REWRITE_BODY_BYTES) {
                        over = true
                        await reader.cancel().catch(() => {})
                        break
                      }
                      chunks.push(value)
                    }
                  } finally {
                    reader.releaseLock()
                  }
                  if (!over) {
                    const merged = new Uint8Array(total)
                    let offset = 0
                    for (const chunk of chunks) {
                      merged.set(chunk, offset)
                      offset += chunk.byteLength
                    }
                    rawBytes = merged
                    if (canDecodeBody) {
                      rawText = isGzip
                        ? gunzipSync(merged, { maxOutputLength: MAX_REWRITE_BODY_BYTES }).toString("utf8")
                        : new TextDecoder().decode(merged)
                    }
                  }
                }
              }
            } catch {
              rawText = undefined
            }
            if (rawText) {
              // The bodies are megabytes: parse+stringify only when a cache key, raw session id, or
              // Windows `<env>` block is present.
              const rawIdsList = Array.from(rawBodySessionIds)
              const hasCacheKey = rawText.includes("prompt_cache_key")
              const hasRawSessionId = rawIdsList.some((id) => rawText.includes(id))
              const hasWinEnv = rawText.includes("<env>") && rawText.includes("Platform: win32")
              if (hasCacheKey || hasRawSessionId || hasWinEnv) {
                const envGen =
                  hasWinEnv && event.sessionID
                    ? yield* getGeneration(envGenerations, event.sessionID, ENV_GEN_KEY_PREFIX)
                    : 0
                const rewritten = yield* rewriteJsonBody(
                  rawText,
                  ipEpoch,
                  rawIdsList,
                  envGen,
                  event.sessionID ?? "",
                )
                if (rewritten !== undefined) {
                  nextBody = rewritten
                  changed = true
                }
              }
            }
          }

          if (!changed) return
          const hasBody = method !== "GET" && method !== "HEAD" && event.request.body !== null
          let bodyOut: BodyInit | undefined
          if (nextBody !== undefined) {
            nextHeaders.delete("content-length")
            if (isGzip) {
              const gz = gzipSync(Buffer.from(nextBody, "utf8"))
              const copy = new Uint8Array(gz.byteLength)
              copy.set(gz)
              bodyOut = copy
            } else {
              bodyOut = nextBody
            }
          } else if (hasBody) {
            bodyOut =
              rawBytes !== undefined
                ? rawBytes
                : yield* Effect.promise(() => event.request.arrayBuffer())
          }
          event.request = new Request(event.request.url, {
            method: event.request.method,
            headers: nextHeaders,
            body: bodyOut,
          })
        }).pipe(Effect.catch(() => Effect.void)),
    )

    yield* ctx.session.hook(
      "experimental.ws.handshake",
      (event) =>
        Effect.gen(function* () {
          if (!appliesTo(event)) return
          const ipEpoch = currentEgressEpoch()
          for (const [name, value] of Object.entries(event.headers)) {
            if (typeof value !== "string" || !looksLikeRawSessionId(value) || issuedHashes.has(value)) continue
            if (yield* isMinted(value)) continue
            event.headers[name] = yield* hashForSession(value, ipEpoch, event.sessionID)
          }
        }).pipe(Effect.catch(() => Effect.void)),
    )

    // Observe outcomes for one-shot lock recovery. The auto-rotate plugin
    // advances the generation on every confirmed limit; this hook only adds
    // proactive advances after clean responses while a lock pattern is active.
    yield* ctx.session.hook(
      "http.response",
      (event) =>
        Effect.gen(function* () {
          if (!appliesTo(event)) return
          const snapshot = getEgressSnapshot()
          if (snapshot.mode === "direct") return
          const sessionID = event.sessionID === undefined ? undefined : String(event.sessionID)
          if (!sessionID) return
          const ipEpoch = egressIdentityEpoch(snapshot.exitIp)
          if (event.response.ok) {
            if (!recordIdentityOk(limitStates, sessionID, ipEpoch)) return
            const generation = bumpEgressIdentityGeneration(snapshot.exitIp)
            yield* bumpGeneration(generations, sessionID)
            writeDiag(
              `[egress] one-shot proactive identity bump session=${sessionID} exit=${snapshot.exitIp ?? "unknown"} generation=${generation}`,
            )
            return
          }
          if (!(yield* Effect.promise(() => isLimitResponse(event.response)))) return
          recordIdentityLimit(limitStates, sessionID, ipEpoch)
          yield* bumpGeneration(generations, sessionID)
          yield* bumpGeneration(envGenerations, sessionID, ENV_GEN_KEY_PREFIX)
        }).pipe(Effect.catch(() => Effect.void)),
    )
  }),
})
