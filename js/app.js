import { Engine, noteName, pct, sd, mean } from './engine.js';
import { analyze, highlight, Transcriber, CAT_LABEL } from './words.js';

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const mmss = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
const toast = msg => { const t = $('toast'); t.textContent = msg; t.classList.add('on'); clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('on'), 2200); };

// ---------- storage ----------
const load = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch (e) { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { toast('Couldn’t save on this device'); } };
const S = Object.assign({ custom: [], sens: 1, transcript: true, ignore: false, ask: '', siren: null, bestPauses: 0 }, load('vc-settings', {}));
const saveS = () => save('vc-settings', S);
let history = load('vc-history', []);

// ---------- engine + transcript ----------
const E = new Engine();
const engine0 = () => E;
let mode = null, segs = [], interim = '', loopH = null, cueH = null, wake = null, lastReport = null;
const tr = new Transcriber(
  text => { const a = analyze(text, S.custom); segs.push({ t: E.time(), text, hits: a.hits, words: a.words }); },
  t => { interim = t; },
  st => { const m = { unsupported: 'No transcript in this browser', blocked: 'Transcript blocked', error: 'Transcript paused', on: '' }; $('trState').textContent = m[st] ?? ''; }
);

const counts = (since = -1, list = segs) => {
  const c = { filler: 0, hedge: 0, takeback: 0, trail: 0, repeat: 0, words: 0 };
  for (const s of list) { if (s.t < since) continue; c.words += s.words; for (const h of s.hits) c[h.cat]++; }
  return c;
};
const acousticUms = (since = -1) => E.hums.filter(h => h.t0 >= since).length; // long held sounds only (drills)
const trUmCount = (since = -1, list = segs) => list.reduce((a, s) => a + (s.t < since ? 0 : s.hits.filter(h => h.term === 'um' || h.term === 'uh' || h.term === 'er' || h.term === 'erm' || h.term === 'ah').length), 0);

async function lockScreen() { try { if (navigator.wakeLock) wake = await navigator.wakeLock.request('screen'); } catch (e) { wake = null; } }
function unlockScreen() { try { wake && wake.release(); } catch (e) { /* ignore */ } wake = null; }

async function startEngine() {
  E.reset();
  E.opts.sens = S.sens; E.opts.ignoreOthers = S.ignore; E.opts.ceiling = S.siren ? S.siren.hi : null;
  await E.start();
  segs = []; interim = '';
  if (S.transcript) tr.start(); else $('trState').textContent = 'Transcript off';
  document.body.classList.add('running');
  lockScreen();
  const t0 = Date.now();
  clearInterval(loopH); clearInterval(cueH);
  loopH = setInterval(() => { $('clock').textContent = mmss((Date.now() - t0) / 1000); render(); }, 250);
  cueH = setInterval(evalCue, 1000);
}
function stopEngine() {
  E.stop(); tr.stop(); unlockScreen();
  clearInterval(loopH); clearInterval(cueH);
  document.body.classList.remove('running', 'meeting-live');
  mode = null;
}
const micError = err => {
  const n = err && err.name;
  if (n === 'NotAllowedError' || n === 'SecurityError') return 'Microphone access was blocked. In Safari: tap “aA” in the address bar → Website Settings → Microphone → Allow, then reload.';
  if (n === 'NotFoundError') return 'No microphone was found.';
  return (err && err.message) || 'Couldn’t start the microphone.';
};

async function startSession(m) {
  const box = $(m === 'practice' ? 'p-err' : 'm-err'); box.innerHTML = '';
  try { await startEngine(); } catch (err) { box.innerHTML = `<div class="err">${esc(micError(err))}</div>`; return; }
  mode = m;
  if (m === 'practice') { $('p-idle').hidden = true; $('p-live').hidden = false; }
  else {
    S.ask = $('askIn').value.trim(); saveS();
    $('m-idle').hidden = true; $('m-live').hidden = false; document.body.classList.add('meeting-live');
    $('askShow').hidden = !S.ask; $('askShow').innerHTML = S.ask ? `<div class="tiny">Your ask</div><b>${esc(S.ask)}</b>` : '';
  }
}
function endSession() {
  const m = mode;
  if (!m || m === 'drill') return;
  const enough = E.time() > 8;
  const r = enough ? buildReport(m) : null;
  stopEngine();
  $('p-idle').hidden = false; $('p-live').hidden = true; $('m-idle').hidden = false; $('m-live').hidden = true;
  if (r) {
    history.unshift({ id: Date.now(), r }); history = history.slice(0, 60); save('vc-history', history);
    lastReport = r; renderReport(r); renderHistory(); show('sessions'); window.scrollTo(0, 0);
  } else toast('Too short to report on');
}

// ---------- cues ----------
let cue = null, cueSince = 0, flatSince = null;
const cooled = {};
function candidates() {
  const now = E.time(), out = [];
  const rs = E.rateState();
  if (rs.stuck) {
    const slow = rs.typical != null && rs.last != null && rs.last >= rs.typical;
    out.push({ k: 'rate', label: 'RATE', title: `Same speed for ${rs.secs} seconds.`, body: slow ? 'Slow right down for your next line.' : 'Speed up through the next part, then slow down to land it.', color: 'violet' });
  }
  const mel = E.melody(10), thr = 2 * S.sens;
  if (mel.voicedS >= 2.5 && mel.sd < thr) { if (flatSince == null) flatSince = now - 10; } else flatSince = null;
  if (flatSince != null) out.push({ k: 'melody', label: 'MELODY', title: `Flat for ${Math.round(now - flatSince)} seconds.`, body: 'Lift the next important word.', color: 'warn' });
  const ends = E.endings(4);
  if (ends.length >= 4 && ends.filter(e => e === 'rise').length >= 3) out.push({ k: 'ending', label: 'MELODY · ENDINGS', title: 'Your sentences are ending up, like questions.', body: 'Land them: let your pitch fall at the end.', color: 'warn' });
  const fd = E.fading(5);
  if (fd.n >= 4 && fd.frac >= 0.6) out.push({ k: 'volume', label: 'VOLUME', title: 'Your endings are fading.', body: 'Finish each sentence at full volume.', color: 'warn' });
  const c20 = counts(now - 20), fills = c20.filler + c20.repeat;
  if (fills >= Math.max(2, Math.round(3 / S.sens))) out.push({ k: 'filler', label: 'PAUSE', title: `${fills} fillers in 20 seconds.`, body: 'Pause instead. Silence sounds confident.', color: 'acc' });
  const c30 = counts(now - 30);
  if (c30.hedge + c30.takeback >= 2) out.push({ k: 'hedge', label: 'CLARITY', title: 'You’re softening what you say.', body: 'Drop “I think” and “just”. Say it plainly.', color: 'warn' });
  return out;
}
function evalCue() {
  if (!E.running) return;
  const now = E.time(), c = candidates();
  const still = cue && c.find(x => x.k === cue.k);
  if (still) { cue = still; }
  else {
    if (cue) cooled[cue.k] = now;
    cue = c.find(x => now - (cooled[x.k] ?? -99) > 15) || null;
    cueSince = now;
  }
  const speech = E.speechBetween(Math.max(0, now - 60), now);
  if (cue) {
    $('cue').className = 'cue hot'; $('cueK').textContent = cue.label + ' · ONE CUE AT A TIME';
    $('cueT').innerHTML = `<b>${esc(cue.title)}</b> ${esc(cue.body)}`;
  } else {
    $('cue').className = 'cue';
    $('cueK').textContent = speech > 4 ? 'LOOKING GOOD' : 'LISTENING';
    $('cueT').textContent = speech > 4 ? 'All five look good. Keep going.' : 'Start talking. Cues appear one at a time.';
  }
  // meeting orb
  const col = { acc: '#ff6a45', warn: '#e0a030', violet: '#8f7cf0' };
  const pick = c.find(x => x.k === 'filler') || c.find(x => x.k === 'rate') || c[0];
  const hue = pick ? col[pick.color] : '#4fd1c5';
  const orb = $('orb');
  orb.style.background = `radial-gradient(circle, ${hue} 0%, ${hue}99 55%, ${hue}22 100%)`;
  orb.style.boxShadow = `0 0 80px ${hue}55`;
  const words = { filler: ['Filler streak', 'Pause instead of filling.'], rate: ['Same speed', 'Change your pace.'], melody: ['Going flat', 'Lift a word.'], ending: ['Ending up', 'Land your sentences.'], volume: ['Fading', 'Finish strong.'], hedge: ['Softening', 'Say it plainly.'] };
  if (pick) { $('mWord').textContent = words[pick.k][0]; $('mSub').textContent = words[pick.k][1]; }
  else { $('mWord').textContent = speech > 4 ? 'Lively' : 'Listening'; $('mSub').textContent = speech > 4 ? 'Pitch and pace are moving. Keep going.' : 'Start talking.'; }
}

