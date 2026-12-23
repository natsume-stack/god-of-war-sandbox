// 精模重建：PBR 材质 + 圆角几何 + 结构细节，避免抽象几何块
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { UnitDef, Team, TEAM_COLOR } from './types';
import { pbrMaterial, getPBR } from '../world/Textures';

const geoCache = new Map<string, THREE.BufferGeometry>();
function cacheGeo(key: string, make: () => THREE.BufferGeometry): THREE.BufferGeometry {
  let g = geoCache.get(key);
  if (!g) { g = make(); geoCache.set(key, g); }
  return g;
}

// 材质工厂：使用程序化 PBR 纹理
const MAT: Record<string, THREE.MeshStandardMaterial> = {};
function material(kind: 'camoGreen'|'camoDesert'|'metal'|'rust'|'concrete'|'fabric'|'asphalt'|'sand'|'dirt', tint = 0xffffff, metalness = 0.2): THREE.MeshStandardMaterial {
  const key = `${kind}_${tint}_${metalness}`;
  if (!MAT[key]) {
    const rough = kind === 'metal' ? 0.52 : kind === 'concrete' ? 0.94 : kind === 'fabric' ? 0.96 : 0.86;
    MAT[key] = pbrMaterial(kind, { seed: 7, repeat: 1, color: tint, metalness, roughness: rough });
    // 环境反射：金属/玻璃面更明显，迷彩/混凝土克制，避免塑料感
    MAT[key].envMapIntensity = kind === 'metal' ? 0.85 : 0.42;
  }
  return MAT[key];
}
const flat = (color: number, rough = 0.7, metal = 0.2, emissive = 0x000000) => {
  const key = `flat_${color}_${rough}_${metal}_${emissive}`;
  if (!MAT[key]) {
    MAT[key] = new THREE.MeshStandardMaterial({ color, roughness: rough, metalness: metal, emissive });
    MAT[key].envMapIntensity = metal > 0.4 ? 0.9 : 0.45;
    if (emissive) MAT[key].emissiveIntensity = 0.3; // 识别色只做标记，不发荧光
  }
  return MAT[key];
};

interface Parts {
  turret?: THREE.Object3D;
  mainGun?: THREE.Object3D;
  mainGunBaseZ?: number;
  rotor?: THREE.Object3D;
  tailRotor?: THREE.Object3D;
  wheels?: THREE.Object3D[];
  radar?: THREE.Object3D;
  wheelSpin?: THREE.Object3D[];
  tracks?: THREE.Object3D[];
  recoil?: THREE.Object3D;
  lights?: THREE.Mesh[];
  squad?: THREE.Group;   // 步兵班组根节点（卧倒/散开动画）
}

// 圆角盒
function rbox(w: number, h: number, d: number, m: THREE.Material, x=0, y=0, z=0, seg=2, r=0.08): THREE.Mesh {
  const mesh = new THREE.Mesh(cacheGeo(`rb${w}_${h}_${d}_${seg}_${r}`, () => new RoundedBoxGeometry(w,h,d,seg,r)), m);
  mesh.position.set(x,y,z); mesh.castShadow = true; mesh.receiveShadow = true; return mesh;
}
function box(w: number, h: number, d: number, m: THREE.Material, x=0, y=0, z=0): THREE.Mesh {
  const mesh = new THREE.Mesh(cacheGeo(`b${w}_${h}_${d}`, () => new THREE.BoxGeometry(w,h,d)), m);
  mesh.position.set(x,y,z); mesh.castShadow = true; mesh.receiveShadow = true; return mesh;
}
function cyl(rt: number, rb: number, h: number, seg: number, m: THREE.Material, x=0, y=0, z=0): THREE.Mesh {
  const mesh = new THREE.Mesh(cacheGeo(`c${rt}_${rb}_${h}_${seg}`, () => new THREE.CylinderGeometry(rt,rb,h,seg)), m);
  mesh.position.set(x,y,z); mesh.castShadow = true; mesh.receiveShadow = true; return mesh;
}
// 沿 Z 轴的圆柱（炮管/枪管/导弹）
function zcyl(rt: number, rb: number, h: number, seg: number, m: THREE.Material, x=0, y=0, z=0): THREE.Mesh {
  const mesh = cyl(rt, rb, h, seg, m, x, y, z);
  mesh.rotation.x = Math.PI / 2;
  return mesh;
}
function sph(r: number, m: THREE.Material, x=0, y=0, z=0, w=16, h=12): THREE.Mesh {
  const mesh = new THREE.Mesh(cacheGeo(`sp${r}_${w}_${h}`, () => new THREE.SphereGeometry(r,w,h)), m);
  mesh.position.set(x,y,z); mesh.castShadow = true; return mesh;
}
function cone(r: number, h: number, seg: number, m: THREE.Material, x=0, y=0, z=0): THREE.Mesh {
  const mesh = new THREE.Mesh(cacheGeo(`n${r}_${h}_${seg}`, () => new THREE.ConeGeometry(r,h,seg)), m);
  mesh.position.set(x,y,z); mesh.castShadow = true; return mesh;
}

function accent(team: Team): number { return TEAM_COLOR[team]; }

// 真实履带：链节 + 负重轮 + 托带轮 + 驱动轮
function addRealTracks(g: THREE.Group, halfW: number, len: number, y: number, p: Parts) {
  p.tracks = []; p.wheelSpin = [];
  const trackMat = flat(0x2c2e2b, 0.95, 0.05);
  const wheelMat = material('metal', 0x4a4e4c, 0.5);
  const hubMat = flat(0x6a6e6a, 0.5, 0.65);
  for (const s of [-1, 1]) {
    const side = new THREE.Group();
    // 履带主体（上下两段）
    side.add(rbox(0.72, 0.42, len, trackMat, s*halfW, y+0.42, 0, 2, 0.1));
    side.add(rbox(0.72, 0.38, len*0.86, trackMat, s*halfW, y-0.42, 0, 2, 0.1));
    // 前后弧形履带（用圆环片段近似）
    for (const zz of [-len/2+0.5, len/2-0.5]) {
      const arc = cyl(0.55, 0.55, 0.72, 16, trackMat, s*halfW, y, zz);
      arc.rotation.z = Math.PI/2; side.add(arc);
      // 驱动轮
      const dw = cyl(0.42, 0.42, 0.5, 16, wheelMat, s*(halfW+0.02), y, zz);
      dw.rotation.z = Math.PI/2; side.add(dw);
      const hub = cyl(0.18, 0.18, 0.52, 10, hubMat, s*(halfW+0.03), y, zz);
      hub.rotation.z = Math.PI/2; side.add(hub);
    }
    // 负重轮（6个）
    for (let i=0;i<6;i++) {
      const wz = -len/2+0.9 + i*(len-1.8)/5;
      const w = cyl(0.46, 0.46, 0.36, 16, wheelMat, s*(halfW-0.02), y-0.32, wz);
      w.rotation.z = Math.PI/2; side.add(w); p.wheelSpin!.push(w);
      const hub = cyl(0.16, 0.16, 0.38, 10, hubMat, s*(halfW), y-0.32, wz);
      hub.rotation.z = Math.PI/2; side.add(hub);
    }
    // 托带轮
    for (const zz of [-len/3, 0, len/3]) {
      const rw = cyl(0.22, 0.22, 0.3, 10, wheelMat, s*halfW, y+0.62, zz);
      rw.rotation.z = Math.PI/2; side.add(rw);
    }
    // 履带链节细节（顶部短横纹）
    for (let i=-6;i<=6;i++) {
      side.add(box(0.76, 0.06, 0.12, hubMat, s*halfW, y+0.64, i*(len/13)));
    }
    g.add(side); p.tracks!.push(side);
  }
}

