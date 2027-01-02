#!/bin/sh
# Checks the Contour preset against a real OpenSpec: that it links, that its rules and actions reach a
# change, and that the worked example in example/openspec is valid. Needs Node.js and network access.
#
#   presets/check.sh [openspec-version]
set -eu
version=${1:-2.5.0}
repo=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# OpenSpec keeps settings and skills in the home folder; leave the real one alone.
npm install --silent --no-audit --no-fund --prefix "$work/tool" "@fission-ai/openspec@$version"
openspec() { HOME="$work/home" OPENSPEC_TELEMETRY=0 CI=1 "$work/tool/node_modules/.bin/openspec" "$@"; }
mkdir -p "$work/home" "$work/project"

# has <what> <expected text> <actual text>
has() { case "$3" in *"$2"*) echo "ok: $1" ;; *) echo "FAILED: $1 (no \"$2\")"; printf '%s\n' "$3"; exit 1 ;; esac; }

cd "$work/project"
openspec init --tools none . >/dev/null
openspec preset add contour "$repo" >/dev/null
openspec new change demo >/dev/null 2>&1
has "the proposal asks for the Contour record section" "## Contour record" "$(openspec instructions proposal --change demo 2>/dev/null)"
has "specs name a Contour Function" "Contour: <Function name>" "$(openspec instructions specs --change demo 2>/dev/null)"
for pair in change.create.before:contour-scope change.apply.before:contour-commit-record \
            change.apply.completed:contour-verify change.archive.before:contour-close-record; do
  has "${pair#*:} runs at ${pair%%:*}" "${pair#*:} (auto)" "$(openspec lifecycle actions --at "${pair%%:*}")"
done

cd "$repo/example"
openspec validate --changes --strict
