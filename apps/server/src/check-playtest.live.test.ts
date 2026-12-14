import { afterEach, describe, expect, it } from "vitest";
import {
  baseEnv,
  jevBadChoiceBody,
  jevReadyBody,
  jsonResponse,
  llmSilentBody,
  llmSpeakBody,
  makeWorkspace,
  runPlaytestCli,
  startMockServer,
  writeDotEnv,
  type MockServer,
  type RecordedRequest,
  type Workspace,
} from "./check-playtest.test-helper.ts";

const workspaces: Workspace[] = [];
const servers: MockServer[] = [];
// 正常本地 HTTP 用例留足并发余量；专门的超时用例继续用短超时严格验证超时分支。
const NORMAL_TIMEOUT_MS = "3000";
const TIMEOUT_PROBE_TEST_MS = "80";

function workspace(): Workspace {
  const created = makeWorkspace();
  workspaces.push(created);
  return created;
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close().catch(() => undefined);
  for (const item of workspaces.splice(0)) item.cleanup();
});

function liveDotEnv(server: MockServer, overrides: Record<string, string> = {}): string[] {
  const values: Record<string, string> = {
    GALGAME_LLM_BASE_URL: `${server.url}/v1`,
    GALGAME_LLM_API_KEY: "sk-llm-secret-marker",
    GALGAME_LLM_MODEL: "model-secret-marker",
    GALGAME_LLM_TIMEOUT_MS: NORMAL_TIMEOUT_MS,
    GALGAME_JEV_ENDPOINT: `${server.url}/openrouter/alpha/decisions`,
    OPENROUTER_API_KEY: "sk-jev-secret-marker",
    GALGAME_JEV_TIMEOUT_MS: NORMAL_TIMEOUT_MS,
    ...overrides,
  };
  return Object.entries(values).map(([key, value]) => (value === "" ? `${key}=` : `${key}=${value}`));
}

function assertNoLeak(result: { stdout: string; stderr: string }, secrets: string[], dir: string): void {
  const combined = `${result.stdout}\n${result.stderr}`;
  for (const secret of secrets) expect(combined, `不应输出 ${secret}`).not.toContain(secret);
  expect(combined).not.toContain(dir);
  expect(combined).not.toContain("Error:");
  expect(combined).not.toMatch(/\n\s+at\s/);
}

async function startRouter(): Promise<MockServer> {
  const server = await startMockServer((request, res) => {
    if (request.url === "/v1/chat/completions") jsonResponse(res, 200, llmSpeakBody());
    else if (request.url === "/openrouter/alpha/decisions") jsonResponse(res, 200, jevReadyBody());
    else jsonResponse(res, 404, { error: "not found" });
  });
  servers.push(server);
  return server;
}

function llmRequest(requests: readonly RecordedRequest[]): RecordedRequest {
  const found = requests.find((request) => request.url === "/v1/chat/completions");
  expect(found).toBeDefined();
  return found!;
}

function jevRequest(requests: readonly RecordedRequest[]): RecordedRequest {
  const found = requests.find((request) => request.url === "/openrouter/alpha/decisions");
  expect(found).toBeDefined();
  return found!;
}