// 坦克（轻/中/重）
function buildTank(def: UnitDef, team: Team, p: Parts): THREE.Group {
  const g = new THREE.Group();
  const a = accent(team);
  const heavy = def.id === 'tank_heavy', light = def.id === 'tank_light';
  const scale = heavy ? 1.2 : light ? 0.86 : 1;
  g.scale.setScalar(scale);
  const camo = material(heavy ? 'camoGreen' : 'camoDesert', heavy ? 0xc9cec0 : 0xd3cbb8, 0.3);
  const dark = material('metal', 0x3a3f3c, 0.5);
  const rust = material('rust', 0x8a7355, 0.35);

  // 车体：多段圆角结构，模拟真实焊接外形
  g.add(rbox(3.9, 0.88, 5.7, camo, 0, 1.28, 0, 2, 0.07)); // 低矮宽大车体
  g.add(rbox(3.3, 0.55, 1.7, camo, 0, 1.72, 2.1, 2, 0.08)); // 首上装甲
  g.add(rbox(2.9, 0.4, 0.9, dark, 0, 1.2, 2.85, 2, 0.05)); // 前下
  // 侧裙板
  for (const s of [-1,1]) {
    const skirt = rbox(0.14, 1.0, 5.5, camo, s*2.5, 1.12, 0, 2, 0.06); // 履带裙板遮住上半履带
    g.add(skirt);
    // 侧裙挂胶块
    for (let i=-2;i<=2;i++) g.add(box(0.18, 0.55, 0.6, dark, s*2.5, 1.2, i*1.1));
  }
  // 首上反应装甲块（ERA 砖块阵列）
  for (let i = -2; i <= 2; i++) {
    const era = rbox(0.58, 0.16, 0.85, dark, i * 0.64, 2.06, 2.25, 2, 0.03);
    era.rotation.x = -0.32; g.add(era);
  }
  // 拖车钢索（车体侧面）
  for (const s of [-1, 1]) {
    const cable = zcyl(0.045, 0.045, 3.6, 6, flat(0x3a3d3a, 0.55, 0.7), s * 1.82, 1.62, -0.2);
    g.add(cable);
    g.add(rbox(0.1, 0.5, 0.7, dark, s * 2.42, 0.95, 2.75, 2, 0.04)); // 前挡泥板
  }
  // 排气管 + 尾部格栅
  g.add(zcyl(0.14, 0.14, 0.7, 10, rust, 1.15, 1.55, -2.95));
  for (let i = -2; i <= 2; i++) g.add(box(0.34, 0.5, 0.06, dark, i * 0.44, 1.35, -2.72));
  // 尾部工具箱与备品
  g.add(rbox(2.4, 0.5, 0.5, rust, 0, 1.7, -2.9, 2, 0.1));
  g.add(cyl(0.35, 0.35, 0.15, 12, dark, -0.9, 2.05, -2.85)); // 油桶
  // 履带
  addRealTracks(g, 2.08, 6.0, 0.78, p);

  // 炮塔
  const turret = new THREE.Group(); turret.position.y = 1.86; turret.position.z = -0.15;
  turret.add(rbox(2.85, 0.82, 3.25, camo, 0, 0.42, -0.1, 3, 0.12));
  // 炮塔顶盖与 commanders cupola
  const cupola = cyl(0.5, 0.55, 0.42, 12, dark, 0.55, 1.08, -0.45); turret.add(cupola);
  turret.add(cyl(0.42, 0.42, 0.08, 12, flat(0x223038, 0.25, 0.6), 0.55, 1.32, -0.45)); // 舱盖玻璃
  turret.add(box(0.75, 0.18, 0.75, camo, 0.55, 1.15, -0.45));
  // 炮塔侧面爆反装甲块
  for (const s of [-1,1]) for (let i=0;i<3;i++) {
    turret.add(rbox(0.16, 0.5, 0.8, dark, s*1.42, 0.55, -0.8+i*0.85, 2, 0.05));
  }
  // 观瞄设备
  turret.add(box(0.35, 0.25, 0.5, flat(0x1a2428, 0.2, 0.7), -0.75, 0.95, 1.0));
  turret.add(cyl(0.08,0.08,0.35,8,dark,-0.75,1.15,1.0));
  // 主炮（带炮盾、热护套、炮口制退器）
  const gun = new THREE.Group(); gun.position.set(0, 0.62, 1.2);
  gun.add(zcyl(0.52, 0.58, 0.28, 14, dark, 0, 0, 0.12)); // 炮盾
  gun.add(zcyl(0.14, 0.185, 4.7, 14, material('metal', 0x525754, 0.65), 0, 0, 2.45)); // 长身管比例
  gun.add(zcyl(0.19, 0.19, 1.0, 14, flat(0x3a3e3b, 0.6, 0.4), 0, 0, 1.35)); // 热护套
  // 炮口制退器（开槽）
  const muzzle = zcyl(0.23, 0.23, 0.6, 14, dark, 0, 0, 4.85); gun.add(muzzle);
  for (const s of [-1,1]) gun.add(box(0.07, 0.28, 0.5, flat(0x2a2d2b, 0.8, 0.2), s*0.22, 0, 4.85));
  p.mainGun = gun; p.recoil = gun;
  turret.add(gun);
  // 同轴机枪
  turret.add(zcyl(0.05, 0.05, 1.4, 8, dark, 0.42, 0.68, 1.4));
  // 高射机枪（带 shields）
  const mgMount = new THREE.Group(); mgMount.position.set(-0.35, 1.2, -0.2);
  mgMount.add(zcyl(0.055, 0.055, 1.2, 8, dark, 0, 0.25, 0.55));
  mgMount.add(box(0.4, 0.3, 0.12, dark, 0, 0.35, 0.15));
  turret.add(mgMount);
  // 烟幕弹发射器（炮塔两侧斜置筒组）
  for (const s of [-1, 1]) for (let i = 0; i < 3; i++) {
    const tube = cyl(0.07, 0.07, 0.42, 8, dark, s * 1.38, 0.78, 0.95 - i * 0.22);
    tube.rotation.x = 0.85; tube.rotation.z = s * 0.35; turret.add(tube);
  }
  // 炮塔尾舱篮（格栅储物）
  turret.add(rbox(2.0, 0.55, 0.55, dark, 0, 0.42, -1.72, 2, 0.05));
  // 天线
  turret.add(cyl(0.015, 0.02, 1.8, 6, flat(0x222524), -1.1, 1.5, -1.0));
  // 队伍识别旗/标
  turret.add(box(0.55, 0.06, 0.3, flat(a, 0.5, 0.1, a), 0, 1.02, -1.2));
  // 车头灯
  const lightMat = new THREE.MeshStandardMaterial({ color: 0xfff4d0, emissive: 0xffeeb0, emissiveIntensity: 1.7 });
  p.lights = [];
  for (const s of [-1,1]) {
    const l = sph(0.12, lightMat, s*1.1, 1.75, 2.85, 10, 8);
    g.add(l); p.lights.push(l);
  }
  g.add(turret); p.turret = turret;
  return g;
}

