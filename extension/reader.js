import { Epub } from './epub.js';
import { findBooks, findAudio, fit, readFile, fileUrl, cleanFolders } from './library.js';
import { writeRecap, writeCast, showText, SERVICES, serviceOf } from './recap.js';

const $ = id => document.getElementById(id);
const rt = globalThis.chrome?.runtime;
const GAP = 60;

// ---------- saved settings ----------
const opts = Object.assign({ size: 21, warmth: 45, two: false, dark: false, rate: 1, volume: 1, offset: 0, source: 'audible' },
  JSON.parse(localStorage.getItem('opts') || '{}'));
const saveOpts = () => {
  localStorage.setItem('opts', JSON.stringify(opts));
  if (book) localStorage.setItem('offset:' + book.key, opts.offset);
};

const db = new Promise((ok, no) => {
  const r = indexedDB.open('readalong', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('kv');
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
});
const idb = async (mode, fn) => {
  const store = (await db).transaction('kv', mode).objectStore('kv');
  return new Promise((ok, no) => {
    const r = fn(store);
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
};

// ---------- state ----------
let book = null, timings = null, sents = [], synced = []; // synced: books that have timings
let doc = -1, page = 0, pages = 1, perView = 1, step = 0, renderId = 0, busy = false;
let daysAway = 0, busyWith = new Set();
let urls = [], following = true, current = -1, liningUp = false;
let pos = { time: 0, duration: 0, playing: false, rate: 1, at: 0 }; // Audible's own clock
let guard = null; // after a seek, ignores late messages from the old place

const host = $('book').attachShadow({ mode: 'open' });
const baseCss = new CSSStyleSheet(), bookCss = new CSSStyleSheet();
host.adoptedStyleSheets = [bookCss, baseCss];
baseCss.replaceSync(`
  #c { column-fill: auto; font-family: Bookerly, Literata, Georgia, "Palatino Linotype", serif; line-height: 1.55;
       text-align: justify; hyphens: auto; orphans: 2; widows: 2; overflow-wrap: break-word; }
  p { margin-top: 0; margin-bottom: 0; }
  p + p { text-indent: 1.4em; }
  h1, h2, h3, h4 { font-weight: 400; line-height: 1.25; text-align: center; break-after: avoid; hyphens: none; }
  img { display: block; max-width: 100%; max-height: var(--h); margin: 0 auto; object-fit: contain; break-inside: avoid; }
  pre { white-space: pre-wrap; }
  table { max-width: 100%; }
  #c, #c * { color: inherit !important; }
  [data-s] { cursor: pointer; }
  [data-s].on { background: var(--mark); padding-block: 2px; }
`);
const content = document.createElement('div');
content.id = 'c';
host.append(content);

function notice(text) {
  $('notice').textContent = text || '';
  $('notice').hidden = !text;
}

// ---------- timings ----------
function search(arr, key, v) { // last item whose key <= v, or -1
  let lo = 0, hi = arr.length - 1, r = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (arr[m][key] <= v) { r = m; lo = m + 1; } else hi = m - 1;
  }
  return r;
}
function sentenceOf(w) {
  const i = search(sents, 'w0', w);
  return i >= 0 && w < sents[i].w1 ? i : -1;
}
async function getJson(p) {
  try {
    const r = await fetch(rt?.getURL ? rt.getURL(p) : p, { cache: 'no-store' });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

// ---------- opening a book ----------
async function openBook(file, remember, path = '') {
  notice('');
  $('status').textContent = 'Opening…';
  try {
    const b = await Epub.open(file);
    b.key = b.wordCount + ' ' + b.title;
    b.path = path || (remember ? '' : await idb('readonly', s => s.get('path')).catch(() => '') || '');
    timings = await getJson(`timings/${b.wordCount}.json`);
    book = b;
    opts.offset = +localStorage.getItem('offset:' + b.key) || 0;
    $('offset').value = opts.offset;
    if (remember) {
      await idb('readwrite', s => s.put(file, 'epub'));
      await idb('readwrite', s => s.put(path, 'path'));
    }
  } catch (e) {
    $('status').textContent = '';
    notice(e.message || 'This ebook could not be opened.');
    return;
  }
  document.body.classList.remove('empty');
  $('library').hidden = true;
  $('status').textContent = '';
  $('title').textContent = document.title = book.title;
  content.lang = book.lang;
  sents = [];
  if (timings) sents = timings.sentences;
  if (!loadingThis() && (!timings || timings.partial)) {
    notice(timings ? 'Only the first part of this book was loaded, so it follows the audio up to there.'
      : 'You can read this book, but it does not follow the audio yet: its timings have not been made.');
    const go = document.createElement('button');
    go.id = 'noticeSync';
    go.textContent = timings ? 'Load the rest' : 'Make it follow the audio';
    go.onclick = openSync;
    $('notice').append(go);
  }
  current = -1;
  $('mark').style.display = 'none';
  $('recap').hidden = $('sync').hidden = true;
  closeWho();
  const readAt = +localStorage.getItem('read:' + book.key) || 0;
  daysAway = readAt ? (Date.now() - readAt) / 864e5 : 0;
  setFollowing(true);
  audio.pause();
  audio.removeAttribute('src');
  autoAudio();
  doc = -1;
  const place = JSON.parse(localStorage.getItem('place:' + book.key) || 'null');
  await show(place && place.doc < book.docs.length ? place.doc : 0, n => Math.floor((place?.frac || 0) * n + 0.001));
  tick();
  $('away').hidden = !(daysAway >= 7 && readUpTo() > 1500);
  $('awayText').textContent = `It has been ${Math.floor(daysAway)} days. Want a recap?`;
}

// ---------- pages ----------
function layout() {
  const stage = $('stage');
  const H = Math.floor(stage.clientHeight * 0.88);
  const ideal = Math.round(opts.size * 31); // about 65 characters
  const pad = Math.min(64, Math.round(stage.clientWidth * 0.05));
  perView = opts.two && stage.clientWidth >= 2 * opts.size * 24 + GAP + 2 * pad ? 2 : 1;
  const W = Math.floor(Math.min(ideal, (stage.clientWidth - 2 * pad - 24 - (perView - 1) * GAP) / perView));
  const total = W * perView + GAP * (perView - 1);
  step = total + GAP;
  $('page').style.padding = `0 ${pad}px`;
  $('view').style.width = total + 'px';
  $('view').style.height = H + 'px';
  Object.assign(content.style, { width: total + 'px', height: H + 'px', columnWidth: W + 'px', columnGap: GAP + 'px', fontSize: opts.size + 'px' });
  content.style.setProperty('--h', H + 'px');
  pages = Math.max(1, Math.ceil((content.scrollWidth + GAP - 2) / step));
}

function setPage(p) {
  page = Math.max(0, Math.min(pages - 1, p));
  content.style.transform = `translateX(${-page * step}px)`;
  if (!book) return;
  const d = book.docs[doc];
  const f = (d.w0 + (d.w1 - d.w0) * (page / pages)) / (book.wordCount || 1);
  $('fill').style.width = f * 100 + '%';
  $('where').textContent = `${Math.round(f * 100)}%  ·  page ${page + 1} of ${pages}`;
  localStorage.setItem('place:' + book.key, JSON.stringify({ doc, frac: page / pages }));
  localStorage.setItem('read:' + book.key, Date.now());
}

// Renders one spine document. pick(pageCount) chooses the page.
async function show(i, pick) {
  const id = ++renderId;
  busy = true;
  try {
    if (i !== doc) {
      const r = await book.render(i, sentenceOf);
      if (id !== renderId) { r.urls.forEach(u => URL.revokeObjectURL(u)); return; }
      urls.forEach(u => URL.revokeObjectURL(u));
      urls = r.urls;
      bookCss.replaceSync(r.css);
      content.replaceChildren(r.root);
      doc = i;
      paint();
      const imgs = [...content.querySelectorAll('img')];
      await Promise.race([Promise.all(imgs.map(m => m.decode().catch(() => {}))), new Promise(k => setTimeout(k, 1500))]);
      if (id !== renderId) return;
    }
    layout();
    setPage(pick(pages));
  } catch (e) {
    console.error(e);
    notice('This chapter could not be shown.');
  } finally {
    if (id === renderId) busy = false;
  }
}

const spans = s => content.querySelectorAll(`[data-s="${s}"]`);
function paint() {
  content.querySelectorAll('.on').forEach(e => e.classList.remove('on'));
  if (current >= 0) spans(current).forEach(e => e.classList.add('on'));
}

// Page holding the spoken part of a sentence; frac is how far through it the voice is.
function pageOf(s, frac) {
  const left = content.getBoundingClientRect().left;
  const rects = [...spans(s)].flatMap(e => [...e.getClientRects()]);
  if (!rects.length) return -1;
  let goal = rects.reduce((a, r) => a + r.width, 0) * frac;
  for (const r of rects) {
    goal -= r.width;
    if (goal < 0) return Math.floor((r.left - left + 1) / step);
  }
  return Math.floor((rects.at(-1).left - left + 1) / step);
}

function setFollowing(on) {
  following = on;
  $('back').hidden = on || current < 0;
}
async function turn(dir) {
  closeWho();
  if (!book || busy) return;
  setFollowing(false);
  const p = page + dir;
  if (p >= 0 && p < pages) setPage(p);
  else if (dir > 0 && doc < book.docs.length - 1) await show(doc + 1, () => 0);
  else if (dir < 0 && doc > 0) await show(doc - 1, n => n - 1);
}

// ---------- audio ----------
const audio = $('audio');
const local = () => opts.source === 'local';
const live = () => pos.at > 0 && Date.now() - pos.at < 15000;
function audibleTime() {
  if (!pos.at) return null;
  const run = pos.playing ? Math.min(15, Math.max(0, (Date.now() - pos.at) / 1000)) * (pos.rate || 1) : 0;
  return pos.time + run;
}
function bookTime() {
  if (local()) return audio.src ? audio.currentTime : null;
  const t = audibleTime();
  return t === null ? null : t + opts.offset;
}
const playing = () => local() ? !audio.paused : pos.playing && live();

function send(m) {
  try {
    Promise.resolve(rt?.sendMessage(m)).then(r => {
      if (r && r.ok === false) { guard = null; notice(r.message); }
    }).catch(() => {});
  } catch { /* no listener */ }
}
const SPEEDS = [0.75, 0.9, 1, 1.1, 1.2, 1.25, 1.3, 1.4, 1.5, 1.6, 1.75, 2, 2.25, 2.5, 3];
let rateAsked = 0;
function showSpeed() { // follows the real speed, also when it is changed in Audible
  const el = $('speed');
  if (document.activeElement === el || Date.now() - rateAsked < 1500) return;
  const r = Math.round((local() ? opts.rate : pos.rate || 1) * 100) / 100;
  if (+el.value === r) return;
  el.replaceChildren(...[...new Set([...SPEEDS, r])].sort((a, b) => a - b).map(v => new Option(v + 'x', v, false, v === r)));
}
function setSpeed(rate) {
  rateAsked = Date.now();
  if (local()) { opts.rate = rate; audio.defaultPlaybackRate = audio.playbackRate = rate; saveOpts(); }
  else send({ type: 'cmd', action: 'rate', rate });
}
let volumeAsked = 0, volumeTimer = 0;
function showVolume() { // follows the real volume, also when it is changed in Audible
  const v = local() ? opts.volume : pos.volume;
  if (!Number.isFinite(v) || Date.now() - volumeAsked < 1200) return;
  const n = Math.round(v * 100);
  if (+$('volume').value !== n) $('volume').value = n;
}
function setVolume(v) {
  volumeAsked = Date.now();
  if (local()) { opts.volume = audio.volume = v; saveOpts(); return; }
  clearTimeout(volumeTimer); // one order after a drag, not one for every step
  volumeTimer = setTimeout(() => send({ type: 'cmd', action: 'volume', volume: v }), 60);
}
function toggle() {
  if (!local()) { send({ type: 'cmd', action: 'toggle' }); return; }
  if (!audio.src) $('audioFile').click();
  else if (audio.paused) audio.play().catch(() => {}); else audio.pause();
}
function seekTo(t) {
  if (local()) { if (audio.src) audio.currentTime = t; return; }
  const time = Math.max(0, t - opts.offset);
  if (pos.at) pos = { ...pos, time, at: Date.now() };
  guard = { time, until: Date.now() + 2500 };
  send({ type: 'cmd', action: 'seek', time });
}
// Audible may only know its place inside a chapter: find that chapter by its length, then by its name.
let unplaced = 0;
const chapterKey = s => {
  const n = /(\d+)\D*$/.exec(s || '');
  if (n) return n[1];
  const w = /opening|end credits|epilogue|prologue/i.exec(s || '');
  return w ? w[0].toLowerCase() : null;
};
function fromChapter(m) {
  const all = timings?.chapters || [];
  const key = chapterKey(m.chapterTitle);
  const named = key ? all.filter(c => chapterKey(c.title) === key) : [];
  const fits = m.chapterDuration ? all.filter(c => Math.abs(c.t1 - c.t0 - m.chapterDuration) < 1.5) : [];
  const both = fits.filter(c => named.includes(c));
  const c = both.length === 1 ? both[0] : fits.length === 1 ? fits[0] : !m.chapterDuration && named.length === 1 ? named[0] : null;
  return c && m.chapterTime <= c.t1 - c.t0 + 2 ? c.t0 + m.chapterTime : null;
}
rt?.onMessage?.addListener(m => {
  if (m?.type !== 'pos' || m.source !== 'audible') return;
  if (!Number.isFinite(m.time) && Number.isFinite(m.chapterTime)) {
    const time = fromChapter(m);
    if (time === null) { unplaced = Date.now(); return; }
    m = { ...m, time };
  }
  if (!Number.isFinite(m.time)) return;
  unplaced = 0;
  if (guard) {
    if (Date.now() < guard.until && Math.abs(m.time - guard.time) > 4) return;
    guard = null;
  }
  pos = { time: m.time, duration: m.duration, playing: !!m.playing, rate: m.rate || 1, volume: m.volume, at: m.at || Date.now() };
  tick();
});

// Plays the matching audiobook from disk without asking for it.
function autoAudio() {
  const a = book && synced.find(s => s.wordCount === book.wordCount)?.audio;
  if (local() && a && !audio.src) startAudio(a.split('/').pop(), fileUrl(a));
}
function openAudio(file) {
  const type = /\.m4[ab]$/i.test(file.name) ? 'audio/mp4' : file.type;
  startAudio(file.name, URL.createObjectURL(new Blob([file], { type })));
}
function startAudio(name, src) {
  if (audio.src) URL.revokeObjectURL(audio.src);
  audio.dataset.name = name;
  audio.src = src;
  audio.defaultPlaybackRate = audio.playbackRate = opts.rate;
  audio.volume = opts.volume;
  audio.addEventListener('loadedmetadata', () => {
    audio.currentTime = +localStorage.getItem('at:' + name) || 0;
    if (timings && Math.abs(audio.duration - timings.duration) > 5) {
      notice('This audio file has a different length from the one used for the timings, so the text may drift.');
    }
  }, { once: true });
}
audio.addEventListener('error', () => { if (audio.src) notice('Brave could not play this audio file.'); });
const saveAt = () => { if (audio.currentTime > 0) localStorage.setItem('at:' + audio.dataset.name, audio.currentTime); };
let lastSave = 0;
audio.addEventListener('timeupdate', () => {
  if (Date.now() - lastSave > 2000) { lastSave = Date.now(); saveAt(); }
});
audio.addEventListener('pause', saveAt);
audio.addEventListener('seeked', saveAt);

// ---------- following ----------
async function tick() {
  $('play').textContent = playing() ? 'Pause' : 'Play';
  showSpeed();
  showVolume();
  if (book) {
    $('status').textContent = local() ? (audio.src ? '' : 'Choose the audio file to start')
      : Date.now() - unplaced < 5000 ? 'Audible is not showing which chapter this is' : !pos.at ? 'Waiting for Audible' : pos.playing && !live() ? 'Lost contact with Audible' : '';
  }
  const t = bookTime();
  if (!sents.length || t === null) return;
  if (timings?.partial && t > timings.heardTo) { // the voice is past the part that is loaded
    $('status').textContent = loadingThis() ? 'Still loading this part' : 'This part is not loaded';
    if (current >= 0) { current = -1; paint(); $('mark').style.display = 'none'; }
    return;
  }
  const s = search(sents, 't0', t);
  if (s !== current) {
    current = s;
    paint();
    setFollowing(following);
    $('mark').style.display = s < 0 ? 'none' : 'block';
    if (s >= 0) $('mark').style.left = sents[s].w0 / book.wordCount * 100 + '%';
  }
  if (!following || busy || s < 0) return;
  const { w0, t0, t1 } = sents[s];
  const frac = Math.max(0, Math.min(0.999, (t - t0) / Math.max(0.1, t1 - t0)));
  const d = book.docOfWord(w0);
  if (d !== doc) await show(d, () => Math.max(0, pageOf(s, frac)));
  else {
    const p = pageOf(s, frac);
    if (p >= 0 && p !== page) setPage(p);
  }
}
setInterval(tick, 150);

// ---------- controls ----------
content.addEventListener('click', e => {
  const el = e.target.closest?.('[data-s]');
  if (!el || String(getSelection())) return;
  const s = +el.dataset.s;
  if (liningUp) {
    liningUp = false;
    notice('');
    const t = audibleTime();
    if (t !== null) {
      opts.offset = Math.round((sents[s].t0 - t) * 10) / 10;
      $('offset').value = opts.offset;
      saveOpts();
    }
  } else seekTo(sents[s].t0 + 0.01);
  setFollowing(true);
  tick();
});
$('stage').addEventListener('click', e => {
  if (e.target.closest('#view')) return;
  turn(e.clientX < innerWidth / 2 ? -1 : 1);
});
// Mouse wheel or touchpad: one page per notch or swipe.
let wheelSum = 0, wheelAt = 0, turnedAt = 0;
addEventListener('wheel', e => {
  if (e.ctrlKey || !book || !$('library').hidden || !$('recap').hidden || !$('sync').hidden || e.target.closest?.('#settings, select')) return;
  e.preventDefault();
  const now = Date.now(), d = (Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX) * (e.deltaMode ? 40 : 1);
  if (now - wheelAt > 250 || d * wheelSum < 0) wheelSum = 0;
  wheelAt = now;
  if (now - turnedAt < 220) return;
  wheelSum += d;
  if (Math.abs(wheelSum) < 50) return;
  turn(wheelSum > 0 ? 1 : -1);
  wheelSum = 0;
  turnedAt = now;
}, { passive: false });
$('back').onclick = () => { setFollowing(true); tick(); };
$('play').onclick = toggle;
$('volume').oninput = () => setVolume(+$('volume').value / 100);
$('volume').onchange = () => $('volume').blur(); // so the arrow keys turn pages again
$('volumeBox').addEventListener('wheel', e => {
  e.preventDefault();
  e.stopPropagation();
  $('volume').value = +$('volume').value + (e.deltaY < 0 ? 5 : -5);
  setVolume(+$('volume').value / 100);
}, { passive: false });
$('speed').onchange = () => { setSpeed(+$('speed').value); $('speed').blur(); };
$('notice').onclick = () => notice('');
$('track').onclick = e => {
  if (!book || busy) return;
  const r = $('track').getBoundingClientRect();
  const w = Math.min(book.wordCount - 1, Math.max(0, Math.floor((e.clientX - r.left) / r.width * book.wordCount)));
  const i = book.docOfWord(w), d = book.docs[i];
  setFollowing(false);
  show(i, n => Math.floor((w - d.w0) / Math.max(1, d.w1 - d.w0) * n));
};
addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('who').hidden) { closeWho(); return; }
  if (!$('sync').hidden) { if (e.key === 'Escape') $('sync').hidden = true; return; }
  if (!$('recap').hidden) { if (e.key === 'Escape') $('recap').hidden = true; return; }
  if (!$('library').hidden) { if (e.key === 'Escape' && book) $('library').hidden = true; return; }
  if (e.key === 'Escape') { $('settings').hidden = true; if (liningUp) { liningUp = false; notice(''); } return; }
  if (e.target.closest?.('input, select, textarea') || e.ctrlKey || e.altKey || e.metaKey) return;
  if (['ArrowRight', 'PageDown'].includes(e.key)) turn(1);
  else if (['ArrowLeft', 'PageUp'].includes(e.key)) turn(-1);
  else if (e.key.toLowerCase() === 'd') $('dark').click();
  else if (e.key === ' ' && !e.target.closest?.('button')) toggle();
  else return;
  e.preventDefault();
});

function relayout() {
  if (!book || doc < 0) return;
  const f = page / pages;
  show(doc, n => Math.round(f * n)).then(tick);
}
let rs;
addEventListener('resize', () => { clearTimeout(rs); rs = setTimeout(relayout, 120); });

function applyOpts() {
  document.documentElement.style.setProperty('--warm', opts.warmth + '%');
  document.documentElement.classList.toggle('dark', opts.dark);
  $('dark').textContent = opts.dark ? 'Light' : 'Dark';
  $('dark').setAttribute('aria-pressed', opts.dark);
  $('pickAudio').hidden = !local();
}
for (const k of ['size', 'warmth', 'offset']) {
  $(k).value = opts[k];
  $(k).oninput = () => {
    opts[k] = +$(k).value || 0;
    saveOpts();
    applyOpts();
    if (k === 'size') relayout();
  };
}
$('dark').onclick = () => { opts.dark = !opts.dark; saveOpts(); applyOpts(); };
$('two').checked = opts.two;
$('two').onchange = () => { opts.two = $('two').checked; saveOpts(); relayout(); };
$('source').value = opts.source;
$('source').onchange = () => {
  opts.source = $('source').value;
  if (!local()) audio.pause();
  autoAudio();
  saveOpts();
  applyOpts();
  setFollowing(true);
  tick();
};
$('openSettings').onclick = () => {
  $('settings').hidden = !$('settings').hidden;
  $('openSettings').setAttribute('aria-expanded', !$('settings').hidden);
};
$('lineUp').onclick = () => {
  $('settings').hidden = true;
  if (local() || !pos.at || !sents.length) { notice('Start the book on Audible first, then line it up.'); return; }
  liningUp = true;
  notice('Click the line you are hearing right now.');
};
$('pickBook').onclick = $('changeBook').onclick = () => $('bookFile').click();
$('pickAudio').onclick = () => $('audioFile').click();
$('bookFile').onchange = e => { const f = e.target.files[0]; if (f) openBook(f, true); $('settings').hidden = true; };
$('audioFile').onchange = e => { const f = e.target.files[0]; if (f) openAudio(f); };
addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('drop'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('drop'); });
addEventListener('drop', e => {
  e.preventDefault();
  document.body.classList.remove('drop');
  const f = e.dataTransfer.files[0];
  if (!f) return;
  if (/\.epub$/i.test(f.name)) openBook(f, true);
  else if (/\.(m4b|m4a|mp3)$/i.test(f.name)) {
    opts.source = $('source').value = 'local';
    saveOpts();
    applyOpts();
    openAudio(f);
  } else notice('Drop an .epub file.');
});
let idle;
function awake() {
  document.body.classList.remove('idle');
  clearTimeout(idle);
  idle = setTimeout(() => { if (book && $('settings').hidden) document.body.classList.add('idle'); }, 3500);
}
addEventListener('mousemove', awake);
addEventListener('keydown', awake);
awake();

