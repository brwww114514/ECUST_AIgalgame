import { chmodSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  baseEnv,
  jsonResponse,
  makeWorkspace,
  runPlaytestCli,
  startMockServer,
  writeDotEnv,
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

function liveEnv(w: Workspace, server: MockServer): NodeJS.ProcessEnv {
  return baseEnv(w, {
    GALGAME_LLM_BASE_URL: `${server.url}/v1`,
    GALGAME_LLM_API_KEY: "sk-env-llm-marker",
    GALGAME_LLM_TIMEOUT_MS: "300",
    GALGAME_JEV_ENDPOINT: `${server.url}/openrouter/alpha/decisions`,
    OPENROUTER_API_KEY: "sk-env-jev-marker",
    GALGAME_JEV_TIMEOUT_MS: "300",
  });
}

function assertNoLeak(result: { stdout: string; stderr: string }, secrets: string[], dir: string): void {
  const combined = `${result.stdout}\n${result.stderr}`;
  for (const secret of secrets) expect(combined, `不应输出 ${secret}`).not.toContain(secret);
  expect(combined).not.toContain(dir);
  expect(combined).not.toContain("Error:");
  expect(combined).not.toMatch(/\n\s+at\s/);
}

describe("check:playtest --live 防误发阻断", () => {
  it(".env 存在但不可读时阻断，两端零请求", async () => {
    const w = workspace();
    const server = await mock();
    writeDotEnv(w, [
      `GALGAME_LLM_BASE_URL=${server.url}/v1`,
      "GALGAME_LLM_API_KEY=sk-llm-secret-marker",
      `GALGAME_JEV_ENDPOINT=${server.url}/openrouter/alpha/decisions`,
      "OPENROUTER_API_KEY=sk-jev-secret-marker",
    ]);
    chmodSync(path.join(w.dir, ".env"), 0o000);
    const result = await runPlaytestCli(w, liveEnv(w, server), ["--live"]);
    expect(result.status).toBe(1);
    expect(server.requests).toHaveLength(0);
    expect(result.stdout).toContain("存在但无法读取");
    expect(result.stdout).toContain("配置无法确定");
    expect(result.stdout).toContain("未发起任何外部请求");
    assertNoLeak(result, [server.url, "sk-env-llm-marker", "sk-env-jev-marker"], w.dir);
  }, 20_000);

  it(".env 中服务配置引号未闭合时阻断，不回退到环境变量或直连", async () => {
    const w = workspace();
    const server = await mock();
    writeDotEnv(w, ['GALGAME_JEV_ENDPOINT="http://127.0.0.1:1/openrouter/alpha/decisions']);
    const result = await runPlaytestCli(w, liveEnv(w, server), ["--live"]);
    expect(result.status).toBe(1);
    expect(server.requests).toHaveLength(0);
    expect(result.stdout).toContain("GALGAME_JEV_ENDPOINT");
    expect(result.stdout).toContain("引号未闭合");
    expect(result.stdout).toContain("未执行 --live 探测");
    assertNoLeak(result, [server.url, "sk-env-llm-marker", "sk-env-jev-marker", "http://127.0.0.1:1"], w.dir);
  }, 20_000);

  it(".env 中端点依赖 shell 展开时阻断，两端零请求", async () => {
    const w = workspace();
    const server = await mock();
    writeDotEnv(w, ["GALGAME_JEV_ENDPOINT=$(printf 'http://url-command-secret-marker')"]);
    const result = await runPlaytestCli(w, liveEnv(w, server), ["--live"]);
    expect(result.status).toBe(1);
    expect(server.requests).toHaveLength(0);
    expect(result.stdout).toContain("依赖 shell 展开");
    expect(result.stdout).not.toContain("url-command-secret-marker");
    expect(result.stdout).toContain("未执行 --live 探测");
    assertNoLeak(result, [server.url, "sk-env-llm-marker"], w.dir);
  }, 20_000);
});