// ---------- drawing ----------
function prep(cv) {
  const w = cv.clientWidth, h = cv.clientHeight, dpr = window.devicePixelRatio || 1;
  if (!w || !h) return null;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const x = cv.getContext('2d'); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, w, h);
  return { x, w, h };
}
function spark(cv, vals, lo, hi, color, hotFrom = Infinity, hot = '#ff6a45') {
  const p = prep(cv); if (!p) return;
  const { x, w, h } = p, n = vals.length;
  if (n < 2) return;
  x.lineWidth = 2; x.lineJoin = 'round';
  let pen = false;
  for (let i = 0; i < n; i++) {
    const v = vals[i];
    if (v == null || isNaN(v)) { if (pen) x.stroke(); pen = false; continue; }
    const px = i / (n - 1) * (w - 2) + 1, py = h - 3 - (Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo) * (h - 6);
    x.strokeStyle = i >= hotFrom ? hot : color;
    if (!pen) { x.beginPath(); x.moveTo(px, py); pen = true; } else { x.lineTo(px, py); x.stroke(); x.beginPath(); x.moveTo(px, py); }
  }
  if (pen) x.stroke();
}
const recentFrames = sec => { const t = E.time(), out = []; for (let i = E.frames.length - 1; i >= 0; i--) { const f = E.frames[i]; if (f.t < t - sec) break; out.push(f); } return out.reverse(); };

function setStatus(id, text, tone) { const el = $(id); el.textContent = text; el.style.color = { good: 'var(--goodSoft)', warn: 'var(--warnSoft)', bad: 'var(--accSoft)', mute: 'var(--mute)' }[tone]; }
function melVerdict(s) { return s < 2 ? ['Flat', 'bad'] : s < 3 ? ['Some movement', 'warn'] : s < 4.5 ? ['Lively', 'good'] : ['Animated', 'good']; }

function render() {
  if (!E.running) return;
  const now = E.time();
  if (mode === 'practice') {
    // rate
    const rs = E.rateState();
    $('vRate').textContent = rs.last != null ? rs.last.toFixed(1) + ' syl/s' : '–';
    spark($('cvRate'), rs.recent, 1.5, 7.5, '#4fd1c5', rs.stuck ? Math.max(0, rs.recent.length - Math.min(rs.recent.length, rs.secs / 5)) : Infinity);
    $('rowRate').classList.toggle('flag', rs.stuck);
    if (rs.stuck) setStatus('sRate', 'Stuck', 'bad'); else if (rs.recent.filter(v => v != null).length >= 3) setStatus('sRate', 'Varied', 'good'); else setStatus('sRate', 'Listening', 'mute');
    // volume
    const fr = recentFrames(20), vv = [];
    for (let i = 0; i < fr.length; i += 33) { const b = fr.slice(i, i + 33).filter(f => f.sp); vv.push(b.length >= 8 ? mean(b.map(f => f.db)) : null); }
    spark($('cvVol'), vv, E.gate, E.gate + 35, '#e0a030');
    const vol = E.volume(30), fd = E.fading(5);
    $('vVol').textContent = isNaN(vol.mean) ? '–' : Math.round(vol.mean) + ' dB';
    if (fd.n >= 4 && fd.frac >= 0.6) setStatus('sVol', 'Fading at ends', 'warn');
    else if (vol.n > 600 && vol.sd < 2.5) setStatus('sVol', 'Same volume', 'warn');
    else if (vol.n > 100) setStatus('sVol', 'Varied', 'good'); else setStatus('sVol', 'Listening', 'mute');
    $('rowVol').classList.toggle('flag', fd.n >= 4 && fd.frac >= 0.6);
    // melody
    const home = E.home ?? 48, mv = [];
    for (let i = 0; i < fr.length; i += 2) mv.push(isNaN(fr[i].m) ? null : fr[i].m - home);
    spark($('cvMel'), mv, -8, 8, '#4fd1c5');
    const mel = E.melody(10);
    if (mel.voicedS >= 1.5) { $('vMel').textContent = mel.sd.toFixed(1) + ' st'; const [w, tone] = melVerdict(mel.sd); setStatus('sMel', w, tone); $('rowMel').classList.toggle('flag', mel.sd < 2 * S.sens); }
    else { $('vMel').textContent = '–'; setStatus('sMel', 'Listening', 'mute'); }
    // pause
    const ps = E.pauses, ums = trUmCount();
    $('vPause').textContent = ps.length + ' pauses';
    $('dots').innerHTML = ps.slice(-12).map(() => '<i></i>').join('');
    const ppm = ps.length / Math.max(0.5, now / 60);
    setStatus('sPause', ps.length ? `${ppm.toFixed(0)} a minute` : '', ppm >= 4 ? 'good' : 'warn');
    // words
    const c = counts();
    $('nFill').textContent = c.filler + c.repeat;
    $('nHedge').textContent = c.hedge; $('nTake').textContent = c.takeback + c.trail;
    const ends = E.phrases.filter(p => p.end);
    $('nLand').textContent = ends.length >= 3 ? Math.round(ends.filter(p => p.end === 'fall').length / ends.length * 100) + '%' : '–';
    const tail = segs.slice(-4).map(s => highlight(s.text, s.hits, esc)).join(' ');
    $('trP').innerHTML = tail + (interim ? ` <span class="interim">${esc(interim)}</span>` : '') || '<span class="mute">Words appear here as you talk.</span>';
    $('trP').scrollTop = 1e6;
    const nm = E.noiseMargin(); $('noiseWarn').hidden = !(nm != null && nm < 20);
    if (!$('rangeView').hidden) drawRange();
  }
  if (mode === 'meeting') {
    const c = counts();
    $('mFill').textContent = c.filler + c.repeat;
    const span = E.talkSpan();
    $('mWpm').textContent = c.words > 20 && span > 20 ? Math.round(c.words / (span / 60)) : '–';
    const ends = E.phrases.filter(p => p.end);
    $('mLand').textContent = ends.length >= 3 ? Math.round(ends.filter(p => p.end === 'fall').length / ends.length * 100) + '%' : '–';
  }
}

