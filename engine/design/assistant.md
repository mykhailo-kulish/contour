# Plan a change

A worksheet about one change, beside the editor. It is not a chat: no thread, no history, no
skill picker. Opened from the top bar's **Plan a change** or the Home card. Model: Function
`Plan a Change` (Meanings UI), `Read Change Impact`, `Run Assistant Skill` and
`Read Assistant Settings` (core). Screens: `canvas/PlanChange.dc.html` and
`canvas/PlanChangeNoProvider.dc.html`.

It reuses the Contour skills that already exist (`skills/`): the assistant adds no
instructions of its own. The engine adds only a fixed header — the System, what is touched,
the rules binding it, the Change Set in focus, the engine address, the change as the Modeler
wrote it, and what the Modeler has decided.

## Engine options (deployment configuration, not the model)

One provider, chosen when the engine is started. Default: none.

| Option | Meaning |
|---|---|
| none (default) | No outbound call. Every skill is a prompt to copy. |
| Anthropic API | The engine calls the Anthropic API. Needs an API key and a model name. |
| Amazon Bedrock | The engine calls Bedrock with the platform's AWS credentials. Needs a region and a model id. |

Credentials come from the engine's environment or platform role and are never put in the
model, sent to the browser, shown in an answer or logged. The option names are in `engine/README.md`; the implementation is
`nodejs/src/core/assistant.ts` and `assistantProvider.ts`, with the panel in
`nodejs/src/ui/components/PlanPanel.jsx`.

## The worksheet, top to bottom

| Section | Comes from | Without a provider |
|---|---|---|
| What should be different? | the Modeler, one sentence; **Suggest** | the sentence only |
| What it touches, then What changes after Suggest | the record; then the report (change, new, check), with **Open** or **Add** | what it touches |
| Must stay true | effective sets of the touched elements | same |
| Already broken here | Check Model on what is open, with **Fix** | same |
| You decide | the report's open questions; answers go back with the next Suggest | not shown |
| Start change set · Copy brief · Check against code | the Console; the last two are prompts for your own agent | same |

The plan follows what is open until the change is described; it then stays on that subject,
with **Make this about …** to move it and **Clear** to drop it. The browser keeps one plan per
System until reload; the engine stores none of it.

**Add** asks for the name (the suggested one filled in) and creates the element as the editor
does, into the draft if one is open. **Start change set** fills the title with the sentence.
The assistant itself writes nothing: a provider is given only read Functions as tools.

The report is the `json` block `contour-workshop` ends a scoping answer with. The shape is
defined in that skill, not by the engine. The rest of the answer is under **Reasoning**, shown
as Markdown with raw HTML and images off; an answer with no readable report is shown whole.
If the provider refuses, is too small for the context, or cannot be reached, the panel says so
and offers the brief to copy.

## Layout

A 520px column that replaces the inspector: header (title, subject, close), the worksheet
(scrolls), and the actions pinned at the bottom with one line saying where Suggest sends the
change and **What is sent**. Below a 1100px window it lies over the editor, and opening an
element from it closes it.
