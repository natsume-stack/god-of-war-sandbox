// 游戏核心：场景装配、相机控制、部署交互、资源、模式、胜负、SDK 对接
import * as THREE from 'three';
import { createTerrain, createSky, FIELD_SIZE, TerrainData } from '../world/Terrain';
import { Unit } from '../units/Unit';
import { UnitDef, Team, DEF_BY_ID, DEPLOYABLES } from '../units/types';
import { Effects } from '../systems/Effects';
import { Combat } from '../systems/Combat';
import { AudioEngine } from './Audio';
import { TacticalSystem, PHASE_LABEL, CampaignPhase } from '../systems/Tactical';
import { AiCommander, Difficulty } from '../systems/AI';
import { CameraRig } from '../world/CameraRig';
import { PostFX } from '../world/PostFX';
import { GameUI } from '../ui/GameUI';
import { Platform, PlatformMode } from '../platform/Platform';
import { CommandSystem, Doctrine } from '../systems/Command';
import { CaptureZones, CaptureZone } from '../systems/CaptureZones';
import { SiegeSystem } from '../systems/Siege';
import { trenchCoverAt } from '../world/Trenches';
import { BREACH_RATIO } from '../systems/Siege';

export type GameMode = 'pve' | 'pvp' | 'sandbox';

export interface GameConfig {
  container: HTMLElement;
  mode: GameMode;
  difficulty: Difficulty;
  seed: number;
}

export class Game {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  rig: CameraRig;
  terrain: TerrainData;
  effects: Effects;
  postfx: PostFX;
  combat: Combat;
  audio = new AudioEngine();
  tactical: TacticalSystem;
  // 战役阶段变化回调（供 UI 展示阶段面板）
  onCampaignPhase?: (team: Team, phase: CampaignPhase) => void;
  command: CommandSystem;
  capture: CaptureZones;
  siege: SiegeSystem;
  ai: AiCommander | null = null;
  ui: GameUI;
  platform: Platform;

  units: Unit[] = [];
  mode: GameMode;
  difficulty: Difficulty;
  running = false;
  paused = false;
  gameOver: Team | null = null;
  elapsed = 0;
  private clock = new THREE.Clock();
  private raycaster = new THREE.Raycaster();
  private pointer = new THREE.Vector2();
  private selectedCard: UnitDef | null = null;
  private selectedUnit: Unit | null = null;
  private deployPreview: THREE.Group | null = null;
  private credit: Record<Team, number> = { blue: 600, red: 400 };
  private income: Record<Team, number> = { blue: 0, red: 0 };
  private lastTime = 0;
  private kills: Record<Team, number> = { blue: 0, red: 0 };
  private stats = { deployed: 0 };
  private hostIsBlue = true;
  private sandboxMode = false;
  private disposed = false;
  private camQuat = new THREE.Quaternion();
  private lastContestToast = 0;
  private strategicWarned = false;
  private isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
    (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches);
  private maxDpr: number;
  private perfAcc = 0;
  private perfFrames = 0;
  private pointerCount = 0;
  private tapStart: { id: number; x: number; y: number; t: number } | null = null;
  private pickCenter = new THREE.Vector3();
  private pickPoint = new THREE.Vector3();

