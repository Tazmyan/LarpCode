// Pure validation and parsing helpers for the LarpCode update feed. Kept
// separate from the Electron-facing updater so the trust rules can be tested
// without starting Electron.

export const UPDATE_REPOSITORY = "Tazmyan/LarpCode"
export const UPDATE_FEED = `https://github.com/${UPDATE_REPOSITORY}/releases/latest/download/update.json`
export const INSTALLER_ASSET_NAME = "LarpCode-Setup.exe"

export const MAX_FEED_BYTES = 64 * 1024
export const MIN_INSTALLER_BYTES = 1024 * 1024
export const MAX_INSTALLER_BYTES = 512 * 1024 * 1024

// Inno Setup silent-upgrade flags used by the custom LarpCode installer.
export const INSTALLER_ARGS = [
  "/SILENT",
  "/SUPPRESSMSGBOXES",
  "/CLOSEAPPLICATIONS",
  "/FORCECLOSEAPPLICATIONS",
] as const

export type UpdateMeta = {
  readonly version: string
  readonly url: string
  readonly sha256: string
}

export type ParseFeedResult =
  | { readonly ok: true; readonly meta: UpdateMeta }
  | { readonly ok: false; readonly detail: string }

const VERSION_RE = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/
const SHA256_RE = /^[0-9a-f]{64}$/
const RELEASE_TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export function parseVersion(raw: unknown): readonly [number, number, number] | undefined {
  if (typeof raw !== "string") return undefined
  const match = VERSION_RE.exec(raw.trim())
  if (!match) return undefined
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** Compare two release versions; returns undefined when either is invalid. */
export function compareVersions(a: unknown, b: unknown): number | undefined {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left || !right) return undefined
  for (let index = 0; index < 3; index++) {
    if (left[index] !== right[index]) return left[index]! > right[index]! ? 1 : -1
  }
  return 0
}

function isPlainHttpsUrl(raw: string): URL | undefined {
  if (raw.length === 0 || raw.length > 2048 || /\s/.test(raw)) return undefined
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return undefined
  }
  if (url.protocol !== "https:") return undefined
  if (url.username || url.password || url.port) return undefined
  // URL normalizes away an explicit default port (`:443`); reject it in the
  // raw authority too so only canonical GitHub origins are accepted.
  const scheme = raw.indexOf("://")
  const authority = raw.slice(scheme + 3).split(/[/?#]/, 1)[0] ?? ""
  if (authority.includes(":") || authority.includes("@")) return undefined
  return url
}

/**
 * The update manifest may only point at a release artifact from the pinned
 * GitHub repository. A mirror, another repo, a query string or an arbitrary
 * host is rejected before any download starts.
 */
export function isTrustedInstallerUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false
  const url = isPlainHttpsUrl(raw)
  if (!url) return false
  if (url.hostname.toLowerCase() !== "github.com") return false
  if (url.search || url.hash) return false
  const prefix = `/${UPDATE_REPOSITORY}/releases/`
  if (!url.pathname.startsWith(prefix)) return false
  const rest = url.pathname.slice(prefix.length)
  const latest = `latest/download/${INSTALLER_ASSET_NAME}`
  if (rest === latest) return true
  const download = /^download\/([^/]+)\/([^/]+)$/.exec(rest)
  if (!download) return false
  return RELEASE_TAG_RE.test(download[1]!) && download[2] === INSTALLER_ASSET_NAME
}

/**
 * GitHub redirects release downloads to a signed URL under githubusercontent.com.
 * Only those hosts are allowed after redirects; anything else means the feed or
 * redirect chain was intercepted.
 */
export function isTrustedResponseUrl(raw: string): boolean {
  const url = isPlainHttpsUrl(raw)
  if (!url) return false
  const host = url.hostname.toLowerCase()
  return host === "github.com" || host === "objects.githubusercontent.com" || host.endsWith(".githubusercontent.com")
}

export function parseUpdateFeed(text: string): ParseFeedResult {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return { ok: false, detail: "not valid JSON" }
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { ok: false, detail: "not an object" }
  }
  const body = data as Record<string, unknown>
  if (parseVersion(body.version) === undefined) return { ok: false, detail: "invalid version" }
  if (!isTrustedInstallerUrl(body.url)) return { ok: false, detail: "untrusted installer URL" }
  if (typeof body.sha256 !== "string" || !SHA256_RE.test(body.sha256.toLowerCase())) {
    return { ok: false, detail: "invalid sha256" }
  }
  if (body.notes !== undefined && typeof body.notes !== "string") {
    return { ok: false, detail: "invalid notes" }
  }
  const version = (body.version as string).trim()
  return {
    ok: true,
    meta: {
      version,
      url: body.url,
      sha256: (body.sha256 as string).toLowerCase(),
    },
  }
}

/** Safe filename under the updater temp directory for a validated version. */
export function installerFileName(version: string): string {
  const safe = version.replace(/[^A-Za-z0-9._-]/g, "_")
  return `LarpCode-Setup-${safe}.exe`
}

/** Sanity-check that a downloaded installer looks like a Windows executable. */
export function hasPeHeader(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a
}

export type LimitedBytes =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly kind: "size" | "read"; readonly detail: string }

/** Read a response body without allowing an unbounded allocation. */
export async function readBytesLimited(response: Response, maxBytes: number): Promise<LimitedBytes> {
  const declared = Number(response.headers.get("content-length"))
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, kind: "size", detail: `response exceeds ${maxBytes} bytes` }
  }
  try {
    if (!response.body) {
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.byteLength > maxBytes) return { ok: false, kind: "size", detail: `response exceeds ${maxBytes} bytes` }
      return { ok: true, bytes }
    }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        return { ok: false, kind: "size", detail: `response exceeds ${maxBytes} bytes` }
      }
      chunks.push(value)
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { ok: true, bytes }
  } catch (error) {
    return { ok: false, kind: "read", detail: error instanceof Error ? error.message : String(error) }
  }
}
