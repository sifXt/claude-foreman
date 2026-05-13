#!/usr/bin/env bash
# Claude Foreman installer
# - installs dependencies (bun install)
# - links the `foreman` CLI globally (bun link)
# - copies the foreman skill into ~/.claude/skills/foreman/
#
# Re-run safe.

set -euo pipefail

BLUE='\033[0;34m'
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
RED='\033[0;31m'
NC='\033[0m'

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$repo_root"

echo -e "${BLUE}==> Foreman installer${NC} (repo: $repo_root)"

# --- check bun ---
if ! command -v bun >/dev/null 2>&1; then
  echo -e "${RED}error:${NC} bun is required. Install: curl -fsSL https://bun.sh/install | bash"
  exit 1
fi
echo "bun: $(bun --version)"

# --- check claude CLI (for SDK auth fallback) ---
if ! command -v claude >/dev/null 2>&1; then
  echo -e "${YELLOW}warning:${NC} 'claude' CLI not found on PATH. Foreman uses your Claude Code login when ANTHROPIC_API_KEY is unset; without claude CLI, set ANTHROPIC_API_KEY in your environment."
fi

# --- install deps ---
echo -e "\n${BLUE}==> Installing dependencies${NC}"
bun install

# --- link foreman binary globally ---
echo -e "\n${BLUE}==> Linking 'foreman' command globally${NC}"
bun link 2>/dev/null || true
# Try both name variants (legacy "foreman", current "claude-foreman").
bun link claude-foreman 2>/dev/null || bun link foreman 2>/dev/null || true

if command -v foreman >/dev/null 2>&1; then
  echo -e "${GREEN}ok:${NC} 'foreman' is on PATH (-> $(command -v foreman))"
else
  echo -e "${YELLOW}note:${NC} 'foreman' is not on PATH yet."
  echo "      Add bun's global bin to your shell rc, e.g.:"
  echo "         export PATH=\"\$HOME/.bun/bin:\$PATH\""
  echo "      …or invoke directly: bun run $repo_root/src/cli.tsx \"<task>\""
fi

# --- install the Claude Code skill ---
SKILL_SRC="$repo_root/skills/foreman/SKILL.md"
SKILL_DST_DIR="$HOME/.claude/skills/foreman"
SKILL_DST="$SKILL_DST_DIR/SKILL.md"

echo -e "\n${BLUE}==> Installing Claude Code skill${NC}"
mkdir -p "$SKILL_DST_DIR"
if [[ -f "$SKILL_DST" ]] && ! cmp -s "$SKILL_SRC" "$SKILL_DST"; then
  echo "backing up existing skill -> $SKILL_DST.bak"
  cp "$SKILL_DST" "$SKILL_DST.bak"
fi
cp "$SKILL_SRC" "$SKILL_DST"
echo -e "${GREEN}ok:${NC} skill installed at $SKILL_DST"

cat <<EOF

${GREEN}Done.${NC}
Try it out:
  foreman --status                          # is the daemon up?
  foreman "your multi-part task"            # plan, run, open dashboard
  Or, from any Claude Code session:         "use foreman for ..."

Dashboard: http://127.0.0.1:7777
EOF
