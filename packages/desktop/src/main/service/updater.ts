// LarpCode in-app auto-updater.
//
// Polls the public GitHub release feed for `update.json`, downloads the Inno
// Setup installer to %TEMP%, verifies its sha256, and surfaces an update action
// in the titlebar/About via the renderer. Clicking "Install update" closes the
// app and launches the installer with /SILENT /SUPPRESSMSGBOXES
// /CLOSEAPPLICATIONS /FORCECLOSEAPPLICATIONS so the running electron is killed,
// files replaced, and the new version relaunched automatically.
//
// Security properties:
// - The feed is public and unauthenticated. No license key or machine id
//   leaves the app while checking for updates.
// - The feed must be a bounded JSON object with a plain semver version, a
//   release-asset URL from the pinned Tazmyan/LarpCode GitHub repository, and a
//   64-hex sha256.
// - Redirects are only followed to github.com / githubusercontent.com hosts.
// - The feed and installer are size-capped; the installer streams to a temp
//   file, is hashed while it downloads, and is only renamed into place after
//   the checksum and PE header match.
// - The installer is verified again before spawn; spawn errors and early
//   non-zero exits are reported instead of quitting the app silently.
// - Only an https URL is accepted from the feed.
//
// What this does NOT do:
// - No delta / block-diff updates (electron-updater supports those; we
//   don't need them for a <400 MB payload, every few weeks).
// - No scheduled auto-install without user consent. The user clicks install.
//   We never run the installer silently in the background.

import { app, BrowserWindow, dialog, ipcMain, session } from "electron"
import crypto from "node:crypto"
import { spawn } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { nativeT } from "../native/translations"
import { VERSION } from "../constants"
import {
  INSTALLER_ARGS,
  MAX_FEED_BYTES,
  MAX_INSTALLER_BYTES,
  MIN_INSTALLER_BYTES,
  UPDATE_FEED,
  compareVersions,
  hasPeHeader,
  installerFileName,
  isTrustedResponseUrl,
  parseUpdateFeed,
  readBytesLimited,
  type UpdateMeta,
} from "./updater-feed"

const POLL_INITIAL_DELAY_MS = 30_000
const POLL_INTERVAL_MS = 6 * 60 * 60 * 1000
const FETCH_TIMEOUT_MS = 10_000
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000
const INSTALLER_START_GRACE_MS = 1_500

type UpdateFailure = {
  readonly code:
    | "feedRequest"
    | "feedHttp"
    | "feedRedirect"
    | "feedInvalid"
    | "downloadRequest"
    | "downloadHttp"
    | "downloadRedirect"
    | "downloadSize"
    | "downloadFailed"
    | "downloadHash"
    | "installerInvalid"
    | "installerHash"
    | "installerMissing"
    | "startFailed"
    | "noUpdate"
  readonly detail?: string
}

export type CheckOutcome =
  | { readonly ok: true; readonly available: false; readonly currentVersion: string; readonly latestVersion?: string }
  | { readonly ok: true; readonly available: true; readonly version: string }
  | { readonly ok: false; readonly failure: UpdateFailure }

type DownloadOutcome =
  | { readonly ok: true; readonly installerPath: string }
  | { readonly ok: false; readonly failure: UpdateFailure }

type ReadyUpdate = {
  meta: UpdateMeta
  installerPath: string
}

export type UpdateCheckResult = {
  readonly ok: boolean
  readonly available: boolean
  readonly currentVersion: string
  readonly version?: string
  readonly latestVersion?: string
  readonly error?: string
}

let currentUpdate: ReadyUpdate | undefined
let pollTimer: NodeJS.Timeout | undefined
let initialTimer: NodeJS.Timeout | undefined
let checkInFlight: Promise<CheckOutcome> | undefined