// 轮式装甲车（8x8）
function buildAPC(team: Team, p: Parts): THREE.Group {
  const g = new THREE.Group();
  const a = accent(team);
  const camo = material('camoDesert', 0xd3cbb8, 0.22);
  const dark = material('metal', 0x343936, 0.5);
  const tire = flat(0x242622, 0.95, 0.05);

  // 车体：流线型多面体
  g.add(rbox(2.9, 1.2, 5.2, camo, 0, 1.45, 0, 3, 0.1));
  const nose = rbox(2.7, 0.85, 1.5, camo, 0, 1.6, 2.3, 3, 0.12);
  nose.rotation.x = -0.22; g.add(nose);
  // 装甲板斜纹
  for (const s of [-1,1]) {
    const panel = rbox(0.1, 0.7, 4.6, dark, s*1.52, 1.45, 0, 2, 0.05);
    g.add(panel);
    // 观察窗
    for (let i=0;i<3;i++) g.add(box(0.06, 0.25, 0.4, flat(0x1b2b33,0.25,0.6), s*1.58, 1.85, -1.5+i*1.2));
  }
  // 8 个轮子
  p.wheelSpin = [];
  for (const s of [-1,1]) for (let i=0;i<4;i++) {
    const wz = -1.9+i*1.28;
    const w = cyl(0.62, 0.62, 0.42, 18, tire, s*1.55, 0.75, wz);
    w.rotation.z = Math.PI/2; g.add(w); p.wheelSpin.push(w);
    const rim = cyl(0.34, 0.34, 0.44, 12, material('metal',0x5a605c,0.6), s*1.56, 0.75, wz);
    rim.rotation.z = Math.PI/2; g.add(rim);
    const cap = cyl(0.15, 0.15, 0.46, 10, flat(0x666c68,0.45,0.65), s*1.57, 0.75, wz);
    cap.rotation.z = Math.PI/2; g.add(cap);
  }
  // 炮塔
  const turret = new THREE.Group(); turret.position.set(0, 2.2, -0.3);
  turret.add(rbox(1.9, 0.6, 2.0, camo, 0, 0.3, 0, 4, 0.22));
  turret.add(zcyl(0.08, 0.08, 1.6, 10, dark, 0, 0.42, 0.9));
  turret.add(cyl(0.3,0.3,0.12,12,flat(0x1b2b33,0.2,0.6),0,0.72,0)); // 舱盖
  turret.add(box(0.4, 0.08, 0.4, flat(a,0.5,0.1,a), 0, 0.65, 0.5));
  g.add(turret); p.turret = turret;
  // 车灯
  const lm = new THREE.MeshStandardMaterial({ color:0xfff4d0, emissive:0xffeeb0, emissiveIntensity:1.7 });
  for (const s of [-1,1]) g.add(sph(0.1, lm, s*1.0, 1.75, 2.95, 10,8));
  return g;
}

