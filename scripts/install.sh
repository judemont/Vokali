#!/usr/bin/env bash
#
# VOKALI INSTALLER — Linux and macOS.
#
#   curl -fsSL https://raw.githubusercontent.com/judemont/Vokali/main/scripts/install.sh | bash
#   ./scripts/install.sh                  # interactive, from a checkout
#   ./scripts/install.sh --yes            # take the defaults, no question
#   ./scripts/install.sh --uninstall      # remove what it installed
#
# What it does, in order: reads the latest GitHub release, picks the build for
# this machine, downloads it with a progress bar, then installs it the way the
# platform expects — an application entry with its icon, no build steps, no
# root unless the platform package was chosen on purpose.
#
# Linux, it offers two shapes of the same app:
#   * AppImage — lives in ~/.local/bin, owns its icon and its menu entry, and
#     the app updates itself (recommended);
#   * .deb     — a system package, needs sudo, shows up as "Vokali" everywhere,
#     but a system-owned binary cannot replace itself: no self-update.
#
# Written for bash 3.2 so macOS ships it (no associative arrays, no ${x,,}).
# Everything it says is in English, like the rest of the project.

set -eu
set -o pipefail

REPO="${VOKALI_REPO:-judemont/Vokali}"
API="${VOKALI_API_URL:-https://api.github.com}"
DEFAULT_METHOD=""
ASSUME_YES=0
DO_UNINSTALL=0
WANT_VERSION=""
PREFIX=""

# ── output ───────────────────────────────────────────────────────────────────

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  BOLD=$(tput bold 2>/dev/null || true)
  DIM=$(tput dim 2>/dev/null || true)
  RESET=$(tput sgr0 2>/dev/null || true)
  CYAN=$(tput setaf 6 2>/dev/null || true)
  GREEN=$(tput setaf 2 2>/dev/null || true)
  YELLOW=$(tput setaf 3 2>/dev/null || true)
  RED=$(tput setaf 1 2>/dev/null || true)
else
  BOLD="" DIM="" RESET="" CYAN="" GREEN="" YELLOW="" RED=""
fi

say() { printf '%s\n' "$*"; }
step() { printf '%s→%s %s\n' "$DIM" "$RESET" "$*"; }
ok() { printf '%s✓%s %s\n' "$GREEN" "$RESET" "$*"; }
warn() { printf '%s!%s %s\n' "$YELLOW" "$RESET" "$*" >&2; }
die() {
  printf '%s✗%s %s\n' "$RED" "$RESET" "$*" >&2
  exit 1
}

banner() {
  printf '\n%s%s  vokali %s%s\n' "$BOLD" "$CYAN" "$1" "$RESET"
  printf '  %sbring your music to life%s\n\n' "$DIM" "$RESET"
}

usage() {
  cat <<'EOF'
Install Vokali from its latest GitHub release.

Usage
  install.sh [options]

Options
  -y, --yes            take every default, ask nothing
      --version X.Y.Z  install that release instead of the latest
      --method M       appimage or deb (Linux); skip the menu
      --prefix DIR     install under DIR instead of ~/.local (Linux AppImage)
      --uninstall      remove an existing installation
  -h, --help           show this help

Environment
  VOKALI_REPO     GitHub repository (default: judemont/Vokali)
  VOKALI_API_URL  API base, for GitHub Enterprise or a local mock
  GITHUB_TOKEN    only needed while the repository is still private
  NO_COLOR        set to disable colours
EOF
}

# ── prompts ──────────────────────────────────────────────────────────────────
# Piped through `curl | bash`, stdin is the script itself: questions must be
# read from the terminal, or skipped when there is no terminal at all.

INPUT=""
if [ -t 0 ]; then
  INPUT="/dev/stdin"
elif [ -r /dev/tty ]; then
  INPUT="/dev/tty"
fi

ask() {
  question=$1
  fallback=$2
  if [ "$ASSUME_YES" = 1 ] || [ -z "$INPUT" ]; then
    printf '%s\n' "$fallback"
    return 0
  fi
  printf '%s ' "$question" >&2
  answer=""
  read -r answer <"$INPUT" || answer=""
  [ -z "$answer" ] && answer=$fallback
  printf '%s\n' "$answer"
}

