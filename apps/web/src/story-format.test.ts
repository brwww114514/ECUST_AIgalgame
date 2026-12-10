import { describe, expect, it } from "vitest";
import {
  applyDetail,
  applyHint,
  beatCode,
  beatDetail,
  blockerText,
  gateCheckLabel,
  gateDisabledText,
  gateReasonText,
  isApplySuccess,
  shortHash,
} from "./story-format.ts";
import { storyGateApplyPath, storyGatePath, storyPath } from "./story-api.ts";
import type { StoryGateResult } from "./story-api.ts";

const hold: StoryGateResult = { ok: true, eligible: false, decision: "hold", reason: "story_step" };

describe("剧情调试提示（固定格式）", () => {
  it("b4_rumor → 进入 b4 成功 / 进入 b4 失败", () => {
    expect(applyHint("b4_rumor", true)).toBe("进入 b4 成功");
    expect(applyHint("b4_rumor", false)).toBe("进入 b4 失败");
  });

  it("applied=true 与 already 都算成功，其他 reason 仍是失败", () => {
    expect(isApplySuccess({ applied: true })).toBe(true);
    expect(isApplySuccess({ applied: false, reason: "already" })).toBe(true);
    expect(isApplySuccess({ applied: false, reason: "hold" })).toBe(false);
    expect(isApplySuccess({ applied: false })).toBe(false);
    expect(isApplySuccess({ applied: false, reason: "schema" })).toBe(false);
  });

  it("already 的小字是“已写入，无需重复”；真写入不补小字", () => {
    expect(applyDetail({ applied: false, reason: "already" })).toBe("已写入，无需重复");
    expect(applyDetail({ applied: true })).toBeUndefined();
    expect(applyDetail({ applied: false, reason: "schema" })).toContain("格式异常");
  });

  it("beatCode 只取节点前缀；空值有兜底", () => {
    expect(beatCode("b4_rumor")).toBe("b4");
    expect(beatCode("b4")).toBe("b4");
    expect(beatCode("")).toBe("剧情");
    expect(beatCode(null)).toBe("剧情");
  });
});

describe("剧情说明回退（不硬编码剧情文本）", () => {
  it("有 brief 时原样展示", () => {
    expect(beatDetail({ id: "b2_seal", act: 1, brief: "门上的封条。" }, "b2_seal")).toBe("门上的封条。");
  });

  it("JSON 缺 brief：按 id/幕/地点回退，并说明缺字段", () => {
    const text = beatDetail({ id: "b2_seal", act: 1, where: "loc_lab" }, "b2_seal");
    expect(text).toContain("b2_seal");
    expect(text).toContain("第 1 幕");
    expect(text).toContain("loc_lab");
    expect(text).toContain("未提供 brief");
  });

  it("未开局 / 已结算 / 找不到节点都有可读提示", () => {
    expect(beatDetail(null, "")).toContain("尚未开局");
    expect(beatDetail(null, "end")).toContain("已结算");
    expect(beatDetail(null, "end_end_a")).toContain("已结算");
    expect(beatDetail(null, "b9_missing")).toContain("b9_missing");
  });
});

describe("gate 结果展示", () => {
  it("检查结果按 ok/eligible/decision 三态归类", () => {
    expect(gateCheckLabel(hold)).toBe("当前不满足推进条件");
    expect(gateCheckLabel({ ...hold, eligible: true })).toBe("判定暂不推进（hold）");
    expect(gateCheckLabel({ ...hold, eligible: true, decision: "advance" })).toBe("满足推进条件（可推进）");
    expect(gateCheckLabel({ ...hold, ok: false })).toContain("检查失败");
  });

  it("reason/blockers 有人话；未知值原样透出", () => {
    expect(gateReasonText("story_step")).toBe("当前剧情节点还不是推进门节点");
    expect(gateReasonText("location")).toContain("场景");
    expect(gateReasonText("no_key")).toContain("OPENROUTER_API_KEY");
    expect(gateReasonText("something_new")).toContain("something_new");
    expect(gateReasonText(undefined)).toBe("—");
    expect(blockerText("bad_faith")).toContain("负信");
    expect(blockerText("x_code")).toBe("x_code");
  });

  it("flag 关闭给出具体环境变量提示；全开为 null", () => {
    expect(gateDisabledText({ gate: false, apply: false })).toContain("GALGAME_STORY_GATE=1");
    expect(gateDisabledText({ gate: true, apply: false })).toContain("GALGAME_STORY_GATE_APPLY=1");
    expect(gateDisabledText({ gate: true, apply: true })).toBeNull();
  });

  it("contextHash 只展示前缀", () => {
    expect(shortHash("0123456789abcdef")).toBe("0123456789ab");
    expect(shortHash(undefined)).toBe("—");
  });
});

describe("剧情端点路径", () => {
  it("只读视图与两个 gate 端点不串路径，roomId 正确编码", () => {
    expect(storyPath("room_1")).toBe("/api/v1/rooms/room_1/story");
    expect(storyPath("room 1")).toBe("/api/v1/rooms/room%201/story");
    expect(storyGatePath("room_1")).toBe("/api/v1/rooms/room_1/story/gate");
    expect(storyGateApplyPath("room_1")).toBe("/api/v1/rooms/room_1/story/gate/apply");
  });
});
