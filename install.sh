#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GEMINI_CONFIG_DIR="${GEMINI_CONFIG_DIR:-$HOME/.gemini/config}"
PLUGINS_DIR="$GEMINI_CONFIG_DIR/plugins"
SIDECARS_DIR="$GEMINI_CONFIG_DIR/sidecars"
PYTHON3_BIN="${PYTHON3_BIN:-$(command -v python3 || true)}"
export PATH="$HOME/.bun/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
BUN_BIN="${BUN_BIN:-$(command -v bun || true)}"
CARGO_BIN="${CARGO_BIN:-$(command -v cargo || true)}"
CRON_TZ_VALUE="${CRON_TZ:-Asia/Shanghai}"

WITH_AUTOMATIONS=0
FORCE_AUTOMATIONS=0
SKIP_OMP_RUNTIME=0
WITH_BROWSER_RELAY=0

usage() {
  cat <<EOF
Usage: ./install.sh [OPTIONS]

Install the workflow, memory, learned-skills, and omp-runtime Antigravity plugins into:
  $PLUGINS_DIR

Options:
  --with-browser-relay  Also stage the unpacked Chrome Relay extension and register its
                        Native Messaging host (~/.gemini/omp-runtime/browser-relay/)
  --skip-omp-runtime    Skip building and installing the omp-runtime plugin
  --with-automations    Also install scheduled automation templates (memory-consolidate,
                        skills-maintain) into $SIDECARS_DIR
  --force-automations   Overwrite existing sidecar.json files when used with --with-automations
  --tz <IANA_TZ>        Timezone for scheduled automations (default: $CRON_TZ_VALUE)
  -h, --help            Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --with-browser-relay)
      WITH_BROWSER_RELAY=1
      shift
      ;;
    --skip-omp-runtime)
      SKIP_OMP_RUNTIME=1
      shift
      ;;
    --with-automations)
      WITH_AUTOMATIONS=1
      shift
      ;;
    --force-automations)
      FORCE_AUTOMATIONS=1
      shift
      ;;
    --tz)
      CRON_TZ_VALUE="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ -z "$PYTHON3_BIN" ]]; then
  echo "Error: python3 not found in PATH." >&2
  exit 1
fi

mkdir -p "$PLUGINS_DIR"

echo "Installing workflow and memory plugins to $PLUGINS_DIR ..."
for plugin in workflow memory; do
  mkdir -p "$PLUGINS_DIR/$plugin"
  rsync -a --delete --exclude='__pycache__' --exclude='*.pyc' --exclude='.DS_Store' \
    "$REPO_DIR/plugins/$plugin/" "$PLUGINS_DIR/$plugin/"
  find "$PLUGINS_DIR/$plugin" -name '*.py' -exec chmod +x {} +
done

echo "Ensuring learned-skills plugin container (preserving any existing skills) ..."
mkdir -p "$PLUGINS_DIR/learned-skills/skills"
cp "$REPO_DIR/plugins/learned-skills/plugin.json" "$PLUGINS_DIR/learned-skills/plugin.json"

OMP_RUNTIME_INSTALLED=0
if [[ "$SKIP_OMP_RUNTIME" -eq 1 ]]; then
  echo "Skipping omp-runtime (--skip-omp-runtime)."
elif [[ -z "$BUN_BIN" || -z "$CARGO_BIN" ]]; then
  echo "Warning: skipping omp-runtime build because bun (${BUN_BIN:-missing}) or cargo (${CARGO_BIN:-missing}) was not found." >&2
