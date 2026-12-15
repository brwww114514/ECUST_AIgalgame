/**
 * 试玩环境自检的配置读取：安全解析项目根 .env、占位符/URL 校验、端点分类。
 *
 * 不执行 shell、不展开变量、不发任何请求；只做静态读取，避免把 .env 里的
 * 不可信内容交给 shell 解释。加载优先级对齐 `npm run dev:server`：先 source
 * 项目根 .env，同名的进程环境变量会被覆盖。
 */
import { readFileSync } from "node:fs";
import path from "node:path";

export type EnvMap = Record<string, string | undefined>;

export interface DotEnvLoadResult {
  loaded: boolean;
  values: Record<string, string>;
  warning?: string;
  /** 用于阻止误发的读取/解析问题；绝不包含行内容、值或原始异常。 */
  errors: string[];
}

export interface GatewayReference {
  llmBaseUrl?: string;
  jevEndpoint?: string;
}

export type EndpointKind = "capture-gateway" | "direct-or-other" | "unset";

// 对齐 sh 的赋值语法：等号两侧不能有空白（`KEY = v` 在 shell 里不是赋值）。
const KEY_VALUE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

/** 输出里可以出现的配置键：都是本仓库约定的变量名，不打印用户自定义名字。 */
const NAMED_CONFIG_KEYS = new Set([
  "GALGAME_LLM_BASE_URL",
  "GALGAME_LLM_API_KEY",
  "GALGAME_LLM_MODEL",
  "GALGAME_LLM_TIMEOUT_MS",
  "GALGAME_AUDIT_BASE_URL",
  "GALGAME_AUDIT_API_KEY",
  "GALGAME_AUDIT_MODEL",
  "GALGAME_AUDIT_TIMEOUT_MS",
  "GALGAME_JEV_ENDPOINT",
  "GALGAME_JEV_TIMEOUT_MS",
  "GALGAME_DATA_DIR",
  "GALGAME_CONTENT_DIR",
  "OPENROUTER_API_KEY",
]);

type ValueParseResult =
  | { value: string }
  | { error: "unclosed-quote" | "trailing-content" | "shell-expansion" | "shell-meta" | "line-continuation" };

function lineLabel(key: string | undefined, lineNo: number): string {
  return key && NAMED_CONFIG_KEYS.has(key) ? key : `第 ${lineNo} 行`;
}

function errorText(key: string | undefined, lineNo: number, error: Exclude<ValueParseResult, { value: string }>["error"] | "syntax"): string {
  const label = `项目根 .env ${lineLabel(key, lineNo)}`;
  if (error === "syntax") return `${label}无法安全解析 → 请改为单行 KEY=value 格式，或直接改用进程环境变量`;
  if (error === "unclosed-quote") return `${label}引号未闭合 → 请修正引号，或直接改用进程环境变量`;
  if (error === "trailing-content") return `${label}引号后还有无法安全确定的内容 → 请改用一个完整值，或直接改用进程环境变量`;
  if (error === "line-continuation") return `${label}使用了续行，无法确定真实配置 → 请改为单行，或直接改用进程环境变量`;
  if (error === "shell-expansion") return `${label}依赖 shell 展开，无法确定真实配置 → 请写入展开后的显式值，或直接改用进程环境变量`;
  return `${label}含有未加引号的 shell 特殊字符或空白，无法确定真实配置 → 请用单引号包裹，或直接改用进程环境变量`;
}

/**
 * 解析 KEY=value 行；不展开变量、不执行命令。无法确定 shell 真实语义的行
 * （未闭合引号、引号后拼接、变量/命令展开、未引用的 shell 元字符）记为错误，
 * 由调用方阻断，避免退回直连或错误地址造成误发。
 */
export function parseDotEnv(text: string): { values: Record<string, string>; errors: string[]; warnings: string[] } {
  const values: Record<string, string> = {};
  const errors: string[] = [];
  const rawLines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let index = 0; index < rawLines.length; index += 1) {
    const rawLine = rawLines[index]!;
    const lineNo = index + 1;
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = KEY_VALUE.exec(line);
    if (!match) {
      errors.push(errorText(undefined, lineNo, "syntax"));
      continue;
    }
    const key = match[1]!;
    const parsed = parseValue(match[2] ?? "");
    if ("error" in parsed) {
      errors.push(errorText(key, lineNo, parsed.error));
      continue;
    }
    values[key] = parsed.value;
  }
  return { values, errors, warnings: [] };
}

