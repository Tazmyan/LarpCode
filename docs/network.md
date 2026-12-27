# Network routes (app-scoped WARP and Tor)

LarpCode can route its own HTTP(S) traffic through a tunnel that belongs to
LarpCode. Nothing here changes system network settings, installs a TUN device,
requires admin rights, or captures other applications. Your browser, games,
shell, and other tools keep using your normal connection.

The route is chosen in **Settings → Network** or with
`larpcode egress mode direct|warp|tor`. **Direct** is the default and means
“use your normal connection”.

## Ownership

- **The server owns the tunnel.** The LarpCode server/sidecar's
  `EgressService` is the only component that starts, stops, tests, and rotates
  `usque`/`wireproxy` (WARP) or `tor` (Tor). It runs them under a hidden supervisor
  process (`larpcode --egress-supervisor=<base64url JSON>`) that watches the
  parent and kills the child when the server disappears. No detached tunnel
  daemons are left behind. Tunnel sidecars (`usque`, `wgcf`, `wireproxy`, `tor`)
  and the supervisor run with every `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`,
  and `NO_PROXY` spelling removed, so ambient proxy variables cannot reroute
  Cloudflare registration or the tunnel itself.
- **Desktop main is a client.** It polls `GET /_larpcode/egress` every second
  (2 second timeout) and, only while WARP is ready, reads the authenticated
  loopback descriptor from `GET /_larpcode/egress/client`. It then points the
  Electron app session at `http://127.0.0.1:<httpPort>` with the server's
  random per-start credentials via `session.defaultSession.setProxy`, bypassing
  `localhost;127.0.0.1;[::1]`. It answers Electron's `app` `login` event with
  those credentials only for the currently applied listener. When WARP is not
  ready or the sidecar is unavailable, the session is pointed at a loopback
  reject listener instead — requests fail closed and never silently fall back
  to a direct connection. On stop, mode switch, or quit, desktop main restores
  the prior session proxy configuration it captured at startup (`resolveProxy`;
  `DIRECT` becomes `{ mode: "direct" }`, anything else `{ mode: "system" }`).
  The updater and renderer use `session.defaultSession.fetch`, so they follow
  the session proxy too. Desktop main never starts a tunnel, and it does not
  install the session proxy for Tor (Tor is enforced by the sidecar's router
  for `opencode.ai` requests).
- **CLI and TUI are clients.** `larpcode egress ...` discovers a reachable
  server and calls its `/_larpcode/egress*` endpoints. Without a running
  server, `status` reports the saved mode and local dependencies, `mode` saves
  the choice to `larpcode-settings.json`, and `setup` installs missing
  dependencies. They never start a tunnel themselves.
- **Shared router.** Every LarpCode request — the model/provider path, the
  server's fetch wrapper, curl-impersonate, and clients applying the server
  descriptor — makes its route decision in
  `packages/util/src/larpcode-egress-router.ts`. Hostnames are matched before
  DNS so the proxy resolves them remotely. An opaque custom `settings.fetch`
  is rejected while WARP or Tor is selected, and a TLS-pinned/certified request
  that cannot be combined with the proxy fails closed. There is no double
  routing.

## Routing table

`decideRoute(mode, target, snapshot, { noProxy })` returns a route and a
reason. Loopback, private/LAN, and `NO_PROXY` checks run first for both tunnel
modes:

| Destination | Direct | WARP | Tor |
| --- | --- | --- | --- |
| Loopback: `localhost`, `*.localhost`, `127.0.0.0/8`, `0.0.0.0`, `::1`, `::`, `::ffff:127.x` | direct | direct (`loopback`) | direct (`loopback`) |
| Private/LAN: `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `100.64/10`, `198.18/19`, ULA `fc00::/7`, link-local `fe80::/10`, `.local`, `.internal`, `.lan`, `.home.arpa` | direct | direct (`private`) | direct (`private`) |
| `NO_PROXY` / `no_proxy` matches (host, `.suffix`, `*`, `host:port`, CIDR, scheme URLs) | direct | direct (`no_proxy`) | direct (`no_proxy`) |
| `opencode.ai` and `*.opencode.ai` | direct | WARP (`selected`) | Tor (`tor-host`) |
| Any other external host | direct (`selected`) | WARP (`selected`) | direct (`not-tor-host`) |

If the selected mode is not ready (phase is not `ready` or `active`), the
router returns `reason: "not-ready"` and throws `EgressNotReadyError` before
dispatching the request. This is the fail-closed path; it applies to the
server and to clients using the shared router.

Transport details:

- **Direct** passes requests through to the normal connection. A user's own
  proxy environment applies here; curl-impersonate leaves its environment
  proxy behavior alone in Direct.
- **WARP** uses an authenticated loopback HTTP CONNECT listener for
  native/Bun requests and passes the same HTTP proxy to curl-impersonate with
  `-x`. MASQUE (the default) runs `usque l4-http-proxy`; WireGuard runs
  `wireproxy` and also exposes a loopback SOCKS5 listener. MASQUE is
  CONNECT-only. There is no silent protocol fallback between MASQUE and
  WireGuard; a failed WARP tunnel fails closed.
- **Tor** uses the ephemeral loopback SOCKS5 listener (`socks5://` for Bun,
  `socks5h://` for curl-impersonate) for `opencode.ai` hosts only. Kilo Free
  and BYOK provider requests are direct under Tor and are never rotated by the
  auto-rotate hook.

