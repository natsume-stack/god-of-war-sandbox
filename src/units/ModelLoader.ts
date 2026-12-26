// GLB 高精模型接入层（Blender 产出 public/models/*.glb）
//
// 约定（与 Blender 侧对齐，父级整合时按回报改 MODEL_TRANSFORMS 即可）：
// - 原点在地面中心，模型前方为 +Z（与程序化模型一致：炮管/机头朝 +Z）。
//   若 Blender 导出朝向不同，只改对应 rotationY，不要改代码。
// - 关键子物体命名 Turret / Barrel / Rotor（可选 TailRotor），大小写不敏感、
//   允许带后缀（如 Turret.001）。Barrel 建议为 Turret 的子节点、原点在耳轴处。
// - 队伍色材质：材质名含 team/accent/stripe/marking，或 userData.teamTint=true
//   的材质会被染成队伍色（color+emissive）。找不到时自动加一条队伍色带。
// - 导出请勿用 Draco/Meshopt 压缩（未接解码器，压缩文件会加载失败并回退程序化模型）。
//
// 容错原则：文件不存在/未加载完/解析失败/包围盒异常 → cloneModel 返回 null，
// 调用方回退程序化模型，绝不白屏、绝不缺模型。
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { Team, TEAM_COLOR } from './types';
import { getPBR, applySurfaceDetail, TexKind, SurfaceProfile } from '../world/Textures';
import { MODEL_PARTS } from './modelParts';

export type ModelName =
  | 'tank_mbt' | 'tank_light' | 'tank_heavy' | 'apc' | 'ifv' | 'recon'
  | 'artillery' | 'mlrs' | 'tos' | 'aa_vehicle' | 'ew_vehicle' | 'missile_launcher'
  | 'heli' | 'fighter' | 'bomber' | 'drone' | 'loitering'
  | 'supply_truck' | 'command' | 'minelayer'
  | 'bunker' | 'radar' | 'hq' | 'soldier' | 'mortar_team'
  | 'building_ruin' | 'tree_pine' | 'tree_broad';

/** 单位兵种 id → GLB 模型名（全兵种覆盖；步兵类共用 soldier，迫击炮组专用） */
export const UNIT_MODEL_MAP: Record<string, ModelName> = {
  rifle: 'soldier', smg: 'soldier', sniper: 'soldier',
  at: 'soldier', aa_inf: 'soldier', engineer: 'soldier',
  mortar: 'mortar_team',
  apc: 'apc', tank_light: 'tank_light', ifv: 'ifv', recon: 'recon',
  tank_mbt: 'tank_mbt', tank_heavy: 'tank_heavy',
  artillery: 'artillery', mlrs: 'mlrs', tos: 'tos',
  aa_vehicle: 'aa_vehicle', ew_vehicle: 'ew_vehicle',
  missile_launcher: 'missile_launcher',
  heli: 'heli', fighter: 'fighter', bomber: 'bomber',
  drone: 'drone', loitering: 'loitering',
  supply_truck: 'supply_truck', command: 'command', minelayer: 'minelayer',
  bunker: 'bunker', radar: 'radar', hq: 'hq',
};

export interface ModelTransform {
  /** 归一化目标：水平最大边长（本地单位，与程序化模型同尺度，之后还会乘 def.scale） */
  targetLength: number;
  /** 若设置则按包围盒高度归一（步兵：单兵/班组水平占地差异大，身高恒定更稳） */
  targetHeight?: number;
  /** 归一化之上的微调倍率，默认 1 */
  scale?: number;
  /** 朝向修正（弧度），默认 0；Blender 前方若为 -Z 填 Math.PI，+X 填 -Math.PI/2，-X 填 Math.PI/2 */
  rotationY?: number;
  /** 归一化后偏移 [x,y,z]（本地单位） */
  offset?: [number, number, number];
  /** 是否把包围盒底面贴到 y=0，默认 true（heli 默认 false，见下） */
  groundAlign?: boolean;
  /** 炮管基准俯仰（弧度，负=抬头）；间瞄武器保留仰角基准，默认 0 */
  gunBaseRotX?: number;
  /** 无队伍色材质时自动色带的相对高度/纵向位置（占包围盒高/长的比例） */
  teamStripeY?: number;
  teamStripeZ?: number;
}

// 默认值按现有程序化模型本地尺寸量取（坦克含炮管总长≈9.4，任务口径约 9.5m）：
// tank_mbt 9.5 / ifv 含机关炮≈7.0 / artillery 含炮管≈6.6 / heli 旋翼直径≈7.7 / bunker 7.0
export const MODEL_TRANSFORMS: Record<ModelName, ModelTransform> = {
  // —— 装甲车辆（targetLength 按程序化模型本地包围盒估：车体+炮管/发射架全长）——
  tank_mbt: { targetLength: 9.5, rotationY: Math.PI },
  tank_light: { targetLength: 8.1, rotationY: Math.PI },   // 程序化坦克×0.86
  tank_heavy: { targetLength: 11.3, rotationY: Math.PI },  // 程序化坦克×1.2
  apc: { targetLength: 6.2, rotationY: Math.PI },          // 车体 5.2+楔形车头
  ifv: { targetLength: 7.0, rotationY: Math.PI },
  recon: { targetLength: 5.3, rotationY: Math.PI },
  // —— 火力/防空/电子战（履带底盘 4.9 + 发射架/面板外伸）——
  artillery: { targetLength: 6.6, rotationY: Math.PI, gunBaseRotX: 0 },
  mlrs: { targetLength: 5.6, rotationY: Math.PI },
  tos: { targetLength: 5.6, rotationY: Math.PI },
  aa_vehicle: { targetLength: 5.4, rotationY: Math.PI },
  ew_vehicle: { targetLength: 5.2, rotationY: Math.PI },
  missile_launcher: { targetLength: 5.8, rotationY: Math.PI },
  // —— 空军（飞行高度由 Unit 控制：air 单位 group.y=+16；GLB 原点在地面，
  //    groundAlign=false + offset 下移使机身中心对齐程序化原点）——
  heli: { targetLength: 7.7, rotationY: Math.PI, groundAlign: false, offset: [0, -1.4, 0], teamStripeY: 0.62, teamStripeZ: -0.34 },
  fighter: { targetLength: 10, rotationY: Math.PI, groundAlign: false, offset: [0, -0.6, 0], teamStripeY: 0.55, teamStripeZ: -0.2 }, // 翼展 10 为水平最大边
  bomber: { targetLength: 13, rotationY: Math.PI, groundAlign: false, offset: [0, -0.8, 0], teamStripeY: 0.55, teamStripeZ: -0.2 },  // 翼展 13
  drone: { targetLength: 5.8, rotationY: Math.PI, groundAlign: false, offset: [0, -0.3, 0], teamStripeY: 0.6, teamStripeZ: 0 },
  loitering: { targetLength: 4.5, rotationY: Math.PI, groundAlign: false, offset: [0, -0.2, 0], teamStripeY: 0.6, teamStripeZ: 0 },
  // —— 支援卡车（车架 6.2 + 保险杠/尾部物资 ≈6.7）——
  supply_truck: { targetLength: 6.7, rotationY: Math.PI },
  command: { targetLength: 6.7, rotationY: Math.PI },
  minelayer: { targetLength: 6.7, rotationY: Math.PI },
  // —— 工事/建筑 ——
  bunker: { targetLength: 7.0, rotationY: Math.PI, teamStripeY: 0.99, teamStripeZ: 0.3 },
  radar: { targetLength: 4.6, rotationY: Math.PI, teamStripeY: 0.35, teamStripeZ: 0.3 },
  hq: { targetLength: 11, rotationY: Math.PI, teamStripeY: 0.5, teamStripeZ: 0.35 },
  // —— 步兵（按身高归一：程序化士兵高约 2.35，单兵/班组 GLB 都稳）——
  soldier: { targetLength: 4.4, targetHeight: 2.35, rotationY: Math.PI, teamStripeY: 0.78, teamStripeZ: -0.1 },
  mortar_team: { targetLength: 4.4, targetHeight: 2.35, rotationY: Math.PI, teamStripeY: 0.78, teamStripeZ: -0.1 },
  // 场景模型按 GLB 世界包围盒换算（归一按水平最大边，非高度）：
  // building_ruin 本体 12×9m/檐高 9.6m，但含散落瓦砾的包围盒为 14.91×13.33m、高 13.05m（含天线）；
  //   targetLength 14 → 缩放 0.94，本体约 11.3×8.5m、檐高约 9.0m、全高约 12.3m（旧值 12 会把本体压到 9.7m 宽）。
  // tree_pine 包围盒 5.15×5.15m、高 10.4m；targetLength 5.1 → 高约 10.3m（旧值 3 只有约 6.1m，明显偏矮）。
  // tree_broad 包围盒 7.05×7.01m、高 8.8m；targetLength 6.8 → 高约 8.5m、冠径约 6.8m（旧值 5 只有约 6.2m）。
  building_ruin: { targetLength: 14 },
  tree_pine: { targetLength: 5.1 },
  tree_broad: { targetLength: 6.8 },
};

