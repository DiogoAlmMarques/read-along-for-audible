// Minimal EPUB reader: unzip, spine, word index, safe HTML. No libraries, no network.
const WORD = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;
const utf8 = new TextDecoder('utf-8');

class Zip {
  constructor(buf) {
    this.buf = buf;
    this.dv = new DataView(buf);
    this.files = new Map();
    const dv = this.dv;
    let e = buf.byteLength - 22;
    const stop = Math.max(0, e - 65535);
    while (e >= stop && dv.getUint32(e, true) !== 0x06054b50) e--;
    if (e < stop || e < 0) throw new Error('This file is not a valid .epub.');
    const count = dv.getUint16(e + 10, true);
    let p = dv.getUint32(e + 16, true);
    for (let i = 0; i < count; i++) {
      if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('This .epub looks damaged.');
      const n = dv.getUint16(p + 28, true);
      const name = utf8.decode(new Uint8Array(buf, p + 46, n));
      this.files.set(name, {
        method: dv.getUint16(p + 10, true),
        size: dv.getUint32(p + 20, true),
        at: dv.getUint32(p + 42, true),
      });
      p += 46 + n + dv.getUint16(p + 30, true) + dv.getUint16(p + 32, true);
    }
  }
  async bytes(name) {
    const f = this.files.get(name);
    if (!f) return null;
    const start = f.at + 30 + this.dv.getUint16(f.at + 26, true) + this.dv.getUint16(f.at + 28, true);
    const raw = new Uint8Array(this.buf, start, f.size);
    if (f.method === 0) return raw;
    if (f.method !== 8) throw new Error('This .epub uses a compression this reader does not support.');
    const s = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(s).arrayBuffer());
  }
  async text(name) {
    const b = await this.bytes(name);
    return b && utf8.decode(b);
  }
}

// Path inside the zip, or null for anything remote.
function resolvePath(base, href) {
  if (!href || /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) return null;
  try { return decodeURIComponent(new URL(href, 'http://x/' + base).pathname.slice(1)); } catch { return null; }
}

function parseDoc(text) {
  const p = new DOMParser();
  let d = p.parseFromString(text, 'application/xhtml+xml');
  if (d.getElementsByTagName('parsererror').length) d = p.parseFromString(text, 'text/html');
  return d;
}
const bodyOf = d => d.getElementsByTagNameNS('*', 'body')[0] || null;
const skipped = n => /^(script|style)$/i.test(n.localName || '');

function countWords(node) {
  let n = 0;
  for (let c = node.firstChild; c; c = c.nextSibling) {
    if (c.nodeType === 3) n += (c.data.match(WORD) || []).length;
    else if (c.nodeType === 1 && !skipped(c)) n += countWords(c);
  }
  return n;
}

const TAGS = new Set(('p div span h1 h2 h3 h4 h5 h6 em i strong b u s small sub sup br hr blockquote ul ol li dl dt dd ' +
  'table thead tbody tfoot tr td th caption pre code section article header footer aside figure figcaption cite q abbr center')
  .split(' '));
const PROPS = ['font-style', 'font-weight', 'font-variant-caps', 'text-align', 'text-indent', 'text-transform',
  'text-decoration-line', 'margin-top', 'margin-bottom', 'margin-left', 'margin-right', 'vertical-align', 'white-space'];

