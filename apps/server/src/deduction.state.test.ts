/**
 * 推理运行时投影（A5）：保存/读取/从审计日志重建。
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DeductionStateStore } from "./deduction.state.ts";

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), "deduction-state-"));
}

describe("DeductionStateStore", () => {
  it("保存后能被新实例读回（跨重启）", async () => {
    const dir = tempDir();
    await new DeductionStateStore(dir).save("room_a", { solved: { q_who: "sol_who_shen_chi" }, facts: ["f_insider"] });

    const restarted = new DeductionStateStore(dir);
    const loaded = await restarted.load("room_a");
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

    const loaded = await new DeductionStateStore(dir).load("room_b");
    expect(loaded.solved).toEqual({ q_who: "sol_who_shen_chi" });
    expect(loaded.facts).toEqual([]);
  });

  it("没有投影也没有审计文件 → 空投影（不炸）", async () => {
    const loaded = await new DeductionStateStore(tempDir()).load("room_x");
    expect(loaded).toEqual({ solved: {}, facts: [] });
  });

  it("不同房间互不影响", async () => {
    const dir = tempDir();
    const store = new DeductionStateStore(dir);
    await store.save("room_a", { solved: { q_who: "sol_who_shen_chi" }, facts: [] });
    await store.save("room_b", { solved: {}, facts: [] });
    expect((await store.load("room_a")).solved).toEqual({ q_who: "sol_who_shen_chi" });
    expect((await store.load("room_b")).solved).toEqual({});
  });
});
