"""Works out when each sentence of an ebook is spoken in its audiobook.

  python make_timings.py BOOK.epub AUDIOBOOK.m4b

Both files are only read. The result goes into ../extension/timings.
An interrupted run carries on where it stopped.
"""
import argparse, glob, hashlib, json, os, sys, time, traceback

HERE = os.path.dirname(os.path.abspath(__file__))
for d in glob.glob(os.path.join(sys.prefix, "Lib", "site-packages", "nvidia", "*", "bin")):
    os.add_dll_directory(d)
    os.environ["PATH"] = d + os.pathsep + os.environ["PATH"]
import av
import numpy as np
import align

SR, PIECE, PAD = 16000, 1800.0, 15.0
progress_file, shared_file, state = None, None, {}


def put(path, data, **how):
    """Writes a file in one go, so the reader never sees half of it."""
    for _ in range(50):
        try:
            with open(path + ".new", "w", encoding="utf-8") as f:
                json.dump(data, f, **how)
            os.replace(path + ".new", path)
            return
        except PermissionError:     # being read right now
            time.sleep(0.02)


def progress(stage, **more):
    """Leaves a small status file for the helper, and one next to the timings for the reader."""
    state.update(more, stage=stage, pid=os.getpid(), at=time.time())
    for path in (progress_file, shared_file):
        if path:
            put(path, state)


def load(src, start, end):
    """Mono 16 kHz samples between two times, and the time of the first one."""
    with av.open(src) as c:
        s = c.streams.audio[0]
        rs = av.AudioResampler(format="s16", layout="mono", rate=SR)
        c.seek(int(max(0, start - 2) / s.time_base), stream=s)
        out, first = [], None
        for f in c.decode(s):
            if f.time + f.samples / f.sample_rate <= start:
                continue
            if f.time >= end:
                break
            if first is None:
                first = f.time
            out += [r.to_ndarray().reshape(-1) for r in rs.resample(f)]
        out += [r.to_ndarray().reshape(-1) for r in rs.resample(None)]
    return np.concatenate(out).astype(np.float32) / 32768.0, first


def transcribe(src, total, cache, args, ready):
    words, shared = [], 0
    n, model, t0, heard0, told = int(np.ceil(total / PIECE)), None, time.time(), 0.0, 0.0
    for i in range(n):
        path = os.path.join(cache, f"{i:03d}.jsonl")
        if os.path.exists(path):
            words += read_words(path)
            continue
        if i > shared:      # what is heard so far can already be followed
            ready(words, i * PIECE)
            shared = i
        if model is None:
            progress("model", done=i * PIECE, total=total)
            from faster_whisper import BatchedInferencePipeline, WhisperModel
            model = BatchedInferencePipeline(WhisperModel(args.model, device=args.device, compute_type="default"))
            t0, heard0 = time.time(), i * PIECE
            progress("listening", done=heard0, total=total)
        a, b = i * PIECE, min(total, (i + 1) * PIECE)
        audio, first = load(src, max(0, a - PAD), min(total, b + PAD))
        segs, _ = model.transcribe(audio, language=args.language, batch_size=args.batch, word_timestamps=True, beam_size=1)
        rows = []
        for s in segs:
            rows += [[round(w.start + first, 3), round(w.end + first, 3), w.word.strip()] for w in s.words]
            if time.time() - told > 0.5:
                told, done = time.time(), min(b, max(a, s.end + first))
                rate = (done - heard0) / max(0.1, told - t0)
                left = (total - done) / rate if done - heard0 > 300 else None
                progress("listening", done=done, total=total, left=left)
        with open(path + ".tmp", "w", encoding="utf-8") as f:
            f.writelines(json.dumps(r, ensure_ascii=False) + "\n" for r in rows if a <= (r[0] + r[1]) / 2 < b)
        os.replace(path + ".tmp", path)
        words += read_words(path)
        print(f"heard {i + 1} of {n} parts, {time.time() - t0:.0f} s", flush=True)
    return words


