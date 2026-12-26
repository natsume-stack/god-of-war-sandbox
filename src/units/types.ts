// 兵种数据定义 —— 数据驱动的战斗系统核心

export type Team = 'blue' | 'red';
export type Category = 'infantry' | 'vehicle' | 'aircraft' | 'structure' | 'support';

export type DamageType = 'kinetic' | 'explosive' | 'missile' | 'energy';
export type TargetType = 'ground' | 'air' | 'both';

export interface UnitDef {
  id: string;
  name: string;
  code: string;          // 军事代号，用于卡片标签
  category: Category;
  desc: string;
  cost: number;          // 部署费用（指挥点）
  hp: number;
  armor: number;         // 减伤 0~0.8
  speed: number;         // m/s
  range: number;         // 攻击距离
  damage: number;
  attackInterval: number;// 秒
  splash: number;        // 溅射半径，0 为单体
  damageType: DamageType;
  targets: TargetType;
  air: boolean;
  scale: number;         // 模型缩放
  vision: number;        // 视野半径
  icon: string;          // emoji 实体图标
  iconColor: string;     // 卡片主题色
  // 特殊能力
  jam?: number;          // 电磁干扰半径（干扰范围内敌方命中与射速）
  heal?: number;         // 每秒治疗周围友军
  stealth?: boolean;     // 隐形（需侦察发现）
  aa?: boolean;          // 对空专精
  missiles?: number;     // 导弹齐射数量
  buildMs?: number;      // 部署动画时长
  // 新玩法系统载体字段（Tactical 层读取生效；未接线时仅作档案提示）
  aura?: number;         // 光环半径（指挥/补给）
  auraKind?: 'command' | 'supply'; // 光环类型
  supply?: number;       // 补给强度（后勤系统：维修/补给速率倍率）
  mines?: number;        // 布雷强度（地雷系统：沿途布雷密度）
  observer?: number;     // 侦察指示质量 0~1（侦察指示系统）
  indirect?: boolean;    // 间瞄火力（无侦察指示时精度受罚）
}

const D = (o: UnitDef): UnitDef => o;