## Readiness proofs

A tunnel is only `ready` after it is actually proven to carry traffic from
LarpCode's chosen exit, not merely after a process starts.

- **WARP (MASQUE, default)** (`packages/util/src/larpcode-masque.ts`):
  1. `usque register --accept-tos --config <dir>/usque-config.json` creates an
     app-scoped identity. Registration uses the same 15-minute rate-limit
     backoff (`registration-backoff.json`) and reuses
     `usque-config.last-good.json` when available.
  2. The supervised `usque l4-http-proxy --config <dir>/usque-config.json
     --bind 127.0.0.1 --port <random> --username <random> --password <random>`
     process exposes a TCP-only HTTP CONNECT listener on loopback. The config
     and credentials are app-scoped and independent of the installed
     Cloudflare One Client; only the auto-reset system-WARP recycle controller
     invokes `warp-cli` (see “System Cloudflare One Client recycle” below).
  3. Readiness waits for `L4 HTTP proxy listening on` in the log and requires
     an authenticated HTTPS request through the proxy to
     `https://www.cloudflare.com/cdn-cgi/trace` reporting `warp=on` and an exit
     `ip=`, retrying transient trace failures for up to 10 seconds. Failures
     move the state to `failed`; there is no Tor or Direct fallback.
- **WARP (WireGuard)** (`packages/util/src/larpcode-warp.ts`):
  1. `wgcf register --accept-tos --config <dir>/wgcf-account.toml` creates the
     identity, then `wgcf generate --config ... --profile ... --keepalive 15`
     writes the WireGuard profile. The profile is tuned with `MTU = 1280`,
     `PersistentKeepalive = 15`, and an endpoint from the WARP endpoint pool
     (`LARPCODE_WARP_ENDPOINTS` overrides the list); legacy `CheckAlive` /
     `CheckAliveInterval` health-ping keys are stripped. A successful profile
     is cached as `wgcf-profile.last-good.conf`; if registration is rate
     limited (HTTP 429), LarpCode records a 15-minute backoff in
     `registration-backoff.json` and reuses the last good profile when one is
     available.
  2. `wireproxy.conf` is generated with `WGConfig`, `[http]` and `[Socks5]`
     sections bound to `127.0.0.1:<random>` ports with random 18-byte
     base64url credentials.
  3. `wireproxy -c wireproxy.conf -n` validates the config, then the supervised
     process runs `wireproxy -c wireproxy.conf -i 127.0.0.1:<healthPort>`.
  4. Readiness first waits for wireproxy's log to report
     `Received handshake response` (a missed handshake fails over to the next
     endpoint candidate, up to five per setup). It then checks the loopback
     `/readyz` listener and requires a request through the HTTP proxy to
     `https://www.cloudflare.com/cdn-cgi/trace` to report `warp=on` and an exit
     `ip=`, retrying transient trace failures for up to 10 seconds. If every
     endpoint candidate fails, setup stops the tunnel and moves the state to
     `failed`; it never falls back to a direct connection.
- **Tor** (`packages/core/src/larpcode-tor.ts`):
  1. An ephemeral `SocksPort 127.0.0.1:<random>` and `ControlPort
     127.0.0.1:<random>` are written to `torrc` with `CookieAuthentication 1`,
     `DataDirectory <dir>/tordata`, `ClientOnly 1`, `AvoidDiskWrites 1`, and
     GeoIP paths when found.
  2. The supervised Tor process must log `Bootstrapped 100%`.
  3. A TLS request through the SOCKS listener to
     `https://check.torproject.org/api/ip` must return `IsTor: true` and an
     `IP`. Failure stops Tor and moves the state to `failed`.
- The phase becomes `ready` after proof and `active` only once a real model
  request receives response headers through the verified tunnel.

Phases are `off`, `starting`, `ready`, `active`, `rotating`, `failed`, and
`stopping`.

## State directories, ports, and credentials

LarpCode's data directory is:

```text
<XDG_DATA_HOME or ~/.local/share>/opencode/larpcode
```