// 步兵：人体结构（头/躯干/四肢/装备）
function buildSoldier(def: UnitDef, team: Team, p: Parts): THREE.Group {
  const g = new THREE.Group();
  const a = accent(team);
  const uniform = material('fabric', def.id==='sniper'?0x55604f:def.id==='at'?0x71654c:0x6d7458, 0.03);
  const gear = material('fabric', 0x4a4f3c, 0.05);
  const skin = flat(0xb89978, 0.9, 0);
  const metal = material('metal', 0x3c4140, 0.5);

  // 靴子
  g.add(rbox(0.26, 0.2, 0.42, gear, -0.16, 0.1, 0.06, 2, 0.05));
  g.add(rbox(0.26, 0.2, 0.42, gear, 0.16, 0.1, 0.06, 2, 0.05));
  // 腿（带膝盖护具）
  for (const s of [-1,1]) {
    g.add(rbox(0.28, 0.75, 0.3, uniform, s*0.16, 0.55, 0, 2, 0.08));
    g.add(rbox(0.3, 0.2, 0.12, gear, s*0.16, 0.62, 0.18, 2, 0.05)); // 护膝
  }
  // 躯干
  g.add(rbox(0.78, 0.85, 0.48, uniform, 0, 1.35, 0, 3, 0.16));
  // 战术背心
  g.add(rbox(0.72, 0.62, 0.55, gear, 0, 1.38, 0.02, 3, 0.12));
  // 弹匣袋
  for (let i=-1;i<=1;i++) g.add(rbox(0.18, 0.24, 0.14, uniform, i*0.22, 1.2, 0.32, 2, 0.03));
  // 手臂
  for (const s of [-1,1]) {
    const arm = rbox(0.22, 0.62, 0.24, uniform, s*0.5, 1.38, 0.08, 2, 0.08);
    arm.rotation.x = -0.35; g.add(arm);
    g.add(rbox(0.2, 0.18, 0.2, skin, s*0.53, 1.02, 0.22, 2, 0.06)); // 手
  }
  // 队伍臂章
  for (const s of [-1,1]) g.add(box(0.12, 0.16, 0.1, flat(a,0.8,0), s*0.62, 1.55, 0.08));
  // 脖子 + 头
  g.add(cyl(0.12, 0.12, 0.16, 8, skin, 0, 1.85, 0));
  const head = sph(0.24, skin, 0, 2.02, 0, 14, 10); g.add(head);
  // 头盔（带盔沿）
  const helm = sph(0.29, uniform, 0, 2.1, 0, 14, 10); helm.scale.y = 0.85; g.add(helm);
  g.add(rbox(0.58, 0.06, 0.34, uniform, 0, 2.04, 0.14, 2, 0.03));
  // 护目镜
  g.add(box(0.4, 0.1, 0.1, flat(0x1a2a30,0.2,0.6), 0, 2.06, 0.22));
  // 背包
  g.add(rbox(0.5, 0.55, 0.28, gear, 0, 1.4, -0.36, 2, 0.1));
  g.add(cyl(0.012, 0.016, 0.85, 5, flat(0x26282a, 0.7, 0.2), -0.2, 2.05, -0.38)); // 电台天线
  g.add(rbox(0.16, 0.26, 0.12, flat(0x5c6248, 0.9, 0), 0.42, 1.02, -0.18, 2, 0.04)); // 水壶
  g.add(rbox(0.34, 0.18, 0.14, gear, 0, 0.98, 0.3, 2, 0.04)); // 腰部弹药包
  // 武器
  if (def.id === 'sniper') {
    const rifle = new THREE.Group(); rifle.position.set(0.3, 1.4, 0.35);
    rifle.add(box(0.09, 0.1, 1.9, metal, 0, 0, 0.4));
    rifle.add(zcyl(0.055,0.055,0.45,8,metal,0,0.15,0.25)); // 瞄准镜
    rifle.add(box(0.14, 0.28, 0.18, gear, 0, -0.15, 0.1));
    g.add(rifle);
  } else if (def.id === 'at') {
    const launcher = new THREE.Group(); launcher.position.set(0.32, 1.5, 0.4);
    launcher.add(zcyl(0.13, 0.15, 1.7, 12, metal, 0, 0, 0.5));
    launcher.add(zcyl(0.17,0.17,0.3,12,gear,0,0,-0.2));
    launcher.add(box(0.24, 0.24, 0.4, flat(0x5a4a3a,0.8,0.1), 0, -0.12, 0));
    // 弹头
    launcher.add(cone(0.13,0.3,12,flat(0x7a3a2a,0.6,0.2),0,0,1.4).rotateX(Math.PI/2));
    g.add(launcher);
  } else if (def.id === 'aa_inf') {
    const aa = new THREE.Group(); aa.position.set(0.32, 1.55, 0.35);
    aa.add(box(0.28, 0.28, 1.1, metal, 0, 0, 0.3));
    for (const s of [-1,1]) aa.add(zcyl(0.07,0.07,0.6,8,gear,s*0.12,0.1,0.6));
    g.add(aa);
  } else if (def.id === 'engineer') {
    g.add(box(0.12, 0.12, 1.1, metal, 0.32, 1.4, 0.45));
    g.add(rbox(0.4, 0.35, 0.3, flat(0x8a6a3a,0.8,0.1), -0.42, 1.15, -0.1, 2, 0.05)); // 工具箱
  } else {
    const rifle = new THREE.Group(); rifle.position.set(0.3, 1.42, 0.38);
    rifle.add(box(0.09, 0.12, 1.25, metal, 0, 0, 0.35));
    rifle.add(box(0.14, 0.3, 0.18, gear, 0, -0.16, 0.15));
    rifle.add(zcyl(0.04, 0.04, 0.4, 8, flat(0x2a2d2a,0.7,0.1), 0, 0.02, 0.95));
    g.add(rifle);
  }
  return g;
}

// 步兵班组：主射手 + 4 名散开的伴随士兵（简化同模），不再是孤零零一个人
function buildInfantry(def: UnitDef, team: Team, p: Parts): THREE.Group {
  const squad = new THREE.Group();
  const main = buildSoldier(def, team, p);
  squad.add(main);
  const offsets: [number, number, number][] = [
    [-1.7, -1.1, 0.35], [1.75, -0.9, -0.3], [-1.15, -2.5, 0.15], [1.25, -2.7, -0.12],
  ];
  for (const [ox, oz, ry] of offsets) {
    const mate = buildSoldier(def, team, {});
    mate.position.set(ox, 0, oz);
    mate.rotation.y = ry;
    mate.scale.setScalar(0.97);
    squad.add(mate);
  }
  p.squad = squad;
  const g = new THREE.Group();
  g.add(squad);
  return g;
}

