// Read Assistant Settings and Run Assistant Skill.
//
// The assistant runs the Contour skills that already exist (skills/), read-only. With no provider it
// returns the prompt that makes the Modeler's own agent run the skill; with a provider it runs the
// scoping phase of contour-workshop itself. The engine adds only a fixed header (the System, the
// element and the Change Set in focus, the engine's address, the Modeler's text) and no instructions
// of its own beyond naming the phases to run (Assistant Instructions Come From The Skills).
//
// Read-only (Assistant Is Read Only): the provider is offered five read tools, each limited to the
// System in focus; no write Function exists in this module's reach.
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

export interface SkillInfo { id: string; label: string; runsHere: boolean; description: string }
export const SKILLS: SkillInfo[] = [
  { id: "contour", label: "Ask about the model", runsHere: true, description: "contour · any question about this System and what is in scope" },
  { id: "contour-workshop", label: "Scope a change", runsHere: true, description: "contour-workshop · loading, intake and scoping only" },
  { id: "contour-verify", label: "Check against code", runsHere: false, description: "contour-verify" },
  { id: "contour-reverse", label: "Read a repository", runsHere: false, description: "contour-reverse" },
];

export interface Settings {
  provider: "none" | "anthropic" | "bedrock";
  model: string | null;
  problem?: string;
  skills: Array<SkillInfo & { runsHere: boolean; reason?: string }>;
}

export function readAssistantSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  const cfg = readConfig(env);
  const on = cfg.provider !== "none";
  return {
    provider: cfg.provider,
    model: cfg.provider === "none" ? null : cfg.model,
    ...(cfg.provider === "none" && cfg.problem ? { problem: cfg.problem } : {}),
    skills: SKILLS.map((s) => ({
      ...s, runsHere: on && s.runsHere,
      ...(s.runsHere ? {} : { reason: "needs your code" }),
    })),
  };
}

// An outcome other than an answer that the Console tells apart.
export class AssistantOutcome extends Error {
  constructor(public outcome: "No Such System" | "No Such Element" | "No Such Change Set" | "Skill Not Available", message: string = outcome) {
    super(message); this.name = "AssistantOutcome";
  }
}

export interface Focus { systemId: string; elementIds?: string[] | null; changeSetId?: string | null }
export interface FocusElement { id: string; name: string; elementType: string }
export interface Resolved {
  system: { id: string; name: string };
  elements: FocusElement[]; // in scope, besides the System itself
  changeSet: { id: string; title: string; status: string } | null;
  rule?: { kind: string; name: string } | null; // a Requirement, Guardrail or Bundle in focus
  rules?: string[]; // what binds the elements in scope, as "Kind Name"
}
const MAX_SCOPE = 50;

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
    return wanted.map((id) => {
      const e = found.get(id);
      if (!e || e.systemId !== f.systemId) throw new AssistantOutcome("No Such Element");
      return { id, name: e.name, elementType: e.elementType };
    });
  };
  const elements = changeSet?.status === "draft" ? await cs.withDraftApplied(changeSet.id, read) : await read();
  return { system: { id: f.systemId, name: sys.name }, elements, changeSet };
}

// What binds the elements in scope, by name.
async function rulesFor(r: Resolved): Promise<string[]> {
  const out = new Set<string>();
  for (const e of r.elements) {
    const set = await cs.resolveEffectiveSet(e.id, r.changeSet?.id ?? undefined);
    for (const x of [...set.requirements, ...set.guardrails]) out.add(`${x.kind} ${x.name}`);
  }
  return [...out].sort();
}

// Assistant Scope: what comes into scope when an element is opened — the element, what it uses, and
// what depends on it (Scope Change). Only this System's elements: the assistant reads no other.
export interface ScopeItem extends FocusElement { group: "opened" | "uses" | "dependsOn"; via: string | null }
const USES = new Set(["calls", "uses", "reads", "modifies", "produces", "consumes", "exposes", "performs", "owns", "references", "depends-on"]);

