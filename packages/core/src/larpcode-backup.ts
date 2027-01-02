export * as LarpcodeBackup from "./larpcode-backup.js"

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import * as LarpcodeSettings from "@opencode/util/larpcode-settings"
import * as LarpcodeAbliterated from "./larpcode-abliterated.js"

// Passphrase-encrypted backup of LarpCode's portable state: the LarpCode
// settings file, the Auto JB file (switch, selected profile, custom override,
// custom sets), and local Auto JB drop-in files.
//
// Not in the backup: WARP registration/profile, Tor data, egress history and
// request logs, burned IPs, fingerprints, provider credentials/keys, or the
// sidecar password. Those either belong to OpenCode or are machine-bound.
//
// Format matches the scrypt + AES-256-GCM envelope used by Polygate's vault
// export: JSON metadata with KDF parameters, random salt/iv, and the encrypted
// payload with an authentication tag. A wrong passphrase and a damaged file
// produce the same error.

export const BACKUP_FORMAT = "larpcode-backup"
export const BACKUP_EXTENSION = ".lcbak"
export const BACKUP_VERSION = 1
export const MIN_PASSPHRASE = 8

const KDF = { N: 1 << 15, r: 8, p: 1 } as const
const KDF_MAXMEM = 128 * 1024 * 1024
const SUPPORTED_N = new Set([1 << 14, 1 << 15, 1 << 16])
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024
const MAX_SETTINGS_BYTES = 256 * 1024
const MAX_ABLITERATED_BYTES = 4 * 1024 * 1024
const MAX_LOCAL_FILES = 40
const MAX_LOCAL_TOTAL = 2 * 1024 * 1024
const MAX_NAME = 80
const MAX_DESCRIPTION = 300
const MAX_PRESETS = 20

export class BackupError extends Error {
  readonly status: number
  constructor(message: string, status = 400) {
    super(message)
    this.name = "BackupError"
    this.status = status
  }
}

type SettingsSnapshot = Partial<LarpcodeSettings.Stored>
type PresetSnapshot = { id: string; name: string; content: string; description?: string }
type AutoJbSnapshot = {
  enabled?: boolean
  content?: string
  profile?: string
  presets?: PresetSnapshot[]
  autoJbFreeModels?: boolean
}
type BackupPayload = {
  kind: "larpcode-backup-payload"
  version: 1
  settings: SettingsSnapshot
  autoJb: AutoJbSnapshot
  autoJbLocal: Record<string, string>
}

export type BackupSummary = {
  filename: string
  content: string
  bytes: number
  created: string
  settings: { egress: LarpcodeSettings.Egress; autoRotate: boolean; keys: number }
  autoJb: { enabled: boolean; custom: boolean; presets: number; localFiles: number; autoJbFreeModels?: boolean }
}

export type RestoreResult = {
  settings: { keys: number; egress: LarpcodeSettings.Egress }
  autoJb: { enabled: boolean; presets: number; localFiles: number; autoJbFreeModels?: boolean }
  kept: string[]
}

function checkPassphrase(value: unknown): string {
  const passphrase = typeof value === "string" ? value : String(value ?? "")
  if (passphrase.length < MIN_PASSPHRASE) {
    throw new BackupError(`Passphrase must be at least ${MIN_PASSPHRASE} characters`, 400)
  }
  return passphrase
}

function deriveKey(passphrase: string, salt: Buffer, params: { N: number; r: number; p: number }): Buffer {
  return scryptSync(passphrase, salt, 32, {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: KDF_MAXMEM,
  })
}

function readJsonFile(file: string, maxBytes: number): Record<string, unknown> {
  try {
    if (fs.statSync(file).size > maxBytes) return {}
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    /* missing or unreadable -> empty */
  }
  return {}
}

function writeAtomic(file: string, data: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  fs.writeFileSync(temp, data, { encoding: "utf8", mode })
  fs.renameSync(temp, file)
  try {
    fs.chmodSync(file, mode)
  } catch {
    /* best effort */
  }
}

