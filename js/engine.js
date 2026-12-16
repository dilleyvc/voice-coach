// Voice analysis engine: pitch (YIN), loudness, syllable rate, phrases, pauses, "um" sounds, sentence endings.
const NOTES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
export const midiOf = f => 69 + 12 * Math.log2(f / 440);
export const hzOf = m => 440 * 2 ** ((m - 69) / 12);
export const noteName = m => { const r = Math.round(m); return NOTES[((r % 12) + 12) % 12] + (Math.floor(r / 12) - 1); };
export const mean = a => { if (!a.length) return NaN; let s = 0; for (const x of a) s += x; return s / a.length; };
export const sd = a => { if (a.length < 2) return 0; const m = mean(a); let v = 0; for (const x of a) v += (x - m) ** 2; return Math.sqrt(v / a.length); };
// Robust spread: half the distance between the 16th and 84th percentiles. Equals the SD for a normal
// distribution but isn't thrown off by the odd pitch-tracking glitch.
export const spread = a => a.length < 10 ? 0 : (pct(a, 0.84) - pct(a, 0.16)) / 2;
export const pct = (a, p) => { if (!a.length) return NaN; const s = Float64Array.from(a).sort(); return s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))]; };

export class Engine {
  constructor() { this.opts = { ignoreOthers: false, sens: 1, ceiling: null }; this.fmax = 600; this.fmin = 55; this.yinThr = 0.1; this.yinMax = 0.35; this.minAgree = 3; this.wide = false; this.octGuard = 14; this.homeUp = 19; this.candMax = 0.5; this.unvCost = 0.4; this.vuvCost = 0.15; this.octCost = 0.6; this.lag = 8; this.lowBias = 0; this.unvWeak = 0.15; this.weakDb = 18; this.loud = null; this.humMin = 33; this.running = false; this.reset(); }

  reset() {
    this.frames = []; this.vit = []; this.syl = []; this.hums = []; this.run = []; this.runGap = 0; this.phrases = []; this.pauses = []; this.rateWins = [];
    this.voiced = []; this.home = null; this.gate = -50; this.dbHist = [];
    this.inPhrase = false; this.phA = 0; this.lastSp = -1; this.lastSpI = 0; this.lastEnd = null;
    this.n = 0; this.nextWin = 5; this.smooth = []; this.otherT = -9; this.hopS = 0.015;
  }

  async start() {
    if (this.running) return;
    const md = navigator.mediaDevices;
    if (!md || !md.getUserMedia) throw new Error('This browser can’t use the microphone. Open the page in Safari or Chrome.');
    this.stream = await md.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AC();
    try { await this.ctx.resume(); } catch (e) { /* ignore */ }
    this.configure(this.ctx.sampleRate);
    const src = this.ctx.createMediaStreamSource(this.stream);
    const mute = this.ctx.createGain(); mute.gain.value = 0; mute.connect(this.ctx.destination);
    let node = null;
    if (this.ctx.audioWorklet && window.AudioWorkletNode) {
      try {
        await this.ctx.audioWorklet.addModule(new URL('./worklet.js', import.meta.url));
        node = new AudioWorkletNode(this.ctx, 'tap');
        node.port.onmessage = e => this.push(e.data);
      } catch (e) { node = null; }
    }
    if (!node) {
      node = this.ctx.createScriptProcessor(2048, 1, 1);
      node.onaudioprocess = e => this.push(e.inputBuffer.getChannelData(0));
    }
    src.connect(node); node.connect(mute);
    this.src = src; this.node = node; this.running = true;
  }

  configure(sr) {
    this.k = Math.max(1, Math.round(sr / 16000));
    this.sr2 = sr / this.k;
    this.W = Math.round(0.032 * this.sr2);
    this.hop = Math.round(0.015 * this.sr2);
    this.hopS = this.hop / this.sr2;
    this.tmax = Math.ceil(this.sr2 / this.fmin);
    this.setFmax(this.fmax);
    this.buf = new Float32Array(Math.round(this.sr2 * 10));
    this.len = 0; this.pos = 0; this.acc = 0; this.accN = 0;
    this.d = new Float32Array(this.tmax + 2);
  }

  // 'speech': tuned and checked on Taylor's talking voice (0.3% gross errors vs Praat).
  // 'free': singing and sirens: higher ceiling, no home-pitch limits, slight preference for the
  // higher of two equally good candidates so falsetto doesn't drop an octave.
  setMode(mode) {
    const free = mode === 'free';
    this.wide = free; this.lowBias = free ? 0.03 : 0; this.setFmax(free ? 1100 : 600);
  }

