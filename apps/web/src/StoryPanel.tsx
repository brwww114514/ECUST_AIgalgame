/**
 * 剧情悬浮面板：只读展示当前主线节点/说明，手动调用现有 b4 影子门。
 *
 * - 状态与说明：GET /rooms/:roomId/story（服务端运行时读 content/story/arc.json）。
 * - 检查条件：POST /rooms/:roomId/story/gate（只读判断）。
 * - 推进：POST /rooms/:roomId/story/gate/apply（服务端经 Arbiter 写 story_gate_b4）。
 * 前端不算条件、不写状态；文案只来自服务端/剧本 JSON。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { httpFailMessage } from "./http.ts";
import {
  applyStoryGate,
  checkStoryGate,
  fetchStoryView,
  type StoryGateResult,
  type StoryView,
} from "./story-api.ts";
import {
  applyHint,
  beatDetail,
  blockerText,
  gateCheckLabel,
  gateDisabledText,
  gateReasonText,
  shortHash,
} from "./story-format.ts";

interface Props {
  roomId: string;
  onClose: () => void;
}

type Busy = "load" | "check" | "apply" | null;

interface ApplyHint {
  text: string;
  ok: boolean;
  reason?: string;
}

export default function StoryPanel({ roomId, onClose }: Props) {
  const [view, setView] = useState<StoryView | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>("load");
  const [check, setCheck] = useState<StoryGateResult | null>(null);
  const [hint, setHint] = useState<ApplyHint | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  /** 房间切换/面板重开时，迟到的响应不能覆盖新状态 */
  const seqRef = useRef(0);
  /** 检查/推进结果在面板底部：出结果后滚到底，避免调试提示被折叠在可视区外 */
  const panelRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async () => {
    const seq = ++seqRef.current;
    setBusy("load");
    setLoadErr(null);
    // 手动刷新 / 换房后，旧的检查结果与推进提示都属于上一份状态，不能继续展示。
    setCheck(null);
    setHint(null);
    setActionErr(null);
    try {
      const next = await fetchStoryView(roomId);
      if (seq !== seqRef.current) return;
      setView(next);
    } catch (e) {
      if (seq !== seqRef.current) return;
      setLoadErr(httpFailMessage(e));
    } finally {
      if (seq === seqRef.current) setBusy(null);
    }
  }, [roomId]);

  useEffect(() => {
    setView(null);
    void load();
  }, [load]);

  useEffect(() => {
    if (!hint && !check) return;
    const el = panelRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [hint, check]);

  const onCheck = useCallback(async () => {
    if (busy !== null) return;
    const seq = ++seqRef.current;
    setBusy("check");
    setActionErr(null);
    setCheck(null);
    setHint(null);
    try {
      const res = await checkStoryGate(roomId);
      if (seq !== seqRef.current) return;
      setCheck(res);
    } catch (e) {
      if (seq !== seqRef.current) return;
      setCheck(null);
      setActionErr(httpFailMessage(e));
    } finally {
      if (seq === seqRef.current) setBusy(null);
    }
  }, [busy, roomId]);

  const onApply = useCallback(async () => {
    if (busy !== null) return;
    const seq = ++seqRef.current;
    const gateId = view?.gate?.id ?? view?.step;
    setBusy("apply");
    setActionErr(null);
    setCheck(null);
    setHint(null);
    try {
      const res = await applyStoryGate(roomId);
      if (seq !== seqRef.current) return;
      const applied = res.applied === true;
      setHint({
        text: applyHint(gateId, applied),
        ok: applied,
        ...(applied ? {} : { reason: gateReasonText(res.reason) }),
      });
      // 成功时 story_gate_b4 已落库；刷新一次让状态行同步（失败也刷新，避免展示过期状态）。
      const next = await fetchStoryView(roomId).catch(() => null);
      if (seq === seqRef.current && next) setView(next);
    } catch (e) {
      if (seq !== seqRef.current) return;
      setHint({ text: applyHint(gateId, false), ok: false, reason: httpFailMessage(e) });
    } finally {
      if (seq === seqRef.current) setBusy(null);
    }
  }, [busy, roomId, view]);

  const disabledNote = view ? gateDisabledText(view.flags) : null;
  const fate = view?.status.fate === null || view?.status.fate === undefined ? "—" : view.status.fate.toFixed(2);
  const momentum = view?.status.momentum === null || view?.status.momentum === undefined ? "—" : String(view.status.momentum);

  return (
    <div ref={panelRef} className="deduction-board story-board" role="dialog" aria-modal="false" aria-label="剧情">
      <div className="deduction-head">
        <strong>剧情</strong>
        <button type="button" className="btn ghost" onClick={onClose} aria-label="关闭剧情面板">
          ×
        </button>
      </div>

      {loadErr ? (
        <div className="deduction-empty">
          <p className="story-warn">{loadErr}</p>
          <button type="button" className="btn" disabled={busy !== null} onClick={() => void load()}>
            重试
          </button>
        </div>
      ) : !view ? (
        <p className="muted">读取剧情状态…</p>
      ) : (
        <>
          <p className="story-meta">
            {view.title}
            <span className="muted"> · {view.arcId}</span>
          </p>

          <section>
            <h4>当前状态</h4>
            <ul className="story-status">
              <li>节点：{view.beat ? view.beat.id : view.step || "未开局"}</li>
              <li>幕：{view.beat ? view.beat.act : "—"}</li>
              <li>命痕：{view.status.marks.length > 0 ? view.status.marks.join("、") : "无"}</li>
              <li>
                命运值：{fate} · 压力：{momentum}
              </li>
              <li>
                推进门：
                {view.gate
                  ? `${view.gate.id}（第 ${view.gate.act} 幕${view.gate.where ? ` · ${view.gate.where}` : ""}）`
                  : "剧本里没有 b4_ 节点"}
              </li>
              <li>门状态：{view.gateApplied ? "已写入 story_gate_b4" : "未写入"}</li>
            </ul>
          </section>

          <section>
            <h4>剧情说明</h4>
            <p className="story-brief">{beatDetail(view.beat, view.step)}</p>
            {view.beat?.next && <p className="muted story-next">下一节点：{view.beat.next}</p>}
          </section>

          {disabledNote && <p className="story-warn">{disabledNote}</p>}

          <section className="deduction-actions">
            <button
              type="button"
              className="btn"
              disabled={busy !== null || !view.flags.gate}
              onClick={() => void onCheck()}
              title="调用 /story/gate 做只读判断，不写状态"
            >
              {busy === "check" ? "检查中…" : "检查条件"}
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy !== null || !view.flags.apply}
              onClick={() => void onApply()}
              title="调用 /story/gate/apply：判定通过后写入 story_gate_b4"
            >
              {busy === "apply" ? "推进中…" : "推进剧情"}
            </button>
            <button type="button" className="btn ghost" disabled={busy !== null} onClick={() => void load()}>
              刷新
            </button>
          </section>

          {check && (
            <section>
              <h4>推进条件</h4>
              <p className={check.ok && check.eligible && check.decision === "advance" ? "story-good" : "story-bad"}>
                {gateCheckLabel(check)}
              </p>
              <ul className="story-status">
                <li>
                  decision：<b>{check.decision}</b> · eligible：{check.eligible ? "是" : "否"}
                </li>
                <li>原因：{gateReasonText(check.reason)}</li>
                {check.blockers && check.blockers.length > 0 && (
                  <li>阻断：{check.blockers.map(blockerText).join("、")}</li>
                )}
                <li>
                  contextHash：<code>{shortHash(check.contextHash)}</code>
                </li>
              </ul>
            </section>
          )}

          {hint && (
            <div className={`story-hint ${hint.ok ? "good" : "bad"}`} role="status">
              <strong>{hint.text}</strong>
              {hint.reason && <span className="muted">{hint.reason}</span>}
            </div>
          )}

          {actionErr && <p className="story-warn">{actionErr}</p>}
        </>
      )}
    </div>
  );
}
