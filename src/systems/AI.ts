// PVE 敌方 AI：资源管理、兵种搭配、分波进攻
import { Unit, SpawnOpts } from '../units/Unit';
import { DEF_BY_ID, Team, DEPLOYABLES, UnitDef } from '../units/types';

export type Difficulty = 'recruit' | 'veteran' | 'elite';

export interface AiDeps {
  team: Team;
  spawn: (def: UnitDef, team: Team, x: number, z: number, y?: number) => Unit;
  heightAt: (x: number, z: number) => number;
  fieldHalf: number;
  now: () => number;
  getCredit: (team: Team) => number;
  spendCredit: (team: Team, amount: number) => boolean;
  addCreditRate: (team: Team, amount: number) => void;
  getUnits: (team: Team) => Unit[];
  onDeploy: (u: Unit, free?: boolean) => void;
  // 战略据点：AI 早期分兵争夺（返回对方/中立据点坐标）
  getCaptureTargets?: () => { x:number; z:number }[];
  // 敌方 HQ 坐标与是否已突破防线：突破后全军突击占领
  getEnemyHq?: () => { x:number; z:number; breached:boolean } | null;
  // 己方 HQ 坐标：用于紧急防守时把新部队直接投到司令部周围
  getOwnHq?: () => { x:number; z:number } | null;
  // 敌方单位列表（用于判断司令部是否受威胁）
  getEnemyUnits?: () => { x:number; z:number }[];
  // 可选接线：敌方兵种构成（父级在 Game.ts 注入后，AI 才能真正出克制单位；
  // 未注入时仅按敌方地面密度/推进深度推断，见 composeWave）
  getEnemyComposition?: () => { id: string; category: string; air: boolean }[];
  // 可选接线：补给点归属计数（争夺优先级），未注入时用 getCaptureTargets 数量推断
  getCaptureState?: () => { own: number; enemy: number; neutral: number };
  // 可选接线：敌方完整单位（集火指挥车/补给卡车）；未注入时该行为关闭
  getEnemyUnitsFull?: () => Unit[];
  // 可选接线：老兵等级（Tactical.veterancyOf）；未注入时按造价判断贵重单位
  getVeterancy?: (u: Unit) => number;
  // 可选接线：己方已占补给点坐标（占点布防投放点）；未注入时布防在 HQ 前沿
  getOwnCapturePoints?: () => { x: number; z: number }[];
}

// 难度差异不只是钱：新兵反应慢、无侧翼/预备队、构成随机；
// 精英反应快、会侧翼包抄+保留预备队反冲击+针对构成出克制，经济只略高。
const DIFF = {
  recruit: { income: 11, cap: 30, interval: 3.6, aggression: 0.45, flank: false, reserve: false, counter: 0.25, saveForHeavy: 0 },
  veteran: { income: 16, cap: 40, interval: 2.6, aggression: 0.75, flank: true,  reserve: true,  counter: 0.65, saveForHeavy: 180 },
  elite:   { income: 19, cap: 42, interval: 2.0, aggression: 1.0,  flank: true,  reserve: true,  counter: 1.0,  saveForHeavy: 260 },
};

type WaveKind = 'screen' | 'preparation' | 'assault' | 'exploitation' | 'reserve' | 'counter';
const WAVE_CYCLE: WaveKind[] = ['screen', 'preparation', 'assault', 'assault', 'exploitation', 'preparation', 'assault', 'reserve'];

export class AiCommander {
  private d: AiDeps;
  private diff: typeof DIFF[Difficulty];
  private nextWave = 4;
  private waveIndex = 0;
  private flankSide = 1;
  private lastThreat = 0;
  private reserveHeld = 0;
  private rng: () => number;
  private active = false;
  // 佯攻：侦察幕/纵深波先在一翼造势，下一波突击打另一翼
  private feintSide = 1;
  private feintArmed = false;
  private lastOwnZones = 0;
  private garrisonCdUntil = 0;
  private microAt = 0;

