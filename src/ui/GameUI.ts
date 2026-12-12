// UI 系统：菜单、HUD、兵种卡片、小地图、选中面板、提示、结算
import { roleMeta, statBar } from '../units/roles';
import { PHASE_LABEL } from '../systems/Tactical';
import { Game } from '../core/Game';
import { DEPLOYABLES, CATEGORY_LABEL, Category, UnitDef, DEF_BY_ID, TEAM_COLOR_CSS } from '../units/types';
import { Difficulty } from '../systems/AI';
import { Doctrine } from '../systems/Command';

export class GameUI {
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
          <div class="brand-mini">⚔ <span>战争沙盘</span> <span style="color:#6f7d6d;font-size:11px">/ GOD OF WAR</span></div>
          <div class="vs-badge" id="mode-badge">模式</div>
        </div>
        <div class="top-right">
          <div class="stat"><span class="l">指挥点</span><span class="v credit-num" id="credit">0</span></div>
          <div class="stat"><span class="l">击毁</span><span class="v" id="kill">0</span></div>
          <div class="stat"><span class="l">损失</span><span class="v" id="loss">0</span></div>
          <div class="stat"><span class="l">作战时长</span><span class="v" id="time">00:00</span></div>
          <button class="icon-btn" id="btn-pause" title="暂停 (Esc)">⏸</button>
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
          <div class="pnl-title"><span>战术地图</span><b>◉ LIVE</b></div>
          <div id="minimap"><canvas width="380" height="380"></canvas></div>
        </div>
        <div class="pnl corner panel">
          <div class="pnl-title"><span>视角</span></div>
          <div class="ctrl-grid">
            <button class="btn" data-cam="overview">全局</button>
            <button class="btn" data-cam="blue">蓝军</button>
            <button class="btn" data-cam="red">红军</button>
            <button class="btn" data-cam="tactical">战术</button>
          </div>
          <div class="hint" style="margin-top:8px">左键拖动旋转 · 右键平移 · 滚轮缩放 · WASD 移动视角</div>
        </div>
      </div>