// ---------- recap and characters ----------
let panel = 'recap';
// Where the reader is: the spoken sentence while following, otherwise the start of the page on screen.
function readUpTo() {
  if (following && current >= 0) return sents[current].w1;
  const d = book.docs[doc];
  return Math.floor(d.w0 + (d.w1 - d.w0) * (page / pages));
}
const percentOf = w => Math.max(1, Math.round(w / book.wordCount * 100));
// One key per company, so switching back and forth does not lose them.
let badKey = false;
const aiName = () => SERVICES[localStorage.getItem('aiService')] ? localStorage.getItem('aiService') : 'claude';
const aiKey = () => localStorage.getItem('aiKey:' + aiName()) || '';
function setAI(name, key) {
  localStorage.setItem('aiService', name);
  if (key !== undefined) localStorage.setItem('aiKey:' + name, key);
  badKey = false;
  drawAI();
}
function drawAI() {
  const s = SERVICES[aiName()];
  $('aiPick1').value = $('aiPick2').value = aiName();
  $('aiKey1').value = aiKey();
  $('aiGet').href = s.keys;
  $('aiGet').textContent = `Get a ${s.name} key`;
  $('aiAbout').textContent = `When you ask for one, the title and text of this book up to your place are sent to ${s.maker}. ` + (aiName() === 'gemini'
    ? 'Gemini has free keys. With a free key, Google may use what you send to improve its products.'
    : `A ${s.name} subscription does not include an API key: you add a little credit on their site, and each recap uses some of it.`);
}
const store = (kind, b = book) => JSON.parse(localStorage.getItem(kind + ':' + b.key) || '[]');
// The newest one that does not go past the reader's place: a later one would spoil the story.
function saved(kind) {
  const w = readUpTo() + 50;
  return [].concat(store(kind)).filter(r => r.w <= w).sort((a, b) => b.w - a.w)[0] || null;
}
function keep(kind, b, item) {
  const all = [].concat(store(kind, b)).filter(r => Math.abs(r.w - item.w) >= 200);
  localStorage.setItem(kind + ':' + b.key, JSON.stringify([...all, item].sort((x, y) => x.w - y.w).slice(-6)));
}