function failureMessage(failure: UpdateFailure): string {
  switch (failure.code) {
    case "noUpdate":
      return nativeT("desktop.update.error.noUpdate")
    case "installerMissing":
      return nativeT("desktop.update.error.installerMissing")
    case "startFailed":
      return nativeT("desktop.update.error.startFailed", { error: failure.detail ?? "" })
    case "feedHttp":
      return nativeT("desktop.update.error.feedHttp", { detail: failure.detail ?? "" })
    case "feedInvalid":
      return nativeT("desktop.update.error.feedInvalid", { detail: failure.detail ?? "" })
    case "downloadHttp":
      return nativeT("desktop.update.error.downloadHttp", { detail: failure.detail ?? "" })
    case "downloadHash":
      return nativeT("desktop.update.error.downloadChecksum")
    case "installerInvalid":
    case "installerHash":
      return nativeT("desktop.update.error.installerInvalid")
    case "feedRequest":
    case "feedRedirect":
    case "downloadRequest":
    case "downloadRedirect":
    case "downloadSize":
    case "downloadFailed":
      return nativeT("desktop.update.error.checkFailed", { detail: failure.detail ?? failure.code })
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECTS = 5

/**
 * Follow GitHub release redirects manually so every hop, not only the final
 * response URL, is checked against the trusted host allowlist.
 */
async function fetchTrusted(
  url: string,
  init: { signal: AbortSignal; headers?: Record<string, string> },
): Promise<{ ok: true; response: Response } | { ok: false; detail: string }> {
  let current = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    // Use the app session so the desktop's WARP fail-closed/proxy lifecycle
    // applies to updater traffic too. Node's global fetch bypasses it.
    const response = await session.defaultSession.fetch(current, { ...init, redirect: "manual" })
    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get("location")
      await response.body?.cancel().catch(() => undefined)
      if (!location) return { ok: false, detail: "redirect without a Location header" }
      const next = new URL(location, current).toString()
      if (!isTrustedResponseUrl(next)) return { ok: false, detail: `untrusted redirect target ${next}` }
      current = next
      continue
    }
    if (!response.url || !isTrustedResponseUrl(response.url)) {
      return { ok: false, detail: response.url || "missing final URL" }
    }
    return { ok: true, response }
  }
  return { ok: false, detail: "too many redirects" }
}

async function fetchLatest(): Promise<{ ok: true; meta: UpdateMeta } | { ok: false; failure: UpdateFailure }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const fetched = await fetchTrusted(UPDATE_FEED, {
      signal: controller.signal,
      headers: { "cache-control": "no-store" },
    })
    if (!fetched.ok) {
      return { ok: false, failure: { code: "feedRedirect", detail: fetched.detail } }
    }
    const resp = fetched.response
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => undefined)
      return { ok: false, failure: { code: "feedHttp", detail: `HTTP ${resp.status}` } }
    }
    const body = await readBytesLimited(resp, MAX_FEED_BYTES)
    if (!body.ok) {
      return { ok: false, failure: { code: "feedInvalid", detail: body.detail } }
    }
    const parsed = parseUpdateFeed(new TextDecoder().decode(body.bytes))
    if (!parsed.ok) return { ok: false, failure: { code: "feedInvalid", detail: parsed.detail } }
    return { ok: true, meta: parsed.meta }
  } catch (error) {
    return {
      ok: false,
      failure: { code: "feedRequest", detail: error instanceof Error ? error.message : String(error) },
    }
  } finally {
    clearTimeout(timer)
  }
}

async function sha256File(file: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const hash = crypto.createHash("sha256")
    const stream = fs.createReadStream(file)
    stream.on("data", (chunk) => hash.update(chunk))
    stream.on("error", () => resolve(undefined))
    stream.on("end", () => resolve(hash.digest("hex")))
  })
}

async function verifyInstallerFile(meta: UpdateMeta, file: string): Promise<UpdateFailure | undefined> {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size < MIN_INSTALLER_BYTES || stat.size > MAX_INSTALLER_BYTES) {
      return { code: "installerInvalid", detail: "unexpected installer size" }
    }
    const handle = fs.openSync(file, "r")
    try {
      const header = Buffer.alloc(2)
      const read = fs.readSync(handle, header, 0, 2, 0)
      if (read !== 2 || !hasPeHeader(header)) {
        return { code: "installerInvalid", detail: "missing executable header" }
      }
    } finally {
      fs.closeSync(handle)
    }
    const actual = await sha256File(file)
    if (!actual || actual !== meta.sha256) {
      return { code: "installerHash" }
    }
    return undefined
  } catch (error) {
    return { code: "installerInvalid", detail: error instanceof Error ? error.message : String(error) }
  }
}