else
  echo "Building runtime plugin (native desktop addon + Chrome Relay extension) ..."
  OMP_SRC="$REPO_DIR/plugins/runtime"
  (
    cd "$OMP_SRC"
    "$BUN_BIN" install --offline >/dev/null 2>&1 || "$BUN_BIN" install
    "$CARGO_BIN" build --release --offline --manifest-path native/Cargo.toml >/dev/null 2>&1 || \
      "$CARGO_BIN" build --release --manifest-path native/Cargo.toml

    case "$(uname -s)" in
      Darwin) NATIVE_LIB="native/target/release/libomp_desktop_natives.dylib" ;;
      Linux)  NATIVE_LIB="native/target/release/libomp_desktop_natives.so" ;;
      *)      NATIVE_LIB="native/target/release/omp_desktop_natives.dll" ;;
    esac
    cp -f "$NATIVE_LIB" "native/omp_desktop_natives.node"
    "$BUN_BIN" scripts/build-relay-extension.ts
  )

  # Remove legacy omp-runtime plugin directory if present so Antigravity does not load duplicate MCP servers.
  if [[ -d "$PLUGINS_DIR/omp-runtime" ]]; then
    rm -rf "$PLUGINS_DIR/omp-runtime"
  fi

  echo "Installing runtime plugin to $PLUGINS_DIR/runtime ..."
  mkdir -p "$PLUGINS_DIR/runtime"
  rsync -a --delete \
    --exclude='__pycache__' \
    --exclude='*.pyc' \
    --exclude='.DS_Store' \
    --exclude='node_modules' \
    --exclude='test' \
    --exclude='native/target' \
    --exclude='native/src' \
    --exclude='native/Cargo.toml' \
    --exclude='native/Cargo.lock' \
    --exclude='native/build.rs' \
    --exclude='browser-relay-extension/src' \
    "$OMP_SRC/" "$PLUGINS_DIR/runtime/"

  cp -f "$REPO_DIR/THIRD-PARTY-NOTICES.md" "$PLUGINS_DIR/runtime/THIRD-PARTY-NOTICES.md"
  find "$PLUGINS_DIR/runtime" -name '*.py' -exec chmod +x {} +
  chmod +x "$PLUGINS_DIR/runtime/src/mcp-server.ts"
  (
    cd "$PLUGINS_DIR/runtime"
    "$BUN_BIN" install --offline --production >/dev/null 2>&1 || "$BUN_BIN" install --production
  )
  OMP_RUNTIME_INSTALLED=1

  if [[ "$WITH_BROWSER_RELAY" -eq 1 ]]; then
    echo "Registering Chrome Relay Native Messaging host ..."
    (
      cd "$PLUGINS_DIR/runtime"
      "$BUN_BIN" -e '
        import { installBrowserRelay } from "./src/browser/relay/install.ts";
        const stateDir = process.env.OMP_RUNTIME_STATE_DIR || `${process.env.HOME}/.gemini/omp-runtime`;
        const res = await installBrowserRelay({ stateDir, pluginRoot: process.cwd() });
        console.log(res.instructions);
      '
    )
  fi
fi

if [[ "$WITH_AUTOMATIONS" -eq 1 ]]; then
  echo "Installing scheduled automation templates to $SIDECARS_DIR (TZ=$CRON_TZ_VALUE) ..."
  for id in memory-consolidate skills-maintain; do
    target_dir="$SIDECARS_DIR/$id"
    target_file="$target_dir/sidecar.json"
    if [[ -f "$target_file" && "$FORCE_AUTOMATIONS" -ne 1 ]]; then
      echo "  [skip] $target_file already exists (pass --force-automations to overwrite)"
      continue
    fi
    mkdir -p "$target_dir"
    "$PYTHON3_BIN" - "$REPO_DIR/automations/$id.sidecar.json" "$target_file" "$HOME" "$PYTHON3_BIN" "$CRON_TZ_VALUE" <<'PY'
import sys
from pathlib import Path

src, dst, home, pybin, tz = sys.argv[1:6]
text = Path(src).read_text(encoding="utf-8")
text = text.replace("__HOME__", home).replace("__PYTHON3__", pybin).replace("__TZ__", tz)
Path(dst).write_text(text, encoding="utf-8")
PY
    echo "  [ok]   $target_file"
  done
  echo ""
  echo "Reminder: Open Antigravity's Automations dashboard to review permissions and enable"
  echo "          'Memory Consolidate' and 'Skills Maintain'."
fi

echo ""
echo "Done! Installed plugins:"
echo "  - $PLUGINS_DIR/workflow"
echo "  - $PLUGINS_DIR/memory"
echo "  - $PLUGINS_DIR/learned-skills"
if [[ "$OMP_RUNTIME_INSTALLED" -eq 1 ]]; then
  echo "  - $PLUGINS_DIR/runtime"
fi
echo ""
echo "Notes:"
echo "  - Plugins load automatically in Antigravity on the next turn."
echo "  - To customize the Codex reviewer model/effort/binary, edit:"
echo "      $PLUGINS_DIR/workflow/mcp_config.json"
if [[ "$OMP_RUNTIME_INSTALLED" -eq 1 && "$WITH_BROWSER_RELAY" -eq 0 ]]; then
  echo "  - To set up the Chrome Relay extension for real-Chrome browser automation, run:"
  echo "      ./install.sh --with-browser-relay"
fi
