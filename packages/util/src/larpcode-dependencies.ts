import { existsSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import {
  dependencyEnv,
  IMPERSONATE_VERSION,
  LANTERN_VERSION,
  PSIPHON_VERSION,
  missingAssetMessage,
  resolveAsset,
  TOR_VERSION,
  USQUE_VERSION,
  WGCF_VERSION,
  WIREPROXY_VERSION,
  type EgressDependencyID,
  type PinnedAssetID,
  type TorTransportAssetID,
} from "./larpcode-egress-manifest.js"
import type { WarpProtocol } from "./larpcode-settings.js"
import { installDependency, installedAsset, type InstallOptions } from "./larpcode-deps-install.js"
import { larpcodeDataDir } from "./larpcode-egress-state.js"

// Shared dependency probes. The CLI doctor, the server-side LarpCode
// settings/egress endpoints, and the TUI settings dialog all read this so
// detection order and wording stay identical:
// env override -> bundled -> managed user data -> PATH.

export type DependencyID = EgressDependencyID

export type DependencySource = "env" | "bundled" | "managed" | "path"

export type DependencyResolution =
  | { readonly path: string; readonly source: DependencySource }
  | {
      readonly path?: undefined
      readonly source?: undefined
      readonly reason: "missing" | "disabled" | "invalid-env"
      readonly envValue?: string
    }

export type Dependency = {
  id: DependencyID
  name: string
  version?: string
  installed: boolean
  path?: string
  detail: string
  hint: string
}

export type Proxy = {
  configured: boolean
  value?: string
}

export type Report = {
  dependencies: Dependency[]
  proxy: Proxy
  missing: number
}

function binaryNames(id: DependencyID): string[] {
  if (id === "wireproxy") return process.platform === "win32" ? ["wireproxy.exe"] : ["wireproxy"]
  if (id === "wgcf") return process.platform === "win32" ? ["wgcf.exe"] : ["wgcf"]
  if (id === "usque") return process.platform === "win32" ? ["usque.exe"] : ["usque"]
  if (id === "tor") return process.platform === "win32" ? ["tor.exe"] : ["tor"]
  if (id === "psiphon")
    return process.platform === "win32" ? ["psiphon-tunnel-core.exe"] : ["psiphon-tunnel-core", "psiphon-tunnel-core.exe"]
  if (id === "lantern")
    return process.platform === "win32" ? ["lantern-radiance.exe"] : ["lantern-radiance"]
  return process.platform === "win32" ? ["curl-impersonate.exe"] : ["curl-impersonate"]
}

const ENV_ALIASES: Partial<Record<DependencyID, readonly string[]>> = {
  psiphon: ["OPENCODE_PSIPHON_CORE"],
  lantern: ["OPENCODE_LANTERN_CORE"],
}

function envNamesFor(id: DependencyID): string[] {
  return [dependencyEnv[id], ...(ENV_ALIASES[id] ?? [])]
}

function impersonateDisabled(value: string): boolean {
  return value === "" || value === "0" || value.toLowerCase() === "none"
}

function bundledFolders(id: DependencyID): string[] {
  if (id === "wireproxy") return ["warp", "wireproxy"]
  if (id === "wgcf") return ["warp", "wgcf"]
  if (id === "usque") return ["warp", "usque"]
  if (id === "tor") return ["tor"]
  if (id === "psiphon") return ["psiphon"]
  if (id === "lantern") return ["lantern"]
  return ["impersonate"]
}

function installedLocations(id: DependencyID): string[] {
  if (process.platform !== "win32") return []
  const local = process.env.LOCALAPPDATA
  if (id === "psiphon") {
    const list = [
      "C:\\Program Files\\Psiphon3\\psiphon-tunnel-core.exe",
      "C:\\Program Files (x86)\\Psiphon3\\psiphon-tunnel-core.exe",
    ]
    if (local) list.push(path.join(local, "Programs", "Psiphon3", "psiphon-tunnel-core.exe"))
    return list
  }
  if (id === "lantern") {
    const list = ["C:\\Program Files\\Lantern\\lantern-radiance.exe"]
    if (local) list.push(path.join(local, "Programs", "Lantern", "lantern-radiance.exe"))
    return list
  }
  return []
}

function findBundledFor(id: DependencyID): string | undefined {
  for (const folder of bundledFolders(id)) {
    for (const name of binaryNames(id)) {
      const found = findBundled("deps", folder, name)
      if (found) return found
    }
  }
  return undefined
}

function findManagedFor(id: DependencyID): string | undefined {
  const asset = resolveAsset(id)
  if (!asset) return undefined
  return installedAsset(id, asset, larpcodeDataDir())
}

function findPathFor(id: DependencyID): string | undefined {
  return findOnPath(binaryNames(id))
}

export function resolveDependency(id: DependencyID): DependencyResolution {
  for (const name of envNamesFor(id)) {
    const override = process.env[name]
    if (override === undefined) continue
    if (id === "impersonate" && impersonateDisabled(override)) {
      return { reason: "disabled", envValue: override }
    }
    // An explicit non-empty override either points at a real file or fails
    // closed; never silently fall through to another binary.
    if (override !== "") {
      if (isFile(override)) return { path: override, source: "env" }
      return { reason: "invalid-env", envValue: override }
    }
  }
  const bundled = findBundledFor(id)
  if (bundled) return { path: bundled, source: "bundled" }
  const managed = findManagedFor(id)
  if (managed) return { path: managed, source: "managed" }
  for (const candidate of installedLocations(id)) {
    if (isFile(candidate)) return { path: candidate, source: "path" }
  }
  const onPath = findPathFor(id)
  if (onPath) return { path: onPath, source: "path" }
  return { reason: "missing" }
}

export function findPsiphon(): string | undefined {
  return resolveDependency("psiphon").path
}

export function findLantern(): string | undefined {
  return resolveDependency("lantern").path
}

export function findWireproxy(): string | undefined {
  return resolveDependency("wireproxy").path
}

export function findWgcf(): string | undefined {
  return resolveDependency("wgcf").path
}

export function findUsque(): string | undefined {
  return resolveDependency("usque").path
}

export function findTor(): string | undefined {
  return resolveDependency("tor").path
}

export function findImpersonate(): string | undefined {
  return resolveDependency("impersonate").path
}

export type EnsureDependencyResult = {
  readonly id: PinnedAssetID
  readonly ok: boolean
  readonly path?: string
  readonly source?: DependencySource
  readonly installed?: boolean
  readonly error?: string
  readonly attemptedUrls?: readonly string[]
}

export type EnsureDependenciesOptions = InstallOptions & {
  /** Resolve only; never download or install. */
  readonly skipInstall?: boolean
  readonly onInstalling?: (info?: { readonly id: PinnedAssetID; readonly name: string; readonly version: string }) => void
}

export type EnsureDependenciesResult = {
  readonly ok: boolean
  readonly results: readonly EnsureDependencyResult[]
}

/**
 * Resolve one dependency (env -> bundled -> managed -> PATH) and, when missing
 * and installs are allowed, download/verify/install it under the managed root.
 * Returns a structured result instead of throwing.
 */
export async function ensureDependency(
  id: PinnedAssetID,
  options: EnsureDependenciesOptions = {},
): Promise<EnsureDependencyResult> {
  const resolved = isTorTransportAsset(id) ? resolveTorTransportAsset(id) : resolveDependency(id)
  if (!("reason" in resolved)) {
    return { id, ok: true, path: resolved.path, source: resolved.source, installed: false, attemptedUrls: [] }
  }
  if (resolved.reason !== "missing" || options.skipInstall) {
    const error =
      resolved.reason === "disabled"
        ? `${id} is disabled by ${dependencyEnv[id]}`
        : resolved.reason === "invalid-env"
          ? `${dependencyEnv[id]} points to ${resolved.envValue ?? ""}, which does not exist (explicit override fails closed).`
          : `Missing dependency: ${id}`
    return { id, ok: false, error, attemptedUrls: [] }
  }
  const asset = resolveAsset(id, options.platform, options.arch)
  if (!asset) {
    return { id, ok: false, error: missingAssetMessage(id, options.platform, options.arch), attemptedUrls: [] }
  }
  options.onInstalling?.({ id, name: asset.name, version: asset.version })
  try {
    const result = await installDependency(id, options)
    if (!result.ok) {
      return { id, ok: false, installed: false, error: result.error, attemptedUrls: result.attemptedUrls }
    }
    return {
      id,
      ok: true,
      path: result.path,
      source: "managed",
      installed: result.installed,
      attemptedUrls: result.attemptedUrls,
    }
  } finally {
    options.onInstalling?.(undefined)
  }
}

/** Ensure several dependencies in order; aggregates structured per-id results. */
export async function ensureDependencies(
  ids: ReadonlyArray<PinnedAssetID>,
  options: EnsureDependenciesOptions = {},
): Promise<EnsureDependenciesResult> {
  const results: EnsureDependencyResult[] = []
  for (const id of ids) results.push(await ensureDependency(id, options))
  return { ok: results.every((result) => result.ok), results }
}

const TOR_TRANSPORT_BINARIES: Record<string, { readonly env: string; readonly names: readonly string[] }> = {
  obfs4: { env: "LARPCODE_OBFS4PROXY_BIN", names: ["obfs4proxy", "lyrebird"] },
  snowflake: { env: "LARPCODE_SNOWFLAKE_CLIENT_BIN", names: ["snowflake-client", "lyrebird"] },
  meek_lite: { env: "LARPCODE_MEEK_CLIENT_BIN", names: ["meek-client", "lyrebird"] },
  meek: { env: "LARPCODE_MEEK_CLIENT_BIN", names: ["meek-client", "lyrebird"] },
  webtunnel: { env: "LARPCODE_WEBTUNNEL_CLIENT_BIN", names: ["webtunnel-client", "lyrebird"] },
  conjure: { env: "LARPCODE_CONJURE_CLIENT_BIN", names: ["conjure-client"] },
}

function transportNames(spec: { readonly names: readonly string[] }): string[] {
  const suffixes = process.platform === "win32" ? [".exe", ""] : [""]
  return spec.names.flatMap((name) => suffixes.map((suffix) => name + suffix))
}

export function isTorTransportAsset(id: PinnedAssetID): id is TorTransportAssetID {
  return id === "lyrebird" || id === "conjure-client"
}

/** Pinned Tor pluggable-transport asset that provides a bridge transport. */
export function torTransportAssetID(transport: string): TorTransportAssetID | undefined {
  if (!TOR_TRANSPORT_BINARIES[transport]) return undefined
  return transport === "conjure" ? "conjure-client" : "lyrebird"
}

function transportAssetBinaryNames(id: TorTransportAssetID): string[] {
  const suffixes = process.platform === "win32" ? [".exe", ""] : [""]
  return suffixes.map((suffix) => id + suffix)
}

function bundledTorTransportDirs(): string[] {
  const directories: string[] = []
  for (const folder of ["deps/tor", "deps/tor/pluggable_transports"]) {
    const bundled = findBundled(...folder.split("/"))
    if (bundled) directories.push(bundled)
  }
  return directories
}

function torSiblingTransportDirs(): string[] {
  const tor = findTor()
  if (!tor) return []
  const dir = path.dirname(tor)
  return [dir, path.join(dir, "pluggable_transports")]
}

function resolveTorTransportAsset(id: TorTransportAssetID): DependencyResolution {
  const envName = dependencyEnv[id]
  const override = process.env[envName]
  if (override !== undefined && override !== "") {
    if (isFile(override)) return { path: override, source: "env" }
    return { reason: "invalid-env", envValue: override }
  }
  const names = transportAssetBinaryNames(id)
  for (const directory of [...torSiblingTransportDirs(), ...bundledTorTransportDirs()]) {
    for (const name of names) {
      const candidate = path.join(directory, name)
      if (isFile(candidate)) return { path: candidate, source: "bundled" }
    }
  }
  const asset = resolveAsset(id)
  if (asset) {
    const managed = installedAsset(id, asset, larpcodeDataDir())
    if (managed) return { path: managed, source: "managed" }
  }
  const onPath = findOnPath(names)
  if (onPath) return { path: onPath, source: "path" }
  return { reason: "missing" }
}

/**
 * Pluggable-transport client for a bridge transport: env override, sibling of
 * the Tor binary (including the Expert Bundle's pluggable_transports/ and the
 * flattened managed install), bundled Tor folder, then PATH. Returns undefined
 * when absent. Tor 16 bundles lyrebird as obfs4/meek_lite/webtunnel/snowflake.
 */
export function findTorTransportBinary(transport: string): string | undefined {
  const spec = TOR_TRANSPORT_BINARIES[transport]
  if (!spec) return undefined
  const override = process.env[spec.env]
  if (override !== undefined && override !== "" && isFile(override)) return override
  const names = transportNames(spec)
  const directories = [...torSiblingTransportDirs(), ...bundledTorTransportDirs()]
  for (const directory of directories) {
    for (const name of names) {
      const candidate = path.join(directory, name)
      if (isFile(candidate)) return candidate
    }
  }
  const assetID = torTransportAssetID(transport)
  if (assetID) {
    const asset = resolveAsset(assetID)
    if (asset) {
      const managed = installedAsset(assetID, asset, larpcodeDataDir())
      if (managed) return managed
    }
  }
  return findOnPath(names)
}

export function torTransportBinaryStatus(): Record<string, { readonly found: boolean; readonly path?: string }> {
  const out: Record<string, { readonly found: boolean; readonly path?: string }> = {}
  for (const transport of Object.keys(TOR_TRANSPORT_BINARIES)) {
    const binary = findTorTransportBinary(transport)
    out[transport] = binary ? { found: true, path: binary } : { found: false }
  }
  return out
}

export function findBundled(...parts: string[]): string | undefined {
  const roots: string[] = []
  let directory = path.dirname(process.execPath)
  for (let index = 0; index < 6; index++) {
    roots.push(directory)
    const parent = path.dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  // electron-builder packs extraResources under the app's resources dir
  // (process.resourcesPath); the Windows installer places deps next to the
  // executable, which the ancestor walk above already covers.
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath
  if (typeof resourcesPath === "string" && resourcesPath) roots.push(resourcesPath)
  for (const root of roots) {
    const candidate = path.join(root, ...parts)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

export function findOnPath(names: ReadonlyArray<string>): string | undefined {
  const directories = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
  const extensions =
    process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean) : [""]
  for (const directory of directories) {
    for (const name of names) {
      for (const extension of extensions) {
        const suffix = extension !== "" && !name.toLowerCase().endsWith(extension.toLowerCase()) ? extension : ""
        const candidate = path.join(directory, name + suffix)
        if (existsSync(candidate)) return candidate
      }
    }
  }
  return undefined
}

export function proxyValue(): string | undefined {
  return (
    process.env.HTTPS_PROXY ??
    process.env.https_proxy ??
    process.env.HTTP_PROXY ??
    process.env.http_proxy ??
    process.env.ALL_PROXY ??
    process.env.all_proxy
  )
}

export function redactProxy(value: string): string {
  try {
    const url = new URL(value)
    if (url.username || url.password) {
      url.username = "***"
      url.password = "***"
    }
    return url.toString()
  } catch {
    return value
  }
}

function managedMarkerVersion(id: EgressDependencyID, binary: string): string | undefined {
  try {
    const marker = path.join(path.dirname(binary), "manifest.json")
    if (!existsSync(marker)) return undefined
    const parsed = JSON.parse(readFileSync(marker, "utf8")) as { id?: string; version?: string }
    if (parsed.id !== id || !parsed.version) return undefined
    return parsed.version
  } catch {
    return undefined
  }
}

function pinnedVersion(id: DependencyID): string {
  if (id === "wireproxy") return WIREPROXY_VERSION
  if (id === "wgcf") return WGCF_VERSION
  if (id === "usque") return USQUE_VERSION
  if (id === "tor") return TOR_VERSION
  if (id === "psiphon") return PSIPHON_VERSION
  if (id === "lantern") return LANTERN_VERSION
  return IMPERSONATE_VERSION
}

function dependencyReport(
  id: DependencyID,
  name: string,
  installedHint: string,
  missingDetail: string,
): Dependency {
  const resolved = resolveDependency(id)
  const envName = dependencyEnv[id]
  if ("reason" in resolved) {
    if (resolved.reason === "disabled") {
      return {
        id,
        name,
        installed: false,
        detail: `${name} is disabled by ${envName}=${resolved.envValue ?? ""}; opencode.ai requests use native fetch.`,
        hint: `Unset ${envName} or point it at an existing ${name} binary to enable TLS impersonation.`,
      }
    }
    if (resolved.reason === "invalid-env") {
      return {
        id,
        name,
        installed: false,
        detail: `${envName} points to ${resolved.envValue ?? ""}, which does not exist (explicit override fails closed).`,
        hint: `Fix or unset ${envName}; LarpCode does not fall back to another binary while it is set.`,
      }
    }
    if (id === "lantern") {
      return {
        id,
        name,
        installed: false,
        detail: missingDetail,
        hint:
          `${missingDetail} Install and connect the Lantern app, put your own lantern-radiance binary in ` +
          `%LOCALAPPDATA%\\Programs\\Lantern or on PATH, or set ${envName} (or OPENCODE_LANTERN_CORE).`,
      }
    }
    if (id === "psiphon") {
      return {
        id,
        name,
        installed: false,
        detail: missingDetail,
        hint:
          `${missingDetail} Install and run the Psiphon app, put your own psiphon-tunnel-core binary in the ` +
          `Psiphon app folder or on PATH, or set ${envName} (or OPENCODE_PSIPHON_CORE).`,
      }
    }
    return {
      id,
      name,
      installed: false,
      detail: missingDetail,
      hint:
        `${missingDetail} LarpCode auto-installs pinned ${name} ${pinnedVersion(id)} on setup; ` +
        `you can also set ${envName}${id === "impersonate" ? ' (or "" / 0 / none to disable)' : ""} or install it manually.`,
    }
  }
  const marker = resolved.source === "managed" ? managedMarkerVersion(id, resolved.path) : undefined
  return {
    id,
    name,
    version: marker ?? pinnedVersion(id),
    installed: true,
    path: resolved.path,
    detail: `${resolved.path} (${resolved.source})`,
    hint: installedHint,
  }
}

export function inspect(): Report {
  const wireproxy = dependencyReport(
    "wireproxy",
    "wireproxy",
    "Cloudflare WARP traffic uses the bundled userspace tunnel.",
    "wireproxy was not found (bundled, managed install, or PATH).",
  )
  const wgcf = dependencyReport(
    "wgcf",
    "wgcf",
    "WARP registration and profile generation use the bundled wgcf.",
    "wgcf was not found (bundled, managed install, or PATH).",
  )
  const usque = dependencyReport(
    "usque",
    "usque",
    "Cloudflare WARP MASQUE traffic uses the bundled usque sidecar.",
    "usque was not found (bundled, managed install, or PATH).",
  )
  const tor = dependencyReport(
    "tor",
    "Tor",
    "Tor routing uses the bundled Tor Expert Bundle and stops with LarpCode.",
    "Tor was not found (bundled, managed install, or PATH).",
  )
  const psiphon = dependencyReport(
    "psiphon",
    "Psiphon",
    "Psiphon joins Hybrid mode when available.",
    "Psiphon was not found (bundled, managed install, app folder, or PATH).",
  )
  const lantern = dependencyReport(
    "lantern",
    "Lantern",
    "Lantern joins Hybrid mode when installed and available.",
    "Lantern was not found (app folder or PATH).",
  )
  const impersonate = dependencyReport(
    "impersonate",
    "curl-impersonate",
    "opencode.ai requests carry a browser TLS fingerprint.",
    "curl-impersonate was not found (bundled, managed install, or PATH).",
  )
  const dependencies = [wireproxy, wgcf, usque, tor, psiphon, lantern, impersonate]
  const proxy = proxyValue()
  return {
    dependencies,
    proxy: proxy ? { configured: true, value: redactProxy(proxy) } : { configured: false },
    missing: dependencies.filter((dependency) => !dependency.installed).length,
  }
}

export function isFile(file: string): boolean {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

export type DependencyMode = "direct" | "warp" | "tor" | "hybrid" | "proxy" | "unknown"

export type DependencyFailureInput = {
  readonly mode?: string
  readonly protocol?: WarpProtocol
  readonly step?: string
  readonly error?: string
}

export type DependencyNotice = {
  readonly mode: DependencyMode
  readonly step?: string
  readonly ids: readonly EgressDependencyID[]
  readonly names: readonly string[]
  readonly message: string
  readonly hint: string
}

/** Dependencies required before a mode can start a tunnel. */
export function requiredDependencies(mode: string | undefined, protocol: WarpProtocol = "wireguard"): EgressDependencyID[] {
  if (mode === "warp") return protocol === "masque" ? ["usque"] : ["wireproxy", "wgcf"]
  if (mode === "tor") return ["tor"]
  if (mode === "hybrid") return protocol === "masque" ? ["usque", "tor"] : ["wireproxy", "wgcf", "tor"]
  return []
}

/** Missing dependencies for a mode, in dependency-report order. */
export function missingDependenciesFor(
  mode: string | undefined,
  report: Report = inspect(),
  protocol: WarpProtocol = "wireguard",
): Dependency[] {
  const required = requiredDependencies(mode, protocol)
  if (required.length === 0) return []
  return report.dependencies.filter(
    (dependency) => dependency.id !== "impersonate" && required.includes(dependency.id) && !dependency.installed,
  )
}

const DEPENDENCY_ERROR_PATTERNS = [
  /missing (?:warp )?dependenc/i,
  /\b(?:wireproxy|wgcf|usque|tor|psiphon|lantern)(?: binary)? (?:was|were) not found\b/i,
  /was not found \(bundled/i,
  /not found \(bundled, managed/i,
  /not found \(bundled, managed install, app folder/i,
  /not found \(app folder or PATH/i,
  /could not install (?:wireproxy|wgcf|usque|tor|tor expert bundle|psiphon)/i,
  /no (?:wireproxy|wgcf|usque|tor) build is available/i,
  /(?:warp|tor|psiphon|lantern) is not available (?:on|for) /i,
]

/** Whether a failure step/error means a tunnel dependency is missing or could not be installed. */
export function isDependencyFailure(
  input: string | { readonly step?: string; readonly error?: string } | undefined,
): boolean {
  const value = typeof input === "string" ? { error: input } : (input ?? {})
  const step = value.step?.trim().toLowerCase()
  if (step === "dependency" || step?.startsWith("install-")) return true
  const error = value.error?.trim() ?? ""
  if (!error) return false
  return DEPENDENCY_ERROR_PATTERNS.some((pattern) => pattern.test(error))
}

function modeFromFailure(input: DependencyFailureInput, error: string): DependencyMode {
  if (
    input.mode === "direct" ||
    input.mode === "warp" ||
    input.mode === "tor" ||
    input.mode === "hybrid" ||
    input.mode === "proxy"
  )
    return input.mode
  const text = `${input.step ?? ""} ${error}`.toLowerCase()
  if (text.includes("install-tor") || /\btor\b/.test(text)) return "tor"
  if (text.includes("wireproxy") || text.includes("wgcf") || text.includes("usque") || text.includes("warp")) return "warp"
  return "unknown"
}

function protocolFromFailure(input: DependencyFailureInput, error: string): WarpProtocol {
  if (input.protocol === "wireguard" || input.protocol === "masque") return input.protocol
  const text = `${input.step ?? ""} ${error}`.toLowerCase()
  return text.includes("usque") || text.includes("masque") ? "masque" : "wireguard"
}

function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? ""
  if (names.length === 2) return `${names[0]} and ${names[1]}`
  return `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`
}

/** Actionable user-facing notice for a dependency failure, or undefined for other failures. */
export function dependencyFailureNotice(
  input: DependencyFailureInput,
  report: Report = inspect(),
): DependencyNotice | undefined {
  if (!isDependencyFailure(input)) return undefined
  const mode = modeFromFailure(input, input.error ?? "")
  const required = requiredDependencies(mode, protocolFromFailure(input, input.error ?? ""))
  const isRequired = (dependency: Dependency): dependency is Dependency & { id: EgressDependencyID } =>
    dependency.id !== "impersonate" && required.includes(dependency.id)
  let missing: Dependency[] =
    required.length > 0
      ? report.dependencies.filter((dependency) => isRequired(dependency) && !dependency.installed)
      : report.dependencies.filter((dependency) => dependency.id !== "impersonate" && !dependency.installed)
  // If installation failed after the binary was detected (or the platform has
  // no build at all), still name the dependencies the mode requires.
  if (missing.length === 0 && required.length > 0) {
    missing = report.dependencies.filter((dependency) => isRequired(dependency))
  }
  const names = missing.map((dependency) => dependency.name)
  const ids = missing
    .map((dependency) => dependency.id)
    .filter((id): id is EgressDependencyID => id !== "impersonate")
  const modeLabel =
    mode === "warp"
      ? "Cloudflare WARP"
      : mode === "tor"
        ? "Tor"
        : mode === "hybrid"
          ? "Hybrid (Auto)"
          : undefined
  const message =
    names.length === 0
      ? modeLabel
        ? `Could not install the dependencies for ${modeLabel}.`
        : "Could not install the required network dependencies."
      : modeLabel
        ? `${modeLabel} needs ${joinNames(names)}.`
        : `Required network dependencies: ${joinNames(names)}.`
  const pronoun = names.length === 1 ? "it" : names.length > 1 ? "them" : "the missing dependencies"
  const hint = `Run \`larpcode egress setup\` to install ${pronoun}, or switch to Direct with \`larpcode egress mode direct\`.`
  return {
    mode,
    ...(input.step ? { step: input.step } : {}),
    ids,
    names,
    message,
    hint,
  }
}

export function formatDependencyNotice(notice: DependencyNotice): string {
  return [`Network dependency: ${notice.message}`, `  ${notice.hint}`].join("\n")
}
