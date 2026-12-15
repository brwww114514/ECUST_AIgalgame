/**
 * 推理运行时投影（A5 / #164 B3·B5·I2）：保存/读取/旧档迁移/从审计重建/按玩家隔离。
 */
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeCtx, makeRoom } from "@galgame/testkit";
import { DeductionStateStore } from "./deduction.state.ts";
import { appendDeductionCommit } from "./deduction.audit.ts";
import admod, { setDeductionAuditSink } from "../../../content/modules/deduction/module.ts";
import type { JudgeAuditRecord } from "../../../content/modules/deduction/judge.ts";

vi.mock("../../../content/deduction/active.json", async () => ({ default: {
  case: (await import("../../../content/modules/deduction/test-fixtures/case.json")).default,
  plots: (await import("../../../content/modules/deduction/test-fixtures/plots.json")).default.plots,
} }));

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), "deduction-state-"));
}

describe("DeductionStateStore（按玩家隔离）", () => {
  it("保存后能被新实例读回；不同玩家互不影响", async () => {
    const dir = tempDir();
    const store = new DeductionStateStore(dir);
    await store.save("room_a", "plr_1", { solved: { q_who: "sol_who_operator_a" }, facts: ["f_insider"] });
    await store.save("room_a", "plr_2", { solved: {}, facts: [] });

    const restarted = new DeductionStateStore(dir);
    expect((await restarted.load("room_a", "plr_1"))?.solved).toEqual({ q_who: "sol_who_operator_a" });
    expect(await restarted.load("room_a", "plr_2")).toEqual({ solved: {}, facts: [] });
    expect(await restarted.load("room_a", "plr_3")).toBeUndefined();
  });

  it("没有投影、没有审计 → 返回 undefined（让调用方回落 attrs，#164 B5）", async () => {
    expect(await new DeductionStateStore(tempDir()).load("room_x", "plr_1")).toBeUndefined();
  });

  it("旧版房间级投影文件会自动迁移到玩家级（#164 I2）", async () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, "deduction"), { recursive: true });
    writeFileSync(
      path.join(dir, "deduction", "room_legacy.json"),
      JSON.stringify({ schemaVersion: 1, solved: { q_who: "sol_x" }, facts: ["f1"] }),
      "utf8",
    );
    const store = new DeductionStateStore(dir);
    expect((await store.load("room_legacy", "plr_1"))?.solved).toEqual({ q_who: "sol_x" });
    // 迁移后玩家级文件存在
    expect((await new DeductionStateStore(dir).load("room_legacy", "plr_1"))?.solved).toEqual({ q_who: "sol_x" });
  });

  it("从审计日志重建：只取同房间同玩家、accepted 且 confirmed 的记录", async () => {
    const dir = tempDir();
    const audit = [
      { type: "commit", roomId: "room_b", actorId: "plr_1", questionId: "q_who", solutionId: "sol_1" },
      { type: "commit", roomId: "room_b", actorId: "plr_2", questionId: "q_who", solutionId: "sol_other" },
      { type: "commit", roomId: "room_c", actorId: "plr_1", questionId: "q_who", solutionId: "sol_3" },
      // 判定通过但没落库（accepted=true 但无 commit 标记）→ 不能恢复成已结案
      { roomId: "room_b", actorId: "plr_1", accepted: true, request: { questionId: "q_why" }, verdict: { kind: "confirmed", solutionId: "sol_2" } },
    ];
    writeFileSync(path.join(dir, "deduction-audit.jsonl"), audit.map((r) => JSON.stringify(r)).join("\n"), "utf8");
    expect((await new DeductionStateStore(dir).load("room_b", "plr_1"))?.solved).toEqual({ q_who: "sol_1" });
    expect((await new DeductionStateStore(dir).load("room_b", "plr_2"))?.solved).toEqual({ q_who: "sol_other" });
    // 失败指控不会因为 accepted=true 被恢复（#166 review P1）
    expect((await new DeductionStateStore(dir).load("room_b", "plr_1"))?.solved).toEqual({ q_who: "sol_1" });
  });
});

describe("并发写入（#164 B6）", () => {
  it("同房间同玩家并发 save 串行执行，最终文件是合法 JSON", async () => {
    const dir = tempDir();
    const store = new DeductionStateStore(dir);
    await Promise.all([
      store.save("room_conc", "plr_1", { solved: { q_who: "sol_a" }, facts: ["f1"] }),
      store.save("room_conc", "plr_1", { solved: { q_who: "sol_b" }, facts: ["f2"] }),
    ]);
    const loaded = (await store.load("room_conc", "plr_1"))!;
    expect(Object.keys(loaded.solved)).toEqual(["q_who"]);
    expect(["sol_a", "sol_b"]).toContain(loaded.solved.q_who);
  });
});

describe("投影丢失 → 从真实审计记录重建（#164 B3）", () => {
  it("模块产出的 accepted:true 记录（含 roomId + actorId）能重建「已结案」", async () => {
    const records: JudgeAuditRecord[] = [];
    setDeductionAuditSink((r) => records.push(r));
    try {
      const state = makeRoom();
      const me = state.entities["plr_self"]!;
      me.attrs["deduction_evidence"] = "e_door_log,e_theft_report,e_operator_a_file";
      me.attrs["deduction_facts"] = "f_operator_a";
      const out = await admod.tool!("deduction.accuse", { viaEndpoint: true, question: "q_who", answer: "operator_a" }, makeCtx({ state }));
      expect(out.ok).toBe(true);

      const accepted = records.filter((r) => r.accepted);
      expect(accepted.length).toBeGreaterThan(0);
      expect(accepted.every((r) => r.roomId === state.room.id && r.actorId === "plr_self")).toBe(true);

      const dir = tempDir();
      // #166 第二轮复审 P1：恢复只认「已提交」标记；用真实写入器写（避免测试自造格式掩盖分隔符 bug）
      writeFileSync(path.join(dir, "deduction-audit.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
      await appendDeductionCommit(dir, { roomId: state.room.id, actorId: "plr_self", questionId: "q_who", solutionId: "sol_who_operator_a" });
      const loaded = await new DeductionStateStore(dir).load(state.room.id, "plr_self");
      expect(loaded?.solved).toEqual({ q_who: "sol_who_operator_a" });
    } finally {
      setDeductionAuditSink(() => {});
    }
  });
});

describe("并发 update（#165 P1-1）", () => {
  it("链内读-合并-写：两个并发更新各自加一个键，最终两个键都在", async () => {
    const dir = tempDir();
    const store = new DeductionStateStore(dir);
    await Promise.all([
      store.update("room_u", "plr_1", (cur) => ({ solved: { ...cur.solved, q_who: "sol_a" }, facts: cur.facts }), { solved: {}, facts: [] }),
      store.update("room_u", "plr_1", (cur) => ({ solved: { ...cur.solved, q_why: "sol_b" }, facts: cur.facts }), { solved: {}, facts: [] }),
    ]);
    expect((await store.load("room_u", "plr_1"))?.solved).toEqual({ q_who: "sol_a", q_why: "sol_b" });
  });
});