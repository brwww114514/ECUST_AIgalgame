import { z } from "zod";
import episodeJson from "../../story/episode.json" with { type: "json" };
import caseJson from "../../deduction/case_blank_page_short.json" with { type: "json" };

const text = z.string().min(1);
const notes = z.array(text).min(1);
const option = z.object({ id: text, label: text });
const EpisodeSchema = z.object({
  scenarioId: text, arcId: text, caseId: text, title: text, bootStep: text,
  decisionStep: text, decisionPlace: text, decisionGuide: text,
  keys: z.object({ arc: text, step: text, route: text, journal: text, board: text }),
  primer: notes,
  clues: z.array(z.object({ id: text, place: text, guide: text, text, witnesses: notes })).min(4).max(6),
  steps: z.array(z.object({ id: text, clue: text })).min(4).max(6),
  knowledge: z.record(z.object({ motive: text, knows: notes, suspects: notes, doesNotKnow: notes, mustNotReveal: notes })),
});
const CaseSchema = z.object({
  caseId: text,
  proofs: z.array(z.object({
    id: text, text, answers: z.array(option).min(2), answer: text, requires: notes, conclusion: text,
  })).min(1),
  decision: z.object({
    id: text, text, options: z.array(option.extend({ requires: z.array(text), title: text, text })).min(3),
  }),
});
export const episode = EpisodeSchema.parse(episodeJson);
export const episodeCase = CaseSchema.parse(caseJson);
export const cluesById = new Map(episode.clues.map((clue) => [clue.id, clue]));

const distinct = (ids: string[]) => ids.length === new Set(ids).size;
if (episodeCase.caseId !== episode.caseId || episode.steps[0]?.id !== episode.bootStep ||
    episode.steps.length !== cluesById.size || !distinct(episode.steps.map((step) => step.clue)) ||
    !distinct([...episode.steps.map((step) => step.id), episode.decisionStep]) ||
    episode.steps.some((step) => !cluesById.has(step.clue)) ||
    !distinct([...episodeCase.proofs.map((proof) => proof.id), episodeCase.decision.id]) ||
    !distinct(episodeCase.decision.options.map((ending) => ending.id)) ||
    episodeCase.proofs.some((proof) => !distinct(proof.answers.map((answer) => answer.id)) ||
      !proof.answers.some((answer) => answer.id === proof.answer)) ||
    [...episodeCase.proofs, ...episodeCase.decision.options].some((row) =>
      row.requires.some((id) => !cluesById.has(id))) ||
    episode.clues.some((clue) => clue.witnesses.some((id) => !episode.knowledge[id]))) {
  throw new Error("短篇剧本的线索、节点、作答或人物引用不一致");
}