  constructor(deps: AiDeps, difficulty: Difficulty, seed = 99) {
    this.d = deps;
    this.diff = DIFF[difficulty];
    this.rng = this.makeRng(seed);
  }

  private makeRng(seed: number) {
    let a = seed >>> 0;
    return () => { a = (a * 1664525 + 1013904223) >>> 0; return a / 4294967296; };
  }

  start() { this.active = true; this.nextWave = this.d.now() + 6; }
  stop() { this.active = false; }

  update(dt: number, now: number) {
    if (!this.active) return;
    // 逆风动员：己方单位明显少于敌方地面单位时收入小幅提升（上限 +35%），
    // 优势方不额外加速——克制滚雪球而非橡皮筋翻盘
    const own = this.d.getUnits(this.d.team);
    const enemyGround = this.d.getEnemyUnits?.() || [];
    const behind = enemyGround.length > 0
      ? Math.min(0.35, Math.max(0, enemyGround.length / Math.max(4, own.length) - 1) * 0.3) : 0;
    this.d.addCreditRate(this.d.team, this.diff.income * (1 + behind));
    if (now >= this.microAt) { this.microAt = now + 2.5; this.microManage(now); }

    if (now < this.nextWave) return;
    this.nextWave = now + this.diff.interval * (1.0 + this.rng() * 0.35);

    const credit = this.d.getCredit(this.d.team);
    if (credit < 40) return;
    if (own.length >= this.diff.cap) return;

    const half = this.d.fieldHalf;
    const ownHq = this.d.getOwnHq?.();
    const threat = ownHq
      ? enemyGround.filter(e => Math.hypot(e.x - ownHq.x, e.z - ownHq.z) < 150).length
      : 0;
    const defending = threat >= 2;
    const enemyHq = this.d.getEnemyHq?.();
    // 波次类型：受威胁→反冲击预备队；防线已破→纵深追击；否则按梯队循环
    let kind: WaveKind = WAVE_CYCLE[this.waveIndex % WAVE_CYCLE.length];
    if (defending) kind = 'counter';
    else if (enemyHq?.breached) kind = 'exploitation';
    else if (kind === 'reserve' && !this.diff.reserve) kind = 'assault';
    // 攒钱出重型：老兵/精英在突击波前若资金接近重坦门槛且场面不急，跳过一轮
    if (kind === 'assault' && this.diff.saveForHeavy > 0 && !defending
        && credit > this.diff.saveForHeavy && credit < 480 && own.length > 14 && this.rng() < 0.5) {
      this.waveIndex++;
      return;
    }

    // 占点布防：新占补给点后在据点投放碉堡/防空/布雷组合固守（冷却防刷）
    const capState = this.d.getCaptureState?.();
    if (capState && capState.own > this.lastOwnZones && now >= this.garrisonCdUntil
        && credit > 420 && own.length < this.diff.cap - 3) {
      this.garrisonCdUntil = now + 75;
      this.deployGarrison(now);
    }
    if (capState) this.lastOwnZones = capState.own;

    const wave = this.composeWave(credit, kind, own, enemyGround);
    const targets = this.d.getCaptureTargets?.() || [];
    // 补给点争夺：优先最近（对红方即 z 最大/最靠前）的非己方据点
    const capTarget = targets.length
      ? [...targets].sort((a, b) => b.z - a.z)[0] : null;
    if (kind === 'screen' || kind === 'exploitation') {
      this.feintSide = this.rng() < 0.5 ? -1 : 1;
      this.feintArmed = this.diff.flank;
      this.flankSide = this.feintSide; // 造势波次去佯攻翼
    } else if (kind === 'assault') {
      // 主攻打佯攻的反侧；无佯攻时沿用交替侧翼
      this.flankSide = this.feintArmed ? -this.feintSide : -this.flankSide;
      this.feintArmed = false;
    }

    for (const def of wave) {
      if (!this.d.spendCredit(this.d.team, def.cost)) break;
      let x = 0, z = -160, hold = 0;
      const jitter = () => (this.rng() - 0.5) * 36;
      if (kind === 'counter' && ownHq) {
        // 反冲击：投在包围圈外侧两翼，形成钳形而非挤进火力圈
        const side = this.rng() < 0.5 ? -1 : 1;
        x = ownHq.x + side * (86 + this.rng() * 60);
        z = ownHq.z + 44 + this.rng() * 40;
        hold = 2.5;
      } else if (kind === 'reserve' && ownHq) {
        // 预备队在司令部后方集结待命，hold 到期后由战术系统接管推进
        x = ownHq.x + jitter() * 1.6;
        z = ownHq.z - 34 - this.rng() * 26;
        hold = 13;
        this.reserveHeld++;
      } else if (kind === 'preparation') {
        // 炮火准备梯队：炮兵/导弹/电子战在大后方展开，防空伴随
        x = jitter() * 3.2;
        z = -(196 + this.rng() * 52);
        hold = 9;
      } else if (kind === 'screen') {
        // 侦察幕：前出到补给点方向抢点/探路
        x = capTarget ? capTarget.x + jitter() : jitter() * 4;
        z = capTarget ? Math.min(-46, capTarget.z - 56) : -(96 + this.rng() * 30);
        hold = 5;
      } else if (kind === 'exploitation') {
        // 纵深追击：快速单位沿侧翼走廊前出
        const side = this.diff.flank ? this.flankSide : (this.rng() < 0.5 ? -1 : 1);
        x = side * (half * 0.52 + this.rng() * 50);
        z = -(70 + this.rng() * 44);
        hold = 3.5;
      } else {
        // 突击梯队：主攻方向偏置一侧（侧翼包抄），步兵装甲同波次协同
        const bias = this.diff.flank ? this.flankSide * half * 0.34 : 0;
        x = bias + jitter() * 2.6;
        z = -(112 + this.rng() * 58);
        hold = 2;
      }
      // 新兵种站位修正（红方朝 +z 进攻，后方为 -z）：支援车辆靠后伴随，
      // 迫击炮在步兵纵深，布雷车回防时前出到 HQ 前沿布雷
      if (def.id === 'supply_truck' || def.id === 'command') z -= 46;
      else if (def.id === 'mortar' || def.id === 'tos') z -= 24;
      else if (def.id === 'minelayer' && kind === 'counter' && ownHq) z = ownHq.z + 78;
      x = Math.max(-half + 14, Math.min(half - 14, x));
      z = Math.max(-half + 14, Math.min(half - 14, z));
      const u = this.d.spawn(def, this.d.team, x, z);
      this.d.onDeploy(u, true);
      if (hold > 0 && def.speed > 0) {
        // 集结待命：短暂保护不被战术布局立刻拉走，形成梯队而非一窝蜂
        u.moveGoal = u.position.clone();
        u.orderKind = 'doctrine';
        u.manualUntil = now + hold;
      }
    }
    this.lastThreat = threat;
    this.waveIndex++;
  }