/** 单个可转动车轮/负重轮枢轴（GLB 提取或程序化模型共用同一形状，Unit 统一驱动）。
 *  坐标口径：side/localX/localZ/radius/halfTrack 均为单位本地空间（holder 归一后、
 *  def.scale 之前；前方 +Z，side=+1 为模型 +X 侧）。spin 枢轴本身位于模板空间，
 *  spinSign 把“前进滚动”换算到枢轴 rotation.x 的符号（GLB holder 旋转 PI 时为 -1）。 */
export interface WheelRig {
  spin: THREE.Object3D;
  steer?: THREE.Object3D;
  side: -1 | 1;
  radius: number;
  kind: 'road' | 'sprocket' | 'roller' | 'wheel';
  steerable: boolean;
  spinSign: 1 | -1;
  /** 枢轴初始 y（枢轴父空间，独立悬挂贴地基准） */
  baseY: number;
  /** 世界垂向位移 → 枢轴父空间位移的换算（1/(归一缩放)，Unit 再除 def.scale） */
  invScale: number;
  localX: number;
  localZ: number;
}

/** 一侧履带的滚动纹理（每单位实例独立 texture，offset 互不干扰） */
export interface TrackRig {
  side: -1 | 1;
  texture: THREE.Texture;
  /** 一个纹理周期（单链节）在单位本地空间的长度 */
  pitch: number;
}

export interface ClonedModel {
  group: THREE.Group;
  /** 动画枢轴（已包装，rotation 语义与程序化模型一致）；找不到对应节点则为 undefined */
  turret?: THREE.Object3D;
  barrel?: THREE.Object3D;
  rotor?: THREE.Object3D;
  tailRotor?: THREE.Object3D;
  radar?: THREE.Object3D;
  /** 归一化后包围盒（本地单位） */
  size: THREE.Vector3;
  /** 提取的车轮/负重轮/驱动轮/托带轮枢轴（无则空数组） */
  wheels: WheelRig[];
  /** 左右履带滚动纹理（轮式/步兵/飞机为空数组） */
  tracks: TrackRig[];
  /** GLB 自带鞭状天线枢轴（基座处，Unit 弹簧弯曲；不再叠加假天线） */
  antennas: THREE.Object3D[];
  /** 左右轮/履带中心距之半（单位本地，差速用） */
  halfTrack: number;
  /** 转向轴距（转向轮组中心到非转向轮组中心，单位本地；无转向轮为 0） */
  wheelBase: number;
  /** 旋翼/螺旋桨转轴：直升机 'y'，无人机/巡飞弹尾推桨 'z' */
  rotorAxis: 'y' | 'z';
  /** 模板→单位本地的归一缩放系数 */
  scaleFactor: number;
}

type LoadState = 'idle' | 'loading' | 'ready' | 'failed';
interface Entry {
  state: LoadState;
  template?: THREE.Group;
  promise?: Promise<boolean>;
  /** 模板是否带队伍色材质（决定克隆时是否需要自动色带） */
  hasTeamMat?: boolean;
}
const cache = new Map<ModelName, Entry>();
const loader = new GLTFLoader();
const draco = new DRACOLoader();
draco.setDecoderPath('https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/libs/draco/');
loader.setDRACOLoader(draco);

function modelUrl(name: ModelName): string {
  const base = (import.meta as any).env?.BASE_URL ?? '/';
  return `${base.replace(/\/?$/, '/')}models/${name}.glb`;
}

const TEAM_MAT_RE = /team|accent|stripe|marking/i;
function isTeamMaterial(m: THREE.Material): boolean {
  return TEAM_MAT_RE.test(m.name || '') || !!(m.userData && (m.userData as any).teamTint);
}

/** GLB 材质分类表（实测 28 个 GLB：除迷彩外全是纯色、无 normal/roughness/ao 贴图，
 *  这是“几何像素/塑料感”的主因）。按材质名分级：
 *  - 注入程序化 normal+roughness（不注入 albedo，避免与 baseColor 相乘变黑）；
 *  - 注入对象空间表面细节着色器（污渍/积尘/掉漆/雨痕/凹凸，与 UV 无关）；
 *  - 修正物理参数：涂装 metalness 压到电介质区间、粗糙度下限防塑料高光、
 *    env 分级（涂装 0.78 / 裸金属 1.15 / 玻璃 1.7 / 织物混凝土 0.4）。
 *  [正则, 细节profile, 纹理kind, normalScale, env, roughMin, roughMax, metalMin, metalMax] */
