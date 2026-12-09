/**
 * rest —— 睡觉的收尾动作（P1，契约 3.13.0）。
 *
 * 时钟推进由服务端 /rest/sleep 端点通过 map.tick（cause=tick，合法）完成；
 * 本模块只负责"醒来后的状态恢复"，只产 Proposal、不碰时间。
 */
import type { Module, ModuleOutcome, Proposal } from "../../../packages/shared/src/contract/types.ts";

const BY = "mod.rest";
const RECOVER = { stamina: 60, focus: 40, hunger: 20 } as const;

const restModule: Module = {
  init() {},
  tool(name, _args, ctx): ModuleOutcome {
    if (name !== "rest.sleep") return { ok: false, proposals: [], error: { code: "E_TOOL_UNKNOWN", message: name } };
    const proposals: Proposal[] = Object.entries(RECOVER).map(([key, delta]) => ({
      op: "attr.delta",
      args: { entityId: ctx.actorId, key, delta },
      reason: "睡了一觉，恢复状态",
      by: BY,
    }));
    return { ok: true, proposals, facts: ["你睡了一觉，天亮了。体力与专注恢复了一些。"] };
  },
};

export default restModule;