# ask_choice <question> <default 1..n> <label>...
ask_choice() {
  question=$1
  default=$2
  shift 2
  if [ "$ASSUME_YES" = 1 ] || [ -z "$INPUT" ]; then
    printf '%s\n' "$default"
    return 0
  fi
  printf '\n' >&2
  i=1
  for label in "$@"; do
    printf '  %s%d)%s %s\n' "$CYAN" "$i" "$RESET" "$label" >&2
    i=$((i + 1))
  done
  printf '%s [%s]: ' "$question" "$default" >&2
  answer=""
  read -r answer <"$INPUT" || answer=""
  [ -z "$answer" ] && answer=$default
  case $answer in
    1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9) printf '%s\n' "$answer" ;;
    *) printf '%s\n' "$default" ;;
  esac
}

confirm() {
  reply=$(ask "$1 [Y/n]:" "y")
  case $reply in
    n | N | no | NO) return 1 ;;
    *) return 0 ;;
  esac
}

# ── platform ─────────────────────────────────────────────────────────────────

case "$(uname -s)" in
  Linux) OS=linux ;;
  Darwin) OS=macos ;;
  *)
    # Windows has its own installer in the release: this script stays Unix.
    die "unsupported system: $(uname -s). On Windows, download the .exe from the release page:
  https://github.com/$REPO/releases/latest"
    ;;

esac

case "$(uname -m)" in
  x86_64 | amd64) ARCH=x64 ;;
  arm64 | aarch64) ARCH=arm64 ;;
  *) die "unsupported architecture: $(uname -m)" ;;
esac

# The AppImage deliberately carries no WebKit (see scripts/package.mjs): it uses
# the one the distribution maintains, which is the only build where audio and
# glyph rendering behave. Say it now, not as a silent app that never opens.
check_webkit() {
  ldconfig -p 2>/dev/null | grep -q 'libwebkit2gtk-4\.1\.so' && return 0
  for dir in /usr/lib /usr/lib64 /usr/lib/x86_64-linux-gnu /usr/lib/aarch64-linux-gnu; do
    [ -e "$dir/libwebkit2gtk-4.1.so.0" ] && return 0
  done
  warn "your system is missing WebKit, which Vokali uses instead of bundling its own"
  say "  Debian/Ubuntu:  sudo apt install libwebkit2gtk-4.1-0"
  say "  Fedora:         sudo dnf install webkit2gtk4.1"
  say "  Arch:           sudo pacman -S webkit2gtk-4.1"
  say "  ${DIM}Vokali installs fine, but will not start until this package is there.${RESET}"
}

# Home directories, XDG-aware: a user who moved them must not be surprised.
DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"

# ── arguments ────────────────────────────────────────────────────────────────

while [ $# -gt 0 ]; do
  case $1 in
    -y | --yes) ASSUME_YES=1 ;;
    --uninstall) DO_UNINSTALL=1 ;;
    --version)
      WANT_VERSION=${2:-}
      [ -n "$WANT_VERSION" ] || die "--version needs a value"
      shift
      ;;
    --method)
      DEFAULT_METHOD=${2:-}
      [ -n "$DEFAULT_METHOD" ] || die "--method needs a value"
      shift
      ;;
    --prefix)
      PREFIX=${2:-}
      [ -n "$PREFIX" ] || die "--prefix needs a value"
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
  shift
done

case "$DEFAULT_METHOD" in
  "" | appimage | deb) ;;
  *) die "--method expects appimage or deb" ;;
esac

# Where things land — computed after the arguments, so --prefix is honoured.
if [ -n "$PREFIX" ]; then
  :
elif [ "$(id -u)" = 0 ]; then
  PREFIX="/usr/local"
else
  PREFIX="$HOME/.local"
fi
BIN_DIR="$PREFIX/bin"
APP_PATH="$BIN_DIR/vokali"
DESKTOP_DIR="$DATA_HOME/applications"
DESKTOP_FILE="$DESKTOP_DIR/vokali.desktop"
ICON_DIR="$DATA_HOME/vokali"
ICON_FILE="$ICON_DIR/vokali.png"

# ── uninstall ────────────────────────────────────────────────────────────────

