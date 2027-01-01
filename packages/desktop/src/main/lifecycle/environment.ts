import { existsSync } from "node:fs"
import { access, unlink } from "node:fs/promises"
import http from "node:http"
import { getCACertificates, setDefaultCACertificates } from "node:tls"
import { app, shell } from "electron"
import { Effect, Path } from "effect"
import { APP_USER_MODEL_ID } from "../constants"
import { resolveIconPath } from "../icons"
import { isCollidingDevShortcut, isStaleAppShortcut } from "../identity"
import { DesktopPaths } from "../paths"
import { getUserShell, loadShellEnv } from "../service/shell-env"
import { registerRendererProtocol, setDockIcon, setProtocolReporter } from "../windows"
import { scoped } from "../native/logging"
import { applySpellcheck, spellcheckMenuItems } from "../native/spellcheck"
import { nativeT } from "../native/translations"
import { mergeShellEnvironment } from "./xdg-roots"

// electron-context-menu attaches to every existing and future window, so it can load once the first
// window is up instead of holding up startup with its dependency tree.
export const installContextMenu = Effect.gen(function* () {
  const { default: contextMenu } = yield* Effect.promise(() => import("electron-context-menu"))
  contextMenu({
    showSaveImageAs: true,
    showLookUpSelection: false,
    showSearchWithGoogle: false,
    // Getters, because electron-context-menu reads the labels each time the menu opens.
    labels: {
      get cut() {
        return nativeT("desktop.menu.cut")
      },
      get copy() {
        return nativeT("desktop.menu.copy")
      },
      get paste() {
        return nativeT("desktop.menu.paste")
      },
      get selectAll() {
        return nativeT("desktop.menu.selectAll")
      },
    },
    append: (_actions, params) => (params.isEditable ? spellcheckMenuItems() : []),
  })
})

export const prepareApplicationEnvironment = Effect.gen(function* () {
  yield* loadSystemCertificates
  yield* loadProxyEnvironment
})

export const preferApplicationEnvironment = Effect.gen(function* () {
  const shell = process.platform === "win32" ? null : getUserShell()
  const shellEnv = shell ? yield* loadShellEnv(shell) : null
  yield* Effect.sync(() => {
    // LarpCode's own roots (set by configureApplication before ready) must
    // survive the shell merge on every platform; otherwise the sidecar can
    // register in OpenCode's state directory and contend for OpenCode's port.
    mergeShellEnvironment(process.env, shellEnv)
    Object.assign(process.env, {
      OPENCODE_EXPERIMENTAL_ICON_DISCOVERY: "true",
      OPENCODE_EXPERIMENTAL_FILEWATCHER: "true",
      OPENCODE_CLIENT: "desktop",
    })
  })
})

export const prepareDesktop = Effect.gen(function* () {
  const path = yield* Path.Path
  const paths = yield* DesktopPaths.resolve

  if (app.isPackaged || process.env.OPENCODE_DESKTOP_DISABLE_PROTOCOL_REGISTRATION !== "1")
    app.setAsDefaultProtocolClient("opencode")
  const runFork = Effect.runForkWith(yield* Effect.context())
  setProtocolReporter((level, message, data) =>
    runFork(scoped("protocol", level === "error" ? Effect.logError(message, data) : Effect.logWarning(message, data))),
  )
  registerRendererProtocol(paths.rendererRoot)
  setDockIcon(path, paths)
  applySpellcheck()
  yield* removeCollidingDevShortcut
  yield* cleanStaleLarpcodeShortcuts
})

// Earlier unpackaged dev runs shared `ai.opencode.desktop.dev`, so Electron's Windows toast
// activator wrote a Start Menu `Electron.lnk` that shadows the installed LarpCode Dev shortcut and
// routes notification clicks to bare `electron.exe`. Remove it if it still claims this channel's AUMID.
const removeCollidingDevShortcut = Effect.gen(function* () {
  if (process.platform !== "win32" || !app.isPackaged) return

  const path = yield* Path.Path

  const shortcutPath = path.join(
    app.getPath("appData"),
    "Microsoft",
    "Windows",
    "Start Menu",
    "Programs",
    "Electron.lnk",
  )

  const exists = yield* Effect.tryPromise(() => access(shortcutPath)).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  )

  if (!exists) return

  const shortcut = yield* Effect.try(() => shell.readShortcutLink(shortcutPath)).pipe(
    Effect.orElseSucceed(() => undefined),
  )

  if (!shortcut || !isCollidingDevShortcut(shortcut, APP_USER_MODEL_ID, process.execPath)) return

  yield* Effect.tryPromise(() => unlink(shortcutPath)).pipe(
    Effect.andThen(
      Effect.logInfo("removed colliding Electron Start Menu shortcut", {
        shortcutPath,
        target: shortcut.target,
        appUserModelID: APP_USER_MODEL_ID,
      }),
    ),
    Effect.catch((error) => Effect.logWarning("failed to remove colliding Electron Start Menu shortcut", { error })),
  )
})

