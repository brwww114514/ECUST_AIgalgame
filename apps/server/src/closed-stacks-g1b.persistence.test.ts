/**
 * G1b 回归：会话快照写失败后恢复、近期历史字符预算与 6 轮窗口（生产 createApp 路由）。
 * 复审补正：确认失败确实发生在快照层且内存继续，恢复后读真实快照并重启验证两轮被消费；
 * 字符预算在 6 轮窗口内独立触发，不靠 6 轮上限。
 */
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { recentOf } from "../../../packages/engine/src/v2/conversation.step.ts";
import {
  SILENT,
  boot,
  count,
  headers,
  historySection,
  move,
  only,
  readLog,
  readSnapshotFile,
  replyTo,
  restart,
  say,
} from "./closed-stacks-g1b.fixture.ts";

const prevScan = process.env.GALGAME_GOSSIP_SCAN_MS;
afterAll(() => {
  if (prevScan === undefined) delete process.env.GALGAME_GOSSIP_SCAN_MS;
  else process.env.GALGAME_GOSSIP_SCAN_MS = prevScan;
  vi.restoreAllMocks();
});

it("G1b 快照写失败：确认快照层写失败且内存继续；恢复后读真实快照并重启，两轮都被消费（不是 store.flush 失败）", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1b-savefail-"));
  let f = await boot(dataDir);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const snapshotFailures = () => warn.mock.calls.filter((c) => String(c[0]).includes("会话快照失败"));
  try {
    await move(f, "loc_canteen");
    const runtime = f.deps.conversation!;
    const original = runtime.dataDir;
    const file = join(dataDir, "rooms", f.roomId, "conversation-sessions.json");
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });

    // 快照目录指向必然失败的路径（/dev/null 下建目录报 ENOTDIR）：只打断快照层，事件日志照常落盘。
    (runtime as { dataDir?: string }).dataDir = "/dev/null/g1b-unwritable";
    const r1 = await say(f, "npc_closed_ma", "写快照失败也要继续。", "addressed", "g1b-savefail-1");
    expect(r1.events.some((e) => e.type === "conversation.committed"), r1.body).toBe(true);
    expect(snapshotFailures(), "路由应记录一次快照保存失败").toHaveLength(1);
    await expect(stat(file), "失败路径下真实快照文件不应出现").rejects.toMatchObject({ code: "ENOENT" });
    const session = runtime.host.getByRoom(f.roomId)!;
    expect(session.status).toBe("open");
    expect(recentOf(session), "已提交回合在内存里继续").toHaveLength(1);
    // 不是 store.flush 失败：这一轮的记忆已经写进真实事件日志。
    const log1 = await readLog(dataDir, f.roomId);
    expect(log1.some((e) => e.type === "memory.written" && e.payload.ownerId === f.actorId
      && String(e.payload.content).includes("写快照失败也要继续。"))).toBe(true);

    // 恢复写入：第二轮提交后，真实快照包含两轮。
    (runtime as { dataDir?: string }).dataDir = original;
    const r2 = await say(f, "npc_closed_ma", "恢复后第二轮。", "addressed", "g1b-savefail-2");
    expect(r2.events.some((e) => e.type === "conversation.committed"), r2.body).toBe(true);
    expect(snapshotFailures(), "恢复后不应再有快照失败").toHaveLength(1);
    expect(recentOf(runtime.host.getByRoom(f.roomId)!)).toHaveLength(2);
    const snap = await readSnapshotFile(dataDir, f.roomId);
    expect(snap.version).toBe(2);
    expect(snap.sessions[0]?.recent).toHaveLength(2);
    const persisted = snap.sessions[0]!.recent!.flatMap((r) => r.deliveries);
    expect(persisted.filter((d) => String(d.content ?? "").includes("写快照失败也要继续。")).length).toBeGreaterThan(0);
    expect(persisted.filter((d) => String(d.content ?? "").includes("恢复后第二轮。")).length).toBeGreaterThan(0);
    // 冻结字段确实进了快照（重启后靠它保持收件者视角）。
    const toJin = persisted.filter((d) => d.to === "npc_closed_jin");
    expect(toJin.length).toBeGreaterThan(0);
    expect(toJin.every((d) => typeof d.speakerLabel === "string" && typeof d.memoryId === "string")).toBe(true);

    // 重启：读真实快照恢复，同一会话、启动不调模型；追问时两轮历史都被消费。
    const sessionId = session.id;
    f = await restart(f, dataDir);
    expect(f.calls, "启动不应调用模型").toHaveLength(0);
    expect(f.deps.conversation!.host.getByRoom(f.roomId)!.id).toBe(sessionId);
    const state = await f.app.inject({ method: "GET", url: `${f.path}/state`, headers });
    expect(state.statusCode, state.body).toBe(200);
    expect(state.body, state.body).not.toMatch(/"recent"|speakerLabel|targetLabel|memoryId/);
    const r3 = await say(f, "npc_closed_jin", "你刚才听到了吗？", "addressed", "g1b-savefail-3");
    const jin3 = only(r3.calls, "npc_closed_jin");
    const history = historySection(jin3.prompt);
    expect(count(history, "写快照失败也要继续。")).toBe(1);
    expect(count(history, "恢复后第二轮。")).toBe(1);
    expect(jin3.prompt).not.toContain("陈默");
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

