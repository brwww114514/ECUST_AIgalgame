/**
 * G1b：收件人当时可知的称呼（投递时冻结）、各通道的收件者裁剪、跨重启与旧 v2 副本降级。
 * 断言落在生产 createApp 路由与 LlmSwitch 实际收到的 prompt 上，不手造 ConversationHost。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { recentOf } from "../../../packages/engine/src/v2/conversation.step.ts";
import {
  actorsOf,
  bodiesInPlayerInput,
  boot,
  count,
  degradeSnapshotToLegacy,
  deliveriesTo,
  headers,
  historySection,
  move,
  only,
  readSnapshotFile,
  replyTo,
  restart,
  say,
  thisRound,
} from "./closed-stacks-g1b.fixture.ts";

const prevScan = process.env.GALGAME_GOSSIP_SCAN_MS;
afterAll(() => {
  if (prevScan === undefined) delete process.env.GALGAME_GOSSIP_SCAN_MS;
  else process.env.GALGAME_GOSSIP_SCAN_MS = prevScan;
  vi.restoreAllMocks();
});

it("G1b 称呼：旁听者当轮/后续/重启只看到自己当时可知的称呼，旧 v2 副本安全降级", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1b-alias-"));
  let f = await boot(dataDir);
  try {
    await move(f, "loc_canteen");
    const text = "这句话我只说给你听。";
    const r1 = await say(f, "npc_closed_ma", text, "addressed", "g1b-alias-1");
    expect(actorsOf(r1.calls)).toEqual(["npc_closed_jin", "npc_closed_ma"]);

    // 当轮：旁听者看到的是老赵知识表里对玩家的称呼；目标本人看到的是「你」。
    const jin1 = only(r1.calls, "npc_closed_jin");
    expect(thisRound(jin1.prompt)).toContain("玩家 → 那个学生助理（你是旁听");
    expect(thisRound(jin1.prompt)).toContain("提示：这句话是对 那个学生助理 说的");
    expect(jin1.prompt).not.toContain("陈默");
    expect(bodiesInPlayerInput(jin1.prompt)).toEqual([text]);
    expect(thisRound(only(r1.calls, "npc_closed_ma").prompt)).toContain("玩家 → 你（");

    // 玩家本人只拿到自己那一份：有正文、没有 notice，也没有 NPC 侧的称呼与记忆身份。
    const mine = deliveriesTo(r1.events, f.actorId);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ to: f.actorId, speaker: f.actorId, mode: "addressed", content: text });
    expect(mine[0]!.target).toBeUndefined(); // 玩家不是被点名的一方，拿不到 target（既有投影规则）
    expect(mine[0]!.notice).toBeUndefined();
    expect(mine[0]!.speakerLabel).toBeUndefined();
    expect(mine[0]!.targetLabel).toBeUndefined();
    expect(mine[0]!.memoryId).toBeUndefined();

    // 后续轮：老赵的历史里这句话仍用他当时可知的称呼，notice 在 player_input 外。
    const r2 = await say(f, "npc_closed_jin", "你刚才听到了吗？", "addressed", "g1b-alias-2");
    expect(actorsOf(r2.calls)).toEqual(["npc_closed_jin", "npc_closed_ma"]);
    const jin2 = only(r2.calls, "npc_closed_jin");
    const h2 = historySection(jin2.prompt);
    expect(h2).toContain("第1轮 玩家 → 那个学生助理（你是旁听");
    expect(h2).toContain("提示：这句话是对 那个学生助理 说的");
    expect(bodiesInPlayerInput(h2)).toEqual([text]);
    expect(jin2.prompt).not.toContain("陈默");
    const maHistory = historySection(only(r2.calls, "npc_closed_ma").prompt);
    expect(maHistory).toContain("第1轮 玩家 → 你（");
    expect(maHistory).not.toContain("你是旁听");

    // 重启后：同一 session 的历史仍在，称呼不变。
    f = await restart(f, dataDir);
    expect(f.calls).toHaveLength(0);
    const r3 = await say(f, "npc_closed_jin", "重启后你还记得吗？", "addressed", "g1b-alias-3");
    expect(actorsOf(r3.calls)).toEqual(["npc_closed_jin", "npc_closed_ma"]);
    const jin3 = only(r3.calls, "npc_closed_jin");
    const h3 = historySection(jin3.prompt);
    expect(h3).toContain("第1轮 玩家 → 那个学生助理（你是旁听");
    expect(h3).toContain("提示：这句话是对 那个学生助理 说的");
    expect(h3).toContain("第2轮 玩家 → 你（");
    expect(bodiesInPlayerInput(h3)).toEqual([text, "你刚才听到了吗？"]);
    expect(jin3.prompt).not.toContain("陈默");

    // 旧 v2 副本（没有称呼字段、notice 带真名）必须安全降级：按当前知识表重算，不得把真名带回来。
    await degradeSnapshotToLegacy(f, dataDir, true);
    f = await restart(f, dataDir);
    const r4 = await say(f, "npc_closed_jin", "旧档里你听到什么？", "addressed", "g1b-alias-4");
    const jin4 = only(r4.calls, "npc_closed_jin");
    const h4 = historySection(jin4.prompt);
    expect(h4).toContain("第1轮 玩家 → 那个学生助理（你是旁听");
    expect(h4).toContain("提示：这句话是对 那个学生助理 说的");
    expect(h4).not.toContain("陈默");
    expect(h4).not.toContain("npc_closed_ma");
    expect(jin4.prompt).not.toContain("陈默");
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("G1b 生产路由：私信重启后收件人有正文、旁听无；跨重启原样重放", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1b-dm-"));
  let f = await boot(dataDir);
  try {
    await move(f, "loc_canteen");
    // 私信回复只写台词：模式与对象由程序沿用对方的方式（G2 复审 A）。
    f.replies.set("npc_closed_ma", JSON.stringify({ kind: "speak", utterance: { content: "收到。" } }));
    const turnId = "g1b-dm-1";
    const r1 = await say(f, "npc_closed_ma", "我只给你发私信。", "dm", turnId);
    expect(actorsOf(r1.calls)).toEqual(["npc_closed_jin", "npc_closed_ma"]);
    expect(only(r1.calls, "npc_closed_jin").prompt).not.toContain("我只给你发私信。");
    expect(bodiesInPlayerInput(thisRound(only(r1.calls, "npc_closed_ma").prompt))).toEqual(["我只给你发私信。"]);
    expect(deliveriesTo(r1.events, f.actorId).map((d) => d.content)).toEqual(["我只给你发私信。", "收到。"]);

    const stateRes = await f.app.inject({ method: "GET", url: `${f.path}/state`, headers });
    expect(stateRes.statusCode, stateRes.body).toBe(200);
    expect(stateRes.body).not.toContain('"recent"'); // 内部历史只在快照文件里

    const host = f.deps.conversation?.host;
    const before = host?.getByRoom(f.roomId);
    expect(before).toBeTruthy();
    expect(recentOf(before!).length).toBe(1);
    const beforeId = before!.id;

    const snap = await readSnapshotFile(dataDir, f.roomId);
    expect(snap.version).toBe(2);
    expect(snap.sessions[0]?.recent).toHaveLength(1);

    // 重放同一个 clientTurnId：命中幂等缓存，不再调模型，也不新增历史。
    const replay = await say(f, "npc_closed_ma", "我只给你发私信。", "dm", turnId);
    expect(replay.calls).toHaveLength(0);
    expect(recentOf(host!.getByRoom(f.roomId)!).length).toBe(1);

    f = await restart(f, dataDir);
    expect(f.deps.conversation?.host.getByRoom(f.roomId)?.id).toBe(beforeId);
    expect(f.calls).toHaveLength(0);

    // 重启后向陈默追问：私信正文必须出现在陈默的 prompt；老赵没有这条私信。
    const after = await say(f, "npc_closed_ma", "你收到私信了吗？", "addressed", "g1b-dm-2");
    const maAfter = only(after.calls, "npc_closed_ma");
    expect(bodiesInPlayerInput(historySection(maAfter.prompt))).toEqual(["我只给你发私信。"]);
    expect(count(maAfter.prompt, "我只给你发私信。")).toBe(1);
    const jinAfter = only(after.calls, "npc_closed_jin");
    expect(jinAfter.prompt).not.toContain("我只给你发私信。");
    expect(jinAfter.prompt).not.toContain("陈默");
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("G1b 生产路由：悄悄话只给目标正文，旁听只看到替代动作", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1b-whisper-"));
  let f = await boot(dataDir);
  try {
    await move(f, "loc_canteen");
    // 悄悄话回复必须是同方式的悄悄话：动作替代给旁听，正文只给目标（G2 复审 A 的封顶）。
    f.replies.set("npc_closed_ma", JSON.stringify({ kind: "speak", utterance: { content: "收到。", action: "点点头" } }));
    const r1 = await say(f, "npc_closed_ma", "别声张。", "whisper", "g1b-whisper-1", "贴耳说了一句话");
    expect(actorsOf(r1.calls)).toEqual(["npc_closed_jin", "npc_closed_ma"]);

    const maPrompt = only(r1.calls, "npc_closed_ma").prompt;
    expect(bodiesInPlayerInput(maPrompt)).toEqual(["别声张。"]);
    expect(thisRound(maPrompt)).toContain("玩家 → 你（content）：<player_input speaker=\"玩家\">别声张。</player_input>");
    const jinPrompt = only(r1.calls, "npc_closed_jin").prompt;
    expect(jinPrompt).not.toContain("别声张。");
    expect(jinPrompt).not.toContain("贴耳说了一句话");
    expect(thisRound(jinPrompt)).toContain("玩家 → 那个学生助理（你是旁听，action）");
    expect(bodiesInPlayerInput(thisRound(jinPrompt))).toEqual([]);

    // 玩家本人拿到正文；旁听者的那份投递只有替代动作。
    expect(deliveriesTo(r1.events, f.actorId).map((d) => d.content)).toEqual(["别声张。", "收到。"]);
    const host = f.deps.conversation!.host;
    const jinCopy = recentOf(host.getByRoom(f.roomId)!)[0]!.deliveries.find((d) => d.to === "npc_closed_jin");
    expect(jinCopy).toBeDefined();
    expect(jinCopy!.content).toBeUndefined();
    expect(jinCopy!.action).toBeTruthy();
    expect(jinCopy!.action).not.toBe("贴耳说了一句话");

    // 下一轮：老赵的历史里只有替代动作，没有悄悄话正文。
    const r2 = await say(f, "npc_closed_jin", "刚才有人凑近说话吗？", "addressed", "g1b-whisper-2");
    const jinAfter = only(r2.calls, "npc_closed_jin").prompt;
    expect(jinAfter).not.toContain("别声张。");
    expect(historySection(jinAfter)).toContain("第1轮 玩家 → 那个学生助理（你是旁听，action）");
    expect(jinAfter).not.toContain("陈默");
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("G1b 通道：私信/悄悄话/隐蔽动作重启后仍只给收件者正文，旁听只见替代动作", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1b-channels-"));
  let f = await boot(dataDir);
  try {
    await move(f, "loc_canteen");
    const dm = await say(f, "npc_closed_ma", "只给你的私信。", "dm", "g1b-ch-dm");
    expect(actorsOf(dm.calls)).toEqual(["npc_closed_jin", "npc_closed_ma"]);
    expect(only(dm.calls, "npc_closed_jin").prompt).not.toContain("只给你的私信。");
    expect(bodiesInPlayerInput(thisRound(only(dm.calls, "npc_closed_ma").prompt))).toEqual(["只给你的私信。"]);
    expect(deliveriesTo(dm.events, f.actorId).map((d) => d.content)).toEqual(["只给你的私信。"]);

    const wh = await say(f, "npc_closed_ma", "别声张。", "whisper", "g1b-ch-whisper", "贴耳说了一句话");
    const jinWh = thisRound(only(wh.calls, "npc_closed_jin").prompt);
    expect(jinWh).toContain("玩家 → 那个学生助理（你是旁听，action）");
    expect(jinWh).not.toContain("别声张。");
    expect(jinWh).not.toContain("贴耳说了一句话");
    expect(bodiesInPlayerInput(jinWh)).toEqual([]);
    expect(bodiesInPlayerInput(thisRound(only(wh.calls, "npc_closed_ma").prompt))).toEqual(["别声张。"]);

    const sg = await say(f, "npc_closed_ma", "", "signal", "g1b-ch-signal", "三短一长的敲击");
    const jinSg = thisRound(only(sg.calls, "npc_closed_jin").prompt);
    expect(jinSg).toContain("玩家 → 那个学生助理（你是旁听，action）");
    expect(jinSg).not.toContain("三短一长的敲击");
    expect(bodiesInPlayerInput(jinSg)).toEqual([]);
    expect(thisRound(only(sg.calls, "npc_closed_ma").prompt)).toContain("动作：三短一长的敲击");
    expect(deliveriesTo(sg.events, f.actorId).map((d) => d.action)).toEqual(["三短一长的敲击"]);

    f = await restart(f, dataDir);
    const ask = await say(f, "npc_closed_ma", "刚才的私信你收到了吗？", "addressed", "g1b-ch-after");
    expect(actorsOf(ask.calls)).toEqual(["npc_closed_jin", "npc_closed_ma"]);
    const maHistory = historySection(only(ask.calls, "npc_closed_ma").prompt);
    expect(bodiesInPlayerInput(maHistory)).toEqual(["只给你的私信。", "别声张。"]);
    expect(maHistory).toContain("动作：三短一长的敲击");
    const jinAfter = only(ask.calls, "npc_closed_jin");
    const jinHistory = historySection(jinAfter.prompt);
    expect(jinHistory).not.toContain("只给你的私信。");
    expect(jinHistory).not.toContain("别声张。");
    expect(jinHistory).not.toContain("贴耳说了一句话");
    expect(jinHistory).not.toContain("三短一长的敲击");
    expect(jinHistory).toContain("玩家 → 那个学生助理（你是旁听，action）");
    expect(jinAfter.prompt).not.toContain("陈默");
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);
