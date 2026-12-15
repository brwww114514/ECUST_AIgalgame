import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  baseEnv,
  jsonResponse,
  makeWorkspace,
  runPlaytestCli,
  startMockServer,
  writeDotEnv,
  writeGatewayTemplate,
  type MockServer,
  type Workspace,
} from "./check-playtest.test-helper.ts";

const workspaces: Workspace[] = [];
const servers: MockServer[] = [];

function workspace(): Workspace {
  const created = makeWorkspace();
  workspaces.push(created);
  return created;
}

async function mock(): Promise<MockServer> {
  const server = await startMockServer((_request, res) => jsonResponse(res, 500, { error: "不应被调用" }));
  servers.push(server);
  return server;
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close().catch(() => undefined);
  for (const item of workspaces.splice(0)) item.cleanup();
});

function validDotEnv(server: MockServer): string[] {
  return [
    `GALGAME_LLM_BASE_URL=${server.url}/v1`,
    "GALGAME_LLM_API_KEY=sk-llm-secret-marker",
    "GALGAME_LLM_MODEL=model-secret-marker",
    "GALGAME_LLM_TIMEOUT_MS=300",
    `GALGAME_JEV_ENDPOINT=${server.url}/openrouter/alpha/decisions`,
    "OPENROUTER_API_KEY=sk-jev-secret-marker",
    "GALGAME_JEV_TIMEOUT_MS=300",
  ];
}

function assertNoLeak(result: { stdout: string; stderr: string }, secrets: string[], workspaceDir: string): void {
  const combined = `${result.stdout}\n${result.stderr}`;
  for (const secret of secrets) expect(combined, `不应输出 ${secret}`).not.toContain(secret);
  expect(combined).not.toContain(workspaceDir);
  expect(combined).not.toMatch(/\n\s+at\s/);
  expect(combined).not.toContain("Error:");
}