def read_words(path):
    with open(path, encoding="utf-8") as f:
        return [tuple(json.loads(line)) for line in f]


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("epub")
    ap.add_argument("audio")
    ap.add_argument("--out", default=os.path.join(HERE, "..", "extension", "timings"))
    ap.add_argument("--model", default="large-v3-turbo")
    ap.add_argument("--device", default="auto", choices=["auto", "cuda", "cpu"])
    ap.add_argument("--batch", type=int, default=16, help="lower this if the graphics card runs out of memory")
    ap.add_argument("--language", default="en")
    ap.add_argument("--progress", help="status file, used by the reader's button")
    args = ap.parse_args()
    global progress_file, shared_file
    os.makedirs(args.out, exist_ok=True)
    progress_file, shared_file = args.progress, os.path.join(args.out, "progress.json")
    progress("starting", epub=args.epub, audio=args.audio, started=time.time())

    toks, sents, docs = align.load_book(args.epub)
    progress("starting", wordCount=len(toks))
    audio = os.path.abspath(args.audio)
    with av.open(audio) as c:
        total = c.duration / 1e6
        chapters = [dict(title=x["metadata"].get("title", ""), t0=round(float(x["start"] * x["time_base"]), 3),
                         t1=round(float(x["end"] * x["time_base"]), 3)) for x in c.chapters()]
    key = hashlib.sha1(f"{audio}|{os.path.getsize(audio)}|{args.model}|{args.language}".encode()).hexdigest()[:12]
    cache = os.path.join(HERE, "cache", key)
    os.makedirs(cache, exist_ok=True)
    print(f"{len(toks)} words, {total / 3600:.1f} hours of audio, working files in cache/{key}", flush=True)

    target = os.path.join(args.out, f"{len(toks)}.json")
    whole = False           # timings of the whole book are never replaced by unfinished ones
    if os.path.exists(target):
        with open(target, encoding="utf-8") as f:
            whole = not json.load(f).get("partial")

    def save(out, **more):
        put(target, dict(version=1, wordCount=len(toks), duration=round(total, 2), **more, sentences=out, chapters=chapters),
            separators=(",", ":"))
        index = os.path.join(args.out, "index.json")
        books = []
        if os.path.exists(index):
            with open(index, encoding="utf-8") as f:
                books = [b for b in json.load(f) if b["wordCount"] != len(toks)]
        books.append(dict(wordCount=len(toks), epub=os.path.basename(args.epub), audio=audio.replace(os.sep, "/")))
        put(index, books, indent=1, ensure_ascii=False)

    def ready(words, upto):
        if whole or not words:
            return
        try:
            save(align.build(toks, sents, words)[0], partial=True, heardTo=upto)
            state["ready"] = upto
        except Exception:       # only a preview: the finished timings are made from everything
            traceback.print_exc()

    words = transcribe(audio, total, cache, args, ready)
    if not words:
        sys.exit("No speech was found in that audio file.")
    progress("matching", done=total, total=total, left=None)
    out, st = align.build(toks, sents, words)
    align.report(toks, sents, docs, out, st, total)

    save(out)
    timed = sum(s["w1"] - s["w0"] for s in out)
    progress("done", wordCount=len(toks), followed=timed / len(toks), heard=len({m for m in st["match"] if m >= 0}) / max(1, st["nB"]))
    print("\nDone. Open the book again in the reader.")


if __name__ == "__main__":
    try:
        main()
    except (Exception, SystemExit) as e:
        if isinstance(e, SystemExit) and e.code in (None, 0):
            raise
        text = str(e)
        if "out of memory" in text.lower():
            text = "The graphics card ran out of memory. Close games or other heavy programs and try again; it carries on where it stopped."
        progress("error", message=text or type(e).__name__)
        if isinstance(e, SystemExit):
            raise
        traceback.print_exc()
        sys.exit(1)
