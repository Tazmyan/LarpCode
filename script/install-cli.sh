#!/bin/sh
# LarpCode CLI installer for Linux (including Arch Linux) and macOS.
#
# Install or update only the command-line interface (no desktop app):
#   curl -fsSL https://github.com/Tazmyan/LarpCode/releases/latest/download/install-cli.sh | sh
#
# Install a specific release:
#   curl -fsSL https://github.com/Tazmyan/LarpCode/releases/latest/download/install-cli.sh | sh -s -- --version 1.1.0
#
# Install a local build:
#   ./install-cli.sh --binary ./packages/cli/dist-cli-linux/cli-linux-x64-baseline/bin/opencode
#
# Remove the CLI:
#   curl -fsSL https://github.com/Tazmyan/LarpCode/releases/latest/download/install-cli.sh | sh -s -- --uninstall
#
# The binary is installed to ~/.local/bin/larpcode by default. Set
# LARPCODE_INSTALL_DIR to install somewhere else. Arch users who prefer a
# pacman-managed install can build packaging/arch/PKGBUILD from a checkout
# instead; that copy is updated with pacman, not `larpcode upgrade`.
set -eu

repository="Tazmyan/LarpCode"
install_dir="${LARPCODE_INSTALL_DIR:-$HOME/.local/bin}"
executable="$install_dir/larpcode"
version=""
binary=""
uninstall=0

usage() {
  cat <<'EOF'
Usage: install-cli.sh [--version <x.y.z>] [--binary <path>] [--uninstall]

  --version <x.y.z>  Install a specific LarpCode release.
  --binary <path>    Install a locally built CLI binary.
  --uninstall        Remove the CLI installed by this script.
  -h, --help         Show this help.

Environment:
  LARPCODE_INSTALL_DIR  Install directory (default: ~/.local/bin).
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      [ $# -ge 2 ] || { echo "--version needs a value" >&2; exit 2; }
      version="${2#v}"
      shift 2
      ;;
    --binary)
      [ $# -ge 2 ] || { echo "--binary needs a path" >&2; exit 2; }
      binary="$2"
      shift 2
      ;;
    --uninstall)
      uninstall=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ "$uninstall" -eq 1 ]; then
  if [ -e "$executable" ]; then
    rm -f "$executable"
    echo "LarpCode CLI removed from $executable."
  else
    echo "No LarpCode CLI found at $executable."
  fi
  echo "Sessions and settings were kept. Remove ~/.local/share/opencode and ~/.config/opencode to delete them too."
  exit 0
fi

case "$(uname -s)" in
  Linux)
    case "$(uname -m)" in
      x86_64|amd64) platform="linux-x64" ;;
      aarch64|arm64) platform="linux-arm64" ;;
      *)
        echo "Unsupported Linux architecture: $(uname -m). LarpCode CLI supports x86_64 and aarch64." >&2
        exit 1
        ;;
    esac

    # The published Linux binary is a glibc build. On musl systems (Alpine) it
    # will not start, so say so up front instead of installing a broken command.
    if [ -e /etc/alpine-release ] || ldd --version 2>&1 | grep -qi musl; then
      echo "This build needs glibc; musl-based systems are not supported yet." >&2
      exit 1
    fi
    ;;
  Darwin)
    case "$(uname -m)" in
      x86_64|amd64) platform="darwin-x64" ;;
      arm64|aarch64) platform="darwin-arm64" ;;
      *)
        echo "Unsupported macOS architecture: $(uname -m). LarpCode CLI supports x86_64 and arm64." >&2
        exit 1
        ;;
    esac
    ;;
  *)
    echo "This installer is for Linux and macOS. On Windows use install-cli.ps1 instead." >&2
    exit 1
    ;;
esac

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    echo "sha256sum or shasum is required to verify the download." >&2
    return 1
  fi
}

download() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$2" "$1"
  else
    echo "curl or wget is required to download LarpCode." >&2
    return 1
  fi
}

# Stage next to the target and rename into place at the end. The compiled
# CLI is large, so avoid extra copies through a possibly small tmpfs /tmp.
# Renaming over a running executable is fine on Linux.
mkdir -p "$install_dir"
staged="$install_dir/.larpcode.new.$$"
manifest=""
trap 'rm -f "$staged" "$manifest"' EXIT INT TERM

installed_version=""
if [ -n "$binary" ]; then
  [ -f "$binary" ] || { echo "The local build was not found at $binary." >&2; exit 1; }
  echo "Installing LarpCode CLI from a local build..."
  cp "$binary" "$staged"
  chmod 755 "$staged"
  installed_version="$("$staged" --version 2>/dev/null | head -n 1)" || true
  [ -n "$installed_version" ] || {
    echo "The local build did not run. Rebuild it with 'bun run --cwd packages/cli build --single' and try again." >&2
    exit 1
  }
else
  if [ -n "$version" ]; then
    manifest_url="https://github.com/$repository/releases/download/v$version/cli.json"
  else
    manifest_url="https://github.com/$repository/releases/latest/download/cli.json"
  fi

  echo "Fetching LarpCode CLI release information..."
  manifest="$(mktemp "${TMPDIR:-/tmp}/larpcode-cli-manifest.XXXXXX")"
  download "$manifest_url" "$manifest"

  # cli.json is generated by script/release-assets.ts with a stable shape:
  #   { "version": "x.y.z", "assets": { "linux-x64": { "url": ..., "sha256": ... }, ... } }
  # Keys are `<os>-<arch>`: linux-x64, linux-arm64, darwin-x64, darwin-arm64.
  # Extract this platform's asset without depending on jq or python.
  installed_version="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$manifest" | head -n 1)"
  asset_block="$(awk -v key="\"$platform\"" '
    index($0, key) { found = 1 }
    found { print }
    found && /}/ { exit }
  ' "$manifest")"
  asset_url="$(printf '%s\n' "$asset_block" | sed -n 's/.*"url"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  asset_sha256="$(printf '%s\n' "$asset_block" | sed -n 's/.*"sha256"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"

  if [ -z "$installed_version" ] || [ -z "$asset_url" ] || [ -z "$asset_sha256" ]; then
    echo "LarpCode ${installed_version:-latest} has no CLI download for $platform." >&2
    echo "See https://github.com/$repository/releases for available downloads." >&2
    exit 1
  fi

  echo "Downloading LarpCode $installed_version CLI ($platform)..."
  download "$asset_url" "$staged"

  actual_sha256="$(sha256_of "$staged")"
  if [ "$actual_sha256" != "$asset_sha256" ]; then
    echo "The downloaded CLI did not match the published checksum. Download the release again." >&2
    exit 1
  fi
  chmod 755 "$staged"
fi

mv -f "$staged" "$executable"

echo ""
if [ -n "$binary" ]; then
  echo "$installed_version (local build) installed."
else
  echo "LarpCode $installed_version CLI installed."
fi
echo "  $executable"
echo ""

case ":$PATH:" in
  *":$install_dir:"*) ;;
  *)
    echo "$install_dir is not on your PATH yet. Add it, for example:"
    echo "  echo 'export PATH=\"$install_dir:\$PATH\"' >> ~/.profile"
    echo "Then open a new terminal."
    echo ""
    ;;
esac

echo "Run:"
echo "  larpcode --help"
echo ""
if [ -z "$binary" ]; then
  echo "The CLI checks this release feed for updates. Run 'larpcode upgrade' to install them."
fi
