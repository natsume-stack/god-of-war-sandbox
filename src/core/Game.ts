// 游戏核心：场景装配、相机控制、部署交互、资源、模式、胜负、SDK 对接
import * as THREE from 'three';
import { createTerrain, createSky, FIELD_SIZE, TerrainData } from '../world/Terrain';
import { Unit, OrderKind } from '../units/Unit';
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

export type SkillId = 'artillery' | 'smoke' | 'airstrike';

export interface SkillDef {
  id: SkillId; name: string; code: string; cost: number; cooldown: number;
  radius: number; delay: number; desc: string;
}

export const SKILL_DEFS: Record<SkillId, SkillDef> = {
  artillery: { id: 'artillery', name: '炮火支援', code: 'ARTY', cost: 120, cooldown: 45, radius: 34, delay: 1.6,
    desc: '指定区域 8 发炮弹覆盖，有预警圈与落弹延迟，注意友军伤害' },
  smoke: { id: 'smoke', name: '烟幕弹', code: 'SMK', cost: 60, cooldown: 30, radius: 38, delay: 0.8,
    desc: '区域烟雾遮蔽 14 秒，范围内敌军命中与射速大幅下降' },
  airstrike: { id: 'airstrike', name: '近距空袭', code: 'CAS', cost: 180, cooldown: 60, radius: 28, delay: 2.2,
    desc: '沿进攻方向 6 枚航弹线性覆盖，威力大，注意友军伤害' },
};

