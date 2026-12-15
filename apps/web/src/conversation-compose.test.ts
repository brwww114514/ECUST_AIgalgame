import { describe, expect, it } from "vitest";
import type { UtteranceModeInfo } from "./conversation-api.ts";
import {
  decideCandidateActivation,
  modeAfterNpcPick,
  modeAfterSceneChange,
  resolveComposer,
  targetIsUsable,
} from "./conversation-compose.ts";

const MODES: UtteranceModeInfo[] = [
  { id: "broadcast", label: "公开说", requiresTarget: false, requiresAction: false, contentless: false, targetPresence: "present" },
  { id: "addressed", label: "对某人说", requiresTarget: true, requiresAction: false, contentless: false, targetPresence: "present" },
  { id: "whisper", label: "悄悄话", requiresTarget: true, requiresAction: true, contentless: false, targetPresence: "present" },
  { id: "signal", label: "不动声色", requiresTarget: true, requiresAction: true, contentless: true, targetPresence: "present" },
  { id: "dm", label: "私信", requiresTarget: true, requiresAction: false, contentless: false, targetPresence: "any" },
];

const NPC = { id: "npc_a", name: "甲" };
const PRESENT = { presentIds: ["plr", "npc_a"], nearbyIds: ["npc_a"] };

function compose(over: Partial<Parameters<typeof resolveComposer>[0]> = {}) {
  return resolveComposer({
    modes: MODES,
    mode: "addressed",
    content: "你下午去了哪里？",
    action: "",
    selected: NPC,
    presence: PRESENT,
    ...over,
  });
}

describe("点选 NPC 后的有效说话方式", () => {
  it("未显式选方式时，主动点选在场 NPC 自然落到 publicly addressed", () => {
    expect(modeAfterNpcPick("broadcast", false, MODES)).toBe("addressed");
    expect(modeAfterNpcPick("addressed", false, MODES)).toBe("addressed");
  });

  it("显式私语、私信、广播都不被点选默默改掉", () => {
    expect(modeAfterNpcPick("whisper", true, MODES)).toBe("whisper");
    expect(modeAfterNpcPick("dm", true, MODES)).toBe("dm");
    expect(modeAfterNpcPick("broadcast", true, MODES)).toBe("broadcast");
  });

  it("服务端没有 addressed 时保持当前方式，不硬编码", () => {
    const modes = MODES.filter((mode) => mode.id !== "addressed");
    expect(modeAfterNpcPick("broadcast", false, modes)).toBe("broadcast");
  });

  it("离开场景只回收自动切出的 addressed，显式方式保留", () => {
    expect(modeAfterSceneChange("addressed", false, MODES)).toBe("broadcast");
    expect(modeAfterSceneChange("broadcast", false, MODES)).toBeNull();
    expect(modeAfterSceneChange("addressed", true, MODES)).toBeNull();
    expect(modeAfterSceneChange("whisper", false, MODES)).toBeNull();
  });
});

describe("有效对象与草稿形状", () => {
  it("真实 addressed + 单字符串目标；内容与动作按方式组装", () => {
    const out = compose();
    expect(out.draft).toEqual({ mode: "addressed", target: "npc_a", content: "你下午去了哪里？" });
    expect(out.target).toEqual(NPC);
    expect(typeof out.draft.target).toBe("string");
    expect(out.validation.ok).toBe(true);
  });

  it("仅靠近不算点名：没有主动选中对象时不带 target", () => {
    const out = compose({ selected: null });
    expect(out.target).toBeUndefined();
    expect(out.draft.target).toBeUndefined();
    expect(out.validation.ok).toBe(false);
  });

  it("对象不在场/只靠近但未选中/离场或切房后旧对象一律不算有效对象", () => {
    expect(targetIsUsable(NPC, { presentIds: null, nearbyIds: ["npc_a"] })).toBe(true);
    expect(targetIsUsable(NPC, { presentIds: ["plr"], nearbyIds: ["npc_a"] })).toBe(false);
    expect(targetIsUsable(NPC, { presentIds: ["plr", "npc_a"], nearbyIds: [] })).toBe(false);
    const gone = compose({ selected: NPC, presence: { presentIds: ["plr", "npc_b"], nearbyIds: ["npc_b"] } });
    expect(gone.target).toBeUndefined();
    expect(gone.draft.target).toBeUndefined();
    expect(gone.validation.ok).toBe(false);
  });

  it("显式广播保留广播，不带当前对话对象", () => {
    const out = compose({ mode: "broadcast", selected: NPC });
    expect(out.draft).toEqual({ mode: "broadcast", content: "你下午去了哪里？" });
    expect(out.target).toBeUndefined();
    expect(out.validation.ok).toBe(true);
  });

  it("显式私语/私信保留方式与目标；私语仍需动作", () => {
    const whisper = compose({ mode: "whisper", action: "凑近压低声音" });
    expect(whisper.draft.mode).toBe("whisper");
    expect(whisper.draft.target).toBe("npc_a");
    expect(whisper.draft.action).toBe("凑近压低声音");
    expect(whisper.validation.ok).toBe(true);
    expect(compose({ mode: "whisper" }).validation.ok).toBe(false);

    const dm = compose({ mode: "dm" });
    expect(dm.draft.mode).toBe("dm");
    expect(dm.draft.target).toBe("npc_a");
    expect(dm.validation.ok).toBe(true);
  });

  it("私信按服务端 targetPresence=any 保留已显式选中的离场目标，不转公开", () => {
    const out = compose({
      mode: "dm",
      selected: NPC,
      presence: { presentIds: ["plr"], nearbyIds: [] },
    });
    expect(out.draft).toEqual({ mode: "dm", target: "npc_a", content: "你下午去了哪里？" });
    expect(out.target).toEqual(NPC);
    expect(out.validation.ok).toBe(true);
  });

  it("contentless 方式不发送正文，但仍要有目标和动作", () => {
    const out = compose({ mode: "signal", content: "会被丢掉", action: "目光扫过桌面" });
    expect(out.draft).toEqual({ mode: "signal", target: "npc_a", action: "目光扫过桌面" });
    expect(out.validation.ok).toBe(true);
    expect(compose({ mode: "signal" }).validation.ok).toBe(false);
  });
});

describe("候选行动不把场景行动误当点名", () => {
  it("talk 候选只指向自身 actorId；action/move 不继承任何当前对象", () => {
    expect(decideCandidateActivation({ kind: "talk", actorId: "npc_a" }, () => "甲"))
      .toEqual({ kind: "select", target: { id: "npc_a", name: "甲" } });
    expect(decideCandidateActivation({ kind: "talk" }, () => "甲")).toEqual({ kind: "ignore" });
    expect(decideCandidateActivation({ kind: "action", actorId: "npc_a" }, () => "甲"))
      .toEqual({ kind: "send", target: null });
    expect(decideCandidateActivation({ kind: "move" }, () => "甲"))
      .toEqual({ kind: "send", target: null });
  });
});
