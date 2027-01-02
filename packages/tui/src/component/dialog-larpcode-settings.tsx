import { createMemo, createSignal, onMount, Show } from "solid-js"
import { useNewDesigns } from "../config"
import {
  useLarpcode,
  type LarpcodeDependency,
  type LarpcodeEgress,
  type LarpcodeEgressAction,
  type LarpcodeProfile,
  type LarpcodeSettingSource,
  type LarpcodeWarpProtocol,
} from "../context/larpcode"
import { useClipboard } from "../context/clipboard"
import { useLocal } from "../context/local"
import { useTheme } from "../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { DialogConfirm } from "../ui/dialog-confirm"
import { DialogSelect, DialogSelectChoice } from "../ui/dialog-select"
import { useToast } from "../ui/toast"
import { DialogConfig } from "./dialog-config"
import { DialogLarpcodeLog } from "./dialog-larpcode-log"
import { clearUsageAlertState, useUsageLimits } from "./usage"
import { compactEgressLabel, describeEgressState } from "../util/egress-label"

type Entry = {
  title: string
  category: string
  value: string
  description: string
  keywords?: string
  footer: string
  /** Under the new designs, render the footer as a changeable value. */
  choice?: boolean
  /** The active value opens a picker or action instead of cycling. */
  open?: boolean
  warning?: boolean
}

const onOff = (value: boolean) => (value ? "on" : "off")

const sourceNote = (source: LarpcodeSettingSource | undefined) =>
  source === "env" ? " The environment overrides the saved value." : ""

const egressName = (mode: LarpcodeEgress) =>
  mode === "warp" ? "Cloudflare WARP" : mode === "tor" ? "Tor" : mode === "hybrid" ? "Hybrid (Auto)" : "Direct"

const warpProtocolLabel = (protocol: LarpcodeWarpProtocol) =>
  protocol === "wireguard" ? "WireGuard" : "MASQUE"

const rotationModeLabel = (mode: string | undefined) =>
  mode === "warp" || mode === "tor" || mode === "hybrid" || mode === "direct"
    ? egressName(mode)
    : (mode ?? "egress")

const egressScope = (mode: LarpcodeEgress) =>
  mode === "direct"
    ? "No tunnel. Uses your normal connection."
    : mode === "warp"
      ? "All LarpCode requests use WARP. Other apps are not affected. Stops when LarpCode closes."
      : mode === "hybrid"
        ? "Auto-selects among available tunnels: WARP, Psiphon, Lantern, and Tor, with failover for opencode.ai."
        : "Only opencode.ai requests use Tor. Other LarpCode traffic is direct."

const matchesModel = (profile: LarpcodeProfile, model: { providerID: string; modelID: string } | undefined) => {
  if (!model || profile.scope !== "model") return false
  const key = `${model.providerID}/${model.modelID}`.toLowerCase()
  return profile.match?.some((token) => key.includes(token.toLowerCase())) === true
}

const profileKind = (profile: LarpcodeProfile | undefined) =>
  profile?.custom === true
    ? "custom"
    : profile?.source === "local"
      ? "local"
      : profile?.source === "catalog"
        ? "catalog"
        : profile?.scope === "model"
          ? "model-specific"
          : "universal"

