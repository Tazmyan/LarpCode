import { existsSync } from "node:fs"
import path from "node:path"
import { app } from "electron"
import { APP_NAME, APP_USER_MODEL_ID } from "./constants"

/**
 * Resolve the packaged resources/icons directory across all LarpCode layouts:
 * electron-builder (extraResources -> resources/icons), the custom Inno install
 * (desktop-pkg/resources/icons), and development (packages/desktop/resources/icons).
 */
export function resolveIconsDir(developmentFallback: string): string {
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, "icons") : undefined,
    path.join(app.getAppPath(), "resources", "icons"),
    developmentFallback,
  ].filter((dir): dir is string => Boolean(dir))
  return candidates.find((dir) => existsSync(dir)) ?? developmentFallback
}

export function resolveIconPath(developmentFallback: string, fileName: string): string {
  return path.join(resolveIconsDir(developmentFallback), fileName)
}

/**
 * Register Windows taskbar/Jump List relaunch metadata for a window. Without
 * this a pinned or relaunched entry can fall back to the Electron host exe's
 * icon and display name instead of LarpCode's.
 */
export function applyWindowAppDetails(win: Electron.BrowserWindow, developmentFallback: string): void {
  if (process.platform !== "win32") return
  try {
    const resolved = resolveIconPath(developmentFallback, "icon.ico")
    const appIconPath = existsSync(resolved) ? resolved : process.execPath
    const quote = (value: string) => `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`
    const relaunchCommand = process.defaultApp
      ? `${quote(process.execPath)} ${quote(app.getAppPath())}`
      : quote(process.execPath)
    win.setAppDetails({
      appId: APP_USER_MODEL_ID,
      appIconPath,
      appIconIndex: 0,
      relaunchCommand,
      relaunchDisplayName: APP_NAME,
    })
  } catch {
    /* Older Windows/Electron builds may not support shell app details. */
  }
}
