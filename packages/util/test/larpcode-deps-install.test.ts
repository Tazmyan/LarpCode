import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { gzipSync, deflateRawSync } from "node:zlib"
import {
  allAssets,
  dependencyEnv,
  DEPENDENCY_LICENSES,
  IMPERSONATE_VERSION,
  missingAssetMessage,
  resolveAsset,
  resolveWarpProtocol,
  TOR_VERSION,
  USQUE_VERSION,
  WGCF_VERSION,
  WIREPROXY_VERSION,
} from "../src/larpcode-egress-manifest.js"
import {
  extractTarGz,
  extractZip,
  installedAsset,
  installDependency,
  managedBinaryExists,
  managedPath,
  managedRoot,
  removeManagedStaging,
  verifyInstalled,
} from "../src/larpcode-deps-install.js"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-deps-install-test-"))
const previousXdg = process.env.XDG_DATA_HOME
process.env.XDG_DATA_HOME = root

afterAll(() => {
  if (previousXdg === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = previousXdg
  fs.rmSync(root, { recursive: true, force: true })
})

afterEach(() => {
  for (const entry of fs.readdirSync(root)) {
    fs.rmSync(path.join(root, entry), { recursive: true, force: true })
  }
})

function tarHeader(name: string, size: number, type = "0", prefix = ""): Buffer {
  const header = Buffer.alloc(512, 0)
  header.write(name, 0, 100, "utf8")
  header.write("0000644\0", 100, 8, "ascii")
  header.write("0000000\0", 108, 8, "ascii")
  header.write("0000000\0", 116, 8, "ascii")
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii")
  header.write("00000000000\0", 136, 12, "ascii")
  header.write("        ", 148, 8, "ascii")
  header.write(type, 156, 1, "ascii")
  header.write("ustar\0", 257, 6, "ascii")
  header.write("00", 263, 2, "ascii")
  header.write(prefix, 345, 155, "utf8")
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii")
  return header
}

function tarEntry(name: string, content: string | Buffer, type = "0", prefix = ""): Buffer {
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8")
  const header = tarHeader(name, data.length, type, prefix)
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512, 0)
  return Buffer.concat([header, data, padding])
}

function tarball(entries: Buffer[]): Buffer {
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024, 0)]))
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex")
}

type ZipInput = {
  name: string
  content?: string | Buffer
  method?: 0 | 8 | 99
  unixMode?: number
  encrypted?: boolean
}

function buildZip(entries: ZipInput[]): Buffer {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8")
    const content = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content ?? "", "utf8")
    const method = entry.method ?? 0
    const body = method === 8 ? deflateRawSync(content) : content
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(entry.encrypted ? 1 : 0, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(content.length, 22)
    local.writeUInt16LE(name.length, 26)
    const localRecord = Buffer.concat([local, name, body])
    locals.push(localRecord)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE((3 << 8) | 20, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(entry.encrypted ? 1 : 0, 8)
    centralHeader.writeUInt16LE(method, 10)
    centralHeader.writeUInt32LE(body.length, 20)
    centralHeader.writeUInt32LE(content.length, 24)
    centralHeader.writeUInt16LE(name.length, 28)
    centralHeader.writeUInt32LE(((entry.unixMode ?? 0o100644) << 16) >>> 0, 38)
    centralHeader.writeUInt32LE(offset, 42)
    central.push(Buffer.concat([centralHeader, name]))
    offset += localRecord.length
  }
  const directory = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(directory.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, eocd])
}

