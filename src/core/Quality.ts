// 自适应画质调度器（AAA 拉满版，不考虑低端机）：所有模式起始即最高档
// （DPR=min(native,2.5)、postfx high 含 GTAO、阴影 4096、粒子 1.3），
// 移动端也不再预先阉割；只有持续明显掉帧才按“保清晰”顺序阶梯降级——
// 先降粒子/阴影尺寸 → 关 GTAO（medium）→ 关后期 → 最后才小步降 DPR（步进 0.07）。
// 降级阈值宽容（宁可 ~40fps 也不降清晰度），升级慢（滞回防抖动）。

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
  /** 阴影图更新频率 Hz（60=每帧，降级时节流，单位影子以该频率刷新） */
  shadowHz: number;
  fps: number;
  tier: number; // 降级阶梯档位，0 = 最高画质，越大越省
}

/** 全局性能调谐总线：QualityGovernor 每次 emit 写入，Terrain/Props/Trenches/PostFX
 *  自驱动读取（onBeforeRender 节流 tick），无需 Game 逐项接线。
 *  lodCallbacks：Props/Trenches 注册的距离剔除回调，由地形 mesh 的 tick 统一驱动。 */
export const perfTuning = {
  vegDensity: 1,
  cullDistance: 520,
  gtaoScale: 0.5, // 默认半分辨率 GTAO：接触 AO 是低频信号，半分辨率+去噪观感不变，省 ~75% AO 填充
  shadowHz: 60,
  lodCallbacks: [] as ((camPos: { x: number; y: number; z: number }) => void)[],
  stats: {
    drawCalls: 0, triangles: 0,          // renderer.info 实测（PostFX 每帧写入）
    lodChunks: 0, lodVisibleChunks: 0,   // LOD 注册分块 / 当前可见
    lodInstances: 0, lodVisibleInstances: 0,
    shadowUpdates: 0,                    // 累计阴影图实际重渲次数
  },
};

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
  startTier: number;
}

