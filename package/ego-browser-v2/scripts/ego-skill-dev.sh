#!/usr/bin/env bash
# Load the ego-browser SDK and Skill from a local ego-lite checkout into the
# installed ego lite (macOS), to try changes in a real browser and agent.
#
#   ego-skill-dev install [checkout]   build and install (default: current checkout)
#   ego-skill-dev status               what ego lite and the agents load now
#   ego-skill-dev restore              go back to what the app ships
#
# install builds package/ego-browser-v2 and copies dist/out/ (SDK + usage guide)
# into ego lite's debug SDK directory, which every new `ego-browser nodejs` /
# `ego-browser skill` call loads instead of the bundled SDK, and points the
# app-managed entry Skill links (~/.claude, ~/.agents, ~/.codex skills/ego-browser) at
# this build's copy of skills/ego-browser/. Start a new agent conversation
# afterwards: a running one keeps the Skill it already read.
set -euo pipefail

DEBUG_DIR="$HOME/Library/Application Support/Citro Labs/debug"
EGO_SHARE="$HOME/.local/share/ego"
APP_ENTRY="$EGO_SHARE/ego-skills"
DEV_ENTRY="$HOME/.local/share/ego-skill-dev/ego-browser"
MUTATION_LOCK="$HOME/.local/share/ego-skill-dev/.mutation-lock"
AGENT_LINKS=("$HOME/.claude/skills/ego-browser" "$HOME/.agents/skills/ego-browser" "$HOME/.codex/skills/ego-browser")
MARKER=".ego-skill-dev"
# The CLI of the ego lite version that is running; PATH's ego-browser may
# drive ego.app instead.
CLI="$EGO_SHARE/active_version_dir/Helpers/ego-browser"

die() { echo "ego-skill-dev: $*" >&2; exit 1; }

