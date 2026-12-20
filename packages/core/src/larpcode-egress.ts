export * as LarpcodeEgress from "./larpcode-egress.js"

import { appendFileSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import type { Egress } from "@opencode/util/larpcode-settings"
import { resolved } from "@opencode/util/larpcode-settings"
import { installImpersonateFetchOverride, uninstallImpersonateFetchOverride } from "@opencode/util/larpcode-impersonate-fetch"
import { ensureWarpConnected, rotateWarpEgress } from "@opencode/util/larpcode-warp"
import { ensureTor, probeExitIp, signalNewNym } from "./larpcode-tor.js"
import {
  installGlobalFetchOverride,
  installSocksRoutingDispatcher,
  recycleTorPool,
  recycleWarpPool,
  TOR_ROUTE,
  uninstallGlobalFetchOverride,
  WARP_ROUTE,
  type SocksRoute,
} from "./larpcode-socks-dispatcher.js"

// One egress rotation entry point for both the automatic free-limit path and
// the manual reset. The selected route is the persisted `egress` setting:
//
//   warp: Cloudflare WARP in proxy mode — only opencode.ai traffic is routed
//         through its local SOCKS5 listener (127.0.0.1:40000); rotate its
//         registration and verify the daemon is Connected afterwards. The
//         system routing table is never touched, so remote access to the
//         machine survives (the old full-tunnel mode captured everything).
//   tor:  only opencode.ai traffic is routed through the bundled Tor SOCKS
//         proxy; rotate a circuit and verify the exit address. Every other
//         app and every BYOK provider keeps the normal connection.
//
// The outcome is structured so the HTTP routes can return it as JSON and the
// UI can show the address transition (or the exact step that failed).

export type EgressOutcome =
  | { status: "rotated"; mode: Egress; ip_before: string | null; ip_after: string; steps: string[] }
  | { status: "same_ip"; mode: Egress; ip_before: string; ip_after: string; steps: string[] }
  | { status: "unverified"; mode: Egress; ip_before: string | null; ip_after: string | null; steps: string[] }
  | { status: "skipped"; mode: Egress; reason: string }
  | { status: "failed"; mode: Egress; step: string; error: string; ip_before?: string | null; steps: string[] }

function diagPath(): string {
  const data = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return join(data, "opencode", "log", "larpcode-diag.log")
}

function diag(line: string): void {
  try {
    const file = diagPath()
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { encoding: "utf8" })
  } catch {
    /* diagnostics must never break rotation */
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Switch the process-level fetch path to a SOCKS route without restarting
// the sidecar. The dispatcher + global fetch override send opencode.ai
// hosts through the route's listener (Tor 9150 / WARP proxy mode 40000);
// everything else keeps the direct connection. Reinstalling the
// TLS-impersonation wrapper underneath keeps its saved native fetch honest,
// so the order matters: drop the egress router first, then the impersonation
// wrapper, reinstall a clean wrapper over the real native fetch, then put
// the egress router back on top.
async function setSocksRouting(route: SocksRoute): Promise<{ ok: boolean; reason?: string }> {
  const installed = await installSocksRoutingDispatcher(route)
  if (!installed.installed) {
    return { ok: false, reason: installed.reason ?? `${route.label.toLowerCase()} dispatcher unavailable` }
  }
  uninstallGlobalFetchOverride()
  uninstallImpersonateFetchOverride()
  installImpersonateFetchOverride()
  installGlobalFetchOverride()
  diag(`[egress] ${route.label.toLowerCase()} routing enabled (socks5 127.0.0.1:${route.port})`)
  return { ok: true }
}

async function rotateTor(): Promise<EgressOutcome> {
  const steps: string[] = []
  const step = (line: string) => {
    steps.push(line)
    diag(`[egress:tor] ${line}`)
  }

  const ensured = await ensureTor()
  step(`ensureTor=${ensured.status}${ensured.status === "ready" ? "" : ` reason=${ensured.reason}`}`)
  if (ensured.status !== "ready") {
    return { status: "skipped", mode: "tor", reason: `tor not ready: ${ensured.reason}` }
  }

  const routed = await setSocksRouting(TOR_ROUTE)
  step(`routing=${routed.ok ? "tor" : `failed:${routed.reason ?? "unknown"}`}`)
  if (!routed.ok) {
    return {
      status: "failed",
      mode: "tor",
      step: "dispatcher",
      error: routed.reason ?? "tor dispatcher unavailable",
      steps,
    }
  }

  const ipBefore = await probeExitIp(15_000)
  step(`ip_before=${ipBefore ?? "unknown"}`)

  const nym = await signalNewNym()
  step(`newnym=${nym.ok ? "ok" : nym.response}`)
  if (!nym.ok) {
    return { status: "failed", mode: "tor", step: "newnym", error: nym.response, ip_before: ipBefore, steps }
  }

  // SIGNAL NEWNYM queues a circuit. Dropping keep-alive sockets makes the next
  // probe open a fresh tunnel instead of reusing the old exit.
  await sleep(8_000)
  await recycleTorPool()

  let ipAfter = await probeExitIp(15_000)
  for (let attempt = 0; attempt < 2 && ipAfter && ipBefore && ipAfter === ipBefore; attempt++) {
    const retry = await signalNewNym()
    if (!retry.ok) break
    await sleep(8_000)
    await recycleTorPool()
    ipAfter = await probeExitIp(15_000)
  }
  step(`ip_after=${ipAfter ?? "unknown"}`)

  if (!ipAfter) {
    return { status: "failed", mode: "tor", step: "probe-after", error: "could not read tor exit IP", ip_before: ipBefore, steps }
  }
  if (!ipBefore) {
    return { status: "unverified", mode: "tor", ip_before: null, ip_after: ipAfter, steps }
  }
  if (ipBefore === ipAfter) {
    return { status: "same_ip", mode: "tor", ip_before: ipBefore, ip_after: ipAfter, steps }
  }
  return { status: "rotated", mode: "tor", ip_before: ipBefore, ip_after: ipAfter, steps }
}

// Rotate the configured egress and return the real address transition. Never
// throws: a failed rotation is an outcome the caller can render.
export async function rotateEgress(mode?: Egress): Promise<EgressOutcome> {
  const selected = mode ?? resolved().egress
  if (selected === "tor") return rotateTor()

  // Rotate first, then point opencode.ai traffic at WARP's proxy-mode SOCKS
  // listener (a previous run may have selected Tor).
  const outcome = await rotateWarpEgress({ log: diag })
  if (outcome.status !== "skipped" && outcome.status !== "failed") {
    // Only point opencode.ai at the WARP listener once WARP is actually up
    // in proxy mode; installing it first would strand traffic on a dead
    // port when warp-cli is missing or the rotation fails.
    const routed = await setSocksRouting(WARP_ROUTE)
    if (!routed.ok) outcome.steps.unshift(`routing=failed:${routed.reason ?? "unknown"}`)
    // Drop keep-alive sockets opened through the old registration so the
    // next request leaves on the new WARP identity.
    await recycleWarpPool()
  }
  switch (outcome.status) {
    case "rotated":
      return { status: "rotated", mode: "warp", ip_before: outcome.ip_before, ip_after: outcome.ip_after, steps: outcome.steps }
    case "same_ip":
      return {
        status: "same_ip",
        mode: "warp",
        ip_before: outcome.ip_before,
        ip_after: outcome.ip_after,
        steps: outcome.steps,
      }
    case "unverified":
      return { status: "unverified", mode: "warp", ip_before: outcome.ip_before, ip_after: outcome.ip_after, steps: outcome.steps }
    case "skipped":
      return { status: "skipped", mode: "warp", reason: outcome.reason }
    case "failed":
      return {
        status: "failed",
        mode: "warp",
        step: outcome.step,
        error: outcome.error,
        ip_before: outcome.ip_before,
        steps: outcome.steps,
      }
  }
}

// Ensure the configured route is actually carrying traffic. Called when the
// sidecar starts, before any model request has a chance to miss the tunnel.
export async function ensureEgress(log = diag): Promise<{ mode: Egress; ok: boolean; detail: string }> {
  const mode = resolved().egress
  if (mode === "tor") {
    const ensured = await ensureTor()
    if (ensured.status !== "ready") {
      log(`[egress] tor ensure failed: ${ensured.reason}`)
      return { mode, ok: false, detail: ensured.reason }
    }
    const routed = await setSocksRouting(TOR_ROUTE)
    log(`[egress] tor ensure routing=${routed.ok ? "ok" : routed.reason}`)
    return { mode, ok: routed.ok, detail: routed.ok ? "tor routing active" : (routed.reason ?? "tor routing failed") }
  }
  const ensured = await ensureWarpConnected(log)
  log(`[egress] warp ensure=${ensured.status}`)
  if (ensured.status !== "connected") {
    return { mode, ok: false, detail: ensured.reason }
  }
  // WARP is up in proxy mode; opencode.ai traffic only rides it once the
  // SOCKS routing is installed.
  const routed = await setSocksRouting(WARP_ROUTE)
  log(`[egress] warp ensure routing=${routed.ok ? "ok" : routed.reason}`)
  return {
    mode,
    ok: routed.ok,
    detail: routed.ok ? "WARP connected (proxy mode)" : (routed.reason ?? "warp routing failed"),
  }
}