function pickSettings(raw: Record<string, unknown>): SettingsSnapshot {
  const out: SettingsSnapshot = {}
  if (typeof raw.autoRotate === "boolean") out.autoRotate = raw.autoRotate
  if (typeof raw.autoRotateMaxPerHour === "number" && Number.isFinite(raw.autoRotateMaxPerHour)) {
    const value = Math.floor(raw.autoRotateMaxPerHour)
    if (value >= 1 && value <= 10_000) out.autoRotateMaxPerHour = value
  }
  if (typeof raw.forceTor === "boolean") out.forceTor = raw.forceTor
  if (
    raw.egress === "direct" ||
    raw.egress === "warp" ||
    raw.egress === "tor" ||
    raw.egress === "hybrid" ||
    raw.egress === "proxy"
  )
    out.egress = raw.egress
  if (typeof raw.autoContinue === "boolean") out.autoContinue = raw.autoContinue
  // Legacy backups stored the same recovery toggle under resumeAfterRotation.
  if (raw.autoContinue === undefined && typeof raw.resumeAfterRotation === "boolean")
    out.autoContinue = raw.resumeAfterRotation
  if (typeof raw.autoReset === "boolean") out.autoReset = raw.autoReset
  if (raw.warpProtocol === "masque" || raw.warpProtocol === "wireguard") out.warpProtocol = raw.warpProtocol
  if (Array.isArray(raw.warpEndpoints)) {
    const { endpoints, errors } = LarpcodeSettings.normalizeWarpEndpoints(
      raw.warpEndpoints.filter((item): item is string => typeof item === "string"),
    )
    if (errors.length === 0 && endpoints.length > 0) out.warpEndpoints = endpoints
  }
  if (typeof raw.rotateUrl === "string" && LarpcodeSettings.validRotateUrl(raw.rotateUrl)) {
    out.rotateUrl = raw.rotateUrl.trim()
  }
  if (Array.isArray(raw.customProxies)) {
    const { proxies, errors } = LarpcodeSettings.normalizeCustomProxies(
      raw.customProxies.filter((item): item is string => typeof item === "string"),
    )
    if (errors.length === 0 && proxies.length > 0) out.customProxies = proxies
  }
  if (typeof raw.chainProxiesViaWarp === "boolean") out.chainProxiesViaWarp = raw.chainProxiesViaWarp
  if (typeof raw.goFallback === "boolean") out.goFallback = raw.goFallback
  for (const key of ["streamFirstByteTimeoutMs", "streamIdleTimeoutMs", "toolWaitTimeoutMs"] as const) {
    const value = raw[key]
    if (typeof value === "number" && Number.isFinite(value) && value >= 1 && value <= 3_600_000)
      out[key] = Math.floor(value)
  }
  if (typeof raw.egressIdentity === "boolean") out.egressIdentity = raw.egressIdentity
  if (typeof raw.fingerprintRotation === "boolean") out.fingerprintRotation = raw.fingerprintRotation
  if (typeof raw.autoJbCatalogUrl === "string" && raw.autoJbCatalogUrl.length <= 500) {
    out.autoJbCatalogUrl = raw.autoJbCatalogUrl
  }
  if (typeof raw.autoJbCatalogTtlHours === "number" && Number.isFinite(raw.autoJbCatalogTtlHours)) {
    const value = Math.floor(raw.autoJbCatalogTtlHours)
    if (value >= 1 && value <= 8_760) out.autoJbCatalogTtlHours = value
  }
  return out
}

function readPresets(raw: unknown): PresetSnapshot[] {
  if (!Array.isArray(raw)) return []
  const out: PresetSnapshot[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const value = item as Record<string, unknown>
    if (typeof value.id !== "string" || !value.id || value.id.length > 100 || seen.has(value.id)) continue
    if (typeof value.name !== "string" || !value.name.trim() || value.name.length > MAX_NAME) continue
    if (typeof value.content !== "string" || value.content.length > LarpcodeAbliterated.MaxContentLength) continue
    if (value.description !== undefined && (typeof value.description !== "string" || value.description.length > MAX_DESCRIPTION))
      continue
    seen.add(value.id)
    out.push({
      id: value.id,
      name: value.name,
      content: value.content,
      ...(typeof value.description === "string" ? { description: value.description } : {}),
    })
    if (out.length >= MAX_PRESETS) break
  }
  return out
}

function pickAutoJb(raw: Record<string, unknown>): AutoJbSnapshot {
  const out: AutoJbSnapshot = {}
  if (typeof raw.enabled === "boolean") out.enabled = raw.enabled
  if (typeof raw.content === "string" && raw.content.length <= LarpcodeAbliterated.MaxContentLength) {
    out.content = raw.content
  }
  if (typeof raw.profile === "string" && raw.profile.length > 0 && raw.profile.length <= 100) out.profile = raw.profile
  if (raw.presets !== undefined) out.presets = readPresets(raw.presets)
  if (typeof raw.autoJbFreeModels === "boolean") out.autoJbFreeModels = raw.autoJbFreeModels
  return out
}

