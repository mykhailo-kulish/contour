# Assistant panel

A read-only panel opened from the **Ask the assistant** card on Home (and from the
inspector). Model: Function `Ask The Assistant` (Meanings UI), `Run Assistant Skill` and
`Read Assistant Settings` (core). Screens: `canvas/AssistantCopy.dc.html` and
`canvas/AssistantAnswer.dc.html`.

It reuses the Contour skills that already exist (`skills/`): the assistant adds no
instructions of its own. The engine adds only a fixed header — the System, the element and
Change Set in focus, the engine address, the Modeler's text.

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
`nodejs/src/ui/components/AssistantPanel.jsx` (opened from the top bar's Assistant button; the Home card
will open it once Home is built).

## What each mode does

| Skill | No provider | Provider configured |
|---|---|---|
| Scope a change (`contour-workshop`, loading, intake and scoping only; stops before staging) | Prompt to copy | Answered in the panel |
| Check against code (`contour-verify`) | Prompt to copy | Prompt to copy (needs the code) |
| Read a repository (`contour-reverse`) | Prompt to copy | Prompt to copy (needs the code) |

With a provider the model is given only the engine's read Functions as tools, so even a
skill that goes on to write cannot. An answer lists the elements it relied on as links, and a
"What was sent" disclosure shows the context before and after the call. If the provider
refuses, is too small for the context, or cannot be reached, the panel offers the prompt to
copy instead.

## Layout

Right column (360px) replaces the inspector: header with the mode chip (No provider · copy
mode, or the provider's name · read-only); "What is in focus" chips; the three skills, the
ones that need code marked; the request field; then either the generated prompt with
**Copy prompt**, or **Ask** and **Copy as prompt** over the answer card
(Scope, Must not disturb, Open question) and the "What was sent" disclosure. The panel has no
Save: it edits nothing.
