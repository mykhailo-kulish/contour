// The sample model: loaded once, on first start, when the engine holds no System, so a new Console opens on
// something to read instead of an empty screen. It is a small, believable Order Management System beside a
// Payments System it depends on — complete enough to read, and deliberately unfinished in a few places (one
// contradiction, a handful of gaps, a Bundle nothing applies, a draft Change Set, Components with and
// without a recorded code baseline) so System Home has something to show.
//
// CONTOUR_SAMPLE_MODEL=0 turns it off. It never runs against a database that already holds a System.
import { query } from "./db.js";
import * as svc from "./service.js";
import * as cs from "./changeSets.js";
import * as bun from "./bundles.js";

const BY = "Contour sample model";
type T = "System" | "Component" | "Interface" | "Function" | "DataObject" | "Event" | "Actor";
const el = (name: string, elementType: T, systemId: string | null, record: Record<string, unknown>) =>
  svc.storeElement({ element: { name, elementType: elementType as never, ...(systemId ? { systemId } : {}) }, record, changeNote: "Sample model", changedBy: BY });

export async function loadSampleModelIfEmpty(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (env.CONTOUR_SAMPLE_MODEL === "0") return false;
  const n = (await query<{ n: number }>("SELECT count(*)::int AS n FROM contour_element WHERE element_type = 'System'")).rows[0].n;
  if (n > 0) return false;
  await loadSampleModel();
  return true;
}

