import path from "node:path"

export type Channel = "local" | "dev" | "beta" | "prod"

// LarpCode branding: installed builds are LarpCode; unpackaged runs stay
// "LarpCode Dev" so dev and installed installs keep separate userData.
const appNames: Record<Channel, string> = {
  local: "LarpCode Dev",
  dev: "LarpCode Dev",
  beta: "LarpCode Beta",
  prod: "LarpCode",
}

const appIDs: Record<Channel, string> = {
  local: "ai.larpcode.desktop.dev",
  dev: "ai.larpcode.desktop.dev",
  beta: "ai.larpcode.desktop.beta",
  prod: "ai.larpcode.desktop",
}

// Unpackaged dev runs keep the dev profile directory (`appID`), but use a separate Windows
// AppUserModelID: Electron writes a Start Menu `Electron.lnk` with the active AUMID on the first
// toast, which would otherwise shadow the installed LarpCode Dev shortcut and route its toast
// clicks to bare `electron.exe`.
const LOCAL_APP_USER_MODEL_ID = "ai.larpcode.desktop.local"

export function resolveIdentity(channel: Channel, packaged: boolean) {
  return {
    appName: packaged ? appNames[channel] : "LarpCode Dev",
    appID: packaged ? appIDs[channel] : "ai.larpcode.desktop.dev",
    appUserModelID: packaged ? appIDs[channel] : LOCAL_APP_USER_MODEL_ID,
  }
}

export function isCollidingDevShortcut(
  shortcut: { readonly appUserModelId?: string; readonly target: string },
  appUserModelID: string,
  execPath: string,
) {
  if (!shortcut.appUserModelId) return false

  if (shortcut.appUserModelId.toLowerCase() !== appUserModelID.toLowerCase()) return false

  return path.win32.normalize(shortcut.target).toLowerCase() !== path.win32.normalize(execPath).toLowerCase()
}

/**
 * A shortcut claiming this channel's AUMID is stale when its target is neither
 * the running executable nor one of the current install's launchers (for
 * example the custom Inno Setup LarpCode.vbs). Old unpacked/dev shortcuts with
 * the same AUMID otherwise shadow the installed app in Windows Search and the
 * taskbar.
 */
export function isStaleAppShortcut(
  shortcut: { readonly appUserModelId?: string; readonly target?: string },
  appUserModelID: string,
  validTargets: readonly string[],
) {
  if (!shortcut.appUserModelId || !shortcut.target) return false
  if (shortcut.appUserModelId.toLowerCase() !== appUserModelID.toLowerCase()) return false
  const target = path.win32.normalize(shortcut.target).toLowerCase()
  return !validTargets.some((valid) => path.win32.normalize(valid).toLowerCase() === target)
}
