import { describe, expect, test } from "bun:test"
import type { PublicEgressState } from "@opencode/util/larpcode-egress-state"
import {
  desktopOf,
  errorOf,
  initialState,
  isBusy,
  lastRotationView,
  noticeOf,
  pendingAction,
  rotationHistoryView,
  routeNameView,
  readinessFixAction,
  routeReasonView,
  rotationView,
  selectedMode,
  snapshotOf,
  statusView,
  transition,
  type Event,
  type State,
} from "./larpcode-egress-machine"

const direct: PublicEgressState = { mode: "direct", phase: "off" }
const warp: PublicEgressState = { mode: "warp", phase: "ready", exitIp: "203.0.113.5" }

function replay(events: readonly Event[], from: State = initialState()) {
  return events.reduce(transition, from)
}

describe("network settings machine", () => {
  test("loads the first snapshot, then follows server observations", () => {
    const ready = replay([{ type: "loaded", snapshot: direct }])
    expect(ready.status).toBe("ready")
    expect(snapshotOf(ready)).toEqual(direct)

    const observed = transition(ready, { type: "observed", snapshot: warp })
    expect(snapshotOf(observed)).toEqual(warp)
    expect(isBusy(observed)).toBe(false)

    const loading = replay([{ type: "observed", snapshot: direct }])
    expect(loading.status).toBe("ready")
  })

  test("runs one action at a time and applies only the current attempt", () => {
    let state = replay([{ type: "loaded", snapshot: direct }])
    state = transition(state, { type: "begin", action: "rotate", attempt: 1 })
    expect(state.status).toBe("acting")
    expect(pendingAction(state)).toBe("rotate")
    expect(isBusy(state)).toBe(true)

    const stale = transition(state, { type: "settled", attempt: 0, snapshot: warp })
    expect(stale).toBe(state)
    const staleFailure = transition(state, { type: "rejected", attempt: 0, error: "old" })
    expect(staleFailure).toBe(state)

    const settled = transition(state, {
      type: "settled",
      attempt: 1,
      snapshot: warp,
      notice: "same_ip",
    })
    expect(settled.status).toBe("ready")
    expect(snapshotOf(settled)).toEqual(warp)
    expect(noticeOf(settled)).toBe("same_ip")
    expect(pendingAction(settled)).toBeUndefined()
  })

  test("shows an optimistic mode while the switch is in flight", () => {
    let state = replay([{ type: "loaded", snapshot: direct }])
    state = transition(state, { type: "begin", action: "mode", target: "tor", attempt: 1 })
    expect(selectedMode(state)).toBe("tor")

    const settled = transition(state, {
      type: "settled",
      attempt: 1,
      snapshot: { mode: "tor", phase: "starting" },
    })
    expect(selectedMode(settled)).toBe("tor")
    expect(noticeOf(settled)).toBeUndefined()
  })

  test("keeps the snapshot and desktop report when an action fails", () => {
    const desktop = { status: "waiting", reason: "server-starting" } as const
    let state = replay([
      { type: "loaded", snapshot: warp, desktop },
      { type: "begin", action: "test", attempt: 1 },
    ])
    state = transition(state, { type: "rejected", attempt: 1, error: "trace failed" })

    expect(state.status).toBe("failed")
    expect(errorOf(state)).toBe("trace failed")
    expect(snapshotOf(state)).toEqual(warp)
    expect(desktopOf(state)).toEqual(desktop)

    // The server's next event is the recovery path; the row does not stay
    // stuck on the action error once the tunnel reports a new state.
    const recovered = transition(state, { type: "observed", snapshot: direct })
    expect(recovered.status).toBe("ready")
    expect(errorOf(recovered)).toBeUndefined()
    expect(desktopOf(recovered)).toEqual(desktop)
  })

  test("tracks the desktop app-session proxy independently of the tunnel", () => {
    const state = replay([
      { type: "loaded", snapshot: warp },
      { type: "desktop", desktop: { status: "applied", host: "127.0.0.1", port: 48000, exitIp: "203.0.113.5" } },
    ])
    expect(snapshotOf(state)).toEqual(warp)
    expect(desktopOf(state)).toEqual({
      status: "applied",
      host: "127.0.0.1",
      port: 48000,
      exitIp: "203.0.113.5",
    })
  })

  test("reports an unavailable page and clears notices on dismiss", () => {
    const unavailable = replay([{ type: "unavailable", error: "no server" }])
    expect(unavailable.status).toBe("unavailable")
    expect(errorOf(unavailable)).toBe("no server")

    let state = replay([{ type: "loaded", snapshot: direct }])
    state = transition(state, { type: "begin", action: "setup", attempt: 1 })
    state = transition(state, { type: "settled", attempt: 1, snapshot: direct, notice: "test-ok" })
    expect(noticeOf(state)).toBe("test-ok")
    state = transition(state, { type: "dismiss" })
    expect(noticeOf(state)).toBeUndefined()
  })

  test.each([
    {
      label: "Direct",
      snapshot: { mode: "direct", phase: "off" } as const,
      key: "settings.network.status.direct",
      tone: "neutral",
      params: undefined,
    },
    {
      label: "WARP starting",
      snapshot: { mode: "warp", phase: "starting" } as const,
      key: "settings.network.status.starting",
      tone: "warning",
      params: undefined,
    },
    {
      label: "WARP ready",
      snapshot: { mode: "warp", phase: "ready", exitIp: "203.0.113.5" } as const,
      key: "settings.network.status.ready",
      tone: "accent",
      params: { ip: "203.0.113.5" },
    },
    {
      label: "WARP active",
      snapshot: { mode: "warp", phase: "active", exitIp: "203.0.113.5" } as const,
      key: "settings.network.status.active",
      tone: "accent",
      params: { ip: "203.0.113.5" },
    },
    {
      label: "WARP failed",
      snapshot: { mode: "warp", phase: "failed", error: "registration blocked" } as const,
      key: "settings.network.status.failed",
      tone: "danger",
      params: undefined,
    },
    {
      label: "Tor starting",
      snapshot: { mode: "tor", phase: "starting" } as const,
      key: "settings.network.status.torStarting",
      tone: "warning",
      params: undefined,
    },
    {
      label: "Tor ready",
      snapshot: { mode: "tor", phase: "ready", exitIp: "198.51.100.9" } as const,
      key: "settings.network.status.torReady",
      tone: "accent",
      params: { ip: "198.51.100.9" },
    },
    {
      label: "Tor active",
      snapshot: { mode: "tor", phase: "active", exitIp: "198.51.100.9" } as const,
      key: "settings.network.status.torActive",
      tone: "accent",
      params: { ip: "198.51.100.9" },
    },
    {
      label: "Tor failed",
      snapshot: { mode: "tor", phase: "failed", error: "bootstrap failed" } as const,
      key: "settings.network.status.torFailed",
      tone: "danger",
      params: undefined,
    },
    {
      label: "Hybrid starting",
      snapshot: { mode: "hybrid", phase: "starting" } as const,
      key: "settings.network.status.hybridStarting",
      tone: "warning",
      params: undefined,
    },
    {
      label: "Hybrid ready",
      snapshot: { mode: "hybrid", phase: "ready", exitIp: "203.0.113.5" } as const,
      key: "settings.network.status.hybridReady",
      tone: "accent",
      params: { ip: "203.0.113.5" },
    },
    {
      label: "Hybrid active",
      snapshot: { mode: "hybrid", phase: "active", exitIp: "203.0.113.5" } as const,
      key: "settings.network.status.hybridActive",
      tone: "accent",
      params: { ip: "203.0.113.5" },
    },
    {
      label: "Hybrid failed",
      snapshot: { mode: "hybrid", phase: "failed", error: "both failed" } as const,
      key: "settings.network.status.hybridFailed",
      tone: "danger",
      params: undefined,
    },
  ])("statusView describes $label for the persistent indicator", ({ snapshot, key, tone, params }) => {
    expect(statusView(snapshot)).toEqual({ key, tone, params })
  })

  test("verified IP falls back to an em dash until a probe completes", () => {
    expect(statusView({ mode: "warp", phase: "ready" }).params).toEqual({ ip: "—" })
    expect(statusView({ mode: "tor", phase: "active" }).params).toEqual({ ip: "—" })
  })

  test("rotation and route reasons map to i18n keys", () => {
    expect(rotationView("rotated")).toBe("settings.network.rotation.rotated")
    expect(rotationView("same_ip")).toBe("settings.network.rotation.sameIp")
    expect(rotationView("unverified")).toBe("settings.network.rotation.unverified")
    expect(rotationView("failed")).toBe("settings.network.rotation.failed")
    expect(rotationView("skipped")).toBeUndefined()
    expect(rotationView("unknown")).toBeUndefined()
    for (const reason of ["loopback", "private", "tor-host", "not-tor-host", "not-ready"]) {
      expect(routeReasonView(reason)).toBe(`settings.network.reason.${reason}`)
    }
    expect(routeReasonView("other")).toBe("settings.network.reason.selected")
  })

  test("Direct mode hides stale tunnel rotation state", () => {
    const failed = { status: "failed", ipBefore: "203.0.113.5", ipAfter: null, at: 1 }
    const directWithFailure = { mode: "direct", phase: "off", lastRotation: failed } as const
    const warpWithFailure = { mode: "warp", phase: "ready", lastRotation: failed } as const

    expect(lastRotationView(directWithFailure)).toBeUndefined()
    expect(lastRotationView(direct)).toBeUndefined()
    expect(lastRotationView(warpWithFailure)).toEqual(failed)

    const history = [
      {
        at: 3,
        mode: "warp",
        status: "failed",
        ipBefore: "203.0.113.5",
        ipAfter: null,
        step: "rate-limit",
        error: "Rotation limit reached (30/30 in the last hour).",
      },
      { at: 2, mode: "warp", status: "rotated", ipBefore: "203.0.113.1", ipAfter: "203.0.113.2" },
      { at: 1, mode: "tor", status: "unverified", ipBefore: null, ipAfter: null },
    ]
    expect(rotationHistoryView(directWithFailure, history)).toEqual(history.slice(1))
    expect(rotationHistoryView(warpWithFailure, history)).toBe(history)
    expect(rotationHistoryView(undefined, history)).toBe(history)
  })

  test("route previews and readiness fixes map to views and actions", () => {
    expect(routeNameView("warp")).toBe("settings.network.route.warp")
    expect(routeNameView("tor")).toBe("settings.network.route.tor")
    expect(routeNameView("hybrid")).toBe("settings.network.route.hybrid")
    expect(routeNameView("direct")).toBe("settings.network.route.direct")
    expect(routeNameView(undefined)).toBe("settings.network.route.direct")
    expect(routeNameView("unknown")).toBe("settings.network.route.direct")

    expect(readinessFixAction("setup")).toBe("setup")
    expect(readinessFixAction("test")).toBe("test")
    expect(readinessFixAction("mode")).toBeUndefined()
    expect(readinessFixAction(undefined)).toBeUndefined()
  })
})
