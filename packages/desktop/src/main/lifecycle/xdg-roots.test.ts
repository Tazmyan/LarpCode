import { expect, test } from "bun:test"
import { XDG_ROOT_ENV, XDG_ROOT_NAMES, mergeShellEnvironment } from "./xdg-roots"

const roots = {
  XDG_DATA_HOME: "C:\\Larp\\xdg\\data",
  XDG_CONFIG_HOME: "C:\\Larp\\xdg\\config",
  XDG_CACHE_HOME: "C:\\Larp\\xdg\\cache",
  XDG_STATE_HOME: "C:\\Larp\\xdg\\state",
}

test("keeps LarpCode-owned XDG roots when the shell environment is empty", () => {
  const env: Record<string, string | undefined> = { [XDG_ROOT_ENV]: "C:\\Larp\\xdg", ...roots }
  mergeShellEnvironment(env, null)
  expect(Object.fromEntries(XDG_ROOT_NAMES.map((name) => [name, env[name]]))).toEqual(roots)
})

test("keeps LarpCode-owned XDG roots over conflicting shell values", () => {
  const env: Record<string, string | undefined> = { [XDG_ROOT_ENV]: "C:\\Larp\\xdg", ...roots }
  mergeShellEnvironment(env, {
    XDG_DATA_HOME: "/home/opencode/.local/share",
    XDG_CONFIG_HOME: "/home/opencode/.config",
    XDG_CACHE_HOME: "/home/opencode/.cache",
    XDG_STATE_HOME: "/home/opencode/.local/state",
    PATH: "/usr/bin",
  })
  expect(Object.fromEntries(XDG_ROOT_NAMES.map((name) => [name, env[name]]))).toEqual(roots)
  expect(env.PATH).toBe("/usr/bin")
})

test("still follows the shell outside LarpCode-owned roots", () => {
  const env: Record<string, string | undefined> = { XDG_STATE_HOME: "/tmp/stale" }
  mergeShellEnvironment(env, null)
  expect(env.XDG_STATE_HOME).toBeUndefined()

  const shell: Record<string, string | undefined> = { XDG_STATE_HOME: "/home/user/.local/state" }
  mergeShellEnvironment(shell, { XDG_STATE_HOME: "/home/user/.local/state" })
  expect(shell.XDG_STATE_HOME).toBe("/home/user/.local/state")
})