function copyStyle(from, to) {
  for (const k of PROPS) {
    const v = from.getPropertyValue(k);
    if (v && !/^-|url\(/i.test(v)) to.setProperty(k, v);
  }
  const size = from.getPropertyValue('font-size');
  if (/^[\d.]+(em|%)$/.test(size)) to.setProperty('font-size', size);
}

export class Epub {
  static async open(blob) {
    const b = new Epub();
    b.zip = new Zip(await blob.arrayBuffer());
    const con = await b.zip.text('META-INF/container.xml');
    if (!con) throw new Error('This file is not a valid .epub.');
    const xml = t => new DOMParser().parseFromString(t, 'application/xml');
    const opfPath = xml(con).getElementsByTagNameNS('*', 'rootfile')[0].getAttribute('full-path');
    const opf = xml(await b.zip.text(opfPath));
    const all = n => [...opf.getElementsByTagNameNS('*', n)];
    b.title = all('title')[0]?.textContent.trim() || 'Untitled';
    b.lang = all('language')[0]?.textContent.trim() || 'en';
    const items = new Map(all('item').map(i => [i.getAttribute('id'), i]));
    b.docs = [];
    let w = 0;
    // A document listed twice in the spine is counted twice on purpose: the timings do the same.
    for (const ref of all('itemref')) {
      const item = items.get(ref.getAttribute('idref'));
      const path = item && resolvePath(opfPath, item.getAttribute('href'));
      const text = path && await b.zip.text(path);
      if (!text) continue;
      const body = bodyOf(parseDoc(text));
      const n = body ? countWords(body) : 0;
      b.docs.push({ path, text, w0: w, w1: w + n });
      w += n;
    }
    if (!b.docs.length) throw new Error('No readable chapters were found in this .epub.');
    b.wordCount = w;
    return b;
  }

  docOfWord(w) {
    let lo = 0, hi = this.docs.length - 1;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (this.docs[m].w1 > w) hi = m; else lo = m + 1;
    }
    return lo;
  }

  // Plain text from word `from` up to, not including, word `to`.
  plainText(from, to) {
    let out = '';
    for (const d of this.docs) {
      if (d.w1 <= from || d.w0 >= to) continue;
      let w = d.w0;
      const walk = n => {
        for (let c = n.firstChild; c && w < to; c = c.nextSibling) {
          if (c.nodeType === 3) {
            const toks = [...c.data.matchAll(WORD)], first = Math.max(0, from - w), stop = to - w;
            if (toks.length ? first < toks.length : w > from) {
              // Up to the next word, so closing punctuation stays; past the last word nothing is taken.
              out += c.data.slice(first ? toks[first].index : 0, stop < toks.length ? toks[stop].index : undefined).replace(/\s+/g, ' ');
            }
            w += toks.length;
          } else if (c.nodeType === 1 && !skipped(c)) {
            walk(c);
            if (/^(p|div|h[1-6]|li|tr|br|blockquote|section|pre)$/i.test(c.localName) && !out.endsWith('\n')) out += '\n';
          }
        }
      };
      const body = bodyOf(parseDoc(d.text));
      if (body) walk(body);
      out += '\n';
    }
    return out.trim();
  }

  // Returns {root, css, urls}. sentenceOf(word) gives a sentence number or -1.
  async render(i, sentenceOf) {
    const { path, text, w0 } = this.docs[i];
    const doc = parseDoc(text);
    const root = document.createElement('div');
    const urls = [], jobs = [];
    let w = w0;

    const addText = (data, out) => {
      const toks = [...data.matchAll(WORD)];
      if (!toks.length) { out.append(data); return; }
      let from = 0;
      let cur = sentenceOf(w);
      const flush = (to, s) => {
        if (to <= from) return;
        const t = data.slice(from, to);
        if (s < 0) out.append(t);
        else {
          const el = document.createElement('span');
          el.dataset.s = s;
          el.textContent = t;
          out.append(el);
        }
        from = to;
      };
      for (let k = 1; k < toks.length; k++) {
        const s = sentenceOf(w + k);
        if (s === cur) continue;
        const a = toks[k - 1].index + toks[k - 1][0].length, b = toks[k].index;
        const ws = data.slice(a, b).search(/\s\S*$/);
        flush(ws < 0 ? b : a + ws + 1, cur);
        cur = s;
      }
      flush(data.length, cur);
      w += toks.length;
    };

    const addImage = (href, alt, out) => {
      const img = document.createElement('img');
      img.alt = alt || '';
      out.append(img);
      if (/^data:image\/(png|jpe?g|gif|webp)/i.test(href || '')) { img.src = href; return; }
      const p = resolvePath(path, href);
      if (!p) { img.remove(); return; }
      jobs.push(this.zip.bytes(p).then(b => {
        if (!b) { img.remove(); return; }
        const u = URL.createObjectURL(new Blob([b], { type: /\.svg$/i.test(p) ? 'image/svg+xml' : '' }));
        urls.push(u);
        img.src = u;
      }));
    };

    const walk = (src, out) => {
      for (let c = src.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) { addText(c.data, out); continue; }
        if (c.nodeType !== 1 || skipped(c)) continue;
        const tag = c.localName.toLowerCase();
        if (tag === 'img') { addImage(c.getAttribute('src'), c.getAttribute('alt'), out); continue; }
        if (tag === 'image') {
          addImage(c.getAttribute('href') || c.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ||
            c.getAttribute('xlink:href'), '', out);
          continue;
        }
        const el = document.createElement(TAGS.has(tag) ? tag : tag === 'svg' ? 'div' : 'span');
        const cls = c.getAttribute('class');
        if (cls) el.className = cls;
        for (const a of ['colspan', 'rowspan']) if (c.hasAttribute(a)) el.setAttribute(a, c.getAttribute(a));
        if (c.style) copyStyle(c.style, el.style);
        out.append(el);
        walk(c, el);
      }
    };
    const body = bodyOf(doc);
    if (body) walk(body, root);
    await Promise.all(jobs);
    return { root, urls, css: await this.css(doc, path) };
  }

  // Keeps only harmless text styling from the book's own CSS (italics, centring, indents).
  async css(doc, path) {
    let out = '';
    const take = text => {
      const sheet = new CSSStyleSheet();
      try { sheet.replaceSync(text.replace(/@import[^;]+;/gi, '')); } catch { return; }
      for (const r of sheet.cssRules) {
        if (!(r instanceof CSSStyleRule) || /\b(html|body)\b|:root|:host/i.test(r.selectorText)) continue;
        const tmp = document.createElement('i').style;
        copyStyle(r.style, tmp);
        if (tmp.length) out += `${r.selectorText}{${tmp.cssText}}\n`;
      }
    };
    for (const l of doc.getElementsByTagNameNS('*', 'link')) {
      if (!/stylesheet/i.test(l.getAttribute('rel') || '')) continue;
      const p = resolvePath(path, l.getAttribute('href'));
      const t = p && await this.zip.text(p);
      if (t) take(t);
    }
    for (const s of doc.getElementsByTagNameNS('*', 'style')) take(s.textContent);
    return out;
  }
}
