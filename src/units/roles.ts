// 兵种职能档案：让每个单位在「职能 / 站位 / 克制 / 弱点」四个维度上一目了然。
// 部署卡片、悬停详情、选中面板、单位头顶徽章共用这一份数据，避免战场上一片混乱。
import { UnitDef } from './types';

export interface RoleMeta {
  role: string;      // 职能
  where: string;     // 战役中的站位
  good: string;      // 擅长
  bad: string;       // 弱点
  hue: string;       // 职能色标
}

const M: Record<string, RoleMeta> = {
  rifle: { role: '前线步兵', where: '前沿战壕（最前）', good: '压制敌方步兵', bad: '无法对抗装甲', hue: '#8fd16a' },
  smg: { role: '突击步兵', where: '前沿战壕', good: '近距离清剿步兵', bad: '射程短、易被压制', hue: '#8fd16a' },
  at: { role: '反装甲', where: '战壕内侧', good: '猎杀坦克与工事', bad: '几乎打不到步兵', hue: '#ff9a5c' },
  sniper: { role: '精确射手', where: '壕后侧', good: '狙杀炮兵/导弹/电子战', bad: '射速慢、怕装甲', hue: '#c9a0ff' },
  aa_inf: { role: '伴随防空', where: '阵地内', good: '拦截直升机与战机', bad: '对地无力', hue: '#6fd0ff' },
  engineer: { role: '工程抢修', where: '跟随受损友军', good: '维修装甲与车辆', bad: '几乎没有战斗力', hue: '#ffd24a' },
  apc: { role: '步战车', where: '步兵后方', good: '伴随步兵提供机炮火力', bad: '装甲薄弱', hue: '#9fb4c9' },
  tank_light: { role: '侦察装甲', where: '前出侧翼', good: '猎杀落单与炮兵', bad: '打不过主战坦克', hue: '#9fb4c9' },
  tank_mbt: { role: '主战装甲', where: '步兵后方 + 左右翼', good: '装甲决战、摧毁工事', bad: '怕反坦克兵与空袭', hue: '#9fb4c9' },
  tank_heavy: { role: '重型装甲', where: '纵深核心', good: '正面碾压', bad: '机动慢、怕侧击', hue: '#9fb4c9' },
  artillery: { role: '远程炮兵', where: '大后方', good: '曲射覆盖敌方集群', bad: '近战无力、需保护', hue: '#ff7a6a' },
  mlrs: { role: '火箭炮', where: '大后方', good: '大面积压制', bad: '装填慢', hue: '#ff7a6a' },
  missile_launcher: { role: '战术导弹', where: '大后方', good: '自主锁定高价值目标', bad: '射速极慢', hue: '#ff7a6a' },
  aa_vehicle: { role: '防空战车', where: '装甲集群旁', good: '区域防空', bad: '对地薄弱', hue: '#6fd0ff' },
  ew_vehicle: { role: '电子战', where: '中后方', good: 'EMP 瘫痪敌方', bad: '无直接火力', hue: '#b48cff' },
  heli: { role: '武装直升机', where: '低空突击', good: '猎杀装甲与炮兵', bad: '怕防空火力', hue: '#ffd24a' },
  fighter: { role: '制空战机', where: '高空', good: '夺取制空、拦截', bad: '对地有限', hue: '#ffd24a' },
  bomber: { role: '战略轰炸', where: '高空', good: '摧毁工事与集群', bad: '极怕防空', hue: '#ffd24a' },
  drone: { role: '侦察无人机', where: '前沿上空', good: '提供视野', bad: '无火力', hue: '#ffd24a' },
  bunker: { role: '永备工事', where: '固定阵地', good: '据守要地', bad: '不能移动', hue: '#b9d14e' },
  radar: { role: '雷达站', where: '后方', good: '反隐形探测', bad: '无火力', hue: '#b9d14e' },
  hq: { role: '司令部', where: '后方核心', good: '被占领即战败', bad: '—', hue: '#b9d14e' },
};

const FALLBACK: RoleMeta = { role: '战斗单位', where: '战线', good: '—', bad: '—', hue: '#b9d14e' };

export function roleMeta(def: UnitDef): RoleMeta {
  return M[def.id] ?? FALLBACK;
}

// 属性条：把绝对数值映射为 0~1，便于卡片/面板画条
export function statBar(value: number, max: number): number {
  return Math.max(0, Math.min(1, value / max));
}
