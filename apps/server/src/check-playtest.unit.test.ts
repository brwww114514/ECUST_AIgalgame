import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyEndpoint,
  effectiveEnv,
  looksLikePlaceholder,
  parseDotEnv,
  readDotEnv,
  sourceOfKeys,
} from "../../../scripts/check-playtest-env.ts";
import { probeMainModel, validateJevProbeAnswers } from "../../../scripts/check-playtest-live.ts";

describe("check-playtest .env 安全解析", () => {
  it("解析引号、export、行内注释和 CRLF，不展开变量", () => {
    const parsed = parseDotEnv(
      [
        "\uFEFF# 注释",
        'export GALGAME_LLM_BASE_URL="http://127.0.0.1:9/v1"',
        "GALGAME_LLM_API_KEY='sk-test-key'",
        "GALGAME_JEV_ENDPOINT=http://127.0.0.1:9/openrouter/alpha/decisions # 行内注释",
        "GALGAME_LLM_TIMEOUT_MS=300",
        "GALGAME_CUSTOM=http://x/#fragment",
      ].join("\r\n"),
    );
    expect(parsed.errors).toEqual([]);
    expect(parsed.values).toEqual({
      GALGAME_LLM_BASE_URL: "http://127.0.0.1:9/v1",
      GALGAME_LLM_API_KEY: "sk-test-key",
      GALGAME_JEV_ENDPOINT: "http://127.0.0.1:9/openrouter/alpha/decisions",
      GALGAME_LLM_TIMEOUT_MS: "300",
      GALGAME_CUSTOM: "http://x/#fragment",
    });
  });

  it("项目 .env 覆盖同名进程环境变量，与 dev:server 的 source 顺序一致", () => {
    const parsed = parseDotEnv("GALGAME_LLM_MODEL=from-dotenv\nGALGAME_JEV_TIMEOUT_MS=250\n");
    const env = effectiveEnv(
      { GALGAME_LLM_MODEL: "from-env", GALGAME_LLM_API_KEY: "from-env-key", GALGAME_JEV_TIMEOUT_MS: "999" },
      parsed.values,
    );
    expect(env.GALGAME_LLM_MODEL).toBe("from-dotenv");
    expect(env.GALGAME_JEV_TIMEOUT_MS).toBe("250");
    expect(env.GALGAME_LLM_API_KEY).toBe("from-env-key");
    expect(sourceOfKeys(["GALGAME_LLM_MODEL", "GALGAME_LLM_API_KEY"], { GALGAME_LLM_MODEL: "a", GALGAME_LLM_API_KEY: "b" }, parsed.values))
      .toBe("项目 .env + 环境变量（.env 优先）");
    expect(sourceOfKeys(["GALGAME_LLM_API_KEY"], { GALGAME_LLM_API_KEY: "b" }, parsed.values)).toBe("环境变量");
    expect(sourceOfKeys(["OPENROUTER_API_KEY"], {}, {})).toBe("未设置");
  });

  it("依赖 shell 展开的配置行阻断，不把字面值当成真实配置", () => {
    const expansions = [
      "GALGAME_JEV_ENDPOINT=$JEV_URL_SECRET_MARKER",
      'GALGAME_JEV_ENDPOINT="http://host/${PATH_SECRET_MARKER}"',
      "GALGAME_JEV_ENDPOINT=$(cat /tmp/url-secret-marker)",
      "GALGAME_JEV_ENDPOINT=`echo url-secret-marker`",
    ];
    for (const line of expansions) {
      const parsed = parseDotEnv(line);
      expect(parsed.errors.length, line).toBeGreaterThan(0);
      expect(parsed.errors.join("\n"), line).toContain("依赖 shell 展开");
      expect(parsed.errors.join("\n"), line).not.toContain("SECRET_MARKER");
      expect(parsed.errors.join("\n"), line).not.toContain("url-secret-marker");
    }
  });

  it("单引号和转义美元符不触发展开；未闭合引号、引号后拼接、未引用元字符一律报错", () => {
    const safeSingle = parseDotEnv("GALGAME_JEV_ENDPOINT='$JEV_URL_LITERAL'\n");
    expect(safeSingle.errors).toEqual([]);
    expect(safeSingle.values.GALGAME_JEV_ENDPOINT).toBe("$JEV_URL_LITERAL");

    const safeEscaped = parseDotEnv('GALGAME_LLM_API_KEY="sk-\\$literal"\n');
    expect(safeEscaped.errors).toEqual([]);
    expect(safeEscaped.values.GALGAME_LLM_API_KEY).toBe("sk-$literal");

    const unclosed = parseDotEnv('GALGAME_JEV_ENDPOINT="http://127.0.0.1:9/openrouter/alpha/decisions\n');
    expect(unclosed.errors.join("\n")).toContain("GALGAME_JEV_ENDPOINT");
    expect(unclosed.errors.join("\n")).toContain("引号未闭合");
    expect(unclosed.values.GALGAME_JEV_ENDPOINT).toBeUndefined();

    const trailing = parseDotEnv('GALGAME_JEV_ENDPOINT="http://ok" extra-secret-marker\n');
    expect(trailing.errors.join("\n")).toContain("引号后");
    expect(trailing.errors.join("\n")).not.toContain("extra-secret-marker");

    const unquoted = parseDotEnv("GALGAME_LLM_BASE_URL=http://ok/a b-secret-marker\n");
    expect(unquoted.errors.join("\n")).toContain("特殊字符或空白");
    expect(unquoted.errors.join("\n")).not.toContain("b-secret-marker");

    const syntax = parseDotEnv("THIS_LINE_IS_NOT_KEY_VALUE\n");
    expect(syntax.errors.join("\n")).toContain("无法安全解析");
    expect(syntax.errors.join("\n")).not.toContain("THIS_LINE_IS_NOT_KEY_VALUE");
    expect(syntax.errors.join("\n")).toContain("第 1 行");

    const spaced = parseDotEnv("GALGAME_JEV_ENDPOINT = http://127.0.0.1:9/openrouter/alpha/decisions\n");
    expect(spaced.errors.length).toBeGreaterThan(0);
    expect(spaced.values.GALGAME_JEV_ENDPOINT).toBeUndefined();
    const noSpaceComment = parseDotEnv('GALGAME_JEV_ENDPOINT="http://127.0.0.1:9/openrouter/alpha/decisions"#comment\n');
    expect(noSpaceComment.errors.join("\n")).toContain("引号后");
  });

  it("readDotEnv：不存在按正常优先级；存在但不可读产生阻断错误", () => {
    const missing = readDotEnv("x", () => {
      const error = new Error("missing") as NodeJS.ErrnoException;
      error.code = "ENOENT";
      throw error;
    });
    expect(missing.loaded).toBe(false);
    expect(missing.errors).toEqual([]);

    const unreadable = readDotEnv("x", () => {
      const error = new Error("denied") as NodeJS.ErrnoException;
      error.code = "EACCES";
      throw error;
    });
    expect(unreadable.loaded).toBe(false);
    expect(unreadable.errors.join("\n")).toContain("项目根 .env 存在但无法读取");
  });

  it("占位符识别与端点分类对照模板", () => {
    expect(looksLikePlaceholder("REPLACE_WITH_LLM_KEY")).toBe(true);
    expect(looksLikePlaceholder("<api-key>")).toBe(true);
    expect(looksLikePlaceholder("your-api-key")).toBe(true);
    expect(looksLikePlaceholder("sk-xxxx")).toBe(true);
    expect(looksLikePlaceholder("sk-test-abc123")).toBe(false);
    expect(looksLikePlaceholder("deepseek-flash")).toBe(false);

    const reference = {
      llmBaseUrl: "http://127.0.0.1:9000/deepseek/v1",
      jevEndpoint: "http://127.0.0.1:9000/openrouter/alpha/decisions",
    };
    expect(classifyEndpoint("llm", "http://127.0.0.1:9000/deepseek/v1/", reference)).toBe("capture-gateway");
    expect(classifyEndpoint("jev", reference.jevEndpoint, reference)).toBe("capture-gateway");
    expect(classifyEndpoint("llm", "https://api.deepseek.com/v1", reference)).toBe("direct-or-other");
    expect(classifyEndpoint("jev", undefined, reference)).toBe("unset");
  });
});

