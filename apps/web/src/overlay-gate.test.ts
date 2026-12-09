import { describe, expect, it } from "vitest";
import { localPanelsOpen } from "./overlay-gate.ts";

const closed = { invOpen: false, npcOpenId: null, questOpen: false, moreOpen: false };

describe("局内面板门控（#166 复审 P3）", () => {
  it("全部关闭 → 不拦截数字键", () => {
    expect(localPanelsOpen(closed)).toBe(false);
  });
  it.each([
    ["背包", { ...closed, invOpen: true }],
    ["NPC", { ...closed, npcOpenId: "npc_lin" }],
    ["日志", { ...closed, questOpen: true }],
    ["更多", { ...closed, moreOpen: true }],
  ])("%s 打开 → 拦截数字键", (_name, panels) => {
    expect(localPanelsOpen(panels)).toBe(true);
  });
});