interface PendingStrike {
  kind: SkillId; team: Team; x: number; z: number;
  nextAt: number; shotsLeft: number; interval: number; marker: THREE.Group;
}
interface SmokeZone {
  team: Team; x: number; z: number; radius: number; until: number;
  group: THREE.Group; puffT: number;
}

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
  private selectedUnits: Unit[] = [];
  private deployPreview: THREE.Group | null = null;
  private deployZoneGroup: THREE.Group | null = null;
  private deployZoneT = 0;
  /** 游戏速度倍率 1 / 2 */
  speedMult: 1 | 2 = 1;
  /** 移动端框选模式（单指拖动拉框而非平移地图） */
  boxSelectMode = false;
  /** 连续部署开关（或部署时按住 Shift） */
  continuousDeploy = false;
  private aimingSkill: SkillId | null = null;
  private skillCdUntil: Record<SkillId, number> = { artillery: 0, smoke: 0, airstrike: 0 };
  private pendingStrikes: PendingStrike[] = [];
  private smokeZones: SmokeZone[] = [];
  private skillPreview: THREE.Group | null = null;
  private boxEl: HTMLDivElement | null = null;
  private boxState: { id: number; x0: number; y0: number; x1: number; y1: number; additive: boolean; active: boolean } | null = null;
  private rightDown: { x: number; y: number; t: number } | null = null;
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
  private tapStart: { id: number; x: number; y: number; t: number; type: string } | null = null;
  /** 触屏落点确认：先点/拖出落点，点确认条才部署/释放，防误触 */
  private pendingAim: { kind: 'deploy' | 'skill' | 'focus'; x: number; z: number } | null = null;
  private pickCenter = new THREE.Vector3();
  private pickPoint = new THREE.Vector3();

  constructor(cfg: GameConfig) {
    this.mode = cfg.mode;
    this.difficulty = cfg.difficulty;
    const container = cfg.container;
    this.maxDpr = Math.min(window.devicePixelRatio || 1, this.isMobile ? 1.5 : 1.25);

    this.renderer = new THREE.WebGLRenderer({ antialias: !this.isMobile, powerPreference: 'high-performance', stencil: false });
    this.renderer.setPixelRatio(this.isMobile ? Math.min(1.25, this.maxDpr) : this.maxDpr);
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
    if (this.isMobile) this.postfx.setQuality('low'); // 粗指针设备（含桌面 UA 的 iPad）一律直渲保帧率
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
      tactical: this.tactical,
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
        getEnemyComposition: () => this.units
          .filter(u => u.team === 'blue' && u.alive() && u.def.id !== 'hq')
          .map(u => ({ id: u.def.id, category: u.def.category, air: u.def.air })),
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
    this.boxEl = document.createElement('div');
    this.boxEl.className = 'box-select';
    this.boxEl.style.display = 'none';
    container.appendChild(this.boxEl);
    this.bindEvents();
    // 浏览器要求用户手势后才能发声：首次点击/按键时解锁音频
    const unlock = () => { this.audio.init(); window.removeEventListener('pointerdown', unlock); window.removeEventListener('keydown', unlock); };
    window.addEventListener('pointerdown', unlock);
    window.addEventListener('keydown', unlock);
    this.onResize = this.onResize.bind(this);
    window.addEventListener('resize', this.onResize);
    window.addEventListener('orientationchange', this.onResize);
    window.visualViewport?.addEventListener('resize', this.onResize);
  }

  private bindEvents() {
    const el = this.renderer.domElement;
    // 禁用浏览器默认手势（下拉刷新/双指缩放/滚动），否则移动端 pointercancel 会导致相机与点击失灵
    el.style.touchAction = 'none';
    el.addEventListener('pointermove', (e) => this.onPointerMove(e));
    el.addEventListener('pointerdown', (e) => this.onPointerDown(e));
    window.addEventListener('pointerup', (e) => this.onPointerUp(e));
    window.addEventListener('pointercancel', (e) => this.onPointerCancel(e));
    window.addEventListener('blur', () => { this.pointerCount = 0; this.tapStart = null; this.boxState = null; this.rightDown = null; if (this.boxEl) this.boxEl.style.display = 'none'; });
    el.addEventListener('contextmenu', (e) => { e.preventDefault(); });
  }

  start() {
    this.running = true;
    this.clock.start();
    this.lastTime = performance.now();
    if (this.mode === 'pve') this.ai?.start();
    this.loop();
  }

  pause(v: boolean) { this.paused = v; this.ui?.syncTransport(); }
  togglePause() { this.pause(!this.paused); }
  setSpeed(v: 1 | 2) { this.speedMult = v; this.ui?.syncTransport(); }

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
    const realDt = Math.min(frameMs / 1000, 0.1);
    let dt = realDt * this.speedMult;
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
      // 学说常驻令：全线进攻/重点突破/固守真正驱动部队推进（内部节流刷新，
      // 不覆盖玩家手动令与当前选中编队）
      const enemyHq = this.units.find(u => u.def.id === 'hq' && u.team === 'red' && u.alive()) || null;
      this.command.issueOrders(dt, this.elapsed, this.units.filter(u => u.team === 'blue'), enemyHq, 1);
      this.combat.update(dt, this.elapsed, this.camera.quaternion);
      this.capture.update(dt, this.elapsed, this.units);
      this.command.animateFocus(this.elapsed);
      this.updateSkills(dt);
      // 清理已阵亡的选中单位
      if (this.selectedUnits.some(u => !u.alive())) {
        this.selectedUnits = this.selectedUnits.filter(u => u.alive());
        this.ui.setSelectedUnits(this.selectedUnits);
      }
      // 部署合法区随补给点归属变化刷新
      if (this.selectedCard) {
        this.deployZoneT -= dt;
        if (this.deployZoneT <= 0) { this.deployZoneT = 1; this.refreshDeployZones(); }
      }

      // 司令部攻坚判定：防线突破后派兵进驻争夺圈，占满即胜
      const siegeWinner = this.siege.update(dt, this.elapsed, this.units);
      if (siegeWinner) this.endGame(siegeWinner);

      this.effects.update(dt);
    }
    // 相机与 UI 用真实时间：暂停/2 倍速时视角与冷却显示都正常
    this.rig.update(realDt);
    this.updateDeployPreview();
    this.updateSkillPreview();
    this.camera.getWorldQuaternion(this.camQuat);
    this.ui.update(realDt);
    this.postfx.render(dt);
  };

  // ===== 部署交互 =====
  selectCard(def: UnitDef | null) {
    this.clearDeployPreview();
    this.selectedCard = def;
    this.clearPendingAim();
    if (def) { this.cancelSkill(); this.clearSelection(true); }
    this.ui.setActiveCard(def?.id || null);
    this.refreshDeployZones();
    this.refreshTouchPan();
  }

  /** 瞄准/部署/框选时单指拖动用于瞄准或拉框，不平移地图（双指仍可平移缩放） */
  private refreshTouchPan() {
    this.rig.setTouchPanEnabled(!this.boxSelectMode && !this.selectedCard && !this.aimingSkill && !this.command.placingFocus);
  }
  private clearPendingAim() {
    this.pendingAim = null;
    this.ui?.hideAimConfirm();
  }
  cancelAimPoint() { this.clearPendingAim(); }
  confirmAim() {
    const p = this.pendingAim;
    if (!p) return;
    if (p.kind === 'deploy' && this.selectedCard) {
      const u = this.deploy(this.selectedCard, p.x, p.z, 'blue');
      if (u) {
        this.clearPendingAim();
        if (!this.continuousDeploy) this.selectCard(null);
      }
      return; // 部署失败（非法区/点数不足）保留落点，可改点位置
    }
    this.clearPendingAim();
    if (p.kind === 'skill' && this.aimingSkill) this.fireSkill(this.aimingSkill, p.x, p.z);
    else if (p.kind === 'focus') this.applyFocusPoint(p.x, p.z);
  }
  private applyFocusPoint(x: number, z: number) {
    this.command.setFocus(x, z);
    const hit = new THREE.Vector3(x, this.terrain.heightAt(x, z), z);
    this.effects.jamPulse(hit, 34, 0xff8a5a);
    this.ui.setActiveDoctrine('breakthrough');
    const enemyHq = this.units.find(u => u.def.id === 'hq' && u.team === 'red' && u.alive()) || null;
    this.command.issueOrders(0, this.elapsed, this.units.filter(u => u.team === 'blue'), enemyHq, 1, true);
    this.refreshTouchPan();
  }

  getActiveCard(): UnitDef | null { return this.selectedCard; }

  // ===== 军事指挥 =====
  setDoctrine(d: Doctrine) {
    this.command.setDoctrine(d);
    this.ui.setActiveDoctrine(d);
    // 切换学说立即全军执行（包括当前选中编队），不等周期刷新
    const enemyHq = this.units.find(u => u.def.id === 'hq' && u.team === 'red' && u.alive()) || null;
    this.command.issueOrders(0, this.elapsed, this.units.filter(u => u.team === 'blue'), enemyHq, 1, true);
  }

  beginFocusPlacement() {
    this.cancelSkill();
    this.command.beginFocusPlacement();
    this.selectCard(null);
    this.clearSelection(true);
    this.refreshTouchPan();
  }

  setAllocation(key: 'industry'|'finance'|'tech', value: number) {
    this.command.setAllocation(key, value);
  }

  getCaptureProgress() { return this.capture.strategicProgress; }

  isPlacingFocus() { return this.command.placingFocus; }

  get fieldHalf() { return FIELD_SIZE / 2; }
  getSelectedUnits(): Unit[] { return this.selectedUnits; }
  getSmokeZones() { return this.smokeZones; }
  getPendingStrikes() { return this.pendingStrikes; }

  setBoxSelectMode(v: boolean) {
    this.boxSelectMode = v;
    this.refreshTouchPan();
    this.ui.syncTransport();
  }
  setContinuousDeploy(v: boolean) {
    this.continuousDeploy = v;
    this.ui.syncTransport();
  }

  /** Esc 逐级取消：技能瞄准 → 进攻区域标定 → 部署卡 → 选中编队 */
  cancelCurrent(): boolean {
    if (this.pendingAim) { this.clearPendingAim(); return true; }
    if (this.aimingSkill) { this.cancelSkill(); return true; }
    if (this.command.placingFocus) { this.command.clearFocus(); this.ui.setActiveDoctrine(this.command.doctrine); this.refreshTouchPan(); return true; }
    if (this.selectedCard) { this.selectCard(null); return true; }
    if (this.boxSelectMode) { this.setBoxSelectMode(false); return true; }
    if (this.selectedUnits.length) { this.clearSelection(); return true; }
    return false;
  }

  // ===== 编队选择与指令 =====
  private orderTargets(): Unit[] {
    const sel = this.selectedUnits.filter(u => u.alive() && u.def.speed > 0);
    if (sel.length) return sel;
    // 未选中时指令作用于全军机动单位（进攻推进按钮随时可用）
    return this.units.filter(u => u.team === 'blue' && u.alive() && u.def.speed > 0 && u.def.id !== 'hq');
  }

  selectAllArmy() {
    this.selectUnits(this.units.filter(u => u.team === 'blue' && u.alive() && u.def.speed > 0));
    this.ui.toast(`已选中全军 ${this.selectedUnits.length} 个机动单位`, 'good');
  }

  selectUnits(list: Unit[], additive = false) {
    const next = additive ? [...this.selectedUnits] : [];
    for (const u of list) {
      if (u.team !== 'blue' || !u.alive() || u.def.id === 'hq') continue;
      if (!next.includes(u)) next.push(u);
    }
    for (const u of this.selectedUnits) if (!next.includes(u)) u.setSelected(false);
    this.selectedUnits = next;
    for (const u of next) u.setSelected(true);
    this.ui.setSelectedUnits(next);
  }

  clearSelection(keepCard = false) {
    for (const u of this.selectedUnits) u.setSelected(false);
    this.selectedUnits = [];
    this.ui.setSelectedUnits([]);
    if (!keepCard) { this.selectedCard = null; this.ui.setActiveCard(null); this.clearDeployPreview(); }
  }

  private applyOrder(u: Unit, goal: THREE.Vector3 | null, kind: OrderKind, protectSec: number,
                     opts: { assault?: boolean; siege?: Unit | null; target?: Unit | null } = {}) {
    u.moveGoal = goal;
    u.orderKind = kind;
    u.manualUntil = this.elapsed + protectSec;
    u.assaultMode = !!opts.assault;
    u.siegeTarget = opts.siege ?? null;
    if (opts.target !== undefined) u.target = opts.target;
    if (goal && u.state !== 'attacking') u.state = 'moving';
    if (!goal && u.state === 'moving') u.state = 'idle';
    if (this.mode === 'pvp' && goal) {
      this.platform.broadcastCommand({ uid: u.id, x: goal.x, z: goal.z });
    }
  }

  /** 编队移动：保持相对阵型偏移（过散时收拢），点地面下达 */
  orderFormationMove(x: number, z: number) {
    const list = this.selectedUnits.filter(u => u.alive() && u.def.speed > 0);
    if (!list.length) return;
    const cx = list.reduce((s, u) => s + u.position.x, 0) / list.length;
    const cz = list.reduce((s, u) => s + u.position.z, 0) / list.length;
    const half = FIELD_SIZE / 2 - 10;
    for (const u of list) {
      let ox = (u.position.x - cx) * 0.85;
      let oz = (u.position.z - cz) * 0.85;
      const m = Math.hypot(ox, oz);
      if (m > 64) { ox *= 64 / m; oz *= 64 / m; }
      const goal = new THREE.Vector3(
        THREE.MathUtils.clamp(x + ox, -half, half), 0,
        THREE.MathUtils.clamp(z + oz, -half, half));
      this.applyOrder(u, goal, 'move', 30);
    }
    const p = new THREE.Vector3(x, this.terrain.heightAt(x, z), z);
    this.effects.jamPulse(p, 5, 0x6fd0ff);
  }

  /** 进攻推进：攻击移动向敌 HQ，梯次停位开火，防线破后突入占领圈 */
  orderAdvance() {
    if (this.gameOver) return;
    const enemyHq = this.units.find(u => u.def.id === 'hq' && u.team === 'red' && u.alive());
    if (!enemyHq) return;
    const list = this.orderTargets();
    if (!list.length) { this.ui.toast('没有可推进的机动单位', 'warn'); return; }
    const breached = enemyHq.hp / enemyHq.maxHp <= 0.46;
    const half = FIELD_SIZE / 2 - 10;
    list.forEach((u, i) => {
      const standoff = breached && !u.def.air && u.def.range < 130
        ? 13 + (i % 5) * 3
        : Math.max(26, Math.min(150, u.def.range * 0.72)) + (i % 3) * 6;
      const goal = new THREE.Vector3(
        THREE.MathUtils.clamp(u.position.x * 0.55 + ((i % 9) - 4) * 17, -half, half), 0,
        THREE.MathUtils.clamp(enemyHq.position.z + standoff, -half, half));
      this.applyOrder(u, goal, 'attackMove', 45, { assault: true, siege: enemyHq });
    });
    this.ui.toast(`进攻推进：${list.length} 个单位向敌司令部攻击移动`, 'good');
  }

  orderHold() {
    const list = this.orderTargets();
    for (const u of list) this.applyOrder(u, null, 'hold', 60);
    if (list.length) this.ui.toast(`固守：${list.length} 个单位原地驻防`, 'good');
  }

  orderRetreat() {
    const ownHq = this.units.find(u => u.def.id === 'hq' && u.team === 'blue');
    const list = this.orderTargets();
    const half = FIELD_SIZE / 2 - 10;
    list.forEach((u, i) => {
      const a = (i * 2.399) % (Math.PI * 2);
      const r = 34 + (i % 4) * 12;
      const goal = new THREE.Vector3(
        THREE.MathUtils.clamp((ownHq?.position.x ?? 0) + Math.cos(a) * r, -half, half), 0,
        THREE.MathUtils.clamp((ownHq?.position.z ?? half) - Math.abs(Math.sin(a)) * r, -half, half));
      this.applyOrder(u, goal, 'retreat', 35);
    });
    if (list.length) this.ui.toast(`撤退回防：${list.length} 个单位回援司令部`, 'warn');
  }

  /** 集火：全编队锁定距编队中心最近的敌军并推进到射程内 */
  orderFocusFire(specific?: Unit) {
    const list = this.orderTargets();
    if (!list.length) return;
    let target = specific && specific.alive() ? specific : null;
    if (!target) {
      const cx = list.reduce((s, u) => s + u.position.x, 0) / list.length;
      const cz = list.reduce((s, u) => s + u.position.z, 0) / list.length;
      let bd = Infinity;
      for (const e of this.units) {
        if (e.team !== 'red' || !e.alive()) continue;
        const d = Math.hypot(e.position.x - cx, e.position.z - cz);
        if (d < bd) { bd = d; target = e; }
      }
    }
    if (!target) { this.ui.toast('视野内没有敌军可集火', 'warn'); return; }
    const half = FIELD_SIZE / 2 - 10;
    for (const u of list) {
      const reach = Math.max(18, u.def.range * 0.8);
      const dx = u.position.x - target.position.x;
      const dz = u.position.z - target.position.z;
      const d = Math.hypot(dx, dz) || 1;
      const goal = d <= reach ? null : new THREE.Vector3(
        THREE.MathUtils.clamp(target.position.x + dx / d * reach, -half, half), 0,
        THREE.MathUtils.clamp(target.position.z + dz / d * reach, -half, half));
      this.applyOrder(u, goal, 'focus', 30, { assault: true, siege: target, target });
    }
    this.effects.jamPulse(target.position, 7, 0xff6a4a);
    this.ui.toast(`集火：锁定红军${target.def.name}`, 'good');
  }

  // ===== 战术技能 =====
  skillState(id: SkillId) {
    const def = SKILL_DEFS[id];
    return {
      def,
      cdLeft: Math.max(0, this.skillCdUntil[id] - this.elapsed),
      affordable: this.credit.blue >= def.cost,
      aiming: this.aimingSkill === id,
    };
  }

  beginSkill(id: SkillId) {
    if (this.gameOver || this.paused) return;
    if (this.aimingSkill === id) { this.cancelSkill(); return; }
    const st = this.skillState(id);
    if (st.cdLeft > 0) { this.ui.toast(`${st.def.name}冷却中（${Math.ceil(st.cdLeft)} 秒）`, 'warn'); return; }
    if (!st.affordable) { this.ui.toast(`指挥点不足（${st.def.name}需要 ${st.def.cost}）`, 'warn'); return; }
    this.selectCard(null);
    this.command.clearFocus();
    this.aimingSkill = id;
    this.clearPendingAim();
    this.refreshTouchPan();
    this.ui.toast(`${st.def.name}：点地图选落点，再点确认释放`, 'good');
    this.ui.syncTransport();
  }

  cancelSkill() {
    this.aimingSkill = null;
    this.clearPendingAim();
    this.refreshTouchPan();
    if (this.skillPreview) {
      this.scene.remove(this.skillPreview);
      disposeGroup(this.skillPreview);
      this.skillPreview = null;
    }
    this.ui?.syncTransport();
  }

  private fireSkill(id: SkillId, x: number, z: number) {
    const def = SKILL_DEFS[id];
    if (!this.spend('blue', def.cost)) { this.ui.toast(`指挥点不足（需要 ${def.cost}）`, 'warn'); return; }
    this.skillCdUntil[id] = this.elapsed + def.cooldown;
    this.aimingSkill = null;
    this.cancelSkill();
    this.executeSkill(id, x, z, 'blue');
    if (this.mode === 'pvp') {
      this.platform.sendEvent('ability', { text: def.name, kind: id, x, z });
    }
    this.ui.syncTransport();
  }

  /** 执行技能（本地玩家或 PVP 对手广播）；伤害在落点结算，含友军伤害 */
  private executeSkill(id: SkillId, x: number, z: number, team: Team) {
    const def = SKILL_DEFS[id];
    const marker = makeTargetMarker(def.radius, id === 'smoke' ? 0xb8c4c8 : 0xff6a4a);
    marker.position.set(x, this.terrain.heightAt(x, z) + 0.3, z);
    this.scene.add(marker);
    const shots = id === 'artillery' ? 8 : id === 'airstrike' ? 6 : 1;
    this.pendingStrikes.push({
      kind: id, team, x, z,
      nextAt: this.elapsed + def.delay, shotsLeft: shots,
      interval: id === 'artillery' ? 0.32 : 0.22, marker,
    });
    const who = team === 'blue' ? '蓝军' : '红军';
    this.ui.toast(`${who}${def.name}已呼叫，${def.delay.toFixed(1)} 秒后到达`, team === 'blue' ? 'good' : 'warn');
  }

  private updateSkills(dt: number) {
    // 待落打击：预警圈脉冲 + 逐发落弹
    for (let i = this.pendingStrikes.length - 1; i >= 0; i--) {
      const s = this.pendingStrikes[i];
      const pulse = 1 + Math.sin(this.elapsed * 9) * 0.04;
      s.marker.scale.set(pulse, 1, pulse);
      if (this.elapsed < s.nextAt) continue;
      this.strikeShot(s);
      s.shotsLeft--;
      s.nextAt = this.elapsed + s.interval;
      if (s.shotsLeft <= 0) {
        this.scene.remove(s.marker);
        disposeGroup(s.marker);
        this.pendingStrikes.splice(i, 1);
      }
    }
    // 烟幕：持续遮蔽，范围内敌军命中/射速被压制（借 jammedUntil 现有逻辑）
    for (let i = this.smokeZones.length - 1; i >= 0; i--) {
      const z = this.smokeZones[i];
      if (this.elapsed >= z.until) {
        this.scene.remove(z.group);
        disposeGroup(z.group);
        this.smokeZones.splice(i, 1);
        continue;
      }
      const fade = Math.min(1, (z.until - this.elapsed) / 2.5);
      z.group.traverse(o => {
        const m = (o as THREE.Mesh).material as THREE.MeshBasicMaterial | undefined;
        if (m && 'opacity' in m) m.opacity = 0.16 * fade;
      });
      z.group.rotation.y += dt * 0.05;
      z.puffT -= dt;
      if (z.puffT <= 0) {
        z.puffT = 1.6;
        const p = new THREE.Vector3(z.x, this.terrain.heightAt(z.x, z.z) + 1, z.z);
        this.effects.jamPulse(p, z.radius, 0xaebbb8);
      }
      for (const u of this.units) {
        if (!u.alive() || u.team === z.team || u.def.air) continue;
        if (Math.hypot(u.position.x - z.x, u.position.z - z.z) <= z.radius) {
          u.smokeUntil = Math.max(u.smokeUntil, this.elapsed + 0.6);
          u.jammedUntil = Math.max(u.jammedUntil, this.elapsed + 0.6);
          u.slowUntil = Math.max(u.slowUntil, this.elapsed + 0.6);
        }
      }
    }
  }

  private strikeShot(s: PendingStrike) {
    const def = SKILL_DEFS[s.kind];
    if (s.kind === 'smoke') {
      const group = new THREE.Group();
      const mat = new THREE.MeshBasicMaterial({ color: 0xb4beb8, transparent: true, opacity: 0.16, depthWrite: false });
      for (let i = 0; i < 11; i++) {
        const r = def.radius * (0.34 + Math.random() * 0.3);
        const puff = new THREE.Mesh(new THREE.SphereGeometry(r, 10, 8), mat.clone());
        const a = Math.random() * Math.PI * 2;
        const d = Math.random() * def.radius * 0.62;
        puff.position.set(Math.cos(a) * d, 2.5 + Math.random() * 4, Math.sin(a) * d);
        puff.scale.y = 0.45;
        group.add(puff);
      }
      group.position.set(s.x, this.terrain.heightAt(s.x, s.z), s.z);
      this.scene.add(group);
      this.smokeZones.push({ team: s.team, x: s.x, z: s.z, radius: def.radius, until: this.elapsed + 14, group, puffT: 0 });
      const p = new THREE.Vector3(s.x, this.terrain.heightAt(s.x, s.z) + 1, s.z);
      this.effects.jamPulse(p, def.radius, 0xaebbb8);
      this.audio.play('explosion', this.camera.position.distanceTo(p));
      return;
    }
    // 炮火/空袭落点：炮火区域随机散布，空袭沿进攻方向线性排布
    const idx = (s.kind === 'artillery' ? 8 : 6) - s.shotsLeft;
    let tx = s.x, tz = s.z;
    if (s.kind === 'artillery') {
      const a = Math.random() * Math.PI * 2;
      const d = Math.sqrt(Math.random()) * def.radius * 0.85;
      tx += Math.cos(a) * d; tz += Math.sin(a) * d;
    } else {
      const dir = s.team === 'blue' ? -1 : 1;
      tz += dir * (idx - 2.5) * 11;
      tx += (Math.random() - 0.5) * 7;
    }
    const to = new THREE.Vector3(tx, this.terrain.heightAt(tx, tz) + 0.5, tz);
    const from = s.kind === 'artillery'
      ? new THREE.Vector3(s.x + (s.team === 'blue' ? -70 : 70), 90, s.z + (s.team === 'blue' ? 190 : -190))
      : new THREE.Vector3(tx, 85, tz + (s.team === 'blue' ? 120 : -120));
    const dmg = s.kind === 'artillery' ? 150 : 210;
    const splash = s.kind === 'artillery' ? 14 : 16;
    this.effects.shell(from, to, () => {
      this.effects.explosion(to, s.kind === 'artillery' ? 1.7 : 2.1);
      this.audio.play('explosion', this.camera.position.distanceTo(to));
      const att = Math.max(0, 1 - this.camera.position.distanceTo(to) / 420);
      if (att > 0.05) this.rig.shake(att * 1.2);
      this.areaDamage(to, dmg, splash, s.team);
    });
  }

  private areaDamage(pos: THREE.Vector3, dmg: number, splash: number, team: Team) {
    for (const u of [...this.units]) {
      if (!u.alive()) continue;
      const d = Math.hypot(u.position.x - pos.x, u.position.z - pos.z);
      if (d > splash) continue;
      const falloff = 1 - (d / splash) * 0.55;
      const cover = u.def.air ? 0 : trenchCoverAt(u.position.x, u.position.z);
      const friendly = u.team === team;
      const final = dmg * falloff * (1 - u.def.armor) * (1 - cover * 0.6) * (friendly ? 0.35 : 1);
      if (u.applyDamage(final, this.elapsed)) {
        this.effects.explosion(u.position, u.def.category === 'structure' ? 2.4 : 1.4);
        this.effects.wreck(u.position, 1);
        this.onUnitKilled(u, null);
      }
    }
  }

  private updateSkillPreview() {
    if (!this.aimingSkill) return;
    const def = SKILL_DEFS[this.aimingSkill];
    const hit = this.pendingAim?.kind === 'skill'
      ? { point: new THREE.Vector3(this.pendingAim.x, 0, this.pendingAim.z) }
      : (() => { this.raycaster.setFromCamera(this.pointer, this.camera);
          return this.raycaster.intersectObject(this.terrain.mesh, false)[0]; })();
    if (!hit) { if (this.skillPreview) this.skillPreview.visible = false; return; }
    if (!this.skillPreview || (this.skillPreview as any).skillId !== def.id) {
      if (this.skillPreview) { this.scene.remove(this.skillPreview); disposeGroup(this.skillPreview); }
      this.skillPreview = makeTargetMarker(def.radius, def.id === 'smoke' ? 0xb8c4c8 : 0xff6a4a);
      (this.skillPreview as any).skillId = def.id;
      this.scene.add(this.skillPreview);
    }
    this.skillPreview.visible = true;
    this.skillPreview.position.set(hit.point.x, this.terrain.heightAt(hit.point.x, hit.point.z) + 0.35, hit.point.z);
  }

  // ===== 指针交互 =====
  private updatePointer(e: PointerEvent) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  }

  private onPointerMove(e: PointerEvent) {
    this.updatePointer(e);
    if (this.boxState && this.boxState.id === e.pointerId) {
      this.boxState.x1 = e.clientX; this.boxState.y1 = e.clientY;
      if (Math.hypot(e.clientX - this.boxState.x0, e.clientY - this.boxState.y0) > 7) {
        this.boxState.active = true;
        this.drawBoxEl();
      }
    }
    if (this.selectedCard) this.updateDeployPreview();
    if (this.aimingSkill) this.updateSkillPreview();
  }

  private drawBoxEl() {
    if (!this.boxEl || !this.boxState) return;
    const { x0, y0, x1, y1 } = this.boxState;
    const parent = this.renderer.domElement.parentElement!;
    const rect = parent.getBoundingClientRect();
    this.boxEl.style.display = 'block';
    this.boxEl.style.left = `${Math.min(x0, x1) - rect.left}px`;
    this.boxEl.style.top = `${Math.min(y0, y1) - rect.top}px`;
    this.boxEl.style.width = `${Math.abs(x1 - x0)}px`;
    this.boxEl.style.height = `${Math.abs(y1 - y0)}px`;
  }

  private onPointerDown(e: PointerEvent) {
    this.pointerCount++;
    // 触屏点按没有 hover 事件，必须在 down 时同步射线坐标，否则部署/移动会命中错误位置
    this.updatePointer(e);
    if (e.button === 2) {
      this.rightDown = { x: e.clientX, y: e.clientY, t: performance.now() };
      return;
    }
    if (e.button !== 0 || this.gameOver || !e.isPrimary || this.pointerCount > 1) {
      // 第二指落下 = 双指手势，取消点按/框选，避免捏合后误部署、误选
      this.tapStart = null;
      this.boxState = null;
      if (this.boxEl) this.boxEl.style.display = 'none';
      return;
    }
    this.tapStart = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), type: e.pointerType };
    // 框选：PC 左键拖动；移动端需先开启框选模式。部署/技能/标定状态下不拉框。
    const canBox = !this.selectedCard && !this.aimingSkill && !this.command.placingFocus &&
      (e.pointerType !== 'touch' || this.boxSelectMode);
    this.boxState = canBox
      ? { id: e.pointerId, x0: e.clientX, y0: e.clientY, x1: e.clientX, y1: e.clientY, additive: e.shiftKey, active: false }
      : null;
  }

  private onPointerUp(e: PointerEvent) {
    this.pointerCount = Math.max(0, this.pointerCount - 1);
    // 右键点按（未拖动）= 编队移动指令；右键拖动已由相机平移接管
    if (e.button === 2) {
      const rd = this.rightDown;
      this.rightDown = null;
      if (rd && Math.hypot(e.clientX - rd.x, e.clientY - rd.y) <= 7 && !this.gameOver && !this.paused) {
        this.updatePointer(e);
        if (this.aimingSkill) { this.cancelSkill(); return; }
        const hit = this.groundHit();
        if (hit && this.selectedUnits.length) this.orderFormationMove(hit.x, hit.z);
      }
      return;
    }
    // 框选完成
    if (this.boxState && this.boxState.id === e.pointerId && this.boxState.active) {
      const b = this.boxState;
      this.boxState = null;
      this.tapStart = null;
      if (this.boxEl) this.boxEl.style.display = 'none';
      if (!this.gameOver) this.selectInBox(b);
      if (e.pointerType === 'touch' && this.boxSelectMode) this.setBoxSelectMode(false);
      return;
    }
    this.boxState = null;
    if (this.boxEl) this.boxEl.style.display = 'none';
    const tap = this.tapStart;
    this.tapStart = null;
    if (!tap || tap.id !== e.pointerId || this.gameOver || this.paused) return;
    const dist = Math.hypot(e.clientX - tap.x, e.clientY - tap.y);
    const isTouch = tap.type === 'touch' || e.pointerType === 'touch';
    this.updatePointer(e);
    // 瞄准状态下拖动 = 移动落点预览，松手只定落点、等确认，不直接释放
    if (isTouch && dist > 14 && (this.selectedCard || this.aimingSkill || this.command.placingFocus)) {
      this.setPendingAimFromPointer();
      return;
    }
    // 拖动视角不触发点击/部署/移动指令；触屏手指抖动大，阈值放宽
    if (dist > (isTouch ? 14 : 8) || performance.now() - tap.t > (isTouch ? 800 : 600)) return;
    this.handleTap(e.shiftKey, isTouch);
  }

  /** 系统手势/来电等打断：只清理状态，绝不触发点按（旧版 cancel 走 up 会误部署） */
  private onPointerCancel(e: PointerEvent) {
    this.pointerCount = Math.max(0, this.pointerCount - 1);
    if (this.tapStart?.id === e.pointerId) this.tapStart = null;
    if (this.boxState?.id === e.pointerId) this.boxState = null;
    if (this.boxEl) this.boxEl.style.display = 'none';
    this.rightDown = null;
  }

  private setPendingAimFromPointer() {
    const hit = this.groundHit();
    if (!hit) return;
    if (this.aimingSkill) {
      const def = SKILL_DEFS[this.aimingSkill];
      this.pendingAim = { kind: 'skill', x: hit.x, z: hit.z };
      this.ui.showAimConfirm(`${def.name}落点已定，可再点地图改位置`, '确认释放');
    } else if (this.command.placingFocus) {
      this.pendingAim = { kind: 'focus', x: hit.x, z: hit.z };
      this.ui.showAimConfirm('进攻区域已定，可再点地图改位置', '确认进攻');
    } else if (this.selectedCard) {
      const ok = this.canDeployAt('blue', hit.x, hit.z) && this.canDeploy(this.selectedCard);
      this.pendingAim = { kind: 'deploy', x: hit.x, z: hit.z };
      this.ui.showAimConfirm(
        ok ? `${this.selectedCard.name}部署点已定，可再点地图改位置` : '此处不能部署（需己方半场/已占补给点），请改点位置',
        '确认部署');
    }
    this.updateDeployPreview();
    this.updateSkillPreview();
  }

  private selectInBox(b: { x0: number; y0: number; x1: number; y1: number; additive: boolean }) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const minX = Math.min(b.x0, b.x1), maxX = Math.max(b.x0, b.x1);
    const minY = Math.min(b.y0, b.y1), maxY = Math.max(b.y0, b.y1);
    const v = new THREE.Vector3();
    const picked: Unit[] = [];
    for (const u of this.units) {
      if (u.team !== 'blue' || !u.alive() || u.def.id === 'hq' || u.def.speed <= 0) continue;
      v.copy(u.position).project(this.camera);
      if (v.z > 1) continue;
      const sx = rect.left + (v.x * 0.5 + 0.5) * rect.width;
      const sy = rect.top + (-v.y * 0.5 + 0.5) * rect.height;
      if (sx >= minX && sx <= maxX && sy >= minY && sy <= maxY) picked.push(u);
    }
    if (picked.length) {
      this.selectUnits(picked, b.additive);
      this.ui.toast(`已框选 ${picked.length} 个单位`, 'good');
    } else if (!b.additive) {
      this.clearSelection(true);
    }
  }

  private groundHit(): THREE.Vector3 | null {
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hit = this.raycaster.intersectObject(this.terrain.mesh, false)[0];
    return hit ? hit.point : null;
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

  private handleTap(shift = false, isTouch = false) {
    // 战术技能 / 进攻区域 / 部署：触屏先定落点等确认，鼠标直接执行
    if (this.aimingSkill || this.command.placingFocus || this.selectedCard) {
      if (isTouch) { this.setPendingAimFromPointer(); return; }
      const hit = this.groundHit();
      if (!hit) return;
      if (this.aimingSkill) this.fireSkill(this.aimingSkill, hit.x, hit.z);
      else if (this.command.placingFocus) this.applyFocusPoint(hit.x, hit.z);
      else if (this.selectedCard) {
        const u = this.deploy(this.selectedCard, hit.x, hit.z, 'blue');
        if (u && !this.continuousDeploy && !shift) this.selectCard(null);
      }
      return;
    }
    const picked = this.pickUnit();
    if (picked && picked.team === 'blue' && picked.def.id !== 'hq') {
      if (shift && this.selectedUnits.includes(picked)) {
        this.selectUnits(this.selectedUnits.filter(u => u !== picked));
      } else {
        this.selectUnits([picked], shift);
      }
      return;
    }
    if (picked && picked.team === 'red' && this.selectedUnits.length) {
      this.orderFocusFire(picked);
      return;
    }
    // 点地面：编队移动；无选中时点空地不做事（不误清学说）
    const hit = this.groundHit();
    if (hit && this.selectedUnits.length) this.orderFormationMove(hit.x, hit.z);
  }

  // ===== 部署预览：射程圈 + 合法/非法颜色 + 合法部署区 =====
  private refreshDeployZones() {
    if (this.deployZoneGroup) {
      this.scene.remove(this.deployZoneGroup);
      disposeGroup(this.deployZoneGroup);
      this.deployZoneGroup = null;
    }
    if (!this.selectedCard) return;
    const g = new THREE.Group();
    const half = FIELD_SIZE / 2;
    const mat = new THREE.MeshBasicMaterial({ color: 0x7fd08a, transparent: true, opacity: 0.07, depthWrite: false, side: THREE.DoubleSide });
    // 己方半场合法区（z >= 34，与 canDeployAt 一致）
    const own = new THREE.Mesh(new THREE.PlaneGeometry(half * 2 - 16, half - 34 - 8), mat);
    own.rotation.x = -Math.PI / 2;
    own.position.set(0, 0.6, (34 + half - 8) / 2);
    g.add(own);
    const edge = new THREE.Mesh(new THREE.PlaneGeometry(half * 2 - 16, 0.8),
      new THREE.MeshBasicMaterial({ color: 0x7fd08a, transparent: true, opacity: 0.55, depthWrite: false }));
    edge.rotation.x = -Math.PI / 2;
    edge.position.set(0, 0.7, 34);
    g.add(edge);
    for (const zone of this.capture.zones) {
      if (zone.owner !== 'blue') continue;
      const disc = new THREE.Mesh(new THREE.CircleGeometry(zone.radius + 6, 40), mat.clone());
      disc.rotation.x = -Math.PI / 2;
      disc.position.set(zone.x, this.terrain.heightAt(zone.x, zone.z) + 0.7, zone.z);
      g.add(disc);
    }
    this.deployZoneGroup = g;
    this.scene.add(g);
  }

  private updateDeployPreview() {
    if (!this.selectedCard) return;
    const hit = this.pendingAim?.kind === 'deploy'
      ? new THREE.Vector3(this.pendingAim.x, 0, this.pendingAim.z)
      : this.groundHit();
    if (!hit) { if (this.deployPreview) this.deployPreview.visible = false; return; }
    const x = hit.x, z = hit.z;
    if (!this.deployPreview || (this.deployPreview as any).defId !== this.selectedCard.id) {
      this.clearDeployPreview();
      const def = this.selectedCard;
      const g = new THREE.Group();
      const ring = new THREE.Mesh(new THREE.RingGeometry(2.2, 2.5, 32),
        new THREE.MeshBasicMaterial({ color: 0x6fd0ff, transparent: true, opacity: 0.85, side: THREE.DoubleSide, depthWrite: false }));
      ring.rotation.x = -Math.PI / 2; ring.position.y = 0.1; g.add(ring);
      const ghost = new THREE.Mesh(new THREE.CylinderGeometry(0.9, 0.9, 2.4, 8),
        new THREE.MeshBasicMaterial({ color: 0x6fd0ff, transparent: true, opacity: 0.2, depthWrite: false }));
      ghost.position.y = 1.2; g.add(ghost);
      if (def.range > 0) {
        const rangeRing = new THREE.Mesh(new THREE.RingGeometry(def.range - 0.7, def.range, 72),
          new THREE.MeshBasicMaterial({ color: 0xffd27a, transparent: true, opacity: 0.4, side: THREE.DoubleSide, depthWrite: false }));
        rangeRing.rotation.x = -Math.PI / 2; rangeRing.position.y = 0.12;
        rangeRing.name = 'range-ring';
        g.add(rangeRing);
        const rangeFill = new THREE.Mesh(new THREE.CircleGeometry(def.range, 72),
          new THREE.MeshBasicMaterial({ color: 0xffd27a, transparent: true, opacity: 0.045, depthWrite: false, side: THREE.DoubleSide }));
        rangeFill.rotation.x = -Math.PI / 2; rangeFill.position.y = 0.08;
        g.add(rangeFill);
      }
      (g as any).defId = def.id;
      this.deployPreview = g;
      this.scene.add(g);
    }
    this.deployPreview.visible = true;
    this.deployPreview.position.set(x, this.terrain.heightAt(x, z), z);
    const legal = this.canDeployAt('blue', x, z);
    const afford = this.credit.blue >= this.unitCost(this.selectedCard) && this.unitCount('blue') < this.unitCap;
    const color = legal && afford ? 0x7fd08a : 0xff5a5a;
    const ring = this.deployPreview.children[0] as THREE.Mesh;
    (ring.material as THREE.MeshBasicMaterial).color.setHex(color);
    const ghost = this.deployPreview.children[1] as THREE.Mesh;
    (ghost.material as THREE.MeshBasicMaterial).color.setHex(color);
  }

  private clearDeployPreview() {
    if (this.deployPreview) {
      this.scene.remove(this.deployPreview);
      disposeGroup(this.deployPreview);
      this.deployPreview = null;
    }
    if (this.deployZoneGroup) {
      this.scene.remove(this.deployZoneGroup);
      disposeGroup(this.deployZoneGroup);
      this.deployZoneGroup = null;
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
          target.manualUntil = this.elapsed + 30;
          target.orderKind = 'move';
          target.assaultMode = false;
        }
      } else if (ev.type === 'ability') {
        // 对手战术技能：本地同步执行落点效果（不扣费/不进冷却）
        const kind = ev.kind as SkillId;
        if ((kind === 'artillery' || kind === 'smoke' || kind === 'airstrike') &&
            typeof ev.x === 'number' && typeof ev.z === 'number') {
          this.executeSkill(kind, ev.x, ev.z, team);
        } else {
          this.ui.toast(`${team === 'blue' ? '蓝军' : '红军'}：${ev.text || '战术行动'}`, team === 'blue' ? 'good' : 'warn');
        }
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
    this.cancelSkill();
    for (const s of this.pendingStrikes) { this.scene.remove(s.marker); disposeGroup(s.marker); }
    this.pendingStrikes = [];
    for (const z of this.smokeZones) { this.scene.remove(z.group); disposeGroup(z.group); }
    this.smokeZones = [];
    this.skillCdUntil = { artillery: 0, smoke: 0, airstrike: 0 };
    this.setSpeed(1);
    this.pause(false);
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
    if (!el.clientWidth || !el.clientHeight) return;
    this.camera.aspect = el.clientWidth / el.clientHeight;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(el.clientWidth, el.clientHeight);
    this.postfx.setSize(el.clientWidth, el.clientHeight);
  }

  dispose() {
    this.disposed = true;
    this.running = false;
    this.boxEl?.remove();
    this.rig.dispose();
    window.removeEventListener('resize', this.onResize);
    window.removeEventListener('orientationchange', this.onResize);
    window.visualViewport?.removeEventListener('resize', this.onResize);
    this.capture.dispose();
    this.platform.dispose();
    this.ui.dispose();
    this.postfx.dispose();
  }
}

