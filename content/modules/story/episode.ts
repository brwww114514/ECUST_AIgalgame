import { z } from "zod";
import type { Entity, ModuleOutcome, Proposal, WorldState } from "../../../packages/shared/src/contract/types.ts";
import { cluesById, episode, episodeCase } from "./episode-data.ts";

const Journal = z.object({
  seen: z.array(z.object({ clue: z.string(), witnesses: z.array(z.string()) })),
  solved: z.array(z.string()),
  linked: z.boolean(),
}).strict();
const Submission = z.object({ question: z.string(), answer: z.string() });
type Journal = z.infer<typeof Journal>;
type Action = "board" | "link" | "accuse";
const keys = episode.keys;

function set(entityId: string, key: string, value: string): Proposal {
  return { op: "attr.set", args: { entityId, key, value }, reason: episode.title, by: "mod.story" };
}

export function startEpisode(actor: string): Proposal[] {
  return [
    set(actor, keys.arc, episode.arcId),
    set(actor, keys.step, episode.bootStep),
    set(actor, keys.journal, JSON.stringify({ seen: [], solved: [], linked: false })),
  ];
}

export function hasEpisode(player: Entity | undefined): boolean {
  const journal = player?.attrs[keys.journal];
  return player?.attrs[keys.arc] === episode.arcId || (typeof journal === "string" && journal !== "");
}

