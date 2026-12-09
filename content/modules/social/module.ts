/**
 * social —— 星露谷式的 NPC 日常互动：送礼物 + 每日首次聊天。
 *
 * 约束（AGENTS / docs/01）：
 * - 只读 ctx、只产 Proposal；物品消耗、好感变化、每日标记全部交给 Arbiter 裁决；
 * - 不调 LLM：礼物反应/招呼是内容数据里的确定性文案，玩家叙事仍由 Turn 负责；
 * - 不新增 op：物品仍是 item 实体 + holds 关系；送礼 = tombstone（消耗）+ attr.delta（好感）+ attr.set（每日标记）。
 */
import type { Entity, ErrorCode, Id, Module, ModuleContext, ModuleOutcome, Proposal } from "../../../packages/shared/src/contract/types.ts";
import catalogJson from "../../items/catalog.json" with { type: "json" };
import prefsJson from "./data/gift-preferences.json" with { type: "json" };

type Taste = "loved" | "liked" | "neutral" | "disliked" | "hated";

interface CatalogItem {
  id: string;
  name: string;
  category: string;
  icon: string;
  price: number;
  description: string;
  giftTaste: Taste;
}

const ITEMS = (catalogJson as { items: CatalogItem[] }).items;
const ITEM_BY_ID = new Map(ITEMS.map((i) => [i.id, i]));
const ITEM_BY_NAME = new Map(ITEMS.map((i) => [i.name, i]));
const PREFS = prefsJson as {
  npcs?: Record<string, Partial<Record<Exclude<Taste, "neutral">, string[]>>>;
};

const BY = "mod.social";
const KEY_AFFINITY = "affinity";
const KEY_GIFTED_DAY = "gifted_day";
const KEY_GIFT_KNOWN = "gift_known";
const KEY_TALKED_DAY = "talked_day";

/** 星露谷式反应分档：每档一条确定性文案（测试不断言文案本身） */
const GIFT_DELTA: Record<Taste, number> = { loved: 15, liked: 8, neutral: 3, disliked: -5, hated: -10 };
const GIFT_FACTS: Record<Taste, string> = {
  loved: "眼睛一下亮了起来，把礼物小心地收好。",
  liked: "笑了一下，说你还挺会挑。",
  neutral: "接过礼物，说了声谢谢。",
  disliked: "接过去的时候明显顿了一下。",
  hated: "看了一眼，又推回你手里——「这个就不用了。」",
};
const TALK_DELTA = 2;

const todayOf = (ctx: ModuleContext): string => `d${ctx.clock.day}`;

/** 当前场景里的 NPC（不看不在场的人） */
function presentNpcs(ctx: ModuleContext): Entity[] {
  return ctx
    .query.present()
    .map((id) => ctx.query.entity(id))
    .filter((e): e is Entity => Boolean(e) && e.kind === "npc");
}

function npcById(ctx: ModuleContext, npcId: string): Entity | undefined {
  return presentNpcs(ctx).find((n) => n.id === npcId);
}

function npcFromInput(ctx: ModuleContext, input: string): Entity | undefined {
  const npcs = presentNpcs(ctx);
  return npcs.find((n) => input.includes(n.name)) ?? npcs.find((n) => input.includes(n.id));
}

/** 玩家手持的物品实体（holds 边 + item 实体） */
function heldItems(ctx: ModuleContext, actorId: Id): Entity[] {
  return ctx
    .query.links("holds", actorId)
    .map((l) => ctx.query.entity(l.to))
    .filter((e): e is Entity => Boolean(e) && e.kind === "item" && e.status === "active");
}

function heldItemFromInput(ctx: ModuleContext, actorId: Id, input: string): Entity | undefined {
  const held = heldItems(ctx, actorId);
  const byName = held.find((e) => input.includes(e.name));
  if (byName) return byName;
  for (const item of held) {
    const goodId = goodIdOf(item);
    const cat = goodId ? ITEM_BY_ID.get(goodId) : undefined;
    if (cat && (input.includes(cat.name) || input.includes(cat.id))) return item;
  }
  return undefined;
}

function goodIdOf(item: Entity): string | undefined {
  const tag = item.tags.find((t) => t.startsWith("good:"));
  return tag ? tag.slice("good:".length) : undefined;
}

/** NPC 特例优先，其次目录默认口味 */
function tasteOf(npcId: string, itemId: string, fallback: Taste): Taste {
  const pref = PREFS.npcs?.[npcId];
  if (pref) {
    for (const taste of ["loved", "liked", "disliked", "hated"] as const) {
      if (pref[taste]?.includes(itemId)) return taste;
    }
  }
  return fallback;
}

function fail(message: string, code: ErrorCode = "E_PRECONDITION"): ModuleOutcome {
  return { ok: false, proposals: [], error: { code, message } };
}

function ok(facts: string[], proposals: Proposal[] = []): ModuleOutcome {
  return { ok: true, proposals, facts };
}