describe("check:playtest 离线与配置分支", () => {
  it("有完整 .env 时离线通过、零外部请求；审核未配置仅警告；脱敏输出", async () => {
    const w = workspace();
    const server = await mock();
    writeDotEnv(w, validDotEnv(server));
    const result = await runPlaytestCli(w, baseEnv(w));
    expect(result.status).toBe(0);
    expect(server.requests).toHaveLength(0);
    expect(result.stdout).toContain("未独立配置");
    expect(result.stdout).toContain("Noop");
    expect(result.stdout).toContain("直连/其他");
    expect(result.stdout).toContain("离线未发起任何外部请求");
    assertNoLeak(result, [
      server.url,
      "sk-llm-secret-marker",
      "sk-jev-secret-marker",
      "model-secret-marker",
    ], w.dir);
  }, 20_000);

  it(".env.gateway.example 只作捕获网关对照，模板占位值不参与配置", async () => {
    const w = workspace();
    const server = await mock();
    writeDotEnv(w, validDotEnv(server));
    writeGatewayTemplate(w, `${server.url}/v1`, `${server.url}/openrouter/alpha/decisions`);
    const result = await runPlaytestCli(w, baseEnv(w));
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("可选测试捕获网关");
    expect(result.stdout).not.toContain("直连/其他");
    expect(result.stdout).not.toContain("REPLACE_WITH");
    expect(server.requests).toHaveLength(0);

    writeGatewayTemplate(w, "http://127.0.0.1:1/other/v1", "http://127.0.0.1:1/other/alpha/decisions");
    const mismatch = await runPlaytestCli(w, baseEnv(w));
    expect(mismatch.status).toBe(0);
    expect(mismatch.stdout).toContain("直连/其他");
    expect(mismatch.stdout).not.toContain("可选测试捕获网关");
  }, 20_000);

  it(".env 确实不存在时按正常优先级读取环境变量（不因缺失而阻断）", async () => {
    const w = workspace();
    const server = await mock();
    const result = await runPlaytestCli(
      w,
      baseEnv(w, {
        GALGAME_LLM_BASE_URL: `${server.url}/v1`,
        GALGAME_LLM_API_KEY: "sk-env-llm-marker",
        GALGAME_LLM_MODEL: "env-model-marker",
        GALGAME_LLM_TIMEOUT_MS: "300",
        GALGAME_JEV_ENDPOINT: `${server.url}/openrouter/alpha/decisions`,
        OPENROUTER_API_KEY: "sk-env-jev-marker",
        GALGAME_JEV_TIMEOUT_MS: "300",
      }),
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("来源 环境变量");
    expect(server.requests).toHaveLength(0);
    assertNoLeak(result, [server.url, "sk-env-llm-marker", "sk-env-jev-marker", "env-model-marker"], w.dir);
  }, 20_000);

  it("无配置或缺少单项时非零退出并指明变量与修法，零请求", async () => {
    const w1 = workspace();
    const empty = await runPlaytestCli(w1, baseEnv(w1));
    expect(empty.status).toBe(1);
    expect(empty.stdout).toContain("GALGAME_LLM_BASE_URL");
    expect(empty.stdout).toContain("GALGAME_LLM_API_KEY");
    expect(empty.stdout).toContain("Jev 未配置凭据");
    expect(empty.stdout).toContain("离线未发起任何外部请求");

    const w2 = workspace();
    const server = await mock();
    writeDotEnv(w2, validDotEnv(server).filter((line) => !line.startsWith("GALGAME_LLM_API_KEY=")));
    const missing = await runPlaytestCli(w2, baseEnv(w2));
    expect(missing.status).toBe(1);
    expect(missing.stdout).toContain("GALGAME_LLM_API_KEY");
    expect(server.requests).toHaveLength(0);
    assertNoLeak(missing, [server.url, "sk-jev-secret-marker"], w2.dir);
  }, 20_000);

  it("模板占位值、非法 URL 与非法超时阻断，且不回显填写的值", async () => {
    const w = workspace();
    const server = await mock();
    writeDotEnv(w, [
      "GALGAME_LLM_BASE_URL=not-a-url-SECRET-MARKER",
      "GALGAME_LLM_API_KEY=REPLACE_WITH_SECRET_MARKER",
      "GALGAME_LLM_TIMEOUT_MS=zero",
      `GALGAME_JEV_ENDPOINT=${server.url}/openrouter/alpha/decisions`,
      "OPENROUTER_API_KEY=sk-jev-test-key",
    ]);
    const result = await runPlaytestCli(w, baseEnv(w));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("GALGAME_LLM_BASE_URL");
    expect(result.stdout).toContain("GALGAME_LLM_API_KEY");
    expect(result.stdout).toContain("GALGAME_LLM_TIMEOUT_MS");
    expect(result.stdout).not.toContain("REPLACE_WITH_SECRET_MARKER");
    expect(result.stdout).not.toContain("not-a-url-SECRET-MARKER");
    expect(server.requests).toHaveLength(0);
    assertNoLeak(result, [server.url, "sk-jev-test-key"], w.dir);
  }, 20_000);

  it("Jev key 文件回退与 OPENROUTER_API_KEY 环境变量优先", async () => {
    const w = workspace();
    const server = await mock();
    const keyDir = path.join(w.home, ".config", "openrouter");
    mkdirSync(keyDir, { recursive: true });
    writeFileSync(path.join(keyDir, "api_key"), "# 注释\nOPENROUTER_API_KEY=sk-file-secret-marker\n");
    writeDotEnv(w, validDotEnv(server).filter((line) => !line.startsWith("OPENROUTER_API_KEY=")));
    const fromFile = await runPlaytestCli(w, baseEnv(w));
    expect(fromFile.status).toBe(0);
    expect(fromFile.stdout).toContain("默认 key 文件回退");
    assertNoLeak(fromFile, [server.url, "sk-file-secret-marker", "sk-llm-secret-marker"], w.dir);

    const fromEnv = await runPlaytestCli(w, baseEnv(w, { OPENROUTER_API_KEY: "sk-env-key-marker" }));
    expect(fromEnv.status).toBe(0);
    expect(fromEnv.stdout).toContain("OPENROUTER_API_KEY（项目 .env/环境变量）");
    assertNoLeak(fromEnv, ["sk-env-key-marker", "sk-file-secret-marker"], w.dir);
  }, 20_000);

  it("上次保存的主模型设置回退，环境配置优先时给出覆盖提示", async () => {
    const w = workspace();
    const server = await mock();
    writeFileSync(
      path.join(w.data, "llm-settings.json"),
      JSON.stringify({ baseUrl: `${server.url}/v1`, model: "saved-model-marker", apiKey: "sk-saved-secret-marker" }),
    );
    const jevEnv = {
      GALGAME_JEV_ENDPOINT: `${server.url}/openrouter/alpha/decisions`,
      OPENROUTER_API_KEY: "sk-jev-marker",
      GALGAME_JEV_TIMEOUT_MS: "300",
    };
    const saved = await runPlaytestCli(w, baseEnv(w, jevEnv));
    expect(saved.status).toBe(0);
    expect(saved.stdout).toContain("上次保存的模型设置（环境变量未配置时生效）");
    assertNoLeak(saved, [server.url, "saved-model-marker", "sk-saved-secret-marker"], w.dir);

    const overridden = await runPlaytestCli(
      w,
      baseEnv(w, {
        ...jevEnv,
        GALGAME_LLM_BASE_URL: `${server.url}/v1`,
        GALGAME_LLM_API_KEY: "sk-env-override-marker",
        GALGAME_LLM_MODEL: "env-model-marker",
        GALGAME_LLM_TIMEOUT_MS: "300",
      }),
    );
    expect(overridden.status).toBe(0);
    expect(overridden.stdout).toContain("被当前环境配置覆盖");
    assertNoLeak(overridden, [server.url, "saved-model-marker", "sk-saved-secret-marker", "env-model-marker"], w.dir);
  }, 20_000);

  it("缺少《闭架》资源时非零退出且不输出临时目录路径", async () => {
    const w = workspace();
    const server = await mock();
    writeDotEnv(w, validDotEnv(server));
    mkdirSync(path.join(w.dir, "empty-content"));
    const result = await runPlaytestCli(
      w,
      baseEnv(w, { GALGAME_CONTENT_DIR: path.join(w.dir, "empty-content") }),
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("《闭架》资源：未通过");
    expect(result.stdout).toContain("GALGAME_CONTENT_DIR");
    expect(server.requests).toHaveLength(0);
    assertNoLeak(result, [server.url], w.dir);
  }, 20_000);

  it("不支持的参数只给用法，非零且零请求", async () => {
    const w = workspace();
    const server = await mock();
    writeDotEnv(w, validDotEnv(server));
    const result = await runPlaytestCli(w, baseEnv(w), ["--typo"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("只支持 --live 参数");
    expect(server.requests).toHaveLength(0);
  }, 20_000);
});
