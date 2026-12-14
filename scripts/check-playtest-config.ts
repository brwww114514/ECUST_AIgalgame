/**
 * 试玩环境自检：按现有 config.ts / bootstrap.ts / jev-client.ts 的真实语义
 * 解析主模型、Jev、审核器配置。只读配置与本地保存的设置，不发请求。
 */
import { homedir } from "node:os";
import path from "node:path";
import { loadPersistedLlmSettings } from "../apps/server/src/settings.ts";
import {
  DEFAULT_JEV_MODEL,
  DEFAULT_JEV_TIMEOUT_MS,
  JEV_ENDPOINT,
  resolveJevKey,
} from "../apps/server/src/jev-client.ts";
import {
  classifyEndpoint,
  effectiveEnv,
  looksLikePlaceholder,
  readEnv,
  sourceOfKeys,
  type EnvMap,
  type GatewayReference,
} from "./check-playtest-env.ts";
import { analyzeAuditConfig, type AuditAnalysis } from "./check-playtest-audit.ts";
import type { Finding } from "./check-playtest-types.ts";
import { validateBaseUrl, validateJevEndpoint, validateSavedMain } from "./check-playtest-validate.ts";

// 与 apps/server/src/config.ts 保持一致（该文件 loadConfig 会生成/告警管理员令牌，不直接调用）
export const LLM_MODEL_DEFAULT = "deepseek-v4.1-flash";
export const LLM_TIMEOUT_DEFAULT_MS = 20_000;

export interface MainModelConfig {
  mode: "env" | "saved" | "offline";
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  timeoutMs?: number;
  endpointKind: "capture-gateway" | "direct-or-other" | "unset";
  sourceLabel: string;
  savedSettingsPresent: boolean;
  savedSettingsOverridden: boolean;
}

export interface JevConfig {
  endpoint: string;
  endpointKind: "capture-gateway" | "direct-or-other" | "unset";
  timeoutMs: number;
  model: string;
  key?: string;
  keySource: "env" | "file" | "none";
}

export interface PlaytestConfigAnalysis {
  contentDir: string;
  llm: MainModelConfig;
  jev: JevConfig;
  audit: AuditAnalysis;
  errors: Finding[];
  warnings: Finding[];
  notes: string[];
}

export interface AnalyzeConfigOptions {
  cwd: string;
  baseEnv: EnvMap;
  dotenv: Record<string, string>;
  gatewayReference?: GatewayReference;
  homeDir?: string;
}

const LLM_KEYS = [
  "GALGAME_LLM_BASE_URL",
  "GALGAME_LLM_API_KEY",
  "GALGAME_LLM_MODEL",
  "GALGAME_LLM_TIMEOUT_MS",
] as const;

export function resolveHomeDir(env: EnvMap): string {
  const home = env.HOME?.trim();
  return home ? home : homedir();
}

