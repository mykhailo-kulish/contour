# Assistant chat

A free-form, read-only chat about the model and what is in scope. This is the assistant's only
use for now; other uses (scoping a change, checking code, reading a repository) are left out
until their shape is clear.

Opened from the top bar's **Assistant** button, the **Ask the assistant** card on Home, or the
inspector. Model: Function `Ask The Assistant` (Meanings UI), `Run Assistant Skill` and
`Read Assistant Settings` (core). Screens: `canvas/AssistantSession.dc.html` (with a provider) and
`canvas/AssistantCopy.dc.html` (without one).

It runs the existing `contour` skill (`skills/`) and adds no instructions of its own. The engine
adds only a fixed header — the System, what is in scope, the Change Set in focus, the engine
address, the Modeler's text.

## Engine options (deployment configuration, not the model)

One provider, chosen when the engine is started. Default: none.

| Option | Meaning |
|---|---|
| none (default) | No outbound call. A question becomes a prompt to copy. |
| Anthropic API | The engine calls the Anthropic API. Needs an API key and a model name. |
| Amazon Bedrock | The engine calls Bedrock with the platform's AWS credentials. Needs a region and a model id. |

Credentials come from the engine's environment or platform role and are never put in the
model, sent to the browser, shown in an answer or logged. The option names are in `engine/README.md`; the implementation is
`nodejs/src/core/assistant.ts` and `assistantProvider.ts`, with the panel in
`nodejs/src/ui/components/AssistantPanel.jsx` (opened from the top bar's Assistant button or the Home card).

## What each mode does

With a provider, questions are answered in the chat. The model is given only the engine's read
Functions as tools. With no provider, or when the provider refuses, is too small for the context
or cannot be reached, the chat shows the prompt to copy to the Modeler's own agent.

## Session

Questions and answers follow one another. A follow-up sends the earlier ones again (the last
10), so a long session costs more. The browser holds the session, one per System: closing the
panel keeps it, reloading the page or **New session** drops it. The engine stores none of it.

Answers are model output, so they are shown as Markdown with raw HTML and images switched off
and web links written out as text. The only links are names of elements in scope or read.
Under each answer: **Copy answer**, the elements it
read, and **What was sent**.

## Scope

What is in scope is what is open plus what the Modeler adds, each filled in by the engine
(`Suggest Assistant Scope`):

| Open or added | In scope |
|---|---|
| An element, of any System | it, what it uses, and what depends on it one step away, in any System |
| A whole System (other than the one in focus) | that System |
| A Requirement, Guardrail or Bundle that is open | the elements it binds |
| Nothing | the whole System in focus |

**+ Add element or System** lists every System's elements. A chip opens its element; chips of other
Systems are marked with their System. What the Modeler takes out stays out until **Reset** or
**New session** (opening it brings it back). The assistant may read the System in focus and the
Systems something in scope comes from, and "What will be sent" names them, what is in scope and the
rules binding it. Filling in can bring in another System, so check that list before asking.

## Layout

The chat lies over everything right of the tree, so the tree stays usable: opening an element
there keeps the chat open and changes what is in scope. Opening one from the chat (a link in an
answer or a scope chip) closes it, so the element is seen; the session is kept.

Header: mode chip, draft chip, **New session**, close. Below it, the conversation with the
composer pinned under it (Enter sends, Shift+Enter adds a line), and beside them a context
column: what is in scope, the rules that bind it, and what will be sent. When the chat is
narrower than 860px the context column goes under the conversation.
