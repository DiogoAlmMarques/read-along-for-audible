// Recap and Characters: spoiler-free help written by Claude, ChatGPT or Gemini with the reader's own API key.
// Only the text before the reader's place is sent, and only when one of them is asked for.

// Each uses the company's small, cheap model with room for a whole novel. The newest one is looked up
// each time, so this keeps working when models change. A larger model is the fallback.
const newest = (ids, family) => ids.map(id => family.exec(id)).filter(Boolean).sort((a, b) => version(b) - version(a)).map(m => m[0]).slice(0, 1);
const version = m => +m[1].replace('-', '.');
export const SERVICES = {
  claude: {
    name: 'Claude',
    maker: 'Anthropic',
    keys: 'https://platform.claude.com/settings/keys',
    looks: /^sk-ant-/,
    api: 'https://api.anthropic.com/v1/',
    headers: key => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' }),
    list: 'models?limit=1000',
    pick: ids => [...newest(ids, /^claude-haiku-(\d+(?:-\d)?)(?:-\d{8})?$/), ...newest(ids, /^claude-sonnet-(\d+(?:-\d)?)(?:-\d{8})?$/)],
    ask: (model, text) => ['messages', { model, max_tokens: 16000, messages: [{ role: 'user', content: text }] }],
    read: j => ({ text: (j.content || []).filter(c => c.type === 'text').map(c => c.text).join(''), why: j.stop_reason }),
  },
  chatgpt: {
    name: 'ChatGPT',
    maker: 'OpenAI',
    keys: 'https://platform.openai.com/api-keys',
    looks: /^sk-(?!ant-)/,
    api: 'https://api.openai.com/v1/',
    headers: key => ({ authorization: 'Bearer ' + key }),
    list: 'models',
    pick: ids => [...newest(ids, /^gpt-(\d+(?:\.\d+)?)-luna$/), ...newest(ids, /^gpt-(\d+(?:\.\d+)?)-terra$/), ...newest(ids, /^gpt-(\d+(?:\.\d+)?)-mini$/)].slice(0, 2),
    ask: (model, text, json) => ['responses', { model, input: text, store: false, ...(json && { text: { format: { type: 'json_object' } } }) }],
    read: j => ({ text: (j.output || []).filter(o => o.type === 'message').flatMap(o => o.content || []).filter(c => c.type === 'output_text').map(c => c.text).join(''),
      why: j.incomplete_details?.reason }),
  },
  gemini: {
    name: 'Gemini',
    maker: 'Google',
    keys: 'https://aistudio.google.com/apikey',
    looks: /^AIza/,
    api: 'https://generativelanguage.googleapis.com/v1beta/',
    headers: key => ({ 'x-goog-api-key': key }),
    list: 'models?pageSize=1000',
    pick: ids => [...newest(ids, /^gemini-(\d+(?:\.\d+)?)-flash$/), ...newest(ids, /^gemini-(\d+(?:\.\d+)?)-flash-lite$/)],
    ask: (model, text, json) => [`models/${model}:generateContent`, { contents: [{ role: 'user', parts: [{ text }] }], ...(json && { generationConfig: { responseMimeType: 'application/json' } }) }],
    read: j => ({ text: (j.candidates?.[0]?.content?.parts || []).filter(p => p.text && !p.thought).map(p => p.text).join(''),
      why: j.candidates?.[0]?.finishReason || j.promptFeedback?.blockReason }),
  },
};
// Which company a key belongs to, going by how it starts.
export const serviceOf = key => Object.keys(SERVICES).find(k => SERVICES[k].looks.test(key)) || null;

