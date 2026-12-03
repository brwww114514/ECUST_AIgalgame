/**
 * 推理运行时投影（A5）：保存/读取/从审计日志重建。
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeCtx, makeRoom } from "@galgame/testkit";
import { DeductionStateStore } from "./deduction.state.ts";
import admod, { setDeductionAuditSink } from "../../../content/modules/deduction/module.ts";
import type { JudgeAuditRecord } from "../../../content/modules/deduction/judge.ts";

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), "deduction-state-"));
}

describe("DeductionStateStore", () => {
  it("保存后能被新实例读回（跨重启）", async () => {
    const dir = tempDir();
    await new DeductionStateStore(dir).save("room_a", { solved: { q_who: "sol_who_shen_chi" }, facts: ["f_insider"] });

    const restarted = new DeductionStateStore(dir);
    const loaded = (await restarted.load("room_a"))!;
    expect(loaded.solved).toEqual({ q_who: "sol_who_shen_chi" });
    expect(loaded.facts).toEqual(["f_insider"]);
  });

  it("文件损坏时从审计日志重建「已结案」（只取 accepted=true 的 confirmed）", async () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, "deduction"), { recursive: true });
    writeFileSync(path.join(dir, "deduction", "room_b.json"), "{bad json", "utf8");
    const audit = [
      { roomId: "room_b", accepted: true, request: { questionId: "q_who" }, verdict: { kind: "confirmed", solutionId: "sol_who_shen_chi" } },
      { roomId: "room_b", accepted: false, request: { questionId: "q_why" }, verdict: { kind: "confirmed", solutionId: "sol_why_evidence" } },
      { roomId: "room_c", accepted: true, request: { questionId: "q_who" }, verdict: { kind: "confirmed", solutionId: "sol_other" } },
      { roomId: "room_b", accepted: true, request: { questionId: "q_why" }, verdict: { kind: "insufficient" } },
    ];
    writeFileSync(path.join(dir, "deduction-audit.jsonl"), audit.map((r) => JSON.stringify(r)).join("\n"), "utf8");

    const loaded = (await new DeductionStateStore(dir).load("room_b"))!;
    expect(loaded.solved).toEqual({ q_who: "sol_who_shen_chi" });
    expect(loaded.facts).toEqual([]);
  });

  it("没有投影也没有审计文件 → 空投影（不炸）", async () => {
    const loaded = await new DeductionStateStore(tempDir()).load("room_x");
    expect(loaded).toBeUndefined(); // 没有投影 → 让调用方回落 attrs（#164 B5）
  });

  it("不同房间互不影响", async () => {
    const dir = tempDir();
    const store = new DeductionStateStore(dir);
    await store.save("room_a", { solved: { q_who: "sol_who_shen_chi" }, facts: [] });
    await store.save("room_b", { solved: {}, facts: [] });
    expect((await store.load("room_a"))?.solved).toEqual({ q_who: "sol_who_shen_chi" });
    expect(await store.load("room_b")).toEqual({ solved: {}, facts: [] });
  });
});

describe("投影丢失 → 从真实审计记录重建（#164 B3）", () => {
  it("模块产出的 accepted:true 记录（含 roomId）能重建「已结案」", async () => {
    const records: JudgeAuditRecord[] = [];
    setDeductionAuditSink((r) => records.push(r));
    try {
      const state = makeRoom();
      const me = state.entities["plr_self"]!;
      me.attrs["deduction_evidence"] = "e_door_log,e_theft_report,e_shen_chi_file";
      me.attrs["deduction_facts"] = "f_shen_chi";
      const out = await admod.tool!("deduction.accuse", { viaEndpoint: true, question: "q_who", answer: "shen_chi" }, makeCtx({ state }));
      expect(out.ok).toBe(true);

      const accepted = records.filter((r) => r.accepted);
      expect(accepted.length).toBeGreaterThan(0);
      expect(accepted.every((r) => r.roomId === state.room.id)).toBe(true);
      const confirmed = accepted.find((r) => r.verdict.kind === "confirmed");
      expect(confirmed?.verdict).toMatchObject({ solutionId: "sol_who_shen_chi" });

      // 真实审计落盘 → 投影文件损坏 → 重建
      const dir = tempDir();
      mkdirSync(path.join(dir, "deduction"), { recursive: true });
      writeFileSync(path.join(dir, "deduction", `${state.room.id}.json`), "{bad", "utf8");
      writeFileSync(path.join(dir, "deduction-audit.jsonl"), records.map((r) => JSON.stringify(r)).join("\n"), "utf8");

      const loaded = await new DeductionStateStore(dir).load(state.room.id);
      expect(loaded?.solved).toEqual({ q_who: "sol_who_shen_chi" });
    } finally {
      setDeductionAuditSink(() => {});
    }
  });
});
describe("并发写入（#164 B6）", () => {
  it("同房间并发 save 串行执行，最终文件是合法 JSON 且包含最后一次结果", async () => {
    const dir = tempDir();
    const store = new DeductionStateStore(dir);
    await Promise.all([
      store.save("room_conc", { solved: { q_who: "sol_a" }, facts: ["f1"] }),
      store.save("room_conc", { solved: { q_who: "sol_b" }, facts: ["f2"] }),
    ]);
    const loaded = (await store.load("room_conc"))!;
    expect(Object.keys(loaded.solved)).toEqual(["q_who"]);
    expect(["sol_a", "sol_b"]).toContain(loaded.solved.q_who);
    expect(loaded.facts.length).toBeGreaterThan(0);
  });
});