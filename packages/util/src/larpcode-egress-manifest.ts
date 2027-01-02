// Pinned dependency manifest for LarpCode's app-scoped WARP, Psiphon, Lantern, and Tor tunnels.
// Every runtime download is verified against the SHA256 recorded here before
// extraction or installation. Bundled copies are preferred by the resolver.

export type EgressDependencyID =
  | "wireproxy"
  | "wgcf"
  | "usque"
  | "tor"
  | "impersonate"
  | "psiphon"
  | "lantern"

/**
 * Assets pinned in the manifest. Tor pluggable transports are downloaded from
 * the same pinned Tor Expert Bundle archive as `tor` but tracked under their
 * own managed install directory so a missing PT can be fetched on its own.
 */
export type TorTransportAssetID = "lyrebird" | "conjure-client"

export type PinnedAssetID = EgressDependencyID | TorTransportAssetID

export type EgressAsset = {
  readonly id: PinnedAssetID
  readonly name: string
  readonly version: string
  readonly platform: NodeJS.Platform | "any"
  readonly arch: NodeJS.Architecture | "any"
  readonly url: string
  readonly sha256: string
  readonly binary: string
  readonly archive: "tar.gz" | "zip" | "file"
}

export const WIREPROXY_VERSION = "1.1.3"
export const WGCF_VERSION = "2.3.1"
export const USQUE_VERSION = "5.0.0"
export const TOR_VERSION = "16.0.1"
export const IMPERSONATE_VERSION = "2.3.2"
export const PSIPHON_VERSION = "5ef8dc79"
export const LANTERN_VERSION = "external"

const WIREPROXY_RELEASE = "https://github.com/windtf/wireproxy/releases/download/v1.1.3"
const WGCF_RELEASE = "https://github.com/ViRb3/wgcf/releases/download/v2.3.1"
const USQUE_RELEASE = "https://github.com/Diniboy1123/usque/releases/download/v5.0.0"
const TOR_RELEASE = "https://archive.torproject.org/tor-package-archive/torbrowser/16.0.1"
const IMPERSONATE_RELEASE = "https://github.com/lexiforest/curl-impersonate/releases/download/v2.3.2"
const PSIPHON_CORE_URL =
  "https://raw.githubusercontent.com/Psiphon-Labs/psiphon-tunnel-core-binaries/5ef8dc79dc7cb19b0db998bbe6c595e856f49439/windows/psiphon-tunnel-core-i686.exe"

const IMPERSONATE_SHA: Record<string, string> = {
  "x86_64-win32": "94affc91c64991552403d427cf0e6656ee74f85dcbe58c0ba389f540819f40db",
  "arm64-win32": "e9c1d8d5b4d2001835b1de92dde9b6ce49ee9ab621b612eaa53a5cd4db5408d8",
  "x86_64-linux-gnu": "bc9bd2522fe1850dd54c0fff189c8dd606df3f222ab2a905f2dd255123c3f495",
  "aarch64-linux-gnu": "35a351db883f5ce82945bd8280c727b08e27aa48594d4eb9e091d8c80e936d52",
  "x86_64-macos": "4e9fe855a34d011de88bf216c196f6957624526678b99b4f2135acc9ffa8c156",
  "arm64-macos": "638ed43cc93cb5da91f794ff23fce1735fec3dc5c09ee87cc499d802c25d2d35",
}

const WIREPROXY_SHA: Record<string, string> = {
  "windows/amd64": "bce041ea9fe0f8a3351301dcbe29cdf6a523bb25cf9c62f17ebb5699a8051d0f",
  "linux/amd64": "e88c1d090740373fc606c1bafd81d9a5eadc642cce5667616e20e9d7a444f51c",
  "linux/arm64": "370e00bd2167960d1ecd1c3c1439715bbaa94a0a110a2040468670c9af6021b6",
  "darwin/amd64": "5d89742a0f381d9508d3ad828a0d300dceee24fa49015427eaff42a23f7a50bd",
  "darwin/arm64": "28d34342c48c309b628d9c06ab4efc05b82fba49821f360605c02139c02547a5",
}

