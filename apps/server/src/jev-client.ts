/** OpenRouter Decisions 传输与响应校验，题目与判定策略由调用方提供。 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";

export const JEV_ENDPOINT = "https://openrouter.ai/api/alpha/decisions";
export const DEFAULT_JEV_MODEL = "typesafe/jev-1.14";
export const DEFAULT_JEV_TIMEOUT_MS = 20_000;

export type JevQuestion =
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "noul"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] };

export type JevQuestions = Record<string, JevQuestion>;

export const DecisionResponseSchema = z
  .object({
    id: z.string().optional(),
    model: z.string().min(1),
    provider: z.string().optional(),
    answers: z.record(z.unknown()),
    usage: z
      .object({
        input_tokens: z.number().nonnegative().optional(),
        output_tokens: z.number().nonnegative().optional(),
        cost: z.number().nonnegative().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export interface JevUsage {
  input_tokens?: number;
  output_tokens?: number;
  cost?: number;
}

export interface JevDecision {
  answers: Record<string, unknown>;
  usage?: JevUsage;
  model?: string;
}

export class JevCallError extends Error {
  constructor(readonly kind: string, message: string) {
    super(message);
    this.name = "JevCallError";
  }
}

export interface JevClient {
  decide(context: Record<string, unknown>, questions: JevQuestions): Promise<JevDecision>;
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

/** key 只从 env / 文件读。 */
export function resolveJevKey(keyFile?: string): string | undefined {
  const fromEnv = process.env.OPENROUTER_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  const file = keyFile?.trim() || path.join(homedir(), ".config", "openrouter", "api_key");
  try {
    const line = readFileSync(file, "utf8")
      .split(/\r?\n/)
      .map((value) => value.trim())
      .find((value) => value.length > 0 && !value.startsWith("#"));
    return line?.replace(/^OPENROUTER_API_KEY=/, "").trim() || undefined;
  } catch {
    return undefined;
  }
}

export class OpenRouterDecisionsClient implements JevClient {
  private readonly model: string;
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly keyFile?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: { model?: string; endpoint?: string; timeoutMs?: number; keyFile?: string; fetchImpl?: typeof fetch } = {}) {
    this.model = opts.model ?? DEFAULT_JEV_MODEL;
    this.endpoint = opts.endpoint ?? JEV_ENDPOINT;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_JEV_TIMEOUT_MS;
    this.keyFile = opts.keyFile;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async decide(context: Record<string, unknown>, questions: JevQuestions): Promise<JevDecision> {
    const key = resolveJevKey(this.keyFile);
    if (!key) throw new JevCallError("no_key", "未配置 OPENROUTER_API_KEY");
    let response: Response;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          "X-Title": "ECUST Jev",
        },
        body: JSON.stringify({ model: this.model, state: context, questions }),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: "error",
      });
    } catch (error) {
      throw new JevCallError(isTimeout(error) ? "timeout" : "transport", "Jev 请求失败");
    }
    if (!response.ok) throw new JevCallError(`http_${response.status}`, `HTTP ${response.status}`);
    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      throw new JevCallError("schema", "Jev 返回不是 JSON");
    }
    const parsed = DecisionResponseSchema.safeParse(raw);
    if (!parsed.success) throw new JevCallError("schema", "Jev 返回形状不合法");
    return {
      answers: parsed.data.answers,
      ...(parsed.data.usage ? { usage: parsed.data.usage } : {}),
      model: parsed.data.model,
    };
  }
}

export function failureReasonOf(error: unknown): string {
  if (error instanceof JevCallError) return error.kind;
  if (error instanceof z.ZodError || error instanceof SyntaxError) return "schema";
  if (isTimeout(error)) return "timeout";
  return "transport";
}
