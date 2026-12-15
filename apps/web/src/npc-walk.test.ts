import { describe, expect, it } from "vitest";
import { NPC_WALK_SEQ, npcSpritePath, npcWalkSuffix } from "./npc-walk.ts";

describe("NPC 行走帧（#166 后续）", () => {
  it("站立时回落到站立帧；up 方向不换行走帧", () => {
    expect(npcWalkSuffix("down", false, 1)).toBe("");
    expect(npcWalkSuffix("up", true, 1)).toBe("");
    expect(npcWalkSuffix("down", true, 0)).toBe("");
    expect(npcWalkSuffix("down", true, 1)).toBe("-walk1");
    expect(npcWalkSuffix("down", true, 3)).toBe("-walk2");
    expect(npcWalkSuffix("down", true, 4)).toBe("");
  });

  it("步数循环与负数保护", () => {
    for (let i = 0; i < 8; i++) {
      expect(NPC_WALK_SEQ.includes(npcWalkSuffix("side", true, i) as (typeof NPC_WALK_SEQ)[number])).toBe(true);
    }
    expect(npcWalkSuffix("left", true, -1)).toBe("-walk2");
  });

  it("完整路径与既有地图资源命名一致", () => {
    expect(npcSpritePath("npc_pei", "down", false, 0)).toBe("/portraits/npc-pei-down.png");
    expect(npcSpritePath("npc_pei", "down", true, 1)).toBe("/portraits/npc-pei-down-walk1.png");
    expect(npcSpritePath("npc_ke", "side", true, 3)).toBe("/portraits/npc-ke-side-walk2.png");
    expect(npcSpritePath("npc_qin", "up", true, 1)).toBe("/portraits/npc-qin-up.png");
  });
});
