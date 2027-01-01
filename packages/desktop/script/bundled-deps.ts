import { chmod, stat } from "node:fs/promises"
import { existsSync } from "node:fs"
import path from "node:path"
import {
  installerDepsExecutables,
  installerDepsExpectations,
  verifyInstallerDeps,
  type InstallerDepsTarget,
} from "../../util/src/larpcode-installer-deps"

// Maps the desktop CLI target to the installer-deps target staged by
// script/fetch-installer-deps.ts. Windows arm64 has no wireproxy release, so
// its desktop package relies on runtime auto-install for Tor (and reports WARP
// unavailable), matching the runtime dependency resolver.
const TARGETS = {
  "win32/x64": "windows-x64",
  "linux/x64": "linux-x64",
  "linux/arm64": "linux-arm64",
  "darwin/x64": "darwin-x64",
  "darwin/arm64": "darwin-arm64",
} as const satisfies Record<string, InstallerDepsTarget>

export function bundledDepsTarget(target: { os: string; cpu: string }): InstallerDepsTarget | undefined {
  const key = `${target.os}/${target.cpu}`

  return key in TARGETS ? TARGETS[key as keyof typeof TARGETS] : undefined
}

export function bundledDepsFilter(): string[] {
  return ["warp/**", "tor/**", "impersonate/**"]
}

export async function prepareBundledDeps(resources: string, target: InstallerDepsTarget | undefined) {
  if (!target) return

  const root = path.join(resources, "deps")
  const exists = await stat(root).then(
    (info) => info.isDirectory(),
    () => false,
  )

  // A stripped local package without installer deps still works through
  // runtime auto-install. If a deps tree is present, it must be complete and
  // match the target so a wrong-platform fetch cannot be shipped silently.
  if (!exists) return

  const problems = await verifyInstallerDeps(root, installerDepsExpectations(target))

  if (problems.length > 0) {
    throw new Error(
      [
        `Bundled egress dependencies for ${target} are incomplete under ${root}:`,
        ...problems.map((problem) => `  - ${problem}`),
        `Run \`bun run script/fetch-installer-deps.ts --target=${target}\` before packaging.`,
      ].join("\n"),
    )
  }

  if (target === "windows-x64") return

  await markBundledDepsExecutable(root, target)

  // Unsigned desktop builds still need valid signatures for helper binaries
  // to launch on Apple Silicon; a real signing identity re-signs them later.
  if (target.startsWith("darwin-") && process.platform === "darwin") {
    const { spawnSync } = await import("node:child_process")
    for (const file of installerDepsExecutables(target)) {
      const result = spawnSync("codesign", ["--force", "--sign", "-", path.join(root, file)], { stdio: "inherit" })
      if (result.status !== 0) throw new Error(`Failed to ad-hoc sign bundled dependency ${file}`)
    }
  }
}

export async function markBundledDepsExecutable(root: string, target: InstallerDepsTarget) {
  if (target === "windows-x64") return

  for (const file of installerDepsExecutables(target)) await chmod(path.join(root, file), 0o755)
}

// electron-builder resolves mac.binaries relative to the .app bundle. List the
// bundled helpers only when they were staged for a macOS target: osx-sign
// appends explicit binaries even if the paths are missing, which would break
// signing for stripped local packages that rely on runtime auto-install.
export function macBundledBinaries(root: string, target: InstallerDepsTarget | undefined): string[] | undefined {
  if (!target || !target.startsWith("darwin-")) return undefined

  const files = installerDepsExecutables(target)
  if (!files.every((file) => existsSync(path.join(root, file)))) return undefined

  return files.map((file) => `Contents/Resources/deps/${file}`)
}
