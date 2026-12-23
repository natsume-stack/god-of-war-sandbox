// 自适应画质调度器：起始即高清，帧率不达标时按“保清晰”顺序阶梯降级——
// 先降 Bloom/后期档 → 阴影贴图尺寸 → 粒子量 → 最后才小步降 DPR（步进 0.07）。
// 降级快（≥800ms 一档，严重掉帧跳两档），升级慢（需持续数秒余量，滞回防抖动）。
import { deviceCapability } from '../platform/Platform';

export type QualityMode = 'auto' | 'clarity' | 'balanced' | 'smooth';
export type PostFxTier = 'high' | 'medium' | 'low';

export interface QualityState {
  pixelRatio: number;
  postfx: PostFxTier;
  shadows: boolean;
  shadowMapSize: number;
  particleScale: number;
  fps: number;
  tier: number; // 降级阶梯档位，0 = 最高画质，越大越省
}

interface Rung {
  postfx: PostFxTier;
  shadows: boolean;
  shadowMapSize: number;
  particleScale: number;
  pixelRatio: number;
}

interface Profile {
  targetFps: number;
  dprFloor: number;
  dprCap: number;
  startTier: number;
}

const STORAGE_KEY = 'war-quality-mode';
const DPR_STEP = 0.07;
const DOWN_INTERVAL_MS = 800;    // 两次降级最小间隔，防闪烁
const UP_HEADROOM_MS = 3500;     // 升级前需持续有余量的时长
const WARMUP_MS = 1500;          // 启动/切模式后着色器编译期不判罚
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
  private maxDpr: number; // 起始高清上限：桌面 min(native,2)，手机 min(native,1.75)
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
    this.maxDpr = Math.min(native, opts.isMobile ? 1.75 : 2);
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
    if (effMs > targetMs * 1.08 && this.tier < this.ladder.length - 1) {
      if (this.elapsedMs - this.lastDownAt >= DOWN_INTERVAL_MS) {
        const severe = effMs > targetMs * 1.7; // 如目标 55 只跑到 ~32fps 以下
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
      case 'clarity': // 清晰优先：DPR 下限 1.25，≥40fps 不降
        return { targetFps: 40, dprFloor: Math.min(1.25, cap), dprCap: cap, startTier: 0 };
      case 'balanced':
        return { targetFps: 55, dprFloor: Math.min(1.0, cap), dprCap: cap, startTier: this.isMobile ? 0 : 1 };
      case 'smooth': // 流畅优先：起步就关后期、DPR 封顶略低，下限 0.75
        return {
          targetFps: 60, dprFloor: Math.min(0.75, cap),
          dprCap: Math.min(cap, this.isMobile ? 1.35 : 1.5),
          startTier: this.isMobile ? 1 : 4,
        };
      case 'auto': default: {
        // 按设备能力初判起始档；之后与 balanced 同规则自适应
        const score = deviceCapability(this.isMobile); // 0~1
        if (score >= 0.6) return { targetFps: 55, dprFloor: Math.min(1.0, cap), dprCap: cap, startTier: 0 };
        if (score >= 0.38) return { targetFps: 52, dprFloor: Math.min(1.0, cap), dprCap: cap, startTier: this.isMobile ? 1 : 2 };
        return { targetFps: 48, dprFloor: Math.min(0.9, cap), dprCap: cap, startTier: this.isMobile ? 2 : 4 };
      }
    }
  }

  // 降级阶梯：后期 → 阴影尺寸 → 粒子 → DPR 小步 → 末档关阴影。
  // DPR 在前几档纹丝不动，清晰度最后才让步。
  private rebuildLadder(): void {
    const { dprCap, dprFloor } = this.profile;
    const top = Math.round(dprCap * 100) / 100;
    const head: Rung[] = this.isMobile
      ? [
          { postfx: 'medium', shadows: true, shadowMapSize: 1024, particleScale: 1, pixelRatio: top },
          { postfx: 'low', shadows: true, shadowMapSize: 1024, particleScale: 1, pixelRatio: top },
          { postfx: 'low', shadows: true, shadowMapSize: 1024, particleScale: 0.7, pixelRatio: top },
          { postfx: 'low', shadows: true, shadowMapSize: 512, particleScale: 0.55, pixelRatio: top },
        ]
      : [
          { postfx: 'high', shadows: true, shadowMapSize: 2048, particleScale: 1, pixelRatio: top },
          { postfx: 'medium', shadows: true, shadowMapSize: 2048, particleScale: 1, pixelRatio: top },
          { postfx: 'medium', shadows: true, shadowMapSize: 1024, particleScale: 1, pixelRatio: top },
          { postfx: 'medium', shadows: true, shadowMapSize: 1024, particleScale: 0.75, pixelRatio: top },
          { postfx: 'low', shadows: true, shadowMapSize: 1024, particleScale: 0.75, pixelRatio: top },
          { postfx: 'low', shadows: true, shadowMapSize: 1024, particleScale: 0.55, pixelRatio: top },
          { postfx: 'low', shadows: true, shadowMapSize: 512, particleScale: 0.55, pixelRatio: top },
        ];
    const rungs = [...head];
    // DPR 小步下降到模式下限
    let dpr = top;
    while (dpr - DPR_STEP >= dprFloor - 1e-6) {
      dpr = Math.round((dpr - DPR_STEP) * 100) / 100;
      rungs.push({ postfx: 'low', shadows: true, shadowMapSize: 512, particleScale: 0.45, pixelRatio: Math.max(dpr, dprFloor) });
    }
    if (rungs[rungs.length - 1].pixelRatio > dprFloor + 1e-6) {
      rungs.push({ postfx: 'low', shadows: true, shadowMapSize: 512, particleScale: 0.45, pixelRatio: dprFloor });
    }
    // 末档：关阴影保命（clarity 下限高、档数少，也只在持续 <40fps 时才走到）
    rungs.push({ postfx: 'low', shadows: false, shadowMapSize: 512, particleScale: 0.35, pixelRatio: dprFloor });
    this.ladder = rungs;
  }

  private emit(): void {
    this.onChange(this.state);
  }
}
