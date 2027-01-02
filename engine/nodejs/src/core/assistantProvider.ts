// The assistant's provider: none (default), the Anthropic API, or Amazon Bedrock.
//
// Chosen by deployment configuration, never by the model (Assistant Credentials Stay Out Of The Model):
//   CONTOUR_ASSISTANT_PROVIDER   none | anthropic | bedrock          (default none)
//   CONTOUR_ASSISTANT_MODEL      the provider's model id             (required for a provider)
//   ANTHROPIC_API_KEY            for anthropic
//   AWS_REGION + the AWS credential chain (role, profile, env, or AWS_BEARER_TOKEN_BEDROCK) for bedrock
// With none, or a provider that is missing what it needs, the engine makes no outbound call
// (Assistant Is Off By Default) and says why in the settings.
//
// The provider is a thin adapter over one turn of a tool-using conversation, in a neutral shape; the
// loop that runs the skill lives in assistant.ts.
import { ProviderRefused, ProviderTooLarge, ProviderUnavailable } from "./errors.js";

export type Block =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; toolUseId: string; content: string; isError?: boolean }
  // The provider's reasoning, kept only to hand back unchanged while the same answer is being read for.
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string | Uint8Array };
export interface Msg { role: "user" | "assistant"; content: Block[] }
export interface ToolDef { name: string; description: string; schema: Record<string, unknown> }
export interface Turn { content: Block[]; done: boolean }

// Given to a turn that is shown as it is written: each piece of text as it arrives, and a way to stop.
export interface Live { onText(delta: string): void; signal?: AbortSignal }

export interface Provider {
  kind: "anthropic" | "bedrock";
  model: string;
  /** One turn. Throws ProviderRefused, ProviderTooLarge or ProviderUnavailable. */
  complete(system: string, messages: Msg[], tools: ToolDef[], live?: Live): Promise<Turn>;
}

export type Config =
  | { provider: "none"; problem?: string }
  | { provider: "anthropic" | "bedrock"; model: string };

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const kind = (env.CONTOUR_ASSISTANT_PROVIDER ?? "none").trim().toLowerCase() || "none";
  if (kind === "none") return { provider: "none" };
  if (kind !== "anthropic" && kind !== "bedrock") {
    return { provider: "none", problem: `CONTOUR_ASSISTANT_PROVIDER must be none, anthropic or bedrock (got '${kind}').` };
  }
  const model = (env.CONTOUR_ASSISTANT_MODEL ?? "").trim();
  if (!model) return { provider: "none", problem: `CONTOUR_ASSISTANT_PROVIDER=${kind} needs CONTOUR_ASSISTANT_MODEL.` };
  if (kind === "anthropic" && !env.ANTHROPIC_API_KEY) {
    return { provider: "none", problem: "CONTOUR_ASSISTANT_PROVIDER=anthropic needs ANTHROPIC_API_KEY." };
  }
  if (kind === "bedrock" && !(env.AWS_REGION || env.AWS_DEFAULT_REGION)) {
    return { provider: "none", problem: "CONTOUR_ASSISTANT_PROVIDER=bedrock needs AWS_REGION." };
  }
  return { provider: kind, model };
}

// A model that reasons first spends this on the reasoning too, so it is well above what an answer needs.
const MAX_TOKENS = 16_000;
const OUT_OF_ROOM = "The model reached its output limit before finishing the answer. Ask for something shorter or narrower.";

// Only a refusal for size is a size problem; any other rejected request says what the provider said.
const TOO_LONG = /prompt is too long|input is too long|too many (input )?tokens|exceed[^.]{0,40}context (limit|window)|context (limit|window)[^.]{0,20}exceed/i;

function rejected(status: number | string, said: string): ProviderUnavailable {
  const detail = said.replace(/\s+/g, " ").trim().slice(0, 300);
  console.warn(`Assistant provider rejected the request (${status}): ${detail}`);
  return new ProviderUnavailable(`The provider answered ${status}${detail ? `: ${detail}` : ""}.`.replace(/\.\.$/, "."));
}