// ---------- pitch range ----------
function fullRange(E = engine0()) {
  if (S.siren) return { lo: S.siren.lo, hi: S.siren.hi, src: 'siren' };
  if (E.voiced.length > 600) return { lo: pct(E.voiced, 0.02), hi: pct(E.voiced, 0.98), src: 'session' };
  const h = E.home ?? 48; return { lo: h - 8, hi: h + 8, src: 'guess' };
}
function drawRange() {
  const p = prep($('rangeCv')); if (!p) return;
  const { x, w, h } = p, R = fullRange();
  const ymin = Math.floor(R.lo) - 3, ymax = Math.ceil(R.hi) + 3, L = 34;
  const Y = m => 6 + (ymax - m) / (ymax - ymin) * (h - 12);
  x.font = '11px Inter, sans-serif'; x.textBaseline = 'middle';
  const home = Math.round(E.home ?? (R.lo + R.hi) / 2);
  for (let m = ymin; m <= ymax; m++) {
    if ((m - home) % 3) continue;
    x.strokeStyle = m === home ? 'rgba(238,244,241,.28)' : 'rgba(238,244,241,.07)';
    x.beginPath(); x.moveTo(L, Y(m)); x.lineTo(w, Y(m)); x.stroke();
    x.fillStyle = '#9db8b1'; x.fillText(noteName(m), 0, Y(m));
  }
  x.fillStyle = 'rgba(79,209,197,.07)'; x.fillRect(L, Y(R.hi), w - L, Y(R.lo) - Y(R.hi));
  x.setLineDash([4, 4]); x.strokeStyle = 'rgba(79,209,197,.6)';
  [R.hi, R.lo].forEach(m => { x.beginPath(); x.moveTo(L, Y(m)); x.lineTo(w, Y(m)); x.stroke(); });
  x.setLineDash([]); x.fillStyle = '#8ee8df'; x.textAlign = 'right';
  const lbl = R.src === 'siren' ? ['Top of your range · ', 'Bottom · '] : ['Top so far · ', 'Bottom so far · '];
  x.fillText(lbl[0] + noteName(R.hi), w - 4, Y(R.hi) - 9); x.fillText(lbl[1] + noteName(R.lo), w - 4, Y(R.lo) + 9);
  x.textAlign = 'left';
  const fr = recentFrames(10), now = E.time(), ms = fr.filter(f => !isNaN(f.m)).map(f => f.m);
  if (ms.length >= 20) {
    const lo = pct(ms, 0.05), hi = pct(ms, 0.95);
    x.fillStyle = 'rgba(255,106,69,.2)'; x.fillRect(L, Y(hi), w - L, Y(lo) - Y(hi));
    x.strokeStyle = '#ff6a45'; x.lineWidth = 1.5;
    [hi, lo].forEach(m => { x.beginPath(); x.moveTo(L, Y(m)); x.lineTo(w, Y(m)); x.stroke(); });
    x.fillStyle = '#ffb39f'; x.font = '700 12px Inter, sans-serif';
    x.fillText(`Last 10 s: ${Math.max(0, hi - lo).toFixed(0)} semitones`, L + 6, Y(hi) - 10);
    $('rUsed').textContent = Math.min(100, Math.round((hi - lo) / Math.max(1, R.hi - R.lo) * 100)) + '%';
    $('rLast').textContent = noteName(lo) + '–' + noteName(hi);
  }
  x.strokeStyle = '#ff6a45'; x.lineWidth = 2.4; x.lineJoin = 'round';
  let pen = false, last = null;
  x.beginPath();
  for (const f of fr) {
    const px = L + (1 - (now - f.t) / 10) * (w - L - 14);
    if (isNaN(f.m)) { pen = false; continue; }
    const py = Y(f.m);
    if (!pen) { x.moveTo(px, py); pen = true; } else x.lineTo(px, py);
    last = { px, py, t: f.t, m: f.m };
  }
  x.stroke();
  if (last && now - last.t < 0.35) {
    x.fillStyle = '#ff6a45'; x.beginPath(); x.arc(last.px, last.py, 7, 0, Math.PI * 2); x.fill();
    x.fillStyle = '#eef4f1'; x.font = '700 13px Inter, sans-serif'; x.textAlign = 'right';
    x.fillText(noteName(last.m) + ' now', last.px - 12, last.py + 18); x.textAlign = 'left';
  }
  if (E.voiced.length > 50) $('rHigh').textContent = noteName(pct(E.voiced, 0.98));
  $('rangeNote').textContent = R.src === 'siren' ? `Full range from your siren drill (${noteName(R.lo)}–${noteName(R.hi)}).` : 'Do the Siren drill once to measure your full range. Until then, the dashed lines show your range so far.';
}
function feltCheck() {
  const p = E.lastPhrase();
  if (!p) { $('feltMsg').innerHTML = '<b>Felt check.</b> I didn’t catch a full sentence yet. Say a line, then tap.'; return; }
  const semis = Math.max(0, p.hi - p.lo);
  const all = E.phrases.filter(q => !q.um && q.nv >= 10).map(q => q.hi - q.lo);
  const typ = all.length >= 4 ? pct(all, 0.5) : null;
  let msg = `<b>Felt check.</b> That line measured <b>${semis.toFixed(0)} semitones</b>`;
  msg += typ != null ? `; your typical line is ${typ.toFixed(0)}. ` : '. ';
  msg += semis >= 7 ? 'That really was big. Nice.' : semis >= 4 ? 'Some movement, but smaller than it felt. Push further.' : 'Much flatter than it felt. Exaggerate. It will sound normal to them.';
  $('feltMsg').innerHTML = msg;
}

// ---------- full-screen pitch view ----------
const PV = { on: false, win: 10, zoom: 'speak', raf: 0, ownEngine: false };
const WINS = [5, 10, 20];
const pvHome = () => (E.wide ? (S.home ?? null) : (E.home ?? S.home ?? null));
function pvRange() {
  const home = pvHome() ?? 47;
  if (PV.zoom === 'speak') return { lo: Math.round(home) - 9, hi: Math.round(home) + 12 };
  let lo = home - 12, hi = home + 19;
  if (S.siren) { lo = Math.min(lo, S.siren.lo); hi = Math.max(hi, S.siren.hi); }
  return { lo: Math.floor(lo) - 2, hi: Math.ceil(hi) + 2 };
}
function pvDraw() {
  if (!PV.on) return;
  PV.raf = requestAnimationFrame(pvDraw);
  const p = prep($('pvCv')); if (!p) return;
  const { x, w, h } = p, R = pvRange(), now = E.time();
  const L = 46, right = w - 8, nowX = L + (right - L) * 0.86;
  const Y = m => 6 + (R.hi + 0.5 - m) / (R.hi - R.lo + 1) * (h - 12);
  const step = (h - 12) / (R.hi - R.lo + 1);
  const home = pvHome() != null ? Math.round(pvHome()) : null;
  // piano lanes
  for (let m = R.lo; m <= R.hi; m++) {
    const pc = ((m % 12) + 12) % 12, black = [1, 3, 6, 8, 10].includes(pc);
    x.fillStyle = black ? 'rgba(0,0,0,.28)' : 'rgba(255,255,255,.025)';
    x.fillRect(L, Y(m) - step / 2, right - L, step);
    if (pc === 0) { x.strokeStyle = 'rgba(238,244,241,.22)'; x.beginPath(); x.moveTo(L, Y(m) + step / 2); x.lineTo(right, Y(m) + step / 2); x.stroke(); }
    const label = pc === 0 || m === home || (step >= 15 && !black);
    if (label) { x.fillStyle = m === home ? '#8ee8df' : pc === 0 ? '#eef4f1' : '#6f8a84'; x.font = `${pc === 0 || m === home ? 700 : 400} ${Math.min(13, Math.max(10, step * 0.8))}px Inter, sans-serif`; x.textBaseline = 'middle'; x.fillText(noteName(m), 4, Y(m)); }
  }
  if (home != null) {
    x.strokeStyle = 'rgba(79,209,197,.55)'; x.setLineDash([6, 6]); x.beginPath(); x.moveTo(L, Y(home)); x.lineTo(right, Y(home)); x.stroke(); x.setLineDash([]);
  }
  if (S.siren && PV.zoom === 'full') {
    x.strokeStyle = 'rgba(142,232,223,.35)';
    [S.siren.lo, S.siren.hi].forEach(m => { x.beginPath(); x.moveTo(L, Y(m)); x.lineTo(right, Y(m)); x.stroke(); });
  }
  // now line
  x.strokeStyle = 'rgba(238,244,241,.18)'; x.beginPath(); x.moveTo(nowX, 0); x.lineTo(nowX, h); x.stroke();
  // trace: confirmed pitch, plus the newest unconfirmed frames so the line keeps up with you
  const F = E.frames, from = now - PV.win;
  let i = Math.max(0, F.length - 1); while (i > 0 && F[i].t > from) i--;
  const pts = []; let lastOk = null;
  for (let j = i; j < F.length; j++) {
    const f = F[j], recent = F.length - 1 - j < 5;
    let m = f.m;
    if (isNaN(m) && recent && !isNaN(f.mr) && (lastOk == null || Math.abs(f.mr - lastOk) < 2.5)) m = f.mr;
    if (!isNaN(f.m)) lastOk = f.m;
    pts.push({ px: nowX - (now - f.t) / PV.win * (nowX - L), m });
  }
  x.lineJoin = 'round'; x.lineCap = 'round';
  for (const [lw, col] of [[9, 'rgba(255,106,69,.18)'], [3.5, '#ff6a45']]) {
    x.lineWidth = lw; x.strokeStyle = col; x.beginPath();
    let pen = false, gap = 0, last = null;
    for (const q of pts) {
      if (isNaN(q.m)) { if (++gap > 3) pen = false; continue; }
      gap = 0; const py = Y(Math.max(R.lo - 1, Math.min(R.hi + 1, q.m)));
      if (!pen || (last != null && Math.abs(q.m - last) > 3)) { x.moveTo(q.px, py); pen = true; } else x.lineTo(q.px, py);
      last = q.m;
    }
    x.stroke();
  }
  x.lineWidth = 1;
  // live dot + readout
  let live = null;
  for (let j = pts.length - 1; j >= Math.max(0, pts.length - 8); j--) if (!isNaN(pts[j].m)) { live = pts[j].m; break; }
  if (live != null) {
    x.fillStyle = '#ff6a45'; x.beginPath(); x.arc(nowX, Y(live), 8, 0, Math.PI * 2); x.fill();
    x.strokeStyle = 'rgba(255,106,69,.45)'; x.lineWidth = 3; x.beginPath(); x.arc(nowX, Y(live), 15, 0, Math.PI * 2); x.stroke(); x.lineWidth = 1;
    $('pvNote').textContent = noteName(live);
    const hz = 440 * 2 ** ((live - 69) / 12), off = home != null ? Math.round(live - pvHome()) : null;
    $('pvHz').textContent = `${Math.round(hz)} Hz` + (off != null ? ` · ${off > 0 ? '+' : ''}${off} from home` : '');
  } else { $('pvNote').textContent = '–'; }
  if (!(PV.n = (PV.n || 0) + 1) || PV.n % 15 === 0) {
    const ms = []; for (let j = F.length - 1; j >= 0 && F[j].t > now - 10; j--) if (!isNaN(F[j].m)) ms.push(F[j].m);
    $('pvSwing').textContent = ms.length > 30 ? `${(pct(ms, 0.95) - pct(ms, 0.05)).toFixed(0)} semitones (${noteName(pct(ms, 0.05))}–${noteName(pct(ms, 0.95))})` : '–';
    $('pvHome').textContent = home != null ? `Home ${noteName(home)} (dashed)` : 'Finding your home pitch…';
  }
}
async function openPV() {
  $('pvErr').innerHTML = '';
  $('pv').hidden = false; document.body.style.overflow = 'hidden';
  PV.ownEngine = !E.running;
  if (PV.ownEngine) {
    try { await startEngine(); mode = 'pitch'; }
    catch (err) { $('pvErr').innerHTML = `<div class="err">${esc(micError(err))}</div>`; return; }
  }

  E.setMode(PV.zoom === 'full' ? 'free' : 'speech'); pvLabels();
  PV.on = true; cancelAnimationFrame(PV.raf); pvDraw();
}
function closePV() {
  PV.on = false; cancelAnimationFrame(PV.raf);
  E.setMode('speech');
  if (PV.ownEngine && mode === 'pitch') stopEngine();
  $('pv').hidden = true; document.body.style.overflow = '';
}
$('openPV').onclick = openPV;
$('openPV2').onclick = openPV;
$('pvClose').onclick = closePV;
$('pvWin').onclick = () => { PV.win = WINS[(WINS.indexOf(PV.win) + 1) % WINS.length]; $('pvWin').textContent = PV.win + ' s'; };
function pvLabels() { $('pvZoom').textContent = PV.zoom === 'full' ? 'Mode: Singing & siren' : 'Mode: Speaking'; }
$('pvZoom').onclick = () => { PV.zoom = PV.zoom === 'full' ? 'speak' : 'full'; if (E.running) E.setMode(PV.zoom === 'full' ? 'free' : 'speech'); pvLabels(); };