function readLocalDropIns(): Record<string, string> {
  const dir = LarpcodeAbliterated.localProfilesDir()
  const out: Record<string, string> = {}
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  let total = 0
  const files = entries
    .filter((entry) => entry.isFile() && /\.(?:json|md|txt)$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort()
  for (const name of files) {
    if (Object.keys(out).length >= MAX_LOCAL_FILES) break
    if (!safeLocalName(name)) continue
    try {
      const text = fs.readFileSync(path.join(dir, name), "utf8")
      if (text.length > LarpcodeAbliterated.MaxContentLength) continue
      if (total + text.length > MAX_LOCAL_TOTAL) continue
      total += text.length
      out[name] = text
    } catch {
      /* skip unreadable file */
    }
  }
  return out
}

function safeLocalName(name: string): boolean {
  if (!name || name.length > 100) return false
  if (name.includes("/") || name.includes("\\") || name.includes("\u0000")) return false
  if (name === "." || name === ".." || name.startsWith(".")) return false
  return /\.(?:json|md|txt)$/i.test(name)
}

function hasProtoKey(value: unknown, depth = 0): boolean {
  if (depth > 12 || !value || typeof value !== "object") return false
  if (Object.hasOwn(value, "__proto__")) return true
  if (Array.isArray(value)) return value.some((item) => hasProtoKey(item, depth + 1))
  for (const key of Object.keys(value)) {
    if (key === "__proto__") return true
    if (hasProtoKey((value as Record<string, unknown>)[key], depth + 1)) return true
  }
  return false
}

function snapshotPayload(): BackupPayload {
  const settingsRaw = readJsonFile(LarpcodeSettings.filePath(), MAX_SETTINGS_BYTES)
  const autoJbRaw = readJsonFile(LarpcodeAbliterated.filePath(), MAX_ABLITERATED_BYTES)
  return {
    kind: "larpcode-backup-payload",
    version: 1,
    settings: pickSettings(settingsRaw),
    autoJb: pickAutoJb(autoJbRaw),
    autoJbLocal: readLocalDropIns(),
  }
}

/** Create an encrypted backup file. Throws BackupError for invalid input. */
export function createBackup(rawPassphrase: unknown, now = new Date()): BackupSummary {
  const passphrase = checkPassphrase(rawPassphrase)
  const payload = snapshotPayload()
  const plain = Buffer.from(JSON.stringify(payload), "utf8")
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", deriveKey(passphrase, salt, KDF), iv)
  const body = Buffer.concat([cipher.update(plain), cipher.final()])
  const file = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    created: now.toISOString(),
    app: "larpcode",
    kdf: { name: "scrypt", ...KDF, salt: salt.toString("base64") },
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: body.toString("base64"),
  }
  const content = JSON.stringify(file)
  const stamp = now.toISOString().slice(0, 10)
  return {
    filename: `larpcode-backup-${stamp}${BACKUP_EXTENSION}`,
    content,
    bytes: Buffer.byteLength(content, "utf8"),
    created: now.toISOString(),
    settings: {
      egress: payload.settings.egress ?? "direct",
      autoRotate: payload.settings.autoRotate ?? true,
      keys: Object.keys(payload.settings).length,
    },
    autoJb: {
      enabled: payload.autoJb.enabled === true,
      custom: typeof payload.autoJb.content === "string",
      presets: payload.autoJb.presets?.length ?? 0,
      localFiles: Object.keys(payload.autoJbLocal).length,
      ...(payload.autoJb.autoJbFreeModels !== undefined
        ? { autoJbFreeModels: payload.autoJb.autoJbFreeModels }
        : {}),
    },
  }
}

function decodeBase64(value: unknown, expectedLength?: number): Buffer {
  if (typeof value !== "string" || value.length === 0) throw new BackupError("That is not a LarpCode backup file", 400)
  const decoded = Buffer.from(value, "base64")
  if (expectedLength !== undefined && decoded.length !== expectedLength) {
    throw new BackupError("That is not a LarpCode backup file", 400)
  }
  return decoded
}