if [ "$DO_UNINSTALL" = 1 ]; then
  banner "uninstall"
  removed=0
  if [ "$OS" = macos ]; then
    for app in /Applications/Vokali.app "$HOME/Applications/Vokali.app"; do
      if [ -d "$app" ]; then
        confirm "Remove $app?" || continue
        rm -rf "$app" && ok "removed $app" && removed=1
      fi
    done
  else
    if [ -e "$APP_PATH" ]; then
      confirm "Remove $APP_PATH?" && rm -f "$APP_PATH" && ok "removed $APP_PATH" && removed=1
    fi
    if [ -e "$DESKTOP_FILE" ]; then
      rm -f "$DESKTOP_FILE" && ok "removed $DESKTOP_FILE" && removed=1
    fi
    if [ -d "$ICON_DIR" ]; then
      rm -rf "$ICON_DIR" && ok "removed $ICON_DIR" && removed=1
    fi
    if command -v apt-get >/dev/null 2>&1 && command -v dpkg >/dev/null 2>&1; then
      if dpkg -s vokali >/dev/null 2>&1; then
        say ""
        warn "Vokali was also installed as a system package (.deb)."
        say "  remove it with: sudo apt-get remove vokali"
      fi
    fi
  fi
  [ "$removed" = 1 ] || say "Nothing to remove."
  exit 0
fi

# ── release ──────────────────────────────────────────────────────────────────

command -v curl >/dev/null 2>&1 || die "curl is required but not installed."

TMP=$(mktemp -d "${TMPDIR:-/tmp}/vokali-install.XXXXXX")
cleanup() { rm -rf "$TMP"; }
trap cleanup EXIT INT TERM

fetch_release() {
  if [ -n "$WANT_VERSION" ]; then
    tag="v$WANT_VERSION"
    case $WANT_VERSION in v*) tag=$WANT_VERSION ;; esac
    url="$API/repos/$REPO/releases/tags/$tag"
  else
    url="$API/repos/$REPO/releases/latest"
  fi

  auth=""
  token="${GITHUB_TOKEN:-${GH_TOKEN:-}}"
  [ -n "$token" ] && auth="Authorization: Bearer $token"

  if [ -n "$auth" ]; then
    status=$(curl -sS -o "$TMP/release.json" -w '%{http_code}' \
      -H "$auth" -H 'Accept: application/vnd.github+json' "$url" || true)
  else
    status=$(curl -sS -o "$TMP/release.json" -w '%{http_code}' \
      -H 'Accept: application/vnd.github+json' "$url" || true)
  fi

  case $status in
    200) ;;
    404)
      if [ -n "$WANT_VERSION" ]; then
        die "release $WANT_VERSION not found in $REPO"
      fi
      die "no release found in $REPO — has one been published yet?"
      ;;
    401 | 403)
      die "GitHub refused the request ($status).
  While $REPO is private, export a token first:  export GITHUB_TOKEN=<your token>"
      ;;
    000)
      die "could not reach $API — check your connection"
      ;;
    *) die "unexpected GitHub answer ($status) from $url" ;;
  esac
}

TAG=""
collect_assets() {
  TAG=$(grep -o '"tag_name":[[:space:]]*"[^"]*"' "$TMP/release.json" | head -1 |
    sed 's/.*"\([^"]*\)"$/\1/')
  grep -o '"browser_download_url":[[:space:]]*"[^"]*"' "$TMP/release.json" |
    sed 's/.*"\(http[^"]*\)"$/\1/' >"$TMP/assets.txt"
  [ -s "$TMP/assets.txt" ] || die "this release has no downloadable file"
}

# pick_asset <pattern>... — first asset whose name matches one of the patterns.
pick_asset() {
  for pattern in "$@"; do
    name=$(grep -i -- "$pattern\$" "$TMP/assets.txt" | head -1 || true)
    if [ -n "$name" ]; then
      printf '%s\n' "$name"
      return 0
    fi
  done
  return 1
}

download() {
  url=$1
  target=$2
  step "downloading $(basename "$url")"
  if [ "$ASSUME_YES" = 1 ] || [ ! -t 1 ]; then
    curl -fsSL -o "$target" "$url" || die "download failed"
  else
    curl -fL --progress-bar -o "$target" "$url" || die "download failed"
  fi
  [ -s "$target" ] || die "the downloaded file is empty"
}

# ── installers ───────────────────────────────────────────────────────────────