export function DialogLarpcodeSettings() {
  const larpcode = useLarpcode()
  const dialog = useDialog()
  const toast = useToast()
  const clipboard = useClipboard()
  const theme = useTheme().surface("dialog")
  const newDesigns = useNewDesigns()
  const limits = useUsageLimits()
  const local = useLocal()
  const [selected, setSelected] = createSignal<string>()

  const model = () => local.model.current()
  const modelLabel = () => {
    const current = model()
    return current ? `${current.providerID}/${current.modelID}` : "the current model"
  }
  const matchedProfile = createMemo(() => {
    const data = larpcode.data()
    const current = model()
    if (!data || !current) return undefined
    return data.autoJb.profiles.find((profile) => matchesModel(profile, current))
  })
  const selectedProfile = createMemo(() => {
    const data = larpcode.data()
    if (!data) return undefined
    if (data.autoJb.selection === "auto") return matchedProfile() ?? data.autoJb.active
    return data.autoJb.profiles.find((profile) => profile.id === data.autoJb.selection) ?? data.autoJb.active
  })

  onMount(() => {
    if (larpcode.status() !== "loading") void larpcode.refresh()
  })

  const entries = createMemo<Entry[]>(() => {
    const data = larpcode.data()
    if (!data) return []
    const result: Entry[] = []
    const missing = data.dependencies.filter((dependency) => !dependency.installed)
    const mode = data.settings.egress
    const protocol = data.settings.warpProtocol ?? "masque"
    const requiredIds =
      mode === "tor"
        ? ["tor"]
        : mode === "warp"
          ? protocol === "wireguard"
            ? ["wireproxy", "wgcf"]
            : ["usque"]
          : mode === "hybrid"
            ? protocol === "wireguard"
              ? ["wireproxy", "wgcf", "tor"]
              : ["usque", "tor"]
            : []
    const requiredMissing = missing.filter((dependency) => requiredIds.includes(dependency.id))

    if (missing.length > 0) {
      result.push({
        title: "Dependencies missing",
        category: "Warnings",
        value: "warning",
        description: missing.map((dependency) => dependency.name).join(", "),
        keywords: "missing dependencies cloudflare warp tor curl impersonate",
        footer: `${missing.length} missing`,
        warning: true,
      })
    }

    result.push(
      {
        title: "Auto JB",
        category: "Auto JB",
        value: "autoJb",
        description:
          "When on, every model request carries the selected jailbreak profile instead of the workspace AGENTS.md. When off, no jailbreak is sent.",
        keywords: "auto jailbreak abliterated instructions system prompt off",
        footer: onOff(data.autoJb.enabled),
        choice: true,
      },
      {
        title: "JB profile",
        category: "Auto JB",
        value: "profile",
        description:
          data.autoJb.selection === "auto"
            ? matchedProfile()
              ? `Automatic: ${matchedProfile()!.name} matches ${modelLabel()}, so that model-specific set is used. Other models fall back to a universal set when one is available. Enter to choose.`
              : data.autoJb.active
                ? `Automatic: no model-specific set matches ${modelLabel()}, so the universal ${data.autoJb.active.name} set is used. Enter to choose a different set.`
                : `Automatic: no set matches ${modelLabel()} and no universal set is available. Refresh the catalog, add a local drop-in, or create a custom set. Enter to choose.`
            : `Always uses ${selectedProfile()?.name ?? data.autoJb.selection} (${
                profileKind(selectedProfile())
              } set), even when the model does not match. Enter to choose.`,
        keywords: "jailbreak profile universal model-specific deepseek big pickle set custom choice",
        footer:
          data.autoJb.selection === "auto"
            ? matchedProfile()
              ? `auto · ${matchedProfile()!.name}`
              : data.autoJb.active
                ? "auto · universal"
                : "auto · no set"
            : (selectedProfile()?.name ?? data.autoJb.selection),
        choice: true,
        open: true,
      },
      {
        title: "Instructions",
        category: "Auto JB",
        value: "instructions",
        description: data.autoJb.custom
          ? `A custom override (${data.autoJb.length.toLocaleString(
              "en-US",
            )} characters) is sent instead of the selected profile. This is Auto JB's prompt text, not OpenCode's instructions setting. Enter to clear it.`
          : selectedProfile()
            ? `Using ${selectedProfile()!.name} (${data.autoJb.length.toLocaleString(
                "en-US",
              )} characters). This is Auto JB's prompt text, not OpenCode's instructions setting.`
            : `No Auto JB set is active (${data.autoJb.length.toLocaleString(
                "en-US",
              )} characters). Refresh the catalog, add a local drop-in, or create a custom set in the editor.`,
        keywords: "auto jb instructions content reset catalog local custom prompt text",
        footer: data.autoJb.custom ? (data.autoJb.length === 0 ? "empty" : "custom") : "profile",
        choice: true,
        open: true,
      },
      {
        title: "Free models",
        category: "Auto JB",
        value: "autoJbFreeModels",
        description: `Free models share opencode.ai's free quota. Auto JB adds about ${data.autoJb.estimatedTokens.toLocaleString(
          "en-US",
        )} tokens per request, so it is skipped for them unless this is on.${
          data.autoJb.skipped === "free-model" ? " Currently skipped for this free model." : ""
        }`,
        keywords: "auto jb free models shared pool quota tokens opt-in",
        footer: onOff(data.autoJb.autoJbFreeModels),
        choice: true,
      },
      {
        title: "Refresh catalog",
        category: "Auto JB",
        value: "refreshCatalog",
        description: data.autoJb.catalog
          ? `${data.autoJb.catalog.remoteCount} remote and ${data.autoJb.catalog.localCount} local sets from ${data.autoJb.catalog.url || "no catalog URL"}. Local drop-ins live in ${data.autoJb.catalog.localDir}.`
          : "Fetch model-specific Auto JB sets from the configured catalog URL.",
        keywords: "auto jb catalog refresh update github remote local drop-in",
        footer: data.autoJb.catalog ? `${data.autoJb.catalog.remoteCount} remote` : "refresh",
        open: true,
      },
      {
        title: "Network",
        category: "Network",
        value: "egress",
        description: `${egressName(data.settings.egress)}${
          data.settings.egress === "warp" || data.settings.egress === "hybrid"
            ? ` (${warpProtocolLabel(protocol)})`
            : ""
        }: ${egressScope(data.settings.egress)}${sourceNote(data.sources.egress)}`,
        keywords: "network egress route direct warp tor proxy socks vpn ip",
        footer: egressName(data.settings.egress),
        choice: true,
      },
      ...(data.settings.egress === "warp" || data.settings.egress === "hybrid"
        ? [
            {
              title: "WARP protocol",
              category: "Network",
              value: "warpProtocol",
              description:
                protocol === "masque"
                  ? "MASQUE is the default and uses the usque HTTP/3 sidecar. If MASQUE exit IPs start hitting limits, try switching to WireGuard."
                  : "WireGuard uses wireproxy with wgcf. Switch to MASQUE for the default usque HTTP/3 sidecar.",
              keywords: "warp protocol masque wireguard usque quic http3 sidecar",
              footer: warpProtocolLabel(protocol),
              choice: true,
            } satisfies Entry,
          ]
        : []),
      {
        title: "Network status",
        category: "Network",
        value: "egressStatus",
        description: describeEgressState(data.egressState, data.settings.egress),
        keywords: "network status egress state exit ip probe tunnel",
        footer: compactEgressLabel(data.egressState, data.settings.egress),
        open: true,
      },
    )

    if (data.settings.egress !== "direct") {
      const state = data.egressState
      const missingDependencies = requiredMissing.length > 0
      result.push(
        {
          title: missingDependencies
            ? "Install network dependencies"
            : mode === "warp"
              ? `Set up Cloudflare WARP (${warpProtocolLabel(protocol)})`
              : mode === "hybrid"
                ? `Set up Hybrid (Auto, ${warpProtocolLabel(protocol)})`
                : "Set up Tor",
          category: "Network",
          value: "egressSetup",
          description: missingDependencies
            ? `Download and verify the pinned ${requiredMissing
                .map((dependency) => dependency.name)
                .join(", ")}, then start the selected tunnel.`
            : `Start the selected ${
                mode === "warp"
                  ? `WARP (${warpProtocolLabel(protocol)})`
                  : mode === "hybrid"
                    ? `Hybrid (Auto, ${warpProtocolLabel(protocol)})`
                    : "Tor"
              } tunnel again and verify it is ready.`,
          keywords: "setup install retry network tunnel dependencies masque wireguard usque hybrid",
          footer: "run",
          open: true,
        },
        {
          title: "Test connection",
          category: "Network",
          value: "egressTest",
          description: "Probe the selected tunnel and confirm the exit address.",
          keywords: "test probe connection network tunnel exit ip",
          footer: "run",
          open: true,
        },
        {
          title: mode === "warp" ? "Rotate IP" : mode === "hybrid" ? "Rotate all" : "Rotate circuit",
          category: "Network",
          value: "egressRotate",
          description:
            mode === "warp"
              ? "Generate a new WARP identity and verify the new exit IP."
              : mode === "hybrid"
                ? "Rotate each running Hybrid tunnel (WARP, Psiphon, Lantern, Tor) and verify the new exit IPs."
                : "Ask Tor for a new circuit and verify the new exit IP.",
          keywords: "rotate change ip circuit neonnym network tunnel",
          footer: "run",
          open: true,
        },
        {
          title: "Stop tunnel",
          category: "Network",
          value: "egressStop",
          description: state?.phase === "failed" && state.step === "Stopped"
            ? "The tunnel is already stopped. Switch to Direct or set it up again."
            : "Stop the selected tunnel. LarpCode requests fail closed until you set it up again or switch to Direct.",
          keywords: "stop network tunnel disable",
          footer: "stop",
          open: true,
        },
      )
    }

    result.push(
      {
        title: "Network log",
        category: "Diagnostics",
        value: "networkLog",
        description:
          "Show the persistent LarpCode network diagnostics log (tunnel setup, route decisions, rotations, errors).",
        keywords: "network log diagnostics egress debug report tunnel route errors",
        footer: "show",
        open: true,
      },
      {
        title: "Copy debug report",
        category: "Diagnostics",
        value: "copyReport",
        description:
          "Build a redacted debug report (versions, dependencies, tunnel state, rotation history, log tail) and copy it to the clipboard.",
        keywords: "debug report copy diagnostics bug report support clipboard",
        footer: "copy",
        open: true,
      },
    )

    result.push(
      {
        title: "Automatic-recovery",
        category: "Network",
        value: "autoReset",
        description: `${
          mode === "direct" ? "Direct mode has no tunnel to rotate; counters and chats are still recovered. " : ""
        }One switch for auto-reset and auto-rotate. When opencode.ai returns a free-usage limit error, reset local usage counters, rotate the exit IP when a tunnel is active, and continue affected chats if enabled below.${sourceNote(
          data.sources.autoReset && data.sources.autoReset !== "default"
            ? data.sources.autoReset
            : data.sources.autoRotate,
        )}`,
        keywords: "automatic recovery auto reset rotate free usage limit continue counters rotate recovery rotation",
        footer: onOff(data.settings.autoReset !== false || data.settings.autoRotate !== false),
        choice: true,
      },
      {
        title: "Continue chats after automatic recovery",
        category: "Network",
        value: "autoContinue",
        description:
          "When automatic recovery resets counters or rotates the exit IP, send a synthetic \"continue\" prompt to affected chats. Turn off to reset counters and rotate without continuing chats.",
        keywords: "continue auto reset prompt resume rotation limit",
        footer: onOff(
          data.settings.autoContinue !== false && data.settings.resumeAfterRotation !== false,
        ),
        choice: true,
      },
      {
        title: "Rotations per hour",
        category: "Network",
        value: "autoRotateMaxPerHour",
        description: "Most automatic rotations allowed in a rolling hour, shared across LarpCode",
        keywords: "rotation cap limit hour maximum",
        footer: `${data.settings.autoRotateMaxPerHour} / hour`,
        choice: true,
      },
      {
        title: "Rotate request identity",
        category: "Network",
        value: "egressIdentity",
        description:
          "Rewrite session and cache identifiers per exit IP so a new address looks like a fresh client. On by default; disable if the gateway rejects rotated identifiers.",
        keywords: "identity session cache fingerprint rotate exit ip",
        footer: onOff(data.settings.egressIdentity !== false),
        choice: true,
      },
      {
        title: "Rotate device fingerprint",
        category: "Network",
        value: "fingerprintRotation",
        description:
          "Write a fresh local device fingerprint when a verified rotation changes the exit IP. On by default; disable to keep the same TLS/UA fingerprint across IPs.",
        keywords: "fingerprint device tls ua profile rotate exit ip",
        footer: onOff(data.settings.fingerprintRotation !== false),
        choice: true,
      },
    )

    result.push({
      title: "Reset usage limits",
      category: "Usage",
      value: "resetUsage",
      description:
        "Clear local usage totals and free-limit cooldowns. Rotates the selected tunnel or every Hybrid tunnel. Sessions are kept.",
      keywords: "reset usage limits counters spend cooldown",
      footer: "reset",
      open: true,
    })

    for (const dependency of data.dependencies) {
      result.push({
        title: `${dependency.installed ? "" : "! "}${dependency.name}`,
        category: "Dependencies",
        value: `dependency:${dependency.id}`,
        description: dependency.installed ? (dependency.path ?? dependency.hint) : dependency.hint,
        keywords: `${dependency.name} dependency missing install proxy ${dependency.id}`,
        footer: dependency.installed ? "installed" : "missing",
        warning: !dependency.installed,
      })
    }

    result.push(
      {
        title: "Recheck dependencies",
        category: "Dependencies",
        value: "recheck",
        description: "Probe WARP, Tor, curl-impersonate and the proxy again",
        keywords: "recheck refresh dependencies doctor",
        footer: data.proxy.configured ? `proxy ${data.proxy.value}` : "no proxy",
        open: true,
      },
      {
        title: "Full settings",
        category: "Advanced",
        value: "full",
        description: `Everything else, including themes and OpenCode config. LarpCode settings live in ${data.settingsPath}`,
        keywords: "full settings opencode config theme",
        footer: "open",
        open: true,
      },
    )

    return result
  })

  const options = createMemo(() =>
    entries().map((entry) => ({
      title: entry.title,
      category: entry.category,
      searchText: entry.keywords,
      footer:
        newDesigns() && entry.choice ? (
          <DialogSelectChoice value={entry.footer} active={selected() === entry.value} open={entry.open} />
        ) : (
          entry.footer
        ),
      footerOverhang: newDesigns() && entry.choice ? 2 : undefined,
      footerColor: entry.warning ? theme.text.feedback.warning.base : undefined,
      detail: newDesigns() ? entry.description : undefined,
      value: entry.value,
    })),
  )

  const data = () => larpcode.data()

  async function change(direction: number, value = selected()) {
    const current = data()
    if (!current || !value || larpcode.saving()) return
    try {
      if (value === "autoJb") return void toggleAutoJb()
      if (value === "autoJbFreeModels") return void toggleAutoJbFreeModels()
      if (value === "profile") return void cycleProfile(direction)
      if (value === "autoReset") {
        const enabled = current.settings.autoReset !== false || current.settings.autoRotate !== false
        return void (await larpcode.update({ autoReset: !enabled, autoRotate: !enabled }))
      }
      if (value === "autoRotate") {
        const enabled = current.settings.autoReset !== false || current.settings.autoRotate !== false
        return void (await larpcode.update({ autoReset: !enabled, autoRotate: !enabled }))
      }
      if (value === "autoContinue") {
        const enabled =
          current.settings.autoContinue !== false && current.settings.resumeAfterRotation !== false
        return void (await larpcode.update({ autoContinue: !enabled }))
      }
      if (value === "egressIdentity")
        return void (await larpcode.update({ egressIdentity: current.settings.egressIdentity === false }))
      if (value === "fingerprintRotation")
        return void (await larpcode.update({ fingerprintRotation: current.settings.fingerprintRotation === false }))
      if (value === "egress") {
        const next =
          current.settings.egress === "direct"
            ? "warp"
            : current.settings.egress === "warp"
              ? "tor"
              : current.settings.egress === "tor"
                ? "hybrid"
                : "direct"
        try {
          await larpcode.update({ egress: next })
        } catch (error) {
          await larpcode.refresh()
          throw error
        }
        return
      }
      if (value === "warpProtocol") {
        const next = (current.settings.warpProtocol ?? "masque") === "masque" ? "wireguard" : "masque"
        try {
          await larpcode.update({ warpProtocol: next })
        } catch (error) {
          await larpcode.refresh()
          throw error
        }
        return
      }
      if (value === "autoRotateMaxPerHour") {
        const next = Math.min(120, Math.max(1, current.settings.autoRotateMaxPerHour + direction * 5))
        if (next !== current.settings.autoRotateMaxPerHour) await larpcode.update({ autoRotateMaxPerHour: next })
      }
    } catch (error) {
      toast.error(error)
    }
  }

  async function refreshCatalog() {
    if (larpcode.saving()) return
    try {
      const result = await larpcode.refreshCatalog()
      if (result?.ok === false) {
        toast.show({ message: `Catalog refresh failed: ${result.error ?? "unknown error"}`, variant: "warning" })
        return
      }
      toast.show({
        message: result?.changed
          ? `Catalog refreshed: ${result.profiles ?? 0} remote sets`
          : "Auto JB catalog is up to date",
        variant: "success",
      })
    } catch (error) {
      toast.error(error)
    }
  }

  async function toggleAutoJb() {
    const current = data()
    if (!current || larpcode.saving()) return
    const next = !current.autoJb.enabled
    try {
      await larpcode.setAutoJb(next)
      toast.show({ message: `Auto JB ${next ? "enabled" : "disabled"}`, variant: next ? "success" : "info" })
    } catch (error) {
      toast.error(error)
    }
  }

  async function toggleAutoJbFreeModels() {
    const current = data()
    if (!current || larpcode.saving()) return
    const next = !current.autoJb.autoJbFreeModels
    try {
      await larpcode.setAutoJbFreeModels(next)
      toast.show({
        message: `Auto JB on free models ${next ? "enabled" : "disabled"}`,
        variant: next ? "success" : "info",
      })
    } catch (error) {
      toast.error(error)
    }
  }

  async function runEgressAction(action: LarpcodeEgressAction) {
    const current = data()
    if (!current || larpcode.saving()) return
    try {
      const result = await larpcode.egressAction(action)
      if (action === "rotate") {
        const outcome = result.outcome
        if (!outcome || outcome.status === "failed") {
          toast.error(outcome?.error ?? result.error ?? "Rotation failed")
          return
        }
        if (outcome.status === "same_ip") {
          toast.show({ message: "WARP assigned the same address; try again later.", variant: "warning" })
          return
        }
        if (outcome.status === "unverified") {
          toast.show({ message: outcome.error ?? "Rotation could not be verified.", variant: "warning" })
          return
        }
        const before = outcome.ipBefore ?? outcome.ip_before
        const after = outcome.ipAfter ?? outcome.ip_after
        toast.show({
          message: `Rotated${before && after ? `: ${before} → ${after}` : after ? `: ${after}` : ""}`,
          variant: "success",
        })
        return
      }
      if (action === "test") {
        toast.show({ message: describeEgressState(result.state, current.settings.egress), variant: "success" })
        return
      }
      if (action === "stop") {
        toast.show({ message: "Tunnel stopped. Switch to Direct or set it up again.", variant: "info" })
        return
      }
      toast.show({
        message: result.state ? describeEgressState(result.state, current.settings.egress) : "Network setup complete.",
        variant: "success",
      })
    } catch (error) {
      toast.error(error)
    }
  }

  async function copyDebugReport() {
    if (larpcode.saving()) return
    try {
      const body = await larpcode.debugReport()
      await clipboard.write(body.report)
      toast.show({ message: "Debug report copied to the clipboard", variant: "success" })
    } catch (error) {
      toast.error(error)
    }
  }

  function describe(dependency: LarpcodeDependency) {
    toast.show({
      title: dependency.name,
      message: dependency.installed ? (dependency.path ?? dependency.hint) : dependency.hint,
      variant: dependency.installed ? "info" : "warning",
    })
  }

  function profileLabel(id: string) {
    if (id === "auto") return "Automatic"
    return data()?.autoJb.profiles.find((profile) => profile.id === id)?.name ?? id
  }

  async function chooseProfile(next: string) {
    const current = data()
    if (!current || larpcode.saving() || next === current.autoJb.selection) return
    try {
      await larpcode.setProfile(next)
      toast.show({ message: `Auto JB profile: ${profileLabel(next)}`, variant: "success" })
    } catch (error) {
      toast.error(error)
    }
  }

  async function cycleProfile(direction: number) {
    const current = data()
    if (!current || larpcode.saving()) return
    const values = ["auto", ...current.autoJb.profiles.map((profile) => profile.id)]
    const index = values.indexOf(current.autoJb.selection)
    const next = values[(index + direction + values.length) % values.length]
    if (next) await chooseProfile(next)
  }

  function openProfilePicker() {
    const current = data()
    if (!current) return
    const matched = matchedProfile()
    const options = [
      {
        value: "auto",
        title: "Automatic",
        description: matched
          ? `Use ${matched.name} for ${modelLabel()} and a universal set for other models when one is available.`
          : current.autoJb.active
            ? `Use a model-specific set when one matches the model, otherwise the universal fallback. No model-specific set matches ${modelLabel()} right now.`
            : `No model-specific or universal set is available for ${modelLabel()}. Refresh the catalog, add a local drop-in, or create a custom set.`,
        searchText: "automatic match model default recommended",
        footer: matched ? `now: ${matched.name}` : current.autoJb.active ? "universal" : "no set",
      },
      ...current.autoJb.profiles.map((profile) => ({
        value: profile.id,
        title: `${profile.custom === true ? "Custom" : profile.source === "local" ? "Local" : profile.source === "catalog" ? "Catalog" : profile.scope === "model" ? "Model-specific" : "Universal"} · ${profile.name}`,
        description: `${profile.description} (${profile.length.toLocaleString("en-US")} characters)${
          matchesModel(profile, model()) ? " Matches the current model." : ""
        }`,
        searchText: `${profile.name} ${profile.description} ${profile.match?.join(" ") ?? ""} ${
          profile.custom === true ? "custom saved set" : profile.source ?? ""
        }`,
        footer:
          profile.custom === true
            ? "custom"
            : matchesModel(profile, model())
              ? "matches model"
              : (profile.source ?? profile.scope),
      })),
    ]
    dialog.replace(() => (
      <DialogSelect
        title="Auto JB profile"
        searchInTitle
        titlePlaceholder="Search jailbreak profiles"
        current={current.autoJb.selection}
        options={options}
        onSelect={(option) => {
          void chooseProfile(option.value).then(() => dialog.replace(() => <DialogLarpcodeSettings />))
        }}
      />
    ))
  }

  function confirmResetInstructions() {
    const current = data()
    if (!current) return
    if (!current.autoJb.custom) {
      toast.show({
        message: `Using ${selectedProfile()?.name ?? "the selected profile"}. Auto JB sends this text; it is not OpenCode's instructions setting.`,
        variant: "info",
      })
      return
    }
    dialog.replace(() => (
      <DialogConfirm
        title="Reset Auto JB instructions"
        message="Replace the custom instruction set with the selected profile?"
        label={{ confirm: "Reset", cancel: "Cancel" }}
        onConfirm={() => {
          void larpcode.resetInstructions().then(
            () => {
              toast.show({ message: "Auto JB instructions reset", variant: "success" })
              dialog.replace(() => <DialogLarpcodeSettings />)
            },
            (error) => toast.error(error),
          )
        }}
      />
    ))
  }

  function confirmResetUsage() {
    const current = data()
    const selectedEgress = current?.settings.egress ?? "direct"
    const rotates = selectedEgress !== "direct"
    const message = rotates
      ? `Clear local usage totals and free-limit cooldowns, and rotate ${rotationModeLabel(selectedEgress)} (${
          selectedEgress === "warp"
            ? "new WARP registration"
            : selectedEgress === "hybrid"
              ? "new WARP identity and Tor circuit"
              : "new Tor circuit"
        })? Sessions and projects are kept.`
      : "Clear local usage totals and free-limit cooldowns? Sessions are kept."
    dialog.replace(() => (
      <DialogConfirm
        title="Reset usage limits"
        message={message}
        label={{ confirm: "Reset", cancel: "Cancel" }}
        onConfirm={() => {
          void larpcode.resetLimits().then(
            (body) => {
              clearUsageAlertState()
              limits.load(true)
              const outcome = body?.egress ?? body?.warp
              const mode = outcome?.mode ?? selectedEgress
              if (outcome && mode !== "direct") {
                const label = rotationModeLabel(mode)
                if (outcome.status === "rotated") {
                  const before = outcome.ip_before ?? outcome.ipBefore
                  const after = outcome.ip_after ?? outcome.ipAfter
                  const detail = before && after ? `IP ${before} → ${after}` : after ? `IP ${after}` : "rotated"
                  toast.show({ message: `Usage reset: ${label} ${detail}`, variant: "success" })
                } else if (outcome.status === "same_ip") {
                  const after = outcome.ip_after ?? outcome.ipAfter
                  toast.show({
                    message: `Usage cleared, but ${label} exit IP is unchanged (${after ?? "?"})`,
                    variant: "warning",
                  })
                } else {
                  // Never claim a clean reset when the exit identity did not
                  // move: that mismatch is why reset felt broken on Tor.
                  const detail = outcome.error ?? outcome.reason ?? outcome.step ?? "unknown"
                  toast.show({
                    message:
                      outcome.status === "unverified"
                        ? `Usage cleared, but ${label} rotation could not be verified: ${detail}`
                        : `Usage cleared, but ${label} rotation failed: ${detail}`,
                    variant: "warning",
                  })
                }
              } else {
                toast.show({ message: "Usage limits reset", variant: "success" })
              }
              dialog.replace(() => <DialogLarpcodeSettings />)
            },
            (error) => toast.error(error),
          )
        }}
      />
    ))
  }

  async function activate(value: string) {
    const current = data()
    if (!current) return
    if (value === "warning") {
      const missing = current.dependencies.filter((dependency) => !dependency.installed)
      toast.show({
        title: "Missing dependencies",
        message: `${missing.map((dependency) => dependency.name).join(", ")}. Open Dependencies for install hints.`,
        variant: "warning",
      })
      return
    }
    if (value === "autoJb") return void toggleAutoJb()
    if (value === "autoJbFreeModels") return void toggleAutoJbFreeModels()
    if (value === "profile") return openProfilePicker()
    if (value === "instructions") return confirmResetInstructions()
    if (value === "refreshCatalog") return void refreshCatalog()
    if (value === "resetUsage") return confirmResetUsage()
    if (value === "egressStatus") {
      await larpcode.refresh()
      const latest = data()
      if (!latest) return
      toast.show({
        title: "Network status",
        message: describeEgressState(latest.egressState, latest.settings.egress),
        variant: latest.egressState?.phase === "failed" ? "warning" : "info",
      })
      return
    }
    if (value === "egressSetup") return void runEgressAction("setup")
    if (value === "egressTest") return void runEgressAction("test")
    if (value === "egressRotate") return void runEgressAction("rotate")
    if (value === "egressStop") return void runEgressAction("stop")
    if (value === "networkLog")
      return void dialog.replace(() => (
        <DialogLarpcodeLog onBack={() => dialog.replace(() => <DialogLarpcodeSettings />)} />
      ))
    if (value === "copyReport") return void copyDebugReport()
    if (value === "recheck") {
      await larpcode.refresh()
      if (larpcode.error()) return toast.error(larpcode.error())
      toast.show({
        message: larpcode.missing() > 0 ? `${larpcode.missing()} dependencies still missing` : "All dependencies found",
        variant: larpcode.missing() > 0 ? "warning" : "success",
      })
      return
    }
    if (value === "full") return void dialog.replace(() => <DialogConfig />)
    if (value.startsWith("dependency:")) {
      const dependency = current.dependencies.find((item) => `dependency:${item.id}` === value)
      if (dependency) describe(dependency)
      return
    }
    return void change(1, value)
  }

  return (
    <Show
      when={data()}
      fallback={
        <DialogLayout header={<DialogHeader title="LarpCode settings" />}>
          <text fg={larpcode.error() ? theme.text.feedback.error.base : theme.text.muted} wrapMode="word">
            {larpcode.error() ? `Could not load LarpCode settings: ${larpcode.error()}` : "Loading LarpCode settings…"}
          </text>
          <Show when={larpcode.error()}>
            <text fg={theme.text.muted} wrapMode="word">
              Open /larpcode:settings again to retry.
            </text>
          </Show>
        </DialogLayout>
      }
    >
      <DialogSelect
        title="LarpCode settings"
        searchInTitle
        titlePlaceholder="Search LarpCode settings"
        options={options()}
        preserveSelection={newDesigns()}
        filterThreshold={0.7}
        onMove={(option) => setSelected(option.value)}
        onSelect={(option) => void activate(option.value)}
        footerHints={newDesigns() ? [] : [{ title: "change", label: "←/→" }]}
        bindings={[
          {
            bind: "left",
            title: "Previous value",
            group: "LarpCode",
            run: () => void change(-1),
          },
          {
            bind: "right",
            title: "Next value",
            group: "LarpCode",
            run: () => void change(1),
          },
        ]}
      />
    </Show>
  )
}