/** 对齐 jev-client.resolveJevKey：先环境变量，再默认 key 文件；不返回/打印 key 内容。 */
export function resolveJevCredential(
  env: EnvMap,
  homeDir: string,
): { key?: string; source: "env" | "file" | "none" } {
  const fromEnv = env.OPENROUTER_API_KEY?.trim();
  if (fromEnv) return { key: fromEnv, source: "env" };
  const previous = process.env.OPENROUTER_API_KEY;
  try {
    // 只让真实客户端凭证解析读“有效环境”，避免把测试进程里的真实 key 当作回退源
    process.env.OPENROUTER_API_KEY = "";
    const key = resolveJevKey(path.join(homeDir, ".config", "openrouter", "api_key"));
    return key ? { key, source: "file" } : { source: "none" };
  } finally {
    if (previous === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = previous;
  }
}

export async function analyzePlaytestConfig(options: AnalyzeConfigOptions): Promise<PlaytestConfigAnalysis> {
  const { cwd, baseEnv, dotenv } = options;
  const env = effectiveEnv(baseEnv, dotenv);
  const errors: Finding[] = [];
  const warnings: Finding[] = [];
  const notes: string[] = [];
  const dataDir = path.resolve(cwd, readEnv(env, "GALGAME_DATA_DIR", "data"));
  const contentDir = path.resolve(cwd, readEnv(env, "GALGAME_CONTENT_DIR", "content"));
  const homeDir = options.homeDir ?? resolveHomeDir(env);
  const saved = await loadPersistedLlmSettings(path.join(dataDir, "llm-settings.json"));

  // ---- V2 主模型：环境变量（项目 .env 覆盖同名环境变量）> 上次保存的设置 > 离线 MOCK
  const envBase = readEnv(env, "GALGAME_LLM_BASE_URL", "");
  const envKey = readEnv(env, "GALGAME_LLM_API_KEY", "");
  const envModel = readEnv(env, "GALGAME_LLM_MODEL", LLM_MODEL_DEFAULT);
  const llmTimeoutRaw = readEnv(env, "GALGAME_LLM_TIMEOUT_MS", String(LLM_TIMEOUT_DEFAULT_MS));
  const llmTimeout = Number(llmTimeoutRaw);
  const llmTimeoutValid = Number.isFinite(llmTimeout) && llmTimeout > 0;
  const envConfigured = envBase !== "" && envKey !== "";
  const mode: MainModelConfig["mode"] = envConfigured ? "env" : saved ? "saved" : "offline";

  if (!envConfigured) {
    const partial = envBase !== "" || envKey !== "";
    if (partial) {
      const missing = [
        ...(envBase === "" ? ["GALGAME_LLM_BASE_URL"] : []),
        ...(envKey === "" ? ["GALGAME_LLM_API_KEY"] : []),
      ];
      warnings.push({
        level: "warning",
        component: "llm",
        text: `GALGAME_LLM_* 配置不完整（缺 ${missing.join("、")}），启动时不会启用环境里的主模型` +
          (saved ? "；将采用上次保存的模型设置" : "；且没有上次保存的设置，将走离线 MOCK") +
          ` → 补齐 ${missing.join("、")}（或在界面接入主模型）`,
      });
    }
    if (envBase !== "" && looksLikePlaceholder(envBase)) {
      warnings.push({ level: "warning", component: "llm", text: "GALGAME_LLM_BASE_URL 仍是模板占位值 → 替换为专用测试地址" });
    }
    if (envKey !== "" && looksLikePlaceholder(envKey)) {
      warnings.push({ level: "warning", component: "llm", text: "GALGAME_LLM_API_KEY 仍是模板占位值 → 替换为专用测试凭据" });
    }
  }

  let timeoutMs: number | undefined;
  if (mode === "env") {
    validateBaseUrl(envBase, "GALGAME_LLM_BASE_URL", errors);
    if (looksLikePlaceholder(envKey)) {
      errors.push({ level: "error", component: "llm", text: "GALGAME_LLM_API_KEY 仍是模板占位值 → 替换为专用测试凭据" });
    }
    if (looksLikePlaceholder(envModel)) {
      errors.push({ level: "error", component: "llm", text: "GALGAME_LLM_MODEL 仍是模板占位值 → 改为实际模型名" });
    }
    if (!llmTimeoutValid) {
      errors.push({ level: "error", component: "llm", text: "GALGAME_LLM_TIMEOUT_MS 不是有效的正数 → 设为正整数毫秒（例如 20000）" });
    } else {
      timeoutMs = llmTimeout;
    }
  } else if (mode === "saved" && saved) {
    validateSavedMain(saved, errors);
    if (!llmTimeoutValid) {
      errors.push({ level: "error", component: "llm", text: "GALGAME_LLM_TIMEOUT_MS 不是有效的正数 → 设为正整数毫秒（例如 20000）" });
    } else {
      timeoutMs = llmTimeout;
    }
  } else {
    errors.push({
      level: "error",
      component: "llm",
      text: "V2 主模型未配置：启动时将回退离线 MOCK（V2 NPC 不会真实发声）→ 在项目 .env 或环境变量设置 GALGAME_LLM_BASE_URL 与 GALGAME_LLM_API_KEY（可选 GALGAME_LLM_MODEL）",
    });
    if (!llmTimeoutValid) {
      warnings.push({ level: "warning", component: "llm", text: "GALGAME_LLM_TIMEOUT_MS 不是有效的正数 → 设为正整数毫秒（例如 20000）" });
    }
  }

  const llm: MainModelConfig = {
    mode,
    ...(mode === "env"
      ? { baseUrl: envBase, model: envModel, apiKey: envKey, ...(timeoutMs !== undefined ? { timeoutMs } : {}) }
      : mode === "saved" && saved
        ? { baseUrl: saved.baseUrl, model: saved.model, apiKey: saved.apiKey, ...(timeoutMs !== undefined ? { timeoutMs } : {}) }
        : {}),
    endpointKind: mode === "env"
      ? classifyEndpoint("llm", envBase, options.gatewayReference)
      : mode === "saved" && saved
        ? classifyEndpoint("llm", saved.baseUrl, options.gatewayReference)
        : "unset",
    sourceLabel: mode === "env"
      ? sourceOfKeys(LLM_KEYS, baseEnv, dotenv)
      : mode === "saved"
        ? "上次保存的模型设置（环境变量未配置时生效）"
        : "离线 MOCK（未配置远程主模型）",
    savedSettingsPresent: saved !== null,
    savedSettingsOverridden: saved !== null && mode === "env",
  };
  if (llm.savedSettingsOverridden) {
    notes.push("检测到上次保存的主模型设置，但被当前环境配置覆盖（环境配置优先）。");
  }

  // ---- Jev：GALGAME_JEV_ENDPOINT / GALGAME_JEV_TIMEOUT_MS + OPENROUTER_API_KEY 或 key 文件回退
  const jevEnvEndpoint = env.GALGAME_JEV_ENDPOINT?.trim() ?? "";
  const jevEndpoint = jevEnvEndpoint !== "" ? jevEnvEndpoint : JEV_ENDPOINT;
  if (jevEnvEndpoint !== "") validateJevEndpoint(jevEnvEndpoint, errors);
  let jevTimeoutMs = DEFAULT_JEV_TIMEOUT_MS;
  const jevTimeoutRaw = env.GALGAME_JEV_TIMEOUT_MS;
  if (jevTimeoutRaw !== undefined && jevTimeoutRaw.trim() !== "") {
    const parsed = Number(jevTimeoutRaw);
    if (Number.isFinite(parsed) && parsed > 0) jevTimeoutMs = parsed;
    else errors.push({ level: "error", component: "jev", text: "GALGAME_JEV_TIMEOUT_MS 不是有效的正数 → 设为正整数毫秒（例如 20000）" });
  }
  const credential = resolveJevCredential(env, homeDir);
  if (credential.source === "none") {
    errors.push({
      level: "error",
      component: "jev",
      text: "Jev 未配置凭据（OPENROUTER_API_KEY 与默认 key 文件都没有）→ 设置 OPENROUTER_API_KEY，或按 OpenRouter 客户端默认 key 文件写入专用测试凭据",
    });
  } else if (looksLikePlaceholder(credential.key)) {
    errors.push({
      level: "error",
      component: "jev",
      text: credential.source === "env"
        ? "OPENROUTER_API_KEY 仍是模板占位值 → 替换为专用测试凭据"
        : "OPENROUTER_API_KEY（默认 key 文件）仍是模板占位值 → 写入有效凭据或删除该文件",
    });
  }
  const jev: JevConfig = {
    endpoint: jevEndpoint,
    endpointKind: classifyEndpoint("jev", jevEndpoint, options.gatewayReference),
    timeoutMs: jevTimeoutMs,
    model: DEFAULT_JEV_MODEL,
    ...(credential.key ? { key: credential.key } : {}),
    keySource: credential.source,
  };

  const { audit, warnings: auditWarnings } = analyzeAuditConfig({
    env,
    ...(options.gatewayReference ? { gatewayReference: options.gatewayReference } : {}),
    main: llm,
  });
  warnings.push(...auditWarnings);

  return { contentDir, llm, jev, audit, errors, warnings, notes };
}
