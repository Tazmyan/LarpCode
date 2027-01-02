<div align="center">

<img src="packages/desktop/icons/prod/icon.png" alt="LarpCode icon" width="128" height="128">

# LarpCode

**Unlimited free AI coding, on your own machine.**
Desktop app for Windows, Linux and macOS. CLI for Windows, Linux and macOS, including native Arch Linux / Arch Linux ARM.

[![Latest release](https://img.shields.io/github/v/release/Tazmyan/LarpCode?style=flat-square&color=0078D4&label=release)](https://github.com/Tazmyan/LarpCode/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-2EA44F?style=flat-square)](./LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20macOS-1F2328?style=flat-square)](#-download)
[![Desktop builds](https://img.shields.io/badge/desktop%20builds-Windows%20%7C%20Linux%20%7C%20macOS-2EA44F?style=flat-square)](./.github/workflows/desktop.yml)
[![Arch Linux](https://img.shields.io/badge/Arch%20Linux-native%20package-1793D1?style=flat-square&logo=archlinux&logoColor=white)](#-cli-only-linux-and-macos-including-arch)
[![Discord](https://img.shields.io/badge/Discord-join%20the%20community-5865F2?style=flat-square&logo=discord&logoColor=white)](https://discord.gg/CXXxz68BR5)
[![GitHub stars](https://img.shields.io/github/stars/Tazmyan/LarpCode?style=flat-square&color=F5A623)](https://github.com/Tazmyan/LarpCode/stargazers)

[📥 Download](#-download) · [🧰 Features](#-features) · [💻 Command line](#-command-line) · [🔨 Build from source](#-build-from-source) · [💬 Community](#-community)

</div>

LarpCode is an open-source AI coding app and a community fork of
[OpenCode](https://github.com/anomalyco/opencode), with a redesigned interface
and extra tools for working with AI models. No paid edition, no activation
key, no app-side message cap: connect **OpenCode Console** or **OpenCode**,
connect your own provider, or use a local model and start coding.

> [!NOTE]
> 🔒 **Local by default.** LarpCode runs on your own machine. Your files and
> prompts stay local, except for the requests you choose to send to an AI
> provider.

## 📥 Download

LarpCode comes in two shapes. Choose one:

| Platform                         | Desktop app | CLI | How to install                                                                                    |
| -------------------------------- | :---------: | :-: | ------------------------------------------------------------------------------------------------- |
| 🪟 Windows                       |     ✅      | ✅  | `LarpCode-Setup.exe`, or the PowerShell CLI installer                                             |
| 🐧 Linux x64 / ARM64             |     ✅      | ✅  | Desktop: AppImage / `.deb` / `.rpm` (see below); CLI: one-line `install-cli.sh`                   |
| 🏹 Arch Linux / ARM              |     ✅      | ✅  | Desktop: AppImage / `.deb` / `.rpm`; CLI: `install-cli.sh`, or a native pacman package (PKGBUILD) |
| 🍎 macOS (Apple Silicon / Intel) |     ✅      | ✅  | Desktop: `.app` tarball; CLI: one-line `install-cli.sh`                                           |
| 🐳 Docker                        |      —      | ✅  | Prebuilt multi-arch image on GHCR, or the Dockerfile in `packaging/docker`                         |

Tagged releases publish the Windows installer, Linux/macOS desktop packages,
and standalone CLIs. Linux and macOS desktop builds are unsigned, so macOS may
warn on first launch. Both the desktop app and CLI use the same LarpCode
sessions, settings, and providers.

### 🪟 Desktop app (Windows, Linux, macOS)

- **Windows**: download `LarpCode-Setup.exe` from
  [Releases](https://github.com/Tazmyan/LarpCode/releases) and run the installer.
- **Linux**: download the AppImage, `.deb`, or `.rpm` for x64 / ARM64 from
  [Releases](https://github.com/Tazmyan/LarpCode/releases), or build from source.
- **macOS**: download the `.app` tarball for Apple Silicon or Intel from
  [Releases](https://github.com/Tazmyan/LarpCode/releases), unpack it, and move
  the app to Applications.

The Windows installer adds the bundled `larpcode` command to your user `PATH`.

> [!WARNING]
> The installer is not code-signed, so Windows SmartScreen may show a warning.
> Only continue if you downloaded the file from the official Releases page
> above (`More info` → `Run anyway`). Verify downloads with `SHA256SUMS`.

### 🐧 CLI only (Linux and macOS, including Arch)

```bash
curl -fsSL https://github.com/Tazmyan/LarpCode/releases/latest/download/install-cli.sh | sh
```

This detects your OS and architecture, verifies the SHA-256 checksum, and
installs `~/.local/bin/larpcode`. On Arch you can instead build the native
package:

```bash
git clone https://github.com/Tazmyan/LarpCode.git
cd LarpCode/packaging/arch
makepkg -si
```

> [!TIP]
> 🏹 **Arch users:** the PKGBUILD installs `/usr/bin/larpcode` and is updated
> with pacman instead of `larpcode upgrade`. Tor and curl-impersonate are
> bundled; WARP helpers are downloaded on first use.

Install a specific CLI version on Linux or macOS:

```bash
curl -fsSL https://github.com/Tazmyan/LarpCode/releases/latest/download/install-cli.sh | sh -s -- --version 1.2.0
```

### 🐳 Docker (Linux x64 / ARM64)

```bash
docker pull ghcr.io/tazmyan/larpcode:v1.2.0
docker run -it --rm \
  -v "$PWD:/workspace" \
  -v larpcode-data:/root/.local/share/opencode \
  ghcr.io/tazmyan/larpcode:v1.2.0
```

Build from source with `docker build -t larpcode packaging/docker` or use the
host-side `install-docker.sh` helper. Add
`-v larpcode-config:/root/.config/opencode` to persist global configuration.

### 💻 CLI only (Windows)

```powershell
irm https://github.com/Tazmyan/LarpCode/releases/latest/download/install-cli.ps1 | iex
```

The script downloads `larpcode.exe`, verifies its SHA-256 checksum, installs it
to `%LOCALAPPDATA%\Programs\LarpCode CLI\bin`, and adds that folder to your
`PATH`. Open a new terminal afterward and run `larpcode`.

<details>
<summary>Install a specific CLI version</summary>

```powershell
$install = irm https://github.com/Tazmyan/LarpCode/releases/latest/download/install-cli.ps1
& ([scriptblock]::Create($install)) -Version 1.2.0
```

</details>

## 🔄 Updates

- **Desktop app**: Windows checks for updates inside the app. Linux and macOS
  users install the new release package.
- **CLI**: run `larpcode upgrade`, or use pacman for the Arch package.
- **Bundled CLI**: update through the desktop app.

The first update check happens automatically. Open `/update` in the TUI or run
`larpcode upgrade` to check manually.

## 🚀 First launch

Open **Settings** and connect:

- **OpenCode Console** — sign in with your OpenCode Console account.
- **OpenCode** — use the built-in OpenCode provider and its models.
- **Another provider** — OpenAI, Anthropic, Google, or a local model; your API
  keys stay local.

You can also try the **LarpCode** provider's **Kilo Free** model (no account
needed). Prompts sent there may be logged by Kilo, so avoid production or
sensitive data work ([Kilo's terms](https://kilo.ai/terms),
[privacy policy](https://kilo.ai/privacy)).

## 🌐 Network routes

LarpCode routes only its own requests through an app-scoped tunnel. It never
changes system network settings, and other apps keep using your normal
connection. Choose the route in **Settings → Network** or with
`larpcode egress mode`.

| Route      | What LarpCode sends through it |
| ---------- | ------------------------------ |
| **Direct** | Nothing. Uses your normal connection. This is the default. |
| **WARP**   | All LarpCode requests use an app-owned WARP tunnel, except loopback and private/LAN hosts. |
| **Tor**    | Only `opencode.ai` and `*.opencode.ai` requests use an app-owned Tor tunnel. |
| **Hybrid** | Automatically selects and fails over between WARP, Tor, Psiphon, and Lantern. |

- **WARP** uses MASQUE by default or WireGuard with `wireproxy`/`wgcf`. LarpCode
  proves the tunnel and exit IP before requests use it, and fails closed if the
  route cannot be verified.
- **Tor** runs an app-owned Tor process and supports bridges (obfs4, snowflake,
  meek_lite, webtunnel, conjure) in **Settings → Network → Tor** or with
  `larpcode egress bridges`.
- **Hybrid** combines available tunnels and skips blocked or limited routes.
  Psiphon and Lantern join Hybrid when their binaries are available; they are
  not auto-installed. Custom proxies and `rotateUrl` remain explicit opt-ins.
- **Rotation:** **Reset & rotate** in the titlebar or `larpcode egress rotate`
  rotates the exit and reports the IP before and after. Automatic recovery on
  opencode.ai limits resets local usage, burns the limited exit, probes a fresh
  exit, and rotates until a working route answers. Rotations share a persisted
  cap of 30 per hour.
- **Status:** the titlebar shows the active route and exit IP. Use
  **Settings → Network**, `larpcode egress status`, or `larpcode doctor` for
  diagnostics, route checks, and tunnel state.

See [docs/network.md](./docs/network.md) for bridges, custom endpoints,
troubleshooting, and environment overrides.

## 💻 Command line

```bash
larpcode ~/path/to/project
larpcode --help
```

`larpcode` with no arguments opens the TUI in the current directory. In the TUI,
open the `larpcode` control at the top right or run `/larpcode:settings` to
toggle Auto JB, automatic limit recovery, and the network route, reset usage, and
check helpers.

| Command             | What it does |
| ------------------- | ------------ |
| `larpcode`          | Open the TUI in the current folder |
| `larpcode usage`    | Limits, reset times, last shared-pool refusal, and local activity graphs |
| `larpcode reset`    | Clear local usage counters (`--deep` also clears sessions) |
| `larpcode settings` | LarpCode switches, Auto JB, dependencies, and paths |
| `larpcode doctor`   | Diagnose server, database, tunnels, bridges, endpoints, and connectivity (`--report [--copy]`) |
| `larpcode egress`   | Inspect or control the tunnel (`status`, `mode`, `setup`, `test`, `rotate`, `stop`) |
| `larpcode backup`   | Export or restore an encrypted backup (`export`, `restore`) |
| `larpcode upgrade`  | Update the standalone CLI from Releases |

Free models from opencode.ai use its shared anonymous pool. In Direct mode
LarpCode uses the same request shape as stock OpenCode; a refusal is surfaced
as `provider.shared-pool-limit` with the provider, pool kind, and reset hint.
LarpCode does not silently switch models or providers.

`larpcode doctor` and `larpcode settings` report missing optional helpers.
WARP and Tor helpers are downloaded automatically when you select a tunnel.
Auto JB supports remote catalog refresh, local `.json`/`.md`/`.txt` drop-ins in
`<data>/auto-jb/local/`, and custom sets; see
[`auto-jb/README.md`](./auto-jb/README.md). Auto JB is off by default on free
models until you opt in. Backup exports are AES-256-GCM encrypted `.lcbak`
files created with `larpcode backup export` or **Settings → Backup**.

## 🧰 Features

|     | Feature                      | What you get                                                                                                                                       |
| :-: | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| ♾️  | **Unlimited free AI coding** | No paid edition, activation key, or app-side message cap. Connect OpenCode Console or OpenCode, use the LarpCode provider's Kilo Free model without an account, or connect your own provider. |
| 🔓  | **Auto JB**                  | Model-aware instruction profiles, remote catalog refresh on every server start, local drop-in sets, and your own custom sets, applied to every model request instead of the workspace `AGENTS.md`. |
| 💾  | **Encrypted backup**         | Export and restore LarpCode settings, Auto JB sets, and local drop-ins as an encrypted `.lcbak` file, with pre-restore copies. |
| 🧩  | **Full OpenCode experience** | Sessions, tools, plugins, projects, and the local agent runtime, with a LarpCode interface.                                                        |
| 🪟  | **Desktop app (Windows / Linux / macOS)** | A normal installer or package and Start Menu / desktop shortcuts. Tagged releases publish the Windows installer, Linux AppImage/.deb/.rpm and macOS `.app` tarball; Linux/macOS builds are unsigned. |
| 🐧  | **Native Linux / Arch CLI**  | Standalone glibc binary, checksum-verified installer, and a pacman package for Arch (x86_64 and aarch64 / Arch Linux ARM). |
| 🔄  | **Fresh reset**              | Backs up local sessions, clears local usage data, rotates the local client identity, and rotates network egress when a tunnel is active. |
| 🧅  | **Network options**          | App-scoped Direct, WARP, Tor, and Hybrid routing with automatic failover across WARP, Tor, Psiphon, and Lantern. Other apps are unaffected. |
| 📊  | **Usage dashboard**          | Its own navbar screen with local token and cost estimates, limits, reset times, and activity history. |

## 🔨 Build from source

You need [Bun](https://bun.sh) and, for the Windows installer, Inno Setup 6.

```bash
bun install
OPENCODE_VERSION="$(cat VERSION)" LARPCODE_DESKTOP_DISTRIBUTION=1 bun run --cwd packages/cli build
bun run --cwd packages/desktop build
bun run script/fetch-installer-deps.ts
bun run script/fetch-electron.ts
bun run script/stage-installer.ts
```

The desktop build bundles the CLI; `script/stage-installer.ts` builds
`installer/dist/LarpCode-Setup.exe`. The version comes from [`VERSION`](./VERSION),
and the release tag must be `v` plus that version (for example `1.2.0` and
`v1.2.0`). For Linux/macOS targets, pass `--target=<target>` to the fetch script
and package with `bun run --cwd packages/desktop pack`. See
[`VENDOR.md`](./VENDOR.md) and `.github/workflows` for upstream tracking and CI
builds.

## 💬 Community

Questions, bug reports and feature requests are welcome.

[![Discord](https://img.shields.io/badge/Discord-join%20the%20community-5865F2?style=for-the-badge&logo=discord&logoColor=white)](https://discord.gg/CXXxz68BR5)
[![Issues](https://img.shields.io/github/issues/Tazmyan/LarpCode?style=for-the-badge&color=2EA44F&label=issues)](https://github.com/Tazmyan/LarpCode/issues)

## ⚖️ Legal notice and disclaimer

LarpCode is an independent community project. It is **not affiliated with,
endorsed by, or sponsored by** OpenCode, Anomaly, GitHub, or any AI
model provider. All product names, logos, and trademarks belong to their
respective owners.

LarpCode is provided **"as is"**, without warranty of any kind, express or
implied. You use LarpCode at your own risk, and you are responsible for
following the terms of service of any provider you connect and complying with
applicable law. LarpCode does not include or grant access to any AI account, API
key, or paid service. Third-party notices are in
[THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

The source code in this repository is available under the MIT License; see
[LICENSE](./LICENSE).

### Takedown and removal policy

If the OpenCode maintainers, a rights holder, or GitHub ask us to remove
material or disable a feature, we will do so promptly. Contact us through the
repository's issue tracker or Discord so we can resolve it.

## 🙏 Credits

LarpCode is based on **olliEcode**, which is itself built on OpenCode. Credit
for the original custom features and ideas goes to the olliEcode authors.

- OpenCode: <https://github.com/anomalyco/opencode>
- olliEcode: credit to the olliEcode project and its contributors

Third-party components and service notices are listed in
[THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

---

<div align="center">

**LarpCode** · Desktop for Windows, Linux & macOS 🪟🐧🍎 · Linux & Arch CLI 🐧🏹 · MIT licensed

[📥 Download](#-download) · [💬 Discord](https://discord.gg/CXXxz68BR5) · [🐛 Issues](https://github.com/Tazmyan/LarpCode/issues)

</div>
