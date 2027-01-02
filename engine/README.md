# contour-engine

The **contour-engine** is a Contour System: it stores, validates, checks,
searches and exports Contour specifications and owns all Contour data. It serves
two Actors from the same runtime — the **Modeler** through **Meanings**, the
engine's built-in browser Console (a form-based Web UI), and the **AI Agent**
through the **Contour MCP Server** (as tools).

This folder holds the engine's **implementation-agnostic model** and one or more
concrete **implementations** of it:

```
engine/
  contour-engine.yaml    the Contour model of the engine — the thing to build from
  docker-compose.yml     local start composition (engine + PostgreSQL)
  design/                the Meanings UI Design canvas — the visual source of truth
  nodejs/                the NodeJS implementation (TypeScript core, Fastify, Meanings React UI)
```

The model (`contour-engine.yaml`) is the authority and names no technology; each
subfolder (e.g. [`nodejs/`](nodejs/)) is one way to realize it. Other
implementations can sit beside `nodejs/` without changing the model.

## The model

[`contour-engine.yaml`](contour-engine.yaml) is a Contour spec, not documentation
of existing code — one deployable Component, `contour-engine`, that performs
every Function and owns all data, with two Interfaces (`Meanings` — the browser
Console Web UI — and `Contour MCP Server` tools) over one core. Before building
or after changing it, the model should check clean:

```
python3 ../skills/contour-check.py contour-engine.yaml
```

(0 contradictions and 0 gaps.)

## Meanings — the Console

The Modeler works in **Meanings**, the engine's built-in Console: a three-pane,
form-based Web UI (dark theme) served at `/` by the engine itself — no separate
front-end product, the same core the MCP Server uses:

- **Model tree** (left) — every System as a root, expanded into its Actors and
  their Functions plus the System's Data Objects, Events, Requirements and
  Guardrails. Each row shows a status dot: green complete, amber has gaps, red
  contradicts.
- **Editor** (center) — a form shaped per element kind: a Function's ordered
  steps, outcomes and behavior; a Data Object's or Event's schema in Contour
  notation; an Actor's used Functions; name, description and the attached
  Requirements and Guardrails. A **Form / Diagram toggle** switches the center
  pane to a read-only **Diagram View** of the selected element's graph (the
  engine's `Export Graph` rendered with Mermaid): the whole-System graph for a
  System, a step-ordered Function View for a Function. The Diagram View can be
  zoomed, fitted to the frame, panned by dragging, and expanded to full screen;
  clicking a node highlights that node and its **downstream path** — the
  elements it reaches by following relationships in their direction, in full
  depth — leaving the rest as they are.
- **Inspector** (right) — what is *wrong* (contradictions, red) kept separate
  from what is *still to fill in* (gaps, amber), plus a references panel (used
  by / applies to / used by Functions). The top bar's **Check model** button is
  the core's authoritative verdict.

Every edit is written through the core's validated Functions (gaps never block a
save; only a contradiction is refused), so the Console never persists or
validates on its own.

## Contour v0.7: homes, Bundles and effective sets

The engine implements the v0.7 organisation of Requirements and Guardrails (`contour.md` 3.6):

- **One home per definition.** A Requirement or Guardrail belongs to a System, or is a member of a global
  Bundle. Names are unique within the home, so `store_requirement` / `store_guardrail` take `systemId` or
  `bundleId` when the definition is new, and `retrieve_*`, `delete_*`, `search_*` and `resolve_*` take the
  home too (`resolve_*` need a `systemId`, or a `changeSetId`).
- **Bundles.** `store_bundle`, `retrieve_bundle`, `delete_bundle`, `search_bundles`, `resolve_bundles`. A
  System Bundle lists its System's own definitions by name; a global Bundle holds members of its own
  (stored with `bundleId`). Bundles include Bundles (acyclic); Bundle names are unique across the library
  and every System. Elements reference Bundles in a `bundles` list.
- **Effective sets.** `resolve_effective_set` (and the Console inspector) report what binds an element:
  Requirements bind only the element that references them; Guardrails also bind what it contains (System ->
  everything, Component -> what it performs, owns, produces and the Interfaces on it); an Actor's rules bind
  the Interfaces serving it. Each entry lists every path it arrived by. `preview_change_set` reports what each
  element gains and loses.
