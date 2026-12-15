import { describe, expect, it } from "vitest";
import { StoryApiError, fetchStoryView, type Investigation, type StorySubmit } from "./story-api.ts";
import {
  OperationOwnership, ViewSequence, classifyVerifyError, clearDraftAfter, draftKey, nextVerifyRequest, shouldClearDraft, submitVerify, validateStorySubmit,
  verifyFeedbackText, type DraftSnapshot, type VerifyDraft, type VerifyRequest,
} from "./story-verify.ts";

const baseDraft: VerifyDraft = { roomId: "r1", actorId: "p1", step: "t3", target: "npc_closed_ma", text: "你刷了我的卡吗？" };
const ids = (() => { let n = 0; return () => `id-${++n}`; })();
const investigation = (step = "t3") => ({
  step, completed: 2, total: 15,
  briefing: { identity: "", situation: "", objective: "" },
  current: null, evidence: [], verify: null, endings: [], journal: [],
});

function body(over: Record<string, unknown> = {}): StorySubmit {
  return { investigation: investigation() as never, facts: [], ...over } as StorySubmit;
}

describe("C5 原稿清空时机", () => {
  const base = { investigation: {} as Investigation, facts: [], replay: false };
  it("只有 complete（或 v1 accepted）清原稿", () => {
    expect(clearDraftAfter({ phase: "confirmed", ...base, accepted: true, result: "complete" })).toBe(true);
    expect(clearDraftAfter({ phase: "confirmed", ...base, accepted: false, result: "partial" })).toBe(false);
    expect(clearDraftAfter({ phase: "confirmed", ...base, accepted: false, result: "conflict" })).toBe(false);
    expect(clearDraftAfter({ phase: "confirmed", ...base, accepted: true })).toBe(true);
  });
});

describe("C5 读取顺序", () => {
  it("晚读和写成功让早先 GET 失效；写后新读可落地", () => {
    const seq = new ViewSequence();
    const first = seq.next();
    seq.invalidate();
    expect(seq.isCurrent(first)).toBe(false);
    const afterWrite = seq.next();
    expect(seq.isCurrent(afterWrite)).toBe(true);
    const newer = seq.next();
    expect(seq.isCurrent(afterWrite)).toBe(false);
    expect(seq.isCurrent(newer)).toBe(true);
  });
});

describe("C5 操作所有权（deferred）", () => {
  it("丢弃的 stale complete 响应仍释放本人锁；随后可再次提交", async () => {
    const ops = new OperationOwnership();
    const op = ops.begin()!;
    let step = "t3";
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const task = (async () => {
      try {
        await pending;
        return step === "t3" ? "applied" : "stale";
      } finally {
        if (ops.owns(op)) ops.end(op);
      }
    })();
    step = "t4"; // 权威 GET 已推进步骤
    release();
    await expect(task).resolves.toBe("stale");
    expect(ops.begin()).not.toBeNull();
  });

  it("旧 token 的 finally 不能解开新锁", () => {
    const ops = new OperationOwnership();
    const old = ops.begin()!;
    ops.end(old);
    const fresh = ops.begin()!;
    ops.end(old);
    expect(ops.owns(fresh)).toBe(true);
    ops.end(fresh);
  });
});

describe("C5 清稿快照", () => {
  const request: VerifyRequest = { ...baseDraft, clientTurnId: "id-a" };
  const snap = (over: Partial<DraftSnapshot> = {}): DraftSnapshot => ({
    roomId: "r1", actorId: "p1", step: "t3", target: "npc_closed_ma", text: baseDraft.text, talkingId: "npc_closed_ma", ...over,
  });
  it("正常 complete 推进新步仍清原稿；partial 不清", () => {
    expect(shouldClearDraft(request, snap(), snap({ step: "t4" }), { result: "complete", accepted: true, completedStep: "t4" })).toBe(true);
    expect(shouldClearDraft(request, snap(), snap({ step: "t4" }), { result: "partial", accepted: false, completedStep: "t4" })).toBe(false);
  });
  it("重试 old payload 时点击草稿已是新内容，不清", () => {
    expect(shouldClearDraft(request, snap({ text: "乙" }), snap({ text: "乙" }), { result: "complete", accepted: true, completedStep: "t4" })).toBe(false);
  });
  it("等待时改字/换对象/换房或新步不是服务端返回步，都不清", () => {
    expect(shouldClearDraft(request, snap(), snap({ text: "乙", step: "t4" }), { result: "complete", accepted: true, completedStep: "t4" })).toBe(false);
    expect(shouldClearDraft(request, snap(), snap({ talkingId: "npc_closed_jin", target: "npc_closed_jin", step: "t4" }), { result: "complete", accepted: true, completedStep: "t4" })).toBe(false);
    expect(shouldClearDraft(request, snap(), snap({ step: "t5" }), { result: "complete", accepted: true, completedStep: "t4" })).toBe(false);
    expect(shouldClearDraft(request, snap(), snap({ roomId: "r2" }), { result: "complete", accepted: true, completedStep: "t4" })).toBe(false);
  });
});

