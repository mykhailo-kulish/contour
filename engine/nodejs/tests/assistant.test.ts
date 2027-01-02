// The assistant (Plan a Change / Run Assistant Skill / Read Assistant Settings).
// Config and the provider adapters need no database; the focus, the read tools and the run do —
// they need a disposable PostgreSQL (CONTOUR_TEST_DATABASE_URL, see bundles.test.ts).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readConfig, buildProvider, type Msg, type Provider } from "../src/core/assistantProvider.js";

type A = typeof import("../src/core/assistant.js");
let A: A;
const url = process.env.CONTOUR_TEST_DATABASE_URL;
const skip = url ? false : "CONTOUR_TEST_DATABASE_URL not set (needs a disposable PostgreSQL)";

test("no provider is the default, and says why when a provider is half-configured", () => {
  assert.equal(readConfig({}).provider, "none");
  assert.equal(readConfig({ CONTOUR_ASSISTANT_PROVIDER: "none" }).provider, "none");
  const noModel = readConfig({ CONTOUR_ASSISTANT_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "k" });
  assert.equal(noModel.provider, "none");
  assert.match((noModel as { problem: string }).problem, /CONTOUR_ASSISTANT_MODEL/);
  assert.match((readConfig({ CONTOUR_ASSISTANT_PROVIDER: "anthropic", CONTOUR_ASSISTANT_MODEL: "m" }) as { problem: string }).problem, /ANTHROPIC_API_KEY/);
  assert.match((readConfig({ CONTOUR_ASSISTANT_PROVIDER: "bedrock", CONTOUR_ASSISTANT_MODEL: "m" }) as { problem: string }).problem, /AWS_REGION/);
  assert.match((readConfig({ CONTOUR_ASSISTANT_PROVIDER: "gpt" }) as { problem: string }).problem, /none, anthropic or bedrock/);
  assert.deepEqual(readConfig({ CONTOUR_ASSISTANT_PROVIDER: "bedrock", CONTOUR_ASSISTANT_MODEL: "m", AWS_REGION: "eu-west-1" }), { provider: "bedrock", model: "m" });
  assert.equal(buildProvider({ provider: "none" }), null);
});

test("settings: no provider runs nothing here; a provider runs only the scoping skill; no credential is ever returned", () => {
  const off = A.readAssistantSettings({});
  assert.equal(off.provider, "none");
  assert.ok(off.skills.every((s) => !s.runsHere));
  const env = { CONTOUR_ASSISTANT_PROVIDER: "anthropic", CONTOUR_ASSISTANT_MODEL: "m", ANTHROPIC_API_KEY: "sk-secret" };
  const on = A.readAssistantSettings(env);
  assert.deepEqual(on.skills.filter((s) => s.runsHere).map((s) => s.id), ["contour-workshop"]);
  assert.ok(!JSON.stringify(on).includes("sk-secret"));
});

