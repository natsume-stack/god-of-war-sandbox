// 游戏核心：场景装配、相机控制、部署交互、资源、模式、胜负、SDK 对接
import * as THREE from 'three';
import { createTerrain, createSky, FIELD_SIZE, TerrainData, roadDistance, riverCenterX } from '../world/Terrain';
import { makeRng } from '../world/noise';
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
import { preloadModels, cloneModel, ModelName } from '../units/ModelLoader';
import { QualityGovernor, QualityMode, QualityState, perfTuning } from './Quality';

export type GameMode = 'pve' | 'pvp' | 'sandbox';

export type SkillId = 'artillery' | 'smoke' | 'airstrike';

/** 部署数量选择：固定数量或 MAX（按指挥点/人口可负担数，上限 BATCH_MAX） */
export type DeployQtyChoice = 1 | 3 | 5 | 'max';
export const BATCH_MAX = 20;

export interface DeployPlanPoint { x: number; z: number; legal: boolean; affordable: boolean; }
export interface QualityInfo {
  mode: string; fps: number; pixelRatio: number;
  width: number; height: number; postfx: string; shadows: boolean;
  // perf 统计（renderer.info 全帧累计，PostFX 写入 perfTuning.stats）
  frameMs: number; tier: number; gpuTier: number;
  drawCalls: number; triangles: number; postfxPasses: number;
  activeParticles: number; shadowHz: number; gtaoScale: number;
}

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


