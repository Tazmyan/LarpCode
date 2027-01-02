import "@/larpcode-brand.css"
import "@/larpcode-studio.css"
import "@/larpcode-egress-indicator.css"
import "@/settings/settings.css"
import "@/settings/general/larpcode-egress.css"
import "./larpcode-shell.stories.css"
import type { PublicEgressState } from "@opencode/util/larpcode-egress-state"
import { editThenTestDocument } from "@opencode/session-ui/lab"
import { createMemoryHistory, MemoryRouter } from "@solidjs/router"
import { Show, createSignal, onCleanup, onMount, untrack } from "solid-js"
import type { EgressProxyState, Platform } from "@/runtime/platform/platform"
import { createLabFetch, DialogLabRuntime, LAB_DIRECTORY, LAB_SERVER } from "@/lab/dialog-runtime"
import { ServerConnection } from "@/runtime/server/registry"
import { LayoutProvider } from "@/shell/state/layout"
import { SettingsSurfaceProvider, useSettingsSurface } from "@/settings/surface"
import { useTabs } from "@/shell/tabs/tabs"
import { sessionHref } from "@/shell/routes/session"
import { useNavigate } from "@solidjs/router"
import { LarpcodeThemeProvider } from "@/larpcode-theme-provider"
import { applyThemeSelection } from "@/larpcode-theme-runtime"
import { Composer } from "@/composer/composer"
import { NewSessionWordmark } from "@/new-session/wordmark"
import { NEW_SESSION_CONTENT_WIDTH } from "@/new-session/layout"
import {
  createWordmarkState,
  transitionWordmark,
  type WordmarkEvent,
} from "@/new-session/wordmark-machine"
import { createPromptController, SessionPreview } from "@/session/lab-model"
import Layout from "@/shell/shell"
import { SettingsScreen } from "@/settings/shell"