type MatClass = [RegExp, SurfaceProfile | null, TexKind | null, number, number, number, number, number, number];
// 程序化 roughnessMap 均值（与 Textures 各 kind 公式对应），用于反算乘子
const MAP_ROUGH_MEAN: Partial<Record<TexKind, number>> = {
  paint: 0.61, fabric: 0.94, metal: 0.49, rubber: 0.88, brick: 0.92,
  concrete: 0.9, dirt: 0.92, rust: 0.9, wood: 0.86,
};
const MAT_CLASSES: MatClass[] = [
  [/glass|optic|lens|window/, null, null, 0, 1.7, 0.05, 0.16, 0, 0.25],
  [/team|accent|stripe|marking|red_light|lamp|cross/, null, null, 0, 0.7, 0.35, 0.7, 0, 0.3],
  [/skin|face|hair/, null, null, 0, 0.5, 0.55, 0.8, 0, 0.05],
  [/airframe/, 'paint', 'paint', 0.45, 0.9, 0.42, 0.6, 0, 0.3],
  [/armor|era|dish|paint/, 'paint', 'paint', 0.55, 0.78, 0.56, 0.78, 0, 0.22],
  [/uniform|webbing|canvas|sandbag/, 'fabric', 'fabric', 0.6, 0.35, 0.85, 1, 0, 0.05],
  [/track/, 'track', 'rust', 0.7, 0.95, 0.6, 0.85, 0.55, 0.85], // 履带取锈蚀粗糙图（金属图太光滑）
  [/steel/, 'metal', 'metal', 0.55, 1.2, 0.32, 0.58, 0.75, 0.95],
  [/dark_metal|metal|chrome|exhaust/, 'metal', 'metal', 0.55, 1.05, 0.42, 0.68, 0.65, 0.9],
  [/rubber|tire|tyre|boot/, 'rubber', 'rubber', 0.55, 0.45, 0.82, 1, 0, 0.05],
  [/brick/, 'brick', 'brick', 0.85, 0.42, 0.88, 1, 0, 0.05],
  [/concrete|cement|stone/, 'concrete', 'concrete', 0.8, 0.45, 0.88, 1, 0, 0.05],
  [/soil|dirt/, 'matte', 'dirt', 0.8, 0.38, 0.9, 1, 0, 0.05],
  [/char|rust/, 'metal', 'rust', 0.85, 0.55, 0.85, 1, 0, 0.3],
  [/wood|bark/, 'wood', 'wood', 0.8, 0.42, 0.8, 1, 0, 0.05],
  [/leaf/, 'matte', null, 0, 0.38, 0.85, 1, 0, 0.05],
];
function classifyMaterial(std: THREE.MeshStandardMaterial): void {
  const name = (std.name || '').toLowerCase();
  const cls = MAT_CLASSES.find(([re]) => re.test(name));
  if (!cls) {
    // 未知材质按粗糙/金属度兜底分类（与 UnitModels.flat 同口径）
    const rough = std.roughness ?? 0.7, metal = std.metalness ?? 0;
    std.envMapIntensity = rough <= 0.28 ? 1.6 : metal >= 0.55 ? 1.15 : rough >= 0.88 ? 0.4 : 0.78;
    if (rough > 0.28) applySurfaceDetail(std, metal >= 0.4 ? 'metal' : rough >= 0.88 ? 'matte' : 'paint');
    return;
  }
  const [, profile, texKind, nScale, env, rMin, rMax, mMin, mMax] = cls;
  std.envMapIntensity = env;
  // rMin/rMax 是“有效粗糙度”目标；注入 roughnessMap 后 material.roughness 只是乘子，
  // 须按贴图均值反算（否则 0.52×0.66=0.34 又变塑料高光）
  const targetRough = THREE.MathUtils.clamp(std.roughness ?? 0.7, rMin, rMax);
  std.metalness = THREE.MathUtils.clamp(std.metalness ?? 0, mMin, mMax);
  if (texKind && !std.normalMap) {
    const set = getPBR(texKind, 1, 1);
    std.normalMap = set.normalMap;
    std.normalScale.set(nScale, nScale);
    if (!std.roughnessMap) {
      std.roughnessMap = set.roughnessMap;
      const mean = MAP_ROUGH_MEAN[texKind] ?? 0.8;
      std.roughness = THREE.MathUtils.clamp(targetRough / mean, 0.3, 1);
    } else std.roughness = targetRough;
  } else std.roughness = targetRough;
  if (std.aoMap) std.aoMapIntensity = 0.8;
  if (profile) applySurfaceDetail(std, profile);
}

/** 模板材质统一处理：阴影 + 材质分类分级 + 贴图各向异性拉满
 *  （GLB 自带迷彩贴图 anisotropy 默认 1，掠射角发糊；模板不在场景里，
 *  PostFX.refreshAnisotropy 遍历不到，必须在此直接设） */
function prepareTemplate(root: THREE.Group): boolean {
  let hasTeamMat = false;
  const seen = new Set<THREE.Material>();
  root.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    let transparent = false;
    for (const m of mats) {
      if (!m) continue;
      if (isTeamMaterial(m)) hasTeamMat = true;
      if (!seen.has(m)) {
        seen.add(m);
        const std = m as THREE.MeshStandardMaterial;
        if (std.isMeshStandardMaterial || (std as any).isMeshPhysicalMaterial) {
          classifyMaterial(std);
          for (const t of [std.map, std.normalMap, std.roughnessMap, std.metalnessMap, std.aoMap, std.emissiveMap]) {
            if (t && t.anisotropy !== 16) { t.anisotropy = 16; t.needsUpdate = true; }
          }
        }
      }
      if ((m as THREE.Material).transparent) transparent = true;
    }
    mesh.castShadow = !transparent;
    mesh.receiveShadow = true;
  });
  return hasTeamMat;
}


/** 地面车辆模型：提取真车轮/履带/天线枢轴（飞机起落架、工事、步兵不提取） */
const RIG_MODELS = new Set<ModelName>([
  'tank_mbt', 'tank_light', 'tank_heavy', 'ifv', 'artillery', 'tos', 'aa_vehicle',
  'apc', 'recon', 'supply_truck', 'command', 'minelayer', 'ew_vehicle', 'mlrs',
  'missile_launcher',
]);
const ANCHOR_KIND: Record<string, WheelRig['kind']> = {
  road_wheel: 'road', sprocket: 'sprocket', return_roller: 'roller', tire: 'wheel',
};
const FOLLOWER_RE = /^(wheel_hub|hub|rim|tread|bolt|lug|wheel_bolt)$/;
// GLTFLoader 会清洗节点名：Blender 的 road_wheel.001 变成 road_wheel001，两种后缀都剥
function baseNodeName(n: string): string { return n.replace(/[._]?\d+$/, ''); }

/** 网格几何变换到目标空间（rel = 目标空间逆矩阵 × 网格世界矩阵），统一属性集保证可合并 */
function geoInSpace(mesh: THREE.Mesh, rel: THREE.Matrix4): THREE.BufferGeometry {
  let geo = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry.clone();
  for (const attr of Object.keys(geo.attributes)) {
    if (!['position', 'normal', 'uv'].includes(attr)) geo.deleteAttribute(attr);
  }
  if (!geo.attributes.normal) geo.computeVertexNormals();
  if (!geo.attributes.uv) {
    const n = geo.attributes.position.count;
    geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
  }
  geo.applyMatrix4(rel);
  return geo;
}