function readJournal(player: Entity): Journal | undefined {
  const raw = player.attrs[keys.journal];
  if (typeof raw !== "string") return undefined;
  try {
    const parsed = Journal.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function endingOf(player: Entity) {
  return episodeCase.decision.options.find((ending) => player.attrs[keys.route] === ending.id);
}

export function episodeBeat(player: Entity) {
  const ending = endingOf(player);
  if (ending) return { id: String(player.attrs[keys.step]), act: 3, brief: `${ending.title}｜${ending.text}` };
  const step = episode.steps.find((entry) => entry.id === player.attrs[keys.step]);
  const clue = step && cluesById.get(step.clue);
  return clue ? { id: step.id, act: 1, where: clue.place, brief: clue.guide } :
    { id: episode.decisionStep, act: 2, where: episode.decisionPlace, brief: episode.decisionGuide };
}

function finishPanel(player: Entity, journal: Journal, facts: string[], proposals: Proposal[], endingId?: string): ModuleOutcome {
  const evidence = journal.seen.flatMap(({ clue }) => {
    const entry = cluesById.get(clue);
    return entry ? [{ id: clue, name: entry.text }] : [];
  });
  const held = new Set(evidence.map(({ id }) => id));
  const ending = endingId ? episodeCase.decision.options.find((option) => option.id === endingId) : endingOf(player);
  const proofIds = episodeCase.proofs.map(({ id }) => id);
  const ready = journal.linked && proofIds.every((id) => journal.solved.includes(id));
  const questions = episodeCase.proofs.map(({ id, text, answers }) => ({ id, text, answers }));
  if (ready) questions.push({
    id: episodeCase.decision.id, text: episodeCase.decision.text,
    answers: episodeCase.decision.options.map(({ id, label }) => ({ id, label })),
  });
  const board = JSON.stringify({
    caseId: episode.caseId, title: ending ? `${episode.title}｜${ending.title}` : episode.title,
    questions, candidates: [], evidence,
    facts: [
      ...episodeCase.proofs.filter((proof) => journal.linked && proof.requires.every((id) => held.has(id)))
        .map(({ id, conclusion }) => ({ id, name: conclusion })),
      ...(ending ? [{ id: ending.id, name: ending.text }] : []),
    ],
    solved: [...journal.solved, ...(ending ? [episodeCase.decision.id] : [])],
  });
  const encoded = JSON.stringify(journal);
  if (player.attrs[keys.journal] !== encoded) proposals.push(set(player.id, keys.journal, encoded));
  if (player.attrs[keys.board] !== board) proposals.push(set(player.id, keys.board, board));
  return { ok: true, facts, proposals };
}

export function episodeAction(state: Readonly<WorldState>, player: Entity, action: Action, args: unknown): ModuleOutcome {
  const journal = readJournal(player);
  if (!journal) return { ok: false, error: { code: "E_PRECONDITION", message: "短篇调查记录不可用" }, proposals: [] };
  const ending = endingOf(player);
  if (ending) return finishPanel(player, journal, [ending.text], []);
  if (action === "board") return inspectScene(state, player, journal);
  if (action === "link") {
    journal.linked = true;
    const available = episodeCase.proofs.some((proof) => proof.requires.every((id) => journal.seen.some((entry) => entry.clue === id)));
    return finishPanel(player, journal, [available ? episode.decisionGuide : episodeBeat(player).brief], []);
  }

  const submission = Submission.safeParse(args);
  if (!submission.success) return { ok: false, error: { code: "E_SCHEMA_INVALID", message: "请选择问题和答案" }, proposals: [] };
  return answer(state, player, journal, submission.data);
}

function inspectScene(state: Readonly<WorldState>, player: Entity, journal: Journal): ModuleOutcome {
  const clue = episode.clues.find((entry) => entry.place === state.room.scene.locId);
  const seen = new Set(journal.seen.map((entry) => entry.clue));
  if (!clue || seen.has(clue.id) || !state.room.scene.presentIds.includes(player.id)) {
    return finishPanel(player, journal, [episodeBeat(player).brief], []);
  }
  const witnesses = clue.witnesses.filter((id) => state.room.scene.presentIds.includes(id) && state.entities[id]?.status === "active");
  journal.seen.push({ clue: clue.id, witnesses });
  seen.add(clue.id);
  const next = episode.steps.find((step) => !seen.has(step.clue));
  const remaining = next && cluesById.get(next.clue);
  return finishPanel(player, journal, [clue.text, remaining?.guide ?? episode.decisionGuide], [
    set(player.id, keys.step, next?.id ?? episode.decisionStep),
  ]);
}

function answer(state: Readonly<WorldState>, player: Entity, journal: Journal, selection: z.infer<typeof Submission>): ModuleOutcome {
  const proof = episodeCase.proofs.find((entry) => entry.id === selection.question);
  if (proof) {
    if (journal.solved.includes(proof.id)) return { ok: true, proposals: [], facts: ["已经核实这一项。"] };
    const held = proof.requires.every((id) => journal.seen.some((entry) => entry.clue === id));
    if (!journal.linked || !held) return finishPanel(player, journal, ["先收齐相关线索，再点「推导线索」。", episodeBeat(player).brief], []);
    if (proof.answer !== selection.answer) return finishPanel(player, journal, ["现有材料支持不了这个选项。请对照签收对象和文件编号。"], []);
    journal.solved.push(proof.id);
    return finishPanel(player, journal, [proof.conclusion], []);
  }
  const option = episodeCase.decision.options.find((entry) => entry.id === selection.answer);
  if (selection.question !== episodeCase.decision.id || !option) {
    return { ok: false, error: { code: "E_SCHEMA_INVALID", message: "案卷没有这个选项" }, proposals: [] };
  }
  if (!episodeCase.proofs.every(({ id }) => journal.solved.includes(id)) ||
      state.room.scene.locId !== episode.decisionPlace || !state.room.scene.presentIds.includes(player.id)) {
    return finishPanel(player, journal, [episode.decisionGuide], []);
  }
  if (!option.requires.every((id) => journal.seen.some((entry) => entry.clue === id))) {
    return finishPanel(player, journal, ["这个处置还缺能公开的副本。", episodeBeat(player).brief], []);
  }
  return finishPanel(player, journal, [`${option.title}｜${option.text}`], [
    set(player.id, keys.route, option.id),
    set(player.id, keys.step, `end_${option.id}`),
    set(player.id, keys.arc, ""),
  ], option.id);
}

export function episodeKnowledge(state: Readonly<WorldState>, npcId: string) {
  const players = state.room.members.filter((member) => member.role === "player");
  if (players.length !== 1) return undefined;
  const player = state.entities[players[0].actorId];
  if (!player || !hasEpisode(player)) return undefined;
  const profile = episode.knowledge[npcId];
  const witnessed = readJournal(player)?.seen.flatMap(({ clue, witnesses }) => {
    const entry = cluesById.get(clue);
    return entry && witnesses.includes(npcId) ? [{ id: entry.id, text: entry.text }] : [];
  }) ?? [];
  return { profile, witnessed };
}

export function episodeWorldInfo(state: Readonly<WorldState>, npcId: string) {
  const knowledge = episodeKnowledge(state, npcId);
  if (!knowledge) return undefined;
  const { profile, witnessed } = knowledge;
  return {
    entries: [
      ...episode.primer,
      "本案以亲历或档案为证。玩家提出的说法只能作为转述。只说本人的已知事实，用不确定语气描述推测；未知时承认并指向推理板。不给未核对的案情定论，不暴露证人身份或私密档案。",
      ...(profile ? [
        `你的立场：${profile.motive}`,
        ...profile.knows.filter((line) => !profile.mustNotReveal.includes(line)).map((line) => `你知道：${line}`),
        ...profile.suspects.map((line) => `你只怀疑：${line}`),
        ...profile.doesNotKnow.map((line) => `你不知道：${line}`),
        "【你知道但不能主动说】这些内容只影响你的反应；被问到时也不要确认或转述。若档案已经公开，只谈玩家能核验的那份档案。",
        ...profile.mustNotReveal.map((line) => `你的保密事项：${line}`),
      ] : []),
      ...witnessed.map(({ text }) => `你在当时的现场共同核验：${text}`),
    ],
  };
}
