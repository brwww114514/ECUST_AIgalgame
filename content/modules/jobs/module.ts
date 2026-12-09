/**
 * jobs —— 校园经济来源（P1）：跑腿 / 勤工助学。
 *
 * 目的：让"钱"有稳定来源，礼物/情报/开门的取舍才成立。
 * 只产 Proposal（attr.delta money / stamina / focus），价格与地点是数据，不调 LLM、不改引擎。
 */
import type { Module, ModuleContext, ModuleOutcome, Proposal } from "../../../packages/shared/src/contract/types.ts";

const BY = "mod.jobs";

interface Job {
  id: string;
  locId: string;
  keywords: RegExp;
  name: string;
  money: number;
  stamina: number;
  focus: number;
}

const JOBS: Job[] = [
  { id: "deliver", locId: "loc_canteen", keywords: /跑腿|搬货|帮忙/, name: "帮金老板搬货", money: 15, stamina: -15, focus: -5 },
  { id: "shelve", locId: "loc_library", keywords: /整理|书架|勤工|打工/, name: "帮图书馆整理书架", money: 12, stamina: -10, focus: -8 },
  { id: "union", locId: "loc_union", keywords: /跑腿|兼职|打工/, name: "帮学生会跑腿", money: 10, stamina: -8, focus: -4 },
];

function jobHere(ctx: ModuleContext): Job[] {
  return JOBS.filter((j) => j.locId === ctx.state.room.scene.locId);
}

function work(ctx: ModuleContext, job: Job): ModuleOutcome {
  const proposals: Proposal[] = [
    { op: "attr.delta", args: { entityId: ctx.actorId, key: "money", delta: job.money }, reason: `${job.name}的报酬`, by: BY },
    { op: "attr.delta", args: { entityId: ctx.actorId, key: "stamina", delta: job.stamina }, reason: `${job.name}消耗体力`, by: BY },
    { op: "attr.delta", args: { entityId: ctx.actorId, key: "focus", delta: job.focus }, reason: `${job.name}消耗专注`, by: BY },
  ];
  return { ok: true, proposals, facts: [`你${job.name}，拿到 ${job.money} 元。`] };
}

const jobsModule: Module = {
  init() {
    for (const job of JOBS) {
      if (!job.id || !job.locId || job.money <= 0) throw new Error(`jobs: 兼职数据不完整 ${job.id}`);
    }
  },
  intent(ctx) {
    const here = jobHere(ctx);
    if (here.length === 0) return { ok: false, proposals: [] };
    const job = here.find((j) => j.keywords.test(ctx.input));
    if (!job) return { ok: false, proposals: [] };
    return work(ctx, job);
  },
  tool(name, args, ctx) {
    if (name !== "jobs.work") return { ok: false, proposals: [], error: { code: "E_TOOL_UNKNOWN", message: name } };
    const id = (args as { jobId?: string } | null)?.jobId;
    const job = jobHere(ctx).find((j) => j.id === id) ?? (id ? undefined : jobHere(ctx)[0]);
    if (!job) return { ok: false, proposals: [], error: { code: "E_REF_NOT_FOUND", message: "这里没有可做的兼职" } };
    return work(ctx, job);
  },
};

export default jobsModule;