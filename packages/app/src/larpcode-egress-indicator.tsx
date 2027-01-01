import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"
import { createStore, produce } from "solid-js/store"
import type { PublicEgressState } from "@opencode/util/larpcode-egress-state"
import { useLanguage } from "@/runtime/i18n/language"
import { authTokenFromCredentials } from "@/runtime/server/api"
import { useServerCtx } from "@/runtime/server/runtime"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { useSettingsDialog } from "@/settings/command"
import { isPublicEgressState } from "@/larpcode-egress-state"
import { statusView, type StatusTone } from "@/settings/general/larpcode-egress-machine"
import "./larpcode-egress-indicator.css"

type Feed =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly snapshot: PublicEgressState }
  | { readonly status: "unavailable" }

type IndicatorView = {
  readonly key: string
  readonly params?: { readonly ip: string }
  readonly tone: StatusTone
  readonly state: string
}

function indicatorView(feed: Feed): IndicatorView {
  if (feed.status === "loading") {
    return { key: "shell.egress.loading", tone: "neutral", state: "loading" }
  }
  if (feed.status === "unavailable") {
    return { key: "shell.egress.unavailable", tone: "warning", state: "unavailable" }
  }
  const snapshot = feed.snapshot
  const view = statusView(snapshot)
  if (snapshot.mode === "direct") return { ...view, state: "direct" }
  const failed = snapshot.phase === "failed" || snapshot.phase === "off"
  const starting = snapshot.phase === "starting" || snapshot.phase === "rotating" || snapshot.phase === "stopping"
  return {
    ...view,
    state: `${snapshot.mode}-${failed ? "failed" : starting ? "starting" : snapshot.phase}`,
  }
}

/** Persistent titlebar indicator. Clicking it opens Network settings. */
export function LarpcodeEgressIndicator() {
  const language = useLanguage()
  const servers = useServers()
  const showNetwork = useSettingsDialog("network")
  const [feed, setFeed] = createStore<{ state: Feed }>({ state: { status: "loading" } })

  const apply = (next: Feed) =>
    setFeed(
      produce((value) => {
        value.state = next
      }),
    )

  const target = createMemo(() => {
    for (const conn of servers.list) {
      const http = ServerConnection.http(conn)
      if (http?.url) return { conn, http }
    }

    return undefined
  })
  const serverCtx = useServerCtx(() => target()?.conn)

  const t = (key: string, params?: Record<string, string>) =>
    language.t(key as Parameters<typeof language.t>[0], params)

  createEffect(() => {
    const current = target()
    if (!current) {
      apply({ status: "unavailable" })
      return
    }
    const controller = new AbortController()
    const headers = current.http.password
      ? { authorization: `Basic ${authTokenFromCredentials({ password: current.http.password })}` }
      : undefined
    void fetch(new URL("/_larpcode/egress", current.http.url), { headers, signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const body = (await response.json()) as { ok?: boolean; state?: unknown }
        if (!body.ok || !isPublicEgressState(body.state)) throw new Error("invalid egress state")
        apply({ status: "ready", snapshot: body.state })
      })
      .catch(() => {
        if (!controller.signal.aborted) apply({ status: "unavailable" })
      })
    onCleanup(() => controller.abort())
  })

  createEffect(() => {
    const ctx = serverCtx()
    if (!ctx) return
    const stop = ctx.sdk.event.on("larpcode.egress.updated", (event) => {
      if (isPublicEgressState(event.data.state)) apply({ status: "ready", snapshot: event.data.state })
    })
    onCleanup(stop)
  })

  const [stopPending, setStopPending] = createSignal(false)
  const canStop = createMemo(() => {
    const current = feed.state
    if (current.status !== "ready" || current.snapshot.mode === "direct") return false
    return (
      current.snapshot.phase === "starting" ||
      current.snapshot.phase === "rotating" ||
      current.snapshot.phase === "stopping"
    )
  })

  const stopTunnel = async () => {
    const current = target()
    if (!current || stopPending()) return
    setStopPending(true)
    const headers = current.http.password
      ? { authorization: `Basic ${authTokenFromCredentials({ password: current.http.password })}` }
      : undefined
    try {
      const response = await fetch(new URL("/_larpcode/egress/stop", current.http.url), {
        method: "POST",
        headers,
      })
      const body = (await response.json().catch(() => ({}))) as { ok?: boolean; state?: unknown }
      if (isPublicEgressState(body.state)) apply({ status: "ready", snapshot: body.state })
    } catch {
      // Keep the last known state; the server's next event will reconcile it.
    } finally {
      setStopPending(false)
    }
  }

  const view = createMemo(() => indicatorView(feed.state))
  const tooltip = createMemo(() => {
    const base = t("shell.network.open")
    const current = feed.state
    if (current.status !== "ready" || current.snapshot.mode === "direct") return base
    const snapshot = current.snapshot
    const lines = [base, t("shell.network.tooltip.phase", { phase: snapshot.phase })]
    if (snapshot.step) lines.push(t("shell.network.tooltip.step", { step: snapshot.step }))
    if (snapshot.exitIp) lines.push(t("shell.network.tooltip.exitIp", { ip: snapshot.exitIp }))
    if (snapshot.error) lines.push(t("shell.network.tooltip.error", { error: snapshot.error }))
    return lines.join("\n")
  })

  return (
    <div class="larpcode-egress-indicator-group">
      <button
        type="button"
        class="larpcode-egress-indicator"
        data-tone={view().tone}
        data-state={view().state}
        data-action="titlebar-network"
        aria-label={t(view().key, view().params)}
        title={tooltip()}
        onClick={() => showNetwork()}
      >
        <span class="larpcode-egress-indicator-dot" aria-hidden="true" />
        <span class="larpcode-egress-indicator-label">{t(view().key, view().params)}</span>
      </button>
      <Show when={canStop()}>
        <button
          type="button"
          class="larpcode-egress-stop"
          data-action="titlebar-network-stop"
          aria-label={t("shell.network.stop")}
          title={t("shell.network.stop")}
          disabled={stopPending()}
          onClick={() => void stopTunnel()}
        >
          {t("shell.network.stop")}
        </button>
      </Show>
    </div>
  )
}