/** 网格在 root 空间下的包围盒 */
function boxInRoot(mesh: THREE.Mesh, rootInv: THREE.Matrix4): THREE.Box3 {
  mesh.geometry.computeBoundingBox();
  const rel = new THREE.Matrix4().multiplyMatrices(rootInv, mesh.matrixWorld);
  return mesh.geometry.boundingBox!.clone().applyMatrix4(rel);
}

function mergeByMaterial(
  items: { mesh: THREE.Mesh; geo: THREE.BufferGeometry }[],
  parent: THREE.Object3D,
): void {
  const byMat = new Map<THREE.Material, THREE.BufferGeometry[]>();
  for (const it of items) {
    const mat = it.mesh.material as THREE.Material;
    let arr = byMat.get(mat);
    if (!arr) { arr = []; byMat.set(mat, arr); }
    arr.push(it.geo);
  }
  for (const [mat, geos] of byMat) {
    const merged = geos.length === 1 ? geos[0] : mergeGeometries(geos, false);
    if (!merged) continue;
    const m = new THREE.Mesh(merged, mat);
    m.castShadow = true; m.receiveShadow = true;
    parent.add(m);
  }
}

/**
 * 按材质合并静态件（Blender 模型数百节点，不合并 draw call 爆炸），
 * 同时把真动态件从静态合并中摘出来（旧版全部合并 = 履带/轮子永远不动，
 * 只能靠叠加假件冒充，假件按含炮管包围盒定位必然飞出车体）：
 * - track_link/track_pad 按左右侧分区合并，UV 改写为履带回路弧长坐标，
 *   克隆时注入程序化链节纹理并靠 offset 滚动（上下两段方向相反，见 loopS）；
 * - road_wheel/sprocket/return_roller/tire 为轮心锚点，wheel_hub/hub/rim/
 *   tread/bolt/lug/wheel_bolt 按同侧最近轮心归组，合并进该轮的旋转枢轴
 *   （轮式车外层再套转向枢轴，前轴组 steerable）；
 * - antenna 提取为基座枢轴（弯曲动画），antenna_base 保持静态。
 * 分区：车体 / Turret / Barrel / Rotor / TailRotor / Radar 各自内部按材质合并。
 */
