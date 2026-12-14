/**
 * G5a-2 t4/t5/t6 真实 HTTP 测试夹具。
 *
 * 复用 g3.2b-c1-fixture 的真实 createApp/registerRoutes/FileStore；只注入模型/Jev 端口。
 */
import { expect } from "vitest";
import { answers, hit, inspect, move, none, post, supportHit, verify, type Fx } from "./closed-stacks-g3.2b-c1-fixture.ts";
import { AUTO_ATTEMPT_ATTR, decodeAutoAttemptRecord } from "./story-t3-auto-attempt.ts";
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";

export const LIN = "npc_closed_lin";
export const MA = "npc_closed_ma";
export const BAI = "npc_closed_bai";
export const YAN = "npc_closed_yan";

export const T12_ACCEPT = {
  verdict: { type: "choice", choice: "accept", probabilities: { accept: 1, reject: 0 } },
  complete: { type: "noul", noul: 1 },
};
export const T12_REJECT = {
  verdict: { type: "choice", choice: "reject", probabilities: { accept: 0, reject: 1 } },
  complete: { type: "noul", noul: 0 },
};
export const T12_INCOMPLETE = {
  verdict: { type: "choice", choice: "accept", probabilities: { accept: 1, reject: 0 } },
  complete: { type: "noul", noul: 0 },
};
export const T5_TEXT = "你配过闭架库钥匙吗？部门钥匙使用会登记吗？";
export const T3_COMPLETE = answers(hit, hit, none, supportHit) as unknown as Record<string, unknown>;
export const BAD_T12_PACKS: Array<[string, unknown]> = [
  ["概率非数字", { verdict: { choice: "accept", probabilities: { accept: "bad", reject: 1 } }, complete: { noul: 1 } }],
  ["概率与 complete 越界", { verdict: { choice: "accept", probabilities: { accept: 1.5, reject: 1 } }, complete: { noul: 2 } }],
  ["缺 reject 概率", { verdict: { choice: "accept", probabilities: { accept: 1 } }, complete: { noul: 1 } }],
  ["裸字符串/裸数字", { verdict: "accept", complete: 1 }],
];

export type Reply = { kind: "speak"; content: string } | { kind: "silent" };

export function installModel(f: Fx, rules: Record<string, Reply>): {
  prompts: Array<{ actor: string; text: string }>;
  rules: Record<string, Reply>;
} {
  const prompts: Array<{ actor: string; text: string }> = [];
  const sw = (f.deps.settings as unknown as { sw: { chat: (req: unknown) => Promise<unknown> } }).sw;
  sw.chat = async (req: unknown): Promise<unknown> => {
    const messages = (req as { messages?: Array<{ role: string; content: string }> }).messages ?? [];
    const text = messages.map((message) => `${message.role}:\n${message.content}`).join("\n\n");
    const actor = String((req as { actorId?: unknown }).actorId ?? "");
    prompts.push({ actor, text });
    const reply = rules[actor] ?? { kind: "silent" as const };
    const speak = reply.kind === "speak" && actor.startsWith("npc_");
    const utterance = speak ? {
      mode: "addressed", speaker: actor, target: "林晓", content: reply.kind === "speak" ? reply.content : "",
    } : undefined;
    const raw = JSON.stringify({ kind: speak ? "speak" : "silent", ...(utterance ? { utterance } : {}) });
    return {
      raw, json: JSON.parse(raw),
      usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0,
    };
  };
  return { prompts, rules };
}

export function installJudge(
  f: Fx,
  handler?: (state: Record<string, unknown>, questions: Record<string, unknown>, call: number) => unknown,
): {
  calls: () => number;
  states: () => Record<string, unknown>[];
  questions: () => Record<string, unknown>[];
  setError: (error: unknown | undefined) => void;
} {
  let calls = 0;
  let failure: unknown;
  const states: Record<string, unknown>[] = [];
  const asked: Record<string, unknown>[] = [];
  f.deps.storyJudge = {
    decide: async (state: Record<string, unknown>, questions: Record<string, unknown>) => {
      calls += 1;
      states.push(structuredClone(state));
      asked.push(structuredClone(questions));
      if (failure !== undefined) throw failure;
      const result = handler ? handler(state, questions, calls)
        : Object.prototype.hasOwnProperty.call(questions, "verdict")
          ? T12_ACCEPT
          : T3_COMPLETE;
      return { answers: (result === undefined ? T12_ACCEPT : result) as Record<string, unknown> };
    },
  };
  return {
    calls: () => calls,
    states: () => states,
    questions: () => asked,
    setError: (error) => { failure = error; },
  };
}

export function chat(
  f: Fx,
  content: string,
  clientTurnId: string,
  opts: { target?: string | null; mode?: string } = {},
) {
  const mode = opts.mode ?? "addressed";
  const target = opts.target === undefined ? BAI : opts.target;
  return post(f, `${f.path}/conversation`, {
    actorId: f.actorId,
    clientTurnId,
    utterance: { id: `utt_${clientTurnId}`, mode, ...(target === null ? {} : { target }), content },
  });
}

export function autoEventsOf(list: readonly Envelope[]) {
  return list.filter((event) => event.type === "attr.changed"
    && (event.payload as { key?: string }).key === AUTO_ATTEMPT_ATTR);
}

export function lastAutoRecord(list: readonly Envelope[]) {
  const event = autoEventsOf(list).at(-1)!;
  return decodeAutoAttemptRecord((event.payload as { to: unknown }).to);
}

export function expectOk(res: { statusCode: number; body: string; json: () => Record<string, unknown> }): void {
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().accepted, res.body).toBe(true);
}

/** 走真实显式 t1/t2，停在 t3（地点 loc_canteen）。 */
export async function reachT3(f: Fx): Promise<void> {
  await move(f, "loc_library");
  await inspect(f, "t1", "lib_stretcher");
  expectOk(await verify(f, {
    step: "t1", target: LIN, text: "工作证上写着谁？她今晚值班吗？", clientTurnId: "g5a2-t1",
  }));
  await inspect(f, "t2", "lib_keyboard");
  expectOk(await verify(f, {
    step: "t2", target: LIN, text: "备用钥匙是谁保管的？", clientTurnId: "g5a2-t2",
  }));
  await move(f, "loc_canteen");
}

export async function reachT4Explicit(f: Fx): Promise<void> {
  await reachT3(f);
  expectOk(await verify(f, {
    step: "t3", target: MA, text: "你借我的卡从侧门进去做什么？", clientTurnId: "g5a2-t3",
  }));
  await move(f, "loc_library");
  await inspect(f, "t4", "lib_doorlock");
  await move(f, "loc_health");
}

export async function prepareT5(f: Fx): Promise<void> {
  await move(f, "loc_library");
  await inspect(f, "t5", "lib_keymachine");
  await move(f, "loc_teaching_1");
}

export async function prepareT6(f: Fx): Promise<void> {
  await move(f, "loc_info_hall");
  await inspect(f, "t6", "info_archive");
}
