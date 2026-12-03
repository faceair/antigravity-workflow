#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GEMINI_CONFIG_DIR="${GEMINI_CONFIG_DIR:-$HOME/.gemini/config}"
PLUGINS_DIR="$GEMINI_CONFIG_DIR/plugins"
SIDECARS_DIR="$GEMINI_CONFIG_DIR/sidecars"
PYTHON3_BIN="${PYTHON3_BIN:-$(command -v python3 || true)}"
CRON_TZ_VALUE="${CRON_TZ:-Asia/Shanghai}"

WITH_AUTOMATIONS=0
FORCE_AUTOMATIONS=0

usage() {
  cat <<EOF
Usage: ./install.sh [OPTIONS]

Install the workflow, memory, and learned-skills Antigravity plugins into:
  $PLUGINS_DIR

Options:
  --with-automations    Also install scheduled automation templates (memory-consolidate,
                        skills-maintain) into $SIDECARS_DIR
  --force-automations   Overwrite existing sidecar.json files when used with --with-automations
  --tz <IANA_TZ>        Timezone for scheduled automations (default: $CRON_TZ_VALUE)
  -h, --help            Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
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
echo ""
echo "Notes:"
echo "  - Plugins load automatically in Antigravity on the next turn."
echo "  - To customize the Codex reviewer model/effort/binary, edit:"
echo "      $PLUGINS_DIR/workflow/mcp_config.json"
