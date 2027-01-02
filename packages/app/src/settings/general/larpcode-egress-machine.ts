// Network settings lifecycle. The server owns the tunnel and publishes its
// public state; this machine only tracks what the Network page can observe:
// the initial load, the latest snapshot/event, the desktop app-session proxy
// report, and one in-flight action with a stale-result guard.

import type { PublicEgressState, RotationHistoryEntry } from "@opencode/util/larpcode-egress-state"
import type { EgressProxyState } from "@/runtime/platform/platform"

export type NetworkMode = PublicEgressState["mode"]
export type NetworkAction = "mode" | "setup" | "test" | "rotate" | "stop"
export type NetworkNotice = "rotated" | "same_ip" | "unverified" | "test-ok"

type Snapshot = PublicEgressState

export type State =
  | { readonly status: "loading" }
  | { readonly status: "unavailable"; readonly error?: string }
  | {
      readonly status: "ready"
      readonly snapshot: Snapshot
      readonly desktop?: EgressProxyState
      readonly notice?: NetworkNotice
    }
  | {
      readonly status: "acting"
      readonly snapshot: Snapshot
      readonly desktop?: EgressProxyState
      readonly action: NetworkAction
      readonly target?: NetworkMode
      readonly attempt: number
      readonly notice?: NetworkNotice
    }
  | {
      readonly status: "failed"
      readonly snapshot?: Snapshot
      readonly desktop?: EgressProxyState
      readonly error: string
      readonly action?: NetworkAction
    }

export type Event =
  | { readonly type: "loaded"; readonly snapshot: Snapshot; readonly desktop?: EgressProxyState }
  | { readonly type: "observed"; readonly snapshot: Snapshot }
  | { readonly type: "desktop"; readonly desktop: EgressProxyState }
  | { readonly type: "unavailable"; readonly error?: string }
  | {
      readonly type: "begin"
      readonly action: NetworkAction
      readonly target?: NetworkMode
      readonly attempt: number
    }
  | {
      readonly type: "settled"
      readonly attempt: number
      readonly snapshot: Snapshot
      readonly notice?: NetworkNotice
    }
  | { readonly type: "rejected"; readonly attempt: number; readonly error: string }
  | { readonly type: "dismiss" }

export function initialState(): State {
  return { status: "loading" }
}

/** Mode the page should show as selected, including an optimistic pending switch. */
export function selectedMode(state: State): NetworkMode | undefined {
  if (state.status === "acting" && state.action === "mode") return state.target
  if (state.status === "ready" || state.status === "acting" || state.status === "failed") return state.snapshot?.mode
  return undefined
}

export function snapshotOf(state: State): Snapshot | undefined {
  if (state.status === "ready" || state.status === "acting" || state.status === "failed") return state.snapshot
  return undefined
}

export function desktopOf(state: State): EgressProxyState | undefined {
  if (state.status === "ready" || state.status === "acting" || state.status === "failed") return state.desktop
  return undefined
}

export function noticeOf(state: State): NetworkNotice | undefined {
  return state.status === "ready" || state.status === "acting" ? state.notice : undefined
}

export function isBusy(state: State): boolean {
  return state.status === "acting"
}

export function pendingAction(state: State): NetworkAction | undefined {
  return state.status === "acting" ? state.action : undefined
}

export function errorOf(state: State): string | undefined {
  return state.status === "failed" ? state.error : state.status === "unavailable" ? state.error : undefined
}

export function transition(state: State, event: Event): State {
  switch (event.type) {
    case "loaded":
      return { status: "ready", snapshot: event.snapshot, desktop: event.desktop }
    case "observed":
      return observe(state, event.snapshot)
    case "desktop":
      return withDesktop(state, event.desktop)
    case "unavailable":
      return { status: "unavailable", error: event.error }
    case "begin": {
      const snapshot = snapshotOf(state)
      if (!snapshot) return state
      if (state.status === "acting" && state.attempt === event.attempt) return state
      return {
        status: "acting",
        snapshot,
        desktop: desktopOf(state),
        action: event.action,
        target: event.target,
        attempt: event.attempt,
        notice: event.action === "mode" ? undefined : noticeOf(state),
      }
    }
    case "settled": {
      if (state.status !== "acting" || state.attempt !== event.attempt) return state
      return {
        status: "ready",
        snapshot: event.snapshot,
        desktop: state.desktop,
        notice: event.notice,
      }
    }
    case "rejected": {
      if (state.status !== "acting" || state.attempt !== event.attempt) return state
      return {
        status: "failed",
        snapshot: state.snapshot,
        desktop: state.desktop,
        error: event.error,
        action: state.action,
      }
    }
    case "dismiss":
      if (state.status !== "ready" && state.status !== "acting") return state
      if (state.notice === undefined) return state
      return { ...state, notice: undefined }
  }
}

