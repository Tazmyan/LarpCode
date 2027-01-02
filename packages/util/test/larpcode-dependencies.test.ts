import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { IMPERSONATE_VERSION, resolveAsset } from "../src/larpcode-egress-manifest.js"
import {
  ensureDependency,
  ensureDependencies,
  findImpersonate,
  findTor,
  findTorTransportBinary,
  inspect,
  resolveDependency,
} from "../src/larpcode-dependencies.js"

const binaryName = process.platform === "win32" ? "curl-impersonate.exe" : "curl-impersonate"
const torName = process.platform === "win32" ? "tor.exe" : "tor"
const envKeys = [
  "PATH",
  "LARPCODE_TOR_BIN",
  "LARPCODE_CURL_IMPERSONATE",
  "LARPCODE_WIREPROXY_BIN",
  "LARPCODE_WGCF_BIN",
  "LARPCODE_USQUE_BIN",
  "XDG_DATA_HOME",
] as const

let root: string
let saved = new Map<string, string | undefined>()
let hadResourcesPath = false
let savedResourcesPath: string | undefined

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-deps-test-"))
  saved = new Map(envKeys.map((key) => [key, process.env[key]]))
  hadResourcesPath = "resourcesPath" in process
  savedResourcesPath = (process as { resourcesPath?: string }).resourcesPath
  for (const key of ["LARPCODE_TOR_BIN", "LARPCODE_CURL_IMPERSONATE", "LARPCODE_WIREPROXY_BIN", "LARPCODE_WGCF_BIN", "LARPCODE_USQUE_BIN"]) {
    delete process.env[key]
  }
  process.env.PATH = ""
  process.env.XDG_DATA_HOME = path.join(root, "xdg")
  delete (process as { resourcesPath?: string }).resourcesPath
})

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  if (hadResourcesPath) (process as { resourcesPath?: string }).resourcesPath = savedResourcesPath
  else delete (process as { resourcesPath?: string }).resourcesPath
  fs.rmSync(root, { recursive: true, force: true })
})

function write(file: string, content = "") {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  return file
}

function managedImpersonate(version = IMPERSONATE_VERSION) {
  const asset = resolveAsset("impersonate")!
  const dir = path.join(root, "xdg", "opencode", "larpcode", "deps", "impersonate", version)
  const binary = write(path.join(dir, asset.binary), "binary")
  write(
    path.join(dir, "manifest.json"),
    JSON.stringify({ id: "impersonate", version, sha256: asset.sha256 }),
  )
  return binary
}

function bundledImpersonate() {
  const resources = path.join(root, "resources")
  ;(process as { resourcesPath?: string }).resourcesPath = resources
  return write(path.join(resources, "deps", "impersonate", binaryName), "binary")
}

// Linux installs provide these helpers from system packages on PATH (for
// example Arch's `tor`) instead of bundling them next to the executable.
describe("larpcode dependencies on PATH", () => {
  test("findTor and findImpersonate fall back to PATH", () => {
    const tor = write(path.join(root, "path-bin", torName))
    const impersonate = write(path.join(root, "path-bin", binaryName))
    process.env.PATH = path.dirname(tor)

    expect(findTor()).toBe(tor)
    expect(findImpersonate()).toBe(impersonate)
    expect(resolveDependency("impersonate")).toEqual({ path: impersonate, source: "path" })
  })

  test("explicit overrides win over PATH", () => {
    const tor = write(path.join(root, "custom-tor"))
    const impersonate = write(path.join(root, "custom-curl-impersonate"))
    process.env.LARPCODE_TOR_BIN = tor
    process.env.LARPCODE_CURL_IMPERSONATE = impersonate

    expect(findTor()).toBe(tor)
    expect(findImpersonate()).toBe(impersonate)
    expect(resolveDependency("impersonate")).toEqual({ path: impersonate, source: "env" })
  })

  test("an explicit missing env path fails closed instead of falling back", () => {
    write(path.join(root, "path-bin", torName))
    write(path.join(root, "path-bin", binaryName))
    process.env.PATH = path.join(root, "path-bin")
    const missingTor = path.join(root, "missing-tor")
    const missingImpersonate = path.join(root, "missing-curl-impersonate")
    process.env.LARPCODE_TOR_BIN = missingTor
    process.env.LARPCODE_CURL_IMPERSONATE = missingImpersonate

    expect(resolveDependency("tor")).toEqual({ reason: "invalid-env", envValue: missingTor })
    expect(resolveDependency("impersonate")).toEqual({
      reason: "invalid-env",
      envValue: missingImpersonate,
    })
    expect(findTor()).toBeUndefined()
    expect(findImpersonate()).toBeUndefined()
  })
})

