/**
 * social 模块测试（星露谷式送礼/聊天）：
 * - 断言 Proposal 与 attrs 结构，不断言自由文案（铁律 7）；
 * - 覆盖：口味分档/每日限制/不在场/未持有/工具入口/重复聊天。
 */
import { describe, expect, it } from "vitest";
import { makeCtx, makeRoom } from "../../../packages/testkit/src/index.ts";
import type { Entity, Link, WorldState } from "../../../packages/shared/src/contract/types.ts";
import social from "./module.ts";

const SELF = "plr_self";

function addItem(state: WorldState, opts: { id: string; name: string; goodId: string }): Entity {
  const entity: Entity = {
    id: opts.id,
    kind: "item",
    name: opts.name,
    attrs: {},
    tags: [`good:${opts.goodId}`, "shop:shop_canteen"],
    origin: "system",
    canon: false,
    status: "active",
    createdAt: 1,
    updatedAt: 1,
  };
  state.entities[opts.id] = entity;
  state.links.push({ kind: "holds", from: SELF, to: opts.id } as Link);
  return entity;
}

function makeState() {
  const state = makeRoom();
  // 用 canon 真名（testkit 别名是「林静/周明远」，直接拿别名测会掩盖真实链路的名称问题）
  state.entities["npc_lin"]!.name = "林静";
  state.entities["npc_zhou"]!.name = "周明远";
  return state;
}

function attrDelta(out: { proposals: { op: string; args: Record<string, unknown> }[] }, npcId: string, key: string) {
  return out.proposals.find(
    (p) => p.op === "attr.delta" && p.args.entityId === npcId && p.args.key === key,
  ) as { args: { delta: number } } | undefined;
}

