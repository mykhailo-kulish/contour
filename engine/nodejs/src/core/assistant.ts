// Read Assistant Settings and Run Assistant Skill.
//
// The assistant is a chat about the model, run with the existing contour skill (skills/), read-only.
// With no provider it returns the prompt that makes the Modeler's own agent answer; with a provider
// it answers itself. The engine adds only a fixed header (the System, what is in scope, the Change Set
// in focus, the engine's address, the Modeler's text) and no instructions of its own (Assistant
// Instructions Come From The Skills).
//
// Read-only (Assistant Is Read Only): the provider is offered five read tools, each limited to the
// System in focus and the Systems the Modeler has something in scope from; no write Function exists in
// this module's reach.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as svc from "./service.js";
import * as cs from "./changeSets.js";
import * as proj from "./projection.js";
import { loadEffectiveModel } from "./effective.js";
import { scopeChange } from "./plan.js";
import { checkModel } from "./checkModel.js";
import { NotFound, ProviderRefused, ProviderTooLarge, ProviderUnavailable } from "./errors.js";
import { buildProvider, readConfig, type Block, type Msg, type Provider, type ToolDef } from "./assistantProvider.js";

export const SKILL = "contour";

export interface Settings {
  provider: "none" | "anthropic" | "bedrock";
  model: string | null;
  problem?: string;
}

export function readAssistantSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  const cfg = readConfig(env);
  return {
    provider: cfg.provider,
    model: cfg.provider === "none" ? null : cfg.model,
    ...(cfg.provider === "none" && cfg.problem ? { problem: cfg.problem } : {}),
  };
}

// An outcome other than an answer that the Console tells apart.
export class AssistantOutcome extends Error {
  constructor(public outcome: "No Such System" | "No Such Element" | "No Such Change Set", message: string = outcome) {
    super(message); this.name = "AssistantOutcome";
  }
}

export interface Focus { systemId: string; elementIds?: string[] | null; changeSetId?: string | null }
export interface FocusElement { id: string; name: string; elementType: string; systemId?: string; systemName?: string }
export interface Resolved {
  system: { id: string; name: string };
  elements: FocusElement[]; // in scope, besides the System in focus; a System here is in scope whole
  changeSet: { id: string; title: string; status: string } | null;
  rule?: { kind: string; name: string } | null; // a Requirement, Guardrail or Bundle in focus
  rules?: string[]; // what binds the elements in scope, as "Kind Name"
}
const MAX_SCOPE = 50;
const homeOf = (id: string, e: { elementType: string; systemId: string | null }) => (e.elementType === "System" ? id : e.systemId!);

export async function resolveFocus(f: Focus): Promise<Resolved> {
  const wanted = [...new Set(f.elementIds ?? [])].filter((id) => id !== f.systemId);
  if (wanted.length > MAX_SCOPE) throw new AssistantOutcome("No Such Element", `At most ${MAX_SCOPE} elements can be in scope.`);
  const ids = [f.systemId, ...wanted];
  let names: Awaited<ReturnType<typeof svc.summarize>>;
  try { names = await svc.summarize(ids); } catch { throw new AssistantOutcome("No Such System"); }
  const sys = names.get(f.systemId);
  if (!sys || sys.elementType !== "System") throw new AssistantOutcome("No Such System");
  let changeSet: Resolved["changeSet"] = null;
  if (f.changeSetId) {
    try {
      const s = await cs.changeSetSummary(f.changeSetId);
      if (s.systemId !== f.systemId) throw new Error("other system");
      changeSet = { id: s.id, title: s.title, status: s.status };
    } catch { throw new AssistantOutcome("No Such Change Set"); }
  }
  // Names are read after the Change Set is known: an element may exist only in its draft.
  const read = async () => {
    const found = wanted.length ? await svc.summarize(wanted) : new Map<string, never>();
    const homes = await svc.summarize([...found].map(([id, e]) => homeOf(id, e)));
    return wanted.map((id) => {
      const e = found.get(id);
      if (!e) throw new AssistantOutcome("No Such Element");
      const systemId = homeOf(id, e);
      return { id, name: e.name, elementType: e.elementType, systemId, systemName: homes.get(systemId)?.name ?? "" };
    });
  };
  const elements = changeSet?.status === "draft" ? await cs.withDraftApplied(changeSet.id, read) : await read();
  return { system: { id: f.systemId, name: sys.name }, elements, changeSet };
}