function parseValue(rest: string): ValueParseResult {
  const safeTrailing = (after: string): boolean => after.trim() === "" || /^\s+#/.test(after);
  if (rest.startsWith("'")) {
    const end = rest.indexOf("'", 1);
    if (end < 0) return { error: "unclosed-quote" };
    if (!safeTrailing(rest.slice(end + 1))) return { error: "trailing-content" };
    return { value: rest.slice(1, end) };
  }
  if (rest.startsWith("\"")) {
    let out = "";
    let expansion = false;
    for (let i = 1; i < rest.length; i += 1) {
      const ch = rest[i]!;
      if (ch === "\\") {
        if (i + 1 >= rest.length) return { error: "unclosed-quote" };
        const next = rest[i + 1]!;
        if (next === "\"" || next === "\\" || next === "$" || next === "`") {
          out += next;
          i += 1;
          continue;
        }
        // POSIX 双引号里反斜杠只转义 $ ` " \ 和换行；其余保持字面量。
        out += "\\";
        continue;
      }
      if (ch === "\"") {
        if (!safeTrailing(rest.slice(i + 1))) return { error: "trailing-content" };
        return expansion ? { error: "shell-expansion" } : { value: out };
      }
      if (ch === "$" || ch === "`") expansion = true;
      out += ch;
    }
    return { error: "unclosed-quote" };
  }
  if (rest.endsWith("\\")) return { error: "line-continuation" };
  const uncommented = rest.replace(/\s+#.*$/, "").trimEnd();
  let out = "";
  for (let i = 0; i < uncommented.length; i += 1) {
    const ch = uncommented[i]!;
    if (ch === "\\") {
      const next = uncommented[i + 1];
      if (next === undefined) return { error: "line-continuation" };
      out += next;
      i += 1;
      continue;
    }
    if (ch === "$" || ch === "`") return { error: "shell-expansion" };
    if (/[\s;|&<>()'"*?[\]{}~]/.test(ch)) return { error: "shell-meta" };
    out += ch;
  }
  return { value: out };
}

/** 读项目根 .env；缺失按“未加载”处理，读失败也不抛原始异常。 */
export function readDotEnv(
  filePath: string,
  readText: (file: string) => string = (file) => readFileSync(file, "utf8"),
): DotEnvLoadResult {
  let text: string;
  try {
    text = readText(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { loaded: false, values: {}, errors: [] };
    return {
      loaded: false,
      values: {},
      errors: ["项目根 .env 存在但无法读取 → 请修复文件权限后再运行，或移除该文件让配置只走进程环境变量"],
    };
  }
  const parsed = parseDotEnv(text);
  return {
    loaded: true,
    values: parsed.values,
    ...(parsed.warnings.length > 0 ? { warning: parsed.warnings.join("；") } : {}),
    errors: parsed.errors,
  };
}

/** dev:server 先 source .env：同名键以 .env 为准，其余沿用进程环境。 */
export function effectiveEnv(baseEnv: EnvMap, dotenv: Record<string, string>): EnvMap {
  return { ...baseEnv, ...dotenv };
}

export function envSource(key: string, baseEnv: EnvMap, dotenv: Record<string, string>): string {
  if (Object.prototype.hasOwnProperty.call(dotenv, key)) return "项目 .env";
  const value = baseEnv[key];
  return value !== undefined && value.trim() !== "" ? "环境变量" : "未设置";
}

export function sourceOfKeys(
  keys: readonly string[],
  baseEnv: EnvMap,
  dotenv: Record<string, string>,
): string {
  const fromDotenv = keys.some((key) => Object.prototype.hasOwnProperty.call(dotenv, key));
  const fromEnv = keys.some(
    (key) =>
      !Object.prototype.hasOwnProperty.call(dotenv, key) &&
      baseEnv[key] !== undefined &&
      baseEnv[key]!.trim() !== "",
  );
  if (fromDotenv && fromEnv) return "项目 .env + 环境变量（.env 优先）";
  if (fromDotenv) return "项目 .env";
  if (fromEnv) return "环境变量";
  return "未设置";
}

/** 语义对齐 config.ts 的 env(): 空串/纯空白回退默认值，返回值 trim 后结果。 */
export function readEnv(env: EnvMap, key: string, fallback: string): string {
  const value = env[key];
  return value && value.trim() ? value.trim() : fallback;
}

const PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /REPLACE[_ -]?WITH/i,
  /change[-_ ]?me/i,
  /placeholder/i,
  /^<[^>]+>$/,
  /^\[[^\]]+\]$/,
  /^(?:your|my)[-_ ]+(?:api[-_]?)?(?:key|token|secret)$/i,
  /^x{4,}$/i,
  /^sk-x{4,}$/i,
];

export function looksLikePlaceholder(value: string | undefined): boolean {
  const trimmed = value?.trim() ?? "";
  return trimmed !== "" && PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function parseHttpUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.hostname === "") return null;
    return url;
  } catch {
    return null;
  }
}

export function normalizeUrlForCompare(value: string): string | undefined {
  const url = parseHttpUrl(value.trim());
  return url ? url.href.replace(/\/+$/, "") : undefined;
}

/** 可选协作网关模板只作为“是否已捕获”的对照，不参与配置加载。 */
export function loadGatewayReference(
  cwd: string,
  readText: (file: string) => string = (file) => readFileSync(file, "utf8"),
): GatewayReference | undefined {
  const file = path.join(cwd, ".env.gateway.example");
  let text: string;
  try {
    text = readText(file);
  } catch {
    return undefined;
  }
  const { values } = parseDotEnv(text);
  const llmBaseUrl = values.GALGAME_LLM_BASE_URL?.trim();
  const jevEndpoint = values.GALGAME_JEV_ENDPOINT?.trim();
  if (!llmBaseUrl && !jevEndpoint) return undefined;
  return {
    ...(llmBaseUrl ? { llmBaseUrl } : {}),
    ...(jevEndpoint ? { jevEndpoint } : {}),
  };
}

export function classifyEndpoint(
  kind: "llm" | "jev",
  value: string | undefined,
  reference: GatewayReference | undefined,
): EndpointKind {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") return "unset";
  const refValue = kind === "llm" ? reference?.llmBaseUrl : reference?.jevEndpoint;
  const normalized = normalizeUrlForCompare(trimmed);
  const refNormalized = refValue ? normalizeUrlForCompare(refValue) : undefined;
  return normalized && refNormalized && normalized === refNormalized ? "capture-gateway" : "direct-or-other";
}

export function endpointKindLabel(kind: EndpointKind): string {
  if (kind === "capture-gateway") return "可选测试捕获网关";
  if (kind === "direct-or-other") return "直连/其他（不在协作捕获范围）";
  return "未配置";
}
