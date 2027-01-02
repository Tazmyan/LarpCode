// Additive, privacy-safe diagnostics shared by the server endpoint and the
// offline CLI report. Paths are redacted later by buildEgressDebugReport;
// proxy credentials and tunnel secrets never enter this object.

import { join } from "node:path"
import { larpcodeDataDir } from "./larpcode-egress-state.js"
import { inspect, type DependencyID } from "./larpcode-dependencies.js"
import * as LarpcodeSettings from "./larpcode-settings.js"
import { registrationBackoffRemaining } from "./larpcode-warp-pool.js"

export type DiagnosticsHelperId = "none" | "usque" | "wgcf+wireproxy" | "tor"

type HelperSelection = {
  readonly id: DiagnosticsHelperId
  readonly dependencies: readonly DependencyID[]
}

function selectHelper(settings: LarpcodeSettings.Resolved): HelperSelection {
  if (settings.egress === "tor") return { id: "tor", dependencies: ["tor"] }
  if (settings.egress !== "warp") return { id: "none", dependencies: [] }
  if (settings.warpProtocol === "masque") return { id: "usque", dependencies: ["usque"] }
  return { id: "wgcf+wireproxy", dependencies: ["wgcf", "wireproxy"] }
}

function ownerForDiagnostics(): string {
  if (process.env.LARPCODE_EGRESS_OWNER) return process.env.LARPCODE_EGRESS_OWNER
  if (process.argv.includes("--service")) return "desktop"
  return `cli-${process.pid}`
}

function warpStateDir(owner: string): string {
  return join(larpcodeDataDir(), "egress", owner, "warp")
}

export type EgressDiagnosticsExtra = {
  readonly autoRoute: boolean
  readonly sessionIdentityRewrite: boolean
  readonly cliRequired: boolean
  readonly cliFound: boolean
  readonly cliId: DiagnosticsHelperId
  readonly cliPath?: string
  readonly warpCooldownSecs: number
}

/**
 * Diagnostics requested for the parity report:
 * - `autoRoute`: automatic limit recovery/rotation is enabled.
 * - `sessionIdentityRewrite`: verified-egress-epoch request identity rewrite.
 * - `cliFound` / `cliId` / `cliPath`: the helper required by the configured
 *   egress mode is installed (and where it resolves).
 * - `warpCooldownSecs`: persisted Cloudflare registration cooldown remaining.
 */
export function egressDiagnosticsExtra(
  options: { readonly owner?: string; readonly now?: number } = {},
): EgressDiagnosticsExtra {
  const settings = LarpcodeSettings.resolved()
  const report = inspect()
  const helper = selectHelper(settings)
  const dependencies = helper.dependencies.map((id) => report.dependencies.find((dependency) => dependency.id === id))
  const installed = helper.dependencies.length > 0 && dependencies.every((dependency) => dependency?.installed === true)
  const primary = dependencies.find((dependency) => dependency?.installed) ?? dependencies[0]
  const owner = options.owner ?? ownerForDiagnostics()
  const now = options.now ?? Date.now()
  const cooldownMs = registrationBackoffRemaining(warpStateDir(owner), now)
  return {
    autoRoute: LarpcodeSettings.autoRecoveryEnabled(settings),
    sessionIdentityRewrite: settings.egressIdentity,
    cliRequired: helper.dependencies.length > 0,
    cliFound: installed,
    cliId: helper.id,
    ...(helper.dependencies.length > 0 && primary?.path ? { cliPath: primary.path } : {}),
    warpCooldownSecs: Math.ceil(Math.max(0, cooldownMs) / 1000),
  }
}