  constructor(cfg: GameConfig) {
    this.mode = cfg.mode;
    this.difficulty = cfg.difficulty;
    const container = cfg.container;
    this.maxDpr = Math.min(window.devicePixelRatio || 1, this.isMobile ? 1 : 1.25);

    this.renderer = new THREE.WebGLRenderer({ antialias: !this.isMobile, powerPreference: 'high-performance', stencil: false });
    this.renderer.setPixelRatio(this.maxDpr);
    this.renderer.setSize(container.clientWidth, container.clientHeight);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = this.isMobile ? THREE.PCFShadowMap : THREE.PCFSoftShadowMap;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.1;
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(52, container.clientWidth / container.clientHeight, 0.5, 2000);
    this.terrain = createTerrain(this.scene, cfg.seed);
    const sky = createSky(this.scene, this.isMobile);
    this.rig = new CameraRig(this.camera, this.renderer.domElement, this.terrain.heightAt, FIELD_SIZE / 2);
    this.postfx = new PostFX(this.renderer, this.scene, this.camera, container.clientWidth, container.clientHeight);
    this.effects = new Effects(this.scene);

    this.tactical = new TacticalSystem();
    this.tactical.onPhase = (team, phase, prev) => {
      const who = team === 'blue' ? '蓝军' : '红军';
      const tone = team === 'blue' ? 'good' : 'warn';
      this.ui.toast(`${who}战役推进：${PHASE_LABEL[prev]} → ${PHASE_LABEL[phase]}`, tone);
      this.onCampaignPhase?.(team, phase);
    };
    this.command = new CommandSystem(this.scene, this.terrain.heightAt, FIELD_SIZE / 2);
    this.command.onOrder = (text) => this.ui.toast(text, 'good');

    this.capture = new CaptureZones(this.scene, this.terrain.heightAt);
    this.capture.onCapture = (z, team) => this.ui.toast(
      `${team === 'blue' ? '蓝军' : '红军'}控制了补给点 ${z.name}（${z.code}），收入提升`, team === 'blue' ? 'good' : 'warn');
    this.capture.onContested = (z) => {
      if (this.elapsed - (this.lastContestToast || 0) > 12) {
        this.lastContestToast = this.elapsed;
        this.ui.toast(`${z.name} 补给点争夺中！`, 'warn');
      }
    };

    // 司令部攻坚系统：先打崩敌方防线，再派部队占领敌方 HQ
    this.siege = new SiegeSystem(this.scene, this.terrain.heightAt, FIELD_SIZE / 2);
    this.siege.onBreach = (team) => this.ui.toast(
      `${team === 'blue' ? '蓝军' : '红军'}司令部防线被突破！进攻方立即进驻争夺圈占领`, team === 'blue' ? 'warn' : 'good');
    this.siege.onCapture = (team) => this.endGame(team);

    this.combat = new Combat({
      units: this.units,
      effects: this.effects,
      scene: this.scene,
      heightAt: this.terrain.heightAt,
      coverAt: trenchCoverAt,
      fieldHalf: FIELD_SIZE / 2,
      now: () => this.elapsed,
      damageMult: (team) => team === 'blue' ? this.command.damageMultiplier() : 1,
      armorBonus: (team) => team === 'blue' ? this.command.armorBonus() : 0,
      onUnitKilled: (u, by) => this.onUnitKilled(u, by),
      onHqBreached: (team) => {
        // 通知攻坚系统（其自身按 hp 判定，这里仅触发提示；钳制由 Unit.minHpRatio 完成）
        void team;
      },
      onAbility: (text, team) => this.ui.toast(`${team === 'blue' ? '蓝军' : '红军'}：${text}`, team === 'blue' ? 'good' : 'warn'),
      sound: (kind, pos, power) => {
        const dist = this.camera.position.distanceTo(pos);
        this.audio.play(kind, dist);
        // 近处重火器与爆炸触发镜头震动
        if (kind === 'explosion' || kind === 'artillery' || kind === 'cannon') {
          const att = Math.max(0, 1 - dist / 420);
          if (att > 0.05) this.rig.shake(att * power * (kind === 'explosion' ? 1.5 : 0.7));
        }
      },
    });

    this.platform = new Platform();
    this.ui = new GameUI(this);

    // HQ（设置结构完整度下限：攻坚阈值，不能一键摧毁）
    this.spawn(DEF_BY_ID['hq'], 'blue', 0, FIELD_SIZE / 2 - 26).minHpRatio = BREACH_RATIO;
    this.spawn(DEF_BY_ID['hq'], 'red', 0, -(FIELD_SIZE / 2 - 26)).minHpRatio = BREACH_RATIO;
    this.siege.bindHqs(this.units);
    this.spawnInitialForces();

    if (this.mode === 'pve') {
      this.ai = new AiCommander({
        team: 'red',
        spawn: (def, team, x, z, y) => this.spawn(def, team, x, z, y),
        heightAt: this.terrain.heightAt,
        fieldHalf: FIELD_SIZE / 2,
        now: () => this.elapsed,
        getCredit: (t) => this.credit[t],
        spendCredit: (t, a) => this.spend(t, a),
        addCreditRate: (t, a) => { this.income[t] += a; },
        getUnits: (t) => this.units.filter(u => u.team === t && u.alive()),
        onDeploy: (u, free) => this.onDeploy(u, free),
        getCaptureTargets: () => this.capture.zones
          .filter(z => z.owner !== 'red')
          .map(z => ({ x: z.x, z: z.z })),
        getOwnHq: () => {
          const hq = this.units.find(u => u.def.id === 'hq' && u.team === 'red');
          return hq && hq.alive() ? { x: hq.position.x, z: hq.position.z } : null;
        },
        getEnemyUnits: () => this.units
          .filter(u => u.team === 'blue' && u.alive() && u.def.id !== 'hq' && !u.def.air)
          .map(u => ({ x: u.position.x, z: u.position.z })),
        getEnemyHq: () => {
          const hq = this.units.find(u => u.def.id === 'hq' && u.team === 'blue');
          if (!hq || !hq.alive()) return null;
          const st = this.siege.states.find(s => s.team === 'blue');
          return { x: hq.position.x, z: hq.position.z, breached: !!st?.breached };
        },
      }, cfg.difficulty, cfg.seed + 7);
    }

    this.sandboxMode = this.mode === 'sandbox';
    this.bindEvents();
    // 浏览器要求用户手势后才能发声：首次点击/按键时解锁音频
    const unlock = () => { this.audio.init(); window.removeEventListener('pointerdown', unlock); window.removeEventListener('keydown', unlock); };
    window.addEventListener('pointerdown', unlock);
    window.addEventListener('keydown', unlock);
    this.onResize = this.onResize.bind(this);
    window.addEventListener('resize', this.onResize);
  }