describe("egress dependency manifest", () => {
  test("pins the expected versions and covers every supported platform/arch", () => {
    expect({
      wireproxy: WIREPROXY_VERSION,
      wgcf: WGCF_VERSION,
      usque: USQUE_VERSION,
      tor: TOR_VERSION,
      impersonate: IMPERSONATE_VERSION,
    }).toEqual({
      wireproxy: "1.1.3",
      wgcf: "2.3.1",
      usque: "5.0.0",
      tor: "16.0.1",
      impersonate: "2.3.2",
    })
    const assets = allAssets()
    expect(assets.length).toBe(39)
    for (const asset of assets) {
      expect(asset.url.startsWith("https://")).toBe(true)
      expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(asset.binary.length).toBeGreaterThan(0)
    }
    expect(resolveAsset("wireproxy", "win32", "x64")).toMatchObject({
      binary: "wireproxy.exe",
      archive: "tar.gz",
      url: "https://github.com/windtf/wireproxy/releases/download/v1.1.3/wireproxy_windows_amd64.tar.gz",
    })
    expect(resolveAsset("wgcf", "linux", "arm64")).toMatchObject({
      binary: "wgcf",
      archive: "file",
      url: "https://github.com/ViRb3/wgcf/releases/download/v2.3.1/wgcf_2.3.1_linux_arm64",
    })
    expect(resolveAsset("usque", "win32", "x64")).toMatchObject({
      version: "5.0.0",
      binary: "usque.exe",
      archive: "zip",
      url: "https://github.com/Diniboy1123/usque/releases/download/v5.0.0/usque_5.0.0_windows_amd64.zip",
      sha256: "0d0f9d9083386a3e73922839d9ade8bcdd1347d12534a5b944e1850865484dd3",
    })
    expect(resolveAsset("usque", "linux", "arm64")).toMatchObject({
      binary: "usque",
      archive: "zip",
      url: "https://github.com/Diniboy1123/usque/releases/download/v5.0.0/usque_5.0.0_linux_arm64.zip",
    })
    expect(resolveAsset("tor", "darwin", "arm64")).toMatchObject({
      binary: "tor",
      archive: "tar.gz",
      url: "https://archive.torproject.org/tor-package-archive/torbrowser/16.0.1/tor-expert-bundle-macos-aarch64-16.0.1.tar.gz",
    })
    expect(resolveAsset("impersonate", "win32", "x64")).toMatchObject({
      version: "2.3.2",
      binary: "curl-impersonate.exe",
      archive: "tar.gz",
      url: "https://github.com/lexiforest/curl-impersonate/releases/download/v2.3.2/curl-impersonate-v2.3.2.x86_64-win32.tar.gz",
      sha256: "94affc91c64991552403d427cf0e6656ee74f85dcbe58c0ba389f540819f40db",
    })
    expect(resolveAsset("impersonate", "linux", "arm64")).toMatchObject({
      binary: "curl-impersonate",
      archive: "tar.gz",
      url: "https://github.com/lexiforest/curl-impersonate/releases/download/v2.3.2/curl-impersonate-v2.3.2.aarch64-linux-gnu.tar.gz",
      sha256: "35a351db883f5ce82945bd8280c727b08e27aa48594d4eb9e091d8c80e936d52",
    })
    expect(resolveAsset("impersonate", "darwin", "arm64")).toMatchObject({
      binary: "curl-impersonate",
      archive: "tar.gz",
      url: "https://github.com/lexiforest/curl-impersonate/releases/download/v2.3.2/curl-impersonate-v2.3.2.arm64-macos.tar.gz",
      sha256: "638ed43cc93cb5da91f794ff23fce1735fec3dc5c09ee87cc499d802c25d2d35",
    })
    expect(resolveAsset("wireproxy", "win32", "arm64")).toBeUndefined()
    expect(resolveAsset("usque", "win32", "arm64")).toBeUndefined()
    expect(resolveAsset("tor", "freebsd", "x64")).toBeUndefined()
    expect(resolveAsset("wgcf", "linux", "riscv64")).toBeUndefined()
    expect(resolveAsset("impersonate", "freebsd", "x64")).toBeUndefined()
    expect(dependencyEnv).toEqual({
      wireproxy: "LARPCODE_WIREPROXY_BIN",
      wgcf: "LARPCODE_WGCF_BIN",
      usque: "LARPCODE_USQUE_BIN",
      tor: "LARPCODE_TOR_BIN",
      impersonate: "LARPCODE_CURL_IMPERSONATE",
      lyrebird: "LARPCODE_LYREBIRD_BIN",
      "conjure-client": "LARPCODE_CONJURE_CLIENT_BIN",
      psiphon: "LARPCODE_PSIPHON_CORE",
      lantern: "LARPCODE_LANTERN_CORE",
    })
    expect(DEPENDENCY_LICENSES).toEqual({
      wireproxy: {
        url: "https://raw.githubusercontent.com/windtf/wireproxy/v1.1.3/LICENSE",
        sha256: "12e05cf70e2876d0cfd1c649e1c0032f82a370b365dcccd7d5a03feee17f2625",
      },
      wgcf: {
        url: "https://raw.githubusercontent.com/ViRb3/wgcf/v2.3.1/LICENSE",
        sha256: "6f59111d0cb4d443c0cda4b85932c1f93a32137e31903b24877899e44e5d4a07",
      },
      usque: {
        url: "https://raw.githubusercontent.com/Diniboy1123/usque/v5.0.0/LICENSE.md",
        sha256: "b3e9fec720528afc8d92644ee0ec9b2659324970dea9d34d8c547c783124fd4b",
      },
      impersonate: {
        url: "https://raw.githubusercontent.com/lexiforest/curl-impersonate/v2.3.2/LICENSE",
        sha256: "c25fc35eb1692c95fa1406efca2f08cc14afda2c71d5cb1ae44da60358d1787b",
      },
    })
  })

  test("missing asset messages are actionable", () => {
    expect(missingAssetMessage("wireproxy", "win32", "arm64")).toBe(
      "WARP is not available on Windows arm64 (no wireproxy release). Use Tor or Direct.",
    )
    expect(missingAssetMessage("usque", "win32", "arm64")).toBe(
      "WARP MASQUE is not available on Windows arm64 (no usque release). Switch the WARP protocol to WireGuard, Tor, or Direct.",
    )
    expect(missingAssetMessage("wgcf", "freebsd", "x64")).toContain("WARP is not available for freebsd/x64")
    expect(missingAssetMessage("tor", "freebsd", "x64")).toContain("Tor is not available for freebsd/x64")
    expect(missingAssetMessage("impersonate", "freebsd", "x64")).toContain(
      "curl-impersonate is not available for freebsd/x64",
    )
  })

  test("pins Tor pluggable-transport assets to the Tor Expert Bundle archive", () => {
    const lyrebird = resolveAsset("lyrebird")!
    const conjure = resolveAsset("conjure-client")!
    const tor = resolveAsset("tor")!
    expect(lyrebird).toMatchObject({
      id: "lyrebird",
      version: TOR_VERSION,
      url: tor.url,
      sha256: tor.sha256,
      archive: "tar.gz",
      binary: process.platform === "win32" ? "lyrebird.exe" : "lyrebird",
    })
    expect(conjure).toMatchObject({
      id: "conjure-client",
      version: TOR_VERSION,
      url: tor.url,
      sha256: tor.sha256,
      archive: "tar.gz",
      binary: process.platform === "win32" ? "conjure-client.exe" : "conjure-client",
    })
    expect(resolveAsset("lyrebird", "win32", "arm64")).toBeUndefined()
    expect(missingAssetMessage("lyrebird", "win32", "arm64")).toContain("lyrebird is not available for win32/arm64")
  })

  test("resolves MASQUE to WireGuard on Windows arm64 where usque has no release", () => {
    expect(resolveWarpProtocol("masque", "win32", "x64")).toBe("masque")
    expect(resolveWarpProtocol("masque", "linux", "arm64")).toBe("masque")
    expect(resolveWarpProtocol("masque", "win32", "arm64")).toBe("wireguard")
    expect(resolveWarpProtocol("wireguard", "win32", "arm64")).toBe("wireguard")
  })
})

