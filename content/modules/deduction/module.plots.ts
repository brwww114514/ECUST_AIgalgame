/**
 * 作者密谋线注入（从 module.ts 拆出，保证单文件 ≤300 行，#166 复审 P2-8）。
 */
import plotsJson from "../../deduction/plots_blank_page.json" with { type: "json" };
import type { ModuleContext, Proposal } from "../../../packages/shared/src/contract/types.ts";

const BY = "mod.deduction";
type AuthorPlot = { id: string; goal: string; actors: string[]; leakPoints: string[]; forbidReveal: string };
const AUTHOR_PLOTS = (plotsJson as { plots?: AuthorPlot[] }).plots ?? [];

/**
 * 把作者定义的密谋线种进世界。
 * 为什么需要：夜间导演生成的 plot id 是运行时的（draft 里没有 id），
 * 静态 sources 永远对不上；这里由作者给出固定 id，才谈得上"对齐剧本"。
 * 幂等：已存在同 id 的线就跳过，所以每个时段 tick 都调用也只会写一次。
 */
export function seedAuthorPlots(ctx: ModuleContext): Proposal[] {
  if (AUTHOR_PLOTS.length === 0) return [];
  const existing = new Set(ctx.state.plots.map((p: { id: string }) => p.id));
  const out: Proposal[] = [];
  for (const plot of AUTHOR_PLOTS) {
    if (existing.has(plot.id)) continue;
    out.push({
      op: "plot.upsert",
      args: {
        id: plot.id,
        goal: plot.goal,
        actors: plot.actors,
        leakPoints: plot.leakPoints,
        forbidReveal: plot.forbidReveal,
        status: "active",
      },
      reason: `作者线注入：${plot.id}`,
      by: BY,
    });
  }
  return out.slice(0, 6);
}

