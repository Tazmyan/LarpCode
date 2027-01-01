import { describe, expect, test } from "bun:test"
import {
  MAX_FEED_BYTES,
  compareVersions,
  hasPeHeader,
  installerFileName,
  isTrustedInstallerUrl,
  isTrustedResponseUrl,
  parseUpdateFeed,
  parseVersion,
  readBytesLimited,
} from "./updater-feed"

const sha = "a".repeat(64)
const releaseUrl = "https://github.com/Tazmyan/LarpCode/releases/download/v1.2.0/LarpCode-Setup.exe"

describe("update versions", () => {
  test.each([
    ["1.2.0", [1, 2, 0]],
    ["0.0.0", [0, 0, 0]],
    ["12.34.56", [12, 34, 56]],
    ["1.2", undefined],
    ["1.2.0-rc1", undefined],
    ["01.2.0", undefined],
    ["1.2.0.1", undefined],
  ] as const)("parses %s", (input, expected) => {
    expect(parseVersion(input)).toEqual(expected)
  })

  test.each([
    ["1.2.0", "1.1.9", 1],
    ["1.2.0", "1.2.0", 0],
    ["1.1.9", "1.2.0", -1],
    ["bad", "1.2.0", undefined],
  ] as const)("compares %s with %s", (a, b, expected) => {
    expect(compareVersions(a, b)).toBe(expected)
  })
})

describe("update installer URL trust", () => {
  test.each([
    releaseUrl,
    "https://github.com/Tazmyan/LarpCode/releases/latest/download/LarpCode-Setup.exe",
    "https://github.com/Tazmyan/LarpCode/releases/download/v1.2.0-beta.1/LarpCode-Setup.exe",
  ])("accepts official release artifact %s", (url) => {
    expect(isTrustedInstallerUrl(url)).toBe(true)
  })

  test.each([
    "http://github.com/Tazmyan/LarpCode/releases/download/v1.2.0/LarpCode-Setup.exe",
    "https://github.com.evil.test/Tazmyan/LarpCode/releases/download/v1.2.0/LarpCode-Setup.exe",
    "https://evil.test/Tazmyan/LarpCode/releases/download/v1.2.0/LarpCode-Setup.exe",
    "https://github.com/Other/LarpCode/releases/download/v1.2.0/LarpCode-Setup.exe",
    "https://github.com/Tazmyan/LarpCode/releases/download/v1.2.0/other.exe",
    "https://github.com/Tazmyan/LarpCode/releases/download/../v1.2.0/LarpCode-Setup.exe",
    "https://github.com/Tazmyan/LarpCode/releases/download/v1.2.0/LarpCode-Setup.exe?token=1",
    "https://user:pass@github.com/Tazmyan/LarpCode/releases/download/v1.2.0/LarpCode-Setup.exe",
    "https://github.com:443/Tazmyan/LarpCode/releases/download/v1.2.0/LarpCode-Setup.exe",
  ])("rejects %s", (url) => {
    expect(isTrustedInstallerUrl(url)).toBe(false)
  })

  test.each([
    ["https://github.com/Tazmyan/LarpCode/releases/download/v1.2.0/LarpCode-Setup.exe", true],
    ["https://objects.githubusercontent.com/signed-asset", true],
    ["https://release-assets.githubusercontent.com/signed-asset", true],
    ["https://evil.githubusercontent.com.test/signed-asset", false],
    ["http://objects.githubusercontent.com/signed-asset", false],
    ["not a url", false],
  ] as const)("validates final response URL %s", (url, expected) => {
    expect(isTrustedResponseUrl(url)).toBe(expected)
  })
})

describe("update feed parsing", () => {
  test("accepts a valid manifest and normalizes the hash", () => {
    const parsed = parseUpdateFeed(
      JSON.stringify({ version: "1.2.0", url: releaseUrl, sha256: sha.toUpperCase(), notes: "" }),
    )
    expect(parsed).toEqual({ ok: true, meta: { version: "1.2.0", url: releaseUrl, sha256: sha } })
  })

  test.each([
    ["not json", "not valid JSON"],
    ["[]", "not an object"],
    [JSON.stringify({ version: "1.2", url: releaseUrl, sha256: sha }), "invalid version"],
    [JSON.stringify({ version: "1.2.0", url: "https://evil.test/x.exe", sha256: sha }), "untrusted installer URL"],
    [JSON.stringify({ version: "1.2.0", url: releaseUrl, sha256: "xyz" }), "invalid sha256"],
    [JSON.stringify({ version: "1.2.0", url: releaseUrl, sha256: sha, notes: 1 }), "invalid notes"],
  ])("rejects invalid feed %s", (input, detail) => {
    expect(parseUpdateFeed(input)).toEqual({ ok: false, detail })
  })

  test("formats a safe installer filename per version", () => {
    expect(installerFileName("1.2.0")).toBe("LarpCode-Setup-1.2.0.exe")
    expect(installerFileName("1.2.0/../../x")).toBe("LarpCode-Setup-1.2.0_.._.._x.exe")
  })
})

describe("bounded update downloads", () => {
  test("rejects oversized declared and streamed bodies", async () => {
    const declared = new Response("x", { headers: { "content-length": String(MAX_FEED_BYTES + 1) } })
    await expect(readBytesLimited(declared, MAX_FEED_BYTES)).resolves.toMatchObject({ ok: false, kind: "size" })

    const streamed = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(4))
          controller.enqueue(new Uint8Array(4))
          controller.close()
        },
      }),
    )
    await expect(readBytesLimited(streamed, 6)).resolves.toMatchObject({ ok: false, kind: "size" })
  })

  test("returns bytes within the limit and recognizes a PE header", async () => {
    const result = await readBytesLimited(new Response(new Uint8Array([0x4d, 0x5a, 1, 2])), 16)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(hasPeHeader(result.bytes)).toBe(true)
    expect(hasPeHeader(new Uint8Array([0x4d]))).toBe(false)
  })
})