  // Raise the pitch ceiling for drills like the siren; lower it again for speech.
  setFmax(f) { this.fmax = f; if (this.sr2) this.tmin = Math.max(2, Math.floor(this.sr2 / f)); }

  stop() {
    if (!this.running) return;
    this.closePhrase();
    try { this.src.disconnect(); this.node.disconnect(); } catch (e) { /* ignore */ }
    this.stream.getTracks().forEach(t => t.stop());
    try { this.ctx.close(); } catch (e) { /* ignore */ }
    this.running = false;
  }

  time() { return this.n * this.hopS; }

  push(x) {
    const k = this.k;
    for (let i = 0; i < x.length; i++) {
      this.acc += x[i];
      if (++this.accN === k) {
        if (this.len >= this.buf.length) {
          this.buf.copyWithin(0, this.pos, this.len);
          this.len -= this.pos; this.pos = 0;
          if (this.len >= this.buf.length) this.len = 0;
        }
        this.buf[this.len++] = this.acc / k; this.acc = 0; this.accN = 0;
      }
    }
    const need = this.W + this.tmax;
    while (this.len - this.pos >= need) { this.frame(this.pos); this.pos += this.hop; }
  }

  // Pitch candidates for one frame: every clear dip of the YIN difference function (lower = more periodic).
  cands(o) {
    const b = this.buf, W = this.W, d = this.d, tmax = this.tmax;
    for (let t = 1; t <= tmax; t++) {
      let s = 0;
      for (let j = 0; j < W; j++) { const v = b[o + j] - b[o + j + t]; s += v * v; }
      d[t] = s;
    }
    let run = 0;
    for (let t = 1; t <= tmax; t++) { run += d[t]; d[t] = run > 0 ? d[t] * t / run : 1; }
    const out = [];
    for (let t = Math.max(2, this.tmin); t < tmax; t++) {
      if (d[t] < this.candMax && d[t] <= d[t - 1] && d[t] <= d[t + 1]) {
        const a = d[t - 1], bb = d[t], c = d[t + 1], den = a - 2 * bb + c;
        const tt = den ? t + (a - c) / (2 * den) : t;
        out.push({ m: midiOf(this.sr2 / tt), d: bb });
      }
    }
    out.sort((x, y) => x.d - y.d);
    return out.slice(0, 6);
  }

  // Fixed-lag Viterbi over candidates (the approach Praat uses): each frame picks the candidate that
  // makes the smoothest overall path, so octave jumps cost a lot and real glides cost little.
  track(cs, voicedOK) {
    const st = [{ m: NaN, local: voicedOK ? (this.weak ? this.unvWeak : this.unvCost) : 0 }];
    if (voicedOK && cs.length) {
      const top = Math.max(...cs.map(c => c.m));
      // Small nudge toward the higher of two equally good candidates (YIN's classic octave-down trap).
      for (const c of cs) st.push({ m: c.m, local: c.d + this.lowBias * (top - c.m) / 12 });
    }
    const prev = this.vit[this.vit.length - 1];
    for (const s of st) {
      let best = Infinity, bi = 0;
      if (!prev) best = 0;
      else prev.forEach((p, k) => {
        let tc;
        if (isNaN(p.m) && isNaN(s.m)) tc = 0;
        else if (isNaN(p.m) || isNaN(s.m)) tc = this.vuvCost;
        else tc = this.octCost * Math.abs(s.m - p.m) / 12;
        if (p.cost + tc < best) { best = p.cost + tc; bi = k; }
      });
      s.cost = best + s.local; s.back = bi;
    }
    const min = Math.min(...st.map(s => s.cost));
    for (const s of st) s.cost -= min;
    this.vit.push(st);
    const L = this.lag;
    if (this.vit.length > L) {
      let k = 0; st.forEach((s, j) => { if (s.cost < st[k].cost) k = j; });
      for (let back = this.vit.length - 1; back > this.vit.length - 1 - L; back--) k = this.vit[back][k].back;
      const decided = this.vit[this.vit.length - 1 - L][k];
      this.vit.shift();
      return decided.m;
    }
    return undefined;
  }