  // 微操（2.5 秒节流）：集火高价值目标、残血老兵/贵重单位后撤保存
  private microManage(now: number) {
    const own = this.d.getUnits(this.d.team);
    const ownHq = this.d.getOwnHq?.();
    // 老兵/贵重单位残血后撤：回 HQ 附近整补，不白送经验与造价
    if (ownHq) {
      for (const u of own) {
        if (u.def.speed <= 0 || u.def.air || u.def.id === 'hq') continue;
        const vet = this.d.getVeterancy?.(u) ?? 0;
        const precious = vet >= 2 || u.def.cost >= 320;
        if (precious && u.hp < u.maxHp * (vet >= 2 ? 0.38 : 0.26)
            && now >= u.manualUntil) {
          u.moveGoal = u.position.clone(); u.moveGoal.x = ownHq.x + (u.id % 5 - 2) * 14; u.moveGoal.z = ownHq.z + 30;
          u.assaultMode = false; u.siegeTarget = null;
          u.orderKind = 'retreat'; u.manualUntil = now + 9;
        }
      }
    }
    // 集火指挥车/补给卡车/雷达：抽调邻近机动单位猎杀（精英全开，老兵半开）
    const enemies = this.d.getEnemyUnitsFull?.();
    if (!enemies || this.diff.counter < 0.5) return;
    const hv = enemies.filter(e => e.alive()
      && (e.def.auraKind === 'command' || e.def.auraKind === 'supply' || e.def.id === 'radar'));
    for (const target of hv.slice(0, 2)) {
      const hunters = own
        .filter(u => u.def.speed > 0 && u.def.damage > 0 && !u.def.air
          && u.def.category === 'vehicle' && now >= u.manualUntil)
        .sort((a, b) => a.position.distanceTo(target.position) - b.position.distanceTo(target.position))
        .slice(0, 3);
      for (const h of hunters) {
        if (h.position.distanceTo(target.position) > 260) continue;
        h.target = target;
        h.moveGoal = target.position.clone();
        h.assaultMode = true;
        h.orderKind = 'attackMove';
        h.manualUntil = now + 7;
      }
    }
  }