describe("C5 GET 视图校验", () => {
  it("坏 GET 不进入视图", async () => {
    const old = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({
      ok: true, roomId: "r1", arcId: "a", step: "t3", route: "r",
      investigation: { step: "t3", current: {} },
    }), { status: 200, headers: { "content-type": "application/json" } });
    try {
      await expect(fetchStoryView("r1")).rejects.toThrow("结构不完整");
    } finally {
      globalThis.fetch = old;
    }
  });
});

describe("C5 操作所有权/双击闸门", () => {
  it("同代第二次 begin 被挡；本人 end 后恢复；旧 token 不能解新锁", () => {
    const ops = new OperationOwnership();
    const a = ops.begin();
    expect(a).not.toBeNull();
    expect(ops.begin()).toBeNull();
    ops.end(a!);
    const b = ops.begin();
    expect(b).not.toBeNull();
    ops.end(a!);
    expect(ops.owns(b!)).toBe(true);
    ops.end(b!);
    expect(ops.begin()).not.toBeNull();
  });
});

describe("C5 核对快照/ID", () => {
  it("新草稿生成新 ID，目标缺省归一", () => {
    const a = nextVerifyRequest(null, { ...baseDraft, target: undefined }, ids);
    expect(a.request.clientTurnId).toBe("id-1");
    expect(a.request.target).toBeUndefined();
    expect(a.request.text).toBe(baseDraft.text);
  });

  it("技术未确认且同一草稿复用完全相同 ID/payload", () => {
    const first = nextVerifyRequest(null, baseDraft, ids);
    const previous = { ...first.attempt, phase: "unconfirmed" as const };
    const retry = nextVerifyRequest(previous, baseDraft, ids);
    expect(retry.attempt).toBe(previous);
    expect(retry.request).toBe(first.request);
    expect(retry.request.clientTurnId).toBe(first.request.clientTurnId);
  });

  it("改文、改目标、换步骤/房间/身份都换新 ID", () => {
    const first = nextVerifyRequest(null, baseDraft, ids);
    const previous = { ...first.attempt, phase: "unconfirmed" as const };
    for (const draft of [
      { ...baseDraft, text: "你进侧门做什么？" },
      { ...baseDraft, target: "npc_closed_jin" },
      { ...baseDraft, step: "t4" },
      { ...baseDraft, roomId: "r2" },
      { ...baseDraft, actorId: "p2" },
    ]) {
      const next = nextVerifyRequest(previous, draft, ids);
      expect(next.request.clientTurnId).not.toBe(first.request.clientTurnId);
    }
  });

  it("已确认后同文再提交用新 ID；草稿 key 区分身份/目标/原文", () => {
    const first = nextVerifyRequest(null, baseDraft, ids);
    const previous = { ...first.attempt, phase: "confirmed" as const };
    const next = nextVerifyRequest(previous, baseDraft, ids);
    expect(next.request.clientTurnId).not.toBe(first.request.clientTurnId);
    expect(draftKey({ ...baseDraft, target: undefined })).not.toBe(draftKey(baseDraft));
    expect(draftKey({ ...baseDraft, actorId: "p2" })).not.toBe(draftKey(baseDraft));
  });
});

describe("C5 成功包校验", () => {
  it("五态：只有 complete 允许 accepted=true；其余四态 accepted=false", () => {
    for (const result of ["complete", "partial", "unchanged", "clarify", "conflict"] as const) {
      const checked = validateStorySubmit(body({ result, accepted: result === "complete" }));
      expect(checked.ok, result).toBe(true);
      if (checked.ok) expect(checked.result).toBe(result);
      const wrong = validateStorySubmit(body({ result, accepted: result !== "complete" }));
      expect(wrong.ok, `${result} wrong accepted`).toBe(false);
    }
  });

  it("v1 无 result 保留 accepted/replay；旧 t3 回执可带 investigation", () => {
    const v1 = validateStorySubmit(body({ accepted: false, replay: true }));
    expect(v1.ok).toBe(true);
    if (v1.ok) { expect(v1.result).toBeUndefined(); expect(v1.replay).toBe(true); expect(v1.accepted).toBe(false); }
  });

  it("真实响应结构不全、缺 accepted 的 verify 成功包必须拒绝", () => {
    expect(validateStorySubmit({ ok: true, investigation: { step: "t3", current: {} }, facts: [], accepted: true, result: "complete" }).ok).toBe(false);
    expect(validateStorySubmit({ investigation: investigation(), facts: [] }).ok).toBe(false);
  });

  it("缺 investigation/facts、未知 result、非布尔 accepted/replay 都按坏包拒绝", () => {
    expect(validateStorySubmit({ facts: [] }).ok).toBe(false);
    expect(validateStorySubmit({ investigation: investigation(), facts: [] , accepted: "yes" }).ok).toBe(false);
    expect(validateStorySubmit(body({ result: "accepted" })).ok).toBe(false);
    expect(validateStorySubmit(body({ replay: "true" })).ok).toBe(false);
    expect(validateStorySubmit({ investigation: { step: "t3" }, facts: [] }).ok).toBe(false);
  });
});

