/**
 * G3.2b-C1-R1：t3 complete 批次必须按 firstSeq 前的真实权威属性合并校验。
 *
 * 真实 createApp/registerRoutes/FileStore/Arbiter；t1/t2→t3 走真实链路，
 * t3 批次由 buildT3Batch 生成。删/改提案或事件仅用于构造 Arbiter 正常不会
 * 产生的损坏批次，测试里显式标为“变异副本”。
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import type { Envelope, Proposal } from "../../../packages/shared/src/contract/types.ts";
import { closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { mergeIds } from "../../../content/story/closed-stacks/closed-stacks.ts";
import { transitionCandidate } from "../../../content/story/closed-stacks/closed-stacks-t3-candidate.ts";
import {
  answers, apply, boot, closeAndRemove, events, hit, miss, mkdtemp, none, prepare,
  receiptRawOf, setupT3, snapshot, supportHit, tmpdir, type Fx, type Prepared,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import { T3_TARGET_ID } from "./story-verify-receipt-v2.ts";
import { T3_POINTS_ATTR } from "./story-t3-points.ts";
import { inspectVerifyReceiptDetailed, verifyCauseId } from "./story-verify-receipt.ts";

const prevScan = process.env.GALGAME_GOSSIP_SCAN_MS;
afterAll(() => {
  if (prevScan === undefined) delete process.env.GALGAME_GOSSIP_SCAN_MS;
  else process.env.GALGAME_GOSSIP_SCAN_MS = prevScan;
  vi.restoreAllMocks();
});

const T3 = closedTasks.find((task) => task.id === "t3")!;
const evidenceKey = "story_evidence";
const knownKey = "story_known_evidence";
const testimonyKey = "story_testimony";

function keyOf(proposal: Proposal): string | undefined {
  if (proposal.op !== "attr.set") return undefined;
  return (proposal.args as { key?: string }).key;
}

function evidenceProposals(batch: Prepared["batch"]): Proposal[] {
  return batch.proposals.filter((proposal) =>
    [evidenceKey, knownKey, testimonyKey].includes(keyOf(proposal) ?? ""),
  );
}

async function applyOnly(f: Fx, prepared: Prepared, proposals: Proposal[], expectedSeq = prepared.expectedSeq) {
  const result = await f.deps.arbiter.apply(f.roomId, proposals, prepared.cause, { expectedSeq });
  for (const event of result.events) f.deps.memory.ingest?.(event);
  expect(result.ok, JSON.stringify(result)).toBe(true);
  return result;
}

async function detail(f: Fx, prepared: Prepared, all?: Envelope[]) {
  const log = all ?? await events(f);
  const raw = receiptRawOf(log);
  return inspectVerifyReceiptDetailed(log, raw, prepared.expectation);
}

async function bootReady(prefix: string): Promise<{ f: Fx; dir: string }> {
  const dir = await mkdtemp(`${tmpdir()}/${prefix}`);
  const f = await boot(dir);
  await setupT3(f);
  return { f, dir };
}

/** 真 batch 的完整 proposals 先删某几类证据写入，再交给真实 Arbiter。 */
async function completeWithEvidenceRemoved(remove: ReadonlySet<string>): Promise<void> {
  const { f, dir } = await bootReady("galgame-g32b-c1-r1-del-");
  try {
    const first = await prepare(f, "", transitionCandidate("", answers(hit, miss, none, supportHit)), "r1-del-1");
    expect((await apply(f, first)).ok).toBe(true);
    const complete = await prepare(f, "A", transitionCandidate("A", answers(hit, hit, none, supportHit)), "r1-del-2");
    const kept = complete.batch.proposals.filter((proposal) => !remove.has(keyOf(proposal) ?? ""));
    expect(kept.some((proposal) => keyOf(proposal) === "story_step")).toBe(true);
    const result = await applyOnly(f, complete, kept);
    expect(result.applied.length).toBe(kept.length);
    const all = await events(f);
    const found = await detail(f, complete, all);
    const state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t4");
    expect(found).toMatchObject({ kind: "conflict" });
  } finally {
    await closeAndRemove(f, dir);
  }
}

function completeTransition(prior: "" | "A" | "B") {
  return transitionCandidate(prior, answers(hit, hit, none, supportHit));
}

