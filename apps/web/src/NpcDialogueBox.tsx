/**
 * 星露谷式 NPC 对话界面（P3）：左侧立绘 + 右侧名字/心数/逐字对话 + 互动按钮。
 * 文本来自对话流里该 NPC 的最近一句（无则用招呼语）；本组件不发请求。
 */
import { useEffect, useMemo, useState } from "react";
import type { Line } from "./ui.ts";
import { CATALOG, TASTE_LABEL, type NearbyNpc } from "./inventory.ts";
import { npcArtId } from "./ui.ts";

export interface NpcDialogueBoxProps {
  npc: NearbyNpc;
  lines: readonly Line[];
  text?: string;
  onTalk: (npc: NearbyNpc) => void;
  onGift: (npc: NearbyNpc) => void;
  onClose: () => void;
  onCloseAll?: () => void;
  busy?: boolean;
  /** 在本面板里直接对选中的 NPC 打字说话 */
  input?: string;
  onInput?: (value: string) => void;
  onSend?: () => void;
  sendDisabled?: boolean;
}

const FALLBACK: Record<string, string> = {
  0: "……你找我有事？",
  1: "又是你啊。今天怎么样？",
  2: "你来得正好，我刚想找人说说话。",
  3: "最近总能在楼里碰到你。",
  4: "嗯，我在听。",
  5: "有些事，和你聊聊好像就没那么难了。",
  6: "你帮了我不少忙，我记着的。",
  7: "下次有空，一起去食堂吧。",
  8: "其实我挺高兴你来找我的。",
  9: "有你在，这个学期好像没那么难熬。",
  10: "……谢谢你一直记得我。",
};

function latestSpeech(lines: readonly Line[], name: string): string | undefined {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (line.kind !== "npc") continue;
    const text = line.text.trim();
    // 只认「<本人名字>：」开头的台词：上一人的发言里提到下一人的名字时，绝不能当成下一人的话。
    const colon = text.search(/[：:]/);
    if (colon < 0) continue;
    if (text.slice(0, colon).trim() !== name) continue;
    const raw = text.slice(colon + 1);
    if (raw.trim().length > 0) return raw.trim();
  }
  return undefined;
}

export default function NpcDialogueBox({ npc, lines, text, onTalk, onGift, onClose, onCloseAll, busy, input = "", onInput, onSend, sendDisabled }: NpcDialogueBoxProps) {
  const full = useMemo(() => text ?? latestSpeech(lines, npc.name) ?? FALLBACK[npc.hearts] ?? FALLBACK[0]!, [text, lines, npc]);
  const [shown, setShown] = useState(0);

  useEffect(() => {
    setShown(0);
    const timer = window.setInterval(() => {
      setShown((n) => {
        if (n >= full.length) {
          window.clearInterval(timer);
          return n;
        }
        return n + 1;
      });
    }, 28);
    return () => window.clearInterval(timer);
  }, [full]);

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

  const done = shown >= full.length;

  return (
    <div className="px-dlg-overlay" role="dialog" aria-label={`和${npc.name}对话`}>
      <div className="px-dlg-panel" onClick={() => !done && setShown(full.length)}>
        <div className="px-dlg-portrait">
          <img src={`/portraits/${npcArtId(npc.id)}.jpg`} alt={npc.name} draggable={false} />
          <span className="px-dlg-portrait-name">{npc.name}</span>
        </div>

        <div className="px-dlg-main">
          <div className="px-dlg-head">
            <span className="px-dlg-title">{npc.name}</span>
            <span className="px-dlg-hearts" aria-label={`好感度 ${npc.affinity}/100`}>
              {Array.from({ length: 10 }, (_, i) => (
                <img key={i} src={i < npc.hearts ? "/ui/heart_full.png" : "/ui/heart_empty.png"} alt="" />
              ))}
            </span>
            <button type="button" className="px-dlg-close" onClick={onCloseAll ?? onClose} aria-label="关闭">
              ×
            </button>
          </div>

          <div className="px-dlg-text" onClick={() => !done && setShown(full.length)}>
            {full.slice(0, shown)}
            {!done && <span className="px-dlg-caret">▌</span>}
          </div>

          {npc.knownGifts.length > 0 && (
            <div className="px-dlg-known">
              已摸清：
              {npc.knownGifts.map((g) => (
                <span key={g.itemId} className={`px-dlg-known-chip ${g.taste}`}>
                  {CATALOG.find((c) => c.id === g.itemId)?.name ?? g.itemId} {TASTE_LABEL[g.taste]}
                </span>
              ))}
            </div>
          )}
          <div className="px-dlg-status">
            {npc.talkedToday ? "今天聊过了" : "今天还没聊"} · {npc.giftedToday ? "今天收过礼" : "今天还没收礼"}{npc.knownGifts.length === 0 ? " · 还没摸清 TA 喜欢什么" : ""}
          </div>

          <form
            className="px-dlg-chat"
            onSubmit={(e) => {
              e.preventDefault();
              onSend?.();
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <input
              value={input}
              onChange={(e) => onInput?.(e.target.value)}
              placeholder={`对${npc.name}说…（回车发送）`}
              disabled={busy}
              autoFocus
            />
            <button type="submit" className="px-npc-btn primary" disabled={busy || sendDisabled}>
              发送
            </button>
          </form>

          <div className="px-dlg-actions">
            <button type="button" className="px-npc-btn" onClick={() => onTalk(npc)} disabled={busy} title="快速打个招呼（+好感），也可以直接在输入框打字聊天">
              <img src="/ui/bubble.png" alt="" /> 打招呼
            </button>
            <button type="button" className="px-npc-btn" onClick={() => onGift(npc)} disabled={busy}>
              <img src="/ui/bow.png" alt="" /> 送礼物
            </button>
            <button type="button" className="px-npc-btn ghost" onClick={onClose}>
              离开
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
