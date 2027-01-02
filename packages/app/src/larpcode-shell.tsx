import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { createMediaQuery } from "@solid-primitives/media"
import { useNavigate } from "@solidjs/router"
import { Popover } from "@kobalte/core/popover"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { Menu } from "@opencode/ui/menu"
import { Mark } from "@opencode/ui/logo"
import { Loader } from "@opencode/ui/loader"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform } from "@/runtime/platform/platform"
import { ServerConnection, useServers } from "@/runtime/server/registry"
import { requestResetLimits } from "@/larpcode-reset-request"
import { useCommand } from "@/shell/commands/command"
import { useLayout } from "@/shell/state/layout"
import { useSettings } from "@/settings/model"
import { useSettingsDialog } from "@/settings/command"
import { useSettingsSurface } from "@/settings/surface"
import { LarpcodeConsoleAccount } from "@/larpcode-console-account"
import { KITS, readSchemePreference, themeKit, type SchemePreference } from "@/larpcode-themes"
import { applyScheme, applyThemeSelection, readTheme } from "@/larpcode-theme-runtime"
import { LarpcodeEgressIndicator } from "@/larpcode-egress-indicator"
import { showToast } from "@/shell/notifications/toast"
import {
  initialState as initialResetState,
  doneRecord,
  errorOf as resetError,
  isRunning as resetRunning,
  lastRecord,
  normalizeResetRecord,
  rotationResultOf,
  toneOf,
  transition as transitionReset,
  type Event as ResetEvent,
  type ResetRecord,
  type State as ResetState,
} from "@/larpcode-reset-machine"
import {
  errorOf as updateError,
  infoOf,
  initialState as initialUpdateState,
  isInstalling,
  transition as transitionUpdate,
  type Event as UpdateEvent,
  type State as UpdateState,
} from "@/larpcode-update-machine"

const RESET_STORAGE_KEY = "larpcode.reset.last"
const UPDATE_ACK_KEY = "larpcode.update.ack.version"
const WEBSITE_URL = "https://github.com/Tazmyan/LarpCode"

type Translate = ReturnType<typeof useLanguage>["t"]
type Language = ReturnType<typeof useLanguage>
type Platform = ReturnType<typeof usePlatform>
type Servers = ReturnType<typeof useServers>
type SettingsModel = ReturnType<typeof useSettings>

// The compact drawer is a transient overlay state; the docked sidebar uses the
// persisted appearance preference so it survives reloads.
export const [larpcodeSidebarState, setLarpcodeSidebarState] = createStore<{ compactOpen: boolean }>({
  compactOpen: false,
})

export function larpcodeSidebarOpen(settings: SettingsModel, compact: boolean): boolean {
  return compact ? larpcodeSidebarState.compactOpen : settings.appearance.sidebarOpen()
}

export function setLarpcodeSidebarOpen(settings: SettingsModel, compact: boolean, open: boolean) {
  if (compact) {
    setLarpcodeSidebarState("compactOpen", open)
    return
  }
  settings.appearance.setSidebarOpen(open)
}

function readLastReset(): ResetRecord | undefined {
  try {
    const raw = window.localStorage.getItem(RESET_STORAGE_KEY)
    if (!raw) return undefined
    const value = JSON.parse(raw) as ResetRecord
    if (typeof value?.at !== "number" || typeof value?.servers !== "number") return undefined
    return normalizeResetRecord(value)
  } catch {
    return undefined
  }
}

function writeLastReset(record: ResetRecord) {
  try {
    window.localStorage.setItem(RESET_STORAGE_KEY, JSON.stringify(record))
  } catch {
    /* Storage is optional. */
  }
}

function rotationStatusLabel(language: Language, status: string | undefined) {
  switch (status) {
    case "rotated":
      return language.t("shell.reset.status.rotated")
    case "same_ip":
      return language.t("shell.reset.status.sameIp")
    case "unverified":
      return language.t("shell.reset.status.unverified")
    case "skipped":
      return language.t("shell.reset.status.skipped")
    case "failed":
      return language.t("shell.reset.status.failed")
    default:
      return undefined
  }
}