// One turn assembled from a provider's stream. A new text block after earlier text starts a new line.
function assembler(live: Live) {
  const blocks = new Map<number,
    | { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; json: string }
    | Extract<Block, { type: "thinking" | "redacted_thinking" }>>();
  let wrote = false;
  return {
    tool(i: number, id: string, name: string) { blocks.set(i, { type: "tool_use", id, name, json: "" }); },
    thinking(i: number, part: string, signature: string) {
      let b = blocks.get(i);
      if (!b) blocks.set(i, (b = { type: "thinking", thinking: "", signature: "" }));
      if (b.type !== "thinking") return;
      b.thinking += part;
      b.signature += signature;
    },
    redacted(i: number, data: string | Uint8Array) { blocks.set(i, { type: "redacted_thinking", data }); },
    json(i: number, part: string) { const b = blocks.get(i); if (b?.type === "tool_use") b.json += part; },
    text(i: number, part: string) {
      let b = blocks.get(i);
      if (!part) return;
      if (!b) {
        blocks.set(i, (b = { type: "text", text: "" }));
        if (wrote) live.onText("\n");
      }
      if (b.type !== "text") return;
      b.text += part;
      wrote = true;
      live.onText(part);
    },
    content(): Block[] {
      return [...blocks].sort(([a], [b]) => a - b).map(([, b]): Block => {
        if (b.type !== "tool_use") return b;
        let input: Record<string, unknown>;
        try { input = b.json ? JSON.parse(b.json) : {}; } catch { throw new ProviderUnavailable("The provider's answer was cut off."); }
        return { type: "tool_use", id: b.id, name: b.name, input };
      });
    },
  };
}

// The `data:` payloads of a server-sent event stream, however its bytes are split.
async function* events(body: ReadableStream<Uint8Array>): AsyncGenerator<Record<string, any>> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      if (line.startsWith("data:")) yield JSON.parse(line.slice(5));
    }
  }
}

const finish = (stop: string | undefined) => {
  if (stop === "refusal") throw new ProviderRefused();
  if (stop === "max_tokens") throw new ProviderTooLarge(OUT_OF_ROOM);
};

async function anthropicStream(body: ReadableStream<Uint8Array>, live: Live): Promise<Turn> {
  const out = assembler(live);
  let stop: string | undefined, whole = false;
  try {
    for await (const e of events(body)) {
      if (e.type === "content_block_start" && e.content_block.type === "tool_use") out.tool(e.index, e.content_block.id, e.content_block.name);
      else if (e.type === "content_block_start" && e.content_block.type === "thinking") out.thinking(e.index, e.content_block.thinking ?? "", e.content_block.signature ?? "");
      else if (e.type === "content_block_start" && e.content_block.type === "redacted_thinking") out.redacted(e.index, e.content_block.data);
      else if (e.type === "content_block_delta" && e.delta.type === "thinking_delta") out.thinking(e.index, e.delta.thinking, "");
      else if (e.type === "content_block_delta" && e.delta.type === "signature_delta") out.thinking(e.index, "", e.delta.signature);
      else if (e.type === "content_block_delta" && e.delta.type === "text_delta") out.text(e.index, e.delta.text);
      else if (e.type === "content_block_delta" && e.delta.type === "input_json_delta") out.json(e.index, e.delta.partial_json);
      else if (e.type === "message_delta") stop = e.delta.stop_reason ?? stop;
      else if (e.type === "message_stop") whole = true;
      else if (e.type === "error") throw new ProviderUnavailable("The provider stopped with an error.");
    }
  } catch (e) {
    if (e instanceof ProviderUnavailable) throw e;
    throw new ProviderUnavailable("The provider's answer was cut off.");
  }
  finish(stop);
  if (!whole) throw new ProviderUnavailable("The provider's answer was cut off.");
  return { content: out.content(), done: stop !== "tool_use" };
}