// ---------- report ----------
function buildReport(m, E = engine0(), segList = segs, label = '') {
  const dur = E.time(), speech = E.speechBetween(0, dur + 1), thr = 0.09 * S.sens;
  const c = counts(-1, segList);
  const ums = trUmCount(-1, segList);
  const fillers = c.filler + c.repeat;
  const terms = {};
  for (const s of segList) for (const h of s.hits) { const k = h.cat + '|' + h.term; terms[k] = (terms[k] || 0) + 1; }
  const top = Object.entries(terms).map(([k, n]) => { const [cat, term] = k.split('|'); return { cat, term, n }; }).sort((a, b) => b.n - a.n).slice(0, 8);
  // melody in 10 s windows
  const flat = [];
  let flatN = 0, melN = 0;
  for (let t0 = 0; t0 < dur; t0 += 10) {
    const st = E.statsBetween(t0, t0 + 10);
    if (st.voicedS >= 2) { melN++; if (st.sd < 2) { flatN++; flat.push({ t: t0, sd: st.sd }); } }
  }
  const all = E.statsBetween(0, dur + 1);
  // rate
  const W = E.rateWins, valid = W.filter(w => w.rate != null).map(w => w.rate);
  const marked = new Set();
  for (let end = 6; end <= W.length; end++) {
    const seg = W.slice(end - 6, end);
    if (seg.some(w => w.rate == null)) continue;
    const r = seg.map(w => w.rate);
    if (sd(r) / mean(r) < thr) for (let i = end - 6; i < end; i++) marked.add(i);
  }
  const stuck = [...marked].sort((a, b) => a - b).map(i => W[i].t);
  let contrasts = 0;
  for (let i = 1; i < W.length; i++) { const a = W[i - 1].rate, b = W[i].rate; if (a != null && b != null && Math.abs(a - b) / ((a + b) / 2) > 0.25) contrasts++; }
  const ends = E.phrases.filter(p => p.end), fades = E.phrases.filter(p => p.drop != null);
  const R = fullRange(E);
  const r = {
    date: new Date().toISOString(), mode: m, label, dur, speech, ask: m === 'meeting' ? S.ask : '',
    words: c.words, wpm: c.words > 20 && E.talkSpan() > 20 ? c.words / (E.talkSpan() / 60) : null,
    fillers, fpm: fillers / Math.max(0.5, dur / 60), hedges: c.hedge, takebacks: c.takeback, trails: c.trail, repeats: c.repeat, ums, top,
    melSD: all.sd, flatPct: melN ? flatN / melN : 0, flat: mergeTimes(flat.map(f => f.t), 10), rangeUsed: (all.hi - all.lo) / Math.max(1, R.hi - R.lo), lo: all.lo, hi: all.hi,
    rate: valid.length ? mean(valid) : null, rateCV: valid.length >= 3 ? sd(valid) / mean(valid) : null, stuckPct: valid.length ? marked.size / valid.length : 0, stuck: mergeTimes(stuck, 5), contrasts,
    volSD: all.dbSD, fadePct: fades.length ? fades.filter(p => p.fade).length / fades.length : null,
    silent: E.pauses.length, filled: ums,
    landed: ends.length >= 3 ? ends.filter(p => p.end === 'fall').length / ends.length : null, rising: ends.filter(p => p.end === 'rise').length,
    noise: E.noiseMargin(),
    segs: segList.map(s => ({ t: s.t, text: s.text, hits: s.hits }))
  };
  r.tips = tips(r);
  if (!isNaN(all.med) && all.voicedS > 20) { S.home = all.med; saveS(); }
  return r;
}
function mergeTimes(ts, step) {
  const out = [];
  for (const t of ts) { const l = out[out.length - 1]; if (l && t <= l.b + 0.01) l.b = t + step; else out.push({ a: t, b: t + step }); }
  return out;
}
function tips(r) {
  const T = [];
  const mins = Math.max(0.5, r.dur / 60);
  if (r.fpm > 4) T.push([r.fpm, `Pause instead of filling. Your top filler was “${(r.top.find(t => t.cat === 'filler' || t.cat === 'repeat') || { term: 'um' }).term}”.`]);
  if (r.stuckPct > 0.25) T.push([r.stuckPct * 10, 'Change speed on purpose: race through background, then slow right down for the line that matters.']);
  if (r.flatPct > 0.3) T.push([r.flatPct * 10, 'Add melody: lift one important word in every sentence.']);
  if (r.landed != null && r.landed < 0.5) T.push([(1 - r.landed) * 8, 'Land your statements: let your pitch fall at the end, like a full stop.']);
  if (r.fadePct != null && r.fadePct > 0.4) T.push([r.fadePct * 8, 'Finish each sentence at full volume. Don’t let the end fade.']);
  if (r.hedges / mins > 1.5) T.push([r.hedges / mins, 'Drop “I think” and “just” in front of facts and asks.']);
  if (r.takebacks >= 2) T.push([r.takebacks, 'Keep your strong statements. Skip “I mean” and “but I guess”.']);
  if (r.trails >= 3) T.push([r.trails, 'End on the point. Replace “so yeah” with silence.']);
  T.sort((a, b) => b[0] - a[0]);
  return T.length ? T.slice(0, 2).map(t => t[1]) : ['Strong session. Pick one drill and keep the streak going.'];
}
const pctS = v => v == null ? '–' : Math.round(v * 100) + '%';
function headline(r) {
  const f = r.fillers > 0 && r.words > 0 ? `One filler every ${Math.max(1, Math.round(r.words / r.fillers))} words` : r.fillers > 0 ? `${r.fpm.toFixed(1)} fillers a minute` : 'No fillers caught';
  const m = r.melSD < 2 ? 'your pitch stayed flat' : r.melSD < 3 ? 'your pitch moved some' : 'your pitch stayed lively';
  return `${f}, and ${m}.`;
}
function renderReport(r, el = $('reportBox')) {
  const d = new Date(r.date);
  const when = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' · ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const fig = (val, unit, label, sub, bad) => `<div class="fig ${bad ? 'bad' : ''}"><div class="num">${val}<small style="font-size:.45em;margin-left:3px">${unit}</small></div><b>${label}</b><span>${sub}</span></div>`;
  const mv = melVerdict(r.melSD)[0];
  const maxTop = Math.max(1, ...r.top.map(t => t.n));
  const times = (list, word) => list.length ? list.slice(0, 4).map(x => `${mmss(x.a)}–${mmss(x.b)}`).join(', ') : `No ${word} stretches`;
  const trans = r.segs.length ? r.segs.map(s => `<span class="tiny" style="color:#555b60">${mmss(s.t)}</span> ${highlight(s.text, s.hits, esc)}`).join('<br>') : '<span style="color:#555b60">No transcript for this session.</span>';
  const prev = history.slice(0, 8).map(hh => hh.r).reverse();
  const trendMax = Math.max(1, ...prev.map(p => p.fpm));
  el.innerHTML = `<div class="report light-bg">
  <div class="rhead"><div class="small" style="color:#b9d0cb">${esc(when)} · ${r.mode === 'meeting' ? 'Meeting' : r.mode === 'recording' ? 'Recording' + (r.label ? ' · ' + esc(r.label) : '') : 'Practice'} · ${mmss(r.dur)}</div><h2>${esc(headline(r))}</h2>${r.ask ? `<div class="small" style="color:#b9d0cb">Your ask: ${esc(r.ask)}</div>` : ''}</div>
  <div class="rsec"><h3>Your five foundations</h3><div class="figs">
   ${fig(r.rateCV == null ? '–' : Math.round(r.rateCV * 100), '%', 'Rate variety', r.stuckPct > 0.25 ? `Same speed ${pctS(r.stuckPct)} of the time` : `${r.contrasts} clear speed changes`, r.stuckPct > 0.25)}
   ${fig(r.volSD ? r.volSD.toFixed(1) : '–', 'dB', 'Volume variety', r.fadePct != null ? `Endings faded ${pctS(r.fadePct)}` : 'Endings not measured', r.fadePct > 0.4)}
   ${fig(isNaN(r.melSD) ? '–' : r.melSD.toFixed(1), 'st', 'Melody', `${mv} · flat ${pctS(r.flatPct)} of the time`, r.melSD < 2.5)}
   ${fig(r.silent, '', 'Pauses', `${r.filled} “um/uh” in the transcript`, r.filled > r.silent / 2)}
  </div>
  ${r.noise != null && r.noise < 20 ? '<div class="small" style="margin-top:12px;color:#c63a17">The room was noisy, so pitch and pause numbers likely read low.</div>' : ''}
  <div class="small" style="margin-top:12px;color:#555b60">Rate stuck: ${times(r.stuck, 'stuck')}. Flat: ${times(r.flat, 'flat')}.</div></div>
  ${r.noTranscript ? '<div class="rsec"><h3>Words that sound unsure</h3><p style="margin:0;color:#555b60">No transcript was added, so fillers weren’t counted. Paste the Voice Memos transcript next time for the full picture.</p></div>' : ''}
  <div class="rsec" ${r.noTranscript ? 'hidden' : ''}><h3>Words that sound unsure</h3><div class="figs" style="margin-bottom:14px">
   ${fig(r.fpm.toFixed(1), '/min', 'Fillers', `${r.fillers} total · goal under 4/min`, r.fpm > 4)}
   ${fig(r.landed == null ? '–' : Math.round(r.landed * 100), '%', 'Statements landed', `${r.rising} ended rising`, r.landed != null && r.landed < 0.5)}
   ${fig(r.hedges, '', 'Hedges', '“I think”, “just”, “maybe”…', r.hedges / Math.max(0.5, r.dur / 60) > 1.5)}
   ${fig(r.takebacks + r.trails, '', 'Take-backs & trail-offs', '“I mean”, “so yeah”…', r.takebacks + r.trails >= 3)}
  </div>
  ${r.top.length ? `<div class="bars">${r.top.map(t => `<div><span>${esc(t.term)}</span><i style="width:${t.n / maxTop * 100}%"></i><b>${t.n}</b></div>`).join('')}</div>` : ''}
  ${r.wpm ? `<div class="small" style="margin-top:10px;color:#555b60">${Math.round(r.wpm)} words a minute while talking.</div>` : ''}</div>
  <div class="rsec"><h3>Transcript</h3><div class="rtrans">${trans}</div><div class="tiny" style="color:#555b60;margin-top:6px">Orange: filler · yellow: hedge · purple: take-back · peach: trail-off · pink: repeat</div></div>
  ${prev.length >= 2 ? `<div class="rsec"><h3>Fillers a minute, last ${prev.length} sessions</h3><div class="trend">${prev.map(p => `<div><b>${p.fpm.toFixed(1)}</b><i style="height:${Math.max(4, p.fpm / trendMax * 80)}px"></i></div>`).join('')}</div><div class="tl">${prev.map(p => `<span>${new Date(p.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>`).join('')}</div></div>` : ''}
  <div class="rsec stack"><div class="next"><b style="display:block;margin-bottom:4px">Next time</b>${r.tips.map(esc).join('<br>')}</div>
   <button class="btn" data-copy>Copy for Claude</button>
   <div class="tiny" style="color:#555b60;text-align:center">Pastes your numbers and transcript with a coaching prompt.</div></div>
  </div>`;
  el.querySelector('[data-copy]').addEventListener('click', () => copyForClaude(r));
}
async function copyForClaude(r) {
  const lines = [
    'Here is a speaking session from my Voice coach app. Coach me using Vinh Giang’s five vocal foundations (rate, volume, melody, tonality, pause).',
    'Also tell me: did I repeat the same point several times, where did I hedge or take back a strong statement, and was my main ask stated once, clearly, with a number and a date?' + (r.ask ? ` My ask was: "${r.ask}". Did the other person seem to hear the same ask?` : ''),
    'Give me 3 concrete things to practice next.', '',
    `Session: ${r.mode}, ${mmss(r.dur)}, ${r.words} words${r.wpm ? `, ${Math.round(r.wpm)} wpm` : ''}.`,
    `Fillers ${r.fillers} (${r.fpm.toFixed(1)}/min): ${r.top.map(t => `${t.term} ${t.n}`).join(', ')}.`,
    `Hedges ${r.hedges}, take-backs ${r.takebacks}, trail-offs ${r.trails}, repeated words ${r.repeats}, um/uh ${r.ums}.`,
    `Melody: pitch variation ${isNaN(r.melSD) ? 'n/a' : r.melSD.toFixed(1)} semitones, flat ${pctS(r.flatPct)} of the time. Statements landed (falling ending): ${pctS(r.landed)}.`,
    `Rate: speed variety ${r.rateCV == null ? 'n/a' : Math.round(r.rateCV * 100) + '%'}, same speed ${pctS(r.stuckPct)} of the time. Volume variety ${r.volSD ? r.volSD.toFixed(1) : 'n/a'} dB, endings faded ${pctS(r.fadePct)}.`,
    `Pauses (half a second or more): ${r.silent}. Um/uh in transcript: ${r.filled}.`, '',
    'Transcript (note: the microphone may include other people’s words):',
    ...r.segs.map(s => `[${mmss(s.t)}] ${s.text}`)
  ];
  const text = lines.join('\n');
  try { await navigator.clipboard.writeText(text); toast('Copied. Paste it into Claude.'); }
  catch (e) { const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); toast('Copied. Paste it into Claude.'); } catch (er) { toast('Couldn’t copy'); } ta.remove(); }
}
function renderHistory() {
  const L = $('histList');
  if (!history.length) { L.innerHTML = '<p class="mute small">No sessions yet. Finish a practice or meeting to see it here.</p>'; if (!lastReport) $('reportBox').innerHTML = ''; return; }
  L.innerHTML = history.map((h, i) => { const r = h.r, d = new Date(r.date); return `<button data-i="${i}"><span><b>${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} · ${r.mode === 'meeting' ? 'Meeting' : r.mode === 'recording' ? 'Recording' : 'Practice'}</b><br><span class="small mute">${mmss(r.dur)} · ${r.fpm.toFixed(1)} fillers/min · melody ${isNaN(r.melSD) ? '–' : r.melSD.toFixed(1)} st</span></span><span class="mute">›</span></button>`; }).join('');
  L.querySelectorAll('button').forEach(b => b.addEventListener('click', () => { renderReport(history[+b.dataset.i].r); window.scrollTo(0, 0); }));
  if (!$('reportBox').innerHTML && history[0]) renderReport(history[0].r);
}

