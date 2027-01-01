import { inspect, requiredDependencies } from "@opencode/util/larpcode-dependencies"
import * as LarpcodeSettings from "@opencode/util/larpcode-settings"
import { Effect, Option } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { errorMessage } from "../../../util/error"
import { attempt, discover, fetchJson, isEgressState, renderState, write, writeDependencyNotice } from "./shared"

const handler = Effect.fn("cli.egress.mode")(function* (
  input: Runtime.Input<typeof Commands.commands.egress.commands.mode>,
) {
  const mode = input.mode
  const protocolFlag = Option.getOrUndefined(input.protocol)
  if (protocolFlag !== undefined && mode !== "warp" && mode !== "hybrid") {
    return yield* Effect.fail(new Error("--protocol applies only to warp or hybrid mode."))
  }
  const protocol = protocolFlag ?? LarpcodeSettings.resolved().warpProtocol
  const patch: LarpcodeSettings.Patch = {
    egress: mode,
    ...(protocolFlag !== undefined ? { warpProtocol: protocolFlag } : {}),
  }
  const target = yield* discover()

  if (!target) {
    LarpcodeSettings.set(patch)
    const lines = [`net:${mode}:local`, `  mode           ${mode} (file)`, "  server         not running"]
    if (mode === "warp" || mode === "hybrid") lines.push(`  protocol       ${protocol}`)
    if (mode !== "direct") {
      const required = requiredDependencies(mode, protocol)
      const dependencies = inspect().dependencies.filter((dependency) => required.includes(dependency.id))
      const missing = dependencies.filter((dependency) => !dependency.installed)
      if (missing.length > 0) {
        lines.push(`  missing        ${missing.map((dependency) => dependency.name).join(", ")}`)
        lines.push(`  install        larpcode egress setup`)
        lines.push(`  or switch      larpcode egress mode direct`)
      }
    }
    lines.push("", "Saved. Start LarpCode or run `larpcode serve` to apply the selected mode.")
    write(lines.join(EOL))
    return
  }

  const { status, body } = yield* attempt(() =>
    fetchJson(target, "/_larpcode/settings", { method: "POST", body: patch, timeoutMs: 300_000 }),
  )
  if (status === 400) return yield* Effect.fail(new Error(String(body.error ?? "The server rejected the egress mode.")))
  const state = isEgressState(body.egressState) ? body.egressState : undefined
  if (!state) {
    return yield* Effect.fail(new Error(String(body.error ?? `The server returned no egress state (HTTP ${status}).`)))
  }
  write(renderState(state, target.url))
  if (body.ok !== true || state.phase === "failed") {
    writeDependencyNotice({
      mode,
      protocol,
      step: state.step,
      error: typeof body.error === "string" ? body.error : state.error,
    })
  }
  if (body.ok !== true) {
    if (typeof body.error === "string") process.stderr.write(body.error + EOL)
    process.exitCode = 1
  }
})

export default Runtime.handler(Commands.commands.egress.commands.mode, (input) =>
  handler(input).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