  frame(o) {
    const b = this.buf, W = this.W;
    let e = 0;
    for (let j = 0; j < W; j++) e += b[o + j] * b[o + j];
    const db = 10 * Math.log10(e / W + 1e-12);
    const t = this.n * this.hopS;
    this.n++;
    const H = this.dbHist;
    H.push(db); if (H.length > 1333) H.shift();
    if (this.n % 33 === 0 && H.length > 60) {
      this.gate = Math.min(-22, Math.max(pct(H, 0.1) + 9, pct(H, 0.95) - 30, -75));
      this.loud = pct(H, 0.95);
    }
    let sp = db >= this.gate;
    // Quiet edges of words (breaths, consonants) need much stronger evidence before they count as pitch.
    this.weak = this.loud != null && db < this.loud - this.weakDb;
    const decided = this.track(sp ? this.cands(o) : [], sp);
    const sm = this.smooth; sm.push(db); if (sm.length > 3) sm.shift();
    const s = (sm[0] + (sm[1] ?? sm[0]) + (sm[2] ?? sm[0])) / 3;
    const F = this.frames;
    F.push({ t, db, m: NaN, mr: NaN, sp, s });
    if (decided !== undefined) {
      const k = F.length - 1 - this.lag;
      if (k >= 0) {
        let mr = decided;
        if (!isNaN(mr) && this.opts.ignoreOthers && this.home != null && this.voiced.length > 300) {
          const ceil = this.opts.ceiling != null ? this.opts.ceiling + 1 : this.home + 10;
          if (mr > ceil) mr = NaN;
        }
        F[k].mr = mr;
        this.settle(k - 4);
      }
    }
    // syllable nuclei: local peaks of the smoothed loudness
    const L = F.length, c = L - 5;
    if (c >= 10) {
      const fc = F[c];
      if (fc.sp) {
        let mx = -Infinity;
        for (let j = c - 4; j <= c + 4; j++) if (F[j].s > mx) mx = F[j].s;
        if (fc.s === mx) {
          let mn = Infinity;
          for (let j = c - 10; j < L; j++) if (F[j].s < mn) mn = F[j].s;
          const last = this.syl[this.syl.length - 1];
          if (mx - mn >= 3 && (!last || fc.t - last.t >= 0.09)) this.syl.push({ t: fc.t, db: fc.s });
        }
      }
    }
    if (sp) {
      if (!this.inPhrase) {
        this.inPhrase = true; this.phA = F.length - 1;
        if (this.lastEnd != null) {
          const gap = t - this.lastEnd;
          if (gap >= 0.5) { const p = { t: this.lastEnd, dur: gap, filled: false }; p.filled = this.hums.some(h => h.t0 <= p.t + p.dur + 0.6 && h.t1 >= p.t - 0.6); this.pauses.push(p); }
        }
      }
      this.lastSp = t; this.lastSpI = F.length - 1;
    } else if (this.inPhrase && t - this.lastSp >= 0.25) {
      this.closePhrase();
    }
    if (t >= this.nextWin) { this.makeWin(this.nextWin - 5, this.nextWin); this.nextWin += 5; }
  }

  // Pitch is confirmed 4 frames (60 ms) late: a frame keeps its pitch only if it agrees with the
  // median of its 9-frame neighbourhood. This removes octave-error spikes but follows real glides.
  settle(i) {
    if (i < 0) return;
    const f = this.frames[i], ok = this.pitchOk(i);
    if (ok !== false) {
      f.m = ok;
      const V = this.voiced; V.push(f.m);
      // In free mode (siren, pitch play) the home pitch stays fixed: singing shouldn't move it.
      if (!this.wide && (V.length % 100 === 0 || V.length === 40)) this.home = pct(V.length > 4000 ? V.slice(-4000) : V, 0.5);
    }
    this.humStep(f);
  }

  pitchOk(i) {
    const F = this.frames, f = F[i];
    if (isNaN(f.mr)) return false;
    // Speech stays within about an octave of your home pitch; anything far outside is almost always
    // an octave error or a hiss mistaken for pitch. The siren drill turns this off (wide = true).
    if (!this.wide && this.home != null && this.voiced.length >= 200 && (f.mr > this.home + this.homeUp || f.mr < this.home - 13)) return false;
    const w = [];
    for (let j = Math.max(0, i - 4); j <= Math.min(F.length - 1, i + 4); j++) if (!isNaN(F[j].mr)) w.push(F[j].mr);
    if (w.length < this.minAgree) return false;
    w.sort((a, b) => a - b);
    const med = w[w.length >> 1], dv = f.mr - med;
    return Math.abs(dv) <= 2 ? f.mr : false;
  }

