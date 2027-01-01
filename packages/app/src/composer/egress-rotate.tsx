import { createMemo, onCleanup, Show } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { Button } from "@opencode/ui/button"
import { Icon } from "@opencode/ui/icon"
import { Loader } from "@opencode/ui/loader"
import { toaster } from "@opencode/ui/toast"
import { authTokenFromCredentials } from "@/runtime/server/api"
import { useServers } from "@/runtime/server/registry"
import { useLanguage } from "@/runtime/i18n/language"
import { useLarpcodeEgressMode } from "@/larpcode-egress"
import { showToast } from "@/shell/notifications/toast"
import {
  initialRotateState,
  isRotating,
  transitionRotate,
  type RotateEvent,
  type RotateOutcome,
  type RotateState,
} from "./egress-rotate-machine"

type RotateOutcomeBody = {
  readonly status?: unknown
  readonly error?: unknown
}

type RotateBody = {
  readonly ok?: boolean
  readonly error?: string
  readonly outcome?: RotateOutcomeBody
}

function isRotateOutcome(value: unknown): value is RotateOutcome {
  return value === "rotated" || value === "same_ip" || value === "unverified"
}

function readRotateBody(value: unknown): RotateBody | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const body = value as Record<string, unknown>
  const outcome =
    body.outcome && typeof body.outcome === "object" && !Array.isArray(body.outcome)
      ? {
          status: (body.outcome as Record<string, unknown>).status,
          error: (body.outcome as Record<string, unknown>).error,
        }
      : undefined
  return {
    ok: typeof body.ok === "boolean" ? body.ok : undefined,
    error: typeof body.error === "string" ? body.error : undefined,
    outcome,
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Manual rotation next to the Auto JB control. Direct mode has no tunnel, so the control stays visible disabled. */
export function LarpcodeEgressRotate() {
  const language = useLanguage()
  const servers = useServers()
  const egressMode = useLarpcodeEgressMode()
  const [page, setPage] = createStore<{ rotate: RotateState }>({ rotate: initialRotateState() })
  let pendingToast: number | undefined
  let controller: AbortController | undefined

  const connection = createMemo(() => {
    for (const conn of servers.list) {
      if ("http" in conn && conn.http?.url) return conn
    }
    return undefined
  })

  const headers = (conn: NonNullable<ReturnType<typeof connection>>) => {
    if (!conn.http?.password) return undefined
    return { authorization: `Basic ${authTokenFromCredentials({ password: conn.http.password })}` }
  }

  const busy = () => isRotating(page.rotate)
  const tunnelMode = () => egressMode() === "warp" || egressMode() === "tor" || egressMode() === "hybrid"
  const direct = () => egressMode() === "direct"
  const disabled = () => !tunnelMode() || busy()
  const label = () =>
    busy() ? language.t("user.egressRotate.busy") : language.t("settings.network.action.rotate")
  const hint = () => {
    if (direct()) return language.t("settings.network.rotation.direct")
    if (!connection()) return language.t("settings.network.error.noServer")
    if (!tunnelMode()) return language.t("shell.egress.loading")
    if (busy()) return language.t("user.egressRotate.busy")
    return language.t("settings.network.action.rotate")
  }

  const rotate = async (attempt: number) => {
    const conn = connection()
    const abort = new AbortController()
    controller = abort
    try {
      if (!conn?.http?.url) throw new Error(language.t("settings.network.error.noServer"))
      const response = await fetch(new URL("/_larpcode/egress/rotate", conn.http.url), {
        method: "POST",
        headers: headers(conn),
        signal: abort.signal,
      })
      const body = readRotateBody(await response.json().catch(() => undefined))
      if (abort.signal.aborted) return
      if (!body || !body.ok || !isRotateOutcome(body.outcome?.status)) {
        const error =
          (typeof body?.outcome?.error === "string" && body.outcome.error) ||
          body?.error ||
          (response.ok ? language.t("settings.network.error.unknown") : `HTTP ${response.status}`)
        dispatch({ type: "rotate.failed", attempt, error })
        return
      }
      dispatch({ type: "rotate.succeeded", attempt, outcome: body.outcome.status })
    } catch (error) {
      if (abort.signal.aborted) return
      dispatch({
        type: "rotate.failed",
        attempt,
        error: messageOf(error) || language.t("settings.network.error.unknown"),
      })
    } finally {
      if (controller === abort) controller = undefined
    }
  }

  const runEffect = (effect: ReturnType<typeof transitionRotate>["effects"][number]) => {
    switch (effect.type) {
      case "rotate.run":
        return void rotate(effect.attempt)
      case "toast.pending.show":
        return void (pendingToast = showToast({
          variant: "loading",
          title: language.t("user.egressRotate.pending"),
          persistent: true,
        }))
      case "toast.pending.dismiss":
        if (pendingToast !== undefined) toaster.dismiss(pendingToast)
        pendingToast = undefined
        return
      case "toast.rotated":
        return void showToast({ variant: "success", title: language.t("settings.network.notice.rotated") })
      case "toast.same_ip":
        return void showToast({ title: language.t("settings.network.notice.sameIp") })
      case "toast.unverified":
        return void showToast({ title: language.t("settings.network.notice.unverified") })
      case "toast.failed":
        return void showToast({
          variant: "error",
          title: language.t("user.egressRotate.failed"),
          description: effect.error,
        })
    }
  }

  const dispatch = (event: RotateEvent) => {
    const next = transitionRotate(page.rotate, event)
    if (next.state === page.rotate && next.effects.length === 0) return
    setPage(
      produce((value) => {
        value.rotate = next.state
      }),
    )
    next.effects.forEach(runEffect)
  }

  const request = () => {
    if (direct() || !tunnelMode() || busy()) return
    dispatch({ type: "rotate.requested" })
  }

  onCleanup(() => {
    controller?.abort()
    controller = undefined
    dispatch({ type: "disposed" })
  })

  return (
    <Button
      data-slot="larpcode-egress-rotate"
      data-action="composer-egress-rotate"
      data-state={busy() ? "rotating" : (egressMode() ?? "unknown")}
      type="button"
      variant="ghost-muted"
      size="normal"
      class="gap-1.5"
      style={{ height: "28px" }}
      aria-label={label()}
      aria-busy={busy() ? "true" : undefined}
      title={hint()}
      disabled={disabled()}
      onClick={request}
    >
      <Show when={busy()} fallback={<Icon name="refresh" size="small" />}>
        <Loader width={14} height={14} />
      </Show>
      <span class="max-w-[120px] truncate whitespace-nowrap">{label()}</span>
    </Button>
  )
}
