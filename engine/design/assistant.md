# Assistant panel

A free-form chat about the model, around what is in scope.

A read-only panel opened from the **Ask the assistant** card on Home (and from the
inspector). Model: Function `Ask The Assistant` (Meanings UI), `Run Assistant Skill` and
`Read Assistant Settings` (core). Screen: `canvas/AssistantSession.dc.html` (the session), which supersedes the layout of
`canvas/AssistantCopy.dc.html` and `canvas/AssistantAnswer.dc.html`.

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
| Ask about the model (`contour`, the default: any question about the System and what is in scope) | Prompt to copy | Answered in the panel |
| Scope a change (`contour-workshop`, loading, intake and scoping only; stops before staging) | Prompt to copy | Answered in the panel |
| Check against code (`contour-verify`) | Prompt to copy | Prompt to copy (needs the code) |
| Read a repository (`contour-reverse`) | Prompt to copy | Prompt to copy (needs the code) |

With a provider the model is given only the engine's read Functions as tools, so even a
skill that goes on to write cannot. If the provider refuses, is too small for the context, or
cannot be reached, the turn offers the prompt to copy instead.

## Session

Questions and answers follow one another. A follow-up sends the earlier ones again (the last
10), so a long session costs more. The browser holds the session, one per System: closing the
panel keeps it, reloading the page or **New session** drops it. The engine stores none of it.

Answers are model output, so they are shown as Markdown with raw HTML and images switched off
and web links written out as text. The only links are names of elements in scope or read.
Under each answer: **Copy answer**, **Copy as prompt** (carries the session), the elements it
read, and **What was sent**.

## Scope

What is in scope follows what is open (`Suggest Assistant Scope`):

| Open | In scope |
|---|---|
| An element | it, what it uses, and what depends on it one step away |
| A Requirement, Guardrail or Bundle | the elements it binds |
| The System | nothing extra: the System is the whole scope |

Only elements of this System. Chips can be removed and **+ Add element** adds one; an edited
scope stays until **New session** or **Follow what I open**. The names in scope and of the
rules binding them are sent, and "What will be sent" lists them.

## Layout

A column beside the editor that replaces the inspector: 680px by default (at most what leaves
the editor 320px), resized by dragging its left edge or with the arrow keys, and expandable to
the full window. Below a 1100px window it lies over the editor, and opening an element from
it closes it. Top to bottom: header (mode chip, **New session**, expand, close), the thread,
and the composer pinned at the bottom: the request (Enter sends, Shift+Enter adds a line), the
scope, the skill, and **Ask** or **Copy prompt**. With no provider the thread holds the prompt
to copy. The panel has no Save: it edits nothing.
