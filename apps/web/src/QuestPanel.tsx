/** 主线日志面板（P0）：当前节拍 + 下一步条件 + 已获命痕 + 全节拍列表。 */
import { useEffect } from "react";
import type { WorldState } from "../../../packages/shared/src/contract/types.ts";
import { BEATS, ENDINGS, FATE_MARKS, describeCondition, describeEnding, endingUnlocked, questLogOf } from "./quest.ts";

export interface QuestPanelProps {
  state: WorldState;
  onClose: () => void;
}

export default function QuestPanel({ state, onClose }: QuestPanelProps) {
  const log = questLogOf(state);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const currentIndex = log.current ? BEATS.findIndex((b) => b.id === log.current!.id) : -1;
  const passed = (id: string) => {
    const i = BEATS.findIndex((b) => b.id === id);
    return currentIndex >= 0 && i >= 0 && i < currentIndex;
  };
  const actOf = (act: number) => BEATS.filter((b) => b.act === act);

  return (
    <div className="px-quest-overlay" role="dialog" aria-label="主线日志">
      <div className="px-quest-panel">
        <div className="px-quest-head">
          <span className="px-quest-title">主线日志 · 第 {log.act} 幕</span>
          <span className="px-quest-marks">命痕 {log.marks.length} · 结局 {log.endings}</span>
          <button type="button" className="px-inv-close" onClick={onClose} aria-label="关闭">×</button>
        </div>

        {log.current ? (
          <div className="px-quest-current">
            <div className="px-quest-brief">{log.current.brief ?? "继续调查。"}</div>
            <div className="px-quest-cond">目标：{describeCondition(state, log.current.must)}</div>
            {log.next && <div className="px-quest-next">之后：{log.next.brief ?? log.next.id}</div>}
          </div>
        ) : (
          <div className="px-quest-current"><div className="px-quest-brief">还没有接上主线——先随便逛逛，和人多说说话。</div></div>
        )}

        {log.markNames.length > 0 && (
          <div className="px-quest-marklist">
            已获得：{log.markNames.map((m) => <span key={m} className="px-quest-mark">{m}</span>)}
          </div>
        )}

        <div className="px-quest-archive">
          <div className="px-quest-act-title">命痕档案（{log.marks.length}/{FATE_MARKS.length}）</div>
          <div className="px-quest-markgrid">
            {FATE_MARKS.map((m) => {
              const got = log.marks.includes(m.id);
              return (
                <div key={m.id} className={`px-quest-fate${got ? " got" : ""}`} title={got ? m.echo ?? "" : "尚未获得"}>
                  <span className="px-quest-fate-name">{got ? m.label : "？？？"}</span>
                  {got && m.echo && <span className="px-quest-fate-echo">{m.echo}</span>}
                </div>
              );
            })}
          </div>
          <div className="px-quest-act-title" style={{ marginTop: 10 }}>结局档案（{ENDINGS.length}）</div>
          <div className="px-quest-markgrid">
            {ENDINGS.map((e) => {
              const unlocked = endingUnlocked(state, e);
              return (
                <div key={e.id} className={`px-quest-ending${unlocked ? " unlocked" : ""}`} title={e.text ?? ""}>
                  <span className="px-quest-ending-name">{e.title}</span>
                  <span className="px-quest-ending-cond">{unlocked ? "条件已满足" : describeEnding(state, e)}</span>
                </div>
              );
            })}
          </div>
        </div>
        <div className="px-quest-list">
          {[1, 2].map((act) => (
            <div key={act} className="px-quest-act">
              <div className="px-quest-act-title">第 {act} 幕</div>
              {actOf(act).map((b) => (
                <div
                  key={b.id}
                  className={`px-quest-beat${log.current?.id === b.id ? " current" : ""}${passed(b.id) || log.marks.includes(b.mark ?? "") ? " done" : ""}`}
                >
                  <span className="px-quest-beat-brief">{b.brief ?? b.id}</span>
                  <span className="px-quest-beat-cond">{log.current?.id === b.id ? "← 当前" : passed(b.id) || log.marks.includes(b.mark ?? "") ? "✓ 已过" : ""}</span>
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
