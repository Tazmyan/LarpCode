import { execFileSync } from "node:child_process"
import fs from "node:fs"
import type { VpnEndpoint } from "@opencode/util/larpcode-egress-state"
import type { VpnProvider } from "@opencode/util/larpcode-settings"

export type WireguardConfig = {
  privateKey?: string
  address?: string
  dns?: string
  publicKey?: string
  presharedKey?: string
  endpoint?: string
}

export type VpnResolutionOptions = {
  provider: VpnProvider
  proxyUrl?: string
  oauthToken?: string
  wireguardConfig?: string
  fetchImpl?: typeof fetch
}

/**
 * Parse a WireGuard `.conf` file path or inline INI text into key fields.
 */
export function parseWireguardConfig(rawOrPath: string): WireguardConfig {
  const trimmed = rawOrPath.trim()
  if (!trimmed) return {}
  let text = trimmed
  if (!trimmed.includes("[Interface]") && !trimmed.includes("[Peer]")) {
    try {
      if (fs.existsSync(trimmed)) {
        if (trimmed.toLowerCase().endsWith(".zip")) {
          try {
            text = execFileSync("unzip", ["-p", trimmed, "*.conf"], { encoding: "utf8", timeout: 5_000 })
          } catch {
            text = execFileSync(
              "python3",
              [
                "-c",
                "import sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);n=[x for x in z.namelist() if x.endswith('.conf')];sys.stdout.write(z.read(n[0]).decode() if n else '')",
                trimmed,
              ],
              { encoding: "utf8", timeout: 5_000 },
            )
          }
        } else {
          text = fs.readFileSync(trimmed, "utf8")
        }
      }
    } catch {
      /* treat as inline if unreadable */
    }
  }
  const out: WireguardConfig = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#") || line.startsWith("[")) continue
    const eq = line.indexOf("=")
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim().toLowerCase()
    const val = line.slice(eq + 1).trim()
    if (!val) continue
    if (key === "privatekey") out.privateKey = val
    else if (key === "address") out.address = val
    else if (key === "dns") out.dns = val
    else if (key === "publickey") out.publicKey = val
    else if (key === "presharedkey") out.presharedKey = val
    else if (key === "endpoint") out.endpoint = val
  }
  return out
}

const PROVIDER_OAUTH_ENDPOINTS: Record<Exclude<VpnProvider, "custom">, string> = {
  airvpn: "https://airvpn.org/api/userinfo/",
  mullvad: "https://api.mullvad.net/app/v1/me",
  proton: "https://vpn-api.proton.me/vpn/v1/logicals",
}

/**
 * Verify an OAuth Bearer token or provider API key against the configured VPN
 * provider API. Returns provider account/server metadata when reachable.
 */
export async function verifyVpnOauthToken(
  provider: VpnProvider,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; label: string; detail?: string }> {
  const cleaned = token.trim()
  if (!cleaned) return { ok: false, label: provider, detail: "empty OAuth/API token" }
  if (provider === "custom") return { ok: true, label: "Custom VPN" }

  const url = PROVIDER_OAUTH_ENDPOINTS[provider]
  const headers: Record<string, string> =
    provider === "airvpn"
      ? { "API-KEY": cleaned, Authorization: `Bearer ${cleaned}`, Accept: "application/json" }
      : { Authorization: `Bearer ${cleaned}`, Accept: "application/json" }

  try {
    const res = await fetchImpl(url, { method: "GET", headers })
    if (!res.ok) {
      return { ok: false, label: provider, detail: `${provider} API returned HTTP ${res.status}` }
    }
    return { ok: true, label: provider === "airvpn" ? "AirVPN" : provider === "mullvad" ? "Mullvad" : "Proton VPN" }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, label: provider, detail: `${provider} OAuth/API check failed: ${msg}` }
  }
}

/**
 * Resolve a usable `VpnEndpoint` from LarpCode VPN settings.
 * Returns `undefined` when no VPN settings are configured.
 * Throws an actionable error if VPN is partially configured without a reachable
 * local HTTP/SOCKS5 proxy URL.
 */
export async function resolveVpnEndpoint(options: VpnResolutionOptions): Promise<VpnEndpoint | undefined> {
  const proxyUrl = options.proxyUrl?.trim() ?? ""
  const oauthToken = options.oauthToken?.trim() ?? ""
  const wireguardConfig = options.wireguardConfig?.trim() ?? ""
  const provider = options.provider

  if (!proxyUrl && !oauthToken && !wireguardConfig) {
    return undefined
  }

  let providerLabel =
    provider === "airvpn" ? "AirVPN" : provider === "mullvad" ? "Mullvad" : provider === "proton" ? "Proton VPN" : "Custom VPN"

  if (oauthToken) {
    const check = await verifyVpnOauthToken(provider, oauthToken, options.fetchImpl)
    if (!check.ok && !proxyUrl) {
      throw new Error(check.detail ?? `${providerLabel} OAuth/API authentication failed`)
    }
    if (check.ok) providerLabel = check.label
  }

  const wg = wireguardConfig ? parseWireguardConfig(wireguardConfig) : {}

  if (proxyUrl) {
    let parsed: URL
    try {
      parsed = new URL(proxyUrl)
    } catch {
      throw new Error(`Invalid vpnProxyUrl: ${proxyUrl}`)
    }
    const isSocks = parsed.protocol === "socks5:" || parsed.protocol === "socks5h:"
    const label = wg.endpoint ? `${providerLabel} (${wg.endpoint})` : providerLabel
    return {
      httpUrl: proxyUrl,
      ...(isSocks ? { socksUrl: proxyUrl } : {}),
      provider,
      label,
    }
  }

  if (wg.endpoint) {
    throw new Error(
      `${providerLabel} WireGuard config parsed (endpoint ${wg.endpoint}), but vpnProxyUrl is not set. Start a local userspace proxy (e.g. wireproxy, gluetun, or Eddie) and set vpnProxyUrl / LARPCODE_VPN_PROXY.`,
    )
  }

  throw new Error(
    `${providerLabel} OAuth/API token verified, but no local VPN proxy is configured. Set vpnProxyUrl (or LARPCODE_VPN_PROXY) to your local VPN HTTP/SOCKS5 proxy URL.`,
  )
}