async function call(service, key, path, body) {
  let r;
  try {
    r = await fetch(service.api + path, {
      method: body ? 'POST' : 'GET',
      headers: { ...service.headers(key), ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
  } catch { throw new Error(`Could not reach ${service.name}. Check your internet connection.`); }
  const j = await r.json().catch(() => ({}));
  if (r.ok) return j;
  const said = j.error?.message || '', noCredit = /credit balance|insufficient_quota|exceeded your current quota|billing/i.test(`${j.error?.code} ${j.error?.type} ${said}`);
  const badKey = r.status === 401 || /api key not valid|API_KEY_INVALID/i.test(JSON.stringify(j.error || ''));
  const e = new Error(badKey ? `${service.name} did not accept that key. Check it and paste it again.` : noCredit ? `This ${service.name} key has no credit. API credit is bought separately from a ${service.name} subscription.`
    : r.status === 401 ? `${service.name} did not accept that key. Check it in Settings.`
    : r.status === 429 ? `Your ${service.name} key has reached its limit for now. Wait a minute and try again.`
    : `${service.name} answered with an error (${r.status}). ${said}`);
  e.badKey = badKey;
  e.tryNext = !badKey && !noCredit && [403, 404, 429, 500, 503, 529].includes(r.status);
  throw e;
}

async function askAI(name, key, ask, json) {
  const service = SERVICES[name];
  const all = await call(service, key, service.list);
  const models = service.pick((all.data || all.models || []).map(m => m.id || m.name.replace('models/', '')));
  if (!models.length) throw new Error(`This key cannot use a suitable ${service.name} model.`);
  let last;
  for (const m of models) {
    try {
      const { text, why } = service.read(await call(service, key, ...service.ask(m, ask, json)));
      if (text.trim()) return text.trim();
      last = new Error(`${service.name} gave no answer for this part of the book` + (why ? ` (${why}).` : '.'));
    } catch (e) {
      last = e;
      if (!e.tryNext) throw e;
    }
  }
  throw last;
}

const RULES = `Rules:
- Use only the text given here. Do not use anything else you know about this book, its sequels or its author, and never hint at what happens later.
- Start with one or two sentences on the story so far, then give most of the space to the most recent events, and end with the exact moment where I stopped.
- Name any open questions, goals or dangers that are still in play.
- Remind me in a few words who someone is when they matter now and have not appeared for a while.
- For non-fiction, cover the main argument, the latest points and what is being built up to instead.
- Match the tone of the book. Use short paragraphs under small headings, **bold** for key names, and no more than about 350 words.
- Write in the language of the text. Give only the recap, with no introduction about yourself.`;

export function writeRecap({ service, key, title, percent, days, text, previous }) {
  const away = days >= 1 ? ` I last read it ${Math.round(days)} day${Math.round(days) === 1 ? '' : 's'} ago.` : '';
  return askAI(service, key, previous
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

export async function writeCast({ service, key, title, percent, text, previous }) {
  const out = await askAI(service, key, previous
    ? `I am reading "${title}" and am now ${percent}% of the way through. Below are the character list you made earlier and the text I have read since. Give the complete list again for where I am now: keep everyone who still matters, correct what has changed and add who is new.\n\n${CAST_RULES}\n\n<earlier_list>\n${JSON.stringify({ people: previous })}\n</earlier_list>\n\n<text_since>\n${text}\n</text_since>`
    : `I am reading "${title}" and am ${percent}% of the way through. Below is everything I have read so far. List the characters, so that I can look up who someone is.\n\n${CAST_RULES}\n\n<text_so_far>\n${text}\n</text_so_far>`,
  true);
  let people = null;
  try {
    const j = JSON.parse(out.slice(out.search(/[[{]/), Math.max(out.lastIndexOf('}'), out.lastIndexOf(']')) + 1));
    people = Array.isArray(j) ? j : j.people;
  } catch { /* handled below */ }
  const str = v => typeof v === 'string' ? v.trim() : '';
  people = (Array.isArray(people) ? people : []).map(p => ({ name: str(p?.name), role: str(p?.role), about: str(p?.about),
    aliases: (Array.isArray(p?.aliases) ? p.aliases : []).map(str).filter(Boolean) })).filter(p => p.name);
  if (!people.length) throw new Error('The character list came back unreadable. Try again.');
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
