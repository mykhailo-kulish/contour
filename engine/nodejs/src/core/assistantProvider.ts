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
  | { type: "tool_result"; toolUseId: string; content: string; isError?: boolean };
export interface Msg { role: "user" | "assistant"; content: Block[] }
export interface ToolDef { name: string; description: string; schema: Record<string, unknown> }
export interface Turn { content: Block[]; done: boolean }

export interface Provider {
  kind: "anthropic" | "bedrock";
  model: string;
  /** One turn. Throws ProviderRefused, ProviderTooLarge or ProviderUnavailable. */
  complete(system: string, messages: Msg[], tools: ToolDef[]): Promise<Turn>;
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

const MAX_TOKENS = 4096;

// ---- Anthropic Messages API ----
function anthropicProvider(model: string, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch): Provider {
  const base = (env.CONTOUR_ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/+$/, "");
  return {
    kind: "anthropic", model,
    async complete(system, messages, tools) {
      const body = {
        model, max_tokens: MAX_TOKENS, system,
        tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema })),
        messages: messages.map((m) => ({
          role: m.role,
          content: m.content.map((b) =>
            b.type === "text" ? { type: "text", text: b.text }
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
        });
      } catch {
        throw new ProviderUnavailable();
      }
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        if (res.status === 413 || /prompt is too long|too many tokens|context/i.test(detail) && res.status === 400) throw new ProviderTooLarge();
        throw new ProviderUnavailable(`The provider answered ${res.status}.`);
      }
      const j = (await res.json()) as { content?: Array<Record<string, unknown>>; stop_reason?: string };
      if (j.stop_reason === "refusal") throw new ProviderRefused();
      if (j.stop_reason === "max_tokens") throw new ProviderTooLarge("The answer did not fit the provider's output limit.");
      const content: Block[] = [];
      for (const b of j.content ?? []) {
        if (b.type === "text") content.push({ type: "text", text: String(b.text ?? "") });
        else if (b.type === "tool_use") content.push({ type: "tool_use", id: String(b.id), name: String(b.name), input: (b.input ?? {}) as Record<string, unknown> });
      }
      return { content, done: j.stop_reason !== "tool_use" };
    },
  };
}

// ---- Amazon Bedrock (Converse API; credentials from the AWS chain, loaded only when used) ----
function bedrockProvider(model: string, env: NodeJS.ProcessEnv): Provider {
  let client: { send(c: unknown): Promise<unknown> } | undefined;
  return {
    kind: "bedrock", model,
    async complete(system, messages, tools) {
      const sdk = await import("@aws-sdk/client-bedrock-runtime");
      client ??= new sdk.BedrockRuntimeClient({ region: env.AWS_REGION || env.AWS_DEFAULT_REGION });
      const cmd = new sdk.ConverseCommand({
        modelId: model, system: [{ text: system }],
        inferenceConfig: { maxTokens: MAX_TOKENS },
        toolConfig: { tools: tools.map((t) => ({ toolSpec: { name: t.name, description: t.description, inputSchema: { json: t.schema as never } } })) },
        messages: messages.map((m) => ({
          role: m.role,
          content: m.content.map((b) =>
            b.type === "text" ? { text: b.text }
            : b.type === "tool_use" ? { toolUse: { toolUseId: b.id, name: b.name, input: b.input as never } }
            : { toolResult: { toolUseId: b.toolUseId, content: [{ text: b.content }], status: b.isError ? "error" : "success" } }),
        })) as never,
      });
      let out: { output?: { message?: { content?: Array<Record<string, unknown>> } }; stopReason?: string };
      try {
        out = (await client.send(cmd)) as typeof out;
      } catch (e) {
        const name = (e as { name?: string }).name ?? "";
        const msg = (e as { message?: string }).message ?? "";
        if (name === "ValidationException" && /too long|too many tokens|context|input is too/i.test(msg)) throw new ProviderTooLarge();
        throw new ProviderUnavailable("The provider could not be reached or answered with an error.");
      }
      if (out.stopReason === "content_filtered" || out.stopReason === "guardrail_intervened") throw new ProviderRefused();
      if (out.stopReason === "max_tokens") throw new ProviderTooLarge("The answer did not fit the provider's output limit.");
      const content: Block[] = [];
      for (const b of out.output?.message?.content ?? []) {
        if (typeof b.text === "string") content.push({ type: "text", text: b.text });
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
