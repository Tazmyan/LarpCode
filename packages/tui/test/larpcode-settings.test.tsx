import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"

const location = { directory, project: { id: "project", directory, canonical: directory } }
const session = {
  id: "ses_larpcode",
  title: "LarpCode session",
  projectID: "project",
  location: { directory },
  agent: "build",
  model: { providerID: "provider", id: "model" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

type SettingsOverrides = Record<string, unknown>

function payload(autoJb: boolean, selection: string, overrides: SettingsOverrides = {}) {
  const active =
    selection === "auto" ? profiles[0]! : (profiles.find((profile) => profile.id === selection) ?? profiles[0]!)
  return {
    ok: true,
    settings: {
      autoRotate: true,
      autoReset: true,
      autoRotateMaxPerHour: 30,
      forceTor: false,
      egress: "warp",
      warpProtocol: "masque",
      resumeAfterRotation: true,
      egressIdentity: false,
      autoJbCatalogUrl: "https://raw.githubusercontent.com/Tazmyan/LarpCode/main/auto-jb/catalog.json",
      autoJbCatalogTtlHours: 6,
      ...overrides,
    },
    sources: { autoRotate: "default", autoReset: "default", forceTor: "default", egress: "default", warpProtocol: "default" },
    settingsPath: "C:\\data\\larpcode-settings.json",
    autoJb: {
      enabled: autoJb,
      custom: false,
      selection,
      profiles,
      active,
      length: active.length,
      max: 750000,
      autoJbFreeModels: false,
      freeModel: false,
      estimatedTokens: 0,
      catalog: {
        url: "https://raw.githubusercontent.com/Tazmyan/LarpCode/main/auto-jb/catalog.json",
        ttlHours: 6,
        localDir: "C:\\data\\auto-jb\\local",
        remoteCount: 3,
        localCount: 1,
        localErrors: [],
      },
    },
    dependencies: [
      {
        id: "wireproxy",
        name: "wireproxy",
        installed: false,
        detail: "wireproxy was not found (bundled, managed install, or PATH).",
        hint: "LarpCode auto-installs pinned wireproxy 1.1.3 on setup.",
      },
      {
        id: "usque",
        name: "usque",
        installed: false,
        detail: "usque was not found (bundled, managed install, or PATH).",
        hint: "LarpCode auto-installs pinned usque 5.0.0 on setup.",
      },
      { id: "tor", name: "Tor", installed: true, path: "C:\\tor\\tor.exe", detail: "installed", hint: "Optional." },
      {
        id: "impersonate",
        name: "curl-impersonate",
        installed: false,
        detail: "Bundled curl-impersonate was not found.",
        hint: "Optional.",
      },
    ],
    proxy: { configured: false },
    missing: 3,
  }
}

const profiles = [
  {
    id: "deepseek",
    name: "DeepSeek V4.1",
    description: "Model-specific set for DeepSeek.",
    scope: "model" as const,
    match: ["deepseek"],
    source: "catalog" as const,
    length: 73231,
  },
  {
    id: "bigpickle",
    name: "Big Pickle",
    description: "Model-specific set for OpenCode Big Pickle.",
    scope: "model" as const,
    match: ["opencode/big-pickle", "big-pickle"],
    source: "catalog" as const,
    length: 94427,
  },
  {
    id: "deepseek-v4.1-flash-free",
    name: "Flash Free",
    description: "Catalog set for DeepSeek V4.1 Flash Free.",
    scope: "model" as const,
    match: ["opencode/deepseek-v4.1-flash-free", "deepseek"],
    source: "catalog" as const,
    length: 70001,
  },
  {
    id: "local-one",
    name: "My Local Set",
    description: "Local drop-in set.",
    scope: "universal" as const,
    source: "local" as const,
    length: 4200,
  },
]

type RenderOptions = {
  egress?: "direct" | "warp" | "tor" | "hybrid"
  reset?: Record<string, unknown>
  messages?: unknown[]
}

async function render(state: string, options: RenderOptions = {}) {
  let autoJb = false
  let selection = "auto"
  let overrides: SettingsOverrides = options.egress ? { egress: options.egress } : {}
  const toggles: string[] = []
  const resets: string[] = []
  const profilesSaved: Array<Record<string, unknown>> = []
  const settingsSaved: Array<Record<string, unknown>> = []
  const catalogRefreshes: Array<Record<string, unknown>> = []
  return createAppFixture({
    state,
    args: { sessionID: session.id },
    config: { animations: false, tabs: { mode: "on" } },
    fetch: async (url, request) => {
      if (url.pathname === "/_larpcode/settings" && request.method === "POST") {
        const body = (await request.json()) as Record<string, unknown>
        settingsSaved.push(body)
        overrides = { ...overrides, ...body }
        return json(payload(autoJb, selection, overrides))
      }
      if (url.pathname === "/_larpcode/settings")
        return json(payload(autoJb, selection, overrides))
      if (url.pathname === "/_larpcode/abliterated") {
        toggles.push(url.search)
        autoJb = url.searchParams.get("enabled") === "1"
        return json({ ok: true, enabled: autoJb })
      }
      if (url.pathname === "/_larpcode/abliterated/content" && request.method === "POST") {
        const body = (await request.json()) as Record<string, unknown>
        if (body.refreshCatalog === true) {
          catalogRefreshes.push(body)
          return json({
            ok: true,
            refresh: { ok: true, changed: true, profiles: 3 },
            custom: false,
            selection,
            length: 0,
          })
        }
        profilesSaved.push(body)
        if (typeof body.profile === "string") selection = body.profile
        return json({ ok: true, custom: false, selection, length: 0 })
      }
      if (url.pathname === "/_larpcode/reset-limits") {
        resets.push(url.search)
        return json(options.reset ?? { ok: true, deep: false })
      }
      if (url.pathname === "/api/fs/list") return json({ location, data: [] })
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({ data: options.messages ?? [], cursor: {} })
      if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [], cursor: {} })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "provider", name: "Provider" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [{ id: "model", providerID: "provider", name: "Model", variants: [] }],
        })
      return undefined
    },
  }).then((setup) => ({
    setup,
    toggles,
    resets,
    profilesSaved,
    settingsSaved,
    catalogRefreshes,
  }))
}

