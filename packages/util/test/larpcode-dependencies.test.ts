import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { findImpersonate, findTor } from "../src/larpcode-dependencies.js"

// Linux installs provide these helpers from system packages on PATH (for
// example Arch's `tor`) instead of bundling them next to the executable.
describe("larpcode dependencies on PATH", () => {
  test("findTor and findImpersonate fall back to PATH", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-deps-"))
    const torName = process.platform === "win32" ? "tor.exe" : "tor"
    const impersonateName = process.platform === "win32" ? "curl-impersonate.exe" : "curl-impersonate"
    fs.writeFileSync(path.join(root, torName), "")
    fs.writeFileSync(path.join(root, impersonateName), "")

    const pathBefore = process.env.PATH
    const torBefore = process.env.LARPCODE_TOR_BIN
    const impersonateBefore = process.env.LARPCODE_CURL_IMPERSONATE
    process.env.PATH = root
    delete process.env.LARPCODE_TOR_BIN
    delete process.env.LARPCODE_CURL_IMPERSONATE
    try {
      expect(findTor()).toBe(path.join(root, torName))
      expect(findImpersonate()).toBe(path.join(root, impersonateName))
    } finally {
      restore("PATH", pathBefore)
      restore("LARPCODE_TOR_BIN", torBefore)
      restore("LARPCODE_CURL_IMPERSONATE", impersonateBefore)
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  test("explicit overrides win over PATH", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-deps-"))
    const tor = path.join(root, "custom-tor")
    const impersonate = path.join(root, "custom-curl-impersonate")
    fs.writeFileSync(tor, "")
    fs.writeFileSync(impersonate, "")

    const torBefore = process.env.LARPCODE_TOR_BIN
    const impersonateBefore = process.env.LARPCODE_CURL_IMPERSONATE
    process.env.LARPCODE_TOR_BIN = tor
    process.env.LARPCODE_CURL_IMPERSONATE = impersonate
    try {
      expect(findTor()).toBe(tor)
      expect(findImpersonate()).toBe(impersonate)
    } finally {
      restore("LARPCODE_TOR_BIN", torBefore)
      restore("LARPCODE_CURL_IMPERSONATE", impersonateBefore)
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}
