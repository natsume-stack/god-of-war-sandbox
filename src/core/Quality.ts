// 自适应画质调度器（流畅优先、保清晰）：
// 起始档按 GPU 粗估（独显顶档 / 核显中档起步，不再一律顶档卡死中端机），
// 首帧后 ~4s 为校准期：降档间隔 300ms、严重掉帧跳 2~3 档、余量充足快速回升；
// 校准期后降档间隔 550ms（旧版 1400ms+宽容阈值，从顶档降到 medium 要卡 ~8s），
// 升级仍慢（3.5s 持续余量）且升后短时再降会加重升级门槛（防振荡）。
// 阶梯顺序不变：先收剔除半径/GTAO 分辨率/植被/阴影频率，最后才小步降 DPR。
// 另加画布像素预算封顶：DPR 再高总像素不超过模式预算（防 4K×2.5 填充爆炸），
// 常规屏幕（≤1440p CSS）不受影响，清晰度不靠糊换帧率。

export type QualityMode = 'auto' | 'clarity' | 'balanced' | 'smooth';
export type PostFxTier = 'high' | 'medium' | 'low';

export interface QualityState {
  pixelRatio: number;
  postfx: PostFxTier;
  shadows: boolean;
  shadowMapSize: number;
  particleScale: number;
  /** 植被/散布实例密度系数（1=全量，降级时先砍远景小件再砍密度） */
  vegDensity: number;
  /** 小件距离剔除半径上限（米），低视角下远景整块剔除 */
  cullDistance: number;
  /** GTAO 渲染分辨率缩放（0.5=半分辨率，接触遮蔽观感几乎不变） */
  gtaoScale: number;
  /** 阴影图更新频率 Hz（顶档 30：4096 分辨率不变，移动单位影子 30Hz 刷新肉眼难辨，
   *  省一半阴影 pass 的 draw call；旧顶档 60=每帧整遍重渲投射者） */
  shadowHz: number;
  fps: number;
  /** EMA 帧耗时 ms（perf 显示用） */
  frameMs: number;
  tier: number; // 降级阶梯档位，0 = 最高画质，越大越省
  /** GPU 粗估档：0 强独显 / 1 中档或未知 / 2 核显·移动中端 / 3 弱核显 */
  gpuTier: number;
}

/** 全局性能调谐总线：QualityGovernor 每次 emit 写入，Terrain/Props/Trenches/PostFX
 *  自驱动读取（onBeforeRender 节流 tick），无需 Game 逐项接线。
 *  lodCallbacks：Props/Trenches 注册的距离剔除回调，由地形 mesh 的 tick 统一驱动。 */
export const perfTuning = {
  vegDensity: 1,
  cullDistance: 520,
  gtaoScale: 0.5, // 默认半分辨率 GTAO：接触 AO 是低频信号，半分辨率+去噪观感不变，省 ~75% AO 填充
  shadowHz: 30,
  lodCallbacks: [] as ((camPos: { x: number; y: number; z: number }) => void)[],
  stats: {
    drawCalls: 0, triangles: 0,          // renderer.info 全帧累计（PostFX 关 autoReset 后手动 reset 写入）
    programs: 0,                          // 已编译 shader program 数
    postfxPasses: 0,                      // 本帧全屏 pass 估算数（PostFX 写入）
    activeParticles: 0,                   // Effects 活跃粒子数（Game 写入）
    frameMs: 0, tier: 0,                 // EMA 帧耗时 / 当前阶梯档（Governor 写入）
    lodChunks: 0, lodVisibleChunks: 0,   // LOD 注册分块 / 当前可见
    lodInstances: 0, lodVisibleInstances: 0,
    shadowUpdates: 0,                    // 累计阴影图实际重渲次数
  },
};

/** 按 WEBGL_debug_renderer_info 字符串粗估 GPU 档（0 强 / 1 中 / 2 核显 / 3 弱）。
 *  只决定起始档，校准期帧率实测会快速纠正误判（强卡误判低档 ~1s 内回升）。 */