export { DEPLOYABLES };

function disposeGroup(g: THREE.Group) {
  g.traverse(o => {
    const m = o as THREE.Mesh;
    if (m.geometry) m.geometry.dispose();
    if (m.material) (m.material as THREE.Material).dispose();
  });
}

/** 技能预警/瞄准标记：外圈 + 填充 + 十字 */
function makeTargetMarker(radius: number, color: number): THREE.Group {
  const g = new THREE.Group();
  const ring = new THREE.Mesh(new THREE.RingGeometry(radius - 0.8, radius, 64),
    new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.85, side: THREE.DoubleSide, depthWrite: false }));
  ring.rotation.x = -Math.PI / 2;
  g.add(ring);
  const fill = new THREE.Mesh(new THREE.CircleGeometry(radius, 64),
    new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.1, depthWrite: false, side: THREE.DoubleSide }));
  fill.rotation.x = -Math.PI / 2;
  fill.position.y = -0.05;
  g.add(fill);
  const crossMat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.7, depthWrite: false });
  for (const rot of [0, Math.PI / 2]) {
    const bar = new THREE.Mesh(new THREE.PlaneGeometry(radius * 0.5, 0.5), crossMat);
    bar.rotation.x = -Math.PI / 2;
    bar.rotation.z = rot;
    bar.position.y = 0.05;
    g.add(bar);
  }
  return g;
}
