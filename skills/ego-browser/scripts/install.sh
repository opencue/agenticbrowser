#!/bin/sh
# Install ego-browser (this port, on Linux and macOS).
#
# Replaces upstream's macOS installer: there is no .dmg to mount here. This
# builds the unmodified upstream v2 runtime in package/ego-browser-v2, then links the
# Linux CDP shim from package/ego-linux onto PATH as `ego-browser`.

set -eu

BIN_DIR="${EGO_LINUX_BIN_DIR:-$HOME/.local/bin}"
LINK_PATH="$BIN_DIR/ego-browser"
MCP_LINK_PATH="$BIN_DIR/ego-browser-mcp"
# Keep in sync with browserBinaryCandidates() in package/ego-linux/src/platform.mjs.
CHROME_CANDIDATES="google-chrome google-chrome-stable chromium chromium-browser brave-browser microsoft-edge"

log() { printf '%s\n' "$*" >&2; }
die() {
	log "error: $*"
	exit 1
}

os=$(uname -s)
case "$os" in
Linux | Darwin) ;;
*) die "this script installs on Linux and macOS; on Windows use install-windows.ps1" ;;
esac

# The script lives at <repo>/skills/ego-browser/scripts/install.sh.
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(CDPATH= cd -- "$script_dir/../../.." && pwd)
harness_dir="$repo_root/package/ego-browser-v2"
port_dir="$repo_root/package/ego-linux"
shim_bin="$repo_root/package/ego-linux/bin/ego-browser.mjs"
mcp_bin="$repo_root/package/ego-linux/bin/ego-browser-mcp.mjs"

[ -f "$harness_dir/package.json" ] ||
	die "cannot find the harness at $harness_dir — run this from a checkout of the fork"
[ -f "$shim_bin" ] ||
	die "cannot find the Linux shim at $shim_bin — this checkout looks like upstream, not the Linux fork"
[ -f "$mcp_bin" ] ||
	die "cannot find the MCP server at $mcp_bin — this checkout is incomplete"

command -v node >/dev/null 2>&1 || die "node is required (>= 22) but was not found on PATH"
node_major=$(node -p 'process.versions.node.split(".")[0]')
[ "$node_major" -ge 22 ] || die "node >= 22 is required; found $(node -v)"

# The port drives a stock browser over CDP, so one of these must exist.
found_chrome=""
if [ -n "${EGO_LINUX_CHROME:-}" ] && [ -x "$EGO_LINUX_CHROME" ]; then
	found_chrome="$EGO_LINUX_CHROME"
elif [ "$os" = "Darwin" ]; then
	# Mac browsers are app bundles, never on PATH; the port knows where they live.
	CHROME_CANDIDATES="the Applications folders"
	found_chrome=$(cd "$port_dir" && node -e 'import("./src/platform.mjs").then((p) => p.resolveBrowserBinary()).then(console.log, () => process.exit(1))') || found_chrome=""
else
	for candidate in $CHROME_CANDIDATES; do
		if command -v "$candidate" >/dev/null 2>&1; then
			found_chrome=$(command -v "$candidate")
			break
		fi
	done
fi
[ -n "$found_chrome" ] ||
	die "no Chrome/Chromium/Brave/Edge found (looked for: $CHROME_CANDIDATES). Install one, or set EGO_LINUX_CHROME to an absolute path."
log "Using browser: $found_chrome"

if [ "$os" = "Linux" ] && [ -n "${DISPLAY:-}" ] && ! command -v xdotool >/dev/null 2>&1; then
	log "warning: xdotool is not installed. Background browsing still works, but explicit human-action focus may report raise-failed."
	log "         Install xdotool to let an explicitly requested bringToFront focus the managed browser without opening a second window."
fi
if { [ "${XDG_SESSION_TYPE:-}" = "wayland" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; } && ! command -v ydotool >/dev/null 2>&1; then
	log "warning: ydotool is not installed. Background browsing still works, but GNOME Wayland may not return focus after Chrome raises itself."
	log "         Install ydotool and run ydotoold to let the focus guard return to a native Wayland application."
fi

# CI=true is required, not cosmetic: the harness's prepare script runs
# `lefthook install`, which fails on any machine with a global core.hooksPath.
log "Building the v2 runtime in $harness_dir ..."
(cd "$harness_dir" && CI=true npm ci && CI=true npm run build) ||
	die "v2 runtime build failed"
log "Installing MCP runtime dependencies in $port_dir ..."
(cd "$port_dir" && CI=true npm ci --omit=dev --ignore-scripts) ||
	die "MCP dependency install failed"

mkdir -p "$BIN_DIR"
chmod +x "$shim_bin" "$mcp_bin"
ln -sf "$shim_bin" "$LINK_PATH"
log "Linked $LINK_PATH -> $shim_bin"
ln -sf "$mcp_bin" "$MCP_LINK_PATH"
log "Linked $MCP_LINK_PATH -> $mcp_bin"

case ":$PATH:" in
*":$BIN_DIR:"*) ;;
*) log "warning: $BIN_DIR is not on PATH. Add it, or run: export PATH=\"$BIN_DIR:\$PATH\"" ;;
esac

log "Running installation diagnostics ..."
"$LINK_PATH" --doctor || {
	log "warning: ego-browser --doctor reported a problem. The install itself succeeded."
	log "         Common causes: Chrome not found, display not set, or a 5-second startup timeout."
	log "         Re-run 'ego-browser --doctor' manually after adjusting your environment."
}

log ""
log "ego-browser and ego-browser-mcp are installed. Optional onboarding commands (not run automatically):"
log "  ego-browser --import-chrome-profile    inherit your real logins"
[ "$os" = "Darwin" ] || log "  ego-browser --install-desktop-entry    add an app launcher icon"
log "  ego-browser connect haszno             sign in to haszno.com with your own account"
log "MCP hosts can launch: ego-browser-mcp"