describe("G3.2b-C1-R1 complete 证据批次重放", () => {
  it("删本人陈述、陈默已见、陈默证词任一类或全部，均 conflict", async () => {
    for (const key of [evidenceKey, knownKey, testimonyKey]) {
      await completeWithEvidenceRemoved(new Set([key]));
    }
    await completeWithEvidenceRemoved(new Set([evidenceKey, knownKey, testimonyKey]));
  }, 120_000);

  it("AB complete 正例：三类合并值与真实 from/to 一致，回执末条，typed accepted", async () => {
    const { f, dir } = await bootReady("galgame-g32b-c1-r1-ab-");
    try {
      const before = await snapshot(f);
      const complete = await prepare(f, "", completeTransition(""), "r1-ab-1");
      const evidence = evidenceProposals(complete.batch);
      expect(evidence.map((proposal) => keyOf(proposal))).toEqual([evidenceKey, knownKey, testimonyKey]);
      expect((await apply(f, complete)).ok).toBe(true);
      const all = await events(f);
      const found = await detail(f, complete, all);
      expect(found).toMatchObject({ kind: "v2", accepted: true, result: "complete" });

      const byKey = new Map(all.filter((event) => event.type === "attr.changed")
        .map((event) => [(event.payload as { key: string }).key, event.payload as { entityId: string; from: unknown; to: unknown }]));
      const priorEvidence = before.entities[f.actorId]!.attrs[evidenceKey] as string | null | undefined;
      const priorKnown = before.entities[T3_TARGET_ID]!.attrs[knownKey] as string | null | undefined;
      const priorTestimony = before.entities[T3_TARGET_ID]!.attrs[testimonyKey] as string | null | undefined;
      expect(byKey.get(evidenceKey)).toMatchObject({
        entityId: f.actorId, from: priorEvidence ?? null,
        to: mergeIds(priorEvidence, T3.yield),
      });
      expect(byKey.get(knownKey)).toMatchObject({
        entityId: T3_TARGET_ID, from: priorKnown ?? null,
        to: mergeIds(priorKnown, T3.requires),
      });
      expect(byKey.get(testimonyKey)).toMatchObject({
        entityId: T3_TARGET_ID, from: priorTestimony ?? null,
        to: mergeIds(priorTestimony, [T3.testimony!.id]),
      });
      expect((all.at(-1)!.payload as { key?: string }).key).toBe("story_verify_receipt");
    } finally {
      await closeAndRemove(f, dir);
    }
  }, 60_000);

  it("A→B 与 B→A 都按前序单点/清点重放 accepted", async () => {
    for (const side of ["A", "B"] as const) {
      const { f, dir } = await bootReady(`galgame-g32b-c1-r1-${side.toLowerCase()}b-`);
      try {
        const first = await prepare(f, "",
          transitionCandidate("", side === "A" ? answers(hit, miss, none, supportHit) : answers(miss, hit, none, supportHit)),
          `r1-${side}-1`);
        expect((await apply(f, first)).ok).toBe(true);
        const complete = await prepare(f, side, completeTransition(side), `r1-${side}-2`);
        expect((await apply(f, complete)).ok).toBe(true);
        expect(await detail(f, complete)).toMatchObject({ kind: "v2", accepted: true, result: "complete" });
        const points = (await events(f)).filter((event) => {
          const payload = event.payload as { key?: string };
          return event.type === "attr.changed" && payload.key === T3_POINTS_ATTR;
        });
        expect((points.at(-1)!.payload as { from: string; to: string })).toMatchObject({ from: side, to: "" });
      } finally {
        await closeAndRemove(f, dir);
      }
    }
  }, 60_000);

  it("三类已存在时合并不变，批次必须零条证据写入", async () => {
    const { f, dir } = await bootReady("galgame-g32b-c1-r1-existing-");
    try {
      const complete = await prepare(f, "", completeTransition(""), "r1-existing-1");
      const seed = evidenceProposals(complete.batch);
      expect(seed).toHaveLength(3);
      await applyOnly(f, complete, seed);
      const afterSeed = await prepare(f, "", completeTransition(""), "r1-existing-2");
      const remaining = evidenceProposals(afterSeed.batch);
      expect(remaining).toEqual([]);
      expect((await apply(f, afterSeed)).ok).toBe(true);
      expect(await detail(f, afterSeed)).toMatchObject({ kind: "v2", accepted: true, result: "complete" });
    } finally {
      await closeAndRemove(f, dir);
    }
  }, 60_000);

  it("三类之一已存在时只写其余两类，仍 accepted", async () => {
    for (const key of [evidenceKey, knownKey, testimonyKey]) {
      const { f, dir } = await bootReady(`galgame-g32b-c1-r1-one-${key}-`);
      try {
        const complete = await prepare(f, "", completeTransition(""), "r1-one-1");
        const one = complete.batch.proposals.filter((proposal) => keyOf(proposal) === key);
        expect(one).toHaveLength(1);
        await applyOnly(f, complete, one);
        const second = await prepare(f, "", completeTransition(""), "r1-one-2");
        expect(evidenceProposals(second.batch).length).toBe(2);
        expect((await apply(f, second)).ok).toBe(true);
        expect(await detail(f, second)).toMatchObject({ kind: "v2", accepted: true, result: "complete" });
      } finally {
        await closeAndRemove(f, dir);
      }
    }
  }, 60_000);

  it("旧值保留：合并结果包含原 ID，且 from 是前序真实值", async () => {
    const { f, dir } = await bootReady("galgame-g32b-c1-r1-old-");
    try {
      const base = await prepare(f, "", completeTransition(""), "r1-old-1");
      await applyOnly(f, base, [
        { op: "attr.set", args: { entityId: f.actorId, key: evidenceKey, value: "ev_old" }, by: "story.verify", reason: "旧证据" },
      ]);
      const complete = await prepare(f, "", completeTransition(""), "r1-old-2");
      const event = complete.batch.proposals.find((proposal) => keyOf(proposal) === evidenceKey);
      expect(event).toBeDefined();
      expect((event!.args as { value: string }).value).toBe("ev_old," + T3.yield.join(","));
      expect((await apply(f, complete)).ok).toBe(true);
      expect(await detail(f, complete)).toMatchObject({ kind: "v2", accepted: true, result: "complete" });
    } finally {
      await closeAndRemove(f, dir);
    }
  }, 60_000);

  it("重启后及批次之后的属性变化，仍按批次前历史重放 accepted", async () => {
    const { f, dir } = await bootReady("galgame-g32b-c1-r1-restart-");
    try {
      const complete = await prepare(f, "", completeTransition(""), "r1-restart-1");
      expect((await apply(f, complete)).ok).toBe(true);
      const before = await events(f);
      const raw = receiptRawOf(before);
      await f.close();
      const f2 = await boot(dir, { roomId: f.roomId, actorId: f.actorId });
      try {
        const all = await events(f2);
        expect(inspectVerifyReceiptDetailed(all, raw, complete.expectation))
          .toMatchObject({ kind: "v2", accepted: true });
        const seq = await (f2.deps.store as unknown as { load(roomId: string): Promise<number> }).load(f2.roomId);
        const afterCause: Envelope = {
          ...complete.cause, id: verifyCauseId(f2.roomId, seq, complete.cause.ts + 1), seq,
        };
        await applyOnly(f2, { ...complete, cause: afterCause }, [
          { op: "attr.set", args: { entityId: f2.actorId, key: evidenceKey, value: "ev_after_receipt" }, by: "story.verify", reason: "后续变化" },
        ], seq);
        const after = await events(f2);
        expect(inspectVerifyReceiptDetailed(after, raw, complete.expectation))
          .toMatchObject({ kind: "v2", accepted: true });
      } finally {
        await closeAndRemove(f2, dir);
      }
    } catch (error) {
      await f.close().catch(() => undefined);
      throw error;
    }
  }, 60_000);
});