const fakeFetch = (responses: Array<{ status?: number; body: unknown }>, seen: Array<{ url: string; headers: Record<string, string>; body: any }>): typeof fetch =>
  (async (u: string, init: RequestInit) => {
    seen.push({ url: u, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
    const r = responses.shift()!;
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  }) as never;
const env = { CONTOUR_ASSISTANT_PROVIDER: "anthropic", CONTOUR_ASSISTANT_MODEL: "model-x", ANTHROPIC_API_KEY: "sk-test" };
const tools = [{ name: "t", description: "d", schema: { type: "object", properties: {} } }];
const msgs: Msg[] = [{ role: "user", content: [{ type: "text", text: "hi" }] }];

test("Anthropic adapter: sends the key in the header, maps tool use, and maps refusals and size to their outcomes", async () => {
  const seen: any[] = [];
  const p = buildProvider({ provider: "anthropic", model: "model-x" }, env, fakeFetch([
    { body: { stop_reason: "tool_use", content: [{ type: "text", text: "looking" }, { type: "tool_use", id: "u1", name: "t", input: { a: 1 } }] } },
    { body: { stop_reason: "refusal", content: [] } },
    { status: 400, body: { error: { message: "prompt is too long: 300000 tokens" } } },
    { status: 500, body: {} },
  ], seen))!;
  const t = await p.complete("sys", msgs, tools);
  assert.equal(t.done, false);
  assert.deepEqual(t.content[1], { type: "tool_use", id: "u1", name: "t", input: { a: 1 } });
  assert.equal(seen[0].headers["x-api-key"], "sk-test");
  assert.equal(seen[0].body.model, "model-x");
  assert.equal(seen[0].body.system, "sys");
  assert.equal(seen[0].body.tools[0].input_schema.type, "object");
  await assert.rejects(p.complete("s", msgs, tools), { name: "ProviderRefused" });
  await assert.rejects(p.complete("s", msgs, tools), { name: "ProviderTooLarge" });
  await assert.rejects(p.complete("s", msgs, tools), { name: "ProviderUnavailable" });
});

test("the loop runs the read tools the provider names, hands the results back, and returns the answer", async () => {
  const calls: string[] = [];
  const turns = [
    { done: false, content: [{ type: "tool_use" as const, id: "1", name: "retrieve_element", input: { id: "e1" } }] },
    { done: false, content: [{ type: "tool_use" as const, id: "2", name: "nope", input: {} }] },
    { done: true, content: [{ type: "text" as const, text: "Scope: Cancel Order." }] },
  ];
  const seenMsgs: Msg[][] = [];
  const provider: Pick<Provider, "complete"> = { complete: async (_s, m) => { seenMsgs.push(JSON.parse(JSON.stringify(m))); return turns.shift()!; } };
  const answer = await A.runLoop(provider, "sys", "first", {
    defs: [],
    call: async (n, i) => { calls.push(n); if (n === "nope") throw new Error("No such tool: nope"); return { got: i.id }; },
  });
  assert.equal(answer, "Scope: Cancel Order.");
  assert.deepEqual(calls, ["retrieve_element", "nope"]);
  const last = seenMsgs[2].at(-1)!.content[0] as any;
  assert.equal(last.isError, true);
  assert.match(last.content, /No such tool/);
  const first = (seenMsgs[1].at(-1)!.content[0] as any);
  assert.equal(first.content, JSON.stringify({ got: "e1" }));
});

test("the loop gives up with a size outcome rather than reading forever", async () => {
  const provider = { complete: async () => ({ done: false, content: [{ type: "tool_use" as const, id: "x", name: "t", input: {} }] }) };
  await assert.rejects(A.runLoop(provider, "s", "f", { defs: [], call: async () => ({}) }), { name: "ProviderTooLarge" });
});

test("the header names only the focus, the address and the request", () => {
  const h = A.header("contour-workshop", { system: { id: "s1", name: "Orders" }, elements: [{ id: "e1", name: "Cancel Order", elementType: "Function" }], changeSet: { id: "c1", title: "Refund window", status: "draft" } }, " Cancel within a day ", "http://x/mcp");
  assert.match(h, /^Use the contour-workshop skill, scoping only/);
  assert.match(h, /System: Orders \(s1\)\nElement: Cancel Order \(Function, e1\)\nChange Set: Refund window \(draft, c1\)\nContour engine MCP: http:\/\/x\/mcp\nRequest: Cancel within a day$/);
});

// ---- with a database ----
type Svc = typeof import("../src/core/service.js");
let svc: Svc;
before(async () => {
  if (url) { process.env.CONTOUR_DATABASE_URL = url; delete process.env.CONTOUR_DB_IAM_AUTH; }
  A = await import("../src/core/assistant.js");
  if (!url) return;
  const { migrate } = await import("../src/server/migrate.js");
  await migrate();
  svc = await import("../src/core/service.js");
});
after(async () => { if (svc) await svc.pool.end(); });
const u = () => randomUUID().slice(0, 8);
const T = (t: string) => t as never;
const sys = (n = `A ${u()}`) => svc.storeElement({ element: { name: n, elementType: T("System") }, record: { description: "s" } });
const el = (s: { id: string }, type: string, name: string) =>
  svc.storeElement({ element: { name, elementType: T(type), systemId: s.id }, record: { description: name } });

test("no provider: the run returns the prompt to copy and calls nothing", { skip }, async () => {
  const s = await sys(), f = await el(s, "Actor", "Customer");
  let called = false;
  const r = await A.runAssistantSkill(
    { systemId: s.id, elementIds: [f.id], skill: "contour-workshop", request: "Allow refunds", ask: true, address: "http://e/mcp" },
    { env: {}, provider: null, fetchImpl: (async () => { called = true; throw new Error("no"); }) as never },
  );
  assert.equal(called, false);
  assert.equal(r.outcome, "Prompt To Copy");
  assert.match((r as any).prompt, new RegExp(`System: ${s.name} \\(${s.id}\\)`));
  assert.match((r as any).prompt, /Element: Customer \(Actor,/);
  assert.match((r as any).prompt, /Request: Allow refunds/);
});

test("focus outcomes: no such System, Element, Change Set, skill", { skip }, async () => {
  const s = await sys(), other = await sys(), foreign = await el(other, "Actor", "Elsewhere");
  const run = (p: object) => A.runAssistantSkill({ systemId: s.id, skill: "contour-workshop", request: "x", ...p } as never, { env: {}, provider: null });
  await assert.rejects(run({ systemId: randomUUID() }), { outcome: "No Such System" });
  await assert.rejects(run({ systemId: foreign.id }), { outcome: "No Such System" }); // not a System
  await assert.rejects(run({ elementIds: [randomUUID()] }), { outcome: "No Such Element" });
  await assert.rejects(run({ elementIds: [foreign.id] }), { outcome: "No Such Element" }); // another System's
  await assert.rejects(run({ changeSetId: randomUUID() }), { outcome: "No Such Change Set" });
  await assert.rejects(run({ skill: "contour-nothing" }), { outcome: "Skill Not Available" });
});

test("a provider answers the scoping skill, reading only this System, and the answer names what it read", { skip }, async () => {
  const s = await sys(), other = await sys();
  const mine = await el(s, "Actor", "Customer"), theirs = await el(other, "Actor", "Stranger");
  const turns = [
    { done: false, content: [{ type: "tool_use" as const, id: "1", name: "retrieve_element", input: { id: mine.id } }] },
    { done: false, content: [{ type: "tool_use" as const, id: "2", name: "retrieve_element", input: { id: theirs.id } }] },
    { done: false, content: [{ type: "tool_use" as const, id: "3", name: "retrieve_system_scope", input: {} }] },
    { done: true, content: [{ type: "text" as const, text: "Touches Customer." }] },
  ];
  const sent: Msg[][] = [];
  const provider: Provider = { kind: "anthropic", model: "m", complete: async (_s, m) => { sent.push(JSON.parse(JSON.stringify(m))); return turns.shift()!; } };
  const r = await A.runAssistantSkill({ systemId: s.id, skill: "contour-workshop", request: "x", ask: true },
    { env: { CONTOUR_SKILLS_DIR: new URL("../../../skills/.agents/skills", import.meta.url).pathname }, provider });
  assert.equal(r.outcome, "Answered");
  const a = r as Extract<typeof r, { outcome: "Answered" }>;
  assert.equal(a.answer, "Touches Customer.");
  assert.deepEqual(a.relied, [{ id: mine.id, name: "Customer" }]);
  assert.deepEqual(a.read.map((x) => x.tool), ["retrieve_element", "retrieve_system_scope"]);
  const refused = sent[2].at(-1)!.content[0] as any; // the result of the second call
  assert.equal(refused.isError, true);
  assert.ok(!JSON.stringify(sent).includes("Stranger"));
});

test("the verify and reverse skills stay prompts to copy even with a provider", { skip }, async () => {
  const s = await sys();
  const provider: Provider = { kind: "anthropic", model: "m", complete: async () => { throw new Error("must not be called"); } };
  for (const skill of ["contour-verify", "contour-reverse"]) {
    const r = await A.runAssistantSkill({ systemId: s.id, skill, request: "x", ask: true }, { env: {}, provider });
    assert.equal(r.outcome, "Prompt To Copy");
  }
});

test("a missing skill file falls back to the prompt to copy", { skip }, async () => {
  const s = await sys();
  const provider: Provider = { kind: "anthropic", model: "m", complete: async () => { throw new Error("must not be called"); } };
  const r = await A.runAssistantSkill({ systemId: s.id, skill: "contour-workshop", request: "x", ask: true }, { env: { CONTOUR_SKILLS_DIR: "/nonexistent" }, provider });
  assert.equal(r.outcome, "Prompt To Copy");
});

test("when the provider refuses, is too small or is down, the run says so and offers the prompt to copy", { skip }, async () => {
  const s = await sys();
  const skills = { CONTOUR_SKILLS_DIR: new URL("../../../skills/.agents/skills", import.meta.url).pathname };
  const { ProviderRefused, ProviderTooLarge, ProviderUnavailable } = await import("../src/core/errors.js");
  for (const [err, outcome] of [[new ProviderRefused(), "Refused"], [new ProviderTooLarge(), "Too Large"], [new ProviderUnavailable(), "Provider Unavailable"]] as const) {
    const provider: Provider = { kind: "anthropic", model: "m", complete: async () => { throw err; } };
    const r = await A.runAssistantSkill({ systemId: s.id, skill: "contour-workshop", request: "x", ask: true }, { env: skills, provider });
    assert.equal(r.outcome, outcome);
    assert.match((r as any).prompt, /^Use the contour-workshop skill/);
  }
});

test("opening an element brings what it uses and what depends on it into scope", { skip }, async () => {
  const s = await sys();
  const order = await el(s, "DataObject", `Order ${u()}`);
  const cancel = await svc.storeElement({
    element: { name: `Cancel ${u()}`, elementType: T("Function"), systemId: s.id },
    record: { description: "cancels", steps: [{ modifies: order.name }], result: "Cancelled" },
    relationships: [{ verb: "modifies" as never, toElementId: order.id }],
  });
  const store = await svc.storeElement({
    element: { name: `Store ${u()}`, elementType: T("Component"), systemId: s.id },
    record: { description: "holds orders", performs: [cancel.name] },
    relationships: [{ verb: "performs" as never, toElementId: cancel.id }],
  });
  const ofCancel = await A.suggestScope(s.id, cancel.id);
  assert.deepEqual(ofCancel.map((x) => [x.name, x.group]), [[cancel.name, "opened"], [order.name, "uses"]]);
  const ofOrder = await A.suggestScope(s.id, order.id);
  assert.deepEqual(ofOrder.map((x) => [x.name, x.group]), [[order.name, "opened"], [cancel.name, "dependsOn"]]);
  assert.ok((await A.suggestScope(s.id, store.id)).some((x) => x.id === cancel.id && x.group === "uses"));
  assert.deepEqual(await A.suggestScope(s.id, s.id), []); // the System is already the whole scope
});

test("the Modeler's decisions go back with the request, and the report is laid out", { skip }, async () => {
  const s = await sys(), a = await el(s, "Actor", "Customer");
  const seen: Msg[][] = [];
  const report = { changes: [{ element: "Customer", type: "Actor", kind: "new", what: "Asks for refunds." }, { element: "Refund Requested", type: "Event", kind: "new", what: "Carries it." }], questions: ["Full refund?"] };
  const provider: Provider = { kind: "anthropic", model: "m", complete: async (_s, m) => { seen.push(JSON.parse(JSON.stringify(m))); return { done: true, content: [{ type: "text", text: `Scoped.\n\n\`\`\`json\n${JSON.stringify(report)}\n\`\`\`` }] }; } };
  const r = await A.runAssistantSkill(
    { systemId: s.id, elementIds: [a.id], skill: "contour-workshop", request: "Allow refunds", ask: true, decided: [{ question: "Who pays?", answer: "We do." }] },
    { env: { CONTOUR_SKILLS_DIR: new URL("../../../skills/.agents/skills", import.meta.url).pathname }, provider });
  assert.equal(r.outcome, "Answered");
  const got = r as Extract<typeof r, { outcome: "Answered" }>;
  assert.equal(seen[0].length, 1);
  assert.match((seen[0][0].content[0] as { text: string }).text, /Decided by the Modeler:\n- Who pays\? We do\./);
  assert.equal(got.answer, "Scoped.");
  assert.deepEqual(got.report!.changes.map((c) => [c.element, c.kind, c.id]), [["Customer", "change", a.id], ["Refund Requested", "new", null]]);
  assert.deepEqual(got.report!.questions, ["Full refund?"]);
});

test("an answer without a readable report is kept as text", () => {
  for (const text of ["Just prose.", "```json\n{not json}\n```", "```json\n{\"other\":1}\n```"]) {
    assert.deepEqual(A.parseReport(text), { report: null, rest: text });
  }
});

test("change impact reads the touched elements, the rules that bind and what is already wrong", { skip }, async () => {
  const s = await sys();
  const rule = `Refunds ${u()}`;
  await svc.storeRequirement(randomUUID(), rule, "Paid orders are refunded.", { home: { systemId: s.id } } as never);
  const name = `Cancel ${u()}`;
  const cancel = await svc.storeElement({ element: { name, elementType: T("Function"), systemId: s.id }, record: { description: "cancels", requirements: [rule], result: "Cancelled" } });
  const actor = await svc.storeElement({
    element: { name: `Customer ${u()}`, elementType: T("Actor"), systemId: s.id }, record: { description: "c", uses: [name] },
    relationships: [{ verb: "uses" as never, toElementId: cancel.id }],
  });
  const got = await A.readImpact({ systemId: s.id, elementId: cancel.id });
  assert.ok(got.elements.some((x) => x.id === actor.id && x.group === "dependsOn"));
  assert.deepEqual(got.rules.map((x) => [x.name, x.description]), [[rule, "Paid orders are refunded."]]);
  assert.ok(got.findings.some((x) => x.elementId === cancel.id && /performed by no Component/.test(x.finding)));
  assert.deepEqual(await A.readImpact({ systemId: s.id }), { elements: [], rules: [], findings: [] });
  // Over a draft, what was already broken is still listed.
  const csm = await import("../src/core/changeSets.js");
  const draft = await csm.openChangeSet({ systemId: s.id, title: "t" } as never) as { id?: string; changeSet?: { id: string } };
  const over = await A.readImpact({ systemId: s.id, elementId: cancel.id, changeSetId: draft.id ?? draft.changeSet!.id });
  assert.ok(over.findings.some((x) => x.elementId === cancel.id));
});
