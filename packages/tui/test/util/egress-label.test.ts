import { expect, test } from "bun:test"
import { compactEgressLabel, describeEgressState, parseEgressState } from "../../src/util/egress-label"

test("compact egress labels cover every visible phase", () => {
  expect(compactEgressLabel(undefined)).toBe("net:direct")
  expect(compactEgressLabel({ mode: "direct", phase: "off" })).toBe("net:direct")
  expect(compactEgressLabel({ mode: "warp", phase: "starting" })).toBe("net:warp:starting")
  expect(compactEgressLabel({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })).toBe("net:warp 203.0.113.5")
  expect(compactEgressLabel({ mode: "warp", phase: "active", exitIp: "203.0.113.5" })).toBe("net:warp 203.0.113.5")
  expect(compactEgressLabel({ mode: "warp", phase: "failed" })).toBe("net:warp:failed")
  expect(compactEgressLabel({ mode: "tor", phase: "rotating", exitIp: "185.1.2.3" })).toBe("net:tor:rotating")
  expect(compactEgressLabel({ mode: "tor", phase: "ready", exitIp: "185.1.2.3" })).toBe("net:tor 185.1.2.3")
  expect(compactEgressLabel({ mode: "tor", phase: "stopping" })).toBe("net:tor:stopping")
})

test("egress state parser accepts public state and rejects malformed payloads", () => {
  expect(parseEgressState({ mode: "warp", phase: "ready", exitIp: "203.0.113.5", extra: 1 })).toEqual({
    mode: "warp",
    phase: "ready",
    exitIp: "203.0.113.5",
  })
  expect(parseEgressState({ mode: "socks", phase: "ready" })).toBeUndefined()
  expect(parseEgressState({ mode: "warp", phase: "paused" })).toBeUndefined()
  expect(parseEgressState(null)).toBeUndefined()
  expect(parseEgressState("warp")).toBeUndefined()
  expect(
    parseEgressState({
      mode: "hybrid",
      phase: "ready",
      exitIp: "203.0.113.5",
      warp: { host: "127.0.0.1", httpPort: 48000, ready: true, extra: true },
      tor: { host: "127.0.0.1", socksPort: 42000, httpPort: 42001, ready: true },
    }),
  ).toEqual({
    mode: "hybrid",
    phase: "ready",
    exitIp: "203.0.113.5",
    warp: { host: "127.0.0.1", httpPort: 48000, ready: true },
    tor: { host: "127.0.0.1", socksPort: 42000, httpPort: 42001, ready: true },
  })
  expect(parseEgressState({ mode: "hybrid", phase: "failed", tor: { host: "127.0.0.1" } })).toEqual({
    mode: "hybrid",
    phase: "failed",
  })
})

test("describe egress state mentions mode, phase, ip, and failures", () => {
  expect(describeEgressState(undefined)).toBe("Network route is direct.")
  expect(describeEgressState({ mode: "direct", phase: "off" })).toBe(
    "Direct: no tunnel. Uses your normal connection.",
  )
  expect(describeEgressState({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })).toBe(
    "Cloudflare WARP: ready · exit IP 203.0.113.5",
  )
  expect(describeEgressState({ mode: "tor", phase: "failed", error: "bootstrap timeout" })).toBe(
    "Tor: failed · bootstrap timeout",
  )
  expect(describeEgressState({ mode: "hybrid", phase: "ready", exitIp: "203.0.113.5" })).toBe(
    "Hybrid (WARP + Tor): ready · exit IP 203.0.113.5",
  )
})