const WGCF_SHA: Record<string, string> = {
  "windows/amd64": "e222fd9443d7cb3264d825a3e86967797fc9c938507c5d93e3cc21e4aed11dcc",
  "windows/arm64": "e1775f9ec51127155fb8fbcf21b33a59249cda88cbf120c2ad9ca76acf5d3206",
  "linux/amd64": "4fb7a136aa470ece11d17949c7db07b040ec9c604742dc8680bcf1889f85d0c8",
  "linux/arm64": "710ab2d8ac145d81a4cf0c11bdb0e05914f77ae2a45f67b87e718d84b4cb7301",
  "darwin/amd64": "de295a28dd7503cd779c9afa2bf2e59435107bace94bdc0b57b66d8c9d9408ad",
  "darwin/arm64": "45be8d5ea91fd0b938a1775fd3e0b29a33b756b6cc67a0a9f305bcf86ff608c2",
}

const USQUE_SHA: Record<string, string> = {
  "windows/amd64": "0d0f9d9083386a3e73922839d9ade8bcdd1347d12534a5b944e1850865484dd3",
  "linux/amd64": "5a59df1db181e4bb3b8f362534c033d5a547477656c231b6bea906b01ce7be72",
  "linux/arm64": "8139041c0eaf372c2dd5408c3be0bfee56b736d50aba4d03ef1856b135783531",
  "darwin/amd64": "c8e9e9aafdda82d3c38a1a18032dc59d47fcd520e280e88bd9aa599e34a495a9",
  "darwin/arm64": "839cf55b34e16ea3b5746c5a097b569f3f89302681cd1cf293e42d5928ec6fa0",
}

const TOR_SHA: Record<string, string> = {
  "windows-x86_64": "9eed3c3ff1fe43df034ce360196c9ec95472560d77ff55614d0cd5120edea27b",
  "linux-x86_64": "7039cb16060ab22e669852e55774d894b55f25ea8bd0ab7194d3478429a58725",
  "linux-aarch64": "67040520d44c87ccaaf5aa7df0dc1ff122eb938dbb600ae7722e8b6b75282a4b",
  "macos-x86_64": "15464d99adc3bb4de1308260d79878336b04a1ac1aeff83e10f192de7d235946",
  "macos-aarch64": "0b7d022017c31e3f972d06465bcd7ac50feb66ac825547419a934914fe4bb156",
}

function normalizeArch(arch: string): "amd64" | "arm64" | undefined {
  if (arch === "x64" || arch === "amd64") return "amd64"
  if (arch === "arm64" || arch === "aarch64") return "arm64"
  return undefined
}

function wireproxyAsset(platform: NodeJS.Platform, arch: string): EgressAsset | undefined {
  const os = platform === "win32" ? "windows" : platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : undefined
  const a = normalizeArch(arch)
  if (!os || !a) return undefined
  const key = `${os}/${a}`
  const sha256 = WIREPROXY_SHA[key]
  if (!sha256) return undefined
  return {
    id: "wireproxy",
    name: "wireproxy",
    version: WIREPROXY_VERSION,
    platform: os === "windows" ? "win32" : os === "darwin" ? "darwin" : "linux",
    arch: a === "amd64" ? "x64" : "arm64",
    url: `${WIREPROXY_RELEASE}/wireproxy_${os}_${a}.tar.gz`,
    sha256,
    binary: os === "windows" ? "wireproxy.exe" : "wireproxy",
    archive: "tar.gz",
  }
}

function wgcfAsset(platform: NodeJS.Platform, arch: string): EgressAsset | undefined {
  const os = platform === "win32" ? "windows" : platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : undefined
  const a = normalizeArch(arch)
  if (!os || !a) return undefined
  const key = `${os}/${a}`
  const sha256 = WGCF_SHA[key]
  if (!sha256) return undefined
  const suffix = os === "windows" ? ".exe" : ""
  return {
    id: "wgcf",
    name: "wgcf",
    version: WGCF_VERSION,
    platform: os === "windows" ? "win32" : os === "darwin" ? "darwin" : "linux",
    arch: a === "amd64" ? "x64" : "arm64",
    url: `${WGCF_RELEASE}/wgcf_${WGCF_VERSION}_${os}_${a}${suffix}`,
    sha256,
    binary: `wgcf${suffix}`,
    archive: "file",
  }
}

