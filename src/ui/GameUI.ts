// UI 系统：菜单、HUD、兵种卡片、小地图、选中面板、提示、结算
import { roleMeta, statBar } from '../units/roles';
import { PHASE_LABEL } from '../systems/Tactical';
import { Game, SKILL_DEFS, SkillId, DeployQtyChoice, ACHIEVEMENTS, BattleReport } from '../core/Game';
import type { QualityMode } from '../core/Quality';
import { DEPLOYABLES, CATEGORY_LABEL, Category, UnitDef, DEF_BY_ID, TEAM_COLOR_CSS } from '../units/types';
import { Difficulty } from '../systems/AI';
import { Doctrine } from '../systems/Command';

export interface TechItem { id: string; name: string; desc?: string; cost?: number; level?: number; maxLevel?: number; disabled?: boolean; }
export interface ObjectiveItem { id: string; text: string; done?: boolean; progress?: string; }

const QUALITY_OPTIONS: { mode: QualityMode; label: string }[] = [
  { mode: 'auto' as QualityMode, label: '自动' },
  { mode: 'clarity' as QualityMode, label: '清晰优先' },
  { mode: 'balanced' as QualityMode, label: '均衡' },
  { mode: 'smooth' as QualityMode, label: '流畅优先' },
];

/** 画质选项区块（菜单/暂停/指挥面板共用）：按钮 data-quality + .quality-info 显示 FPS/分辨率 */
export function qualityBlockHtml(): string {
  return `<div class="quality-block">
    <div class="quality-row" role="group" aria-label="画质">
      <span class="quality-label">画质</span>
      ${QUALITY_OPTIONS.map(o => `<button class="quality-btn" data-quality="${o.mode}">${o.label}</button>`).join('')}
    </div>
    <div class="quality-info">— FPS</div>
  </div>`;
}


/** 设置区块：音量滑杆（主/音效/音乐）+ 震屏/血条开关；事件委托统一处理 */
export function settingsBlockHtml(): string {
  const row = (k: string, label: string) =>
    `<label class="set-row"><span>${label}</span><input type="range" min="0" max="100" data-vol="${k}"><b data-vol-val="${k}">80</b></label>`;
  return `<div class="settings-block">
    ${row('master', '主音量')}${row('sfx', '音效')}${row('music', '音乐')}
    <div class="set-toggles">
      <button class="set-toggle" data-setting="shake">镜头震动</button>
      <button class="set-toggle" data-setting="healthBars">单位血条</button>
    </div>
  </div>`;
}
export interface ReinforcementChoice { id: string; name: string; desc?: string; icon?: string; }
export interface CommanderSkillItem { id: string; name: string; desc?: string; cost?: number; cdLeft?: number; disabled?: boolean; }

export class GameUI {
  /** 科技升级回调钩子（父级整合时赋值；未赋值时走 game.onTechUpgrade，再未接则占位提示） */
  onTechUpgrade?: (id: string) => void;
  private game: Game;
  private root: HTMLElement;
  private hud!: HTMLElement;
  private blueHp!: HTMLElement;
  private redHp!: HTMLElement;
  private creditEl!: HTMLElement;
  private timeEl!: HTMLElement;
  private killEl!: HTMLElement;
  private lossEl!: HTMLElement;
  private countEl!: HTMLElement;
  private cardBar!: HTMLElement;
  private cardInfo!: HTMLElement;
  private selPanel!: HTMLElement;
  private toastEl!: HTMLElement;
  private mapCanvas!: HTMLCanvasElement;
  private mapCtx!: CanvasRenderingContext2D;
  private resultEl!: HTMLElement;
  private pauseEl!: HTMLElement;
  private activeCat: Category = 'infantry';
  private mapT = 0;
  private capT = 0;
  private toastTimers: number[] = [];
  private coarse = typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;
  private returnedToMenu = false;
  private closeDrawer: () => void = () => {};
  private tutStep = -1; // -1 未启动/已完成
  private hintAt: Record<string, number> = {};
  private onReinforcePick: ((id: string) => void) | null = null;
  private onCommanderSkill: ((id: string) => void) | null = null;
  private setCardCollapsed: (v: boolean) => void = () => {};

  constructor(game: Game) {
    this.game = game;
    this.root = game.renderer.domElement.parentElement!;
    this.build();
  }