function mergeStatic(root: THREE.Group, modelName: ModelName): void {
  try {
    root.updateMatrixWorld(true);
    const rootInv = new THREE.Matrix4().copy(root.matrixWorld).invert();
    const parts: THREE.Object3D[] = [root];
    for (const n of ['Turret', 'Barrel', 'Rotor', 'TailRotor', 'Radar']) {
      const node = findNode(root, n);
      if (node && node !== root) parts.push(node);
    }
    const rig = RIG_MODELS.has(modelName);
    const meshes: THREE.Mesh[] = [];
    root.traverse((o) => { if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh); });

    interface Anchor {
      mesh: THREE.Mesh; center: THREE.Vector3; radius: number;
      kind: WheelRig['kind']; followers: THREE.Mesh[];
    }
    const anchors: Anchor[] = [];
    const trackMeshes: { mesh: THREE.Mesh; side: number; isPad: boolean; box: THREE.Box3 }[] = [];
    const antennaMeshes: THREE.Mesh[] = [];
    const followerMeshes: THREE.Mesh[] = [];
    const staticMeshes: THREE.Mesh[] = [];
    for (const mesh of meshes) {
      if (Array.isArray(mesh.material)) { staticMeshes.push(mesh); continue; }
      const base = baseNodeName(mesh.name || '');
      if (rig && ANCHOR_KIND[base]) {
        const box = boxInRoot(mesh, rootInv);
        const center = box.getCenter(new THREE.Vector3());
        const size = box.getSize(new THREE.Vector3());
        anchors.push({
          mesh, center, kind: ANCHOR_KIND[base], followers: [],
          radius: Math.max(size.y, size.z) / 2,
        });
      } else if (rig && (base === 'track_link' || base === 'track_pad')) {
        const box = boxInRoot(mesh, rootInv);
        const center = box.getCenter(new THREE.Vector3());
        trackMeshes.push({ mesh, side: center.x < 0 ? -1 : 1, isPad: base === 'track_pad', box });
      } else if (rig && base === 'antenna') {
        antennaMeshes.push(mesh);
      } else if (rig && FOLLOWER_RE.test(base)) {
        followerMeshes.push(mesh);
      } else {
        staticMeshes.push(mesh);
      }
    }
    // 跟随件（轮毂/轮辋/胎纹块/螺栓）归入同侧最近轮心；找不到轮心的回静态合并
    for (const mesh of followerMeshes) {
      const box = boxInRoot(mesh, rootInv);
      const c = box.getCenter(new THREE.Vector3());
      let best: Anchor | null = null; let bestD = Infinity;
      for (const a of anchors) {
        if ((a.center.x < 0) !== (c.x < 0)) continue;
        const d = Math.hypot(c.y - a.center.y, c.z - a.center.z);
        if (d < bestD) { bestD = d; best = a; }
      }
      if (best && bestD <= Math.max(0.9, best.radius * 1.7)) best.followers.push(mesh);
      else staticMeshes.push(mesh);
    }

    // —— 车轮枢轴 ——
    // 转向判定：模板前方为 -Z，前轴组 = z 明显小于轴距中心的轮（8x8 前两轴、卡车前轴）
    const tireAnchors = anchors.filter((a) => a.kind === 'wheel');
    let steerZMax = -Infinity;
    if (tireAnchors.length) {
      const zs = tireAnchors.map((a) => a.center.z);
      const zMin = Math.min(...zs), zMax = Math.max(...zs);
      steerZMax = (zMin + zMax) / 2 - (zMax - zMin) * 0.12;
    }
    anchors.forEach((a, i) => {
      const steerable = a.kind === 'wheel' && a.center.z < steerZMax;
      const spin = new THREE.Group();
      spin.name = `wheel_spin_${i}`;
      spin.userData = {
        rigWheel: 1, side: a.center.x < 0 ? -1 : 1, radius: a.radius,
        kind: a.kind, steerable: steerable ? 1 : 0,
        cx: a.center.x, cy: a.center.y, cz: a.center.z,
      };
      const items = [a.mesh, ...a.followers].map((mesh) => {
        const rel = new THREE.Matrix4().multiplyMatrices(rootInv, mesh.matrixWorld);
        rel.premultiply(new THREE.Matrix4().makeTranslation(-a.center.x, -a.center.y, -a.center.z));
        return { mesh, geo: geoInSpace(mesh, rel) };
      });
      // 螺栓钢材质并入轮毂材质合并（每轮少一个 draw call，螺栓小件色差可忽略）
      const hubMat = items.find((it) => /hub/.test(baseNodeName(it.mesh.name || '')))
        ?.mesh.material as THREE.Material | undefined;
      if (hubMat) {
        for (const it of items) {
          if ((it.mesh.material as THREE.Material).name === 'steel') {
            it.mesh = { material: hubMat } as THREE.Mesh;
          }
        }
      }
      mergeByMaterial(items, spin);
      for (const mesh of [a.mesh, ...a.followers]) mesh.removeFromParent();
      if (steerable) {
        const steer = new THREE.Group();
        steer.name = `wheel_steer_${i}`;
        steer.userData = { rigSteer: 1 };
        steer.position.copy(a.center);
        steer.add(spin);
        root.add(steer);
      } else {
        spin.position.copy(a.center);
        root.add(spin);
      }
    });

    // —— 履带分区合并 + 回路弧长 UV ——
    for (const side of [-1, 1]) {
      const sideMeshes = trackMeshes.filter((t) => t.side === side);
      if (!sideMeshes.length) continue;
      const bbox = new THREE.Box3();
      for (const t of sideMeshes) bbox.union(t.box);
      const bSize = bbox.getSize(new THREE.Vector3());
      const cx = (bbox.min.x + bbox.max.x) / 2;
      const yc = (bbox.min.y + bbox.max.y) / 2;
      const R = Math.max(0.1, bSize.y / 2);
      const halfLen = Math.max(0.1, bSize.z / 2 - R); // 直线段半长
      const loopLen = 4 * halfLen + 2 * Math.PI * R;
      const links = sideMeshes.filter((t) => !t.isPad).length;
      const pitch = loopLen / Math.max(8, links || 64);
      // 回路弧长 s：前进时履带相对车体的循环方向（上段向前、下段向后）。
      // 模板前方 -Z：上段 s 随 -z 增大，下段 s 随 +z 增大，前/后弧连续衔接。
      // 纹理 offset.y 递减 => 图案沿 +s 移动（见 Unit 驱动符号）。
      const loopS = (y: number, z: number): number => {
        if (z < -halfLen) { // 前弧（中心 z=-halfLen）：上段末端 -> 下段起点
          const phi = Math.atan2(-(z + halfLen), y - yc); // 0(顶)..PI(底)
          return 2 * halfLen + R * Math.max(0, Math.min(Math.PI, phi));
        }
        if (z > halfLen) { // 后弧：下段末端 -> 上段起点
          const phi = Math.atan2(z - halfLen, -(y - yc));
          return 4 * halfLen + Math.PI * R + R * Math.max(0, Math.min(Math.PI, phi));
        }
        return y >= yc ? halfLen - z : 2 * halfLen + Math.PI * R + (z + halfLen);
      };
      for (const isPad of [false, true]) {
        const group = sideMeshes.filter((t) => t.isPad === isPad);
        if (!group.length) continue;
        const geos = group.map((t) => {
          const rel = new THREE.Matrix4().multiplyMatrices(rootInv, t.mesh.matrixWorld);
          const geo = geoInSpace(t.mesh, rel);
          const pos = geo.attributes.position;
          const uv = geo.attributes.uv as THREE.BufferAttribute;
          for (let v = 0; v < pos.count; v++) {
            const u = THREE.MathUtils.clamp((pos.getX(v) - cx) / Math.max(0.01, bSize.x) + 0.5, 0, 1);
            uv.setXY(v, u, loopS(pos.getY(v), pos.getZ(v)) / pitch);
          }
          uv.needsUpdate = true;
          return geo;
        });
        const merged = geos.length === 1 ? geos[0] : mergeGeometries(geos, false);
        if (!merged) continue;
        const m = new THREE.Mesh(merged, group[0].mesh.material as THREE.Material);
        m.name = `track_scroll_${side < 0 ? 'L' : 'R'}${isPad ? '_pad' : ''}`;
        m.userData = { rigTrack: 1, side, pitch, isPad: isPad ? 1 : 0 };
        m.castShadow = true; m.receiveShadow = true;
        root.add(m);
      }
      for (const t of sideMeshes) t.mesh.removeFromParent();
    }

    // —— 天线基座枢轴 ——
    antennaMeshes.forEach((mesh, i) => {
      const box = boxInRoot(mesh, rootInv);
      const c = box.getCenter(new THREE.Vector3());
      const pivot = new THREE.Group();
      pivot.name = `antenna_pivot_${i}`;
      pivot.userData = { rigAntenna: 1 };
      pivot.position.set(c.x, box.min.y, c.z);
      const rel = new THREE.Matrix4().multiplyMatrices(rootInv, mesh.matrixWorld);
      rel.premultiply(new THREE.Matrix4().makeTranslation(-c.x, -box.min.y, -c.z));
      const m = new THREE.Mesh(geoInSpace(mesh, rel), mesh.material as THREE.Material);
      m.castShadow = false; m.receiveShadow = true;
      pivot.add(m);
      mesh.removeFromParent();
      root.add(pivot);
    });

    // —— 其余静态件按分区+材质合并 ——
    const buckets = new Map<string, { part: THREE.Object3D; mat: THREE.Material; geos: THREE.BufferGeometry[]; cast: boolean }>();
    for (const mesh of staticMeshes) {
      if (Array.isArray(mesh.material)) continue;
      let part: THREE.Object3D = root;
      let cur: THREE.Object3D | null = mesh;
      while (cur && cur !== root) { if (parts.includes(cur)) { part = cur; break; } cur = cur.parent; }
      const key = `${parts.indexOf(part)}|${mesh.material.uuid}`;
      let b = buckets.get(key);
      if (!b) { b = { part, mat: mesh.material, geos: [], cast: mesh.castShadow }; buckets.set(key, b); }
      const rel = new THREE.Matrix4().copy(part.matrixWorld).invert().multiply(mesh.matrixWorld);
      b.geos.push(geoInSpace(mesh, rel));
      mesh.removeFromParent();
    }
    for (const b of buckets.values()) {
      if (!b.geos.length) continue;
      const merged = b.geos.length === 1 ? b.geos[0] : mergeGeometries(b.geos, false);
      if (!merged) continue;
      const m = new THREE.Mesh(merged, b.mat);
      m.castShadow = b.cast; m.receiveShadow = true;
      b.part.add(m);
    }
  } catch (err) {
    console.warn('[ModelLoader] 静态合并失败，保留原始节点', err);
  }
}