On the desktop app, the sidecar runs with isolated XDG roots under the app's
user data directory (`<userData>/xdg/data/opencode/larpcode`). The desktop
service uses owner `desktop`; other servers use `cli-<pid>` unless
`LARPCODE_EGRESS_OWNER` overrides it.

### WARP (`<data>/egress/<owner>/warp/`)

- `wgcf-account.toml`, `wgcf-profile.conf` — the WARP identity and generated
  WireGuard profile (MTU 1280, keepalive 15s, working endpoint remembered;
  legacy `CheckAlive` keys stripped).
- `wireproxy.conf` — mode `0600`; `WGConfig` plus loopback `[http]` and
  `[Socks5]` listeners with random ports and random credentials.
- `wireproxy.pid` — JSON record with supervisor/child PIDs, kind, command, and
  config path; used for safe stale-PID cleanup (only kills a process whose
  command line matches `wireproxy`/`tor` and this config path).
- `wireproxy.log` - capped child stdout/stderr.
- `usque-config.json` — active app-scoped MASQUE identity (JSON, mode `0600`).
  The live `usque l4-http-proxy` always launches from this stable path, so child
  cleanup never deletes the config a running tunnel depends on.
- `usque-config.last-good.json` — last verified fallback config and trial slot.
  Writes are atomic (temp + rename); setup tries saved, then cached, then a
  fresh registration. A fresh trial is staged in this slot only after the
  previous cached text is held for rollback.
- `usque-config.<tag>.json` — temporary registration output (`fresh`, `backup`)
  only; removed immediately after staging or promotion.
- `usque.pid`, `usque.log` - supervisor/child PID record and capped log for
  the MASQUE proxy.

MASQUE rotation registers a fresh `usque` identity before stopping the live
proxy: a registration failure or cancellation leaves the live tunnel, its PID
record, and both stable configs untouched and never logs `stop current tunnel`.
The trial config is staged in the cached slot with the previous cached text
kept for rollback; if startup, trace proof, or the same-IPv6-`/64`/burned check
fails (or cancellation arrives), the trial child is stopped, the cached slot is
rolled back (restored or removed if it did not exist), saved config is restored
if touched, and verification retries within bounded limits. On success the old
tunnel is stopped and the verified config is promoted to both stable files.
Free-limit tracking is per canonical IPv6 `/64`; burned identities are skipped
until the daily reset (next UTC midnight + 65 minutes). Switching protocols
never falls back silently: choosing WireGuard or MASQUE explicitly restarts
WARP with that protocol.

