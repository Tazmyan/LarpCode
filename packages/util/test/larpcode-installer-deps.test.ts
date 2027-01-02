import { afterAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  DEPENDENCY_LICENSES,
  resolveAsset,
  type EgressDependencyID,
} from "../src/larpcode-egress-manifest.js"
import {
  DEFAULT_INSTALLER_DEPS_TARGET,
  INSTALLER_DEPS_TARGETS,
  installerDepsExecutables,
  installerDepsExpectations,
  installerDepsPins,
  parseInstallerDepsTarget,
  verifyInstallerDeps,
  type InstallerDepsTarget,
} from "../src/larpcode-installer-deps.js"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-installer-deps-test-"))

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

const targets: Array<{ target: InstallerDepsTarget; platform: NodeJS.Platform; arch: NodeJS.Architecture }> = [
  { target: "windows-x64", platform: "win32", arch: "x64" },
  { target: "linux-x64", platform: "linux", arch: "x64" },
  { target: "linux-arm64", platform: "linux", arch: "arm64" },
  { target: "darwin-x64", platform: "darwin", arch: "x64" },
  { target: "darwin-arm64", platform: "darwin", arch: "arm64" },
]

describe("installer dependency targets", () => {
  test("defaults to windows-x64 and accepts aliases and every supported target", () => {
    expect(DEFAULT_INSTALLER_DEPS_TARGET).toBe("windows-x64")
    expect(parseInstallerDepsTarget(undefined)).toBe("windows-x64")
    expect(parseInstallerDepsTarget("  ")).toBe("windows-x64")
    expect(parseInstallerDepsTarget("win32-x64")).toBe("windows-x64")
    expect(parseInstallerDepsTarget("WIN-X64")).toBe("windows-x64")
    for (const target of INSTALLER_DEPS_TARGETS) expect(parseInstallerDepsTarget(target)).toBe(target)
    expect(() => parseInstallerDepsTarget("windows-arm64")).toThrow("Unsupported installer deps target")
    expect(() => parseInstallerDepsTarget("freebsd-x64")).toThrow("Unsupported installer deps target")
  })
})

describe("installer dependency pins", () => {
  test.each(targets)("$target uses the runtime manifest URLs, hashes, and licenses", ({ target, platform, arch }) => {
    const pins = installerDepsPins(target)
    expect(pins.target).toBe(target)
    for (const id of ["wireproxy", "wgcf", "usque", "tor", "impersonate"] as const) {
      expect(resolveAsset(id, platform, arch)).toEqual(pins[id])
    }
    expect(pins.licenses).toEqual(DEPENDENCY_LICENSES)
  })

  test.each([
    {
      target: "windows-x64" as const,
      files: [
        "warp/wireproxy.exe",
        "warp/wgcf.exe",
        "warp/LICENSE.wireproxy",
        "warp/LICENSE.wgcf",
        "warp/usque.exe",
        "warp/LICENSE.usque",
        "tor/tor.exe",
        "tor/geoip",
        "tor/lyrebird.exe",
        "tor/conjure-client.exe",
        "impersonate/curl-impersonate.exe",
        "impersonate/LICENSE",
      ],
      executables: [
        "warp/wireproxy.exe",
        "warp/wgcf.exe",
        "warp/usque.exe",
        "tor/tor.exe",
        "tor/lyrebird.exe",
        "tor/conjure-client.exe",
        "impersonate/curl-impersonate.exe",
      ],
    },
    {
      target: "linux-x64" as const,
      files: [
        "warp/wireproxy",
        "warp/wgcf",
        "warp/LICENSE.wireproxy",
        "warp/LICENSE.wgcf",
        "warp/usque",
        "warp/LICENSE.usque",
        "tor/tor",
        "tor/geoip",
        "tor/lyrebird",
        "tor/conjure-client",
        "impersonate/curl-impersonate",
        "impersonate/LICENSE",
      ],
      executables: ["warp/wireproxy", "warp/wgcf", "warp/usque", "tor/tor", "tor/lyrebird", "tor/conjure-client", "impersonate/curl-impersonate"],
    },
    {
      target: "darwin-arm64" as const,
      files: [
        "warp/wireproxy",
        "warp/wgcf",
        "warp/LICENSE.wireproxy",
        "warp/LICENSE.wgcf",
        "warp/usque",
        "warp/LICENSE.usque",
        "tor/tor",
        "tor/geoip",
        "tor/lyrebird",
        "tor/conjure-client",
        "impersonate/curl-impersonate",
        "impersonate/LICENSE",
      ],
      executables: ["warp/wireproxy", "warp/wgcf", "warp/usque", "tor/tor", "tor/lyrebird", "tor/conjure-client", "impersonate/curl-impersonate"],
    },
  ])("$target expects the staged layout and executable list", ({ target, files, executables }) => {
    const expectations = installerDepsExpectations(target)
    expect(expectations.map((item) => item.file)).toEqual([...files])
    expect(expectations.find((item) => item.file === "warp/LICENSE.wireproxy")?.sha256).toBe(
      DEPENDENCY_LICENSES.wireproxy.sha256,
    )
    expect(expectations.find((item) => item.file === "warp/LICENSE.wgcf")?.sha256).toBe(
      DEPENDENCY_LICENSES.wgcf.sha256,
    )
    expect(expectations.find((item) => item.file === "warp/LICENSE.usque")?.sha256).toBe(
      DEPENDENCY_LICENSES.usque.sha256,
    )
    expect(expectations.find((item) => item.file === `warp/${installerDepsPins(target).wgcf.binary}`)?.sha256).toBe(
      installerDepsPins(target).wgcf.sha256,
    )
    expect(expectations.find((item) => item.file === `warp/${installerDepsPins(target).usque.binary}`)).toMatchObject({
      nonEmpty: true,
    })
    expect(
      expectations.find((item) => item.file === `impersonate/${installerDepsPins(target).impersonate.binary}`),
    ).toMatchObject({ nonEmpty: true })
    expect(expectations.find((item) => item.file === "impersonate/LICENSE")).toMatchObject({ nonEmpty: true })
    expect(installerDepsExecutables(target)).toEqual([...executables])
  })
})

describe("staged dependency verification", () => {
  test("accepts matching files and reports missing, empty, and hash-mismatched files", async () => {
    const dir = path.join(root, "verify")
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "binary"), "binary-content")
    fs.writeFileSync(path.join(dir, "license"), "license-text")
    const expectations = [
      { file: "binary", nonEmpty: true },
      { file: "license", sha256: createHash("sha256").update("license-text").digest("hex") },
    ]
    expect(await verifyInstallerDeps(dir, expectations)).toEqual([])

    fs.writeFileSync(path.join(dir, "license"), "tampered")
    const mismatch = await verifyInstallerDeps(dir, expectations)
    expect(mismatch).toHaveLength(1)
    expect(mismatch[0]).toContain("license sha256 mismatch")

    fs.writeFileSync(path.join(dir, "binary"), "")
    fs.rmSync(path.join(dir, "license"))
    const problems = await verifyInstallerDeps(dir, expectations)
    expect(problems).toContain("binary is missing or empty")
    expect(problems).toContain("license is missing")
  })
})