export function estimateGpuTier(renderer: string | null | undefined, isMobile: boolean): number {
  const r = (renderer || '').toLowerCase();
  if (!r) return isMobile ? 2 : 1;
  // 强独显 / Apple Silicon 桌面 / 旗舰移动 GPU
  if (/rtx|radeon rx [5-9]|rx 5[6-9]00|rx 6[6-9]00|rx 7[6-9]00|gtx 1[6-9]|gtx 10[7-9]0|arc a[5-9]|apple m[1-9]|adreno \(tm\) 7|adreno 7|mali-g7[1-9]|xclipse 9/.test(r)) return 0;
  // 弱核显：老 Intel HD / UHD 6xx / 入门移动 GPU
  if (/intel.*hd graphics (4|5)|uhd graphics 6|hd graphics 6[0-2]0|adreno \(tm\) [45]|adreno [45]|mali-g5[0-2]|powervr|swiftshader|llvmpipe|software/.test(r)) return 3;
  // 核显 / 移动中端：Iris Xe、UHD 7xx、AMD APU 核显、Adreno 6、Mali-G5x/G6x、Apple A 系
  if (/iris|uhd graphics|intel.*graphics|radeon\(tm\) graphics|radeon graphics|vega|adreno|mali|apple a1[0-9]|apple gpu/.test(r)) return 2;
  // 中档独显（GTX 1050/1060、RX 560/580、Arc A3 等）与未知桌面卡
  if (/gtx|radeon|geforce|arc|nvidia|amd/.test(r)) return 1;
  return isMobile ? 2 : 1;
}

interface Rung {
  postfx: PostFxTier;
  shadows: boolean;
  shadowMapSize: number;
  particleScale: number;
  pixelRatio: number;
  vegDensity: number;
  cullDistance: number;
  gtaoScale: number;
  shadowHz: number;
}

interface Profile {
  targetFps: number;
  dprFloor: number;
  dprCap: number;
  maxPixels: number; // 画布像素预算（CSS 像素 × DPR² 上限）
  startTier: number;
}

const STORAGE_KEY = 'war-quality-mode';
const DPR_STEP = 0.07;
const DOWN_INTERVAL_MS = 550;    // 校准期后两次降级最小间隔（旧 1400：反应太慢是卡顿主因之一）
const CAL_DOWN_INTERVAL_MS = 300; // 校准期内降级间隔
const UP_HEADROOM_MS = 3500;     // 升级前需持续有余量的时长
const CAL_UP_HEADROOM_MS = 700;  // 校准期内回升所需余量时长（纠正保守起步）
const WARMUP_MS = 900;           // 启动/切模式后着色器编译期不判罚（旧 2500 太久）
const CALIBRATE_MS = 4000;       // warmup 后校准期长度：快降快升，之后转稳态滞回
const SPIKE_MS = 120;            // 切后台/编译长卡顿尖峰丢弃（持续低帧 50ms 级仍计入判罚）

function loadMode(): QualityMode {
  try {
    const m = localStorage.getItem(STORAGE_KEY);
    if (m === 'auto' || m === 'clarity' || m === 'balanced' || m === 'smooth') return m;
  } catch { /* 隐私模式等 */ }
  return 'auto';
}

export class QualityGovernor {
  private isMobile: boolean;
  private nativeDpr: number;
  private maxDpr: number; // 起始上限 min(native,2.5)
  private gpuTier: number;
  private viewportPixels: number; // CSS 像素数（w*h），像素预算封顶用；0=未知不封顶
  private onChange: (s: QualityState) => void;
  private _mode: QualityMode;
  private profile: Profile;
  private ladder: Rung[] = [];
  private tier = 0;

  // 帧耗时统计：EMA + 近 120 帧环形缓冲算 p90，取较严者判罚。
  // 预分配定长缓冲：旧实现每帧 push/shift + [...ring].sort() 分配新数组，GC 压力源之一。
  private emaMs = 16.7;
  private ring = new Float32Array(120);
  private ringScratch = new Float32Array(120);
  private ringHead = 0;
  private ringCount = 0;
  private elapsedMs = 0;       // 累计有效帧时长（做时钟，避免依赖墙钟）
  private warmupUntil = WARMUP_MS;
  private calibrateUntil = WARMUP_MS + CALIBRATE_MS;
  private lastDownAt = -Infinity;
  private lastUpAt = -Infinity;
  private flipPenalty = 1;     // 升后短时再降 → 升级门槛倍增（防振荡），稳定后衰减
  private headroomMs = 0;      // 连续有余量累计
  private framesSeen = 0;