// Remove/repair old LarpCode shortcuts that still claim this channel's AUMID
// but point at an outdated executable (for example an unpacked dist/ LarpCode.exe
// left behind before installing the custom Inno build). Start Menu's proper
// shortcut is owned by the installer under Programs\LarpCode, so a stale root
// LarpCode.lnk is removed; a stale Desktop shortcut is repointed in place.
const cleanStaleLarpcodeShortcuts = Effect.gen(function* () {
  if (process.platform !== "win32") return
  const path = yield* Path.Path
  const appPath = app.getAppPath()
  const launcher =
    path.basename(appPath).toLowerCase() === "desktop-pkg"
      ? (() => {
          const candidate = path.join(path.dirname(appPath), "shortcuts", "LarpCode.vbs")
          return existsSync(candidate) ? candidate : undefined
        })()
      : undefined
  const validTargets = [process.execPath, ...(launcher ? [launcher] : [])]
  const startMenuShortcut = path.join(
    app.getPath("appData"),
    "Microsoft",
    "Windows",
    "Start Menu",
    "Programs",
    "LarpCode.lnk",
  )
  const desktopShortcut = path.join(app.getPath("desktop"), "LarpCode.lnk")
  const icon = resolveIconPath(path.join(appPath, "resources", "icons"), "icon.ico")
  const repairTarget = launcher ?? process.execPath

  for (const entry of [
    { file: startMenuShortcut, repair: false },
    { file: desktopShortcut, repair: true },
  ]) {
    const exists = yield* Effect.tryPromise(() => access(entry.file)).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    )
    if (!exists) continue

    const shortcut = yield* Effect.try(() => shell.readShortcutLink(entry.file)).pipe(
      Effect.orElseSucceed(() => undefined),
    )
    if (!shortcut || !isStaleAppShortcut(shortcut, APP_USER_MODEL_ID, validTargets)) continue

    if (entry.repair) {
      yield* Effect.try(() =>
        shell.writeShortcutLink(entry.file, "update", {
          target: repairTarget,
          icon: existsSync(icon) ? icon : process.execPath,
          iconIndex: 0,
          appUserModelId: APP_USER_MODEL_ID,
        }),
      ).pipe(
        Effect.andThen(
          Effect.logInfo("repaired stale LarpCode shortcut", {
            shortcutPath: entry.file,
            previousTarget: shortcut.target,
            target: repairTarget,
          }),
        ),
        Effect.catch((error) => Effect.logWarning("failed to repair stale LarpCode shortcut", { error })),
      )
      continue
    }

    yield* Effect.tryPromise(() => unlink(entry.file)).pipe(
      Effect.andThen(
        Effect.logInfo("removed stale LarpCode shortcut", {
          shortcutPath: entry.file,
          target: shortcut.target,
          appUserModelID: APP_USER_MODEL_ID,
        }),
      ),
      Effect.catch((error) => Effect.logWarning("failed to remove stale LarpCode shortcut", { error })),
    )
  }
})

export const loadProxyEnvironment = Effect.gen(function* () {
  yield* Effect.try(() => {
    ensureLoopbackNoProxy()
    // SAFETY: Electron 41.2 ships a Node with http.setGlobalProxyFromEnv, which the current @types/node lacks.
    const proxyAwareHttp = http as typeof http & { setGlobalProxyFromEnv(): void }
    proxyAwareHttp.setGlobalProxyFromEnv()
  }).pipe(Effect.catch((error) => Effect.logWarning("failed to load proxy environment", { error })))
})

const loadSystemCertificates = Effect.try({
  try: () => {
    setDefaultCACertificates([...new Set([...getCACertificates("default"), ...getCACertificates("system")])])
  },
  catch: (error) => error,
}).pipe(Effect.catch((error) => Effect.logWarning("failed to load system certificates", { error })))

// Bun reads lowercase `no_proxy` alone whenever it is set, so both spellings get the same merged list.
function ensureLoopbackNoProxy() {
  const noProxy = [
    ...new Set(
      [process.env.NO_PROXY, process.env.no_proxy, "127.0.0.1,localhost,::1"].flatMap((value) =>
        (value ?? "").split(",").flatMap((entry) => entry.trim() || []),
      ),
    ),
  ].join(",")

  process.env.NO_PROXY = noProxy
  process.env.no_proxy = noProxy
}