const [resetStore, setResetStore] = createStore<{ state: ResetState; open: boolean }>({
  state: initialResetState(),
  open: false,
})

let resetAttempt = 0

function dispatchReset(event: ResetEvent) {
  setResetStore(
    produce((value) => {
      value.state = transitionReset(value.state, event)
    }),
  )
}

async function runReset(language: Language, servers: Servers) {
  if (resetRunning(resetStore.state)) return
  const currentAttempt = ++resetAttempt
  dispatchReset({ type: "start", attempt: currentAttempt })
  let hit = 0
  let lastError = ""
  let serverCount = 0
  let warp: ResetRecord["warp"]

  try {
    for (const conn of servers.list) {
      if (!("http" in conn) || !conn.http?.url) continue
      serverCount++
      try {
        const body = await requestResetLimits(conn.http.url, conn.http.password)
        hit++
        const rotation = rotationResultOf(body.egress ?? body.warp)
        if (rotation) warp = rotation
        continue
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      }
    }
    if (hit === 0) {
      throw new Error(
        serverCount === 0 ? language.t("shell.reset.noServer") : lastError || language.t("shell.reset.genericError"),
      )
    }
    const record: ResetRecord = { at: Date.now(), servers: hit, warp }
    writeLastReset(record)
    dispatchReset({ type: "done", attempt: currentAttempt, record })
  } catch (error) {
    const message =
      error instanceof Error ? error.message : lastError || language.t("shell.reset.genericError")
    dispatchReset({ type: "failed", attempt: currentAttempt, error: message })
  }
}

const [updateStore, setUpdateStore] = createStore<{ state: UpdateState }>({
  state: initialUpdateState(),
})

let updateAttempt = 0
let updateTimeout: ReturnType<typeof setTimeout> | undefined
let updateErrorTimer: ReturnType<typeof setTimeout> | undefined

function dispatchUpdate(event: UpdateEvent) {
  setUpdateStore(
    produce((value) => {
      value.state = transitionUpdate(value.state, event)
    }),
  )
}

function failUpdate(attempt: number, message: string) {
  dispatchUpdate({ type: "failed", attempt, error: message })
  clearTimeout(updateErrorTimer)
  updateErrorTimer = setTimeout(() => dispatchUpdate({ type: "clear-error", attempt }), 8000)
}

async function installUpdate(language: Language, platform: Platform) {
  const info = infoOf(updateStore.state)
  const bridge = platform.larpcode
  if (!info || !bridge || isInstalling(updateStore.state)) return
  try {
    localStorage.setItem(UPDATE_ACK_KEY, info.version)
  } catch {
    /* private mode */
  }
  const confirmed = await bridge.confirmUpdate({ version: info.version }).catch(() => ({ ok: false }))
  if (!confirmed?.ok) return
  const currentAttempt = ++updateAttempt
  dispatchUpdate({ type: "install", attempt: currentAttempt })
  clearTimeout(updateTimeout)
  updateTimeout = setTimeout(() => failUpdate(currentAttempt, language.t("shell.action.installTimeout")), 15000)
  const result = await bridge.installUpdate().catch((error: unknown) => ({
    ok: false,
    message: error instanceof Error ? error.message : undefined,
  }))
  clearTimeout(updateTimeout)
  if (!result?.ok) {
    failUpdate(
      currentAttempt,
      result?.message
        ? language.t("shell.action.updateError", { error: result.message })
        : language.t("shell.action.updateError", { error: language.t("shell.action.installTimeout") }),
    )
    return
  }
  dispatchUpdate({ type: "installed", attempt: currentAttempt })
}

function pollUpdateStatus(platform: Platform) {
  const bridge = platform.larpcode
  if (!bridge) return () => undefined
  void bridge.updateStatus().then((status) => {
    if (status?.ready && status.version) dispatchUpdate({ type: "available", info: { version: status.version } })
  })
  const stop = bridge.onUpdateReady((info) => {
    if (info?.version) dispatchUpdate({ type: "available", info: { version: info.version } })
  })
  return stop
}

