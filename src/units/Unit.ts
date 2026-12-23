// 单位实体：状态、寻敌、移动、攻击、动画、血条
import * as THREE from 'three';
import { UnitDef, Team, TEAM_COLOR } from './types';
import { buildModel, BuiltModel } from './UnitModels';

export type UnitState = 'deploying' | 'idle' | 'moving' | 'attacking' | 'dead';

// 当前指令来源/类型：玩家手动令（move/attackMove/hold/retreat/focus）在 manualUntil 内
// 不被学说常驻令与战术阵型覆盖；doctrine 为学说推进令，可被周期刷新。
export type OrderKind = 'none' | 'move' | 'attackMove' | 'hold' | 'retreat' | 'focus' | 'doctrine';

export interface SpawnOpts {
  def: UnitDef;
  team: Team;
  x: number;
  z: number;
  y?: number;
  groundHeight: (x: number, z: number) => number;
  scene: THREE.Scene;
  id?: number;
  stealthFree?: boolean;
}

let _uid = 1;

export class Unit {
  id: number;
  def: UnitDef;
  team: Team;
  group: THREE.Group;
  parts: BuiltModel['parts'];
  hp: number;
  maxHp: number;
  state: UnitState = 'deploying';
  cooldown = 0;
  target: Unit | null = null;
  moveGoal: THREE.Vector3 | null = null;
  vel = new THREE.Vector3();
  deadAt = 0;
  deployT = 0;
  deployDur: number;
  // 状态效果
  jammedUntil = 0;
  slowUntil = 0;
  // 处于烟幕遮蔽的截止时间（Game 层维护：期间持续刷新 jammedUntil/slowUntil，
  // 借 Combat 现有干扰逻辑降低命中率与射速，无需改 Combat）
  smokeUntil = 0;
  // 当前指令类型（见 OrderKind）
  orderKind: OrderKind = 'none';
  // HQ 结构完整度下限（攻坚阈值）：降到该比例后被钳制，必须靠占领而非摧毁
  minHpRatio = 0;
  // 受击反馈计时
  private hitT = 0;
  // 自主特殊能力计时（导弹锁定 / EMP 脉冲等，由 Combat 驱动）
  abilityCd = 0;
  // 战术阵型：部署点横向锚点（用于同兵种散开时保留玩家部署意图）
  spawnX = 0;
  // 玩家手动移动指令的保护截止时间：此期间战术系统不覆盖 moveGoal
  manualUntil = 0;
  // 攻坚突入：为真时忽略「射程内驻足」，继续推进占领敌方 HQ
  assaultMode = false;
  // 战役系统指定的战略目标（通常是敌方司令部）：视野内无敌人时优先攻击它
  siegeTarget: Unit | null = null;
  // 寻敌节流计时
  searchCd = 0;
  // 动画
  private t = Math.random() * 10;
  private bobBase: number;
  private groundH: (x: number, z: number) => number;
  private healthFill: THREE.Mesh;
  private healthBg: THREE.Mesh;
  private healthGroup: THREE.Group;
  private iconSprite: THREE.Sprite;
  private muzzleFlash: THREE.Mesh;
  private flashT = 0;
  private recoilT = 0;
  private selecting = false;
  private ring: THREE.Mesh;
  private lastPos = new THREE.Vector3();

  constructor(opts: SpawnOpts) {
    this.id = opts.id ?? _uid++;
    this.def = opts.def;
    this.team = opts.team;
    this.groundH = opts.groundHeight;
    const built = buildModel(opts.def, opts.team);
    this.group = built.group;
    this.parts = built.parts;
    this.maxHp = opts.def.hp;
    this.hp = opts.def.hp;
    this.deployDur = (opts.def.buildMs || 400) / 1000;
    this.bobBase = opts.def.air ? 0 : 0;

    const gy = opts.def.air ? 0 : opts.groundHeight(opts.x, opts.z);
    this.group.position.set(opts.x, (opts.y ?? gy) + (opts.def.air ? 16 : 0), opts.z);
    this.lastPos.copy(this.group.position);
    // 朝向：蓝方朝 +z，红方朝 -z
    this.group.rotation.y = opts.team === 'blue' ? Math.PI : 0;
    this.group.scale.multiplyScalar(opts.def.scale);

    // 血条（billboard 由渲染循环对齐相机）
    this.healthGroup = new THREE.Group();
    this.healthGroup.position.y = this.modelHeight() + 0.6;
    this.healthBg = new THREE.Mesh(
      new THREE.PlaneGeometry(2.2, 0.26),
      new THREE.MeshBasicMaterial({ color: 0x101614, transparent: true, opacity: 0.85, depthTest: false })
    );
    this.healthBg.renderOrder = 20;
    const fillW = 2.1;
    this.healthFill = new THREE.Mesh(
      new THREE.PlaneGeometry(fillW, 0.18),
      new THREE.MeshBasicMaterial({ color: TEAM_COLOR[opts.team], depthTest: false })
    );
    this.healthFill.position.z = 0.01;
    this.healthFill.renderOrder = 21;
    // 缩放锚点设为左端
    this.healthFill.geometry.translate(fillW / 2, 0, 0);
    this.healthFill.position.x = -fillW / 2;
    this.healthGroup.add(this.healthBg, this.healthFill);
    this.group.add(this.healthGroup);

    // 图标精灵（卡片实体图标一致）
    this.iconSprite = makeIconSprite(opts.def.icon);
    this.iconSprite.position.set(-1.5, this.modelHeight() + 0.6, 0);
    this.iconSprite.scale.setScalar(0.78);
    this.group.add(this.iconSprite);

    // 选中光环
    this.ring = new THREE.Mesh(
      new THREE.RingGeometry(2.3, 2.6, 32),
      new THREE.MeshBasicMaterial({ color: 0x9fd8e8, transparent: true, opacity: 0.75, side: THREE.DoubleSide, depthWrite: false })
    );
    this.ring.rotation.x = -Math.PI / 2;
    this.ring.position.y = 0.05;
    this.ring.visible = false;
    this.group.add(this.ring);

    // 炮口闪光
    this.muzzleFlash = new THREE.Mesh(
      new THREE.SphereGeometry(0.45, 8, 6),
      new THREE.MeshBasicMaterial({ color: 0xffd27a, transparent: true, opacity: 0.9 })
    );
    this.muzzleFlash.position.set(0, this.modelHeight() * 0.6, 2);
    this.muzzleFlash.visible = false;
    this.group.add(this.muzzleFlash);

    opts.scene.add(this.group);
  }