  private bindEvents() {
    const el = this.renderer.domElement;
    // 禁用浏览器默认手势（下拉刷新/双指缩放/滚动），否则移动端 pointercancel 会导致相机与点击失灵
    el.style.touchAction = 'none';
    el.addEventListener('pointermove', (e) => this.onPointerMove(e));
    el.addEventListener('pointerdown', (e) => this.onPointerDown(e));
    window.addEventListener('pointerup', (e) => this.onPointerUp(e));
    window.addEventListener('pointercancel', (e) => this.onPointerUp(e));
    window.addEventListener('blur', () => { this.pointerCount = 0; this.tapStart = null; });
    el.addEventListener('contextmenu', (e) => { e.preventDefault(); this.clearSelection(); });
  }

  start() {
    this.running = true;
    this.clock.start();
    this.lastTime = performance.now();
    if (this.mode === 'pve') this.ai?.start();
    this.loop();
  }

  pause(v: boolean) { this.paused = v; }

  private loop = () => {
    if (this.disposed) return;
    requestAnimationFrame(this.loop);
    if (!this.running) return;
    const nowMs = performance.now();
    const frameMs = nowMs - this.lastTime;
    // 自适应分辨率：持续掉帧时降像素比保流畅，稳定后缓慢恢复
    if (frameMs > 0 && frameMs < 500) {
      this.perfAcc += frameMs;
      this.perfFrames++;
      if (this.perfAcc > 1500) {
        const avg = this.perfAcc / this.perfFrames;
        const cur = this.renderer.getPixelRatio();
        let next = cur;
        if (avg > 30 && cur > 0.7) next = Math.max(0.7, cur - 0.15);
        else if (avg < 16 && cur < this.maxDpr) next = Math.min(this.maxDpr, cur + 0.1);
        if (Math.abs(next - cur) > 0.01) {
          this.renderer.setPixelRatio(next);
          const el = this.renderer.domElement.parentElement!;
          this.renderer.setSize(el.clientWidth, el.clientHeight);
          this.postfx.setSize(el.clientWidth, el.clientHeight);
        }
        this.perfAcc = 0; this.perfFrames = 0;
      }
    }
    // 允许更大的单帧步长，避免低帧率设备上游戏时间严重滞后；上限 0.1 秒防止物理爆炸
    let dt = Math.min(frameMs / 1000, 0.1);
    this.lastTime = nowMs;
    if (this.paused || this.gameOver) dt = 0;

    if (dt > 0) {
      this.elapsed += dt;
      // 资源收入
      // 经济：工业调配 + 占领区加成
      // 动员补偿：兵力落后的一方获得额外收入（最多 +80%），避免滚雪球式崩盘
      const sb = this.tactical.strength.blue, sr = this.tactical.strength.red;
      const blueBoost = 1 + Math.min(0.8, Math.max(0, sr / Math.max(1, sb) - 1) * 0.45);
      const redBoost = 1 + Math.min(0.8, Math.max(0, sb / Math.max(1, sr) - 1) * 0.45);
      this.credit.blue += (12 * this.command.incomeMultiplier() + this.income.blue + this.capture.incomeBonus('blue')) * dt * blueBoost;
      // PVE：红方收入 = AI 指挥官基础拨款 + 补给点加成（income.red 由 AI 写入速率）
      this.credit.red += ((this.mode === 'pve' ? 0 : 10) + this.income.red + this.capture.incomeBonus('red')) * dt * redBoost;
      this.income.blue = 0; this.income.red = 0;
      this.credit.blue = Math.min(5000, this.credit.blue);
      this.credit.red = Math.min(5000, this.credit.red);

      this.ai?.update(dt, this.elapsed);
      // 战术阵型系统：按兵种角色把全军排布到真实战场站位（步兵据壕/装甲侧后/炮兵纵深）
      this.tactical.update(dt, this.units, {
        doctrine: this.command.doctrine,
        focus: this.command.focus,
        fieldHalf: FIELD_SIZE / 2,
        elapsed: this.elapsed,
        enemyHqFor: (team) => this.units.find(u => u.def.id === 'hq' && u.team !== team) || null,
        breachedFor: (team) => {
          const s = this.siege.states.find(st => st.team !== team); // 敌方 HQ = 我要攻的
          return !!s?.breached;
        },
        ownHqFor: (team) => this.units.find(u => u.def.id === 'hq' && u.team === team) || null,
        enemyPhaseFor: (team) => this.tactical.phase[team === 'blue' ? 'red' : 'blue'],
        threatFor: (team) => {
          const hq = this.units.find(u => u.def.id === 'hq' && u.team === team);
          if (!hq || !hq.alive()) return 0;
          let n = 0;
          for (const u of this.units) {
            if (u.team === team || !u.alive() || u.def.air || u.def.id === 'hq') continue;
            if (u.position.distanceTo(hq.position) < 150) n++;
          }
          return n;
        },
      });
      this.combat.update(dt, this.elapsed, this.camera.quaternion);
      this.capture.update(dt, this.elapsed, this.units);
      this.command.animateFocus(this.elapsed); // 仅保留进攻区域标记的动画

      // 司令部攻坚判定：防线突破后派兵进驻争夺圈，占满即胜
      const siegeWinner = this.siege.update(dt, this.elapsed, this.units);
      if (siegeWinner) this.endGame(siegeWinner);

      this.effects.update(dt);
      this.rig.update(dt);
      this.updateDeployPreview();
    }
    this.camera.getWorldQuaternion(this.camQuat);
    this.ui.update(dt);
    this.postfx.render(dt);
  };

