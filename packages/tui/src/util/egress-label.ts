import type { PublicEgressState } from "@opencode/util/larpcode-egress-state"

export type LarpcodeEgressState = PublicEgressState

const MODES = new Set(["direct", "warp", "tor", "vpn", "hybrid"])
const PHASES = new Set(["off", "starting", "ready", "active", "rotating", "failed", "stopping"])

function isMode(value: unknown): value is LarpcodeEgressState["mode"] {
  return typeof value === "string" && MODES.has(value)
}

function isPhase(value: unknown): value is LarpcodeEgressState["phase"] {
  return typeof value === "string" && PHASES.has(value)
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

/** Validate the public egress state received over HTTP or the event stream. */
export function parseEgressState(value: unknown): LarpcodeEgressState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  // SAFETY: the Array.isArray and typeof checks above narrow this to a plain object;
  // every field read below is validated before it reaches the typed result.
  // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
  const input = value as Record<string, unknown>
  if (!isMode(input.mode) || !isPhase(input.phase)) return undefined
  const state: LarpcodeEgressState = {
    mode: input.mode,
    phase: input.phase,
  }
  const step = optionalString(input.step)
  const error = optionalString(input.error)
  const exitIp = optionalString(input.exitIp)
  const verifiedAt = optionalNumber(input.verifiedAt)
  const activeAt = optionalNumber(input.activeAt)
  const rotatedAt = optionalNumber(input.rotatedAt)
  const retryable = typeof input.retryable === "boolean" ? input.retryable : undefined
  return {
    ...state,
    ...(step ? { step } : {}),
    ...(error ? { error } : {}),
    ...(exitIp ? { exitIp } : {}),
    ...(verifiedAt !== undefined ? { verifiedAt } : {}),
    ...(activeAt !== undefined ? { activeAt } : {}),
    ...(rotatedAt !== undefined ? { rotatedAt } : {}),
    ...(retryable !== undefined ? { retryable } : {}),
  }
}

/** Compact footer indicator: `net:direct`, `net:warp 203.0.113.5`, `net:warp:failed`. */
export function compactEgressLabel(state: LarpcodeEgressState | undefined, fallbackMode = "direct"): string {
  if (!state) return `net:${fallbackMode}`
  if (state.mode === "direct" || state.phase === "off") return "net:direct"
  if (state.phase === "failed") return `net:${state.mode}:failed`
  if (state.phase === "starting") return `net:${state.mode}:starting`
  if (state.phase === "rotating") return `net:${state.mode}:rotating`
  if (state.phase === "stopping") return `net:${state.mode}:stopping`
  if (state.phase === "ready" || state.phase === "active") {
    return state.exitIp ? `net:${state.mode} ${state.exitIp}` : `net:${state.mode}`
  }
  return `net:${state.mode}`
}

/** Longer one-line description used in the settings list. */
export function describeEgressState(state: LarpcodeEgressState | undefined, fallbackMode = "direct"): string {
  if (!state) return `Network route is ${fallbackMode}.`
  if (state.mode === "direct" || state.phase === "off") return "Direct: no tunnel. Uses your normal connection."
  const label = state.mode === "warp" ? "Cloudflare WARP" : "Tor"
  const parts = [`${label}: ${state.phase}`]
  if (state.exitIp) parts.push(`exit IP ${state.exitIp}`)
  if (state.step) parts.push(state.step)
  if (state.error) parts.push(state.error)
  return parts.join(" · ")
}
