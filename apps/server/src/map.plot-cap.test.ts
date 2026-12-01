/**
 * 夜间密谋配额：作者线（case_*）不被回收。
 * 纯函数测试，不起服务。
 */
import { describe, expect, it } from "vitest";
import { makeRoom } from "@galgame/testkit";
import type { Plot, WorldState } from "../../../packages/shared/src/contract/types.ts";
import { PINNED_PLOT_PREFIX, closablePlotProposals } from "./map.ts";

function plot(id: string, createdDay: number): Plot {
  return {
    id,
    goal: "g",
    actors: ["npc_lin", "npc_bai"],
    status: "active",
    leakPoints: ["a"],
    forbidReveal: "x",
    createdDay,
  } as Plot;
}

function stateWith(plots: Plot[], day = 5): WorldState {
  const state = makeRoom();
  state.clock.day = day;
  state.plots = plots;
  return state;
}

describe("夜间配额：作者线不被回收", () => {
  it("没超限 → 不需要结案", () => {
    const state = stateWith([plot("case_lab", 1), plot("plot_a", 1)]);
    expect(closablePlotProposals(state, 6)).toEqual([]);
  });

  it("超限时只结普通线，case_ 前缀的一条都不动", () => {
    const state = stateWith(
      [
        plot("case_lab", 1),
        plot("case_shen", 1),
        plot("case_deal", 1),
        plot("case_journal", 1),
        plot("plot_old", 2),
        plot("plot_new", 3),
        plot("plot_today", 5),
      ],
      5,
    );
    // 7 条 active，limit 6 → 需要腾 2 条
    const out = closablePlotProposals(state, 6);
    expect(out).toBeTruthy();
    const closed = (out ?? []).map((p) => (p.args as { id: string }).id);
    expect(closed).toEqual(["plot_old", "plot_new"]);
    expect(closed.some((id) => id.startsWith(PINNED_PLOT_PREFIX))).toBe(false);
  });

  it("今晚刚开的普通线不在同一夜被关", () => {
    const state = stateWith([plot("plot_old", 2), plot("plot_today", 5), plot("plot_today2", 5)], 5);
    // 3 条 active，limit 3 → 需要腾 1 条；今天的两条不动
    const out = closablePlotProposals(state, 3);
    expect((out ?? []).map((p) => (p.args as { id: string }).id)).toEqual(["plot_old"]);
  });

  it("只有作者线且超限 → 返回 undefined（调用方不硬开新线）", () => {
    const state = stateWith([plot("case_a", 1), plot("case_b", 1), plot("case_c", 1)], 5);
    // 3 条 active，limit 3 → 需要腾 1 条，但可回收的普通线是 0
    expect(closablePlotProposals(state, 3)).toBeUndefined();
  });
});