Rotation in both WARP protocols refuses with step `not-running` when WARP is
not currently live ("WARP is not running. Start WARP before rotating its
identity.") before touching the cap, history, or identity. Cancellation returns
a `cancelled` result/outcome, and `stop Egress` preempts an already queued or
in-flight setup/rotation instead of waiting behind it.

For WireGuard, rotation registers a fresh `wgcf` identity and profile first so
a registration 429/outage keeps the live tunnel; it then stops the current
tunnel, swaps in the new identity with new random ports and credentials, and
proves the new tunnel with the WireGuard handshake log and the `warp=on` trace.
A failed endpoint config test moves on to the next candidate endpoint instead
of aborting the whole setup, and temporary fresh identities are removed on
failure or cancellation. Rotations report `rotated`, `same_ip`, `unverified`,
or `failed` with `ip_before`/`ip_after`. If the new exit IP equals the old one,
the result is honestly reported as `same_ip`, not success, and the previous
profile is restored/kept rather than claiming rotation.

### Tor (`<data>/egress/<owner>/tor/`)

- `torrc` — mode `0600`, ephemeral loopback SOCKS and control ports, cookie
  authentication, `ClientOnly 1`, `AvoidDiskWrites 1`.
- `tordata/` — Tor data directory, including `control_auth_cookie`.
- `tor.pid`, `tor.log` — PID record and capped log.

Rotation authenticates to the control port with the cookie, sends
`SIGNAL NEWNYM`, waits, and proves the new exit through
`check.torproject.org` (`IsTor: true`), retrying up to twice if the exit IP is
unchanged. Outcomes use the same `rotated` / `same_ip` / `unverified` /
`failed` vocabulary.

### Rotation cap and auto-rotate

- Rotation reservations are persisted at
  `<data>/egress/rotations.json` with a `rotations.json.lock` file, so the cap
  survives restarts and multiple server instances. The default is **30
  rotations per rolling hour**, shared across manual and automatic rotations.
  The cap can be lowered or raised with `autoRotateMaxPerHour` in
  `larpcode-settings.json` or `LARPCODE_AUTO_ROTATE_MAX_PER_HOUR`.
- **Auto reset** (`autoReset: true` by default; disable with
  `LARPCODE_AUTO_RESET=0`, the settings API/UI boolean, or
  `larpcode-settings.json`) is the default recovery path for the
  `opencode.ai` free pool. It triggers only on `opencode.ai` /
  `*.opencode.ai` responses with HTTP 429 or 403 whose body matches
  `FreeUsageLimitError`; probe sessions and other quota errors such as
  `BudgetLimit` are ignored. One wave:
  1. zeroes the local usage counters on `session_v2` and deletes the usage
     event rows those counters rebuild from (`session.step.ended@1|2`,
     `session.step.failed@1|2`, `session.usage.recorded@1`), clears the
     in-memory auto-rotate cooldown/probe state, and clears the burned-IP list;
  2. rotates egress only when `autoRotate` is enabled, a WARP or Tor tunnel is
     live and proven, and the routing gate says the triggering URL uses that
     mode. If Direct is selected, the snapshot and mode disagree, the tunnel is
     not ready, or rotation is unavailable, the wave still completes the
     counters-only reset and continues to step 3. Otherwise it burns the
     current exit IP and runs a bounded rotation loop (at most
     `autoRotateMaxAttempts`, default 5, attempts): in `warp` mode each round
     first runs the system Cloudflare One Client recycle described below, then
     rotates the app-scoped WARP tunnel; in `tor` mode only the Tor circuit is
     rotated. A fresh archived chat probes the new exit IP. A probe answer of
     `ok` stops the loop and allows `"continue"`; `limit` burns that IP, drops
     the used probe chat, and retries within the budget; a rotation or probe
     failure retries within the budget; `stopped` ends the wave. When the
     budget is exhausted without a verified `ok` probe (or the system WARP
     recycle returns `failed`/`same_ip` in every round), the wave logs a
     `recovered=false` summary and withholds `"continue"`;
  3. prompts `"continue"` exactly once per participating session — the
     triggering session and each active root session (walking `parentID` to
     the root, never prompting probe sessions) — after waiting up to 5 seconds
     for the triggering sessions to settle. Prompts are sent only for a
     counters-only plan or after a verified `ok` probe.
  **System Cloudflare One Client recycle** (`warp` mode only,
  `packages/core/src/larpcode-system-warp.ts`): enabled by default; opt out
  with `LARPCODE_SYSTEM_WARP=0` (`0`, `false`, `off`, `no`, or `disabled`).
  CLI discovery checks `LARPCODE_SYSTEM_WARP_CLI`, then `WARP_CLI` (a missing
  override is reported as `skipped/not-installed` without PATH fallback), then
  the platform install locations (`ProgramFiles`,
  `ProgramW6432`, `ProgramFiles(x86)`, `LOCALAPPDATA` under
  `Cloudflare\Cloudflare WARP\warp-cli.exe` on Windows; `/Applications`,
  `/usr/local/bin`, and Homebrew paths on macOS; `/usr/bin`,
  `/usr/local/bin`, and `/opt/cloudflare-warp/bin` on Linux), then PATH
  (`warp-cli`, `warp-cli.exe`). Unsupported platforms skip it. Before any
  mutation it reads
  `warp-cli --accept-tos --no-ansi --json status`, falling back to plain
  `status`; an unreadable status skips with `service-unavailable`. If the
  daemon starts `Connected`, a baseline
  `https://www.cloudflare.com/cdn-cgi/trace` (`warp=on` and a valid IP) is
  required and becomes `ipBefore`. The recycle then disconnects, waits for
  `Disconnected` and a `warp=off` trace, runs `registration delete`
  (nonzero exit tolerated when status confirms disconnect), `registration new`
  (one retry), `connect` (one retry), waits for `Connected`, and waits for a
  `warp=on` trace with a valid IP. Identities are compared with IPv4 exact /
  IPv6 `/64`; if the exit identity matches `ipBefore`, extra traces are polled
  briefly for a different identity. The outcome is `rotated`, `same_ip`, or
  `failed` with a named step. A `same_ip` or `failed` outcome blocks the
  app-scoped rotation, the probe, and `"continue"`, and is retried within the
  wave budget. If the daemon starts `Disconnected`, the baseline trace is
  skipped and `disconnect` still runs. Any failure after the disconnect is
  marked as a mutation runs an uncancelled best-effort cleanup (`connect` plus
  a `Connected` poll) and records `cleanup.attempted`/`cleanup.connected`.
  The whole recycle is cancellable; an external `resetAutoRotateState()` during
  a wave stops it and still runs cleanup when the daemon was mutated. Tor mode
  never invokes the system WARP controller. Per-round diagnostics are written
  to `<data>/opencode/log/larpcode-diag.log` as
  `[auto-reset] system-warp round=… result=… step=… cleanup=…` and final wave
  summaries carry `system_warp=…`.
  Wave guards: one in-flight wave at a time, wave cooldown 5 seconds, at most
  120 waves per 10-minute rolling window, at most 32 participants per wave,
  and parent-walk depth capped at 16. There is no per-session time cooldown:
  each queued limit carries its arrival time, a trigger is skipped only when it
  arrived at or before that session's last `"continue"` prompt (the same failed
  request), and any limit arriving after the prompt schedules another wave with
  another `"continue"`. Because the hook returns immediately, the failed
  request can settle before `"continue"` is sent. While `autoReset` is active
  the `retry` hook abandons legacy waiters and never mutates the provider retry
  decision; `autoReset: false` restores the legacy probe/waiter flow below.