function personCard(p) {
  const el = document.createElement('div');
  el.className = 'person';
  const add = (tag, cls, text) => { const n = document.createElement(tag); n.className = cls; n.textContent = text; el.append(n); };
  add('h3', '', p.name);
  if (p.role) add('div', 'role', p.role);
  if (p.about) add('p', '', p.about);
  if (p.aliases.length) add('div', 'aka', 'Also called ' + p.aliases.join(', '));
  return el;
}
function drawCast(people) {
  const q = $('castFind').value.trim().toLowerCase();
  const hits = people.filter(p => [p.name, p.role, ...p.aliases].join(' ').toLowerCase().includes(q));
  $('recapText').replaceChildren(...hits.map(personCard));
  if (!hits.length) $('recapText').textContent = 'Nobody by that name so far.';
}
function drawPanel(note) {
  const old = saved(panel), w = readUpTo(), busyNow = busyWith.has(panel + book.key), cast = panel === 'cast';
  $('recapTitle').textContent = cast ? 'Characters' : 'Previously on';
  $('recapKey').hidden = !!aiKey() && !badKey;
  $('recapGo').disabled = busyNow;
  $('recapGo').hidden = !!old && w - old.w < 200;
  $('recapGo').textContent = old ? 'Update to where I am' : cast ? 'List the characters' : 'Write a recap';
  $('castFind').hidden = !(cast && old?.people.length > 8);
  if (!old) $('recapText').replaceChildren(); else if (cast) drawCast(old.people); else showText(old.text, $('recapText'));
  $('recapNote').textContent = note || (busyNow ? (cast ? 'Listing the characters' : 'Writing your recap') + '. This can take up to a minute.'
    : old ? `${book.title}, up to ${percentOf(old.w)}%. Nothing after that is given away.`
    : `${book.title}, up to where you are now (${percentOf(w)}%).`);
}
async function makePanel() {
  const typed = $('aiKey2').value.trim();
  if (typed) setAI(serviceOf(typed) || aiName(), typed);
  const key = aiKey(), service = aiName();
  if (!key) { drawPanel('Paste your key first.'); $('aiKey2').focus(); return; }
  localStorage.setItem('aiKey', $('aiKey1').value = key);
  $('aiKey2').value = '';
  const b = book, kind = panel, w = readUpTo(), old = saved(kind), id = kind + b.key;
  if (busyWith.has(id)) return;
  const text = b.plainText(old ? old.w : 0, w);
  if (!old && text.length < 1500) { drawPanel('You have only just started this book, so there is nothing to show yet.'); return; }
  busyWith.add(id);
  drawPanel();
  let note = '';
  try {
    const ask = { service, key, title: b.title, percent: percentOf(w), days: daysAway, text };
    if (kind === 'cast') keep(kind, b, { w, people: await writeCast({ ...ask, previous: old?.people }), at: Date.now() });
    else keep(kind, b, { w, text: await writeRecap({ ...ask, previous: old?.text }), at: Date.now() });
  } catch (e) { note = e.message; badKey = !!e.badKey; }
  busyWith.delete(id);
  if (book === b && panel === kind && !$('recap').hidden) drawPanel(note);
}
function openPanel(kind) {
  if (!book) return;
  panel = kind;
  closeWho();
  $('castFind').value = '';
  $('away').hidden = $('settings').hidden = true;
  $('recap').hidden = false;
  $('recap').scrollTop = 0;
  drawPanel();
  const old = saved(kind);
  // A recap is about now, so it brings itself up to date. The character list opens at once and is updated on request.
  if (aiKey() && (!old || (kind === 'recap' && readUpTo() - old.w >= 200))) makePanel();
}
$('recapBtn').onclick = $('awayYes').onclick = () => openPanel('recap');
$('castBtn').onclick = () => openPanel('cast');
$('castFind').oninput = () => { const old = saved('cast'); if (old) drawCast(old.people); };
$('awayNo').onclick = () => { $('away').hidden = true; };
$('recapGo').onclick = makePanel;
$('recapClose').onclick = () => { $('recap').hidden = true; };
if (localStorage.getItem('aiKey')) { // from when there was one key for everything
  const k = localStorage.getItem('aiKey');
  if (serviceOf(k)) setAI(serviceOf(k), k);
  localStorage.removeItem('aiKey');
}
drawAI();
$('aiPick1').onchange = $('aiPick2').onchange = e => {
  setAI(e.target.value);
  $('aiKey2').value = '';
  if (book && !$('recap').hidden) { badKey = true; drawPanel(aiKey() ? `Your saved ${SERVICES[aiName()].name} key will be used.` : ''); }
};
$('aiKey1').onchange = () => { const k = $('aiKey1').value.trim(); setAI(serviceOf(k) || aiName(), k); };

