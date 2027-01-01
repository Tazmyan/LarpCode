// LarpCode-owned XDG roots shared by startup configuration and the shell
// environment merge. Kept free of Electron imports so it can be unit tested.
export const XDG_ROOT_ENV = "LARPCODE_DESKTOP_XDG_ROOT"

export const XDG_ROOT_NAMES = [
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
] as const

export function mergeShellEnvironment(
  current: Record<string, string | undefined>,
  shellEnv: Readonly<Record<string, string>> | null,
) {
  const owned = current[XDG_ROOT_ENV] !== undefined
  const preserved = owned
    ? Object.fromEntries(XDG_ROOT_NAMES.map((name) => [name, current[name]])) as Record<string, string | undefined>
    : undefined

  if (!shellEnv?.XDG_STATE_HOME) delete current.XDG_STATE_HOME
  if (shellEnv) Object.assign(current, shellEnv)

  if (preserved) {
    for (const name of XDG_ROOT_NAMES) {
      if (preserved[name] === undefined) delete current[name]
      else current[name] = preserved[name]
    }
  }
}
