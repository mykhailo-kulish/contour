// The default example: loaded once, on first start, when the engine holds no System, so a new Console
// opens on a complete model instead of an empty screen. The model itself is in sample/ as Contour v0.7
// YAML (checked by skills/contour-check.py): Order Management, the Payments System it depends on, and a
// small shared Bundle. This module loads those files and adds what a file cannot hold: one implemented,
// one committed and one draft Change Set, and the code baselines of most Components.
//
// CONTOUR_SAMPLE_MODEL=0 turns it off. It never runs against a database that already holds a System.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { parse } from "yaml";
import { query } from "./db.js";
import * as svc from "./service.js";
import * as cs from "./changeSets.js";
import * as bun from "./bundles.js";

const BY = "Contour sample model";
const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "sample");

type Rec = Record<string, unknown>;
type Named = Rec & { name: string };
interface Doc {
  System?: Rec & { name: string; functions?: Named[]; dataObjects?: Named[]; events?: Named[]; components?: Named[]; interfaces?: Named[] };
  Actor?: Named[];
  Requirement?: Definition[];
  Guardrail?: Definition[];
  Bundle?: Bundle[];
}
interface Definition { name: string; description: string; category?: string }
interface Bundle { name: string; description: string; category?: string; requirements?: Array<string | Definition>; guardrails?: Array<string | Definition>; bundles?: string[] }

const read = async (file: string) => parse(await fs.readFile(path.join(DIR, file), "utf8")) as Doc;
const without = ({ name: _, ...rest }: Named): Rec => rest;

export async function loadSampleModelIfEmpty(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (env.CONTOUR_SAMPLE_MODEL === "0") return false;
  const n = (await query<{ n: number }>("SELECT count(*)::int AS n FROM contour_element WHERE element_type = 'System'")).rows[0].n;
  if (n > 0) return false;
  await loadSampleModel();
  return true;
}

// The shared library: each Bundle with the definitions it is the home of. One already stored is left as it is.
async function loadShared(file: string) {
  for (const b of (await read(file)).Bundle ?? []) {
    if (await bun.retrieveBundle(b.name).then(() => true, () => false)) continue;
    const bundle = await bun.storeBundle({ name: b.name, description: b.description, category: b.category }, { changedBy: BY });
    const opts = (d: Definition) => ({ home: { bundleId: bundle.id }, category: d.category, changedBy: BY }) as never;
    for (const d of (b.requirements ?? []) as Definition[]) await svc.storeRequirement(randomUUID(), d.name, d.description, opts(d));
    for (const d of (b.guardrails ?? []) as Definition[]) await svc.storeGuardrail(randomUUID(), d.name, d.description, opts(d));
  }
}

// One System file: definitions and Bundles first, so every name an element lists already resolves.
async function loadSystem(file: string): Promise<{ systemId: string; ids: Map<string, string>; records: Map<string, Rec> }> {
  const doc = await read(file);
  const sys = doc.System!;
  const ids = new Map<string, string>(), records = new Map<string, Rec>();
  const store = async (name: string, elementType: string, record: Rec, id?: string, systemId?: string) => {
    const out = await svc.storeElement({
      element: { ...(id ? { id } : {}), name, elementType: elementType as never, ...(systemId ? { systemId } : {}) },
      record, changeNote: "Sample model", changedBy: BY,
    });
    ids.set(name, out.id);
    records.set(name, record);
    return out.id;
  };
  const systemId = await store(sys.name, "System", { description: sys.description });
  const opts = (d: Definition) => ({ home: { systemId }, category: d.category, changedBy: BY }) as never;
  for (const d of doc.Requirement ?? []) await svc.storeRequirement(randomUUID(), d.name, d.description, opts(d));
  for (const d of doc.Guardrail ?? []) await svc.storeGuardrail(randomUUID(), d.name, d.description, opts(d));
  for (const b of doc.Bundle ?? []) {
    await bun.storeBundle({
      name: b.name, description: b.description, category: b.category, systemId,
      requirements: (b.requirements ?? []) as string[], guardrails: (b.guardrails ?? []) as string[], bundles: b.bundles ?? [],
    }, { changedBy: BY });
  }
  const elements: Array<[string, Named[]]> = [
    ["Function", sys.functions ?? []], ["DataObject", sys.dataObjects ?? []], ["Event", sys.events ?? []],
    ["Actor", doc.Actor ?? []], ["Component", sys.components ?? []], ["Interface", sys.interfaces ?? []],
  ];
  for (const [type, list] of elements) for (const e of list) await store(e.name, type, without(e), undefined, systemId);
  // The System's own record last, now that what it groups exists.
  const { name, functions, dataObjects, events, components, interfaces, ...own } = sys;
  await store(name, "System", { ...own, groups: (components ?? []).map((c) => c.name) }, systemId);
  return { systemId, ids, records };
}

export async function loadSampleModel(): Promise<{ systemId: string }> {
  await loadShared(path.join("bundles", "web-security.yaml"));
  const pay = await loadSystem("payments.yaml"); // first: Order Management's steps go through its Interface
  const om = await loadSystem("order-management.yaml");
  const { systemId } = om;

  const baseline = (ids: Map<string, string>, component: string, repository: string, revision: string) =>
    cs.setComponentBaseline({ componentId: ids.get(component)!, repository, revision, branch: "main" });
  await baseline(pay.ids, "Payment Service", "github.com/example/payment-service", "5b1e0d4");
  await baseline(om.ids, "Warehouse Service", "github.com/example/warehouse-service", "c47a9f1");
  // The Notifier has no baseline on purpose: the Console says so rather than assume one.

  // A change to one element of Order Management, staged over what the file says about it.
  const stage = (changeSetId: string, name: string, elementType: string, change: (record: Rec) => Rec) =>
    cs.stageChange({ changeSetId, targetKind: "Element", operation: "store", id: om.ids.get(name)!, stagedBy: BY,
      payload: { name, elementType, record: change(structuredClone(om.records.get(name)!)) } });
  const open = (title: string) => cs.openChangeSet({ systemId, title, openedBy: "Sample Modeler" });

  // Implemented: committed and merged, so the Order Service's baseline is this merge.
  const done = await open("Show when each state was reached");
  await stage(done.id, "Track Order", "Function", (r) => ({ ...r, behavior: "Each state is shown with the time it was reached." }));
  const repository = "github.com/example/order-service";
  await cs.linkChangeSetBranch({ changeSetId: done.id, repository, branch: "track-times", componentId: om.ids.get("Order Service")! });
  await cs.reportBranchMerged({ repository, branch: "track-times", mergeSha: "9f3c2ab" });

  // Committed, waiting for its code to merge.
  const committed = await open("Retry a shipment message once");
  await stage(committed.id, "Announce Shipment", "Function", (r) => ({ ...r, behavior: "A message that bounces is tried once more an hour later." }));
  await cs.commitChangeSet(committed.id, { committedBy: BY });
  await cs.linkChangeSetBranch({ changeSetId: committed.id, repository: "github.com/example/notifier", branch: "retry-message", componentId: om.ids.get("Notifier")! });

  // Draft: a new way for Cancel Order to end, and what the customer is told then.
  const draft = await open("Add refund window");
  await stage(draft.id, "Cancel Order", "Function", (r) => ({
    ...r, alternatives: { ...(r.alternatives as Rec), "Window Closed": "The order was placed more than 24 hours ago." },
  }));
  await stage(draft.id, "Orders API", "Interface", (r) => {
    const exposes = r.exposes as Record<string, { responses: Rec }>;
    exposes["Cancel Order"].responses["Window Closed"] = 409;
    return r;
  });
  return { systemId };
}