describe("check-playtest Jev choice 回包校验", () => {
  const valid = { ready: { type: "choice", choice: "yes", probabilities: { yes: 0.9, no: 0.1 } } };

  it("接受合法回包，type 可省略、confidence 可选", () => {
    expect(validateJevProbeAnswers(valid)).toBe(true);
    expect(validateJevProbeAnswers({ ready: { choice: "yes", probabilities: { yes: 0.9, no: 0.1 }, confidence: 0.8 } })).toBe(true);
  });

  it("拒绝缺键、多键、choice 非最大、分布越界、额外概率键、坏 confidence", () => {
    expect(validateJevProbeAnswers({})).toBe(false);
    expect(validateJevProbeAnswers({ ready: { type: "choice", choice: "yes", probabilities: { yes: 0.9, no: 0.1 } }, extra: {} })).toBe(false);
    expect(validateJevProbeAnswers({ ready: { choice: "no", probabilities: { yes: 0.9, no: 0.1 } } })).toBe(false);
    expect(validateJevProbeAnswers({ ready: { choice: "yes", probabilities: { yes: 0.8, no: 0.1 } } })).toBe(false);
    expect(validateJevProbeAnswers({ ready: { choice: "yes", probabilities: { yes: 0.9, no: 0.1, maybe: 0 } } })).toBe(false);
    expect(validateJevProbeAnswers({ ready: { choice: "yes", probabilities: { yes: 1.2, no: 0 } } })).toBe(false);
    expect(validateJevProbeAnswers({ ready: { choice: "yes", probabilities: { yes: 0.9, no: 0.1 }, confidence: 2 } })).toBe(false);
    expect(validateJevProbeAnswers({ ready: { type: "score", choice: "yes", probabilities: { yes: 0.9, no: 0.1 } } })).toBe(false);
  });
});

describe("check-playtest --live 探针超时上限", () => {
  it("内容路由自带的更长超时也会被探测上限压短", async () => {
    const dir = mkdtempSync(`${tmpdir()}/playtest-routes-`);
    try {
      mkdirSync(path.join(dir, "llm"), { recursive: true });
      writeFileSync(
        path.join(dir, "llm", "routes.json"),
        JSON.stringify({ schemaVersion: 1, routes: { conversation: { timeoutMs: 5_000 } } }),
      );
      const startedAt = Date.now();
      const result = await probeMainModel(
        { baseUrl: "http://127.0.0.1:1/v1", model: "probe-model", apiKey: "probe-key", timeoutMs: 80 },
        {
          contentDir: dir,
          fetchImpl: (_input, init) =>
            new Promise((_resolve, reject) => {
              const signal = init?.signal;
              const fail = () => {
                const error = new Error("aborted");
                error.name = "AbortError";
                reject(error);
              };
              if (signal?.aborted) fail();
              else signal?.addEventListener("abort", fail);
            }),
        },
      );
      expect(result).toEqual({ ok: false, status: "timeout", requests: 1 });
      expect(Date.now() - startedAt).toBeLessThan(1_500);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
