import { describe, expect, test } from "bun:test"
import {
  OK_TO_RECOVER_THRESHOLD,
  PROACTIVE_ROTATE_CHECK_EVERY,
  recordIdentityLimit,
  recordIdentityOk,
  type SessionIdentityState,
} from "@opencode/core/larpcode-identity-streak"

function enteredOneShotLock() {
  const states = new Map<string, SessionIdentityState>()
  recordIdentityLimit(states, "ses_a", "ip")
  expect(recordIdentityOk(states, "ses_a", "ip")).toBe(false)
  recordIdentityLimit(states, "ses_a", "ip")
  return states
}

describe("identity one-shot lock recovery", () => {
  test("stays quiet for a session that has not locked", () => {
    const states = new Map<string, SessionIdentityState>()
    recordIdentityLimit(states, "ses_a", "ip")
    for (let index = 0; index < 5; index++) {
      expect(recordIdentityOk(states, "ses_a", "ip")).toBe(false)
    }
    expect(recordIdentityLimit(states, "ses_a", "ip")).toMatchObject({ oneShotLock: false })
  })

  test("locks when a limit follows exactly one clean turn after a refresh", () => {
    const states = enteredOneShotLock()
    expect(states.get("ses_a")).toMatchObject({ oneShotLock: true, sawBump: true, okSinceBump: 0 })
  })

  test("does not lock when at least two clean turns precede the next limit", () => {
    const states = new Map<string, SessionIdentityState>()
    recordIdentityLimit(states, "ses_a", "ip")
    recordIdentityOk(states, "ses_a", "ip")
    recordIdentityOk(states, "ses_a", "ip")
    const result = recordIdentityLimit(states, "ses_a", "ip")
    expect(result.oneShotLock).toBe(false)
  })

  test("proactively bumps for twelve clean turns then probes and recovers", () => {
    const states = enteredOneShotLock()
    for (let index = 0; index < PROACTIVE_ROTATE_CHECK_EVERY; index++) {
      expect(recordIdentityOk(states, "ses_a", "ip")).toBe(true)
    }
    expect(states.get("ses_a")?.proactiveBumps).toBe(PROACTIVE_ROTATE_CHECK_EVERY)
    // Probe turns are unrotated; the lock clears after the recovery threshold.
    for (let index = 0; index < OK_TO_RECOVER_THRESHOLD; index++) {
      expect(recordIdentityOk(states, "ses_a", "ip")).toBe(false)
    }
    expect(states.get("ses_a")?.oneShotLock).toBe(false)
  })

  test("a new IP epoch resets counters but retains the lock signature until recovery", () => {
    const states = enteredOneShotLock()
    expect(recordIdentityOk(states, "ses_a", "ip2")).toBe(true)
    expect(states.get("ses_a")).toMatchObject({ limitEpoch: "ip2", oneShotLock: true, proactiveBumps: 1 })
  })
})