// ---------- analyze a recording ----------
async function analyzeRecording() {
  const file = $('recFile').files[0], out = $('recStatus');
  if (!file) { out.textContent = 'Choose a recording first.'; return; }
  const skip = Math.max(0, +$('recSkip').value || 0);
  try {
    out.textContent = 'Reading the audio…';
    const ab = await file.arrayBuffer();
    const C = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const ctx = new C(1, 44100, 44100);
    const buf = await new Promise((res, rej) => { const p = ctx.decodeAudioData(ab, res, rej); if (p && p.catch) p.catch(rej); });
    const sr = buf.sampleRate, start = Math.floor(skip * sr), n = buf.length - start;
    if (n < sr * 10) throw new Error('That recording is too short after skipping. It needs at least 10 seconds of talking.');
    const x = new Float32Array(n), ch = buf.numberOfChannels;
    for (let c = 0; c < ch; c++) { const d = buf.getChannelData(c); for (let i = 0; i < n; i++) x[i] += d[start + i] / ch; }
    const R = new Engine(); R.opts.sens = S.sens; R.configure(sr);
    for (let i = 0; i < n; i += 4096) {
      R.push(x.subarray(i, i + 4096));
      if (i % (4096 * 40) === 0) { out.textContent = `Analyzing your voice… ${Math.round(i / n * 100)}%`; await new Promise(r => setTimeout(r, 0)); }
    }
    R.closePhrase();
    const text = $('recText').value.trim();
    const list = text ? [{ t: 0, text, ...analyze(text, S.custom) }] : [];
    const r = buildReport('recording', R, list, file.name.replace(/\.[^.]+$/, ''));
    if (!text) r.noTranscript = true;
    history.unshift({ id: Date.now(), r }); history = history.slice(0, 60); save('vc-history', history);
    lastReport = r; renderReport(r); renderHistory(); window.scrollTo(0, 0);
    out.textContent = ''; $('recFile').value = ''; $('recText').value = '';
  } catch (err) {
    out.textContent = (err && err.message && !/decod|EncodingError|null/i.test(err.message)) ? err.message : 'Couldn’t read that file. Voice Memos (.m4a) files work best.';
  }
}

