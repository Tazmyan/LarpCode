// Per-session identity streak tracking for same-IP free-pool lock recovery.
//
// Adapted from opencode-infinite's egress-identity heuristic: a session that
// hits another metered limit after only one clean 2xx following an identity
// refresh is in a "one-shot lock" pattern (each fresh identity serves exactly
// one request before the gateway refuses again). While that pattern holds,
// each clean 2xx proactively advances the persisted identity generation so the
// next request brings a new session/cache epoch instead of waiting for another
// guaranteed 429. Every PROACTIVE_ROTATE_CHECK_EVERY proactive bumps we skip
// one advance to probe whether the gateway lifted the lock; OK_TO_RECOVER_THRESHOLD
// consecutive clean, unrotated responses clear one-shot mode.
//
// LarpCode already advances the identity generation on every confirmed
// free-limit response (refreshIdentityForLimit), so this module tracks that
// bump via recordIdentityLimit rather than delaying the first bump.

export const PROACTIVE_ROTATE_CHECK_EVERY = 12
export const OK_TO_RECOVER_THRESHOLD = 3
const MAX_TRACKED = 5_000

export type SessionIdentityState = {
  limitEpoch: string
  okSinceBump: number
  proactiveBumps: number
  sawBump: boolean
  oneShotLock: boolean
}

function getOrCreate(
  states: Map<string, SessionIdentityState>,
  sessionKey: string,
  ipEpoch: string,
): SessionIdentityState {
  const existing = states.get(sessionKey)
  if (existing) {
    if (existing.limitEpoch !== ipEpoch) {
      // A new exit-IP epoch issues fresh ids; reset per-epoch counters but keep
      // the lock signature across IP rotations.
      existing.limitEpoch = ipEpoch
      existing.okSinceBump = 0
      existing.proactiveBumps = 0
    }
    return existing
  }
  const created: SessionIdentityState = {
    limitEpoch: ipEpoch,
    okSinceBump: 0,
    proactiveBumps: 0,
    sawBump: false,
    oneShotLock: false,
  }
  if (states.size >= MAX_TRACKED) {
    const oldest = states.keys().next().value
    if (oldest !== undefined) states.delete(oldest)
  }
  states.set(sessionKey, created)
  return created
}

/**
 * Record a confirmed free-limit response after the identity generation was
 * refreshed for it. Marks one-shot lock when the limit follows exactly one
 * clean response since the previous refresh.
 */
export function recordIdentityLimit(
  states: Map<string, SessionIdentityState>,
  sessionKey: string,
  ipEpoch = "",
): SessionIdentityState {
  const state = getOrCreate(states, sessionKey, ipEpoch)
  if (state.sawBump && state.okSinceBump === 1) state.oneShotLock = true
  state.okSinceBump = 0
  state.proactiveBumps = 0
  state.sawBump = true
  return state
}

/**
 * Record a clean 2xx response. Returns true when the identity generation
 * should proactively advance before the next request.
 */
export function recordIdentityOk(
  states: Map<string, SessionIdentityState>,
  sessionKey: string,
  ipEpoch = "",
): boolean {
  const state = states.get(sessionKey)
  if (!state) return false
  if (state.limitEpoch !== ipEpoch) {
    state.limitEpoch = ipEpoch
    state.okSinceBump = 0
    state.proactiveBumps = 0
  }
  if (state.oneShotLock && state.proactiveBumps < PROACTIVE_ROTATE_CHECK_EVERY) {
    state.proactiveBumps += 1
    state.okSinceBump = 0
    return true
  }
  state.okSinceBump += 1
  if (state.oneShotLock && state.okSinceBump >= OK_TO_RECOVER_THRESHOLD) {
    state.oneShotLock = false
    state.proactiveBumps = 0
  }
  return false
}
