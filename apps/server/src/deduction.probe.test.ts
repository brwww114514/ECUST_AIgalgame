/**
 * 真实链路探针（AGENTS §12.2）：端点路径**绝不写答案 attrs**，旧档通过只读迁移进入投影。
 *
 * 自检发现的回归点：`DeductionService` 只在已有投影时才传 `caseState`，新游戏/旧档的
 * 首次指控会走模块 legacy 分支把 `deduction_solved`（含 solutionId）写回 attrs，
 * `/state` 又能读到答案。本测试用真 store + 真 ModuleHost + 真 Arbiter 锁死该行为。
 */
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Envelope } from "@galgame/shared";
import { makeRoom } from "@galgame/testkit";
import { DefaultArbiter, FileStore, JsonRegistry, ModuleHost } from "../../../packages/engine/src/index.ts";
import { DeductionService } from "./deduction.service.ts";
import { DeductionStateStore } from "./deduction.state.ts";

vi.mock("../../../content/deduction/active.json", async () => ({ default: {
  case: (await import("../../../content/modules/deduction/test-fixtures/case.json")).default,
  plots: (await import("../../../content/modules/deduction/test-fixtures/plots.json")).default.plots,
} }));

const CONTENT = fileURLToPath(new URL("../../../content", import.meta.url));
const ROOM = "room_probe";

/** 用 testkit 的标准房间实体（含 NPC）铺种子：作者线 plot.upsert 的演员必须存在 */
function seed(attrs: Record<string, string>): Envelope[] {
  const room = makeRoom();
  const entities = Object.values(room.entities);
  // 作者线还要 npc_bai / npc_yan（真实房间由 content/world 铺好；这里补最小实体）
  const base = entities[0]!;
  for (const id of ["npc_bai", "npc_yan"]) {
    if (entities.some((e) => e.id === id)) continue;
    entities.push({ ...base, id, kind: "npc", name: id, attrs: {} });
  }
  entities.find((e) => e.id === "plr_self")!.attrs = attrs;
  return entities.map((entity, i) => ({
    v: 1,
    id: `evt_${i + 1}`,
    roomId: ROOM,
    seq: i + 1,
    ts: 1,
    actorId: "system",
    type: "entity.created",
    payload: { entity },
  }));
}

describe("端点路径不写答案 attrs（真实链路）", () => {
  it("新游戏 + 旧档混合：首次指控把旧档结案迁进投影，EventLog 里没有 deduction_solved/verdict", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "deduction-probe-"));
    const dataDir = path.join(dir, "data");
    const store = new FileStore(path.join(dataDir, "rooms"));
    await store.load(ROOM);
    // 旧档：q_why 已结案（legacy 字符串写法），证据/结论齐到能结 q_who
    store.append(
      ROOM,
      seed({
        deduction_evidence: "e_door_log,e_theft_report,e_operator_a_file",
        deduction_facts: "f_operator_a",
        deduction_solved: "q_why:sol_why_record",
      }),
    );
    await store.flush(ROOM);

    const registry = new JsonRegistry(undefined, path.join(CONTENT, "registry"));
    await registry.reload();
    const arbiter = new DefaultArbiter({ store, registry });
    const modules = new ModuleHost({ dir: path.join(CONTENT, "modules") });
    await modules.load();

      // 模型判定会抛错 → judge 守门自动回落规则判定（证明链路可用且不依赖真实模型）
      const service = new DeductionService({
        store,
        arbiter,
        registry,
        modules,
        llm: { async chat() { throw new Error("不应调模型"); } },
        dataDir,
      });
      const result = await service.run(ROOM, "accuse", { question: "q_who", answer: "operator_a" });
      if (!result.ok) throw new Error(`PROBE_RESULT ${JSON.stringify(result)}`);
      await store.flush(ROOM);

      const events = await store.events(ROOM, 1);
      const answerKeys = new Set(["deduction_solved", "deduction_verdict", "deduction_facts"]);
      const leaked = events.filter(
        (e) => e.type === "attr.changed" && answerKeys.has((e.payload as { key?: string }).key ?? ""),
      );
      expect(leaked).toHaveLength(0);

      // 旧档迁移 + 本次结案都在投影里
      const projection = await new DeductionStateStore(dataDir).load(ROOM, "plr_self");
      expect(projection?.solved).toMatchObject({ q_who: "sol_who_operator_a", q_why: "sol_why_record" });

      // 第二次调用读到投影（不再依赖 attrs）
      const board = await service.run(ROOM, "board", {});
      if (!board.ok) throw new Error(`BOARD ${JSON.stringify(board)}`);
      expect(board.board ?? "").toContain("q_who");
  });
});