  constructor(opts: {
    isMobile: boolean; nativeDpr: number;
    gpuRenderer?: string | null; viewportPixels?: number;
    onChange: (s: QualityState) => void;
  }) {
    this.isMobile = opts.isMobile;
    const native = Math.max(1, opts.nativeDpr || 1);
    this.nativeDpr = native;
    this.maxDpr = Math.min(native, 2.5);
    this.gpuTier = estimateGpuTier(opts.gpuRenderer, opts.isMobile);
    this.viewportPixels = opts.viewportPixels && opts.viewportPixels > 0 ? opts.viewportPixels : 0;
    this.onChange = opts.onChange;
    this._mode = loadMode();
    this.profile = this.profileFor(this._mode);
    this.rebuildLadder();
    this.tier = Math.min(this.profile.startTier, this.ladder.length - 1);
    // 初始档位异步通知一次：接线方只挂 onChange 也能拿到起始档；
    // 若接线方同时手动应用 state，重复应用是幂等的。
    queueMicrotask(() => this.emit());
  }

  get mode(): QualityMode { return this._mode; }
  get gpuTierEstimate(): number { return this.gpuTier; }

  get state(): QualityState {
    const r = this.ladder[this.tier];
    return {
      pixelRatio: r.pixelRatio,
      postfx: r.postfx,
      shadows: r.shadows,
      shadowMapSize: r.shadowMapSize,
      particleScale: r.particleScale,
      vegDensity: r.vegDensity,
      cullDistance: r.cullDistance,
      gtaoScale: r.gtaoScale,
      shadowHz: r.shadowHz,
      fps: Math.round(1000 / Math.max(1, this.emaMs)),
      frameMs: Math.round(this.emaMs * 10) / 10,
      tier: this.tier,
      gpuTier: this.gpuTier,
    };
  }

  setMode(m: QualityMode): void {
    this._mode = m;
    try { localStorage.setItem(STORAGE_KEY, m); } catch { /* ignore */ }
    this.profile = this.profileFor(m);
    this.rebuildLadder();
    this.tier = Math.min(this.profile.startTier, this.ladder.length - 1);
    this.headroomMs = 0;
    this.lastDownAt = -Infinity;
    this.flipPenalty = 1;
    this.warmupUntil = this.elapsedMs + 500; // 切档重编译短暂宽限
    this.calibrateUntil = this.warmupUntil + CALIBRATE_MS; // 切档后重新快速校准
    this.emit();
  }

  /** 窗口尺寸变化：更新像素预算封顶（全屏切换后 DPR 上限随之调整），档位不变。 */
  setViewport(cssPixels: number): void {
    if (!(cssPixels > 0) || Math.abs(cssPixels - this.viewportPixels) < 4096) return;
    this.viewportPixels = cssPixels;
    const before = this.ladder[this.tier]?.pixelRatio;
    this.profile = this.profileFor(this._mode);
    this.rebuildLadder();
    this.tier = Math.min(this.tier, this.ladder.length - 1);
    if (this.ladder[this.tier].pixelRatio !== before) this.emit();
  }