// The Systems in reach: the one in focus and each one something in scope comes from.
export function systemsInScope(r: Resolved): Array<{ id: string; name: string }> {
  const out = new Map([[r.system.id, r.system.name]]);
  for (const e of r.elements) if (e.systemId && !out.has(e.systemId)) out.set(e.systemId, e.systemName ?? "");
  return [...out].map(([id, name]) => ({ id, name }));
}
const elsewhere = (r: Resolved, e: FocusElement) => !!e.systemId && e.systemId !== r.system.id;
// A Change Set is read only for its own System.
const draftFor = (r: Resolved, systemId?: string) => (!systemId || systemId === r.system.id ? r.changeSet?.id ?? undefined : undefined);

// What binds the elements in scope, by name.
async function rulesFor(r: Resolved): Promise<string[]> {
  const out = new Set<string>();
  for (const e of r.elements) {
    const set = await cs.resolveEffectiveSet(e.id, draftFor(r, e.systemId));
    for (const x of [...set.requirements, ...set.guardrails]) out.add(`${x.kind} ${x.name}`);
  }
  return [...out].sort();
}

// Assistant Scope: the element that is open and each one the Modeler added, filled in with what it
// uses and what depends on it (Scope Change), one step away, in whatever System that is.
export interface ScopeItem extends FocusElement { group: "opened" | "added" | "uses" | "dependsOn"; via: string | null; of: string | null }
const USES = new Set(["calls", "uses", "reads", "modifies", "produces", "consumes", "exposes", "performs", "owns", "references", "depends-on"]);

export async function suggestScope(systemId: string, openedId: string | null, addedIds: string[] = [], changeSetId?: string | null): Promise<ScopeItem[]> {
  const seedIds = [...new Set([...(openedId ? [openedId] : []), ...addedIds])].filter((id) => id !== systemId);
  const r = await resolveFocus({ systemId, elementIds: seedIds.slice(0, MAX_SCOPE), changeSetId });
  const out = new Map<string, ScopeItem>(r.elements.map((e) => [e.id, { ...e, group: e.id === openedId ? "opened" : "added", via: null, of: null }]));
  const draft = r.changeSet?.status === "draft" ? r.changeSet.id : null;
  const put = async (found: Array<{ id: string; group: "uses" | "dependsOn"; via: string | null; of: string }>) => {
    const fresh = found.filter((x) => !out.has(x.id));
    if (!fresh.length) return;
    const read = async () => {
      const names = await svc.summarize(fresh.map((x) => x.id));
      return { names, homes: await svc.summarize([...names].map(([id, e]) => homeOf(id, e))) };
    };
    const { names, homes } = draft ? await cs.withDraftApplied(draft, read) : await read();
    for (const x of fresh) {
      const e = names.get(x.id);
      if (!e || e.elementType === "System" || out.has(x.id)) continue;
      out.set(x.id, { id: x.id, name: e.name, elementType: e.elementType, systemId: e.systemId!, systemName: homes.get(e.systemId!)?.name ?? "", group: x.group, via: x.via, of: x.of });
    }
  };
  for (const seed of r.elements) {
    if (seed.elementType === "System") continue; // in scope whole: there is nothing to fill in
    const csId = draftFor(r, seed.systemId);
    const { relationships } = csId ? await proj.retrieveElementThrough(seed.id, csId) : await svc.retrieveElement(seed.id);
    await put(relationships.filter((x) => x.from_element_id === seed.id && USES.has(x.verb))
      .map((x) => ({ id: x.to_element_id, group: "uses" as const, via: x.verb, of: seed.name })));
    await put(relationships.filter((x) => x.to_element_id === seed.id && x.verb === "uses") // the Actors that use it
      .map((x) => ({ id: x.from_element_id, group: "dependsOn" as const, via: `uses ${seed.name}`, of: seed.name })));
    const { affected } = await scopeChange(seed.systemId!, [seed.name], csId);
    await put(affected.map((a) => ({ id: a.id, group: "dependsOn" as const, via: a.because[0] ?? null, of: seed.name })));
  }
  return [...out.values()].slice(0, MAX_SCOPE);
}

