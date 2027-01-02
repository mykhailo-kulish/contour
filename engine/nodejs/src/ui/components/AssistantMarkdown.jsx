// The assistant's answer, shown as Markdown. It is model output, so it is treated as untrusted: raw
// HTML is not rendered, images are not loaded, and web links are shown as text. The only links are the
// element names the answer may point at.
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

const TO = "#element:";
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Turns each element name found in the text (not in code or an existing link) into a link to it.
function remarkElements(elements) {
  const byName = new Map((elements || []).map((e) => [e.name, e.id]));
  const names = [...byName.keys()].filter(Boolean).sort((a, b) => b.length - a.length);
  if (!names.length) return () => {};
  const re = new RegExp(`(?<![\\p{L}\\p{N}_])(${names.map(escape).join("|")})(?![\\p{L}\\p{N}_])`, "gu");
  const walk = (node) => {
    if (!node.children || node.type === "link" || node.type === "linkReference") return;
    node.children = node.children.flatMap((child) => {
      if (child.type !== "text") { walk(child); return [child]; }
      return child.value.split(re).map((part, i) =>
        i % 2 ? { type: "link", url: TO + byName.get(part), children: [{ type: "text", value: part }] } : { type: "text", value: part },
      ).filter((n) => n.type === "link" || n.value);
    });
  };
  return () => walk;
}

export function AssistantMarkdown({ text, elements, onOpenElement }) {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkElements(elements)]}
        components={{
          a: ({ href, children }) => href?.startsWith(TO)
            ? <button className="md-element" onClick={() => onOpenElement(href.slice(TO.length))}>{children}</button>
            : <span>{children}{href && !href.startsWith("#") ? ` (${href})` : ""}</span>,
          img: ({ alt }) => <span>{alt}</span>,
          table: ({ children }) => <div className="md-scroll"><table>{children}</table></div>,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
