"""Lets the reader's button start make_timings.py. The browser runs this only while the reader asks for it.

It takes four orders from the extension and nothing else: start, status, cancel and hello.
"""
import json, os, struct, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(HERE, "cache")
STATUS, LOG = os.path.join(CACHE, "status.json"), os.path.join(CACHE, "log.txt")
FINAL = ("done", "error", "none", "cancelled")


def alive(pid):
    if os.name != "nt":
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False
    import ctypes
    k = ctypes.windll.kernel32
    h = k.OpenProcess(0x1000, False, pid)
    if not h:
        return False
    code = ctypes.c_ulong()
    k.GetExitCodeProcess(h, ctypes.byref(code))
    k.CloseHandle(h)
    return code.value == 259


def write(s):
    os.makedirs(CACHE, exist_ok=True)
    s["at"] = time.time()
    for path in (STATUS, os.path.join(timings_folder(), "progress.json")):      # the reader looks at the second one
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path + ".host", "w", encoding="utf-8") as f:
            json.dump(s, f)
        for _ in range(50):
            try:
                os.replace(path + ".host", path)
                break
            except PermissionError:     # being read right now
                time.sleep(0.02)


def timings_folder():
    with open(os.path.join(HERE, "host.json"), encoding="utf-8") as f:
        return os.path.join(json.load(f)["extension"], "timings")


def status():
    for _ in range(20):
        try:
            with open(STATUS, encoding="utf-8") as f:
                s = json.load(f)
            break
        except FileNotFoundError:
            return {"stage": "none"}
        except (PermissionError, ValueError):
            time.sleep(0.02)
    else:
        return {"stage": "none"}
    if s["stage"] not in FINAL:
        pid = s.get("pid")
        if (pid and not alive(pid)) or (not pid and time.time() - s.get("started", 0) > 60):
            s = {**s, "stage": "error", "message": "It stopped before it was finished. Start it again and it carries on from there."}
    return s


def start(m):
    s = status()
    if s["stage"] not in FINAL:
        return {**s, "busy": True}
    epub, audio = str(m.get("epub", "")), str(m.get("audio", ""))
    if not (epub.lower().endswith(".epub") and os.path.isfile(epub)):
        return {"stage": "error", "message": "The ebook file could not be found."}
    if not (audio.lower().endswith((".m4b", ".m4a", ".mp3")) and os.path.isfile(audio)):
        return {"stage": "error", "message": "The audiobook file could not be found."}
    out = timings_folder()
    write({"stage": "starting", "epub": epub, "audio": audio, "started": time.time()})
    cmd = [sys.executable, "-u", os.path.join(HERE, "make_timings.py"), epub, audio, "--out", out, "--progress", STATUS]
    env = {**os.environ, "PYTHONIOENCODING": "utf-8"}
    with open(LOG, "w", encoding="utf-8") as log:
        opts = dict(stdin=subprocess.DEVNULL, stdout=log, stderr=log, cwd=HERE, env=env)
        if os.name == "nt":     # keeps going when the reader or the browser is closed
            quiet = subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP
            try:
                subprocess.Popen(cmd, creationflags=quiet | subprocess.CREATE_BREAKAWAY_FROM_JOB, **opts)
            except OSError:
                subprocess.Popen(cmd, creationflags=quiet, **opts)
        else:
            subprocess.Popen(cmd, start_new_session=True, **opts)
    return status()


def cancel():
    s = status()
    if s["stage"] not in FINAL and s.get("pid"):
        try:
            os.kill(s["pid"], 15)
        except OSError:
            pass
        time.sleep(0.3)
        s = {**s, "stage": "cancelled"}
        write(s)
    return s


def main():
    if os.name == "nt":
        import msvcrt
        msvcrt.setmode(0, os.O_BINARY)
        msvcrt.setmode(1, os.O_BINARY)
    while True:
        head = sys.stdin.buffer.read(4)
        if len(head) < 4:
            return
        m = json.loads(sys.stdin.buffer.read(struct.unpack("=I", head)[0]))
        try:
            order = m.get("order")
            r = start(m) if order == "start" else cancel() if order == "cancel" else status()
        except Exception as e:
            r = {"stage": "error", "message": f"{type(e).__name__}: {e}"}
        data = json.dumps(r).encode()
        sys.stdout.buffer.write(struct.pack("=I", len(data)) + data)
        sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