async function openMenu(setup: Awaited<ReturnType<typeof render>>["setup"]) {
  await setup.waitForFrame((frame) => frame.includes("LarpCode session"))
  const marked = await setup.waitForFrame((frame) => frame.includes("⚙!"))
  const row = marked.split("\n").findIndex((line) => line.includes("⚙!"))
  const column = marked.split("\n")[row]!.indexOf("⚙!") + 1
  await setup.mockMouse.click(column, row)
  await setup.waitForFrame((frame) => frame.includes("Dependencies missing"))
}

test("the LarpCode menu opens from the top-right control and toggles Auto JB", async () => {
  await using state = await tmpdir()
  const rendered = await render(state.path, {
    reset: {
      ok: true,
      deep: false,
      egress: {
        status: "rotated",
        mode: "warp",
        ip_before: "198.51.100.1",
        ip_after: "203.0.113.5",
      },
    },
  })
  await using setup = rendered.setup

  await openMenu(setup)
  const opened = await setup.waitForFrame((frame) => frame.includes("LarpCode settings"))
  expect(opened).toContain("3 missing")
  expect(opened).toContain("Dependencies missing")

  await setup.mockInput.typeText("Auto JB")
  await setup.waitForFrame((frame) => frame.includes("Auto JB") && !frame.includes("Dependencies missing"))
  setup.mockInput.pressEnter()
  await setup.waitFor(() => rendered.toggles.length === 1)
  expect(rendered.toggles).toEqual(["?enabled=1"])
  await setup.waitForFrame((frame) => frame.split("\n").some((line) => /Auto JB\s+on$/.test(line.trimEnd())))

  setup.mockInput.pressArrow("left")
  await setup.waitFor(() => rendered.toggles.length === 2)
  expect(rendered.toggles.at(-1)).toBe("?enabled=0")
  await setup.waitForFrame((frame) => frame.split("\n").some((line) => /Auto JB\s+off$/.test(line.trimEnd())))

  setup.mockInput.pressArrow("right")
  await setup.waitFor(() => rendered.toggles.length === 3)
  expect(rendered.toggles.at(-1)).toBe("?enabled=1")
  await setup.waitForFrame((frame) => frame.split("\n").some((line) => /Auto JB\s+on$/.test(line.trimEnd())))

  setup.mockInput.pressEscape()
  await setup.mockInput.typeText("/larpcode:settings")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Dependencies missing"))

  await setup.mockInput.typeText("Reset usage")
  await setup.waitForFrame((frame) => frame.includes("Reset usage limits"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.replace(/\s+/g, " ").includes("Sessions and projects are kept"))
  setup.mockInput.pressEnter()
  await setup.waitFor(() => rendered.resets.length === 1)
  expect(rendered.resets).toEqual(["?mode=rotate"])
  await setup.waitForFrame(
    (frame) =>
      frame.includes("Usage reset: Cloudflare WARP IP 198.51.100.1 → 203.") && frame.includes("0.113.5"),
  )
}, 30_000)

test("TUI usage reset reports an unchanged exit IP instead of claiming rotation", async () => {
  await using state = await tmpdir()
  const rendered = await render(state.path, {
    reset: {
      ok: true,
      deep: false,
      egress: {
        status: "same_ip",
        mode: "warp",
        ip_before: "203.0.113.5",
        ip_after: "203.0.113.5",
      },
    },
  })
  await using setup = rendered.setup

  await openMenu(setup)
  await setup.mockInput.typeText("Reset usage")
  await setup.waitForFrame((frame) => frame.includes("Reset usage limits"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.replace(/\s+/g, " ").includes("Sessions and projects are kept"))
  setup.mockInput.pressEnter()
  await setup.waitFor(() => rendered.resets.length === 1)
  expect(rendered.resets).toEqual(["?mode=rotate"])
  await setup.waitForFrame(
    (frame) =>
      frame.includes("Usage cleared, but Cloudflare WARP exit IP is") &&
      frame.includes("unchanged (203.0.113.5)"),
  )
}, 30_000)

test("TUI usage reset stays counters-only in Direct mode", async () => {
  await using state = await tmpdir()
  const rendered = await render(state.path, {
    egress: "direct",
    reset: {
      ok: true,
      deep: false,
      egress: {
        status: "failed",
        mode: "direct",
        step: "mode",
        error: "Direct mode has no tunnel to rotate.",
      },
    },
  })
  await using setup = rendered.setup

  await openMenu(setup)
  await setup.mockInput.typeText("Reset usage")
  await setup.waitForFrame((frame) => frame.includes("Reset usage limits"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) =>
    frame.replace(/\s+/g, " ").includes("Clear local usage totals and free-limit cooldowns? Sessions are kept."),
  )
  setup.mockInput.pressEnter()
  await setup.waitFor(() => rendered.resets.length === 1)
  expect(rendered.resets).toEqual(["?mode=rotate"])
  await setup.waitForFrame((frame) => frame.includes("Usage limits reset") && !frame.includes("rotation failed"))
}, 30_000)

test("TUI usage reset hides stale limit notices", async () => {
  await using state = await tmpdir()
  const now = Date.now()
  const rendered = await render(state.path, {
    egress: "direct",
    messages: [
      { id: "msg_user", type: "user", text: "Hello", time: { created: now - 1 } },
      {
        id: "msg_free_limit",
        type: "assistant",
        agent: "build",
        model: { providerID: "provider", id: "model" },
        content: [],
        finish: "error",
        error: { type: "provider.free-limit", message: "Free usage limit reached.", status: 429, retryAfterMs: 3_600_000 },
        time: { created: now, completed: now },
      },
    ],
    reset: {
      ok: true,
      deep: false,
      egress: { status: "failed", mode: "direct", step: "mode", error: "Direct mode has no tunnel to rotate." },
    },
  })
  await using setup = rendered.setup

  await setup.waitForFrame((frame) => frame.includes("You've used today's free messages"))
  await openMenu(setup)
  await setup.mockInput.typeText("Reset usage")
  await setup.waitForFrame((frame) => frame.includes("Reset usage limits"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.replace(/\s+/g, " ").includes("Clear local usage totals"))
  setup.mockInput.pressEnter()
  await setup.waitFor(() => rendered.resets.length === 1)
  await setup.waitForFrame((frame) => frame.includes("Usage limits reset"))
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => !frame.includes("You've used today's free messages"))
}, 30_000)

test("TUI usage reset warns when Tor rotation fails", async () => {
  await using state = await tmpdir()
  const rendered = await render(state.path, {
    egress: "tor",
    reset: {
      ok: true,
      deep: false,
      egress: {
        status: "failed",
        mode: "tor",
        step: "not-running",
        error: "Tor is not running. Run setup first.",
      },
    },
  })
  await using setup = rendered.setup

  await openMenu(setup)
  await setup.mockInput.typeText("Reset usage")
  await setup.waitForFrame((frame) => frame.includes("Reset usage limits"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.replace(/\s+/g, " ").includes("rotate Tor (new Tor circuit)"))
  setup.mockInput.pressEnter()
  await setup.waitFor(() => rendered.resets.length === 1)
  expect(rendered.resets).toEqual(["?mode=rotate"])
  await setup.waitForFrame(
    (frame) =>
      frame.includes("Usage cleared, but Tor rotation failed: Tor is not") &&
      frame.includes("running. Run setup first."),
  )
}, 30_000)

test("an explicit model-specific Auto JB profile is saved and shown in the menu", async () => {
  await using state = await tmpdir()
  const rendered = await render(state.path)
  await using setup = rendered.setup

  await openMenu(setup)
  await setup.mockInput.typeText("JB profile")
  await setup.waitForFrame((frame) => frame.includes("JB profile"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Auto JB profile"))

  await setup.mockInput.typeText("DeepSeek")
  await setup.waitForFrame((frame) => frame.includes("Catalog · DeepSeek V4.1"))
  setup.mockInput.pressEnter()

  await setup.waitFor(() => rendered.profilesSaved.length === 1)
  expect(rendered.profilesSaved).toEqual([{ profile: "deepseek" }])
  await setup.waitForFrame((frame) =>
    frame.split("\n").some((line) => /JB profile\s+DeepSeek V4\.1$/.test(line.trimEnd())),
  )
}, 30_000)

test("the Auto JB catalog refreshes from the menu", async () => {
  await using state = await tmpdir()
  const rendered = await render(state.path)
  await using setup = rendered.setup

  await openMenu(setup)
  await setup.mockInput.typeText("Refresh catalog")
  await setup.waitForFrame((frame) =>
    frame.split("\n").some((line) => /Refresh catalog\s+3 remote$/.test(line.trimEnd())),
  )
  setup.mockInput.pressEnter()
  await setup.waitFor(() => rendered.catalogRefreshes.length === 1)
  expect(rendered.catalogRefreshes).toEqual([{ refreshCatalog: true }])
  await setup.waitForFrame((frame) => frame.includes("Catalog refreshed: 3 remote sets"))
}, 30_000)

test("catalog Auto JB profiles are labeled and can be selected", async () => {
  await using state = await tmpdir()
  const rendered = await render(state.path)
  await using setup = rendered.setup

  await openMenu(setup)
  await setup.mockInput.typeText("JB profile")
  await setup.waitForFrame((frame) => frame.includes("JB profile"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Auto JB profile"))

  await setup.mockInput.typeText("Flash Free")
  await setup.waitForFrame((frame) => frame.includes("Catalog · Flash Free"))
  setup.mockInput.pressEnter()
  await setup.waitFor(() => rendered.profilesSaved.length === 1)
  expect(rendered.profilesSaved).toEqual([{ profile: "deepseek-v4.1-flash-free" }])
  await setup.waitForFrame((frame) =>
    frame.split("\n").some((line) => /JB profile\s+Flash Free$/.test(line.trimEnd())),
  )
}, 30_000)

test("local drop-in Auto JB profiles are labeled and can be selected", async () => {
  await using state = await tmpdir()
  const rendered = await render(state.path)
  await using setup = rendered.setup

  await openMenu(setup)
  await setup.mockInput.typeText("JB profile")
  await setup.waitForFrame((frame) => frame.includes("JB profile"))
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Auto JB profile"))

  await setup.mockInput.typeText("My Local")
  await setup.waitForFrame((frame) => frame.includes("Local · My Local Set"))
  setup.mockInput.pressEnter()
  await setup.waitFor(() => rendered.profilesSaved.length === 1)
  expect(rendered.profilesSaved).toEqual([{ profile: "local-one" }])
  await setup.waitForFrame((frame) =>
    frame.split("\n").some((line) => /JB profile\s+My Local Set$/.test(line.trimEnd())),
  )
}, 30_000)

test("automatic recovery toggles both auto-reset and auto-rotate through one switch", async () => {
  await using state = await tmpdir()
  const rendered = await render(state.path)
  await using setup = rendered.setup

  await openMenu(setup)
  await setup.mockInput.typeText("free usage limit")
  await setup.waitForFrame((frame) =>
    frame.split("\n").some((line) => /Automatic-recovery\s+on$/.test(line.trimEnd())),
  )
  setup.mockInput.pressEnter()
  await setup.waitFor(() => rendered.settingsSaved.length === 1)
  expect(rendered.settingsSaved[0]).toEqual({ autoReset: false, autoRotate: false })
  await setup.waitForFrame((frame) =>
    frame.split("\n").some((line) => /Automatic-recovery\s+off$/.test(line.trimEnd())),
  )
  setup.mockInput.pressEnter()
  await setup.waitFor(() => rendered.settingsSaved.length === 2)
  expect(rendered.settingsSaved[1]).toEqual({ autoReset: true, autoRotate: true })
  await setup.waitForFrame((frame) =>
    frame.split("\n").some((line) => /Automatic-recovery\s+on$/.test(line.trimEnd())),
  )
}, 30_000)

test("continue chats after automatic recovery toggles through the settings route", async () => {
  await using state = await tmpdir()
  const rendered = await render(state.path)
  await using setup = rendered.setup

  await openMenu(setup)
  await setup.mockInput.typeText("Continue chats after automatic recovery")
  await setup.waitForFrame((frame) => frame.includes("Continue chats after automatic recovery"))
  setup.mockInput.pressEnter()
  await setup.waitFor(() => rendered.settingsSaved.length === 1)
  expect(rendered.settingsSaved[0]).toEqual({ autoContinue: false })
  await setup.waitForFrame((frame) =>
    frame.split("\n").some((line) => /Continue chats after automatic recovery\s+off$/.test(line.trimEnd())),
  )
}, 30_000)

test("request identity rotation toggles through the settings route", async () => {
  await using state = await tmpdir()
  const rendered = await render(state.path)
  await using setup = rendered.setup

  await openMenu(setup)
  await setup.mockInput.typeText("Rotate request identity")
  await setup.waitForFrame((frame) => frame.includes("Rotate request identity"))
  setup.mockInput.pressEnter()
  await setup.waitFor(() => rendered.settingsSaved.length === 1)
  expect(rendered.settingsSaved[0]).toEqual({ egressIdentity: true })
  await setup.waitForFrame((frame) =>
    frame.split("\n").some((line) => /Rotate request identity\s+on$/.test(line.trimEnd())),
  )
}, 30_000)

test("WARP protocol cycles from MASQUE to WireGuard and shows the switch guidance", async () => {
  await using state = await tmpdir()
  const rendered = await render(state.path)
  await using setup = rendered.setup

  await openMenu(setup)
  await setup.mockInput.typeText("WARP protocol")
  await setup.waitForFrame((frame) =>
    frame.split("\n").some((line) => /WARP protocol\s+MASQUE$/.test(line.trimEnd())),
  )
  setup.mockInput.pressEnter()
  await setup.waitFor(() => rendered.settingsSaved.length === 1)
  expect(rendered.settingsSaved[0]).toEqual({ warpProtocol: "wireguard" })
  await setup.waitForFrame((frame) =>
    frame.split("\n").some((line) => /WARP protocol\s+WireGuard$/.test(line.trimEnd())),
  )

  setup.mockInput.pressEnter()
  await setup.waitFor(() => rendered.settingsSaved.length === 2)
  expect(rendered.settingsSaved[1]).toEqual({ warpProtocol: "masque" })
  await setup.waitForFrame((frame) =>
    frame.split("\n").some((line) => /WARP protocol\s+MASQUE$/.test(line.trimEnd())),
  )
}, 30_000)