describe("Tor pluggable transport resolution", () => {
  test("falls back to lyrebird for obfs4/snowflake/meek/webtunnel and conjure-client for conjure", () => {
    const torDir = path.join(root, "bundle", "tor")
    const tor = write(path.join(torDir, torName))
    process.env.LARPCODE_TOR_BIN = tor
    expect(findTorTransportBinary("obfs4")).toBeUndefined()

    const nested = write(path.join(torDir, "pluggable_transports", process.platform === "win32" ? "lyrebird.exe" : "lyrebird"))
    for (const transport of ["obfs4", "snowflake", "meek_lite", "meek", "webtunnel"]) {
      expect(findTorTransportBinary(transport)).toBe(nested)
    }
    expect(findTorTransportBinary("conjure")).toBeUndefined()

    const conjure = write(
      path.join(torDir, "pluggable_transports", process.platform === "win32" ? "conjure-client.exe" : "conjure-client"),
    )
    expect(findTorTransportBinary("conjure")).toBe(conjure)

    // Flattened managed install next to tor also resolves.
    const flatDir = path.join(root, "managed-tor")
    const flatLyrebird = write(path.join(flatDir, process.platform === "win32" ? "lyrebird.exe" : "lyrebird"))
    process.env.LARPCODE_TOR_BIN = write(path.join(flatDir, torName))
    expect(findTorTransportBinary("obfs4")).toBe(flatLyrebird)
  })

  test("explicit transport env override only wins when it points at a file", () => {
    const torDir = path.join(root, "bundle2", "tor")
    process.env.LARPCODE_TOR_BIN = write(path.join(torDir, torName))
    const sibling = write(path.join(torDir, process.platform === "win32" ? "lyrebird.exe" : "lyrebird"))
    process.env.LARPCODE_OBFS4PROXY_BIN = path.join(root, "missing")
    expect(findTorTransportBinary("obfs4")).toBe(sibling)
    const custom = write(path.join(root, "custom-obfs4"))
    process.env.LARPCODE_OBFS4PROXY_BIN = custom
    expect(findTorTransportBinary("obfs4")).toBe(custom)
    delete process.env.LARPCODE_OBFS4PROXY_BIN
  })

  test("resolves managed PT installs with a verified marker before PATH", async () => {
    process.env.LARPCODE_TOR_BIN = write(path.join(root, "bundle3", "tor", torName))
    const pathLyrebird = write(
      path.join(root, "path-bin", process.platform === "win32" ? "lyrebird.exe" : "lyrebird"),
    )
    process.env.PATH = path.dirname(pathLyrebird)
    const asset = resolveAsset("lyrebird")!
    const dir = path.join(root, "xdg", "opencode", "larpcode", "deps", "lyrebird", asset.version)
    const managed = write(path.join(dir, asset.binary), "lyrebird-binary")
    const marker = path.join(dir, "manifest.json")
    write(marker, JSON.stringify({ id: "lyrebird", version: asset.version, sha256: asset.sha256 }))

    expect(findTorTransportBinary("obfs4")).toBe(managed)
    expect(findTorTransportBinary("snowflake")).toBe(managed)
    expect(findTorTransportBinary("conjure")).toBeUndefined()

    // A tampered marker rejects the managed copy and falls back to PATH.
    write(marker, JSON.stringify({ id: "tor", version: asset.version, sha256: asset.sha256 }))
    expect(findTorTransportBinary("obfs4")).toBe(pathLyrebird)

    // ensureDependency resolves the verified managed PT without downloading.
    write(marker, JSON.stringify({ id: "lyrebird", version: asset.version, sha256: asset.sha256 }))
    expect(
      await ensureDependency("lyrebird", {
        fetch: (async () => {
          throw new Error("must not fetch a verified managed PT")
        }) as unknown as typeof fetch,
      }),
    ).toEqual({ id: "lyrebird", ok: true, path: managed, source: "managed", installed: false, attemptedUrls: [] })
  })
})

