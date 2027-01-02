export * as LarpcodeEvent from "./larpcode-event.js"

import { Schema } from "effect"
import { Event } from "./event.js"

// LarpCode-specific ephemeral events. The automatic free-provider fallback
// event was removed; egress state changes are published here so clients can
// update the Network indicator and settings without polling.
export const EgressUpdated = Event.ephemeral({
  type: "larpcode.egress.updated",
  schema: {
    state: Schema.Json,
  },
})

// Published after local free-limit markers are cleared (auto-reset recovery or
// an explicit reset), so clients can drop a persisted free-limit banner without
// waiting for its reset time or reloading.
export const LimitsCleared = Event.ephemeral({
  type: "larpcode.limits.cleared",
  schema: {
    source: Schema.String,
  },
})

export const Definitions = Event.inventory(EgressUpdated, LimitsCleared)
