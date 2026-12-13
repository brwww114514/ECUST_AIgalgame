import { describe, expect, it } from "vitest";
import type { Proposal } from "../../../packages/shared/src/contract/types.ts";
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import {
  projectEventsForPlayer, projectProposalsForPlayer, projectStateForPlayer, projectTurnEventForPlayer,
} from "./outbound-secrets.ts";

describe("projectProposalsForPlayer", () => {
  it("整条丢掉引擎内部属性写入，保留普通属性与公开记忆", () => {
    const proposals = [
      { op: "attr.set", args: { entityId: "npc_1", key: "sim_lease", value: '{"action":"move"}' }, reason: "租约", by: "tick" },
      { op: "attr.delta", args: { entityId: "npc_1", key: "stamina", delta: -1 }, reason: "消耗", by: "tick" },
      { op: "memory.write", args: { ownerId: "npc_1", content: "公开", tags: [], visibility: "public", importance: 3 }, reason: "记忆", by: "tick" },
    ] as unknown as Proposal[];
    const out = projectProposalsForPlayer(proposals);
    expect(out).toHaveLength(2);
    expect(out.map((p) => p.op)).toEqual(["attr.delta", "memory.write"]);
    expect(JSON.stringify(out)).not.toContain("sim_lease");
  });

  it("防御 entity.update 的 attrs patch：带内部属性整条丢掉，普通更新保留", () => {
    const proposals = [
      { op: "entity.update", args: { entityId: "npc_1", attrs: { sim_lease: "x" } }, reason: "租约", by: "tick" },
      { op: "entity.update", args: { entityId: "npc_1", status: "active" }, reason: "状态", by: "tick" },
    ] as unknown as Proposal[];
    const out = projectProposalsForPlayer(proposals);
    expect(out).toHaveLength(1);
    expect(out[0]?.args).toEqual({ entityId: "npc_1", status: "active" });
  });
});

describe("projectTurnEventForPlayer", () => {
  it("v1 turn.patch 的 state 与 ops 都剥掉 sim_lease", () => {
    const ev = {
      type: "turn.patch",
      state: {
        entities: { npc_1: { id: "npc_1", kind: "npc", attrs: { sim_lease: "LEAK" } } },
        plots: [],
      },
      ops: [
        { op: "attr.set", args: { entityId: "npc_1", key: "sim_lease", value: "LEAK" }, reason: "x", by: "tick" },
      ],
    };
    const out = projectTurnEventForPlayer(ev);
    expect(JSON.stringify(out)).not.toContain("sim_lease");
    expect(out.ops).toEqual([]);
  });
});

describe("projectEventsForPlayer", () => {
  it("/events 的 turn.patch envelope 同样剥掉 state/ops 里的 sim_lease", () => {
    const event = {
      roomId: "r1",
      seq: 3,
      ts: "2026-11-22T00:00:00.000Z",
      type: "turn.patch",
      payload: {
        state: {
          entities: { npc_1: { id: "npc_1", kind: "npc", attrs: { sim_lease: "LEAK" } } },
          plots: [],
        },
        ops: [
          { op: "attr.set", args: { entityId: "npc_1", key: "sim_lease", value: "LEAK" }, reason: "x", by: "tick" },
        ],
      },
    } as unknown as Envelope;
    const out = projectEventsForPlayer([event]);
    expect(out).toHaveLength(1);
    expect(JSON.stringify(out)).not.toContain("sim_lease");
    expect((out[0]?.payload as { ops?: unknown }).ops).toEqual([]);
  });
});

describe("story_verify_receipt 出站脱敏", () => {
  const receipt = "story_verify_receipt";

  it("attr.set/attr.changed/state/turn.patch 的 ops 都不带私有回执", () => {
    const proposal = {
      op: "attr.set", args: { entityId: "plr_1", key: receipt, value: "SECRET" }, reason: "回执", by: "story.verify",
    } as unknown as Proposal;
    expect(projectProposalsForPlayer([proposal])).toEqual([]);
    const created = {
      op: "entity.create", args: {
        id: "npc_x", kind: "npc", name: "测试", attrs: { [receipt]: "SECRET" },
      }, reason: "创建", by: "test",
    } as unknown as Proposal;
    expect(projectProposalsForPlayer([created])).toEqual([]);

    const event = {
      roomId: "r1", seq: 4, ts: 1, actorId: "plr_1", type: "attr.changed",
      payload: { entityId: "plr_1", key: receipt, from: null, to: "SECRET" },
      causedBy: "story.verify.v1:r1:1:1",
    } as unknown as Envelope;
    expect(projectEventsForPlayer([event])).toEqual([]);
    const createdEvent = {
      roomId: "r1", seq: 5, ts: 1, actorId: "plr_1", type: "entity.created",
      payload: {
        entity: { id: "npc_x", kind: "npc", name: "测试", attrs: { [receipt]: "SECRET" } },
      },
    } as unknown as Envelope;
    const projected = projectEventsForPlayer([createdEvent]);
    expect(projected).toHaveLength(1);
    expect(JSON.stringify(projected)).not.toContain("SECRET");

    const state = {
      entities: { plr_1: { id: "plr_1", kind: "plr", attrs: { [receipt]: "SECRET" } } },
      plots: [],
    };
    const clean = projectStateForPlayer(state as never) as unknown as {
      entities: { plr_1: { attrs: Record<string, unknown> } };
    };
    expect(clean.entities.plr_1!.attrs[receipt]).toBeUndefined();

    const patch = {
      type: "turn.patch",
      state: { entities: { plr_1: { id: "plr_1", kind: "plr", attrs: { [receipt]: "SECRET" } } }, plots: [] },
      ops: [proposal],
    };
    const out = projectTurnEventForPlayer(patch);
    expect(JSON.stringify(out)).not.toContain("SECRET");
    expect(out.ops).toEqual([]);
  });
});

describe("story_t3_points 出站脱敏", () => {
  const points = "story_t3_points";

  it("attr.changed from/to、state、turn.patch.state/ops 都不带私有单点", () => {
    const event = {
      roomId: "r1", seq: 6, ts: 1, actorId: "plr_1", type: "attr.changed",
      payload: { entityId: "plr_1", key: points, from: null, to: "A" },
      causedBy: "story.verify.v1:r1:5:1",
    } as unknown as Envelope;
    expect(projectEventsForPlayer([event])).toEqual([]);

    const state = {
      entities: { plr_1: { id: "plr_1", kind: "plr", attrs: { [points]: "A" } } },
      plots: [],
    };
    const clean = projectStateForPlayer(state as never) as unknown as {
      entities: { plr_1: { attrs: Record<string, unknown> } };
    };
    expect(clean.entities.plr_1!.attrs[points]).toBeUndefined();

    const proposal = {
      op: "attr.set", args: { entityId: "plr_1", key: points, value: "A" }, reason: "点", by: "story.verify",
    } as unknown as Proposal;
    const patch = {
      type: "turn.patch",
      state,
      ops: [proposal],
    };
    const out = projectTurnEventForPlayer(patch);
    expect(JSON.stringify(out)).not.toContain(points);
    expect(out.ops).toEqual([]);
  });
});