export function LarpcodeTitlebarBrand() {
  const language = useLanguage()

  return (
    <div class="larpcode-titlebar-brand" data-slot="larpcode-titlebar-brand">
      <span class="larpcode-brand-mark" aria-hidden="true">
        <Mark class="h-4 w-auto" />
      </span>
      <span class="larpcode-brand-name">{language.t("shell.brand")}</span>
      <LarpcodeEgressIndicator />
    </div>
  )
}

export type LarpcodeSidebarItem = "new" | "sessions" | "usage" | "providers" | "settings"

export function LarpcodeSidebarNav(props: { collapsed?: boolean; items?: readonly LarpcodeSidebarItem[] }) {
  const language = useLanguage()
  const command = useCommand()
  const navigate = useNavigate()
  const layout = useLayout()
  const settings = useSettingsDialog()
  const providers = useSettingsDialog("providers")
  const surface = useSettingsSurface()

  const active = (kind: LarpcodeSidebarItem) => {
    const route = layout.route()
    if (kind === "settings") return route.type === "settings" && surface.view().tab !== "providers"
    if (kind === "providers") return route.type === "settings" && surface.view().tab === "providers"
    if (kind === "usage") return route.type === "usage"
    if (kind === "new") return route.type === "draft"
    return route.type === "home"
  }

  const item = (
    kind: LarpcodeSidebarItem,
    label: string,
    icon: Parameters<typeof Icon>[0]["name"],
    action: () => void,
    actionId: string,
  ) => (
    <button
      type="button"
      class="larpcode-sidebar-item"
      data-action={actionId}
      data-active={active(kind) ? "true" : undefined}
      aria-label={label}
      aria-current={active(kind) ? "page" : undefined}
      title={props.collapsed ? label : undefined}
      onClick={action}
    >
      <Icon name={icon} class="shrink-0" />
      <Show when={!props.collapsed}>
        <span class="larpcode-sidebar-item-label">{label}</span>
      </Show>
    </button>
  )

  const entries: Record<LarpcodeSidebarItem, () => JSX.Element> = {
    new: () =>
      item(
        "new",
        language.t("shell.sidebar.newSession"),
        "grid-plus",
        () => command.trigger("tab.new"),
        "vertical-tabs-new-session",
      ),
    sessions: () =>
      item(
        "sessions",
        language.t("shell.sidebar.sessions"),
        "folder",
        () => {
          if (layout.route().type !== "home") command.trigger("home.toggle")
        },
        "vertical-tabs-home",
      ),
    usage: () =>
      item(
        "usage",
        language.t("usage.title"),
        "window-analytics",
        () => {
          if (layout.route().type !== "usage") navigate("/usage")
        },
        "sidebar-usage",
      ),
    providers: () =>
      item("providers", language.t("shell.sidebar.providers"), "providers", providers, "sidebar-providers"),
    settings: () =>
      item("settings", language.t("sidebar.settings"), "settings-gear", settings, "sidebar-settings"),
  }

  return (
    <nav class="larpcode-sidebar-nav" aria-label={language.t("shell.sidebar.label")}>
      <For each={props.items ?? (["new", "sessions", "usage", "providers", "settings"] as const)}>
        {(kind) => entries[kind]()}
      </For>
    </nav>
  )
}

export function LarpcodeSidebarFooter(props: { collapsed?: boolean }) {
  const language = useLanguage()
  const platform = usePlatform()
  const servers = useServers()
  const layout = useLayout()
  const [state, setState] = createStore<{ version?: string }>({
    version: platform.version && !platform.version.startsWith("0.0.0") ? platform.version : undefined,
  })

  onMount(() => {
    void platform.larpcode
      ?.appVersion()
      .then((value) => {
        if (typeof value === "string" && value.length > 0 && !value.startsWith("0.0.0")) setState("version", value)
      })
      .catch(() => undefined)
  })

  const target = createMemo(() => {
    const route = layout.route()
    if (route.type === "session") {
      const conn = servers.list.find((item) => ServerConnection.key(item) === route.server)
      if (conn) return conn
    }
    return (
      servers.list.find((item) => servers.current(item)) ??
      servers.list.find((item) => ServerConnection.http(item)?.url) ??
      servers.list[0]
    )
  })

  return (
    <div class="larpcode-sidebar-footer">
      <LarpcodeConsoleAccount variant="sidebar" conn={target()} collapsed={props.collapsed} />
      <Show when={!props.collapsed}>
        <div class="larpcode-sidebar-version" data-slot="larpcode-version">
          <Show
            when={state.version}
            fallback={<span>{language.t("shell.sidebar.versionUnknown")}</span>}
          >
            {(version) => <span>{language.t("shell.sidebar.version", { version: version() })}</span>}
          </Show>
        </div>
      </Show>
    </div>
  )
}

