import { existsSync, statSync } from "node:fs"
import path from "node:path"

// Shared optional-dependency probes. The CLI doctor, the server-side LarpCode
// settings endpoint, and the TUI warning surface all read this so the wording
// and detection strategy stay identical.

export type DependencyID = "warp" | "tor" | "impersonate"

export type Dependency = {
  id: DependencyID
  name: string
  installed: boolean
  path?: string
  detail: string
  hint: string
}

export type Proxy = {
  configured: boolean
  value?: string
}

export type Report = {
  dependencies: Dependency[]
  proxy: Proxy
  missing: number
}

const WARP_CANDIDATES = [
  "C:\\Program Files\\Cloudflare\\Cloudflare WARP\\warp-cli.exe",
  "C:\\Program Files (x86)\\Cloudflare\\Cloudflare WARP\\warp-cli.exe",
]

export function findWarp(): string | undefined {
  for (const candidate of WARP_CANDIDATES) if (existsSync(candidate)) return candidate
  return findOnPath(["warp-cli", "warp-cli.exe"])
}

export function findTor(): string | undefined {
  const binary = process.platform === "win32" ? "tor.exe" : "tor"
  const override = process.env.LARPCODE_TOR_BIN
  if (override && existsSync(override)) return override
  const bundled = findBundled("deps", "tor", binary)
  if (bundled) return bundled
  // Linux installs (for example the Arch `tor` package) provide tor on PATH
  // instead of bundling it next to the executable.
  return findOnPath([binary])
}

export function findImpersonate(): string | undefined {
  const binary = process.platform === "win32" ? "curl-impersonate.exe" : "curl-impersonate"
  const override = process.env.LARPCODE_CURL_IMPERSONATE
  if (override && override !== "0" && override.toLowerCase() !== "none" && existsSync(override)) return override
  const bundled = findBundled("deps", "impersonate", binary)
  if (bundled) return bundled
  return findOnPath([binary])
}

export function findBundled(...parts: string[]): string | undefined {
  let directory = path.dirname(process.execPath)
  for (let index = 0; index < 6; index++) {
    const candidate = path.join(directory, ...parts)
    if (existsSync(candidate)) return candidate
    const parent = path.dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return undefined
}

export function findOnPath(names: ReadonlyArray<string>): string | undefined {
  const directories = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
  const extensions =
    process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean) : [""]
  for (const directory of directories) {
    for (const name of names) {
      for (const extension of extensions) {
        const suffix = extension !== "" && !name.toLowerCase().endsWith(extension.toLowerCase()) ? extension : ""
        const candidate = path.join(directory, name + suffix)
        if (existsSync(candidate)) return candidate
      }
    }
  }
  return undefined
}

export function proxyValue(): string | undefined {
  return (
    process.env.HTTPS_PROXY ??
    process.env.https_proxy ??
    process.env.HTTP_PROXY ??
    process.env.http_proxy ??
    process.env.ALL_PROXY ??
    process.env.all_proxy
  )
}

export function redactProxy(value: string): string {
  try {
    const url = new URL(value)
    if (url.username || url.password) {
      url.username = "***"
      url.password = "***"
    }
    return url.toString()
  } catch {
    return value
  }
}

export function inspect(): Report {
  const linux = process.platform === "linux"
  const warp = findWarp()
  const tor = findTor()
  const impersonate = findImpersonate()
  const proxy = proxyValue()
  const dependencies: Dependency[] = [
    {
      id: "warp",
      name: "Cloudflare WARP",
      installed: Boolean(warp),
      path: warp,
      detail: warp ?? "You don't have Cloudflare WARP installed (warp-cli not found).",
      hint: warp
        ? "Auto-rotate can reset your egress IP through WARP."
        : linux
          ? "Optional. Install Cloudflare WARP to rotate your egress IP automatically (AUR `cloudflare-warp-bin` on Arch x86_64; there is no official Arch or aarch64 package and the daemon needs systemd, so on Arch Linux ARM / proot just skip it)."
          : "Install it from https://1.1.1.1/ to rotate your egress IP automatically.",
    },
    {
      id: "tor",
      name: "Tor",
      installed: Boolean(tor),
      path: tor,
      detail: tor ?? "Tor was not found (bundled or on PATH).",
      hint: tor
        ? "Deep resets can rotate a Tor circuit when Tor routing is enabled."
        : linux
          ? "Optional. Deep resets cannot rotate a Tor circuit. Install it with `sudo pacman -S tor` on Arch / Arch Linux ARM, or set LARPCODE_TOR_BIN."
          : "Optional. Deep resets cannot rotate a Tor circuit; WARP rotation still works. Install tor, set LARPCODE_TOR_BIN, or use the desktop build.",
    },
    {
      id: "impersonate",
      name: "curl-impersonate",
      installed: Boolean(impersonate),
      path: impersonate,
      detail: impersonate ?? "curl-impersonate was not found (bundled or on PATH).",
      hint: impersonate
        ? "opencode.ai requests carry a browser TLS fingerprint."
        : linux
          ? "Optional. opencode.ai requests fall back to the native TLS fingerprint. On Arch the AUR package is x86_64-only; on aarch64 download the `aarch64-linux-gnu` tarball from github.com/lexiforest/curl-impersonate releases and put `curl-impersonate` in ~/.local/bin (or set LARPCODE_CURL_IMPERSONATE)."
          : "Optional. opencode.ai requests fall back to the native TLS fingerprint; install curl-impersonate or use the desktop build, which bundles it.",
    },
  ]
  return {
    dependencies,
    proxy: proxy ? { configured: true, value: redactProxy(proxy) } : { configured: false },
    missing: dependencies.filter((dependency) => !dependency.installed).length,
  }
}

export function isFile(file: string): boolean {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}