describe("usque dependency resolution", () => {
  test("resolves env -> bundled -> managed -> PATH and fails closed for invalid env", () => {
    const binaryName = process.platform === "win32" ? "usque.exe" : "usque"
    const pathBinary = write(path.join(root, "path-bin", binaryName))
    process.env.PATH = path.dirname(pathBinary)
    const asset = resolveAsset("usque")!
    const managedDir = path.join(root, "xdg", "opencode", "larpcode", "deps", "usque", asset.version)
    const managed = write(path.join(managedDir, asset.binary), "binary")
    write(path.join(managedDir, "manifest.json"), JSON.stringify({ id: "usque", version: asset.version, sha256: asset.sha256 }))
    const resources = path.join(root, "resources")
    ;(process as { resourcesPath?: string }).resourcesPath = resources
    const bundled = write(path.join(resources, "deps", "warp", asset.binary), "binary")
    const envBinary = write(path.join(root, "custom-usque", asset.binary), "binary")

    process.env.LARPCODE_USQUE_BIN = envBinary
    expect(resolveDependency("usque")).toEqual({ path: envBinary, source: "env" })

    delete process.env.LARPCODE_USQUE_BIN
    expect(resolveDependency("usque")).toEqual({ path: bundled, source: "bundled" })

    delete (process as { resourcesPath?: string }).resourcesPath
    expect(resolveDependency("usque")).toEqual({ path: managed, source: "managed" })

    fs.rmSync(managedDir, { recursive: true, force: true })
    expect(resolveDependency("usque")).toEqual({ path: pathBinary, source: "path" })

    const missing = path.join(root, "missing-usque")
    process.env.LARPCODE_USQUE_BIN = missing
    expect(resolveDependency("usque")).toEqual({ reason: "invalid-env", envValue: missing })
    expect(inspect().dependencies.find((dependency) => dependency.id === "usque")).toMatchObject({
      installed: false,
      detail: `LARPCODE_USQUE_BIN points to ${missing}, which does not exist (explicit override fails closed).`,
    })
  })
})

describe("curl-impersonate resolution", () => {
  test("resolves env -> bundled -> managed -> PATH in order", () => {
    const pathBinary = write(path.join(root, "path-bin", binaryName))
    process.env.PATH = path.dirname(pathBinary)
    const managed = managedImpersonate()
    const bundled = bundledImpersonate()
    const envBinary = write(path.join(root, "custom", binaryName))
    process.env.LARPCODE_CURL_IMPERSONATE = envBinary

    expect(resolveDependency("impersonate")).toEqual({ path: envBinary, source: "env" })

    delete process.env.LARPCODE_CURL_IMPERSONATE
    expect(resolveDependency("impersonate")).toEqual({ path: bundled, source: "bundled" })

    delete (process as { resourcesPath?: string }).resourcesPath
    expect(resolveDependency("impersonate")).toEqual({ path: managed, source: "managed" })

    fs.rmSync(path.join(root, "xdg", "opencode", "larpcode", "deps", "impersonate"), {
      recursive: true,
      force: true,
    })
    expect(resolveDependency("impersonate")).toEqual({ path: pathBinary, source: "path" })
  })

  test("disable values block every fallback", () => {
    write(path.join(root, "path-bin", binaryName))
    process.env.PATH = path.join(root, "path-bin")
    bundledImpersonate()
    managedImpersonate()

    for (const value of ["", "0", "none", "NONE"]) {
      process.env.LARPCODE_CURL_IMPERSONATE = value
      expect(resolveDependency("impersonate"), value).toEqual({ reason: "disabled", envValue: value })
      expect(findImpersonate(), value).toBeUndefined()
    }
  })

  test("ignores managed installs whose marker does not match id, version, and sha256", () => {
    const asset = resolveAsset("impersonate")!
    const managed = managedImpersonate()
    const marker = path.join(path.dirname(managed), "manifest.json")
    const pathBinary = write(path.join(root, "path-bin", binaryName), "binary")
    process.env.PATH = path.dirname(pathBinary)

    fs.writeFileSync(marker, JSON.stringify({ id: "wireproxy", version: asset.version, sha256: asset.sha256 }))
    expect(resolveDependency("impersonate")).toEqual({ path: pathBinary, source: "path" })

    process.env.PATH = ""
    expect(resolveDependency("impersonate")).toEqual({ reason: "missing" })
  })

  test("inspect reports managed markers, disabled overrides, invalid overrides, and missing hints", () => {
    const managed = managedImpersonate()
    let report = inspect()
    expect(report.dependencies.map((dependency) => dependency.id)).toEqual([
      "wireproxy",
      "wgcf",
      "usque",
      "tor",
      "psiphon",
      "lantern",
      "impersonate",
    ])
    let impersonate = report.dependencies.find((dependency) => dependency.id === "impersonate")!
    expect(impersonate).toMatchObject({
      installed: true,
      version: IMPERSONATE_VERSION,
      path: managed,
      detail: `${managed} (managed)`,
      hint: "opencode.ai requests carry a browser TLS fingerprint.",
    })

    process.env.LARPCODE_CURL_IMPERSONATE = "none"
    impersonate = inspect().dependencies.find((dependency) => dependency.id === "impersonate")!
    expect(impersonate).toMatchObject({ installed: false })
    expect(impersonate.path).toBeUndefined()
    expect(impersonate.detail).toContain("disabled by LARPCODE_CURL_IMPERSONATE=none")
    expect(impersonate.hint).toContain("Unset LARPCODE_CURL_IMPERSONATE")

    const missing = path.join(root, "missing-binary")
    process.env.LARPCODE_CURL_IMPERSONATE = missing
    impersonate = inspect().dependencies.find((dependency) => dependency.id === "impersonate")!
    expect(impersonate).toMatchObject({ installed: false })
    expect(impersonate.detail).toContain(`LARPCODE_CURL_IMPERSONATE points to ${missing}, which does not exist`)
    expect(impersonate.hint).toContain("does not fall back to another binary")

    delete process.env.LARPCODE_CURL_IMPERSONATE
    fs.rmSync(path.join(root, "xdg", "opencode", "larpcode", "deps", "impersonate"), {
      recursive: true,
      force: true,
    })
    impersonate = inspect().dependencies.find((dependency) => dependency.id === "impersonate")!
    expect(impersonate).toMatchObject({
      installed: false,
      detail: "curl-impersonate was not found (bundled, managed install, or PATH).",
    })
    expect(impersonate.hint).toContain(`pinned curl-impersonate ${IMPERSONATE_VERSION}`)
    expect(impersonate.hint).toContain('LARPCODE_CURL_IMPERSONATE (or "" / 0 / none to disable)')
  })
})

