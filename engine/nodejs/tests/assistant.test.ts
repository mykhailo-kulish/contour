// The assistant (Ask The Assistant / Run Assistant Skill / Read Assistant Settings).
// Config and the provider adapters need no database; the focus, the read tools and the run do —
// they need a disposable PostgreSQL (CONTOUR_TEST_DATABASE_URL, see bundles.test.ts).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readConfig, buildProvider, type Msg, type Provider } from "../src/core/assistantProvider.js";
import { ProviderRefused, ProviderTooLarge, ProviderUnavailable } from "../src/core/errors.js";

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

test("settings: no provider runs nothing here; a provider is named; no credential is ever returned", () => {
  const off = A.readAssistantSettings({});
  assert.equal(off.provider, "none");
  const env = { CONTOUR_ASSISTANT_PROVIDER: "anthropic", CONTOUR_ASSISTANT_MODEL: "m", ANTHROPIC_API_KEY: "sk-secret" };
  const on = A.readAssistantSettings(env);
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
  const h = A.header({ system: { id: "s1", name: "Orders" }, elements: [{ id: "e1", name: "Cancel Order", elementType: "Function" }], changeSet: { id: "c1", title: "Refund window", status: "draft" } }, " Cancel within a day ", "http://x/mcp");
  assert.match(h, /^Use the contour skill\.\n/);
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
    { systemId: s.id, elementIds: [f.id], request: "Allow refunds", ask: true, address: "http://e/mcp" },
    { env: {}, provider: null, fetchImpl: (async () => { called = true; throw new Error("no"); }) as never },
  );
  assert.equal(called, false);
  assert.equal(r.outcome, "Prompt To Copy");
  assert.match((r as any).prompt, new RegExp(`System: ${s.name} \\(${s.id}\\)`));
  assert.match((r as any).prompt, /Element: Customer \(Actor,/);
  assert.match((r as any).prompt, /Request: Allow refunds/);
});

test("focus outcomes: no such System, Element, Change Set", { skip }, async () => {
  const s = await sys(), other = await sys(), foreign = await el(other, "Actor", "Elsewhere");
  assert.deepEqual((await A.resolveFocus({ systemId: s.id, elementIds: [foreign.id] })).elements.map((e) => e.systemId), [other.id]);
  const run = (p: object) => A.runAssistantSkill({ systemId: s.id, request: "x", ...p } as never, { env: {}, provider: null });
  await assert.rejects(run({ systemId: randomUUID() }), { outcome: "No Such System" });
  await assert.rejects(run({ systemId: foreign.id }), { outcome: "No Such System" }); // not a System
  await assert.rejects(run({ elementIds: [randomUUID()] }), { outcome: "No Such Element" });
  await assert.rejects(run({ changeSetId: randomUUID() }), { outcome: "No Such Change Set" });
});