async function downloadVerify(meta: UpdateMeta): Promise<DownloadOutcome> {
  const dir = path.join(os.tmpdir(), "larpcode-update")
  try {
    fs.mkdirSync(dir, { recursive: true })
  } catch (error) {
    return {
      ok: false,
      failure: { code: "downloadFailed", detail: error instanceof Error ? error.message : String(error) },
    }
  }
  // Fresh filename per version so a failed previous download doesn't leave a
  // stale file that passes the sha check later for the wrong version string.
  const dest = path.join(dir, installerFileName(meta.version))

  if (fs.existsSync(dest)) {
    const existingFailure = await verifyInstallerFile(meta, dest)
    if (!existingFailure) return { ok: true, installerPath: dest }
    try {
      fs.unlinkSync(dest)
    } catch {
      /* fall through to a fresh temp filename */
    }
  }

  const temp = `${dest}.part-${process.pid}-${Date.now()}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS)
  let fd: number | undefined
  try {
    const fetched = await fetchTrusted(meta.url, { signal: controller.signal })
    if (!fetched.ok) {
      return { ok: false, failure: { code: "downloadRedirect", detail: fetched.detail } }
    }
    const resp = fetched.response
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => undefined)
      return { ok: false, failure: { code: "downloadHttp", detail: `HTTP ${resp.status}` } }
    }
    const declared = Number(resp.headers.get("content-length"))
    if (Number.isFinite(declared) && declared > MAX_INSTALLER_BYTES) {
      await resp.body?.cancel().catch(() => undefined)
      return { ok: false, failure: { code: "downloadSize", detail: `exceeds ${MAX_INSTALLER_BYTES} bytes` } }
    }
    if (!resp.body) {
      return { ok: false, failure: { code: "downloadFailed", detail: "response has no body" } }
    }
    fd = fs.openSync(temp, "wx", 0o755)
    const hash = crypto.createHash("sha256")
    const reader = resp.body.getReader()
    let total = 0
    let header = Buffer.alloc(0)
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > MAX_INSTALLER_BYTES) {
        await reader.cancel().catch(() => undefined)
        return { ok: false, failure: { code: "downloadSize", detail: `exceeds ${MAX_INSTALLER_BYTES} bytes` } }
      }
      const chunk = Buffer.from(value)
      hash.update(chunk)
      fs.writeSync(fd, chunk)
      if (header.length < 2) header = Buffer.concat([header, chunk.subarray(0, 2 - header.length)])
    }
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    if (total < MIN_INSTALLER_BYTES) {
      return { ok: false, failure: { code: "downloadSize", detail: `only ${total} bytes` } }
    }
    if (!hasPeHeader(header)) {
      return { ok: false, failure: { code: "installerInvalid", detail: "missing executable header" } }
    }
    if (hash.digest("hex") !== meta.sha256) {
      // Do NOT persist a corrupt or tampered installer to disk.
      return { ok: false, failure: { code: "downloadHash" } }
    }
    fs.renameSync(temp, dest)
    return { ok: true, installerPath: dest }
  } catch (error) {
    return {
      ok: false,
      failure: { code: "downloadRequest", detail: error instanceof Error ? error.message : String(error) },
    }
  } finally {
    clearTimeout(timer)
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        /* already closed */
      }
    }
    if (fs.existsSync(temp)) {
      try {
        fs.unlinkSync(temp)
      } catch {
        /* best-effort cleanup */
      }
    }
  }
}

function notifyRenderer(meta: UpdateMeta): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    try {
      // Only the version crosses into the renderer.
      win.webContents.send("larpcode:update-ready", { version: meta.version })
    } catch {
      /* best-effort */
    }
  }
}

async function runUpdateCheck(): Promise<CheckOutcome> {
  const fetched = await fetchLatest()
  if (!fetched.ok) return { ok: false, failure: fetched.failure }
  const meta = fetched.meta
  const comparison = compareVersions(meta.version, VERSION)
  if (comparison === undefined) {
    return { ok: false, failure: { code: "feedInvalid", detail: "current or feed version is invalid" } }
  }
  if (comparison <= 0) {
    return { ok: true, available: false, currentVersion: VERSION, latestVersion: meta.version }
  }
  // Skip downloading if this exact version is already downloaded and valid.
  if (currentUpdate && currentUpdate.meta.version === meta.version) {
    if (!(await verifyInstallerFile(meta, currentUpdate.installerPath))) {
      notifyRenderer(currentUpdate.meta)
      return { ok: true, available: true, version: meta.version }
    }
    currentUpdate = undefined
  }
  const downloaded = await downloadVerify(meta)
  if (!downloaded.ok) return { ok: false, failure: downloaded.failure }
  currentUpdate = { meta, installerPath: downloaded.installerPath }
  notifyRenderer(meta)
  return { ok: true, available: true, version: meta.version }
}

export function checkForUpdate(): Promise<CheckOutcome> {
  if (!checkInFlight) {
    checkInFlight = runUpdateCheck().finally(() => {
      checkInFlight = undefined
    })
  }
  return checkInFlight
}

async function tryUpdateCheck(): Promise<void> {
  await checkForUpdate()
}

function toPublicResult(outcome: CheckOutcome): UpdateCheckResult {
  if (!outcome.ok) {
    return {
      ok: false,
      available: false,
      currentVersion: VERSION,
      error: failureMessage(outcome.failure),
    }
  }
  if (!outcome.available) {
    return {
      ok: true,
      available: false,
      currentVersion: outcome.currentVersion,
      latestVersion: outcome.latestVersion,
    }
  }
  return { ok: true, available: true, currentVersion: VERSION, version: outcome.version }
}

// Called once at app.whenReady. Sets up the poll loop and the
// renderer-facing IPC.
export function registerUpdater(): void {
  // Guard against double-registration — hot-reload / re-entrant boots.
  try {
    ipcMain.removeHandler("larpcode:update-install")
    ipcMain.removeHandler("larpcode:update-status")
    ipcMain.removeHandler("larpcode:update-check")
    ipcMain.removeHandler("larpcode:update-confirm")
    ipcMain.removeHandler("larpcode:app-version")
  } catch {
    /* no prior */
  }
  if (initialTimer) clearTimeout(initialTimer)
  if (pollTimer) clearInterval(pollTimer)

  initialTimer = setTimeout(() => {
    void tryUpdateCheck().catch(() => undefined)
  }, POLL_INITIAL_DELAY_MS)

  pollTimer = setInterval(() => {
    void tryUpdateCheck().catch(() => undefined)
  }, POLL_INTERVAL_MS)

  ipcMain.handle("larpcode:update-status", async () => {
    if (!currentUpdate) return { ready: false }
    const failure = await verifyInstallerFile(currentUpdate.meta, currentUpdate.installerPath)
    if (failure) {
      currentUpdate = undefined
      return { ready: false }
    }
    return { ready: true, version: currentUpdate.meta.version }
  })

  ipcMain.handle("larpcode:update-check", async () => toPublicResult(await checkForUpdate()))

  // Native confirm dialog. Renderer used to call window.confirm() which is
  // suppressed in sandboxed Chromium contexts under some Electron builds —
  // the dialog never showed, confirm() returned false, the install silently
  // didn't fire. Delivering the prompt through dialog.showMessageBox from
  // main sidesteps the sandbox entirely and always works.
  ipcMain.handle(
    "larpcode:update-confirm",
    async (_, info: { version?: string }) => {
      const version = info?.version || currentUpdate?.meta.version
      if (!version) return { ok: false }
      const r = await dialog.showMessageBox({
        type: "question",
        title: nativeT("desktop.update.title"),
        message: nativeT("desktop.update.message", { version }),
        detail: nativeT("desktop.update.detail"),
        buttons: [nativeT("desktop.update.install"), nativeT("desktop.update.later")],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      })
      return { ok: r.response === 0 }
    },
  )

  // Exposed to the renderer via preload. Shown in the sidebar footer and About.
  ipcMain.handle("larpcode:app-version", async () => VERSION)

  ipcMain.handle("larpcode:update-install", async () => {
    if (!currentUpdate) {
      return { ok: false, message: nativeT("desktop.update.error.noUpdate") }
    }
    const ready = currentUpdate
    // Re-verify right before spawn: antivirus quarantine, partial deletion, or
    // tampering after download must fail here instead of launching anything.
    const verification = await verifyInstallerFile(ready.meta, ready.installerPath)
    if (verification) {
      currentUpdate = undefined
      return { ok: false, message: failureMessage(verification) }
    }

    // Launch the Inno Setup installer. Inno's Restart Manager flags plus the
    // installer's own per-root process kill release file locks before [Files].
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(ready.installerPath, [...INSTALLER_ARGS], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      })
    } catch (e) {
      return {
        ok: false,
        message: nativeT("desktop.update.error.startFailed", { error: (e as Error).message }),
      }
    }
    const early = await new Promise<
      | { readonly kind: "started" }
      | { readonly kind: "error"; readonly message: string }
      | { readonly kind: "exit"; readonly code: number | null; readonly signal: NodeJS.Signals | null }
    >((resolve) => {
      let settled = false
      const finish = (result: { kind: "started" } | { kind: "error"; message: string } | { kind: "exit"; code: number | null; signal: NodeJS.Signals | null }) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      }
      const timer = setTimeout(() => finish({ kind: "started" }), INSTALLER_START_GRACE_MS)
      child.once("error", (cause) => finish({ kind: "error", message: cause.message }))
      child.once("exit", (code, signal) => finish({ kind: "exit", code, signal }))
    })
    if (early.kind === "error") {
      return {
        ok: false,
        message: nativeT("desktop.update.error.startFailed", { error: early.message }),
      }
    }
    if (early.kind === "exit" && early.code !== 0) {
      const detail = early.code !== null ? `exit code ${early.code}` : `signal ${early.signal ?? "unknown"}`
      return {
        ok: false,
        message: nativeT("desktop.update.error.startFailed", { error: detail }),
      }
    }
    child.unref()

    // The per-user installer only kills processes under its own install root,
    // so the running app has to close itself. No UAC broker sits in between.
    currentUpdate = undefined
    setTimeout(() => app.quit(), 1200)
    return { ok: true }
  })

  app.once("will-quit", () => {
    if (initialTimer) clearTimeout(initialTimer)
    if (pollTimer) clearInterval(pollTimer)
  })
}
