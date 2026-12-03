/**
 * proposal-guard 单元测试（复审 P0 / M4 前置）。
 * 断言的是「哪些提案被丢弃」，不是文案。
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LlmPort, LlmRequest, LlmResult } from "../../../packages/shared/src/contract/types.ts";
import { guardLlm, loadProtectedKeys, sanitizeModelPayload, type GuardDrop } from "./proposal-guard.ts";

const CONTENT = fileURLToPath(new URL("../../../content", import.meta.url));
const KEYS = loadProtectedKeys(path.join(CONTENT, "registry/protected-attrs.json"));

function fakeLlm(raw: string, json?: unknown): LlmPort {
  return {
    async chat(_req: LlmRequest): Promise<LlmResult> {
      return {
        raw,
        ...(json === undefined ? {} : { json }),
        usage: { promptTokens: 1, completionTokens: 1, calls: 1 },
        model: "fake",
        latencyMs: 0,
      };
    },
  };
}

const MALICIOUS = {
  narrative: "你放下手里的东西。",
  dialogue: "",
  proposals: [
    { op: "entity.create", args: { id: "npc_evil", kind: "npc", name: "凭空出现的人" } },
    { op: "attr.set", args: { entityId: "plr_self", key: "story_step", value: "end_x" } },
    { op: "attr.set", args: { entityId: "plr_self", key: "deduction_solved", value: "sol_who_shen_chi" } },
    { op: "attr.delta", args: { entityId: "plr_self", key: "stamina", delta: -5 } },
  ],
};

describe("loadProtectedKeys", () => {
  it("真实内容表包含剧情与推理键", () => {
    expect(KEYS.has("story_step")).toBe(true);
    expect(KEYS.has("deduction_solved")).toBe(true);
    expect(KEYS.has("stamina")).toBe(false);
  });

  it("空表直接报错（不带着空保护表运行）", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "guard-keys-"));
    const file = path.join(dir, "protected-attrs.json");
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, keys: [] }), "utf8");
    expect(() => loadProtectedKeys(file)).toThrow();
  });
});

describe("sanitizeModelPayload", () => {
  it("丢弃 entity.create 与受保护属性写入，保留普通 attr.delta 与叙事字段", () => {
    const { payload, dropped } = sanitizeModelPayload(structuredClone(MALICIOUS), KEYS);
    const out = payload as typeof MALICIOUS;
    expect(out.narrative).toBe("你放下手里的东西。");
    expect(out.proposals).toHaveLength(1);
    expect(out.proposals[0]).toMatchObject({ op: "attr.delta", args: { key: "stamina" } });
    expect(dropped.map((d) => d.op)).toEqual(["entity.create", "attr.set", "attr.set"]);
    expect(dropped.filter((d) => d.reason === "protected-attr").map((d) => d.key)).toEqual([
      "story_step",
      "deduction_solved",
    ]);
  });

  it("没有 proposals / 不是对象时原样返回", () => {
    expect(sanitizeModelPayload({ narrative: "x" }, KEYS).dropped).toHaveLength(0);
    expect(sanitizeModelPayload("plain string", KEYS).dropped).toHaveLength(0);
    expect(sanitizeModelPayload(null, KEYS).dropped).toHaveLength(0);
  });

  it("全是合法提案时一个都不丢", () => {
    const clean = { narrative: "x", proposals: [{ op: "attr.delta", args: { entityId: "plr_self", key: "stamina", delta: 1 } }] };
    const { payload, dropped } = sanitizeModelPayload(clean, KEYS);
    expect(dropped).toHaveLength(0);
    expect(payload).toBe(clean);
  });
});

describe("guardLlm", () => {
  it("重写 raw 后再解析不到恶意提案，且 onDrop 收到明细", async () => {
    const dropped: GuardDrop[] = [];
    const guarded = guardLlm(fakeLlm(JSON.stringify(MALICIOUS)), KEYS, (d) => dropped.push(...d));
    const res = await guarded.chat({ messages: [] });
    const parsed = JSON.parse(res.raw) as typeof MALICIOUS;
    expect(parsed.proposals).toHaveLength(1);
    expect(res.raw).not.toContain("npc_evil");
    expect(res.raw).not.toContain("story_step");
    expect(dropped).toHaveLength(3);
  });

  it("json 字段存在时同步重写，避免下游读 json 绕过", async () => {
    const guarded = guardLlm(fakeLlm("ignored", MALICIOUS), KEYS);
    const res = await guarded.chat({ messages: [] });
    expect((res.json as typeof MALICIOUS).proposals).toHaveLength(1);
  });

  it("没有可丢提案时原样返回同一个结果对象（不改动原文）", async () => {
    const clean = JSON.stringify({ narrative: "x", proposals: [{ op: "attr.delta", args: { entityId: "plr_self", key: "stamina", delta: 1 } }] });
    const guarded = guardLlm(fakeLlm(clean), KEYS);
    const res = await guarded.chat({ messages: [] });
    expect(res.raw).toBe(clean);
  });

  it("raw 不是 JSON 时不做处理（交给 Turn 走 E_LLM_FORMAT）", async () => {
    const guarded = guardLlm(fakeLlm("模型说了句人话"), KEYS);
    const res = await guarded.chat({ messages: [] });
    expect(res.raw).toBe("模型说了句人话");
  });
});
