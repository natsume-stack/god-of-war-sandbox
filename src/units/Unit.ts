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
  // ===== 飞行模型状态（Combat 飞行力学维护，Unit 只做姿态映射）=====
  flightBank = 0;               // 压坡度角 rad（带符号，正=右压）
  flightPath = 0;               // 航迹倾角 rad（正=爬升，负=俯冲）
  flightVy = 0;                 // 垂直速度 m/s
  flightOmega = 0;              // 实际转弯角速度 rad/s
  afterburner = 0;              // 加力程度 0..1（fighter）
  flightPhase = 'orbit';        // orbit/ingress/run/egress/dive/hover/pursuit
  flightPhaseT = 0;
  orbitDir = Math.random() < 0.5 ? 1 : -1;
  flightAnchor: THREE.Vector3 | null = null; // 盘旋/待机锚点
  flightSpeed = 0;              // 空速（固定翼不为零）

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
  // ===== 微动态状态 =====
  throttle = 0;                 // 油门 0..1（排气黑烟/热浪接口）
  exhaustHeat = 0;              // 排气热流强度 0..1（热浪系统读取）
  mobilityDamage = 0;           // 履带/轮胎损伤 0..1（瘫痪姿态+偏航拖滞）
  turretJam = 0;                // 炮塔卡死程度 0..1
  private sceneRef: THREE.Scene;
  private heave = 0; private heaveVel = 0;
  private pitchVel = 0; private rollVel = 0;
  private antennaBend = new THREE.Vector2(); private antennaVel = new THREE.Vector2();
  private gaitPhase = Math.random() * 6.28;
  private gaitK = 0;            // 步兵行进幅度平滑系数 0..1
  private fwdSpeed = 0;         // 带符号前向速度（倒车为负，轮/履带驱动用）
  private steerAngle = 0;       // 前轮转向角平滑值
  private shoulderT = 0;
  private exhaustPuffs: { s: THREE.Sprite; life: number; max: number; vel: THREE.Vector3 }[] = [];
  private puffTick = 0;
  private leakTrail: { m: THREE.Mesh; life: number }[] = [];
  private leakTick = 0;
  private fireSprites: THREE.Sprite[] = [];
  private nowCache = 0;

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

    this.sceneRef = opts.scene;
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
      _tmpDir.copy(this.parts.muzzleDir ?? _fwdZ)
        .applyQuaternion(this.parts.mainGun.getWorldQuaternion(_tmpQuat));
      out.addScaledVector(_tmpDir, 1.8 * this.def.scale);
    } else {
      out.copy(this.group.position);
      out.y += this.modelHeight() * 0.7 * this.def.scale;
      _tmpDir.copy(_fwdZ).applyQuaternion(this.group.quaternion);
      out.addScaledVector(_tmpDir, 0.8);
    }
    return out;
  }

  /** 排气口世界坐标（热浪/尾焰系统接口） */
  exhaustWorld(out: THREE.Vector3): THREE.Vector3 {
    if (this.parts.exhaustPort) return this.parts.exhaustPort.getWorldPosition(out);
    return out.copy(this.group.position);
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
      const rate = (this.def.id.startsWith('tank') ? 1.15 : 2.0) * (1 - this.turretJam * 0.92);
      // 炮塔惯性：角速度弹簧趋近目标，起转/制动有重量感而非匀速贴合
      const desiredVel = THREE.MathUtils.clamp(diff * 3.2, -rate, rate);
      this.turretVel += (desiredVel - this.turretVel) * Math.min(1, dt * 5.5);
      this.parts.turret.rotation.y += THREE.MathUtils.clamp(this.turretVel * dt, -Math.abs(diff), Math.abs(diff));
    }
    if (this.parts.recoil) {
      const dy = (point.y + 1.2) - (this.group.position.y + this.modelHeight() * 0.75 * this.def.scale);
      const elev = THREE.MathUtils.clamp(Math.atan2(dy, dist), -0.09, 0.34);
      // gunPitchSign: 程序化前+Z 为 +1，GLB 模板前-Z 为 -1（旧版 GLB 俯仰反向）
      const targetRot = this.gunBaseRotX
        - elev * (this.parts.gunPitchSign ?? 1) * (this.def.indirect ? 0.35 : 1);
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
    this.nowCache = now;
    this.t += dt;
    this.cooldown = Math.max(0, this.cooldown - dt);

    // 部署动画：从地下升起 + 缩放
    if (this.state === 'deploying') {
      this.deployT += dt;
      const k = Math.min(1, this.deployT / this.deployDur);
      const ease = 1 - Math.pow(1 - k, 3);
      const baseY = this.def.air ? cruiseAlt(this.def.id) : this.groundH(this.group.position.x, this.group.position.z);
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
        if (this.parts.recoil) {
          this.parts.recoil.rotation.x = ease * 0.16 * (this.parts.gunPitchSign ?? 1);
        }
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

    // 实测速度（带符号前向分量）+ 转向率 + 纵向加速度
    // 高度由 Combat 飞行力学积分（爬升率/俯冲），此处不再锁死盘旋高度
    const heading = this.group.rotation.y;
    let turnRate = 0;
    if (dt > 0) {
      const vx = (this.group.position.x - this.lastPos.x) / dt;
      const vz = (this.group.position.z - this.lastPos.z) / dt;
      this.speedNow = Math.hypot(vx, vz);
      this.fwdSpeed = vx * Math.sin(heading) + vz * Math.cos(heading);
      let dh = heading - this.prevHeading;
      while (dh > Math.PI) dh -= Math.PI * 2;
      while (dh < -Math.PI) dh += Math.PI * 2;
      turnRate = dh / dt;
    }
    this.prevHeading = heading;
    const accel = dt > 0
      ? THREE.MathUtils.clamp((this.speedNow - this.prevSpeed) / dt, -14, 14) : 0;

    // 动画：旋翼/尾推桨（转轴按模型判定）、雷达、车轮/履带差速驱动
    if (this.parts.rotor) {
      if (this.parts.rotorAxis === 'z') this.parts.rotor.rotation.z += dt * 42;
      else this.parts.rotor.rotation.y += dt * 26;
    }
    if (this.parts.tailRotor) this.parts.tailRotor.rotation.x += dt * 34;
    if (this.parts.radar) this.parts.radar.rotation.y += dt * 0.8;
    if (dt > 0) this.driveWheels(dt, turnRate);
    if (this.def.air) {
      // 姿态与航迹耦合：俯仰=航迹倾角+迎角（低速大迎角、俯冲低头），
      // 滚转=协调转弯压坡度。符号：rotation.x 正=机头下俯，rotation.z 负=右压。
      const aoa = this.def.id === 'heli' ? 0
        : THREE.MathUtils.clamp(2.6 / Math.max(6, this.flightSpeed) - 0.055, -0.02, 0.14);
      const pitchT = this.def.id === 'heli'
        ? THREE.MathUtils.clamp(this.speedNow * 0.011 - this.flightVy * 0.03, -0.16, 0.34) // 前飞/加速低头、爬升抬头
        : -(this.flightPath + aoa);
      const rollT = -this.flightBank;
      const kP = Math.min(1, dt * (this.def.id === 'heli' ? 3.4 : 2.6));
      const kR = Math.min(1, dt * (this.def.id === 'fighter' ? 3.6 : 2.2));
      this.hullPitch += (pitchT - this.hullPitch) * kP;
      this.hullRoll += (rollT - this.hullRoll) * kR;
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
      const rollT = THREE.MathUtils.clamp(Math.atan2(right - left, 5.2), -0.26, 0.26)
        + THREE.MathUtils.clamp(turnRate * this.speedNow * 0.006, -0.07, 0.07) // 转向离心侧倾
        + this.mobilityDamage * 0.05 * (this.id % 2 ? 1 : -1); // 断履带塌陷侧倾
      // 惯性弹簧：车体俯仰/侧倾有质量感，过坎后回弹振荡而非贴合地形
      const stiff = 26 / Math.max(0.6, this.massTons() / 22);
      this.pitchVel += ((pitchT - this.hullPitch) * stiff - this.pitchVel * 5.2) * dt;
      this.rollVel += ((rollT - this.hullRoll) * stiff - this.rollVel * 5.2) * dt;
      this.hullPitch += this.pitchVel * dt;
      this.hullRoll += this.rollVel * dt;
    }
    // 悬挂：纵向加速度驱动俯仰弹簧（加速抬头、刹车点头），路面起伏叠加高频小振
    if (dt > 0 && !this.def.air && this.def.category !== 'infantry' && this.def.category !== 'structure') {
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
    // 炮塔行进稳定：车体俯仰/侧倾时炮管反向补偿保持指向（双向稳定器近似）
    if (this.parts.recoil) {
      this.parts.recoil.rotation.x -= (this.parts.gunPitchSign ?? 1)
        * (this.pitchVel * 0.012 + this.suspVel * 0.01) * Math.min(1, dt * 8);
    }
    // 微动态驱动（悬挂/天线/排气/气动/受损）；accel 在 prevSpeed 更新前算好
    // （旧版先更新 prevSpeed 再算 accelNow，恒为 0，天线/油门激励全失效）
    this.updateMicro(dt, accel, turnRate);
    // 步兵班组：移动时散开行进摆动，驻足交火时卧倒/低姿
    if (this.parts.squad) {
      const suppressed = this.nowCache < this.jammedUntil || this.nowCache < this.slowUntil;
      const proneTarget = this.state === 'attacking' && this.speedNow < 0.6 ? 1 : suppressed ? 0.55 : 0;
      this.proneK += (proneTarget - this.proneK) * Math.min(1, dt * 2.6);
      const moving = this.speedNow > 0.35;
      // 步频随速度：慢走/快跑步幅步频同步，卧倒移动=爬行（低频大幅摆动）
      const crawl = this.proneK > 0.6 && moving;
      this.gaitK += ((moving ? 1 : 0) - this.gaitK) * Math.min(1, dt * 5);
      this.gaitPhase += dt * (crawl ? 3.4 : 4.6 + this.speedNow * 1.55);
      // GLB 班组无骨骼：整组 bob+横移+偏航+侧倾+前倾的相位组合模拟步态
      // （不拆件冒充关节）；迫击炮组含炮身，幅度收小避免炮身跳动
      const ampF = this.def.id === 'mortar' ? 0.45 : 1;
      const ph = this.gaitPhase;
      const bobAmp = (crawl ? 0.03 : 0.06 + Math.min(0.05, this.speedNow * 0.012)) * ampF;
      const bob = Math.abs(Math.sin(ph)) * bobAmp * this.gaitK;
      this.parts.squad.position.y = bob - this.proneK * 0.5;
      this.parts.squad.position.x = Math.sin(ph) * 0.055 * ampF * this.gaitK;
      this.parts.squad.position.z = Math.sin(ph * 2) * 0.035 * ampF * this.gaitK;
      this.parts.squad.rotation.y = Math.sin(ph) * 0.07 * ampF * this.gaitK;
      this.parts.squad.rotation.x = this.proneK * 0.36
        + (suppressed ? 0.14 : 0) // 受压制蜷缩低头
        + (crawl ? 0 : 0.08 * this.gaitK) // 行进前倾
        + Math.sin(ph * 2) * 0.02 * ampF * this.gaitK;
      this.parts.squad.rotation.z = Math.sin(ph) * 0.05 * ampF * this.gaitK;
      // 主射手四肢步态（程序化模型；GLB 单兵无骨骼靠整组 bob/蜷缩）
      const swing = moving ? Math.sin(this.gaitPhase) * (crawl ? 0.85 : 0.62) : 0;
      if (this.parts.legL) this.parts.legL.rotation.x = swing;
      if (this.parts.legR) this.parts.legR.rotation.x = -swing;
      this.shoulderT = Math.max(0, this.shoulderT - dt);
      const shoulderKick = this.shoulderT > 0 ? Math.sin((this.shoulderT / 0.22) * Math.PI) * 0.34 : 0;
      if (this.parts.armL) this.parts.armL.rotation.x = -swing * 0.55 - this.proneK * 0.5;
      if (this.parts.armR) this.parts.armR.rotation.x = swing * 0.55 - this.proneK * 0.5 - shoulderKick;
      if (this.parts.weapon) {
        this.parts.weapon.rotation.x = (moving ? Math.sin(this.gaitPhase * 2) * 0.045 : Math.sin(this.t * 1.6 + this.id) * 0.012)
          - shoulderKick * 0.8;
        const wz = (this.parts.weapon.userData.baseZ ??= this.parts.weapon.position.z) as number;
        this.parts.weapon.position.z = wz - shoulderKick * 0.22; // 后坐顶肩
      }
      if (this.parts.backpack) {
        this.parts.backpack.rotation.x = moving ? Math.sin(this.gaitPhase * 2 - 0.7) * 0.07 : Math.sin(this.t * 1.6 + this.id) * 0.015;
        this.parts.backpack.position.y = 1.55 + (moving ? Math.abs(Math.sin(this.gaitPhase - 0.5)) * 0.045 : 0);
      }
      const spread = 1 + (this.state === 'moving' ? 0.16 : 0.05);
      // 班组成员行进相位差：各自起伏/横移/偏航/侧倾，不再整队同步上下
      if (this.parts.squadMembers) {
        for (let i = 0; i < this.parts.squadMembers.length; i++) {
          const m = this.parts.squadMembers[i];
          if (m.userData.baseX === undefined) {
            m.userData.baseX = m.position.x;
            m.userData.baseRY = m.rotation.y;
          }
          const ph = this.t * 8.2 + i * 1.93 + this.id;
          m.position.y = Math.abs(Math.sin(ph)) * 0.11 * this.gaitK;
          m.position.x = m.userData.baseX + Math.sin(ph) * 0.05 * this.gaitK;
          m.rotation.y = m.userData.baseRY + Math.sin(ph) * 0.09 * this.gaitK;
          m.rotation.z = Math.sin(ph) * 0.055 * this.gaitK;
          m.rotation.x = Math.sin(ph * 0.5) * 0.045 * this.gaitK;
        }
      }
      // 驻足呼吸起伏（行进时让位给步态 bob）
      const breathe = (1 - this.gaitK) * Math.sin(this.t * 1.7 + this.id) * 0.008;
      this.parts.squad.scale.set(spread, 1 - this.proneK * 0.22 + breathe, spread);
    }

    // 选中环脉冲
    if (this.selecting) {
      const s = 1 + Math.sin(this.t * 4) * 0.06;
      this.ring.scale.setScalar(s);
      (this.ring.material as THREE.MeshBasicMaterial).opacity = 0.27 + Math.sin(this.t * 4) * 0.08;
    }

    this.lastPos.copy(this.group.position);
  }


  /**
   * 车轮/履带差速驱动（每帧零分配）：
   * - 前向速度带符号（倒车反转），左右侧线速度 v_side = v - side*ω*halfTrack
   *   （side=+1 为模型 +X 侧；左转 ω>0 时该侧更慢，原地转向两侧反向）；
   * - 轮角速度 = v_side / 轮半径，spinSign 换算枢轴空间符号（GLB 模板 -1）；
   * - 履带纹理 offset 沿回路弧长滚动，上段向前、下段向后由 UV 弧长坐标保证；
   * - 前轮转向角 δ=atan(ω*L/v)，低速/倒车自动反向，平滑趋近；
   * - 断履带/爆胎侧（mobilityDamage 高）该侧转速拖滞。
   */
  private driveWheels(dt: number, turnRate: number) {
    const wheels = this.parts.wheels;
    const tracks = this.parts.tracksScroll;
    if ((!wheels || !wheels.length) && (!tracks || !tracks.length)) return;
    const vLocal = this.fwdSpeed / this.def.scale;
    const half = this.parts.halfTrack ?? 1.6;
    const brokenSide = this.mobilityDamage > 0.55 ? (this.id % 2 ? 1 : -1) : 0;
    const drag = 1 - this.mobilityDamage * 0.65;
    if (wheels) {
      for (let i = 0; i < wheels.length; i++) {
        const w = wheels[i];
        let vSide = vLocal - w.side * turnRate * half;
        if (w.side === brokenSide) vSide *= drag;
        w.spin.rotation.x += w.spinSign * (vSide / w.radius) * dt;
      }
    }
    if (tracks) {
      for (let i = 0; i < tracks.length; i++) {
        const t = tracks[i];
        let vSide = vLocal - t.side * turnRate * half;
        if (t.side === brokenSide) vSide *= drag;
        const off = t.texture.offset;
        off.y = (off.y - (vSide * dt) / t.pitch) % 1;
      }
    }
    if (wheels && this.parts.wheelBase) {
      let target = Math.abs(vLocal) > 0.25
        ? THREE.MathUtils.clamp(Math.atan(turnRate * this.parts.wheelBase / vLocal), -0.55, 0.55)
        : THREE.MathUtils.clamp(turnRate * 0.35, -0.4, 0.4);
      target *= Math.min(1, Math.abs(vLocal) / 1.2 + Math.abs(turnRate) * 1.5);
      this.steerAngle += (target - this.steerAngle) * Math.min(1, dt * 6);
      for (let i = 0; i < wheels.length; i++) {
        const w = wheels[i];
        if (w.steer) w.steer.rotation.y = this.steerAngle;
      }
    }
  }

  /** 微动态总驱动：悬挂/天线/排气/步态/气动/受损（每帧，dt 秒） */
  private updateMicro(dt: number, accel: number, turnRate: number) {
    const hpK = this.hp / this.maxHp;
    const isVehicle = this.def.category === 'vehicle' || this.def.category === 'support';
    // 油门/热流：加速大油门冒黑烟，巡航小油门，空中按速度
    const throttleT = this.def.air
      ? THREE.MathUtils.clamp(0.3 + this.flightSpeed / 46 + this.afterburner * 0.55
          + Math.max(0, this.flightVy) * 0.03, 0, 1)
      : THREE.MathUtils.clamp(Math.abs(accel) / 3.2 + this.speedNow / 26, 0, 1);
    this.throttle += (throttleT - this.throttle) * Math.min(1, dt * 3.5);
    this.exhaustHeat = this.throttle * (hpK < 0.3 ? 1.25 : 1);
    // 受损等级：履带损伤与炮塔卡死随血量（确定性按 id 选侧）
    this.mobilityDamage = isVehicle ? THREE.MathUtils.clamp((0.42 - hpK) / 0.42, 0, 1) : 0;
    this.turretJam = this.parts.turret ? THREE.MathUtils.clamp((0.3 - hpK) / 0.3, 0, 1) : 0;

    if (isVehicle) {
      // 四角悬挂：采样四轮地形高度 → 垂向起伏弹簧（俯仰/侧倾已在主姿态弹簧化）
      const heading = this.group.rotation.y;
      const fx = Math.sin(heading), fz = Math.cos(heading);
      const rx = fz, rz = -fx;
      const px = this.group.position.x, pz = this.group.position.z;
      const avg = (
        this.groundH(px + fx * 3.2 + rx * 1.7, pz + fz * 3.2 + rz * 1.7)
        + this.groundH(px + fx * 3.2 - rx * 1.7, pz + fz * 3.2 - rz * 1.7)
        + this.groundH(px - fx * 3.2 + rx * 1.7, pz - fz * 3.2 + rz * 1.7)
        + this.groundH(px - fx * 3.2 - rx * 1.7, pz - fz * 3.2 - rz * 1.7)
      ) / 4;
      const base = this.groundH(px, pz);
      const heaveT = THREE.MathUtils.clamp((avg - base) * 0.55, -0.22, 0.22)
        - this.mobilityDamage * 0.14; // 断履带侧沉降
      this.heaveVel += ((heaveT - this.heave) * 30 - this.heaveVel * 6.5) * dt;
      this.heave += this.heaveVel * dt;
      if (this.state !== 'deploying') this.group.position.y = base + this.heave;
      // 负重轮/车轮独立贴地小幅起伏（GLB 与程序化通用；幅度收小，
      // 车体四角悬挂承担主要起伏，轮不脱离履带回路/轮拱）
      const rigWheels = this.parts.wheels;
      if (rigWheels) {
        const liftMax = this.parts.isGLB ? 0.14 : 0.3;
        for (let i = 0; i < rigWheels.length; i++) {
          const w = rigWheels[i];
          if (w.kind === 'sprocket' || w.kind === 'roller') continue;
          const wx = px + (rx * w.localX + fx * w.localZ) * this.def.scale;
          const wz = pz + (rz * w.localX + fz * w.localZ) * this.def.scale;
          const lift = THREE.MathUtils.clamp(
            (this.groundH(wx, wz) - base) * 0.7, -liftMax, liftMax);
          const node = w.steer ?? w.spin;
          const targetY = w.baseY + lift * w.invScale / this.def.scale;
          node.position.y += (targetY - node.position.y) * Math.min(1, dt * 14);
        }
      }
      // 履带垂度：静止垂落、行进被张紧+颠簸抖动，断履带侧塌陷
      if (this.parts.trackSag) {
        const tension = Math.min(1, this.speedNow / 7);
        this.parts.trackSag.forEach((seg, i) => {
          const side = i < 3 ? -1 : 1;
          const mid = i % 3 === 1 ? 1 : 0.45;
          const broken = this.mobilityDamage > 0.55 && side === (this.id % 2 ? 1 : -1);
          const droop = broken ? 0.34 : (0.13 * (1 - tension * 0.72) * mid)
            + Math.sin(this.t * 13 + i * 2.1) * 0.02 * tension;
          const baseY = (seg.userData.baseY as number) ?? 1.18;
          seg.position.y += ((baseY - droop) - seg.position.y) * Math.min(1, dt * 10);
          seg.rotation.x = broken ? 0.16 * side : Math.sin(this.t * 11 + i) * 0.02 * tension;
        });
      }
      // 天线鞭动：速度拖曳弯曲 + 颠簸激励的弹簧摆动
      if (this.parts.antennas) {
        const excite = Math.min(1, this.speedNow / 8);
        const targetX = THREE.MathUtils.clamp(accel * 0.02 + this.speedNow * 0.012, -0.05, 0.3);
        const targetZ = THREE.MathUtils.clamp(-turnRate * this.speedNow * 0.02, -0.28, 0.28);
        this.antennaVel.x += ((targetX - this.antennaBend.x) * 26 - this.antennaVel.x * 2.6
          + Math.sin(this.t * 17 + this.id) * 2.2 * excite) * dt;
        this.antennaVel.y += ((targetZ - this.antennaBend.y) * 26 - this.antennaVel.y * 2.6
          + Math.cos(this.t * 15 + this.id * 2) * 2.0 * excite) * dt;
        this.antennaBend.x += this.antennaVel.x * dt;
        this.antennaBend.y += this.antennaVel.y * dt;
        this.parts.antennas.forEach((a, i) => {
          const k = 1 - i * 0.25;
          a.rotation.x = this.antennaBend.x * k;
          a.rotation.z = this.antennaBend.y * k;
        });
      }
      this.updateExhaust(dt, accel);
      this.updateDamageFx(dt, hpK);
    }

    if (this.def.air) {
      // 翼面气动弹性：过载（转弯/拉起）翼尖上弯 + 高频颤振
      const gLoad = THREE.MathUtils.clamp(Math.abs(turnRate) * this.speedNow * 0.012, 0, 0.16);
      const flutter = Math.sin(this.t * 23 + this.id) * 0.008 * Math.min(1, this.speedNow / 30);
      if (this.parts.wingL) this.parts.wingL.rotation.z = -(0.02 + gLoad + flutter);
      if (this.parts.wingR) this.parts.wingR.rotation.z = 0.02 + gLoad - flutter;
      // 假副翼/升降舵/方向舵面板已删除（叠在真翼面上且飞出翼展），
      // 机动姿态由 hullPitch/hullRoll 整体表达，不再驱动不存在的舵面
      // 旋翼锥度：升力越大锥角越大（爬升/加速/转弯加载）
      if (this.parts.rotorBlades) {
        const cone = 0.035 + this.throttle * 0.05 + Math.abs(turnRate) * 0.03;
        this.parts.rotorBlades.forEach((b) => { b.rotation.z = cone; });
      }
      if (this.parts.tailBlur) {
        const m = (this.parts.tailBlur as THREE.Mesh).material as THREE.MeshBasicMaterial;
        m.opacity = 0.14 + this.throttle * 0.1;
        this.parts.tailBlur.scale.setScalar(0.96 + this.throttle * 0.07);
      }
      this.updateExhaust(dt, accel);
      this.updateDamageFx(dt, hpK);
    }
  }

  /** 排气黑烟：加速大油门浓黑、巡航淡灰（自有精灵池，不依赖 Effects） */
  private updateExhaust(dt: number, accel: number) {
    this.puffTick -= dt;
    const rate = this.def.id === 'fighter' || this.def.id === 'bomber' ? 9e9 : this.def.air ? 0.14 : accel > 0.7 ? 0.045 : this.throttle > 0.25 ? 0.11 : 0.3;
    if (this.puffTick <= 0 && this.parts.exhaustPort && this.state !== 'deploying') {
      this.puffTick = rate;
      if (this.exhaustPuffs.length < 22) {
        const dark = !this.def.air && accel > 0.7;
        const mat = new THREE.SpriteMaterial({
          map: smokeTex(), transparent: true, depthWrite: false,
          color: dark ? 0x1c1e1c : 0x8a8d86, opacity: dark ? 0.5 : 0.22,
        });
        const s = new THREE.Sprite(mat);
        const pos = new THREE.Vector3();
        this.exhaustWorld(pos);
        s.position.copy(pos);
        s.scale.setScalar(this.def.air ? 0.7 : 0.45);
        this.sceneRef.add(s);
        const back = new THREE.Vector3(0, 0, -1).applyQuaternion(this.group.quaternion);
        this.exhaustPuffs.push({
          s, life: 0, max: this.def.air ? 0.7 : 1.15,
          vel: back.multiplyScalar(this.def.air ? 9 : 2.2).add(new THREE.Vector3(0, 1.1, 0)),
        });
      }
    }
    for (let i = this.exhaustPuffs.length - 1; i >= 0; i--) {
      const p = this.exhaustPuffs[i];
      p.life += dt;
      if (p.life >= p.max) {
        this.sceneRef.remove(p.s);
        (p.s.material as THREE.SpriteMaterial).dispose();
        this.exhaustPuffs.splice(i, 1);
        continue;
      }
      const k = p.life / p.max;
      p.s.position.addScaledVector(p.vel, dt);
      p.vel.multiplyScalar(1 - dt * 1.6);
      p.vel.y += dt * 0.7;
      p.s.scale.setScalar((this.def.air ? 0.7 : 0.45) + k * 2.1);
      (p.s.material as THREE.SpriteMaterial).opacity *= 1 - dt * 2.4;
    }
  }

  /** 受损：漏油拖痕（地面深色轨迹）+ 发动机舱起火（贴合部位火舌精灵） */
  private updateDamageFx(dt: number, hpK: number) {
    if (hpK < 0.45 && !this.def.air && this.speedNow > 0.8) {
      this.leakTick -= dt;
      if (this.leakTick <= 0) {
        this.leakTick = 0.16;
        if (this.leakTrail.length < 46) {
          const m = new THREE.Mesh(leakGeo(), leakMat());
          const px = this.group.position.x, pz = this.group.position.z;
          m.position.set(px + (Math.random() - 0.5) * 0.8,
            this.groundH(px, pz) + 0.045, pz + (Math.random() - 0.5) * 0.8);
          m.rotation.set(-Math.PI / 2, 0, Math.random() * Math.PI);
          m.scale.setScalar(0.7 + Math.random() * 0.9);
          m.renderOrder = 1;
          this.sceneRef.add(m);
          this.leakTrail.push({ m, life: 0 });
        }
      }
    }
    for (let i = this.leakTrail.length - 1; i >= 0; i--) {
      const l = this.leakTrail[i];
      l.life += dt;
      if (l.life > 26) { this.sceneRef.remove(l.m); this.leakTrail.splice(i, 1); }
    }
    // 起火：血量<28% 发动机舱/炮塔座圈火舌（3 股错位抖动）
    const burning = hpK < 0.28;
    if (burning && this.fireSprites.length === 0 && this.parts.enginePos) {
      for (let i = 0; i < 3; i++) {
        const mat = new THREE.SpriteMaterial({
          map: smokeTex(), transparent: true, depthWrite: false,
          color: i === 0 ? 0xffd27a : 0xff7a2a, opacity: 0.85,
          blending: THREE.AdditiveBlending,
        });
        const s = new THREE.Sprite(mat);
        s.position.copy(this.parts.enginePos).add(new THREE.Vector3((i - 1) * 0.5, 0.3, (i % 2) * 0.4 - 0.2));
        s.scale.set(0.9, 1.5, 1);
        this.group.add(s);
        this.fireSprites.push(s);
      }
    } else if (!burning && this.fireSprites.length) {
      for (const s of this.fireSprites) { this.group.remove(s); (s.material as THREE.SpriteMaterial).dispose(); }
      this.fireSprites = [];
    }
    this.fireSprites.forEach((s, i) => {
      const fl = 0.82 + Math.sin(this.t * 19 + i * 2.4 + this.id) * 0.28
        + Math.sin(this.t * 31 + i) * 0.12;
      s.scale.set(0.9 * fl, 1.55 * fl, 1);
      (s.material as THREE.SpriteMaterial).opacity = 0.62 + fl * 0.28;
    });
  }

  flashMuzzle() {
    // 炮口焰由 Effects 公告板+火光承担，旧球体闪光停用（去卡通）
    this.flashT = 0;
    this.muzzleFlash.visible = false;
    this.recoilT = 0.3;
    this.kickT = 0.3;
    this.shoulderT = 0.22;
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


// 每帧复用临时量（零分配）
const _tmpDir = new THREE.Vector3();
const _tmpQuat = new THREE.Quaternion();
const _fwdZ = new THREE.Vector3(0, 0, 1);

// 微动态共享资源：烟雾/火焰精灵纹理、漏油贴片
let _smokeTex: THREE.Texture | null = null;
function smokeTex(): THREE.Texture {
  if (_smokeTex) return _smokeTex;
  const c = document.createElement('canvas'); c.width = c.height = 96;
  const ctx = c.getContext('2d')!;
  for (let i = 0; i < 26; i++) {
    const x = 48 + (Math.random() - 0.5) * 44, y = 48 + (Math.random() - 0.5) * 44;
    const r = 10 + Math.random() * 22;
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, 'rgba(255,255,255,0.16)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
  }
  _smokeTex = new THREE.CanvasTexture(c);
  return _smokeTex;
}
let _leakGeo: THREE.BufferGeometry | null = null;
let _leakMat: THREE.Material | null = null;
function leakGeo(): THREE.BufferGeometry {
  if (!_leakGeo) _leakGeo = new THREE.CircleGeometry(0.85, 14);
  return _leakGeo;
}
function leakMat(): THREE.Material {
  if (!_leakMat) _leakMat = new THREE.MeshBasicMaterial({
    color: 0x141210, transparent: true, opacity: 0.62, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -3,
  });
  return _leakMat;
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

/** 各机型巡航高度（游戏尺度 m）：轰炸机/无人机高空、战斗机中空、直升机低空 */
export function cruiseAlt(id: string): number {
  return id === 'bomber' ? 42 : id === 'drone' ? 46 : id === 'fighter' ? 30
    : id === 'loitering' ? 34 : id === 'heli' ? 16 : 24;
}
