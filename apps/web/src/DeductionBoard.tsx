/**
 * 推理板（前端）：只负责展示与转发，不做任何判定。
 *
 * 数据来源：`/state` 里玩家身上的 `deduction_board`（public 快照，由 deduction 模块在
 * 看板/推导/结案时写入）。动作（推导、指控）通过一句话发回对话回合，
 * 走 3.9.0 的推理板端点（POST /rooms/:roomId/deduction/:action），不进对话回合、不碰契约 op。
 */
import type { Line } from "./ui.ts";

export interface BoardSnapshot {
  caseId: string;
  title: string;
  questions: { id: string; text: string; answers?: { id: string; label: string }[] }[];
  candidates: { id: string; label: string }[];
  evidence: { id: string; name: string }[];
  facts: { id: string; name: string }[];
  solved: string[];
}

/** 从属性里安全解析快照：坏 JSON / 空值一律当"还没有数据" */
export function parseBoard(raw: unknown): BoardSnapshot | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const v = JSON.parse(raw) as Partial<BoardSnapshot>;
    if (!v || typeof v.title !== "string" || !Array.isArray(v.evidence)) return null;
    return {
      caseId: String(v.caseId ?? ""),
      title: v.title,
      questions: Array.isArray(v.questions)
        ? v.questions.map((q) => ({
            id: String(q?.id ?? ""),
            text: String(q?.text ?? ""),
            ...(Array.isArray(q?.answers)
              ? { answers: q.answers.map((a) => ({ id: String(a?.id ?? ""), label: String(a?.label ?? "") })) }
              : {}),
          }))
        : [],
      candidates: Array.isArray(v.candidates) ? v.candidates : [],
      evidence: v.evidence,
      facts: Array.isArray(v.facts) ? v.facts : [],
      solved: Array.isArray(v.solved) ? v.solved : [],
    };
  } catch {
    return null;
  }
}

/** 已获得的线索；没有快照时返回空数组（面板显示"还没有数据"） */
export function boardEvidence(snapshot: BoardSnapshot | null): Line[] {
  if (!snapshot) return [];
  return snapshot.evidence.map((e, i) => ({ id: i + 1, kind: "fact" as const, text: e.name }));
}

interface Props {
  snapshot: BoardSnapshot | null;
  busy: boolean;
  /** 最近一次动作返回的叙述行（"证据还不够"之类） */
  lastFacts: string[];
  /** 直接打 3.9.0 端点（不进对话回合、不烧 LLM） */
  onAction: (req: { action: "board" | "link" | "accuse"; question?: string; answer?: string }) => void;
  onClose: () => void;
}

export default function DeductionBoard({ snapshot, busy, lastFacts, onAction, onClose }: Props) {
  const solved = snapshot?.solved.length ? snapshot.solved : [];
  return (
    <div className="deduction-board" role="dialog" aria-modal="false" aria-label="推理板">
      <div className="deduction-head">
        <strong>{snapshot?.title ?? "推理板"}</strong>
        <button type="button" className="btn ghost" onClick={onClose} aria-label="关闭推理板">
          ×
        </button>
      </div>

      {!snapshot ? (
        <div className="deduction-empty">
          <p>还没有案卷数据。</p>
          <button type="button" className="btn" disabled={busy} onClick={() => onAction({ action: "board" })}>
            读案卷
          </button>
        </div>
      ) : (
        <>
          {solved.length > 0 && (
            <p className="deduction-solved">
              已结案 {solved.length}/{snapshot.questions.length} 题
            </p>
          )}

          <section>
            <h4>线索（{snapshot.evidence.length}）</h4>
            {snapshot.evidence.length === 0 ? (
              <p className="muted">还没有查到线索，先去「调查」。</p>
            ) : (
              <ul className="deduction-cards">
                {snapshot.evidence.map((e) => (
                  <li key={e.id} className="deduction-card">
                    {e.name}
                  </li>
                ))}
              </ul>
            )}
          </section>

          {snapshot.facts.length > 0 && (
            <section>
              <h4>已推出的结论</h4>
              <ul className="deduction-cards">
                {snapshot.facts.map((f) => (
                  <li key={f.id} className="deduction-card fact">
                    {f.name}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {lastFacts.length > 0 && (
            <ul className="deduction-facts-result">
              {lastFacts.map((f, i) => (
                <li key={i}>{f}</li>
              ))}
            </ul>
          )}

          <section className="deduction-actions">
            <button type="button" className="btn" disabled={busy} onClick={() => onAction({ action: "link" })}>
              推导线索
            </button>
            <button type="button" className="btn ghost" disabled={busy} onClick={() => onAction({ action: "board" })}>
              刷新 / 查阅此处
            </button>
          </section>

          <section>
            <h4>案卷问题</h4>
            {snapshot.questions.map((q) => (
              <div key={q.id} className="deduction-question-block">
                <p className="deduction-question">{q.text}</p>
                <div className="deduction-accuse">
                  {(q.answers ?? snapshot.candidates ?? []).map((c) => (
                    <button
                      key={`${q.id}:${c.id}`}
                      type="button"
                      className="candidate-chip"
                      disabled={busy || solved.includes(q.id)}
                      onClick={() => onAction({ action: "accuse", question: q.id, answer: c.id })}
                      title={`提交：${c.label}`}
                    >
                      {c.label}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </section>
        </>
      )}
    </div>
  );
}
