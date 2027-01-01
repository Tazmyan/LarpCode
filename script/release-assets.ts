#!/usr/bin/env bun
// Assembles and verifies the files attached to a GitHub release.
//
// Inputs (produced earlier in the release jobs):
//   installer/dist/LarpCode-Setup.exe
//   packages/cli/dist-cli/cli-windows-x64-baseline/bin/opencode.exe
//   packages/cli/dist-cli-linux/cli-linux-x64-baseline/bin/opencode
//   packages/cli/dist-cli-linux/cli-linux-arm64/bin/opencode
//   packages/cli/dist-cli-darwin/cli-darwin-x64-baseline/bin/opencode
//   packages/cli/dist-cli-darwin/cli-darwin-arm64/bin/opencode
//     (built by the Linux/macOS CLI jobs; required when
//     LARPCODE_REQUIRE_LINUX_CLI=1 / LARPCODE_REQUIRE_MAC_CLI=1, as in the
//     release workflow)
//   dist/desktop/larpcode-desktop-linux-{x64,arm64}.{AppImage,deb,rpm}
//   dist/desktop/larpcode-desktop-mac-{x64,arm64}.app.tar
//     (required when LARPCODE_REQUIRE_DESKTOP=1, as in the release workflow)
//   script/install-cli.ps1
//   script/install-cli.sh
//
// Output: dist/release/
//   LarpCode-Setup.exe
//   larpcode.exe
//   larpcode-linux-x64, larpcode-linux-arm64
//   larpcode-mac-x64, larpcode-mac-arm64
//   larpcode-desktop-linux-{x64,arm64}.{AppImage,deb,rpm}
//   larpcode-desktop-mac-{x64,arm64}.app.tar
//   install-cli.ps1
//   install-cli.sh
//   LarpCode-<version>-source.zip
//   update.json
//   cli.json
//   SHA256SUMS
//
// The script fails if the CLI does not report the expected version, if an
// input is missing or implausibly small, or if a generated manifest is invalid.
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { copyFile, mkdir, readFile, readdir, rm, stat } from "node:fs/promises"
import path from "node:path"
import { $ } from "bun"

const root = path.resolve(import.meta.dir, "..")
process.chdir(root)

const version = (await readFile("VERSION", "utf8")).trim()
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`VERSION must be semver-like, got ${version}`)

const tag = process.env.LARPCODE_TAG || `v${version}`
if (tag !== `v${version}`) throw new Error(`LARPCODE_TAG ${tag} does not match VERSION v${version}`)

const repository = process.env.GITHUB_REPOSITORY || "Tazmyan/LarpCode"
const updateUrl =
  process.env.LARPCODE_UPDATE_URL || `https://github.com/${repository}/releases/latest/download/LarpCode-Setup.exe`
if (!updateUrl.startsWith("https://")) throw new Error(`LARPCODE_UPDATE_URL must be https, got ${updateUrl}`)

const installer = "installer/dist/LarpCode-Setup.exe"
const cli = "packages/cli/dist-cli/cli-windows-x64-baseline/bin/opencode.exe"
// Keyed by `${process.platform}-${process.arch}`, which is what the
// standalone updater and install-cli.sh look up, so `larpcode upgrade`
// works on Linux (including Arch and Arch Linux ARM) and macOS with no client
// change.
const standaloneClis = [
  {
    key: "linux-x64",
    source: "packages/cli/dist-cli-linux/cli-linux-x64-baseline/bin/opencode",
    name: "larpcode-linux-x64",
    label: "Linux standalone CLI",
    requiredEnv: "LARPCODE_REQUIRE_LINUX_CLI",
  },
  {
    key: "linux-arm64",
    source: "packages/cli/dist-cli-linux/cli-linux-arm64/bin/opencode",
    name: "larpcode-linux-arm64",
    label: "Linux standalone CLI",
    requiredEnv: "LARPCODE_REQUIRE_LINUX_CLI",
  },
  {
    key: "darwin-x64",
    source: "packages/cli/dist-cli-darwin/cli-darwin-x64-baseline/bin/opencode",
    name: "larpcode-mac-x64",
    label: "macOS standalone CLI",
    requiredEnv: "LARPCODE_REQUIRE_MAC_CLI",
  },
  {
    key: "darwin-arm64",
    source: "packages/cli/dist-cli-darwin/cli-darwin-arm64/bin/opencode",
    name: "larpcode-mac-arm64",
    label: "macOS standalone CLI",
    requiredEnv: "LARPCODE_REQUIRE_MAC_CLI",
  },
] as const
const desktopArtifacts = [
  "larpcode-desktop-linux-x64.AppImage",
  "larpcode-desktop-linux-x64.deb",
  "larpcode-desktop-linux-x64.rpm",
  "larpcode-desktop-linux-arm64.AppImage",
  "larpcode-desktop-linux-arm64.deb",
  "larpcode-desktop-linux-arm64.rpm",
  "larpcode-desktop-mac-x64.app.tar",
  "larpcode-desktop-mac-arm64.app.tar",
] as const
const installScript = "script/install-cli.ps1"
const unixInstallScript = "script/install-cli.sh"
const release = path.join(root, "dist", "release")
const installerName = "LarpCode-Setup.exe"
const cliName = "larpcode.exe"
const sourceName = `LarpCode-${version}-source.zip`

