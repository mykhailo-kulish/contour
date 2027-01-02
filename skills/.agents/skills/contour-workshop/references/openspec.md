# Running the workshop inside OpenSpec

With the Contour preset linked, OpenSpec drives the change and calls this skill at
four points. OpenSpec plans and implements; this skill keeps the record first. The
section numbers below are the steps of `SKILL.md`, whose rules all still hold.

| OpenSpec point | Section here | Steps of `SKILL.md` |
|---|---|---|
| before the change is created | Scope | 0–2 |
| while the proposal is written | Draft the record change | 3–4 |
| once the tasks are written | Check the plan | — |
| before the change is applied | Agree and commit | Gate 1, 5 |
| while the tasks are implemented | — (OpenSpec's own apply) | replaces 6–7 |
| after the change is applied | Verify | 8, the checks |
| before the change is archived | Close | 8, the closing |

An action can run more than once: applying may be resumed. Look at the state first
and do only what is left.

## Scope

Run steps 0 to 2 and stop. Stage nothing and edit nothing. Return the scope
statement: touched elements, affected elements, reuse candidates, and the effective
set of each touched and affected element, with where each rule comes from. Count the
Interfaces that expose a touched Function as affected at least: an Actor's rules bind
the Interface, not the Function.

- **contour-engine**: `scope_change` with the touched elements' names.
- **Local YAML**: `contour-check.py <model>.yaml --scope "<element>"`, with one
  `--scope` per touched element.

Both look one step out. Go through what they list: an element whose behavior and
contract the change cannot reach may be left out, with a word on why. Look further
where a change of outcome or schema carries on.

If step 0 finds contradictions in the record, say so before the change is created:
the scope cannot be trusted until they are fixed.

## Draft the record change

Done while writing the proposal's "Contour record" section, as its rules ask.
Draft the delta by step 3 and validate it by step 4, without committing:

- **contour-engine**: stage it in a draft Change Set titled with the OpenSpec change
  name, and write the Change Set's id in the section.
- **Local YAML**: write the delta in the section as YAML, and run the checker on a
  working copy with the delta applied. Do not edit the model yet.

If the record needs no change, write "None" and why: the record already says what
the change needs, and only the code is behind it.

## Check the plan

Hold the written plan against the record, with the names exactly as the plan has them:

- **contour-engine**: `check_plan`, with the draft's `changeSetId`.
- **Local YAML**: `contour-check.py <model>.yaml --plan openspec/changes/<name>`.

Fix every problem, in the plan or in the record change, whichever is wrong. Look at
each element it says the plan does not list: add it under Affected, or tell the user
why it is left out. What is pending comes true when the record change is committed.

## Agree and commit

1. Nothing to do if the proposal's record change is "None", or is already in: the
   Change Set is committed, or the model carries the change's `pendingChange`.
2. Show the record change as step 3 asks: the summary in business language, each
   touched Function before and after, and what each element's effective set gains
   and loses. This is Gate 1: wait for approval.
3. Validate again (step 4), since the record may have moved since planning.
4. Commit by step 5. On a local YAML, use the OpenSpec change name as the
   `pendingChange` id.
5. If the delta changed on the way, update the proposal, specs and tasks to match
   before any code is written.
6. Check the plan again, requiring the record change to be in: `check_plan` with
   `committed`, or `--plan` with `--committed`. Nothing may be pending.

## Verify

Run `contour-verify` over the touched and affected elements, with step 8's pass
criteria. Also check that the OpenSpec change and the record agree: run the plan
check again as in step 6 above, and read the specs for what it cannot see — every
ending the change added to a Function has a scenario, and no scenario describes an
ending the Function does not have.

On a failure, step 8 says which side to fix. Do not close the record. Report the
result; it is what "Close" relies on.

## Close

1. Stop the archive if the last verification failed, or if the code changed since.
2. Close by the end of step 8: mark the Change Set implemented, or leave a
   branch-linked one to its merge; on a local YAML, remove `pendingChange`.
3. Say what is still open: an unmerged branch, an accepted gap, an unverifiable rule.