function usqueAsset(platform: NodeJS.Platform, arch: string): EgressAsset | undefined {
  const os = platform === "win32" ? "windows" : platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : undefined
  const a = normalizeArch(arch)
  if (!os || !a) return undefined
  const key = `${os}/${a}`
  const sha256 = USQUE_SHA[key]
  if (!sha256) return undefined
  const suffix = os === "windows" ? ".exe" : ""
  return {
    id: "usque",
    name: "usque",
    version: USQUE_VERSION,
    platform: os === "windows" ? "win32" : os === "darwin" ? "darwin" : "linux",
    arch: a === "amd64" ? "x64" : "arm64",
    url: `${USQUE_RELEASE}/usque_${USQUE_VERSION}_${os}_${a}.zip`,
    sha256,
    binary: `usque${suffix}`,
    archive: "zip",
  }
}

function torAsset(platform: NodeJS.Platform, arch: string): EgressAsset | undefined {
  const a = normalizeArch(arch)
  if (!a) return undefined
  let slug: string | undefined
  if (platform === "win32" && a === "amd64") slug = "windows-x86_64"
  else if (platform === "linux" && a === "amd64") slug = "linux-x86_64"
  else if (platform === "linux" && a === "arm64") slug = "linux-aarch64"
  else if (platform === "darwin" && a === "amd64") slug = "macos-x86_64"
  else if (platform === "darwin" && a === "arm64") slug = "macos-aarch64"
  if (!slug) return undefined
  const sha256 = TOR_SHA[slug]
  if (!sha256) return undefined
  return {
    id: "tor",
    name: "Tor Expert Bundle",
    version: TOR_VERSION,
    platform,
    arch: a === "amd64" ? "x64" : "arm64",
    url: `${TOR_RELEASE}/tor-expert-bundle-${slug}-${TOR_VERSION}.tar.gz`,
    sha256,
    binary: platform === "win32" ? "tor.exe" : "tor",
    archive: "tar.gz",
  }
}

function torTransportAsset(
  id: TorTransportAssetID,
  platform: NodeJS.Platform,
  arch: string,
): EgressAsset | undefined {
  const tor = torAsset(platform, arch)
  if (!tor) return undefined
  const name = id === "lyrebird" ? "lyrebird" : "conjure-client"
  return {
    id,
    name,
    version: TOR_VERSION,
    platform: tor.platform,
    arch: tor.arch,
    url: tor.url,
    sha256: tor.sha256,
    binary: platform === "win32" ? `${name}.exe` : name,
    archive: "tar.gz",
  }
}

function impersonateAsset(platform: NodeJS.Platform, arch: string): EgressAsset | undefined {
  const a = normalizeArch(arch)
  if (!a) return undefined
  const os = platform === "win32" ? "win32" : platform === "darwin" ? "macos" : platform === "linux" ? "linux-gnu" : undefined
  if (!os) return undefined
  const cpu = a === "amd64" ? "x86_64" : "arm64"
  let slug: string
  if (os === "win32") slug = `${cpu}-win32`
  else if (os === "macos") slug = `${cpu}-macos`
  else slug = `${a === "amd64" ? "x86_64" : "aarch64"}-linux-gnu`
  const sha256 = IMPERSONATE_SHA[slug]
  if (!sha256) return undefined
  return {
    id: "impersonate",
    name: "curl-impersonate",
    version: IMPERSONATE_VERSION,
    platform,
    arch: a === "amd64" ? "x64" : "arm64",
    url: `${IMPERSONATE_RELEASE}/curl-impersonate-v${IMPERSONATE_VERSION}.${slug}.tar.gz`,
    sha256,
    binary: platform === "win32" ? "curl-impersonate.exe" : "curl-impersonate",
    archive: "tar.gz",
  }
}


function psiphonAsset(platform: NodeJS.Platform, arch: string): EgressAsset | undefined {
  if (platform !== "win32") return undefined
  const a = normalizeArch(arch)
  if (!a) return undefined
  return {
    id: "psiphon",
    name: "Psiphon",
    version: PSIPHON_VERSION,
    platform: "win32",
    arch: a === "amd64" ? "x64" : "arm64",
    url: PSIPHON_CORE_URL,
    sha256: "1e211bdd7a584faa9f9bad345595ed57249e6b867d17bb5da4c70a6f0e041db4",
    binary: "psiphon-tunnel-core.exe",
    archive: "file",
  }
}