// ---------- paste a transcript ----------
function analyzePasted() {
  const text = $('pasteIn').value.trim();
  if (!text) { $('pasteOut').innerHTML = ''; return; }
  const a = analyze(text, S.custom), c = { filler: 0, hedge: 0, takeback: 0, trail: 0, repeat: 0 }, terms = {};
  a.hits.forEach(h => { c[h.cat]++; const k = h.term; terms[k] = (terms[k] || 0) + 1; });
  const top = Object.entries(terms).sort((x, y) => y[1] - x[1]).slice(0, 10), mx = Math.max(1, ...top.map(t => t[1]));
  const per100 = n => (n / Math.max(1, a.words) * 100).toFixed(1);
  $('pasteOut').innerHTML = `<div class="report light-bg" style="margin-top:12px"><div class="rsec" style="border:0">
   <div class="figs" style="margin-bottom:14px">
    <div class="fig ${c.filler + c.repeat > a.words / 15 ? 'bad' : ''}"><div class="num">${c.filler + c.repeat}</div><b>Fillers</b><span>${per100(c.filler + c.repeat)} per 100 words</span></div>
    <div class="fig"><div class="num">${c.hedge}</div><b>Hedges</b><span>${per100(c.hedge)} per 100 words</span></div>
    <div class="fig"><div class="num">${c.takeback + c.trail}</div><b>Take-backs & trail-offs</b><span>“I mean”, “so yeah”…</span></div>
    <div class="fig"><div class="num">${a.words}</div><b>Words</b><span>one filler every ${c.filler + c.repeat ? Math.round(a.words / (c.filler + c.repeat)) : '–'} words</span></div>
   </div>
   <div class="bars">${top.map(([t, n]) => `<div><span>${esc(t)}</span><i style="width:${n / mx * 100}%"></i><b>${n}</b></div>`).join('')}</div>
   <div class="rtrans" style="margin-top:12px">${highlight(text, a.hits, esc)}</div></div></div>`;
}

// ---------- drills ----------
const QUESTIONS = ['Who are you when nobody’s watching?', 'What’s a moment from childhood that shaped who you are today?', 'What do you believe that most people around you don’t?', 'When do you feel most alive?', 'What are you most afraid of, and why?', 'Who has influenced you most, and what did they teach you?', 'What’s the hardest thing you’ve ever been through, and what did it change in you?', 'What do you want people to say about you when you’re not in the room?', 'What’s something you’ve changed your mind about in the last few years?', 'What does success mean to you, in your own words?', 'What’s a habit or trait in yourself you’re still working to change?', 'What makes you lose track of time?', 'What’s a decision you’re proud of, even though it was hard?', 'How do you handle conflict, and is that how you want to handle it?', 'What do you hope your kids learn from watching you?', 'What’s something you’ve never said out loud but think about often?', 'When have you felt like a fraud, and how did you push through?', 'What would you do with your life if money weren’t a factor?', 'What are your three most important values, and where do they show up in your week?', 'If you met yourself from 10 years ago, what would you tell him?'];
const PAIRS = [['We had a great month, Hall’s on board, January’s filling up—', 'but we need seventy. By March.'], ['I’ve sat in hundreds of consults, I know what moves the needle—', 'and I want to sit in on yours.'], ['Schedules, supplies, the scanner, the new sensor—', 'none of it matters if we don’t close treatment.'], ['Here’s all the background on why we’re making this change—', 'and here is the one thing I need from you.']];
const LINES3 = ['You stay full-time if you hit seventy.', 'We’re going to try something different this month.', 'I think you already know what I’m going to say.'];
const PUNCH = [['You stay full-time if you hit ', 'seventy', '.'], ['I need this done by ', 'Friday', '.'], ['This is the ', 'one', ' thing that matters this quarter.'], ['I’m ', 'proud', ' of how you handled that.']];
const DRILLS = [
  { id: 'siren', tag: 'MELODY', title: 'Siren', sub: 'Measure your full range' },
  { id: 'fastslow', tag: 'RATE', title: 'Fast–slow contrast', sub: 'Race one line, slow the next' },
  { id: 'punch', tag: 'VOLUME', title: 'Punch the word', sub: 'One word louder, no trail-off' },
  { id: 'three', tag: 'TONALITY', title: 'Say it three ways', sub: 'Excited, serious, curious' },
  { id: 'pause', tag: 'PAUSE', title: 'Pause on purpose', sub: '60 s, land six 1-second pauses' },
  { id: 'q321', tag: 'CLARITY', c: 1, title: '3-2-1 answer', sub: 'One of your 20 questions' },
  { id: 'ask', tag: 'CLARITY', c: 1, title: 'Rehearse the ask', sub: 'No hedges, a number and a date' }
];
let drillState = {}, take = null, drillTimer = null;
function renderDrillList() {
  $('d-list').innerHTML = `<h1 style="font-size:30px;margin:6px 0 4px">Drills</h1><p class="mute" style="margin:0 0 6px">One drill for each of Vinh’s five foundations, plus clarity. A few minutes a day.</p>` +
    DRILLS.map(d => `<button class="drill" data-d="${d.id}"><span class="tag ${d.c ? 'c' : ''}">${d.tag}</span><span><b>${d.title}</b><br><span class="small mute">${d.id === 'siren' && S.siren ? `Your range: ${noteName(S.siren.lo)}–${noteName(S.siren.hi)} (${S.siren.hi - S.siren.lo} st)` : d.id === 'pause' && S.bestPauses ? `Best: ${S.bestPauses} pauses` : d.sub}</span></span><span class="mute">›</span></button>`).join('');
  $('d-list').querySelectorAll('[data-d]').forEach(b => b.addEventListener('click', () => openDrill(b.dataset.d)));
}
function openDrill(id) { drillState = { id }; $('d-list').hidden = true; $('d-panel').hidden = false; drawDrill(); window.scrollTo(0, 0); }
function closeDrill() {
  clearInterval(drillTimer); take = null;
  if (mode === 'drill') stopEngine();
  $('d-panel').hidden = true; $('d-list').hidden = false; renderDrillList();
}
async function ensureDrillEngine() {
  if (E.running) return true;
  try { await startEngine(); mode = 'drill'; return true; }
  catch (err) { $('d-panel').querySelector('.derr').innerHTML = `<div class="err" style="margin-top:10px">${esc(micError(err))}</div>`; return false; }
}
async function beginTake(label) { if (!(await ensureDrillEngine())) return false; take = { t0: E.time(), label }; return true; }
function endTake() { if (!take) return null; const t0 = take.t0, t1 = E.time(); take = null; return { ...E.statsBetween(t0, t1), t0, t1 }; }
const wordsIn = st => segs.filter(s => s.t >= st.t0 && s.t <= st.t1 + 3);
const res = items => `<div class="res">${items.map(([v, l, col]) => `<div><div class="num" ${col ? `style="color:${col}"` : ''}>${v}</div><div class="tiny">${l}</div></div>`).join('')}</div>`;

