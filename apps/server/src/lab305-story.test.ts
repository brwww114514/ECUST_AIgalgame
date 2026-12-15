/**
 * 《组会前夜，我的数据失踪了》剧情回归：
 * - 8 步数据完整性（7 名重要 NPC、15 条证据、4 结局）
 * - 通用核对链路：preflight / Jev 判定 / 提案推进（s1→s8）
 * - 查看道具、结局确认、错误前置
 */
import { describe, expect, it } from "vitest";
import type { Entity, WorldState } from "../../../packages/shared/src/contract/types.ts";
import {
  closedCase, closedEndings, closedKnowledge, closedProfiles, closedStacks, closedTasks,
} from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import {
  endingClosedStacks, heldEvidence, inspectClosedStacks, startClosedStacks,
} from "../../../content/story/closed-stacks/closed-stacks.ts";
import {
  localRuleJudge, verifyClosedStacks, verifyClosedStacksPreflight, type StoryJudge,
} from "../../../content/story/closed-stacks/closed-stacks-verify.ts";

const PLAYER = "plr_self";
const ACCEPT_JUDGE: StoryJudge = {
  async decide() {
    return {
      answers: {
        verdict: { choice: "accept", probabilities: { accept: 0.92 } },
        complete: { noul: 0.95 },
      },
    } as never;
  },
};

function entity(id: string, kind: "plr" | "npc", name: string, attrs: Record<string, unknown> = {}): Entity {
  return {
    id, kind, name, attrs, tags: [], origin: "seed", canon: true, status: "active", createdAt: 1, updatedAt: 1,
  } as unknown as Entity;
}

function sceneFor(step: string, evidence: string[] = [], opts: { loc?: string; present?: string[] } = {}): { state: WorldState; player: Entity } {
  const task = closedTasks.find((t) => t.id === step)!;
  const player = entity(PLAYER, "plr", "宋知夏", {
    story_arc: closedStacks.scenarioId,
    story_step: step,
    story_evidence: evidence.join(","),
  });
  const entities: Record<string, Entity> = { [PLAYER]: player };
  const present = [PLAYER];
  for (const npc of closedStacks.setting.npcs) {
    entities[npc.id] = entity(npc.id, "npc", npc.name);
    if (opts.present?.includes(npc.id)) present.push(npc.id);
  }
  if (task.doneOnTalk && !opts.present) present.push(task.doneOnTalk);
  const state = {
    room: {
      id: "room_lab305",
      members: [{ actorId: PLAYER, role: "player", userId: "u1" }],
      scene: { locId: opts.loc ?? task.doneAtLoc, presentIds: present },
      clock: { day: "1", phase: "night" },
    },
    entities,
  } as unknown as WorldState;
  return { state, player };
}

function evidenceOf(taskId: string): string[] {
  return closedTasks.find((t) => t.id === taskId)!.yield;
}

describe("《组会前夜》内容数据", () => {
  it("8 步、7 名新 NPC、15 条证据、4 结局", () => {
    expect(closedStacks.title).toBe("组会前夜，我的数据失踪了");
    expect(closedTasks.map((t) => t.id)).toEqual(["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"]);
    expect(closedStacks.setting.npcs.map((n) => n.name)).toEqual(["裴砚", "程亦舟", "陈一乐", "陆可欣", "温如故", "秦师傅", "孙静怡"]);
    expect(closedProfiles).toHaveLength(7);
    expect(closedKnowledge).toHaveLength(7);
    expect(closedCase.evidence).toHaveLength(15);
    expect(closedEndings.map((e) => e.id)).toEqual(["police", "principal", "broker", "keep"]);
    // 新故事不包含旧《闭架》的刑案人物
    const serialized = JSON.stringify([closedStacks, closedTasks, closedCase, closedProfiles, closedKnowledge]);
    for (const old of ["周文英", "顾青", "陈默", "陆廷", "老赵", "老许", "老孙", "林晓", "尸体", "命案"]) {
      expect(serialized).not.toContain(old);
    }
  });

  it("开局写入剧情标记与第一步", () => {
    const out = startClosedStacks(PLAYER);
    expect(out).toHaveLength(2);
    expect(JSON.stringify(out)).toContain("story_step");
    expect(JSON.stringify(out)).toContain("s1");
  });
});

