/**
 * G3.2a 故障/信任边界：真实 FileStore 写失败、提交后响应丢失、保留属性写入边界。
 * 与 closed-stacks-g3.2a.test.ts 共用 fixture，不复制整段启动逻辑。
 */
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import {
  NATURAL, boot, close, eventCount, expectationOf, receiptEvents, setJudge, setupT1, stepOf, verify,
} from "./closed-stacks-g3.2a.fixture.ts";
import { verifyCauseId, verifyReceiptProposal } from "./story-verify-receipt.ts";

afterAll(() => { vi.restoreAllMocks(); });

const PAYLOAD = {
  step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "fault-1",
};

describe("G3.2a 真实存储故障", () => {
  it("FileStore.append 写前抛错：无事件/回执/记忆/推进，恢复后同 ID 可重试", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-append-fail-"));
    const f = await boot(dataDir);
    const roomsDir = join(dataDir, "rooms");
    try {
      await setupT1(f);
      const beforeEvents = await eventCount(f);
      const beforeMemory = f.deps.memory.all(f.roomId).length;
      await chmod(roomsDir, 0o555);
      const failed = await verify(f, PAYLOAD);
      await chmod(roomsDir, 0o755);

      expect(failed.statusCode, failed.body).toBe(503);
      expect(failed.json().code).toBe("E_STORE_FAULT");
      expect(await eventCount(f)).toBe(beforeEvents);
      expect(await receiptEvents(f)).toHaveLength(0);
      expect(await stepOf(f)).toBe("t1");
      expect(f.deps.memory.all(f.roomId)).toHaveLength(beforeMemory);

      const retry = await verify(f, PAYLOAD);
      expect(retry.statusCode, retry.body).toBe(200);
      expect(retry.json().accepted).toBe(true);
      expect(await receiptEvents(f)).toHaveLength(1);
      expect(await stepOf(f)).toBe("t2");
      expect(f.deps.memory.all(f.roomId).length).toBeGreaterThan(beforeMemory);
    } finally {
      await chmod(roomsDir, 0o755).catch(() => undefined);
      await close(f);
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("提交已落盘后快照读失败：重启同 ID 重放，零二次 Jev/奖励", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-response-loss-"));
    const f = await boot(dataDir);
    const roomId = f.roomId;
    const actorId = f.actorId;
    try {
      await setupT1(f);
      setJudge(f, "accept");
      const appendable = f.deps.store as typeof f.deps.store & {
        append: (roomId: string, envs: Envelope[]) => Promise<void>;
      };
      const originalAppend = appendable.append.bind(appendable);
      const originalSnapshot = f.deps.store.snapshot.bind(f.deps.store);
      let committed = false;
      const appendSpy = vi.spyOn(appendable, "append").mockImplementation(async (id, envs) => {
        await originalAppend(id, envs);
        committed = true;
      });
      const snapshotSpy = vi.spyOn(f.deps.store, "snapshot").mockImplementation(async (id) => {
        if (committed) throw new Error("injected after commit");
        return originalSnapshot(id);
      });
      const lost = await verify(f, PAYLOAD);
      appendSpy.mockRestore();
      snapshotSpy.mockRestore();
      expect(lost.statusCode, lost.body).toBe(500);
      const committedEvents = await eventCount(f);
      const committedMemory = f.deps.memory.all(roomId).length;
      expect(await receiptEvents(f)).toHaveLength(1);
      expect(committedMemory).toBeGreaterThan(0);
      await close(f);

      const g = await boot(dataDir, { roomId, actorId });
      try {
        g.deps.storyJudge = undefined;
        const replay = await verify(g, PAYLOAD);
        expect(replay.statusCode, replay.body).toBe(200);
        expect(replay.json().accepted).toBe(true);
        expect(replay.json().replay).toBe(true);
        expect(g.calls).toBe(0);
        expect(await eventCount(g)).toBe(committedEvents);
        expect(g.deps.memory.all(roomId).length).toBe(committedMemory);
      } finally {
        await close(g);
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 90_000);
});

describe("G3.2a 保留属性写入边界", () => {
  it("普通 turn 的 attr.set / entity.create 不能写回执", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-trust-"));
    const f = await boot(dataDir);
    try {
      await setupT1(f);
      const seq = await (f.deps.store as typeof f.deps.store & { load: (id: string) => Promise<number> }).load(f.roomId);
      const cause = {
        v: 1, id: "turn_trust", roomId: f.roomId, seq: seq + 1, ts: Date.now(),
        actorId: f.actorId, type: "turn.input", payload: {},
      } as const;
      const viaSet = await f.deps.arbiter!.apply(f.roomId, [{
        op: "attr.set", args: { entityId: f.actorId, key: "story_verify_receipt", value: "forged" },
        by: "turn", reason: "越权回执",
      }], cause);
      expect(viaSet.ok, JSON.stringify(viaSet)).toBe(false);
      expect(viaSet.rejected[0]?.code).toBe("E_FORBIDDEN");

      const viaCreate = await f.deps.arbiter!.apply(f.roomId, [{
        op: "entity.create",
        args: { id: "npc_hacker", kind: "npc", name: "越权", attrs: { story_verify_receipt: "forged" } },
        by: "turn", reason: "越权建实体",
      }], { ...cause, seq: seq + 1, id: "turn_trust_create" });
      expect(viaCreate.ok, JSON.stringify(viaCreate)).toBe(false);
      expect(viaCreate.rejected[0]?.code).toBe("E_FORBIDDEN");
      expect((await f.deps.store.snapshot(f.roomId)).entities.npc_hacker).toBeUndefined();
      expect(await receiptEvents(f)).toHaveLength(0);
    } finally {
      await close(f);
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("writableBy 同样限制 numeric attr.delta 与 entity.create，未声明键仍拒绝", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-numeric-"));
    const f = await boot(dataDir);
    const money = f.deps.registry.attr("money");
    expect(money).toBeDefined();
    try {
      money!.writableBy = "story.verify";
      const seq = await (f.deps.store as typeof f.deps.store & { load: (id: string) => Promise<number> }).load(f.roomId);
      const turnCause = {
        v: 1, id: "turn_numeric", roomId: f.roomId, seq: seq + 1, ts: Date.now(),
        actorId: f.actorId, type: "turn.input", payload: {},
      } as const;
      const delta = await f.deps.arbiter!.apply(f.roomId, [{
        op: "attr.delta", args: { entityId: f.actorId, key: "money", delta: -1 },
        by: "turn", reason: "越权数值",
      }], turnCause);
      expect(delta.ok, JSON.stringify(delta)).toBe(false);
      expect(delta.rejected[0]?.code).toBe("E_FORBIDDEN");

      const created = await f.deps.arbiter!.apply(f.roomId, [{
        op: "entity.create",
        args: { id: "npc_money_guard", kind: "npc", name: "越权数值实体", attrs: { money: 10 } },
        by: "turn", reason: "越权建实体",
      }], { ...turnCause, id: "turn_numeric_create" });
      expect(created.ok, JSON.stringify(created)).toBe(false);
      expect(created.rejected[0]?.code).toBe("E_FORBIDDEN");

      const allowed = await f.deps.arbiter!.apply(f.roomId, [{
        op: "attr.delta", args: { entityId: f.actorId, key: "money", delta: -1 },
        by: "story.verify", reason: "允许来源",
      }], {
        ...turnCause, id: "story_money_delta", type: "story.verify",
        payload: { target: "npc_closed_lin" },
      });
      expect(allowed.ok, JSON.stringify(allowed)).toBe(true);
    } finally {
      delete money!.writableBy;
      await close(f);
      await rm(dataDir, { recursive: true, force: true });
    }

    const dataDir2 = await mkdtemp(join(tmpdir(), "galgame-g32a-undeclared-"));
    const g = await boot(dataDir2);
    try {
      const seq = await (g.deps.store as typeof g.deps.store & { load: (id: string) => Promise<number> }).load(g.roomId);
      const cause = {
        v: 1, id: "turn_undeclared", roomId: g.roomId, seq: seq + 1, ts: Date.now(),
        actorId: g.actorId, type: "turn.input", payload: {},
      } as const;
      for (const op of ["attr.set", "attr.delta"] as const) {
        const args = op === "attr.set"
          ? { entityId: g.actorId, key: "story_undeclared_receipt", value: "x" }
          : { entityId: g.actorId, key: "story_undeclared_receipt", delta: 1 };
        const result = await g.deps.arbiter!.apply(g.roomId, [{ op, args, by: "turn", reason: "未声明键" }], cause);
        expect(result.ok, JSON.stringify(result)).toBe(false);
        expect(result.rejected[0]?.code).toBe("E_ATTR_UNKNOWN");
      }
      const create = await g.deps.arbiter!.apply(g.roomId, [{
        op: "entity.create",
        args: {
          id: "npc_undeclared", kind: "npc", name: "未声明",
          attrs: { story_undeclared_receipt: "x" },
        },
        by: "turn", reason: "未声明键",
      }], cause);
      expect(create.ok, JSON.stringify(create)).toBe(false);
      expect(create.rejected[0]?.code).toBe("E_ATTR_UNKNOWN");
    } finally {
      await close(g);
      await rm(dataDir2, { recursive: true, force: true });
    }
  }, 90_000);

  it("story.verify 只能写本人或在场目标 NPC 的私有核对记忆", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-memory-trust-"));
    const f = await boot(dataDir);
    try {
      await setupT1(f);
      const state = await f.deps.store.snapshot(f.roomId);
      expect(state.room.scene.presentIds).toContain("npc_closed_lin");
      expect(state.room.scene.presentIds).not.toContain("npc_closed_ma");
      const seq = await (f.deps.store as typeof f.deps.store & { load: (id: string) => Promise<number> }).load(f.roomId);
      const create = await f.deps.arbiter!.apply(f.roomId, [{
        op: "entity.create",
        args: { id: "plr_other", kind: "plr", name: "另一名玩家" },
        by: "tick", reason: "测试多成员",
      }], {
        v: 1, id: "tick_second_player", roomId: f.roomId, seq: seq + 1, ts: Date.now(),
        actorId: f.actorId, type: "tick", payload: {},
      });
      expect(create.ok, JSON.stringify(create)).toBe(true);

      const memory = (ownerId: string, extra: Record<string, unknown> = {}) => [{
        op: "memory.write" as const,
        args: {
          ownerId, content: "核对记忆", tags: ["story", "closed_stacks", "核对"],
          visibility: "private", ...extra,
        },
        by: "story.verify", reason: "核对记忆",
      }];
      const apply = async (ownerId: string, target: string, extra: Record<string, unknown> = {}) => {
        const s = await (f.deps.store as typeof f.deps.store & { load: (id: string) => Promise<number> }).load(f.roomId);
        return f.deps.arbiter!.apply(f.roomId, memory(ownerId, extra), {
          v: 1, id: `story_mem_${ownerId}_${s}`, roomId: f.roomId, seq: s + 1, ts: Date.now(),
          actorId: f.actorId, type: "story.verify", payload: { target },
        });
      };

      const offScene = await apply("npc_closed_ma", "npc_closed_ma");
      expect(offScene.ok, JSON.stringify(offScene)).toBe(false);
      expect(offScene.rejected[0]?.code).toBe("E_FORBIDDEN");

      const otherPlayer = await apply("plr_other", "plr_other");
      expect(otherPlayer.ok, JSON.stringify(otherPlayer)).toBe(false);
      expect(otherPlayer.rejected[0]?.code).toBe("E_FORBIDDEN");

      const publicTarget = await apply("npc_closed_lin", "npc_closed_lin", { visibility: "public" });
      expect(publicTarget.ok, JSON.stringify(publicTarget)).toBe(false);
      expect(publicTarget.rejected[0]?.code).toBe("E_FORBIDDEN");

      const target = await apply("npc_closed_lin", "npc_closed_lin");
      expect(target.ok, JSON.stringify(target)).toBe(true);
    } finally {
      await close(f);
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 90_000);
});

describe("G3.2a 真实异常批次", () => {
  it("坏 cause 或错房间 cause 的已落盘回执经 HTTP 仍 409，零判定零增量", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-bad-batch-"));
    const f = await boot(dataDir);
    try {
      await setupT1(f);
      for (const [index, causeId] of [
        "story.verify.v1:NOT-A-BATCH",
        "story.verify.v1:room_B:917:1234",
      ].entries()) {
        const payload = {
          step: "t1", target: "npc_closed_lin", text: NATURAL.t1,
          clientTurnId: `bad-batch-${index}`,
        };
        const expectation = expectationOf(f, payload);
        const forged = verifyReceiptProposal(expectation, { accepted: false, feedback: "rejected" });
        const seq = await (f.deps.store as typeof f.deps.store & { load: (id: string) => Promise<number> }).load(f.roomId);
        const applied = await f.deps.arbiter!.apply(f.roomId, [forged.proposal], {
          v: 1, id: causeId, roomId: f.roomId, seq: seq + 1, ts: Date.now(),
          actorId: f.actorId, type: "story.verify", payload: { target: "npc_closed_lin" },
        });
        expect(applied.ok, JSON.stringify(applied)).toBe(true);
        const before = await eventCount(f);
        const res = await verify(f, payload);
        expect(res.statusCode, res.body).toBe(409);
        expect(f.calls).toBe(0);
        expect(await eventCount(f)).toBe(before);
      }
    } finally {
      await close(f);
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("真实 accepted 批次夹带无关属性写入时 409，不误当成功", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g32a-extra-batch-"));
    const f = await boot(dataDir);
    try {
      await setupT1(f);
      const payload = {
        step: "t1", target: "npc_closed_lin", text: NATURAL.t1, clientTurnId: "extra-batch",
      };
      const expectation = expectationOf(f, payload);
      const receipt = verifyReceiptProposal(expectation, { accepted: true });
      const seq = await (f.deps.store as typeof f.deps.store & { load: (id: string) => Promise<number> }).load(f.roomId);
      const applied = await f.deps.arbiter!.apply(f.roomId, [
        { op: "attr.set", args: { entityId: f.actorId, key: "story_step", value: "t2" }, by: "story.verify", reason: "推进" },
        {
          op: "memory.write",
          args: {
            ownerId: f.actorId, content: "核对记忆", tags: ["story", "closed_stacks", "核对"],
            visibility: "private",
          },
          by: "story.verify", reason: "本人记忆",
        },
        {
          op: "memory.write",
          args: {
            ownerId: "npc_closed_lin", content: "对方记忆", tags: ["story", "closed_stacks", "核对"],
            visibility: "private", about: [f.actorId],
          },
          by: "story.verify", reason: "目标记忆",
        },
        { op: "attr.set", args: { entityId: f.actorId, key: "story_route", value: "x" }, by: "story.verify", reason: "无关写入" },
        receipt.proposal,
      ], {
        v: 1, id: verifyCauseId(f.roomId, seq), roomId: f.roomId, seq: seq + 1, ts: Date.now(),
        actorId: f.actorId, type: "story.verify", payload: { target: "npc_closed_lin" },
      });
      expect(applied.ok, JSON.stringify(applied)).toBe(true);
      const before = await eventCount(f);
      const res = await verify(f, payload);
      expect(res.statusCode, res.body).toBe(409);
      expect(f.calls).toBe(0);
      expect(await eventCount(f)).toBe(before);
    } finally {
      await close(f);
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});