function drawDrill() {
  const D = drillState, P = $('d-panel'), meta = DRILLS.find(d => d.id === D.id);
  let body = '';
  const back = '<button class="btn ghost small" data-back style="margin-bottom:12px;color:var(--soft);border-color:var(--line)">‹ All drills</button>';
  const recBtn = (id, label) => `<button class="btn" data-${id}>${take && take.label === id ? 'Stop' : label}</button>`;
  if (D.id === 'siren') {
    body = `<p>On an “ooo”, slide slowly from your lowest note up to your highest and back down, like a siren. Go as high as you can, falsetto included. Do it twice in 8 seconds, somewhere quiet.</p>
      ${D.counting ? `<div class="big-timer">${D.left}</div><p style="text-align:center">Keep sliding…</p>` : `<button class="btn" data-go>${S.siren ? 'Measure again' : 'Start the siren'}</button>`}
      ${D.result ? res([[D.result.span + ' st', 'your full range'], [noteName(D.result.lo) + '–' + noteName(D.result.hi), 'lowest to highest']]) + '<p class="small">The Pitch range view now uses this as your outer lines.</p>' : ''}`;
  } else if (D.id === 'fastslow') {
    D.i = D.i ?? 0; const pr = PAIRS[D.i % PAIRS.length];
    body = `<p>Record each line separately. Race the first. Slow the second right down, as if every word costs money.</p>
      <div class="line"><b style="font-size:12px;color:#c63a17">FAST</b><br>${esc(pr[0])}</div>${recBtn('fast', 'Record the fast line')}
      <div class="line" style="margin-top:12px"><b style="font-size:12px;color:#0f6e6e">SLOW</b><br>${esc(pr[1])}</div>${recBtn('slow', 'Record the slow line')}
      ${D.fast && D.slow ? (() => { const a = D.fast.rate, b = D.slow.rate; if (!a || !b) return '<p>Couldn’t measure one of the lines. Try again a little louder.</p>'; const c = (a - b) / a; return res([[`${a.toFixed(1)} → ${b.toFixed(1)}`, 'syllables a second'], [Math.round(c * 100) + '%', c >= 0.35 ? 'slower: strong contrast' : c >= 0.15 ? 'slower: push it further' : 'barely different', c >= 0.35 ? '#0f6e6e' : '#c63a17']]); })() : ''}
      ${D.fast && D.slow ? '<button class="btn ghost" data-next>Next pair</button>' : ''}`;
  } else if (D.id === 'punch') {
    D.i = D.i ?? 0; const pl = PUNCH[D.i % PUNCH.length];
    body = `<p>Say the line and hit the highlighted word louder than the rest. Then finish the sentence at full volume.</p>
      <div class="line">${esc(pl[0])}<em>${esc(pl[1])}</em>${esc(pl[2])}</div>${recBtn('punch', 'Record')}
      ${D.r ? (() => { const p = D.r.punch; if (p == null) return '<p>Couldn’t hear enough. Try again a bit louder.</p>'; return res([[p.toFixed(1) + ' dB', p >= 6 ? 'punch: clear' : p >= 4 ? 'punch: getting there' : 'punch: too subtle', p >= 6 ? '#0f6e6e' : '#c63a17'], [D.r.fadeFrac == null ? '–' : D.r.fadeFrac > 0 ? 'Faded' : 'Strong', 'ending']]); })() + '<button class="btn ghost" data-next>Next line</button>' : ''}`;
  } else if (D.id === 'three') {
    D.line = D.line ?? 0; D.takes = D.takes || {};
    const L = LINES3[D.line % LINES3.length], ways = [['ex', 'Excited'], ['se', 'Serious'], ['cu', 'Curious']];
    body = `<p>Say the same line three ways. Tonality comes from the feeling behind it, so let your face show it too.</p><div class="line">“${esc(L)}”</div>
      ${ways.map(([k, n]) => `<div style="display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;align-items:center;margin:8px 0"><span><b>${n}</b> <span class="small" style="color:#4b5d5a">${D.takes[k] ? `${D.takes[k].sd.toFixed(1)} st variation · centre ${noteName(D.takes[k].med)}` : ''}</span></span><button class="btn small" data-${k}>${take && take.label === k ? 'Stop' : D.takes[k] ? 'Redo' : 'Record'}</button></div>`).join('')}
      ${Object.keys(D.takes).length === 3 ? (() => { const t = Object.values(D.takes), meds = t.map(x => x.med); const spread = Math.max(...meds) - Math.min(...meds); return res([[spread.toFixed(1) + ' st', 'apart (centres)', spread >= 3 ? '#0f6e6e' : '#c63a17'], [Math.max(...t.map(x => x.sd)).toFixed(1) + ' st', 'widest take']]) + `<p class="small">${spread >= 3 ? 'Real contrast between the three.' : 'They sound alike to a listener. Exaggerate each feeling more.'}</p><button class="btn ghost" data-next>Next line</button>`; })() : ''}`;
  } else if (D.id === 'pause') {
    body = `<p>Talk for 60 seconds about your day or your team. Six times, stop for a full second: before an important point, or after one, to let it land. Silence is the tool. Don’t fill it.</p>
      ${D.on ? `<div class="big-timer">${mmss(Math.max(0, 60 - (D.clock || 0)))}</div><p style="text-align:center;font-size:18px"><b>${D.count || 0}</b> of 6 deliberate pauses</p>` : ''}
      <button class="btn" data-go>${D.on ? 'Stop' : 'Start 60 seconds'}</button>
      ${D.done ? `<p style="margin-top:10px">${D.done}</p>` : ''}${S.bestPauses ? `<p class="small">Best: ${S.bestPauses} pauses in a minute</p>` : ''}`;
  } else if (D.id === 'q321') {
    D.q = D.q ?? Math.floor(Math.random() * QUESTIONS.length);
    body = `<p>Answer in 90 seconds using Vinh’s 3-2-1 structure: three steps, two types, or one key thing. Say the number first: “There are three things…”</p>
      <div class="line">${esc(QUESTIONS[D.q])}</div>
      ${D.on ? `<div class="big-timer">${mmss(D.left || 90)}</div>` : ''}
      ${recBtn('ans', 'Start answering')}<button class="btn ghost" data-newq style="margin-top:8px">Different question</button>
      ${D.r ? D.r : ''}`;
  } else if (D.id === 'ask') {
    body = `<p>Type your ask, then say it out loud once, at a slower pace, ending on a falling pitch.</p>
      <label class="f" style="margin-bottom:10px;color:var(--bg)">Your ask<input type="text" id="askDrill" value="${esc(S.ask)}" placeholder="You stay full-time at $70K a month by March" style="background:#fff;color:#141414;border-color:#c9d6d3"></label>
      ${recBtn('say', 'Say it')}${D.r ? D.r : ''}`;
  }
  P.innerHTML = back + `<div class="dpanel"><div class="k">${meta.tag}</div><h2>${meta.title}</h2>${body}<div class="derr"></div></div>`;
  P.querySelector('[data-back]').onclick = closeDrill;
  bindDrill(P);
}
function bindDrill(P) {
  const D = drillState, on = (sel, fn) => { const b = P.querySelector(sel); if (b) b.onclick = fn; };
  const toggle = (label, after) => async () => {
    if (take && take.label === label) { const st = endTake(); await after(st); drawDrill(); }
    else if (!take) { if (await beginTake(label)) drawDrill(); }
  };
  if (D.id === 'siren') on('[data-go]', async () => {
    if (!(await beginTake('siren'))) return;
    E.setMode('free');
    D.counting = true; D.left = 8; D.result = null; drawDrill();
    clearInterval(drillTimer);
    drillTimer = setInterval(() => {
      D.left--; if (D.left > 0) { drawDrill(); return; }
      clearInterval(drillTimer); const st = endTake(); D.counting = false; E.setMode('speech');
      if (st.voicedS < 1.5 || isNaN(st.lo1)) { toast('Couldn’t hear enough. Try again louder.'); drawDrill(); return; }
      const lo = Math.round(st.lo1), hi = Math.round(st.hi1);
      S.siren = { lo, hi, date: new Date().toISOString() }; saveS(); E.opts.ceiling = hi;
      D.result = { lo, hi, span: hi - lo }; drawDrill();
    }, 1000);
  });
  if (D.id === 'fastslow') {
    on('[data-fast]', toggle('fast', st => { D.fast = st; }));
    on('[data-slow]', toggle('slow', st => { D.slow = st; }));
    on('[data-next]', () => { D.i++; D.fast = D.slow = null; drawDrill(); });
  }
  if (D.id === 'punch') { on('[data-punch]', toggle('punch', st => { D.r = st; })); on('[data-next]', () => { D.i++; D.r = null; drawDrill(); }); }
  if (D.id === 'three') { ['ex', 'se', 'cu'].forEach(k => on(`[data-${k}]`, toggle(k, st => { if (st.voicedS >= 0.8) D.takes[k] = st; else toast('Couldn’t hear that one. Try again.'); }))); on('[data-next]', () => { D.line++; D.takes = {}; drawDrill(); }); }
  if (D.id === 'pause') on('[data-go]', async () => {
    const finish = () => {
      clearInterval(drillTimer); endTake(); D.on = false;
      if (D.count > (S.bestPauses || 0)) { S.bestPauses = D.count; saveS(); }
      D.done = D.count >= 6 ? `<b>${D.count} deliberate pauses.</b> That’s the habit: silence where most people say “um”.` : `${D.count} pauses of a second or more. Aim for 6. Stop completely before your key point.`;
      drawDrill();
    };
    if (D.on) { finish(); return; }
    if (!(await beginTake('pause'))) return;
    const start = E.time();
    D.on = true; D.done = null; D.count = 0; D.clock = 0;
    clearInterval(drillTimer);
    drillTimer = setInterval(() => {
      D.clock = E.time() - start;
      D.count = E.pauses.filter(p => p.t >= start && p.dur >= 1).length;
      if (D.clock >= 60) finish(); else drawDrill();
    }, 500);
  });
  if (D.id === 'q321') {
    on('[data-newq]', () => { D.q = (D.q + 1 + Math.floor(Math.random() * (QUESTIONS.length - 1))) % QUESTIONS.length; D.r = null; drawDrill(); });
    const finish = async st => {
      clearInterval(drillTimer); D.on = false; D.r = '<p>Checking your words…</p>'; drawDrill();
      await new Promise(r => setTimeout(r, 1800));
      const ws = wordsIn(st), c = { filler: 0, hedge: 0, takeback: 0, trail: 0, repeat: 0 }; let n = 0;
      ws.forEach(s => { n += s.words; s.hits.forEach(h => c[h.cat]++); });
      const fills = c.filler + c.repeat;
      const first = ws.length ? ws.map(s => s.text).join(' ') : '';
      const structured = /\b(three|two|one|3|2|1)\s+(things|steps|types|ways|reasons|key|big)/i.test(first.slice(0, 120));
      D.r = res([[fills, 'fillers', fills > 4 ? '#c63a17' : '#0f6e6e'], [c.hedge + c.takeback, 'hedges & take-backs'], [st.landed == null ? '–' : Math.round(st.landed * 100) + '%', 'statements landed'], [isNaN(st.sd) ? '–' : st.sd.toFixed(1) + ' st', 'melody']]) +
        `<p class="small">${ws.length ? (structured ? 'You opened with a structure. Good.' : 'Try opening with the number: “There are three things…”') : 'No transcript came through, so word habits weren’t checked.'}</p>`;
    };
    on('[data-ans]', async () => {
      if (take && take.label === 'ans') { await finish(endTake()); drawDrill(); return; }
      if (!(await beginTake('ans'))) return;
      D.on = true; D.left = 90; D.r = null; drawDrill();
      clearInterval(drillTimer);
      drillTimer = setInterval(async () => { D.left--; if (D.left <= 0) { await finish(endTake()); } drawDrill(); }, 1000);
    });
  }
  if (D.id === 'ask') {
    const inp = P.querySelector('#askDrill'); if (inp) inp.onchange = () => { S.ask = inp.value.trim(); saveS(); };
    on('[data-say]', async () => {
      if (take && take.label === 'say') {
        const st = endTake(); D.r = '<p>Checking…</p>'; drawDrill();
        await new Promise(r => setTimeout(r, 1800));
        const ws = wordsIn(st), text = ws.map(s => s.text).join(' '), soft = [];
        ws.forEach(s => s.hits.forEach(h => soft.push(h.term)));
        const hasNum = /\d|\b(one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|percent|k)\b/i.test(text);
        const hasDate = /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december|today|tomorrow|tonight|week|month|quarter|end of|by the)\b/i.test(text);
        const tick = (ok, label) => `<div style="display:flex;gap:8px;align-items:baseline;margin:4px 0"><b style="color:${ok ? '#0f6e6e' : '#c63a17'}">${ok ? '✓' : '✗'}</b><span>${label}</span></div>`;
        D.r = (ws.length ? `<div class="line" style="font-size:15px;font-weight:400">${ws.map(s => highlight(s.text, s.hits, esc)).join(' ')}</div>` : '') +
          tick(ws.length && !soft.length, soft.length ? `Softeners: ${[...new Set(soft)].map(esc).join(', ')}` : ws.length ? 'No hedges or fillers' : 'No transcript came through') +
          (ws.length ? tick(hasNum, hasNum ? 'Includes a number' : 'Add a number') + tick(hasDate, hasDate ? 'Includes a deadline' : 'Add a date or deadline') : '') +
          tick(st.landed != null && st.landed >= 0.5, st.landed == null ? 'Ending not measured: say it as one full sentence' : st.landed >= 0.5 ? 'Landed: your pitch fell at the end' : 'Ended rising, like a question') +
          (ws.length ? '' : tick(st.ums === 0, st.ums ? 'A long held “ummm” sound' : 'No long “ummm” sounds'));
        drawDrill(); return;
      }
      if (await beginTake('say')) { D.r = null; drawDrill(); }
    });
  }
}

