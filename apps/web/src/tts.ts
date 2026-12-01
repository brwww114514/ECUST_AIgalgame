/**
 * NPC 台词朗读：用浏览器自带的 Web Speech API（零依赖、零音频文件、不出网）。
 *
 * 分工（便于单测与替换）：
 * - `parseSpeaker()` / `profileFor()` 是纯函数：从「名字：台词」里取说话人，按人物设定给音色参数；
 * - `speakLine()` / `stopSpeaking()` 才接触 `window.speechSynthesis`；
 * - 开关与音效同套路，记在 localStorage。
 *
 * 为什么按人设给 pitch/rate 而不是硬绑某个音色：浏览器/系统装的中文音色数量不固定
 * （Edge 常见 4~6 个，Chrome 可能只有 1 个），硬绑音色会在缺音色的机器上悄悄失效；
 * 改成「音色槽位 + 音调/语速偏移」，一台机器只有一个音色时也能听出人物差别。
 */
const KEY = "ecust.galgame.tts";

export interface VoiceProfile {
  /** 1 = 原调，越小越低沉 */
  pitch: number;
  /** 1 = 原速，越大越快 */
  rate: number;
  /** 在可用中文音色里挑第几个（对音色数量取模），让不同 NPC 尽量落到不同声音上 */
  slot: number;
}

/** 中性兜底：未知说话人（旁白里的路人、临时 NPC）用它 */
export const NEUTRAL: VoiceProfile = { pitch: 1, rate: 1, slot: 0 };

/**
 * 七位主要 NPC 的声线。依据是 `content/canon/world.json` 的 role/traits：
 * 林静话少记性极好 → 慢、低；马骁嘴碎心虚 → 快、略高；严老师规矩压人 → 最慢、最低；
 * 白晓通嘴快八卦 → 最快、最高；卢铁运动员 → 略快、偏低；周明远场面话 → 平稳；金满堂认钱 → 偏快、偏沉。
 */
const CAST: Record<string, VoiceProfile> = {
  周明远: { pitch: 1.02, rate: 1.0, slot: 1 },
  林静: { pitch: 0.92, rate: 0.88, slot: 2 },
  马骁: { pitch: 1.12, rate: 1.16, slot: 3 },
  严守一: { pitch: 0.8, rate: 0.82, slot: 4 },
  金满堂: { pitch: 0.9, rate: 1.06, slot: 5 },
  白晓通: { pitch: 1.18, rate: 1.2, slot: 6 },
  卢铁: { pitch: 0.86, rate: 1.04, slot: 0 },
};

/** 从「林静：过刊室在里头」里取出说话人；没有「名字：」前缀时返回 null。 */
export function parseSpeaker(text: string): string | null {
  const m = /^\s*([^\s：:，,。]{1,12})\s*[：:]/.exec(text ?? "");
  return m ? m[1]!.trim() : null;
}

/** 说话人 → 声线（纯函数，未知名字给中性参数）。 */
export function profileFor(speaker: string | null): VoiceProfile {
  if (!speaker) return NEUTRAL;
  return CAST[speaker] ?? NEUTRAL;
}

/** 去掉台词前的「名字：」前缀，朗读时不把名字念出来。 */
export function stripSpeaker(text: string): string {
  const speaker = parseSpeaker(text);
  if (!speaker) return text ?? "";
  return (text ?? "").slice(text.indexOf(speaker) + speaker.length).replace(/^\s*[：:]\s*/, "");
}

/** 稳定散列：同一个名字每次落到同一个音色槽。 */
function hashOf(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) % 100000;
  return h;
}

let cachedVoices: SpeechSynthesisVoice[] = [];

function synth(): SpeechSynthesis | null {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return null;
  return window.speechSynthesis;
}

function pickVoice(speaker: string | null, profile: VoiceProfile): SpeechSynthesisVoice | null {
  const s = synth();
  if (!s) return null;
  // 音色表在部分浏览器里是异步就绪的，第一次可能为空，这里每次尝试重新取
  const all = s.getVoices();
  if (all.length === 0) return null;
  const zh = all.filter((v) => v.lang.toLowerCase().startsWith("zh"));
  const pool = zh.length > 0 ? zh : all;
  cachedVoices = pool;
  const base = hashOf(speaker ?? "");
  return pool[(base + profile.slot) % pool.length] ?? null;
}

export function ttsAvailable(): boolean {
  return synth() !== null;
}

export function ttsOn(): boolean {
  try {
    return localStorage.getItem(KEY) !== "off";
  } catch {
    return true;
  }
}

export function setTtsOn(on: boolean): void {
  try {
    localStorage.setItem(KEY, on ? "on" : "off");
  } catch {
    /* 隐私模式写不进去就算了，本次会话照样生效 */
  }
}

/**
 * 朗读一行 NPC 台词。返回是否真的送进了语音队列（没开、不支持、空文本都会返回 false），
 * 便于调用方决定要不要给用户提示。
 */
export function speakLine(text: string, on = ttsOn()): boolean {
  const s = synth();
  if (!s || !on) return false;
  const speaker = parseSpeaker(text);
  const body = stripSpeaker(text).trim();
  if (body === "") return false;
  const profile = profileFor(speaker);
  const u = new SpeechSynthesisUtterance(body);
  u.lang = "zh-CN";
  u.pitch = profile.pitch;
  u.rate = profile.rate;
  const voice = pickVoice(speaker, profile);
  if (voice) u.voice = voice;
  s.speak(u);
  return true;
}

/** 一键跳过：把队列里还没读完的全部取消（包括正在读的那条）。 */
export function stopSpeaking(): void {
  const s = synth();
  if (!s) return;
  s.cancel();
}