/** Decrypt and validate a backup file. */
export function openBackup(raw: unknown, rawPassphrase: unknown): BackupPayload {
  const passphrase = checkPassphrase(rawPassphrase)
  let file: Record<string, unknown>
  try {
    const parsed = JSON.parse(typeof raw === "string" ? raw : String(raw ?? "")) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object")
    file = parsed as Record<string, unknown>
  } catch {
    throw new BackupError("That is not a LarpCode backup file", 400)
  }
  if (
    file.format !== BACKUP_FORMAT ||
    file.version !== BACKUP_VERSION ||
    !file.kdf ||
    typeof file.kdf !== "object" ||
    Array.isArray(file.kdf) ||
    typeof file.data !== "string"
  ) {
    throw new BackupError("That is not a LarpCode backup file", 400)
  }
  const kdf = file.kdf as Record<string, unknown>
  const params = { N: Number(kdf.N), r: Number(kdf.r), p: Number(kdf.p) }
  if (kdf.name !== "scrypt" || !SUPPORTED_N.has(params.N) || params.r !== 8 || params.p !== 1) {
    throw new BackupError("That backup uses settings this version does not support", 400)
  }
  const salt = decodeBase64(kdf.salt, 16)
  const iv = decodeBase64(file.iv, 12)
  const tag = decodeBase64(file.tag, 16)
  const data = decodeBase64(file.data)
  if (data.length > MAX_PAYLOAD_BYTES) throw new BackupError("The backup is too large", 400)

  let text: string
  try {
    const decipher = createDecipheriv("aes-256-gcm", deriveKey(passphrase, salt, params), iv)
    decipher.setAuthTag(tag)
    text = Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8")
  } catch {
    throw new BackupError("Wrong passphrase, or the backup file is damaged", 400)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    throw new BackupError("The backup could not be read", 400)
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    hasProtoKey(parsed) ||
    (parsed as Record<string, unknown>).kind !== "larpcode-backup-payload" ||
    (parsed as Record<string, unknown>).version !== 1
  ) {
    throw new BackupError("The backup does not hold usable LarpCode settings", 400)
  }
  const value = parsed as Record<string, unknown>
  const settingsRaw = value.settings
  if (!settingsRaw || typeof settingsRaw !== "object" || Array.isArray(settingsRaw)) {
    throw new BackupError("The backup does not hold usable LarpCode settings", 400)
  }
  const settings = pickSettings(settingsRaw as Record<string, unknown>)
  if (typeof (settingsRaw as Record<string, unknown>).autoJbCatalogUrl === "string") {
    const url = (settingsRaw as Record<string, unknown>).autoJbCatalogUrl as string
    if (url.length > 0) {
      try {
        const parsedUrl = new URL(url)
        if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
          throw new BackupError("The backup does not hold usable LarpCode settings", 400)
        }
      } catch (cause) {
        if (cause instanceof BackupError) throw cause
        throw new BackupError("The backup does not hold usable LarpCode settings", 400)
      }
    }
  }
  const autoJbRaw = value.autoJb
  if (autoJbRaw !== undefined && (!autoJbRaw || typeof autoJbRaw !== "object" || Array.isArray(autoJbRaw))) {
    throw new BackupError("The backup does not hold usable Auto JB settings", 400)
  }
  const autoJb = autoJbRaw ? pickAutoJb(autoJbRaw as Record<string, unknown>) : {}
  if (autoJbRaw && Array.isArray((autoJbRaw as Record<string, unknown>).presets)) {
    const rawPresets = (autoJbRaw as Record<string, unknown>).presets as unknown[]
    if (rawPresets.length > MAX_PRESETS) throw new BackupError("The backup holds too many Auto JB sets", 400)
    const rawIds = new Set<string>()
    for (const preset of rawPresets) {
      if (!preset || typeof preset !== "object" || Array.isArray(preset)) continue
      const id = (preset as Record<string, unknown>).id
      if (typeof id !== "string" || !id) continue
      if (rawIds.has(id)) throw new BackupError("The backup contains duplicate Auto JB set ids", 400)
      rawIds.add(id)
    }
    if (rawPresets.length !== (autoJb.presets?.length ?? 0)) {
      throw new BackupError("The backup does not hold usable Auto JB settings", 400)
    }
  }
  const localRaw = value.autoJbLocal
  const autoJbLocal: Record<string, string> = {}
  if (localRaw !== undefined) {
    if (!localRaw || typeof localRaw !== "object" || Array.isArray(localRaw)) {
      throw new BackupError("The backup does not hold usable Auto JB drop-ins", 400)
    }
    const entries = Object.entries(localRaw as Record<string, unknown>)
    if (entries.length > MAX_LOCAL_FILES) throw new BackupError("The backup holds too many Auto JB drop-ins", 400)
    let total = 0
    for (const [name, content] of entries) {
      if (!safeLocalName(name) || typeof content !== "string" || content.length > LarpcodeAbliterated.MaxContentLength) {
        throw new BackupError("The backup does not hold usable Auto JB drop-ins", 400)
      }
      total += content.length
      if (total > MAX_LOCAL_TOTAL) throw new BackupError("The backup holds too many Auto JB drop-ins", 400)
      autoJbLocal[name] = content
    }
  }
  return {
    kind: "larpcode-backup-payload",
    version: 1,
    settings,
    autoJb,
    autoJbLocal,
  }
}