usage() { sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

guide_head() {
  [ -x "$CLI" ] || { echo "  (ego lite CLI not found at $CLI)"; return; }
  "$CLI" skill 2>&1 | head -2 | sed 's/^/  /' || true
}

lock_mutation() {
  local parent
  parent=$(dirname "$MUTATION_LOCK")
  [ ! -L "$parent" ] || die "refusing to lock a symlinked dev directory: $parent"
  mkdir -p "$parent"
  mkdir "$MUTATION_LOCK" 2>/dev/null ||
    die "another install or restore holds $MUTATION_LOCK (if interrupted, remove it only after confirming the operation stopped)"
  trap 'rmdir "$MUTATION_LOCK"' EXIT
  trap 'exit 1' HUP INT TERM
}

install() (
  local repo=""
  while [ $# -gt 0 ]; do
    case "$1" in
      -h|--help) usage ;;
      -*) die "unknown option $1" ;;
      *) repo="$1" ;;
    esac
    shift
  done
  repo=$(git -C "${repo:-$PWD}" rev-parse --show-toplevel 2>/dev/null) \
    || die "not inside an ego-lite checkout: ${repo:-$PWD}"
  local pkg="$repo/package/ego-browser-v2"
  [ -f "$pkg/package.json" ] || die "$repo has no package/ego-browser-v2"
  lock_mutation

  if [ -L "$DEV_ENTRY" ] || [ -L "$(dirname "$DEV_ENTRY")" ] || [ -L "$DEV_ENTRY/$MARKER" ]; then
    die "refusing to synchronize a symlinked dev Skill: $DEV_ENTRY"
  fi
  if [ -e "$DEV_ENTRY" ] && { [ ! -d "$DEV_ENTRY" ] || [ ! -f "$DEV_ENTRY/$MARKER" ]; }; then
    die "refusing to overwrite an unmarked dev Skill: $DEV_ENTRY"
  fi
  if [ -L "$DEBUG_DIR" ] || [ -L "$DEBUG_DIR/$MARKER" ]; then
    die "refusing to synchronize a symlinked debug SDK: $DEBUG_DIR"
  fi

  echo "Building $pkg"
  local log
  log=$(mktemp)
  if ! (cd "$pkg" && { [ -d node_modules ] || npm install --silent; } && npm run --silent build) >"$log" 2>&1; then
    cat "$log" >&2
    rm -f "$log"
    die "build failed"
  fi
  rm -f "$log"
  [ -f "$pkg/dist/out/index.js" ] || die "build produced no dist/out/index.js"

  local sdk_stage="" skill_stage="" backup="" committed=false
  local -a changed_links=()
  # Stage next to each destination so moving the finished copy into place
  # never falls back to a potentially partial cross-filesystem copy.
  restore_stage() {
    local stage="$1" destination="$2"
    [ -n "$stage" ] || return 0
    if [ "$committed" = false ]; then
      # If publish moved new/ out, first move it aside before restoring old/.
      if [ ! -e "$stage/new" ] && [ -e "$destination" ] &&
        { [ -e "$stage/old" ] || [ -e "$stage/ready" ]; }; then
        mv "$destination" "$stage/new" || return 1
      fi
      if [ -e "$stage/old" ]; then
        mv "$stage/old" "$destination" || return 1
      fi
    fi
    rm -rf "$stage"
  }
  finish_install() {
    local status=$? link
    trap - EXIT
    if [ "$committed" = false ]; then
      for link in ${changed_links[@]+"${changed_links[@]}"}; do
        # A failed ln may leave no link. Don't replace a custom destination
        # if another process changed it during the install.
        if { [ ! -e "$link" ] && [ ! -L "$link" ]; } ||
          { [ -L "$link" ] && [ "$(readlink "$link")" = "$DEV_ENTRY" ]; }; then
          ln -sfn "$APP_ENTRY" "$link" ||
            { echo "Could not restore Skill link: $link" >&2; status=1; }
        fi
      done
      if [ -n "$backup" ] && [ -e "$backup" ] && [ ! -e "$sdk_stage/old" ]; then
        mv "$backup" "$sdk_stage/old" ||
          { echo "Recovery copy retained at $backup" >&2; status=1; }
      fi
    fi
    restore_stage "$skill_stage" "$DEV_ENTRY" ||
      { echo "Recovery copy retained at $skill_stage" >&2; status=1; }
    restore_stage "$sdk_stage" "$DEBUG_DIR" ||
      { echo "Recovery copy retained at $sdk_stage" >&2; status=1; }
    rmdir "$MUTATION_LOCK" || status=1
    exit "$status"
  }
  trap finish_install EXIT
  trap 'exit 1' HUP INT TERM
  mkdir -p "$(dirname "$DEBUG_DIR")" "$(dirname "$DEV_ENTRY")"
  sdk_stage=$(mktemp -d "$DEBUG_DIR.stage.XXXXXX")
  skill_stage=$(mktemp -d "$DEV_ENTRY.stage.XXXXXX")
  mkdir "$sdk_stage/new" "$skill_stage/new"
  rsync -a --delete --exclude "$MARKER" "$pkg/dist/out/" "$sdk_stage/new/"
  rsync -a --delete --exclude "$MARKER" "$pkg/dist/out/agent-skills/ego-browser/" "$skill_stage/new/"
  [ -f "$sdk_stage/new/index.js" ] && [ -f "$skill_stage/new/SKILL.md" ] ||
    die "build produced an incomplete SDK or entry Skill"

  if [ -e "$DEBUG_DIR" ] && [ ! -f "$DEBUG_DIR/$MARKER" ]; then
    local backup_candidate="$DEBUG_DIR.bak-$(date +%Y%m%d-%H%M%S)"
    [ ! -e "$backup_candidate" ] && [ ! -L "$backup_candidate" ] ||
      die "backup already exists: $backup_candidate"
    backup="$backup_candidate"
  fi
  local branch commit
  branch=$(git -C "$repo" branch --show-current)
  commit=$(git -C "$repo" rev-parse --short HEAD)
  local dirty=""
  [ -z "$(git -C "$repo" status --porcelain -- package/ego-browser-v2 skills/ego-browser)" ] || dirty=" +uncommitted changes"
  printf 'repo=%s\nbranch=%s\ncommit=%s%s\ninstalled=%s\n' \
    "$repo" "$branch" "$commit" "$dirty" "$(date '+%Y-%m-%d %H:%M:%S')" > "$sdk_stage/new/$MARKER"
  cp "$sdk_stage/new/$MARKER" "$skill_stage/new/$MARKER"
  : > "$sdk_stage/ready"
  : > "$skill_stage/ready"
  if [ -e "$DEBUG_DIR" ]; then mv "$DEBUG_DIR" "$sdk_stage/old"; fi
  if [ -e "$DEV_ENTRY" ]; then mv "$DEV_ENTRY" "$skill_stage/old"; fi
  mv "$sdk_stage/new" "$DEBUG_DIR"
  mv "$skill_stage/new" "$DEV_ENTRY"
  # The app's entry Skill lives inside the signed app bundle, so the agents'
  # links are pointed at a copy instead of writing into the bundle.
  for link in "${AGENT_LINKS[@]}"; do
    if [ ! -L "$link" ]; then
      echo "  skip $link: not an app-managed Skill link"
      continue
    fi
    case "$(readlink "$link")" in
      "$APP_ENTRY")
        changed_links+=("$link")
        ln -sfn "$DEV_ENTRY" "$link"
        ;;
      "$DEV_ENTRY") ;;
      *) echo "  skip $link: custom Skill link" ;;
    esac
  done
  if [ -n "$backup" ]; then
    mv "$sdk_stage/old" "$backup"
  fi
  committed=true
  [ -z "$backup" ] || echo "Moved the existing debug SDK to $backup"
  echo "Installed SDK and usage guide from $branch@$commit$dirty"
  echo "Development entry Skill: $DEV_ENTRY"

  echo "ego-browser skill now prints:"
  guide_head
  echo "Start a new agent conversation to use it."
)

