/**
 * --live 最小真实探针：使用业务客户端各发最多一次请求，短超时、无重试。
 * 只返回固定类别，绝不输出响应体、地址、凭据、原始异常或堆栈。
 */
import { OpenAiCompatClient } from "../packages/llm/src/index.ts";
import { parseDecisionForNpc } from "../packages/engine/src/v2/npc-protocol.ts";
import { loadLlmRoutes } from "../apps/server/src/llm-routes.ts";
import {
  OpenRouterDecisionsClient,
  failureReasonOf,
  type JevQuestions,
} from "../apps/server/src/jev-client.ts";

export const LIVE_TIMEOUT_CAP_MS = 8_000;

export type ProbeStatus =
  | "ok"
  | "auth"
  | "unreachable"
  | "timeout"
  | "rate_limit"
  | "bad_response"
  | "upstream_error"
  | "config"
  | "unknown";

export interface ProbeResult {
  ok: boolean;
  status: ProbeStatus;
  /** 实际发出的 fetch 次数（0 或 1） */
  requests: number;
}

export interface MainProbeInput {
  baseUrl: string;
  model: string;
  apiKey: string;
  timeoutMs: number;
}

export interface MainProbeOptions {
  fetchImpl?: typeof fetch;
  contentDir?: string;
  timeoutCapMs?: number;
}

function countingFetch(counter: { count: number }, impl?: typeof fetch): typeof fetch {
  return async (input, init) => {
    counter.count += 1;
    return (impl ?? fetch)(input, init);
  };
}

function probeTimeout(configured: number, cap?: number): number {
  return Math.max(1, Math.min(configured, cap ?? LIVE_TIMEOUT_CAP_MS));
}

export async function probeMainModel(
  input: MainProbeInput,
  options: MainProbeOptions = {},
): Promise<ProbeResult> {
  const timeoutMs = probeTimeout(input.timeoutMs, options.timeoutCapMs);
  const routes = options.contentDir
    ? await loadLlmRoutes(options.contentDir, { warn: () => undefined, log: () => undefined })
    : undefined;
  // 按用途的路由可以自带 timeoutMs；探针必须同时受“短超时”上限约束。
  const probeRoutes = routes?.conversation
    ? {
        ...routes,
        conversation: {
          ...routes.conversation,
          timeoutMs: Math.min(routes.conversation.timeoutMs ?? timeoutMs, timeoutMs),
        },
      }
    : routes;
  const counter = { count: 0 };
  const client = new OpenAiCompatClient({
    baseUrl: input.baseUrl,
    model: input.model,
    apiKey: input.apiKey,
    timeoutMs,
    fetchImpl: countingFetch(counter, options.fetchImpl),
    ...(probeRoutes ? { routes: probeRoutes } : {}),
  });
  try {
    const result = await client.chat({
      messages: [
        {
          role: "system",
          content:
            "你是试玩环境自检助手。只输出一个 JSON 对象，不要输出解释或 Markdown 围栏。" +
            "示例：{\"kind\":\"speak\",\"utterance\":{\"content\":\"自检通过\"}}",
        },
        {
          role: "user",
          content: "请按示例输出：kind 必须是 \"speak\"，utterance.content 写一句非空的中文短句。",
        },
      ],
      json: true,
      purpose: "conversation",
      temperature: 0,
      maxTokens: 160,
    });
    const decision = parseDecisionForNpc(result.raw);
    const content = decision?.utterance?.content;
    if (decision?.kind !== "speak" || typeof content !== "string" || content.trim() === "") {
      return { ok: false, status: "bad_response", requests: counter.count };
    }
    return { ok: true, status: "ok", requests: counter.count };
  } catch (error) {
    return { ok: false, status: classifyLlmError(error), requests: counter.count };
  }
}

export function classifyLlmError(error: unknown): ProbeStatus {
  const code = typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : "";
  if (code === "E_RATE_LIMITED") return "rate_limit";
  if (code === "E_LLM_TIMEOUT") return "timeout";
  if (code === "E_LLM_FORMAT" || code === "E_LLM_TRUNCATED") {
    const message = error instanceof Error ? error.message : "";
    const http = /HTTP (\d{3})/.exec(message);
    if (http) {
      const status = Number(http[1]);
      if (status === 401 || status === 403) return "auth";
      if (status === 429) return "rate_limit";
      if (status >= 500) return "upstream_error";
      return "bad_response";
    }
    if (message.startsWith("LLM 网络错误")) return "unreachable";
    return "bad_response";
  }
  return "unknown";
}