// Right-click a name in the text: who is this?
const namesOf = p => [p.name, ...p.aliases];
const bare = s => s.toLowerCase().replace(/\u2019/g, "'").replace(/'s$/, '');
const SMALL = new Set('the of and a an mr mrs ms miss dr sir lady lord king queen'.split(' '));
function wordAt(x, y) {
  const p = document.caretPositionFromPoint?.(x, y, { shadowRoots: [host] });
  if (p?.offsetNode?.nodeType !== 3) return '';
  for (const m of p.offsetNode.data.matchAll(/[\p{L}\p{N}]+(?:['\u2019-][\p{L}\p{N}]+)*/gu)) {
    if (m.index <= p.offset && p.offset <= m.index + m[0].length) return m[0];
  }
  return '';
}
const partsOf = p => new Set(namesOf(p).flatMap(n => n.split(/\s+/)).map(t => bare(t.replace(/[^\p{L}\p{N}'\u2019-]/gu, ''))).filter(t => t.length > 1 && !SMALL.has(t)));
function whoIs(people, word, sentence) {
  const byPart = w => /^\p{Lu}/u.test(w) ? people.filter(p => partsOf(p).has(bare(w))) : [];
  const exact = /^\p{Lu}/u.test(word) ? people.filter(p => namesOf(p).some(n => bare(n) === bare(word))) : [];
  const one = exact.length ? exact : byPart(word);
  if (one.length) return one.slice(0, 4);
  // Books mostly use a first name or nickname, so any capitalised part of a name counts.
  const words = sentence.match(/[\p{L}\p{N}]+(?:['\u2019-][\p{L}\p{N}]+)*/gu) || [];
  const hits = new Set(words.flatMap(byPart));
  return people.filter(p => hits.has(p)).slice(0, 6);
}
function closeWho() { $('who').hidden = true; }
content.addEventListener('contextmenu', e => {
  if (!book || String(getSelection())) return;
  const hit = e.target.closest?.('[data-s]'), word = wordAt(e.clientX, e.clientY);
  if (!hit && !word) return;
  e.preventDefault();
  const sentence = hit ? [...spans(hit.dataset.s)].map(n => n.textContent).join('') : word;
  const list = saved('cast'), box = $('who');
  const say = t => { const p = document.createElement('p'); p.textContent = t; return p; };
  const found = list ? whoIs(list.people, word, sentence) : [];
  box.replaceChildren(...(found.length ? found.map(personCard)
    : [say(list ? 'Nobody from your character list is mentioned here.' : 'There is no character list for this part of the book yet.')]));
  if (!found.length) {
    const go = document.createElement('button');
    go.id = 'whoGo';
    go.textContent = list ? 'Open Characters' : 'List the characters';
    go.onclick = () => openPanel('cast');
    box.append(go);
  }
  box.hidden = false;
  box.scrollTop = 0;
  const r = box.getBoundingClientRect();
  box.style.left = Math.max(12, Math.min(e.clientX - 40, innerWidth - r.width - 12)) + 'px';
  box.style.top = (e.clientY + 22 + r.height < innerHeight - 8 ? e.clientY + 22 : Math.max(8, e.clientY - r.height - 18)) + 'px';
});
addEventListener('pointerdown', e => { if (!e.target.closest?.('#who')) closeWho(); }, true);

// ---------- making timings ----------
// The work is done by tools/make_timings.py on this computer, started through the helper that setup.bat connects.
// It leaves its progress and the part that is ready in the timings folder, so showing those needs no helper.
let port = null, job = { stage: 'none' }, helper = '', helperWhy = '', audioLength = 0, seenAt = 0;
const FINAL = ['none', 'done', 'error', 'cancelled'];
const running = (j = job) => !FINAL.includes(j.stage);
const samePath = (a, b) => (a || '').replace(/\\/g, '/').toLowerCase() === (b || '').replace(/\\/g, '/').toLowerCase();
const loadingThis = () => running() && !!book && (job.wordCount ? job.wordCount === book.wordCount : samePath(job.epub, book.path));
function gotJob(s) {
  const was = job;
  job = s;
  if (s.stage === 'done' && running(was)) finished(s);
  else if (loadingThis()) {
    if ($('noticeSync')) notice('');
    if (s.ready && (!timings || timings.partial) && s.ready !== timings?.heardTo) useTimings();
  }
  drawSync();
}
async function pollJob() {
  if (port && helper === 'ok' && running()) return; // the helper is already telling
  const s = await getJson('timings/progress.json');
  if (!s) return;
  const quiet = Date.now() / 1000 - s.at > (s.stage === 'model' ? 1800 : 300);
  const dead = quiet && !FINAL.includes(s.stage);
  if (s.at === seenAt && !(dead && running())) return;
  seenAt = s.at;
  gotJob(dead ? { ...s, stage: 'error', message: 'It stopped before it was finished. Start it again and it carries on from there.' } : s);
}
setInterval(pollJob, 2000);
// Takes in newly made timings. The page is only drawn again when they change something on it.
async function useTimings() {
  const b = book, t = await getJson(`timings/${b.wordCount}.json`);
  if (!t || book !== b || t.heardTo === timings?.heardTo && t.sentences.length === sents.length) return;
  const d = b.docs[doc], drawn = list => d ? list.map((s, i) => s.w0 < d.w1 && s.w1 > d.w0 ? `${i} ${s.w0} ${s.w1}` : '').join('') : '';
  const same = drawn(sents) === drawn(t.sentences);
  timings = t;
  sents = t.sentences;
  current = -1;
  if (same) paint();
  else if (doc >= 0) {
    const at = doc, f = page / pages;
    doc = -1;
    await show(at, n => Math.floor(f * n + 0.001));
  }
  tick();
}
function order(o) {
  if (!port) {
    try { port = rt.connectNative('read_along_for_audible'); } catch (e) { helper = 'missing'; helperWhy = e.message; drawSync(); return; }
    port.onMessage.addListener(s => {
      helper = 'ok';
      gotJob(s);
    });
    port.onDisconnect.addListener(() => {
      const why = rt.lastError?.message || '';
      port = null;
      if (helper !== 'ok' || /not found|forbidden/i.test(why)) { helper = 'missing'; helperWhy = why; }
      drawSync();
    });
  }
  port.postMessage(o);
}
setInterval(() => { if (port && running()) order({ order: 'status' }); }, 1000);

const clock = s => { const m = Math.round(s / 60), h = Math.floor(m / 60); return h ? `${h} h ${m % 60} min` : `${m} min`; };
function jobText() {
  const { stage, done = 0, total = 0, left } = job;
  if (stage === 'model') return 'Loading speech recognition. The first time it downloads 1.6 GB.';
  if (stage === 'listening') return `Listening: ${clock(done)} of ${clock(total)}` + (left > 0 ? `. About ${left < 60 ? 'a minute' : clock(left)} left` : '');
  return stage === 'matching' ? 'Matching the words to the book' : 'Starting';
}
const jobShare = () => job.stage === 'matching' ? 0.99 : job.stage === 'listening' ? 0.98 * job.done / job.total : null;
function drawSync() {
  const on = running(), missing = helper === 'missing', here = book && (job.wordCount === book.wordCount || samePath(job.epub, book.path));
  $('syncState').hidden = !on;
  if (on) {
    const share = jobShare(), left = job.stage === 'listening' ? job.left : 0;
    if (share === null) $('loadBar').removeAttribute('value'); else $('loadBar').value = share;
    $('loadText').textContent = (here ? 'Loading' : 'Loading another book') + (share === null ? '' : ` ${Math.floor(share * 100)}%`) +
      (left > 0 ? `, ${left < 60 ? 'under a minute' : clock(left)} left` : '');
  }
  if ($('sync').hidden) return;
  $('syncSetup').hidden = !missing || on;
  $('syncWhy').textContent = helperWhy && `The browser says: ${helperWhy}`;
  $('syncId').textContent = rt?.id || '';
  $('syncRun').hidden = !on;
  $('syncPick').hidden = on || missing || !book?.path;
  $('syncCancel').hidden = !on || missing;
  $('syncGo').hidden = on || !book?.path;
  $('syncGo').textContent = missing ? 'Try again' : here && ['error', 'cancelled'].includes(job.stage) ? 'Carry on' : timings?.partial ? 'Carry on' : sents.length ? 'Make them again' : 'Start';
  $('syncGo').disabled = !missing && !$('syncAudio').value;
  if (on) {
    const share = jobShare();
    if (share === null) $('syncBar').removeAttribute('value'); else $('syncBar').value = share;
    $('syncStep').textContent = jobText();
  }
  $('syncNote').textContent = !book?.path ? 'Open this book from Books first, so the reader knows where its file is.'
    : on ? (here ? book.title : 'Working on ' + (job.epub || '').split(/[\\/]/).pop().replace(/\.epub$/i, '') + '. One book at a time.')
    : here && job.stage === 'error' ? job.message : here && job.stage === 'cancelled' ? 'Stopped. What was already heard is kept.'
    : here && job.stage === 'done' && sents.length ? resultText(job) : book.title;
}
function resultText(s) {
  const heard = Math.round(s.heard * 100), follows = Math.round(s.followed * 100);
  return `Done. ${heard}% of the narration was found in this ebook, and ${follows}% of the ebook follows the audio.` +
    (heard < 80 ? ' The two are probably different versions, so expect gaps.' : follows < 80 ? ' The rest of the ebook is not in this audiobook.' : '');
}
async function finished(s) {
  synced = await getJson('timings/index.json') || synced;
  if (!book || book.wordCount !== s.wordCount) { notice('The timings for your other book are ready.'); return; }
  await useTimings();
  autoAudio();
  notice(resultText(s));
  drawSync();
}
// A narrator reads about 9,700 words an hour, so very different lengths mean different versions.
function checkLength() {
  const words = audioLength / 3600 * 9700, ratio = words ? book.wordCount / words : 1;
  $('syncWarn').hidden = ratio < 1.5 && ratio > 0.6;
  $('syncWarn').textContent = ratio >= 1.5 ? `This ebook is much longer than the audiobook (about ${Math.round(book.wordCount / 1000)},000 words against ${Math.round(words / 1000)},000). It may hold more than this one book, or be a different version. It can still work for the part that is read aloud.`
    : 'This ebook is much shorter than the audiobook, so parts of the narration will be missing from it.';
}
$('syncAudio').onchange = () => {
  audioLength = 0;
  $('syncWarn').hidden = true;
  const path = $('syncAudio').value;
  if (path) {
    const a = new Audio();
    a.preload = 'metadata';
    a.onloadedmetadata = () => { if ($('syncAudio').value === path) { audioLength = a.duration; checkLength(); } a.removeAttribute('src'); a.load(); };
    a.src = fileUrl(path);
  }
  drawSync();
};
async function openSync() {
  if (!book) return;
  notice('');
  $('settings').hidden = $('recap').hidden = $('away').hidden = true;
  $('sync').hidden = false;
  const pick = $('syncAudio'), b = book;
  pick.replaceChildren(new Option('Looking for your audiobooks', ''));
  order({ order: 'status' });
  drawSync();
  if (!b.path && folders.length) b.path = (await findBooks(folders)).find(x => x.title === b.title)?.path || '';
  const found = await findAudio(audioFolders);
  if (book !== b) return;
  const known = synced.find(s => s.wordCount === b.wordCount)?.audio;
  const best = found.map(a => ({ ...a, n: known && samePath(known, a.path) ? 9 : fit(a.title, b.path, b.title) })).sort((x, y) => y.n - x.n)[0];
  pick.replaceChildren(new Option(found.length ? 'Choose the audiobook' : 'None found: add your audiobook folder in Settings', ''), ...found.map(a => new Option(a.title, a.path)));
  if (best?.n >= 1.5) pick.value = best.path;
  pick.onchange();
}
$('syncOpen').onclick = openSync;
$('syncState').onclick = openSync;
$('syncClose').onclick = () => { $('sync').hidden = true; };
$('syncCancel').onclick = () => order({ order: 'cancel' });
$('syncGo').onclick = () => {
  if (helper === 'missing') { helper = ''; order({ order: 'status' }); drawSync(); return; }
  order({ order: 'start', epub: book.path, audio: $('syncAudio').value });
};

// ---------- library ----------
let shelf = null, folders = [], audioFolders = [];
async function loadFolders() {
  const own = await getJson('folders.json') || {};
  folders = JSON.parse(localStorage.getItem('folders') || 'null') || own.books || [];
  audioFolders = JSON.parse(localStorage.getItem('audioFolders') || 'null') || own.audio || [];
  $('folders').value = folders.join('\n');
  $('audioFolders').value = audioFolders.join('\n');
}
$('audioFolders').onchange = () => {
  audioFolders = cleanFolders($('audioFolders').value);
  $('audioFolders').value = audioFolders.join('\n');
  localStorage.setItem('audioFolders', JSON.stringify(audioFolders));
};
$('folders').onchange = () => {
  folders = cleanFolders($('folders').value);
  $('folders').value = folders.join('\n');
  localStorage.setItem('folders', JSON.stringify(folders));
};
function drawShelf() {
  const q = $('find').value.trim().toLowerCase();
  const hits = shelf.filter(b => `${b.title} ${b.author} ${b.series}`.toLowerCase().includes(q));
  $('libNote').textContent = q ? `${hits.length} of ${shelf.length} books` : `${shelf.length} books found on this computer`;
  $('shelf').replaceChildren(...hits.map(b => {
    const el = document.createElement('button');
    el.className = 'book';
    const add = (tag, cls, text, to = el) => { const n = document.createElement(tag); n.className = cls; n.textContent = text; to.append(n); return n; };
    const cover = add('span', 'cover', '');
    const blank = () => { cover.replaceChildren(); add('b', '', b.title, cover); };
    if (b.cover) {
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.alt = '';
      img.onerror = blank;
      img.src = fileUrl(b.cover);
      cover.append(img);
    } else blank();
    add('span', 'name', b.title);
    add('span', 'by', b.series ? `${b.author}, ${b.series} ${b.number || ''}` : b.author);
    if (b.sync) add('span', 'sync', 'Follows the audio');
    el.onclick = async () => {
      $('libNote').textContent = `Opening ${b.title}`;
      try { await openBook(await readFile(b.path, 'blob'), true, b.path); } catch (e) { $('libNote').textContent = e.message; return; }
      if (!$('library').hidden) $('libNote').textContent = $('notice').textContent || 'This ebook could not be opened.';
    };
    return el;
  }));
}
async function openLibrary() {
  $('settings').hidden = true;
  $('closeLib').hidden = !book;
  $('library').hidden = false;
  $('libNote').textContent = 'Looking for your books';
  if (globalThis.chrome?.extension && !await chrome.extension.isAllowedFileSchemeAccess()) {
    $('libNote').textContent = 'To find your books, open brave://extensions, click Details on Read Along for Audible, turn on "Allow access to file URLs", then open the reader again.';
    return;
  }
  if (!folders.length) {
    $('libNote').textContent = 'Tell the reader where your ebooks are: add your book folders here, one per line, then click Folders again.';
    $('library').hidden = !!book;
    if (book) notice('Add your book folders in Settings first.');
    $('settings').hidden = false;
    $('folders').focus();
    return;
  }
  const found = await findBooks(folders);
  for (const b of found) b.sync = synced.some(s => s.epub === b.name);
  shelf = found.sort((a, b) => b.sync - a.sync || !a.author - !b.author || a.author.localeCompare(b.author) || a.series.localeCompare(b.series) ||
    a.number - b.number || a.title.localeCompare(b.title));
  drawShelf();
  $('find').focus();
}
$('books').onclick = openLibrary;
$('libFolders').onclick = () => {
  if ($('settings').hidden) { $('settings').hidden = false; $('folders').focus(); } else openLibrary();
};
$('closeLib').onclick = () => { $('library').hidden = true; };
$('find').oninput = () => { if (shelf) drawShelf(); };
$('pickOther').onclick = () => $('bookFile').click();

// ---------- start ----------
applyOpts();
synced = await getJson('timings/index.json') || [];
await loadFolders();
await pollJob();
const lastBook = await idb('readonly', s => s.get('epub')).catch(() => null);
if (lastBook) await openBook(lastBook, false);
if (!book) await openLibrary();
