# Contour with OpenSpec

[OpenSpec](https://github.com/Fission-AI/OpenSpec) plans a change as documents in your
repository — a proposal, specs, a design and tasks — and an agent implements them. Contour
holds what those documents should not have to repeat: what the system is made of, and the
rules that bind it. The preset in [`contour.yaml`](contour.yaml) joins the two.

| Question | Decided by |
|---|---|
| Which Functions, Components, Interfaces and data exist, and who owns what | The Contour record |
| Which Requirements and Guardrails bind them | The Contour record |
| How a capability behaves in detail, as scenarios | OpenSpec specs |
| The plan and tasks for one change | The OpenSpec change |

## Set it up

You need OpenSpec 2.4 or later — older versions ignore presets — and a Contour record of
the system, in a YAML file or a running contour-engine. To make one from existing code, use
the `contour-reverse` skill. In the project:

```bash
npx skills add mykhailo-kulish/contour
```

```bash
openspec init
```

```bash
openspec preset add contour https://github.com/mykhailo-kulish/contour
```

New changes now use the preset. OpenSpec pins it to a commit; `openspec preset update` moves
it to the latest. If the record is a YAML file, say where in `openspec/config.yaml`:

```yaml
context: |
  The Contour record is docs/model.yaml.
```

## What happens in a change

| OpenSpec step | What the preset adds |
|---|---|
| Before the change is created | The agent scopes it against the record: what it touches, what it affects, which rules bind. |
| Proposal | A "Contour record" section: touched and affected elements, binding rules, and the change to the record. |
| Specs | Each requirement names the Contour Function it details. |
| Tasks | The rules a task could break are named in it, with the check that shows they hold. The finished plan is checked against the record. |
| Before coding | You approve the change to the record, and it is committed. No code is written before that. |
| After coding | `contour-verify` checks the touched and affected elements against the record. |
| Before archiving | The archive stops if that check failed; otherwise the record change is closed. |

## Check a plan

What a change to an element can disturb, and the rules that bind all of it:

```bash
python3 contour-check.py docs/model.yaml --scope "Cancel Own Order"
```

Whether a written plan agrees with the record:

```bash
python3 contour-check.py docs/model.yaml --plan openspec/changes/add-cancellation-window
```

It reports three things. A **problem** is a disagreement: a name the record does not have, a rule
that does not bind what the plan says, or one that binds and was left out. **Pending** is what comes
true once the record change is in. **Look at** is what the change can disturb and the plan does not list.

The checker comes with the `contour` skill, in its `scripts` folder. On the contour-engine, the agent
uses the `scope_change` and `check_plan` tools instead.

### In CI

Run the check on the pull request that carries the code, with `--committed`. It then fails while the
record change is missing or still a draft, so code cannot merge ahead of it:

```bash
python3 contour-check.py docs/model.yaml --plan openspec/changes/add-cancellation-window --committed
```

With the record in a contour-engine that CI can reach:

```bash
python3 contour-check.py --engine https://contour.internal/mcp --system "Order Management" --plan openspec/changes/add-cancellation-window --committed
```

## Example

[`example/openspec`](../example/openspec) is a planned change to the order-management example:
customers may cancel only within 24 hours. Start with its
[proposal](../example/openspec/changes/add-cancellation-window/proposal.md). The binding rules
shape the [design](../example/openspec/changes/add-cancellation-window/design.md): because of
`Own Orders Only`, ownership is checked before the window, or a late request would reveal that
another customer's order exists.

## Limits

- **It guides; CI enforces.** OpenSpec hands the rules and actions to the agent, which carries them
  out. Only the plan check in CI can stop a merge.
- **The plan check compares names and rules.** It does not judge whether a scenario, a design or the
  code is right; the workshop and `contour-verify` do. In a YAML record it cannot tell that a change
  which adds no element or rule, such as a new ending, is still missing.
- **One preset per change.** To combine it with your own, copy `contour.yaml` into your preset.
- **Changes made before the preset was linked** keep the workflow they started with.

`presets/check.sh` checks the preset and the example against a real OpenSpec; CI runs it.