test("a provider answers, reading only the Systems in scope, and the answer names what it read", { skip }, async () => {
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
  const r = await A.runAssistantSkill({ systemId: s.id, request: "x", ask: true },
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

test("a question runs the contour skill, and a rule is read with its text", { skip }, async () => {
  const s = await sys();
  const rule = `Refunds ${u()}`;
  await svc.storeRequirement(randomUUID(), rule, "Paid orders are refunded.", { home: { systemId: s.id } } as never);
  const name = `Cancel ${u()}`;
  const cancel = await svc.storeElement({ element: { name, elementType: T("Function"), systemId: s.id }, record: { description: "cancels", requirements: [rule], result: "Cancelled" } });
  const actor = await svc.storeElement({
    element: { name: `Customer ${u()}`, elementType: T("Actor"), systemId: s.id }, record: { description: "c", uses: [name] },
    relationships: [{ verb: "uses" as never, toElementId: cancel.id }],
  });
  assert.ok((await A.suggestScope(s.id, cancel.id)).some((x) => x.id === actor.id && x.group === "dependsOn"));
  const turns = [
    { done: false, content: [{ type: "tool_use" as const, id: "1", name: "resolve_effective_set", input: { id: cancel.id } }] },
    { done: true, content: [{ type: "text" as const, text: "It must refund." }] },
  ];
  const sent: Msg[][] = [];
  let instructions = "";
  const provider: Provider = { kind: "anthropic", model: "m", complete: async (sys_, m) => { instructions = sys_; sent.push(JSON.parse(JSON.stringify(m))); return turns.shift()!; } };
  const r = await A.runAssistantSkill({ systemId: s.id, elementIds: [cancel.id], request: "What must it do?", ask: true },
    { env: { CONTOUR_SKILLS_DIR: new URL("../../../skills/.agents/skills", import.meta.url).pathname }, provider });
  assert.equal(r.outcome, "Answered");
  assert.match(instructions, /name: contour\n/);
  assert.match((sent[0][0].content[0] as { text: string }).text, /^Use the contour skill\.\n/);
  assert.match((sent[1].at(-1)!.content[0] as { content: string }).content, /Paid orders are refunded\./);
});


test("a missing skill file falls back to the prompt to copy", { skip }, async () => {
  const s = await sys();
  const provider: Provider = { kind: "anthropic", model: "m", complete: async () => { throw new Error("must not be called"); } };
  const r = await A.runAssistantSkill({ systemId: s.id, request: "x", ask: true }, { env: { CONTOUR_SKILLS_DIR: "/nonexistent" }, provider });
  assert.equal(r.outcome, "Prompt To Copy");
});

test("when the provider refuses, is too small or is down, the run says so and offers the prompt to copy", { skip }, async () => {
  const s = await sys();
  const skills = { CONTOUR_SKILLS_DIR: new URL("../../../skills/.agents/skills", import.meta.url).pathname };
  const { ProviderRefused, ProviderTooLarge, ProviderUnavailable } = await import("../src/core/errors.js");
  for (const [err, outcome] of [[new ProviderRefused(), "Refused"], [new ProviderTooLarge(), "Too Large"], [new ProviderUnavailable(), "Provider Unavailable"]] as const) {
    const provider: Provider = { kind: "anthropic", model: "m", complete: async () => { throw err; } };
    const r = await A.runAssistantSkill({ systemId: s.id, request: "x", ask: true }, { env: skills, provider });
    assert.equal(r.outcome, outcome);
    assert.match((r as any).prompt, /^Use the contour skill\./);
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

test("a follow-up sends the earlier turns, and the scope reaches the header", { skip }, async () => {
  const s = await sys(), a = await el(s, "Actor", "Customer"), b = await el(s, "Actor", "Clerk");
  const seen: Msg[][] = [];
  const provider: Provider = { kind: "anthropic", model: "m", complete: async (_s, m) => { seen.push(JSON.parse(JSON.stringify(m))); return { done: true, content: [{ type: "text", text: "Yes." }] }; } };
  const r = await A.runAssistantSkill(
    { systemId: s.id, elementIds: [a.id, b.id], request: "And then?", ask: true, history: [{ request: "First?", answer: "No." }] },
    { env: { CONTOUR_SKILLS_DIR: new URL("../../../skills/.agents/skills", import.meta.url).pathname }, provider });
  assert.equal(r.outcome, "Answered");
  assert.deepEqual(seen[0].map((m) => m.role), ["user", "assistant", "user"]);
  const last = (seen[0][2].content[0] as { text: string }).text;
  assert.match(last, /Element: Customer[\s\S]*Element: Clerk/);
  assert.match(r.prompt, /Earlier in this session:\nAsked: First\?\nAnswered: No\./);
  assert.ok(r.sent.some((x) => /1 earlier question and answer/.test(x)));
});

test("added elements are filled in like the opened one, across Systems, and only Systems in scope are read", { skip }, async () => {
  const home = await sys(), other = await sys(), third = await sys();
  const make = async (s: { id: string }, type: string, name: string, record: Record<string, unknown> = {}) =>
    svc.storeElement({ element: { name: `${name} ${u()}`, elementType: T(type), systemId: s.id }, record: { description: "d", ...record } });
  const homeName = (await svc.retrieveElement(home.id)).element.name;
  await svc.storeElement({ element: { name: homeName, elementType: T("Actor"), systemId: other.id }, record: { description: "the caller" } });
  const charge = await make(other, "Function", "Charge", { result: "Charged" });
  const api = await make(other, "Interface", "Pay API", { serves: homeName, exposes: [charge.name] });
  const note = await make(home, "DataObject", "Note");
  const write = await make(home, "Function", "Write", { result: "Written", steps: [{ modifies: note.name }] });
  const place = await make(home, "Function", "Place", { result: "Placed", steps: [{ uses: `${api.name} / ${charge.name}`, becomes: {} }] });

  const scope = await A.suggestScope(home.id, place.id, [note.id]);
  const by = new Map(scope.map((x) => [x.id, x]));
  assert.equal(by.get(place.id)!.group, "opened");
  assert.equal(by.get(note.id)!.group, "added");
  assert.equal(by.get(write.id)!.group, "dependsOn"); // brought in by the added Data Object
  assert.equal(by.get(charge.id)!.group, "uses"); // in the other System
  assert.equal(by.get(charge.id)!.systemId, other.id);
  // Added from another System, with nothing open.
  assert.ok((await A.suggestScope(home.id, null, [charge.id])).some((x) => x.id === place.id && x.group === "dependsOn"));

  const r = await A.resolveFocus({ systemId: home.id, elementIds: [charge.id, third.id] });
  assert.deepEqual(A.systemsInScope(r).map((x) => x.id), [home.id, other.id, third.id]);
  const h = A.header(r, "Why?", null);
  assert.match(h, new RegExp(`Element: ${charge.name} \\(Function, ${charge.id}\\) in `));
  assert.match(h, /System also in scope: /);

  const narrow = A.readTools(await A.resolveFocus({ systemId: home.id, elementIds: [place.id] }));
  await assert.rejects(() => narrow.call("retrieve_element", { id: charge.id }));
  await assert.rejects(() => narrow.call("retrieve_system_scope", { systemId: other.id }));
  const wide = A.readTools(r);
  await wide.call("retrieve_element", { id: charge.id });
  await wide.call("retrieve_system_scope", { systemId: third.id });
  await wide.call("resolve_effective_set", { id: charge.id });
});

// A provider stream as the Anthropic API sends it, cut into small pieces to cross line boundaries.
const sse = (events: unknown[]) => {
  const bytes = new TextEncoder().encode(events.map((e) => `event: x\ndata: ${JSON.stringify(e)}\n\n`).join(""));
  const body = new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7)); c.close(); } });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
};
const textBlock = (index: number, ...parts: string[]) => [
  { type: "content_block_start", index, content_block: { type: "text", text: "" } },
  ...parts.map((text) => ({ type: "content_block_delta", index, delta: { type: "text_delta", text } })),
];
const end = (stop_reason: string) => [{ type: "message_delta", delta: { stop_reason } }, { type: "message_stop" }];
const anthropicLive = (fetchImpl: typeof fetch) => buildProvider({ provider: "anthropic", model: "m" }, { ANTHROPIC_API_KEY: "k" }, fetchImpl)!;

test("a streamed turn is shown as it arrives and assembled, tool input included", async () => {
  const seen: string[] = [];
  let asked: { stream?: boolean } = {};
  const p = anthropicLive((async (_u: unknown, init: RequestInit) => {
    asked = JSON.parse(String(init.body));
    return sse([
      ...textBlock(0, "Let me ", "look — é."),
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "retrieve_element", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"id":' } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"abc"}' } },
      ...end("tool_use"),
    ]);
  }) as typeof fetch);
  const t = await p.complete("s", [], [], { onText: (d) => seen.push(d) });
  assert.equal(asked.stream, true);
  assert.deepEqual(seen, ["Let me ", "look — é."]);
  assert.deepEqual(t, { done: false, content: [{ type: "text", text: "Let me look — é." }, { type: "tool_use", id: "t1", name: "retrieve_element", input: { id: "abc" } }] });
});