describe("G3.2b-C1-R1 损坏批次/变异副本 fail-closed", () => {
  async function completeThenClone(): Promise<{ f: Fx; dir: string; prepared: Prepared; all: Envelope[] }>
  {
    const { f, dir } = await bootReady("galgame-g32b-c1-r1-mut-");
    const complete = await prepare(f, "", completeTransition(""), "r1-mut-1");
    expect((await apply(f, complete)).ok).toBe(true);
    return { f, dir, prepared: complete, all: await events(f) };
  }

  function findEvidence(eventsList: Envelope[], key: string): Envelope {
    const found = eventsList.find((event) => event.type === "attr.changed" &&
      (event.payload as { key?: string }).key === key);
    if (!found) throw new Error(`missing event ${key}`);
    return found;
  }

  function clone(all: Envelope[]): Envelope[] {
    return all.map((event) => ({ ...event, payload: { ...(event.payload as Record<string, unknown>) } }));
  }

  it("漏旧 ID / 夹带额外 ID / 伪造 from / 错人 / 重复 seq 全部 conflict", async () => {
    for (const mode of ["drop-old", "extra", "from", "wrong-person", "duplicate"] as const) {
      const { f, dir, prepared, all } = await completeThenClone();
      try {
        const copy = clone(all);
        const event = findEvidence(copy, evidenceKey);
        const payload = event.payload as { entityId: string; from: unknown; to: string };
        if (mode === "drop-old") payload.to = T3.yield[0]!;
        if (mode === "extra") payload.to = `${payload.to},ev_extra`;
        if (mode === "from") payload.from = "ev_forged";
        if (mode === "wrong-person") payload.entityId = T3_TARGET_ID;
        if (mode === "duplicate") copy.push({ ...event, seq: event.seq });
        expect(await detail(f, prepared, copy)).toMatchObject({ kind: "conflict" });
      } finally {
        await closeAndRemove(f, dir);
      }
    }
  }, 120_000);

  it("删一条证据写入后，后续补齐不能救旧坏批次", async () => {
    const { f, dir } = await bootReady("galgame-g32b-c1-r1-late-");
    try {
      const complete = await prepare(f, "", completeTransition(""), "r1-late-1");
      const kept = complete.batch.proposals.filter((proposal) => keyOf(proposal) !== evidenceKey);
      await applyOnly(f, complete, kept);
      expect(await detail(f, complete)).toMatchObject({ kind: "conflict" });
      const seq = await (f.deps.store as unknown as { load(roomId: string): Promise<number> }).load(f.roomId);
      const lateCause: Envelope = {
        ...complete.cause, id: verifyCauseId(f.roomId, seq, complete.cause.ts + 2), seq,
      };
      await applyOnly(f, { ...complete, cause: lateCause }, [
        { op: "attr.set", args: { entityId: f.actorId, key: evidenceKey, value: T3.yield.join(",") }, by: "story.verify", reason: "事后补齐" },
      ], seq);
      expect(await detail(f, complete)).toMatchObject({ kind: "conflict" });
    } finally {
      await closeAndRemove(f, dir);
    }
  }, 60_000);
});
