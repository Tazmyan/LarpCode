import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { createRequire } from "node:module"
import { createComponent, render } from "solid-js/web"
import type { PublicEgressState } from "@opencode/util/larpcode-egress-state"
import { LARPCODE_COPY } from "@/larpcode-copy"

// Compile the real rotate control and the shared button with Solid's Babel preset so their JSX reacts inside
// happy-dom (the button spreads reactive attributes through mergeProps).
const require = createRequire(import.meta.url)
const solid = createRequire(require.resolve("vite-plugin-solid"))
const { transformSync } = solid("@babel/core")

Bun.plugin.clearAll()
Bun.plugin({
  name: "larpcode-egress-rotate-solid",
  setup(build) {
    build.onLoad(
      {
        filter:
          /[\\/](?:composer[\\/]egress-rotate\.tsx|ui[\\/]src[\\/]actions[\\/]button[\\/]button\.tsx)$/,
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

// Re-add the repository's hyperscript JSX runtime for any other TSX modules loaded by the control.
const hyperscript = new Bun.Transpiler({
  loader: "tsx",
  trimUnusedImports: true,
  tsconfig: { compilerOptions: { jsx: "react-jsx", jsxImportSource: "solid-js/h" } },
})
Bun.plugin({
  name: "larpcode-egress-rotate-hyperscript-fallback",
  setup(build) {
    build.onLoad({ filter: /\.[jt]sx$/ }, async (args) => ({
      contents:
        `import { jsx as jsx_w77yafs4, jsxs as jsxs_eh6c78nj, Fragment as Fragment_8vg9x3sq } from "solid-js/h/jsx-runtime"\n` +
        hyperscript.transformSync(await Bun.file(args.path).text()),
      loader: "js",
    }))
  },
})

type Server = { http: { url: string; password?: string } }
type EgressListener = { type: string; handler: (event: { data: { state?: unknown } }) => void }
type Request = { url: string; method: string; init?: RequestInit; body?: string }
type ToastOptions = {
  variant?: string
  title?: string
  description?: string
  persistent?: boolean
}
type ToastRecord = { id: number; options: ToastOptions }

let servers: Server[] = []
let listeners: EgressListener[] = []
let requests: Request[] = []
let egress: PublicEgressState | { mode: string; phase: string } = { mode: "direct", phase: "off" }
let rotateResponse: () => Promise<Response> = async () =>
  json({ ok: true, state: warpState, outcome: { status: "rotated" } })
let egressResponse: () => Promise<Response> = async () => json({ ok: true, state: egress })
let toasts: ToastRecord[] = []
let dismissed: number[] = []
let nextToastID = 1

const directState: PublicEgressState = { mode: "direct", phase: "off" }
const warpState: PublicEgressState = { mode: "warp", phase: "ready", exitIp: "203.0.113.5" }
const torState: PublicEgressState = { mode: "tor", phase: "ready", exitIp: "198.51.100.9" }
const originalFetch = globalThis.fetch
const copy = LARPCODE_COPY as Record<string, string>

const json = (body: unknown, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as Response

const t = (key: string, params?: Record<string, string>) => {
  const template = copy[key] ?? key
  return params ? template.replace(/\{\{(\w+)\}\}/g, (match, name) => params[name] ?? match) : template
}

mock.module("@/runtime/i18n/language", () => ({
  useLanguage: () => ({ t }),
}))

mock.module("@/runtime/server/registry", () => ({
  useServers: () => ({
    get list() {
      return servers
    },
  }),
}))

mock.module("@/runtime/server/client", () => ({
  useServerSDK: () => ({
    http: { url: "http://127.0.0.1:4096", password: "secret" },
    event: {
      on: (type: string, handler: EgressListener["handler"]) => {
        const entry = { type, handler }
        listeners.push(entry)
        return () => {
          const index = listeners.indexOf(entry)
          if (index !== -1) listeners.splice(index, 1)
        }
      },
    },
  }),
}))

mock.module("@/shell/notifications/toast", () => ({
  showToast: (options: ToastOptions) => {
    const id = nextToastID++
    toasts.push({ id, options })
    return id
  },
}))

mock.module("@opencode/ui/toast", () => ({
  toaster: {
    dismiss: (id: number) => {
      dismissed.push(id)
    },
  },
}))

const { LarpcodeEgressRotate } = await import("@/composer/egress-rotate")

beforeEach(() => {
  servers = [{ http: { url: "http://127.0.0.1:4096", password: "secret" } }]
  listeners = []
  requests = []
  egress = directState
  rotateResponse = async () => json({ ok: true, state: warpState, outcome: { status: "rotated" } })
  egressResponse = async () => json({ ok: true, state: egress })
  toasts = []
  dismissed = []
  nextToastID = 1
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const request: Request = {
      url: String(input),
      method: init?.method ?? "GET",
      init,
      body: typeof init?.body === "string" ? init.body : undefined,
    }
    requests.push(request)
    if (request.url.endsWith("/_larpcode/egress")) return egressResponse()
    if (request.url.endsWith("/_larpcode/egress/rotate") && request.method === "POST") return rotateResponse()
    return Promise.resolve(json({ ok: false, error: `unexpected ${request.method} ${request.url}` }, 500))
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

function mount() {
  const host = document.createElement("div")
  document.body.append(host)
  const dispose = render(() => createComponent(LarpcodeEgressRotate, {}), host)
  const button = () => host.querySelector<HTMLButtonElement>('[data-action="composer-egress-rotate"]')!
  return {
    host,
    button,
    dispose: () => {
      dispose()
      host.remove()
    },
  }
}

const settle = async () => {
  for (let index = 0; index < 10; index++) await Promise.resolve()
}

const viewOf = (button: HTMLButtonElement) => ({
  label: button.getAttribute("aria-label"),
  text: button.textContent?.trim(),
  title: button.getAttribute("title"),
  disabled: button.disabled,
  busy: button.getAttribute("aria-busy"),
  state: button.dataset.state,
})

const emitEgress = (state: unknown) => {
  for (const listener of [...listeners]) listener.handler({ data: { state } })
}

const rotateRequests = () => requests.filter((request) => request.url.endsWith("/_larpcode/egress/rotate"))

describe("composer egress rotate control", () => {
  test("stays visible and disabled in Direct mode without sending a rotation", async () => {
    const view = mount()

    try {
      await settle()
      expect(requests).toHaveLength(1)
      expect(requests[0]!.url).toBe("http://127.0.0.1:4096/_larpcode/egress")
      expect(viewOf(view.button())).toEqual({
        label: "Rotate now",
        text: "Rotate now",
        title: "Automatic rotation applies when WARP, Tor, or Hybrid is selected. Direct mode has no tunnel to rotate.",
        disabled: true,
        busy: null,
        state: "direct",
      })

      view.button().click()
      await settle()
      expect(rotateRequests()).toEqual([])
      expect(toasts).toEqual([])
      expect(dismissed).toEqual([])
    } finally {
      view.dispose()
    }
  })

  test("enables for WARP and Tor, waits on the server, and reports a verified rotation", async () => {
    const pending = Promise.withResolvers<Response>()
    rotateResponse = () => pending.promise
    const view = mount()

    try {
      await settle()
      emitEgress(warpState)
      await settle()
      expect(viewOf(view.button())).toEqual({
        label: "Rotate now",
        text: "Rotate now",
        title: "Rotate now",
        disabled: false,
        busy: null,
        state: "warp",
      })

      view.button().click()
      await settle()
      expect(viewOf(view.button())).toEqual({
        label: "Rotating.",
        text: "Rotating.",
        title: "Rotating.",
        disabled: true,
        busy: "true",
        state: "rotating",
      })
      expect(rotateRequests()).toHaveLength(1)
      expect(rotateRequests()[0]!.init?.method).toBe("POST")
      expect(rotateRequests()[0]!.init?.headers).toEqual({ authorization: `Basic ${btoa("opencode:secret")}` })
      expect(toasts).toEqual([
        {
          id: 1,
          options: { variant: "loading", title: "Rotating exit IP.", persistent: true },
        },
      ])
      expect(dismissed).toEqual([])

      view.button().click()
      await settle()
      expect(rotateRequests()).toHaveLength(1)

      pending.resolve(json({ ok: true, state: warpState, outcome: { status: "rotated" } }))
      await settle()
      expect(viewOf(view.button())).toMatchObject({ label: "Rotate now", disabled: false, busy: null, state: "warp" })
      expect(dismissed).toEqual([1])
      expect(toasts[1]!.options).toEqual({ variant: "success", title: "New exit verified." })

      emitEgress(torState)
      await settle()
      expect(viewOf(view.button())).toMatchObject({ disabled: false, state: "tor" })
      rotateResponse = async () => json({ ok: true, state: torState, outcome: { status: "rotated" } })
      view.button().click()
      await settle()
      expect(rotateRequests()).toHaveLength(2)
      expect(rotateRequests()[1]!.url).toBe("http://127.0.0.1:4096/_larpcode/egress/rotate")
    } finally {
      view.dispose()
    }
  })

  test.each([
    ["same_ip", "WARP assigned the same address; try again later."],
    ["unverified", "Rotation finished but the new exit could not be verified."],
  ] as const)("reports the %s outcome as a notice", async (outcome, title) => {
    egress = warpState
    rotateResponse = async () => json({ ok: true, state: warpState, outcome: { status: outcome } })
    const view = mount()

    try {
      await settle()
      view.button().click()
      await settle()
      expect(dismissed).toEqual([1])
      expect(toasts.at(-1)!.options).toEqual({ title })
      expect(viewOf(view.button())).toMatchObject({ label: "Rotate now", disabled: false, busy: null })
    } finally {
      view.dispose()
    }
  })

  test("reports a server rotation failure with its explanation", async () => {
    egress = warpState
    rotateResponse = async () =>
      json({
        ok: false,
        state: warpState,
        outcome: { status: "failed", error: "usque register is cooling down." },
        error: "usque register is cooling down.",
      })
    const view = mount()

    try {
      await settle()
      view.button().click()
      await settle()
      expect(dismissed).toEqual([1])
      expect(toasts.at(-1)!.options).toEqual({
        variant: "error",
        title: "Couldn't rotate exit IP",
        description: "usque register is cooling down.",
      })
      expect(viewOf(view.button())).toMatchObject({ label: "Rotate now", disabled: false, busy: null })
    } finally {
      view.dispose()
    }
  })

  test("reports transport and malformed-response failures and disables unavailable mode", async () => {
    egress = warpState
    rotateResponse = async () => Promise.reject(new Error("offline"))
    const view = mount()

    try {
      await settle()
      view.button().click()
      await settle()
      expect(toasts.at(-1)!.options).toEqual({
        variant: "error",
        title: "Couldn't rotate exit IP",
        description: "offline",
      })
      expect(viewOf(view.button())).toMatchObject({ disabled: false, busy: null })

      rotateResponse = async () => json({ ok: true, outcome: {} })
      view.button().click()
      await settle()
      expect(toasts.at(-1)!.options).toEqual({
        variant: "error",
        title: "Couldn't rotate exit IP",
        description: "Unknown error.",
      })

      emitEgress({ mode: "vpn", phase: "ready" })
      await settle()
      expect(viewOf(view.button())).toMatchObject({ disabled: false, busy: null, state: "warp" })
    } finally {
      view.dispose()
    }
  })

  test("stays visible and disabled while the mode is unavailable or invalid", async () => {
    egressResponse = async () => json({ ok: true, state: { mode: "vpn", phase: "ready" } })
    const view = mount()

    try {
      await settle()
      expect(viewOf(view.button())).toEqual({
        label: "Rotate now",
        text: "Rotate now",
        title: "Checking network…",
        disabled: true,
        busy: null,
        state: "unknown",
      })

      view.button().click()
      await settle()
      expect(rotateRequests()).toEqual([])
      expect(toasts).toEqual([])
    } finally {
      view.dispose()
    }
  })

  test("dismisses the pending toast when the composer unmounts mid-rotation", async () => {
    egress = warpState
    const pending = Promise.withResolvers<Response>()
    rotateResponse = () => pending.promise
    const view = mount()

    try {
      await settle()
      view.button().click()
      await settle()
      expect(toasts).toHaveLength(1)
      expect(dismissed).toEqual([])
    } finally {
      view.dispose()
    }

    expect(dismissed).toEqual([1])
    pending.resolve(json({ ok: true, state: warpState, outcome: { status: "rotated" } }))
    await settle()
    expect(toasts).toHaveLength(1)
  })
})