      <div id="selpanel" class="panel corner"></div>
      <div id="toast"></div>
      <div class="card-info" id="card-info"></div>
      <div id="cmdpanel" class="panel corner">
        <div class="cmd-sec">
          <div class="cmd-sec-t"><span>战术预案</span><b id="doc-label">全线进攻</b></div>
          <div class="doctrine-row" id="doctrine-row">
            <button class="doc-btn active" data-doc="assault"><span class="di">⚔</span>全线进攻</button>
            <button class="doc-btn" data-doc="breakthrough"><span class="di">🎯</span>重点突破</button>
            <button class="doc-btn" data-doc="defend"><span class="di">🛡</span>固守防御</button>
          </div>
          <button class="focus-btn" id="btn-focus">◎ 指定进攻区域</button>
        </div>
        <div class="cmd-sec">
          <div class="cmd-sec-t"><span>资源调配</span><b>工业/军费/科技</b></div>
          <div class="alloc-row"><span class="al">工业</span><input type="range" id="alloc-industry" min="0" max="100" value="34"><span class="av" id="val-industry">34</span></div>
          <div class="alloc-row"><span class="al">军费</span><input type="range" id="alloc-finance" min="0" max="100" value="33"><span class="av" id="val-finance">33</span></div>
          <div class="alloc-row"><span class="al">科技</span><input type="range" id="alloc-tech" min="0" max="100" value="33"><span class="av" id="val-tech">33</span></div>
          <div class="alloc-eff" id="alloc-eff"></div>
        </div>
        <div class="cmd-sec">
          <div class="cmd-sec-t"><span>战区补给点</span><b id="cap-count">0 / 5</b></div>
          <div class="cap-list" id="cap-list"></div>
          <div class="strat-row">
            <div class="strat-bar"><i id="strat-fill" style="width:0%"></i></div>
            <div class="strat-txt" id="strat-txt">控制多数据点赢取战略胜利</div>
          </div>
        </div>
      </div>
      <div id="cardbar"><div class="cat-tabs" id="cat-tabs"></div><div class="cards" id="cards"></div></div>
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
    hud.querySelectorAll('[data-cam]').forEach(b => {
      b.addEventListener('click', () => {
        this.game.rig.preset((b as HTMLElement).dataset.cam as any);
        this.toast(`视角：${(b as HTMLElement).textContent}`, 'good');
      });
    });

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
      <button class="btn primary" id="pz-resume">继续作战</button>
      <button class="btn" id="pz-restart">重新开始</button>
      <button class="btn ghost" id="pz-menu">返回主菜单</button>
    </div>`;
    this.root.appendChild(this.pauseEl);
    this.pauseEl.querySelector('#pz-resume')!.addEventListener('click', () => this.togglePause());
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
            <kbd>左键</kbd> 选卡部署 · <kbd>右键</kbd> 移动指令 · <kbd>1-9</kbd> 快速选卡 ·
            右下<b>军事面板</b>切换战术预案/指定进攻区域/调配资源 · <kbd>空格</kbd> 暂停
          </div>
        </div>
        <div class="mode-card panel corner">
          <h3>选择作战模式</h3>
          <button class="mode-btn active" data-mode="pve">
            <span class="ic">🤖</span><span><span class="t">人机对战 · PVE</span><span class="d">对抗 AI 指挥官，三档难度，无限波次</span></span><span class="tag">推荐</span>
          </button>
          <button class="mode-btn" data-mode="pvp">
            <span class="ic">⚔</span><span><span class="t">实时对战 · PVP</span><span class="d">创建或加入房间，与真人玩家实时对战</span></span><span class="tag">在线</span>
          </button>
          <button class="mode-btn" id="lb-btn" style="margin-top:6px">
            <span class="ic">🏆</span><span><span class="t">战争功勋榜</span><span class="d">查看全球指挥官战绩排名</span></span><span class="tag">TiDB</span>
          </button>
          <h3 style="margin-top:8px">AI 难度</h3>
          <div class="diff-row">
            <button class="btn" data-diff="recruit">新兵</button>
            <button class="btn primary" data-diff="veteran">老兵</button>
            <button class="btn" data-diff="elite">精英</button>
          </div>
          <div style="height:12px"></div>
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
    const m = this.makeModal('🏆 战争功勋榜', `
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
    const menu = this.root.querySelector('#menu') as HTMLElement;
    if (menu) menu.style.display = 'none';
    this.hud.style.display = 'block';
    const badge = this.hud.querySelector('#mode-badge')!;
    badge.innerHTML = mode === 'pve' ? `模式 <b>PVE</b> · ${this.difficulty === 'recruit' ? '新兵' : this.difficulty === 'veteran' ? '老兵' : '精英'}` : `模式 <b>PVP</b> · 实时对战`;
    this.toast(mode === 'pve' ? '攻坚战：打崩敌方 HQ 防线，再派兵占领！' : '攻坚战：等待房间玩家', 'good');
  }

  private buildCommandPanel() {
    const panel = this.hud.querySelector('#cmdpanel')!;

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
    list.forEach((def, i) => {
      const card = document.createElement('div');
      card.className = 'card';
      card.dataset.id = def.id;
      const canvas = makeUnitIcon(def.icon, def.iconColor);
      const meta = roleMeta(def);
      card.innerHTML = `
        <span class="code">${def.code}</span>
        ${i < 9 ? `<span class="key">${i + 1}</span>` : ''}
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

  private onCardClick(def: UnitDef) {
    if (!this.game.canDeploy(def)) { this.toast(`指挥点不足（需要 ${def.cost}）`, 'warn'); return; }
    this.game.selectCard(this.game.getActiveCard()?.id === def.id ? null : def);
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
  }

  setSelectedUnit(u: import('../units/Unit').Unit | null) {
    const p = this.selPanel;
    if (!u) { p.style.display = 'none'; return; }
    p.style.display = 'block';
    const hp = Math.round(u.hp / u.maxHp * 100);
    const m = roleMeta(u.def);
    const task = u.assaultMode ? '突入占领'
      : u.siegeTarget ? '攻坚司令部'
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
      <div class="hint" style="margin-top:8px">右键点击地形下达移动指令（12 秒内不被阵型覆盖）</div>`;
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

  showResult(win: boolean, stats: { time:number; killed:number; lost:number; deployed:number }) {
    const box = this.resultEl.querySelector('#result-box')!;
    const mm = Math.floor(stats.time / 60).toString().padStart(2, '0');
    const ss = Math.floor(stats.time % 60).toString().padStart(2, '0');
    box.innerHTML = `
      <div class="verdict ${win ? 'win' : 'lose'}">${win ? 'VICTORY' : 'DEFEAT'}</div>
      <div class="vsub">${win ? '敌方司令部已被占领 · 全面胜利' : '己方司令部失守 · 作战失败'}</div>
      <div class="result-grid">
        <div class="s"><div class="l">作战时长</div><div class="v">${mm}:${ss}</div></div>
        <div class="s"><div class="l">击毁</div><div class="v">${stats.killed}</div></div>
        <div class="s"><div class="l">损失</div><div class="v">${stats.lost}</div></div>
        <div class="s"><div class="l">部署</div><div class="v">${stats.deployed}</div></div>
        <div class="s"><div class="l">控制点</div><div class="v">${this.game.capture.ownedCount('blue')}/${this.game.capture.totalCount}</div></div>
      </div>
      <div class="btnrow">
        <button class="btn primary" id="res-again">再战一场</button>
        <button class="btn" id="res-menu">返回主菜单</button>
      </div>`;
    this.resultEl.style.display = 'flex';
    box.querySelector('#res-again')!.addEventListener('click', () => { this.game.reset(); this.hideResult(); });
    box.querySelector('#res-menu')!.addEventListener('click', () => { this.hideResult(); this.showMenu(); });
  }

  hideResult() { this.resultEl.style.display = 'none'; }
  showMenu() { const m = this.root.querySelector('#menu') as HTMLElement; if (m) m.style.display = 'flex'; this.hud.style.display = 'none'; }

  private togglePause() {
    this.game.pause(!this.game.paused);
    this.pauseEl.style.display = this.game.paused ? 'flex' : 'none';
  }

  private onKey = (e: KeyboardEvent) => {
    const tag = (e.target as HTMLElement)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (e.key === ' ') { e.preventDefault(); this.togglePause(); return; }
    if (e.key === 'Escape') { this.game.clearSelection(); return; }
    if (/^[1-9]$/.test(e.key)) {
      const idx = parseInt(e.key) - 1;
      const cards = this.hud.querySelectorAll('.card');
      if (cards[idx]) {
        const def = DEF_BY_ID[(cards[idx] as HTMLElement).dataset.id!];
        if (def) {
          if (!this.game.canDeploy(def)) this.toast(`指挥点不足（需要 ${def.cost}）`, 'warn');
          else this.game.selectCard(this.game.getActiveCard()?.id === def.id ? null : def);
        }
      }
    }
  };

  update(_dt: number) {
    if (this.hud.style.display === 'none') return;
    const game = this.game;
    this.creditEl.textContent = String(game.getCredit());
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
    if (this.capT > 0.25) { this.capT = 0; this.updateCapturePanel(); }

    // 攻坚目标进度
    // 战役态势：兵力对比 + 双方阶段
    const tac = game.tactical;
    const sb = tac.strength.blue, sr = tac.strength.red, sum = Math.max(1, sb + sr);
    (this.hud.querySelector('#cmp-b') as HTMLElement).style.width = (sb / sum * 100).toFixed(1) + '%';
    (this.hud.querySelector('#cmp-r') as HTMLElement).style.width = (sr / sum * 100).toFixed(1) + '%';
    (this.hud.querySelector('#cmp-pb') as HTMLElement).textContent = PHASE_LABEL[tac.phase.blue];
    (this.hud.querySelector('#cmp-pr') as HTMLElement).textContent = PHASE_LABEL[tac.phase.red];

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

    this.mapT += _dt;
    if (this.mapT > 0.08) { this.mapT = 0; this.drawMinimap(); }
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

  private drawMinimap() {
    const ctx = this.mapCtx;
    const W = this.mapCanvas.width, H = this.mapCanvas.height;
    const half = 320; // FIELD_SIZE / 2
    ctx.fillStyle = '#1b231b'; ctx.fillRect(0, 0, W, H);
    // 网格
    ctx.strokeStyle = 'rgba(150,180,140,.08)'; ctx.lineWidth = 1;
    for (let i = 1; i < 8; i++) {
      ctx.beginPath(); ctx.moveTo(i*W/8, 0); ctx.lineTo(i*W/8, H); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, i*H/8); ctx.lineTo(W, i*H/8); ctx.stroke();
    }
    const toX = (x:number) => (x+half)/(half*2)*W;
    const toY = (z:number) => (z+half)/(half*2)*H;
    // 战壕带（前沿壕大致位置）
    ctx.strokeStyle = 'rgba(150,130,90,.28)'; ctx.lineWidth = 3; ctx.setLineDash([4,4]);
    for (const bz of [104,160,216,-104,-160,-216]) {
      ctx.beginPath(); ctx.moveTo(0, toY(bz)); ctx.lineTo(W, toY(bz)); ctx.stroke();
    }
    ctx.setLineDash([]);
    // 占领区
    for (const z of this.game.capture.zones) {
      const cx = toX(z.x), cy = toY(z.z), rr = z.radius/(half*2)*W;
      const col = z.contested ? '#ffd24a' : z.owner === 'blue' ? '#3f8fd6' : z.owner === 'red' ? '#d6453f' : '#8a8f86';
      ctx.beginPath(); ctx.arc(cx, cy, rr, 0, Math.PI*2);
      ctx.fillStyle = col + '22'; ctx.fill();
      ctx.strokeStyle = col; ctx.lineWidth = 1.5; ctx.stroke();
      ctx.fillStyle = col; ctx.font = 'bold 13px ui-monospace, monospace';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(z.id, cx, cy);
    }
    // 司令部攻坚圈（争夺圈 + 占领进度）
    for (const s of this.game.siege.states) {
      const hz = s.group.position.z;
      const cx = toX(s.group.position.x), cy = toY(hz);
      const rr = 40 / (half*2) * W;
      const stCol = s.contested ? '#ffd24a' : s.breached ? '#ff9a6a' : TEAM_COLOR_CSS[s.team];
      ctx.beginPath(); ctx.arc(cx, cy, rr, 0, Math.PI*2);
      ctx.strokeStyle = stCol; ctx.lineWidth = s.breached ? 2.5 : 1.5;
      ctx.setLineDash(s.breached ? [] : [4,3]); ctx.stroke(); ctx.setLineDash([]);
      // 占领进度环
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
      const cx = toX(focus.x), cy = toY(focus.z), rr = focus.radius/(half*2)*W;
      ctx.beginPath(); ctx.arc(cx, cy, rr, 0, Math.PI*2);
      ctx.strokeStyle = '#ff8a5a'; ctx.lineWidth = 2; ctx.setLineDash([5,3]); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = '#ff8a5a'; ctx.font = 'bold 12px ui-monospace, monospace';
      ctx.textAlign = 'center'; ctx.fillText('◎', cx, cy);
    }
    // 单位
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
    }
    // 相机视野中心
    const tgt = this.game.rig.target;
    ctx.strokeStyle = 'rgba(255,255,255,.5)'; ctx.lineWidth = 1;
    ctx.strokeRect(toX(tgt.x)-8, toY(tgt.z)-8, 16, 16);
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