export async function suggestScope(systemId: string, elementId: string, changeSetId?: string | null): Promise<ScopeItem[]> {
  const r = await resolveFocus({ systemId, elementIds: [elementId], changeSetId });
  const opened = r.elements[0];
  if (!opened) return []; // the System itself is already the whole scope
  const csId = r.changeSet?.id;
  const { relationships } = csId ? await proj.retrieveElementThrough(opened.id, csId) : await svc.retrieveElement(opened.id);
  const out = new Map<string, ScopeItem>([[opened.id, { ...opened, group: "opened", via: null }]]);
  const uses = relationships.filter((x) => x.from_element_id === opened.id && USES.has(x.verb));
  const readUses = async () => svc.summarize(uses.map((x) => x.to_element_id));
  const targets = r.changeSet?.status === "draft" ? await cs.withDraftApplied(csId!, readUses) : await readUses();
  for (const x of uses) {
    const t = targets.get(x.to_element_id);
    if (t && t.systemId === systemId && !out.has(x.to_element_id)) {
      out.set(x.to_element_id, { id: x.to_element_id, name: t.name, elementType: t.elementType, group: "uses", via: x.verb });
    }
  }
  for (const x of relationships) { // the Actors that use it
    if (x.to_element_id === opened.id && x.verb === "uses" && x.from_system_id === systemId && !out.has(x.from_element_id)) {
      out.set(x.from_element_id, { id: x.from_element_id, name: x.from_name, elementType: x.from_type, group: "dependsOn", via: `uses ${opened.name}` });
    }
  }
  const { affected } = await scopeChange(systemId, [opened.name], csId);
  for (const a of affected) {
    if (a.systemId === systemId && !out.has(a.id)) {
      out.set(a.id, { id: a.id, name: a.name, elementType: a.elementType, group: "dependsOn", via: a.because[0] ?? null });
    }
  }
  return [...out.values()].slice(0, MAX_SCOPE);
}

const phaseNote: Record<string, string> = {
  "contour-workshop": "scoping only: run steps 0 to 2 (load the record, intake, scope) and stop before the workshop gate; stage nothing",
};

// The header the engine adds. The same text opens the prompt to copy and the provider's first message.
export function header(skill: string, r: Resolved, request: string, address: string | null): string {
  return [
    `Use the ${skill} skill${phaseNote[skill] ? `, ${phaseNote[skill]}` : ""}.`,
    `System: ${r.system.name} (${r.system.id})`,
    ...(r.rule ? [`${r.rule.kind} in focus: ${r.rule.name}`] : []),
    ...r.elements.map((e) => `Element: ${e.name} (${e.elementType}, ${e.id})`),
    ...(r.rules?.length ? [`Rules binding them: ${r.rules.join("; ")}`] : []),
    ...(r.changeSet ? [`Change Set: ${r.changeSet.title} (${r.changeSet.status}, ${r.changeSet.id})`] : []),
    ...(address ? [`Contour engine MCP: ${address}`] : []),
    `Request: ${request.trim()}`,
  ].join("\n");
}

// What a provider would be sent, in the words the Console shows before it is called.
export function whatIsSent(s: Settings, r: Resolved, skill: string, earlier = 0): string[] {
  return [
    `Provider: ${s.provider === "anthropic" ? "Anthropic API" : s.provider === "bedrock" ? "Amazon Bedrock" : "none"}${s.model ? ` (${s.model})` : ""}`,
    `The ${skill} skill and contour.md, as shipped with the engine`,
    `${r.system.name}: elements, records and findings it reads, one request at a time, only as the assistant asks for them`,
    ...(r.changeSet ? [`The draft ${r.changeSet.title}, read as it would land`] : []),
    "Your request, and the System and Change Set in focus",
    ...(r.elements.length ? [`In scope: ${r.elements.map((e) => e.name).join(", ")}`] : []),
    ...(r.rule ? [`The ${r.rule.kind} in focus: ${r.rule.name}`] : []),
    ...(r.rules?.length ? [`The names of the rules binding them: ${r.rules.join("; ")}`] : []),
    ...(earlier ? [`The ${earlier} earlier question${earlier === 1 ? "" : "s"} and answer${earlier === 1 ? "" : "s"} of this session`] : []),
    "Not sent: other Systems, credentials, anything outside this System.",
  ];
}

// ---- files ----
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..", "..");
export const skillsDir = (env = process.env) => env.CONTOUR_SKILLS_DIR || path.join(repoRoot, "skills", ".agents", "skills");
export const specFile = (env = process.env) => env.CONTOUR_SPEC_FILE || path.join(repoRoot, "contour.md");

