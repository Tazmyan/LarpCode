import type { PublicEgressState } from "@opencode/util/larpcode-egress-state"

export function isPublicEgressState(value: unknown): value is PublicEgressState {
  if (!value || typeof value !== "object") return false
  const state = value as Record<string, unknown>
  return (
    (state.mode === "direct" ||
      state.mode === "warp" ||
      state.mode === "tor" ||
      state.mode === "hybrid" ||
      state.mode === "proxy") &&
    typeof state.phase === "string"
  )
}
