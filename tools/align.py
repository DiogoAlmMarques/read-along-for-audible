"""Align Whisper word timings to the epub text.

  Used by make_timings.py. On its own:
  python align.py --epub BOOK.epub --words words.jsonl    write timings.json and a report
  python align.py --epub BOOK.epub --inspect              epub structure and counts only
  python align.py --epub BOOK.epub --selftest             simulated noisy transcripts

Word index contract: spine order; per document the text nodes of <body> in document
order, minus script/style; each text node tokenised on its own with
/[\\p{L}\\p{N}]+(?:['\\u2019][\\p{L}\\p{N}]+)*/gu ; one global zero-based counter.
"""
import argparse, bisect, collections, difflib, html, json, os, posixpath, random, re
import sys, time, urllib.parse, zipfile
from xml.dom import minidom

HERE = os.path.dirname(os.path.abspath(__file__))
WORDS = os.path.join(HERE, "words.jsonl")
OUT = os.path.join(HERE, "timings.json")

# In Python [^\W_] is isalnum(): letters plus Nd/Nl/No, i.e. \p{L}\p{N}.
TOKEN = re.compile("[^\\W_]+(?:['\u2019][^\\W_]+)*")
BLOCK = set("""address article aside blockquote body br caption center dd details div dl dt
 fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr img li main nav ol p pre
 section table tbody td tfoot th thead tr ul""".split())
CLOSE = "\"'\u201d\u2019)]\u00bb*_"
MAX_WORDS = 45          # longer sentences are split at , ; : or a dash
XML_ENT = {"amp", "lt", "gt", "quot", "apos"}

Tok = collections.namedtuple("Tok", "raw doc")


# ---------------------------------------------------------------- epub
def local(n):
    return n.nodeName.split(":")[-1].lower()


def spine_docs(path):
    with zipfile.ZipFile(path, "r") as z:
        c = minidom.parseString(z.read("META-INF/container.xml"))
        opf = [e for e in c.getElementsByTagName("*") if local(e) == "rootfile"][0].getAttribute("full-path")
        d = minidom.parseString(z.read(opf))
        els = d.getElementsByTagName("*")
        man = {e.getAttribute("id"): e.getAttribute("href") for e in els if local(e) == "item"}
        base = posixpath.dirname(opf)
        out = []
        for e in els:
            if local(e) == "itemref":
                p = posixpath.normpath(posixpath.join(base, urllib.parse.unquote(man[e.getAttribute("idref")])))
                out.append((p, z.read(p)))
        return out


def parse_xhtml(data):
    text = data.decode("utf-8-sig")
    named = collections.Counter()

    def fix(m):
        n = m.group(1)
        if n in XML_ENT:
            return m.group(0)
        v = html.unescape(m.group(0))
        if v == m.group(0):
            return m.group(0)
        named[n] += 1
        return "".join("&#%d;" % ord(ch) for ch in v)
    text = re.sub(r"&([A-Za-z][A-Za-z0-9]*);", fix, text)
    return minidom.parseString(text.encode("utf-8")), named


def load_book(path):
    """toks, sentences [(w0,w1)], docs [dict]"""
    toks, sents, docs = [], [], []
    for di, (name, data) in enumerate(spine_docs(path)):
        dom, named = parse_xhtml(data)
        info = dict(name=name, w0=len(toks), heads=[], named=dict(named), cdata=0)
        stream = []                       # ('w', idx) | ('g', text) | ('b',)

        def walk(n, skip=False):
            for c in n.childNodes:
                if c.nodeType == c.TEXT_NODE:
                    last = 0
                    for m in TOKEN.finditer(c.data):
                        if m.start() > last:
                            stream.append(("g", c.data[last:m.start()]))
                        stream.append(("w", len(toks)))
                        toks.append(Tok(m.group(0), di))
                        last = m.end()
                    if last < len(c.data):
                        stream.append(("g", c.data[last:]))
                elif c.nodeType == c.CDATA_SECTION_NODE:
                    info["cdata"] += 1
                elif c.nodeType == c.ELEMENT_NODE:
                    t = local(c)
                    if t in ("script", "style"):
                        continue
                    b = t in BLOCK
                    if b:
                        stream.append(("b",))
                    a = len(toks)
                    walk(c)
                    if re.fullmatch("h[1-6]", t):
                        info["heads"].append((a, len(toks)))
                    if b:
                        stream.append(("b",))
        for body in [e for e in dom.getElementsByTagName("*") if local(e) == "body"][:1]:
            walk(body)
        info["w1"] = len(toks)
        docs.append(info)
        sents.extend(split_sentences(stream, toks))
    return toks, sents, docs


