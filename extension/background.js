// Opens the reader and passes its play/pause/seek requests to the Audible tab.
// Position messages go straight from audible.js to the reader page
// (runtime.sendMessage reaches every extension page), so nothing is re-sent here.
const PLAYER_URLS = chrome.runtime.getManifest().content_scripts[0].matches;
let lastTabId = null;

chrome.action.onClicked.addListener(async () => {
  ensureScripts();
  const url = chrome.runtime.getURL('reader.html');
  const open = (await chrome.runtime.getContexts({ contextTypes: ['TAB'] }))
    .find((c) => c.documentUrl && c.documentUrl.split(/[?#]/)[0] === url);
  if (open) {
    await chrome.tabs.update(open.tabId, { active: true });
    await chrome.windows.update(open.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
});

// Player tabs that were already open when the extension was installed have no script yet.
chrome.runtime.onInstalled.addListener(ensureScripts);
async function ensureScripts() {
  for (const tab of await chrome.tabs.query({ url: PLAYER_URLS })) {
    chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ['audible.js'] })
      .catch(() => {});
  }
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !msg) return;
  if (msg.type === 'pos' && sender.tab) {
    if (msg.playing || lastTabId === null) lastTabId = sender.tab.id;
    return;
  }
  if (msg.type === 'cmd') {
    route(msg).then(reply, (e) => reply({ ok: false, error: 'internal', message: String(e) }));
    return true;
  }
});

async function route(msg) {
  const tabs = await chrome.tabs.query({ url: PLAYER_URLS });
  if (!tabs.length) return { ok: false, error: 'no_player_tab', message: 'No Audible player tab is open.' };
  // Prefer the tab that is playing, then the one that reported last.
  const states = await Promise.all(tabs.map((t) =>
    chrome.tabs.sendMessage(t.id, { type: 'cmd', action: 'status' }).catch(() => null)));
  const live = tabs.map((t, i) => ({ id: t.id, s: states[i] })).filter((x) => x.s && x.s.ok);
  if (!live.length) return { ok: false, error: 'no_player', message: 'The Audible tab has no player loaded yet.' };
  const pick = live.find((x) => x.s.pos.playing) || live.find((x) => x.id === lastTabId) || live[0];
  if (msg.action === 'status') return pick.s;
  return (await chrome.tabs.sendMessage(pick.id, msg)) ||
    { ok: false, error: 'no_answer', message: 'The Audible tab did not answer.' };
}
