import { describe, expect, it } from "vitest";
import { makeRoom } from "../../../packages/testkit/src/index.ts";
import type { Entity } from "../../../packages/shared/src/contract/types.ts";
import { filterInventory, heartsOf, inventoryOf, nearbyNpcs, slotsOf } from "./inventory.ts";

const SELF = "plr_self";

function addItem(state: ReturnType<typeof makeRoom>, opts: { id: string; name: string; goodId: string }) {
  const entity: Entity = {
    id: opts.id,
    kind: "item",
    name: opts.name,
    attrs: {},
    tags: [`good:${opts.goodId}`],
    origin: "system",
    canon: false,
    status: "active",
    createdAt: 1,
    updatedAt: 1,
  };
  state.entities[opts.id] = entity;
  state.links.push({ id: `link_${opts.id}`, kind: "holds", from: SELF, to: opts.id, createdAt: 1 });
}

describe("inventoryOf", () => {
  it("把 holds 的 item 按 catalog 堆叠计数", () => {
    const state = makeRoom();
    addItem(state, { id: "item_coffee_1", name: "速溶咖啡", goodId: "coffee" });
    addItem(state, { id: "item_coffee_2", name: "速溶咖啡", goodId: "coffee" });
    addItem(state, { id: "item_flower_1", name: "小盆栽", goodId: "flower" });
    const inv = inventoryOf(state, SELF);
    expect(inv).toHaveLength(2);
    const coffee = inv.find((i) => i.id === "coffee")!;
    expect(coffee.count).toBe(2);
    expect(coffee.name).toBe("速溶咖啡");
    expect(coffee.entityIds).toHaveLength(2);
  });

  it("只取自己的 holds，忽略别人的物品", () => {
    const state = makeRoom();
    addItem(state, { id: "item_water_1", name: "矿泉水", goodId: "water" });
    const other = inventoryOf(state, "npc_lin");
    expect(other).toHaveLength(0);
  });

  it("已送出（tombstoned）的物品不出现在背包（#166 P1）", () => {
    const state = makeRoom();
    addItem(state, { id: "item_print_t", name: "打印件", goodId: "print" });
    state.entities["item_print_t"]!.status = "tombstoned";
    expect(inventoryOf(state, SELF)).toHaveLength(0);
  });

  it("分类过滤 + 固定 20 格", () => {
    const state = makeRoom();
    addItem(state, { id: "item_bread_1", name: "面包", goodId: "bread" });
    const inv = inventoryOf(state, SELF);
    expect(filterInventory(inv, "food")).toHaveLength(1);
    expect(filterInventory(inv, "all")).toHaveLength(1);
    const slots = slotsOf(inv);
    expect(slots).toHaveLength(20);
    expect(slots[0]?.id).toBe("bread");
    expect(slots.filter(Boolean)).toHaveLength(1);
  });
});

describe("friendly helpers", () => {
  it("好感度 → 10 心（向下取整、截断）", () => {
    expect(heartsOf(0)).toBe(0);
    expect(heartsOf(9)).toBe(0);
    expect(heartsOf(10)).toBe(1);
    expect(heartsOf(99)).toBe(9);
    expect(heartsOf(100)).toBe(10);
    expect(heartsOf(130)).toBe(10);
  });

  it("在场 NPC 带好感与今日状态", () => {
    const state = makeRoom();
    const day = `d${state.clock.day}`;
    state.entities["npc_lin"]!.attrs["affinity"] = 25;
    state.entities["npc_lin"]!.attrs["talked_day"] = day;
    const npcs = nearbyNpcs(state, SELF);
    const lin = npcs.find((n) => n.id === "npc_lin")!;
    expect(lin.affinity).toBe(25);
    expect(lin.hearts).toBe(2);
    expect(lin.talkedToday).toBe(true);
    expect(lin.giftedToday).toBe(false);
    expect(npcs.some((n) => n.id === SELF)).toBe(false);
  });
});