  /** 每帧喂帧耗时（ms）。切后台/编译的大尖峰自动丢弃。 */
  update(frameMs: number): void {
    if (!Number.isFinite(frameMs) || frameMs <= 0 || frameMs > SPIKE_MS) return;
    this.elapsedMs += frameMs;
    this.framesSeen++;
    // EMA：掉帧时快速跟上（alpha 0.12），恢复时慢速回落（滞回）
    const alpha = frameMs > this.emaMs ? 0.12 : 0.04;
    this.emaMs += (frameMs - this.emaMs) * alpha;
    this.ring[this.ringHead] = frameMs;
    this.ringHead = (this.ringHead + 1) % this.ring.length;
    if (this.ringCount < this.ring.length) this.ringCount++;
    if (this.elapsedMs < this.warmupUntil || this.framesSeen < 20) return;

    const effMs = this.effectiveMs();
    const targetMs = 1000 / this.profile.targetFps;
    const calibrating = this.elapsedMs < this.calibrateUntil;

    // ---- 降级：快（校准期更快、跳档更果断） ----
    if (effMs > targetMs * 1.10 && this.tier < this.ladder.length - 1) {
      // DPR 档（tier≥8）降级间隔拉长到 700ms：改 DPR 触发渲染目标重分配，
      // 需等新分辨率帧耗时稳定再判，避免校准期一口气跌穿到 DPR 下限丢清晰度。
      const interval = this.tier >= 8 ? 700 : calibrating ? CAL_DOWN_INTERVAL_MS : DOWN_INTERVAL_MS;
      if (this.elapsedMs - this.lastDownAt >= interval) {
        const jump = effMs > targetMs * 2.6 ? 3 : effMs > targetMs * 1.7 ? 2 : 1;
        this.tier = Math.min(this.ladder.length - 1, this.tier + jump);
        // 刚升上来又降回去 = 振荡：后续升级门槛翻倍（上限 4 倍）
        if (this.elapsedMs - this.lastUpAt < 8000) this.flipPenalty = Math.min(4, this.flipPenalty * 2);
        this.lastDownAt = this.elapsedMs;
        this.headroomMs = 0;
        this.ringCount = 0; this.ringHead = 0;
        this.emaMs = Math.min(this.emaMs, targetMs * 1.2);
        this.emit();
      }
      return;
    }

    // ---- 升级：校准期快（纠正保守起步），稳态慢（防振荡） ----
    if (this.tier > 0) {
      // 60Hz 屏幕帧耗时下限 ~16.7ms：目标 ≥50fps 时以“贴着刷新率跑”视为满余量，
      // 否则 balanced/smooth 在 60Hz 屏上永远升不回去。
      const headroomThreshold = calibrating
        ? Math.max(targetMs * 0.78, 17.2) // 校准期要求明确余量；17.2 兜底 60Hz vsync 下限（16.7ms），否则贴刷新率跑也升不回去
        : this.profile.targetFps >= 50
          ? Math.max(targetMs * 0.85, 17.2)
          : targetMs * 0.85;
      if (effMs < headroomThreshold) {
        this.headroomMs += frameMs * (effMs < 14 ? 2 : 1);
        const need = calibrating ? CAL_UP_HEADROOM_MS : UP_HEADROOM_MS * this.flipPenalty;
        if (this.headroomMs >= need) {
          this.tier -= 1;
          this.headroomMs = 0;
          this.lastUpAt = this.elapsedMs;
          // 升级后观察期：新档若扛不住，降级间隔从此刻重新计（校准期短、稳态 2.5s）
          this.lastDownAt = this.elapsedMs - (calibrating ? CAL_DOWN_INTERVAL_MS : DOWN_INTERVAL_MS)
            + (calibrating ? 900 : 2500);
          this.emit();
        }
      } else {
        this.headroomMs = 0;
        if (!calibrating && this.elapsedMs - this.lastUpAt > 30000) this.flipPenalty = 1;
      }
    }
  }

  // p90 与 EMA 取较严：偶发长帧（爆炸同屏）会拉高 p90，但单帧尖峰已被丢弃/稀释。
  // 拷贝到预分配 scratch 后原地排序，零分配。
  private effectiveMs(): number {
    if (this.ringCount < 30) return this.emaMs;
    const n = this.ringCount;
    this.ringScratch.set(this.ring.subarray(0, n));
    const view = this.ringScratch.subarray(0, n).sort();
    const p90 = view[Math.min(n - 1, Math.floor(n * 0.9))];
    return Math.max(this.emaMs, p90 * 0.92);
  }

  private profileFor(mode: QualityMode): Profile {
    const cap = this.maxDpr;
    // 起始档按 GPU 粗估：强独显 0 / 中档 2 / 核显 4(medium) / 弱核显 6(low)；
    // clarity 尊重用户选择基本顶档起步（弱核显也只退 2 档），smooth 整体再退 2 档。
    const autoStart = [0, 2, 4, 6][this.gpuTier];
    let p: Profile;
    switch (mode) {
      case 'clarity': // 清晰优先：DPR 上限 3、下限 1.5，≥40fps 不降
        p = { targetFps: 40, dprFloor: Math.min(1.5, cap), dprCap: Math.min(this.nativeDpr, 3), maxPixels: 11_500_000, startTier: this.gpuTier >= 3 ? 2 : 0 };
        break;
      case 'balanced':
        p = { targetFps: 52, dprFloor: Math.min(1.0, cap), dprCap: cap, maxPixels: 8_300_000, startTier: autoStart };
        break;
      case 'smooth': // 流畅优先：目标 55、DPR 封顶 1.5、像素预算更紧
        p = { targetFps: 55, dprFloor: Math.min(0.75, cap), dprCap: Math.min(cap, 1.5), maxPixels: 5_200_000, startTier: Math.min(7, autoStart + 2) };
        break;
      case 'auto': default:
        p = { targetFps: 48, dprFloor: Math.min(1.0, cap), dprCap: cap, maxPixels: 8_300_000, startTier: autoStart };
        break;
    }
    // 画布像素预算封顶：CSS 像素 × DPR² ≤ maxPixels（约 4K 总量）。
    // 只在超大屏/高 DPR 组合时收 DPR，常规屏幕顶档 DPR 不变。
    if (this.viewportPixels > 0) {
      const budgetCap = Math.sqrt(p.maxPixels / this.viewportPixels);
      p.dprCap = Math.max(p.dprFloor, Math.min(p.dprCap, budgetCap));
    }
    return p;
  }

