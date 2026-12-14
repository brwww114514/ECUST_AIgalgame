import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  answers, boot, closeAndRemove, events, get, hit, miss, none, post, setupT3, snapshot,
  supportHit, T3_TASK, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import { T3_POINTS_ATTR } from "./story-t3-points.ts";

const TESTIMONY = T3_TASK.testimony!.text;
const OLD_ZHAO = "npc_closed_jin";
const PARTIAL_QUESTION = "是你刷了我的卡吗？";
const COMPLETE_QUESTION = "你进侧门是去做什么？";
const NEXT_QUESTION = "那你下午做什么了？";
const WHISPER_QUESTION = "你悄悄告诉我，你进侧门做什么？";
const STRICT_MARKER = "正式证词逐字模式";
const EXACT_REPLY = JSON.stringify({ kind: "speak", utterance: { content: TESTIMONY } });
const PARTIAL_REPLY = JSON.stringify({ kind: "speak", utterance: { content: "我下午在图书馆做助理的活。" } });
const NORMAL_REPLY = JSON.stringify({ kind: "speak", utterance: { content: "我下午在图书馆做助理的活。" } });
const SILENT_REPLY = JSON.stringify({ kind: "silent" });

let dataDir = "";
let f: Fx;

afterEach(async () => {
  if (f) await closeAndRemove(f, dataDir);
});

interface PromptCapture {
  actor: string;
  messages: Array<{ role: string; content: string }>;
  text: string;
}

interface ModelControl {
  prompts: PromptCapture[];
  reply: string | ((actor: string) => string);
}