// 火炮 / 火箭炮 / 防空 / 电磁战 / 导弹车
function buildSupportVehicle(def: UnitDef, team: Team, p: Parts): THREE.Group {
  const g = new THREE.Group();
  const a = accent(team);
  const camo = material('camoGreen', 0xc9cec0, 0.28);
  const dark = material('metal', 0x343a37, 0.55);
  const rust = material('rust', 0x7a6a52, 0.3);

  g.add(rbox(3.1, 0.75, 4.6, camo, 0, 1.05, 0, 3, 0.2));
  g.add(rbox(2.8, 0.4, 1.4, camo, 0, 1.4, 2.0, 3, 0.2));
  addRealTracks(g, 1.75, 4.9, 0.68, p);

  const turret = new THREE.Group(); turret.position.y = 1.55;
  if (def.id === 'artillery') {
    turret.add(rbox(2.2, 0.75, 2.4, camo, 0, 0.4, 0, 3, 0.2));
    // 驻锄
    for (const s of [-1,1]) {
      const spade = rbox(0.2, 0.7, 0.9, dark, s*1.0, -0.1, -1.4, 2, 0.05);
      spade.rotation.x = 0.5; turret.add(spade);
    }
    const gun = new THREE.Group(); gun.position.set(0, 0.6, 0.5); gun.rotation.x = 0.42;
    gun.add(zcyl(0.26, 0.3, 3.9, 14, material('metal',0x555a56,0.6), 0,0,1.8));
    gun.add(zcyl(0.4,0.4,0.35,14,dark,0,0,3.6));
    gun.add(zcyl(0.18,0.18,0.5,12,flat(0x222524,0.8,0.2),0,0,3.95));
    // 炮管抽烟装置
    gun.add(zcyl(0.31,0.31,0.4,14,dark,0,0,2.3));
    turret.add(gun); p.mainGun=gun; p.recoil=gun;
    turret.add(box(0.5,0.08,0.4,flat(a,0.5,0.1,a),0,0.82,0.3));
  } else if (def.id === 'mlrs') {
    turret.add(rbox(2.4, 0.5, 2.6, camo, 0, 0.3, 0, 3, 0.18));
    const pod = new THREE.Group(); pod.position.set(0, 0.72, 0.4); pod.rotation.x = -0.58;
    pod.add(rbox(2.1, 0.95, 1.4, dark, 0, 0, 0, 2, 0.1));
    // 12 联装发射管
    for (let r=0;r<2;r++) for (let c=0;c<6;c++) {
      const tube = cyl(0.15,0.15,1.15,10,flat(0x2a2e2b,0.8,0.2), -0.85+c*0.34, -0.26+r*0.52, 0.55);
      tube.rotation.x = Math.PI/2; pod.add(tube);
      pod.add(sph(0.12, flat(0x1a1c1a,0.9,0), -0.85+c*0.34, -0.26+r*0.52, 1.12, 8,6));
    }
    turret.add(pod); p.mainGun=pod;
    turret.add(box(0.5,0.08,0.4,flat(a,0.5,0.1,a),0,0.62,0.9));
  } else if (def.id === 'aa_vehicle') {
    turret.add(rbox(2.2, 0.65, 2.2, camo, 0, 0.35, 0, 3, 0.2));
    // 相控阵雷达
    const dish = cyl(1.15, 0.45, 0.18, 20, material('metal',0x6a706c,0.6), 0, 1.25, -0.35);
    dish.rotation.x = -0.55; turret.add(dish); p.radar=dish;
    turret.add(cyl(0.06,0.06,0.5,8,dark,0,1.0,-0.35));
    // 双联炮（朝上倾斜对空）
    for (const s of [-1,1]) {
      const barrel = zcyl(0.08,0.1,2.2,10,flat(0x4a4e4b,0.5,0.6),s*0.55,0.65,1.1);
      barrel.rotation.x = Math.PI/2 - 0.45; turret.add(barrel);
    }
    // 导弹发射箱
    for (const s of [-1,1]) turret.add(rbox(0.35,0.35,1.0,dark,s*1.0,0.7,0.2,2,0.05));
    turret.add(box(0.5,0.08,0.4,flat(a,0.5,0.1,a),0,0.72,0.6));
  } else if (def.id === 'ew_vehicle') {
    turret.add(rbox(2.3, 0.6, 2.5, camo, 0, 0.35, 0, 3, 0.18));
    // 大型相控阵面板
    const panel = rbox(2.5, 1.9, 0.2, flat(0x4a4558,0.5,0.4), 0, 1.5, 0, 2, 0.04);
    panel.rotation.x = -0.18; p.radar=panel;
    // 阵元网格
    const emat = new THREE.MeshStandardMaterial({ color:a, emissive:a, emissiveIntensity:1.7, roughness:0.4 });
    for (let r=0;r<4;r++) for (let c=0;c<6;c++) {
      const e = box(0.3, 0.34, 0.03, emat, -0.95+c*0.38, -0.62+r*0.42, 0.12);
      panel.add(e);
    }
    turret.add(panel);
    // 多根天线
    for (const s of [-1,1]) {
      turret.add(cyl(0.03,0.03,2.6,6,flat(0x2a2d2a),s*1.0,1.6,-0.9));
      turret.add(sph(0.08,emat,s*1.0,2.9,-0.9,8,6));
    }
    // 干扰范围环
    const ring = new THREE.Mesh(
      cacheGeo('ewRing',()=>new THREE.RingGeometry(0.97,1,64)),
      new THREE.MeshBasicMaterial({color:a,transparent:true,opacity:0.1,side:THREE.DoubleSide,depthWrite:false})
    );
    ring.rotation.x=-Math.PI/2; ring.position.y=0.06; ring.scale.setScalar(def.jam||40); g.add(ring);
  } else if (def.id === 'missile_launcher') {
    turret.add(rbox(2.3, 0.55, 2.7, camo, 0, 0.32, 0, 3, 0.18));
    const rack = new THREE.Group(); rack.position.set(0, 0.72, 0.2); rack.rotation.x = -0.72;
    rack.add(rbox(2.1, 0.75, 1.3, dark, 0, 0, 0, 2, 0.08));
    for (const s of [-1,1]) {
      const missile = cyl(0.19,0.19,1.6,12,flat(0xb8b4a6,0.5,0.3),s*0.48,0,0.3);
      missile.rotation.x=Math.PI/2; rack.add(missile);
      rack.add(cone(0.19,0.45,12,flat(0x8a3a32,0.6,0.2),s*0.48,0,1.3).rotateX(Math.PI/2));
      for (const f of [-1,1]) rack.add(box(0.04,0.3,0.3,flat(0x6a6e68,0.7,0.2),s*0.48+f*0.18,0,-0.3));
    }
    turret.add(rack); p.mainGun=rack;
    turret.add(box(0.5,0.08,0.4,flat(a,0.5,0.1,a),0,0.65,0.9));
  }
  g.add(turret); p.turret=turret;
  // 车灯
  const lm = new THREE.MeshStandardMaterial({color:0xfff4d0,emissive:0xffeeb0,emissiveIntensity:1.7});
  for (const s of [-1,1]) g.add(sph(0.11,lm,s*1.1,1.5,2.4,10,8));
  return g;
}

