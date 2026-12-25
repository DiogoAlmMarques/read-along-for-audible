// Recap and Characters: spoiler-free help written by Google Gemini with the reader's own key.
// Only the text before the reader's place is sent, and only when one of them is asked for.
const API = 'https://generativelanguage.googleapis.com/v1beta/';

async function call(path, key, body) {
  let r;
  try {
    r = await fetch(API + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-goog-api-key': key, ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
  } catch { throw new Error('Could not reach Google Gemini. Check your internet connection.'); }
  const j = await r.json().catch(() => ({}));
  if (r.ok) return j;
  const said = j.error?.message || '';
  const e = new Error(/api key|API_KEY/i.test(said) || r.status === 401 ? 'Google did not accept that Gemini key. Check it in Settings.'
    : r.status === 429 ? 'Your Gemini key has reached its limit for now. Wait a minute and try again.'
    : `Google Gemini answered with an error (${r.status}). ${said}`);
  e.status = r.status;
  throw e;
}

// Newest ordinary Flash model first, then the lighter one, so this keeps working when models change.
export function rankModels(models) {
  const list = [];
  for (const m of models) {
    const v = /^models\/gemini-(\d+(?:\.\d+)?)-flash(-lite)?$/.exec(m.name);
    if (v && (m.supportedGenerationMethods || []).includes('generateContent')) list.push({ name: m.name, v: +v[1], lite: !!v[2] });
  }
  const best = lite => list.filter(m => m.lite === lite).sort((a, b) => b.v - a.v).map(m => m.name);
  return [...best(false).slice(0, 2), ...best(true).slice(0, 1)];
}

const RULES = `Rules:
- Use only the text given here. Do not use anything else you know about this book, its sequels or its author, and never hint at what happens later.
- Start with one or two sentences on the story so far, then give most of the space to the most recent events, and end with the exact moment where I stopped.
- Name any open questions, goals or dangers that are still in play.
- Remind me in a few words who someone is when they matter now and have not appeared for a while.
- For non-fiction, cover the main argument, the latest points and what is being built up to instead.
- Match the tone of the book. Use short paragraphs under small headings, **bold** for key names, and no more than about 350 words.
- Write in the language of the text. Give only the recap, with no introduction about yourself.`;

async function askGemini(key, ask, config) {
  const models = rankModels((await call('models?pageSize=1000', key)).models || []);
  if (!models.length) throw new Error('No suitable Gemini model is available for this key.');
  let last;
  for (const m of models) {
    try {
      const j = await call(m + ':generateContent', key, { contents: [{ role: 'user', parts: [{ text: ask }] }], ...(config && { generationConfig: config }) });
      const c = j.candidates?.[0];
      const out = (c?.content?.parts || []).filter(p => p.text && !p.thought).map(p => p.text).join('').trim();
      if (out) return out;
      const why = c?.finishReason || j.promptFeedback?.blockReason;
      last = new Error('Gemini gave no answer for this part of the book' + (why ? ` (${why}).` : '.'));
    } catch (e) {
      last = e;
      if (![403, 404, 429, 500, 503].includes(e.status)) throw e;
    }
  }
  throw last;
}

export function writeRecap({ key, title, percent, days, text, previous }) {
  const away = days >= 1 ? ` I last read it ${Math.round(days)} day${Math.round(days) === 1 ? '' : 's'} ago.` : '';
  return askGemini(key, previous
    ? `I am reading "${title}" and am now ${percent}% of the way through.${away} Below are the recap you wrote earlier and the text I have read since. Write a fresh "previously on" recap for where I am now: shorten the older events, and give the new part the detail.\n\n${RULES}\n\n<earlier_recap>\n${previous}\n</earlier_recap>\n\n<text_since>\n${text}\n</text_since>`
    : `I am reading "${title}" and am ${percent}% of the way through.${away} Below is everything I have read so far. Write a "previously on" recap that gets me back into it.\n\n${RULES}\n\n<text_so_far>\n${text}\n</text_so_far>`);
}

const CAST_RULES = `Rules:
- Use only the text given here. Do not use anything else you know about this book, its sequels or its author, and never hint at what happens later.
- Include everyone with a name or a clear identity who matters or could come back, animals and creatures included. Leave out people mentioned only once in passing. At most 40, the most important first.
- "name" is the name the book uses most. "aliases" lists other names, nicknames and titles the text uses for that person, each written exactly as in the text; no pronouns or common words.
- "role" is who they are in at most 8 words.
- "about" is two or three short sentences: who they are, how they relate to the main characters, and what is last known about them.
- Write in the language of the text.
Answer with JSON only, in this shape: {"people":[{"name":"","aliases":[""],"role":"","about":""}]}`;

export async function writeCast({ key, title, percent, text, previous }) {
  const out = await askGemini(key, previous
    ? `I am reading "${title}" and am now ${percent}% of the way through. Below are the character list you made earlier and the text I have read since. Give the complete list again for where I am now: keep everyone who still matters, correct what has changed and add who is new.\n\n${CAST_RULES}\n\n<earlier_list>\n${JSON.stringify({ people: previous })}\n</earlier_list>\n\n<text_since>\n${text}\n</text_since>`
    : `I am reading "${title}" and am ${percent}% of the way through. Below is everything I have read so far. List the characters, so that I can look up who someone is.\n\n${CAST_RULES}\n\n<text_so_far>\n${text}\n</text_so_far>`,
  { responseMimeType: 'application/json' });
  let people = null;
  try {
    const j = JSON.parse(out.slice(out.search(/[[{]/), Math.max(out.lastIndexOf('}'), out.lastIndexOf(']')) + 1));
    people = Array.isArray(j) ? j : j.people;
  } catch { /* handled below */ }
  const str = v => typeof v === 'string' ? v.trim() : '';
  people = (Array.isArray(people) ? people : []).map(p => ({ name: str(p?.name), role: str(p?.role), about: str(p?.about),
    aliases: (Array.isArray(p?.aliases) ? p.aliases : []).map(str).filter(Boolean) })).filter(p => p.name);
  if (!people.length) throw new Error('Gemini sent a character list that could not be read. Try again.');
  return people;
}

// The little Markdown a recap uses, built as elements so nothing in it can run.
export function showText(text, into) {
  into.replaceChildren();
  let list = null;
  const inline = (s, el) => {
    for (const p of s.split(/(\*\*[^*]+\*\*|\*[^*\s][^*]*\*)/)) {
      const m = /^(\*\*?)([\s\S]+)\1$/.exec(p);
      if (!m) { el.append(p); continue; }
      const e = document.createElement(m[1] === '**' ? 'strong' : 'em');
      e.textContent = m[2];
      el.append(e);
    }
  };
  for (const raw of text.split('\n')) {
    const s = raw.trim();
    if (!s || /^([-*_]\s*){3,}$/.test(s)) { list = null; continue; }
    const h = /^#{1,6}\s+(.*)$/.exec(s), li = /^(?:[-*\u2022]|\d+\.)\s+(.*)$/.exec(s);
    const el = document.createElement(h ? 'h3' : li ? 'li' : 'p');
    inline(h ? h[1].replace(/\*\*/g, '') : li ? li[1] : s, el);
    if (li) { if (!list) into.append(list = document.createElement('ul')); list.append(el); } else { list = null; into.append(el); }
  }
}