test("a stream that ends early, errs or refuses is not taken for an answer", async () => {
  const run = (events: unknown[]) => anthropicLive((async () => sse(events)) as typeof fetch).complete("s", [], [], { onText: () => {} });
  await assert.rejects(run(textBlock(0, "half")), ProviderUnavailable);
  await assert.rejects(run([{ type: "error", error: { type: "overloaded_error" } }]), ProviderUnavailable);
  await assert.rejects(run([...textBlock(0, "x"), ...end("refusal")]), ProviderRefused);
  await assert.rejects(run([...textBlock(0, "x"), ...end("max_tokens")]), ProviderTooLarge);
});

test("reads are told as they happen, the answer keeps what was said before them, and a run can be stopped", async () => {
  const reads: Array<{ tool: string; target: string }> = [];
  const tools = { defs: [], reads, call: async () => { reads.push({ tool: "retrieve_element", target: "Cancel Order" }); return {}; } };
  const turns = [
    { done: false, content: [{ type: "text" as const, text: "Looking." }, { type: "tool_use" as const, id: "1", name: "retrieve_element", input: {} }] },
    { done: true, content: [{ type: "text" as const, text: "It refunds." }] },
  ];
  const events: unknown[] = [];
  let i = 0;
  const provider = { complete: async (_s: string, _m: unknown, _t: unknown, live?: { onText(d: string): void }) => {
    const t = turns[i++]!;
    live?.onText((t.content[0] as { text: string }).text);
    return t;
  } };
  assert.equal(await A.runLoop(provider, "s", "q", tools, [], { onEvent: (e) => events.push(e) }), "Looking.\n\nIt refunds.");
  assert.deepEqual(events, [{ type: "text", delta: "Looking." }, { type: "read", tool: "retrieve_element", target: "Cancel Order" }, { type: "text", delta: "It refunds." }]);

  const stop = new AbortController();
  let calls = 0;
  await assert.rejects(A.runLoop({ complete: async () => { calls++; stop.abort(); return turns[0]!; } }, "s", "q", tools, [], { signal: stop.signal }));
  assert.equal(calls, 1);
});