function loadOne(name: ModelName): Promise<boolean> {
  let e = cache.get(name);
  if (!e) { e = { state: 'idle' }; cache.set(name, e); }
  if (e.state === 'ready') return Promise.resolve(true);
  if (e.state === 'loading' && e.promise) return e.promise;
  e.state = 'loading';
  e.promise = new Promise<boolean>((resolve) => {
    try {
      // GLB 以 base64 分片分发：拼回 ArrayBuffer 后 parse
      const partCount = MODEL_PARTS[name] ?? 0;
      if (partCount > 0) {
        const base = modelUrl(name).replace(/\.glb$/, '');
        Promise.all(Array.from({ length: partCount }, (_, i) =>
          fetch(`${base}.b64.${String(i).padStart(2, '0')}.txt`).then((r) => {
            if (!r.ok) throw new Error(`part ${i} ${r.status}`);
            return r.text();
          })))
          .then((chunks) => {
            const bin = atob(chunks.join(''));
            const buf = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
            loader.parse(buf.buffer, '', (gltf) => {
              try {
                const scene = gltf.scene as THREE.Group;
                const box = new THREE.Box3().setFromObject(scene);
                const size = box.getSize(new THREE.Vector3());
                if (!isFinite(size.x + size.y + size.z) || Math.max(size.x, size.z) < 1e-4) throw new Error('empty bounding box');
                e!.hasTeamMat = prepareTemplate(scene);
                mergeStatic(scene, name);
                e!.template = scene;
                e!.state = 'ready';
                resolve(true);
              } catch (err) {
                console.warn(`[ModelLoader] ${name} 处理失败，回退程序化模型`, err);
                e!.state = 'failed'; resolve(false);
              }
            }, (err) => {
              console.warn(`[ModelLoader] ${name} 解析失败，回退程序化模型`, err);
              e!.state = 'failed'; resolve(false);
            });
          })
          .catch((err) => {
            console.warn(`[ModelLoader] ${name} 分片加载失败，回退程序化模型`, err);
            e!.state = 'failed'; resolve(false);
          });
        return;
      }
      loader.load(
        modelUrl(name),
        (gltf) => {
          try {
            const scene = gltf.scene as THREE.Group;
            const box = new THREE.Box3().setFromObject(scene);
            const size = box.getSize(new THREE.Vector3());
            if (!isFinite(size.x + size.y + size.z) || Math.max(size.x, size.z) < 1e-4) {
              throw new Error('empty bounding box');
            }
            e!.hasTeamMat = prepareTemplate(scene);
            mergeStatic(scene, name);
            e!.template = scene;
            e!.state = 'ready';
            resolve(true);
          } catch (err) {
            console.warn(`[ModelLoader] ${name}.glb 处理失败，回退程序化模型`, err);
            e!.state = 'failed';
            resolve(false);
          }
        },
        undefined,
        (err) => {
          console.warn(`[ModelLoader] ${name}.glb 加载失败（文件未就绪？），回退程序化模型`, err);
          e!.state = 'failed';
          resolve(false);
        },
      );
    } catch (err) {
      console.warn(`[ModelLoader] ${name}.glb 加载异常，回退程序化模型`, err);
      e!.state = 'failed';
      resolve(false);
    }
  });
  return e.promise;
}

/**
 * 预加载 GLB 模板。父级在开局前调用：await preloadModels()。
 * 带超时兜底：超时未到的模型本局先用程序化版，后台加载完后下一局/新部署单位自动用 GLB。
 * 永不 reject。默认并行加载全部单位模型（去重后 24 个）；传 names 可含场景模型。
 */
export function preloadModels(timeoutMs = 25000, names?: ModelName[]): Promise<void> {
  const list = [...new Set(names ?? (Object.values(UNIT_MODEL_MAP) as ModelName[]))];
  const all = Promise.allSettled(list.map((n) => loadOne(n))).then(() => undefined);
  if (!isFinite(timeoutMs) || timeoutMs <= 0) return all;
  return Promise.race([
    all,
    new Promise<void>((r) => setTimeout(r, timeoutMs)),
  ]);
}

export function isModelReady(name: ModelName): boolean {
  return cache.get(name)?.state === 'ready';
}

/** 找命名节点：精确名优先，其次大小写不敏感包含（Turret.001 等后缀） */
function findNode(root: THREE.Object3D, want: string): THREE.Object3D | undefined {
  const exact = root.getObjectByName(want);
  if (exact) return exact;
  const w = want.toLowerCase();
  let found: THREE.Object3D | undefined;
  root.traverse((n) => {
    if (!found && n !== root && n.name && n.name.toLowerCase().includes(w)) found = n;
  });
  return found;
}

/**
 * 给动画节点套一层枢轴 Group：枢轴继承节点位置、rotation 归零，
 * 原节点保留自身 rotation 作为子节点。这样无论 Blender 节点带什么烘焙旋转，
 * Unit 侧 rotation.y（炮塔/旋翼）、rotation.x（炮管俯仰）语义都与程序化模型一致。
 */
function wrapPivot(node: THREE.Object3D): THREE.Object3D {
  const parent = node.parent;
  if (!parent) return node;
  const pivot = new THREE.Group();
  pivot.name = `${node.name}_pivot`;
  pivot.position.copy(node.position);
  parent.add(pivot);
  pivot.add(node);
  node.position.set(0, 0, 0);
  return pivot;
}


// ===== 双方皮肤差异 =====
// 蓝方：北约深绿/多地形迷彩（色相拉向深绿、明度压低、饱和微升）+ 蓝色标识
// 红方：俄式橄榄绿偏黄/沙漠褐迷彩（色相拉向黄褐、明度微升、饱和微降）+ 红色标识
// 只动涂装/迷彩/制服/混凝土类材质；玻璃/履带/轮胎/皮肤/裸金属/近黑件不动，
// 避免荧光卡通。克隆材质每队一份缓存共享，模板材质本身不改。
export const TEAM_SKIN = {
  blue: { hueTarget: 0.35, huePull: 0.46, satMul: 1.10, lightMul: 0.88, mapTint: 0xb9cec0 },
  red: { hueTarget: 0.115, huePull: 0.5, satMul: 0.96, lightMul: 1.06, mapTint: 0xf0dcb2 },
} as const;
const SKIN_SKIP_RE = /glass|optic|lens|window|track|tire|tyre|rubber|skin|face|hair|light|lamp|black|chrome|steel|exhaust/i;
function isSkinMaterial(m: THREE.Material): boolean {
  const std = m as THREE.MeshStandardMaterial;
  if (!std.isMeshStandardMaterial && !(std as any).isMeshPhysicalMaterial) return false;
  if (!std.color || SKIN_SKIP_RE.test(m.name || '')) return false;
  const hsl = { h: 0, s: 0, l: 0 };
  std.color.getHSL(hsl);
  if (hsl.l < 0.1) return false;                       // 近黑件（轮胎/阴影件）
  if ((std.metalness ?? 0) > 0.6 && hsl.s < 0.18) return false; // 裸金属灰
  return true;
}
const skinMatCache = new Map<string, THREE.Material>();
function skinMaterial(src: THREE.Material, team: Team): THREE.Material {
  const key = `${src.uuid}_${team}`;
  let m = skinMatCache.get(key);
  if (m) return m;
  m = src.clone();
  const std = m as THREE.MeshStandardMaterial;
  const prof = (src.userData as any)?.surfaceDetail as SurfaceProfile | undefined;
  if (prof) applySurfaceDetail(std, prof); // clone 丢失 onBeforeCompile，必须重挂
  const skin = TEAM_SKIN[team];
  const isConcrete = /concrete|cement|stone/i.test(src.name || '');
  const pull = isConcrete ? skin.huePull * 0.45 : skin.huePull; // 混凝土只轻微冷/暖偏
  const hsl = { h: 0, s: 0, l: 0 };
  std.color.getHSL(hsl);
  if (std.map && hsl.l > 0.82 && hsl.s < 0.2) {
    // 迷彩贴图 + 近白 color：直接用队伍色调乘子染贴图（最常见情况）
    std.color.setHex(skin.mapTint);
  } else if (hsl.s < 0.08 && hsl.l > 0.6) {
    // 无贴图浅灰/米白涂装（飞机蒙皮/混凝土）：轻染队伍倾向
    std.color.setHex(skin.mapTint).lerp(new THREE.Color().setHSL(hsl.h, hsl.s, hsl.l), 0.45);
  } else {
    // 有色涂装/制服：色相拉向队伍基准 + 饱和/明度偏移
    let dh = skin.hueTarget - hsl.h;
    if (dh > 0.5) dh -= 1; else if (dh < -0.5) dh += 1;
    hsl.h = (hsl.h + dh * pull + 1) % 1;
    hsl.s = THREE.MathUtils.clamp(hsl.s * skin.satMul, 0, 0.62);
    hsl.l = THREE.MathUtils.clamp(hsl.l * (isConcrete ? (1 + (skin.lightMul - 1) * 0.4) : skin.lightMul), 0.06, 0.85);
    std.color.setHSL(hsl.h, hsl.s, hsl.l);
  }
  skinMatCache.set(key, m);
  return m;
}

