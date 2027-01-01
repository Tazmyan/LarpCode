import type { EgressProxyPublic } from "../shared/egress-proxy"
import type { StorageSnapshot, WindowSnapshot } from "../shared/ipc-transport"
import type { WindowBootstrap } from "../shared/window-bootstrap"

export type UpdateInfoPublic = { version: string }

export type UpdateCheckPublic = {
  ok: boolean
  available: boolean
  currentVersion: string
  version?: string
  latestVersion?: string
  error?: string
}

export type LarpcodeBridge = {
  themeGet(): Promise<string | null>
  themeSet(id: string): Promise<{ ok: boolean }>
  updateStatus(): Promise<{ ready: boolean; version?: string }>
  checkUpdate(): Promise<UpdateCheckPublic>
  installUpdate(): Promise<{ ok: boolean; message?: string }>
  confirmUpdate(info: { version: string }): Promise<{ ok: boolean }>
  onUpdateReady(fn: (info: UpdateInfoPublic) => void): () => void
  appVersion(): Promise<string>
  openWebsite(): Promise<{ ok: boolean }>
  /** Desktop main's app-session WARP proxy lifecycle, with credentials stripped. */
  egressProxyStatus(): Promise<EgressProxyPublic>
  onEgressProxy(fn: (state: EgressProxyPublic) => void): () => void
  egressProxyRetry(): Promise<void>
}

export type ElectronNative = {
  windowID: string
  bootstrap: WindowBootstrap
  storageSnapshot: Promise<StorageSnapshot>
  plugins: Promise<WindowSnapshot["plugins"]>
  getPathForFile(file: File): string
  larpcode: LarpcodeBridge
}
