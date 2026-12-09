/**
 * study 模块验收（#97）：正常 / 越界 / 抛错被隔离 + 宿主自动发现与触发分发。
 * 只断言 Proposal 结构与错误码，不断言文案（AGENTS.md 铁律 7）。
 */
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ModuleHost } from "../../../packages/engine/src/modules.ts";
import { OP_NAMES } from "../../../packages/shared/src/contract/types.ts";
import { makeCtx, makeRoom, SELF_ID } from "../../../packages/testkit/src/index.ts";
import studyModule from "./module.ts";

const MODULES_DIR = path.join(process.cwd(), "content/modules");

describe("study 模块最小骨架", () => {
  it("正常：intent / tool / night trigger 都只产合法 entity.create Proposal", async () => {
    const ctx = makeCtx({ input: "我要自习", actorId: SELF_ID });
    const viaIntent = await studyModule.intent?.(ctx);
    expect(viaIntent?.ok).toBe(true);
    expect(viaIntent?.proposals).toHaveLength(1);
    expect(viaIntent?.proposals[0]?.op).toBe("entity.create");
    expect(viaIntent?.proposals[0]?.args).toMatchObject({ kind: "item", tags: ["study"], canon: false });
    expect(OP_NAMES).toContain(viaIntent?.proposals[0]?.op);

    const host = new ModuleHost({ dir: MODULES_DIR });
    await host.load();
    const viaTool = await host.callTool("study.quiz", { count: 2 }, ctx);
    expect(viaTool.ok).toBe(true);
    expect(viaTool.proposals).toHaveLength(1);
    expect(OP_NAMES).toContain(viaTool.proposals[0]?.op ?? "");

    expect(await studyModule.tick?.(ctx, "morning")).toEqual([]);
    const night = await studyModule.tick?.(ctx, "night");
    expect(night?.[0]?.op).toBe("entity.create");
  });

  it("越界：count 不在 1..5 → E_OUT_OF_RANGE，零 Proposal", async () => {
    const ctx = makeCtx({ input: "刷题", actorId: SELF_ID });
    const host = new ModuleHost({ dir: MODULES_DIR });
    await host.load();
    for (const count of [0, -1, 6, 1.5, "3"]) {
      const out = await host.callTool("study.quiz", { count }, ctx);
      expect(out.ok, `count=${String(count)}`).toBe(false);
      expect(out.error?.code, `count=${String(count)}`).toBe("E_OUT_OF_RANGE");
      expect(out.proposals).toEqual([]);
    }
  });

  it("抛错被隔离：宿主把模块异常收敛为 E_MODULE_FAULT，后续调用仍正常", async () => {
    const ctx = makeCtx({ input: "自习", actorId: SELF_ID });
    const host = new ModuleHost({ dir: MODULES_DIR });
    await host.load();
    expect(host.get("study")?.loaded).toBe(true);
    expect(host.get("study")?.fault).toBeUndefined();

    const thrown = await host.callTool("study.quiz", null, ctx);
    expect(thrown.ok).toBe(false);
    expect(thrown.error?.code).toBe("E_MODULE_FAULT");
    expect(thrown.proposals).toEqual([]);

    const recovered = await host.callTool("study.quiz", { count: 1 }, ctx);
    expect(recovered.ok).toBe(true);
    expect(recovered.proposals[0]?.op).toBe("entity.create");
  });
});

describe("课堂答题小玩法（P2）", () => {
  function quizCtx(input: string, attrs: Record<string, unknown> = {}, locId = "loc_library") {
    const state = makeRoom();
    state.room.scene.locId = locId;
    for (const [k, v] of Object.entries(attrs)) state.entities[SELF_ID]!.attrs[k] = v as never;
    return makeCtx({ state, input, actorId: SELF_ID });
  }

  it("在教室/图书馆说「课堂小测」→ 记录题号并把题面放进 facts", () => {
    const out = studyModule.intent!(quizCtx("课堂小测"));
    expect(out.ok).toBe(true);
    const set = out.proposals.find((p) => p.op === "attr.set" && p.args.key === "quiz_q");
    expect(typeof set?.args.value).toBe("string");
    expect(out.facts?.length ?? 0).toBeGreaterThan(0);
  });

  it("答对：intellect +1、记入 quiz_solved、清题号", () => {
    const state = makeRoom();
    state.room.scene.locId = "loc_library";
    state.entities[SELF_ID]!.attrs["quiz_q"] = "q4"; // q4 答案 C
    const out = studyModule.intent!(makeCtx({ state, input: "选C", actorId: SELF_ID }));
    expect(out.ok).toBe(true);
    expect(out.proposals.some((p) => p.op === "attr.delta" && p.args.key === "intellect" && p.args.delta === 1)).toBe(true);
    expect(out.proposals.some((p) => p.op === "attr.set" && p.args.key === "quiz_solved" && p.args.value === "q4")).toBe(true);
    expect(out.proposals.some((p) => p.op === "attr.set" && p.args.key === "quiz_q" && p.args.value === "")).toBe(true);
  });

  it("答错：扣专注、不涨智力", () => {
    const state = makeRoom();
    state.entities[SELF_ID]!.attrs["quiz_q"] = "q1"; // q1 答案 A
    const out = studyModule.intent!(makeCtx({ state, input: "选B", actorId: SELF_ID }));
    expect(out.proposals.some((p) => p.op === "attr.delta" && p.args.key === "focus")).toBe(true);
    expect(out.proposals.some((p) => p.op === "attr.delta" && p.args.key === "intellect")).toBe(false);
  });

  it("不在答题地点 → 不进入答题状态", () => {
    const out = studyModule.intent!(quizCtx("课堂小测", {}, "loc_canteen"));
    expect(out.proposals.some((p) => p.op === "attr.set" && p.args.key === "quiz_q")).toBe(false);
  });
});
