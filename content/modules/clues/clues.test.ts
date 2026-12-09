import { describe, expect, it } from "vitest";
import { makeCtx, makeRoom, SELF_ID } from "../../../packages/testkit/src/index.ts";
import clues from "./module.ts";

function ctxAt(input: string, locId = "loc_library", attrs: Record<string, unknown> = {}) {
  const state = makeRoom();
  state.room.scene.locId = locId;
  for (const [k, v] of Object.entries(attrs)) state.entities[SELF_ID]!.attrs[k] = v as never;
  return makeCtx({ state, input, actorId: SELF_ID });
}

describe("线索拼图", () => {
  it("图书馆说「拼线索」→ 记录题号并把题面放进 facts", () => {
    const out = clues.intent!(ctxAt("拼线索"));
    expect(out.ok).toBe(true);
    const set = out.proposals.find((p) => p.op === "attr.set" && p.args.key === "puzzle_q");
    expect(typeof set?.args.value).toBe("string");
    expect((out.facts ?? []).length).toBeGreaterThan(0);
  });
  it("拼对：reputation +2、记入 puzzle_solved、清题号", () => {
    const out = clues.intent!(ctxAt("选A", "loc_library", { puzzle_q: "p1" })); // p1 答案 A
    expect(out.proposals.some((p) => p.op === "attr.delta" && p.args.key === "reputation" && p.args.delta === 2)).toBe(true);
    expect(out.proposals.some((p) => p.op === "attr.set" && p.args.key === "puzzle_solved" && p.args.value === "p1")).toBe(true);
    expect(out.proposals.some((p) => p.op === "attr.set" && p.args.key === "puzzle_q" && p.args.value === "")).toBe(true);
  });
  it("拼错：扣专注、不涨声望", () => {
    const out = clues.intent!(ctxAt("选B", "loc_library", { puzzle_q: "p1" }));
    expect(out.proposals.some((p) => p.op === "attr.delta" && p.args.key === "focus")).toBe(true);
    expect(out.proposals.some((p) => p.op === "attr.delta" && p.args.key === "reputation")).toBe(false);
  });
  it("没有待拼题时不接管「选A」（留给课堂答题）", () => {
    const out = clues.intent!(ctxAt("选A"));
    expect(out.ok).toBe(false);
    expect(out.proposals).toHaveLength(0);
  });
});