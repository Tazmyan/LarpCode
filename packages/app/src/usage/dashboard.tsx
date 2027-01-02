import { Button } from "@opencode/ui/button"
import { writeClipboard } from "@opencode/session-ui/copy"
import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/runtime/i18n/language"
import { authTokenFromCredentials } from "@/runtime/server/api"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { SettingsList } from "@/settings/list"
import { SettingsRow } from "@/settings/row"
import "@/settings/settings.css"
import "@/settings/general/larpcode-egress.css"
import "./dashboard.css"

type UsageTotals = {
  requests: number
  tokens: number
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

type UsageModel = UsageTotals & { model: string; provider: string }
type UsageDay = UsageTotals & { date: string; ts: number; models: UsageModel[] }

type UsagePayload =
  | {
      ok: true
      from: number
      to: number
      days: number
      generatedAt: number
      totals: UsageTotals
      daily: UsageDay[]
      models: UsageModel[]
    }
  | { ok: false; error: string; generatedAt: number }

type PerExitStats = {
  ip: string
  requests: number
  tokens: number
  ok: number
  total: number
  successRate: number
  limits: number
  lastAt: number
}

export type DashboardPayload = {
  ok: true
  allTime: { total: number }
  ip: string
  ipTokens: { total: number }
  ipCount: number
  openLimitEvents: number
  latestRecoveryMs: number | null
  avgRecoveryMs: number | null
  perExit: PerExitStats[]
  generatedAt: number
  usage: UsagePayload
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function formatRecovery(ms: number | null): string {
  if (ms === null) return "-"
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`
}

function dashboardModels(dashboard: DashboardPayload): UsageModel[] | undefined {
  if (!dashboard.usage.ok || dashboard.usage.models.length === 0) return undefined
  return dashboard.usage.models
}

function dashboardDays(dashboard: DashboardPayload): UsageDay[] | undefined {
  if (!dashboard.usage.ok) return undefined
  const active = dashboard.usage.daily.filter((day) => day.tokens > 0)
  return active.length > 0 ? active.slice(-7).reverse() : undefined
}

// Standalone usage dashboard screen, reached from the titlebar's Usage button.
// It reads the same server-side dashboard/export routes the Network settings
// page used to embed.
export function UsageScreen() {
  const language = useLanguage()
  const servers = useServers()
  const [state, setState] = createStore<{
    dashboard?: DashboardPayload
    busy: boolean
    error?: string
    exported: boolean
  }>({
    busy: false,
    exported: false,
  })

  const t = (key: string, params?: Record<string, string>) =>
    language.t(key as Parameters<typeof language.t>[0], params)

  const target = createMemo(() => {
    for (const conn of servers.list) {
      const http = ServerConnection.http(conn)
      if (http?.url) return { conn, http }
    }

    return undefined
  })

  const headers = (http: ServerConnection.HttpBase): Record<string, string> | undefined => {
    if (!http.password) return undefined
    return { authorization: `Basic ${authTokenFromCredentials({ password: http.password })}` }
  }

  const readJson = async (http: ServerConnection.HttpBase, path: string, signal?: AbortSignal) => {
    try {
      const response = await fetch(new URL(path, http.url), { headers: headers(http), signal })
      if (!response.ok) return undefined
      // SAFETY: this is the app's own sidecar route; fields are checked before they reach the page.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      const body = (await response.json()) as Record<string, unknown>
      return body && typeof body === "object" && !Array.isArray(body) ? body : undefined
    } catch {
      return undefined
    }
  }

  const load = async (signal?: AbortSignal) => {
    const current = target()
    if (!current) return
    const body = await readJson(current.http, "/_larpcode/egress/dashboard", signal)
    if (signal?.aborted) return
    if (body?.ok === true) {
      // SAFETY: the dashboard route publishes this payload shape; render code checks `usage.ok`.
      // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
      setState("dashboard", body as unknown as DashboardPayload)
      setState("error", undefined)
    } else if (body && typeof body.error === "string") {
      setState("error", t("settings.network.usage.loadError", { error: body.error }))
    }
  }

  const refreshDashboard = async () => {
    const current = target()
    if (!current || state.busy) return
    setState({ busy: true, error: undefined })
    try {
      const body = await readJson(current.http, "/_larpcode/egress/dashboard")
      if (body?.ok === true) {
        // SAFETY: the dashboard route publishes this payload shape; render code checks `usage.ok`.
        // oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- see SAFETY above
        setState("dashboard", body as unknown as DashboardPayload)
      } else {
        setState("error", t("settings.network.usage.loadError", { error: "request failed" }))
      }
    } finally {
      setState("busy", false)
    }
  }

  const exportDashboard = async () => {
    const current = target()
    if (!current) return
    setState({ exported: false, error: undefined })
    try {
      const response = await fetch(new URL("/_larpcode/egress/export", current.http.url), {
        headers: headers(current.http),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const text = await response.text()
      await writeClipboard(text)
      setState("exported", true)
    } catch (error) {
      setState("error", t("settings.network.usage.exportError", { error: messageOf(error) }))
    }
  }

  onMount(() => {
    const controller = new AbortController()
    void load(controller.signal)
    onCleanup(() => controller.abort())
  })

  return (
    <div
      data-slot="usage-screen"
      data-focus-scope
      class="settings-screen usage-screen"
      tabIndex={-1}
    >
      <div class="usage-dashboard">
        <header data-slot="usage-header" data-tauri-drag-region class="usage-dashboard-header">
          <h1 class="usage-dashboard-title">{t("settings.network.usage.title")}</h1>
          <Button
            variant="outline"
            size="small"
            disabled={state.busy}
            data-action="usage-dashboard-refresh"
            onClick={() => void refreshDashboard()}
          >
            {t("settings.network.usage.refresh")}
          </Button>
          <Button
            variant="outline"
            size="small"
            data-action="usage-dashboard-export"
            onClick={() => void exportDashboard()}
          >
            {t("settings.network.usage.export")}
          </Button>
          <Show when={state.exported}>
            <span class="network-status" data-tone="accent" data-action="usage-dashboard-exported">
              {t("settings.network.usage.exported")}
            </span>
          </Show>
        </header>
        <div class="usage-dashboard-body">
          <section class="settings-section" aria-label={t("settings.network.usage.title")}>
            <p class="network-note">{t("settings.network.usage.description")}</p>
            <Show when={state.error}>
              {(message) => (
                <div class="network-failure" role="alert" data-action="usage-dashboard-error">
                  <p>{message()}</p>
                </div>
              )}
            </Show>
            <Show when={state.dashboard}>
              {(dashboard) => (
                <>
                  <SettingsList>
                    <SettingsRow title={t("settings.network.usage.requests")}>
                      <span class="network-mono">
                        {dashboard().usage.ok ? dashboard().usage.totals.requests : "-"}
                      </span>
                    </SettingsRow>
                    <SettingsRow title={t("settings.network.usage.tokens")}>
                      <span class="network-mono">
                        {dashboard().usage.ok ? dashboard().usage.totals.tokens : "-"}
                      </span>
                    </SettingsRow>
                    <SettingsRow title={t("settings.network.usage.input")}>
                      <span class="network-mono">
                        {dashboard().usage.ok ? dashboard().usage.totals.input : "-"}
                      </span>
                    </SettingsRow>
                    <SettingsRow title={t("settings.network.usage.output")}>
                      <span class="network-mono">
                        {dashboard().usage.ok ? dashboard().usage.totals.output : "-"}
                      </span>
                    </SettingsRow>
                    <SettingsRow title={t("settings.network.usage.reasoning")}>
                      <span class="network-mono">
                        {dashboard().usage.ok ? dashboard().usage.totals.reasoning : "-"}
                      </span>
                    </SettingsRow>
                    <SettingsRow title={t("settings.network.usage.cacheRead")}>
                      <span class="network-mono">
                        {dashboard().usage.ok ? dashboard().usage.totals.cacheRead : "-"}
                      </span>
                    </SettingsRow>
                    <SettingsRow title={t("settings.network.usage.cacheWrite")}>
                      <span class="network-mono">
                        {dashboard().usage.ok ? dashboard().usage.totals.cacheWrite : "-"}
                      </span>
                    </SettingsRow>
                    <SettingsRow title={t("settings.network.usage.exits")}>
                      <span class="network-mono">
                        {dashboard().ipCount} · {dashboard().allTime.total} tokens
                      </span>
                    </SettingsRow>
                    <SettingsRow title={t("settings.network.usage.limits")}>
                      <span class="network-mono">
                        {t("settings.network.usage.limitSummary", {
                          open: String(dashboard().openLimitEvents),
                          latest: formatRecovery(dashboard().latestRecoveryMs),
                          avg: formatRecovery(dashboard().avgRecoveryMs),
                        })}
                      </span>
                    </SettingsRow>
                  </SettingsList>
                  <Show
                    when={dashboardModels(dashboard())}
                    fallback={
                      <p class="network-note" data-action="usage-dashboard-empty">
                        {dashboard().usage.ok ? t("settings.network.usage.noData") : dashboard().usage.error}
                      </p>
                    }
                  >
                    {(models) => (
                      <div class="network-list" data-action="usage-dashboard-models">
                        <For each={models().slice(0, 12)}>
                          {(model) => (
                            <div class="network-list-row">
                              <span class="network-mono">
                                {model.provider ? `${model.provider}/` : ""}
                                {model.model}
                              </span>
                              <span class="network-mono network-list-meta">
                                {model.tokens} tokens · {model.requests} req
                              </span>
                            </div>
                          )}
                        </For>
                      </div>
                    )}
                  </Show>
                  <Show when={dashboardDays(dashboard())}>
                    {(days) => (
                      <div class="network-list" data-action="usage-dashboard-days">
                        <For each={days()}>
                          {(day) => (
                            <div class="network-list-row">
                              <span class="network-mono">{day.date}</span>
                              <span class="network-mono network-list-meta">
                                {day.tokens} tokens · {day.requests} req
                              </span>
                            </div>
                          )}
                        </For>
                      </div>
                    )}
                  </Show>
                  <Show when={dashboard().perExit.length > 0}>
                    <div class="network-list" data-action="usage-dashboard-exits">
                      <For each={dashboard().perExit.slice(0, 10)}>
                        {(exit) => (
                          <div class="network-list-row">
                            <span class="network-mono">{exit.ip}</span>
                            <span class="network-mono network-list-meta">
                              {exit.tokens} tokens · {Math.round(exit.successRate * 100)}% ok · {exit.limits}{" "}
                              limits
                            </span>
                          </div>
                        )}
                      </For>
                    </div>
                  </Show>
                </>
              )}
            </Show>
          </section>
        </div>
      </div>
    </div>
  )
}