export function resolveAsset(
  id: PinnedAssetID,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): EgressAsset | undefined {
  if (id === "wireproxy") return wireproxyAsset(platform, arch)
  if (id === "wgcf") return wgcfAsset(platform, arch)
  if (id === "usque") return usqueAsset(platform, arch)
  if (id === "tor") return torAsset(platform, arch)
  if (id === "lyrebird" || id === "conjure-client") return torTransportAsset(id, platform, arch)
  if (id === "psiphon") return psiphonAsset(platform, arch)
  if (id === "lantern") return undefined
  return impersonateAsset(platform, arch)
}

/**
 * MASQUE needs the `usque` asset. Platforms without one (Windows arm64) fall
 * back to WireGuard instead of leaving the default protocol broken.
 */
export function resolveWarpProtocol(
  protocol: "wireguard" | "masque",
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): "wireguard" | "masque" {
  if (protocol === "masque" && !resolveAsset("usque", platform, arch)) return "wireguard"
  return protocol
}

export function allAssets(): EgressAsset[] {
  const result: EgressAsset[] = []
  for (const platform of ["win32", "linux", "darwin"] as const) {
    for (const arch of ["x64", "arm64"]) {
      for (const id of [
        "wireproxy",
        "wgcf",
        "usque",
        "tor",
        "impersonate",
        "lyrebird",
        "conjure-client",
        "psiphon",
      ] as const) {
        const asset = resolveAsset(id, platform, arch)
        if (asset) result.push(asset)
      }
    }
  }
  return result
}

export function missingAssetMessage(id: PinnedAssetID, platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  if (id === "wireproxy" && platform === "win32" && (arch === "arm64" || arch === "aarch64"))
    return "WARP is not available on Windows arm64 (no wireproxy release). Use Tor or Direct."
  if (id === "usque" && platform === "win32" && (arch === "arm64" || arch === "aarch64"))
    return "WARP MASQUE is not available on Windows arm64 (no usque release). Switch the WARP protocol to WireGuard, Tor, or Direct."
  if (id === "impersonate")
    return `curl-impersonate is not available for ${platform}/${arch}. Use native fetch or another network mode.`
  if (id === "lyrebird" || id === "conjure-client")
    return `${id} is not available for ${platform}/${arch} (no Tor Expert Bundle). Use Direct or another network mode.`
  if (id === "psiphon")
    return `Psiphon is only bundled for Windows; put psiphon-tunnel-core in the Psiphon app folder or on PATH, or set LARPCODE_PSIPHON_CORE.`
  if (id === "lantern")
    return `Lantern is not bundled: install the Lantern app or put lantern-radiance on PATH, or set LARPCODE_LANTERN_CORE.`
  const label = id === "wireproxy" ? "WARP" : id === "wgcf" ? "WARP" : id === "usque" ? "WARP MASQUE" : "Tor"
  return `${label} is not available for ${platform}/${arch}. Use Direct or another network mode.`
}

export const dependencyEnv: Record<PinnedAssetID, string> = {
  wireproxy: "LARPCODE_WIREPROXY_BIN",
  wgcf: "LARPCODE_WGCF_BIN",
  usque: "LARPCODE_USQUE_BIN",
  tor: "LARPCODE_TOR_BIN",
  impersonate: "LARPCODE_CURL_IMPERSONATE",
  lyrebird: "LARPCODE_LYREBIRD_BIN",
  "conjure-client": "LARPCODE_CONJURE_CLIENT_BIN",
  psiphon: "LARPCODE_PSIPHON_CORE",
  lantern: "LARPCODE_LANTERN_CORE",
}

export type DependencyLicense = {
  readonly url: string
  readonly sha256: string
}

// License texts are fetched from the pinned release tags and verified like
// the binaries so bundled installs ship the exact upstream notices.
export const DEPENDENCY_LICENSES: Record<"wireproxy" | "wgcf" | "usque" | "impersonate", DependencyLicense> = {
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
}