desktop_entry() {
  exec_line=$1
  mkdir -p "$DESKTOP_DIR"
  cat >"$DESKTOP_FILE" <<EOF
[Desktop Entry]
Type=Application
Name=Vokali
GenericName=Music visualizer
Comment=Bring your music to life.
Exec=$exec_line
Icon=${ICON_FILE}
Terminal=false
Categories=AudioVideo;Audio;Music;
Keywords=music;karaoke;lyrics;visualizer;youtube;party;
StartupWMClass=vokali
EOF
  chmod 644 "$DESKTOP_FILE"
  if command -v desktop-file-validate >/dev/null 2>&1; then
    desktop-file-validate "$DESKTOP_FILE" || warn "the menu entry has warnings"
  fi
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$DESKTOP_DIR" >/dev/null 2>&1 || true
  fi
  ok "menu entry $DESKTOP_FILE"
}

install_appimage() {
  asset=$(pick_asset "_amd64\.AppImage" "_x86_64\.AppImage" "_aarch64\.AppImage" "_arm64\.AppImage" "\.AppImage" 2>/dev/null || true)
  [ -n "$asset" ] || die "this release has no Linux AppImage"
  file="$TMP/vokali.AppImage"
  step "preparing the AppImage"
  download "$asset" "$file"

  mkdir -p "$BIN_DIR"
  if [ -e "$APP_PATH" ]; then
    step "replacing the previous install in $BIN_DIR"
  fi
  install -m 755 "$file" "$APP_PATH"
  ok "application $APP_PATH"

  # The AppImage carries its own icon: extract the largest PNG it holds. Its
  # embedded runtime unpacks squashfs without FUSE, so this cannot fail on a
  # machine that merely lacks libfuse2.
  step "extracting the icon"
  icon=""
  if (cd "$TMP" && "$APP_PATH" --appimage-extract '*.png' >/dev/null 2>&1); then
    # Root-level PNGs only (`*` does not cross a slash), biggest first: the
    # bundle puts the largest icon at the AppDir root.
    icon=$(find "$TMP/squashfs-root" -type f -name '*.png' -size +2k -printf '%s %p\n' 2>/dev/null |
      sort -rn | head -1 | cut -d' ' -f2- || true)
    if [ -z "$icon" ]; then
      icon=$(find "$TMP/squashfs-root" -type f -name '*.png' 2>/dev/null | head -1 || true)
    fi
  fi
  if [ -n "$icon" ]; then
    mkdir -p "$ICON_DIR"
    cp "$icon" "$ICON_FILE"
    ok "icon $ICON_FILE"
  else
    warn "could not extract the icon: the menu entry falls back to a theme icon"
  fi

  # Without FUSE the AppImage must unpack itself on every launch. Rare, but the
  # difference between "works" and "does nothing when clicked".
  exec_line="$APP_PATH %U"
  if [ ! -e /dev/fuse ]; then
    warn "no /dev/fuse on this system: the app will unpack itself at each launch"
    exec_line="env APPIMAGE_EXTRACT_AND_RUN=1 $APP_PATH %U"
  fi
  [ -n "$icon" ] || ICON_FILE="applications-multimedia"
  desktop_entry "$exec_line"
  check_webkit
}

install_deb() {
  asset=$(pick_asset "_amd64\.deb" "_x86_64\.deb" "_aarch64\.deb" "_arm64\.deb" "\.deb" 2>/dev/null || true)
  [ -n "$asset" ] || die "this release has no .deb for this architecture"
  command -v apt-get >/dev/null 2>&1 ||
    die "this system has no apt-get: pick the AppImage instead (--method appimage)"
  file="$TMP/$(basename "$asset")"
  download "$asset" "$file"
  step "installing the system package (sudo may ask for your password)"
  sudo apt-get install -y "$file" || die "apt-get refused the package"
  ok "installed as a system package"
  say ""
  say "  ${DIM}a .deb cannot replace itself: to update later, re-run this script.${RESET}"
}