describe("ensureDependency", () => {
  test("resolves an existing dependency without installing", async () => {
    const envBinary = write(path.join(root, "custom-usque"))
    process.env.LARPCODE_USQUE_BIN = envBinary
    let fetched = 0
    const result = await ensureDependency("usque", {
      fetch: (async () => {
        fetched += 1
        return new Response("never")
      }) as unknown as typeof fetch,
    })
    expect(result).toEqual({
      id: "usque",
      ok: true,
      path: envBinary,
      source: "env",
      installed: false,
      attemptedUrls: [],
    })
    expect(fetched).toBe(0)
  })

  test("fails closed for an invalid env override without fetching", async () => {
    const missing = path.join(root, "missing-usque")
    process.env.LARPCODE_USQUE_BIN = missing
    let fetched = 0
    const result = await ensureDependency("usque", {
      fetch: (async () => {
        fetched += 1
        return new Response("never")
      }) as unknown as typeof fetch,
    })
    expect(result.ok).toBe(false)
    expect(result.id).toBe("usque")
    expect(result.error).toContain(`LARPCODE_USQUE_BIN points to ${missing}`)
    expect(result.error).toContain("explicit override fails closed")
    expect(fetched).toBe(0)
  })

  test("fails closed for a disabled env override without fetching", async () => {
    write(path.join(root, "path-bin", binaryName))
    process.env.PATH = path.join(root, "path-bin")
    process.env.LARPCODE_CURL_IMPERSONATE = "none"
    let fetched = 0
    const result = await ensureDependency("impersonate", {
      fetch: (async () => {
        fetched += 1
        return new Response("never")
      }) as unknown as typeof fetch,
    })
    expect(result.ok).toBe(false)
    expect(result.error).toBe("impersonate is disabled by LARPCODE_CURL_IMPERSONATE")
    expect(fetched).toBe(0)
  })

  test("returns the missing-asset error on Windows arm64 without fetching or installing", async () => {
    let fetched = 0
    const result = await ensureDependency("usque", {
      platform: "win32",
      arch: "arm64",
      fetch: (async () => {
        fetched += 1
        return new Response("never")
      }) as unknown as typeof fetch,
    })
    expect(result.ok).toBe(false)
    expect(result.id).toBe("usque")
    expect(result.error).toContain("WARP MASQUE is not available on Windows arm64")
    expect(result.attemptedUrls).toEqual([])
    expect(fetched).toBe(0)
  })

  test("skipInstall reports missing without fetching", async () => {
    let fetched = 0
    const result = await ensureDependency("wgcf", {
      skipInstall: true,
      fetch: (async () => {
        fetched += 1
        return new Response("never")
      }) as unknown as typeof fetch,
    })
    expect(result).toEqual({
      id: "wgcf",
      ok: false,
      error: "Missing dependency: wgcf",
      attemptedUrls: [],
    })
    expect(fetched).toBe(0)
  })

  test("ensureDependencies aggregates structured per-id results in order", async () => {
    const envBinary = write(path.join(root, "custom-wgcf"))
    process.env.LARPCODE_WGCF_BIN = envBinary
    const missing = path.join(root, "missing-usque")
    process.env.LARPCODE_USQUE_BIN = missing
    const result = await ensureDependencies(["usque", "wgcf"])
    expect(result.ok).toBe(false)
    expect(result.results.map((entry) => [entry.id, entry.ok])).toEqual([
      ["usque", false],
      ["wgcf", true],
    ])
    expect(result.results[1]?.path).toBe(envBinary)
  })
})
