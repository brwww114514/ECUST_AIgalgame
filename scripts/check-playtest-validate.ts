/** 配置项的脱敏校验：只返回变量名与修法，不携带用户填写的值。 */
import { looksLikePlaceholder, parseHttpUrl } from "./check-playtest-env.ts";
import type { Finding } from "./check-playtest-types.ts";

function componentOf(varName: string): Finding["component"] {
  return varName.startsWith("GALGAME_AUDIT") ? "audit" : "llm";
}

export function validateBaseUrl(value: string, varName: string, findings: Finding[]): boolean {
  const component = componentOf(varName);
  if (looksLikePlaceholder(value)) {
    findings.push({ level: "error", component, text: `${varName} 仍是模板占位值 → 替换为专用测试地址` });
    return false;
  }
  const url = parseHttpUrl(value);
  if (!url) {
    findings.push({ level: "error", component, text: `${varName} 不是合法的 http(s) 地址 → 改为合法的 base URL` });
    return false;
  }
  if (/\/chat\/completions\/?$/i.test(url.pathname) || /\/completions\/?$/i.test(url.pathname)) {
    findings.push({
      level: "error",
      component,
      text: `${varName} 不要包含 /chat/completions → 只填 base URL，客户端会自行拼接`,
    });
    return false;
  }
  return true;
}

export function validateJevEndpoint(value: string, errors: Finding[]): void {
  if (looksLikePlaceholder(value)) {
    errors.push({ level: "error", component: "jev", text: "GALGAME_JEV_ENDPOINT 仍是模板占位值 → 替换为完整的 decisions 端点" });
    return;
  }
  const url = parseHttpUrl(value);
  if (!url) {
    errors.push({ level: "error", component: "jev", text: "GALGAME_JEV_ENDPOINT 不是合法的 http(s) 地址 → 改为完整的 decisions 端点" });
    return;
  }
  if (!url.pathname.replace(/\/+$/, "").endsWith("/alpha/decisions")) {
    errors.push({
      level: "error",
      component: "jev",
      text: "GALGAME_JEV_ENDPOINT 必须是完整端点（路径以 /alpha/decisions 结尾）→ 不要只填网关根地址",
    });
  }
}

export function validateSavedMain(
  saved: { baseUrl: string; model: string; apiKey: string },
  errors: Finding[],
): void {
  const base = saved.baseUrl.trim();
  const model = saved.model.trim();
  const key = saved.apiKey.trim();
  const baseUrl = parseHttpUrl(base);
  if (
    base === "" || saved.baseUrl !== base || looksLikePlaceholder(base) || !baseUrl ||
    /\/chat\/completions\/?$/i.test(baseUrl.pathname) || /\/completions\/?$/i.test(baseUrl.pathname)
  ) {
    errors.push({
      level: "error",
      component: "llm",
      text: "上次保存的主模型设置地址无效 → 在界面重新保存模型配置，或改用 GALGAME_LLM_* 环境变量",
    });
  }
  if (model === "" || saved.model !== model || looksLikePlaceholder(model)) {
    errors.push({
      level: "error",
      component: "llm",
      text: "上次保存的主模型设置模型名无效 → 在界面重新保存模型配置，或设置 GALGAME_LLM_MODEL",
    });
  }
  if (key === "" || looksLikePlaceholder(key)) {
    errors.push({
      level: "error",
      component: "llm",
      text: "上次保存的主模型设置凭据无效 → 在界面重新保存模型配置，或设置 GALGAME_LLM_API_KEY",
    });
  }
}