// ===== 元进度 / 成就 / 设置（localStorage 持久化） =====
export interface MetaStats {
  games: number; wins: number; kills: number; armorKills: number; captures: number;
  objectives: number; deployed: number; bestScore: number; bestRank: string;
  achievements: Record<string, number>; // id -> 解锁时间戳
}
export interface GameSettings { shake: boolean; healthBars: boolean; }
export interface AudioVolume { master: number; sfx: number; music: number; }
export interface AchievementDef { id: string; name: string; desc: string; icon: string; }
export const ACHIEVEMENTS: AchievementDef[] = [
  { id:'first_win', name:'首战告捷', desc:'赢得第一场战斗', icon:'★' },
  { id:'armor_50', name:'装甲猎手', desc:'累计击毁 50 辆敌方装甲/载具', icon:'◎' },
  { id:'capture_20', name:'补给线之王', desc:'累计占领 20 处补给点', icon:'⬢' },
  { id:'veteran_max', name:'王牌部队', desc:'培养出一支老兵 Lv.3 单位', icon:'♛' },
  { id:'flawless', name:'零损失攻坚', desc:'无一损失赢得战斗', icon:'◆' },
  { id:'blitz', name:'闪电攻坚', desc:'8 分钟内赢得战斗', icon:'⚡' },
  { id:'kills_100', name:'百人斩', desc:'累计击毁 100 个敌方单位', icon:'✦' },
  { id:'objectives_10', name:'任务专家', desc:'累计完成 10 个支线目标', icon:'✔' },
  { id:'deployed_100', name:'大军集结', desc:'累计部署 100 个单位', icon:'⬣' },
  { id:'elite_win', name:'精英克星', desc:'在精英难度下获胜', icon:'♞' },
  { id:'rank_s', name:'S 级指挥官', desc:'单场结算获得 S 评级', icon:'S' },
  { id:'wins_10', name:'常胜将军', desc:'累计赢得 10 场战斗', icon:'♜' },
];
export interface BattleReport {
  win: boolean; reason: string; time: number; killed: number; lost: number; deployed: number;
  score: number; rank: string; kdRatio: number; objectivesDone: number; captures: number;
  skillsUsed: number; killsByCat: Record<string, number>; lostByCat: Record<string, number>;
  mvp: { name: string; code: string; kills: number } | null;
}
function loadJson<T>(key: string, fallback: T): T {
  try { const v = localStorage.getItem(key); return v ? { ...fallback, ...JSON.parse(v) } : fallback; }
  catch { return fallback; }
}
function saveJson(key: string, v: unknown) { try { localStorage.setItem(key, JSON.stringify(v)); } catch {} }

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
  /** 连续部署开关（默认开：部署后保持卡片选中，Esc/右键/再点卡取消；或按住 Shift） */
  continuousDeploy = true;
  /** 部署数量选择（记住上次，默认 ×3 编队一次放出） */
  deployQtyChoice: DeployQtyChoice = (() => {
    try {
      const v = localStorage.getItem('war_deploy_qty');
      return v === 'max' ? 'max' : v === '1' ? 1 : v === '5' ? 5 : 3;
    } catch { return 3; }
  })();
  /** PC 拖线部署：按住拖出一条线，松手沿线均布部署 */
  private deployDrag: { id: number; x0: number; z0: number; x1: number; z1: number; sx: number; sy: number } | null = null;
  private previewLabel = '';
  /** 科技升级钩子（父级/玩法系统接线；未接时 UI 给占位提示） */
  onTechUpgrade?: (id: string) => void;
  private techUiTimer = 0;
  quality!: QualityGovernor;
  private qualityMode: string = 'auto';
  private qualityState: { pixelRatio: number; postfx: string; shadows: boolean } =
    { pixelRatio: 1, postfx: 'medium', shadows: true };
  private sunLight: THREE.DirectionalLight | null = null;
  private fpsEma = 60;
  // 热循环缓存：战术 ctx（旧版每帧新建对象+10 个闭包）、蓝军列表、敌 HQ 引用
  private tacticalCtxCache: any = null;
  private blueCache: Unit[] = [];
  private blueCacheAt = -10;
  private enemyHqCache: Unit | null = null;
  private aimingSkill: SkillId | null = null;
  private aimingCommander: string | null = null;
  private followUnit: Unit | null = null;
  private battleEvents: { x: number; z: number; at: number; kill: boolean }[] = [];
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
  /** 设置（震屏/血条），localStorage: war_settings */
  settings: GameSettings = loadJson('war_settings', { shake: true, healthBars: true });
  /** 音量 0~1（主/音效/音乐），localStorage: war_audio_volume；父级接 Audio 时读此字段 */
  audioVolume: AudioVolume = loadJson('war_audio_volume', { master: 0.8, sfx: 0.8, music: 0.5 });
  /** 元进度战绩，localStorage: war_meta */
  meta: MetaStats = loadJson('war_meta', { games:0, wins:0, kills:0, armorKills:0, captures:0,
    objectives:0, deployed:0, bestScore:0, bestRank:'—', achievements:{} });
  private battle = this.freshBattle();
  private incomeRateBlue = 0;
  /** 受击方向标记（UI 红弧）：angle 为屏幕方位角（弧度，0=正上，顺时针） */
  hitMarkers: { angle: number; at: number }[] = [];
  private freshBattle() {
    return { killsByCat: {} as Record<string, number>, lostByCat: {} as Record<string, number>,
      mvpKills: new Map<number, { name: string; code: string; kills: number }>(),
      objectivesDone: 0, captures: 0, skillsUsed: 0 };
  }
  private hostIsBlue = true;
  private sandboxMode = false;
  private disposed = false;
  private seed = 1337;
  /** Blender 场景英雄模型组（废墟楼/松/阔叶）；reset 时保留，dispose 时仅摘除不释放共享几何/材质 */
  private heroScenery: THREE.Group | null = null;
  private heroSceneryPlaced = false;
  private camQuat = new THREE.Quaternion();
  private lastContestToast = 0;
  private strategicWarned = false;
  private isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
    (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches);
  private pointerCount = 0;
  private tapStart: { id: number; x: number; y: number; t: number; type: string } | null = null;
  /** 触屏落点确认：先点/拖出落点，点确认条才部署/释放，防误触 */
  private pendingAim: { kind: 'deploy' | 'skill' | 'focus'; x: number; z: number } | null = null;
  private pickCenter = new THREE.Vector3();
  private pickPoint = new THREE.Vector3();

  constructor(cfg: GameConfig) {
    this.mode = cfg.mode;
    this.difficulty = cfg.difficulty;
    this.seed = cfg.seed;
    const container = cfg.container;
    const nativeDpr = window.devicePixelRatio || 1;

    // antialias:false —— 旧版桌面画布 MSAA + composer MSAA2 + SMAA 三重抗锯齿：
    // composer 路径下画布 MSAA 只作用于最后的全屏 quad，纯付 resolve 带宽。
    // 现 high=MSAA2+SMAA、medium=MSAA2、low 直渲无 MSAA（保命档取舍，DPR 下限仍≥1）。
    // alpha:false 省合成器混合；powerPreference 引导双显卡机用独显。
    this.renderer = new THREE.WebGLRenderer({ antialias: false, alpha: false, powerPreference: 'high-performance', stencil: false });
    // 起始 DPR 先封顶 2（Governor 随即按 GPU 粗估+像素预算应用起始档并可上调），
    // 避免 PostFX 在调度器接线前按原生 DPR（如 3）分配巨型渲染目标再重分配。
    this.renderer.setPixelRatio(Math.min(nativeDpr, 2));
    this.renderer.setSize(container.clientWidth, container.clientHeight);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = this.isMobile ? THREE.PCFShadowMap : THREE.PCFSoftShadowMap;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.1;
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(58, container.clientWidth / container.clientHeight, 0.5, 2000);
    this.terrain = createTerrain(this.scene, cfg.seed);
    const sky = createSky(this.scene, this.isMobile);
    this.sunLight = sky.sun;
    this.rig = new CameraRig(this.camera, this.renderer.domElement, this.terrain.heightAt, FIELD_SIZE / 2);
    this.renderer.domElement.addEventListener('dblclick', () => {
      const u = this.pickUnit();
      if (u && u.team === 'blue' && u.def.id !== 'hq') this.followUnitBy(u);
    });
    this.postfx = new PostFX(this.renderer, this.scene, this.camera, container.clientWidth, container.clientHeight);
    // Blender 高精 GLB 预加载（不阻塞开局，加载完新部署单位自动用高精模型）
    preloadModels(20000).then(() => { if (!this.disposed) this.postfx.refreshAnisotropy?.(); });
    // 场景英雄模型（废墟楼/松/阔叶）单独等完整加载再放置：不用超时竞速，
    // 否则慢网下超时先到、模型后到也永远不会进场景。失败静默回退现有程序化场景，绝不白屏。
    preloadModels(0, ['building_ruin', 'tree_pine', 'tree_broad'])
      .then(() => {
        if (this.disposed) return;
        this.placeHeroScenery();
        this.postfx.refreshAnisotropy?.();
      })
      .catch(() => { /* preloadModels 永不 reject，此处仅兜底 */ });
    // 画质调度器：按帧时间自适应像素比/后期/阴影，清晰与流畅自动平衡
    // GPU 粗估起始档：读 debug renderer 字符串（核显不再顶档起步卡死，校准期快速纠正）
    let gpuRenderer: string | null = null;
    try {
      const gl = this.renderer.getContext();
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      if (ext) gpuRenderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '');
    } catch { /* 隐私模式下拿不到，走未知档 */ }
    this.quality = new QualityGovernor({
      isMobile: this.isMobile,
      nativeDpr,
      gpuRenderer,
      viewportPixels: container.clientWidth * container.clientHeight,
      onChange: (s: any) => this.applyQualityState(s),
    });
    // 调度器自带模式持久化；同步当前模式并立即应用起始档（其异步通知重复应用幂等）
    this.qualityMode = this.quality.mode;
    this.applyQualityState(this.quality.state);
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
    this.capture.onCapture = (z, team) => {
      this.ui.toast(`${team === 'blue' ? '蓝军' : '红军'}控制了补给点 ${z.name}（${z.code}），收入提升`, team === 'blue' ? 'good' : 'warn');
      if (team === 'blue') {
        this.battle.captures++; this.meta.captures++; this.saveMeta();
        if (this.meta.captures >= 20) this.unlockAchievement('capture_20');
        this.ui?.onBattleEvent?.('capture');
      }
    };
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
      surfaceAt: this.terrain.surfaceAt,
      slopeAt: this.terrain.slopeAt,
      moistureAt: this.terrain.moistureAt,
      fieldHalf: FIELD_SIZE / 2,
      now: () => this.elapsed,
      damageMult: (team) => team === 'blue' ? this.command.damageMultiplier() : 1,
      armorBonus: (team) => team === 'blue' ? this.command.armorBonus() : 0,
      tactical: this.tactical,
      aaDamageFactor: (team) => team === 'blue' ? this.command.aaDamageFactor() : 1,
      mobilityFactor: (team) => team === 'blue' ? this.command.mobilityFactor() : 1,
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
          this.battleEvents.push({ x: pos.x, z: pos.z, at: this.elapsed, kill: false });
          if (this.battleEvents.length > 60) this.battleEvents.shift();
          const att = Math.max(0, 1 - dist / 420);
          if (att > 0.05 && this.settings.shake) this.rig.shake(att * power * (kind === 'explosion' ? 1.5 : 0.7));
        }
      },
    });

    this.audio.setVolumes?.({ master: this.audioVolume.master, sfx: this.audioVolume.sfx, music: this.audioVolume.music });
    this.platform = new Platform();
    this.ui = new GameUI(this);
    // 科技/目标/晋升接线
    this.onTechUpgrade = (id) => {
      const r = this.command.buyTech(id as any, this.credit.blue);
      if (r.ok) { this.credit.blue -= r.cost; this.ui.toast(`科技升级完成 Lv.${r.level}`, 'good'); }
      else this.ui.toast(r.reason || '无法升级', 'bad');
      this.refreshTechUi();
    this.tactical.onReinforcementOffer = (offers) => {
      this.audio.playRadio?.('objective');
      this.ui.renderReinforcement(offers.map(o => ({ id: o.id, name: o.name, desc: o.desc })), (id) => {
        this.tactical.chooseReinforcement(id, this.tacticalCtx());
        this.ui.toast('增援已抵达战场', 'good');
      });
    };
    this.tactical.onWeather = (w) => {
      this.ui.setWeather(w.kind === 'clear' ? '' : w.label);
      if (w.kind !== 'clear') this.ui.toast(`天气变化：${w.label}`, 'warn');
    };
    };
    this.tactical.onPromotion = (u, level) => {
      if (u.team === 'blue') {
        this.ui.toast(`${u.def.name} 晋升老兵 Lv.${level}`, 'good');
        if (level >= 3) this.unlockAchievement('veteran_max');
      }
    };
    this.tactical.onObjective = (o, done) => {
      this.ui.toast(done ? `目标完成：${o.text}` : `目标过期：${o.text}`, done ? 'good' : 'bad');
      if (done) {
        this.battle.objectivesDone++; this.meta.objectives++; this.saveMeta();
        if (this.meta.objectives >= 10) this.unlockAchievement('objectives_10');
      }
    };
    this.refreshTechUi();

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
        getEnemyUnitsFull: () => this.units.filter(u => u.team === 'blue' && u.alive()),
        getVeterancy: (u: any) => this.tactical.veterancyOf(u),
        getOwnCapturePoints: () => this.capture.zones.filter(z => z.owner === 'red').map(z => ({ x: z.x, z: z.z })),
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

  /**
   * 放置 Blender 场景英雄模型（同一 Game 实例只放一次，reset 重开保留不叠加）。
   * 数量克制：废墟楼 4（约 4.5 万面/座）、松 12（约 1 万面/棵）、阔叶 6（约 4.7 万面/棵），
   * 克隆体共享模板几何/材质，静态件已在 ModelLoader 按材质合并（每实例约 3~9 个 draw call）。
   * 锚点避开道路网、双 HQ（0,±294）、补给台地（118,±262）、补给点、桥与南北主干道（x=36）；
   * 每实例再过一遍距离守卫，不合格直接跳过（宁缺毋滥，绝不堵通道）。朝向/抖动用 seeded RNG，
   * 同 seed 每局一致。加载失败时 cloneModel 返回 null，静默保留程序化场景。
   */
  private placeHeroScenery() {
    if (this.disposed || this.heroSceneryPlaced) return;
    this.heroSceneryPlaced = true;
    const rng = makeRng(this.seed + 9137);
    const group = new THREE.Group();
    group.name = 'hero-scenery';
    const counts: Record<string, number> = {};

    interface Site { name: ModelName; x: number; z: number; offsets: [number, number][] }
    const sites: Site[] = [
      // 废墟楼：南北城镇前缘（程序化楼群 z≈197 起，锚点 z=±186 在其外侧），
      // 左右各一座夹主干道而不占道，作城镇门户地标
      { name: 'building_ruin', x: -92, z: 186, offsets: [[0, 0]] },
      { name: 'building_ruin', x: 92, z: 186, offsets: [[0, 0]] },
      { name: 'building_ruin', x: -92, z: -186, offsets: [[0, 0]] },
      { name: 'building_ruin', x: 92, z: -186, offsets: [[0, 0]] },
      // 松树簇：西岸林带与东部林缘四角，簇内 3 棵错落
      { name: 'tree_pine', x: -240, z: 128, offsets: [[0, 0], [-7, 5], [6.5, 6]] },
      { name: 'tree_pine', x: 240, z: 148, offsets: [[0, 0], [7, 5], [-6.5, 6]] },
      { name: 'tree_pine', x: -240, z: -140, offsets: [[0, 0], [-7, -5], [6.5, -6]] },
      { name: 'tree_pine', x: 240, z: -148, offsets: [[0, 0], [7, -5], [-6.5, -6]] },
      // 阔叶簇：河东岸与麦田东缘点缀，南北对角簇各 2 棵、另两处单棵
      { name: 'tree_broad', x: -150, z: 134, offsets: [[0, 0], [-8, 5]] },
      { name: 'tree_broad', x: 198, z: 130, offsets: [[0, 0]] },
      { name: 'tree_broad', x: -146, z: -134, offsets: [[0, 0]] },
      { name: 'tree_broad', x: 198, z: -130, offsets: [[0, 0], [8, -5]] },
    ];

    const clearOf = (name: ModelName, x: number, z: number): boolean => {
      if (Math.abs(x) > 300 || Math.abs(z) > 300) return false;
      // 道路留白按占地半径分级（废墟含瓦砾半宽约 7m，树冠半径约 3~3.5m）
      if (roadDistance(x, z) < (name === 'building_ruin' ? 22 : name === 'tree_broad' ? 15 : 13)) return false;
      if (Math.abs(x - riverCenterX(z)) < 24) return false; // 不入河道/桥头
      const bridge = this.terrain.landmarks.bridge;
      if (Math.hypot(x - bridge.x, z - bridge.z) < 70) return false;
      for (const sgn of [1, -1]) {
        if (Math.hypot(x, z - sgn * (FIELD_SIZE / 2 - 26)) < 55) return false; // HQ
        if (Math.hypot(x - 118, z - sgn * 262) < 45) return false; // 补给台地
      }
      for (const zone of this.capture?.zones ?? []) {
        if (Math.hypot(x - zone.x, z - zone.z) < zone.radius + 14) return false; // 补给点争夺圈外
      }
      return true;
    };

    for (const site of sites) {
      for (const [ox, oz] of site.offsets) {
        const x = site.x + ox + (rng() - 0.5) * 4;
        const z = site.z + oz + (rng() - 0.5) * 4;
        if (!clearOf(site.name, x, z)) continue;
        const cloned = cloneModel(site.name);
        if (!cloned) continue; // 未加载/失败：静默回退程序化场景
        const g = cloned.group;
        // 尺寸微差避免克隆感；换算后松约 9.3~11.1m、阔叶约 7.8~8.9m、废墟檐高约 8.6~9.5m
        const s = site.name === 'building_ruin' ? 0.95 + rng() * 0.1
          : site.name === 'tree_pine' ? 0.9 + rng() * 0.18
          : 0.92 + rng() * 0.13;
        g.scale.setScalar(s);
        // 废墟与城镇街区同向（小角度抖动，南北侧互转 180°），树木全向随机
        g.rotation.y = site.name === 'building_ruin'
          ? (site.z > 0 ? 0 : Math.PI) + (rng() - 0.5) * 0.24
          : rng() * Math.PI * 2;
        if (site.name !== 'building_ruin') {
          g.rotation.x = (rng() - 0.5) * 0.03;
          g.rotation.z = (rng() - 0.5) * 0.03;
        }
        // 贴地并略沉入坡面，避免悬空/露底
        g.position.set(x, this.terrain.heightAt(x, z) - 0.2, z);
        group.add(g);
        counts[site.name] = (counts[site.name] ?? 0) + 1;
      }
    }

    if (group.children.length) {
      this.heroScenery = group;
      this.scene.add(group);
    }
    console.info('[hero-scenery] placed', counts);
  }

  private bindEvents() {
    const el = this.renderer.domElement;
    // 禁用浏览器默认手势（下拉刷新/双指缩放/滚动），否则移动端 pointercancel 会导致相机与点击失灵
    el.style.touchAction = 'none';
    el.addEventListener('pointermove', (e) => this.onPointerMove(e));
    el.addEventListener('pointerdown', (e) => this.onPointerDown(e));
    window.addEventListener('pointerup', (e) => this.onPointerUp(e));
    window.addEventListener('pointercancel', (e) => this.onPointerCancel(e));
    window.addEventListener('blur', () => { this.pointerCount = 0; this.tapStart = null; this.boxState = null; this.rightDown = null; this.deployDrag = null; if (this.boxEl) this.boxEl.style.display = 'none'; });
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
    if (frameMs > 0 && frameMs < 500) {
      this.fpsEma += (1000 / frameMs - this.fpsEma) * 0.05;
      this.quality.update(frameMs);
    }
    const realDt = Math.min(frameMs / 1000, 0.1);
    // 模拟步长封顶 1/15s：低帧时游戏时间变慢而非单帧跑 0.1s 模拟形成死亡螺旋
    // （帧越卡→步长越大→Combat/寻敌单帧越重→更卡）。相机/UI 仍用 realDt。
    let dt = Math.min(realDt, 1 / 15) * this.speedMult;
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
      this.incomeRateBlue = (12 * this.command.incomeMultiplier() + this.capture.incomeBonus('blue')) * blueBoost;
      this.credit.blue += (12 * this.command.incomeMultiplier() + this.income.blue + this.capture.incomeBonus('blue')) * dt * blueBoost;
      // PVE：红方收入 = AI 指挥官基础拨款 + 补给点加成（income.red 由 AI 写入速率）
      this.credit.red += ((this.mode === 'pve' ? 0 : 10) + this.income.red + this.capture.incomeBonus('red')) * dt * redBoost;
      this.income.blue = 0; this.income.red = 0;
      this.credit.blue = Math.min(5000, this.credit.blue);
      this.credit.red = Math.min(5000, this.credit.red);

      this.ai?.update(dt, this.elapsed);
      // 战术阵型系统：按兵种角色把全军排布到真实战场站位（步兵据壕/装甲侧后/炮兵纵深）
      this.tactical.update(dt, this.units, this.tacticalCtx());
      // 学说常驻令：全线进攻/重点突破/固守真正驱动部队推进（内部节流刷新，
      // 不覆盖玩家手动令与当前选中编队）
      if (!this.enemyHqCache || !this.enemyHqCache.alive()) {
        this.enemyHqCache = this.units.find(u => u.def.id === 'hq' && u.team === 'red' && u.alive()) || null;
      }
      // 蓝军列表 2Hz 重建（issueOrders 内部本就 8s 节流，旧版却每帧 filter 分配新数组）
      if (this.elapsed - this.blueCacheAt > 0.5) {
        this.blueCacheAt = this.elapsed;
        this.blueCache.length = 0;
        for (const u of this.units) if (u.team === 'blue') this.blueCache.push(u);
      }
      this.command.issueOrders(dt, this.elapsed, this.blueCache, this.enemyHqCache, 1);
      this.combat.update(dt, this.elapsed, this.camera.quaternion);
      this.capture.update(dt, this.elapsed, this.units);
      this.command.animateFocus(this.elapsed);
      this.updateSkills(dt);
      // 清理已阵亡的选中单位（原地压缩，零分配；旧版每帧 some+filter 两遍闭包）
      {
        let w = 0;
        for (let i = 0; i < this.selectedUnits.length; i++) {
          if (this.selectedUnits[i].alive()) this.selectedUnits[w++] = this.selectedUnits[i];
        }
        if (w !== this.selectedUnits.length) {
          this.selectedUnits.length = w;
          this.ui.setSelectedUnits(this.selectedUnits);
        }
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
    this.effects.setCameraPosition?.(this.camera.position);
    const _w = this.tactical.weatherState?.();
    if (_w) { this.effects.setWeather?.(_w.kind, _w.intensity, _w.windX, _w.windZ); this.terrain.setWeather?.(_w.kind, _w.intensity, _w.windX, _w.windZ); this.audio.setWeatherAudio?.(_w.kind, _w.intensity, Math.hypot(_w.windX,_w.windZ)); }
    const _shake = this.effects.consumeShake?.() ?? 0;
    if (_shake > 0.001 && this.settings.shake) {
      this.camera.position.y += (Math.random() - 0.5) * _shake;
      this.camera.position.x += (Math.random() - 0.5) * _shake * 0.6;
    }
    this.updateDeployPreview();
    this.updateSkillPreview();
    this.camera.getWorldQuaternion(this.camQuat);
    this.ui.update(realDt);
    this.techUiTimer -= realDt;
    if (this.techUiTimer <= 0) { this.techUiTimer = 1; this.refreshTechUi();
      let engaged = 0;
      for (const u of this.units) if (u.alive() && u.target && u.def.id !== 'hq') engaged++;
      const breached = this.siege.states.some(s => s.breached) ? 0.35 : 0;
      this.audio.setIntensity?.(this.gameOver ? 0.1 : Math.min(1, engaged / 26 + breached));
    }
    perfTuning.stats.activeParticles = this.effects.activeCount;
    this.postfx.setHeatSources?.(this.effects.getHeatSources(this.camera));
    this.postfx.render(dt);
  };

  // ===== 部署交互 =====
  selectCard(def: UnitDef | null) {
    this.deployDrag = null;
    this.clearDeployPreview();
    this.selectedCard = def;
    this.clearPendingAim();
    if (def) { this.cancelSkill(); this.clearSelection(true); }
    this.ui.setActiveCard(def?.id || null);
    this.ui.syncDeployQty?.();
    this.refreshDeployZones();
    this.refreshTouchPan();
    this.refreshCameraMode();
  }

  /** 瞄准/部署/框选时单指拖动用于瞄准或拉框，不平移地图（双指仍可平移缩放） */
  private refreshTouchPan() {
    this.rig.setTouchPanEnabled(!this.boxSelectMode && !this.selectedCard && !this.aimingSkill && !this.aimingCommander && !this.command.placingFocus);
    this.refreshCameraMode();
  }
  /** 部署/瞄准状态驱动部署视角升降 */
  private refreshCameraMode() {
    this.rig.setDeployView(!!this.selectedCard || !!this.aimingSkill || !!this.aimingCommander || this.command.placingFocus);
  }
  toggleCameraMode() {
    const m = this.rig.toggleCommand();
    this.ui.toast(m === 'command' ? '指挥视角（上限 160m，V 回沉浸）' : '沉浸视角（低空身临其境）', 'good');
    this.ui.syncCameraButtons?.();
  }
  toggleFollow() {
    if (this.rig.mode === 'follow') { this.followUnit = null; this.rig.stopSpecial(); this.ui.toast('退出单位追踪', 'good'); }
    else {
      const u = this.selectedUnits.find(x => x.alive()) || this.units.find(x => x.team === 'blue' && x.alive() && x.def.id !== 'hq');
      if (!u) { this.ui.toast('暂无可追踪单位', 'warn'); return; }
      this.followUnitBy(u);
    }
    this.ui.syncCameraButtons?.();
  }
  followUnitBy(u: Unit) {
    this.followUnit = u;
    this.selectUnits([u]);
    this.rig.onFollowLost = () => { this.followUnit = null; this.ui.toast('追踪目标已阵亡，回到沉浸视角（Tab 换一个）', 'warn'); this.ui.syncCameraButtons?.(); };
    this.rig.startFollow(() => {
      if (!u.alive()) return null;
      const cat = u.def.category;
      return {
        x: u.position.x, y: u.position.y, z: u.position.z,
        heading: u.group.rotation.y,
        camHeight: u.def.air ? 7 : cat === 'infantry' ? 3 : cat === 'structure' ? 9 : 6,
        dist: u.def.air ? 34 : cat === 'infantry' ? 13 : cat === 'structure' ? 30 : 21,
        air: !!u.def.air,
      };
    });
    this.ui.toast(`追踪 ${u.def.name}（C/Esc 退出 · Tab 切换 · Alt+拖环绕）`, 'good');
    this.ui.syncCameraButtons?.();
  }
  followNext() {
    const list = this.units.filter(x => x.team === 'blue' && x.alive() && x.def.id !== 'hq');
    if (!list.length) { this.ui.toast('暂无可追踪单位', 'warn'); return; }
    const i = this.followUnit ? list.indexOf(this.followUnit) : -1;
    this.followUnitBy(list[(i + 1) % list.length]);
  }
  gotoBattle() {
    if (this.rig.mode === 'battle') { this.rig.stopSpecial(); this.ui.toast('退出交战观战', 'good'); this.ui.syncCameraButtons?.(); return; }
    const now = this.elapsed;
    const recent = this.battleEvents.filter(e => now - e.at < 25);
    const engaged = this.units.filter(u => u.alive() && u.target && u.def.id !== 'hq');
    if (!recent.length && !engaged.length) { this.ui.toast('暂无交战热点，接触敌军后再按 B', 'warn'); return; }
    // 热点中心：最近事件加权 + 交战单位质心，provider 实时跟随交战中心移动
    this.rig.startBattle(() => {
      const ev = this.battleEvents.filter(e => this.elapsed - e.at < 20);
      const eng = this.units.filter(u => u.alive() && u.target && u.def.id !== 'hq');
      let x = 0, z = 0, w = 0;
      for (const e of ev) { const ew = e.kill ? 3 : 1; x += e.x * ew; z += e.z * ew; w += ew; }
      for (const u of eng) { x += u.position.x * 0.6; z += u.position.z * 0.6; w += 0.6; }
      return w > 0 ? { x: x / w, z: z / w } : null;
    });
    this.ui.toast('交战视角：低空观战热点（B/Esc 退出）', 'good');
    this.ui.syncCameraButtons?.();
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
      const done = this.deployBatch(this.selectedCard, p.x, p.z);
      if (done > 0) {
        this.clearPendingAim();
        if (!this.continuousDeploy) this.selectCard(null);
      }
      return; // 全部失败（非法区/点数不足）保留落点，可改点位置
    }
    this.clearPendingAim();
    if (p.kind === 'skill' && this.aimingCommander) this.fireCommander(this.aimingCommander, p.x, p.z);
    else if (p.kind === 'skill' && this.aimingSkill) this.fireSkill(this.aimingSkill, p.x, p.z);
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

  // ===== 画质调度接线 =====
  private tacticalCtx(): any {
    // 缓存复用：闭包捕获 this 恒有效，仅 supplyRadiusMul 是值字段需每帧刷新。
    // 旧版每帧新建 ctx 对象 + 约 10 个闭包，是稳态 GC 压力源之一。
    if (this.tacticalCtxCache) {
      this.tacticalCtxCache.supplyRadiusMul = this.command.supplyRadiusFactor();
      return this.tacticalCtxCache;
    }
    const ctx = {
      doctrine: this.command.doctrine,
      focus: this.command.focus,
      fieldHalf: FIELD_SIZE / 2,
      elapsed: this.elapsed,
      enemyHqFor: (team: Team) => this.units.find(u => u.def.id === 'hq' && u.team !== team) || null,
      breachedFor: (team: Team) => {
        const s = this.siege.states.find(st => st.team !== team);
        return !!s?.breached;
      },
      ownHqFor: (team: Team) => this.units.find(u => u.def.id === 'hq' && u.team === team) || null,
      enemyPhaseFor: (team: Team) => this.tactical.phase[team === 'blue' ? 'red' : 'blue'],
      spawnUnit: (defId: string, team: Team, x: number, z: number) => { const u = this.spawn(DEF_BY_ID[defId], team, x, z); this.onDeploy(u, true); },
      onTacticalEvent: (kind: string, x: number, z: number, team: Team, text?: string) => {
        if (text) this.ui.toast(text, team === 'blue' ? 'good' : 'warn');
        if (kind === 'cluster' || kind === 'counterBattery') {
          const p = new THREE.Vector3(x, this.terrain.heightAt(x, z) + 1, z);
          this.effects.explosion(p, 1.6, { ground: true, groundY: p.y - 1 });
          this.audio.play('explosion', this.camera.position.distanceTo(p));
        } else if (kind === 'emp') {
          this.effects.jamPulse(new THREE.Vector3(x, this.terrain.heightAt(x, z) + 2, z), 55, 0x7ab8ff);
        }
      },
      supplyPointsFor: (team: Team) => this.capture.supplyPoints(team),
      supplyRadiusMul: this.command.supplyRadiusFactor(),
      zonesFor: () => this.capture.zones.map(z => ({ id: z.id, name: z.name, x: z.x, z: z.z, owner: z.owner, progress: z.progress })),
      bridgePos: this.terrain.landmarks.bridge,
      scene: this.scene,
      heightAt: this.terrain.heightAt,
      onObjectiveReward: (team: Team, pts: number, text: string) => {
        this.credit[team] += pts;
        if (team === 'blue') { this.ui.toast(`支线目标完成 +${pts}：${text}`, 'good'); this.audio.playRadio?.('objective'); }
      },
      threatFor: (team: Team) => {
        const hq = this.units.find(u => u.def.id === 'hq' && u.team === team);
        if (!hq || !hq.alive()) return 0;
        let n = 0;
        for (const u of this.units) {
          if (u.team === team || !u.alive() || u.def.air || u.def.id === 'hq') continue;
          if (u.position.distanceTo(hq.position) < 150) n++;
        }
        return n;
      },
    };
    this.tacticalCtxCache = ctx;
    return ctx;
  }

  private refreshTechUi() {
    if (!this.ui) return;
    this.ui.renderTech(this.command.techState().map(t => ({
      id: t.id, name: t.label, desc: t.desc.replace('（需接线）', ''),
      cost: t.nextCost ?? undefined, level: t.level, maxLevel: t.maxLevel,
      disabled: t.nextCost == null || this.credit.blue < t.nextCost,
    })));
    this.ui.renderCommanderSkills(
      this.command.skillsState(this.elapsed, this.credit.blue).map(s => ({
        id: s.id, name: `${s.name} ${s.code}`, desc: s.desc, cost: s.cost,
        cdLeft: s.cdLeft, disabled: !s.ready,
      })), (id) => this.beginCommander(id));
    const obj = this.tactical.objectiveState();
    this.ui.renderObjectives(obj ? [{
      id: obj.kind,
      text: `${obj.text}（奖励 ◈${obj.reward} · ${Math.max(0, Math.ceil(obj.expiresIn))}s）`,
      progress: obj.target > 1 ? `${Math.floor(obj.progress)}/${obj.target}` : undefined,
    }] : [{ id: 'none', text: '等待新的支线目标…' }]);
  }

  private applyQualityState(s: QualityState) {
    if (!s) return;
    const pr = typeof s.pixelRatio === 'number' ? s.pixelRatio : this.renderer.getPixelRatio();
    const postfx = s.postfx;
    const shadows = s.shadows;
    const shadowSize = s.shadowMapSize;
    if (this.effects) (this.effects as any).particleScale = s.particleScale;
    const el = this.renderer.domElement.parentElement;
    if (Math.abs(pr - this.renderer.getPixelRatio()) > 0.001 && el) {
      this.renderer.setPixelRatio(pr);
      this.renderer.setSize(el.clientWidth, el.clientHeight);
      this.postfx.setSize(el.clientWidth, el.clientHeight);
    }
    if (postfx !== this.qualityState.postfx) this.postfx.setQuality(postfx);
    if (typeof shadows === 'boolean' && shadows !== this.qualityState.shadows) {
      this.renderer.shadowMap.enabled = shadows;
      if (this.sunLight) this.sunLight.castShadow = shadows;
      // 阴影开关切换需材质重编译
      this.scene.traverse(o => {
        const m = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
        if (Array.isArray(m)) m.forEach(x => { x.needsUpdate = true; });
        else if (m) m.needsUpdate = true;
      });
    }
    if (typeof shadowSize === 'number' && this.sunLight &&
        this.sunLight.shadow.mapSize.x !== shadowSize) {
      this.sunLight.shadow.mapSize.set(shadowSize, shadowSize);
      if (this.sunLight.shadow.map) { this.sunLight.shadow.map.dispose(); this.sunLight.shadow.map = null; }
    }
    this.qualityState = { pixelRatio: pr, postfx, shadows: !!shadows };
    this.ui?.syncQuality?.();
  }

  setQualityMode(mode: QualityMode) {
    this.qualityMode = mode;
    this.quality?.setMode(mode); // 持久化由调度器负责
    this.ui?.syncQuality?.();
  }
  getQualityMode(): string { return this.qualityMode; }
  getQualityInfo(): QualityInfo {
    const el = this.renderer.domElement.parentElement;
    const pr = this.renderer.getPixelRatio();
    const st = perfTuning.stats;
    return {
      mode: this.qualityMode,
      fps: Math.round(this.fpsEma),
      pixelRatio: pr,
      width: Math.round((el?.clientWidth || 0) * pr),
      height: Math.round((el?.clientHeight || 0) * pr),
      postfx: this.qualityState.postfx,
      shadows: this.qualityState.shadows,
      frameMs: Math.round(st.frameMs * 10) / 10,
      tier: st.tier,
      gpuTier: this.quality?.gpuTierEstimate ?? 1,
      drawCalls: st.drawCalls,
      triangles: st.triangles,
      postfxPasses: st.postfxPasses,
      activeParticles: st.activeParticles,
      shadowHz: perfTuning.shadowHz,
      gtaoScale: perfTuning.gtaoScale,
    };
  }

  // ===== 编队批量部署 =====
  setDeployQty(choice: DeployQtyChoice) {
    this.deployQtyChoice = choice;
    try { localStorage.setItem('war_deploy_qty', String(choice)); } catch {}
    this.ui?.syncDeployQty?.();
    if (this.pendingAim?.kind === 'deploy') this.refreshDeployAimLabel();
    this.updateDeployPreview();
  }

  /** 当前卡可负担数量（指挥点 + 人口上限双约束） */
  affordableCount(def: UnitDef): number {
    const cost = Math.max(1, this.unitCost(def));
    const byCredit = Math.floor(this.credit.blue / cost);
    const byCap = Math.max(0, this.unitCap - this.unitCount('blue'));
    return Math.max(0, Math.min(byCredit, byCap));
  }

  /** 本次请求数量（MAX = 可负担数，上限 BATCH_MAX） */
  requestedCount(def: UnitDef): number {
    if (this.deployQtyChoice === 'max') return Math.max(1, Math.min(BATCH_MAX, this.affordableCount(def)));
    return this.deployQtyChoice;
  }

  getDeployQtyInfo() {
    const def = this.selectedCard;
    if (!def) return null;
    const requested = this.requestedCount(def);
    const affordable = this.affordableCount(def);
    const deployable = Math.min(requested, affordable);
    return {
      choice: this.deployQtyChoice, requested, affordable, deployable,
      unitCost: this.unitCost(def), totalCost: this.unitCost(def) * deployable,
      credit: Math.floor(this.credit.blue), continuous: this.continuousDeploy,
    };
  }

  private formationSpacing(def: UnitDef): number {
    const base = def.category === 'infantry' ? 9
      : def.category === 'aircraft' ? 17
      : def.category === 'structure' ? 17
      : def.category === 'support' ? 13 : 15;
    return Math.max(base, def.scale * 5.5);
  }

  /** 编队阵型偏移（蓝军面向 -z 敌方）：步兵散兵线 / 车辆楔形 / 火炮横队 / 空军梯队 */
  private formationOffsets(def: UnitDef, count: number): { x: number; z: number }[] {
    const s = this.formationSpacing(def);
    const out: { x: number; z: number }[] = [];
    const isArtillery = def.range >= 200 || def.id === 'artillery' || def.id === 'mlrs' || def.id === 'missile_launcher';
    if (count <= 1) return [{ x: 0, z: 0 }];
    if (def.category === 'vehicle' && !isArtillery) {
      // 楔形：领队在前，两翼梯次后收
      out.push({ x: 0, z: -s * 0.7 });
      let row = 1;
      while (out.length < count) {
        out.push({ x: -row * s * 0.85, z: -s * 0.7 + row * s * 0.8 });
        if (out.length < count) out.push({ x: row * s * 0.85, z: -s * 0.7 + row * s * 0.8 });
        row++;
      }
      return out.slice(0, count);
    }
    if (def.category === 'aircraft') {
      // 梯队斜线
      for (let i = 0; i < count; i++) {
        const k = i - (count - 1) / 2;
        out.push({ x: k * s, z: Math.abs(k) * s * 0.45 });
      }
      return out;
    }
    // 散兵线 / 火炮横队 / 工事线：单排优先，超过 6 个双排交错
    const cols = count <= 6 ? count : Math.ceil(count / 2);
    for (let i = 0; i < count; i++) {
      const row = Math.floor(i / cols);
      const col = i % cols;
      const inRow = Math.min(cols, count - row * cols);
      out.push({
        x: (col - (inRow - 1) / 2) * s + (row % 2 ? s * 0.5 : 0),
        z: row * s * 0.85,
      });
    }
    return out;
  }

  /** 部署计划：全部落点 + 逐点合法性 + 可负担标记（非法/超额点预览标红、部署时跳过不扣费） */
  planDeploy(def: UnitDef, cx: number, cz: number, count = this.requestedCount(def)): DeployPlanPoint[] {
    const affordable = this.affordableCount(def);
    let budget = affordable;
    return this.formationOffsets(def, count).map(o => {
      const x = cx + o.x, z = cz + o.z;
      const legal = this.canDeployAt('blue', x, z);
      const afford = legal && budget > 0;
      if (afford) budget--;
      return { x, z, legal, affordable: afford };
    });
  }

  private planLine(def: UnitDef, x0: number, z0: number, x1: number, z1: number): DeployPlanPoint[] {
    const s = this.formationSpacing(def);
    const len = Math.hypot(x1 - x0, z1 - z0);
    const count = Math.max(1, Math.min(BATCH_MAX, Math.round(len / s) + 1));
    let budget = this.affordableCount(def);
    const pts: DeployPlanPoint[] = [];
    for (let i = 0; i < count; i++) {
      const k = count === 1 ? 0 : i / (count - 1);
      const x = x0 + (x1 - x0) * k, z = z0 + (z1 - z0) * k;
      const legal = this.canDeployAt('blue', x, z);
      const afford = legal && budget > 0;
      if (afford) budget--;
      pts.push({ x, z, legal, affordable: afford });
    }
    return pts;
  }

  /** 按计划批量部署：只放合法且可负担的点，逐个走 deploy()（PVP 逐个广播旧协议，不破坏旧端） */
  deployPlan(def: UnitDef, plan: DeployPlanPoint[]): number {
    let done = 0;
    for (const pt of plan) {
      if (!pt.legal || !pt.affordable) continue;
      if (this.deploy(def, pt.x, pt.z, 'blue')) done++;
    }
    if (done === 0) {
      const anyLegal = plan.some(p => p.legal);
      this.ui.toast(!anyLegal
        ? '此处不能部署（需己方半场/已占补给点）'
        : this.unitCount('blue') >= this.unitCap
          ? `部队已达上限（${this.unitCap}）`
          : `指挥点不足（单个需要 ${this.unitCost(def)}）`, 'warn');
    } else if (done < plan.length) {
      const skipped = plan.filter(p => !p.legal).length;
      this.ui.toast(`已部署 ${def.name} ×${done}` +
        (skipped ? `，${skipped} 个非法点已跳过` : '') +
        (done + skipped < plan.length ? '，指挥点不足已自动降数量' : ''), 'good');
    } else if (done > 1) {
      this.ui.toast(`编队部署完成：${def.name} ×${done}（◈${this.unitCost(def) * done}）`, 'good');
    }
    this.ui?.syncDeployQty?.();
    return done;
  }

  deployBatch(def: UnitDef, cx: number, cz: number): number {
    return this.deployPlan(def, this.planDeploy(def, cx, cz));
  }

  private refreshDeployAimLabel() {
    const p = this.pendingAim;
    if (!p || p.kind !== 'deploy' || !this.selectedCard) return;
    const plan = this.planDeploy(this.selectedCard, p.x, p.z);
    const ok = plan.filter(q => q.legal && q.affordable).length;
    const total = this.unitCost(this.selectedCard) * ok;
    this.ui.showAimConfirm(
      ok > 0
        ? `${this.selectedCard.name}编队 ×${ok}（总价 ◈${total}）落点已定，可拖动改中心`
        : '此处不能部署（需己方半场/已占补给点），请改点位置',
      ok > 1 ? `确认部署 ×${ok}` : '确认部署');
  }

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
    this.ui.syncDeployQty?.();
  }

  /** Esc 逐级取消：技能瞄准 → 进攻区域标定 → 部署卡 → 选中编队 */
  cancelCurrent(): boolean {
    if (this.rig.isSpecial) { this.followUnit = null; this.rig.stopSpecial(); this.ui.syncCameraButtons?.(); return true; }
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
    this.ui?.onBattleEvent?.('advance');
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
    this.refreshCameraMode();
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
    this.refreshCameraMode();
  }

  beginCommander(id: string) {
    if (this.gameOver || this.paused) return;
    const st = this.command.skillsState(this.elapsed, this.credit.blue).find(s => s.id === id);
    if (!st) return;
    if (st.cdLeft > 0) { this.ui.toast(`${st.name}冷却中（${Math.ceil(st.cdLeft)} 秒）`, 'warn'); return; }
    if (!st.affordable) { this.ui.toast(`指挥点不足（${st.name}需要 ${st.cost}）`, 'warn'); return; }
    if (!st.targeted) { this.fireCommander(id, 0, 0); return; }
    this.selectCard(null); this.cancelSkill();
    this.aimingCommander = id;
    this.clearPendingAim(); this.refreshTouchPan();
    this.refreshCameraMode();
    this.ui.toast(`${st.name}：点地图选落点`, 'good');
  }
  private fireCommander(id: string, x: number, z: number) {
    const r = this.command.useSkill(id as any, this.elapsed, this.credit.blue, x, z);
    this.aimingCommander = null; this.clearPendingAim(); this.refreshTouchPan(); this.refreshCameraMode();
    if (!r.ok || !r.request) { this.ui.toast(r.reason || '无法释放', 'warn'); return; }
    if (!this.spend('blue', r.cost)) { this.ui.toast('指挥点不足', 'warn'); return; }
    this.tactical.applyCommanderSkill(r.request, this.units, this.elapsed);
    this.battle.skillsUsed++; this.ui?.onBattleEvent?.('skill');
    this.audio.playRadio?.('skill');
    this.refreshTechUi();
  }

  private fireSkill(id: SkillId, x: number, z: number) {
    const def = SKILL_DEFS[id];
    if (!this.spend('blue', def.cost)) { this.ui.toast(`指挥点不足（需要 ${def.cost}）`, 'warn'); return; }
    this.skillCdUntil[id] = this.elapsed + def.cooldown;
    this.battle.skillsUsed++; this.ui?.onBattleEvent?.('skill');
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
      if (att > 0.05 && this.settings.shake) this.rig.shake(att * 1.2);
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
    if (this.deployDrag && this.deployDrag.id === e.pointerId) {
      const hit = this.groundHit();
      if (hit) { this.deployDrag.x1 = hit.x; this.deployDrag.z1 = hit.z; }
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
      this.deployDrag = null;
      if (this.boxEl) this.boxEl.style.display = 'none';
      return;
    }
    this.tapStart = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), type: e.pointerType };
    // PC 拖线部署：选卡后按住拖动拉线，松手沿线均布（点按仍是编队落点部署）
    if (this.selectedCard && e.pointerType !== 'touch' && !this.paused) {
      const hit = this.groundHit();
      if (hit) this.deployDrag = { id: e.pointerId, x0: hit.x, z0: hit.z, x1: hit.x, z1: hit.z, sx: e.clientX, sy: e.clientY };
    }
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
        if (this.selectedCard) { this.selectCard(null); return; } // 右键点按取消部署卡
        if (this.aimingSkill) { this.cancelSkill(); return; }
        const hit = this.groundHit();
        if (hit && this.selectedUnits.length) this.orderFormationMove(hit.x, hit.z);
      }
      return;
    }
    // 拖线部署完成：拖动距离足够才算拉线，否则落回点按编队部署
    if (this.deployDrag && this.deployDrag.id === e.pointerId) {
      const d = this.deployDrag;
      this.deployDrag = null;
      const screenDist = Math.hypot(e.clientX - d.sx, e.clientY - d.sy);
      const worldLen = Math.hypot(d.x1 - d.x0, d.z1 - d.z0);
      if (this.selectedCard && screenDist > 12 && worldLen > 6 && !this.gameOver && !this.paused) {
        this.tapStart = null;
        const done = this.deployPlan(this.selectedCard, this.planLine(this.selectedCard, d.x0, d.z0, d.x1, d.z1));
        if (done > 0 && !this.continuousDeploy && !e.shiftKey) this.selectCard(null);
        else this.updateDeployPreview();
        return;
      }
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
    if (this.deployDrag?.id === e.pointerId) this.deployDrag = null;
    if (this.boxState?.id === e.pointerId) this.boxState = null;
    if (this.boxEl) this.boxEl.style.display = 'none';
    this.rightDown = null;
  }

  private setPendingAimFromPointer() {
    const hit = this.groundHit();
    if (!hit) return;
    if (this.aimingCommander) {
      this.pendingAim = { kind: 'skill', x: hit.x, z: hit.z };
      this.ui.showAimConfirm('指挥官技能落点已定，可再点地图改位置', '确认释放');
    } else if (this.aimingSkill) {
      const def = SKILL_DEFS[this.aimingSkill];
      this.pendingAim = { kind: 'skill', x: hit.x, z: hit.z };
      this.ui.showAimConfirm(`${def.name}落点已定，可再点地图改位置`, '确认释放');
    } else if (this.command.placingFocus) {
      this.pendingAim = { kind: 'focus', x: hit.x, z: hit.z };
      this.ui.showAimConfirm('进攻区域已定，可再点地图改位置', '确认进攻');
    } else if (this.selectedCard) {
      this.pendingAim = { kind: 'deploy', x: hit.x, z: hit.z };
      this.refreshDeployAimLabel();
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
    if (this.aimingSkill || this.aimingCommander || this.command.placingFocus || this.selectedCard) {
      if (isTouch) { this.setPendingAimFromPointer(); return; }
      const hit = this.groundHit();
      if (!hit) return;
      if (this.aimingCommander) this.fireCommander(this.aimingCommander, hit.x, hit.z);
      else if (this.aimingSkill) this.fireSkill(this.aimingSkill, hit.x, hit.z);
      else if (this.command.placingFocus) this.applyFocusPoint(hit.x, hit.z);
      else if (this.selectedCard) {
        const done = this.deployBatch(this.selectedCard, hit.x, hit.z);
        if (done > 0 && !this.continuousDeploy && !shift) this.selectCard(null);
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
    const def = this.selectedCard;
    // 落点计划来源：拖线中=线均布；触屏已定中心=编队阵型；PC 悬停=编队阵型
    let plan: DeployPlanPoint[] | null = null;
    let cx = 0, cz = 0;
    if (this.deployDrag && Math.hypot(this.deployDrag.x1 - this.deployDrag.x0, this.deployDrag.z1 - this.deployDrag.z0) > 6) {
      plan = this.planLine(def, this.deployDrag.x0, this.deployDrag.z0, this.deployDrag.x1, this.deployDrag.z1);
      cx = (this.deployDrag.x0 + this.deployDrag.x1) / 2;
      cz = (this.deployDrag.z0 + this.deployDrag.z1) / 2;
    } else {
      const hit = this.pendingAim?.kind === 'deploy'
        ? { x: this.pendingAim.x, z: this.pendingAim.z }
        : this.groundHit();
      if (!hit) { if (this.deployPreview) this.deployPreview.visible = false; return; }
      cx = hit.x; cz = hit.z;
      plan = this.planDeploy(def, cx, cz);
    }
    if (!this.deployPreview || (this.deployPreview as any).defId !== def.id) {
      this.clearDeployPreview();
      const g = new THREE.Group();
      // 每点一个落点环 + 幽灵柱（池化 BATCH_MAX 个，按计划显隐/染色）
      for (let i = 0; i < BATCH_MAX; i++) {
        const ring = new THREE.Mesh(new THREE.RingGeometry(2.2, 2.5, 32),
          new THREE.MeshBasicMaterial({ color: 0x7fd08a, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false }));
        ring.rotation.x = -Math.PI / 2; ring.name = `pt-ring-${i}`; g.add(ring);
        const ghost = new THREE.Mesh(new THREE.CylinderGeometry(0.9, 0.9, 2.4, 8),
          new THREE.MeshBasicMaterial({ color: 0x7fd08a, transparent: true, opacity: 0.2, depthWrite: false }));
        ghost.name = `pt-ghost-${i}`; g.add(ghost);
      }
      if (def.range > 0) {
        const rangeRing = new THREE.Mesh(new THREE.RingGeometry(def.range - 0.7, def.range, 72),
          new THREE.MeshBasicMaterial({ color: 0xffd27a, transparent: true, opacity: 0.4, side: THREE.DoubleSide, depthWrite: false }));
        rangeRing.rotation.x = -Math.PI / 2; rangeRing.name = 'range-ring'; g.add(rangeRing);
        const rangeFill = new THREE.Mesh(new THREE.CircleGeometry(def.range, 72),
          new THREE.MeshBasicMaterial({ color: 0xffd27a, transparent: true, opacity: 0.045, depthWrite: false, side: THREE.DoubleSide }));
        rangeFill.rotation.x = -Math.PI / 2; rangeFill.name = 'range-fill'; g.add(rangeFill);
      }
      // 总价标签（canvas sprite，内容变化才重绘）
      const labelCanvas = document.createElement('canvas');
      labelCanvas.width = 512; labelCanvas.height = 96;
      const labelTex = new THREE.CanvasTexture(labelCanvas);
      const label = new THREE.Sprite(new THREE.SpriteMaterial({ map: labelTex, transparent: true, depthWrite: false }));
      label.scale.set(34, 6.4, 1); label.name = 'deploy-label';
      (label as any).canvas = labelCanvas; (label as any).tex = labelTex;
      g.add(label);
      (g as any).defId = def.id;
      this.deployPreview = g;
      this.scene.add(g);
      this.previewLabel = '';
    }
    const g = this.deployPreview;
    g.visible = true;
    let okCount = 0;
    for (let i = 0; i < BATCH_MAX; i++) {
      const ring = g.getObjectByName(`pt-ring-${i}`) as THREE.Mesh;
      const ghost = g.getObjectByName(`pt-ghost-${i}`) as THREE.Mesh;
      const pt = plan[i];
      if (!pt) { ring.visible = false; ghost.visible = false; continue; }
      const ok = pt.legal && pt.affordable;
      if (ok) okCount++;
      const y = this.terrain.heightAt(pt.x, pt.z);
      ring.visible = true; ghost.visible = true;
      ring.position.set(pt.x, y + 0.15, pt.z);
      ghost.position.set(pt.x, y + 1.2, pt.z);
      const color = ok ? 0x7fd08a : 0xff5a5a;
      (ring.material as THREE.MeshBasicMaterial).color.setHex(color);
      (ghost.material as THREE.MeshBasicMaterial).color.setHex(color);
    }
    const cy = this.terrain.heightAt(cx, cz);
    const rangeRing = g.getObjectByName('range-ring');
    if (rangeRing) rangeRing.position.set(cx, cy + 0.18, cz);
    const rangeFill = g.getObjectByName('range-fill');
    if (rangeFill) rangeFill.position.set(cx, cy + 0.1, cz);
    const label = g.getObjectByName('deploy-label') as THREE.Sprite;
    label.position.set(cx, cy + 9, cz);
    const total = this.unitCost(def) * okCount;
    const text = okCount > 0
      ? `${def.name} ×${okCount} · 总价 ◈${total}`
      : `${def.name} · 此处不可部署`;
    if (text !== this.previewLabel) {
      this.previewLabel = text;
      const canvas = (label as any).canvas as HTMLCanvasElement;
      const ctx = canvas.getContext('2d')!;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = 'rgba(8,12,10,0.82)';
      ctx.beginPath(); ctx.roundRect(56, 14, 400, 68, 10); ctx.fill();
      ctx.strokeStyle = okCount > 0 ? 'rgba(185,209,106,0.8)' : 'rgba(255,90,90,0.8)';
      ctx.lineWidth = 2; ctx.stroke();
      ctx.fillStyle = okCount > 0 ? '#e6f0d8' : '#ffb3ab';
      ctx.font = '700 34px "Noto Sans SC", sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(text, 256, 50);
      ((label as any).tex as THREE.CanvasTexture).needsUpdate = true;
    }
  }

  private clearDeployPreview() {
    if (this.deployPreview) {
      const label = this.deployPreview.getObjectByName('deploy-label') as any;
      label?.tex?.dispose?.();
      this.scene.remove(this.deployPreview);
      disposeGroup(this.deployPreview);
      this.deployPreview = null;
      this.previewLabel = '';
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
    this.applyHealthBar(u);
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
    if (u.team === 'blue' && !free) {
      this.stats.deployed++; this.meta.deployed++;
      if (this.meta.deployed >= 100) this.unlockAchievement('deployed_100');
      if (this.stats.deployed % 10 === 0) this.saveMeta();
      this.ui?.onBattleEvent?.('deploy');
    }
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
    this.battleEvents.push({ x: u.position.x, z: u.position.z, at: this.elapsed, kill: true });
    if (this.battleEvents.length > 60) this.battleEvents.shift();
    if (this.rig.mode !== 'battle' && this.rig.mode !== 'follow') {
      // 不抢镜头：仅提示可观战（节流由 toast 自身覆盖）
    }
    if (u.team === 'red') {
      this.kills.blue++;
      this.battle.killsByCat[u.def.category] = (this.battle.killsByCat[u.def.category] || 0) + 1;
      this.meta.kills++;
      if (u.def.category === 'vehicle') {
        this.meta.armorKills++;
        if (this.meta.armorKills >= 50) this.unlockAchievement('armor_50');
      }
      if (this.meta.kills >= 100) this.unlockAchievement('kills_100');
      if (by && by.team === 'blue') {
        const m = this.battle.mvpKills.get(by.id) || { name: by.def.name, code: by.def.code, kills: 0 };
        m.kills++; this.battle.mvpKills.set(by.id, m);
      }
      if (this.kills.blue % 10 === 0) this.saveMeta();
    } else {
      this.kills.red++;
      this.battle.lostByCat[u.def.category] = (this.battle.lostByCat[u.def.category] || 0) + 1;
      // 受击方向：击杀者相对相机目标的方位（屏幕红弧指示）
      const src = by?.position || u.position;
      const tgt = this.rig.target;
      const worldAng = Math.atan2(src.x - tgt.x, -(src.z - tgt.z));
      this.hitMarkers.push({ angle: worldAng + this.rig.heading(), at: performance.now() });
      if (this.hitMarkers.length > 6) this.hitMarkers.shift();
    }
    this.ui.killFeed(by, u);
  }

  // ===== 元进度 / 设置接口（UI 调用） =====
  saveMeta() { saveJson('war_meta', this.meta); }
  unlockAchievement(id: string) {
    if (this.meta.achievements[id]) return;
    this.meta.achievements[id] = Date.now();
    this.saveMeta();
    const def = ACHIEVEMENTS.find(a => a.id === id);
    if (def && this.ui) this.ui.achievementToast(def.name, def.desc, def.icon);
  }
  setSettings(patch: Partial<GameSettings>) {
    this.settings = { ...this.settings, ...patch };
    saveJson('war_settings', this.settings);
    for (const u of this.units) this.applyHealthBar(u);
  }
  setAudioVolume(patch: Partial<AudioVolume>) {
    this.audioVolume = { ...this.audioVolume, ...patch };
    saveJson('war_audio_volume', this.audioVolume);
    this.audio.setVolumes?.({ master: this.audioVolume.master, sfx: this.audioVolume.sfx, music: this.audioVolume.music });
  }
  private applyHealthBar(u: Unit) {
    u.group.traverse(o => { if (o.renderOrder === 20 || o.renderOrder === 21) o.visible = this.settings.healthBars; });
  }
  getIncomeRate(): number { return this.incomeRateBlue; }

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
    const captured = this.capture.ownedCount('blue');
    const score = Math.max(0, Math.round(this.kills.blue * 120 + captured * 800 +
      this.battle.objectivesDone * 500 + (win ? 3000 : 0) - this.kills.red * 60 - this.elapsed * 0.5));
    const rank = !win ? (score >= 2500 ? 'B' : 'C')
      : score >= 6500 && this.kills.red <= Math.max(2, this.kills.blue * 0.35) ? 'S'
      : score >= 4500 ? 'A' : score >= 3000 ? 'B' : 'C';
    const mvp = [...this.battle.mvpKills.values()].sort((a, b) => b.kills - a.kills)[0] || null;
    const report: BattleReport = {
      win, time: this.elapsed, killed: this.kills.blue, lost: this.kills.red,
      deployed: this.stats.deployed, score, rank,
      reason: win ? '敌方司令部防线崩溃并被我军进驻占领' : '己方司令部被敌军占领，防线失守',
      kdRatio: this.kills.red ? this.kills.blue / this.kills.red : this.kills.blue,
      objectivesDone: this.battle.objectivesDone, captures: this.battle.captures,
      skillsUsed: this.battle.skillsUsed,
      killsByCat: { ...this.battle.killsByCat }, lostByCat: { ...this.battle.lostByCat }, mvp,
    };
    // 元进度与成就结算
    this.meta.games++;
    if (win) {
      this.meta.wins++;
      this.unlockAchievement('first_win');
      if (this.meta.wins >= 10) this.unlockAchievement('wins_10');
      if (this.kills.red === 0) this.unlockAchievement('flawless');
      if (this.elapsed <= 480) this.unlockAchievement('blitz');
      if (this.mode === 'pve' && this.difficulty === 'elite') this.unlockAchievement('elite_win');
    }
    if (rank === 'S') this.unlockAchievement('rank_s');
    if (score > this.meta.bestScore) { this.meta.bestScore = score; this.meta.bestRank = rank; }
    this.saveMeta();
    this.ui.showResult(win, report);
    // 提交战绩到在线排行榜（PVE 胜利 / PVP 结束均提交）
    if (this.platform.isOnline()) {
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
    this.battle = this.freshBattle();
    this.hitMarkers = [];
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
    this.quality?.setViewport(el.clientWidth * el.clientHeight);
  }

  dispose() {
    this.disposed = true;
    this.running = false;
    // 英雄场景模型克隆体共享 ModelLoader 模板几何/材质：只摘除不 dispose，
    // 否则会毁掉模板，后续 Game 实例/单位克隆将拿到已释放资源
    if (this.heroScenery) {
      this.scene.remove(this.heroScenery);
      this.heroScenery = null;
    }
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