  modelHeight(): number {
    if (this.def.air) return 2;
    if (this.def.category === 'structure') return 6;
    if (this.def.category === 'infantry') return 2.3;
    return 3.2;
  }

  get position(): THREE.Vector3 { return this.group.position; }

  setSelected(v: boolean) {
    this.selecting = v;
    this.ring.visible = v;
  }

  isSelected(): boolean { return this.selecting; }

  // 世界坐标下的炮口位置（近似）
  muzzleWorld(out: THREE.Vector3): THREE.Vector3 {
    if (this.parts.mainGun) {
      this.parts.mainGun.getWorldPosition(out);
      const dir = new THREE.Vector3(0, 0, 1).applyQuaternion(this.parts.mainGun.getWorldQuaternion(new THREE.Quaternion()));
      out.add(dir.multiplyScalar(1.8 * this.def.scale));
    } else {
      out.copy(this.group.position).add(new THREE.Vector3(0, this.modelHeight() * 0.7 * this.def.scale, 0));
      const dir = new THREE.Vector3(0, 0, 1).applyQuaternion(this.group.quaternion);
      out.add(dir.multiplyScalar(0.8));
    }
    return out;
  }

  applyDamage(amount: number, now: number): boolean {
    if (this.state === 'dead') return false;
    this.hp -= amount;
    this.hitT = 0.12;
    // HQ 钳制在攻坚阈值，先打仗（打崩防线）后占领，不允许直接摧毁
    const floor = this.maxHp * this.minHpRatio;
    if (this.hp <= floor) {
      if (this.minHpRatio > 0) { this.hp = floor; return false; }
      this.hp = 0;
      this.state = 'dead';
      this.deadAt = now;
      this.target = null;
      return true;
    }
    return false;
  }

  healBy(amount: number) {
    if (this.state === 'dead') return;
    this.hp = Math.min(this.maxHp, this.hp + amount);
  }

  alive(): boolean { return this.state !== 'dead'; }

  canAttack(): boolean {
    return this.def.damage > 0 && this.cooldown <= 0 &&
      (this.state === 'idle' || this.state === 'attacking' || this.state === 'moving');
  }

  faceTowards(point: THREE.Vector3, dt: number) {
    const dx = point.x - this.group.position.x;
    const dz = point.z - this.group.position.z;
    if (Math.abs(dx) + Math.abs(dz) < 0.01) return;
    const desired = Math.atan2(dx, dz);
    let diff = desired - this.group.rotation.y;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    const turnRate = this.def.air ? 3.5 : 5;
    this.group.rotation.y += THREE.MathUtils.clamp(diff, -turnRate * dt, turnRate * dt);
  }

