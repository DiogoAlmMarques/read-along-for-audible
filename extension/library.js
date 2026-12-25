// Finds ebooks in the folders chosen in Settings. Only lists and reads; never writes, and nothing leaves this computer.
export const cleanFolders = text => [...new Set(text.split('\n').map(s => s.trim().replace(/^"|"$/g, '').replace(/\\/g, '/').replace(/\/+$/, '')).filter(Boolean))];

export const fileUrl = p => 'file:///' + p.replace(/^\/+/, '').split('/').map((s, i) => !i && /^[a-z]:$/i.test(s) ? s : encodeURIComponent(s)).join('/');
export function readFile(p, type = 'text') {
  return new Promise((ok, no) => {
    const x = new XMLHttpRequest();
    x.open('GET', fileUrl(p));
    x.responseType = type;
    x.onload = () => ok(x.response);
    x.onerror = () => no(new Error('Could not read ' + p));
    x.send();
  });
}
async function list(dir) {
  const html = await readFile(dir + '/').catch(() => '');
  const out = [];
  for (const m of html.matchAll(/addRow\(("(?:[^"\\]|\\.)*"),"(?:[^"\\]|\\.)*",([01])/g)) {
    try {
      const name = JSON.parse(m[1]);
      if (name !== '..' && name !== '.') out.push({ name, path: dir + '/' + name, dir: m[2] === '1' });
    } catch { /* odd name */ }
  }
  return out;
}

const tidy = s => s.replace(/_ /g, ': ').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
function fromName(name) {
  let s = name.replace(/(\.kepub)?\.epub$/i, '').replace(/\s*\((Z-Library|z-lib[^)]*)\)/gi, '');
  if (s.includes(' -- ')) {
    const [title, author = ''] = s.split(' -- ');
    return { title: tidy(title), author: tidy(author).replace(/^([^,]+), (.+)$/, '$2 $1') };
  }
  const m = /^(.*\S)\s*\(([^()]+)\)$/.exec(s);
  if (m) return { title: tidy(m[1]), author: tidy(m[2]) };
  const d = s.lastIndexOf(' - ');
  if (d > 0) return { title: tidy(s.slice(0, d)), author: tidy(s.slice(d + 3).replace(/[[&].*$/, '')) };
  return { title: tidy(s), author: '' };
}

async function details(b) {
  if (!b.opf) return;
  const d = new DOMParser().parseFromString(await readFile(b.opf).catch(() => ''), 'application/xml');
  const get = n => d.getElementsByTagNameNS('*', n)[0]?.textContent.trim();
  const meta = n => [...d.getElementsByTagNameNS('*', 'meta')].find(m => m.getAttribute('name') === n)?.getAttribute('content');
  b.title = get('title') || b.title;
  b.author = get('creator') || b.author;
  b.series = meta('calibre:series') || '';
  b.number = +meta('calibre:series_index') || 0;
}

const plain = s => s.toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '');
export async function findBooks(folders) {
  const books = [];
  async function scan(dir, depth) {
    const items = await list(dir);
    const file = re => items.find(i => !i.dir && re.test(i.name))?.path;
    const epubs = items.filter(i => !i.dir && /\.epub$/i.test(i.name));
    const own = epubs.length && file(/^metadata\.opf$/i); // a calibre folder holds one book
    for (const e of own ? epubs.slice(0, 1) : epubs) {
      books.push({ path: e.path, name: e.name, kepub: /\.kepub\.epub$/i.test(e.name), ...fromName(e.name), series: '', number: 0,
        opf: own || null, cover: own ? file(/^cover\.(jpe?g|png)$/i) || null : null });
    }
    if (depth < 4) await Promise.all(items.filter(i => i.dir && !i.name.startsWith('.')).map(i => scan(i.path, depth + 1)));
  }
  await Promise.all(folders.map(f => scan(f, 0)));
  await Promise.all(books.map(details));
  // One entry per title: prefer the copy with a cover, then a plain .epub.
  const best = new Map(), score = b => (b.cover ? 2 : 0) + (b.kepub ? 0 : 1);
  for (const b of books) {
    const k = plain(b.title.split(/[:(]/)[0]) + '|' + plain(b.author).split('').sort().join('');
    const old = best.get(k);
    if (!old || score(b) > score(old)) best.set(k, b);
  }
  return [...best.values()];
}

// Audiobooks that are one file each.
export async function findAudio(folders) {
  const out = [];
  async function scan(dir, depth) {
    const items = await list(dir), files = items.filter(i => !i.dir && /\.(m4b|m4a|mp3)$/i.test(i.name));
    const parts = files.filter(f => /\.mp3$/i.test(f.name)).length;
    for (const f of files) if (parts < 2 || !/\.mp3$/i.test(f.name)) out.push({ path: f.path, title: f.name.replace(/\.[^.]+$/, '') });
    if (depth < 3) await Promise.all(items.filter(i => i.dir && !i.name.startsWith('.')).map(i => scan(i.path, depth + 1)));
  }
  await Promise.all(folders.map(f => scan(f, 0)));
  return out.sort((a, b) => a.title.localeCompare(b.title));
}
const wordsOf = s => new Set(s.toLowerCase().replace(/['\u2019]s\b/g, '').split(/[^\p{L}\p{N}]+/u).filter(w => w && !/^(the|a|an|of|and|book|by)$/.test(w)));
// How well an audiobook's title fits a book; the file's own name counts double.
export function fit(audioTitle, bookPath, bookTitle) {
  const a = wordsOf(audioTitle), share = s => { const b = wordsOf(s); return [...a].filter(w => b.has(w)).length / Math.max(1, a.size); };
  return 2 * share(bookPath.split('/').pop()) + share(bookTitle);
}