export function LarpcodeSidebar(props: {
  collapsed?: boolean
  children?: JSX.Element
  tabsRef?: (element: HTMLElement) => void
}) {
  const language = useLanguage()
  const settings = useSettings()
  const compact = createMediaQuery("(max-width: 899px)")

  createEffect(() => {
    if (!compact() || !larpcodeSidebarState.compactOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      const drawer = document.querySelector<HTMLElement>(".larpcode-sidebar-drawer")
      if (!drawer) return
      if (event.key === "Escape") {
        event.preventDefault()
        setLarpcodeSidebarOpen(settings, true, false)
        return
      }
      if (event.key !== "Tab") return
      const focusable = Array.from(
        drawer.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.getClientRects().length > 0)
      if (focusable.length === 0) return
      const first = focusable[0]!
      const last = focusable[focusable.length - 1]!
      const active = document.activeElement
      if (event.shiftKey && (active === first || !drawer.contains(active))) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && (active === last || !drawer.contains(active))) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener("keydown", onKeyDown)
    onCleanup(() => window.removeEventListener("keydown", onKeyDown))
  })

  return (
    <div
      id="larpcode-sidebar"
      class="larpcode-sidebar"
      classList={{ "larpcode-sidebar-compact": compact() }}
      data-slot="larpcode-sidebar"
      data-collapsed={props.collapsed ? "true" : undefined}
      data-open={compact() ? (larpcodeSidebarState.compactOpen ? "true" : "false") : "true"}
      aria-label={language.t("shell.sidebar.label")}
    >
      <div class="larpcode-sidebar-header">
        <IconButton
          variant="ghost-muted"
          size="large"
          aria-label={language.t(props.collapsed ? "shell.sidebar.expand" : "shell.sidebar.collapse")}
          aria-expanded={!props.collapsed}
          aria-controls="larpcode-sidebar"
          icon={<Icon name={props.collapsed ? "layout-left" : "layout-left-full"} />}
          onClick={() => setLarpcodeSidebarOpen(settings, compact(), !larpcodeSidebarOpen(settings, compact()))}
        />
      </div>
      <LarpcodeSidebarNav collapsed={props.collapsed} />
      <div class="larpcode-sidebar-tabs" ref={props.tabsRef}>
        {props.children}
      </div>
      <LarpcodeSidebarFooter collapsed={props.collapsed} />
    </div>
  )
}

export function LarpcodeSidebarDrawer() {
  const language = useLanguage()
  const settings = useSettings()
  const compact = createMediaQuery("(max-width: 899px)")
  const open = () => compact() && larpcodeSidebarState.compactOpen
  let drawer: HTMLDivElement | undefined

  createEffect(() => {
    if (!open()) return
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
    queueMicrotask(() => drawer?.querySelector<HTMLElement>("button")?.focus())
    onCleanup(() => previous?.focus())
  })

  return (
    <Show when={open()}>
      <div
        class="larpcode-sidebar-backdrop"
        data-slot="larpcode-sidebar-backdrop"
        aria-hidden="true"
        onClick={() => setLarpcodeSidebarOpen(settings, true, false)}
      />
      <div
        ref={drawer}
        class="larpcode-sidebar-drawer"
        data-slot="larpcode-sidebar-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={language.t("shell.sidebar.label")}
      >
        <LarpcodeSidebar />
      </div>
    </Show>
  )
}