async function systemPromptFor(skill: string, env = process.env): Promise<string> {
  let skillText: string;
  try { skillText = await fs.readFile(path.join(skillsDir(env), skill, "SKILL.md"), "utf8"); }
  catch { throw new AssistantOutcome("Skill Not Available", `The ${skill} skill is not installed with this engine.`); }
  const spec = await fs.readFile(specFile(env), "utf8").catch(() => "");
  return spec ? `${skillText}\n\n---\n\n# contour.md — the framework\n\n${spec}` : skillText;
}

// ---- the five read tools, each limited to the System in focus ----
const MAX_RESULT = 40_000;
interface Read { tool: string; target: string }
export interface Tools { defs: ToolDef[]; call(name: string, input: Record<string, unknown>): Promise<unknown>; reads: Read[]; elements: Map<string, string> }

export function readTools(r: Resolved): Tools {
  const sys = r.system.id, csId = r.changeSet?.id ?? undefined;
  const reads: Read[] = [];
  const elements = new Map<string, string>();
  const inSystem = async (id: string) => {
    const e = (await svc.summarize([id])).get(id);
    if (!e || (id !== sys && e.systemId !== sys)) throw new NotFound(`No element ${id} in ${r.system.name}`);
    elements.set(id, e.name);
    return e;
  };
  const str = { type: "string" } as const;
  const defs: ToolDef[] = [
    { name: "search_specifications", description: `Find elements of ${r.system.name} by free text and structural filters, one page at a time.`,
      schema: { type: "object", properties: { query: str, elementType: str, name: str, page: { type: "number" }, pageSize: { type: "number" } } } },
    { name: "retrieve_element", description: "Return one element by id: its record plus immediate relationships.",
      schema: { type: "object", properties: { id: str }, required: ["id"] } },
    { name: "retrieve_system_scope", description: `Return a light index of ${r.system.name}: the System and every element in it.`,
      schema: { type: "object", properties: {} } },
    { name: "resolve_effective_set", description: "What binds one element: its effective set with every path it arrived by.",
      schema: { type: "object", properties: { id: str }, required: ["id"] } },
    { name: "check_model_tool", description: `Check ${r.system.name}: contradictions and gaps, separately.`,
      schema: { type: "object", properties: {} } },
  ];
  async function call(name: string, input: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case "search_specifications": {
        reads.push({ tool: name, target: String(input.query ?? input.name ?? input.elementType ?? "all") });
        return svc.searchSpecifications({
          query: str1(input.query), elementType: str1(input.elementType), name: str1(input.name), systemId: sys,
          page: num(input.page), pageSize: Math.min(num(input.pageSize) ?? 20, 50),
        } as never);
      }
      case "retrieve_element": {
        const id = String(input.id ?? "");
        const e = await inSystem(id);
        reads.push({ tool: name, target: e.name });
        const { element, record, relationships } = csId ? await proj.retrieveElementThrough(id, csId) : await svc.retrieveElement(id);
        return { element, record: record?.body ?? null, relationships };
      }
      case "retrieve_system_scope":
        reads.push({ tool: name, target: r.system.name });
        return csId ? proj.retrieveSystemScopeThrough(sys, csId) : svc.retrieveSystemScope(sys);
      case "resolve_effective_set": {
        const id = String(input.id ?? "");
        const e = await inSystem(id);
        reads.push({ tool: name, target: e.name });
        // With each rule's text, so a question about what a rule says can be answered.
        const set = await cs.resolveEffectiveSet(id, csId);
        const load = () => loadEffectiveModel(sys);
        const { defs: all } = r.changeSet?.status === "draft" ? await cs.withDraftApplied(r.changeSet.id, load) : await load();
        const worded = <T extends { id: string }>(x: T) => ({ ...x, description: all.get(x.id)?.description ?? "" });
        return { ...set, requirements: set.requirements.map(worded), guardrails: set.guardrails.map(worded) };
      }
      case "check_model_tool":
        reads.push({ tool: name, target: r.system.name });
        return checkModel(sys);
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
  provider: Pick<Provider, "complete">, system: string, first: string, tools: Pick<Tools, "defs" | "call">,
  earlier: Exchange[] = [],
): Promise<string> {
  const said = (role: Msg["role"], text: string): Msg => ({ role, content: [{ type: "text", text }] });
  const messages: Msg[] = [...earlier.flatMap((x) => [said("user", x.request), said("assistant", x.answer)]), said("user", first)];
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const t = await provider.complete(system, messages, tools.defs);
    messages.push({ role: "assistant", content: t.content });
    const uses = t.content.filter((b): b is Extract<Block, { type: "tool_use" }> => b.type === "tool_use");
    if (!uses.length) {
      return t.content.filter((b): b is Extract<Block, { type: "text" }> => b.type === "text").map((b) => b.text).join("\n").trim();
    }
    const results: Block[] = [];
    for (const u of uses) {
      try {
        const out = JSON.stringify(await tools.call(u.name, u.input));
        results.push({ type: "tool_result", toolUseId: u.id, content: out.length > MAX_RESULT ? `${out.slice(0, MAX_RESULT)}…(truncated)` : out });
      } catch (e) {
        results.push({ type: "tool_result", toolUseId: u.id, content: String((e as Error).message), isError: true });
      }
    }
    messages.push({ role: "user", content: results });
  }
  throw new ProviderTooLarge("The assistant needed more reading than one answer allows; narrow the request.");
}

