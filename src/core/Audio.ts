// 程序化战场音效：全部用 WebAudio 实时合成，不依赖任何音频文件。
// 枪炮、爆炸、导弹各有音色；按距离衰减并做节流，避免密集交火时破音。
export type SfxKind = 'rifle' | 'mg' | 'cannon' | 'artillery' | 'explosion' | 'missile' | 'ui' | 'capture';

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private last: Record<string, number> = {};
  enabled = true;
  volume = 0.5;

  // 需在用户手势（点击/按键）后调用
  init() {
    if (this.ctx) { if (this.ctx.state === 'suspended') this.ctx.resume(); return; }
    const AC: typeof AudioContext | undefined =
      (window as any).AudioContext || (window as any).webkitAudioContext;
    if (!AC) return;
    try {
      const ctx = new AC();
      const master = ctx.createGain();
      master.gain.value = this.volume;
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -16; comp.knee.value = 18; comp.ratio.value = 6;
      master.connect(comp); comp.connect(ctx.destination);
      const len = Math.floor(ctx.sampleRate * 1.6);
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      this.ctx = ctx; this.master = master; this.noise = buf;
    } catch { this.ctx = null; }
  }

  setVolume(v: number) {
    this.volume = v;
    if (this.master) this.master.gain.value = v;
  }

  private ok(kind: string, gapMs: number): boolean {
    const now = performance.now();
    if (now - (this.last[kind] || 0) < gapMs) return false;
    this.last[kind] = now;
    return true;
  }

  private burst(dur: number, freq: number, gain: number, type: BiquadFilterType = 'lowpass', sweepTo = 0, attack = 0.002) {
    const ctx = this.ctx!, t = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = this.noise!;
    src.loop = true;
    const f = ctx.createBiquadFilter();
    f.type = type; f.frequency.setValueAtTime(freq, t);
    if (sweepTo > 0) f.frequency.exponentialRampToValueAtTime(sweepTo, t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f); f.connect(g); g.connect(this.master!);
    src.start(t, Math.random()); src.stop(t + dur + 0.02);
  }

  private tone(dur: number, f0: number, f1: number, gain: number, type: OscillatorType = 'sine') {
    const ctx = this.ctx!, t = ctx.currentTime;
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(this.master!);
    o.start(t); o.stop(t + dur + 0.02);
  }

  // dist：声源到相机的距离（米），用于衰减
  play(kind: SfxKind, dist = 0) {
    if (!this.ctx || !this.enabled || this.ctx.state !== 'running') return;
    const att = kind === 'ui' || kind === 'capture' ? 1 : Math.max(0, 1 - dist / 620);
    if (att < 0.03) return;
    switch (kind) {
      case 'rifle':
        if (!this.ok('rifle', 70)) return;
        this.burst(0.07, 2400, 0.22 * att, 'bandpass');
        break;
      case 'mg':
        if (!this.ok('mg', 90)) return;
        this.burst(0.09, 1500, 0.26 * att, 'bandpass');
        this.tone(0.05, 180, 90, 0.1 * att, 'square');
        break;
      case 'cannon':
        if (!this.ok('cannon', 130)) return;
        this.tone(0.34, 120, 38, 0.75 * att);
        this.burst(0.3, 900, 0.5 * att, 'lowpass', 180);
        break;
      case 'artillery':
        if (!this.ok('artillery', 200)) return;
        this.tone(0.55, 95, 30, 0.8 * att);
        this.burst(0.5, 600, 0.55 * att, 'lowpass', 120);
        break;
      case 'explosion':
        if (!this.ok('explosion', 150)) return;
        this.tone(0.85, 80, 24, 1.0 * att);
        this.burst(0.95, 700, 0.85 * att, 'lowpass', 90, 0.004);
        break;
      case 'missile':
        if (!this.ok('missile', 220)) return;
        this.burst(0.75, 500, 0.4 * att, 'bandpass', 2600, 0.05);
        break;
      case 'ui':
        if (!this.ok('ui', 40)) return;
        this.tone(0.06, 880, 660, 0.12, 'triangle');
        break;
      case 'capture':
        if (!this.ok('capture', 400)) return;
        this.tone(0.22, 520, 780, 0.22, 'triangle');
        this.tone(0.3, 780, 1040, 0.16, 'sine');
        break;
    }
  }
}
