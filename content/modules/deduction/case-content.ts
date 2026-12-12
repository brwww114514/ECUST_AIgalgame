import { z } from "zod";
import active from "../../deduction/active.json" with { type: "json" };

const id = z.string().min(1);
const ids = z.array(id);
const named = z.object({ id, name: id });
const Case = z.object({
  caseId: id,
  title: id,
  questions: z.array(z.object({ id, text: id, answers: z.array(z.object({ id, label: id })).min(2) })).min(1),
  evidence: z.array(named),
  facts: z.array(named.extend({ hint: id.optional() })),
  rules: z.array(z.object({ id, when: ids, concludes: id })),
  solutions: z.array(z.object({ id, question: id, answer: id, requiresFacts: ids, minEvidence: z.number().int().nonnegative() })),
  sources: z.array(z.object({ plot: id, leak: z.number().int().nonnegative(), evidence: id })).optional(),
  judge: z.object({ kind: z.enum(["rule", "model"]), timeoutMs: z.number().int().positive().optional(), votes: z.number().int().positive().optional() }).optional(),
});
const Active = z.object({
  case: Case,
  plots: z.array(z.object({ id, goal: id, actors: ids, leakPoints: ids, forbidReveal: id })).default([]),
}).nullable();

export type CaseFactWithHint = z.infer<typeof Case>["facts"][number];
const configured = Active.parse(active);
export const CASE: z.infer<typeof Case> = configured?.case ?? {
  caseId: "", title: "", questions: [], evidence: [], facts: [], rules: [], solutions: [],
};
export const AUTHOR_PLOTS = configured?.plots ?? [];