// One earlier question of the session and its answer. The Console holds them; the engine keeps none.
export interface Exchange { request: string; answer: string }
const MAX_EARLIER = 10;
const MAX_EXCHANGE = 20_000;

// ---- Run Assistant Skill ----
export type RunResult =
  | { outcome: "Prompt To Copy"; prompt: string; sent: string[]; rules: string[]; provider: Settings["provider"] }
  | { outcome: "Refused" | "Too Large" | "Provider Unavailable"; message: string; prompt: string; sent: string[]; rules: string[]; provider: Settings["provider"] }
  | { outcome: "Answered"; answer: string; prompt: string; sent: string[]; rules: string[]; read: Read[]; relied: Array<{ id: string; name: string }>; provider: Settings["provider"]; model: string };

export async function runAssistantSkill(
  p: Focus & { skill: string; request: string; ask?: boolean; address?: string | null;
    rule?: Resolved["rule"]; history?: Exchange[] },
  deps: { env?: NodeJS.ProcessEnv; provider?: Provider | null; fetchImpl?: typeof fetch } = {},
): Promise<RunResult> {
  const env = deps.env ?? process.env;
  const skill = SKILLS.find((s) => s.id === p.skill);
  if (!skill) throw new AssistantOutcome("Skill Not Available", `This engine does not offer a skill named ${p.skill}.`);
  const settings = readAssistantSettings(env);
  const r = await resolveFocus(p);
  r.rule = p.rule ?? null;
  r.rules = await rulesFor(r);
  const earlier = (p.history ?? []).filter((x) => x.request?.trim() && x.answer?.trim()).slice(-MAX_EARLIER)
    .map((x) => ({ request: x.request.slice(0, MAX_EXCHANGE), answer: x.answer.slice(0, MAX_EXCHANGE) }));
  const text = header(skill.id, r, p.request || "", p.address ?? null);
  const sent = whatIsSent(settings, r, skill.id, earlier.length);
  // A prompt to copy carries the session with it: the agent that gets it has not heard it.
  const prompt = earlier.length
    ? `${text}\n\nEarlier in this session:\n${earlier.map((x) => `Asked: ${x.request}\nAnswered: ${x.answer}`).join("\n\n")}`
    : text;
  const rules = r.rules;
  const copy = (): RunResult => ({ outcome: "Prompt To Copy", prompt, sent, rules, provider: settings.provider });

  const provider = deps.provider === undefined ? buildProvider(readConfig(env), env, deps.fetchImpl) : deps.provider;
  if (!p.ask || !provider || !skill.runsHere) return copy();

  let system: string;
  try { system = await systemPromptFor(skill.id, env); }
  catch (e) { if (e instanceof AssistantOutcome) return copy(); throw e; }

  const tools = readTools(r);
  let answer: string;
  try {
    answer = await runLoop(provider, system, text, tools, earlier);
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