describe("tar.gz extraction safety", () => {
  test("extracts regular files, nested prefixes, long names, and pax paths", () => {
    const longName = `${"a".repeat(120)}/wireproxy`
    const paxTarget = `${"b".repeat(110)}/tor`
    const record = `path=${paxTarget}`
    const paxLength = (() => {
      for (let digits = 1; digits <= 6; digits += 1) {
        const total = digits + 1 + Buffer.byteLength(record) + 1
        if (String(total).length === digits) return total
      }
      throw new Error("unreachable")
    })()
    const paxData = Buffer.from(`${paxLength} ${record}\n`, "utf8")
    const archive = tarball([
      tarEntry("bundle/", "", "5"),
      tarEntry("bundle/bin/wireproxy", "binary-content"),
      tarEntry("./bundle/geoip", "geo"),
      tarEntry("ignored", longName, "L"),
      tarEntry("ignored", "long-binary"),
      tarEntry("PaxHeader", paxData, "x"),
      tarEntry("ignored", "pax-binary"),
    ])
    expect(extractTarGz(archive)).toEqual([
      { path: "bundle/bin/wireproxy", data: Buffer.from("binary-content") },
      { path: "bundle/geoip", data: Buffer.from("geo") },
      { path: longName, data: Buffer.from("long-binary") },
      { path: paxTarget, data: Buffer.from("pax-binary") },
    ])
  })

  test.each([
    ["absolute path", () => tarball([tarEntry("/etc/passwd", "x")]), "absolute"],
    ["windows drive path", () => tarball([tarEntry("C:/evil", "x")]), "absolute"],
    ["parent traversal", () => tarball([tarEntry("a/../../evil", "x")]), "escapes target"],
    ["backslash traversal", () => tarball([tarEntry("a\\..\\evil", "x")]), "escapes target"],
    ["symlink entry", () => tarball([tarEntry("link", "/etc/passwd", "2")]), "unsupported entry type"],
    ["hard link entry", () => tarball([tarEntry("link", "other", "1")]), "unsupported entry type"],
    ["device entry", () => tarball([tarEntry("dev", "", "3")]), "unsupported entry type"],
    ["duplicate entry", () => tarball([tarEntry("same", "a"), tarEntry("./same", "b")]), "duplicate entry"],
  ])("rejects %s", (_, build, message) => {
    expect(() => extractTarGz(build())).toThrow(message)
  })

  test("rejects truncated entries and empty names", () => {
    const truncated = gzipSync(Buffer.concat([tarHeader("file", 100), Buffer.from("short")]))
    expect(() => extractTarGz(truncated)).toThrow("truncated")
    expect(() => extractTarGz(tarball([tarEntry("", "x")]))).toThrow("empty or invalid path")
  })
})