- Auto-rotate (`autoRotate: true`; disable with `LARPCODE_AUTO_ROTATE=0` or in
  settings) is the legacy path when auto reset is off, and remains the
  rotation permission switch inside auto reset. On a legacy trigger — when
  `opencode.ai` returns 429 or 403 with a known quota body (`FreeUsageLimit`,
  `BudgetLimit`, `GoUsageLimit`, `usage limit`, `limit reached`) and the
  selected mode is WARP or Tor — LarpCode burns the current exit IP, rotates in
  the background, and records the outcome. Hitting the hourly cap lets the
  refusal pass through and records a rate-limited rotation entry.
- **Resume after rotation** (`resumeAfterRotation: true` by default;
  `LARPCODE_RESUME_AFTER_ROTATION`) is the legacy retry: it retries the refused
  model request once after a successful rotation that produced a new IP. It
  never retries when the rotation failed, returned `same_ip`, was rate limited,
  or when Direct is selected. Disable it to keep the pre-rotation behavior
  where the refused request shows its error and the next request uses the new
  exit. It is inactive while `autoReset` is on (the `"continue"` prompt drives
  recovery instead).
- **Rotate request identity** (`egressIdentity: false` by default;
  `LARPCODE_EGRESS_IDENTITY`) rewrites session headers and cache keys into
  shape-valid identifiers derived from the current exit-IP epoch, so a rotated
  exit looks like a fresh client to the gateway. This is experimental and must
  be verified against the live gateway before relying on it; it stays off
  unless explicitly enabled.
- Direct mode has no tunnel to rotate, but its rotation controls stay visible
  with a note explaining that. A rotation request in Direct fails with `mode`
  ("Direct mode has no tunnel to rotate.").
- TUI **Reset usage limits** and auto reset share the local usage reset helper
  (`packages/core/src/larpcode-usage-reset.ts`): zero session usage counters,
  delete usage event rows, and clear the auto-rotate in-memory state. The TUI
  route clears burned addresses and rotates the selected WARP or Tor egress via
  `POST /_larpcode/reset-limits?mode=rotate` (manual rotation, hourly cap
  applies); sessions and drafts are kept. A bare
  `POST /_larpcode/reset-limits` stays counters-only, and Direct mode resets
  usage without showing a rotation warning. Auto reset additionally burns the
  current exit only when it is about to rotate, and never fails the counters
  reset when rotation fails.

### History, burned IPs, watchdog, and TLS fallback

- `<data>/egress/history.json` (atomic, mode `0600`) stores up to 100 rotation
  records, 200 burned IPs, and 200 per-IP usage entries. Burned IPv6 `/64`
  identities are skipped until the next UTC midnight + 65 minutes; burned IPv4
  addresses expire after 24 hours. A `same_ip` rotation or a quota refusal
  burns the current exit identity.
- The in-memory snapshot keeps the last 50 rotations and 50 per-request log
  entries, plus per-IP request/token usage. Request log entries include host,
  route, reason, status, duration, provider/model IDs, and exit IP, never
  credentials or prompt content.
- A 15-second watchdog re-proves a ready/active WARP or Tor tunnel. It captures
  the tunnel identity (mode, request sequence, active protocol, proxy URL, and
  SOCKS port) when scheduling a probe; results for a tunnel that has since
  changed are ignored, and failure counter resets when the identity or URL
  changes. A single transient probe failure is logged and tolerated; after
  three consecutive failed probes it re-checks the tunnel identity, stops that
  tunnel, marks the state `failed` with step `watchdog`, and records the
  original `WARP health check failed: ...` / `Tor health check failed: ...`
  error. Requests stay fail-closed until setup or a mode switch, and a
  successful probe resets the failure streak and refreshes the exit IP if it
  changed.
- Tunnel sidecar commands run through a shared cancellable child runner
  (`packages/util/src/larpcode-egress-run.ts`) that strips proxy environment
  variables, bounds runtime, and kills the child promptly on cancellation.
  Supervisor PID records are written atomically (temp + rename), unreadable
  records are removed, a `childPid <= 0` record is treated as stopped, and
  stale-record cleanup never unlinks a newer replacement record. `stop Egress`
  preempts an in-flight setup or rotation instead of queueing behind it, and
  cancelled setup/rotation paths stop their partial child processes unless a
  superseding operation owns cleanup.
