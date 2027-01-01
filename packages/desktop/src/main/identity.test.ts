import { expect, test } from "bun:test"
import { isCollidingDevShortcut, isStaleAppShortcut, resolveIdentity } from "./identity"

test.each([
  {
    channel: "dev",
    packaged: true,
    appName: "LarpCode Dev",
    appID: "ai.larpcode.desktop.dev",
    appUserModelID: "ai.larpcode.desktop.dev",
  },
  {
    channel: "beta",
    packaged: true,
    appName: "LarpCode Beta",
    appID: "ai.larpcode.desktop.beta",
    appUserModelID: "ai.larpcode.desktop.beta",
  },
  {
    channel: "prod",
    packaged: true,
    appName: "LarpCode",
    appID: "ai.larpcode.desktop",
    appUserModelID: "ai.larpcode.desktop",
  },
  {
    channel: "local",
    packaged: false,
    appName: "LarpCode Dev",
    appID: "ai.larpcode.desktop.dev",
    appUserModelID: "ai.larpcode.desktop.local",
  },
  {
    channel: "dev",
    packaged: false,
    appName: "LarpCode Dev",
    appID: "ai.larpcode.desktop.dev",
    appUserModelID: "ai.larpcode.desktop.local",
  },
] as const)(
  "identity for $channel (packaged=$packaged) isolates unpackaged AUMID from installed channels",
  ({ channel, packaged, appName, appID, appUserModelID }) => {
    expect(resolveIdentity(channel, packaged)).toEqual({ appName, appID, appUserModelID })
  },
)

const installedExe = "C:\\Users\\user\\AppData\\Local\\Programs\\ai.larpcode.desktop.dev\\LarpCode Dev.exe"

const devElectron = "D:\\repo\\node_modules\\electron\\dist\\electron.exe"

test.each([
  {
    name: "unpackaged Electron.lnk claiming the installed dev AUMID",
    shortcut: { appUserModelId: "ai.larpcode.desktop.dev", target: devElectron },
    expected: true,
  },
  {
    name: "case-insensitive AUMID match",
    shortcut: { appUserModelId: "AI.LarpCode.Desktop.Dev", target: devElectron },
    expected: true,
  },
  {
    name: "unpackaged Electron.lnk with the isolated local AUMID",
    shortcut: { appUserModelId: "ai.larpcode.desktop.local", target: devElectron },
    expected: false,
  },
  {
    name: "unrelated app shortcut",
    shortcut: { appUserModelId: "com.example.other", target: devElectron },
    expected: false,
  },
  {
    name: "shortcut without an AUMID",
    shortcut: { target: devElectron },
    expected: false,
  },
  {
    name: "shortcut targeting the installed executable itself",
    shortcut: { appUserModelId: "ai.larpcode.desktop.dev", target: installedExe.toLowerCase() },
    expected: false,
  },
])("isCollidingDevShortcut returns $expected for $name", ({ shortcut, expected }) => {
  expect(isCollidingDevShortcut(shortcut, "ai.larpcode.desktop.dev", installedExe)).toBe(expected)
})

const installedVbs = "C:\\Program Files\\LarpCode\\shortcuts\\LarpCode.vbs"

test.each([
  {
    name: "old unpacked shortcut claiming the installed AUMID",
    shortcut: {
      appUserModelId: "ai.larpcode.desktop",
      target: "C:\\Users\\user\\Downloads\\larpcode\\dist\\desktop\\app\\LarpCode.exe",
    },
    expected: true,
  },
  {
    name: "shortcut targeting the installed Inno launcher",
    shortcut: { appUserModelId: "ai.larpcode.desktop", target: installedVbs.toUpperCase() },
    expected: false,
  },
  {
    name: "shortcut targeting the running executable",
    shortcut: { appUserModelId: "AI.LARPCODE.DESKTOP", target: "C:\\Program Files\\LarpCode\\LarpCode.exe" },
    expected: false,
  },
  {
    name: "shortcut for another channel",
    shortcut: { appUserModelId: "ai.larpcode.desktop.dev", target: installedVbs },
    expected: false,
  },
  {
    name: "shortcut without an AUMID or target",
    shortcut: { target: installedVbs },
    expected: false,
  },
])("isStaleAppShortcut returns $expected for $name", ({ shortcut, expected }) => {
  expect(
    isStaleAppShortcut(shortcut, "ai.larpcode.desktop", [
      "C:\\Program Files\\LarpCode\\LarpCode.exe",
      installedVbs,
    ]),
  ).toBe(expected)
})
