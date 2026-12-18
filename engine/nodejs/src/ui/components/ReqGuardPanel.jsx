// The Requirements + Guardrails + Bundles panel shown for every non-definition element:
// attach existing definitions (chips) or create a new Requirement/Guardrail. Requirement
// chips are blue, Guardrail chips purple (mockup), Bundle chips teal. Attaching edits the
// element's `requirements` / `guardrails` / `bundles` name lists; the element's Save writes
// them. The pickers never offer a deprecated definition or Bundle (Bundle Pickers Offer Only
// What Is In Reach) — the caller passes options already narrowed that way.
import { C } from "../theme.js";
import { AddButton } from "./primitives.jsx";
import { selectStyle } from "../theme.js";

function Chips({ names, chipColor, chipBg, onOpen, onRemove, emptyText, deprecated }) {
  if (!names.length) {
    return <span style={{ fontSize: 13, color: C.textDim, lineHeight: "36px" }}>{emptyText}</span>;
  }
  return names.map((name) => (
    <span key={name} style={{ display: "inline-flex", alignItems: "center", background: chipBg, borderRadius: 18 }}>
      <button
        onClick={() => onOpen(name)}
        style={{ background: "transparent", border: 0, color: chipColor, padding: "0 4px 0 14px", minHeight: 36, fontSize: 13, cursor: "pointer" }}
      >
        {name}{deprecated && deprecated.has(name) ? " (deprecated)" : ""}
      </button>
      <button
        aria-label={`Remove ${name}`}
        onClick={() => onRemove(name)}
        style={{ background: "transparent", border: 0, color: C.textDim, width: 36, minHeight: 36, fontSize: 12, cursor: "pointer" }}
      >
        ✕
      </button>
    </span>
  ));
}

function Column({ title, blurb, names, options, chipColor, chipBg, onOpen, onRemove, onAdd, onNew, deprecated }) {
  const free = options.filter((o) => names.indexOf(o) < 0);
  return (
    <div
      style={{
        flex: "1 1 300px",
        minWidth: 0,
        boxSizing: "border-box",
        background: C.panel,
        border: `1px solid ${C.line}`,
        borderRadius: 4,
        padding: "16px 18px",
        display: "flex",
        flexDirection: "column",
        gap: 10,
      }}
    >
      <span style={{ fontSize: 13, fontWeight: 500, color: C.text }}>{title}</span>
      <span style={{ fontSize: 12, color: C.textDim, lineHeight: 1.4 }}>{blurb}</span>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        <Chips names={names} chipColor={chipColor} chipBg={chipBg} onOpen={onOpen} onRemove={onRemove} emptyText="None attached." deprecated={deprecated} />
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <select
          aria-label={`Attach an existing ${title.toLowerCase()}`}
          value=""
          onChange={(e) => { if (e.target.value) onAdd(e.target.value); }}
          style={{ ...selectStyle, flex: 1 }}
        >
          <option value="">{free.length ? "Attach existing…" : "All attached"}</option>
          {free.map((o) => <option key={o} value={o}>{o}</option>)}
        </select>
        {onNew && <AddButton size="lg" onClick={onNew}>New</AddButton>}
      </div>
    </div>
  );
}

export function ReqGuardPanel({
  requirements, guardrails, bundles = [], reqOptions, grOptions, bnOptions = [], deprecated,
  onChange, onOpen, onNewReq, onNewGr, showBundles = true, blurbs = {},
}) {
  const setReq = (next) => onChange({ requirements: next });
  const setGr = (next) => onChange({ guardrails: next });
  const setBn = (next) => onChange({ bundles: next });
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 16 }}>
      <Column
        title="Requirements"
        blurb={blurbs.Requirements || "What this must achieve. It isn’t correct unless they are met."}
        names={requirements}
        options={reqOptions}
        chipColor={C.accent}
        chipBg={C.accentBg}
        onOpen={(n) => onOpen && onOpen("Requirement", n)}
        onRemove={(n) => setReq(requirements.filter((x) => x !== n))}
        onAdd={(n) => setReq([...requirements, n])}
        onNew={onNewReq}
        deprecated={deprecated}
      />
      <Column
        title="Guardrails"
        blurb={blurbs.Guardrails || "Boundaries it must stay inside: how the work may be done, not what to achieve."}
        names={guardrails}
        options={grOptions}
        chipColor={C.purple}
        chipBg={C.purpleBg}
        onOpen={(n) => onOpen && onOpen("Guardrail", n)}
        onRemove={(n) => setGr(guardrails.filter((x) => x !== n))}
        onAdd={(n) => setGr([...guardrails, n])}
        onNew={onNewGr}
        deprecated={deprecated}
      />
      {showBundles && (
        <Column
          title="Bundles"
          blurb={blurbs.Bundles || "Named sets of rules, applied whole: everything a Bundle holds binds this too."}
          names={bundles}
          options={bnOptions}
          chipColor={C.teal}
          chipBg={C.tealBg}
          onOpen={(n) => onOpen && onOpen("Bundle", n)}
          onRemove={(n) => setBn(bundles.filter((x) => x !== n))}
          onAdd={(n) => setBn([...bundles, n])}
          deprecated={deprecated}
        />
      )}
    </div>
  );
}
