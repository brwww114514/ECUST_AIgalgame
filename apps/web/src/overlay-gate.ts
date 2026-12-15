/** 局内三类面板（背包/NPC/更多）是否打开：数字键候选快选必须让路（#166 复审 P3）。 */
export interface LocalPanels {
  invOpen: boolean;
  npcOpenId: string | null;
  moreOpen: boolean;
}

export function localPanelsOpen(panels: LocalPanels): boolean {
  return panels.invOpen || panels.npcOpenId !== null || panels.moreOpen;
}