// 空军：真实飞机结构
function buildAircraft(def: UnitDef, team: Team, p: Parts): THREE.Group {
  const g = new THREE.Group();
  const a = accent(team);
  const bodyMat = material('metal', def.id==='bomber'?0x8f8d7e:0x707d84, 0.5);
  const dark = material('metal', 0x2f3538, 0.6);
  const glass = new THREE.MeshPhysicalMaterial({ color:0x1a3038, roughness:0.08, metalness:0.35, transparent:true, opacity:0.72, clearcoat:0.9 });

  if (def.id === 'heli') {
    // 武装直升机：流线机身 + 座舱 + 旋翼 + 武器挂架
    const fuselage = sph(1.0, bodyMat, 0, 0, 0, 20, 14); fuselage.scale.set(0.85, 0.75, 2.4); g.add(fuselage);
    const cockpit = sph(0.72, glass, 0, 0.25, 1.7, 16, 12); cockpit.scale.set(0.9,0.7,1.3); g.add(cockpit);
    // 尾梁
    const tail = cyl(0.28, 0.42, 4.2, 12, bodyMat, 0, 0.15, -3.2); tail.rotation.x=Math.PI/2; g.add(tail);
    g.add(cone(0.3,0.7,10,bodyMat,0,0.15,-5.3).rotateX(-Math.PI/2));
    // 垂尾 + 平尾
    g.add(rbox(0.12,1.5,1.2,bodyMat,0,0.9,-4.6,2,0.06));
    g.add(rbox(2.6,0.1,0.7,bodyMat,0,0.3,-4.2,2,0.05));
    // 主旋翼
    const rotor = new THREE.Group(); rotor.position.y=1.25;
    rotor.add(cyl(0.18,0.18,0.4,10,dark,0,0,0));
    for (let i=0;i<4;i++) {
      const blade = rbox(0.32,0.05,7.6,dark,0,0,0,2,0.02);
      blade.rotation.y = i*Math.PI/2; rotor.add(blade);
      rotor.add(box(0.1,0.02,1.2,flat(0x8a8e88,0.7,0.2),Math.sin(i*Math.PI/2)*3.5,0,Math.cos(i*Math.PI/2)*3.5));
    }
    // 旋翼模糊盘：远看是转动的桨盘而非静止桨叶
    const blur = new THREE.Mesh(
      cacheGeo('rotorBlur', () => new THREE.CircleGeometry(3.85, 40)),
      new THREE.MeshBasicMaterial({ color: 0x2c2f2e, transparent: true, opacity: 0.24, side: THREE.DoubleSide, depthWrite: false })
    );
    blur.rotation.x = -Math.PI / 2; blur.position.y = 1.27; g.add(blur);
    g.add(rotor); p.rotor=rotor;
    // 发动机排气口 + 机头光电转塔
    for (const s of [-1, 1]) {
      const exh = cyl(0.17, 0.21, 0.7, 10, dark, s * 0.55, 0.62, -1.15);
      exh.rotation.x = Math.PI / 2 - 0.25; g.add(exh);
    }
    g.add(sph(0.3, flat(0x22282c, 0.25, 0.55), 0, -0.62, 2.15, 14, 10));
    g.add(sph(0.13, flat(0x2e5a6e, 0.12, 0.4, 0x1d4256), 0, -0.68, 2.4, 10, 8));
    // 尾桨
    const tr = new THREE.Group(); tr.position.set(0.25,0.55,-4.9);
    for (let i=0;i<2;i++) { const b=rbox(0.06,1.6,0.16,dark,0,0,0,2,0.02); b.rotation.z=i*Math.PI/2; tr.add(b); }
    g.add(tr); p.tailRotor=tr;
    // 短翼 + 挂载
    for (const s of [-1,1]) {
      g.add(rbox(2.6,0.15,0.6,bodyMat,s*1.4,-0.25,-0.3,2,0.06));
      g.add(cyl(0.16,0.16,1.1,10,dark,s*2.0,-0.5,-0.1).rotateX(Math.PI/2));
      g.add(cone(0.16,0.35,10,flat(0x8a4a3a,0.6,0.2),s*2.0,-0.5,0.5).rotateX(Math.PI/2));
    }
    // 起落架
    for (const s of [-1,1]) {
      g.add(cyl(0.05,0.05,0.9,8,dark,s*0.6,-0.95,0.8));
      g.add(cyl(0.05,0.05,0.9,8,dark,s*0.6,-0.95,-1.0));
      g.add(rbox(0.15,0.1,2.2,dark,s*0.6,-1.4,0,2,0.03));
    }
    g.add(box(0.4,0.08,0.3,flat(a,0.5,0.1,a),0,0.5,1.9));
  } else if (def.id === 'drone') {
    // 侦察无人机：飞翼布局
    const wing = sph(1.2, bodyMat, 0, 0, 0, 18, 10); wing.scale.set(2.4,0.12,0.9); g.add(wing);
    g.add(rbox(1.6,0.3,2.2,bodyMat,0,0.05,0,3,0.12));
    const rotor = new THREE.Group(); rotor.position.y=0.22;
    for (const s of [-1,1]) {
      const disc = cyl(0.55,0.55,0.05,16,flat(0x222524,0.6,0.2),s*1.7,0,-0.1); rotor.add(disc);
      rotor.add(cyl(0.1,0.1,0.12,10,dark,s*1.7,0,-0.1));
    }
    g.add(rotor); p.rotor=rotor;
    // 传感器球
    g.add(sph(0.22,flat(0x1a2428,0.15,0.6),0,-0.25,0.85,12,10));
    g.add(sph(0.1,flat(0x3a7a9a,0.2,0.4,0x2a6a8a),0,-0.32,0.98,8,6));
    g.add(box(0.3,0.06,0.3,flat(a,0.5,0.1,a),0,0.18,0.7));
  } else {
    // 固定翼：战斗机 / 轰炸机
    const bomber = def.id==='bomber';
    const len = bomber?9:7.5;
    const fuselage = cyl(0.52,0.62,len,16,bodyMat,0,0,0); fuselage.rotation.x=Math.PI/2; g.add(fuselage);
    const nose = cone(0.52,bomber?2.4:1.9,16,bodyMat,0,0,len/2+0.9); nose.rotation.x=Math.PI/2; g.add(nose);
    // 座舱（战斗机）
    if (!bomber) {
      const canopy = sph(0.42,glass,0,0.46,1.7,14,10); canopy.scale.set(0.8,0.7,1.6); g.add(canopy);
      g.add(rbox(0.7,0.06,0.1,dark,0,0.78,1.2,2,0.02));
    }
    // 主翼（后掠）
    const span = bomber?13:10;
    const wingGeo = cacheGeo(`wing${span}_${bomber}`,()=>{
      const shape = new THREE.Shape();
      const half=span/2;
      shape.moveTo(0,1.4); shape.lineTo(half,-1.2); shape.lineTo(half,-2.2); shape.lineTo(0,-1.6); shape.closePath();
      const ex = new THREE.ExtrudeGeometry(shape,{depth:0.18,bevelEnabled:true,bevelSize:0.06,bevelThickness:0.04,bevelSegments:1});
      ex.rotateX(-Math.PI/2); return ex;
    });
    const wing = new THREE.Mesh(wingGeo, bodyMat); wing.castShadow=true; wing.position.y=-0.1; g.add(wing);
    // 平尾
    const tailGeo = cacheGeo(`tail${bomber}`,()=>{
      const shape=new THREE.Shape(); const h=bomber?2.8:2.0;
      shape.moveTo(0,0.7); shape.lineTo(h,-0.4); shape.lineTo(h,-0.9); shape.lineTo(0,-0.5); shape.closePath();
      const ex=new THREE.ExtrudeGeometry(shape,{depth:0.12,bevelEnabled:true,bevelSize:0.04,bevelThickness:0.03,bevelSegments:1});
      ex.rotateX(-Math.PI/2); return ex;
    });
    const tail = new THREE.Mesh(tailGeo,bodyMat); tail.castShadow=true; tail.position.set(0,0.15,-len/2+0.9); g.add(tail);
    // 垂尾
    g.add(rbox(0.14,bomber?2.0:1.6,1.9,bodyMat,0,bomber?1.1:0.9,-len/2+0.6,2,0.08));
    if (!bomber) {
      // 双垂尾（战斗机）
      g.children[g.children.length-1].visible=false;
      for (const s of [-1,1]) {
        const fin = rbox(0.12,1.5,1.6,bodyMat,s*0.6,0.85,-len/2+0.7,2,0.06);
        fin.rotation.z = s*0.16; g.add(fin);
      }
      // 进气道
      for (const s of [-1,1]) {
        const intake = rbox(0.5,0.45,1.6,dark,s*0.55,-0.35,0.5,2,0.1); g.add(intake);
        g.add(box(0.52,0.06,0.5,flat(0x1a1c1c,0.9,0),s*0.55,-0.12,1.2));
      }
      // 加力燃烧室
      const burner = cyl(0.38,0.4,0.8,10,dark,0,0,-len/2-0.1).rotateX(Math.PI/2); g.add(burner);
      const flame = cone(0.3,1.2,10,new THREE.MeshBasicMaterial({color:0xff9a3c,transparent:true,opacity:0.75}),0,0,-len/2-0.9);
      flame.rotation.x=-Math.PI/2; g.add(flame);
      // 翼下挂弹
      for (const s of [-1,1]) {
        g.add(cyl(0.12,0.12,1.3,10,flat(0xb8b4a6,0.5,0.3),s*3.0,-0.25,-0.2).rotateX(Math.PI/2));
        g.add(cone(0.12,0.35,10,flat(0x8a3a32,0.6,0.2),s*3.0,-0.25,0.55).rotateX(Math.PI/2));
      }
    } else {
      // 轰炸机：4 发 + 弹舱
      for (const s of [-1,1]) for (const zz of [2.2,-1.0]) {
        const nacelle = cyl(0.42,0.42,1.5,12,bodyMat,s*3.4,-0.1,zz).rotateX(Math.PI/2); g.add(nacelle);
        g.add(cyl(0.3,0.3,0.1,12,flat(0x1a1c1c,0.9,0),s*3.4,-0.1,zz+0.8).rotateX(Math.PI/2));
      }
      g.add(box(2.0,0.3,4.0,flat(0x4a4a42,0.8,0.2),0,-0.5,0));
    }
    // 机翼识别色带
    g.add(box(0.5,0.06,0.4,flat(a,0.5,0.1,a),0,0.1,span*0.3));
    g.add(box(0.5,0.06,0.4,flat(a,0.5,0.1,a),0,0.1,-span*0.3));
  }
  return g;
}