  // ===== 部署交互 =====
  selectCard(def: UnitDef | null) {
    this.clearDeployPreview();
    this.selectedCard = def;
    if (def) this.clearSelection(true);
    this.ui.setActiveCard(def?.id || null);
  }

  getActiveCard(): UnitDef | null { return this.selectedCard; }

  // ===== 军事指挥 =====
  setDoctrine(d: Doctrine) {
    this.command.setDoctrine(d);
    this.ui.setActiveDoctrine(d);
  }

  beginFocusPlacement() {
    this.command.beginFocusPlacement();
    this.selectCard(null);
    this.clearSelection(true);
  }

  setAllocation(key: 'industry'|'finance'|'tech', value: number) {
    this.command.setAllocation(key, value);
  }

  getCaptureProgress() { return this.capture.strategicProgress; }

  isPlacingFocus() { return this.command.placingFocus; }

  private updatePointer(e: PointerEvent) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  }

  private onPointerMove(e: PointerEvent) {
    this.updatePointer(e);
    if (this.selectedCard) this.updateDeployPreview();
  }

  private onPointerDown(e: PointerEvent) {
    this.pointerCount++;
    // 触屏点按没有 hover 事件，必须在 down 时同步射线坐标，否则部署/移动会命中错误位置
    this.updatePointer(e);
    if (e.button !== 0 || this.gameOver || this.paused || !e.isPrimary || this.pointerCount > 1) {
      this.tapStart = null;
      return;
    }
    this.tapStart = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now() };
  }

  private onPointerUp(e: PointerEvent) {
    this.pointerCount = Math.max(0, this.pointerCount - 1);
    const tap = this.tapStart;
    this.tapStart = null;
    if (!tap || tap.id !== e.pointerId || this.gameOver || this.paused) return;
    // 拖动视角不触发点击/部署/移动指令，避免误操作与卡顿感
    if (Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > 8 || performance.now() - tap.t > 600) return;
    this.updatePointer(e);
    this.handleTap();
  }

  // 轻量单位拾取：射线到单位中心距离判定，O(n) 且无需遍历数百个子网格
  private pickUnit(): Unit | null {
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const ray = this.raycaster.ray;
    let best: Unit | null = null;
    let bestAlong = Infinity;
    for (const u of this.units) {
      if (!u.alive()) continue;
      this.pickCenter.set(u.position.x, u.position.y + u.modelHeight() * 0.5 * u.def.scale, u.position.z);
      const r = Math.max(2.8, ray.origin.distanceTo(this.pickCenter) * 0.012, u.def.scale * 2.4);
      if (ray.distanceSqToPoint(this.pickCenter) > r * r) continue;
      const along = ray.origin.distanceToSquared(this.pickCenter);
      if (along < bestAlong) { bestAlong = along; best = u; }
    }
    return best;
  }

  private handleTap() {
    this.raycaster.setFromCamera(this.pointer, this.camera);

    // 指定进攻区域
    if (this.command.placingFocus) {
      const hit = this.raycaster.intersectObject(this.terrain.mesh, false)[0];
      if (hit) {
        this.command.setFocus(hit.point.x, hit.point.z);
        this.effects.jamPulse(hit.point, 34, 0xff8a5a);
        this.ui.setActiveDoctrine('breakthrough');
      }
      return;
    }

    // 点选己方单位
    const picked = this.pickUnit();
    if (picked && picked.team === 'blue') {
      this.selectUnit(picked);
      if (this.selectedCard) this.selectCard(null);
      return;
    }

    // 部署
    if (this.selectedCard) {
      const hit = this.raycaster.intersectObject(this.terrain.mesh, false)[0];
      if (hit) this.deploy(this.selectedCard, hit.point.x, hit.point.z, 'blue');
      return;
    }

    // 移动指令
    if (this.selectedUnit) {
      const hit = this.raycaster.intersectObject(this.terrain.mesh, false)[0];
      if (hit) {
        this.pickPoint.copy(hit.point);
        this.selectedUnit.moveGoal = this.pickPoint.clone();
        this.selectedUnit.state = 'moving';
        this.selectedUnit.manualUntil = this.elapsed + 12; // 手动指挥保护 12 秒
        this.selectedUnit.assaultMode = false;
        this.effects.jamPulse(this.pickPoint, 4, 0x6fd0ff);
      }
    }
  }

  private selectUnit(u: Unit) {
    if (this.selectedUnit) this.selectedUnit.setSelected(false);
    this.selectedUnit = u;
    u.setSelected(true);
    this.ui.setSelectedUnit(u);
  }

  clearSelection(keepCard = false) {
    if (this.selectedUnit) this.selectedUnit.setSelected(false);
    this.selectedUnit = null;
    this.ui.setSelectedUnit(null);
    if (!keepCard) { this.selectedCard = null; this.ui.setActiveCard(null); this.clearDeployPreview(); }
  }

  private updateDeployPreview() {
    if (!this.selectedCard) return;
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hit = this.raycaster.intersectObject(this.terrain.mesh, false)[0];
    if (!hit) { if (this.deployPreview) this.deployPreview.visible = false; return; }
    const x = hit.point.x, z = hit.point.z;
    if (!this.deployPreview || (this.deployPreview as any).defId !== this.selectedCard.id) {
      this.clearDeployPreview();
      const g = new THREE.Group();
      const ring = new THREE.Mesh(new THREE.RingGeometry(2.2, 2.5, 32),
        new THREE.MeshBasicMaterial({ color: 0x6fd0ff, transparent: true, opacity: 0.8, side: THREE.DoubleSide, depthWrite: false }));
      ring.rotation.x = -Math.PI / 2; ring.position.y = 0.08; g.add(ring);
      const ghost = new THREE.Mesh(new THREE.CylinderGeometry(0.9, 0.9, 2.4, 8),
        new THREE.MeshBasicMaterial({ color: 0x6fd0ff, transparent: true, opacity: 0.22, depthWrite: false }));
      ghost.position.y = 1.2; g.add(ghost);
      (g as any).defId = this.selectedCard.id;
      this.deployPreview = g;
      this.scene.add(g);
    }
    this.deployPreview.visible = true;
    this.deployPreview.position.set(x, this.terrain.heightAt(x, z), z);
    const ok = this.credit.blue >= this.unitCost(this.selectedCard);
    const mat = (this.deployPreview.children[0] as THREE.Mesh).material as THREE.MeshBasicMaterial;
    mat.color.setHex(ok ? 0x6fd0ff : 0xff5a5a);
  }

  private clearDeployPreview() {
    if (this.deployPreview) {
      this.scene.remove(this.deployPreview);
      this.deployPreview.traverse(o => {
        const m = o as THREE.Mesh;
        if (m.geometry) m.geometry.dispose();
        if (m.material) (m.material as THREE.Material).dispose();
      });
      this.deployPreview = null;
    }
  }

  // ===== 部署/资源 =====
  // 部署成本（受军费调配影响）
  unitCost(def: UnitDef, team: Team = 'blue'): number {
    return Math.round(def.cost * (team === 'blue' ? this.command.costMultiplier() : 1));
  }

  // 每方人口上限（防止无限爆兵拖垮帧率）
  unitCap = 40;

  unitCount(team: Team): number {
    let n = 0;
    for (const u of this.units) if (u.team === team && u.alive() && u.def.id !== 'hq') n++;
    return n;
  }

  canDeploy(def: UnitDef, team: Team = 'blue'): boolean {
    if (this.gameOver) return false;
    if (this.credit[team] < this.unitCost(def, team)) return false;
    return this.unitCount(team) < this.unitCap;
  }

  // 部署区域限制：只能投放在己方半场，或己方已控制的补给点范围内
  canDeployAt(team: Team, x: number, z: number): boolean {
    const half = FIELD_SIZE / 2;
    if (Math.abs(x) > half - 8 || Math.abs(z) > half - 8) return false;
    const sign = team === 'blue' ? 1 : -1;
    if (z * sign >= 34) return true;                    // 己方半场
    for (const zone of this.capture.zones) {
      if (zone.owner !== team) continue;
      if (Math.hypot(zone.x - x, zone.z - z) <= zone.radius + 6) return true;
    }
    return false;
  }

  deploy(def: UnitDef, x: number, z: number, team: Team = 'blue', y?: number, remote = false): Unit | null {
    const cost = this.unitCost(def, team);
    if (!this.canDeploy(def, team)) {
      this.ui.toast(this.unitCount(team) >= this.unitCap
        ? `部队已达上限（${this.unitCap}）` : `指挥点不足（需要 ${cost}）`, 'warn');
      return null;
    }
    if (!remote && !this.canDeployAt(team, x, z)) {
      this.ui.toast('只能部署在己方半场或己方控制的补给点内', 'warn');
      return null;
    }
    this.spend(team, cost);
    const u = this.spawn(def, team, x, z, y);
    this.onDeploy(u);
    if (!remote && this.mode === 'pvp') this.platform.broadcastDeploy(def.id, x, z, y ?? 0);
    return u;
  }

  spawn(def: UnitDef, team: Team, x: number, z: number, y?: number): Unit {
    const u = new Unit({
      def, team, x, z, y,
      groundHeight: this.terrain.heightAt,
      scene: this.scene,
    });
    u.spawnX = x;
    (u.group as any).userData.unitId = u.id;
    this.units.push(u);
    return u;
  }

  // 开局双方各带一支初始特遣队：前沿壕步兵 + 反坦克 + 狙击 + 侦察装甲 + 步战车
  private spawnInitialForces() {
    const kit: [string, number, number][] = [
      ['rifle', -60, 106], ['rifle', 20, 106], ['at', 70, 104], ['sniper', -100, 100],
      ['tank_light', -30, 122], ['apc', 40, 120],
    ];
    for (const team of ['blue', 'red'] as Team[]) {
      const sign = team === 'blue' ? 1 : -1;
      for (const [id, x, z] of kit) {
        const def = DEF_BY_ID[id];
        if (def) this.spawn(def, team, x, sign * z);
      }
    }
  }

  private onDeploy(u: Unit, free = false) {
    if (u.team === 'blue' && !free) this.stats.deployed++;
    if (!free) this.effects.jamPulse(u.position, 6, u.team === 'blue' ? 0x6fd0ff : 0xff6f6f);
  }

  private spend(team: Team, amount: number): boolean {
    if (this.credit[team] < amount) return false;
    this.credit[team] -= amount;
    return true;
  }

  getCredit(team: Team = 'blue'): number { return Math.floor(this.credit[team]); }
  getKills(team: Team): number { return this.kills[team]; }
  getElapsed(): number { return this.elapsed; }
  getStats() { return { ...this.stats, killed: this.kills.blue, lost: this.kills.red }; }
  getUnitCount(team: Team): number { return this.units.filter(u => u.team === team && u.alive() && u.def.id !== 'hq').length; }

  private onUnitKilled(u: Unit, by: Unit | null = null) {
    if (u.team === 'red') this.kills.blue++; else this.kills.red++;
    this.ui.killFeed(by, u);
  }

  // ===== 模式 =====
  private myTeam: 'blue' | 'red' = 'blue';
  setupPvp(myTeam: 'blue' | 'red' = 'blue') {
    this.myTeam = myTeam;
    this.hostIsBlue = myTeam === 'blue';
    this.platform.onPvpEvent = (ev) => {
      // 自己发出的事件不回放（本地已经执行）
      if ((ev as any)._session && (ev as any)._session === this.platform.session) return;
      // 以事件来源队伍为准：对手部署的单位归到敌方
      const team: Team = ev._team ? ev._team : (myTeam === 'blue' ? 'red' : 'blue');
      if (ev.type === 'deploy') {
        const def = DEF_BY_ID[ev.defId];
        if (def) this.spawn(def, team, ev.x, ev.z, ev.y);
      } else if (ev.type === 'command') {
        const uid = ev.uid;
        const target = this.units.find(u => u.id === uid && u.team === team);
        if (target && typeof ev.x === 'number') {
          target.moveGoal = target.position.clone().set(ev.x, 0, ev.z);
          target.manualUntil = this.elapsed + 12;
          target.assaultMode = false;
        }
      } else if (ev.type === 'ability') {
        this.ui.toast(`${team === 'blue' ? '蓝军' : '红军'}：${ev.text || '战术行动'}`, team === 'blue' ? 'good' : 'warn');
      }
    };
  }

  // ===== 胜负 =====
  endGame(winner: Team) {
    if (this.gameOver) return;
    this.gameOver = winner;
    const win = winner === 'blue';
    this.ui.showResult(win, {
      time: this.elapsed,
      killed: this.kills.blue,
      lost: this.kills.red,
      deployed: this.stats.deployed,
    });
    // 提交战绩到在线排行榜（PVE 胜利 / PVP 结束均提交）
    if (this.platform.isOnline()) {
      const score = Math.max(0, Math.round(this.kills.blue * 120 + this.capture.ownedCount('blue') * 800 + (win ? 3000 : 0) - this.elapsed * 0.5));
      this.platform.submitScore(score, {
        result: win ? 'win' : 'lose',
        mode: this.mode,
        difficulty: this.mode === 'pve' ? undefined : 'pvp',
        kills: this.kills.blue,
        lost: this.kills.red,
        deployed: this.stats.deployed,
        duration: Math.round(this.elapsed),
        captured: this.capture.ownedCount('blue'),
      }).catch(() => {});
    }
  }

  reset() {
    for (const u of this.units) u.dispose(this.scene);
    this.units.length = 0;
    this.effects.clear();
    this.command.reset();
    this.tactical.reset();
    this.capture.reset();
    this.siege.reset();
    this.strategicWarned = false;
    this.lastContestToast = 0;
    this.clearDeployPreview();
    this.elapsed = 0;
    this.gameOver = null;
    this.credit = { blue: 700, red: 500 };
    this.kills = { blue: 0, red: 0 };
    this.stats = { deployed: 0 };
    this.clearSelection();
    this.spawn(DEF_BY_ID['hq'], 'blue', 0, FIELD_SIZE / 2 - 26).minHpRatio = BREACH_RATIO;
    this.spawn(DEF_BY_ID['hq'], 'red', 0, -(FIELD_SIZE / 2 - 26)).minHpRatio = BREACH_RATIO;
    this.siege.bindHqs(this.units);
    this.spawnInitialForces();
    if (this.mode === 'pve') this.ai?.start();
  }

  private onResize() {
    const el = this.renderer.domElement.parentElement!;
    this.camera.aspect = el.clientWidth / el.clientHeight;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(el.clientWidth, el.clientHeight);
    this.postfx.setSize(el.clientWidth, el.clientHeight);
  }

  dispose() {
    this.disposed = true;
    this.running = false;
    window.removeEventListener('resize', this.onResize);
    this.capture.dispose();
    this.platform.dispose();
    this.ui.dispose();
    this.postfx.dispose();
  }
}

export { DEPLOYABLES };