ABBR = {"mr", "mrs", "ms", "dr", "st", "vs", "jr", "sr", "no", "lt", "sgt"}


def split_sentences(stream, toks):
    out, cur, gap = [], [], ""
    soft = set()                          # word indexes after which a soft break is allowed

    def flush():
        nonlocal cur
        if cur:
            out.extend(split_long(cur[0], cur[-1] + 1, soft))
        cur = []

    def judge():
        """gap = punctuation between the previous word and the next one"""
        if not cur or not gap:
            return
        m = re.search(r"[.!?\u2026]+[%s\s]*" % re.escape(CLOSE), gap)
        if m:
            # needs a space, closing quote or dash after it: not 3.5 or www.x.y
            if re.search(r"[.!?\u2026][^\w]*[\s%s\u2014]" % re.escape(CLOSE), gap):
                w = toks[cur[-1]].raw.lower()
                if not (gap.lstrip().startswith(".") and gap.count(".") == 1
                        and (w in ABBR or (len(w) == 1 and w.isalpha() and w != "i"))
                        and not any(q in gap for q in "\u201d\"")):
                    flush()
                    return
        if re.search(r"[,;:\u2014\u2013]", gap):
            soft.add(cur[-1])
    for it in stream:
        if it[0] == "g":
            gap += it[1]
        elif it[0] == "b":
            flush()
            gap = ""
        else:
            judge()
            gap = ""
            cur.append(it[1])
    flush()
    return out


def split_long(a, b, soft):
    if b - a <= MAX_WORDS:
        return [(a, b)]
    cand = [i + 1 for i in range(a + 5, b - 6) if i in soft]
    if not cand:
        return [(a, b)]
    mid = (a + b) / 2
    c = min(cand, key=lambda x: abs(x - mid))
    return split_long(a, c, soft) + split_long(c, b, soft)


# ---------------------------------------------------------------- normalising
ONES = """zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen
 fifteen sixteen seventeen eighteen nineteen""".split()
TENS = ". . twenty thirty forty fifty sixty seventy eighty ninety".split()
ORD = {"one": "first", "two": "second", "three": "third", "five": "fifth", "eight": "eighth",
       "nine": "ninth", "twelve": "twelfth"}
WORDMAP = {"ok": ["okay"], "mr": ["mister"], "mrs": ["missus"], "dr": ["doctor"], "vs": ["versus"],
           "alright": ["all", "right"], "gonna": ["going", "to"], "wanna": ["want", "to"],
           "hp": ["h", "p"], "mp": ["m", "p"], "xp": ["x", "p"], "npc": ["n", "p", "c"],
           "ai": ["a", "i"], "tv": ["t", "v"], "%": ["percent"], "&": ["and"], "+": ["plus"]}