// 建筑：HQ / 碉堡 / 雷达
function buildStructure(def: UnitDef, team: Team, p: Parts): THREE.Group {
  const g = new THREE.Group();
  const a = accent(team);
  const concrete = material('concrete', 0xd8d6cc, 0.02);
  const darkConcrete = material('concrete', 0x8a8a86, 0.02);
  const metal = material('metal', 0x5a6260, 0.6);
  const rust = material('rust', 0x8a7355, 0.3);

  if (def.id === 'bunker') {
    // 二战碉堡：厚重混凝土 + 射击孔 + 顶部观察塔
    g.add(rbox(6.4,2.8,6.4,concrete,0,1.4,0,3,0.25));
    g.add(rbox(7.0,0.5,7.0,darkConcrete,0,3.0,0,2,0.12));
    // 射击孔（凹陷）
    for (const s of [-1,1]) {
      g.add(rbox(4.2,0.6,0.3,flat(0x151815,0.95,0),0,1.9,s*3.22,2,0.06));
      g.add(rbox(0.3,0.6,4.2,flat(0x151815,0.95,0),s*3.22,1.9,0,2,0.06));
    }
    // 装甲门
    g.add(rbox(1.4,2.1,0.25,metal,0,1.05,-3.25,2,0.06));
    g.add(cyl(0.12,0.12,0.1,10,flat(0x8a8e88,0.4,0.7),0.4,1.05,-3.4).rotateX(Math.PI/2));
    // 顶部观察塔
    g.add(rbox(2.2,1.0,2.2,concrete,0,3.7,0,3,0.15));
    for (const s of [-1,1]) g.add(box(1.4,0.3,0.1,flat(0x151815,0.9,0),0,3.9,s*1.12));
    // 伪装网支架
    for (const s of [-1,1]) for (const t of [-1,1]) g.add(cyl(0.04,0.04,1.4,6,rust,s*2.8,3.9,t*2.8));
    // 墙面污渍/破损混凝土块
    const stain = flat(0x4c4a42, 0.97, 0);
    g.add(box(1.6, 1.1, 0.06, stain, -1.9, 1.1, 3.24));
    g.add(box(1.1, 0.8, 0.06, stain, 2.2, 2.2, 3.24));
    g.add(box(0.06, 1.4, 1.8, stain, 3.24, 1.2, -1.2));
    for (let i = 0; i < 4; i++) g.add(rbox(0.5, 0.35, 0.45, darkConcrete, -2.6 + i * 1.7, 0.18, 3.9, 2, 0.08)); // 碎石
    g.add(box(0.4,0.1,0.3,flat(a,0.5,0.1,a),0,3.3,3.25));
  } else if (def.id === 'hq') {
    // 指挥中心：多层建筑 + 天线 + 旗帜 + 防御工事
    g.add(rbox(10,4.2,7.5,concrete,0,2.1,0,3,0.2));
    g.add(rbox(10.6,0.4,8.1,darkConcrete,0,4.4,0,2,0.1));
    // 窗户（带玻璃）
    const glass = new THREE.MeshPhysicalMaterial({color:0x1c3038,roughness:0.15,metalness:0.4,clearcoat:0.8});
    for (const s of [-1,1]) {
      for (let row=0;row<2;row++) for (let col=0;col<3;col++) {
        g.add(box(0.9,0.85,0.12,glass,s*2.8,1.4+row*1.5,-2.2+col*2.2));
        g.add(rbox(1.05,1.0,0.1,metal,s*2.84,1.4+row*1.5,-2.2+col*2.2,2,0.03));
      }
    }
    // 大门
    g.add(rbox(2.4,2.8,0.3,metal,0,1.4,3.8,2,0.08));
    g.add(box(0.15,0.15,0.15,flat(0x8a8e88,0.4,0.7),0.7,1.4,4.0));
    // 台阶
    for (let i=0;i<3;i++) g.add(box(3.0,0.18,0.5,darkConcrete,0,0.09+i*0.18,4.3+i*0.45));
    // 屋顶天线阵
    const mast = cyl(0.08,0.1,6,10,metal,-3.5,7.4,-2); g.add(mast);
    for (let i=0;i<3;i++) {
      const dish = cyl(0.55-i*0.1,0.2,0.12,16,metal,-3.5,6.0+i*1.0,-2);
      dish.rotation.x=-0.5; g.add(dish);
    }
    // 通讯塔
    for (const s of [-1,1]) {
      for (let i=0;i<4;i++) {
        g.add(cyl(0.03,0.03,2.5,6,metal,3.0+s*0.25,5.65,-2.5+i*0.1));
      }
    }
    // 旗杆与军旗
    g.add(cyl(0.07,0.07,6,10,metal,4.2,7.2,-2.5));
    const flagMat = new THREE.MeshStandardMaterial({color:a,roughness:0.8,side:THREE.DoubleSide});
    const flagGeo = cacheGeo('flag',()=>{
      const sh=new THREE.Shape(); sh.moveTo(0,0); sh.lineTo(2.2,0); sh.lineTo(2.2,1.2); sh.lineTo(0,1.2); sh.closePath();
      return new THREE.ShapeGeometry(sh);
    });
    const flag = new THREE.Mesh(flagGeo,flagMat); flag.position.set(4.25,9.0,-2.5); flag.rotation.y=0.3; g.add(flag);
    // 外墙污渍与空调外机等市政细节
    const stain2 = flat(0x55534a, 0.97, 0);
    g.add(box(2.2, 1.6, 0.06, stain2, -3.4, 1.2, 3.79));
    g.add(box(1.5, 2.4, 0.06, stain2, 3.8, 1.8, 3.79));
    for (const s of [-1, 1]) g.add(rbox(0.8, 0.6, 0.35, metal, s * 4.4, 2.6, 3.7, 2, 0.05));
    // 沙袋工事
    for (const s of [-1,1]) for (let i=0;i<5;i++) {
      const bag = sph(0.35,flat(0x8a7a58,0.95,0),s*5.3+(i%2)*0.2,0.3+Math.floor(i/2)*0.45,2+i*0.3,10,8);
      bag.scale.set(1.2,0.7,0.8); g.add(bag);
    }
  } else if (def.id === 'radar') {
    g.add(rbox(4.5,0.7,4.5,concrete,0,0.35,0,2,0.12));
    g.add(cyl(0.35,0.48,3.8,12,metal,0,2.3,0));
    // 抛物面雷达
    const dish = new THREE.Mesh(
      cacheGeo('radarDish',()=>new THREE.SphereGeometry(2.2,20,12,0,Math.PI*2,0,Math.PI*0.35)),
      material('metal',0x9aa09c,0.6)
    );
    dish.rotation.x=-0.7; dish.position.y=4.4; dish.castShadow=true; g.add(dish); p.radar=dish;
    // 馈源
    const feed = cyl(0.06,0.06,1.2,8,metal,0,4.9,1.6); feed.rotation.x=-0.7; g.add(feed);
    g.add(sph(0.15,flat(a,0.4,0.2,a),0,5.3,2.4,10,8));
    g.add(rbox(1.4,1.0,1.2,concrete,0,0.9,2.0,2,0.1));
    g.add(box(0.4,0.08,0.3,flat(a,0.5,0.1,a),0,1.5,2.6));
  }
  return g;
}