function ResetDetails(props: { record?: ResetRecord; language: Language }) {
  const language = props.language
  const warp = () => props.record?.warp

  return (
    <div class="larpcode-popover-details">
      <Show
        when={warp()}
        fallback={<p class="larpcode-popover-muted">{language.t("shell.reset.never")}</p>}
      >
        {(result) => (
          <dl class="larpcode-popover-list">
            <div>
              <dt>{language.t("shell.reset.status")}</dt>
              <dd>{rotationStatusLabel(language, result().status) ?? language.t("shell.reset.never")}</dd>
            </div>
            <Show when={result().ip_before || result().ip_after}>
              <div>
                <dt>{language.t("shell.reset.before")}</dt>
                <dd>{result().ip_before ?? "—"}</dd>
              </div>
              <div>
                <dt>{language.t("shell.reset.after")}</dt>
                <dd>{result().ip_after ?? "—"}</dd>
              </div>
            </Show>
            <Show when={result().reason}>
              <div>
                <dt>{language.t("shell.reset.reason")}</dt>
                <dd>{result().reason}</dd>
              </div>
            </Show>
            <Show when={result().error}>
              <div>
                <dt>{language.t("shell.reset.error")}</dt>
                <dd>{result().error}</dd>
              </div>
            </Show>
          </dl>
        )}
      </Show>
    </div>
  )
}

export function LarpcodeResetAction() {
  const language = useLanguage()
  const servers = useServers()

  onMount(() => {
    if (resetStore.state.status === "idle" && !lastRecord(resetStore.state)) {
      const last = readLastReset()
      if (last) dispatchReset({ type: "restore", last })
    }
    onCleanup(() => {
      dispatchReset({ type: "disposed" })
    })
  })

  const label = () => (resetRunning(resetStore.state) ? language.t("shell.reset.running") : language.t("shell.action.reset"))

  return (
    <Popover
      open={resetStore.open}
      onOpenChange={(open) => setResetStore("open", open)}
      placement="bottom-end"
      gutter={6}
    >
      <Popover.Trigger
        as="button"
        type="button"
        class="larpcode-titlebar-icon larpcode-titlebar-direct"
        data-action="titlebar-reset"
        data-tone={toneOf(resetStore.state)}
        aria-label={label()}
        title={label()}
        disabled={resetRunning(resetStore.state)}
      >
        <Icon name="outline-rotate-clockwise" />
        <span class="larpcode-state-dot" aria-hidden="true" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content class="larpcode-popover-content larpcode-reset-popover" data-slot="larpcode-reset-popover">
          <div class="larpcode-popover-header">
            <h2 class="larpcode-popover-title">{language.t("shell.reset.title")}</h2>
          </div>
          <Show when={lastRecord(resetStore.state)}>
            {(record) => (
              <section class="larpcode-popover-section">
                <h3 class="larpcode-popover-label">{language.t("shell.reset.last")}</h3>
                <ResetDetails record={record()} language={language} />
              </section>
            )}
          </Show>
          <Show when={doneRecord(resetStore.state)}>
            <p class="larpcode-popover-notice" role="status">
              {language.t("shell.reset.done")}
            </p>
          </Show>
          <Show when={resetError(resetStore.state)}>
            {(message) => (
              <p class="larpcode-popover-error" role="alert">
                {language.t("shell.reset.failed")}: {message()}
              </p>
            )}
          </Show>
          <button
            type="button"
            class="larpcode-popover-button"
            disabled={resetRunning(resetStore.state)}
            onClick={() => void runReset(language, servers)}
          >
            <Show when={resetRunning(resetStore.state)} fallback={<Icon name="outline-rotate-clockwise" />}>
              <Loader />
            </Show>
            {label()}
          </button>
        </Popover.Content>
      </Popover.Portal>
    </Popover>
  )
}

