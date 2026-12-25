// Runs on Audible's web player page. Reads only the playback position and presses
// play/pause/seek. It never touches the audio data, cookies, storage or account details.
(() => {
  if (globalThis.__readAlongLoaded) return;
  globalThis.__readAlongLoaded = true;

  const WHOLE_BOOK_MIN = 3 * 3600; // no single chapter runs this long
  const MIN_GAP = 200;             // ms between messages: up to about 4-5 a second
  let media = null, lastSent = 0, lastHeartbeat = 0, dead = false;
  let label = { at: 0, value: null, movedAt: 0 };

  // ---------- page lookup (Audible's controls live inside shadow roots) ----------
  const shadowOf = (el) => {
    try { return chrome.dom.openOrClosedShadowRoot(el); } catch { return el.shadowRoot || null; }
  };
  function* walk(root) {
    for (const el of root.querySelectorAll('*')) {
      yield el;
      const s = el.tagName.includes('-') ? shadowOf(el) : null;
      if (s) yield* walk(s);
    }
  }
  const visible = (el) => el.getClientRects().length > 0;

  function findMedia() {
    const known = document.getElementById('audible-player');
    if (known instanceof HTMLMediaElement) return known;
    let best = null, score = -1;
    for (const el of walk(document)) {
      if (!(el instanceof HTMLMediaElement)) continue;
      const s = (el.paused ? 0 : 1e9) + (Number.isFinite(el.duration) ? el.duration : 0);
      if (s > score) { best = el; score = s; }
    }
    return best;
  }

  // ---------- on-screen labels ----------
  const CLOCK = /^[-\u2212]?\s*(?:(\d{1,3}):)?(\d{1,2}):(\d{2})$/;
  const CHAPTERISH = /^(chapter|cap[ií]tulo|kapitel|chapitre|capitolo|prologue|epilogue|pr[oó]logo|ep[ií]logo|opening credits|end credits|part|section)\b/i;
  const parseClock = (t) => {
    const m = CLOCK.exec(t.trim());
    return m ? (+(m[1] || 0)) * 3600 + (+m[2]) * 60 + (+m[3]) : null;
  };
  let screen = { at: 0, clocks: [], title: null };
  function readScreen() {
    if (Date.now() - screen.at < 900) return screen;
    const clocks = []; let title = null;
    for (const el of walk(document)) {
      if (el.childElementCount || el.tagName === 'SCRIPT' || el.tagName === 'STYLE') continue;
      const t = (el.textContent || '').trim();
      if (!t || t.length > 120) continue;
      const c = parseClock(t);
      if (c !== null) { if (visible(el)) clocks.push({ v: c, left: /^[-\u2212]/.test(t) }); }
      else if (!title && CHAPTERISH.test(t) && visible(el)) title = t;
    }
    return (screen = { at: Date.now(), clocks, title });
  }

  // ---------- position ----------
  function snapshot() {
    const base = { type: 'pos', source: 'audible', at: Date.now() };
    if (media) {
      const d = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : null;
      const state = {
        playing: !media.paused && !media.ended && media.readyState > 2,
        rate: media.playbackRate || 1,
        volume: media.muted ? 0 : media.volume,
      };
      if (d === null) return { ...base, ...state, time: null, duration: null, method: 'loading' };
      if (d >= WHOLE_BOOK_MIN) {
        return { ...base, ...state, time: media.currentTime, duration: d, method: 'media-whole-book' };
      }
      // Shorter audio may be one chapter or part: say so rather than guess a book position.
      return { ...base, ...state, time: null, duration: null, chapterTime: media.currentTime,
        chapterDuration: d, chapterTitle: readScreen().title, method: 'media-chapter' };
    }
    // Last resort: no audio element reachable, only the clock shown on the page.
    const s = readScreen();
    const el = s.clocks.find((c) => !c.left);
    if (!el) return null;
    if (el.v !== label.value) {
      const step = label.value === null ? 0 : el.v - label.value;
      label = { value: el.v, at: Date.now(), movedAt: step > 0 && step < 6 ? Date.now() : 0 };
    }
    return { ...base, time: null, duration: null, playing: Date.now() - label.movedAt < 2500, rate: 1,
      chapterTime: el.v, chapterTitle: s.title, method: 'screen-clock' };
  }

  function send(force) {
    if (dead) return;
    const now = Date.now();
    if (!force && now - lastSent < MIN_GAP) return;
    const pos = snapshot();
    if (!pos) return;
    lastSent = lastHeartbeat = now;
    try {
      chrome.runtime.sendMessage(pos).catch(() => {});
    } catch { stop(); } // extension was reloaded; the new copy takes over
  }

  const soft = () => send(false), hard = () => send(true);
  const EVENTS = { timeupdate: soft, play: hard, playing: hard, pause: hard, seeked: hard, seeking: hard,
    ratechange: hard, volumechange: hard, waiting: hard, ended: hard, durationchange: hard };
  function attach(next) {
    if (next === media) return;
    if (media) for (const e in EVENTS) media.removeEventListener(e, EVENTS[e]);
    media = next;
    if (media) { for (const e in EVENTS) media.addEventListener(e, EVENTS[e]); hard(); }
  }

  let lastScan = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    if (now - lastScan > (media && media.isConnected ? 5000 : 1000)) { lastScan = now; attach(findMedia()); }
    if (media && !media.paused) send(false);
    else if (now - lastHeartbeat > (media ? 2000 : 1000)) send(true);
  }, 250);
  function stop() { dead = true; clearInterval(timer); attach(null); }

  // ---------- commands ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fail = (error, message) => ({ ok: false, error, message, pos: snapshot() });

  function playButton() {
    for (const el of walk(document)) if (el.matches('[data-testid="play"],[data-testid="pause"]')) return el;
    return null;
  }

  async function toggle() {
    const button = playButton();
    if (!media) {
      if (!button) return fail('no_player', 'No player found on the Audible page.');
      button.click();
      return { ok: true, method: 'button', pos: snapshot() };
    }
    const want = !media.paused; // the paused value we want afterwards
    const settled = async () => { for (let i = 0; i < 8 && media.paused !== want; i++) await sleep(100); return media.paused === want; };
    if (button) { button.click(); if (await settled()) return { ok: true, method: 'button', pos: snapshot() }; }
    try { if (want) media.pause(); else await media.play(); }
    catch (e) { return fail('play_blocked', 'The browser blocked playback. Press play in the Audible tab once. (' + e.name + ')'); }
    return (await settled()) ? { ok: true, method: 'media', pos: snapshot() }
      : fail('toggle_failed', 'Audible did not change play state.');
  }

  async function seek(time) {
    const pos = snapshot();
    if (!Number.isFinite(time)) return fail('bad_time', 'No valid time was given.');
    if (!pos || pos.method !== 'media-whole-book') {
      return fail('seek_unavailable', 'Whole-book position is not known here, so jumping could land in the wrong place.');
    }
    if (time < 0 || time > pos.duration) return fail('out_of_range', 'That time is outside the book.');
    const started = Date.now();
    media.currentTime = time;
    // Wait for the jump, then make sure Audible did not put the position back.
    for (let i = 0; i < 80 && media.seeking; i++) await sleep(100);
    await sleep(600);
    const slack = 2 + ((Date.now() - started) / 1000) * (media.playbackRate || 1);
    if (media.seeking) return fail('seek_slow', 'Audible is still loading that position.');
    if (media.currentTime < time - 2 || media.currentTime > time + slack) {
      return fail('seek_reverted', 'Audible moved the position back.');
    }
    return { ok: true, method: 'media', pos: snapshot() };
  }

  async function setRate(rate) {
    if (!media) return fail('no_player', 'No player found on the Audible page.');
    if (!(rate >= 0.5 && rate <= 3.5)) return fail('bad_rate', 'That speed is not available.');
    media.playbackRate = rate;
    await sleep(700); // make sure Audible did not put its own speed back
    return Math.abs(media.playbackRate - rate) < 0.01 ? { ok: true, pos: snapshot() }
      : fail('rate_reverted', 'Audible put its own speed back. Change the speed in the Audible tab; the text will keep up.');
  }

  async function setVolume(volume) {
    if (!media) return fail('no_player', 'No player found on the Audible page.');
    if (!(volume >= 0 && volume <= 1)) return fail('bad_volume', 'That volume is not possible.');
    media.muted = false;
    media.volume = volume;
    await sleep(500); // make sure Audible did not put its own volume back
    return !media.muted && Math.abs(media.volume - volume) < 0.02 ? { ok: true, pos: snapshot() }
      : fail('volume_reverted', 'Audible put its own volume back. Change the volume in the Audible tab.');
  }

  chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (sender.id !== chrome.runtime.id || !msg || msg.type !== 'cmd') return;
    if (!media) attach(findMedia());
    const pos = snapshot();
    if (!pos && !playButton()) return; // a frame without the player stays silent
    if (msg.action === 'status') { reply(pos ? { ok: true, pos } : fail('no_position', 'No position yet.')); return; }
    const run = msg.action === 'toggle' ? toggle() : msg.action === 'seek' ? seek(msg.time) : msg.action === 'rate' ? setRate(msg.rate) : msg.action === 'volume' ? setVolume(msg.volume)
      : Promise.resolve(fail('unknown_action', 'Unknown command.'));
    run.then(reply, (e) => reply({ ok: false, error: 'internal', message: String(e) }));
    return true;
  });
})();