def spell(n):
    if n < 20:
        return [ONES[n]]
    if n < 100:
        return [TENS[n // 10]] + ([ONES[n % 10]] if n % 10 else [])
    if n < 1000:
        return [ONES[n // 100], "hundred"] + (spell(n % 100) if n % 100 else [])
    for v, w in ((10 ** 12, "trillion"), (10 ** 9, "billion"), (10 ** 6, "million"), (1000, "thousand")):
        if n >= v:
            return spell(n // v) + [w] + (spell(n % v) if n % v else [])


def spell_ord(n):
    p = spell(n)
    w = p[-1]
    p[-1] = ORD.get(w) or (w[:-1] + "ieth" if w.endswith("y") else w + "th")
    return p


def norm(raw):
    """one raw token -> list of comparable units"""
    s = raw.lower().replace("\u2019", "'").replace("'", "")
    if s in WORDMAP:
        return WORDMAP[s]
    if s.isascii() and s.isdigit() and len(s) <= 14:
        n = int(s)
        if len(s) == 4 and 1100 <= n <= 2099 and n % 1000 > 9:      # read as a year
            return spell(n // 100) + (spell(n % 100) if n % 100 else ["hundred"])
        return spell(n)
    m = re.fullmatch(r"([0-9]{1,14})(st|nd|rd|th|s)", s)
    if m:
        return spell_ord(int(m[1])) if m[2] != "s" else spell(int(m[1]))
    if re.search("[0-9]", s) and s.isascii():                         # x2, 10k, 3d
        out = []
        for part in re.findall("[0-9]{1,14}|[a-z]+", s):
            out += spell(int(part)) if part.isdigit() else [part]
        return out
    return [s]


SYMB = re.compile("[%&+]|[^\\W_]+(?:['\u2019][^\\W_]+)*")


def book_units(toks):
    units, owner = [], []
    for i, t in enumerate(toks):
        # thousands separators split a number into tokens (1,200): spelling them apart
        # still leaves most units equal, and the token keeps its neighbours' times
        for u in norm(t.raw):
            units.append(u)
            owner.append(i)
    return units, owner


def audio_units(words):
    units, t0, t1 = [], [], []
    for a, b, w in words:
        w = re.sub(r"(?<=\d),(?=\d{3})", "", w)
        us = []
        for p in SYMB.findall(w):
            us += norm(p)
        n = len(us)
        for k, u in enumerate(us):
            units.append(u)
            t0.append(a + (b - a) * k / n)
            t1.append(a + (b - a) * (k + 1) / n)
    return units, t0, t1


# ---------------------------------------------------------------- alignment
def lis(pairs):
    """longest chain increasing in both, pairs sorted by first"""
    tails, idx, prev = [], [], [-1] * len(pairs)
    for i, (_, b) in enumerate(pairs):
        k = bisect.bisect_left(tails, b)
        if k == len(tails):
            tails.append(b); idx.append(i)
        else:
            tails[k] = b; idx[k] = i
        prev[i] = idx[k - 1] if k else -1
    out, i = [], idx[-1] if idx else -1
    while i >= 0:
        out.append(pairs[i]); i = prev[i]
    return out[::-1]


def ngrams_unique(u, lo, hi, n):
    seen = {}
    for i in range(lo, hi - n + 1):
        g = tuple(u[i:i + n])
        seen[g] = -1 if g in seen else i
    return seen


def similar(a, b):
    if a == b:
        return True
    if len(a) < 4 or len(b) < 4 or abs(len(a) - len(b)) > 3:
        return False
    return difflib.SequenceMatcher(None, a, b, False).ratio() >= 0.75


def align_units(A, B):
    """match[i] = j or -1, strictly increasing; fuzzy[i] true when only similar"""
    match, fuzzy = [-1] * len(A), bytearray(len(A))

    def fill(a0, a1, b0, b1, n):
        if a0 >= a1 or b0 >= b1:
            return
        while n >= 1:
            ua, ub = ngrams_unique(A, a0, a1, n), ngrams_unique(B, b0, b1, n)
            pairs = sorted((i, ub[g]) for g, i in ua.items() if i >= 0 and ub.get(g, -1) >= 0)
            # lone common words far off the diagonal are not evidence in a big gap
            if n <= 2 and max(a1 - a0, b1 - b0) > 400:
                pairs = []
            if pairs:
                chain = lis(pairs)
                if n >= 3:
                    chain = drop_outliers(chain)
                if chain:
                    break
            n -= 1 if n <= 3 else 2
        else:
            return small(a0, a1, b0, b1)
        pa, pb = a0, b0
        for i, j in chain:
            if i < pa or j < pb:
                continue
            i2, j2 = i, j
            while i2 > pa and j2 > pb and A[i2 - 1] == B[j2 - 1]:
                i2 -= 1; j2 -= 1
            fill(pa, i2, pb, j2, n if (i2 - pa) < (a1 - a0) else n - 1)
            e, f = i2, j2
            while e < a1 and f < b1 and A[e] == B[f]:
                match[e] = f; e += 1; f += 1
            pa, pb = e, f
        fill(pa, a1, pb, b1, n if (a1 - pa) < (a1 - a0) else n - 1)

    def small(a0, a1, b0, b1):
        la, lb = a1 - a0, b1 - b0
        if la * lb > 250000:
            return
        # global DP: exact 3, similar 2, gaps free
        W = lb + 1
        S = [[0] * W for _ in range(la + 1)]
        for i in range(la - 1, -1, -1):
            r, d, x = S[i], S[i + 1], A[a0 + i]
            for j in range(lb - 1, -1, -1):
                v = d[j] if d[j] >= r[j + 1] else r[j + 1]
                y = B[b0 + j]
                s = 3 if x == y else 2 if similar(x, y) else 0
                if s and d[j + 1] + s > v:
                    v = d[j + 1] + s
                r[j] = v
        i = j = 0
        while i < la and j < lb:
            x, y = A[a0 + i], B[b0 + j]
            s = 3 if x == y else 2 if similar(x, y) else 0
            if s and S[i][j] == S[i + 1][j + 1] + s:
                match[a0 + i] = b0 + j
                fuzzy[a0 + i] = s == 2
                i += 1; j += 1
            elif S[i][j] == S[i + 1][j]:
                i += 1
            else:
                j += 1

    sys.setrecursionlimit(20000)
    fill(0, len(A), 0, len(B), 7)
    return match, fuzzy


def drop_outliers(chain):
    """an isolated anchor whose jump differs wildly from both neighbours is a false hit"""
    if len(chain) < 5:
        return chain
    out = []
    for k, (i, j) in enumerate(chain):
        nb = chain[max(0, k - 2):k] + chain[k + 1:k + 3]
        off = [abs((j - y) - (i - x)) for x, y in nb]
        if min(off) <= 60 + 0.3 * min(abs(i - x) for x, _ in nb):
            out.append((i, j))
    return out


def clean_islands(match):
    """remove short matched runs marooned in long unmatched text (chance hits in ads etc.)"""
    n = len(match)
    good = [0]
    for m in match:
        good.append(good[-1] + (m >= 0))
    kill = []
    for i, m in enumerate(match):
        if m < 0:
            continue
        a, b = max(0, i - 12), min(n, i + 13)
        if good[b] - good[a] < 0.25 * (b - a):
            kill.append(i)
    for i in kill:
        match[i] = -1
    return len(kill)


# ---------------------------------------------------------------- timings
def build(toks, sents, words):
    A, owner = book_units(toks)
    B, bt0, bt1 = audio_units(words)
    match, fuzzy = align_units(A, B)
    killed = clean_islands(match)
    n = len(toks)
    ws, we, bj = [None] * n, [None] * n, [None] * n
    for u, m in enumerate(match):
        if m >= 0:
            w = owner[u]
            if ws[w] is None:
                ws[w] = bt0[m]
                bj[w] = [m, m]
            we[w] = bt1[m]
            bj[w][1] = m
    matched = [s is not None for s in ws]

    # Fill unmatched runs. A run is narrated only if the audio has room for it.
    interp = [False] * n
    i = 0
    while i < n:
        if matched[i]:
            i += 1; continue
        k = i
        while k < n and not matched[k]:
            k += 1
        if i > 0 and k < n:
            a, b, cnt = we[i - 1], ws[k], k - i
            room = b - a
            heard = bj[k][0] - bj[i - 1][1] - 1           # audio units inside the hole
            if cnt <= 3 or (room / cnt >= 0.12 and heard >= 0.3 * cnt):
                room = max(room, 0)
                total = sum(len(toks[x].raw) + 2 for x in range(i, k))
                t = a
                # do not smear text over a long pause or music
                use = min(room, max(cnt * 0.6, 0.5)) if heard < cnt else room
                for x in range(i, k):
                    d = use * (len(toks[x].raw) + 2) / total
                    ws[x], we[x], interp[x] = t, t + d, True
                    t += d
        i = k

    out, prev, n_int, skipped = [], 0.0, 0, 0
    for a, b in sents:
        timed = [x for x in range(a, b) if ws[x] is not None]
        real = sum(matched[a:b])
        if not timed or (real == 0 and len(timed) < b - a) or (real and real < 0.15 * (b - a)):
            skipped += 1
            continue
        if real == 0:
            n_int += 1
        t0 = max(ws[timed[0]], prev)
        t1 = max(we[timed[-1]], t0)
        prev = t0
        out.append(dict(w0=a, w1=b, t0=t0, t1=t1))
    # A few words matched far away from everything else (credits, say) would make the reader jump there.
    groups = []
    for s in out:
        if groups and s["w0"] - groups[-1][-1]["w1"] < 1500:
            groups[-1].append(s)
        else:
            groups.append([s])
    far = [g for g in groups if len(groups) > 1 and sum(x["w1"] - x["w0"] for x in g) < 150]
    if len(far) < len(groups):
        skipped += sum(map(len, far))
        out = [s for g in groups if g not in far for s in g]
    for s, nx in zip(out, out[1:]):
        s["t1"] = max(s["t0"], min(s["t1"], nx["t0"]))
    for s in out:
        s["t0"], s["t1"] = round(s["t0"], 2), round(s["t1"], 2)
    st = dict(matched=matched, interp=interp, n_int=n_int, skipped=skipped, killed=killed,
              fuzzy=sum(fuzzy), match=match, nB=len(B), bt0=bt0, bt1=bt1, ws=ws)
    return out, st


def hms(t):
    t = int(t)
    return "%d:%02d:%02d" % (t // 3600, t // 60 % 60, t % 60)


def report(toks, sents, docs, out, st, duration):
    m = st["matched"]
    n = len(toks)
    narrated = [False] * n
    for s in out:
        for x in range(s["w0"], s["w1"]):
            narrated[x] = True
    nn = max(1, sum(narrated))
    print("words matched: %d of %d = %.1f%% of the book, %.1f%% of narrated text" %
          (sum(m), n, 100 * sum(m) / n, 100 * sum(a and b for a, b in zip(m, narrated)) / nn))
    print("sentences: %d timed, %d of them interpolated, %d left out as not narrated; "
          "%d stray matches dropped, %d fuzzy" % (len(out), st["n_int"], st["skipped"], st["killed"], st["fuzzy"]))
    print("\nper document (index, words, matched, first-last time):")
    start = [s["w0"] for s in out]
    for d, info in enumerate(docs):
        a, b = info["w0"], info["w1"]
        if a == b:
            continue
        lo, hi = bisect.bisect_left(start, a), bisect.bisect_left(start, b)
        span = "%s-%s" % (hms(out[lo]["t0"]), hms(out[hi - 1]["t1"])) if hi > lo else "not narrated"
        r = 100 * sum(m[a:b]) / (b - a)
        print("  %3d %7d %6.1f%%  %s%s" % (d, b - a, r, span, "" if r >= 90 else "  <-- low"))
    print("\nlongest unmatched text spans (words, w0, document, near time):")
    runs, i = [], 0
    while i < n:
        k = i
        while k < n and m[k] == m[i]:
            k += 1
        if not m[i]:
            runs.append((k - i, i))
        i = k
    for c, i in sorted(reverse=True, key=lambda r: r[0], *[runs])[:10]:
        t = next((st["ws"][x] for x in range(i, -1, -1) if m[x]), 0)
        print("  %5d  w%d  doc %d  after %s" % (c, i, toks[i].doc, hms(t)))
    print("\nlongest unmatched audio spans (words, from-to):")
    used = sorted(x for x in st["match"] if x >= 0)
    edges = [-1] + used + [st["nB"]]
    holes = sorted(((b - a - 1, a + 1, b - 1) for a, b in zip(edges, edges[1:]) if b - a > 1), reverse=True)
    for c, a, b in holes[:10]:
        print("  %5d  %s-%s" % (c, hms(st["bt0"][a]), hms(st["bt1"][b])))
    if out:
        g = max(zip(out, out[1:]), key=lambda p: p[1]["t0"] - p[0]["t1"], default=None)
        if g:
            print("\nlongest silence between sentences: %.0f s at %s; audio ends %s" %
                  (g[1]["t0"] - g[0]["t1"], hms(g[0]["t1"]), hms(duration)))


# ---------------------------------------------------------------- self test
def simulate(toks, docs, rng, err):
    """noisy transcript of the book: returns words and the true start of each token"""
    truth, words, t = [None] * len(toks), [], 25.0
    for w in "this is an invented opening credit line that the book does not contain".split():
        words.append((t, t + .3, w)); t += .35
    vocab = [x.raw for x in toks[::37]]
    skip = {d for d, i in enumerate(docs) if i["w1"] - i["w0"] < 150}
    drop_until = -1
    for i, k in enumerate(toks):
        if k.doc in skip or i < drop_until:
            continue
        if rng.random() < 0.00004:                  # narrator skips a stat block
            drop_until = i + rng.randint(15, 60); continue
        d = 0.09 + 0.045 * len(k.raw) * rng.uniform(.7, 1.3)
        truth[i] = t
        r = rng.random()
        u = norm(k.raw)
        if r < err * .3:
            pass                                    # word missed
        elif r < err * .7:
            words.append((t, t + d, rng.choice(vocab)))
        elif r < err:
            s = k.raw
            p = rng.randrange(len(s))
            words.append((t, t + d, s[:p] + rng.choice("aeioutrs") + s[p + 1:]))
        else:
            if k.raw.isdigit() and rng.random() < .5:
                for q, x in enumerate(u):
                    words.append((t + d * q / len(u), t + d * (q + 1) / len(u), x))
            else:
                words.append((t, t + d, k.raw))
        if rng.random() < err * .2:
            words.append((t + d, t + d + .05, rng.choice(vocab)))
        t += d + (rng.uniform(.2, .9) if rng.random() < .08 else .02)
        if rng.random() < 0.00005:
            t += rng.uniform(5, 15)
    return words, truth, t


def selftest(toks, sents, docs):
    for err in (0.03, 0.08, 0.2):
        rng = random.Random(7)
        words, truth, dur = simulate(toks, docs, rng, err)
        t = time.time()
        out, st = build(toks, sents, words)
        el = time.time() - t
        e, bad = [], 0
        got = set()
        for s in out:
            got.add(s["w0"])
            tr = truth[s["w0"]]
            if tr is None:
                bad += all(truth[x] is None for x in range(s["w0"], s["w1"]))
            else:
                e.append(abs(s["t0"] - tr))
        want = [a for a, b in sents if truth[a] is not None]
        miss = sum(a not in got for a in want)
        e.sort()
        q = lambda p: e[min(len(e) - 1, int(p * len(e)))]
        mono = all(x["t0"] <= x["t1"] <= y["t0"] for x, y in zip(out, out[1:]))
        print("error rate %2.0f%%: start error median %.2fs, 95%% %.2fs, 99%% %.2fs, max %.1fs; "
              "over 1s: %d of %d; narrated but missing %d; invented %d; monotonic %s; matched %.1f%%; %.0fs" %
              (err * 100, q(.5), q(.95), q(.99), e[-1], sum(x > 1 for x in e), len(e), miss, bad, mono,
               100 * sum(st["matched"]) / len(toks), el))


def inspect(toks, sents, docs):
    import unicodedata
    ok = all(unicodedata.category(c)[0] in "LN" or c in "'\u2019" for t in toks for c in t.raw)
    print("word count %d, sentences %d, spine documents %d; letters/numbers only: %s" %
          (len(toks), len(sents), len(docs), ok))
    ln = sorted(b - a for a, b in sents)
    print("sentence length median %d, 95%% %d, max %d; index covered without gaps: %s" %
          (ln[len(ln) // 2], ln[int(.95 * len(ln))], ln[-1],
           [x for s in sents for x in range(*s)] == list(range(len(toks)))))
    for d, i in enumerate(docs):
        print("  %3d %-42s words %6d headings %d%s%s" % (d, i["name"][-42:], i["w1"] - i["w0"], len(i["heads"]),
              "  named entities %s" % i["named"] if i["named"] else "", "  CDATA!" if i["cdata"] else ""))


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser()
    ap.add_argument("--epub", required=True)
    ap.add_argument("--words", default=WORDS)
    ap.add_argument("--out", default=OUT)
    ap.add_argument("--duration", type=float, help="audio length in seconds; default: end of last word")
    ap.add_argument("--inspect", action="store_true")
    ap.add_argument("--selftest", action="store_true")
    a = ap.parse_args()
    toks, sents, docs = load_book(a.epub)
    if a.inspect:
        return inspect(toks, sents, docs)
    if a.selftest:
        return selftest(toks, sents, docs)
    words = []
    with open(a.words, encoding="utf-8") as f:
        for line in f:
            if line.strip():
                try:
                    s, e, w = json.loads(line)
                except ValueError:
                    continue                        # half-written last line
                words.append((float(s), float(e), w))
    if not words:
        sys.exit("no words in " + a.words)
    duration = a.duration or words[-1][1]
    out, st = build(toks, sents, words)
    os.makedirs(os.path.dirname(a.out), exist_ok=True)
    tmp = a.out + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(dict(version=1, wordCount=len(toks), duration=round(duration, 2), sentences=out),
                  f, separators=(",", ":"))
    os.replace(tmp, a.out)
    report(toks, sents, docs, out, st, duration)
    print("\nwrote", a.out)


if __name__ == "__main__":
    main()