const STORAGE_KEY = 'war-quality-mode';
const DPR_STEP = 0.07;
const DOWN_INTERVAL_MS = 1400;   // 两次降级最小间隔（宽容：给瞬时负载尖峰恢复机会）
const UP_HEADROOM_MS = 3500;     // 升级前需持续有余量的时长
const WARMUP_MS = 2500;          // 启动/切模式后着色器编译期不判罚
const SPIKE_MS = 250;            // 切后台/长卡顿尖峰直接丢弃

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
  private maxDpr: number; // 起始上限 min(native,2.5)，桌面/移动一视同仁
  private onChange: (s: QualityState) => void;
  private _mode: QualityMode;
  private profile: Profile;
  private ladder: Rung[] = [];
  private tier = 0;

  // 帧耗时统计：EMA + 近 120 帧环形缓冲算 p90，取较严者判罚
  private emaMs = 16.7;
  private ring: number[] = [];
  private elapsedMs = 0;       // 累计有效帧时长（做时钟，避免依赖墙钟）
  private warmupUntil = WARMUP_MS;
  private lastDownAt = -Infinity;
  private headroomMs = 0;      // 连续有余量累计
  private framesSeen = 0;

  constructor(opts: { isMobile: boolean; nativeDpr: number; onChange: (s: QualityState) => void }) {
    this.isMobile = opts.isMobile;
    const native = Math.max(1, opts.nativeDpr || 1);
    this.nativeDpr = native;
    this.maxDpr = Math.min(native, 2.5);
    this.onChange = opts.onChange;
    this._mode = loadMode();
    this.profile = this.profileFor(this._mode);
    this.rebuildLadder();
    this.tier = Math.min(this.profile.startTier, this.ladder.length - 1);
    // 初始档位异步通知一次：接线方只挂 onChange 也能拿到起始高清档；
    // 若接线方同时手动应用 state，重复应用是幂等的。
    queueMicrotask(() => this.emit());
  }

  get mode(): QualityMode { return this._mode; }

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
      tier: this.tier,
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
    this.warmupUntil = this.elapsedMs + 800; // 切档重编译短暂宽限
    this.emit();
  }

  /** 每帧喂帧耗时（ms）。切后台的大尖峰自动丢弃。 */
  update(frameMs: number): void {
    if (!Number.isFinite(frameMs) || frameMs <= 0 || frameMs > SPIKE_MS) return;
    this.elapsedMs += frameMs;
    this.framesSeen++;
    // EMA：快慢双速——掉帧时快速跟上，恢复时慢速回落（滞回）
    const alpha = frameMs > this.emaMs ? 0.08 : 0.05;
    this.emaMs += (frameMs - this.emaMs) * alpha;
    this.ring.push(frameMs);
    if (this.ring.length > 120) this.ring.shift();
    if (this.elapsedMs < this.warmupUntil || this.framesSeen < 30) return;

    const effMs = this.effectiveMs();
    const targetMs = 1000 / this.profile.targetFps;

    // ---- 降级：快 ----
    if (effMs > targetMs * 1.18 && this.tier < this.ladder.length - 1) {
      if (this.elapsedMs - this.lastDownAt >= DOWN_INTERVAL_MS) {
        const severe = effMs > targetMs * 2.1; // 严重掉帧才跳两档
        this.tier = Math.min(this.ladder.length - 1, this.tier + (severe ? 2 : 1));
        this.lastDownAt = this.elapsedMs;
        this.headroomMs = 0;
        this.ring.length = 0;
        this.emaMs = Math.min(this.emaMs, targetMs * 1.25);
        this.emit();
      }
      return;
    }

    // ---- 升级：慢，需持续余量 ----
    if (this.tier > 0) {
      // 60Hz 屏幕帧耗时下限 ~16.7ms：目标 ≥50fps 时以“贴着刷新率跑”视为满余量，
      // 否则 balanced/smooth 在 60Hz 屏上永远升不回去。
      const headroomThreshold = this.profile.targetFps >= 50
        ? Math.max(targetMs * 0.85, 17.2)
        : targetMs * 0.85;
      if (effMs < headroomThreshold) {
        // 高刷屏/余量充足（<14ms）时加速累计，恢复不拖沓
        this.headroomMs += frameMs * (effMs < 14 ? 2 : 1);
        if (this.headroomMs >= UP_HEADROOM_MS) {
          this.tier -= 1;
          this.headroomMs = 0;
          // 升级后给 2.5s 观察期：新档若扛不住，降级间隔从此刻重新计，
          // 避免升-降来回抖动（降级仍可在观察期后快速触发）。
          this.lastDownAt = this.elapsedMs - DOWN_INTERVAL_MS + 2500;
          this.emit();
        }
      } else {
        this.headroomMs = 0;
      }
    }
  }

  // p90 与 EMA 取较严：偶发长帧（爆炸同屏）会拉高 p90，但单帧尖峰已被丢弃/稀释
  private effectiveMs(): number {
    if (this.ring.length < 30) return this.emaMs;
    const sorted = [...this.ring].sort((a, b) => a - b);
    const p90 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))];
    return Math.max(this.emaMs, p90 * 0.92);
  }

  private profileFor(mode: QualityMode): Profile {
    const cap = this.maxDpr;
    switch (mode) {
      case 'clarity': // 清晰优先：DPR 上限 3、下限 1.5，≥36fps 不降
        return { targetFps: 36, dprFloor: Math.min(1.5, cap), dprCap: Math.min(this.nativeDpr, 3), startTier: 0 };
      case 'balanced': // 均衡也从最高档起步，目标放宽到 48
        return { targetFps: 48, dprFloor: Math.min(1.0, cap), dprCap: cap, startTier: 0 };
      case 'smooth': // 流畅优先：仍从 high 起步但目标 55、DPR 封顶 1.5
        return { targetFps: 55, dprFloor: Math.min(0.75, cap), dprCap: Math.min(cap, 1.5), startTier: 0 };
      case 'auto': default:
        // 不再按设备能力预判降档：最高档起步，靠帧率自适应纠正
        return { targetFps: 42, dprFloor: Math.min(1.0, cap), dprCap: cap, startTier: 0 };
    }
  }

  // 降级阶梯：后期 → 阴影尺寸 → 粒子 → DPR 小步 → 末档关阴影。
  // DPR 在前几档纹丝不动，清晰度最后才让步。
  private rebuildLadder(): void {
    const { dprCap, dprFloor } = this.profile;
    const top = Math.round(dprCap * 100) / 100;
    // 统一阶梯（桌面/移动同档）：GTAO 与 4096 阴影保留到第 3 档才让步
    // 细阶梯（前沿优化）：先收远景剔除半径 → GTAO 分辨率 → 植被密度 → 阴影更新频率，
    // 这些在低视角下几乎无感；DPR（清晰度）依然最后才让步。
    const base = { vegDensity: 1, cullDistance: 520, gtaoScale: 0.5, shadowHz: 60 };
    const head: Rung[] = [
      { postfx: 'high', shadows: true, shadowMapSize: 4096, particleScale: 1.3, pixelRatio: top, ...base },
      { postfx: 'high', shadows: true, shadowMapSize: 4096, particleScale: 1.15, pixelRatio: top, ...base, cullDistance: 400 },
      { postfx: 'high', shadows: true, shadowMapSize: 4096, particleScale: 1.0, pixelRatio: top, ...base, cullDistance: 320, gtaoScale: 0.4 },
      { postfx: 'high', shadows: true, shadowMapSize: 2048, particleScale: 1.0, pixelRatio: top, ...base, cullDistance: 280, gtaoScale: 0.35, vegDensity: 0.8, shadowHz: 30 },
      { postfx: 'medium', shadows: true, shadowMapSize: 2048, particleScale: 0.9, pixelRatio: top, ...base, cullDistance: 240, vegDensity: 0.65, shadowHz: 30 },
      { postfx: 'medium', shadows: true, shadowMapSize: 1024, particleScale: 0.8, pixelRatio: top, ...base, cullDistance: 200, vegDensity: 0.5, shadowHz: 20 },
      { postfx: 'low', shadows: true, shadowMapSize: 1024, particleScale: 0.65, pixelRatio: top, ...base, cullDistance: 170, vegDensity: 0.4, shadowHz: 15 },
      { postfx: 'low', shadows: true, shadowMapSize: 512, particleScale: 0.5, pixelRatio: top, ...base, cullDistance: 150, vegDensity: 0.35, shadowHz: 12 },
    ];
    const rungs = [...head];
    // DPR 小步下降到模式下限
    let dpr = top;
    while (dpr - DPR_STEP >= dprFloor - 1e-6) {
      dpr = Math.round((dpr - DPR_STEP) * 100) / 100;
      rungs.push({ postfx: 'low', shadows: true, shadowMapSize: 512, particleScale: 0.45, pixelRatio: Math.max(dpr, dprFloor), vegDensity: 0.35, cullDistance: 150, gtaoScale: 0.35, shadowHz: 12 });
    }
    if (rungs[rungs.length - 1].pixelRatio > dprFloor + 1e-6) {
      rungs.push({ postfx: 'low', shadows: true, shadowMapSize: 512, particleScale: 0.45, pixelRatio: dprFloor, vegDensity: 0.35, cullDistance: 150, gtaoScale: 0.35, shadowHz: 12 });
    }
    // 末档：关阴影保命（只在持续严重掉帧时才走到）
    rungs.push({ postfx: 'low', shadows: false, shadowMapSize: 512, particleScale: 0.35, pixelRatio: dprFloor, vegDensity: 0.3, cullDistance: 130, gtaoScale: 0.35, shadowHz: 10 });
    this.ladder = rungs;
  }

  private emit(): void {
    const s = this.state;
    // 写入全局调谐总线：场景 LOD/GTAO/阴影节流自驱动生效，Game 无需逐项接线
    perfTuning.vegDensity = s.vegDensity;
    perfTuning.cullDistance = s.cullDistance;
    perfTuning.gtaoScale = s.gtaoScale;
    perfTuning.shadowHz = s.shadowHz;
    this.onChange(s);
  }
}