export function LarpcodeThemeAction() {
  const language = useLanguage()
  const [store, setStore] = createStore<{
    theme: string
    scheme: SchemePreference
    open: boolean
  }>({
    theme: readTheme(),
    scheme: readSchemePreference(),
    open: false,
  })

  onMount(() => {
    const syncTheme = () => setStore("theme", themeKit(document.documentElement.dataset.larpTheme ?? readTheme()).id)
    const syncScheme = () => setStore("scheme", readSchemePreference())
    window.addEventListener("larpcode:theme-changed", syncTheme)
    window.addEventListener("larpcode:scheme-changed", syncScheme)
    syncTheme()
    syncScheme()
    onCleanup(() => {
      window.removeEventListener("larpcode:theme-changed", syncTheme)
      window.removeEventListener("larpcode:scheme-changed", syncScheme)
    })
  })

  const schemes: SchemePreference[] = ["system", "light", "dark"]

  return (
    <Popover open={store.open} onOpenChange={(open) => setStore("open", open)} placement="bottom-end" gutter={6}>
      <Popover.Trigger
        as="button"
        type="button"
        class="larpcode-titlebar-icon larpcode-titlebar-direct"
        data-action="titlebar-theme"
        aria-label={language.t("shell.action.theme")}
        title={language.t("shell.action.theme")}
      >
        <Icon name="appearance" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content class="larpcode-popover-content larpcode-theme-popover" data-slot="larpcode-theme-popover">
          <div class="larpcode-popover-header">
            <h2 class="larpcode-popover-title">{language.t("shell.theme.title")}</h2>
          </div>
          <div class="larpcode-theme-modes" role="group" aria-label={language.t("shell.theme.mode")}>
            <For each={schemes}>
              {(scheme) => (
                <button
                  type="button"
                  class="larpcode-theme-mode"
                  aria-pressed={store.scheme === scheme}
                  onClick={() => {
                    applyScheme(scheme)
                    setStore("scheme", scheme)
                  }}
                >
                  {language.t(
                    scheme === "system"
                      ? "theme.scheme.system"
                      : scheme === "light"
                        ? "theme.scheme.light"
                        : "theme.scheme.dark",
                  )}
                </button>
              )}
            </For>
          </div>
          <div class="larpcode-theme-grid" role="group" aria-label={language.t("shell.theme.title")}>
            <For each={KITS}>
              {(kit) => (
                <button
                  type="button"
                  class="larpcode-theme-option"
                  aria-pressed={store.theme === kit.id}
                  data-theme={kit.id}
                  onClick={() => {
                    applyThemeSelection(kit.id)
                    setStore("theme", kit.id)
                    setStore("scheme", kit.family)
                  }}
                >
                  <span
                    class="larpcode-theme-swatch"
                    style={{ background: kit.bg, "border-color": kit.accent }}
                    aria-hidden="true"
                  />
                  <span class="larpcode-theme-option-text">
                    <span class="larpcode-theme-option-name">
                      {language.t(`user.theme.${kit.id}.label` as Parameters<Translate>[0])}
                    </span>
                    <span class="larpcode-theme-option-tagline">
                      {language.t(`user.theme.${kit.id}.tagline` as Parameters<Translate>[0])}
                    </span>
                  </span>
                </button>
              )}
            </For>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover>
  )
}

export function LarpcodeUpdateAction(props: { variant?: "badge" | "row" }) {
  const language = useLanguage()
  const platform = usePlatform()

  onMount(() => {
    const stop = pollUpdateStatus(platform)
    onCleanup(stop)
  })

  const info = () => infoOf(updateStore.state)
  const error = () => updateError(updateStore.state)
  const installing = () => isInstalling(updateStore.state)

  return (
    <Show when={info()}>
      {(current) => (
        <button
          type="button"
          class={props.variant === "row" ? "larpcode-settings-link" : "larpcode-titlebar-update larpcode-titlebar-direct"}
          data-action="titlebar-update"
          data-slot={props.variant === "row" ? "about-update" : "titlebar-update"}
          disabled={installing()}
          aria-busy={installing()}
          aria-label={
            error()
              ? error()
              : installing()
                ? language.t("shell.action.installing")
                : language.t("shell.action.updateAvailable", { version: current().version })
          }
          title={error() ?? language.t("shell.action.installUpdate")}
          onClick={() => void installUpdate(language, platform)}
        >
          <Show when={props.variant !== "row"}>
            <Show when={installing()} fallback={<Icon name="download" />}>
              <Loader />
            </Show>
          </Show>
          <span>
            {error()
              ? error()
              : installing()
                ? language.t("shell.action.installing")
                : language.t("shell.action.updateAvailable", { version: current().version })}
          </span>
        </button>
      )}
    </Show>
  )
}

