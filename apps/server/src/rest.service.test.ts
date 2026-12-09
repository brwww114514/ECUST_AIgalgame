import { describe, expect, it } from "vitest";
import { makeRoom } from "@galgame/testkit";
import type { Envelope, Phase, Proposal, WorldState } from "../../../packages/shared/src/contract/types.ts";
import { RestService } from "./rest.service.ts";

const PLAYER = "plr_self";
const PENDING = "rest_pending";

function setup(opts: { phase: Phase; day?: number; pending?: string; failRecoveryOnce?: boolean; locId?: string }) {
  const state: WorldState = makeRoom();
  state.clock.phase = opts.phase;
  state.clock.day = opts.day ?? 1;
  state.room.scene.locId = opts.locId ?? "loc_dorm3";
  if (opts.pending !== undefined) state.entities[PLAYER]!.attrs[PENDING] = opts.pending;

  const calls = { tick: 0, apply: 0, tool: 0 };
  let failRecoveryOnce = opts.failRecoveryOnce === true;
  const tick = async () => {
    calls.tick += 1;
    if (state.clock.phase === "evening") state.clock.phase = "night";
    else if (state.clock.phase === "night") {
      state.clock.phase = "morning";
      state.clock.day += 1;
    }
    return { ok: true };
  };
  const apply = async (_room: string, proposals: Proposal[], _cause: Envelope) => {
    calls.apply += 1;
    if (failRecoveryOnce && proposals.some((p) => p.op === "attr.delta")) {
      failRecoveryOnce = false;
      return { ok: false, error: { code: "E_STORE_FAULT", message: "磁盘故障" }, rejected: [] };
    }
    for (const p of proposals) {
      if (p.op === "attr.set") {
        const a = p.args as { entityId: string; key: string; value: unknown };
        state.entities[a.entityId]!.attrs[a.key] = a.value as never;
      } else if (p.op === "attr.delta") {
        const a = p.args as { entityId: string; key: string; delta: number };
        const cur = state.entities[a.entityId]!.attrs[a.key];
        state.entities[a.entityId]!.attrs[a.key] = (typeof cur === "number" ? cur : 0) + a.delta;
      }
    }
    return { ok: true, proposals, rejected: [] };
  };
  const modules = {
    callTool: async () => {
      calls.tool += 1;
      return {
        ok: true,
        facts: ["你睡了一觉，天亮了。"],
        proposals: [{ op: "attr.delta", args: { entityId: PLAYER, key: "stamina", delta: 60 }, by: "mod.rest" }],
      };
    },
  };
  const service = new RestService({
    store: { snapshot: async () => state, load: async () => 1 } as never,
    arbiter: { apply } as never,
    modules: modules as never,
    registry: {} as never,
    map: { tick } as never,
  });
  return { service, state, calls };
}

describe("睡觉的跨天与恢复续跑（#166 第二轮复审）", () => {
  it("傍晚睡到次日早晨：先记 pending，恢复后清掉", async () => {
    const { service, state, calls } = setup({ phase: "evening" });
    const res = await service.sleep("room_x", PLAYER);
    expect(res.ok).toBe(true);
    expect(res.day).toBe(2);
    expect(res.phase).toBe("morning");
    expect(calls.tick).toBeGreaterThanOrEqual(2);
    expect(state.entities[PLAYER]!.attrs[PENDING]).toBe("");
    expect(state.entities[PLAYER]!.attrs["stamina"]).toBe(60);
  });

  it("恢复失败后已跨天：早晨重试只补恢复、不再推进时间", async () => {
    const { service, state, calls } = setup({ phase: "evening", failRecoveryOnce: true });
    const first = await service.sleep("room_x", PLAYER);
    expect(first.ok).toBe(false);
    expect(first.retryable).toBe(true);
    expect(calls.tick).toBeGreaterThanOrEqual(2);
    // 跨天已发生，pending 仍在
    expect(state.clock.phase).toBe("morning");
    expect(state.entities[PLAYER]!.attrs[PENDING]).toBe("2");

    const ticksBefore = calls.tick;
    const second = await service.sleep("room_x", PLAYER);
    expect(second.ok).toBe(true);
    expect(calls.tick).toBe(ticksBefore); // 不再推进时间
    expect(state.entities[PLAYER]!.attrs[PENDING]).toBe("");
    expect(state.entities[PLAYER]!.attrs["stamina"]).toBe(60); // 只恢复一次
  });

  it("早晨有 pending 时离开宿舍也能补恢复（#166 复审 P3）", async () => {
    const { service, state, calls } = setup({ phase: "morning", pending: "2", locId: "loc_canteen" });
    const res = await service.sleep("room_x", PLAYER);
    expect(res.ok).toBe(true);
    expect(calls.tick).toBe(0); // 不重复推进时间
    expect(state.entities[PLAYER]!.attrs[PENDING]).toBe("");
    expect(state.entities[PLAYER]!.attrs["stamina"]).toBe(60);
  });

  it("早晨且没有 pending → 409 前置拒绝", async () => {
    const { service } = setup({ phase: "morning" });
    const res = await service.sleep("room_x", PLAYER);
    expect(res.ok).toBe(false);
    expect(res.code).toBe("E_PRECONDITION");
  });
});