  // 降级阶梯：先收远景剔除半径 → GTAO 分辨率 → 植被密度 → 阴影更新频率/尺寸 →
  // 关 GTAO（medium）→ 关后期（low）→ DPR 小步 → 末档关阴影。
  // DPR（清晰度）依然最后才让步；阴影顶档 30Hz（分辨率 4096 不变）。
  private rebuildLadder(): void {
    const { dprCap, dprFloor } = this.profile;
    const top = Math.round(dprCap * 100) / 100;
    const base = { vegDensity: 1, cullDistance: 520, gtaoScale: 0.5, shadowHz: 30 };
    const head: Rung[] = [
      { postfx: 'high', shadows: true, shadowMapSize: 4096, particleScale: 1.3, pixelRatio: top, ...base },
      { postfx: 'high', shadows: true, shadowMapSize: 4096, particleScale: 1.15, pixelRatio: top, ...base, cullDistance: 400 },
      { postfx: 'high', shadows: true, shadowMapSize: 4096, particleScale: 1.0, pixelRatio: top, ...base, cullDistance: 320, gtaoScale: 0.4 },
      { postfx: 'high', shadows: true, shadowMapSize: 2048, particleScale: 1.0, pixelRatio: top, ...base, cullDistance: 280, gtaoScale: 0.35, vegDensity: 0.8, shadowHz: 20 },
      { postfx: 'medium', shadows: true, shadowMapSize: 2048, particleScale: 0.9, pixelRatio: top, ...base, cullDistance: 240, vegDensity: 0.65, shadowHz: 20 },
      { postfx: 'medium', shadows: true, shadowMapSize: 1024, particleScale: 0.8, pixelRatio: top, ...base, cullDistance: 200, vegDensity: 0.5, shadowHz: 15 },
      { postfx: 'low', shadows: true, shadowMapSize: 1024, particleScale: 0.65, pixelRatio: top, ...base, cullDistance: 170, vegDensity: 0.4, shadowHz: 12 },
      { postfx: 'low', shadows: true, shadowMapSize: 512, particleScale: 0.5, pixelRatio: top, ...base, cullDistance: 150, vegDensity: 0.35, shadowHz: 10 },
    ];
    const rungs = [...head];
    // DPR 小步下降到模式下限
    let dpr = top;
    while (dpr - DPR_STEP >= dprFloor - 1e-6) {
      dpr = Math.round((dpr - DPR_STEP) * 100) / 100;
      rungs.push({ postfx: 'low', shadows: true, shadowMapSize: 512, particleScale: 0.45, pixelRatio: Math.max(dpr, dprFloor), vegDensity: 0.35, cullDistance: 150, gtaoScale: 0.35, shadowHz: 10 });
    }
    if (rungs[rungs.length - 1].pixelRatio > dprFloor + 1e-6) {
      rungs.push({ postfx: 'low', shadows: true, shadowMapSize: 512, particleScale: 0.45, pixelRatio: dprFloor, vegDensity: 0.35, cullDistance: 150, gtaoScale: 0.35, shadowHz: 10 });
    }
    // 末档：关阴影保命（只在持续严重掉帧时才走到）
    rungs.push({ postfx: 'low', shadows: false, shadowMapSize: 512, particleScale: 0.35, pixelRatio: dprFloor, vegDensity: 0.3, cullDistance: 130, gtaoScale: 0.35, shadowHz: 8 });
    this.ladder = rungs;
  }

  private emit(): void {
    const s = this.state;
    // 写入全局调谐总线：场景 LOD/GTAO/阴影节流自驱动生效，Game 无需逐项接线
    perfTuning.vegDensity = s.vegDensity;
    perfTuning.cullDistance = s.cullDistance;
    perfTuning.gtaoScale = s.gtaoScale;
    perfTuning.shadowHz = s.shadowHz;
    perfTuning.stats.tier = s.tier;
    perfTuning.stats.frameMs = s.frameMs;
    this.onChange(s);
  }
}