describe("《组会前夜》核对链路", () => {
  it("8 步连续核对：s1→s8 每步 preflight 通过、判定接受、提案推进", async () => {
    let evidence: string[] = [];
    for (const task of closedTasks.slice(0, 7)) {
      const { state, player } = sceneFor(task.id, evidence);
      const pre = verifyClosedStacksPreflight(state, player, {
        step: task.id, target: task.doneOnTalk, text: "我按证据核对：这是一段完整的核对陈述。",
      });
      expect(pre.ok, `${task.id} preflight`).toBe(true);
      if (!pre.ok) return;
      const out = await verifyClosedStacks(state, player, {
        step: task.id, target: task.doneOnTalk, text: "我按证据核对：这是一段完整的核对陈述。",
      }, { judge: ACCEPT_JUDGE }, pre.preflight);
      expect(out.ok, `${task.id} verify`).toBe(true);
      if (!out.ok || !out.accepted) return;
      const next = closedTasks[closedTasks.indexOf(task) + 1]!;
      expect((out.proposals ?? []).some((p) => p.op === "attr.set" && (p.args as { key?: string; value?: string }).key === "story_step" && (p.args as { value?: string }).value === next.id)).toBe(true);
      // 模拟推进：拿到本步产出与下一步
      evidence = [...evidence, ...task.yield];
      expect(out.facts?.length ?? 0).toBeGreaterThan(0);
    }
    expect(evidence).toEqual(closedCase.evidence.filter((e) => e.from.kind === "testimony" && e.from.stepId !== "s8").map((e) => e.id));
  });

  it("找错人 / 不在现场都在判定前拒绝", async () => {
    // 注意：heldEvidence 会按已完成步骤回填前序产出（旧档迁移语义），所以按正常推进不会缺前置证据。
    const wrong = sceneFor("s4", evidenceOf("s1").concat(evidenceOf("s2"), evidenceOf("s3")));
    const r2 = verifyClosedStacksPreflight(wrong.state, wrong.player, { step: "s4", target: "npc_closed_pei", text: "核对" });
    expect(r2.ok).toBe(false);

    const away = sceneFor("s3", evidenceOf("s1").concat(evidenceOf("s2")), { loc: "loc_canteen" });
    const r3 = verifyClosedStacksPreflight(away.state, away.player, { step: "s3", target: "npc_closed_pei", text: "核对" });
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.message).toContain("先去");
  });

  it("本地规则判定（无 Jev key 兜底）：覆盖本步关键词通过，缺关键词/太短拒绝", async () => {
    const { state, player } = sceneFor("s1", []);
    const judge = localRuleJudge();
    const good = await verifyClosedStacks(state, player, {
      step: "s1", target: "npc_closed_chen",
      text: "电脑里只剩空模板，U 盘也不见了；21:30 是陈一乐借了我的卡刷开 305 进的实验室。",
    }, { judge });
    expect(good.ok && good.accepted).toBe(true);
    const bad = await verifyClosedStacks(state, player, {
      step: "s1", target: "npc_closed_chen", text: "我不知道。",
    }, { judge });
    expect(bad.ok && !bad.accepted).toBe(true);
  });

  it("判定拒绝/不完整时不推进", async () => {
    const { state, player } = sceneFor("s1", []);
    const rejectJudge: StoryJudge = {
      async decide() {
        return { answers: { verdict: { choice: "reject", probabilities: { accept: 0.1 } }, complete: { noul: 0.9 } } } as never;
      },
    };
    const out = await verifyClosedStacks(state, player, { step: "s1", target: "npc_closed_chen", text: "我不知道。" }, { judge: rejectJudge });
    expect(out.ok && !out.accepted).toBe(true);
    if (out.ok) expect(out.proposals).toHaveLength(0);
  });

  it("查看道具：只在当前场景/当前步骤可看，只给事实不推进", () => {
    const { state, player } = sceneFor("s1", []);
    const out = inspectClosedStacks(state, player, { step: "s1", propId: "p_lab_pc" });
    expect(out.ok).toBe(true);
    expect((out.facts ?? []).join("")).toContain("只剩表头");
    expect(out.proposals).toHaveLength(0);
    const wrongLoc = inspectClosedStacks({ ...state, room: { ...state.room, scene: { ...state.room.scene, locId: "loc_canteen" } } } as WorldState, player, { step: "s1", propId: "p_lab_pc" });
    expect(wrongLoc.ok).toBe(false);
  });

  it("结局：必须在答辩现场并持齐最终证据；选定后写入路线", () => {
    const finalEvidence = closedTasks.at(-1)!.requires;
    const { state, player } = sceneFor("s8", finalEvidence);
    const out = endingClosedStacks(state, player, { choice: "keep", confirm: true, clientTurnId: "turn_end" });
    expect(out.ok).toBe(true);
    expect((out.proposals ?? []).some((p) => p.op === "attr.set" && (p.args as { key?: string; value?: string }).key === "story_route" && (p.args as { value?: string }).value === "4")).toBe(true);
    expect(out.facts?.[0] ?? "").toContain("离心管");
    const stillS7 = sceneFor("s7", evidenceOf("s1").concat(evidenceOf("s2"), evidenceOf("s3"), evidenceOf("s4"), evidenceOf("s5"), evidenceOf("s6")));
    expect(endingClosedStacks(stillS7.state, stillS7.player, { choice: "keep", confirm: true, clientTurnId: "x" }).ok).toBe(false);
  });

  it("heldEvidence 按已推进步骤回填产出（旧档迁移）", () => {
    const { player } = sceneFor("s3", []);
    expect([...heldEvidence({ ...player, attrs: { ...player.attrs, story_step: "s3" } } as Entity)]).toEqual(expect.arrayContaining(["ev_empty_file", "ev_card_log", "ev_cctv", "ev_host"]));
  });
});
