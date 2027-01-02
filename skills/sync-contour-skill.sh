#!/bin/sh
# Copies the framework files into the `contour` skill, so that installing the skills brings them along.
# Run it after changing contour.md, contour.schema.json, skills/contour-check.py or bundles/; CI fails
# when the copies are out of date.
set -eu
cd "$(dirname "$0")/.."
skill=skills/.agents/skills/contour
rm -rf "$skill/references" "$skill/scripts" "$skill/bundles"
mkdir -p "$skill/references" "$skill/scripts" "$skill/bundles"
cp contour.md contour.schema.json "$skill/references/"
cp skills/contour-check.py "$skill/scripts/"
cp bundles/* "$skill/bundles/"