test("reasoning is kept and handed back unchanged while the provider reads", { skip }, async () => {
  const sent: any[] = [];
  const p = anthropicLive((async (_u: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return sse(sent.length === 1 ? [
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hm" } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
      { type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "xx" } },
      { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "t1", name: "check_model", input: {} } },
      ...end("tool_use"),
    ] : [...textBlock(0, "Done."), ...end("end_turn")]);
  }) as typeof fetch);
  const answer = await A.runLoop(p, "s", "q", { defs: [], call: async () => ({}) }, [], { onEvent: () => {} });
  assert.equal(answer, "Done.");
  assert.deepEqual(sent[1].messages[1].content.slice(0, 2), [
    { type: "thinking", thinking: "hm", signature: "sig" }, { type: "redacted_thinking", data: "xx" },
  ]);
});

test("a rejected request is a size problem only when it is about size", async () => {
  const run = (status: number, message: string) => anthropicLive((async () =>
    new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }), { status })) as typeof fetch)
    .complete("s", [], []);
  await assert.rejects(run(400, "prompt is too long: 210000 tokens > 200000 maximum"), ProviderTooLarge);
  await assert.rejects(run(413, "request too large"), ProviderTooLarge);
  await assert.rejects(run(400, "the block is bound to a different context"), (e: Error) =>
    e instanceof ProviderUnavailable && /bound to a different context/.test(e.message));
});