const baseStoryFetch = createLabFetch()
const STORY_SESSION = {
  id: "session_story",
  projectID: "prj_opencode",
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 1 },
  title: "Refine the LarpCode shell",
  location: { directory: LAB_DIRECTORY },
}
const storyFetch: typeof fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = input instanceof Request ? input.url : String(input)
    const url = new URL(raw, "http://localhost:0")
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
    if (url.pathname === "/api/session/session_story" && method === "GET") {
      return new Response(JSON.stringify({ data: STORY_SESSION }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    return baseStoryFetch(input, init)
  },
  { preconnect: baseStoryFetch.preconnect },
)

const platform = (input: { updateReady?: boolean; egress?: string }): Platform => ({
  platform: "desktop",
  os: "windows",
  windowID: "story",
  openExternal: () => {},
  restart: async () => {},
  notify: async () => {},
  storage: {
    get: () => null,
    set: () => {},
    remove: () => {},
  } as unknown as Platform["storage"],
  openDirectoryPickerDialog: async () => null,
  version: "1.0.2",
  fetch: storyFetch,
  egressProxy: {
    get: async () => egressProxyState(input.egress),
    onChange: () => () => undefined,
    retry: async () => undefined,
  },
  larpcode: {
    updateStatus: async () => (input.updateReady ? { ready: true, version: "1.0.3" } : { ready: false }),
    checkUpdate: async () =>
      input.updateReady
        ? { ok: true, available: true, currentVersion: "1.0.2", version: "1.0.3" }
        : { ok: true, available: false, currentVersion: "1.0.2" },
    installUpdate: async () => ({ ok: true }),
    confirmUpdate: async () => ({ ok: true }),
    onUpdateReady: () => () => undefined,
    appVersion: async () => "1.0.2",
    openWebsite: async () => ({ ok: true }),
  },
})

const EGRESS: Record<string, PublicEgressState | undefined> = {
  direct: { mode: "direct", phase: "off" },
  "warp-starting": { mode: "warp", phase: "starting", step: "registering" },
  "warp-ready": { mode: "warp", phase: "ready", exitIp: "203.0.113.42" },
  "warp-active": {
    mode: "warp",
    phase: "active",
    exitIp: "203.0.113.42",
    lastRequest: { host: "api.kilo.ai", route: "warp", reason: "selected", at: Date.now() },
  },
  "warp-failed": { mode: "warp", phase: "failed", error: "wireproxy did not become ready" },
  "tor-ready": { mode: "tor", phase: "ready", exitIp: "198.51.100.7" },
  "tor-active": { mode: "tor", phase: "active", exitIp: "198.51.100.7" },
  "tor-failed": { mode: "tor", phase: "failed", error: "tor bootstrap failed" },
  hybrid: {
    mode: "hybrid",
    phase: "ready",
    exitIp: "203.0.113.42",
    warp: { host: "127.0.0.1", httpPort: 48000, ready: true },
    tor: { host: "127.0.0.1", socksPort: 42000, httpPort: 42001, ready: true },
  },
  "hybrid-failed": { mode: "hybrid", phase: "failed", error: "All Hybrid tunnels failed" },
  unavailable: undefined,
}

const egressProxyState = (key: string | undefined): EgressProxyState => {
  if (key === "warp-ready" || key === "warp-active" || key === "hybrid") {
    return {
      status: "applied",
      host: "127.0.0.1",
      port: 48000,
      exitIp: "203.0.113.42",
      phase: key === "warp-active" ? "active" : "ready",
    }
  }
  if (key === "tor-ready" || key === "tor-active") {
    return {
      status: "applied",
      host: "127.0.0.1",
      port: 48001,
      exitIp: "198.51.100.7",
      phase: key === "tor-active" ? "active" : "ready",
    }
  }
  if (key === "warp-starting") return { status: "waiting", reason: "server-starting" }
  if (key === "tor-failed") return { status: "failed", code: "descriptor-failed", error: "tor bootstrap failed" }
  return { status: "no-proxy" }
}

let egress: PublicEgressState | undefined = EGRESS.direct
let rotationSettings = {
  autoRotate: true,
  autoReset: true,
  autoContinue: true,
  autoRotateMaxPerHour: 30,
  egressIdentity: true,
  fingerprintRotation: true,
  warpProtocol: "masque" as "masque" | "wireguard",
  torBridges: [] as string[],
}
let resetResult: unknown = {
  ok: true,
  warp: { status: "rotated", ip_before: "198.51.100.7", ip_after: "203.0.113.42" },
}

const realFetch = globalThis.fetch.bind(globalThis)
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = input instanceof Request ? input.url : String(input)
    const url = new URL(raw, "http://localhost:0")
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
    if (url.pathname === "/_larpcode/settings") {
      if (method === "POST") {
        const body =
          typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {}
        if (typeof body.autoRotate === "boolean") rotationSettings.autoRotate = body.autoRotate
        if (typeof body.autoReset === "boolean") rotationSettings.autoReset = body.autoReset
        if (typeof body.autoContinue === "boolean") rotationSettings.autoContinue = body.autoContinue
        if (typeof body.autoRotateMaxPerHour === "number") rotationSettings.autoRotateMaxPerHour = body.autoRotateMaxPerHour
        if (typeof body.egressIdentity === "boolean") rotationSettings.egressIdentity = body.egressIdentity
        if (typeof body.fingerprintRotation === "boolean") rotationSettings.fingerprintRotation = body.fingerprintRotation
        if (body.warpProtocol === "masque" || body.warpProtocol === "wireguard")
          rotationSettings.warpProtocol = body.warpProtocol
        if (
          body.egress === "direct" ||
          body.egress === "warp" ||
          body.egress === "tor" ||
          body.egress === "hybrid"
        )
          egress = EGRESS[body.egress]
      }
      return new Response(
        JSON.stringify({
          ok: true,
          settings: rotationSettings,
          sources: {},
          settingsPath: "/story/larpcode-settings.json",
          egressState: egress,
          dependencies: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }
    if (url.pathname === "/_larpcode/egress") {
      if (!egress) return new Response("unavailable", { status: 503 })
      return new Response(JSON.stringify({ ok: true, state: egress }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    if (url.pathname === "/_larpcode/reset-limits") {
      return new Response(JSON.stringify(resetResult), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    if (url.pathname === "/_larpcode/export-sessions") {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    if (url.pathname === "/_larpcode/abliterated") {
      return new Response(
        JSON.stringify({
          enabled: false,
          custom: false,
          active: {
            id: "deepseek-v4.1-flash-free",
            name: "DeepSeek V4.1 Flash Free",
            description: "Model-specific instructions",
            scope: "model",
            length: 120,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }
    return realFetch(input, init)
  },
  realFetch,
)

function NewSessionPreview() {
  const [wordmark, setWordmark] = createSignal(createWordmarkState(false))
  const dispatchWordmark = (event: WordmarkEvent) =>
    untrack(() => setWordmark(transitionWordmark(wordmark(), event).state))
  const prompt = createPromptController({
    initial: "",
    placeholder: "Ask anything",
    status: () => ({ type: "idle" }),
    onActivity: () => undefined,
    onSubmit: () => undefined,
    onStop: () => undefined,
  })

  return (
    <div class="flex min-h-0 w-full flex-1 flex-col p-2">
      <div
        data-component="new-session"
        class="relative isolate flex-1 min-h-0 overflow-hidden rounded-[10px] bg-v2-background-bg-base shadow-[var(--v2-elevation-raised)]"
      >
        <div class="absolute inset-x-0 top-[25.375%] flex justify-center px-6">
          <div class={NEW_SESSION_CONTENT_WIDTH}>
            <NewSessionWordmark
              ref={() => undefined}
              state={wordmark}
              onEvent={dispatchWordmark}
              play
              sound={() => false}
            />
            <div class="mt-8 flex flex-col gap-3">
              <div data-slot="new-session-composer" class="flex flex-col gap-1">
                <div class="relative z-10">
                  <Composer model={prompt.controller} />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

function SessionStory() {
  let root!: HTMLDivElement
  let observer: ResizeObserver | undefined

  onMount(() => {
    const dock = root.querySelector<HTMLElement>('[data-component="session-composer-dock"]')
    if (!dock) return
    const update = () => root.style.setProperty("--story-dock-height", `${dock.getBoundingClientRect().height}px`)
    observer = new ResizeObserver(update)
    observer.observe(dock)
    update()
  })

  onCleanup(() => observer?.disconnect())

  return (
    <div ref={root} data-slot="story-session" class="flex min-h-0 w-full flex-1 flex-col">
      <SessionPreview
        title="Refine the LarpCode shell"
        description="packages/app/src/shell"
        document={editThenTestDocument}
        draft="Verify the composer does not overlap the last message"
      />
    </div>
  )
}

function ShellContent(props: { content: string }) {
  const surface = useSettingsSurface()
  const tabs = useTabs()
  const navigate = useNavigate()

  onMount(() => {
    if (surface.active()) return
    const server = ServerConnection.key(LAB_SERVER)
    if (props.content === "session") {
      tabs.addSessionTab({ server, sessionId: "session_story" })
      navigate(sessionHref(server, "session_story"), { replace: true })
      return
    }
    void tabs
      .newDraft({ server, directory: LAB_DIRECTORY, draftID: "story-draft" })
      .catch((error) => console.error("[story] newDraft failed", error))
  })

  return (
    <Show when={surface.active()} fallback={<RouteContent content={props.content} />}>
      <SettingsScreen />
    </Show>
  )
}

function RouteContent(props: { content: string }) {
  return (
    <Show when={props.content === "session"} fallback={<NewSessionPreview />}>
      <SessionStory />
    </Show>
  )
}

function ShellStory(props: {
  egress?: string
  kit?: string
  content?: string
  updateReady?: boolean
  settingsTab?: string
}) {
  egress = EGRESS[props.egress ?? "direct"]
  applyThemeSelection(props.kit ?? "graphite")
  const history = createMemoryHistory()
  history.set({
    value: props.settingsTab ? `/settings?tab=${props.settingsTab}` : "/",
    replace: true,
    scroll: false,
  })

  return (
    <MemoryRouter history={history}>
      <DialogLabRuntime platform={platform({ updateReady: props.updateReady, egress: props.egress })}>
        <LarpcodeThemeProvider />
        <LayoutProvider open={() => undefined}>
          <SettingsSurfaceProvider>
            <div id="root" class="flex h-screen w-screen flex-col overflow-hidden">
              <Layout>
                <ShellContent content={props.content ?? "new-session"} />
              </Layout>
            </div>
          </SettingsSurfaceProvider>
        </LayoutProvider>
      </DialogLabRuntime>
    </MemoryRouter>
  )
}

export default {
  title: "App/Larpcode Shell",
  id: "app-larpcode-shell",
  parameters: {
    layout: "fullscreen",
  },
  args: {
    egress: "direct",
    kit: "graphite",
    content: "new-session",
    updateReady: false,
  },
}

export const Shell = {
  render: (args: Record<string, string | boolean>) => <ShellStory {...args} />,
}
