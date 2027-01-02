---
name: contour
description: >
  The Contour framework reference: the specification (contour.md), the JSON
  Schema, the reference checker and the generic global Bundles (OWASP, PCI DSS,
  GDPR, DDD, Hexagonal, Modular Monolith). Use to answer questions about Contour
  itself, to read or hand-edit a Contour YAML model, or to check one for
  contradictions and gaps. The contour-reverse, contour-verify and
  contour-workshop skills read their reference files from here; use those to
  model a codebase, check code against a record, or carry a change into code.
---

# Contour

Contour models a software system's architecture as a small, business-readable
record: seven element types, nine relationship verbs, and the Requirements,
Guardrails and Bundles that bind them. This skill holds the files the other
Contour skills rely on. Paths are relative to this folder:

| File | What it is |
|---|---|
| `references/contour.md` | The specification, and the authority on what a record means |
| `references/contour.schema.json` | The shape of a model written as YAML or JSON |
| `scripts/contour-check.py` | The checker: needs Python 3 with PyYAML |
| `bundles/` | The global Bundles; `bundles/README.md` says what to attach each one to |

Read `references/contour.md` before you explain, write or change a record. It is
long: for a narrow question, find the section by its heading first.

## Check a model

```
python3 scripts/contour-check.py <model>.yaml
```

A **CONTRADICTION** means the model is wrong, and the exit status is 1. A **GAP**
means something is not filled in yet, with the next step from each direction;
gaps alone exit 0. Report the two separately. The checker finds the global
Bundles in `bundles/` by itself; use `--bundles <dir>` for a project's own.

## See what binds an element

```
python3 scripts/contour-check.py <model>.yaml --binds "Place Order"
```

Lists every Requirement and Guardrail in the element's effective set and where each
comes from: direct, a Bundle, or inherited. Repeat `--binds` for several elements.
`--scope` also lists what a change to the element can disturb, and `--plan` checks a
change planned with OpenSpec against the record (`--help` has the details).

## Choose another skill

- Build a record from a codebase: `contour-reverse`.
- Check code against a record: `contour-verify`.
- Carry a change through the record into code: `contour-workshop`.
