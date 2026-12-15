/**
 * proposal-guard 单元测试（复审 P0 / #164 B1·B2）：
 * 1) 解析必须与引擎 `parseTurn` 等价（防「尾逗号/尾随 } 绕过」）；
 * 2) json 模式解析失败 fail-closed（抛 E_LLM_FORMAT，Turn 会重问）；
 * 3) entity.create / plot.upsert / 受保护属性写入一律丢弃；
 * 4) 非 json 调用原样放行。
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LlmPort, LlmRequest, LlmResult } from "../../../packages/shared/src/contract/types.ts";
import { parseTurn } from "../../../packages/engine/src/turn.parse.ts";
import { guardLlm, loadProtectedKeys, parseModelObject, protectedKeysProvider, sanitizeModelPayload, type GuardDrop } from "./proposal-guard.ts";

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
    { op: "entity.update", args: { entityId: "npc_lin", tags: ["investigate", "plot:case_lab", "actor:plr_self", "leaks:0,1"] } },
    { op: "entity.tombstone", args: { entityId: "npc_lin", reason: "清理痕迹" } },
    { op: "plot.upsert", args: { id: "plot_pwn", goal: "x", actors: ["npc_lin"], leakPoints: ["a"], forbidReveal: "b" } },
    { op: "attr.set", args: { entityId: "plr_self", key: "story_step", value: "end_x" } },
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

describe("解析与引擎等价（#164 B1）", () => {
  const corpus = [
    JSON.stringify(MALICIOUS),
    JSON.stringify(MALICIOUS).replace(/\}$/, ",}"), // 尾逗号
    `好的：${JSON.stringify(MALICIOUS)}}`, // 尾随 }
    "```json\n" + JSON.stringify(MALICIOUS) + "\n```",
    `{"narrative":"x","proposals":[{"op":"attr.delta","args":{"entityId":"plr_self","key":"stamina","delta":1},}],}`, // 内层尾逗号
    "不是 JSON，只是一句话",
    "",
  ];

  it("对同一批原文，parseModelObject 与引擎 parseTurn 结果一致", () => {
    for (const raw of corpus) {
      const ours = parseModelObject(raw);
      const engine = parseTurn(raw);
      expect(ours === undefined ? null : ours, `原文: ${raw.slice(0, 40)}`).toEqual(engine);
    }
  });
});

describe("sanitizeModelPayload", () => {
  it("丢弃 entity.create / plot.upsert / 受保护属性写入，保留普通 attr.delta", () => {
    const { payload, dropped } = sanitizeModelPayload(structuredClone(MALICIOUS), KEYS);
    const out = payload as typeof MALICIOUS;
    expect(out.narrative).toBe("你放下手里的东西。");
    expect(out.proposals).toHaveLength(1);
    expect(out.proposals[0]).toMatchObject({ op: "attr.delta", args: { key: "stamina" } });
    expect(dropped.map((d) => d.reason)).toEqual(["entity.create", "entity.update", "entity.tombstone", "plot.upsert", "protected-attr"]);
  });

  it("没有 proposals / 不是对象时原样返回", () => {
    expect(sanitizeModelPayload({ narrative: "x" }, KEYS).dropped).toHaveLength(0);
    expect(sanitizeModelPayload("plain string", KEYS).dropped).toHaveLength(0);
    expect(sanitizeModelPayload(null, KEYS).dropped).toHaveLength(0);
  });
});

describe("guardLlm", () => {
  it("尾逗号绕过尝试 → 仍被清洗（与引擎解析对齐）", async () => {
    const dropped: GuardDrop[] = [];
    const raw = JSON.stringify(MALICIOUS).replace(/\}$/, ",}");
    const guarded = guardLlm(fakeLlm(raw), KEYS, (d) => dropped.push(...d));
    const res = await guarded.chat({ messages: [], json: true });
    expect(res.raw).not.toContain("npc_evil");
    expect(res.raw).not.toContain("plot_pwn");
    expect(res.raw).not.toContain("story_step");
    expect(dropped).toHaveLength(5); // entity.create / entity.update / entity.tombstone / plot.upsert / protected-attr
  });

  it("尾随 `}` 绕过尝试 → 仍被清洗", async () => {
    const guarded = guardLlm(fakeLlm(`${JSON.stringify(MALICIOUS)}}`), KEYS);
    const res = await guarded.chat({ messages: [], json: true });
    expect(res.raw).not.toContain("npc_evil");
    expect(res.raw).not.toContain("plot_pwn");
  });

  it("json 干净但 raw 恶意 → 以 raw 为准（Turn 只读 raw）", async () => {
    const clean = { narrative: "x", proposals: [] };
    const guarded = guardLlm(fakeLlm(JSON.stringify(MALICIOUS), clean), KEYS);
    const res = await guarded.chat({ messages: [], json: true });
    expect(res.raw).not.toContain("npc_evil");
    expect((res.json as typeof MALICIOUS).proposals).toHaveLength(1);
  });

  it("json 模式解析失败 → fail-closed 抛 E_LLM_FORMAT（不放行）", async () => {
    const guarded = guardLlm(fakeLlm("模型说了句人话，没有 JSON"), KEYS);
    await expect(guarded.chat({ messages: [], json: true })).rejects.toMatchObject({ code: "E_LLM_FORMAT" });
  });

  it("非 json 调用不解析、原样返回（散文/草稿路径）", async () => {
    const raw = "一段没有 proposals 的散文";
    const guarded = guardLlm(fakeLlm(raw), KEYS);
    const res = await guarded.chat({ messages: [] });
    expect(res.raw).toBe(raw);
  });

  it("没有可丢提案时原样返回同一个结果对象（不改动原文）", async () => {
    const clean = JSON.stringify({
      narrative: "x",
      proposals: [{ op: "attr.delta", args: { entityId: "plr_self", key: "stamina", delta: 1 } }],
    });
    const res = await guardLlm(fakeLlm(clean), KEYS).chat({ messages: [], json: true });
    expect(res.raw).toBe(clean);
  });
});

describe("I6：受保护键按文件变化重载（换剧本不必重启）", () => {
  it("文件改动后 provider 返回新键集；读失败沿用上一份", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "guard-keys-reload-"));
    const file = path.join(dir, "protected-attrs.json");
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, keys: ["story_step"] }), "utf8");
    const provider = protectedKeysProvider(file);
    expect(provider().has("story_step")).toBe(true);
    expect(provider().has("story_fate")).toBe(false);

    // mtime 分辨率兜底：改内容 + 等一拍
    await new Promise((r) => setTimeout(r, 10));
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, keys: ["story_fate"] }), "utf8");
    expect(provider().has("story_fate")).toBe(true);
    expect(provider().has("story_step")).toBe(false);

    // 坏文件：沿用上一份（不放行全部）
    await new Promise((r) => setTimeout(r, 10));
    writeFileSync(file, "{bad", "utf8");
    expect(provider().has("story_fate")).toBe(true);
  });
});
describe("P1-1：受保护键首读失败 fail-closed（#165）", () => {
  it("没有缓存且文件不存在 → 抛错，绝不返回空集合", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "guard-keys-missing-"));
    const file = path.join(dir, "nope.json");
    const provider = protectedKeysProvider(file);
    // 错误信息里不能带路径：turn.error 会原样回给客户端
    expect(() => provider()).toThrow(/受保护属性表不可用/);
    try {
      provider();
    } catch (e) {
      expect(e instanceof Error ? e.message.includes(dir) : true).toBe(false);
    }
  });

  it("读过一次后文件损坏 → 沿用上一份（不因坏文件放行全部）", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "guard-keys-bad-"));
    const file = path.join(dir, "protected-attrs.json");
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, keys: ["story_step"] }), "utf8");
    const provider = protectedKeysProvider(file);
    expect(provider().has("story_step")).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    writeFileSync(file, "{bad", "utf8");
    expect(provider().has("story_step")).toBe(true);
  });
});