  // Hesitation sounds ("um", "uh", a drawn-out "sooo"): at least 0.3 s of voice holding one pitch
  // (within 1.5 semitones) at a steady loudness. Ordinary syllables move too much to qualify.
  humStep(f) {
    const R = this.run;
    if (isNaN(f.m)) {
      if (++this.runGap > 2) { this.flushHum(); this.run = []; }
      return;
    }
    this.runGap = 0;
    if (R.length) {
      let lo = f.m, hi = f.m;
      for (const r of R) { if (r.m < lo) lo = r.m; if (r.m > hi) hi = r.m; }
      if (hi - lo > 1.5) { this.flushHum(); this.run = [f]; return; }
    }
    R.push(f);
  }

  flushHum() {
    const R = this.run, n = R.length;
    if (n < this.humMin || this.wide) return;
    const core = R.slice(Math.floor(n / 5), n - Math.floor(n / 5)).map(r => r.db);
    if (Math.max(...core) - Math.min(...core) > 6) return;
    const h = { t0: R[0].t, t1: R[n - 1].t + this.hopS };
    this.hums.push(h);
    for (const p of this.pauses) if (h.t0 <= p.t + p.dur + 0.6 && h.t1 >= p.t - 0.6) p.filled = true;
  }

  countSyl(t0, t1) {
    let n = 0;
    for (let i = this.syl.length - 1; i >= 0; i--) { const x = this.syl[i]; if (x.t < t0) break; if (x.t <= t1) n++; }
    return n;
  }

  closePhrase() {
    if (!this.inPhrase) return;
    this.inPhrase = false;
    const F = this.frames, a = this.phA, b = this.lastSpI;
    const t0 = F[a].t, t1 = F[b].t + this.hopS;
    this.lastEnd = t1;
    const ms = [], dbs = [];
    for (let i = a; i <= b; i++) { if (F[i].sp) dbs.push(F[i].db); if (!isNaN(F[i].m)) ms.push(F[i].m); }
    const dur = t1 - t0, vf = ms.length / Math.max(1, b - a + 1), sy = this.countSyl(t0, t1);
    const ph = { t0, t1, dur, sy, mSD: sd(ms), dbSD: sd(dbs), mean: mean(dbs), lo: pct(ms, 0.05), hi: pct(ms, 0.95), nv: ms.length };
    ph.um = dur >= 0.2 && dur <= 1.3 && vf >= 0.6 && ph.mSD < 0.8 && sy <= 1 && ph.dbSD < 4;
    if (!ph.um && dur >= 0.8 && ms.length >= 15) {
      const q = ms.length;
      const last = pct(ms.slice(Math.floor(q * 0.75)), 0.5);
      const mid = pct(ms.slice(Math.floor(q * 0.25), Math.floor(q * 0.75)), 0.5);
      const dd = last - mid;
      ph.end = dd < -0.7 ? 'fall' : dd > 1 ? 'rise' : 'level';
      const lastDb = [];
      for (let i = b; i >= a && F[i].t > t1 - 0.35; i--) if (F[i].sp) lastDb.push(F[i].db);
      if (lastDb.length > 3) { ph.drop = ph.mean - mean(lastDb); ph.fade = ph.drop > 6; }
    }
    if (ph.um) {
      const p = this.pauses[this.pauses.length - 1];
      if (p && Math.abs(p.t + p.dur - t0) < 0.05) p.filled = true;
      else this.pauses.push({ t: t0, dur, filled: true });
    }
    this.phrases.push(ph);
  }

  inUm(t) {
    for (let i = this.phrases.length - 1; i >= 0; i--) {
      const p = this.phrases[i];
      if (p.t1 < t - 2) break;
      if (p.um && t >= p.t0 && t <= p.t1) return true;
    }
    return false;
  }

  speechBetween(t0, t1) {
    let n = 0;
    for (let i = this.frames.length - 1; i >= 0; i--) { const f = this.frames[i]; if (f.t < t0) break; if (f.t < t1 && f.sp) n++; }
    return n * this.hopS;
  }

  makeWin(w0, w1) {
    const speech = this.speechBetween(w0, w1);
    let sy = 0;
    for (let i = this.syl.length - 1; i >= 0; i--) { const x = this.syl[i]; if (x.t < w0) break; if (x.t < w1 && !this.inUm(x.t)) sy++; }
    this.rateWins.push({ t: w0, rate: speech >= 1.5 ? sy / speech : null, speech });
  }