// 队伍色材质克隆缓存：同一模板材质每队只克隆一份，克隆体间共享
const teamMatCache = new Map<string, THREE.Material>();
function teamMaterial(src: THREE.Material, team: Team): THREE.Material {
  const key = `${src.uuid}_${team}`;
  let m = teamMatCache.get(key);
  if (!m) {
    m = src.clone();
    const std = m as THREE.MeshStandardMaterial;
    const c = TEAM_COLOR[team];
    if (std.color) std.color.setHex(c);
    if (std.emissive) { std.emissive.setHex(c); std.emissiveIntensity = 0.38; } // 不荧光
    std.envMapIntensity = 0.7; std.roughness = Math.max(std.roughness ?? 0.5, 0.45);
    teamMatCache.set(key, m);
  }
  return m;
}

// 程序化履带链节纹理（单链节一周期：u=履带宽度方向，v=回路弧长方向）。
// 画布共享一份，每实例每侧新建 CanvasTexture 以便独立 offset 滚动。
let _trackCanvas: HTMLCanvasElement | null = null;
function makeTrackTexture(): THREE.Texture {
  if (!_trackCanvas) {
    const cv = document.createElement('canvas'); cv.width = cv.height = 128;
    const ctx = cv.getContext('2d')!;
    ctx.fillStyle = '#33352f'; ctx.fillRect(0, 0, 128, 128);          // 链节钢体
    ctx.fillStyle = '#23241f'; ctx.fillRect(0, 0, 14, 128);           // 两侧链轨
    ctx.fillRect(114, 0, 14, 128);
    ctx.fillStyle = '#1d1e1a'; ctx.fillRect(30, 18, 68, 92);          // 橡胶垫块
    ctx.fillStyle = '#26271f'; ctx.fillRect(36, 24, 56, 80);
    ctx.fillStyle = '#5a5e54'; ctx.fillRect(6, 2, 116, 9);            // 履带齿/横筋（滚动时最显眼）
    ctx.fillStyle = '#7c8074'; ctx.fillRect(6, 2, 116, 3);            // 齿顶磨亮
    ctx.fillStyle = '#171814'; ctx.fillRect(6, 118, 116, 6);          // 链节间隙阴影
    ctx.fillStyle = '#45483f'; ctx.fillRect(56, 44, 16, 40);          // 中央导向齿
    ctx.fillStyle = '#6a6e62';
    for (const [x, y] of [[22, 30], [106, 30], [22, 98], [106, 98]] as const) {
      ctx.beginPath(); ctx.arc(x, y, 5, 0, 7); ctx.fill();            // 链节螺栓
    }
    // 锈蚀/泥土斑点（确定性伪随机，避免每帧/每实例不同）
    let seed = 20261226;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let i = 0; i < 260; i++) {
      ctx.fillStyle = rnd() < 0.4 ? 'rgba(96,72,44,0.35)' : 'rgba(12,12,10,0.35)';
      ctx.beginPath(); ctx.arc(rnd() * 128, rnd() * 128, 0.6 + rnd() * 2.6, 0, 7); ctx.fill();
    }
    _trackCanvas = cv;
  }
  const tex = new THREE.CanvasTexture(_trackCanvas);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

/**
 * 从已加载模板克隆一个实例并归一化。模板未就绪/异常返回 null（调用方回退程序化）。
 * team 传 undefined 时不染色、不加色带（场景模型用）。
 */