- **Plans.** `scope_change` takes the elements a change touches and returns everything one step away, with
  why, and what binds it all. `check_plan` holds a written plan against the record, or against a draft
  Change Set: names the record does not have, rules that do not bind what the plan says, rules it leaves
  out. With `committed` it also refuses a plan whose record change is still a draft. See
  [`presets/`](../presets/README.md).
- **Check Model** runs check 11 (references resolve within reach, no Bundle includes itself) and reports
  deprecated definitions in effect and redundant references as gaps.
- **Change Sets** stage Requirements, Guardrails and System Bundles of their own System. A global Bundle and
  its members belong to no System and are changed on their own (`store_bundle`, `store_requirement` with
  `bundleId`).

**Migration.** On first start after the upgrade, `migrate` runs `core/migrateV07.ts` once, in one
transaction: a definition referenced by one System becomes that System's own; one referenced by several
becomes the member of a global Bundle of one, named after it; one nothing references is parked in the global
Bundle `Unassigned (pre-v0.7)`; definitions that exactly the same two or more elements reference are packed
into a System Bundle. Elements that change are re-versioned (note "Contour v0.7 migration"); no effective set
changes. References to names defined nowhere stay as they are and show up as contradictions. Test it on a copy
first (`tests/bundles.test.ts` covers the rules; the migration was also run on a copy of the live data).

## Running it locally

The local start composition brings up the engine and PostgreSQL. From this
`engine/` folder:

```bash
docker compose up --build
```

- Meanings Console (Web UI): http://localhost:8000/
- MCP endpoint (streamable HTTP): http://localhost:8000/mcp
- Health: http://localhost:8000/health

Tear down (and wipe the database volume):

```bash
docker compose down -v
```

The composition builds `./nodejs`; see [`nodejs/`](nodejs/) for that
implementation's own sources, Dockerfile and developer workflow.

## System Home and the sample model

Selecting a System opens its **Home** (the first tab; the form is under **Details**): the verdict in a
sentence; Wrong, Gaps, Complete and Unused Bundles; three starting points (Start a Change Set,
Model a new Function, Ask the assistant); the attention queue with the checker's top-down and
bottom-up next steps and a Fix button that opens the element; and, beside it, the open Change Set,
each Component's recorded code baseline (a record, not a verification), Connected Systems and recent
Change Sets. It is read-only: `GET /bff/systems/:id/home` composes Check Model, List Change Sets,
the Component baselines and the systems dependency view, and stores nothing. See
[`design/home.md`](design/home.md).

On the first start with no System stored, the engine loads the **default example**: the worked
example of [`contour.md`](../contour.md), so the names in the paper are the names in the Console.
Order Management (Customer, Support Staff and Billing; `Cancel Own Order` and
`Cancel Order for Customer`) depends on Inventory (`Check Stock`, `Reserve Stock`), and Billing
invoices its orders. Order Management also has a warehouse and a notification Component, so the
example uses every element type and step, System Bundles and shared ones, with one implemented, one
committed and one draft Change Set and code baselines. It checks clean.

The model is in [`nodejs/sample/`](nodejs/sample/) as Contour YAML, so it can be read and checked:

```bash
python3 ../skills/contour-check.py nodejs/sample/order-management.yaml --bundles nodejs/sample/bundles
```

It never loads into an engine that already holds a System. To see it on a local composition that has
data, drop the volume first (`docker compose down -v`, which deletes everything stored there).
`CONTOUR_SAMPLE_MODEL=0` turns it off.

## Assistant (read-only, off by default)

The Console's **Assistant** is a chat about the model and what is in scope, over everything but
the tree. It runs the existing `contour` skill (`skills/`) and changes nothing: a provider is
offered only read tools limited to the System in focus and the Systems you have something in scope from. With no provider it shows a **prompt to
copy** to your own agent (which needs the skills installed and this engine's MCP Server
connected).

The chat is held in sessions, shown as tabs: follow-ups send the session's earlier turns, and they
are kept in the browser tab only. Answers are shown as they are written, with each read of the
model, and can be stopped. Opening an element, or adding one from any System, puts it in scope with what it uses and what
depends on it; a whole other System can be added too.

Configure it per deployment (never in the model); credentials never reach the browser:

| Variable | Meaning |
|---|---|
| `CONTOUR_ASSISTANT_PROVIDER` | `none` (default), `anthropic` or `bedrock` |
| `CONTOUR_ASSISTANT_MODEL` | the provider's model id (required with a provider) |
| `ANTHROPIC_API_KEY` | for `anthropic` (`CONTOUR_ANTHROPIC_BASE_URL` points it at a gateway) |
| `AWS_REGION` and the AWS credential chain | for `bedrock` (role, profile, env keys or `AWS_BEARER_TOKEN_BEDROCK`); the identity needs `bedrock:InvokeModelWithResponseStream` as well as `bedrock:InvokeModel` |
| `CONTOUR_SKILLS_DIR`, `CONTOUR_SPEC_FILE` | where the skills (`…/skills/.agents/skills`) and `contour.md` are; default: this repository's. `docker-compose.yml` mounts them |

A provider missing what it needs is treated as none, and the panel says why. Routes:
`GET /bff/assistant/settings`, `GET /bff/assistant/scope` and `POST /bff/assistant/run`. See
[`design/assistant.md`](design/assistant.md) and the model's `Ask The Assistant`,
`Suggest Assistant Scope`, `Run Assistant Skill` and `Read Assistant Settings`.

## Loading a YAML record

`nodejs/scripts/ingest.mjs` loads a Contour v0.7 YAML file into a running engine through its MCP server,
and is safe to run again (it updates what is stored). It takes a System file (the System, its Actors,
Requirements and Guardrails), a global Bundle file from `bundles/`, or both:

```bash
cd nodejs && npm install
node scripts/ingest.mjs ../../bundles/owasp.yaml http://localhost:8000/mcp
node scripts/ingest.mjs ../contour-engine.yaml http://localhost:8000/mcp
```

Load the Bundles a System names before the System. A `Neighbour` block is not stored; model that
System in its own file. The run ends with the engine's own Check Model result.

## Using the engine

The usual way to use the engine is **bottom-up**: point an agent at a real
codebase and let the `contour-reverse` skill build a Contour record from the code
and its documentation, stored straight into the running engine. End to end:

1. **Start the engine.** Bring up the local composition (see *Running it locally*
   above):

   ```bash
   docker compose up --build
   ```

   The MCP Server is then at `http://localhost:8000/mcp` and Meanings at `/`.

2. **Configure the MCP connection** in your agent so it can reach the engine's
   tools. Register it under the name `contour-engine` — see *Connecting an agent
   to the engine* below for the exact configuration per agent.

3. **Make the Contour skills available in your agent.** From the project you want
   to model, run `npx skills add mykhailo-kulish/contour`. The framework
   specification comes with them. See the repository README's *Tools and skills*
   for a manual install and for the optional autoload hook for Kiro and Claude Code.

4. **Point `contour-reverse` at a codebase and its documentation.** Give the
   skill the source code to model and whatever business/product context exists —
   design docs, READMEs, Confluence/wiki pages, Jira tickets, API specs. It reads
   the code and the documentation together and builds the Contour record
   **bottom-up** (code → specification), writing it into the engine through the
   MCP tools. Example prompt:

   > Reverse-engineer a Contour record for the service in `./src` into the
   > `contour-engine` MCP. Use the design doc in `./docs/` and Jira epic ABC-123
   > for the business context.

   The documentation grounds the reconstruction; where a document and the code
   disagree, the skill models what the code actually does.

5. **Repeat step 4 for each neighbour.** Run `contour-reverse` again on the source
   of each neighbouring System or Component the first one depends on, so the model
   captures the boundaries between them (half-open neighbours reached through
   their Interfaces). Each run adds or updates that neighbour's record in the same
   engine.

As records accumulate, read and refine them in **Meanings** (the Console), check
a System with the engine's *Check Model*, and — when code changes — re-run
`contour-reverse`, or use `contour-verify` to check the code against the stored
record. The top-down direction (building code *from* a record) is covered next.

## Building contour-engine from the model

`contour-engine.yaml` is meant to be **built from** directly by an LLM agent, the
way the experiments did it. This is the top-down direction run to completion.

