// The definition editor bodies (Meanings UI binding, perKind "Requirement/Guardrail" and "Bundle"):
//   • DefinitionMeta — category, status (Active / Deprecated), the home (read-only) and the Bundles
//     that hold it (Part of), shared by Requirements, Guardrails and Bundles.
//   • BundleMembers — the Requirements and Guardrails a Bundle holds and the Bundles it includes,
//     as chip columns; the pickers offer only what is in reach (Bundle Pickers Offer Only What Is
//     In Reach), computed by the caller with definitions.js.
//   • ResolvedContents — read-only: every rule the Bundle applies, flattened, with its path.
// Presentation over what the Console loaded; every write goes through Define Requirement or
// Guardrail / Define Bundle / Delete Definition in useModel.
import { C, inputStyle } from "../theme.js";
import { Field, Muted, SectionHead } from "./primitives.jsx";
import { ReqGuardPanel } from "./ReqGuardPanel.jsx";

function StatusToggle({ value, onChange }) {
  const opts = [["active", "Active"], ["deprecated", "Deprecated"]];
  return (
    <div role="radiogroup" aria-label="Status" style={{ display: "inline-flex", gap: 2, background: C.panel, border: `1px solid ${C.line}`, borderRadius: 4, padding: 2 }}>
      {opts.map(([v, label]) => {
        const on = (value || "active") === v;
        const tone = v === "deprecated" ? C.amber : C.accent;
        return (
          <button
            key={v}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => onChange(v)}
            style={{
              background: on ? (v === "deprecated" ? C.amberBg : C.accentBg) : "transparent",
              color: on ? tone : C.textDim,
              border: on ? `1px solid ${tone}` : "1px solid transparent",
              borderRadius: 3, padding: "6px 16px", fontSize: 13, fontWeight: 500, cursor: "pointer",
            }}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

export function DefinitionMeta({ buf, patch, categories, homeLabel, partOf, onOpenBundle }) {
  const listId = `categories-${buf.id}`;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 16, alignItems: "flex-end" }}>
        <Field label="Category (optional)" flex="1 1 240px" hint="Groups related rules, e.g. Security or Data protection.">
          <input
            aria-label="Category"
            list={listId}
            value={buf.category || ""}
            onChange={(e) => patch({ category: e.target.value })}
            style={inputStyle}
          />
          <datalist id={listId}>
            {(categories || []).map((c) => <option key={c} value={c} />)}
          </datalist>
        </Field>
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={{ fontSize: 12, color: C.textDim }}>Status</span>
          <StatusToggle value={buf.status} onChange={(v) => patch({ status: v })} />
        </div>
      </div>
      {buf.status === "deprecated" && (
        <Muted style={{ color: C.amber }}>
          Deprecated: it still binds everything that refers to it, but it is no longer offered for new attachments.
        </Muted>
      )}
      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px 24px", fontSize: 13, color: C.textDim }}>
        <span>Home: <span style={{ color: C.text }}>{homeLabel}</span></span>
        {partOf && (
          <span>
            Part of:{" "}
            {partOf.length === 0 ? <span style={{ color: C.text }}>no Bundle</span> : partOf.map((n, i) => (
              <span key={n}>
                {i ? ", " : ""}
                <button type="button" onClick={() => onOpenBundle(n)}
                  style={{ background: "transparent", border: 0, padding: 0, color: C.teal, fontSize: 13, cursor: "pointer" }}>{n}</button>
              </span>
            ))}
          </span>
        )}
      </div>
    </div>
  );
}

const MEMBER_BLURBS = {
  Requirements: "What everything this Bundle is attached to must achieve.",
  Guardrails: "Boundaries everything this Bundle is attached to must stay inside.",
  Bundles: "Other Bundles applied whole as part of this one.",
};

export function BundleMembers({ buf, patch, reqOptions, grOptions, bnOptions, deprecated, onOpen }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <SectionHead title="What it holds" hint="Applied whole wherever an element lists this Bundle." />
      <ReqGuardPanel
        requirements={buf.requirements || []}
        guardrails={buf.guardrails || []}
        bundles={buf.bundles || []}
        reqOptions={reqOptions}
        grOptions={grOptions}
        bnOptions={bnOptions}
        deprecated={deprecated}
        blurbs={MEMBER_BLURBS}
        onChange={patch}
        onOpen={onOpen}
      />
    </div>
  );
}

export function ResolvedContents({ entries, onOpen }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <SectionHead title="Resolved contents" hint="Everything it applies, through the Bundles it includes. Read-only." />
      {entries.length === 0 && <Muted>Nothing yet.</Muted>}
      {entries.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, background: C.panel, border: `1px solid ${C.line}`, borderRadius: 4, padding: "12px 16px" }}>
          {entries.map((e) => (
            <div key={`${e.kind}:${e.name}`} style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: "2px 10px" }}>
              <span style={{ fontSize: 11, letterSpacing: "0.6px", color: e.kind === "Requirement" ? C.accent : C.purple, minWidth: 92 }}>
                {e.kind.toUpperCase()}
              </span>
              <button type="button" onClick={() => onOpen(e.kind, e.name)}
                style={{ background: "transparent", border: 0, padding: 0, color: C.text, fontSize: 14, cursor: "pointer", textAlign: "left" }}>
                {e.name}
              </button>
              <span style={{ fontSize: 12, color: C.textDim }}>{e.paths.join(" · ")}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
