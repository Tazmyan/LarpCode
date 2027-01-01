import { contextBridge, ipcRenderer, webUtils } from "electron"
import {
  EGRESS_PROXY_CHANNEL,
  EGRESS_PROXY_RETRY_CHANNEL,
  EGRESS_PROXY_STATUS_CHANNEL,
  type EgressProxyPublic,
} from "../shared/egress-proxy"
import type { UpdateCheckPublic, UpdateInfoPublic } from "./types"
import {
  DragCancelEvent,
  IpcTransportPort,
  WindowSnapshotChannel,
  storageSnapshotNames,
  type WindowSnapshot,
} from "../shared/ipc-transport"
import { windowBootstrapFromArguments } from "../shared/window-bootstrap"

ipcRenderer.on(IpcTransportPort, (event) => {
  const port = event.ports[0]

  if (port) window.postMessage(IpcTransportPort, "*", [port])
})

ipcRenderer.on(DragCancelEvent, () => window.dispatchEvent(new Event(DragCancelEvent)))

const bootstrap = windowBootstrapFromArguments(process.argv)

// Asked before the page runs, so the stores the shell reads are hydrated on the first render.
const snapshot: Promise<WindowSnapshot> = ipcRenderer
  .invoke(WindowSnapshotChannel, storageSnapshotNames(bootstrap.id))
  .catch(() => ({ storage: {} }))

// LarpCode narrow IPC surface for updates, theme persistence, and the desktop
// WARP proxy status. Each method is an explicit named function; no generic
// `invoke(channel, ...)` pass-through. The renderer must not be able to call
// arbitrary ipcMain channels from a hostile page.
//
// updateStatus / installUpdate talk to registerUpdater in
// service/updater.ts. onUpdateReady lets the titlebar/About update action
// subscribe to the push event the main process fires when a download finishes
// + verifies, so the update appears without polling.
const updateReadyListeners = new Set<(info: UpdateInfoPublic) => void>()
ipcRenderer.on("larpcode:update-ready", (_e, info: { version: string; notes?: string }) => {
  const scrubbed: UpdateInfoPublic = { version: info.version }
  updateReadyListeners.forEach((fn) => {
    try {
      fn(scrubbed)
    } catch {
      /* listener should not break the renderer */
    }
  })
})

const egressProxyListeners = new Set<(state: EgressProxyPublic) => void>()
ipcRenderer.on(EGRESS_PROXY_CHANNEL, (_e, state: EgressProxyPublic) => {
  egressProxyListeners.forEach((fn) => {
    try {
      fn(state)
    } catch {
      /* listener should not break the renderer */
    }
  })
})

contextBridge.exposeInMainWorld("electron", {
  windowID: bootstrap.id,
  bootstrap,
  storageSnapshot: snapshot.then((snapshot) => snapshot.storage),
  plugins: snapshot.then((snapshot) => snapshot.plugins),
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
  larpcode: {
    // Theme persistence lives in the main process so it survives every
    // Electron relaunch (localStorage is per-session partition). Reads +
    // writes a tiny JSON at <data-dir>/opencode/theme.json via IPC.
    themeGet: () => ipcRenderer.invoke("larpcode:theme-get") as Promise<string | null>,
    themeSet: (id: string) => ipcRenderer.invoke("larpcode:theme-set", id) as Promise<{ ok: boolean }>,
    updateStatus: async (): Promise<{ ready: boolean; version?: string }> => {
      const r = await (ipcRenderer.invoke("larpcode:update-status") as Promise<{ ready: boolean; version?: string }>)
      return r?.ready ? { ready: true, version: r.version } : { ready: false }
    },
    checkUpdate: () => ipcRenderer.invoke("larpcode:update-check") as Promise<UpdateCheckPublic>,
    installUpdate: () => ipcRenderer.invoke("larpcode:update-install") as Promise<{ ok: boolean; message?: string }>,
    // Native confirm dialog — the renderer's window.confirm() is suppressed
    // in sandboxed Chromium contexts under some Electron builds (the dialog
    // never appears and the call returns false), which read to users as
    // "clicking install does nothing". Routing through main's dialog module
    // guarantees a visible prompt every time.
    //
    // Deliberately no `notes` in the argument: main's dialog shows only the
    // version + a generic "will close and reopen" line.
    confirmUpdate: (info: { version: string }) =>
      ipcRenderer.invoke("larpcode:update-confirm", { version: info.version }) as Promise<{ ok: boolean }>,
    onUpdateReady: (fn: (info: UpdateInfoPublic) => void) => {
      updateReadyListeners.add(fn)
      return () => updateReadyListeners.delete(fn)
    },
    // Read at call time from the root VERSION (or OPENCODE_VERSION in the
    // pipeline). Shown in the sidebar footer and Settings > About.
    appVersion: () => ipcRenderer.invoke("larpcode:app-version") as Promise<string>,
    // The renderer never receives the destination URL. It asks main to open
    // the site; main owns the constant and validates nothing from the caller.
    openWebsite: () => ipcRenderer.invoke("larpcode:open-website") as Promise<{ ok: boolean }>,
    egressProxyStatus: () => ipcRenderer.invoke(EGRESS_PROXY_STATUS_CHANNEL) as Promise<EgressProxyPublic>,
    onEgressProxy: (fn: (state: EgressProxyPublic) => void) => {
      egressProxyListeners.add(fn)
      return () => egressProxyListeners.delete(fn)
    },
    egressProxyRetry: () => ipcRenderer.invoke(EGRESS_PROXY_RETRY_CHANNEL) as Promise<void>,
  },
})
