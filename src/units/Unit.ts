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
  // 毁伤/扬尘发射节流（Combat 驱动）
  burnTick = Math.random() * 0.4;
  dustTick = Math.random() * 0.2;
  speedNow = 0;                 // 实测移动速度（轮转/扬尘/倾斜用）
  lastFiredAt = -99;            // 最近开火时刻（开火暴露：林木/城镇遮蔽失效，Combat 维护）
  reverseGear = false;          // 倒车状态（Combat 机动物理维护）

  /** 行走机构：履带爬坡/泥泞优于轮式，步兵最灵活，空中不受地表影响 */
  driveType(): 'tracked' | 'wheeled' | 'foot' | 'air' | 'static' {
    if (this.def.air) return 'air';
    if (this.def.speed <= 0) return 'static';
    if (this.def.category === 'infantry' || this.def.id === 'engineer') return 'foot';
    return ['apc','recon','supply_truck','mlrs','missile_launcher'].includes(this.def.id) ? 'wheeled' : 'tracked';
  }
  /** 战斗全重估算（吨）：决定加速度/刹车/转向惯性 */
  massTons(): number {
    const m: Record<string, number> = {
      tank_heavy: 68, tank_mbt: 55, artillery: 42, tos: 46, ifv: 28, tank_light: 21,
      aa_vehicle: 24, minelayer: 30, command: 26, ew_vehicle: 24, mlrs: 32,
      missile_launcher: 36, apc: 16, recon: 9, supply_truck: 12,
      heli: 11, fighter: 19, bomber: 42, drone: 0.4, loitering: 0.05,
    };
    return m[this.def.id] ?? (this.def.category === 'infantry' ? 0.9 : 18);
  }
  /** 纵向加速度 m/s²：重坦慢启、侦察车灵敏、步兵起步快但极速低 */
  accelRate(): number {
    const d = this.driveType();
    if (d === 'foot') return 3.4;
    if (d === 'air') return this.def.id === 'heli' ? 5.5 : 9;
    return THREE.MathUtils.clamp(34 / this.massTons(), 0.55, 3.6);
  }
  /** 制动减速度 m/s²（履带原地制动强于轮式） */
  brakeRate(): number {
    return this.accelRate() * (this.driveType() === 'tracked' ? 2.3 : 1.8);
  }
  /** 基础转向角速度 rad/s（静止/低速）；高速时由 Combat/Unit 按转弯半径衰减 */
  turnRateBase(): number {
    const d = this.driveType();
    if (d === 'foot') return 4.2;
    if (d === 'air') return this.def.id === 'heli' ? 1.5 : 0.85;
    return THREE.MathUtils.clamp(16 / this.massTons(), 0.42, 1.7);
  }
  private hullPitch = 0;
  private hullRoll = 0;
  private kickT = 0;            // 开火车体后坐震动
  private proneK = 0;           // 步兵卧倒程度 0~1
  private prevHeading = 0;
  private prevSpeed = 0;
  private suspPitch = 0;       // 悬挂俯仰（加速抬头/刹车点头，弹簧阻尼）
  private suspVel = 0;
  private turretVel = 0;       // 炮塔转向惯性
  trailTick = Math.random() * 0.2; // 尾迹/履带痕发射节流（Combat 驱动）
  private gunBaseRotX = 0;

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
    this.gunBaseRotX = this.parts.recoil?.rotation.x ?? 0;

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
      new THREE.PlaneGeometry(2.3, 0.1),
      new THREE.MeshBasicMaterial({ color: 0x141a16, transparent: true, opacity: 0.48, depthTest: false })
    );
    this.healthBg.renderOrder = 20;
    const fillW = 2.2;
    this.healthFill = new THREE.Mesh(
      new THREE.PlaneGeometry(fillW, 0.055),
      new THREE.MeshBasicMaterial({ color: TEAM_COLOR[opts.team], transparent: true, opacity: 0.92, depthTest: false })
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
    this.iconSprite.scale.setScalar(0.42);
    this.group.add(this.iconSprite);

    // 选中光环
    this.ring = new THREE.Mesh(
      new THREE.RingGeometry(2.56, 2.63, 48),
      new THREE.MeshBasicMaterial({ color: 0xcfe4da, transparent: true, opacity: 0.34, side: THREE.DoubleSide, depthWrite: false })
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
      const dir = (this.parts.muzzleDir?.clone() ?? new THREE.Vector3(0, 0, 1)).applyQuaternion(this.parts.mainGun.getWorldQuaternion(new THREE.Quaternion()));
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
    // 转弯半径随速度增大：高速时角速度衰减（重车更明显），低速可原地/小半径转向
    const speedK = this.def.category === 'infantry' ? 1 : 1 / (1 + this.speedNow * (this.driveType() === 'tracked' ? 0.055 : 0.085));
    const turnRate = Math.max(0.32, this.turnRateBase() * speedK * (this.def.air ? 1.7 : 1));
    this.group.rotation.y += THREE.MathUtils.clamp(diff, -turnRate * dt, turnRate * dt);
  }

  // 炮塔平滑瞄准 + 炮管俯仰（车体转向由 faceTowards 慢速跟随，炮塔先到位开火）
  aimAt(point: THREE.Vector3, dt: number) {
    // 无炮塔节点（如 GLB 只给了 Barrel）时仍做炮管俯仰，不报错、不丢动画
    if (!this.parts.turret && !this.parts.recoil) return;
    const dx = point.x - this.group.position.x;
    const dz = point.z - this.group.position.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 0.5) return;
    if (this.parts.turret) {
      let desired = Math.atan2(dx, dz) - this.group.rotation.y;
      while (desired > Math.PI) desired -= Math.PI * 2;
      while (desired < -Math.PI) desired += Math.PI * 2;
      let diff = desired - this.parts.turret.rotation.y;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      const rate = this.def.id.startsWith('tank') ? 1.15 : 2.0;
      // 炮塔惯性：角速度弹簧趋近目标，起转/制动有重量感而非匀速贴合
      const desiredVel = THREE.MathUtils.clamp(diff * 3.2, -rate, rate);
      this.turretVel += (desiredVel - this.turretVel) * Math.min(1, dt * 5.5);
      this.parts.turret.rotation.y += THREE.MathUtils.clamp(this.turretVel * dt, -Math.abs(diff), Math.abs(diff));
    }
    if (this.parts.recoil) {
      const dy = (point.y + 1.2) - (this.group.position.y + this.modelHeight() * 0.75 * this.def.scale);
      const elev = THREE.MathUtils.clamp(Math.atan2(dy, dist), -0.09, 0.34);
      const targetRot = this.gunBaseRotX - elev * (this.def.indirect ? 0.35 : 1); // 间瞄武器保留仰角基准
      this.parts.recoil.rotation.x += (targetRot - this.parts.recoil.rotation.x) * Math.min(1, dt * 5);
    }
  }

  /** 炮管后坐位移：沿 recoilDir（默认 +Z）偏移，GLB/程序化通用 */
  private setRecoilOffset(amt: number) {
    const r = this.parts.recoil;
    if (!r) return;
    const base = this.parts.recoilBasePos;
    const dir = this.parts.recoilDir ?? new THREE.Vector3(0, 0, 1);
    if (base) r.position.copy(base).addScaledVector(dir, amt);
    else r.position.z = (this.parts.mainGunBaseZ ?? 0) + amt;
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
        hpK > 0.5 ? (this.team === 'blue' ? 0x7fa8c8 : 0xc87a6e) : hpK > 0.25 ? 0xc99a4a : 0xb84a3e
      );
      this.healthBg.scale.set(1, 1, 1);
    }
    this.healthGroup.visible = hpK < 0.999 || this.selecting;
    this.iconSprite.visible = this.selecting || hpK < 0.999;

    if (this.state === 'dead') {
      const k = Math.min(1, (now - this.deadAt) / 1.4);
      const ease = 1 - Math.pow(1 - k, 2);
      this.healthGroup.visible = false;
      this.iconSprite.visible = false;
      this.ring.visible = false;
      if (this.def.category === 'infantry' || this.def.id === 'engineer') {
        // 步兵倒地
        this.group.rotation.x = -ease * 1.45;
        this.group.position.y = this.groundH(this.group.position.x, this.group.position.z) + 0.25 * ease;
      } else if (this.def.air) {
        // 坠毁：旋转下坠砸地
        this.group.rotation.z += dt * 2.4 * (1 - ease);
        this.group.rotation.x = ease * 0.5;
        const gy = this.groundH(this.group.position.x, this.group.position.z) + 0.6;
        this.group.position.y = Math.max(gy, this.group.position.y - dt * 13);
      } else {
        // 车辆/建筑残骸：沉降倾斜、炮塔垂落，不再整车翻倒
        this.group.rotation.z = ease * 0.07 * (this.team === 'blue' ? 1 : -1);
        this.group.rotation.x = ease * 0.045;
        if (this.parts.turret) {
          this.parts.turret.rotation.y += dt * 0.12 * (1 - ease);
          // 殉爆掀炮塔：约 1/3 坦克弹药殉爆，炮塔抛起翻转后砸回车体侧
          if (this.def.id.startsWith('tank') && this.id % 3 === 0) {
            const age = now - this.deadAt;
            const pop = Math.sin(Math.min(1, age / 1.15) * Math.PI);
            const tb = this.parts.turretBasePos;
            this.parts.turret.position.y = (tb?.y ?? 1.86) + pop * 2.6;
            this.parts.turret.position.x = (tb?.x ?? 0) + pop * 1.1;
            this.parts.turret.rotation.z = pop * 0.85;
            this.parts.turret.rotation.y += dt * pop * 2.2;
          }
        }
        if (this.parts.recoil) this.parts.recoil.rotation.x = ease * 0.16;
      }
      return;
    }

    // 炮口闪光
    if (this.flashT > 0) {
      this.flashT -= dt;
      const s = this.flashT > 0 ? 1 + Math.sin(this.t * 60) * 0.3 : 0;
      this.muzzleFlash.visible = this.flashT > 0;
      this.muzzleFlash.scale.setScalar(s);
    }

    // 炮管后坐 + 车体震动（大口径更明显）
    if (this.recoilT > 0) {
      this.recoilT = Math.max(0, this.recoilT - dt);
      const k = this.recoilT / 0.3;
      const amp = this.def.category === 'vehicle' ? 0.62 : 0.3;
      if (this.parts.recoil) this.setRecoilOffset(-Math.sin(k * Math.PI) * amp);
    } else if (this.parts.recoil) {
      this.setRecoilOffset(0);
    }
    this.kickT = Math.max(0, this.kickT - dt);

    // 动画：履带轮、旋翼、雷达、步兵走动
    if (this.parts.rotor) this.parts.rotor.rotation.y += dt * 26;
    if (this.parts.tailRotor) this.parts.tailRotor.rotation.x += dt * 34;
    if (this.parts.radar) this.parts.radar.rotation.y += dt * 0.8;
    if (this.parts.wheelSpin && this.speedNow > 0.2) {
      const w = dt * this.speedNow * 0.85;
      this.parts.wheelSpin.forEach(wheel => (wheel.rotation.x -= w));
    }

    // 空军盘旋高度 + 轻微起伏
    if (this.def.air && this.state !== 'deploying') {
      const targetY = 16 + Math.sin(this.t * 0.6 + this.id) * 0.8;
      this.group.position.y += (targetY - this.group.position.y) * Math.min(1, dt * 2);
    }

    // 实测速度 + 车体姿态：地形坡度俯仰/侧倾、空中转弯倾斜、开火后坐
    if (dt > 0) {
      const vx = (this.group.position.x - this.lastPos.x) / dt;
      const vz = (this.group.position.z - this.lastPos.z) / dt;
      this.speedNow = Math.hypot(vx, vz);
    }
    const heading = this.group.rotation.y;
    let turnRate = 0;
    if (dt > 0) {
      let dh = heading - this.prevHeading;
      while (dh > Math.PI) dh -= Math.PI * 2;
      while (dh < -Math.PI) dh += Math.PI * 2;
      turnRate = dh / dt;
    }
    this.prevHeading = heading;
    if (this.def.air) {
      // 直升机/飞机：前飞低头、转弯压坡度
      const pitchT = -Math.min(0.24, this.speedNow * 0.014);
      const rollT = THREE.MathUtils.clamp(turnRate * 0.34, -0.5, 0.5);
      this.hullPitch += (pitchT - this.hullPitch) * Math.min(1, dt * 3.2);
      this.hullRoll += (rollT - this.hullRoll) * Math.min(1, dt * 3.2);
    } else if (this.def.category === 'vehicle' || this.def.category === 'support') {
      // 按地形坡度贴合车体（沿车头/侧向采样）
      const fx = Math.sin(heading), fz = Math.cos(heading);
      const rx = fz, rz = -fx;
      const px = this.group.position.x, pz = this.group.position.z;
      const ahead = this.groundH(px + fx * 3.4, pz + fz * 3.4);
      const behind = this.groundH(px - fx * 3.4, pz - fz * 3.4);
      const right = this.groundH(px + rx * 2.6, pz + rz * 2.6);
      const left = this.groundH(px - rx * 2.6, pz - rz * 2.6);
      const pitchT = THREE.MathUtils.clamp(Math.atan2(behind - ahead, 6.8), -0.3, 0.3);
      const rollT = THREE.MathUtils.clamp(Math.atan2(right - left, 5.2), -0.26, 0.26);
      const k = Math.min(1, dt * 4.5);
      this.hullPitch += (pitchT - this.hullPitch) * k;
      this.hullRoll += (rollT - this.hullRoll) * k;
    }
    // 悬挂：纵向加速度驱动俯仰弹簧（加速抬头、刹车点头），路面起伏叠加高频小振
    if (dt > 0 && !this.def.air && this.def.category !== 'infantry' && this.def.category !== 'structure') {
      const accel = THREE.MathUtils.clamp((this.speedNow - this.prevSpeed) / dt, -14, 14);
      const target = THREE.MathUtils.clamp(accel * 0.006, -0.055, 0.055)
        + Math.sin(this.t * 9 + this.id * 1.7) * 0.006 * Math.min(1, this.speedNow / 6);
      this.suspVel += ((target - this.suspPitch) * 42 - this.suspVel * 7.5) * dt;
      this.suspPitch += this.suspVel * dt;
    }
    this.prevSpeed = this.speedNow;
    const kick = this.kickT > 0 ? Math.sin((this.kickT / 0.3) * Math.PI) * (this.def.category === 'vehicle' ? 0.028 : 0.012) : 0;
    const hitLean = this.hitT > 0 ? Math.sin(this.hitT * 50) * 0.02 : 0;
    if (this.def.category !== 'infantry' && this.def.id !== 'engineer') {
      this.group.rotation.x = this.hullPitch + this.suspPitch - kick + hitLean
        + (this.def.id === 'heli' ? Math.sin(this.t * 1.7 + this.id) * 0.018 : 0);
      this.group.rotation.z = this.hullRoll + (this.def.id === 'heli' ? Math.sin(this.t * 1.3 + this.id * 2.1) * 0.022 : 0);
    }
    // 步兵班组：移动时散开行进摆动，驻足交火时卧倒/低姿
    if (this.parts.squad) {
      const proneTarget = this.state === 'attacking' && this.speedNow < 0.6 ? 1 : 0;
      this.proneK += (proneTarget - this.proneK) * Math.min(1, dt * 2.6);
      const bob = this.state === 'moving' ? Math.abs(Math.sin(this.t * 7.5 + this.id)) * 0.09 : 0;
      this.parts.squad.position.y = bob - this.proneK * 0.5;
      this.parts.squad.rotation.x = this.proneK * 0.36; // 向前俯身低姿射击
      const spread = 1 + (this.state === 'moving' ? 0.16 : 0.05);
      // 班组成员行进相位差：各自起伏/摆臂感/枪口晃动，不再整队同步上下
      if (this.parts.squadMembers) {
        const moving = this.state === 'moving' && this.speedNow > 0.4;
        this.parts.squadMembers.forEach((m, i) => {
          const ph = this.t * 8.2 + i * 1.93 + this.id;
          m.position.y = moving ? Math.abs(Math.sin(ph)) * 0.11 : 0;
          m.rotation.z = moving ? Math.sin(ph) * 0.055 : 0;
          m.rotation.x = moving ? Math.sin(ph * 0.5) * 0.045 : 0;
        });
      }
      this.parts.squad.scale.set(spread, 1 - this.proneK * 0.22, spread);
    }

    // 选中环脉冲
    if (this.selecting) {
      const s = 1 + Math.sin(this.t * 4) * 0.06;
      this.ring.scale.setScalar(s);
      (this.ring.material as THREE.MeshBasicMaterial).opacity = 0.27 + Math.sin(this.t * 4) * 0.08;
    }

    this.lastPos.copy(this.group.position);
  }

  flashMuzzle() {
    // 炮口焰由 Effects 公告板+火光承担，旧球体闪光停用（去卡通）
    this.flashT = 0;
    this.muzzleFlash.visible = false;
    this.recoilT = 0.3;
    this.kickT = 0.3;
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
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false, opacity: 0.6 }));
  sprite.renderOrder = 30;
  return sprite;
}