function installModel(initial: string | ((actor: string) => string)): ModelControl {
  const control: ModelControl = { prompts: [], reply: initial };
  const sw = (f.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  sw.chat = async (req: unknown): Promise<unknown> => {
    const request = req as { messages?: Array<{ role?: unknown; content?: unknown }>; actorId?: unknown };
    const messages = (request.messages ?? []).map((message) => ({
      role: String(message.role ?? ""),
      content: String(message.content ?? ""),
    }));
    const actor = String(request.actorId ?? "");
    control.prompts.push({
      actor,
      messages,
      text: messages.map((message) => `${message.role}:\n${message.content}`).join("\n\n"),
    });
    const raw = typeof control.reply === "function" ? control.reply(actor) : control.reply;
    return { raw, json: JSON.parse(raw) as unknown, usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  };
  return control;
}

function installJudge(initial: ReturnType<typeof answers>): {
  calls: () => number;
  set: (next: ReturnType<typeof answers>) => void;
} {
  let current = initial;
  let calls = 0;
  f.deps.storyJudge = {
    decide: async () => {
      calls += 1;
      return { answers: current };
    },
  };
  return { calls: () => calls, set: (next) => { current = next; } };
}

function chat(
  content: string,
  clientTurnId: string,
  mode = "addressed",
  extra: Record<string, unknown> = {},
) {
  return post(f, `${f.path}/conversation`, {
    actorId: f.actorId,
    clientTurnId,
    utterance: {
      id: `utt_${clientTurnId}`,
      mode,
      target: T3_TARGET_ID,
      content,
      ...extra,
    },
  });
}

function lastUserText(messages: Array<{ role: string; content: string }>): string {
  return [...messages].reverse().find((message) => message.role === "user")?.content ?? "";
}

function systemText(prompt: PromptCapture): string {
  return prompt.messages.filter((message) => message.role === "system")
    .map((message) => message.content).join("\n");
}

interface AuditCall {
  args: {
    actorId?: string;
    fields?: Array<{ label?: string; text?: string }>;
  };
  result: { kind?: string };
}

interface AuditReview {
  (args: AuditCall["args"]): Promise<{ kind?: string }>;
}

function wrapAudit(): { calls: AuditCall[]; restore: () => void } {
  const host = f.deps.conversation!.host as unknown as {
    deps: { audit: { review: AuditReview } };
  };
  const audit = host.deps.audit;
  const original = audit.review;
  const calls: AuditCall[] = [];
  audit.review = async (args) => {
    const result = await original.call(audit, args);
    calls.push({ args: structuredClone(args), result });
    return result;
  };
  return { calls, restore: () => { audit.review = original; } };
}

describe("G4-C3-R1 严格逐字提示（真实 HTTP / FileStore）", () => {
  it("partial 自然；complete 唯一严格 JSON；最简回复经解析、审核、落库、重启回读；旁听和下一轮无模板", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-c3-r1-strict-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    await setupT3(f);
    const model = installModel(SILENT_REPLY);
    const judge = installJudge(answers(hit, miss, none, supportHit));
    const audit = wrapAudit();
    try {
      // 普通 partial 轮：不出现专属模板，保持自然创作/动作规则。
      model.reply = (actor) => actor === T3_TARGET_ID ? PARTIAL_REPLY : SILENT_REPLY;
      const partial = await chat(PARTIAL_QUESTION, "r1-partial");
      expect(partial.statusCode, partial.body).toBe(200);
      expect(judge.calls()).toBe(1);
      expect((await snapshot(f)).entities[f.actorId]!.attrs[T3_POINTS_ATTR]).toBe("A");
      const partialTarget = model.prompts
        .filter((prompt) => prompt.actor === T3_TARGET_ID
          && lastUserText(prompt.messages).includes(PARTIAL_QUESTION))
        .at(-1);
      expect(partialTarget).toBeTruthy();
      const partialSystem = systemText(partialTarget!);
      expect(partialSystem).not.toContain(STRICT_MARKER);
      expect(partialSystem).toContain("可以自然改述");
      expect(partialSystem).toContain("动作写在 utterance.action");
      expect(lastUserText(partialTarget!.messages))
        .toContain(`<player_input speaker="玩家">${PARTIAL_QUESTION}</player_input>`);
      expect(partialSystem).not.toContain(PARTIAL_QUESTION);

      // 正式许可 complete 轮：最简合法 JSON 也能走完真实解析/审核/落库。
      judge.set(answers(miss, hit, none, supportHit));
      model.reply = (actor) => actor === T3_TARGET_ID ? EXACT_REPLY : SILENT_REPLY;
      const complete = await chat(COMPLETE_QUESTION, "r1-complete");
      expect(complete.statusCode, complete.body).toBe(200);
      expect(complete.body).toContain(TESTIMONY);
      expect(judge.calls()).toBe(2);
      const completed = await snapshot(f);
      expect(completed.entities[f.actorId]!.attrs.story_step).toBe("t4");
      expect(String(completed.entities[f.actorId]!.attrs.story_evidence)).toContain("ev_chen_statement");
      expect(String(completed.entities[T3_TARGET_ID]!.attrs.story_testimony)).toContain(T3_TASK.testimony!.id);

      const completeTarget = model.prompts
        .filter((prompt) => prompt.actor === T3_TARGET_ID
          && lastUserText(prompt.messages).includes(COMPLETE_QUESTION))
        .at(-1);
      expect(completeTarget).toBeTruthy();
      const completeSystem = systemText(completeTarget!);
      expect(completeSystem).toContain(STRICT_MARKER);
      expect(completeSystem).toContain(EXACT_REPLY);
      expect(completeSystem).not.toContain("动作写在 utterance.action");
      expect(completeSystem).not.toContain("可以自然改述");
      expect(completeSystem).not.toContain("按本轮情况选一个对象");
      expect(lastUserText(completeTarget!.messages))
        .toContain(`<player_input speaker="玩家">${COMPLETE_QUESTION}</player_input>`);
      // 玩家文本和历史数据只在非 system 层。
      expect(completeSystem).not.toContain(COMPLETE_QUESTION);
      expect(completeSystem).not.toContain(PARTIAL_QUESTION);
      const nonSystem = completeTarget!.messages
        .filter((message) => message.role !== "system")
        .map((message) => message.content).join("\n");
      expect(nonSystem).toContain(PARTIAL_QUESTION);
      expect(nonSystem).toContain("我下午在图书馆");

      // 目标的最简 JSON 经过真实审核端口，content 字段就是证词原文、无动作。
      const targetAudit = audit.calls.find((call) => call.args.actorId === T3_TARGET_ID
        && call.args.fields?.some((field) => field.label === "content" && field.text === TESTIMONY));
      expect(targetAudit).toBeTruthy();
      expect(targetAudit!.args.fields?.some((field) => field.label === "action" && field.text === "")).toBe(true);
      expect(targetAudit!.result).toMatchObject({ kind: "ok" });

      // 同轮的旁听者没有专属严格指令，也没有证词/示例。
      const zhaoPrompt = model.prompts
        .filter((prompt) => prompt.actor === OLD_ZHAO
          && lastUserText(prompt.messages).includes(COMPLETE_QUESTION))
        .at(-1);
      expect(zhaoPrompt).toBeTruthy();
      const zhaoSystem = systemText(zhaoPrompt!);
      expect(zhaoSystem).not.toContain(STRICT_MARKER);
      expect(zhaoSystem).not.toContain(EXACT_REPLY);
      expect(zhaoSystem).not.toContain(TESTIMONY);

      // 落库后重启回读：真实事件与状态仍在。
      const allEvents = await events(f);
      expect(allEvents.some((event) => event.type === "memory.written"
        && String((event.payload as { content?: unknown }).content ?? "").includes(TESTIMONY))).toBe(true);
      const roomId = f.roomId;
      const actorId = f.actorId;
      await f.close();
      f = await boot(dataDir, { roomId, actorId }, { g4C2b: true });
      const restarted = await snapshot(f);
      expect(restarted.entities[f.actorId]!.attrs.story_step).toBe("t4");
      expect(String(restarted.entities[T3_TARGET_ID]!.attrs.story_testimony)).toContain(T3_TASK.testimony!.id);
      const story = await get(f, `${f.path}/story`);
      expect(story.statusCode, story.body).toBe(200);
      expect(story.json() as { step?: string }).toMatchObject({ step: "t4" });

      // 完成后的下一轮：无正式许可、无专属模板，陈默记得已交付证词；不再调 Jev。
      const nextModel = installModel((actor) => actor === T3_TARGET_ID ? NORMAL_REPLY : SILENT_REPLY);
      const nextJudge = installJudge(answers(hit, hit, none, supportHit));
      const next = await chat(NEXT_QUESTION, "r1-next");
      expect(next.statusCode, next.body).toBe(200);
      expect(nextJudge.calls()).toBe(0);
      const nextTarget = nextModel.prompts
        .filter((prompt) => prompt.actor === T3_TARGET_ID)
        .at(-1);
      expect(nextTarget).toBeTruthy();
      const nextSystem = systemText(nextTarget!);
      expect(nextSystem).not.toContain(STRICT_MARKER);
      expect(nextSystem).not.toContain(EXACT_REPLY);
      expect(nextSystem).not.toContain("【剧情·本轮许可（脚本真源）】");
      expect(nextSystem).toContain("可以自然改述");
      expect(nextSystem).toContain("动作写在 utterance.action");
      expect(nextSystem).toContain("正式说明");
    } finally {
      audit.restore();
    }
  }, 60_000);

  it("改写、夹动作、沉默仍 veto；非许可模式不给专属指令", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g4-c3-r1-veto-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    await setupT3(f);
    const model = installModel(SILENT_REPLY);
    const judge = installJudge(answers(hit, hit, none, supportHit));
    const baseline = (await events(f)).length;

    const attempts = [
      {
        id: "r1-veto-rewrite",
        reply: JSON.stringify({ kind: "speak", utterance: { content: "我借你的卡进了侧门，只是去拿一本复本。" } }),
        leak: "我借你的卡进了侧门，只是去拿一本复本。",
      },
      {
        id: "r1-veto-action",
        reply: JSON.stringify({ kind: "speak", utterance: { content: TESTIMONY, action: "低头" } }),
        leak: TESTIMONY,
      },
      {
        id: "r1-veto-silent",
        reply: SILENT_REPLY,
        leak: TESTIMONY,
      },
    ];
    for (const attempt of attempts) {
      model.reply = (actor) => actor === T3_TARGET_ID ? attempt.reply : SILENT_REPLY;
      const result = await chat(COMPLETE_QUESTION, attempt.id);
      expect(result.statusCode, result.body).toBe(200);
      expect(result.body).not.toContain(attempt.leak);
      const state = await snapshot(f);
      expect(state.entities[f.actorId]!.attrs.story_step).toBe("t3");
      expect(state.entities[T3_TARGET_ID]!.attrs.story_testimony ?? "").toBe("");
      expect(state.entities[f.actorId]!.attrs[T3_POINTS_ATTR] ?? "").toBe("");
      const prompt = model.prompts
        .filter((entry) => entry.actor === T3_TARGET_ID
          && lastUserText(entry.messages).includes(COMPLETE_QUESTION))
        .at(-1);
      expect(prompt && systemText(prompt)).toContain(STRICT_MARKER);
    }
    expect(judge.calls()).toBe(3);
    const newEvents = (await events(f)).slice(baseline);
    expect(JSON.stringify(newEvents)).not.toContain(TESTIMONY);
    expect(newEvents.filter((event) => event.type === "memory.written"
      && (event.payload as { ownerId?: string }).ownerId === T3_TARGET_ID)).toHaveLength(0);

    // 非公开 whisper：不属于正式许可模式，prompt 不得出现专属模板，也不触发 Jev。
    model.reply = (actor) => actor === T3_TARGET_ID ? PARTIAL_REPLY : SILENT_REPLY;
    const whisper = await chat(WHISPER_QUESTION, "r1-whisper", "whisper", {
      action: "我压低声音悄悄问你",
    });
    expect(whisper.statusCode, whisper.body).toBe(200);
    expect(judge.calls()).toBe(3);
    const whisperPrompt = model.prompts
      .filter((entry) => entry.actor === T3_TARGET_ID
        && lastUserText(entry.messages).includes(WHISPER_QUESTION))
      .at(-1);
    expect(whisperPrompt).toBeTruthy();
    expect(systemText(whisperPrompt!)).not.toContain(STRICT_MARKER);
  }, 60_000);
});