describe("C5 失败分类", () => {
  it("409 不都是一类：忙可重试，前置失败确定失败", () => {
    const busy = classifyVerifyError(new StoryApiError(409, "E_TURN_BUSY", "房间忙", true));
    expect(busy).toMatchObject({ kind: "technical", retryable: true });
    const pre = classifyVerifyError(new StoryApiError(409, "E_PRECONDITION", "步骤已变", false));
    expect(pre).toMatchObject({ kind: "deterministic", retryable: false });
    const unknown409 = classifyVerifyError(new StoryApiError(409, "E_SOMETHING", "未知冲突"));
    expect(unknown409.kind).toBe("deterministic");
  });

  it("5xx/429/网络异常可重试；400/鉴权确定失败", () => {
    expect(classifyVerifyError(new StoryApiError(503, "E_JEV_UNAVAILABLE", "不可用", true))).toMatchObject({ kind: "technical", retryable: true });
    expect(classifyVerifyError(new StoryApiError(429, "E_RATE_LIMITED", "太频繁"))).toMatchObject({ kind: "technical", retryable: true });
    expect(classifyVerifyError(new TypeError("network"))).toMatchObject({ kind: "technical", retryable: true });
    expect(classifyVerifyError(new StoryApiError(400, "E_SCHEMA_INVALID", "坏请求"))).toMatchObject({ kind: "deterministic", retryable: false });
    expect(classifyVerifyError(new StoryApiError(401, "E_UNAUTHORIZED", "未登录"))).toMatchObject({ kind: "deterministic", retryable: false });
  });
});

describe("C5 五态文案", () => {
  it("五态可访问文案中性且不泄露 A/B/X/评分/答案", () => {
    const texts = ["complete", "partial", "unchanged", "clarify", "conflict"].map((result) =>
      verifyFeedbackText({ phase: "confirmed", investigation: investigation() as never, facts: [], result: result as never, accepted: result === "complete", replay: false }));
    const joined = texts.join("\n");
    expect(joined).not.toMatch(/\b[ABX]\b|概率|评分|答案/);
    expect(texts[1]).toContain("部分");
    expect(texts[1]).toContain("继续");
    expect(texts[2]).not.toContain("错误");
    expect(texts[3]).toContain("说清");
    expect(texts[4]).toContain("线索");
  });

  it("replay 标为上次结果；技术失败保留原稿提示；v1 accepted 区分", () => {
    const replay = verifyFeedbackText({ phase: "confirmed", investigation: investigation() as never, facts: [], result: "partial", accepted: false, replay: true });
    expect(replay.startsWith("上次结果：")).toBe(true);
    expect(verifyFeedbackText({ phase: "unconfirmed", error: { kind: "technical", retryable: true, message: "network" } })).toContain("原稿已保留");
    expect(verifyFeedbackText({ phase: "confirmed", investigation: investigation() as never, facts: [], accepted: true, replay: false })).toContain("进度已更新");
    expect(verifyFeedbackText({ phase: "confirmed", investigation: investigation() as never, facts: [], accepted: false, replay: false })).toContain("未通过");
  });
});

describe("C5 submitVerify 真实分类", () => {
  const request: VerifyRequest = { ...baseDraft, clientTurnId: "id-x" };
  it("成功包消费 investigation/facts/result", async () => {
    const out = await submitVerify(request, async () => body({ result: "partial", accepted: false, replay: true }), new AbortController().signal);
    expect(out.phase).toBe("confirmed");
    if (out.phase === "confirmed") { expect(out.result).toBe("partial"); expect(out.replay).toBe(true); }
  });
  it("技术失败 unconfirmed，确定失败 failed，abort inactive", async () => {
    const net = await submitVerify(request, async () => { throw new TypeError("net"); }, new AbortController().signal);
    expect(net.phase).toBe("unconfirmed");
    const pre = await submitVerify(request, async () => { throw new StoryApiError(409, "E_PRECONDITION", "前置"); }, new AbortController().signal);
    expect(pre.phase).toBe("failed");
    const ac = new AbortController(); ac.abort();
    const inactive = await submitVerify(request, async () => { throw new Error("x"); }, ac.signal);
    expect(inactive.phase).toBe("inactive");
  });
});
