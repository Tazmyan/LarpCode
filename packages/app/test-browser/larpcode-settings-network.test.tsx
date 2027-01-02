import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { createRequire } from "node:module"
import { createComponent, render } from "solid-js/web"
import type { PublicEgressState } from "@opencode/util/larpcode-egress-state"
import { LARPCODE_COPY } from "@/larpcode-copy"

// Compile the real Network settings screen with Solid's Babel preset so its JSX reacts inside happy-dom.
const require = createRequire(import.meta.url)
const solid = createRequire(require.resolve("vite-plugin-solid"))
const { transformSync } = solid("@babel/core")

Bun.plugin.clearAll()
Bun.plugin({
  name: "larpcode-settings-network-solid",
  setup(build) {
    build.onLoad(
      {
        filter: /[\\/](?:settings[\\/]general[\\/]larpcode-egress|usage[\\/]dashboard|settings[\\/]list|settings[\\/]row|ui[\\/]src[\\/]actions[\\/]button[\\/]button)\.tsx$/,
      },
      async (args) => ({
        contents: transformSync(await Bun.file(args.path).text(), {
          filename: args.path,
          presets: [solid.resolve("babel-preset-solid"), solid.resolve("@babel/preset-typescript")],
        }).code,
        loader: "js",
      }),
    )
  },
})

const hyperscript = new Bun.Transpiler({
  loader: "tsx",
  trimUnusedImports: true,
  tsconfig: { compilerOptions: { jsx: "react-jsx", jsxImportSource: "solid-js/h" } },
})
Bun.plugin({
  name: "larpcode-settings-network-hyperscript-fallback",
  setup(build) {
    build.onLoad({ filter: /\.[jt]sx$/ }, async (args) => ({
      contents:
        `import { jsx as jsx_w77yafs4, jsxs as jsxs_eh6c78nj, Fragment as Fragment_8vg9x3sq } from "solid-js/h/jsx-runtime"\n` +
        hyperscript.transformSync(await Bun.file(args.path).text()),
      loader: "js",
    }))
  },
})

type FakeServer = { http: { url: string; password?: string } }

let servers: FakeServer[] = []
let egress: PublicEgressState = { mode: "direct", phase: "off" }
let dashboard: Record<string, unknown> = {}
const originalFetch = globalThis.fetch
const copy = LARPCODE_COPY as Record<string, string>

const t = (key: string, params?: Record<string, string>) => {
  const template = copy[key] ?? key
  return params ? template.replace(/\{\{(\w+)\}\}/g, (match, name) => params[name] ?? match) : template
}

mock.module("@/runtime/i18n/language", () => ({
  useLanguage: () => ({ t, locale: () => "en" }),
}))

mock.module("@/runtime/platform/platform", () => ({
  usePlatform: () => ({ platform: "desktop", os: "win32" }),
}))

mock.module("@/runtime/server/registry", () => ({
  ServerConnection: { http: (conn: FakeServer) => conn.http },
  useServers: () => ({
    get list() {
      return servers
    },
  }),
}))

mock.module("@/runtime/server/runtime", () => ({
  useServerCtx: () => () => undefined,
}))

mock.module("@/runtime/server/api", () => ({
  authTokenFromCredentials: () => "token",
}))

mock.module("@opencode/session-ui/copy", () => ({
  writeClipboard: async () => {},
}))

const { SettingsNetwork } = await import("@/settings/general/larpcode-egress")
const { UsageScreen } = await import("@/usage/dashboard")

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })

beforeEach(() => {
  servers = [{ http: { url: "http://127.0.0.1:4096", password: "secret" } }]
  egress = { mode: "direct", phase: "off" }
  dashboard = {
    ok: true,
    allTime: { total: 42 },
    ip: "203.0.113.5",
    ipTokens: { total: 42 },
    ipCount: 1,
    openLimitEvents: 0,
    latestRecoveryMs: null,
    avgRecoveryMs: null,
    perExit: [],
    generatedAt: 1,
    usage: {
      ok: true,
      from: 0,
      to: 1,
      days: 30,
      generatedAt: 1,
      totals: { requests: 3, tokens: 42, input: 30, output: 12, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      daily: [],
      models: [],
    },
  }
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.endsWith("/_larpcode/egress")) return json({ ok: true, state: egress })
    if (url.endsWith("/_larpcode/settings"))
      return json({
        ok: true,
        settings: {
          autoRotate: true,
          autoReset: true,
          autoContinue: true,
          egressIdentity: true,
          fingerprintRotation: true,
          warpProtocol: "masque",
          torBridges: [],
          warpEndpoints: [],
          warpUpstreamProxy: "",
          rotateUrl: "https://router.example/rotate",
          customProxies: ["http://proxy.example:8080"],
          chainProxiesViaWarp: true,
        },
      })
    if (url.endsWith("/_larpcode/egress/readiness")) return json({ ok: true, ready: false, mode: egress.mode, items: [] })
    if (url.endsWith("/_larpcode/egress/history")) return json({ ok: true, rotations: [], burned: [], usage: [] })
    if (url.endsWith("/_larpcode/egress/log")) return json({ ok: true, entries: [] })
    if (url.endsWith("/_larpcode/egress/dashboard")) return json(dashboard)
    return json({ ok: false, error: `unexpected ${url}` })
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
  document.body.innerHTML = ""
})

function mount() {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => createComponent(SettingsNetwork, {}) as never, host)
  return {
    host,
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}

const settle = async () => {
  for (let index = 0; index < 20; index++) await Promise.resolve()
}

describe("Network settings screen", () => {
  test("shows the custom proxy form only while Custom proxy mode is selected", async () => {
    const view = mount()
    try {
      await settle()
      await settle()
      expect(view.host.querySelector('[data-action="settings-network-proxy-list-input"]')).toBeNull()
      expect(view.host.querySelector('[data-action="settings-network-rotate-url-input"]')).toBeNull()

      egress = { mode: "warp", phase: "ready", exitIp: "203.0.113.5" }
      const warp = mount()
      try {
        await settle()
        await settle()
        expect(warp.host.querySelector('[data-action="settings-network-proxy-list-input"]')).toBeNull()
      } finally {
        warp.dispose()
      }
    } finally {
      view.dispose()
    }
  })

  test("shows proxy list and change-IP settings in Custom proxy mode", async () => {
    egress = { mode: "proxy", phase: "ready", exitIp: "203.0.113.5" }
    const view = mount()
    try {
      await settle()
      await settle()
      expect(view.host.querySelector('[data-action="settings-network-proxy-list-input"]')).not.toBeNull()
      expect(view.host.querySelector('[data-action="settings-network-rotate-url-input"]')).not.toBeNull()
      expect(view.host.querySelector('[data-action="settings-network-chain-proxies-via-warp"]')).not.toBeNull()
    } finally {
      view.dispose()
    }
  })

  test("no longer embeds the usage dashboard", async () => {
    const view = mount()
    try {
      await settle()
      await settle()
      const text = view.host.textContent ?? ""
      expect(text).not.toContain("Usage dashboard")
      expect(text).not.toContain("Export JSON")
    } finally {
      view.dispose()
    }
  })
})

describe("Usage dashboard screen", () => {
  function mountUsage() {
    const host = document.createElement("div")
    document.body.append(host)
    const dispose = render(() => createComponent(UsageScreen, {}) as never, host)
    return {
      host,
      dispose: () => {
        dispose()
        host.remove()
      },
    }
  }

  test("renders dashboard labels and totals in its own screen", async () => {
    const view = mountUsage()
    try {
      await settle()
      await settle()
      const text = view.host.textContent ?? ""
      expect(text).toContain("Usage dashboard")
      expect(text).toContain("Requests")
      expect(text).toContain("Tokens")
      expect(text).toContain("42")
      expect(view.host.querySelector('[data-action="usage-dashboard-refresh"]')).not.toBeNull()
      expect(view.host.querySelector('[data-action="usage-dashboard-export"]')).not.toBeNull()
    } finally {
      view.dispose()
    }
  })
})