describe("check:playtest --live 真实探针", () => {
  it("两端各一次真实请求，校验请求形状与成功回包，回显不含凭据/地址/模型名/回包", async () => {
    const w = workspace();
    const server = await startRouter();
    writeDotEnv(w, liveDotEnv(server));
    const result = await runPlaytestCli(w, baseEnv(w), ["--live"]);
    expect(result.status).toBe(0);
    expect(server.requests).toHaveLength(2);

    const llm = llmRequest(server.requests);
    expect(llm.method).toBe("POST");
    expect(llm.headers.authorization).toBe("Bearer sk-llm-secret-marker");
    const llmBody = JSON.parse(llm.body) as {
      model: string;
      stream: boolean;
      response_format?: { type?: string };
      messages?: { role: string; content: string }[];
    };
    expect(llmBody.model).toBe("model-secret-marker");
    expect(llmBody.stream).toBe(false);
    expect(llmBody.response_format).toEqual({ type: "json_object" });
    expect(llmBody.messages?.some((message) => message.role === "system")).toBe(true);
    expect(llmBody.messages?.some((message) => message.role === "user")).toBe(true);

    const jev = jevRequest(server.requests);
    expect(jev.method).toBe("POST");
    expect(jev.headers.authorization).toBe("Bearer sk-jev-secret-marker");
    expect(jev.headers["x-title"]).toBe("ECUST Jev");
    const jevBody = JSON.parse(jev.body) as {
      model: string;
      state: Record<string, unknown>;
      questions: Record<string, { type: string; criteria: Record<string, string> }>;
    };
    expect(jevBody.model).toBe("typesafe/jev-1.14");
    expect(jevBody.state).toEqual({ probe: "playtest-self-check", synthetic: true });
    expect(jevBody.questions.ready?.type).toBe("choice");
    expect(Object.keys(jevBody.questions.ready?.criteria ?? {}).sort()).toEqual(["no", "yes"]);

    expect(result.stdout).toContain("主模型探测：通过；本次请求 1 次");
    expect(result.stdout).toContain("Jev 探测：通过；本次请求 1 次");
    expect(result.stdout).toContain("共发起 2 次请求");
    expect(result.stdout).toContain("未独立配置");
    assertNoLeak(result, [
      server.url,
      "sk-llm-secret-marker",
      "sk-jev-secret-marker",
      "model-secret-marker",
      "自检通过",
    ], w.dir);
  }, 20_000);

  it(".env 缺失时仍按环境变量优先级完成 live 探测", async () => {
    const w = workspace();
    const server = await startRouter();
    const result = await runPlaytestCli(
      w,
      baseEnv(w, {
        GALGAME_LLM_BASE_URL: `${server.url}/v1`,
        GALGAME_LLM_API_KEY: "sk-env-live-marker",
        GALGAME_LLM_MODEL: "env-live-model-marker",
        GALGAME_LLM_TIMEOUT_MS: NORMAL_TIMEOUT_MS,
        GALGAME_JEV_ENDPOINT: `${server.url}/openrouter/alpha/decisions`,
        OPENROUTER_API_KEY: "sk-env-live-jev-marker",
        GALGAME_JEV_TIMEOUT_MS: NORMAL_TIMEOUT_MS,
      }),
      ["--live"],
    );
    expect(result.status).toBe(0);
    expect(server.requests).toHaveLength(2);
    expect(result.stdout).toContain("主模型探测：通过");
    expect(result.stdout).toContain("Jev 探测：通过");
    assertNoLeak(result, [server.url, "sk-env-live-marker", "sk-env-live-jev-marker", "env-live-model-marker"], w.dir);
  }, 20_000);

  it("主模型返回非 speak 或非 JSON、Jev 分布不合法时判定响应不合法，各一次请求", async () => {
    const w1 = workspace();
    const server1 = await startMockServer((request, res) => {
      if (request.url === "/v1/chat/completions") {
        jsonResponse(res, 200, {
          choices: [{ message: { content: "not-json-response-marker" }, finish_reason: "stop" }],
        });
      } else {
        jsonResponse(res, 200, jevBadChoiceBody());
      }
    });
    servers.push(server1);
    writeDotEnv(w1, liveDotEnv(server1));
    const first = await runPlaytestCli(w1, baseEnv(w1), ["--live"]);
    expect(first.status).toBe(2);
    expect(server1.requests).toHaveLength(2);
    expect(first.stdout).toContain("主模型探测：失败（响应不合法）；本次请求 1 次");
    expect(first.stdout).toContain("Jev 探测：失败（响应不合法）；本次请求 1 次");
    expect(first.stdout).toContain("live 探测未通过（2 项）");
    expect(first.stdout).toContain("共发起 2 次请求，不重试");
    assertNoLeak(first, [server1.url, "sk-llm-secret-marker", "sk-jev-secret-marker", "not-json-response-marker", "marker-llm-body"], w1.dir);

    const w2 = workspace();
    const server2 = await startMockServer((request, res) => {
      if (request.url === "/v1/chat/completions") jsonResponse(res, 200, llmSilentBody());
      else jsonResponse(res, 200, jevBadChoiceBody());
    });
    servers.push(server2);
    writeDotEnv(w2, liveDotEnv(server2));
    const second = await runPlaytestCli(w2, baseEnv(w2), ["--live"]);
    expect(second.status).toBe(2);
    expect(server2.requests).toHaveLength(2);
    expect(second.stdout).toContain("主模型探测：失败（响应不合法）");
    expect(second.stdout).toContain("Jev 探测：失败（响应不合法）");
    assertNoLeak(second, [server2.url, "sk-llm-secret-marker", "sk-jev-secret-marker", "marker-llm-body"], w2.dir);
  }, 25_000);

  it("任意一端 401 判定鉴权失败，不回显响应正文", async () => {
    const w = workspace();
    const server = await startMockServer((_request, res) => {
      jsonResponse(res, 401, { error: "auth-body-secret-marker" });
    });
    servers.push(server);
    writeDotEnv(w, liveDotEnv(server));
    const result = await runPlaytestCli(w, baseEnv(w), ["--live"]);
    expect(result.status).toBe(2);
    expect(server.requests).toHaveLength(2);
    expect(result.stdout).toContain("主模型探测：失败（鉴权失败）；本次请求 1 次");
    expect(result.stdout).toContain("Jev 探测：失败（鉴权失败）；本次请求 1 次");
    expect(result.stdout).not.toContain("auth-body-secret-marker");
    assertNoLeak(result, [server.url, "sk-llm-secret-marker", "sk-jev-secret-marker"], w.dir);
  }, 20_000);

  it("任意一端 429 判定限流，各一次请求", async () => {
    const w = workspace();
    const server = await startMockServer((_request, res) => {
      jsonResponse(res, 429, { error: "rate-body-secret-marker" });
    });
    servers.push(server);
    writeDotEnv(w, liveDotEnv(server));
    const result = await runPlaytestCli(w, baseEnv(w), ["--live"]);
    expect(result.status).toBe(2);
    expect(server.requests).toHaveLength(2);
    expect(result.stdout).toContain("主模型探测：失败（限流）；本次请求 1 次");
    expect(result.stdout).toContain("Jev 探测：失败（限流）；本次请求 1 次");
    assertNoLeak(result, [server.url, "sk-llm-secret-marker", "sk-jev-secret-marker", "rate-body-secret-marker"], w.dir);
  }, 20_000);

  it("两端超时时判定超时，各一次请求且不重试", async () => {
    const w = workspace();
    // 服务端故意不响应，让客户端自己触发超时（避免挂起/定时器残留）。
    const server = await startMockServer(() => undefined);
    servers.push(server);
    writeDotEnv(w, liveDotEnv(server, {
      GALGAME_LLM_TIMEOUT_MS: TIMEOUT_PROBE_TEST_MS,
      GALGAME_JEV_TIMEOUT_MS: TIMEOUT_PROBE_TEST_MS,
    }));
    const result = await runPlaytestCli(w, baseEnv(w), ["--live"]);
    expect(result.status).toBe(2);
    expect(server.requests).toHaveLength(2);
    expect(result.stdout).toContain("主模型探测：失败（超时）；本次请求 1 次");
    expect(result.stdout).toContain("Jev 探测：失败（超时）；本次请求 1 次");
    expect(result.stdout).toContain("共发起 2 次请求，不重试");
    assertNoLeak(result, [server.url, "sk-llm-secret-marker", "sk-jev-secret-marker"], w.dir);
  }, 20_000);

  it("端口不可达时判定不可达，零重试", async () => {
    const w = workspace();
    writeDotEnv(w, [
      "GALGAME_LLM_BASE_URL=http://127.0.0.1:1/v1",
      "GALGAME_LLM_API_KEY=sk-unreachable-llm-marker",
      `GALGAME_LLM_TIMEOUT_MS=${NORMAL_TIMEOUT_MS}`,
      "GALGAME_JEV_ENDPOINT=http://127.0.0.1:1/openrouter/alpha/decisions",
      "OPENROUTER_API_KEY=sk-unreachable-jev-marker",
      `GALGAME_JEV_TIMEOUT_MS=${NORMAL_TIMEOUT_MS}`,
    ]);
    const result = await runPlaytestCli(w, baseEnv(w), ["--live"]);
    expect(result.status).toBe(2);
    expect(result.stdout).toContain("主模型探测：失败（不可达）");
    expect(result.stdout).toContain("Jev 探测：失败（不可达）");
    assertNoLeak(result, ["http://127.0.0.1:1", "sk-unreachable-llm-marker", "sk-unreachable-jev-marker"], w.dir);
  }, 20_000);

  it("配置有阻断错误时 --live 不发任何请求，不输出探测行", async () => {
    const w = workspace();
    const server = await startRouter();
    writeDotEnv(w, liveDotEnv(server, { GALGAME_LLM_API_KEY: "REPLACE_WITH_SECRET_MARKER" }));
    const result = await runPlaytestCli(w, baseEnv(w), ["--live"]);
    expect(result.status).toBe(1);
    expect(server.requests).toHaveLength(0);
    expect(result.stdout).toContain("未执行 --live 探测");
    expect(result.stdout).toContain("未发起任何外部请求");
    expect(result.stdout).not.toContain("主模型探测：");
    expect(result.stdout).not.toContain("Jev 探测：");
    assertNoLeak(result, [server.url, "sk-jev-secret-marker", "REPLACE_WITH_SECRET_MARKER"], w.dir);
  }, 20_000);
});