// The header the engine adds. The same text opens the prompt to copy and the provider's first message.
export function header(r: Resolved, request: string, address: string | null): string {
  return [
    `Use the ${SKILL} skill.`,
    `System: ${r.system.name} (${r.system.id})`,
    ...(r.rule ? [`${r.rule.kind} in focus: ${r.rule.name}`] : []),
    ...r.elements.map((e) => (e.elementType === "System" ? `System also in scope: ${e.name} (${e.id})`
      : `Element: ${e.name} (${e.elementType}, ${e.id})${elsewhere(r, e) ? ` in ${e.systemName} (${e.systemId})` : ""}`)),
    ...(r.rules?.length ? [`Rules binding them: ${r.rules.join("; ")}`] : []),
    ...(r.changeSet ? [`Change Set: ${r.changeSet.title} (${r.changeSet.status}, ${r.changeSet.id})`] : []),
    ...(address ? [`Contour engine MCP: ${address}`] : []),
    `Request: ${request.trim()}`,
  ].join("\n");
}

// What a provider would be sent, in the words the Console shows before it is called.
export function whatIsSent(s: Settings, r: Resolved, earlier = 0): string[] {
  const systems = systemsInScope(r).map((x) => x.name).join(", ");
  return [
    `Provider: ${s.provider === "anthropic" ? "Anthropic API" : s.provider === "bedrock" ? "Amazon Bedrock" : "none"}${s.model ? ` (${s.model})` : ""}`,
    `The ${SKILL} skill and contour.md, as shipped with the engine`,
    `${systems}: elements, records and findings it reads, one request at a time, only as the assistant asks for them`,
    ...(r.changeSet ? [`The draft ${r.changeSet.title}, read as it would land`] : []),
    "Your request, and the System and Change Set in focus",
    ...(r.elements.length ? [`In scope: ${r.elements.map((e) => (e.elementType === "System" ? `all of ${e.name}` : `${e.name}${elsewhere(r, e) ? ` (${e.systemName})` : ""}`)).join(", ")}`] : []),
    ...(r.rule ? [`The ${r.rule.kind} in focus: ${r.rule.name}`] : []),
    ...(r.rules?.length ? [`The names of the rules binding them: ${r.rules.join("; ")}`] : []),
    ...(earlier ? [`The ${earlier} earlier question${earlier === 1 ? "" : "s"} and answer${earlier === 1 ? "" : "s"} of this session`] : []),
    "Not sent: any other System, credentials.",
  ];
}

// ---- files ----
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..", "..");
export const skillsDir = (env = process.env) => env.CONTOUR_SKILLS_DIR || path.join(repoRoot, "skills", ".agents", "skills");
export const specFile = (env = process.env) => env.CONTOUR_SPEC_FILE || path.join(repoRoot, "contour.md");

// Null when the skill is not installed with this engine.
async function systemPrompt(env = process.env): Promise<string | null> {
  const skillText = await fs.readFile(path.join(skillsDir(env), SKILL, "SKILL.md"), "utf8").catch(() => null);
  if (skillText === null) return null;
  const spec = await fs.readFile(specFile(env), "utf8").catch(() => "");
  return spec ? `${skillText}\n\n---\n\n# contour.md — the framework\n\n${spec}` : skillText;
}

// ---- the five read tools, each limited to the Systems in scope ----
const MAX_RESULT = 40_000;
interface Read { tool: string; target: string }
export interface Tools { defs: ToolDef[]; call(name: string, input: Record<string, unknown>): Promise<unknown>; reads: Read[]; elements: Map<string, string> }