  update(dt: number, now: number, camQuat: THREE.Quaternion): void {
    this.t += dt;
    this.cooldown = Math.max(0, this.cooldown - dt);

    // 部署动画：从地下升起 + 缩放
    if (this.state === 'deploying') {
      this.deployT += dt;
      const k = Math.min(1, this.deployT / this.deployDur);
      const ease = 1 - Math.pow(1 - k, 3);
      const baseY = this.def.air ? 16 : this.groundH(this.group.position.x, this.group.position.z);
      this.group.position.y = baseY - (1 - ease) * 3 + (this.def.air ? 0 : 0);
      const s = this.def.scale * (0.3 + 0.7 * ease);
      this.group.scale.setScalar(s);
      if (k >= 1) { this.state = 'idle'; this.group.scale.setScalar(this.def.scale); }
    }

    // 血条与图标朝向相机
    this.healthGroup.quaternion.copy(camQuat);
    this.iconSprite.quaternion.copy(camQuat);
    const hpK = this.hp / this.maxHp;
    this.healthFill.scale.x = Math.max(0.001, hpK);
    // 受击瞬间血条闪白
    if (this.hitT > 0) {
      this.hitT -= dt;
      (this.healthFill.material as THREE.MeshBasicMaterial).color.setHex(0xffffff);
      this.healthBg.scale.set(1.12, 1.4, 1);
    } else {
      (this.healthFill.material as THREE.MeshBasicMaterial).color.setHex(
        hpK > 0.5 ? TEAM_COLOR[this.team] : hpK > 0.25 ? 0xe0a83c : 0xd6453f
      );
      this.healthBg.scale.set(1, 1, 1);
    }
    this.healthGroup.visible = hpK < 0.999 || this.selecting;
    this.iconSprite.visible = this.selecting || hpK < 0.999;

    if (this.state === 'dead') {
      // 倒下动画
      const k = Math.min(1, (now - this.deadAt) / 1.2);
      this.group.rotation.z = k * (this.team === 'blue' ? 1.3 : -1.3);
      this.group.position.y -= dt * 0.4;
      this.ring.visible = false;
      return;
    }

    // 炮口闪光
    if (this.flashT > 0) {
      this.flashT -= dt;
      const s = this.flashT > 0 ? 1 + Math.sin(this.t * 60) * 0.3 : 0;
      this.muzzleFlash.visible = this.flashT > 0;
      this.muzzleFlash.scale.setScalar(s);
    }

    // 炮管后坐动画
    if (this.recoilT > 0) {
      this.recoilT = Math.max(0, this.recoilT - dt);
      const k = this.recoilT / 0.22;
      if (this.parts.recoil) this.parts.recoil.position.z = this.parts.mainGunBaseZ - Math.sin(k * Math.PI) * 0.55;
    } else if (this.parts.recoil) {
      this.parts.recoil.position.z = this.parts.mainGunBaseZ;
    }

    // 动画：履带轮、旋翼、雷达、步兵走动
    if (this.parts.rotor) this.parts.rotor.rotation.y += dt * 18;
    if (this.parts.tailRotor) this.parts.tailRotor.rotation.x += dt * 24;
    if (this.parts.radar) this.parts.radar.rotation.y += dt * 0.8;
    if (this.parts.wheelSpin && this.state === 'moving') {
      this.parts.wheelSpin.forEach(w => (w.rotation.x -= dt * 4));
    }

    // 空军盘旋高度 + 轻微起伏
    if (this.def.air && this.state !== 'deploying') {
      const targetY = 16 + Math.sin(this.t * 0.6 + this.id) * 0.8;
      this.group.position.y += (targetY - this.group.position.y) * Math.min(1, dt * 2);
    }

    // 步兵行进摆动
    if (this.def.category === 'infantry' && this.state === 'moving') {
      this.group.position.y += Math.sin(this.t * 12) * 0.002;
    }

    // 受击后仰：模型轻微后仰抖动（不影响位移）
    if (this.hitT > 0) {
      this.group.rotation.x = Math.sin(this.hitT * 50) * 0.03;
    } else {
      this.group.rotation.x *= 0.8;
    }

    // 选中环脉冲
    if (this.selecting) {
      const s = 1 + Math.sin(this.t * 4) * 0.06;
      this.ring.scale.setScalar(s);
      (this.ring.material as THREE.MeshBasicMaterial).opacity = 0.35 + Math.sin(this.t * 4) * 0.15;
    }

    this.lastPos.copy(this.group.position);
  }

  flashMuzzle() {
    this.flashT = 0.09;
    this.muzzleFlash.visible = true;
    this.recoilT = 0.22;
  }

  dispose(scene: THREE.Scene) {
    scene.remove(this.group);
    this.group.traverse(o => {
      const mesh = o as THREE.Mesh;
      if (mesh.geometry && !mesh.geometry.userData.shared) {
        // 共享几何体缓存，不逐个 dispose；仅清理独有资源
      }
    });
  }
}

const iconCache = new Map<string, THREE.Texture>();
function makeIconSprite(icon: string): THREE.Sprite {
  let tex = iconCache.get(icon);
  if (!tex) {
    const c = document.createElement('canvas');
    c.width = c.height = 96;
    const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, 96, 96);
    try { (ctx as any).filter = 'grayscale(0.8) contrast(1.1) brightness(1.05)'; } catch {}
    ctx.font = '64px system-ui';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(icon, 48, 52);
    tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    iconCache.set(icon, tex);
  }
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false, opacity: 0.82 }));
  sprite.renderOrder = 30;
  return sprite;
}