- Readiness checklist, route preview, and target probes are available in
  **Settings → Network** and through the server routes below. A route preview
  applies the same routing table and transport choice without sending a
  request; a target probe sends a GET through the selected route with a 15s
  timeout.
- Classical TLS fallback: on Bun, `https:` requests that stall or fail with
  connection resets/timeouts are retried once per origin with classical ECDH
  curves (`X25519:P-256:P-384`) while preserving proxy/TLS options, and the
  fallback is remembered per origin. It never disables certificate verification
  and never applies to certified/pinned fetches.

## Dependency resolution and auto-install

Pinned versions live in `packages/util/src/larpcode-egress-manifest.ts`:

| Dependency | Version | Source | Notes |
| --- | --- | --- | --- |
| `usque` | 5.0.0 | `Diniboy1123/usque` release `v5.0.0` | WARP MASQUE (default) HTTP/3 sidecar; Windows x64, Linux x64/arm64, macOS x64/arm64; no Windows arm64 build (switch to WireGuard, Tor, or Direct) |
| `wireproxy` | 1.1.3 | `windtf/wireproxy` release `v1.1.3` | WARP WireGuard HTTP/SOCKS proxy; Windows x64, Linux x64/arm64, macOS x64/arm64; no Windows arm64 build (use MASQUE, Tor, or Direct) |
| `wgcf` | 2.3.1 | `ViRb3/wgcf` release `v2.3.1` | WARP WireGuard registration; Windows x64/arm64, Linux x64/arm64, macOS x64/arm64 |
| `tor` | 16.0.1 | Tor Expert Bundle archive | Windows x86_64, Linux x86_64/aarch64, macOS x86_64/aarch64 |
| `curl-impersonate` | 2.3.2 | `lexiforest/curl-impersonate` release `v2.3.2` | TLS-fingerprint transport for `opencode.ai`; `LARPCODE_CURL_IMPERSONATE` overrides or disables (`""`, `0`, `none`) |

Resolution order for every dependency is:

1. Environment override: `LARPCODE_USQUE_BIN`, `LARPCODE_WIREPROXY_BIN`,
   `LARPCODE_WGCF_BIN`, `LARPCODE_TOR_BIN`, and
   `LARPCODE_CURL_IMPERSONATE`. A non-empty override
   that does not point at an existing file fails closed (no fallback to
   bundled, managed, or PATH copies). `LARPCODE_CURL_IMPERSONATE` also accepts
   `""`, `0`, or `none` to disable impersonation without fallback.
2. Bundled `deps/` folder next to the executable or under the app's
   resources directory (installer/desktop layout: `deps/tor`,
   `deps/impersonate`, and `deps/warp` with `usque`, `wireproxy`, `wgcf`, and
   their license files; `deps/wireproxy` and `deps/wgcf` are also accepted). The
   Windows installer, desktop packages for supported targets, and standalone
   CLI build outputs bundle these from `installer/deps`; stage them with
   `script/fetch-installer-deps.ts --target=<target>`. Windows arm64 has no
   `usque` or `wireproxy` release; selecting WARP there suggests switching to
   WireGuard (when available), Tor, or Direct.
3. Managed user data: `<data>/deps/<id>/<version>/<binary>` with a
   `manifest.json` recording `id`, `version`, and `sha256`. A mismatched
   marker is ignored and re-downloaded.
4. `PATH`.

When a missing dependency has a pinned asset, LarpCode downloads it over HTTPS,
verifies its SHA-256, extracts tar.gz and zip archives safely in-process
(rejecting absolute paths, traversal, links, devices, and duplicate entries),
and installs it atomically under the managed user data directory with no admin
rights. If the download or checksum fails, the error includes the asset URL,
expected SHA-256, managed destination, and the matching environment override
for manual installation. Windows arm64 has no `usque` release; selecting
MASQUE there reports that MASQUE is unavailable and suggests switching the
WARP protocol to WireGuard, Tor, or Direct. Protocol-specific dependencies are
installed on demand: `usque` for MASQUE, `wireproxy` + `wgcf` for WireGuard,
and `tor` for Tor.

## CLI, server API, and desktop IPC

```text
larpcode egress status [--json]   # selected mode, live state, exit IP, dependencies
larpcode egress mode <direct|warp|tor> [--protocol masque|wireguard]
larpcode egress setup             # install missing deps; start the selected tunnel
larpcode egress test              # probe the selected tunnel and report exit IP
larpcode egress rotate            # rotate exit identity (cap applies)
larpcode egress stop              # stop tunnel; mode stays saved and fails closed
larpcode backup export [file]     # encrypted backup of settings, Auto JB sets, and local drop-ins
larpcode backup restore <file>    # restore an encrypted backup and re-apply the saved egress mode
larpcode doctor                   # server, data dir, database, deps, proxy env, PIDs, tunnel, probe
```