// ---------- navigation & settings ----------
function show(v) {
  document.querySelectorAll('.view').forEach(s => s.classList.toggle('on', s.id === 'v-' + v));
  document.querySelectorAll('.tabs button').forEach(b => b.setAttribute('aria-selected', b.dataset.v === v));
  if (v === 'drills' && $('d-panel').hidden) renderDrillList();
  if (v === 'settings') fillSettings();
}
document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => {
  const v = b.dataset.v;
  if (E.running && mode && mode !== 'drill' && v !== mode && !(v === 'sessions')) { toast(`Stop ${mode} mode first`); return; }
  if (mode === 'drill' && v !== 'drills') closeDrill();
  show(v);
}));
$('gear').onclick = () => { if (E.running && mode !== 'drill') { toast('Stop the session first'); return; } show('settings'); };
$('startP').onclick = () => startSession('practice');
$('startM').onclick = () => startSession('meeting');
$('stopP').onclick = endSession;
$('stopM').onclick = endSession;
$('segF').onclick = () => { $('segF').setAttribute('aria-pressed', 'true'); $('segR').setAttribute('aria-pressed', 'false'); $('found').hidden = false; $('rangeView').hidden = true; };
$('segR').onclick = () => { $('segR').setAttribute('aria-pressed', 'true'); $('segF').setAttribute('aria-pressed', 'false'); $('found').hidden = true; $('rangeView').hidden = false; drawRange(); };
$('feltBtn').onclick = feltCheck;
$('pasteBtn').onclick = analyzePasted;
$('recBtn').onclick = analyzeRecording;
$('askIn').value = S.ask;
function fillSettings() {
  $('customIn').value = S.custom.join(', '); $('sensIn').value = S.sens; $('trIn').checked = S.transcript; $('ignIn').checked = S.ignore;
  $('sirenInfo').innerHTML = S.siren ? `Your measured range: <b>${noteName(S.siren.lo)}–${noteName(S.siren.hi)}</b> (${S.siren.hi - S.siren.lo} semitones). Redo it any time in Drills → Siren.` : 'No range measured yet. Do Drills → Siren once so the Pitch range view knows your full range.';
}
$('customIn').onchange = () => { S.custom = $('customIn').value.split(',').map(s => s.trim().toLowerCase()).filter(Boolean); saveS(); };
$('sensIn').oninput = () => { S.sens = +$('sensIn').value; saveS(); };
$('trIn').onchange = () => { S.transcript = $('trIn').checked; saveS(); };
$('ignIn').onchange = () => { S.ignore = $('ignIn').checked; saveS(); };
$('clearHist').onclick = () => { if ($('clearHist').dataset.sure) { history = []; save('vc-history', history); lastReport = null; $('reportBox').innerHTML = ''; renderHistory(); $('clearHist').textContent = 'Delete all saved sessions'; delete $('clearHist').dataset.sure; toast('Deleted'); } else { $('clearHist').dataset.sure = '1'; $('clearHist').textContent = 'Tap again to delete everything'; } };
$('closeSet').onclick = () => show('practice');
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && E.running) lockScreen(); });
renderHistory();
renderDrillList();
window.__vc = { E, segs: () => segs, buildReport };