export function LarpcodeActionMenu() {
  const language = useLanguage()
  const platform = usePlatform()
  const servers = useServers()
  const settings = useSettingsDialog()
  const about = useSettingsDialog("about")
  const appearance = useSettingsDialog("appearance")
  const providers = useSettingsDialog("providers")
  const [checkingUpdate, setCheckingUpdate] = createSignal(false)

  const checkUpdate = async () => {
    const bridge = platform.larpcode
    if (!bridge || checkingUpdate()) return
    setCheckingUpdate(true)
    try {
      const result: {
        ok: boolean
        available: boolean
        currentVersion: string
        version?: string
        latestVersion?: string
        error?: string
      } = await bridge.checkUpdate().catch((error: unknown) => ({
        ok: false,
        available: false,
        currentVersion: "",
        error: error instanceof Error ? error.message : String(error),
      }))
      if (!result.ok) {
        showToast({
          variant: "error",
          title: language.t("shell.action.updateCheckError", { error: result.error ?? "" }),
        })
        return
      }
      if (result.available && result.version) {
        dispatchUpdate({ type: "available", info: { version: result.version } })
        showToast({
          variant: "success",
          title: language.t("shell.action.updateAvailable", { version: result.version }),
        })
        return
      }
      showToast({
        variant: "success",
        title: language.t("shell.action.upToDate", { version: result.currentVersion }),
      })
    } finally {
      setCheckingUpdate(false)
    }
  }

  const website = () => {
    if (platform.larpcode) {
      void platform.larpcode.openWebsite()
      return
    }
    platform.openExternal(WEBSITE_URL)
  }

  const updateInfo = () => infoOf(updateStore.state)
  const updateLabel = () => {
    if (isInstalling(updateStore.state)) return language.t("shell.action.installing")
    const info = updateInfo()
    return info
      ? language.t("shell.action.updateAvailable", { version: info.version })
      : language.t("shell.action.update")
  }

  return (
    <div class="larpcode-titlebar-actions" data-slot="larpcode-titlebar-actions">
      <div class="larpcode-titlebar-direct-group">
        <LarpcodeResetAction />
        <LarpcodeThemeAction />
        <LarpcodeUpdateAction />
      </div>
      <Menu>
        <Menu.Trigger
          class="larpcode-titlebar-icon larpcode-titlebar-overflow"
          data-action="titlebar-more"
          aria-label={language.t("shell.titlebar.menu")}
          title={language.t("shell.titlebar.menu")}
        >
          <Icon name="outline-dots" />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content class="larpcode-menu-content" data-slot="larpcode-action-menu">
            <Menu.Item
              disabled={resetRunning(resetStore.state)}
              onSelect={() => void runReset(language, servers)}
            >
              {resetRunning(resetStore.state) ? language.t("shell.reset.running") : language.t("shell.action.reset")}
            </Menu.Item>
            <Menu.Item
              disabled={!updateInfo() || isInstalling(updateStore.state)}
              onSelect={() => void installUpdate(language, platform)}
            >
              {updateLabel()}
            </Menu.Item>
            <Menu.Item disabled={checkingUpdate()} onSelect={() => void checkUpdate()}>
              {checkingUpdate()
                ? language.t("shell.action.checkingUpdate")
                : language.t("shell.action.checkUpdate")}
            </Menu.Item>
            <Menu.Item onSelect={() => appearance()}>{language.t("shell.action.theme")}</Menu.Item>
            <Menu.Separator />
            <Menu.Item onSelect={() => settings()}>{language.t("shell.action.settings")}</Menu.Item>
            <Menu.Item onSelect={() => providers()}>{language.t("shell.sidebar.providers")}</Menu.Item>
            <Menu.Item onSelect={website}>{language.t("shell.action.website")}</Menu.Item>
            <Menu.Item onSelect={() => about()}>{language.t("shell.action.about")}</Menu.Item>
          </Menu.Content>
        </Menu.Portal>
      </Menu>
    </div>
  )
}
