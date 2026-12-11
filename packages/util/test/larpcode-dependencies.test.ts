import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { findImpersonate, findOnPath } from "../src/larpcode-dependencies.js"

const binary = process.platform === "win32" ? "curl-impersonate.exe" : "curl-impersonate"

let dir: string
let previousPath: string | undefined
let previousOverride: string | undefined

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "larpcode-deps-"))
  previousPath = process.env.PATH
  previousOverride = process.env.LARPCODE_CURL_IMPERSONATE
})

afterEach(() => {
  if (previousPath === undefined) delete process.env.PATH
  else process.env.PATH = previousPath
  if (previousOverride === undefined) delete process.env.LARPCODE_CURL_IMPERSONATE
  else process.env.LARPCODE_CURL_IMPERSONATE = previousOverride
  rmSync(dir, { recursive: true, force: true })
})

function writeBinary(directory: string): string {
  const file = path.join(directory, binary)
  writeFileSync(file, "")
  return file
}

describe("findOnPath", () => {
  test("finds a binary in a PATH directory", () => {
    const file = writeBinary(dir)
    process.env.PATH = dir
    const same = (found: string | undefined) => found?.toLowerCase() === file.toLowerCase()
    expect(same(findOnPath([binary]))).toBe(true)
    expect(same(findOnPath(["curl-impersonate"]))).toBe(true)
  })

  test("returns undefined when the directory is not on PATH", () => {
    writeBinary(dir)
    process.env.PATH = path.join(dir, "elsewhere")
    expect(findOnPath([binary])).toBeUndefined()
  })
})

describe("findImpersonate", () => {
  test("disable tokens always return undefined", () => {
    process.env.PATH = dir
    writeBinary(dir)
    for (const token of ["", "0", "none", "NONE"]) {
      process.env.LARPCODE_CURL_IMPERSONATE = token
      expect(findImpersonate()).toBeUndefined()
    }
  })

  test("honors an explicit LARPCODE_CURL_IMPERSONATE", () => {
    const custom = path.join(dir, "custom-curl.exe")
    writeFileSync(custom, "")
    process.env.PATH = dir
    writeBinary(dir)
    process.env.LARPCODE_CURL_IMPERSONATE = custom
    expect(findImpersonate()).toBe(custom)
  })

  test("a stale override falls through to PATH discovery", () => {
    const file = writeBinary(dir)
    process.env.PATH = dir
    process.env.LARPCODE_CURL_IMPERSONATE = path.join(dir, "does-not-exist.exe")
    const found = findImpersonate()
    expect(found).toBeDefined()
    expect(found).not.toBe(process.env.LARPCODE_CURL_IMPERSONATE)
    if (found?.toLowerCase().includes(dir.toLowerCase())) expect(found.toLowerCase()).toBe(file.toLowerCase())
  })
})