async function exists(target: string) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

async function require(file: string, label: string, minimum: number) {
  if (!(await exists(file))) throw new Error(`${label} is missing: ${file}`)
  const size = (await stat(file)).size
  if (size < minimum) throw new Error(`${label} is suspiciously small: ${file} (${size} bytes)`)
}

function sha256(file: string) {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256")
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")))
  })
}

await require(installer, "installer", 50 * 1024 * 1024)
await require(cli, "standalone CLI", 20 * 1024 * 1024)
await require(installScript, "CLI install script", 1024)
await require(unixInstallScript, "Unix CLI install script", 1024)
const desktopManifest = (await Bun.file("installer/app/desktop-pkg/package.json").json()) as { version?: string }
if (desktopManifest.version !== version) {
  throw new Error(`desktop package version ${JSON.stringify(desktopManifest.version)} does not match VERSION ${version}`)
}
// The non-Windows binaries cannot be probed from the Windows job; their
// platform jobs run `--version` on them before uploading. Here we only check
// they exist and are plausibly compiled CLIs, then publish them under stable
// asset names.
const includedStandaloneClis: (typeof standaloneClis)[number][] = []
for (const standaloneCli of standaloneClis) {
  if (await exists(standaloneCli.source)) {
    await require(standaloneCli.source, `${standaloneCli.label} (${standaloneCli.key})`, 20 * 1024 * 1024)
    includedStandaloneClis.push(standaloneCli)
  } else if (process.env[standaloneCli.requiredEnv] === "1")
    throw new Error(
      `${standaloneCli.label} is missing: ${standaloneCli.source} (${standaloneCli.requiredEnv}=1)`,
    )
  else console.warn(`warning: ${standaloneCli.source} not found; release will not include ${standaloneCli.name}`)
}
const includedDesktopArtifacts: string[] = []
for (const name of desktopArtifacts) {
  const source = path.join("dist", "desktop", name)
  if (await exists(source)) {
    await require(source, `Desktop artifact (${name})`, 20 * 1024 * 1024)
    includedDesktopArtifacts.push(name)
  } else if (process.env.LARPCODE_REQUIRE_DESKTOP === "1")
    throw new Error(`Desktop artifact is missing: ${source} (LARPCODE_REQUIRE_DESKTOP=1)`)
  else console.warn(`warning: ${source} not found; release will not include ${name}`)
}

if (process.platform !== "win32") throw new Error("release-assets.ts runs on Windows")
const probe = Bun.spawnSync([path.resolve(cli), "--version"])
if (probe.exitCode !== 0) {
  throw new Error(`larpcode.exe --version failed: ${probe.stderr.toString().trim() || `exit ${probe.exitCode}`}`)
}
const reported = probe.stdout.toString().trim()
if (reported !== `larpcode v${version}`) {
  throw new Error(`larpcode.exe --version reported ${JSON.stringify(reported)}, expected "larpcode v${version}"`)
}

await rm(release, { recursive: true, force: true })
await mkdir(release, { recursive: true })

await copyFile(installer, path.join(release, installerName))
await copyFile(cli, path.join(release, cliName))
for (const standaloneCli of includedStandaloneClis)
  await copyFile(standaloneCli.source, path.join(release, standaloneCli.name))