function gift(ctx: ModuleContext, npc: Entity, item: Entity): ModuleOutcome {
  const goodId = goodIdOf(item);
  const cat = goodId ? ITEM_BY_ID.get(goodId) : ITEM_BY_ID.get(item.id);
  if (!cat) return fail(`不知道该送什么：${item.name}`, "E_REF_NOT_FOUND");
  const today = todayOf(ctx);
  if (ctx.query.attr(npc.id, KEY_GIFTED_DAY) === today) {
    return ok([`${npc.name}今天已经收过你的礼物了。`]);
  }
  const taste = tasteOf(npc.id, cat.id, cat.giftTaste);
  // 星露谷式"试出来"的偏好图鉴：送过一次就记住这一档口味
  const knownRaw = ctx.query.attr(npc.id, KEY_GIFT_KNOWN);
  const known = typeof knownRaw === "string" ? knownRaw.split(",").map((s) => s.trim()).filter(Boolean) : [];
  const entry = `${cat.id}:${taste}`;
  const knownProposal: Proposal | null = known.includes(entry)
    ? null
    : { op: "attr.set", args: { entityId: npc.id, key: KEY_GIFT_KNOWN, value: [...known, entry].join(",") }, reason: "记住礼物偏好", by: BY };
  const proposals: Proposal[] = [
    { op: "entity.tombstone", args: { entityId: item.id, reason: `送给${npc.name}` }, by: BY },
    { op: "attr.delta", args: { entityId: npc.id, key: KEY_AFFINITY, delta: GIFT_DELTA[taste] }, reason: `收下${cat.name}`, by: BY },
    { op: "attr.set", args: { entityId: npc.id, key: KEY_GIFTED_DAY, value: today }, reason: "记录今日收礼", by: BY },
    ...(knownProposal ? [knownProposal] : []),
  ];
  return ok([`你把${cat.name}递给${npc.name}。${GIFT_FACTS[taste]}`], proposals);
}

function talk(ctx: ModuleContext, npc: Entity): ModuleOutcome {
  const today = todayOf(ctx);
  if (ctx.query.attr(npc.id, KEY_TALKED_DAY) === today) {
    return ok([`你和${npc.name}已经聊过了，再说下去也只是客套。`]);
  }
  const proposals: Proposal[] = [
    { op: "attr.delta", args: { entityId: npc.id, key: KEY_AFFINITY, delta: TALK_DELTA }, reason: "今天的第一次交谈", by: BY },
    { op: "attr.set", args: { entityId: npc.id, key: KEY_TALKED_DAY, value: today }, reason: "记录今日聊天", by: BY },
  ];
  return ok([`你和${npc.name}聊了几句今天的课和天气。`], proposals);
}

/** 送礼必须是明确的主动指令：只有「把X送给Y」「送X给Y」这类整句才执行（#166 P1 第二轮） */
function parseGiftCommand(input: string): { item: string; npc: string } | null {
  const text = input.trim().replace(/[。.!！?？,，]+$/g, "").trim();
  // 问句 / 否定 / 假设一律不执行；不再只靠否定词黑名单，而是先拒掉整类语气
  if (/[?？]|吗|呢|能不能|可不可以|怎么|如何|是不是|要不要|该不该/.test(text)) return null;
  if (/没|没有|别|不要|不用|不想|无需|勿|不/.test(text)) return null;
  // 必须从整句里同时取到「物品」和「收件人」
  const m1 = /^(?:请|帮我|你)?(?:把|将)(.{1,20}?)(?:送给|赠给|递给|拿给)(.{1,12})$/.exec(text);
  if (m1) return { item: m1[1]!.trim(), npc: m1[2]!.trim() };
  const m2 = /^(?:请|帮我|你)?送(.{1,16}?)给(.{1,12})$/.exec(text);
  if (m2) return { item: m2[1]!.trim(), npc: m2[2]!.trim() };
  return null;
}

function heldItemByHint(ctx: ModuleContext, hint: string): Entity | undefined {
  return heldItems(ctx, ctx.actorId).find((entity) => {
    if (hint.includes(entity.name)) return true;
    const goodId = goodIdOf(entity);
    const cat = goodId ? ITEM_BY_ID.get(goodId) : undefined;
    return Boolean(cat && hint.includes(cat.name));
  });
}

const socialModule: Module = {
  init() {
    for (const item of ITEMS) {
      if (!item.id || !item.name || !item.icon) throw new Error(`social: 物品目录不完整 ${item.id}`);
    }
  },

  intent(ctx) {
    const input = ctx.input;
    // 送礼：整句解析出物品与收件人，二者必须都来自同一句明确指令
    const command = parseGiftCommand(input);
    if (command) {
      const npc =
        presentNpcs(ctx).find((n) => command.npc.includes(n.name) || command.npc.includes(n.id)) ??
        npcFromInput(ctx, input);
      if (!npc) return fail("这个人不在场。", "E_REF_NOT_FOUND");
      const item = heldItemByHint(ctx, command.item);
      if (!item) return fail("你手上没有要送的东西。", "E_REF_NOT_FOUND");
      return gift(ctx, npc, item);
    }
    // 聊天：必须点名在场的 NPC，避免把「我想去学生会聊天」这类长句从其它模块手里抢走
    const npc = npcFromInput(ctx, input);
    if (!npc) return { ok: false, proposals: [] };
    const wantsTalk = /聊天|聊聊|说话|打招呼|搭话/.test(input) && input.length <= 30;
    if (!wantsTalk) return { ok: false, proposals: [] };
    return talk(ctx, npc);
  },

  tool(name, args, ctx) {
    const a = (args ?? {}) as { npcId?: string; itemId?: string };
    if (name !== "social.gift" && name !== "social.talk") {
      return fail(`social 不认识工具 ${name}`, "E_TOOL_UNKNOWN");
    }
    const npc = a.npcId ? npcById(ctx, a.npcId) : npcFromInput(ctx, ctx.input);
    if (!npc) return fail("这个人不在场。", "E_REF_NOT_FOUND");
    if (name === "social.talk") return talk(ctx, npc);
    const item = a.itemId
      ? heldItems(ctx, ctx.actorId).find((e) => e.id === a.itemId)
      : heldItemFromInput(ctx, ctx.actorId, ctx.input);
    if (!item) return fail("你手上没有要送的东西。", "E_REF_NOT_FOUND");
    return gift(ctx, npc, item);
  },
};

export default socialModule;