export function cloneModel(name: ModelName, team?: Team): ClonedModel | null {
  const e = cache.get(name);
  if (!e || e.state !== 'ready' || !e.template) return null;
  try {
    const t = MODEL_TRANSFORMS[name];
    const inner = e.template.clone(true) as THREE.Group;

    // 皮肤差异 + 队伍色：标识材质染队色，涂装/迷彩/制服按队色调变换，
    // 其余材质与模板共享；变换后的克隆材质每队一份缓存共享
    if (team) {
      const swap = (m: THREE.Material) =>
        isTeamMaterial(m) ? teamMaterial(m, team)
        : isSkinMaterial(m) ? skinMaterial(m, team) : m;
      inner.traverse((node) => {
        const mesh = node as THREE.Mesh;
        if (!mesh.isMesh || !mesh.material) return;
        mesh.material = Array.isArray(mesh.material) ? mesh.material.map(swap) : swap(mesh.material);
      });
    }

    // 动画节点（先找再包装；Barrel 若在 Turret 内，包装顺序不影响父子关系）
    const turretNode = findNode(inner, 'Turret');
    const barrelNode = findNode(inner, 'Barrel');
    const tailRotorNode = findNode(inner, 'TailRotor');
    let rotorNode = findNode(inner, 'Rotor');
    if (rotorNode && rotorNode === tailRotorNode) {
      // 'Rotor' 包含匹配可能先撞上 TailRotor，再找一个非尾桨的
      rotorNode = undefined;
      inner.traverse((n) => {
        if (!rotorNode && n !== inner && n !== tailRotorNode && n.name
          && n.name.toLowerCase().includes('rotor')
          && !n.name.toLowerCase().includes('tail')) rotorNode = n;
      });
    }
    const turret = turretNode ? wrapPivot(turretNode) : undefined;
    const barrel = barrelNode ? wrapPivot(barrelNode) : undefined;
    const rotor = rotorNode && rotorNode !== tailRotorNode ? wrapPivot(rotorNode) : undefined;
    const tailRotor = tailRotorNode ? wrapPivot(tailRotorNode) : undefined;
    const radarNode = findNode(inner, 'Radar');
    const radar = radarNode ? wrapPivot(radarNode) : undefined;
    if (barrel && t.gunBaseRotX) barrel.rotation.x = t.gunBaseRotX;

    // 尺寸归一：按水平最大边缩放到 targetLength（旋转不改变最大边，先量后转）
    const box = new THREE.Box3().setFromObject(inner);
    const raw = box.getSize(new THREE.Vector3());
    const horiz = Math.max(raw.x, raw.z);
    if (!isFinite(horiz) || horiz < 1e-4) return null;
    const s = (t.targetHeight && raw.y > 1e-4
      ? t.targetHeight / raw.y
      : t.targetLength / horiz) * (t.scale ?? 1);
    if (!isFinite(s) || s <= 0) return null;

    const group = new THREE.Group();
    const holder = new THREE.Group();
    holder.add(inner);
    holder.scale.setScalar(s);
    holder.rotation.y = t.rotationY ?? 0;
    const off = t.offset ?? [0, 0, 0];
    holder.position.set(
      off[0],
      off[1] + (t.groundAlign === false ? 0 : -box.min.y * s),
      off[2],
    );
    group.add(holder);

    const size = raw.multiplyScalar(s);

    // —— 收集提取的动态枢轴，换算到单位本地口径 ——
    const rotY = t.rotationY ?? 0;
    const cosR = Math.cos(rotY), sinR = Math.sin(rotY);
    const wheels: WheelRig[] = [];
    const tracks: TrackRig[] = [];
    const antennas: THREE.Object3D[] = [];
    const trackTexBySide = new Map<number, THREE.Texture>();
    inner.traverse((node) => {
      const ud = node.userData as any;
      if (ud?.rigWheel) {
        const cx = ud.cx as number, cz = ud.cz as number;
        const localX = (cx * cosR + cz * sinR) * s + off[0];
        const localZ = (-cx * sinR + cz * cosR) * s + off[2];
        const steer = node.parent && (node.parent.userData as any)?.rigSteer
          ? node.parent : undefined;
        wheels.push({
          spin: node, steer,
          side: localX < 0 ? -1 : 1,
          radius: Math.max(0.05, (ud.radius as number) * s),
          kind: ud.kind as WheelRig['kind'],
          steerable: !!ud.steerable,
          spinSign: cosR >= 0 ? 1 : -1,
          baseY: (steer ?? node).position.y,
          invScale: 1 / s,
          localX, localZ,
        });
      } else if (ud?.rigTrack) {
        // 每侧一份独立纹理（offset 滚动互不干扰），链节/垫块两网格共享同一纹理同步
        const mesh = node as THREE.Mesh;
        const sideT = ud.side as number;
        let tex = trackTexBySide.get(sideT);
        if (!tex) {
          tex = makeTrackTexture();
          trackTexBySide.set(sideT, tex);
          const localX = sideT * cosR; // 侧别换算到单位本地（holder 旋转 PI 时翻转）
          tracks.push({
            side: localX < 0 ? -1 : 1,
            texture: tex,
            pitch: Math.max(0.03, (ud.pitch as number) * s),
          });
        }
        const src = mesh.material as THREE.MeshStandardMaterial;
        const mat = src.clone();
        mat.map = tex;
        mat.bumpMap = tex;
        mat.bumpScale = 0.4;
        // 注入的 normal/roughness 贴图 UV 与回路 UV 不匹配且 offset 不同步，摘除
        mat.normalMap = null; mat.roughnessMap = null;
        mat.metalnessMap = null; mat.aoMap = null;
        if (ud.isPad) { // 橡胶垫：同纹理压暗、非金属高粗糙
          mat.color.setHex(0x8f8f8f); mat.roughness = 0.92; mat.metalness = 0;
        } else {        // 链节钢体：纹理即 albedo，金属粗糙
          mat.color.setHex(0xffffff); mat.roughness = 0.58; mat.metalness = 0.62;
        }
        mat.envMapIntensity = 0.95;
        applySurfaceDetail(mat, 'track');
        mesh.material = mat;
      } else if (ud?.rigAntenna) {
        antennas.push(node);
      }
    });
    const halfTrack = wheels.length
      ? Math.max(...wheels.map((w) => Math.abs(w.localX))) : 0;
    let wheelBase = 0;
    const steerWheels = wheels.filter((w) => w.steerable);
    const fixedWheels = wheels.filter((w) => w.kind === 'wheel' && !w.steerable);
    if (steerWheels.length && fixedWheels.length) {
      const avg = (arr: WheelRig[]) => arr.reduce((a, w) => a + w.localZ, 0) / arr.length;
      wheelBase = Math.abs(avg(steerWheels) - avg(fixedWheels));
    }
    // 旋翼转轴判定：桨盘包围盒最薄方向即转轴（直升机水平盘='y'，尾推桨竖直盘='z'）
    let rotorAxis: 'y' | 'z' = 'y';
    if (rotorNode) {
      const rSize = new THREE.Box3().setFromObject(rotorNode).getSize(new THREE.Vector3());
      if (rSize.z <= rSize.y && rSize.z < rSize.x * 0.6) rotorAxis = 'z';
    }

    // 无队伍色材质 → 自动色带。旧版按包围盒高比例定位：包围盒含天线，
    // tank_mbt/ifv/artillery 的色带悬在炮塔上方空中。改为从上方射线贴到
    // 车体/炮塔顶面，射不中就不加（宁缺毋飞）。
    if (team && !e.hasTeamMat) {
      const stripeZ = off[2] + size.z * (t.teamStripeZ ?? -0.3);
      group.updateMatrixWorld(true);
      const ray = new THREE.Raycaster(
        new THREE.Vector3(off[0], size.y + 2, stripeZ),
        new THREE.Vector3(0, -1, 0),
      );
      const hit = ray.intersectObject(inner, true)[0];
      if (hit) {
        const stripe = new THREE.Mesh(
          new THREE.BoxGeometry(size.x * 0.55, 0.07, Math.max(0.28, size.z * 0.07)),
          new THREE.MeshStandardMaterial({
            color: TEAM_COLOR[team], emissive: TEAM_COLOR[team],
            emissiveIntensity: 0.32, roughness: 0.55, metalness: 0.05, envMapIntensity: 0.7,
          }),
        );
        stripe.name = 'team_stripe_auto';
        // hit.point 是世界坐标（group 未入场景、位于原点），即 group 本地坐标
        stripe.position.set(off[0], hit.point.y + 0.02, stripeZ);
        stripe.castShadow = false;
        stripe.receiveShadow = true;
        group.add(stripe);
      }
    }

    return {
      group, turret, barrel, rotor, tailRotor, radar, size,
      wheels, tracks, antennas, halfTrack, wheelBase, rotorAxis,
      scaleFactor: s,
    };
  } catch (err) {
    console.warn(`[ModelLoader] ${name} 克隆失败，回退程序化模型`, err);
    return null;
  }
}