status() {
  echo "Debug SDK: $DEBUG_DIR"
  if [ -f "$DEBUG_DIR/$MARKER" ]; then
    sed 's/^/  /' "$DEBUG_DIR/$MARKER"
  elif [ -e "$DEBUG_DIR/index.js" ]; then
    echo "  present, not installed by this script"
  else
    echo "  none: ego lite uses its bundled SDK"
  fi
  echo "Entry Skill links:"
  for link in "${AGENT_LINKS[@]}"; do
    if [ -L "$link" ]; then echo "  $link -> $(readlink "$link")"
    elif [ -e "$link" ]; then echo "  $link (directory)"
    else echo "  $link (missing)"; fi
  done
  echo "ego-browser skill prints:"
  guide_head
}

restore() (
  lock_mutation
  if [ ! -L "$DEBUG_DIR" ] && [ ! -L "$DEBUG_DIR/$MARKER" ] && [ -f "$DEBUG_DIR/$MARKER" ]; then
    rm -rf "$DEBUG_DIR"
    echo "Removed the debug SDK; ego lite uses its bundled SDK again"
  elif [ -e "$DEBUG_DIR" ]; then
    echo "Left $DEBUG_DIR alone: this script did not install it"
  fi
  for link in "${AGENT_LINKS[@]}"; do
    if [ -L "$link" ] && [ "$(readlink "$link")" = "$DEV_ENTRY" ]; then
      ln -sfn "$APP_ENTRY" "$link"
      echo "Pointed $link back at $APP_ENTRY"
    fi
  done
  echo "ego-browser skill now prints:"
  guide_head
)

case "${1:-}" in
  install) shift; install "$@" ;;
  status) status ;;
  restore) restore ;;
  -h|--help|help) usage ;;
  *) usage 1 >&2 ;;
esac
