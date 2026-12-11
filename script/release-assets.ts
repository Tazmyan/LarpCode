#!/usr/bin/env bun
// Assembles and verifies the files attached to a GitHub release.
//
// Inputs (produced earlier in the release jobs):
//   installer/dist/LarpCode-Setup.exe
//   packages/cli/dist-cli/cli-windows-x64-baseline/bin/opencode.exe
//   packages/cli/dist-cli-linux/cli-linux-x64-baseline/bin/opencode
//   packages/cli/dist-cli-linux/cli-linux-arm64/bin/opencode
//     (built by the Linux CLI jobs; required when
//     LARPCODE_REQUIRE_LINUX_CLI=1, as in the release workflow)
//   script/install-cli.ps1
//   script/install-cli.sh
//
// Output: dist/release/
//   LarpCode-Setup.exe
//   larpcode.exe
//   larpcode-linux-x64, larpcode-linux-arm64 (when the Linux CLIs were built)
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
// works on Linux (including Arch and Arch Linux ARM) with no client change.
const linuxClis = [
  {
    key: "linux-x64",
    source: "packages/cli/dist-cli-linux/cli-linux-x64-baseline/bin/opencode",
    name: "larpcode-linux-x64",
  },
  {
    key: "linux-arm64",
    source: "packages/cli/dist-cli-linux/cli-linux-arm64/bin/opencode",
    name: "larpcode-linux-arm64",
  },
] as const
const installScript = "script/install-cli.ps1"
const linuxInstallScript = "script/install-cli.sh"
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
await require(linuxInstallScript, "Linux CLI install script", 1024)
// The Linux binaries cannot be probed from the Windows job; the Linux jobs
// run `--version` on them before uploading. Here we only check they exist
// and are plausibly compiled CLIs, then publish them under stable asset
// names.
const includedLinuxClis: (typeof linuxClis)[number][] = []
for (const linuxCli of linuxClis) {
  if (await exists(linuxCli.source)) {
    await require(linuxCli.source, `Linux standalone CLI (${linuxCli.key})`, 20 * 1024 * 1024)
    includedLinuxClis.push(linuxCli)
  } else if (process.env.LARPCODE_REQUIRE_LINUX_CLI === "1")
    throw new Error(`Linux standalone CLI is missing: ${linuxCli.source} (LARPCODE_REQUIRE_LINUX_CLI=1)`)
  else console.warn(`warning: ${linuxCli.source} not found; release will not include ${linuxCli.name}`)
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
for (const linuxCli of includedLinuxClis) await copyFile(linuxCli.source, path.join(release, linuxCli.name))
await copyFile(installScript, path.join(release, "install-cli.ps1"))
// Normalize to LF: this script runs on the Windows release job, where a
// checkout can hand us a CRLF install-cli.sh, and a CRLF shell script fails
// on Linux with `set: invalid option: -` / `$'\r': command not found`.
await Bun.write(
  path.join(release, "install-cli.sh"),
  (await readFile(linuxInstallScript, "utf8")).replaceAll("\r\n", "\n"),
)
await $`git archive --format=zip --prefix=LarpCode-${version}/ -o ${path.join(release, sourceName)} HEAD`

const installerSha = await sha256(path.join(release, installerName))
const cliSha = await sha256(path.join(release, cliName))
const linuxCliShas = new Map<string, string>()
for (const linuxCli of includedLinuxClis)
  linuxCliShas.set(linuxCli.key, await sha256(path.join(release, linuxCli.name)))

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
          includedLinuxClis.map((linuxCli) => [
            linuxCli.key,
            {
              url: `https://github.com/${repository}/releases/download/${tag}/${linuxCli.name}`,
              sha256: linuxCliShas.get(linuxCli.key)!,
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
for (const linuxCli of includedLinuxClis) {
  if (manifest.assets?.[linuxCli.key]?.sha256 !== linuxCliShas.get(linuxCli.key))
    throw new Error(`cli.json has the wrong ${linuxCli.key} CLI sha256`)
  if (!manifest.assets?.[linuxCli.key]?.url?.endsWith(`/${tag}/${linuxCli.name}`)) {
    throw new Error(`cli.json has the wrong ${linuxCli.key} CLI url`)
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