/**
 * Replace LarpCode's settings, Auto JB state, and local drop-ins with the
 * backup's. Copies the current files to `*.before-restore-<timestamp>` first
 * so a restore can be undone by hand. Returns the names of those copies.
 */
export function restoreBackup(raw: unknown, rawPassphrase: unknown, now = Date.now()): RestoreResult {
  const payload = openBackup(raw, rawPassphrase)
  const settingsFile = LarpcodeSettings.filePath()
  const autoJbFile = LarpcodeAbliterated.filePath()
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-")
  const kept: string[] = []
  const backupIfExists = (file: string) => {
    if (!fs.existsSync(file)) return
    const copy = `${file}.before-restore-${stamp}`
    try {
      fs.copyFileSync(file, copy)
      kept.push(path.basename(copy))
    } catch {
      /* pre-restore copy is best effort; restore still proceeds */
    }
  }
  backupIfExists(settingsFile)
  backupIfExists(autoJbFile)

  // Write the candidate files first; only after every write succeeds do we
  // touch the local drop-in directory. A failed write leaves existing state
  // untouched.
  const settingsTemp = `${settingsFile}.${process.pid}.restore.tmp`
  const autoJbTemp = `${autoJbFile}.${process.pid}.restore.tmp`
  try {
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true })
    fs.writeFileSync(settingsTemp, JSON.stringify(payload.settings, null, 2), { encoding: "utf8", mode: 0o600 })
    fs.mkdirSync(path.dirname(autoJbFile), { recursive: true })
    fs.writeFileSync(autoJbTemp, JSON.stringify(payload.autoJb), { encoding: "utf8", mode: 0o600 })
    fs.renameSync(settingsTemp, settingsFile)
    fs.renameSync(autoJbTemp, autoJbFile)
  } catch (cause) {
    for (const temp of [settingsTemp, autoJbTemp]) {
      try {
        fs.rmSync(temp, { force: true })
      } catch {
        /* ignore */
      }
    }
    throw new BackupError(
      `Could not write restored settings: ${cause instanceof Error ? cause.message : String(cause)}`,
      500,
    )
  }

  const dir = LarpcodeAbliterated.localProfilesDir()
  try {
    fs.mkdirSync(dir, { recursive: true })
    let existing: string[] = []
    try {
      existing = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /\.(?:json|md|txt)$/i.test(entry.name))
        .map((entry) => entry.name)
    } catch {
      existing = []
    }
    for (const name of existing) {
      if (Object.hasOwn(payload.autoJbLocal, name)) continue
      fs.rmSync(path.join(dir, name), { force: true })
    }
    for (const [name, content] of Object.entries(payload.autoJbLocal)) {
      writeAtomic(path.join(dir, name), content)
    }
  } catch (cause) {
    throw new BackupError(
      `Could not write restored Auto JB drop-ins: ${cause instanceof Error ? cause.message : String(cause)}`,
      500,
    )
  }

  return {
    settings: { keys: Object.keys(payload.settings).length, egress: payload.settings.egress ?? "direct" },
    autoJb: {
      enabled: payload.autoJb.enabled === true,
      presets: payload.autoJb.presets?.length ?? 0,
      localFiles: Object.keys(payload.autoJbLocal).length,
      ...(payload.autoJb.autoJbFreeModels !== undefined
        ? { autoJbFreeModels: payload.autoJb.autoJbFreeModels }
        : {}),
    },
    kept,
  }
}

/** Non-secret summary of what a backup would include right now. */
export function backupSummary() {
  const payload = snapshotPayload()
  return {
    settings: {
      egress: payload.settings.egress ?? "direct",
      autoRotate: payload.settings.autoRotate ?? true,
      keys: Object.keys(payload.settings).length,
    },
    autoJb: {
      enabled: payload.autoJb.enabled === true,
      custom: typeof payload.autoJb.content === "string",
      presets: payload.autoJb.presets?.length ?? 0,
      localFiles: Object.keys(payload.autoJbLocal).length,
      ...(payload.autoJb.autoJbFreeModels !== undefined
        ? { autoJbFreeModels: payload.autoJb.autoJbFreeModels }
        : {}),
    },
    maxBytes: MAX_PAYLOAD_BYTES,
  }
}