function observe(state: State, snapshot: Snapshot): State {
  if (state.status === "loading" || state.status === "unavailable") return { status: "ready", snapshot }
  if (state.status === "acting") return { ...state, snapshot }
  if (state.status === "ready") return { ...state, snapshot }
  // A failed action can recover from the server's own event stream.
  return { status: "ready", snapshot, desktop: state.desktop }
}

function withDesktop(state: State, desktop: EgressProxyState): State {
  if (state.status === "loading" || state.status === "unavailable") return state
  if (state.status === "failed" && !state.snapshot) return { ...state, desktop }
  return { ...state, desktop }
}

export type StatusTone = "neutral" | "accent" | "warning" | "danger"

/** The persistent indicator's copy and tone, shared by Settings and the titlebar. */
export function statusView(snapshot: Snapshot): {
  readonly key: string
  readonly params?: { readonly ip: string }
  readonly tone: StatusTone
} {
  const ip = snapshot.exitIp ?? "—"
  if (snapshot.mode === "direct") return { key: "settings.network.status.direct", tone: "neutral" }
  if (snapshot.mode === "warp") {
    if (snapshot.phase === "ready") return { key: "settings.network.status.ready", params: { ip }, tone: "accent" }
    if (snapshot.phase === "active") return { key: "settings.network.status.active", params: { ip }, tone: "accent" }
    if (snapshot.phase === "failed" || snapshot.phase === "off")
      return { key: "settings.network.status.failed", tone: "danger" }
    return { key: "settings.network.status.starting", tone: "warning" }
  }
  if (snapshot.mode === "hybrid") {
    if (snapshot.phase === "ready") return { key: "settings.network.status.hybridReady", params: { ip }, tone: "accent" }
    if (snapshot.phase === "active")
      return { key: "settings.network.status.hybridActive", params: { ip }, tone: "accent" }
    if (snapshot.phase === "failed" || snapshot.phase === "off")
      return { key: "settings.network.status.hybridFailed", tone: "danger" }
    return { key: "settings.network.status.hybridStarting", tone: "warning" }
  }
  if (snapshot.mode === "proxy") {
    if (snapshot.phase === "ready") return { key: "settings.network.status.proxyReady", params: { ip }, tone: "accent" }
    if (snapshot.phase === "active") return { key: "settings.network.status.proxyActive", params: { ip }, tone: "accent" }
    if (snapshot.phase === "failed" || snapshot.phase === "off")
      return { key: "settings.network.status.proxyFailed", tone: "danger" }
    return { key: "settings.network.status.proxyStarting", tone: "warning" }
  }
  if (snapshot.phase === "ready") return { key: "settings.network.status.torReady", params: { ip }, tone: "accent" }
  if (snapshot.phase === "active") return { key: "settings.network.status.torActive", params: { ip }, tone: "accent" }
  if (snapshot.phase === "failed" || snapshot.phase === "off")
    return { key: "settings.network.status.torFailed", tone: "danger" }
  return { key: "settings.network.status.torStarting", tone: "warning" }
}

export function rotationView(status: string): string | undefined {
  switch (status) {
    case "rotated":
      return "settings.network.rotation.rotated"
    case "same_ip":
      return "settings.network.rotation.sameIp"
    case "unverified":
      return "settings.network.rotation.unverified"
    case "failed":
      return "settings.network.rotation.failed"
    default:
      return undefined
  }
}

/** Last rotation only describes a tunnel; Direct mode has nothing to rotate. */
export function lastRotationView(snapshot: Snapshot | undefined) {
  if (!snapshot || snapshot.mode === "direct") return undefined
  return snapshot.lastRotation
}

/** Direct mode hides stale tunnel rotation failures (for example cap refusals). */
export function rotationHistoryView(
  snapshot: Snapshot | undefined,
  history: readonly RotationHistoryEntry[],
): readonly RotationHistoryEntry[] {
  if (snapshot?.mode !== "direct") return history
  return history.filter((entry) => entry.status !== "failed")
}

export function routeReasonView(reason: string): string {
  switch (reason) {
    case "loopback":
    case "private":
    case "tor-host":
    case "not-tor-host":
    case "not-ready":
      return `settings.network.reason.${reason}`
    default:
      return "settings.network.reason.selected"
  }
}

/** i18n key for a route preview's route name. */
export function routeNameView(route: string | undefined): string {
  return route === "warp"
    ? "settings.network.route.warp"
    : route === "tor"
      ? "settings.network.route.tor"
      : route === "hybrid"
        ? "settings.network.route.hybrid"
        : route === "proxy"
          ? "settings.network.route.proxy"
          : "settings.network.route.direct"
}

/** A readiness item's fix hint maps to the action button that resolves it. */
export function readinessFixAction(fix: string | undefined): NetworkAction | undefined {
  if (fix === "setup") return "setup"
  if (fix === "test") return "test"
  return undefined
}