export const UNIT_DEFS: UnitDef[] = [
  // ===== 步兵 =====
  D({ id:'rifle', name:'步枪兵', code:'INF', category:'infantry', desc:'基础步兵班，实战经验丰富，造价低廉',
    cost:40, hp:110, armor:0.05, speed:4.2, range: 75, damage:12, attackInterval:0.75, splash:0,
    damageType:'kinetic', targets:'both', air:false, scale:1.12, vision: 90, icon:'🪖', iconColor:'#8fa26b',
    buildMs:350 }),
  D({ id:'smg', name:'突击兵', code:'ASLT', category:'infantry', desc:'近战突击，高射速冲锋枪，机动性强',
    cost:55, hp:130, armor:0.06, speed:5.6, range: 48, damage:9, attackInterval:0.32, splash:0,
    damageType:'kinetic', targets:'both', air:false, scale:1.14, vision: 70, icon:'🔫', iconColor:'#a3b06f',
    buildMs:350 }),
  D({ id:'sniper', name:'狙击手', code:'SNIP', category:'infantry', desc:'远程精确射击，一击致命但射速慢',
    cost:90, hp:80, armor:0.02, speed:3.8, range: 165, damage:78, attackInterval:2.6, splash:0,
    damageType:'kinetic', targets:'both', air:false, scale:1.12, vision: 170, icon:'🎯', iconColor:'#7d8d9a',
    stealth:true, buildMs:400 }),
  D({ id:'at', name:'反坦克兵', code:'AT', category:'infantry', desc:'装备火箭筒，专精击穿敌方装甲',
    cost:85, hp:100, armor:0.05, speed:3.9, range: 95, damage:70, attackInterval:2.2, splash: 5,
    damageType:'explosive', targets:'both', air:false, scale:1.16, vision: 100, icon:'🚀', iconColor:'#b07a4a',
    buildMs:380 }),
  D({ id:'aa_inf', name:'防空兵', code:'AA-I', category:'infantry', desc:'便携式防空导弹，猎杀低空目标',
    cost:80, hp:95, armor:0.05, speed:4, range: 90, damage:42, attackInterval:1.7, splash: 5,
    damageType:'missile', targets:'air', air:false, scale:1.14, vision: 95, icon:'🔭', iconColor:'#7fa3a8',
    aa:true, missiles:1, buildMs:380 }),
  D({ id:'mortar', name:'迫击炮组', code:'MORT', category:'infantry', desc:'廉价曲射支援，短射程大溅射，压制步兵集群与战壕',
    cost:75, hp:95, armor:0.04, speed:3.6, range: 150, damage:34, attackInterval:2.8, splash: 16,
    damageType:'explosive', targets:'ground', air:false, scale:1.12, vision: 80, icon:'🎆', iconColor:'#a08a5c',
    indirect:true, buildMs:420 }),
  D({ id:'engineer', name:'工兵', code:'ENGR', category:'support', desc:'维修周围受损友军与载具，布设地雷',
    cost:70, hp:105, armor:0.06, speed:4.4, range: 30, damage:8, attackInterval:1, splash:0,
    damageType:'kinetic', targets:'both', air:false, scale:1.12, vision: 45, icon:'🛠️', iconColor:'#c1a24d',
    heal:14, buildMs:360 }),

  // ===== 载具 =====
  D({ id:'apc', name:'装甲运兵车', code:'APC', category:'vehicle', desc:'8轮装甲车，运输步兵并提供火力支援',
    cost:120, hp:320, armor:0.3, speed:9, range: 85, damage:16, attackInterval:0.5, splash:0,
    damageType:'kinetic', targets:'ground', air:false, scale:1.62, vision: 95, icon:'🚙', iconColor:'#9a8c5a',
    buildMs:600 }),
  D({ id:'tank_light', name:'轻型坦克', code:'LT', category:'vehicle', desc:'高机动侦察坦克，适合快速穿插',
    cost:180, hp:520, armor:0.42, speed:8.5, range: 105, damage:38, attackInterval:1.6, splash: 6,
    damageType:'explosive', targets:'ground', air:false, scale:2.0, vision: 115, icon:'🛡️', iconColor:'#7c8b5c',
    buildMs:750 }),
  D({ id:'ifv', name:'步兵战车', code:'IFV', category:'vehicle', desc:'机关炮与反坦克导弹双模，步坦协同核心，伴随步兵推进',
    cost:210, hp:560, armor:0.4, speed:8.2, range: 110, damage:18, attackInterval:0.4, splash: 4,
    damageType:'explosive', targets:'ground', air:false, scale:1.9, vision: 115, icon:'🚐', iconColor:'#7e8f5e',
    buildMs:700 }),
  D({ id:'recon', name:'侦察车', code:'RECON', category:'vehicle', desc:'极速前出侦察，大视野指示目标给远程火力，火力弱但难被发现',
    cost:130, hp:300, armor:0.24, speed:11.5, range: 80, damage:10, attackInterval:0.5, splash:0,
    damageType:'kinetic', targets:'ground', air:false, scale:1.55, vision: 190, icon:'🔎', iconColor:'#6f8f7a',
    stealth:true, observer:0.8, buildMs:550 }),
  D({ id:'tank_mbt', name:'主战坦克', code:'MBT', category:'vehicle', desc:'战场主力，复合装甲与滑膛炮，攻守兼备',
    cost:320, hp:920, armor:0.62, speed:6.8, range: 135, damage:88, attackInterval:2.4, splash: 10,
    damageType:'explosive', targets:'ground', air:false, scale:2.55, vision: 140, icon:'🛡️', iconColor:'#5f7048',
    buildMs:950 }),
  D({ id:'tank_heavy', name:'重型坦克', code:'HT', category:'vehicle', desc:'超重型装甲堡垒，缓慢但几乎无法击穿',
    cost:480, hp:1600, armor:0.74, speed:4.6, range: 150, damage:130, attackInterval:3.1, splash: 13,
    damageType:'explosive', targets:'ground', air:false, scale:3.05, vision: 150, icon:'🛡️', iconColor:'#4a5840',
    buildMs:1200 }),
  D({ id:'artillery', name:'自行火炮', code:'ARTY', category:'vehicle', desc:'远程曲射火力，对集群与工事毁灭性打击',
    cost:260, hp:340, armor:0.22, speed:4.5, range: 240, damage:95, attackInterval:4.2, splash: 26,
    damageType:'explosive', targets:'ground', air:false, scale:2.1, vision: 60, icon:'💥', iconColor:'#8a6a4a',
    buildMs:850 }),
  D({ id:'mlrs', name:'火箭炮', code:'MLRS', category:'vehicle', desc:'多管火箭齐射，覆盖大面积区域',
    cost:340, hp:360, armor:0.24, speed:5.2, range: 270, damage:64, attackInterval:5, splash: 30,
    damageType:'missile', targets:'ground', air:false, scale:2.2, vision: 70, icon:'🚀', iconColor:'#a05b3c',
    missiles:6, buildMs:900 }),
  D({ id:'tos', name:'温压火箭炮', code:'TOS', category:'vehicle', desc:'短射程温压齐射，大面积压制工事与步兵，装填极慢且脆弱',
    cost:300, hp:380, armor:0.26, speed:5, range: 150, damage:85, attackInterval:6.5, splash: 34,
    damageType:'explosive', targets:'ground', air:false, scale:2.15, vision: 65, icon:'🌋', iconColor:'#a86a48',
    indirect:true, buildMs:900 }),
  D({ id:'aa_vehicle', name:'防空车', code:'AA-V', category:'vehicle', desc:'履带式防空系统，雷达锁定低空与中空目标',
    cost:210, hp:410, armor:0.34, speed:7, range: 120, damage:52, attackInterval:0.9, splash: 7,
    damageType:'missile', targets:'air', air:false, scale:1.9, vision: 130, icon:'📡', iconColor:'#6f8f96',
    aa:true, missiles:2, buildMs:700 }),
  D({ id:'ew_vehicle', name:'电磁干扰车', code:'EW', category:'support', desc:'大功率电磁战系统，瘫痪范围内敌方命中与射速',
    cost:300, hp:440, armor:0.3, speed:5.5, range: 0, damage:0, attackInterval:1, splash:0,
    damageType:'energy', targets:'ground', air:false, scale:2, vision: 110, icon:'📶', iconColor:'#7a6fa8',
    jam:46, buildMs:800 }),
  D({ id:'missile_launcher', name:'战术导弹车', code:'TAC-M', category:'vehicle', desc:'远程精确制导导弹，一发摧毁高价值目标',
    cost:420, hp:380, armor:0.26, speed:4.8, range: 320, damage:220, attackInterval:7, splash: 28,
    damageType:'missile', targets:'ground', air:false, scale:2.3, vision: 120, icon:'🚀', iconColor:'#93505a',
    missiles:1, buildMs:1000 }),

  // ===== 空军 =====
  D({ id:'heli', name:'武装直升机', code:'HELI', category:'aircraft', desc:'低空盘旋，机炮与火箭吊舱支援地面',
    cost:280, hp:480, armor:0.28, speed:13, range: 115, damage:30, attackInterval:0.45, splash: 6,
    damageType:'explosive', targets:'both', air:true, scale:2.4, vision: 140, icon:'🚁', iconColor:'#6d8296',
    buildMs:700 }),
  D({ id:'fighter', name:'战斗机', code:'FTR', category:'aircraft', desc:'超音速空优战斗机，猎杀敌方空中单位',
    cost:360, hp:520, armor:0.3, speed:22, range: 150, damage:56, attackInterval:0.7, splash: 7,
    damageType:'missile', targets:'air', air:true, scale:2.6, vision: 180, icon:'✈️', iconColor:'#6c93a6',
    aa:true, missiles:2, buildMs:800 }),
  D({ id:'bomber', name:'战略轰炸机', code:'BMBR', category:'aircraft', desc:'重型轰炸机，对地面目标倾泻大量炸弹',
    cost:520, hp:760, armor:0.36, speed:16, range: 180, damage:120, attackInterval:1.5, splash: 34,
    damageType:'explosive', targets:'ground', air:true, scale:3.2, vision: 160, icon:'🛩️', iconColor:'#7a7f98',
    missiles:4, buildMs:1000 }),
  D({ id:'drone', name:'侦察无人机', code:'UAV', category:'aircraft', desc:'高空侦察，揭示隐形单位并引导火力',
    cost:110, hp:120, armor:0.05, speed:15, range: 0, damage:0, attackInterval:1, splash:0,
    damageType:'kinetic', targets:'both', air:true, scale:1.1, vision: 180, icon:'🛸', iconColor:'#8a9a86',
    stealth:false, buildMs:450 }),

  D({ id:'loitering', name:'巡飞弹', code:'LM', category:'aircraft', desc:'廉价自杀式无人机，一发重创炮兵与雷达等高价值软目标',
    cost:95, hp:70, armor:0.02, speed:17, range: 130, damage:190, attackInterval:14, splash: 14,
    damageType:'explosive', targets:'ground', air:true, scale:0.85, vision: 120, icon:'🛩️', iconColor:'#96835e',
    buildMs:400 }),

  // ===== 支援车辆 =====
  D({ id:'supply_truck', name:'补给卡车', code:'SUP', category:'support', desc:'前线补给维修光环，伴随装甲集群持续作战，造价低但脆弱',
    cost:90, hp:260, armor:0.12, speed:7.5, range: 0, damage:0, attackInterval:1, splash:0,
    damageType:'kinetic', targets:'ground', air:false, scale:1.7, vision: 70, icon:'🚚', iconColor:'#b09a58',
    heal:10, aura:40, auraKind:'supply', supply:1, buildMs:500 }),
  D({ id:'command', name:'指挥车', code:'CMD', category:'support', desc:'移动指挥节点，光环提升周围友军士气与协同，贵重需保护',
    cost:380, hp:620, armor:0.42, speed:6, range: 70, damage:12, attackInterval:0.6, splash:0,
    damageType:'kinetic', targets:'ground', air:false, scale:2, vision: 150, icon:'🛰️', iconColor:'#8a7a9a',
    aura:55, auraKind:'command', observer:0.5, buildMs:850 }),
  D({ id:'minelayer', name:'布雷车', code:'MINE', category:'support', desc:'沿途布设反坦克雷场，迟滞敌装甲推进，火力弱需护卫',
    cost:150, hp:420, armor:0.34, speed:6.5, range: 60, damage:10, attackInterval:0.6, splash:0,
    damageType:'kinetic', targets:'ground', air:false, scale:1.9, vision: 85, icon:'💣', iconColor:'#7a7a5c',
    mines:1, buildMs:650 }),

  // ===== 建筑/支援 =====
  D({ id:'bunker', name:'混凝土碉堡', code:'BNKR', category:'structure', desc:'固定防御工事，驻守步兵并抵御炮火',
    cost:150, hp:900, armor:0.6, speed:0, range: 90, damage:20, attackInterval:0.35, splash:0,
    damageType:'kinetic', targets:'both', air:false, scale:2.2, vision: 95, icon:'🏰', iconColor:'#8a8578',
    buildMs:900 }),
  D({ id:'hq', name:'指挥中心', code:'HQ', category:'structure', desc:'核心指挥枢纽，一旦被摧毁即战败',
    cost:0, hp:3000, armor:0.5, speed:0, range: 0, damage:0, attackInterval:1, splash:0,
    damageType:'kinetic', targets:'ground', air:false, scale:3.4, vision: 80, icon:'🏛️', iconColor:'#b08a4a',
    buildMs:0 }),
  D({ id:'radar', name:'雷达站', code:'RADR', category:'structure', desc:'扩大视野并反制隐形单位',
    cost:130, hp:420, armor:0.3, speed:0, range: 0, damage:0, attackInterval:1, splash:0,
    damageType:'kinetic', targets:'ground', air:false, scale:2, vision: 180, icon:'📡', iconColor:'#7d95a0',
    buildMs:700 }),
];

export const DEF_BY_ID: Record<string, UnitDef> = Object.fromEntries(UNIT_DEFS.map(d => [d.id, d]));

// 玩家可部署卡片（排除 HQ）
export const DEPLOYABLES = UNIT_DEFS.filter(d => d.cost > 0);

export const CATEGORY_LABEL: Record<Category, string> = {
  infantry: '步兵', vehicle: '装甲', aircraft: '空军', structure: '工事', support: '支援',
};

export const TEAM_COLOR: Record<Team, number> = {
  blue: 0x3f8fd6,
  red: 0xd6453f,
};

export const TEAM_COLOR_CSS: Record<Team, string> = {
  blue: '#3f8fd6',
  red: '#d6453f',
};
