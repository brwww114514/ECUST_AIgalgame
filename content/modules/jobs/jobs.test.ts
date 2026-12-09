import { describe, expect, it } from "vitest";
import { makeCtx, makeRoom } from "../../../packages/testkit/src/index.ts";
import jobs from "./module.ts";

function ctxAt(locId: string, input = "") {
  const state = makeRoom();
  state.room.scene.locId = locId;
  return makeCtx({ state, input });
}

describe("校园兼职（经济来源）", () => {
  it("食堂搬货：给钱、消耗体力与专注", () => {
    const out = jobs.intent!(ctxAt("loc_canteen", "帮忙跑腿搬货"));
    expect(out.ok).toBe(true);
    const money = out.proposals.find((p) => p.op === "attr.delta" && p.args.key === "money");
    expect(money?.args).toMatchObject({ entityId: "plr_self", delta: 15 });
    expect(out.proposals.some((p) => p.op === "attr.delta" && p.args.key === "stamina" && (p.args.delta as number) < 0)).toBe(true);
  });

  it("图书馆整理书架：12 元", () => {
    const out = jobs.intent!(ctxAt("loc_library", "整理书架"));
    const money = out.proposals.find((p) => p.op === "attr.delta" && p.args.key === "money");
    expect(money?.args.delta).toBe(12);
  });

  it("地点没有兼职 → 不接管输入", () => {
    const out = jobs.intent!(ctxAt("loc_dorm3", "跑腿"));
    expect(out.ok).toBe(false);
  });

  it("工具入口按 jobId 指定", () => {
    const out = jobs.tool!("jobs.work", { jobId: "shelve" }, ctxAt("loc_library"));
    expect(out.ok).toBe(true);
  });
});