export function readTools(r: Resolved): Tools {
  const systems = systemsInScope(r);
  const allowed = new Map(systems.map((x) => [x.id, x.name]));
  const reads: Read[] = [];
  const elements = new Map<string, string>();
  const inScope = async (id: string) => {
    const e = (await svc.summarize([id])).get(id);
    if (!e || !allowed.has(homeOf(id, e))) throw new NotFound(`No element ${id} in ${systems.map((x) => x.name).join(" or ")}`);
    elements.set(id, e.name);
    return { ...e, home: homeOf(id, e) };
  };
  // A tool that reads one System takes the focus one unless another in scope is named.
  const systemOf = (v: unknown) => {
    const id = str1(v) ?? r.system.id;
    if (!allowed.has(id)) throw new NotFound(`System ${id} is not in scope`);
    return id;
  };
  const str = { type: "string" } as const;
  const which = systems.length > 1 ? ` Systems in scope: ${systems.map((x) => `${x.name} (${x.id})`).join(", ")}; systemId defaults to ${r.system.name}.` : "";
  const pick = systems.length > 1 ? { systemId: str } : {};
  const defs: ToolDef[] = [
    { name: "search_specifications", description: `Find elements of a System by free text and structural filters, one page at a time.${which}`,
      schema: { type: "object", properties: { query: str, elementType: str, name: str, page: { type: "number" }, pageSize: { type: "number" }, ...pick } } },
    { name: "retrieve_element", description: "Return one element by id: its record plus immediate relationships.",
      schema: { type: "object", properties: { id: str }, required: ["id"] } },
    { name: "retrieve_system_scope", description: `Return a light index of a System: the System and every element in it.${which}`,
      schema: { type: "object", properties: { ...pick } } },
    { name: "resolve_effective_set", description: "What binds one element: its effective set with every path it arrived by.",
      schema: { type: "object", properties: { id: str }, required: ["id"] } },
    { name: "check_model_tool", description: `Check a System: contradictions and gaps, separately.${which}`,
      schema: { type: "object", properties: { ...pick } } },
  ];
  async function call(name: string, input: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case "search_specifications": {
        const systemId = systemOf(input.systemId);
        reads.push({ tool: name, target: String(input.query ?? input.name ?? input.elementType ?? "all") });
        return svc.searchSpecifications({
          query: str1(input.query), elementType: str1(input.elementType), name: str1(input.name), systemId,
          page: num(input.page), pageSize: Math.min(num(input.pageSize) ?? 20, 50),
        } as never);
      }
      case "retrieve_element": {
        const id = String(input.id ?? "");
        const e = await inScope(id);
        reads.push({ tool: name, target: e.name });
        const csId = draftFor(r, e.home);
        const { element, record, relationships } = csId ? await proj.retrieveElementThrough(id, csId) : await svc.retrieveElement(id);
        return { element, record: record?.body ?? null, relationships };
      }
      case "retrieve_system_scope": {
        const systemId = systemOf(input.systemId);
        reads.push({ tool: name, target: allowed.get(systemId)! });
        const csId = draftFor(r, systemId);
        return csId ? proj.retrieveSystemScopeThrough(systemId, csId) : svc.retrieveSystemScope(systemId);
      }
      case "resolve_effective_set": {
        const id = String(input.id ?? "");
        const e = await inScope(id);
        reads.push({ tool: name, target: e.name });
        // With each rule's text, so a question about what a rule says can be answered.
        const csId = draftFor(r, e.home);
        const set = await cs.resolveEffectiveSet(id, csId);
        const load = () => loadEffectiveModel(e.home);
        const { defs: all } = csId && r.changeSet?.status === "draft" ? await cs.withDraftApplied(csId, load) : await load();
        const worded = <T extends { id: string }>(x: T) => ({ ...x, description: all.get(x.id)?.description ?? "" });
        return { ...set, requirements: set.requirements.map(worded), guardrails: set.guardrails.map(worded) };
      }
      case "check_model_tool": {
        const systemId = systemOf(input.systemId);
        reads.push({ tool: name, target: allowed.get(systemId)! });
        return checkModel(systemId);
      }
      default:
        throw new Error(`No such tool: ${name}`);
    }
  }
  return { defs, call, reads, elements };
}
const str1 = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

// ---- the loop: ask, run the read tools the provider names, hand the results back, until it answers ----
const MAX_TURNS = 14;
export async function runLoop(
  provider: Pick<Provider, "complete">, system: string, first: string, tools: Pick<Tools, "defs" | "call"> & Partial<Pick<Tools, "reads">>,
  earlier: Exchange[] = [], watch: Watch = {},
): Promise<string> {
  const said = (role: Msg["role"], text: string): Msg => ({ role, content: [{ type: "text", text }] });
  const messages: Msg[] = [...earlier.flatMap((x) => [said("user", x.request), said("assistant", x.answer)]), said("user", first)];
  const { onEvent, signal } = watch;
  const live = onEvent ? { onText: (delta: string) => onEvent({ type: "text", delta }), signal } : undefined;
  let reported = 0;
  const written: string[] = []; // what each turn wrote, including what it said before reading
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    signal?.throwIfAborted();
    const t = await provider.complete(system, messages, tools.defs, live);
    messages.push({ role: "assistant", content: t.content });
    const uses = t.content.filter((b): b is Extract<Block, { type: "tool_use" }> => b.type === "tool_use");
    const text = t.content.filter((b): b is Extract<Block, { type: "text" }> => b.type === "text").map((b) => b.text).join("\n").trim();
    if (text) written.push(text);
    if (!uses.length) return written.join("\n\n");
    const results: Block[] = [];
    for (const u of uses) {
      signal?.throwIfAborted();
      try {
        const out = JSON.stringify(await tools.call(u.name, u.input));
        results.push({ type: "tool_result", toolUseId: u.id, content: out.length > MAX_RESULT ? `${out.slice(0, MAX_RESULT)}…(truncated)` : out });
      } catch (e) {
        results.push({ type: "tool_result", toolUseId: u.id, content: String((e as Error).message), isError: true });
      }
      const read = tools.reads?.at(-1);
      if (read && tools.reads!.length > reported) { reported = tools.reads!.length; onEvent?.({ type: "read", ...read }); }
    }
    messages.push({ role: "user", content: results });
  }
  throw new ProviderTooLarge("The assistant needed more reading than one answer allows; narrow the request.");
}