for (const name of includedDesktopArtifacts)
  await copyFile(path.join("dist", "desktop", name), path.join(release, name))
await copyFile(installScript, path.join(release, "install-cli.ps1"))
// Normalize to LF: this script runs on the Windows release job, where a
// checkout can hand us a CRLF install-cli.sh, and a CRLF shell script fails
// on Linux/macOS with `set: invalid option: -` / `$'\r': command not found`.
await Bun.write(
  path.join(release, "install-cli.sh"),
  (await readFile(unixInstallScript, "utf8")).replaceAll("\r\n", "\n"),
)
await $`git archive --format=zip --prefix=LarpCode-${version}/ -o ${path.join(release, sourceName)} HEAD`

const installerSha = await sha256(path.join(release, installerName))
const cliSha = await sha256(path.join(release, cliName))
const standaloneCliShas = new Map<string, string>()
for (const standaloneCli of includedStandaloneClis)
  standaloneCliShas.set(standaloneCli.key, await sha256(path.join(release, standaloneCli.name)))

await Bun.write(
  path.join(release, "update.json"),
  JSON.stringify({ version, url: updateUrl, sha256: installerSha, notes: "" }, null, 2) + "\n",
)
await Bun.write(
  path.join(release, "cli.json"),
  JSON.stringify(
    {
      version,
      assets: {
        "win32-x64": {
          url: `https://github.com/${repository}/releases/download/${tag}/${cliName}`,
          sha256: cliSha,
        },
        ...Object.fromEntries(
          includedStandaloneClis.map((standaloneCli) => [
            standaloneCli.key,
            {
              url: `https://github.com/${repository}/releases/download/${tag}/${standaloneCli.name}`,
              sha256: standaloneCliShas.get(standaloneCli.key)!,
            },
          ]),
        ),
      },
    },
    null,
    2,
  ) + "\n",
)

const names = (await readdir(release, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name !== "SHA256SUMS")
  .map((entry) => entry.name)
  .sort()
const sums = await Promise.all(names.map(async (name) => `${await sha256(path.join(release, name))}  ${name}`))
await Bun.write(path.join(release, "SHA256SUMS"), sums.join("\n") + "\n")

// Read the manifests back so a typo cannot ship a feed the CLIs reject.
const update = (await Bun.file(path.join(release, "update.json")).json()) as {
  version?: string
  url?: string
  sha256?: string
}
if (update.version !== version) throw new Error("update.json has the wrong version")
if (update.url !== updateUrl) throw new Error("update.json has the wrong url")
if (update.sha256 !== installerSha) throw new Error("update.json has the wrong installer sha256")

const manifest = (await Bun.file(path.join(release, "cli.json")).json()) as {
  version?: string
  assets?: Record<string, { url?: string; sha256?: string }>
}
if (manifest.version !== version) throw new Error("cli.json has the wrong version")
if (manifest.assets?.["win32-x64"]?.sha256 !== cliSha) throw new Error("cli.json has the wrong CLI sha256")
if (!manifest.assets?.["win32-x64"]?.url?.endsWith(`/${tag}/${cliName}`)) {
  throw new Error("cli.json has the wrong CLI url")
}
for (const standaloneCli of includedStandaloneClis) {
  if (manifest.assets?.[standaloneCli.key]?.sha256 !== standaloneCliShas.get(standaloneCli.key))
    throw new Error(`cli.json has the wrong ${standaloneCli.key} CLI sha256`)
  if (!manifest.assets?.[standaloneCli.key]?.url?.endsWith(`/${tag}/${standaloneCli.name}`)) {
    throw new Error(`cli.json has the wrong ${standaloneCli.key} CLI url`)
  }
}

const shippedInstallScript = await readFile(path.join(release, "install-cli.sh"), "utf8")
if (shippedInstallScript.includes("\r")) throw new Error("install-cli.sh must ship with LF line endings")

console.log(`release assets for LarpCode ${version} (${tag}):`)
for (const line of sums) {
  const [hash, name] = line.split("  ")
  const size = (await stat(path.join(release, name!))).size
  console.log(`  ${name}  ${(size / 1024 / 1024).toFixed(1)} MB  ${hash!.slice(0, 12)}…`)
}