describe("送礼", () => {
  it("默认口味（咖啡 liked）→ 好感 +8，消耗物品并记录今日", () => {
    const state = makeState();
    addItem(state, { id: "item_coffee_1", name: "速溶咖啡", goodId: "coffee" });
    const out = social.intent!(makeCtx({ state, input: "把速溶咖啡送给林静" }));
    expect(out.ok).toBe(true);
    expect((out.proposals ?? []).some((p) => p.op === "entity.tombstone" && p.args.entityId === "item_coffee_1")).toBe(true);
    expect(attrDelta(out, "npc_lin", "affinity")?.args.delta).toBe(8);
    expect(
      (out.proposals ?? []).some(
        (p) => p.op === "attr.set" && p.args.entityId === "npc_lin" && p.args.key === "gifted_day" && p.args.value === "d1",
      ),
    ).toBe(true);
  });

  it("送礼后记住该 NPC 的礼物偏好（图鉴）", () => {
    const state = makeState();
    addItem(state, { id: "item_coffee_known", name: "速溶咖啡", goodId: "coffee" });
    const out = social.intent!(makeCtx({ state, input: "把速溶咖啡送给林静" }));
    const known = out.proposals.find((p) => p.op === "attr.set" && p.args.key === "gift_known");
    expect(known?.args).toMatchObject({ entityId: "npc_lin", value: "coffee:liked" });
  });

  it("问句不执行送礼（#166 P1）", () => {
    const state = makeState();
    addItem(state, { id: "item_print_q", name: "打印件", goodId: "print" });
    const out = social.intent!(makeCtx({ state, input: "问林静：打印件能当礼物吗？" }));
    expect(out.ok).toBe(false);
    expect(out.proposals).toHaveLength(0);
  });

  it("否定句不执行送礼（#166 P1）", () => {
    const state = makeState();
    addItem(state, { id: "item_print_n", name: "打印件", goodId: "print" });
    const out = social.intent!(makeCtx({ state, input: "别把打印件送给林静" }));
    expect(out.ok).toBe(false);
    expect(out.proposals).toHaveLength(0);
  });

  it("「送X给Y」仍然执行（正常指令）", () => {
    const state = makeState();
    addItem(state, { id: "item_bread_ok", name: "面包", goodId: "bread" });
    const out = social.intent!(makeCtx({ state, input: "送面包给林静" }));
    expect(out.ok).toBe(true);
    expect(out.proposals.some((p) => p.op === "entity.tombstone")).toBe(true);
  });

  it("「我没把X送给Y」这类否定句不消耗礼物（第二轮复审）", () => {
    const state = makeState();
    addItem(state, { id: "item_print_neg", name: "打印件", goodId: "print" });
    const out = social.intent!(makeCtx({ state, input: "我没把打印件送给林静。" }));
    expect(out.ok).toBe(false);
    expect(out.proposals).toHaveLength(0);
  });

  it("NPC 特例覆盖目录默认（林静 loves 小盆栽）→ +15", () => {
    const state = makeState();
    addItem(state, { id: "item_flower_1", name: "小盆栽", goodId: "flower" });
    const out = social.intent!(makeCtx({ state, input: "送小盆栽给林静" }));
    expect(attrDelta(out, "npc_lin", "affinity")?.args.delta).toBe(15);
  });

  it("hated 口味 → 负向变化", () => {
    const state = makeState();
    addItem(state, { id: "item_water_1", name: "矿泉水", goodId: "water" });
    const out = social.intent!(makeCtx({ state, input: "送矿泉水给周明远" }));
    expect(attrDelta(out, "npc_zhou", "affinity")?.args.delta).toBe(-10);
  });

  it("同一个 NPC 每天只能收一次礼 → 第二次不产提案", () => {
    const state = makeState();
    addItem(state, { id: "item_coffee_2", name: "速溶咖啡", goodId: "coffee" });
    state.entities["npc_lin"]!.attrs["gifted_day"] = "d1";
    const out = social.intent!(makeCtx({ state, input: "送速溶咖啡给林静" }));
    expect(out.ok).toBe(true);
    expect(out.proposals).toHaveLength(0);
  });

  it("NPC 不在场 → 拒绝", () => {
    const state = makeState();
    addItem(state, { id: "item_water_2", name: "矿泉水", goodId: "water" });
    state.room.scene.presentIds = [SELF, "npc_lin"];
    const out = social.intent!(makeCtx({ state, input: "送矿泉水给周明远" }));
    expect(out.ok).toBe(false);
  });

  it("物品不在手 → 拒绝", () => {
    const state = makeState();
    const out = social.intent!(makeCtx({ state, input: "把速溶咖啡送给林静" }));
    expect(out.ok).toBe(false);
  });

  it("工具入口：按 npcId + itemId 送礼", () => {
    const state = makeState();
    addItem(state, { id: "item_gift_1", name: "巧克力礼盒", goodId: "chocolate" });
    const out = social.tool!("social.gift", { npcId: "npc_zhou", itemId: "item_gift_1" }, makeCtx({ state, input: "" }));
    expect(out.ok).toBe(true);
    expect(attrDelta(out, "npc_zhou", "affinity")?.args.delta).toBe(15); // 周明远 loved chocolate
  });
});

describe("聊天", () => {
  it("当天第一次聊天 → +2 并记录", () => {
    const state = makeState();
    const out = social.intent!(makeCtx({ state, input: "和林静聊聊天" }));
    expect(out.ok).toBe(true);
    expect(attrDelta(out, "npc_lin", "affinity")?.args.delta).toBe(2);
    expect(
      (out.proposals ?? []).some((p) => p.op === "attr.set" && p.args.key === "talked_day" && p.args.value === "d1"),
    ).toBe(true);
  });

  it("当天已聊过 → 不再加好感", () => {
    const state = makeState();
    state.entities["npc_lin"]!.attrs["talked_day"] = "d1";
    const out = social.intent!(makeCtx({ state, input: "和林静聊聊天" }));
    expect(out.ok).toBe(true);
    expect(out.proposals).toHaveLength(0);
  });
});
