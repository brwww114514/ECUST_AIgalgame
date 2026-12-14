/** 审核器独立配置状态：未配置只是 Noop 放行警告，不阻断试玩自检。 */
import {
  classifyEndpoint,
  looksLikePlaceholder,
  normalizeUrlForCompare,
  parseHttpUrl,
  readEnv,
  type EndpointKind,
  type EnvMap,
  type GatewayReference,
} from "./check-playtest-env.ts";
import type { Finding } from "./check-playtest-types.ts";

export const AUDIT_TIMEOUT_DEFAULT_MS = 20_000;

export interface AuditAnalysis {
  configured: boolean;
  endpointKind: EndpointKind;
}

export interface AuditInput {
  env: EnvMap;
  gatewayReference?: GatewayReference;
  main: { mode: "env" | "saved" | "offline"; baseUrl?: string; apiKey?: string };
}

export function analyzeAuditConfig(input: AuditInput): { audit: AuditAnalysis; warnings: Finding[] } {
  const { env, main } = input;
  const warnings: Finding[] = [];
  const base = readEnv(env, "GALGAME_AUDIT_BASE_URL", "");
  const model = readEnv(env, "GALGAME_AUDIT_MODEL", "");
  const key = readEnv(env, "GALGAME_AUDIT_API_KEY", "");
  const timeoutRaw = readEnv(env, "GALGAME_AUDIT_TIMEOUT_MS", String(AUDIT_TIMEOUT_DEFAULT_MS));
  const configured = base !== "" && model !== "" && key !== "";

  if (!configured) {
    const missing = [
      ...(base === "" ? ["GALGAME_AUDIT_BASE_URL"] : []),
      ...(model === "" ? ["GALGAME_AUDIT_MODEL"] : []),
      ...(key === "" ? ["GALGAME_AUDIT_API_KEY"] : []),
    ];
    warnings.push({
      level: "warning",
      component: "audit",
      text: (base !== "" || model !== "" || key !== "")
        ? `审核器配置不完整（缺 ${missing.join("、")}）→ 运行时仍为 Noop 放行，不能视为内容已审核；补齐 GALGAME_AUDIT_BASE_URL、GALGAME_AUDIT_MODEL、GALGAME_AUDIT_API_KEY（与主模型独立）`
        : "审核器未独立配置 → 运行时为 Noop 放行，不能视为内容已审核；独立设置 GALGAME_AUDIT_BASE_URL、GALGAME_AUDIT_MODEL、GALGAME_AUDIT_API_KEY（不要复用主模型配置）",
    });
  } else {
    const warn = (text: string) => warnings.push({ level: "warning", component: "audit", text });
    if (looksLikePlaceholder(base)) warn("GALGAME_AUDIT_BASE_URL 仍是模板占位值 → 替换为独立审核器的 base URL");
    else if (!parseHttpUrl(base)) warn("GALGAME_AUDIT_BASE_URL 不是合法的 http(s) 地址 → 改为独立审核器的 base URL");
    else if (/\/chat\/completions\/?$/i.test(parseHttpUrl(base)?.pathname ?? "")) {
      warn("GALGAME_AUDIT_BASE_URL 不要包含 /chat/completions → 只填 base URL");
    }
    if (looksLikePlaceholder(model)) warn("GALGAME_AUDIT_MODEL 仍是模板占位值 → 改为独立审核模型名");
    if (looksLikePlaceholder(key)) warn("GALGAME_AUDIT_API_KEY 仍是模板占位值 → 替换为独立审核凭据");
    const timeout = Number(timeoutRaw);
    if (!(Number.isFinite(timeout) && timeout > 0)) {
      warn("GALGAME_AUDIT_TIMEOUT_MS 不是有效的正数 → 设为正整数毫秒（例如 20000）");
    }
    if (main.mode !== "offline" && main.baseUrl && main.apiKey) {
      const sameBase = normalizeUrlForCompare(main.baseUrl) !== undefined &&
        normalizeUrlForCompare(main.baseUrl) === normalizeUrlForCompare(base);
      if (sameBase || main.apiKey === key) {
        warn("审核器与主模型共用端点或凭据，独立性不足 → 为审核器配置独立端点、模型与凭据");
      }
    }
  }

  return {
    audit: {
      configured,
      endpointKind: configured ? classifyEndpoint("llm", base, input.gatewayReference) : "unset",
    },
    warnings,
  };
}