`larpcode egress mode` writes `larpcode-settings.json` when no server is
running, or posts the change to a running server (which applies it
immediately). `--protocol` applies to `warp` mode, persists `warpProtocol`
(default `masque`; `wireguard` remains selectable for rollback), and restarts
an active WARP tunnel with the newly selected protocol. `setup`, `test`,
`rotate`, and `stop` require a reachable server. `stop` keeps the selected mode
saved; requests fail closed until you start the tunnel again or switch to
Direct.

Server endpoints (same authentication as the rest of `/_larpcode/*`; the
client descriptor additionally requires a loopback request):

- `GET /_larpcode/egress` — public state (no credentials or proxy URLs)
- `GET /_larpcode/egress/client` — loopback-only credential-bearing descriptor
- `GET /_larpcode/egress/readiness` — readiness checklist (`{ok, ready, mode, items}`)
- `POST /_larpcode/egress/preview` — `{url}` route preview (400 for invalid or unsupported URLs)
- `POST /_larpcode/egress/probe` — `{url}` target probe through the selected route
- `GET /_larpcode/egress/history` — persisted rotations, burned IPs, and per-IP usage
- `GET /_larpcode/egress/log` — recent per-request log entries
- `POST /_larpcode/egress/burned/clear` — clear the burned-IP list
- `POST /_larpcode/egress/setup` — install missing deps and start the mode
- `POST /_larpcode/egress/test` — probe the tunnel; optional `{url}` probes a target
- `POST /_larpcode/egress/rotate` — rotate; returns `ok`, `state`, `outcome`
- `POST /_larpcode/egress/stop` — stop the tunnel, keep the mode

The desktop main process publishes proxy lifecycle state to the renderer over
the typed IPC channels `larpcode:egress-proxy` /
`larpcode:egress-proxy-status` and accepts retry via
`larpcode:egress-proxy-retry`. Proxy credentials are never sent to the
renderer.

Settings are read from `larpcode-settings.json` in the LarpCode data directory
with environment overrides: `LARPCODE_EGRESS`, legacy `LARPCODE_FORCE_TOR`
(`true` → Tor, `false` → WARP), `LARPCODE_WARP_PROTOCOL` (`masque` by
default, or `wireguard`), `LARPCODE_AUTO_ROTATE`,
`LARPCODE_AUTO_ROTATE_MAX_PER_HOUR`, `LARPCODE_RESUME_AFTER_ROTATION`, and
`LARPCODE_EGRESS_IDENTITY`. The UI uses the exact copy:

- Direct: “No tunnel. Uses your normal connection.”
- WARP: “All LarpCode requests use WARP. Other apps are not affected. Stops
  when LarpCode closes.”
- Tor: "Only opencode.ai requests use Tor. Other LarpCode traffic is direct."

The **WARP protocol** selector defaults to MASQUE and keeps WireGuard available
for rollback. If MASQUE exit IPs start getting limited, the UI and service
errors tell you to try switching the WARP protocol to WireGuard. The switch is
explicit; LarpCode never silently falls back between protocols or to Tor.

Encrypted backups (`larpcode backup export|restore` or **Settings → Backup**)
include LarpCode settings, Auto JB sets, and local drop-in files. They never
include tunnel identities, proxy credentials, egress history, burned IPs, or
logs.

## Troubleshooting

### Why an older install still showed my ISP IP

Older builds only asked the system `warp-cli` daemon whether WARP was
connected; they never created a proxy for LarpCode's own requests. Requests
that were not `opencode.ai` under Tor went out on the normal socket, so a
system WARP client in proxy/DNS-only mode — or any stopped client — left
LarpCode on your ISP IP. Current builds own a userspace tunnel and route
LarpCode traffic through it explicitly. The desktop session proxy applies to
Electron's own requests (including the updater), while the sidecar router
applies to model/provider requests. Other apps and shell commands are never
routed by LarpCode.

### Checking what happened

- Enable per-request route diagnostics with `LARPCODE_DIAG=1`, then reproduce
  the request and read the log at
  `<XDG_DATA_HOME or ~/.local/share>/opencode/log/larpcode-diag.log`
  (desktop: `<userData>/xdg/data/opencode/log/larpcode-diag.log`).