install_macos() {
  dmg=$(pick_asset "\.dmg" 2>/dev/null || true)
  if [ -n "$dmg" ]; then
    file="$TMP/Vokali.dmg"
    download "$dmg" "$file"
    step "mounting the disk image"
    mount_point=$(hdiutil attach -nobrowse -readonly "$file" |
      grep -o '/Volumes/.*$' | head -1 || true)
    [ -n "$mount_point" ] || die "could not mount the disk image"
    app=$(find "$mount_point" -maxdepth 1 -name '*.app' | head -1 || true)
    [ -n "$app" ] || {
      hdiutil detach "$mount_point" >/dev/null 2>&1 || true
      die "no .app inside the disk image"
    }
    target=/Applications
    if [ ! -w "$target" ]; then
      target="$HOME/Applications"
      mkdir -p "$target"
    fi
    step "copying $(basename "$app") into $target"
    rm -rf "$target/$(basename "$app")"
    cp -R "$app" "$target/"
    hdiutil detach "$mount_point" >/dev/null 2>&1 || true
    # Downloaded files carry a quarantine flag: an app that was never "seen"
    # by Gatekeeper cannot start.
    xattr -dr com.apple.quarantine "$target/$(basename "$app")" 2>/dev/null || true
    ok "application $target/$(basename "$app")"
    return 0
  fi

  archive=$(pick_asset "\.app\.tar\.gz" 2>/dev/null || true)
  [ -n "$archive" ] || die "this release has no macOS build"
  file="$TMP/Vokali.app.tar.gz"
  download "$archive" "$file"
  step "unpacking"
  tar -xzf "$file" -C "$TMP"
  app=$(find "$TMP" -maxdepth 2 -name '*.app' | head -1 || true)
  [ -n "$app" ] || die "no .app in the archive"
  target=/Applications
  [ -w "$target" ] || {
    target="$HOME/Applications"
    mkdir -p "$target"
  }
  rm -rf "$target/$(basename "$app")"
  cp -R "$app" "$target/"
  xattr -dr com.apple.quarantine "$target/$(basename "$app")" 2>/dev/null || true
  ok "application $target/$(basename "$app")"
}

# ── run ──────────────────────────────────────────────────────────────────────

banner "installer"
say "  ${DIM}system${RESET}   $OS / $ARCH"
say "  ${DIM}source${RESET}   $REPO"
step "looking up the latest release"
fetch_release
collect_assets
say "  ${DIM}release${RESET}  $TAG"

case "$OS" in
  linux)
    has_appimage=0
    has_deb=0
    grep -qi '\.AppImage$' "$TMP/assets.txt" && has_appimage=1
    grep -qi '\.deb$' "$TMP/assets.txt" && has_deb=1
    if [ "$has_appimage" = 1 ] && [ "$has_deb" = 1 ]; then
      method=$DEFAULT_METHOD
      if [ -z "$method" ]; then
        choice=$(ask_choice "How should Vokali be installed?" 1 \
          "AppImage  — self-updating, no root, ~/.local/bin" \
          ".deb      — system package, needs sudo, no self-update")
        [ "$choice" = 2 ] && method=deb || method=appimage
      fi
    elif [ "$has_appimage" = 1 ]; then
      method=appimage
    elif [ "$has_deb" = 1 ]; then
      method=deb
    else
      die "this release has no Linux build"
    fi

    # Checked before asking: no point confirming an install this system cannot do.
    if [ "$method" = deb ] && ! command -v apt-get >/dev/null 2>&1; then
      die "this system has no apt-get: re-run and pick the AppImage"
    fi

    say ""
    if [ "$method" = deb ]; then
      say "  ${BOLD}Vokali $TAG${RESET} will be installed as a system package."
    else
      say "  ${BOLD}Vokali $TAG${RESET} will be installed in ${CYAN}$BIN_DIR${RESET},"
      say "  with its menu entry and icon."
    fi
    confirm "Continue?" || {
      say "Nothing done."
      exit 0
    }
    say ""
    if [ "$method" = deb ]; then install_deb; else install_appimage; fi

    case ":$PATH:" in
      *":$BIN_DIR:"*) ;;
      *) say ""
         warn "$BIN_DIR is not in your PATH — the menu entry works, the command does not."
         say "  add it with:  export PATH=\"$BIN_DIR:\$PATH\"" ;;
    esac
    ;;
  macos)
    say ""
    say "  ${BOLD}Vokali $TAG${RESET} will be installed in /Applications."
    confirm "Continue?" || {
      say "Nothing done."
      exit 0
    }
    say ""
    install_macos
    ;;
esac

say ""
ok "${GREEN}Vokali $TAG installed.${RESET}"
say ""
say "  ${DIM}launch it${RESET}   from your applications menu"
if [ "$OS" = linux ] && [ -x "$APP_PATH" ]; then
  say "  ${DIM}or type${RESET}     $APP_PATH"
fi
if [ -r "$0" ]; then
  say "  ${DIM}uninstall${RESET}   bash $0 --uninstall"
else
  say "  ${DIM}uninstall${RESET}   re-run the same command with --uninstall"
fi
say ""