describe("zip extraction safety", () => {
  test("extracts stored and deflated files and skips directories", () => {
    const archive = buildZip([
      { name: "usque/", content: "", unixMode: 0o040755 },
      { name: "usque/LICENSE.md", content: "MIT" },
      { name: "usque/usque.exe", content: "binary-content", method: 8 },
    ])
    expect(extractZip(archive)).toEqual([
      { path: "usque/LICENSE.md", data: Buffer.from("MIT") },
      { path: "usque/usque.exe", data: Buffer.from("binary-content") },
    ])
  })

  test("rejects invalid, unsafe, duplicate, encrypted, and unsupported entries", () => {
    expect(() => extractZip(Buffer.from("not a zip"))).toThrow("not a valid zip")
    expect(() => extractZip(buildZip([{ name: "/etc/passwd", content: "x" }]))).toThrow("absolute")
    expect(() => extractZip(buildZip([{ name: "a/../../evil", content: "x" }]))).toThrow("escapes target")
    expect(() =>
      extractZip(
        buildZip([
          { name: "same", content: "a" },
          { name: "./same", content: "b" },
        ]),
      ),
    ).toThrow("duplicate entry")
    expect(() => extractZip(buildZip([{ name: "link", content: "/etc/passwd", unixMode: 0o120777 }]))).toThrow(
      "symlink",
    )
    expect(() => extractZip(buildZip([{ name: "encrypted", content: "x", encrypted: true }]))).toThrow("encrypted")
    expect(() => extractZip(buildZip([{ name: "weird", content: "x", method: 99 }]))).toThrow(
      "unsupported compression method",
    )
  })
})