  // ---- live metrics ----
  melody(win = 10) {
    const t = this.time(), ms = [];
    for (let i = this.frames.length - 1; i >= 0; i--) { const f = this.frames[i]; if (f.t < t - win) break; if (!isNaN(f.m)) ms.push(f.m); }
    return { sd: spread(ms), n: ms.length, voicedS: ms.length * this.hopS, lo: pct(ms, 0.05), hi: pct(ms, 0.95) };
  }

  rateState() {
    const W = this.rateWins, thr = 0.09 * this.opts.sens;
    const valid = W.filter(w => w.rate != null);
    const last = valid.length ? valid[valid.length - 1].rate : null;
    const typical = valid.length >= 3 ? pct(valid.map(w => w.rate), 0.5) : null;
    let stuckWins = 0;
    for (let end = W.length; end >= 6; end--) {
      const seg = W.slice(end - 6, end);
      if (seg.some(w => w.rate == null)) break;
      const r = seg.map(w => w.rate);
      if (sd(r) / mean(r) < thr) stuckWins = W.length - end + 6; else break;
    }
    return { last, typical, stuck: stuckWins > 0, secs: stuckWins * 5, recent: W.slice(-12).map(w => w.rate) };
  }

  volume(win = 30) {
    const t = this.time(), d = [];
    for (let i = this.frames.length - 1; i >= 0; i--) { const f = this.frames[i]; if (f.t < t - win) break; if (f.sp) d.push(f.db); }
    return { sd: sd(d), mean: mean(d), n: d.length };
  }

  fading(n = 5) {
    const ps = this.phrases.filter(p => p.drop != null).slice(-n);
    return { n: ps.length, frac: ps.length ? ps.filter(p => p.fade).length / ps.length : 0 };
  }

  endings(n = 4) { return this.phrases.filter(p => p.end).slice(-n).map(p => p.end); }

  // Time from your first sound to your last: the basis for words a minute.
  talkSpan() {
    let a = null, b = null;
    for (const f of this.frames) if (f.sp) { if (a == null) a = f.t; b = f.t; }
    return a == null ? 0 : b - a;
  }

  // Gap between speech loudness and the room's background, in dB. Under ~20 dB, pitch reads low.
  noiseMargin() { const H = this.dbHist; return H.length > 300 ? pct(H, 0.95) - pct(H, 0.05) : null; }

  lastPhrase() {
    for (let i = this.phrases.length - 1; i >= 0; i--) { const p = this.phrases[i]; if (!p.um && p.dur >= 0.6 && p.nv >= 10) return p; }
    return null;
  }

  // ---- window statistics (drills, reports) ----
  statsBetween(t0, t1) {
    const ms = [], dbs = [];
    for (const f of this.frames) { if (f.t < t0) continue; if (f.t > t1) break; if (f.sp) dbs.push(f.db); if (!isNaN(f.m)) ms.push(f.m); }
    const speech = dbs.length * this.hopS;
    const syl = this.syl.filter(x => x.t >= t0 && x.t <= t1 && !this.inUm(x.t));
    const ph = this.phrases.filter(p => p.t0 >= t0 - 0.05 && p.t1 <= t1 + 0.5);
    const words = ph.filter(p => !p.um);
    const ends = words.filter(p => p.end).map(p => p.end);
    const fades = words.filter(p => p.drop != null);
    const sdb = syl.map(x => x.db);
    return {
      dur: t1 - t0, speech, voicedS: ms.length * this.hopS, lo1: pct(ms, 0.01), hi1: pct(ms, 0.99),
      sd: spread(ms), lo: pct(ms, 0.05), hi: pct(ms, 0.95), med: pct(ms, 0.5), lo3: pct(ms, 0.03), hi3: pct(ms, 0.97),
      rate: speech >= 0.8 ? syl.length / speech : null, syl: syl.length,
      dbSD: sd(dbs), punch: sdb.length >= 3 ? Math.max(...sdb) - pct(sdb, 0.5) : null,
      ums: this.hums.filter(h => h.t0 >= t0 && h.t0 <= t1).length,
      pauses: this.pauses.filter(p => p.t >= t0 && p.t <= t1),
      ends, landed: ends.length ? ends.filter(e => e === 'fall').length / ends.length : null,
      fadeFrac: fades.length ? fades.filter(p => p.fade).length / fades.length : null
    };
  }
}