// ---- Anthropic Messages API ----
function anthropicProvider(model: string, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch): Provider {
  const base = (env.CONTOUR_ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/+$/, "");
  return {
    kind: "anthropic", model,
    async complete(system, messages, tools, live) {
      const body = {
        ...(live ? { stream: true } : {}),
        model, max_tokens: MAX_TOKENS, system,
        tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema })),
        messages: messages.map((m) => ({
          role: m.role,
          content: m.content.map((b) =>
            b.type === "text" ? { type: "text", text: b.text }
            : b.type === "thinking" || b.type === "redacted_thinking" ? b
            : b.type === "tool_use" ? { type: "tool_use", id: b.id, name: b.name, input: b.input }
            : { type: "tool_result", tool_use_id: b.toolUseId, content: b.content, ...(b.isError ? { is_error: true } : {}) }),
        })),
      };
      let res: Response;
      try {
        res = await fetchImpl(`${base}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY!, "anthropic-version": "2023-06-01" },
          body: JSON.stringify(body),
          signal: live?.signal,
        });
      } catch {
        throw new ProviderUnavailable();
      }
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        if (res.status === 413 || (res.status === 400 && TOO_LONG.test(detail))) throw new ProviderTooLarge();
        let said = "";
        try { said = String((JSON.parse(detail) as { error?: { message?: string } }).error?.message ?? ""); } catch { /* not the API's JSON: status only */ }
        throw rejected(res.status, said);
      }
      if (live && res.body && /event-stream/i.test(res.headers.get("content-type") ?? "")) return anthropicStream(res.body, live);
      const j = (await res.json()) as { content?: Array<Record<string, unknown>>; stop_reason?: string };
      finish(j.stop_reason);
      const content: Block[] = [];
      for (const b of j.content ?? []) {
        if (b.type === "text") content.push({ type: "text", text: String(b.text ?? "") });
        else if (b.type === "thinking") content.push({ type: "thinking", thinking: String(b.thinking ?? ""), signature: String(b.signature ?? "") });
        else if (b.type === "redacted_thinking") content.push({ type: "redacted_thinking", data: String(b.data ?? "") });
        else if (b.type === "tool_use") content.push({ type: "tool_use", id: String(b.id), name: String(b.name), input: (b.input ?? {}) as Record<string, unknown> });
      }
      // A gateway that answers whole is shown whole.
      for (const b of content) if (b.type === "text") live?.onText(b.text);
      return { content, done: j.stop_reason !== "tool_use" };
    },
  };
}

// ---- Amazon Bedrock (Converse API; credentials from the AWS chain, loaded only when used) ----
function bedrockProvider(model: string, env: NodeJS.ProcessEnv): Provider {
  let client: { send(c: unknown): Promise<unknown> } | undefined;
  return {
    kind: "bedrock", model,
    async complete(system, messages, tools, live) {
      const sdk = await import("@aws-sdk/client-bedrock-runtime");
      client ??= new sdk.BedrockRuntimeClient({ region: env.AWS_REGION || env.AWS_DEFAULT_REGION });
      const request = {
        modelId: model, system: [{ text: system }],
        inferenceConfig: { maxTokens: MAX_TOKENS },
        toolConfig: { tools: tools.map((t) => ({ toolSpec: { name: t.name, description: t.description, inputSchema: { json: t.schema as never } } })) },
        messages: messages.map((m) => ({
          role: m.role,
          content: m.content.map((b) =>
            b.type === "text" ? { text: b.text }
            : b.type === "thinking" ? { reasoningContent: { reasoningText: { text: b.thinking, signature: b.signature } } }
            : b.type === "redacted_thinking" ? { reasoningContent: { redactedContent: b.data } }
            : b.type === "tool_use" ? { toolUse: { toolUseId: b.id, name: b.name, input: b.input as never } }
            : { toolResult: { toolUseId: b.toolUseId, content: [{ text: b.content }], status: b.isError ? "error" : "success" } }),
        })) as never,
      };
      const failed = (e: unknown) => {
        const name = (e as { name?: string }).name ?? "";
        const msg = (e as { message?: string }).message ?? "";
        if (name === "ValidationException") return TOO_LONG.test(msg) ? new ProviderTooLarge() : rejected(name, msg);
        console.warn(`Assistant provider failed (${name}): ${msg.slice(0, 300)}`);
        return new ProviderUnavailable(`The provider could not be reached or answered with an error${name ? ` (${name})` : ""}.`);
      };
      const options = live?.signal ? { abortSignal: live.signal } : undefined;
      const send = client.send.bind(client) as (c: unknown, o?: unknown) => Promise<unknown>;
      if (live) {
        const turn = assembler(live);
        let stop: string | undefined;
        try {
          const res = (await send(new sdk.ConverseStreamCommand(request), options)) as { stream?: AsyncIterable<Record<string, any>> };
          for await (const e of res.stream ?? []) {
            const tool = e.contentBlockStart?.start?.toolUse;
            if (tool) turn.tool(e.contentBlockStart.contentBlockIndex, tool.toolUseId, tool.name);
            const d = e.contentBlockDelta;
            if (typeof d?.delta?.text === "string") turn.text(d.contentBlockIndex, d.delta.text);
            if (d?.delta?.toolUse) turn.json(d.contentBlockIndex, d.delta.toolUse.input ?? "");
            const r = d?.delta?.reasoningContent;
            if (r?.redactedContent) turn.redacted(d.contentBlockIndex, r.redactedContent);
            else if (r) turn.thinking(d.contentBlockIndex, r.text ?? "", r.signature ?? "");
            stop = e.messageStop?.stopReason ?? stop;
          }
        } catch (e) {
          throw failed(e);
        }
        if (stop === "content_filtered" || stop === "guardrail_intervened") throw new ProviderRefused();
        finish(stop);
        if (!stop) throw new ProviderUnavailable("The provider's answer was cut off.");
        return { content: turn.content(), done: stop !== "tool_use" };
      }
      let out: { output?: { message?: { content?: Array<Record<string, unknown>> } }; stopReason?: string };
      try {
        out = (await send(new sdk.ConverseCommand(request))) as typeof out;
      } catch (e) {
        throw failed(e);
      }
      if (out.stopReason === "content_filtered" || out.stopReason === "guardrail_intervened") throw new ProviderRefused();
      if (out.stopReason === "max_tokens") throw new ProviderTooLarge(OUT_OF_ROOM);
      const content: Block[] = [];
      for (const b of out.output?.message?.content ?? []) {
        if (typeof b.text === "string") content.push({ type: "text", text: b.text });
        else if (b.reasoningContent) {
          const r = b.reasoningContent as { reasoningText?: { text?: string; signature?: string }; redactedContent?: Uint8Array };
          if (r.redactedContent) content.push({ type: "redacted_thinking", data: r.redactedContent });
          else content.push({ type: "thinking", thinking: r.reasoningText?.text ?? "", signature: r.reasoningText?.signature ?? "" });
        }
        else if (b.toolUse) {
          const t = b.toolUse as { toolUseId: string; name: string; input: Record<string, unknown> };
          content.push({ type: "tool_use", id: t.toolUseId, name: t.name, input: t.input ?? {} });
        }
      }
      return { content, done: out.stopReason !== "tool_use" };
    },
  };
}

export function buildProvider(cfg: Config, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Provider | null {
  if (cfg.provider === "none") return null;
  return cfg.provider === "anthropic" ? anthropicProvider(cfg.model, env, fetchImpl) : bedrockProvider(cfg.model, env);
}