1. **Put the framework paper in the agent's context.** Load
   [`../contour.md`](../contour.md) — as a file reference, a pasted-in doc, or a
   skill — so the agent knows how to read a Contour record before it sees the
   spec itself.
2. **Prompt it to generate the System from the spec**, naming the application
   framework you want, e.g.:

   > Generate the Contour system from specification
   > `engine/contour-engine.yaml` using Spring Boot.

   or, for a second independent build to compare against:

   > Generate the Contour system from specification
   > `engine/contour-engine.yaml` using Python/FastAPI.

3. **Let the record drive the build.** The System's Functions are what to build —
   the core (store, retrieve, delete, validate, check, search, render) and, for
   the Console, a view and a create-or-modify Function per element type. The one
   Component, `contour-engine`, performs them all and owns all data; each
   Interface's `binding` and `exposes` say how each caller reaches them — the
   Console as a Web UI, the MCP Server as tools; a Function's `steps` and outcomes
   give its behavior. Requirements and Guardrails are enforceable obligations, not
   prose — e.g. the **One Core For Every Actor** guardrail means the Console and
   the MCP Server are thin channels over one shared service layer, not independent
   implementations; **Ownership Relations Are Stored** means a name in a record
   and its relationship edge never disagree; and **Gaps Never Block A Write**
   means validation rejects a write only for a contradiction.
4. **Expect physical-shape decisions the record won't make for you.** The record
   specifies logical content (e.g. that search must be full-text and indexed) but
   not implementation shape (e.g. a functional index vs. a generated column) — two
   independent builds from the same record are free to diverge here.
5. **Verify behaviorally**, by exercising the built Interfaces live and checking
   Guardrails as direct runtime assertions — the `contour-verify` skill does this
   against the record — rather than relying on unit tests alone to define
   correctness.

See [`../experiments/contour-experiments.md`](../experiments/contour-experiments.md)
for the full account of building `contour-engine` (Java/Spring Boot) and a second,
independent `contour-engine-py` (Python/FastAPI) from an earlier version of this
record, and what diverged between them. The [`nodejs/`](nodejs/) implementation in
this folder is another such build.

## Connecting an agent to the engine

A running contour-engine serves its MCP Server at `http://localhost:8000/mcp`.
The `contour-reverse` and `contour-verify` skills use its tools to read and write
records; register it under the name `contour-engine`, which is the name the
skills' tool references assume. Change the URL if the engine runs on another host
or port.

**Kiro** — add this entry under `mcpServers` in the workspace's MCP configuration
(`.kiro/settings/mcp.json`):

```json
"contour-engine": {
    "disabled": false,
    "command": "npx",
    "args": [
        "mcp-remote", "http://localhost:8000/mcp"
    ]
}
```

`mcp-remote` bridges the engine's streamable-HTTP endpoint to agents that launch
MCP servers as local commands; it needs Node.js for `npx`.

**Claude Code** — connects to HTTP MCP servers directly, so no bridge is needed.
Add it for the project from the command line:

```
claude mcp add --transport http --scope project contour-engine http://localhost:8000/mcp
```

or write the same into `.mcp.json` at the project root:

```json
{
  "mcpServers": {
    "contour-engine": {
      "type": "http",
      "url": "http://localhost:8000/mcp"
    }
  }
}
```

Claude Code asks for approval before first using a project-scoped server. Its
tools then appear as `mcp__contour-engine__store_element`,
`mcp__contour-engine__check_model` and so on.

**GitHub Copilot in VS Code** — uses the same `.mcp.json` at the project root as
Claude Code above. Older VS Code versions read `.vscode/mcp.json` instead, where
the top-level key is `servers`, not `mcpServers`. Copilot's cloud agent runs on
GitHub's machines and cannot reach an engine on your `localhost`: give it a
hosted engine's URL, or work on a local YAML model.

**Cursor** — add the server to `.cursor/mcp.json` in the project:

```json
{
  "mcpServers": {
    "contour-engine": {
      "url": "http://localhost:8000/mcp"
    }
  }
}
```

**Codex** — add it from the command line:

```bash
codex mcp add contour-engine --url http://localhost:8000/mcp
```

or write the same into `~/.codex/config.toml`, or `.codex/config.toml` in a
trusted project:

```toml
[mcp_servers.contour-engine]
url = "http://localhost:8000/mcp"
```
