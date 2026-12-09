import { describe, expect, it } from "vitest";
import { makeCtx, makeRoom } from "../../../packages/testkit/src/index.ts";
import rest from "./module.ts";

describe("睡觉后的状态恢复", () => {
  it("给体力/专注/饥饿发 attr.delta，不碰时间", () => {
    const out = rest.tool!("rest.sleep", {}, makeCtx({ state: makeRoom(), input: "" }));
    expect(out.ok).toBe(true);
    const keys = out.proposals.map((p) => p.args.key).sort();
    expect(keys).toEqual(["focus", "hunger", "stamina"]);
    expect(out.proposals.every((p) => p.op === "attr.delta" && p.args.entityId === "plr_self")).toBe(true);
  });
  it("未知工具被拒绝", () => {
    const out = rest.tool!("rest.nap", {}, makeCtx({ state: makeRoom(), input: "" }));
    expect(out.ok).toBe(false);
  });
});