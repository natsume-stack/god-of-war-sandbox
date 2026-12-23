// 兵种职能档案：让每个单位在「职能 / 站位 / 克制 / 弱点」四个维度上一目了然。
// 部署卡片、悬停详情、选中面板、单位头顶徽章共用这一份数据，避免战场上一片混乱。
import { UnitDef } from './types';

export interface RoleMeta {
  role: string;      // 职能
  where: string;     // 战役中的站位
  good: string;      // 擅长
  bad: string;       // 弱点
  hue: string;       // 职能色标
  synergy?: string;  // 协同/机制提示（压制、侦察指示、步坦协同等）
}

const M: Record<string, RoleMeta> = {
  rifle: { role: '前线步兵', where: '前沿战壕（最前）', good: '压制敌方步兵、占领要点', bad: '密集火力下易被压制溃退', hue: '#8fa876', synergy: '靠坦克 30m 内步坦协同：抗压制+士气；战壕减压' },
  smg: { role: '突击步兵', where: '前沿战壕', good: '近距离清剿、火力压制', bad: '射程短、易被压制', hue: '#8fa876', synergy: '高射速是压制来源；突击前先炮火准备' },
  at: { role: '反装甲', where: '战壕内侧', good: '猎杀坦克与工事', bad: '几乎打不到步兵', hue: '#ff9a5c' },
  sniper: { role: '精确射手/观测员', where: '壕后侧', good: '狙杀软目标+指示炮兵', bad: '射速慢、怕装甲', hue: '#a894c0', synergy: '观测范围内的敌军被指示给远程火力' },
  aa_inf: { role: '伴随防空', where: '阵地内', good: '拦截直升机与战机', bad: '对地无力', hue: '#6fd0ff' },
  engineer: { role: '工程抢修', where: '跟随受损友军', good: '维修、占领权重最高', bad: '几乎没有战斗力', hue: '#c9b06a', synergy: '24m 内友军压制恢复更快、士气提升' },
  apc: { role: '步战车', where: '步兵后方', good: '伴随步兵提供机炮火力', bad: '装甲薄弱', hue: '#9fb4c9' },
  tank_light: { role: '侦察装甲', where: '前出侧翼', good: '猎杀落单与炮兵', bad: '打不过主战坦克', hue: '#9fb4c9' },
  tank_mbt: { role: '主战装甲', where: '步兵后方 + 左右翼', good: '装甲决战、摧毁工事', bad: '怕反坦克兵与空袭', hue: '#93a5b4', synergy: '与步兵 30m 内互相掩护（步坦协同）' },
  tank_heavy: { role: '重型装甲', where: '纵深核心', good: '正面碾压', bad: '机动慢、怕侧击', hue: '#9fb4c9' },
  artillery: { role: '远程炮兵', where: '大后方', good: '曲射覆盖、压制集群', bad: '无侦察指示时视野外精度大降', hue: '#c47a68', synergy: '需无人机/雷达/狙击指示目标才打得准' },
  mlrs: { role: '火箭炮', where: '大后方', good: '大面积压制与士气打击', bad: '装填慢、无指示精度差', hue: '#c47a68', synergy: '炮火准备阶段主力；配合侦察指示' },
  missile_launcher: { role: '战术导弹', where: '大后方', good: '打击高价值目标', bad: '射速极慢、无指示精度差', hue: '#c47a68', synergy: '侦察指示后射程与精度提升' },
  aa_vehicle: { role: '防空战车', where: '装甲集群旁', good: '区域防空掩护圈', bad: '对地薄弱', hue: '#7fa8b8', synergy: '掩护圈内友军抗压制，空中单位受益最大' },
  ew_vehicle: { role: '电子战', where: '中后方', good: 'EMP 瘫痪敌方', bad: '无直接火力', hue: '#b48cff' },
  heli: { role: '武装直升机', where: '低空突击', good: '猎杀装甲与炮兵', bad: '怕防空火力', hue: '#ffd24a' },
  fighter: { role: '制空战机', where: '高空', good: '夺取制空、拦截', bad: '对地有限', hue: '#ffd24a' },
  bomber: { role: '战略轰炸', where: '高空', good: '摧毁工事与集群', bad: '极怕防空', hue: '#ffd24a' },
  drone: { role: '侦察无人机', where: '前沿上空', good: '指示目标给炮兵/导弹', bad: '无火力、怕防空', hue: '#c9b06a', synergy: '观测圈内敌军被指示：远程火力精度+射程提升' },
  bunker: { role: '永备工事', where: '固定阵地', good: '据守要地', bad: '不能移动', hue: '#b9d14e' },
  radar: { role: '雷达站', where: '后方', good: '反隐形+目标指示', bad: '无火力', hue: '#a8b878', synergy: '持续指示圈内敌军，支撑远程火力' },
  mortar: { role: '曲射支援', where: '步兵后方战壕', good: '压制步兵集群与战壕', bad: '怕装甲突脸、射程短', hue: '#c47a68', synergy: '间瞄火力：侦察指示后精度提升；溅射压制强' },
  ifv: { role: '步战车', where: '步兵侧翼伴随', good: '机关炮清步兵、导弹打轻装甲', bad: '打不过主战坦克', hue: '#93a5b4', synergy: '步坦协同核心：与步兵 30m 内互相掩护' },
  recon: { role: '前出侦察', where: '侧翼与敌后', good: '指示目标给炮兵/导弹、抢补给点', bad: '火力弱、被发现即死', hue: '#6f8f7a', synergy: '观测质量 0.8：圈内敌军被指示，远程火力精度+射程提升' },
  supply_truck: { role: '前线补给', where: '装甲集群后方', good: '维修光环续航装甲', bad: '无火力、极脆', hue: '#c9b06a', synergy: '补给光环 40m：后勤系统读取 supply 字段增强维修' },
  command: { role: '移动指挥', where: '集群中央', good: '光环提升士气与协同', bad: '贵重、是优先打击目标', hue: '#b48cff', synergy: '指挥光环 55m：周围友军士气/协同加成（aura 字段）' },
  loitering: { role: '巡飞弹', where: '敌后上空', good: '一发重创炮兵/雷达/防空', bad: '一次性、怕防空拦截', hue: '#ffd24a', synergy: '廉价换高价值软目标；配合侦察指示猎杀' },
  tos: { role: '温压压制', where: '前线后方短射程', good: '大面积压制工事与步兵', bad: '射程短、装填极慢、脆', hue: '#c47a68', synergy: '间瞄火力：需侦察指示；齐射后立刻转移' },
  minelayer: { role: '布雷迟滞', where: '敌装甲必经之路', good: '雷场迟滞装甲推进', bad: '火力弱、布雷时脆弱', hue: '#b9d14e', synergy: '沿途布雷（mines 字段）：与反坦克兵组成反装甲纵深' },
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