export const JEV_PROBE_QUESTIONS: JevQuestions = {
  ready: {
    type: "choice",
    instructions: "这是试玩环境自检，不涉及任何剧情或个人数据。请选择更符合的选项。",
    criteria: { yes: "已就绪", no: "未就绪" },
  },
};

const PROBE_OPTIONS = ["yes", "no"] as const;

/** 严格校验 Jev answers 信封与概率分布（对齐现有 choice 解码规则）。 */
export function validateJevProbeAnswers(answers: Record<string, unknown>): boolean {
  const keys = Object.keys(answers);
  if (keys.length !== 1 || keys[0] !== "ready") return false;
  const raw = answers.ready;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const record = raw as Record<string, unknown>;
  if (record.type !== undefined && record.type !== "choice") return false;
  if (typeof record.choice !== "string" || !PROBE_OPTIONS.includes(record.choice as (typeof PROBE_OPTIONS)[number])) return false;
  const probabilitiesRaw = record.probabilities;
  if (typeof probabilitiesRaw !== "object" || probabilitiesRaw === null || Array.isArray(probabilitiesRaw)) return false;
  const probabilities = probabilitiesRaw as Record<string, unknown>;
  if (Object.keys(probabilities).sort().join(",") !== [...PROBE_OPTIONS].sort().join(",")) return false;
  const values: number[] = [];
  for (const option of PROBE_OPTIONS) {
    const value = probabilities[option];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) return false;
    values.push(value);
  }
  const sum = values.reduce((acc, value) => acc + value, 0);
  if (Math.abs(sum - 1) > PROBE_OPTIONS.length * 0.005 + 1e-6) return false;
  if (probabilities[record.choice] !== Math.max(...values)) return false;
  if (record.confidence !== undefined) {
    if (typeof record.confidence !== "number" || !Number.isFinite(record.confidence) || record.confidence < 0 || record.confidence > 1) {
      return false;
    }
  }
  return true;
}

export interface JevProbeInput {
  endpoint: string;
  timeoutMs: number;
  /** 已按 jev-client 语义解析好的凭据（不打印） */
  key: string;
}

export interface JevProbeOptions {
  fetchImpl?: typeof fetch;
  timeoutCapMs?: number;
}

export async function probeJev(input: JevProbeInput, options: JevProbeOptions = {}): Promise<ProbeResult> {
  if (input.key.trim() === "") return { ok: false, status: "config", requests: 0 };
  const timeoutMs = probeTimeout(input.timeoutMs, options.timeoutCapMs);
  const counter = { count: 0 };
  const client = new OpenRouterDecisionsClient({
    endpoint: input.endpoint,
    timeoutMs,
    fetchImpl: countingFetch(counter, options.fetchImpl),
  });
  const previous = process.env.OPENROUTER_API_KEY;
  try {
    // 真实客户端从环境变量取 key；这里只对齐已解析的有效配置，不输出该值
    process.env.OPENROUTER_API_KEY = input.key;
    const decision = await client.decide({ probe: "playtest-self-check", synthetic: true }, JEV_PROBE_QUESTIONS);
    if (typeof decision.answers !== "object" || decision.answers === null || Array.isArray(decision.answers)) {
      return { ok: false, status: "bad_response", requests: counter.count };
    }
    if (!validateJevProbeAnswers(decision.answers)) {
      return { ok: false, status: "bad_response", requests: counter.count };
    }
    return { ok: true, status: "ok", requests: counter.count };
  } catch (error) {
    return { ok: false, status: classifyJevError(error), requests: counter.count };
  } finally {
    if (previous === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = previous;
  }
}

export function classifyJevError(error: unknown): ProbeStatus {
  const kind = failureReasonOf(error);
  if (kind === "timeout") return "timeout";
  if (kind === "transport") return "unreachable";
  if (kind === "schema") return "bad_response";
  if (kind === "no_key") return "config";
  const match = /^http_(\d+)$/.exec(kind);
  if (!match) return "unknown";
  const status = Number(match[1]);
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limit";
  if (status >= 500) return "upstream_error";
  return "bad_response";
}

export function statusLabel(status: ProbeStatus): string {
  switch (status) {
    case "ok":
      return "通过";
    case "auth":
      return "鉴权失败";
    case "unreachable":
      return "不可达";
    case "timeout":
      return "超时";
    case "rate_limit":
      return "限流";
    case "bad_response":
      return "响应不合法";
    case "upstream_error":
      return "上游服务错误";
    case "config":
      return "配置缺失";
    default:
      return "未知错误";
  }
}