describe("managed dependency installation", () => {
  test("managed paths live under <data>/deps/<id>/<version>", () => {
    expect(managedRoot(root)).toBe(path.join(root, "deps"))
    expect(managedPath("wireproxy", "1.1.3", root)).toBe(path.join(root, "deps", "wireproxy", "1.1.3"))
    expect(managedBinaryExists(path.join(root, "missing"))).toBe(false)
  })

  test("download failures include the URL, expected SHA256, target path, and env override", async () => {
    const asset = resolveAsset("wgcf", process.platform, process.arch)!
    const httpFailure = await installDependency("wgcf", {
      root,
      fetch: (async () => new Response("no", { status: 503 })) as unknown as typeof fetch,
    })
    expect(httpFailure.ok).toBe(false)
    if (httpFailure.ok) throw new Error("expected failure")
    expect(httpFailure.error).toContain("download failed with HTTP 503")
    expect(httpFailure.error).toContain(asset.url)
    expect(httpFailure.error).toContain(`SHA256 ${asset.sha256}`)
    expect(httpFailure.error).toContain(managedPath("wgcf", asset.version))
    expect(httpFailure.error).toContain("LARPCODE_WGCF_BIN")

    const mismatch = await installDependency("wgcf", {
      root,
      fetch: (async () => new Response("tampered", { status: 200 })) as unknown as typeof fetch,
    })
    expect(mismatch.ok).toBe(false)
    if (mismatch.ok) throw new Error("expected failure")
    expect(mismatch.error).toContain("SHA256 mismatch")
    expect(mismatch.error).toContain(sha256(Buffer.from("tampered")))
  })

  test("returns an unsupported platform error without fetching", async () => {
    let fetched = 0
    const result = await installDependency("wireproxy", {
      root,
      platform: "win32",
      arch: "arm64",
      fetch: (async () => {
        fetched += 1
        return new Response("never")
      }) as unknown as typeof fetch,
    })
    expect(result.ok).toBe(false)
    expect(fetched).toBe(0)
    if (!result.ok) expect(result.error).toContain("not available on Windows arm64")
  })

  test("trusts only a managed binary whose marker matches id, version, and sha256", async () => {
    const asset = resolveAsset("wgcf", process.platform, process.arch)!
    const target = managedPath("wgcf", asset.version, root)
    fs.mkdirSync(target, { recursive: true })
    const binary = path.join(target, asset.binary)
    fs.writeFileSync(binary, "binary")
    expect(installedAsset("wgcf", asset, root)).toBeUndefined()

    fs.writeFileSync(
      path.join(target, "manifest.json"),
      JSON.stringify({ id: "wgcf", version: asset.version, sha256: "0".repeat(64) }),
      "utf8",
    )
    expect(installedAsset("wgcf", asset, root)).toBeUndefined()

    fs.writeFileSync(
      path.join(target, "manifest.json"),
      JSON.stringify({ id: "wgcf", version: asset.version, sha256: asset.sha256 }),
      "utf8",
    )
    expect(installedAsset("wgcf", asset, root)).toBe(binary)
    expect(verifyInstalled("wgcf", root)).toBe(asset.platform === process.platform && asset.arch === process.arch)

    let fetched = 0
    const reused = await installDependency("wgcf", {
      root,
      platform: process.platform,
      arch: process.arch,
      fetch: (async () => {
        fetched += 1
        return new Response("never")
      }) as unknown as typeof fetch,
    })
    expect(reused.ok).toBe(true)
    expect(fetched).toBe(0)
    if (reused.ok) expect(reused.path).toBe(binary)
  })

  test("verifies managed curl-impersonate installs with matching marker metadata", () => {
    const asset = resolveAsset("impersonate", process.platform, process.arch)!
    const target = managedPath("impersonate", IMPERSONATE_VERSION, root)
    fs.mkdirSync(target, { recursive: true })
    const binary = path.join(target, asset.binary)
    fs.writeFileSync(binary, "binary")
    fs.writeFileSync(path.join(target, "LICENSE"), "license")
    expect(installedAsset("impersonate", asset, root)).toBeUndefined()

    fs.writeFileSync(
      path.join(target, "manifest.json"),
      JSON.stringify({ id: "wireproxy", version: asset.version, sha256: asset.sha256 }),
      "utf8",
    )
    expect(installedAsset("impersonate", asset, root)).toBeUndefined()
    expect(verifyInstalled("impersonate", root)).toBe(false)

    fs.writeFileSync(
      path.join(target, "manifest.json"),
      JSON.stringify({ id: "impersonate", version: asset.version, sha256: asset.sha256 }),
      "utf8",
    )
    expect(installedAsset("impersonate", asset, root)).toBe(binary)
    expect(verifyInstalled("impersonate", root)).toBe(true)
  })

  test("returns an unsupported platform error for curl-impersonate without fetching", async () => {
    let fetched = 0
    const result = await installDependency("impersonate", {
      root,
      platform: "freebsd",
      arch: "x64",
      fetch: (async () => {
        fetched += 1
        return new Response("never")
      }) as unknown as typeof fetch,
    })
    expect(result.ok).toBe(false)
    expect(fetched).toBe(0)
    if (!result.ok) expect(result.error).toContain("curl-impersonate is not available for freebsd/x64")
  })

  test("removes stale staging directories without touching installed versions", () => {
    const installed = managedPath("tor", "16.0.1", root)
    fs.mkdirSync(installed, { recursive: true })
    fs.writeFileSync(path.join(installed, "tor"), "real")
    const staging = path.join(root, "deps", "tor", ".tmp-stale")
    fs.mkdirSync(staging, { recursive: true })
    fs.writeFileSync(path.join(staging, "partial"), "x")
    removeManagedStaging(root)
    expect(fs.existsSync(staging)).toBe(false)
    expect(fs.existsSync(path.join(installed, "tor"))).toBe(true)
  })
})