function historyTurns(history: string) {
  return history.split("\n").flatMap((line) => {
    const turn = line.startsWith("{") ? JSON.parse(line).turn : /^第(\d+)轮 /.exec(line)?.[1];
    return turn ? [{ turn: Number(turn), length: line.length }] : [];
  });
}

it("G1b 长历史：6 轮窗口内独立触发 1800 字预算——最近轮保留，窗口内较早行因预算消失", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1b-budget-"));
  const f = await boot(dataDir);
  try {
    await move(f, "loc_canteen");
    // 4 轮、每轮两行（玩家问 + 陈默答），每行正文 394 字（maxContent=400）：8 行约 3400 字，
    // 远超 1800 字预算；但只有 4 轮，没到 6 轮上限——被丢的行只能是因为预算。
    for (let i = 1; i <= 4; i++) {
      f.replies.set("npc_closed_ma", replyTo("林晓", `第${i}答：${"答".repeat(390)}`, `utt_ma_${i}`));
      await say(f, "npc_closed_ma", `第${i}问：${"问".repeat(390)}`, "addressed", `g1b-budget-${i}`);
    }
    f.replies.set("npc_closed_ma", SILENT);
    const r5 = await say(f, "npc_closed_ma", "预算之外的第五问。", "addressed", "g1b-budget-5");
    const session = f.deps.conversation!.host.getByRoom(f.roomId)!;
    expect(recentOf(session), "5 轮都在 6 轮窗口内").toHaveLength(5);
    expect(recentOf(session).some((r) => r.deliveries.some((d) => String(d.content ?? "").startsWith("第1问"))),
      "第 1 轮仍在会话窗口里").toBe(true);

    const ma5 = only(r5.calls, "npc_closed_ma");
    const history = historySection(ma5.prompt);
    const lines = historyTurns(history);
    const keptChars = lines.reduce((n, l) => n + l.length, 0);
    expect(keptChars, "保留行总字数不超过预算").toBeLessThanOrEqual(1800);
    expect(keptChars, "预算已吃紧：再多一行就超").toBeGreaterThan(1800 - 420);
    expect(lines.length, "8 行里只保留一部分").toBeLessThan(8);
    const keptRounds = [...new Set(lines.map((l) => l.turn))].sort((a, b) => a - b);
    expect(keptRounds[keptRounds.length - 1], "最近一轮保留").toBe(4);
    expect(keptRounds[0], "窗口内较早的行因预算消失").toBeGreaterThan(1);
    expect(keptRounds, "保留的是连续的后缀").toEqual(
      Array.from({ length: keptRounds.length }, (_, k) => keptRounds[0] + k));
    expect(history).toContain("第4问");
    expect(history).toContain("第4答");
    expect(history).not.toContain("第1问");
    expect(history).not.toContain("第1答");
    expect(ma5.prompt, "第五问是当前轮").toContain("预算之外的第五问。");
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("G1b 长历史：7 轮短句——6 轮窗口生效，窗口内各行都在预算内", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1b-window-"));
  const f = await boot(dataDir);
  try {
    await move(f, "loc_canteen");
    for (let i = 1; i <= 7; i++) {
      f.replies.set("npc_closed_ma", replyTo("林晓", `第${i}答：${"短".repeat(20)}`, `utt_ma_${i}`));
      await say(f, "npc_closed_ma", `第${i}问：${"短".repeat(20)}`, "addressed", `g1b-window-${i}`);
    }
    f.replies.set("npc_closed_ma", SILENT);
    const r8 = await say(f, "npc_closed_ma", "窗口之外的第八问。", "addressed", "g1b-window-8");
    const session = f.deps.conversation!.host.getByRoom(f.roomId)!;
    expect(recentOf(session), "会话只留最近 6 轮").toHaveLength(6);
    const ma8 = only(r8.calls, "npc_closed_ma");
    const history = historySection(ma8.prompt);
    const lines = historyTurns(history);
    expect(lines.reduce((n, l) => n + l.length, 0)).toBeLessThanOrEqual(1800);
    const keptRounds = [...new Set(lines.map((l) => l.turn))].sort((a, b) => a - b);
    expect(keptRounds, "第 1 轮掉出窗口，第 2–7 轮全在").toEqual([2, 3, 4, 5, 6, 7]);
    expect(history).not.toContain("第1问");
    expect(history).toContain("第7问");
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);
