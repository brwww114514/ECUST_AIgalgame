import { describe, expect, it } from "vitest";
import { makeRoom } from "@galgame/testkit";
import type { Proposal, WorldState } from "../../../packages/shared/src/contract/types.ts";
import { SocialService } from "./social.service.ts";

function fakes(opts: { gapTimes: number }) {
  const state: WorldState = makeRoom();
  const order: string[] = [];
  const calls = { apply: 0, tool: 0 };
  let gaps = opts.gapTimes;
  const proposal: Proposal = { op: "attr.delta", args: { entityId: "plr_self", key: "stamina", delta: 1 }, by: "test" };
  const store = {
    load: async () => {
      order.push("load");
      return 1;
    },
    snapshot: async () => {
      order.push("snapshot");
      return state;
    },
  };
  const arbiter = {
    apply: async () => {
      calls.apply += 1;
      if (gaps > 0) {
        gaps -= 1;
        return { ok: false, error: { code: "E_SEQ_GAP", message: "gap" }, rejected: [] };
      }
      return { ok: true, proposals: [proposal], rejected: [] };
    },
  };
  const modules = {
    callTool: async () => {
      calls.tool += 1;
      return { ok: true, facts: ["f"], proposals: [proposal] };
    },
  };
  const service = new SocialService({
    store: store as never,
    arbiter: arbiter as never,
    modules: modules as never,
    registry: {} as never,
    llm: {} as never,
  });
  return { service, order, calls };
}

describe("SocialService 并发/重试（#166 P2）", () => {
  it("先取序号再读快照", async () => {
    const { service, order } = fakes({ gapTimes: 0 });
    const res = await service.run("room_x", "plr_self", "talk", { npcId: "npc_lin" });
    expect(res.ok).toBe(true);
    expect(order.slice(0, 2)).toEqual(["load", "snapshot"]);
  });

  it("E_SEQ_GAP 后基于新快照重新生成提案，只重试一次", async () => {
    const { service, calls } = fakes({ gapTimes: 1 });
    const res = await service.run("room_x", "plr_self", "talk", { npcId: "npc_lin" });
    expect(res.ok).toBe(true);
    expect(calls.tool).toBe(2);
    expect(calls.apply).toBe(2);
  });

  it("连续冲突不无限重试", async () => {
    const { service, calls } = fakes({ gapTimes: 99 });
    const res = await service.run("room_x", "plr_self", "talk", { npcId: "npc_lin" });
    expect(res.ok).toBe(false);
    expect(calls.apply).toBe(2);
    expect(calls.tool).toBe(2);
  });
});