  // 占点布防包：碉堡+防空+布雷车投在新占据点（无坐标接线时 HQ 前沿）
  private deployGarrison(now: number) {
    const pts = this.d.getOwnCapturePoints?.() ?? [];
    const ownHq = this.d.getOwnHq?.();
    const at = pts.length ? pts[pts.length - 1]
      : ownHq ? { x: ownHq.x, z: ownHq.z + 92 } : { x: 0, z: -60 };
    const pack = ['bunker', 'aa_vehicle', 'minelayer'];
    for (const id of pack) {
      const def = DEF_BY_ID[id];
      if (!def || !this.d.spendCredit(this.d.team, def.cost)) continue;
      const a = this.rng() * Math.PI * 2;
      const half = this.d.fieldHalf - 14;
      const u = this.d.spawn(def, this.d.team,
        Math.max(-half, Math.min(half, at.x + Math.cos(a) * 18)),
        Math.max(-half, Math.min(half, at.z + Math.sin(a) * 18)));
      this.d.onDeploy(u, true);
      if (def.speed > 0) { u.moveGoal = u.position.clone(); u.manualUntil = now + 20; }
    }
  }

  private composeWave(credit: number, kind: WaveKind, own: Unit[],
      enemyGround: { x: number; z: number }[]): UnitDef[] {
    const w: UnitDef[] = [];
    const r = this.rng;
    const stage = this.waveIndex;
    const pick = (id: string) => DEF_BY_ID[id];
    const add = (id: string, n = 1) => {
      const def = pick(id);
      if (def) for (let i = 0; i < n; i++) w.push(def);
    };
    const ownCount = (pred: (u: Unit) => boolean) => own.filter(pred).length;

    // ===== 针对构成出克制（有接线时精确，无接线时按密度/深度推断）=====
    const comp = this.d.getEnemyComposition?.();
    let enemyArmor = 0, enemyAir = 0, enemyInf = 0, enemyArty = 0;
    if (comp && comp.length) {
      for (const e of comp) {
        if (e.air) enemyAir++;
        else if (e.category === 'vehicle') enemyArmor++;
        else if (e.category === 'infantry') enemyInf++;
        if (e.id === 'artillery' || e.id === 'mlrs' || e.id === 'missile_launcher') enemyArty++;
      }
    } else {
      // 推断：敌方地面单位多且深入（z 大）→ 装甲突击概率高；集群密集 → 炮兵价值高
      const deep = enemyGround.filter(e => e.z < -90).length;
      enemyArmor = Math.round(deep * 0.55);
      enemyInf = Math.max(0, enemyGround.length - enemyArmor);
    }
    const clustered = enemyGround.some(e =>
      enemyGround.filter(o => Math.hypot(o.x - e.x, o.z - e.z) < 42).length >= 5);
    const counterRoll = () => r() < this.diff.counter;

    if (kind === 'screen') {
      // 侦察幕：侦察车前出指示 + 无人机 + 步兵抢点，巡飞弹猎杀软目标
      add('recon'); add('drone'); add('rifle', 2);
      if (stage > 1) add('sniper');
      if (stage > 2 && r() < 0.5) add('loitering');
      if (enemyArmor >= 3 && counterRoll()) add('at');
    } else if (kind === 'preparation') {
      // 炮火准备：曲射火力（含迫击炮/TOS 温压）+ 电子战 + 防空 + 侦察指示 + 补给伴随
      add(r() < 0.55 ? 'artillery' : 'mlrs', stage > 3 && r() < 0.5 ? 2 : 1);
      add('mortar', stage > 2 ? 2 : 1);
      if (stage >= 5 && r() < 0.4) add('tos');
      if (stage >= 3) add('ew_vehicle');
      if (stage >= 5 && r() < 0.45) add('missile_launcher');
      add('aa_vehicle');
      if (ownCount(u => u.def.id === 'drone') === 0) add('drone');
      if (ownCount(u => u.def.id === 'supply_truck') === 0) add('supply_truck');
      add('rifle', 1);
    } else if (kind === 'counter') {
      // 反冲击：布雷车前出布雷迟滞 + 迫击炮压制 + 反坦克 + 主战坦克稳住司令部
      add('minelayer'); add('mortar');
      add('at', enemyArmor >= 3 ? 3 : 2);
      add('tank_mbt'); add('rifle', 2); add('engineer');
      if (enemyAir >= 2 && counterRoll()) add('aa_vehicle');
      if (r() < 0.5) add('bunker');
    } else if (kind === 'reserve') {
      // 预备队：装甲 + 步战车 + 补给/指挥伴随，集结后整建制投入
      add('tank_mbt'); add('ifv'); add('rifle', 2); add('engineer');
      if (ownCount(u => u.def.id === 'supply_truck') < 2) add('supply_truck');
      if (stage >= 5 && ownCount(u => u.def.id === 'command') === 0) add('command');
      if (stage >= 4 && r() < 0.4) add('tank_heavy');
    } else if (kind === 'exploitation') {
      add('tank_light', 2); add('recon'); add('heli');
      if (stage > 2 && r() < 0.6) add('loitering');
      if (enemyAir >= 2 && counterRoll()) add('fighter');
      else if (stage >= 5 && r() < 0.4) add('bomber');
      add('smg', 2);
    } else {
      // 突击梯队：步坦协同成建制（步兵+IFV+坦克+迫击炮+工兵+补给伴随+伴随防空）
      add('rifle', 2); add('smg', 1);
      if (enemyArmor >= 3 && counterRoll()) add('at', 2); else add('at', 1);
      add(r() < 0.65 ? 'ifv' : 'apc');
      add(stage >= 2 && r() < 0.75 ? 'tank_mbt' : 'tank_light');
      if (stage >= 4 && credit > 620 && r() < 0.45) add('tank_heavy');
      add('mortar');
      add('engineer');
      // 护送补给：突击集群带补给卡车维持后勤，指挥车后期坐镇
      if (stage >= 3 && ownCount(u => u.def.id === 'supply_truck') < 2 && r() < 0.65) add('supply_truck');
      if (stage >= 7 && ownCount(u => u.def.id === 'command') === 0 && r() < 0.5) add('command');
      if (enemyAir >= 1 && counterRoll()) add('aa_inf');
      if (clustered && counterRoll()) add('mlrs');
      if (enemyArty >= 2 && counterRoll()) { add('sniper'); add('loitering'); }
      if (enemyInf >= 8 && counterRoll()) add('heli');
    }
    // 新兵构成噪声：随机换掉一个单位，体现指挥失误
    if (this.diff.counter < 0.4 && w.length > 2 && r() < 0.35) {
      w[Math.floor(r() * w.length)] = pick(['rifle', 'smg', 'apc'][Math.floor(r() * 3)]);
    }
    // 按预算裁剪：保留梯队骨架（前 4 个优先），其余按顺序取舍
    let sum = 0;
    const out: UnitDef[] = [];
    for (const def of w) {
      if (sum + def.cost <= credit * 0.92) { out.push(def); sum += def.cost; }
    }
    return out.length ? out : [pick('rifle')];
  }
}