export interface BuiltModel { group: THREE.Group; parts: Parts; }

// 把 root 下非动画网格按材质合并（保留 keep 集合及其子树不动）。
// 坦克类模型从 ~80 个 draw call 降到 ~15 个，移动端帧率关键优化。
function mergeStatic(root: THREE.Object3D, keep: Set<THREE.Object3D>) {
  root.updateMatrixWorld(true);
  const inv = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const byMat = new Map<THREE.Material, THREE.BufferGeometry[]>();
  const originals: THREE.Mesh[] = [];
  const walk = (node: THREE.Object3D) => {
    if (keep.has(node)) return;
    if ((node as THREE.Mesh).isMesh) {
      const mesh = node as THREE.Mesh;
      const geo = mesh.geometry.clone();
      geo.applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, mesh.matrixWorld));
      // 统一属性集，避免 mergeGeometries 因属性不一致失败
      for (const name of Object.keys(geo.attributes)) {
        if (name !== 'position' && name !== 'normal' && name !== 'uv') geo.deleteAttribute(name);
      }
      if (!geo.getAttribute('uv')) {
        const n = geo.getAttribute('position').count;
        geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
      }
      const mat = mesh.material as THREE.Material;
      if (!byMat.has(mat)) byMat.set(mat, []);
      byMat.get(mat)!.push(geo);
      originals.push(mesh);
      return;
    }
    for (const child of [...node.children]) walk(child);
  };
  for (const child of [...root.children]) walk(child);
  for (const mesh of originals) mesh.parent?.remove(mesh);
  for (const [mat, geos] of byMat) {
    const merged = geos.length === 1 ? geos[0] : mergeGeometries(geos, false);
    if (!merged) { // 合并失败兜底：逐个加回
      for (const geo of geos) {
        const m = new THREE.Mesh(geo, mat);
        m.castShadow = true; m.receiveShadow = true; root.add(m);
      }
      continue;
    }
    const m = new THREE.Mesh(merged, mat);
    m.castShadow = !(mat as THREE.MeshStandardMaterial).transparent;
    m.receiveShadow = true;
    root.add(m);
  }
}

export function buildModel(def: UnitDef, team: Team): BuiltModel {
  const p: Parts = {};
  let group: THREE.Group;
  if (def.category === 'infantry' || def.id === 'engineer') {
    group = buildInfantry(def, team, p);
  } else if (def.category === 'aircraft') {
    group = buildAircraft(def, team, p);
  } else if (def.category === 'structure') {
    group = buildStructure(def, team, p);
  } else if (def.id === 'tank_light' || def.id === 'tank_mbt' || def.id === 'tank_heavy') {
    group = buildTank(def, team, p);
  } else if (def.id === 'apc') {
    group = buildAPC(team, p);
  } else {
    group = buildSupportVehicle(def, team, p);
  }
  if (p.recoil) p.mainGunBaseZ = p.recoil.position.z;
  // 合并静态部件：动画节点（炮塔/炮管/旋翼/雷达/负重轮/车灯）保持独立
  const keep = new Set<THREE.Object3D>();
  if (p.turret) keep.add(p.turret);
  if (p.rotor) keep.add(p.rotor);
  if (p.tailRotor) keep.add(p.tailRotor);
  if (p.radar) keep.add(p.radar);
  for (const w of p.wheelSpin || []) keep.add(w);
  for (const l of p.lights || []) keep.add(l);
  if (p.squad) keep.add(p.squad);
  mergeStatic(group, keep);
  if (p.turret) {
    const keepT = new Set<THREE.Object3D>();
    if (p.recoil) keepT.add(p.recoil);
    if (p.mainGun && p.mainGun !== p.recoil) keepT.add(p.mainGun);
    if (p.radar) keepT.add(p.radar);
    mergeStatic(p.turret, keepT);
  }
  if (p.squad) mergeStatic(p.squad, new Set());
  if (p.rotor) mergeStatic(p.rotor, new Set());
  if (p.tailRotor) mergeStatic(p.tailRotor, new Set());
  return { group, parts: p };
}
