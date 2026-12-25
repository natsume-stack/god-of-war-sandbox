// Blender GLB 以 base64 分片随仓库分发（GitHub 推送通道只支持文本），运行时拼回
export const MODEL_PARTS: Record<string, number> = {
  "artillery": 6,
  "building_ruin": 5,
  "bunker": 3,
  "heli": 3,
  "ifv": 6,
  "tank_mbt": 6,
  "tree_broad": 2,
  "tree_pine": 2
};