- Route lines look like:

  ```text
  [egress] host=api.example.com route=warp reason=selected proxy=127.0.0.1:52344
  [egress] host=localhost route=direct reason=loopback
  [egress] host=api.kilo.ai route=direct reason=not-tor-host
  [egress] host=opencode.ai route=tor reason=tor-host proxy=127.0.0.1:48901
  ```

  `reason=not-ready` followed by an `EgressNotReadyError` means the selected
  tunnel was not proven ready and the request failed closed. `proxy=` is always
  a credential-stripped `host:port`. The log never contains proxy usernames,
  passwords, or prompt content.
- State changes and setup/rotation lines are always written (without needing
  `LARPCODE_DIAG`): `[egress] state ...`, `[egress] apply mode=...`,
  `[egress] rotate start ...`, `[egress] startup failed ...`, `[warp] ...`,
  `[tor] ...`, and `[deps] installing ...`.
- HTTP 413 responses always write a redacted line (`[provider] http=413
  host=... path=... request_id=... content_length=... body_bytes=...
  model=... classification=... server=... cf_ray=...`) to the same log; it
  bypasses `LARPCODE_DIAG`. Request bodies and prompts are never logged.
- `larpcode egress status` shows the live phase, exit IP, last rotation, last
  routed request, installing dependency, and last error. `larpcode egress test`
  re-proves the active tunnel. `larpcode doctor` checks the server, data
  directory, database, dependencies, user proxy environment, saved mode,
  stale/live tunnel PIDs, live tunnel state, and (when ready) runs a probe.

### Common fixes

- **MASQUE exit IPs start getting limited** - free-limit tracking is per
  canonical IPv6 `/64`, and MASQUE registration can land on an identity that
  is already burned. Open **Settings → Network**, switch **WARP protocol** to
  **WireGuard**, or run `larpcode egress mode warp --protocol wireguard`.
  LarpCode never falls back to Tor automatically; an explicit switch to Tor or
  Direct remains available.
- **"WARP/Tor is not ready"** - open **Settings → Network** or run
  `larpcode egress setup`; inspect `larpcode egress status` for the failing
  step (`dependency`, `register`, `generate`, `config-test`, `start`, `ready`,
  `trace`, `bootstrap`, `proof`). Use `larpcode egress test` after the server
  is up, or switch to Direct.
- **Downloads fail** - the exact URL, SHA-256, managed path, and env override
  are in the error and `[deps]`/`[warp]` log lines. Download the file manually,
  place the binary under `<data>/deps/<id>/<version>/`, or set
  `LARPCODE_USQUE_BIN` / `LARPCODE_WIREPROXY_BIN` / `LARPCODE_WGCF_BIN` /
  `LARPCODE_TOR_BIN`.
- **`same_ip` after rotation** — Cloudflare WARP can assign the same exit IP
  to a new registration, and Tor can pick the same circuit; LarpCode reports
  `same_ip` instead of pretending the IP changed, burns the old IP for the
  history view, and records the attempt. Try again later (subject to the hourly
  cap), or use Tor/Direct.
- **WARP registration is rate limited (HTTP 429)** - LarpCode backs off for 15
  minutes (`registration-backoff.json`) and reuses the cached
  `usque-config.last-good.json` (MASQUE) or `wgcf-profile.last-good.conf`
  (WireGuard) when available; if no cached profile exists, setup reports the
  retry delay. For WireGuard, set `LARPCODE_WARP_ENDPOINTS` to a comma list of
  `host:port` endpoints to rotate through a different pool. If MASQUE
  registration is being rate limited, try switching the WARP protocol to
  WireGuard.
- **`usque register failed` with `http: server gave HTTP response to HTTPS
  client`** - the HTTPS request to `api.cloudflareclient.com` received a plain
  HTTP response instead of TLS. Tunnel sidecars ignore inherited proxy
  variables, so a VPN, antivirus HTTPS scan, captive portal, or system-level
  proxy is intercepting the connection. Disable HTTPS scanning/interception or
  complete the captive-portal login, then retry or use Direct. This is not a
  Cloudflare rate limit and does not start the 15-minute registration backoff.
- **Tunnel failed with step `watchdog`** — the 15-second health check could no
  longer prove the tunnel. Requests fail closed; open **Settings → Network**,
  run setup/test, or switch to Direct.
- **Hourly cap reached** — the error includes the used/limit counts and the
  retry-after minutes. The cap is persisted in
  `<data>/egress/rotations.json` and shared across restarts.
- **Stale tunnel processes** — `larpcode doctor` reports live/stale PIDs. The
  next server start removes stale LarpCode-owned tunnel PIDs only after
  verifying the child command line matches the LarpCode config path; it never
  kills unrelated `usque`, `wireproxy`, or `tor` processes.
- **`NO_PROXY` hosts stay direct by design** — entries in `NO_PROXY` (for
  example a corporate host) always bypass WARP and Tor. Loopback, LAN, and
  private addresses also stay direct so local servers and tools keep working.
