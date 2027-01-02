#!/usr/bin/env python3
"""Claude Code UserPromptSubmit hook: when a prompt asks to model, reverse-engineer,
verify, or make a record-first change with Contour, print contour.md so Claude Code
adds it to the context before the contour-reverse, contour-verify or
contour-workshop skill runs. Silent otherwise; loads
the spec once per session. Ported from skills/.kiro/hooks/contour-autoload-spec.json.
"""
import sys, os, json, re

# Resolve the project root (Claude Code exports CLAUDE_PROJECT_DIR to hooks)
root = os.environ.get("CLAUDE_PROJECT_DIR") or os.getcwd()

# Read the prompt payload from stdin (UserPromptSubmit provides JSON on stdin)
raw = sys.stdin.read() if not sys.stdin.isatty() else ""
prompt = ""
if raw.strip():
    try:
        data = json.loads(raw)
        # Try common field names for the user's prompt text
        for k in ("prompt", "userPrompt", "message", "text", "input"):
            v = data.get(k) if isinstance(data, dict) else None
            if isinstance(v, str) and v:
                prompt = v
                break
        if not prompt and isinstance(data, dict):
            prompt = json.dumps(data)
    except Exception:
        prompt = raw

text = prompt.lower()

# Only fire for Contour reverse/verify/workshop intent.
if "contour" not in text:
    sys.exit(0)

intent = ("analyze", "analyse", "verify", "audit", "check", "reconcile",
          "model", "extract", "reverse", "document", "record", "spec",
          "requirement", "guardrail", "cyclomatic", "branch",
          "workshop", "change", "propagat", "amend", "extend", "feature",
          "implement", "redesign", "delta")
if not any(w in text for w in intent):
    sys.exit(0)

# Load the spec once per session (guard file in temp, keyed by session_id).
session = ""
try:
    session = json.loads(raw).get("session_id", "") if raw.strip() else ""
except Exception:
    pass
guard = os.path.join(os.environ.get("TMPDIR", "/tmp"),
                     "claude_contour_spec_loaded_" + re.sub(r"[^A-Za-z0-9_-]", "", session or "default"))
if os.path.exists(guard):
    sys.exit(0)

# Find a local copy of the spec, first match wins: the project root, the hook's own
# folder, then each installed skill's references/ folder and the skill folder itself
# (.claude/skills, and .agents/skills where `npx skills add` puts them).
import glob
hook_dir = os.path.dirname(os.path.abspath(__file__))
skills_dir = os.path.join(os.path.dirname(hook_dir), "skills")
candidates = [os.path.join(root, "contour.md"), os.path.join(hook_dir, "contour.md")]
for skill in sorted(glob.glob(os.path.join(skills_dir, "*")) + glob.glob(os.path.join(root, ".agents", "skills", "*"))):
    candidates += [os.path.join(skill, "references", "contour.md"), os.path.join(skill, "contour.md")]
spec_path = next((c for c in candidates if os.path.isfile(c)), None)
if not spec_path:
    print("The request relates to the Contour framework, but no local contour.md was found "
          "(looked in the project root, the hook folder, and each skill's references/ and folder). "
          "Place a copy in one of them so the framework spec can be loaded.")
    sys.exit(0)

try:
    with open(spec_path, "r", encoding="utf-8") as f:
        spec = f.read()
except Exception:
    sys.exit(0)

try:
    open(guard, "w").close()
except Exception:
    pass

print("The request relates to the Contour framework. Before applying the "
      "contour-reverse, contour-verify or contour-workshop skill, use the "
      "framework spec below "
      "(contour.md, Contour v0.7) as the normative reference: the seven "
      "elements, nine relationship verbs (the Component-to-Component one spelled "
      "depends-on), the two zoom levels (Context view and Functionality view), "
      "Interfaces that declare no owning Component and serve one caller (an Actor "
      "or the reserved word System), Section 3.6 Requirements, Guardrails and Bundles "
      "(enforced, not declarative; what binds an element is its effective set), and Section 3.7 One Model, Two Directions "
      "(contradiction vs gap, rationale on Components and Interfaces, Actor uses "
      "equals what serving Interfaces expose, and the half-open Neighbour block). "
      "The record shape is defined in contour.schema.json (local YAML) and the "
      "contour-engine MCP tools; when no MCP engine is available, contour-check.py "
      "in the repo runs the Section 3.3 contradictions and Section 3.7 gaps over a "
      "local YAML model and exits non-zero only on contradictions; --bundles names the folder of global Bundles.\n")
print("===== BEGIN contour.md =====")
print(spec)
print("===== END contour.md =====")