// One earlier question of the session and its answer. The Console holds them; the engine keeps none.
export interface Exchange { request: string; answer: string }
const MAX_EARLIER = 10;
const MAX_EXCHANGE = 20_000;

// What is told while an answer is being written, and the way to stop it.
export type AssistantEvent = { type: "text"; delta: string } | ({ type: "read" } & Read);
export interface Watch { onEvent?: (e: AssistantEvent) => void; signal?: AbortSignal }

// ---- Run Assistant Skill ----
export type RunResult =
  | { outcome: "Prompt To Copy"; prompt: string; sent: string[]; rules: string[]; provider: Settings["provider"] }
  | { outcome: "Refused" | "Too Large" | "Provider Unavailable"; message: string; prompt: string; sent: string[]; rules: string[]; provider: Settings["provider"] }
  | { outcome: "Answered"; answer: string; prompt: string; sent: string[]; rules: string[]; read: Read[]; relied: Array<{ id: string; name: string }>; provider: Settings["provider"]; model: string };

export async function runAssistantSkill(
  p: Focus & { request: string; ask?: boolean; address?: string | null;
    rule?: Resolved["rule"]; history?: Exchange[] },
  deps: { env?: NodeJS.ProcessEnv; provider?: Provider | null; fetchImpl?: typeof fetch } & Watch = {},
): Promise<RunResult> {
  const env = deps.env ?? process.env;
  const settings = readAssistantSettings(env);
  const r = await resolveFocus(p);
  r.rule = p.rule ?? null;
  r.rules = await rulesFor(r);
  const earlier = (p.history ?? []).filter((x) => x.request?.trim() && x.answer?.trim()).slice(-MAX_EARLIER)
    .map((x) => ({ request: x.request.slice(0, MAX_EXCHANGE), answer: x.answer.slice(0, MAX_EXCHANGE) }));
  const text = header(r, p.request || "", p.address ?? null);
  const sent = whatIsSent(settings, r, earlier.length);
  // A prompt to copy carries the session with it: the agent that gets it has not heard it.
  const prompt = earlier.length
    ? `${text}\n\nEarlier in this session:\n${earlier.map((x) => `Asked: ${x.request}\nAnswered: ${x.answer}`).join("\n\n")}`
    : text;
  const rules = r.rules;
  const copy = (): RunResult => ({ outcome: "Prompt To Copy", prompt, sent, rules, provider: settings.provider });

  const provider = deps.provider === undefined ? buildProvider(readConfig(env), env, deps.fetchImpl) : deps.provider;
  if (!p.ask || !provider) return copy();

  const system = await systemPrompt(env);
  if (system === null) return copy();

  const tools = readTools(r);
  let answer: string;
  try {
    answer = await runLoop(provider, system, text, tools, earlier, deps);
  } catch (e) {
    // The provider did not answer: say so, and offer the prompt to copy instead.
    const outcome = e instanceof ProviderRefused ? "Refused" : e instanceof ProviderTooLarge ? "Too Large"
      : e instanceof ProviderUnavailable ? "Provider Unavailable" : null;
    if (!outcome) throw e;
    return { outcome, message: (e as Error).message, prompt, sent, rules, provider: settings.provider };
  }
  const names = await svc.summarize([...tools.elements.keys()]).catch(() => new Map());
  return {
    outcome: "Answered", answer, prompt, sent, rules, read: tools.reads, provider: settings.provider, model: provider.model,
    relied: [...tools.elements].map(([id, name]) => ({ id, name: names.get(id)?.name ?? name })),
  };
}
export { ProviderRefused, ProviderTooLarge, ProviderUnavailable };
