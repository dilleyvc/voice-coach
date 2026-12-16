// Word-level habits: fillers, hedges, take-backs, trail-offs, repeated words.
export const LISTS = {
  filler: ['um', 'uh', 'er', 'erm', 'ah', 'hmm', 'yeah', 'you know', 'like', 'so', 'well', 'okay so', 'basically', 'actually', 'literally'],
  hedge: ['i think', 'i guess', 'i feel like', 'maybe', 'kind of', 'kinda', 'sort of', 'a little bit', 'just', 'probably', "i don't know", 'hopefully', 'i suppose', 'possibly'],
  takeback: ['i mean', 'but i guess', 'not perfect', 'better than i would', 'i could be wrong', "don't quote me", "i'm no expert", 'not an expert'],
  trail: ['so yeah', 'but yeah', 'and yeah', 'it is what it is', 'or something', 'and stuff', 'and things', 'or whatever', 'anyway']
};
export const CAT_LABEL = { filler: 'Filler', hedge: 'Hedge', takeback: 'Take-back', trail: 'Trail-off', repeat: 'Repeat' };

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function buildPatterns(custom) {
  const pats = [];
  const add = (cat, term) => {
    const t = term.trim().toLowerCase(); if (!t) return;
    let src = '\\b' + esc(t).replace(/\s+/g, '\\s+').replace(/'/g, "['’]") + '\\b';
    if (t === 'like') src = "(?<!\\b(?:would|i'?d|you'?d|we'?d|they'?d|i|you|we|they|feel|feels|felt|look|looks|looked|sound|sounds|seem|seems|something|anything|nothing|things|stuff)\\s)\\blike\\b(?!\\s+(?:to|it|that|this|them|him|her|me|you)\\b)";
    if (t === 'so' || t === 'well' || t === 'okay so') src = '(?:^|(?<=[.?!,]\\s*)|(?<=\\band\\s))' + src;
    pats.push({ cat, term: t, re: new RegExp(src, 'gi'), len: t.length });
  };
  for (const [cat, list] of Object.entries(LISTS)) list.forEach(t => add(cat, t));
  (custom || []).forEach(t => add('filler', t));
  pats.sort((a, b) => b.len - a.len);
  return pats;
}

let cache = { key: null, pats: null };

export function analyze(text, custom = []) {
  const key = custom.join('|');
  if (cache.key !== key) cache = { key, pats: buildPatterns(custom) };
  const used = new Uint8Array(text.length);
  const hits = [];
  for (const p of cache.pats) {
    p.re.lastIndex = 0;
    let m;
    while ((m = p.re.exec(text))) {
      const i = m.index, j = i + m[0].length;
      if (j === i) { p.re.lastIndex++; continue; }
      let free = true;
      for (let k = i; k < j; k++) if (used[k]) { free = false; break; }
      if (!free) continue;
      for (let k = i; k < j; k++) used[k] = 1;
      hits.push({ i, j, cat: p.cat, term: p.term });
    }
  }
  const rep = /\b([a-z']+)(?:,?\s+)\1\b/gi;
  let m;
  while ((m = rep.exec(text))) {
    const w = m[1].toLowerCase();
    if (['that', 'had', 'very', 'no', 'bye', 'yes', 'ha', 'so', 'okay', 'really', 'do', 'bye'].includes(w)) continue;
    const i = m.index, j = i + m[0].length;
    let free = true;
    for (let k = i; k < j; k++) if (used[k]) { free = false; break; }
    if (!free) continue;
    for (let k = i; k < j; k++) used[k] = 1;
    hits.push({ i, j, cat: 'repeat', term: `${w} ${w}` });
  }
  hits.sort((a, b) => a.i - b.i);
  const words = (text.match(/[a-z0-9']+/gi) || []).length;
  return { hits, words };
}

export function highlight(text, hits, escFn) {
  let out = '', p = 0;
  for (const h of hits) {
    out += escFn(text.slice(p, h.i));
    out += `<mark class="${h.cat}" title="${CAT_LABEL[h.cat]}">${escFn(text.slice(h.i, h.j))}</mark>`;
    p = h.j;
  }
  return out + escFn(text.slice(p));
}

export class Transcriber {
  constructor(onFinal, onInterim, onState) {
    this.onFinal = onFinal; this.onInterim = onInterim; this.onState = onState || (() => {});
    this.on = false; this.err = null;
  }
  get supported() { return !!(window.SpeechRecognition || window.webkitSpeechRecognition); }
  start() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { this.err = 'unsupported'; this.onState('unsupported'); return false; }
    this.on = true; this.err = null;
    const r = new SR();
    r.continuous = true; r.interimResults = true; r.lang = 'en-US';
    r.onresult = e => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        if (res.isFinal) { const t = res[0].transcript.trim(); if (t) this.onFinal(t); }
        else interim += res[0].transcript;
      }
      this.onInterim(interim.trim());
    };
    r.onerror = e => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { this.on = false; this.err = e.error; this.onState('blocked'); }
    };
    r.onend = () => {
      if (this.on) setTimeout(() => { if (this.on) { try { r.start(); } catch (err) { /* already started */ } } }, 250);
    };
    try { r.start(); this.onState('on'); } catch (err) { this.onState('error'); }
    this.r = r;
    return true;
  }
  stop() { this.on = false; try { this.r && this.r.stop(); } catch (e) { /* ignore */ } this.onInterim(''); }
}
