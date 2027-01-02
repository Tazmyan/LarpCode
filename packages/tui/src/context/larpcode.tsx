import { createEffect, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { refreshEgressClient } from "@opencode/util/larpcode-egress-client"
import { createSimpleContext } from "./helper"
import { useClient } from "./client"
import { errorMessage } from "../util/error"
import { parseEgressState, type LarpcodeEgressState } from "../util/egress-label"

export type LarpcodeEgress = "direct" | "warp" | "tor" | "hybrid" | "proxy"
export type LarpcodeWarpProtocol = "wireguard" | "masque"
export type LarpcodeEgressAction = "setup" | "test" | "rotate" | "stop"

export type LarpcodeRotationOutcome = {
  status?: string
  mode?: LarpcodeEgress | string
  ipBefore?: string | null
  ipAfter?: string | null
  ip_before?: string | null
  ip_after?: string | null
  reason?: string
  error?: string
  step?: string
}

export type LarpcodeEgressActionResult = {
  ok?: boolean
  error?: string
  state?: LarpcodeEgressState
  outcome?: LarpcodeRotationOutcome
}

export type LarpcodeResetResult = {
  ok?: boolean
  deep?: boolean
  egress?: LarpcodeRotationOutcome
  warp?: LarpcodeRotationOutcome
}

export type LarpcodeSettings = {
  autoRotate: boolean
  autoReset?: boolean
  autoContinue?: boolean
  autoRotateMaxPerHour: number
  forceTor: boolean
  egress: LarpcodeEgress
  warpProtocol: LarpcodeWarpProtocol
  resumeAfterRotation?: boolean
  egressIdentity?: boolean
  fingerprintRotation?: boolean
  autoJbCatalogUrl?: string
  autoJbCatalogTtlHours?: number
}

export type LarpcodeSettingKey = "autoRotate" | "autoReset" | "forceTor" | "egress" | "warpProtocol"
export type LarpcodeSettingSource = "env" | "file" | "default"

export type LarpcodeDependency = {
  id: "wireproxy" | "wgcf" | "usque" | "tor" | "impersonate"
  name: string
  installed: boolean
  path?: string
  detail: string
  hint: string
}

export type LarpcodeProfileScope = "universal" | "model"

export type LarpcodeProfile = {
  id: string
  name: string
  description: string
  scope: LarpcodeProfileScope
  match?: string[]
  custom?: boolean
  source?: "catalog" | "local"
}

export type LarpcodeCatalogStatus = {
  url: string
  ttlHours: number
  localDir: string
  remoteCount: number
  localCount: number
  localErrors: string[]
  cache?: { fetchedAt: number; ageMs: number; url: string; profiles: number; lastError?: string }
  lastError?: string
}

export type LarpcodeProfileInfo = LarpcodeProfile & { length: number }

export type LarpcodePayload = {
  ok: boolean
  settings: LarpcodeSettings
  sources: Record<LarpcodeSettingKey, LarpcodeSettingSource>
  settingsPath: string
  autoJb: {
    enabled: boolean
    custom: boolean
    selection: string
    profiles: LarpcodeProfileInfo[]
    active?: LarpcodeProfileInfo
    length: number
    max: number
    autoJbFreeModels: boolean
    freeModel: boolean
    skipped?: "free-model"
    estimatedTokens: number
    catalog?: LarpcodeCatalogStatus
  }
  dependencies: LarpcodeDependency[]
  egressState?: LarpcodeEgressState
  proxy: {
    configured: boolean
    value?: string
  }
  missing: number
}

type State = {
  status: "idle" | "loading" | "ready" | "error"
  data?: LarpcodePayload
  error?: string
  saving: boolean
}

// The TUI talks to the engine over HTTP for LarpCode-only state that is not in
// OpenCode's config schema. Reads are cached in this provider; every write
// returns the refreshed payload so the menu and the top-right warning marker
// update without a second round trip.
export const { use: useLarpcode, provider: LarpcodeProvider } = createSimpleContext({
  name: "Larpcode",
  init: () => {
    const client = useClient()
    const [store, setStore] = createStore<State>({ status: "idle", saving: false })

    async function call<T>(path: string, init?: RequestInit) {
      const base = client.url
      if (!base) throw new Error("The LarpCode server endpoint is unavailable")
      const headers = new Headers(client.headers)
      if (init?.body !== undefined) headers.set("content-type", "application/json")
      new Headers(init?.headers).forEach((value, key) => headers.set(key, value))
      const response = await fetch(new URL(path, base), { ...init, headers })
      const body = (await response.json().catch(() => undefined)) as ({ ok?: boolean; error?: string } & T) | undefined
      if (!response.ok || !body || body.ok === false)
        throw new Error(body?.error ?? `LarpCode server returned ${response.status}`)
      return body
    }

    const refresh = async () => {
      if (!client.url) {
        setStore({ status: "error", error: "The LarpCode server endpoint is unavailable" })
        return
      }
      if (!store.data) setStore("status", "loading")
      try {
        const body = await call<LarpcodePayload>("/_larpcode/settings")
        setStore({
          status: "ready",
          data: { ...body, egressState: parseEgressState(body.egressState) },
          error: undefined,
        })
      } catch (error) {
        setStore({ status: store.data ? "ready" : "error", error: errorMessage(error) })
      }
    }

    async function mutate<T>(work: () => Promise<T>) {
      if (store.saving) throw new Error("A LarpCode setting is already being saved")
      setStore("saving", true)
      try {
        return await work()
      } finally {
        setStore("saving", false)
      }
    }

    const update = (patch: Partial<LarpcodeSettings>) =>
      mutate(async () => {
        const body = await call<LarpcodePayload>("/_larpcode/settings", {
          method: "POST",
          body: JSON.stringify(patch),
        })
        setStore({
          status: "ready",
          data: { ...body, egressState: parseEgressState(body.egressState) },
          error: undefined,
        })
        return body
      })

    const setAutoJb = (enabled: boolean) =>
      mutate(async () => {
        await call(`/_larpcode/abliterated?enabled=${enabled ? 1 : 0}`, { method: "POST" })
        await refresh()
      })

    const setAutoJbFreeModels = (enabled: boolean) =>
      mutate(async () => {
        await call(`/_larpcode/abliterated?autoJbFreeModels=${enabled ? 1 : 0}`, { method: "POST" })
        await refresh()
      })

    const setProfile = (profile: string) =>
      mutate(async () => {
        await call("/_larpcode/abliterated/content", {
          method: "POST",
          body: JSON.stringify({ profile }),
        })
        await refresh()
      })

    const resetInstructions = () =>
      mutate(async () => {
        await call("/_larpcode/abliterated/content", {
          method: "POST",
          body: JSON.stringify({ reset: true }),
        })
        await refresh()
      })

    const refreshCatalog = () =>
      mutate(async () => {
        const result = await call<{
          refresh?: { ok?: boolean; changed?: boolean; profiles?: number; error?: string }
        }>("/_larpcode/abliterated/content", {
          method: "POST",
          body: JSON.stringify({ refreshCatalog: true }),
        })
        await refresh()
        return result.refresh
      })

    const resetLimits = () =>
      mutate(async () => {
        // mode=rotate clears usage counters/cooldowns and rotates the selected
        // egress (WARP registration or Tor circuit) while keeping sessions and
        // projects. A bare POST stays counters-only for older callers.
        const body = await call<LarpcodeResetResult>("/_larpcode/reset-limits?mode=rotate", { method: "POST" })
        await refresh()
        return body
      })

    const egressAction = (action: LarpcodeEgressAction) =>
      mutate(async () => {
        try {
          const body = await call<LarpcodeEgressActionResult>(`/_larpcode/egress/${action}`, { method: "POST" })
          await refresh()
          return body
        } catch (error) {
          await refresh()
          throw error
        }
      })

    const networkLog = (tail = 200) =>
      call<{ path: string; lines: string[]; bytes: number; dropped: number }>(`/_larpcode/egress/logs?tail=${tail}`)

    const debugReport = (includeBridges = false) =>
      call<{ report: string; logPath?: string; settingsPath?: string }>(
        `/_larpcode/egress/diagnostics${includeBridges ? "?includeBridges=1" : ""}`,
      )

    // The fetch wrapper reads the process-local egress snapshot on every
    // request, and this process also runs the updater. The egress event carries
    // public state only, so refresh the credential-bearing snapshot from the
    // authenticated loopback descriptor whenever egress changes or the
    // connection comes back (the server can replace the port and password on a
    // managed reconnect). Coalesce concurrent refreshes; rerun once more if
    // another update arrived while one was in flight.
    let refreshingEgress = false
    let egressRefreshQueued = false
    const refreshEgressSnapshot = () => {
      const baseUrl = client.url
      if (!baseUrl) return
      if (refreshingEgress) {
        egressRefreshQueued = true
        return
      }
      refreshingEgress = true
      void refreshEgressClient({ baseUrl, headers: client.headers })
        .catch(() => undefined)
        .finally(() => {
          refreshingEgress = false
          if (egressRefreshQueued) {
            egressRefreshQueued = false
            refreshEgressSnapshot()
          }
        })
    }

    // A managed service reconnect can replace the port and password, so refresh
    // against the endpoint that is current now instead of the one first seen.
    createEffect(
      on(
        () => client.url,
        (url) => {
          if (url) void refresh()
        },
      ),
    )

    onCleanup(
      client.event.on("larpcode.egress.updated", (event) => {
        const state = parseEgressState(event.data?.state)
        if (state && store.data) {
          setStore("data", "egressState", state)
          setStore("data", "settings", "egress", state.mode)
        }
        refreshEgressSnapshot()
      }),
    )
    onCleanup(
      client.event.on("server.connected", () => {
        void refresh()
        refreshEgressSnapshot()
      }),
    )

    return {
      data: () => store.data,
      status: () => store.status,
      error: () => store.error,
      saving: () => store.saving,
      /** Number of optional LarpCode helpers that are not installed. */
      missing: () => store.data?.missing ?? 0,
      refresh,
      update,
      setAutoJb,
      setAutoJbFreeModels,
      setProfile,
      resetInstructions,
      refreshCatalog,
      resetLimits,
      egressAction,
      networkLog,
      debugReport,
    }
  },
})