  // UI 在 Game 构造 HQ 之后创建，此处仅建 DOM
  private build() {
    const menu = this.buildMenu();
    this.root.appendChild(menu);

    const hud = document.createElement('div');
    hud.className = 'hud';
    hud.style.display = 'none';
    hud.innerHTML = `
      <div id="topbar">
        <div class="top-left">
          <div class="brand-mini"><span class="brand-mark">WAR-01</span> <span>战争沙盘</span> <span style="color:#6f7d6d;font-size:11px">/ GOD OF WAR</span></div>
          <div class="vs-badge" id="mode-badge">模式</div><div class="vs-badge weather-chip" id="weather-chip" style="display:none"></div>
        </div>
        <div class="top-right">
          <div class="vs-badge phase-chip" id="phase-badge">阶段 —</div>
          <div class="stat"><span class="l">指挥点 <em id="income-rate">+0/s</em></span><span class="v credit-num" id="credit">0</span></div>
          <div class="stat stat-war"><span class="l">击毁</span><span class="v" id="kill">0</span></div>
          <div class="stat stat-war stat-loss"><span class="l">损失</span><span class="v" id="loss">0</span></div>
          <div class="stat"><span class="l">作战时长</span><span class="v" id="time">00:00</span></div>
          <div class="speed-group" role="group" aria-label="游戏速度">
            <button class="speed-btn active" data-speed="1" title="正常速度">1×</button>
            <button class="speed-btn" data-speed="2" title="两倍速度">2×</button>
          </div>
          <button class="icon-btn" id="btn-pause" title="暂停/继续 (空格)">❚❚</button>
          <button class="icon-btn" id="btn-help" title="操作帮助">?</button>
        </div>
      </div>

      <div id="killfeed"></div>

      <div id="leftpanel">
        <div class="pnl corner panel">
          <div class="pnl-title"><span>基地完整度</span><b id="count">0 单位</b></div>
          <div class="hq-line"><span>蓝军 HQ</span><b id="hp-blue-txt">100%</b></div>
          <div class="bar"><i id="hp-blue" style="width:100%"></i></div>
          <div class="hq-line"><span>红军 HQ</span><b id="hp-red-txt">100%</b></div>
          <div class="bar red"><i id="hp-red" style="width:100%"></i></div>
        </div>
        <div class="pnl corner panel">
          <div class="pnl-title"><span>战役态势</span></div>
          <div class="cmp">
            <div class="cmp-row">
              <span class="cmp-t blue">蓝</span>
              <div class="cmp-bar"><i id="cmp-b" class="b"></i><i id="cmp-r" class="r"></i></div>
              <span class="cmp-t red">红</span>
            </div>
            <div class="cmp-phase"><b id="cmp-pb" class="blue">—</b><span>阶段</span><b id="cmp-pr" class="red">—</b></div>
          </div>
          <div class="pnl-title" style="margin-top:10px"><span>作战目标 · 攻坚战</span></div>
          <ul class="obj-list">
            <li id="obj1">部署兵力，争夺补给点获取收入</li>
            <li id="obj2">集中火力打崩敌方司令部防线</li>
            <li id="obj3">派部队进驻敌方 HQ 争夺圈完成占领</li>
          </ul>
          <div class="siege-status" id="siege-status">敌军司令部：防线完好 100%</div>
        </div>
      </div>

      <div id="rightpanel">
        <div class="pnl corner panel" id="minimap-wrap">
          <div class="pnl-title"><span>战术地图</span><span class="map-tools"><b>◉ LIVE</b><button class="btn-mini" id="btn-map-size" title="放大/缩小小地图">⤢</button></span></div>
          <div id="minimap"><canvas width="380" height="380"></canvas><span class="map-north">N ↑</span><span class="map-scale"><i></i>0 — 200m</span></div>
          <div class="map-legend"><span><i class="lg blue"></i>我军</span><span><i class="lg red"></i>敌军</span><span><i class="lg gold"></i>争夺</span><span><i class="lg gray"></i>烟幕</span><span>HQ 攻坚圈</span></div>
        </div>
        <div class="pnl corner panel" id="camera-panel">
          <div class="pnl-title"><span>视角</span></div>
          <div class="ctrl-grid">
            <button class="btn" data-cam="overview">全局</button>
            <button class="btn" data-cam="blue">蓝军</button>
            <button class="btn" data-cam="red">红军</button>
            <button class="btn" data-cam="tactical">战术</button>
            <button class="btn" id="cam-mode">指挥 V</button>
            <button class="btn" id="cam-follow">追踪 C</button>
            <button class="btn" id="cam-battle">交战 B</button>
            <button class="btn" id="cam-next">下一单位 Tab</button>
          </div>
          <div class="hint" style="margin-top:8px">沉浸低视角 · V 指挥 · C 追踪 · B 交战 · Tab 换单位 · 双击单位追踪 · 部署自动升高</div>
        </div>
      </div>

      <div id="selpanel" class="panel corner"></div>
      <div id="toast"></div>
      <div class="card-info" id="card-info"></div>
      <div id="cmdpanel" class="panel corner">
        <div class="cmd-sec" id="doctrine-panel">
          <div class="cmd-sec-t"><span>战术预案</span><b id="doc-label">全线进攻</b></div>
          <div class="doctrine-row" id="doctrine-row">
            <button class="doc-btn active" data-doc="assault"><span class="di">▲</span>全线进攻<kbd>1</kbd></button>
            <button class="doc-btn" data-doc="breakthrough"><span class="di">◎</span>重点突破<kbd>2</kbd></button>
            <button class="doc-btn" data-doc="defend"><span class="di">■</span>固守防御<kbd>3</kbd></button>
          </div>
          <button class="focus-btn" id="btn-focus">◎ 指定进攻区域</button>
        </div>
        <div class="cmd-sec" id="alloc-panel">
          <div class="cmd-sec-t"><span>资源调配</span><b>工业/军费/科技</b></div>
          <div class="alloc-row"><span class="al">工业</span><input type="range" id="alloc-industry" min="0" max="100" value="34"><span class="av" id="val-industry">34</span></div>
          <div class="alloc-row"><span class="al">军费</span><input type="range" id="alloc-finance" min="0" max="100" value="33"><span class="av" id="val-finance">33</span></div>
          <div class="alloc-row"><span class="al">科技</span><input type="range" id="alloc-tech" min="0" max="100" value="33"><span class="av" id="val-tech">33</span></div>
          <div class="alloc-eff" id="alloc-eff"></div>
        </div>
        <div class="cmd-sec" id="tech-panel">
          <div class="cmd-sec-t"><span>科技升级</span><b>TECH</b></div>
          <div class="tech-list" id="tech-list"></div>
        </div>
        <div class="cmd-sec" id="objectives-panel">
          <div class="cmd-sec-t"><span>作战目标</span><b>OBJECTIVES</b></div>
          <ul class="obj-list objectives-list" id="objectives-list">
            <li>争夺补给点，积累指挥点</li>
            <li>打崩敌方司令部防线</li>
            <li>进驻敌方 HQ 争夺圈完成占领</li>
          </ul>
        </div>
        <div class="cmd-sec" id="commander-panel">
          <div class="cmd-sec-t"><span>指挥官技能</span><b>COMMANDER</b></div>
          <div class="tech-list" id="commander-list"><div class="hint">指挥官技能待命</div></div>
        </div>
        <div class="cmd-sec" id="quality-panel">
          <div class="cmd-sec-t"><span>画质设置</span><b>QUALITY</b></div>
          ${qualityBlockHtml()}
        </div>
        <div class="cmd-sec" id="cap-panel">
          <div class="cmd-sec-t"><span>战区补给点</span><b id="cap-count">0 / 5</b></div>
          <div class="cap-list" id="cap-list"></div>
          <div class="strat-row">
            <div class="strat-bar"><i id="strat-fill" style="width:0%"></i></div>
            <div class="strat-txt" id="strat-txt">控制多数据点赢取战略胜利</div>
          </div>
        </div>
      </div>
      <div id="skillbar" class="panel corner">
        <div class="skill-title">战术支援</div>
        ${(['artillery','smoke','airstrike'] as SkillId[]).map((id, i) => {
          const d = SKILL_DEFS[id];
          return `<button class="skill-btn" data-skill="${id}" title="${d.desc}">
            <span class="sk-code">${d.code}</span><span class="sk-name">${d.name}</span>
            <span class="sk-cost">◈${d.cost}</span><kbd>${'ZXC'[i]}</kbd>
            <span class="sk-cd"></span></button>`;
        }).join('')}
      </div>
      <div id="orderbar" class="panel corner">
        <div class="order-title"><span>编队指令</span><b id="sel-count">未选中 · 指令作用于全军</b><button id="order-toggle" aria-expanded="true">收起</button></div>
        <div class="order-grid">
          <button class="order-btn" data-order="advance">进攻推进<kbd>F</kbd></button>
          <button class="order-btn" data-order="hold">固守<kbd>H</kbd></button>
          <button class="order-btn" data-order="retreat">撤退回防<kbd>R</kbd></button>
          <button class="order-btn" data-order="focus">集火<kbd>G</kbd></button>
          <button class="order-btn wide" data-order="all">选中全军<kbd>Ctrl+A</kbd></button>
        </div>
        <div class="order-doc-row">
          <button class="order-doc active" data-doc2="assault">全线进攻</button>
          <button class="order-doc" data-doc2="breakthrough">重点突破</button>
          <button class="order-doc" data-doc2="defend">固守防御</button>
        </div>
      </div>
      <div id="toolrow">
        <button class="tool-btn" id="tool-box" title="框选模式：移动端单指拖动拉框选兵 (B)">框选</button>
        <button class="tool-btn" id="tool-cont" title="连续部署：部署后保持卡片选中（或按住 Shift）">连续部署</button>
        <button class="tool-btn" id="tool-edge" title="边缘滚动：鼠标贴屏幕边缘平移视角">边缘滚动</button>
      </div>
      <div id="help-panel" class="panel corner" style="display:none">
        <button class="net-x" id="help-x">✕</button>
        <h3>指挥操作手册</h3>
        <div class="help-cols">
          <div><h4>电脑</h4><ul>
            <li><b>左键点选</b>单位，<b>左键拖动框选</b>编队（Shift 追加/取消）</li>
            <li><b>右键点地</b>编队移动，<b>右键点敌</b>集火；右键拖动平移视角</li>
            <li><b>Alt+左键拖动</b>旋转，滚轮缩放，<b>WASD 按住</b>平移，Q/E 旋转</li>
            <li>选卡后选数量（×1/×3/×5/MAX）点地<b>编队一次部署</b>，或<b>按住拖动拉线</b>沿线均布；绿色合法/红色非法点自动跳过，黄色圈为射程，标签显示总价</li>
            <li>连放默认开：部署后保持选中继续放，<kbd>Esc</kbd>/右键/再点卡取消</li>
            <li><kbd>1/2/3</kbd> 学说，<kbd>F</kbd> 进攻推进，<kbd>H</kbd> 固守，<kbd>R</kbd> 撤退，<kbd>G</kbd> 集火</li>
            <li><kbd>Z/X/C</kbd> 炮火/烟幕/空袭后点地图落点；<kbd>空格</kbd> 暂停，<kbd>Esc</kbd> 取消</li>
            <li>小地图点击/拖动跳视角；顶栏 1×/2× 变速</li>
            <li>右侧页签（指挥/科技/目标/战况/系统）互斥打开、再点关闭，<kbd>Esc</kbd> 关抽屉；增援抵达时点右上徽标选择</li>
          </ul></div>
          <div><h4>移动端</h4><ul>
            <li><b>单指拖动</b>平移地图（手指往哪滑、视角往哪走），<b>点按</b>选单位/部署/下达移动</li>
            <li><b>双指捏合</b>缩放，<b>双指扭转</b>旋转，双指拖动平移</li>
            <li>点「框选」后单指拖动拉框选编队，选完自动恢复平移</li>
            <li>部署：点卡→选数量→点地图定编队中心（可拖动改）→确认条一次放出；技能同理先定落点再确认，防误触</li>
            <li>左下「指令」打开指挥抽屉（编队指令/学说/调配/框选）；小地图点按跳视角，⤢ 放大；部署栏可收起到把手</li>
            <li>部署预览射程圈与合法区颜色同电脑端</li>
          </ul></div>
        </div>
        <p class="help-note">炮火与空袭有预警圈和落弹延迟，并会造成友军伤害（35%），落点避开己方部队。烟幕可压制区域内敌军命中与射速，适合掩护推进与撤退。</p>
      </div>
      <button id="cmd-fab" aria-label="打开指挥抽屉">指令</button>
      <nav id="drawer-tabs" aria-label="指挥系统页签">
        <button class="drawer-tab" data-page="cmd" aria-expanded="false"><span class="dt-ic">▲</span>指挥</button>
        <button class="drawer-tab" data-page="tech" aria-expanded="false"><span class="dt-ic">⚙</span>科技</button>
        <button class="drawer-tab" data-page="obj" aria-expanded="false"><span class="dt-ic">◎</span>目标</button>
        <button class="drawer-tab" data-page="war" aria-expanded="false"><span class="dt-ic">▦</span>战况</button>
        <button class="drawer-tab" data-page="sys" aria-expanded="false"><span class="dt-ic">◉</span>系统</button>
      </nav>
      <button id="reinforce-badge" style="display:none">★ 增援抵达 · 点击选择</button>
      <div id="drawer">
        <div class="drawer-head"><span>指挥</span>
          <button id="drawer-speed" class="drawer-mini">速度 1×</button>
          <button id="drawer-close" aria-label="关闭指挥抽屉">✕</button>
        </div>
        <section class="drawer-page" data-page="cmd"><h3 class="drawer-page-t">指挥 · 编队与学说</h3></section>
        <section class="drawer-page" data-page="tech"><h3 class="drawer-page-t">科技 · 资源与指挥官</h3></section>
        <section class="drawer-page" data-page="obj"><h3 class="drawer-page-t">目标 · 补给点</h3></section>
        <section class="drawer-page" data-page="war"><h3 class="drawer-page-t">战况 · 态势</h3><div class="war-stats" id="war-stats"></div></section>
        <section class="drawer-page" data-page="sys"><h3 class="drawer-page-t">系统 · 视角与画质</h3></section>
      </div>
      <div id="hit-arc"></div>
      <div id="tutorial" style="display:none"></div>
      <div id="reinforce" style="display:none"></div>
      <div id="aimbar"><span id="aim-label"></span><button class="btn primary" id="aim-confirm">确认</button><button class="btn" id="aim-cancel">取消</button></div>
      <div id="cardbar"><button id="card-toggle" aria-label="收起/展开部署栏">部署 ▾</button>
        <div id="deploy-qty" aria-label="部署数量">
          <span class="dq-label">数量</span>
          <button class="dq-chip" data-qty="1">×1</button>
          <button class="dq-chip" data-qty="3">×3</button>
          <button class="dq-chip" data-qty="5">×5</button>
          <button class="dq-chip" data-qty="max">MAX</button>
          <button class="dq-chip dq-cont" id="deploy-cont" title="连放：部署后保持卡片选中（Esc/右键/再点卡取消）">连放</button>
          <span class="dq-info" id="deploy-qty-info"></span>
        </div>
        <div class="cat-tabs" id="cat-tabs"></div><div class="cards" id="cards"></div></div>
    `;
    this.root.appendChild(hud);
    this.hud = hud;

    this.blueHp = hud.querySelector('#hp-blue')!;
    this.redHp = hud.querySelector('#hp-red')!;
    this.creditEl = hud.querySelector('#credit')!;
    this.timeEl = hud.querySelector('#time')!;
    this.killEl = hud.querySelector('#kill')!;
    this.lossEl = hud.querySelector('#loss')!;
    this.countEl = hud.querySelector('#count')!;
    this.cardBar = hud.querySelector('#cardbar')!;
    this.cardInfo = hud.querySelector('#card-info')!;
    this.selPanel = hud.querySelector('#selpanel')!;
    this.toastEl = hud.querySelector('#toast')!;
    const bc = hud.querySelector('#minimap canvas') as HTMLCanvasElement;
    this.mapCanvas = bc; this.mapCtx = bc.getContext('2d')!;

    hud.querySelector('#btn-pause')!.addEventListener('click', () => this.togglePause());
    hud.querySelectorAll('[data-speed]').forEach(b => b.addEventListener('click', () => {
      this.game.setSpeed(parseInt((b as HTMLElement).dataset.speed!, 10) as 1 | 2);
    }));
    const help = hud.querySelector('#help-panel') as HTMLElement;
    hud.querySelector('#btn-help')!.addEventListener('click', () => {
      help.style.display = help.style.display === 'none' ? 'block' : 'none';
    });
    hud.querySelector('#help-x')!.addEventListener('click', () => { help.style.display = 'none'; });
    // 战术技能
    hud.querySelectorAll('[data-skill]').forEach(b => b.addEventListener('click', () => {
      this.game.beginSkill((b as HTMLElement).dataset.skill as SkillId);
    }));
    // 编队指令
    hud.querySelectorAll('[data-order]').forEach(b => b.addEventListener('click', () => {
      const o = (b as HTMLElement).dataset.order;
      if (o === 'advance') this.game.orderAdvance();
      else if (o === 'hold') this.game.orderHold();
      else if (o === 'retreat') this.game.orderRetreat();
      else if (o === 'focus') this.game.orderFocusFire();
      else if (o === 'all') this.game.selectAllArmy();
    }));
    hud.querySelectorAll('[data-doc2]').forEach(b => b.addEventListener('click', () => {
      this.game.setDoctrine((b as HTMLElement).dataset.doc2 as Doctrine);
    }));
    // 工具开关
    hud.querySelector('#tool-box')!.addEventListener('click', () => this.game.setBoxSelectMode(!this.game.boxSelectMode));
    hud.querySelector('#tool-cont')!.addEventListener('click', () => this.game.setContinuousDeploy(!this.game.continuousDeploy));
    hud.querySelector('#tool-edge')!.addEventListener('click', () => {
      this.game.rig.edgeScrollEnabled = !this.game.rig.edgeScrollEnabled;
      this.syncTransport();
    });
    // 指令栏折叠：移动端默认折叠，露出战场
    const orderbar = hud.querySelector('#orderbar') as HTMLElement;
    const orderToggle = hud.querySelector('#order-toggle') as HTMLButtonElement;
    const setOrderCollapsed = (v: boolean) => {
      orderbar.classList.toggle('collapsed', v);
      orderToggle.textContent = v ? '展开' : '收起';
      orderToggle.setAttribute('aria-expanded', String(!v));
    };
    // 移动端由指挥抽屉收纳，指令栏本身保持展开；桌面保持展开
    setOrderCollapsed(false);
    orderToggle.addEventListener('click', () => setOrderCollapsed(!orderbar.classList.contains('collapsed')));
    // ===== 信息架构（Broken Arrow 式）：核心层常驻，次要系统收进右侧抽屉页签 =====
    // 桌面：右缘竖排页签，互斥打开（开一个关其他）、默认全关，再点当前页签关闭；
    // 手机：沿用左下「指令」底部抽屉，页签隐藏、五页纵向全展开（CSS 控制），不回退。
    const drawer = hud.querySelector('#drawer') as HTMLElement;
    const fab = hud.querySelector('#cmd-fab') as HTMLButtonElement;
    const pageOf = (p: string) => drawer.querySelector(`.drawer-page[data-page="${p}"]`)!;
    const moveTo = (page: string, sels: string[]) => sels.forEach(sel => {
      const n = hud.querySelector(sel);
      if (n) pageOf(page).appendChild(n);
    });
    moveTo('cmd', ['#orderbar', '#doctrine-panel', '#toolrow']);
    moveTo('tech', ['#alloc-panel', '#tech-panel', '#commander-panel']);
    moveTo('obj', ['#objectives-panel', '#cap-panel']);
    moveTo('war', ['#leftpanel']);
    moveTo('sys', ['#camera-panel', '#quality-panel']);
    // 击毁/损失从顶栏移入战况页（顶栏只留指挥点/阶段/时间/暂停）
    const warStats = hud.querySelector('#war-stats')!;
    hud.querySelectorAll('.stat-war').forEach(n => warStats.appendChild(n));
    // cmdpanel 各节已分发到页签，空壳移除（其 id 仅本文件使用）
    hud.querySelector('#cmdpanel')?.remove();
    let activePage: string | null = null;
    const setPage = (p: string | null) => {
      activePage = p;
      drawer.classList.toggle('open', !!p);
      drawer.querySelectorAll('.drawer-page').forEach(el =>
        el.classList.toggle('active', (el as HTMLElement).dataset.page === p));
      hud.querySelectorAll('.drawer-tab').forEach(el => {
        const on = (el as HTMLElement).dataset.page === p;
        el.classList.toggle('active', on);
        el.setAttribute('aria-expanded', String(on));
      });
    };
    hud.querySelectorAll('.drawer-tab').forEach(b => b.addEventListener('click', () => {
      const p = (b as HTMLElement).dataset.page!;
      setPage(activePage === p ? null : p);
    }));
    const setDrawer = (open: boolean) => {
      // 手机底部抽屉开关；桌面无 fab，此路径仅手机触发
      drawer.classList.toggle('open', open);
      fab.classList.toggle('open', open);
      fab.textContent = open ? '关闭' : '指令';
      if (!open) setPage(null);
    };
    fab.addEventListener('click', () => setDrawer(!drawer.classList.contains('open')));
    hud.querySelector('#drawer-close')!.addEventListener('click', () => setDrawer(false));
    hud.querySelector('#drawer-speed')!.addEventListener('click', () => {
      this.game.setSpeed(this.game.speedMult === 1 ? 2 : 1);
    });
    // 手机上点完指令/学说自动收抽屉，立刻露出战场
    drawer.querySelectorAll('[data-order],[data-doc2],.doc-btn,#btn-focus,#tool-box').forEach(b =>
      b.addEventListener('click', () => { if (this.coarse) setDrawer(false); }));
    this.closeDrawer = () => setDrawer(false);

    // 部署栏收起/展开（把手常驻）；横屏手机默认收起保战场面积
    const cardToggle = hud.querySelector('#card-toggle') as HTMLButtonElement;
    const setCardCollapsed = (v: boolean) => {
      hud.classList.toggle('card-collapsed', v);
      cardToggle.textContent = v ? '部署 ▴' : '部署 ▾';
      cardToggle.setAttribute('aria-expanded', String(!v));
    };
    this.setCardCollapsed = setCardCollapsed;
    cardToggle.addEventListener('click', () => setCardCollapsed(!hud.classList.contains('card-collapsed')));
    if (this.coarse && window.innerHeight <= 560) setCardCollapsed(true);

    // 选中信息条快捷指令（事件委托，selpanel 内容会重写）
    this.selPanel.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest('[data-sel-order]') as HTMLElement | null;
      if (!b) return;
      const o = b.dataset.selOrder;
      if (o === 'advance') this.game.orderAdvance();
      else if (o === 'hold') this.game.orderHold();
      else if (o === 'retreat') this.game.orderRetreat();
    });

    // 部署数量 chips + 连放开关
    hud.querySelectorAll('[data-qty]').forEach(b => b.addEventListener('click', () => {
      const v = (b as HTMLElement).dataset.qty!;
      this.game.setDeployQty(v === 'max' ? 'max' : (parseInt(v, 10) as DeployQtyChoice));
    }));
    hud.querySelector('#deploy-cont')!.addEventListener('click', () =>
      this.game.setContinuousDeploy(!this.game.continuousDeploy));
    // 画质选项（菜单/暂停/指挥面板三处，事件委托统一处理）
    this.root.addEventListener('input', (e) => {
      const vol = (e.target as HTMLElement).closest('[data-vol]') as HTMLInputElement | null;
      if (vol) {
        const k = vol.dataset.vol as 'master' | 'sfx' | 'music';
        this.game.setAudioVolume({ [k]: parseInt(vol.value, 10) / 100 });
        this.syncSettings();
      }
    });
    this.root.addEventListener('click', (e) => {
      const setBtn = (e.target as HTMLElement).closest('[data-setting]') as HTMLElement | null;
      if (setBtn) {
        const k = setBtn.dataset.setting as 'shake' | 'healthBars';
        this.game.setSettings({ [k]: !this.game.settings[k] });
        this.syncSettings();
        return;
      }
      const qb = (e.target as HTMLElement).closest('[data-quality]') as HTMLElement | null;
      if (qb) { this.game.setQualityMode(qb.dataset.quality as QualityMode); return; }
      const tb = (e.target as HTMLElement).closest('[data-tech]') as HTMLElement | null;
      if (tb && !(tb as HTMLButtonElement).disabled) {
        const id = tb.dataset.tech!;
        const handler = this.onTechUpgrade ?? this.game.onTechUpgrade;
        if (handler) handler(id);
        else this.toast('科技系统即将上线', 'warn');
      }
    });
    this.renderTech([
      { id: 'armor', name: '复合装甲', desc: '全军护甲提升' },
      { id: 'firepower', name: '火力强化', desc: '全军伤害提升' },
      { id: 'mobility', name: '机动升级', desc: '全军移速提升' },
      { id: 'recon', name: '侦察网络', desc: '视野与指示范围提升' },
    ]);
    this.syncQuality();
    this.syncDeployQty();

    // 增援小徽标：点击才展开三选一，不占面板/不打断操作
    hud.querySelector('#reinforce-badge')!.addEventListener('click', () => {
      (hud.querySelector('#reinforce-badge') as HTMLElement).style.display = 'none';
      (hud.querySelector('#reinforce') as HTMLElement).style.display = 'flex';
    });
    // 落点确认条
    hud.querySelector('#aim-confirm')!.addEventListener('click', () => this.game.confirmAim());
    hud.querySelector('#aim-cancel')!.addEventListener('click', () => this.game.cancelAimPoint());
    // 小地图：点击/拖动跳视角 + 放大切换
    const mapEl = hud.querySelector('#minimap') as HTMLElement;
    let mapDrag = false;
    const mapJump = (e: PointerEvent) => {
      const r = mapEl.getBoundingClientRect();
      const half = this.game.fieldHalf;
      const x = ((e.clientX - r.left) / r.width) * half * 2 - half;
      const z = ((e.clientY - r.top) / r.height) * half * 2 - half;
      this.game.rig.focusOn(x, z);
    };
    mapEl.addEventListener('pointerdown', (e) => { e.preventDefault(); mapDrag = true; try { mapEl.setPointerCapture?.(e.pointerId); } catch {} mapJump(e); });
    mapEl.addEventListener('pointermove', (e) => { if (mapDrag) mapJump(e); });
    mapEl.addEventListener('pointerup', (e) => { mapDrag = false; try { mapEl.releasePointerCapture?.(e.pointerId); } catch {} });
    mapEl.addEventListener('pointercancel', () => { mapDrag = false; });
    hud.querySelector('#btn-map-size')!.addEventListener('click', () => {
      hud.querySelector('#rightpanel')!.classList.toggle('map-large');
    });
    hud.querySelectorAll('[data-cam]').forEach(b => {
      b.addEventListener('click', () => {
        this.game.rig.preset((b as HTMLElement).dataset.cam as any);
        this.toast(`视角：${(b as HTMLElement).textContent}`, 'good');
      });
    });

    hud.querySelector('#cam-mode')?.addEventListener('click', () => this.game.toggleCameraMode());
    hud.querySelector('#cam-follow')?.addEventListener('click', () => this.game.toggleFollow());
    hud.querySelector('#cam-battle')?.addEventListener('click', () => this.game.gotoBattle());
    hud.querySelector('#cam-next')?.addEventListener('click', () => this.game.followNext());
    this.buildCommandPanel();
    this.buildTabs();
    this.renderCards();

    // 结算 & 暂停层
    this.resultEl = document.createElement('div');
    this.resultEl.id = 'result';
    this.resultEl.innerHTML = `<div class="result-box panel corner" id="result-box"></div>`;
    this.root.appendChild(this.resultEl);

    this.pauseEl = document.createElement('div');
    this.pauseEl.id = 'pause';
    this.pauseEl.innerHTML = `<div class="pause-box panel corner">
      <h2>已暂停</h2>
      ${qualityBlockHtml()}
      ${settingsBlockHtml()}
      <button class="btn ghost" id="pz-achieve">成就墙</button>
      <button class="btn primary" id="pz-resume">继续作战</button>
      <button class="btn" id="pz-restart">重新开始</button>
      <button class="btn ghost" id="pz-menu">返回主菜单</button>
    </div>`;
    this.root.appendChild(this.pauseEl);
    this.pauseEl.querySelector('#pz-resume')!.addEventListener('click', () => this.togglePause());
    this.pauseEl.querySelector('#pz-achieve')!.addEventListener('click', () => this.openAchievements());
    this.pauseEl.querySelector('#pz-restart')!.addEventListener('click', () => { this.togglePause(); this.game.reset(); this.hideResult(); });
    this.pauseEl.querySelector('#pz-menu')!.addEventListener('click', () => { this.togglePause(); this.showMenu(); });

    window.addEventListener('keydown', this.onKey);

    // PVP 房间页重载：直接进入战斗，隐藏菜单
    const params = new URLSearchParams(location.search);
    if (params.get('mode') === 'pvp' && params.get('room')) {
      const team = params.get('team') === 'red' ? 'red' : 'blue';
      this.startGame('pvp');
      const badge = this.hud.querySelector('#mode-badge');
      if (badge) badge.innerHTML = `模式 <b>PVP</b> · 房间 <b>${params.get('room')}</b> · ${team === 'blue' ? '蓝军' : '红军'}`;
      this.toast(`已加入战场 · 你是${team === 'blue' ? '蓝军' : '红军'} · 房间 ${params.get('room')}`, 'good');
    }
  }

  private difficulty: Difficulty = 'veteran';
  private gameMode: 'pve' | 'pvp' = 'pve';

  private buildMenu(): HTMLElement {
    const el = document.createElement('div');
    el.id = 'menu';
    el.innerHTML = `
      <div class="menu-wrap">
        <div class="brand">
          <div class="sheet-meta"><span>图幅 WAR-01</span><span>N 39°54′ · E 116°23′</span><span>比例尺 1:25000</span></div>
          <h1>GOD OF WAR</h1>
          <div class="sub">战争沙盘 · 全景战场模拟器</div>
          <div class="desc">
            你是战场之神。在大幅扩展的高精度 3D 沙盘上<b>部署兵种</b>、<b>调配资源</b>、<b>下达战略指令</b>，
            从步枪班到主战坦克、从武装直升机到战术导弹与电磁干扰部队——各兵种会<b>自主交火</b>，曳光弹道、曲射炮火、导弹尾迹与爆炸硝烟清晰可见。
            遵循<b>真实现代战争协同</b>：步兵据守战壕、反坦克兵伏击装甲、狙击手猎杀高价值目标，坦克梯次部署于步兵<b>后方与侧翼</b>钳形包抄，
            火炮/火箭炮在<b>大后方</b>曲射覆盖，防空护卫装甲集群、工兵随队抢修——各兵种各司其职，不再挤作一团。
            采用真实<b>攻坚战</b>：先打崩敌方司令部防线，再<b>派部队进驻争夺圈完成占领</b>——先打仗，后占领。
          </div>
          <div class="tips">
            <kbd>左键拖动</kbd> 框选编队 · <kbd>右键</kbd> 移动/集火 · <kbd>1/2/3</kbd> 学说 ·
            <kbd>F</kbd> 进攻推进 · <kbd>Z/X/C</kbd> 炮火/烟幕/空袭 · <kbd>空格</kbd> 暂停 · 移动端单指平移、双指缩放旋转
          </div>
        </div>
        <div class="mode-card panel corner">
          <h3>选择作战模式</h3>
          <button class="mode-btn active" data-mode="pve">
            <span class="ic mono-ic">PVE</span><span><span class="t">人机对战 · PVE</span><span class="d">对抗 AI 指挥官，三档难度，无限波次</span></span><span class="tag">推荐</span>
          </button>
          <button class="mode-btn" data-mode="pvp">
            <span class="ic mono-ic">PVP</span><span><span class="t">实时对战 · PVP</span><span class="d">创建或加入房间，与真人玩家实时对战</span></span><span class="tag">在线</span>
          </button>
          <button class="mode-btn" id="lb-btn" style="margin-top:6px">
            <span class="ic mono-ic">LB</span><span><span class="t">战争功勋榜</span><span class="d">查看全球指挥官战绩排名</span></span><span class="tag">TiDB</span>
          </button>
          <h3 style="margin-top:8px">AI 难度</h3>
          <div class="diff-row">
            <button class="btn" data-diff="recruit">新兵</button>
            <button class="btn primary" data-diff="veteran">老兵</button>
            <button class="btn" data-diff="elite">精英</button>
          </div>
          <div class="meta-strip" id="meta-strip"></div>
          ${qualityBlockHtml()}
          <details class="menu-settings"><summary>设置 · 音量 / 震屏 / 血条</summary>${settingsBlockHtml()}</details>
          <button class="mode-btn" id="achieve-btn">
            <span class="ic mono-ic">★</span><span><span class="t">成就墙</span><span class="d" id="achieve-sub">本地成就进度</span></span><span class="tag" id="achieve-count">0/12</span>
          </button>
          <div style="height:4px"></div>
          <button class="btn primary" id="start-btn" style="padding:14px;font-size:15px">进入战场 →</button>
          <div class="menu-foot">
            <span><span class="dot" id="online-dot"></span><span id="online-txt">离线模式（平台未连接）</span></span>
            <span>v1.0</span>
          </div>
        </div>
      </div>`;

    el.querySelectorAll('[data-mode]').forEach(b => b.addEventListener('click', () => {
      el.querySelectorAll('[data-mode]').forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      this.gameMode = (b as HTMLElement).dataset.mode as any;
    }));
    el.querySelectorAll('[data-diff]').forEach(b => b.addEventListener('click', () => {
      el.querySelectorAll('[data-diff]').forEach(x => x.classList.remove('primary'));
      b.classList.add('primary');
      this.difficulty = (b as HTMLElement).dataset.diff as Difficulty;
    }));
    el.querySelector('#start-btn')!.addEventListener('click', async () => {
      if (this.gameMode === 'pve') {
        this.startGame('pve');
      } else {
        await this.openLobby();
      }
    });
    el.querySelector('#lb-btn')!.addEventListener('click', () => this.openLeaderboard());
    el.querySelector('#achieve-btn')!.addEventListener('click', () => this.openAchievements());
    this.refreshMenuMeta();

    // 平台状态（带一次重试，规避首屏竞态）
    const dot = el.querySelector('#online-dot')!;
    const txt = el.querySelector('#online-txt')!;
    const check = async () => {
      for (let i = 0; i < 3; i++) {
        const on = await this.game.platform.health();
        if (on) { dot.classList.toggle('on', true); txt.textContent = '在线 · 联机服务已连接（TiDB）'; return; }
        await new Promise(r => setTimeout(r, 1000));
      }
      dot.classList.remove('on');
      txt.textContent = '离线模式（联机服务不可用）';
    };
    check();
    return el;
  }

  // ===== 联机大厅 =====
  private modal: HTMLElement | null = null;
  private closeModal() { this.modal?.remove(); this.modal = null; }
  private makeModal(title: string, bodyHtml: string): HTMLElement {
    this.closeModal();
    const m = document.createElement('div');
    m.className = 'net-modal';
    m.innerHTML = `<div class="net-box panel corner"><button class="net-x" id="net-x">✕</button><h2>${title}</h2>${bodyHtml}</div>`;
    document.body.appendChild(m);
    this.modal = m;
    m.querySelector('#net-x')!.addEventListener('click', () => this.closeModal());
    m.addEventListener('click', (e) => { if (e.target === m) this.closeModal(); });
    return m;
  }

  private async openLobby() {
    const online = await this.game.platform.health();
    if (!online) { this.toast('联机服务暂不可用，请稍后重试', 'warn'); return; }
    const p = this.game.platform;
    const m = this.makeModal('联机对战大厅', `
      <div class="net-sub">你的代号：<b id="net-name">${p.playerName}</b> <button class="btn-mini" id="net-editname">修改</button></div>
      <div class="net-row">
        <div class="net-col">
          <h3>创建房间</h3>
          <p class="net-hint">建立战场，分享 6 位房间码给对手</p>
          <button class="btn primary" id="net-create" style="width:100%;padding:12px">创建并等待对手 →</button>
        </div>
        <div class="net-col">
          <h3>加入房间</h3>
          <p class="net-hint">输入对手提供的房间码</p>
          <input id="net-code" class="net-input" maxlength="6" placeholder="房间码" style="text-transform:uppercase" />
          <button class="btn" id="net-join" style="width:100%;padding:12px;margin-top:8px">加入对战 →</button>
        </div>
      </div>
      <div id="net-wait" class="net-wait" style="display:none"></div>
    `);
    m.querySelector('#net-editname')!.addEventListener('click', () => {
      const n = prompt('输入你的指挥官代号', p.playerName);
      if (n) { p.setPlayerName(n); const el = m.querySelector('#net-name'); if (el) el.textContent = n; }
    });
    m.querySelector('#net-create')!.addEventListener('click', async () => {
      const room = await p.createRoom(Math.floor(Math.random() * 100000) + 1);
      if (room) this.showWaiting(room);
      else this.toast('创建房间失败', 'warn');
    });
    m.querySelector('#net-join')!.addEventListener('click', async () => {
      const code = (m.querySelector('#net-code') as HTMLInputElement).value.trim().toUpperCase();
      if (!code) { this.toast('请输入房间码', 'warn'); return; }
      const room = await p.joinRoom(code);
      if (room) this.showWaiting(room);
      else this.toast('加入失败：房间不存在或已满', 'warn');
    });
  }

  private showWaiting(room: any) {
    const wait = this.modal?.querySelector('#net-wait') as HTMLElement;
    if (!wait) return;
    wait.style.display = 'block';
    const self = this;
    const render = () => {
      if (!self.modal || !p.room) return;
      const pl = p.room.players || [];
      const ready = pl.length >= 2;
      wait.innerHTML = `
        <div class="net-code">房间码 <b>${room.code}</b> <button class="btn-mini" id="net-copy">复制</button></div>
        <div class="net-players">${pl.map((x:any) => `<span class="net-p ${x.team}">${x.player_name} · ${x.team === 'blue' ? '蓝军' : '红军'}${x.ready ? ' · 已准备' : ''}</span>`).join('') || '<span class="net-p">等待玩家加入…</span>'}</div>
        <button class="btn primary" id="net-go" ${ready ? '' : 'disabled'} style="width:100%;padding:12px;margin-top:10px">${ready ? '双方就位 · 进入战场 →' : '等待对手加入…'}</button>
      `;
      const cp = wait.querySelector('#net-copy');
      if (cp) cp.addEventListener('click', () => { navigator.clipboard?.writeText(room.code); self.toast('房间码已复制', 'good'); });
      const go = wait.querySelector('#net-go') as HTMLButtonElement;
      if (go && ready) go.addEventListener('click', async () => { await p.start(); self.launchPvp(room); });
    };
    const p = this.game.platform;
    p.onRoomUpdate = () => render();
    render();
  }

  private launchPvp(room: any) {
    this.closeModal();
    const url = new URL(location.href);
    url.searchParams.set('mode', 'pvp');
    url.searchParams.set('seed', String(room.seed));
    url.searchParams.set('team', room.team);
    url.searchParams.set('room', room.code);
    sessionStorage.setItem('war_pvp_room', room.code);
    location.href = url.toString();
  }

  private async openLeaderboard() {
    const online = await this.game.platform.health();
    if (!online) { this.toast('排行榜服务暂不可用', 'warn'); return; }
    const m = this.makeModal('战争功勋榜', `
      <div class="lb-tabs"><button class="lb-tab active" data-m="pve">PVE 战绩</button><button class="lb-tab" data-m="pvp">PVP 战绩</button></div>
      <div id="lb-body" class="lb-body">加载中…</div>
    `);
    const load = async (mode: string) => {
      const body = m.querySelector('#lb-body')!;
      const list = await this.game.platform.getLeaderboard(mode, 30);
      if (!list.length) { body.innerHTML = '<div class="lb-empty">暂无战绩，成为第一名指挥官！</div>'; return; }
      body.innerHTML = `<table class="lb-table"><thead><tr><th>#</th><th>指挥官</th><th>战绩</th><th>得分</th><th>击毁</th><th>占领</th><th>时长</th></tr></thead><tbody>${list.map((e:any,i:number)=>`
        <tr class="${i===0?'lb-top':''}"><td>${i+1}</td><td>${this.escapeHtml(e.player_name)}</td><td>${e.result==='win'?'<span class="win">胜</span>':'<span class="lose">负</span>'}</td><td><b>${e.score}</b></td><td>${e.kills}</td><td>${e.captured}</td><td>${Math.floor(e.duration/60)}分${e.duration%60}秒</td></tr>`).join('')}</tbody></table>`;
    };
    m.querySelectorAll('.lb-tab').forEach(b => b.addEventListener('click', () => {
      m.querySelectorAll('.lb-tab').forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      load((b as HTMLElement).dataset.m!);
    }));
    load('pve');
  }

  private escapeHtml(s: string) { return String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c] || c)); }


  private startGame(mode: 'pve' | 'pvp') {
    if (this.returnedToMenu && mode === 'pve') this.game.reset();
    this.returnedToMenu = false;
    const menu = this.root.querySelector('#menu') as HTMLElement;
    if (menu) menu.style.display = 'none';
    this.closeModal();
    this.hideResult();
    this.pauseEl.style.display = 'none';
    const help = this.hud.querySelector('#help-panel') as HTMLElement;
    if (help) help.style.display = 'none';
    this.hud.style.display = 'block';
    this.closeDrawer();
    const badge = this.hud.querySelector('#mode-badge')!;
    badge.innerHTML = mode === 'pve' ? `模式 <b>PVE</b> · ${this.difficulty === 'recruit' ? '新兵' : this.difficulty === 'veteran' ? '老兵' : '精英'}` : `模式 <b>PVP</b> · 实时对战`;
    this.toast(mode === 'pve' ? '攻坚战：打崩敌方 HQ 防线，再派兵占领！' : '攻坚战：等待房间玩家', 'good');
    this.hintAt = {};
    this.maybeStartTutorial();
  }

  private buildCommandPanel() {
    // 学说/调配节已分发到抽屉页签，统一从 hud 查询
    const panel = this.hud;

    // 战术预案
    panel.querySelectorAll('.doc-btn').forEach(b => {
      b.addEventListener('click', () => {
        const d = (b as HTMLElement).dataset.doc as Doctrine;
        this.game.setDoctrine(d);
        this.setActiveDoctrine(d);
      });
    });
    this.hud.querySelector('#btn-focus')!.addEventListener('click', () => {
      const btn = this.hud.querySelector('#btn-focus')!;
      if (this.game.isPlacingFocus()) btn.classList.remove('placing');
      else { this.game.beginFocusPlacement(); btn.classList.add('placing'); }
    });

    // 资源调配滑块
    (['industry','finance','tech'] as const).forEach(key => {
      const input = this.hud.querySelector(`#alloc-${key}`) as HTMLInputElement;
      input.addEventListener('input', () => {
        const v = parseInt(input.value, 10);
        this.game.setAllocation(key, v);
        (this.hud.querySelector(`#val-${key}`)!).textContent = String(v);
        this.updateAllocEffect();
      });
    });
    this.updateAllocEffect();
  }

  private updateAllocEffect() {
    const game = this.game;
    const eff = this.hud.querySelector('#alloc-eff')!;
    const inc = game.command.incomeMultiplier();
    const cost = game.command.costMultiplier();
    const dmg = game.command.damageMultiplier();
    eff.innerHTML = `收入 <b>×${inc.toFixed(2)}</b> · 成本 <b>×${cost.toFixed(2)}</b> · 战力 <b>×${dmg.toFixed(2)}</b>`;
  }

  setActiveDoctrine(d: Doctrine) {
    this.hud.querySelectorAll('.doc-btn').forEach(b =>
      b.classList.toggle('active', (b as HTMLElement).dataset.doc === d));
    this.hud.querySelectorAll('[data-doc2]').forEach(b =>
      b.classList.toggle('active', (b as HTMLElement).dataset.doc2 === d));
    const label = d === 'assault' ? '全线进攻' : d === 'breakthrough' ? '重点突破' : '固守防御';
    this.hud.querySelector('#doc-label')!.textContent = label;
    if (d !== 'breakthrough') this.hud.querySelector('#btn-focus')!.classList.remove('placing');
  }

  private showCardInfoRaw(html: string) {
    this.cardInfo.innerHTML = html;
    this.cardInfo.style.opacity = '1';
  }

  private buildTabs() {
    const tabs = this.hud.querySelector('#cat-tabs')!;
    const cats: Category[] = ['infantry', 'vehicle', 'aircraft', 'support', 'structure'];
    cats.forEach(c => {
      const b = document.createElement('button');
      b.className = 'cat-tab' + (c === this.activeCat ? ' active' : '');
      b.dataset.cat = c;
      b.textContent = CATEGORY_LABEL[c];
      b.addEventListener('click', () => {
        this.activeCat = c;
        tabs.querySelectorAll('.cat-tab').forEach(x => x.classList.remove('active'));
        b.classList.add('active');
        this.renderCards();
      });
      tabs.appendChild(b);
    });
  }

  private renderCards() {
    const wrap = this.hud.querySelector('#cards')!;
    wrap.innerHTML = '';
    const list = DEPLOYABLES.filter(d => d.category === this.activeCat);
    list.forEach((def) => {
      const card = document.createElement('div');
      card.className = 'card';
      card.dataset.id = def.id;
      const canvas = makeUnitIcon(def.icon, def.iconColor);
      const meta = roleMeta(def);
      card.innerHTML = `
        <span class="code">${def.code}</span>
        <div class="ico"></div>
        <div class="nm">${def.name}</div>
        <div class="role-chip" style="--hue:${meta.hue}">${meta.role}</div>
        <div class="cost">${def.cost}</div>
        <div class="tip">点击部署</div>`;
      card.querySelector('.ico')!.appendChild(canvas);
      card.addEventListener('click', () => this.onCardClick(def));
      card.addEventListener('mouseenter', () => this.showCardInfo(def));
      card.addEventListener('mouseleave', () => this.hideCardInfo());
      wrap.appendChild(card);
    });
  }

  private cardInfoTimer = 0;
  private onCardClick(def: UnitDef) {
    // 再点已选卡 = 取消（即使点数不足也要能取消）
    if (this.game.getActiveCard()?.id === def.id) {
      this.game.selectCard(null);
      this.hideCardInfo();
      return;
    }
    if (!this.game.canDeploy(def)) { this.toast(`指挥点不足（需要 ${def.cost}）`, 'warn'); return; }
    const selecting = true;
    this.game.selectCard(selecting ? def : null);
    if (selecting && this.coarse) {
      this.setCardCollapsed(true); // 收起部署栏，露出战场定落点
      this.showCardInfo(def);
      window.clearTimeout(this.cardInfoTimer);
      this.cardInfoTimer = window.setTimeout(() => this.hideCardInfo(), 2600);
    } else if (!selecting) this.hideCardInfo();
  }

  private showCardInfo(def: UnitDef) {
    const m = roleMeta(def);
    const bar = (label: string, v: number, max: number, text: string) =>
      `<div class="ci-bar"><span>${label}</span><div class="b"><i style="width:${Math.round(statBar(v, max) * 100)}%"></i></div><em>${text}</em></div>`;
    const rate = def.attackInterval > 0 ? (1 / def.attackInterval).toFixed(1) + '/秒' : '—';
    this.cardInfo.innerHTML = `
      <div class="ci-head"><b>${def.name}</b><span class="ci-code">${def.code}</span><span class="ci-cost">${def.cost}</span></div>
      <div class="role-chip big" style="--hue:${m.hue}">${m.role}</div>
      <div class="ci-rows">
        <div><span>站位</span><b>${m.where}</b></div>
        <div><span>擅长</span><b>${m.good}</b></div>
        <div><span>弱点</span><b>${m.bad}</b></div>
      </div>
      <div class="ci-bars">
        ${bar('生命', def.hp, 1600, String(def.hp))}
        ${bar('伤害', def.damage, 220, def.damage ? String(def.damage) : '—')}
        ${bar('射程', def.range, 320, def.range ? def.range + 'm' : '—')}
        ${bar('射速', def.attackInterval > 0 ? 1 / def.attackInterval : 0, 3, rate)}
        ${bar('机动', def.speed, 22, def.speed ? String(def.speed) : '固定')}
        ${bar('护甲', def.armor, 0.9, Math.round(def.armor * 100) + '%')}
      </div>
      ${def.jam ? `<div class="ci-extra">电磁干扰半径 ${def.jam}m</div>` : ''}
      ${def.heal ? `<div class="ci-extra">维修光环：持续修复附近友军</div>` : ''}
      ${def.splash ? `<div class="ci-extra">爆炸半径 ${def.splash}m</div>` : ''}
      ${def.stealth ? `<div class="ci-extra">隐形：未被雷达/侦察发现前不可被攻击</div>` : ''}
      <div class="ci-desc">${def.desc}</div>`;
    this.cardInfo.style.opacity = '1';
  }
  private hideCardInfo() { this.cardInfo.style.opacity = '0'; }

  setActiveCard(id: string | null) {
    this.hud.querySelectorAll('.card').forEach(c => c.classList.toggle('active', (c as HTMLElement).dataset.id === id));
    this.hud.querySelector('#deploy-qty')?.classList.toggle('show', !!id);
    if (id) this.syncDeployQty();
  }

  /** 同步部署数量 chips：选中态、MAX 可负担数、总价、连放开关 */
  syncDeployQty() {
    if (!this.hud) return;
    const info = this.game.getDeployQtyInfo();
    const choice = info?.choice ?? this.game.deployQtyChoice;
    this.hud.querySelectorAll('[data-qty]').forEach(b => {
      const v = (b as HTMLElement).dataset.qty!;
      b.classList.toggle('active', String(choice) === v);
      if (v === 'max') b.textContent = info ? `MAX ×${info.deployable || info.affordable}` : 'MAX';
      const n = v === 'max' ? 0 : parseInt(v, 10);
      b.classList.toggle('over', !!info && n > info.affordable);
    });
    const cont = this.hud.querySelector('#deploy-cont');
    cont?.classList.toggle('active', this.game.continuousDeploy);
    const el = this.hud.querySelector('#deploy-qty-info');
    if (el) {
      el.textContent = info
        ? `编队 ×${info.deployable} · 总价 ◈${info.totalCost}` +
          (info.deployable < info.requested ? `（点数只够 ×${info.affordable}）` : '')
        : '';
    }
  }

  /** 同步画质按钮选中态 + FPS/分辨率小字（三处区块统一） */
  syncQuality() {
    const info = this.game.getQualityInfo();
    this.root.querySelectorAll('[data-quality]').forEach(b =>
      b.classList.toggle('active', (b as HTMLElement).dataset.quality === info.mode));
    const postfxLabel = info.postfx === 'high' ? '后期·高' : info.postfx === 'medium' ? '后期·中' : '直渲';
    const text = `${info.fps} FPS · ${info.width}×${info.height} @${info.pixelRatio.toFixed(2)}x · ${postfxLabel}${info.shadows ? ' · 阴影开' : ' · 阴影关'}`;
    this.root.querySelectorAll('.quality-info').forEach(el => { el.textContent = text; });
  }

  /** 科技列表渲染（父级整合时用真实数据调用；按钮点击走 onTechUpgrade 钩子） */
  renderTech(items: TechItem[]) {
    const list = this.hud?.querySelector('#tech-list');
    if (!list) return;
    list.innerHTML = items.map(it => `
      <button class="tech-btn" data-tech="${it.id}" ${it.disabled ? 'disabled' : ''}>
        <span class="tech-name">${it.name}${it.level != null ? ` <b>Lv.${it.level}${it.maxLevel ? '/' + it.maxLevel : ''}</b>` : ''}</span>
        ${it.desc ? `<span class="tech-desc">${it.desc}</span>` : ''}
        ${it.cost != null ? `<span class="tech-cost">◈${it.cost}</span>` : ''}
      </button>`).join('');
  }

  /** 目标列表渲染（父级整合时用真实目标状态调用） */
  renderObjectives(items: ObjectiveItem[]) {
    const list = this.hud?.querySelector('#objectives-list');
    if (!list) return;
    list.innerHTML = items.map(it =>
      `<li class="${it.done ? 'done' : ''}">${it.text}${it.progress ? ` <b>${it.progress}</b>` : ''}</li>`).join('');
  }

  setSelectedUnits(list: import('../units/Unit').Unit[]) {
    const p = this.selPanel;
    const countEl = this.hud.querySelector('#sel-count');
    if (countEl) countEl.textContent = list.length ? `已选 ${list.length} 个单位` : '未选中 · 指令作用于全军';
    if (!list.length) { p.style.display = 'none'; return; }
    p.style.display = 'block';
    if (list.length === 1) {
      const u = list[0];
      const hp = Math.round(u.hp / u.maxHp * 100);
      const m = roleMeta(u.def);
      const task = u.orderKind === 'attackMove' ? '进攻推进'
        : u.orderKind === 'hold' ? '固守驻防'
        : u.orderKind === 'retreat' ? '撤退回防'
        : u.orderKind === 'focus' ? '集火目标'
        : u.assaultMode ? '突入占领'
        : u.state === 'attacking' ? '交战中'
        : u.state === 'moving' ? '行进中' : '待命';
      p.innerHTML = `
        <div class="code">${u.def.code} · ${u.team === 'blue' ? '蓝军' : '红军'}</div>
        <div class="nm">${u.def.name}</div>
        <div class="role-chip" style="--hue:${m.hue}">${m.role}</div>
        <div class="hp-row"><span>完整度</span><b>${hp}%</b></div>
        <div class="bar"><i style="width:${hp}%"></i></div>
        <div class="stats">
          <div><span>伤害</span><b>${u.def.damage || '—'}</b></div>
          <div><span>射程</span><b>${u.def.range || '—'}</b></div>
          <div><span>速度</span><b>${u.def.speed}</b></div>
          <div><span>任务</span><b style="font-size:11px">${task}</b></div>
        </div>
        <div class="sel-meta"><span>站位</span>${m.where}</div>
        <div class="sel-orders">
          <button data-sel-order="advance">进攻</button>
          <button data-sel-order="hold">固守</button>
          <button data-sel-order="retreat">撤退</button>
        </div>`;
      return;
    }
    // 编队汇总：构成 + 平均完整度
    const byName = new Map<string, number>();
    let hpSum = 0;
    for (const u of list) {
      byName.set(u.def.name, (byName.get(u.def.name) || 0) + 1);
      hpSum += u.hp / u.maxHp;
    }
    const comp = [...byName.entries()].map(([n, c]) => `${n}×${c}`).join(' · ');
    const avgHp = Math.round(hpSum / list.length * 100);
    p.innerHTML = `
      <div class="code">TASK FORCE · 蓝军编队</div>
      <div class="nm">${list.length} 个单位</div>
      <div class="hp-row"><span>平均完整度</span><b>${avgHp}%</b></div>
      <div class="bar"><i style="width:${avgHp}%"></i></div>
      <div class="squad-strip">${list.slice(0, 14).map(u => {
        const k = Math.max(0, Math.round(u.hp / u.maxHp * 100));
        return `<span class="squad-av" title="${u.def.name} ${k}%"><i>${u.def.icon}</i><em><b style="width:${k}%"></b></em></span>`;
      }).join('')}${list.length > 14 ? `<span class="squad-more">+${list.length - 14}</span>` : ''}</div>
      <div class="sel-meta" style="margin-top:8px"><span>构成</span>${comp}</div>
      <div class="hint" style="margin-top:6px;display:block">右键/点地编队移动 · F 推进 · H 固守 · R 撤退 · G 集火</div>
      <div class="sel-orders">
        <button data-sel-order="advance">进攻</button>
        <button data-sel-order="hold">固守</button>
        <button data-sel-order="retreat">撤退</button>
      </div>`;
  }

  // 击杀播报：谁击毁了谁
  killFeed(killer: import('../units/Unit').Unit | null, victim: import('../units/Unit').Unit) {
    const el = this.hud.querySelector('#killfeed');
    if (!el) return;
    const item = document.createElement('div');
    item.className = `kf ${victim.team === 'blue' ? 'blue' : 'red'}`;
    const k = killer
      ? `<b class="${killer.team}">${killer.team === 'blue' ? '蓝' : '红'}·${killer.def.name}</b>`
      : '<b>战场</b>';
    const v = `<b class="${victim.team}">${victim.team === 'blue' ? '蓝' : '红'}·${victim.def.name}</b>`;
    item.innerHTML = `${k}<span>击毁</span>${v}`;
    el.appendChild(item);
    window.setTimeout(() => { item.style.opacity = '0'; item.style.transition = 'opacity .4s'; setTimeout(() => item.remove(), 420); }, 4200);
    while (el.children.length > 5) el.firstElementChild?.remove();
  }

  toast(msg: string, kind: 'good' | 'warn' | 'bad' = 'good') {
    const item = document.createElement('div');
    item.className = `toast-item ${kind}`;
    item.textContent = msg;
    this.toastEl.appendChild(item);
    const t = window.setTimeout(() => {
      item.style.opacity = '0'; item.style.transition = 'opacity .3s';
      setTimeout(() => item.remove(), 300);
    }, 2600);
    this.toastTimers.push(t);
    if (this.toastEl.children.length > 4) this.toastEl.firstChild?.remove();
  }

  showResult(win: boolean, stats: BattleReport | { time:number; killed:number; lost:number; deployed:number }) {
    const box = this.resultEl.querySelector('#result-box')!;
    const r = stats as Partial<BattleReport> & { time:number; killed:number; lost:number; deployed:number };
    const mm = Math.floor(r.time / 60).toString().padStart(2, '0');
    const ss = Math.floor(r.time % 60).toString().padStart(2, '0');
    const catLabel: Record<string, string> = { infantry:'步兵', vehicle:'装甲', aircraft:'空军', structure:'工事', support:'支援' };
    const comp = (m?: Record<string, number>) => m && Object.keys(m).length
      ? Object.entries(m).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${catLabel[k] || k}×${v}`).join(' · ') : '—';
    box.innerHTML = `
      <div class="verdict ${win ? 'win' : 'lose'}">${win ? 'VICTORY' : 'DEFEAT'}${r.rank ? `<span class="rank-badge rank-${r.rank}">${r.rank}</span>` : ''}</div>
      <div class="vsub">${r.reason || (win ? '敌方司令部已被占领 · 全面胜利' : '己方司令部失守 · 作战失败')}</div>
      ${r.score != null ? `<div class="result-score">作战评分 <b>${r.score}</b>${this.game.meta.bestScore ? `<span>历史最高 ${this.game.meta.bestScore}（${this.game.meta.bestRank}）</span>` : ''}</div>` : ''}
      <div class="result-grid">
        <div class="s"><div class="l">作战时长</div><div class="v">${mm}:${ss}</div></div>
        <div class="s"><div class="l">击毁 / 损失</div><div class="v">${r.killed} / ${r.lost}</div></div>
        <div class="s"><div class="l">战损比</div><div class="v">${r.kdRatio != null ? r.kdRatio.toFixed(2) : '—'}</div></div>
        <div class="s"><div class="l">部署</div><div class="v">${r.deployed}</div></div>
        <div class="s"><div class="l">控制点</div><div class="v">${this.game.capture.ownedCount('blue')}/${this.game.capture.totalCount}</div></div>
        <div class="s"><div class="l">支线目标</div><div class="v">${r.objectivesDone ?? 0}</div></div>
      </div>
      <div class="result-detail">
        <div><span>击毁构成</span><b>${comp(r.killsByCat)}</b></div>
        <div><span>损失构成</span><b>${comp(r.lostByCat)}</b></div>
        <div><span>MVP 单位</span><b>${r.mvp ? `${r.mvp.name}（${r.mvp.code}）· 击毁 ${r.mvp.kills}` : '—'}</b></div>
        <div><span>战术支援</span><b>释放 ${r.skillsUsed ?? 0} 次</b></div>
      </div>
      <div class="btnrow">
        <button class="btn primary" id="res-again">再来一局</button>
        <button class="btn" id="res-menu">返回主菜单</button>
      </div>`;
    this.resultEl.style.display = 'flex';
    box.querySelector('#res-again')!.addEventListener('click', () => { this.game.reset(); this.hideResult(); this.maybeStartTutorial(); });
    box.querySelector('#res-menu')!.addEventListener('click', () => { this.hideResult(); this.showMenu(); });
  }

  hideResult() { this.resultEl.style.display = 'none'; }
  showMenu() {
    this.returnedToMenu = true;
    const m = this.root.querySelector('#menu') as HTMLElement;
    if (m) { m.style.display = 'flex'; m.scrollTop = 0; }
    this.refreshMenuMeta();
    this.hud.style.display = 'none';
    this.hideAimConfirm();
    this.hideCardInfo();
    const help = this.hud.querySelector('#help-panel') as HTMLElement;
    if (help) help.style.display = 'none';
  }
  showAimConfirm(label: string, confirmText: string) {
    const bar = this.hud.querySelector('#aimbar') as HTMLElement;
    (this.hud.querySelector('#aim-label') as HTMLElement).textContent = label;
    (this.hud.querySelector('#aim-confirm') as HTMLElement).textContent = confirmText;
    bar.classList.add('show');
    this.hideCardInfo();
  }
  hideAimConfirm() {
    this.hud?.querySelector('#aimbar')?.classList.remove('show');
  }

  private togglePause() {
    this.game.togglePause();
    this.pauseEl.style.display = this.game.paused ? 'flex' : 'none';
  }

  /** 同步速度/暂停/技能瞄准/工具开关的按钮状态（Game 状态变化时调用） */
  syncTransport() {
    if (!this.hud) return;
    const pauseBtn = this.hud.querySelector('#btn-pause');
    if (pauseBtn) {
      pauseBtn.textContent = this.game.paused ? '▶' : '❚❚';
      pauseBtn.classList.toggle('active', this.game.paused);
    }
    this.hud.querySelectorAll('[data-speed]').forEach(b =>
      b.classList.toggle('active', parseInt((b as HTMLElement).dataset.speed!, 10) === this.game.speedMult));
    this.hud.querySelectorAll('[data-skill]').forEach(b => {
      const id = (b as HTMLElement).dataset.skill as SkillId;
      b.classList.toggle('aiming', this.game.skillState(id).aiming);
    });
    const ds = this.hud.querySelector('#drawer-speed');
    if (ds) ds.textContent = `速度 ${this.game.speedMult}×`;
    this.hud.querySelector('#tool-box')?.classList.toggle('active', this.game.boxSelectMode);
    this.hud.querySelector('#tool-cont')?.classList.toggle('active', this.game.continuousDeploy);
    this.syncDeployQty();
    this.hud.querySelector('#tool-edge')?.classList.toggle('active', this.game.rig.edgeScrollEnabled);
    if (this.pauseEl) this.pauseEl.style.display = this.game.paused ? 'flex' : 'none';
  }

  syncCameraButtons() {
    const m = this.game.rig.mode;
    this.hud.querySelector('#cam-mode')?.classList.toggle('active', m === 'command' || m === 'deploy');
    this.hud.querySelector('#cam-follow')?.classList.toggle('active', m === 'follow');
    this.hud.querySelector('#cam-battle')?.classList.toggle('active', m === 'battle');
  }
  private onKey = (e: KeyboardEvent) => {
    const tag = (e.target as HTMLElement)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (this.hud.style.display === 'none') return;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && k === 'a') { e.preventDefault(); this.game.selectAllArmy(); return; }
    if (e.key === ' ') { e.preventDefault(); this.togglePause(); return; }
    if (e.key === 'Escape') {
      // 抽屉开着先关抽屉（一次只开一个面板），否则走原取消逻辑
      if (this.hud.querySelector('#drawer')?.classList.contains('open')) { this.closeDrawer(); return; }
      this.game.cancelCurrent(); return;
    }
    if (k === '1') { this.game.setDoctrine('assault'); return; }
    if (k === '2') { this.game.setDoctrine('breakthrough'); return; }
    if (k === '3') { this.game.setDoctrine('defend'); return; }
    if (k === 'f') { this.game.orderAdvance(); return; }
    if (k === 'h') { this.game.orderHold(); return; }
    if (k === 'r') { this.game.orderRetreat(); return; }
    if (k === 'g') { this.game.orderFocusFire(); return; }
    if (k === 'z') { this.game.beginSkill('artillery'); return; }
    if (k === 'x') { this.game.beginSkill('smoke'); return; }
    if (k === 'c') { this.game.toggleFollow(); return; }
    if (k === 'n') { this.game.beginSkill('airstrike'); return; }
    if (k === 'b') { this.game.gotoBattle(); return; }
    if (k === 'v') { this.game.toggleCameraMode(); return; }
    if (e.key === 'Tab') { e.preventDefault(); this.game.followNext(); return; }
  };

  private uiT = 1;
  private qualityT = 0;
  update(_dt: number) {
    // FPS/分辨率小字在菜单/暂停也要刷新（画质切换即时可见）
    this.qualityT += _dt;
    if (this.qualityT > 0.5) { this.qualityT = 0; this.syncQuality(); }
    if (this.hud.style.display === 'none') return;
    // DOM 更新节流到 10Hz：每帧写 textContent/querySelectorAll 是移动端掉帧源
    this.uiT += _dt;
    this.mapT += _dt;
    const mapInterval = this.coarse ? 0.16 : 0.08;
    if (this.mapT > mapInterval) { this.mapT = 0; this.drawMinimap(); }
    if (this.uiT < 0.1) return;
    _dt = this.uiT;
    this.uiT = 0;
    const game = this.game;
    if (game.getActiveCard()) this.syncDeployQty();
    this.creditEl.textContent = String(game.getCredit());
    const ir = this.hud.querySelector('#income-rate');
    if (ir) ir.textContent = `+${game.getIncomeRate().toFixed(1)}/s`;
    this.updateHitArc();
    this.contextHints();
    const t = game.getElapsed();
    this.timeEl.textContent = `${Math.floor(t/60).toString().padStart(2,'0')}:${Math.floor(t%60).toString().padStart(2,'0')}`;
    this.killEl.textContent = String(game.getKills('red'));
    this.lossEl.textContent = String(game.getKills('blue'));
    this.countEl.textContent = `${game.getUnitCount('blue')} 单位`;

    // HQ 血量
    const hqs = game.units.filter(u => u.def.id === 'hq');
    const blueHq = hqs.find(u => u.team === 'blue');
    const redHq = hqs.find(u => u.team === 'red');
    const setBar = (bar: HTMLElement, txtId: string, u?: import('../units/Unit').Unit) => {
      const k = u ? Math.max(0, u.hp / u.maxHp) : 0;
      bar.style.width = `${k*100}%`;
      const txt = this.hud.querySelector(txtId);
      if (txt) txt.textContent = `${Math.round(k*100)}%`;
    };
    setBar(this.blueHp, '#hp-blue-txt', blueHq);
    setBar(this.redHp, '#hp-red-txt', redHq);

    // 卡片可负担状态（受军费调配影响）
    this.hud.querySelectorAll('.card').forEach(c => {
      const def = DEF_BY_ID[(c as HTMLElement).dataset.id!];
      if (def) c.classList.toggle('unaffordable', game.getCredit() < game.unitCost(def));
      const costEl = c.querySelector('.cost');
      if (def && costEl) costEl.textContent = String(game.unitCost(def));
    });

    // 占领区面板（节流）
    this.capT = (this.capT || 0) + _dt;
    if (this.capT > 0.25) { this.capT = 0; this.updateCapturePanel(); this.updateSkillButtons(); }

    // 攻坚目标进度
    // 战役态势：兵力对比 + 双方阶段
    const tac = game.tactical;
    const sb = tac.strength.blue, sr = tac.strength.red, sum = Math.max(1, sb + sr);
    (this.hud.querySelector('#cmp-b') as HTMLElement).style.width = (sb / sum * 100).toFixed(1) + '%';
    (this.hud.querySelector('#cmp-r') as HTMLElement).style.width = (sr / sum * 100).toFixed(1) + '%';
    (this.hud.querySelector('#cmp-pb') as HTMLElement).textContent = PHASE_LABEL[tac.phase.blue];
    (this.hud.querySelector('#cmp-pr') as HTMLElement).textContent = PHASE_LABEL[tac.phase.red];
    const phaseBadge = this.hud.querySelector('#phase-badge');
    if (phaseBadge) phaseBadge.textContent = `阶段 ${PHASE_LABEL[tac.phase.blue]}`;

    const obj1 = this.hud.querySelector('#obj1')!;
    const obj2 = this.hud.querySelector('#obj2')!;
    const obj3 = this.hud.querySelector('#obj3')!;
    obj1.classList.toggle('done', game.capture.ownedCount('blue') > 0);
    // 敌方（红方）司令部攻坚状态
    const enemySiege = game.siege.states.find(s => s.team === 'red');
    const breached = !!enemySiege?.breached;
    obj2.classList.toggle('done', breached);
    obj3.classList.toggle('done', !!enemySiege && enemySiege.progress >= 0.99);
    const siegeEl = this.hud.querySelector('#siege-status');
    if (siegeEl && enemySiege) {
      const ratio = redHq ? Math.ceil(redHq.hp / redHq.maxHp * 100) : 100;
      if (!breached) {
        siegeEl.textContent = `敌军司令部：防线 ${ratio}% · 需集中火力打崩`;
        siegeEl.className = 'siege-status';
      } else if (enemySiege.contested) {
        siegeEl.textContent = `⚠ 争夺中！敌军司令部占领 ${Math.round(enemySiege.progress*100)}% · 清除守军`;
        siegeEl.className = 'siege-status contested';
      } else {
        siegeEl.textContent = `★ 防线突破 · 占领推进 ${Math.round(enemySiege.progress*100)}%`;
        siegeEl.className = 'siege-status breached';
      }
    }

  }

  private updateSkillButtons() {
    this.hud.querySelectorAll('[data-skill]').forEach(b => {
      const id = (b as HTMLElement).dataset.skill as SkillId;
      const st = this.game.skillState(id);
      const cd = b.querySelector('.sk-cd') as HTMLElement;
      b.classList.toggle('cooling', st.cdLeft > 0);
      b.classList.toggle('unaffordable', !st.affordable && st.cdLeft <= 0);
      b.classList.toggle('aiming', st.aiming);
      if (cd) cd.textContent = st.cdLeft > 0 ? `${Math.ceil(st.cdLeft)}s` : st.aiming ? '瞄准中' : '';
      const total = SKILL_DEFS[id].cooldown;
      (b as HTMLElement).style.setProperty('--cd', st.cdLeft > 0 ? String(Math.min(1, st.cdLeft / total)) : '0');
    });
  }

  private updateCapturePanel() {
    const game = this.game;
    const zones = game.capture.zones;
    const blue = game.capture.ownedCount('blue');
    const red = game.capture.ownedCount('red');
    (this.hud.querySelector('#cap-count')!).textContent = `${blue} / ${game.capture.totalCount}`;

    const list = this.hud.querySelector('#cap-list')!;
    // 复用/创建列表项
    if (list.children.length !== zones.length) {
      list.innerHTML = zones.map(z => `<div class="cap-item" data-z="${z.id}">
        <span class="cid">${z.id}</span><span class="cnm">${z.name}</span>
        <span class="cbar"><i></i></span></div>`).join('');
    }
    zones.forEach(z => {
      const item = list.querySelector(`[data-z="${z.id}"]`) as HTMLElement;
      if (!item) return;
      const cid = item.querySelector('.cid') as HTMLElement;
      const bar = item.querySelector('.cbar i') as HTMLElement;
      const col = z.owner === 'blue' ? '#3f8fd6' : z.owner === 'red' ? '#d6453f' : '#8a8f86';
      cid.style.background = z.contested ? '#ffd24a' : col;
      // 进度条：中线为中立，向两侧延伸
      const p = z.progress * 50;
      if (p >= 0) { bar.style.left = '50%'; bar.style.width = p + '%'; bar.style.background = '#3f8fd6'; }
      else { bar.style.left = (50 + p) + '%'; bar.style.width = (-p) + '%'; bar.style.background = '#d6453f'; }
      item.classList.toggle('contested', z.contested);
    });

    // 战略胜利进度
    const sp = game.getCaptureProgress();
    const fill = this.hud.querySelector('#strat-fill') as HTMLElement;
    const txt = this.hud.querySelector('#strat-txt') as HTMLElement;
    fill.style.width = `${sp.ratio*100}%`;
    if (sp.team === 'blue' && sp.ratio > 0.02) {
      txt.textContent = `控制 ${game.capture.ownedCount('blue')} 处补给点 · 收入 +${game.capture.incomeBonus('blue').toFixed(0)}/秒`;
      txt.style.color = '#b9d86a';
    } else if (sp.team === 'red' && sp.ratio > 0.02) {
      txt.textContent = `红军控制 ${game.capture.ownedCount('red')} 处补给点 · 收入占优`;
      txt.style.color = '#ff9a7a';
    } else {
      txt.textContent = '控制补给点提升指挥点收入（不直接决胜）';
      txt.style.color = '';
    }
  }

  private terrainLayer: HTMLCanvasElement | null = null;

  /** 地形底图只预渲染一次：高程分层设色 + 等高线，之后每帧 drawImage */
  private buildTerrainLayer() {
    const N = 96;
    const c = document.createElement('canvas');
    c.width = N; c.height = N;
    const ctx = c.getContext('2d')!;
    const half = this.game.fieldHalf;
    const img = ctx.createImageData(N, N);
    const heights = new Float32Array(N * N);
    let min = Infinity, max = -Infinity;
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const x = (i / (N - 1)) * half * 2 - half;
        const z = (j / (N - 1)) * half * 2 - half;
        const h = this.game.terrain.heightAt(x, z);
        heights[j * N + i] = h;
        if (h < min) min = h;
        if (h > max) max = h;
      }
    }
    const span = Math.max(1, max - min);
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const h = heights[j * N + i];
        const k = (h - min) / span;
        // 低地深绿 → 高地土黄灰，等高线在高程带边界压暗
        let r = 26 + k * 92, g = 38 + k * 74, b = 28 + k * 44;
        const band = Math.abs(((h / 4) % 1 + 1) % 1 - 0.5);
        if (band > 0.44) { r *= 0.72; g *= 0.72; b *= 0.72; }
        // 山体阴影：与西侧高程差
        const west = i > 0 ? heights[j * N + i - 1] : h;
        const shade = Math.max(-0.25, Math.min(0.25, (h - west) * 0.08));
        const o = (j * N + i) * 4;
        img.data[o] = Math.max(0, Math.min(255, r * (1 + shade)));
        img.data[o + 1] = Math.max(0, Math.min(255, g * (1 + shade)));
        img.data[o + 2] = Math.max(0, Math.min(255, b * (1 + shade)));
        img.data[o + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    this.terrainLayer = c;
  }

  private drawMinimap() {
    const ctx = this.mapCtx;
    const W = this.mapCanvas.width, H = this.mapCanvas.height;
    const half = this.game.fieldHalf;
    if (!this.terrainLayer) this.buildTerrainLayer();
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this.terrainLayer!, 0, 0, W, H);
    ctx.fillStyle = 'rgba(8,12,9,.28)'; ctx.fillRect(0, 0, W, H);
    // 网格
    ctx.strokeStyle = 'rgba(170,200,160,.1)'; ctx.lineWidth = 1;
    for (let i = 1; i < 8; i++) {
      ctx.beginPath(); ctx.moveTo(i*W/8, 0); ctx.lineTo(i*W/8, H); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, i*H/8); ctx.lineTo(W, i*H/8); ctx.stroke();
    }
    const toX = (x:number) => (x+half)/(half*2)*W;
    const toY = (z:number) => (z+half)/(half*2)*H;
    const scale = W / (half * 2);
    // 部署分界线（己方半场）
    ctx.strokeStyle = 'rgba(127,208,138,.4)'; ctx.lineWidth = 1.5; ctx.setLineDash([6,4]);
    ctx.beginPath(); ctx.moveTo(0, toY(34)); ctx.lineTo(W, toY(34)); ctx.stroke();
    ctx.setLineDash([]);
    // 战壕带
    ctx.strokeStyle = 'rgba(170,150,105,.3)'; ctx.lineWidth = 3; ctx.setLineDash([4,4]);
    for (const bz of [104,160,216,-104,-160,-216]) {
      ctx.beginPath(); ctx.moveTo(0, toY(bz)); ctx.lineTo(W, toY(bz)); ctx.stroke();
    }
    ctx.setLineDash([]);
    // 烟幕区
    for (const z of this.game.getSmokeZones()) {
      ctx.beginPath(); ctx.arc(toX(z.x), toY(z.z), z.radius * scale, 0, Math.PI*2);
      ctx.fillStyle = 'rgba(180,190,184,.3)'; ctx.fill();
      ctx.strokeStyle = 'rgba(200,212,206,.6)'; ctx.lineWidth = 1; ctx.stroke();
    }
    // 占领区
    for (const z of this.game.capture.zones) {
      const cx = toX(z.x), cy = toY(z.z), rr = z.radius * scale;
      const col = z.contested ? '#ffd24a' : z.owner === 'blue' ? '#3f8fd6' : z.owner === 'red' ? '#d6453f' : '#8a8f86';
      ctx.beginPath(); ctx.arc(cx, cy, rr, 0, Math.PI*2);
      ctx.fillStyle = col + '22'; ctx.fill();
      ctx.strokeStyle = col; ctx.lineWidth = 1.5; ctx.stroke();
      ctx.fillStyle = col; ctx.font = 'bold 13px ui-monospace, monospace';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(z.id, cx, cy);
    }
    // 司令部攻坚圈
    for (const s of this.game.siege.states) {
      const cx = toX(s.group.position.x), cy = toY(s.group.position.z);
      const rr = 40 * scale;
      const stCol = s.contested ? '#ffd24a' : s.breached ? '#ff9a6a' : TEAM_COLOR_CSS[s.team];
      ctx.beginPath(); ctx.arc(cx, cy, rr, 0, Math.PI*2);
      ctx.strokeStyle = stCol; ctx.lineWidth = s.breached ? 2.5 : 1.5;
      ctx.setLineDash(s.breached ? [] : [4,3]); ctx.stroke(); ctx.setLineDash([]);
      if (s.progress > 0.01) {
        ctx.beginPath();
        ctx.arc(cx, cy, rr, -Math.PI/2, -Math.PI/2 + s.progress * Math.PI*2);
        ctx.strokeStyle = '#ffd24a'; ctx.lineWidth = 4; ctx.stroke();
      }
      ctx.fillStyle = stCol; ctx.font = 'bold 10px ui-monospace, monospace';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('HQ', cx, cy - rr - 8);
    }
    // 进攻区域标记
    const focus = this.game.command.focus;
    if (focus) {
      const cx = toX(focus.x), cy = toY(focus.z), rr = focus.radius * scale;
      ctx.beginPath(); ctx.arc(cx, cy, rr, 0, Math.PI*2);
      ctx.strokeStyle = '#ff8a5a'; ctx.lineWidth = 2; ctx.setLineDash([5,3]); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = '#ff8a5a'; ctx.font = 'bold 12px ui-monospace, monospace';
      ctx.textAlign = 'center'; ctx.fillText('◎', cx, cy);
    }
    // 待落打击预警
    for (const s of this.game.getPendingStrikes()) {
      const cx = toX(s.x), cy = toY(s.z);
      const rr = (s.kind === 'smoke' ? 38 : s.kind === 'artillery' ? 34 : 28) * scale;
      ctx.beginPath(); ctx.arc(cx, cy, rr, 0, Math.PI*2);
      ctx.strokeStyle = s.kind === 'smoke' ? '#c8d4ce' : '#ff6a4a';
      ctx.lineWidth = 2; ctx.setLineDash([3,3]); ctx.stroke(); ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(cx - 5, cy); ctx.lineTo(cx + 5, cy);
      ctx.moveTo(cx, cy - 5); ctx.lineTo(cx, cy + 5);
      ctx.stroke();
    }
    // 单位（选中单位白圈）
    const selected = new Set(this.game.getSelectedUnits());
    for (const u of this.game.units) {
      if (!u.alive()) continue;
      const x = toX(u.position.x), y = toY(u.position.z);
      const isHq = u.def.id === 'hq';
      const r = isHq ? 7 : u.def.air ? 3.5 : 2.6;
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI*2);
      ctx.fillStyle = TEAM_COLOR_CSS[u.team];
      ctx.globalAlpha = u.def.stealth ? 0.4 : 1;
      ctx.fill(); ctx.globalAlpha = 1;
      if (isHq) { ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke(); }
      if (selected.has(u)) {
        ctx.beginPath(); ctx.arc(x, y, r + 3, 0, Math.PI*2);
        ctx.strokeStyle = '#e8f4ff'; ctx.lineWidth = 1.4; ctx.stroke();
      }
    }
    // 相机视野框（按视距与朝向旋转的矩形）
    const tgt = this.game.rig.target;
    const vr = this.game.rig.viewRadius();
    const vw = Math.min(W, vr * 1.15 * scale * 2) / 2;
    const vh = Math.min(H, vr * 0.8 * scale * 2) / 2;
    ctx.save();
    ctx.translate(toX(tgt.x), toY(tgt.z));
    ctx.rotate(-this.game.rig.heading());
    ctx.strokeStyle = 'rgba(235,245,230,.75)'; ctx.lineWidth = 1.4;
    ctx.strokeRect(-vw, -vh, vw * 2, vh * 2);
    ctx.restore();
    // 指北
    ctx.fillStyle = 'rgba(223,231,220,.85)';
    ctx.font = 'bold 11px ui-monospace, monospace';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('N▲', W - 18, 13);
  }


  // ===== 元进度 / 成就 / 设置 =====
  refreshMenuMeta() {
    const m = this.game.meta;
    const strip = this.root.querySelector('#meta-strip');
    if (strip) {
      const wr = m.games ? Math.round(m.wins / m.games * 100) : 0;
      strip.innerHTML = `<span>胜场 <b>${m.wins}</b>/${m.games}（${wr}%）</span><span>累计击毁 <b>${m.kills}</b></span>` +
        `<span>最高分 <b>${m.bestScore || '—'}</b>${m.bestScore ? ` · ${m.bestRank} 级` : ''}</span>`;
    }
    const unlocked = Object.keys(m.achievements).length;
    const cnt = this.root.querySelector('#achieve-count');
    if (cnt) cnt.textContent = `${unlocked}/${ACHIEVEMENTS.length}`;
    const sub = this.root.querySelector('#achieve-sub');
    if (sub) sub.textContent = unlocked ? `已解锁 ${unlocked} 项 · 点击查看成就墙` : '首胜 / 歼甲 / 占点 / 老兵满级…';
    this.syncSettings();
  }
  syncSettings() {
    const v = this.game.audioVolume;
    this.root.querySelectorAll('[data-vol]').forEach(el => {
      const k = (el as HTMLElement).dataset.vol as keyof typeof v;
      (el as HTMLInputElement).value = String(Math.round(v[k] * 100));
    });
    this.root.querySelectorAll('[data-vol-val]').forEach(el => {
      const k = (el as HTMLElement).dataset.volVal as keyof typeof v;
      el.textContent = String(Math.round(v[k] * 100));
    });
    this.root.querySelectorAll('[data-setting]').forEach(el => {
      const k = (el as HTMLElement).dataset.setting as 'shake' | 'healthBars';
      el.classList.toggle('active', !!this.game.settings[k]);
    });
  }
  openAchievements() {
    const m = this.game.meta;
    const cards = ACHIEVEMENTS.map(a => {
      const at = m.achievements[a.id];
      return `<div class="ach-card ${at ? 'unlocked' : 'locked'}">
        <span class="ach-ic">${a.icon}</span>
        <span class="ach-txt"><b>${a.name}</b><small>${a.desc}</small>
        ${at ? `<small class="ach-date">${new Date(at).toLocaleDateString('zh-CN')} 解锁</small>` : ''}</span>
      </div>`;
    }).join('');
    this.makeModal('成就墙', `<div class="net-sub">已解锁 <b>${Object.keys(m.achievements).length} / ${ACHIEVEMENTS.length}</b> · 胜场 ${m.wins} · 累计击毁 ${m.kills} · 占点 ${m.captures}</div>
      <div class="ach-grid">${cards}</div>`);
  }
  achievementToast(name: string, desc: string, icon: string) {
    const item = document.createElement('div');
    item.className = 'toast-item achieve';
    item.innerHTML = `<b>${icon} 成就解锁 · ${name}</b><span>${desc}</span>`;
    this.toastEl?.appendChild(item);
    const t = window.setTimeout(() => {
      item.style.opacity = '0'; item.style.transition = 'opacity .4s';
      setTimeout(() => item.remove(), 400);
    }, 4200);
    this.toastTimers.push(t);
    this.refreshMenuMeta();
  }

  // ===== 新手引导（分步，可跳过，localStorage: war_tutorial_done） =====
  private tutSteps = [
    { ev: 'deploy', title: '① 部署兵力', text: '点底部兵种卡选数量，再点己方半场（或拖线）一次放出编队。先补一支装甲+步兵混编。', hl: '#cardbar' },
    { ev: 'advance', title: '② 进攻推进', text: '框选编队后按 F（或右侧「指挥」页签「进攻推进」），全军向敌司令部攻击移动；学说 1/2/3 切换全军姿态。', hl: '#drawer-tabs' },
    { ev: 'skill', title: '③ 战术支援', text: '炮火 Z / 烟幕 X / 空袭 C：先选落点再确认。烟幕压制敌军、掩护推进，炮火空袭注意友军伤害。', hl: '#skillbar' },
    { ev: 'capture', title: '④ 争夺补给点', text: '派兵进驻地图上的补给点圈内占领，收入提升、还能在点内前沿部署。打崩敌 HQ 防线后进驻争夺圈获胜。', hl: '#minimap-wrap' },
  ];
  private maybeStartTutorial() {
    try { if (localStorage.getItem('war_tutorial_done')) return; } catch { return; }
    this.tutStep = 0;
    this.renderTutorial();
  }
  /** Game 事件钩子：deploy / advance / skill / capture 推进引导 */
  onBattleEvent(ev: string) {
    if (this.tutStep < 0 || this.tutStep >= this.tutSteps.length) return;
    if (this.tutSteps[this.tutStep].ev === ev) {
      this.tutStep++;
      if (this.tutStep >= this.tutSteps.length) this.finishTutorial(true);
      else this.renderTutorial();
    }
  }
  private renderTutorial() {
    const el = this.hud.querySelector('#tutorial') as HTMLElement;
    if (!el || this.tutStep < 0) return;
    const s = this.tutSteps[this.tutStep];
    el.style.display = 'block';
    el.innerHTML = `<div class="tut-box panel corner">
      <div class="tut-head"><b>${s.title}</b><span>${this.tutStep + 1}/${this.tutSteps.length}</span></div>
      <p>${s.text}</p>
      <div class="tut-btns"><button class="btn ghost" id="tut-skip">跳过引导</button>
      <button class="btn primary" id="tut-next">${this.tutStep === this.tutSteps.length - 1 ? '完成' : '知道了，下一步'}</button></div></div>`;
    this.hud.querySelectorAll('.tut-highlight').forEach(n => n.classList.remove('tut-highlight'));
    const hl = this.coarse && s.ev === 'advance' ? '#cmd-fab' : s.hl;
    this.hud.querySelector(hl)?.classList.add('tut-highlight');
    el.querySelector('#tut-skip')!.addEventListener('click', () => this.finishTutorial(false));
    el.querySelector('#tut-next')!.addEventListener('click', () => {
      this.tutStep++;
      if (this.tutStep >= this.tutSteps.length) this.finishTutorial(true);
      else this.renderTutorial();
    });
  }
  private finishTutorial(done: boolean) {
    this.tutStep = -1;
    try { localStorage.setItem('war_tutorial_done', '1'); } catch {}
    const el = this.hud.querySelector('#tutorial') as HTMLElement;
    if (el) el.style.display = 'none';
    this.hud.querySelectorAll('.tut-highlight').forEach(n => n.classList.remove('tut-highlight'));
    if (done) this.toast('引导完成 · 祝指挥顺利，指挥官', 'good');
  }

  // ===== 情境提示（克制：每类每局至多一次量级，间隔节流） =====
  private contextHints() {
    const game = this.game;
    if (game.gameOver || game.paused) return;
    const now = game.getElapsed();
    const fire = (key: string, gap: number, msg: string) => {
      if (now - (this.hintAt[key] ?? -999) < gap) return false;
      this.hintAt[key] = now;
      this.toast(msg, 'warn');
      return true;
    };
    // 指挥点积压：提醒部署/科技
    if (game.getCredit() >= 900 && game.getUnitCount('blue') < 34) {
      if (fire('credit', 120, '指挥点积压：部署增援或在右侧「科技」页签升级科技')) return;
    }
    // 我军被压制：提示烟幕
    const suppressed = game.units.some(u => u.team === 'blue' && u.alive() && game.tactical.suppressionOf(u) > 0.65);
    if (suppressed && game.skillState('smoke').cdLeft <= 0 && game.getCredit() >= 60) {
      if (fire('smoke', 90, '前线被火力压制：释放烟幕（X）掩护推进或撤退')) return;
    }
    // 后勤断裂：提示补给
    const starved = game.units.filter(u => u.team === 'blue' && u.alive() && !u.def.air && u.def.id !== 'hq')
      .filter(u => game.tactical.logisticsOf(u) < 0.38).length;
    if (starved >= 4) {
      if (fire('logistics', 120, `${starved} 个单位断补给：夺取补给点或部署补给卡车伴随`)) return;
    }
    // 防线突破：提示进驻
    const enemySiege = game.siege.states.find(s => s.team === 'red');
    if (enemySiege?.breached && !enemySiege.contested && enemySiege.progress < 0.05) {
      fire('breach', 60, '敌 HQ 防线已突破：派步兵/装甲进驻争夺圈完成占领');
    }
  }

  // ===== 受击方向红弧 =====
  private updateHitArc() {
    const el = this.hud.querySelector('#hit-arc') as HTMLElement;
    if (!el) return;
    const now = performance.now();
    const marks = this.game.hitMarkers.filter(m => now - m.at < 1600);
    if (!marks.length) { el.style.opacity = '0'; return; }
    const m = marks[marks.length - 1];
    const fade = 1 - (now - m.at) / 1600;
    el.style.opacity = String(Math.max(0, fade) * 0.9);
    el.style.transform = `translate(-50%,-50%) rotate(${m.angle}rad)`;
  }

  // ===== 同事系统容器：增援三选一 / 指挥官技能 / 天气 =====
  /** 增援三选一弹窗：父级在增援事件时调用，onPick 回调选择 id */
  renderReinforcement(choices: ReinforcementChoice[], onPick: (id: string) => void, title = '增援抵达 · 选择一支') {
    const el = this.hud.querySelector('#reinforce') as HTMLElement;
    if (!el) return;
    this.onReinforcePick = onPick;
    // 先只亮小徽标，玩家点击后再展开三选一（不强占屏幕）
    el.style.display = 'none';
    const badge = this.hud.querySelector('#reinforce-badge') as HTMLElement | null;
    if (badge) badge.style.display = '';
    el.innerHTML = `<div class="reinforce-box panel corner"><h3>${title}</h3>
      <div class="reinforce-row">${choices.map(c => `
        <button class="reinforce-card" data-reinforce="${c.id}">
          <span class="rc-ic">${c.icon || '◆'}</span><b>${c.name}</b>
          ${c.desc ? `<small>${c.desc}</small>` : ''}</button>`).join('')}
      </div></div>`;
    el.querySelectorAll('[data-reinforce]').forEach(b => b.addEventListener('click', () => {
      el.style.display = 'none';
      this.onReinforcePick?.((b as HTMLElement).dataset.reinforce!);
    }));
  }
  hideReinforcement() {
    const el = this.hud?.querySelector('#reinforce') as HTMLElement;
    if (el) el.style.display = 'none';
    const badge = this.hud?.querySelector('#reinforce-badge') as HTMLElement | null;
    if (badge) badge.style.display = 'none';
  }
  /** 指挥官技能列表（指挥面板容器）：父级灌数据 + 点击回调 */
  renderCommanderSkills(items: CommanderSkillItem[], onUse?: (id: string) => void) {
    if (onUse) this.onCommanderSkill = onUse;
    const list = this.hud?.querySelector('#commander-list');
    if (!list) return;
    list.innerHTML = items.length ? items.map(it => `
      <button class="tech-btn" data-commander="${it.id}" ${it.disabled || (it.cdLeft ?? 0) > 0 ? 'disabled' : ''}>
        <span class="tech-name">${it.name}</span>
        ${it.desc ? `<span class="tech-desc">${it.desc}</span>` : ''}
        <span class="tech-cost">${(it.cdLeft ?? 0) > 0 ? Math.ceil(it.cdLeft!) + 's' : it.cost != null ? '◈' + it.cost : ''}</span>
      </button>`).join('') : '<div class="hint">指挥官技能待命</div>';
    list.querySelectorAll('[data-commander]').forEach(b => b.addEventListener('click', () =>
      this.onCommanderSkill?.((b as HTMLElement).dataset.commander!)));
  }
  /** 天气 chip（顶栏）：传空字符串隐藏 */
  setWeather(text: string) {
    const el = this.hud?.querySelector('#weather-chip') as HTMLElement;
    if (!el) return;
    el.textContent = text;
    el.style.display = text ? '' : 'none';
  }

  dispose() {
    window.removeEventListener('keydown', this.onKey);
    this.toastTimers.forEach(t => clearTimeout(t));
  }
}

// 生成军事徽章风格的兵种图标（canvas，保证跨平台一致显示）
function makeUnitIcon(icon: string, color: string): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = 96; c.height = 96;
  const ctx = c.getContext('2d')!;
  // 背景徽章
  const grad = ctx.createLinearGradient(0, 0, 0, 96);
  grad.addColorStop(0, color + '38');
  grad.addColorStop(1, color + '08');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 96, 96);
  // 斜纹
  ctx.strokeStyle = color + '18';
  ctx.lineWidth = 3;
  for (let i = -96; i < 96; i += 14) {
    ctx.beginPath(); ctx.moveTo(i, 96); ctx.lineTo(i + 96, 0); ctx.stroke();
  }
  // 边框角标
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(6, 20); ctx.lineTo(6, 6); ctx.lineTo(20, 6); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(90, 76); ctx.lineTo(90, 90); ctx.lineTo(76, 90); ctx.stroke();
  // 符号
  ctx.font = '50px system-ui, "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(icon, 48, 50);
  return c;
}
