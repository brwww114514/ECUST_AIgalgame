/**
 * G1b：同一次发言只留一份（按记忆记录 id，不按正文或截断文本）。
 * 断言落在生产 createApp 路由、模型实际收到的 prompt 与真实事件日志上。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { recentOf } from "../../../packages/engine/src/v2/conversation.step.ts";
import {
  SILENT,
  actorsOf,
  boot,
  count,
  degradeSnapshotToLegacy,
  deliveriesTo,
  historySection,
  memoryLines,
  move,
  only,
  readLog,
  replyTo,
  restart,
  say,
  type Round,
} from "./closed-stacks-g1b.fixture.ts";

const prevScan = process.env.GALGAME_GOSSIP_SCAN_MS;
afterAll(() => {
  if (prevScan === undefined) delete process.env.GALGAME_GOSSIP_SCAN_MS;
  else process.env.GALGAME_GOSSIP_SCAN_MS = prevScan;
  vi.restoreAllMocks();
});

it("G1b 去重：同文不同轮各自保留，同一次发言只留一份，跨重启/重放不变", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1b-dedupe-"));
  let f = await boot(dataDir);
  try {
    await move(f, "loc_canteen");
    // 陈默只在第 1、2、7、8 轮说同一句「收到。」；第 9 轮发问时历史窗口是第 3–8 轮。
    const speaking = new Set([1, 2, 7, 8]);
    const rounds: Round[] = [];
    for (let i = 1; i <= 9; i++) {
      f.replies.set("npc_closed_ma", speaking.has(i) ? replyTo("林晓", "收到。", `utt_ma_${i}`) : SILENT);
      rounds.push(await say(f, "npc_closed_ma", "继续。", "addressed", `g1b-dedupe-${i}`));
    }
    for (const r of rounds) {
      expect(actorsOf(r.calls)).toEqual(["npc_closed_jin", "npc_closed_ma"]);
      const mine = deliveriesTo(r.events, f.actorId).map((d) => [d.speaker === f.actorId ? "player" : d.speaker, d.content]);
      expect(mine).toEqual(speaking.has(rounds.indexOf(r) + 1) ? [["player", "继续。"], ["npc_closed_ma", "收到。"]] : [["player", "继续。"]]);
    }

    // 第 9 轮：第 7、8 轮在历史里；第 1、2 轮已掉出窗口，各自作为独立记忆保留。
    const ma9 = only(rounds[8]!.calls, "npc_closed_ma");
    expect(count(historySection(ma9.prompt), "收到。")).toBe(2);
    expect(memoryLines(ma9.prompt).filter((l) => l.includes("收到。"))).toHaveLength(2);
    expect(count(ma9.prompt, "收到。")).toBe(4);
    expect(only(rounds[8]!.calls, "npc_closed_jin").prompt).not.toContain("陈默");

    // 重启后第 10 轮：窗口变成第 4–9 轮，第 1、2 轮仍在记忆里。
    f = await restart(f, dataDir);
    f.replies.set("npc_closed_ma", SILENT);
    const r10 = await say(f, "npc_closed_ma", "继续。", "addressed", "g1b-dedupe-10");
    const ma10 = only(r10.calls, "npc_closed_ma");
    expect(count(historySection(ma10.prompt), "收到。")).toBe(2);
    expect(memoryLines(ma10.prompt).filter((l) => l.includes("收到。"))).toHaveLength(2);
    expect(count(ma10.prompt, "收到。")).toBe(4);

    // 重放同一个 clientTurnId：不新增调用、不新增历史。
    const replay = await say(f, "npc_closed_ma", "继续。", "addressed", "g1b-dedupe-10");
    expect(replay.calls).toHaveLength(0);
    expect(recentOf(f.deps.conversation!.host.getByRoom(f.roomId)!).length).toBe(6);

    // 旧副本没有记忆身份：无法证明是同一次，就都留着（宁可多给一句，也不吞掉别的轮次）。
    await degradeSnapshotToLegacy(f, dataDir, false);
    f = await restart(f, dataDir);
    f.replies.set("npc_closed_ma", SILENT);
    const r11 = await say(f, "npc_closed_ma", "继续。", "addressed", "g1b-dedupe-11");
    const ma11 = only(r11.calls, "npc_closed_ma");
    expect(count(historySection(ma11.prompt), "收到。")).toBe(2);
    // 最近两句「自己说过」+ 四条召回都没法证明是同一次，就都留着
    expect(memoryLines(ma11.prompt).filter((l) => l.includes("收到。"))).toHaveLength(6);
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("G1b 去重：两条记忆截断后正文逐字相同、id 不同——历史含最新，较早那条独立召回", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1b-prefix-"));
  const f = await boot(dataDir);
  try {
    await move(f, "loc_canteen");
    // content 400 字 + " (" + action 99 字 = 501 字：落库截到 500 字，第 501 字（甲/乙）被截掉，
    // 两条 memory.written 的正文逐字相同，只剩 id 不同。正文用 ASCII：CJK 按 1 字 1 token 估算，
    // 500 字的一条就超出 500 token 的召回预算，永远召不回来。
    const long = "a".repeat(400);
    const tail = "b".repeat(98);
    const action = (last: string) => tail + last;
    const truncated = `${long} (${tail}`; // 500 字：第 501 字（甲/乙）与右括号都被截掉
    let last: Round | undefined;
    for (let i = 1; i <= 9; i++) {
      f.replies.set("npc_closed_ma", i === 1 || i === 8
        ? JSON.stringify({ kind: "speak", utterance: { id: `utt_ma_${i}`, mode: "addressed", target: "林晓", content: long, action: action(i === 1 ? "甲" : "乙"), salience: i === 1 ? 5 : 1 } })
        : SILENT);
      last = await say(f, "npc_closed_ma", "继续。", "addressed", `g1b-prefix-${i}`);
    }

    // 真实事件日志：第 1、8 轮各一条 dialogue 记忆，正文逐字相同、id 不同。
    const log = await readLog(dataDir, f.roomId);
    const mine = log.filter((e) => e.type === "memory.written" && e.payload.ownerId === "npc_closed_ma");
    expect(mine, "陈默应恰好有两条记忆").toHaveLength(2);
    const [first, latest] = mine;
    expect(first!.payload.content).toBe(truncated);
    expect(latest!.payload.content).toBe(truncated);
    expect(String(first!.payload.content)).toHaveLength(500);
    expect(first!.payload.memoryId).not.toBe(latest!.payload.memoryId);
    // 会话里第 8 轮那次投递挂的是后一条 id：历史与记忆靠 id 关联，不靠正文。
    const recent = recentOf(f.deps.conversation!.host.getByRoom(f.roomId)!);
    const d8 = recent.flatMap((r) => r.deliveries)
      .find((d) => d.speaker === "npc_closed_ma" && String(d.content ?? "").startsWith("aaaa"));
    expect((d8 as { memoryId?: string } | undefined)?.memoryId).toBe(latest!.payload.memoryId);

    const ma9 = only(last!.calls, "npc_closed_ma");
    const history = historySection(ma9.prompt);
    // 历史含最新（第 8 轮，未截断的「乙」）；第 1 轮已掉出 6 轮窗口。
    expect(history).toContain(`"action":"${action("乙")}"`);
    expect(history).not.toContain("甲");
    // 较早那条独立召回：记忆段恰好一条，正文就是被截断的同一串。
    const longMemories = memoryLines(ma9.prompt).filter((l) => l.includes("aaaa"));
    expect(longMemories).toHaveLength(1);
    expect(longMemories[0]).toContain(truncated);
    // 全文里这段 400 字正文恰好两次：历史行（正文与动作分开渲染）一次 + 记忆行（落库拼法）一次，
    // 两次发言都没有被合并掉。
    expect(count(ma9.prompt, long)).toBe(2);
    expect(count(ma9.prompt, truncated)).toBe(1);
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);
