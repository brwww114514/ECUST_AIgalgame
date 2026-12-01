/**
 * 开场 OP 数据与「只看一次」的门。纯数据 + 纯函数，方便单测（storage 可注入）。
 * 分镜内容与 content/story/arc.json 的 opening 保持一致；这里是播放层需要的时长/节奏。
 */

export interface OpeningShot {
  text: string;
  note?: string;
  /** 这一镜停留多少毫秒（默认 2200） */
  hold?: number;
}

export const OPENING_ID = "op_blank_page";

export const OPENING_SHOTS: readonly OpeningShot[] = [
  { text: "还书记得盖章。", note: "盖章声", hold: 1800 },
  { text: "302 的东西，还在这里。", note: "一封没有署名的信", hold: 2600 },
  { text: "奉贤校区，到了。", note: "校车驶过通海湖", hold: 2200 },
  { text: "嘀。", note: "闸机", hold: 1200 },
  { text: "她没有抬头，只是把章按下去。", note: "林静 · 借还台", hold: 2400 },
  { text: "风翻过一页，停在被整齐撕走的那一页。", note: "台阶上的旧校刊", hold: 2800 },
  { text: "《空白页》", note: "华东理工大学 · 奉贤校区 · 十月", hold: 3000 },
];

const KEY = `ecust.galgame.opening.${OPENING_ID}`;

/** 可注入的存储（测试用）；默认 localStorage，取不到就当没看过 */
export type OpeningStorage = Pick<Storage, "getItem" | "setItem">;

function store(s?: OpeningStorage): OpeningStorage | null {
  if (s) return s;
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** 是否还需要播 OP：没播过（或存储不可用）就播；`force` 用于 ?op=1 强制重看 */
export function shouldPlayOpening(s?: OpeningStorage, opts: { force?: boolean } = {}): boolean {
  if (opts.force) return true;
  const st = store(s);
  if (!st) return true;
  try {
    return st.getItem(KEY) !== "1";
  } catch {
    return true;
  }
}

/** 标记已播；存储写不进去也不影响本次播放流程 */
export function markOpeningSeen(s?: OpeningStorage): void {
  const st = store(s);
  if (!st) return;
  try {
    st.setItem(KEY, "1");
  } catch {
    /* 隐私模式：忽略，下次还会播，不影响功能 */
  }
}

/** 重置（调试用：想再看一次 OP 时调用） */
export function resetOpening(s?: OpeningStorage): void {
  const st = store(s);
  if (!st) return;
  try {
    st.setItem(KEY, "0");
  } catch {
    /* 同上 */
  }
}
