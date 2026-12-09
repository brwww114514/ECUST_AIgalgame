import { describe, expect, it } from "vitest";
import { makeRoom } from "../../../packages/testkit/src/index.ts";
import { ENDINGS, FATE_MARKS, describeEnding, endingUnlocked, questLogOf } from "./quest.ts";

describe("命痕与结局档案", () => {
  it("读取 5 个命痕与 5 个结局", () => {
    expect(FATE_MARKS.length).toBe(5);
    expect(ENDINGS.length).toBe(5);
    expect(FATE_MARKS[0]!.label.length).toBeGreaterThan(0);
  });

  it("初始不满足任何结局条件", () => {
    const state = makeRoom();
    expect(ENDINGS.every((e) => !endingUnlocked(state, e))).toBe(true);
  });

  it("命痕 ≥4 + 周明远信任 ≥80 → 解锁「压下」", () => {
    const state = makeRoom();
    state.entities["plr_self"]!.attrs["story_marks"] = "m1_register,m2_told_zhou,m3_missed_door,m4_paid_debt";
    state.entities["npc_zhou"]!.attrs["trust"] = 80;
    const suppress = ENDINGS.find((e) => e.id === "end_c_suppress")!;
    expect(endingUnlocked(state, suppress)).toBe(true);
    expect(describeEnding(state, suppress)).toContain("信任");
  });

  it("任务日志把 mark id 翻译成 fate label", () => {
    const state = makeRoom();
    state.entities["plr_self"]!.attrs["story_step"] = "b1_periodicals";
    state.entities["plr_self"]!.attrs["story_marks"] = "m1_register";
    const log = questLogOf(state);
    expect(log.markNames[0]).toBe(FATE_MARKS[0]!.label);
  });
});