describe("managed Tor pluggable transport installation", () => {
  test("verifies a managed PT marker independently from the Tor install", () => {
    const asset = resolveAsset("lyrebird")!
    const target = managedPath("lyrebird", asset.version, root)
    fs.mkdirSync(target, { recursive: true })
    const binary = path.join(target, asset.binary)
    fs.writeFileSync(binary, "lyrebird-binary")
    fs.writeFileSync(
      path.join(target, "manifest.json"),
      JSON.stringify({
        id: "lyrebird",
        version: asset.version,
        sha256: asset.sha256,
        binarySha256: sha256(Buffer.from("lyrebird-binary")),
      }),
      "utf8",
    )
    expect(installedAsset("lyrebird", asset, root)).toBe(binary)
    expect(installedAsset("tor", resolveAsset("tor")!, root)).toBeUndefined()
    expect(verifyInstalled("lyrebird", root)).toBe(true)

    fs.writeFileSync(binary, "tampered")
    expect(installedAsset("lyrebird", asset, root)).toBeUndefined()
    expect(verifyInstalled("lyrebird", root)).toBe(false)
  })
})

describe("managed dependency install hardening", () => {
  test("rejects a managed binary whose recorded binarySha256 no longer matches", async () => {
    const asset = resolveAsset("wgcf", process.platform, process.arch)!
    const target = managedPath("wgcf", asset.version, root)
    fs.mkdirSync(target, { recursive: true })
    const binary = path.join(target, asset.binary)
    fs.writeFileSync(binary, "tampered")
    fs.writeFileSync(
      path.join(target, "manifest.json"),
      JSON.stringify({
        id: "wgcf",
        version: asset.version,
        sha256: asset.sha256,
        binarySha256: "0".repeat(64),
      }),
      "utf8",
    )
    expect(installedAsset("wgcf", asset, root)).toBeUndefined()

    let fetched = 0
    const result = await installDependency("wgcf", {
      root,
      attempts: 1,
      retryDelayMs: 0,
      fetch: (async () => {
        fetched += 1
        return new Response("no", { status: 503 })
      }) as unknown as typeof fetch,
    })
    expect(fetched).toBe(1)
    expect(result.ok).toBe(false)
  })

  test("accepts a managed binary with a matching binarySha256 and skips download", async () => {
    const asset = resolveAsset("wgcf", process.platform, process.arch)!
    const target = managedPath("wgcf", asset.version, root)
    fs.mkdirSync(target, { recursive: true })
    const binary = path.join(target, asset.binary)
    fs.writeFileSync(binary, "good")
    fs.writeFileSync(
      path.join(target, "manifest.json"),
      JSON.stringify({
        id: "wgcf",
        version: asset.version,
        sha256: asset.sha256,
        binarySha256: sha256(Buffer.from("good")),
      }),
      "utf8",
    )
    expect(installedAsset("wgcf", asset, root)).toBe(binary)
    expect(verifyInstalled("wgcf", root)).toBe(true)

    let fetched = 0
    const result = await installDependency("wgcf", {
      root,
      fetch: (async () => {
        fetched += 1
        return new Response("never")
      }) as unknown as typeof fetch,
    })
    expect(result.ok).toBe(true)
    expect(fetched).toBe(0)
    if (result.ok) {
      expect(result.installed).toBe(false)
      expect(result.attemptedUrls).toEqual([])
      expect(result.path).toBe(binary)
    }
  })

  test("retries with exponential backoff across mirrors and reports attempted URLs", async () => {
    const asset = resolveAsset("wgcf", process.platform, process.arch)!
    const calls: string[] = []
    const delays: number[] = []
    const mirror = "https://mirror.example/{url}"
    const mirrorUrl = mirror.replace("{url}", asset.url)
    const result = await installDependency("wgcf", {
      root,
      attempts: 3,
      retryDelayMs: 10,
      mirrors: [mirror],
      sleep: async (ms) => {
        delays.push(ms)
      },
      fetch: (async (input: string | URL | Request) => {
        calls.push(String(input))
        return new Response("no", { status: 503 })
      }) as unknown as typeof fetch,
    })
    expect(result.ok).toBe(false)
    expect(calls).toEqual([asset.url, mirrorUrl, asset.url, mirrorUrl, asset.url, mirrorUrl])
    expect(delays).toEqual([10, 20])
    if (!result.ok) {
      expect(result.attemptedUrls).toEqual([asset.url, mirrorUrl])
      expect(result.error).toContain("HTTP 503")
      expect(result.error).toContain(asset.url)
    }
  })

  test("prefixes the canonical URL when a mirror base has no {url} template", async () => {
    const asset = resolveAsset("wgcf", process.platform, process.arch)!
    const calls: string[] = []
    const result = await installDependency("wgcf", {
      root,
      attempts: 1,
      retryDelayMs: 0,
      mirrors: ["https://mirror.example/"],
      fetch: (async (input: string | URL | Request) => {
        calls.push(String(input))
        return new Response("no", { status: 503 })
      }) as unknown as typeof fetch,
    })
    expect(result.ok).toBe(false)
    expect(calls).toEqual([asset.url, `https://mirror.example/${asset.url}`])
  })

  test("blocks a concurrent install until the first releases the lock", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      await gate
      return new Response("no", { status: 503 })
    }) as unknown as typeof fetch

    const first = installDependency("wgcf", { root, fetch: fetchImpl, attempts: 1, retryDelayMs: 0 })
    for (let index = 0; index < 100 && calls === 0; index++) await new Promise((resolve) => setTimeout(resolve, 5))
    expect(calls).toBe(1)

    const blocked = await installDependency("wgcf", {
      root,
      fetch: fetchImpl,
      attempts: 1,
      retryDelayMs: 0,
      lockTimeoutMs: 30,
      lockPollMs: 5,
    })
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) {
      expect(blocked.error).toContain("already running")
      expect(blocked.attemptedUrls).toEqual([])
    }
    expect(calls).toBe(1)

    release()
    const firstResult = await first
    expect(firstResult.ok).toBe(false)
    if (!firstResult.ok) expect(firstResult.error).toContain("HTTP 503")

    const after = await installDependency("wgcf", {
      root,
      fetch: fetchImpl,
      attempts: 1,
      retryDelayMs: 0,
    })
    expect(calls).toBe(2)
    expect(after.ok).toBe(false)
  })
})
