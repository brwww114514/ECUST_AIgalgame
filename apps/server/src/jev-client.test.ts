import { afterEach, expect, it, vi } from "vitest";
import { OpenRouterDecisionsClient, JEV_ENDPOINT } from "./jev-client.ts";

afterEach(() => vi.unstubAllEnvs());

it("按调用方提供的上下文和题目请求 Decisions，并校验响应", async () => {
  vi.stubEnv("OPENROUTER_API_KEY", "fixture-key");
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
    model: "fixture/jev", answers: { choice: { type: "choice", choice: "yes" } },
  })));
  const client = new OpenRouterDecisionsClient({ fetchImpl, model: "fixture/jev" });
  const state = { input: "测试行动" };
  const questions = { choice: { type: "choice" as const, instructions: "测试问题", criteria: { yes: "通过", no: "不通过" } } };
  expect(await client.decide(state, questions)).toMatchObject({ model: "fixture/jev", answers: { choice: { type: "choice" } } });
  const [url, options] = fetchImpl.mock.calls[0]!;
  expect(url).toBe(JEV_ENDPOINT);
  expect(JSON.parse(String(options?.body))).toEqual({ model: "fixture/jev", state, questions });
  fetchImpl.mockResolvedValue(new Response(JSON.stringify({ answers: {} })));
  await expect(client.decide(state, questions)).rejects.toMatchObject({ kind: "schema" });
});
