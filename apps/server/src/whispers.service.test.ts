import { describe, expect, it } from "vitest";
import { makeRoom } from "@galgame/testkit";
import type { ActorId, Phase, WorldState } from "../../../packages/shared/src/contract/types.ts";
import { WhispersService, type GossipLike } from "./whispers.service.ts";

const PLAYER: ActorId = "plr_self";

function setup(phase: Phase) {
  const state: WorldState = makeRoom();
  state.clock.phase = phase;
  const sent: { from: ActorId; to: ActorId; content: string }[] = [];
  const gossip: GossipLike = {
    send: async (_roomId, from, to, content) => {
      sent.push({ from, to, content });
      return { ok: true };
    },
  };
  const store = { snapshot: async () => state } as unknown as { snapshot: (id: string) => Promise<WorldState> };
  const service = new WhispersService({ store: store as never, gossip });
  return { state, sent, service };
}

describe("NPC 主动消息（服务端投递）", () => {
  it("下午/傍晚时段给玩家发一条私信", async () => {
    const { service, sent } = setup("afternoon");
    const n = await service.deliver("room_x", PLAYER);
    expect(n).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(PLAYER);
    expect(sent[0]!.content.length).toBeGreaterThan(0);
  });

  it("同一房间同一时段不重复投递", async () => {
    const { service, sent } = setup("evening");
    expect(await service.deliver("room_x", PLAYER)).toBe(1);
    expect(await service.deliver("room_x", PLAYER)).toBe(0);
    expect(sent).toHaveLength(1);
  });

  it("noon/night 不主动打扰", async () => {
    for (const phase of ["noon", "night"] as const) {
      const { service, sent } = setup(phase);
      expect(await service.deliver("room_x", PLAYER)).toBe(0);
      expect(sent).toHaveLength(0);
    }
  });

  it("换天之后同一时段可以再发（按 天:时段 去重）", async () => {
    const { service, sent, state } = setup("morning");
    expect(await service.deliver("room_x", PLAYER)).toBe(1);
    state.clock.day = 2;
    expect(await service.deliver("room_x", PLAYER)).toBe(1);
    expect(sent).toHaveLength(2);
  });
});