export async function loadSampleModel(): Promise<{ systemId: string }> {

  // --- Payments: the neighbour Order Management depends on ---
  const pay = await el("Payments", "System", null, {
    description: "Takes card payments for the other Systems.", groups: ["Payment Service"],
  });
  await el("Payment Service", "Component", pay.id, {
    description: "Charges cards through the card processor.", performs: ["Charge Card"],
    rationale: "One deployable keeps card handling in a single place.",
  });
  await el("Charge Card", "Function", pay.id, {
    description: "Charges a card for an amount and says whether it went through.",
    steps: [], result: "Charged", alternatives: { Declined: "The card was declined." },
  });
  await el("Order Management", "Actor", pay.id, { description: "The System that asks Payments to charge a card.", uses: ["Charge Card"] });
  await el("Payments API", "Interface", pay.id, {
    description: "How other Systems ask for a charge.", serves: "Order Management", exposes: ["Charge Card"],
    binding: { style: "HTTPS API" }, rationale: "Other Systems reach Payments only through this one door.",
  });

  // --- Order Management ---
  const sys = await el("Order Management", "System", null, {
    description: "Lets customers place, change and follow orders, and warehouse staff pick them.",
    groups: ["Order Service", "Order Store", "Notifier"],
  });
  const own = { systemId: sys.id } as const;
  const sd = (id: string | null, name: string, d: string, kind: "Requirement" | "Guardrail") =>
    (kind === "Requirement" ? svc.storeRequirement : svc.storeGuardrail)(id, name, d, { home: own, changedBy: BY } as never);
  await sd(null, "Orders Are Never Lost", "Once an order is accepted it stays recorded, even if a later step fails.", "Requirement");
  await sd(null, "Refund Follows Cancellation", "A cancelled order that was paid is refunded in full.", "Requirement");
  await sd(null, "Charges Are Idempotent", "Asking for the same charge twice charges the card once.", "Requirement");
  await sd(null, "Orders Kept Seven Years", "Order records are kept for seven years, then removed.", "Requirement");
  await sd(null, "No Card Data Stored", "Card numbers are never stored in this System.", "Guardrail");
  await bun.storeBundle({ name: "Payment Rules", description: "What every part that touches payment must respect.", category: "Security", systemId: sys.id, requirements: ["Charges Are Idempotent"], guardrails: ["No Card Data Stored"] }, { changedBy: BY });
  await bun.storeBundle({ name: "Retention Policy", description: "How long records are kept. Nothing applies it yet.", category: "Compliance", systemId: sys.id, requirements: ["Orders Kept Seven Years"] }, { changedBy: BY });

  await el("Customer", "Actor", sys.id, {
    description: "Places orders and follows them.", uses: ["Place Order", "Cancel Order", "Track Order"],
    rationale: "Everything a customer does is one of these three.",
  });
  await el("Place Order", "Function", sys.id, {
    description: "Takes a basket and a card and records the order once the charge goes through.",
    steps: [{ uses: "Payments API / Charge Card", becomes: { Declined: "Payment Declined" } }, { modifies: "Order" }],
    result: "Order Placed", alternatives: { "Payment Declined": "The card was declined, so no order is recorded." },
    requirements: ["Orders Are Never Lost"], bundles: ["Payment Rules"],
  });
  await el("Cancel Order", "Function", sys.id, {
    description: "Cancels an order that has not shipped and refunds it.",
    steps: [{ modifies: "Order" }], result: "Order Cancelled", alternatives: { "Already Shipped": "The order has shipped and cannot be cancelled." },
    requirements: ["Refund Follows Cancellation"],
  });
  await el("Track Order", "Function", sys.id, {
    description: "Shows where an order is.", steps: [{ reads: "Order" }], result: "Order Shown",
  });
  await el("Order", "DataObject", sys.id, { description: "An order: who placed it, what is in it and its state.", schema: { id: "string", state: "string" } });
  await el("Order History", "DataObject", sys.id, { description: "Every state an order has been through.", schema: { orderId: "string", state: "string" } });
  await el("Order Placed", "Event", sys.id, { description: "An order was accepted and recorded.", schema: { orderId: "string" } });
  await el("Order Service", "Component", sys.id, {
    description: "Takes and changes orders.", performs: ["Place Order"], owns: ["Order"], produces: ["Order Placed"],
    rationale: "Order rules change together, so they live together.", guardrails: ["No Card Data Stored"],
  });
  await el("Order Store", "Component", sys.id, {
    description: "Keeps the history of orders.", owns: ["Order History"], rationale: "History is read far more than it is written, so it lives apart.",
  });
  await el("Notifier", "Component", sys.id, {
    description: "Tells customers when their order changes.", performs: ["Cancel Order"],
  }); // modifies an Order owned by the Order Service: the sample's one contradiction
  await el("Orders API", "Interface", sys.id, {
    description: "How customers reach their orders.", serves: "Customer", exposes: ["Place Order", "Track Order"],
    binding: { style: "Web UI" }, rationale: "Customers use one front door.",
  });

  // A baseline for the Order Service only: the Order Store has none, the Notifier none.
  const comps = await svc.searchSpecifications({ systemId: sys.id, elementType: "Component", pageSize: 50 } as never);
  const svcId = comps.items.find((i: { name: string }) => i.name === "Order Service")?.id;
  if (svcId) await cs.setComponentBaseline({ componentId: svcId, repository: "github.com/example/order-service", revision: "9f3c2ab", branch: "main" });

  // One committed Change Set (the Warehouse Clerk) and one draft in progress (a refund window).
  const done = await cs.openChangeSet({ systemId: sys.id, title: "Add Warehouse Clerk", openedBy: "Sample Modeler" });
  await cs.stageChange({ changeSetId: done.id, targetKind: "Element", operation: "store", id: null, stagedBy: BY,
    payload: { name: "Pick Order", elementType: "Function", record: { description: "Picks the items of an order from the shelves.", steps: [{ reads: "Order" }], result: "Order Picked" } } });
  await cs.stageChange({ changeSetId: done.id, targetKind: "Element", operation: "store", id: null, stagedBy: BY,
    payload: { name: "Warehouse Clerk", elementType: "Actor", record: { description: "Picks and packs orders.", uses: ["Pick Order"] } } });
  await cs.commitChangeSet(done.id, { committedBy: BY });

  const draft = await cs.openChangeSet({ systemId: sys.id, title: "Add refund window", openedBy: "Sample Modeler" });
  await cs.stageChange({ changeSetId: draft.id, targetKind: "Element", operation: "store", id: null, stagedBy: BY,
    payload: { name: "Refund Order", elementType: "Function", record: { description: "Refunds a cancelled order inside a 24-hour window.", steps: [{ modifies: "Order" }], result: "Order Refunded", alternatives: { "Window Closed": "More than 24 hours have passed." } } } });
  return { systemId: sys.id };
}
