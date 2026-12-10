/**
 * 剧情面板视图的纯逻辑：节点解析、状态读取、推进门节点与开关映射。
 * 不碰文件、不碰 HTTP；路由链路见 story-view.route.test.ts。
 */
import { describe, expect, it } from "vitest";
import { buildStoryView, type StoryArcFile } from "./story-view.ts";
import type { WorldState } from "../../../packages/shared/src/contract/types.ts";

const arc: StoryArcFile = {
  arcId: "arc_test",
  title: "测试剧本",
  beats: [
    { id: "b1_open", act: 1, where: "loc_library", brief: "第一页被撕走了。", next: "b2_mid" },
    { id: "b2_mid", act: 1, where: "loc_lab" },
    { id: "b4_rumor", act: 1, where: "loc_library", brief: "有人凑过来。", next: "b5_next" },
  ],
};

function state(attrs: Record<string, unknown>, members = [{ actorId: "plr_1", role: "player" as const, joinedSeq: 1 }]): WorldState {
  return {
    schemaVersion: 2,
    room: {
      id: "room_test",
      mode: "solo",
      worldId: "world_test",
      members,
      scene: { locId: "loc_library", presentIds: ["plr_1"] },
      createdAt: 0,
      lastActiveAt: 0,
    },
    entities: {
      plr_1: {
        id: "plr_1",
        kind: "plr",
        name: "你",
        attrs: attrs as WorldState["entities"][string]["attrs"],
        tags: [],
        origin: "system",
        canon: false,
        status: "active",
        createdAt: 0,
        updatedAt: 0,
      },
    },
    links: [],
    clock: { day: 1, phase: "morning", tick: 0 },
    plots: [],
    moduleState: {},
  };
}

const flags = { gate: true, apply: true };

describe("buildStoryView（只读剧情视图）", () => {
  it("当前节点命中：说明、地点、下一节点全部来自剧本数据", () => {
    const view = buildStoryView({
      roomId: "room_test",
      arc,
      state: state({ story_arc: "arc_test", story_step: "b2_mid", story_marks: "m1, m2" }),
      flags,
    });
    expect(view.beat).toMatchObject({ id: "b2_mid", act: 1, where: "loc_lab" });
    expect(view.step).toBe("b2_mid");
    expect(view.status).toEqual({ arc: "arc_test", marks: ["m1", "m2"], fate: null, momentum: null });
    expect(view.gate).toEqual({ id: "b4_rumor", act: 1, where: "loc_library" });
    expect(view.gateApplied).toBe(false);
  });

  it("JSON 缺 brief：不伪造说明字段（前端按 id/where 回退）", () => {
    const view = buildStoryView({ roomId: "room_test", arc, state: state({ story_step: "b2_mid" }), flags });
    expect(view.beat).not.toHaveProperty("brief");
  });

  it("未开局 / 已结算 / 未知节点：beat=null，但不丢状态", () => {
    expect(buildStoryView({ roomId: "r", arc, state: state({}), flags }).beat).toBeNull();
    expect(buildStoryView({ roomId: "r", arc, state: state({ story_step: "end" }), flags }).beat).toBeNull();
    expect(buildStoryView({ roomId: "r", arc, state: state({ story_step: "end_end_a" }), flags }).beat).toBeNull();
    const unknown = buildStoryView({ roomId: "r", arc, state: state({ story_step: "b9_missing" }), flags });
    expect(unknown.beat).toBeNull();
    expect(unknown.step).toBe("b9_missing");
  });

  it("gateApplied 只认布尔 true；fate/momentum 只认有限数字", () => {
    const view = buildStoryView({
      roomId: "r",
      arc,
      state: state({ story_gate_b4: true, story_fate: 0.42, story_momentum: 12 }),
      flags,
    });
    expect(view.gateApplied).toBe(true);
    expect(view.status.fate).toBe(0.42);
    expect(view.status.momentum).toBe(12);
    const broken = buildStoryView({
      roomId: "r",
      arc,
      state: state({ story_gate_b4: "true", story_fate: "0.42", story_momentum: Number.NaN }),
      flags,
    });
    expect(broken.gateApplied).toBe(false);
    expect(broken.status.fate).toBeNull();
    expect(broken.status.momentum).toBeNull();
  });

  it("开关原样透出：前端据此禁用按钮", () => {
    const off = buildStoryView({ roomId: "r", arc, state: state({}), flags: { gate: false, apply: false } });
    expect(off.flags).toEqual({ gate: false, apply: false });
  });

  it("剧本没有 b4_ 节点时 gate=null，不抛错", () => {
    const noGate: StoryArcFile = { arcId: "arc_x", beats: [{ id: "b1_open", act: 1 }] };
    const view = buildStoryView({ roomId: "r", arc: noGate, state: state({}), flags });
    expect(view.gate).toBeNull();
    expect(view.title).toBe("arc_x");
  });
});
