"""One-time setup for the reader's "Make it follow the audio" button.

  python setup.py              installs what is needed and lets the extension start the helper
  python setup.py --remove     undoes the second part

On Windows, double-click setup.bat instead. Run it again if you move the folder.
"""
import argparse, hashlib, json, os, subprocess, sys, venv

NAME = "read_along_for_audible"
HERE = os.path.dirname(os.path.abspath(__file__))
WIN = os.name == "nt"
BROWSERS_WIN = [r"Software\Google\Chrome", r"Software\BraveSoftware\Brave-Browser", r"Software\Microsoft\Edge", r"Software\Chromium"]
HOME = os.path.expanduser("~")
BROWSERS = [os.path.join(HOME, "Library/Application Support", b) for b in ("Google/Chrome", "BraveSoftware/Brave-Browser", "Microsoft Edge", "Chromium")] \
    if sys.platform == "darwin" else [os.path.join(HOME, ".config", b) for b in ("google-chrome", "BraveSoftware/Brave-Browser", "microsoft-edge", "chromium")]


def id_from_path(folder):
    """The browser gives an unpacked extension an id made from its folder."""
    if WIN:
        folder = folder[0].upper() + folder[1:]
    h = hashlib.sha256(folder.encode("utf-16-le" if WIN else "utf-8")).hexdigest()[:32]
    return "".join(chr(ord("a") + int(c, 16)) for c in h)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--extension", default=os.path.join(HERE, "..", "extension"), help="the folder you loaded in the browser")
    ap.add_argument("--id", action="append", default=[], help="the extension's id, if the browser shows a different one")
    ap.add_argument("--remove", action="store_true")
    a = ap.parse_args()
    manifest = os.path.join(HERE, NAME + ".json")
    if a.remove:
        if WIN:
            import winreg
            for b in BROWSERS_WIN:
                try:
                    winreg.DeleteKey(winreg.HKEY_CURRENT_USER, b + "\\NativeMessagingHosts\\" + NAME)
                except FileNotFoundError:
                    pass
        for p in [manifest] + [os.path.join(b, "NativeMessagingHosts", NAME + ".json") for b in ([] if WIN else BROWSERS)]:
            if os.path.exists(p):
                os.remove(p)
        print("Removed. The extension can no longer start the helper.")
        return
    ext = os.path.realpath(a.extension)
    if not os.path.isfile(os.path.join(ext, "manifest.json")):
        sys.exit("The extension folder was not found: " + ext)

    env = os.path.join(HERE, "venv")
    py = os.path.join(env, "Scripts" if WIN else "bin", "python.exe" if WIN else "python")
    if not os.path.exists(py):
        print("Preparing Python (step 1 of 3)", flush=True)
        venv.create(env, with_pip=True)
    print("Installing speech recognition, about 1.5 GB the first time (step 2 of 3)", flush=True)
    subprocess.run([py, "-m", "pip", "install", "--disable-pip-version-check", "-q", "-r", os.path.join(HERE, "requirements.txt")], check=True)

    print("Connecting the extension (step 3 of 3)", flush=True)
    with open(os.path.join(HERE, "host.json"), "w", encoding="utf-8") as f:
        json.dump({"extension": ext}, f)
    host = os.path.join(HERE, "host.bat" if WIN else "host.sh")
    with open(host, "w", encoding="utf-8", newline="\r\n" if WIN else "\n") as f:
        f.write('@echo off\n"%~dp0venv\\Scripts\\python.exe" -u "%~dp0host.py"\n' if WIN
                else '#!/bin/sh\nexec "$(dirname "$0")/venv/bin/python" -u "$(dirname "$0")/host.py"\n')
    if not WIN:
        os.chmod(host, 0o755)
    ids = a.id or [id_from_path(ext)]
    data = {"name": NAME, "description": "Makes timings for Read Along for Audible", "path": host, "type": "stdio",
            "allowed_origins": [f"chrome-extension://{i}/" for i in ids]}
    with open(manifest, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=1)
    if WIN:
        import winreg
        for b in BROWSERS_WIN:
            with winreg.CreateKey(winreg.HKEY_CURRENT_USER, b + "\\NativeMessagingHosts\\" + NAME) as k:
                winreg.SetValueEx(k, "", 0, winreg.REG_SZ, manifest)
    else:
        for b in BROWSERS:
            if os.path.isdir(b):
                os.makedirs(os.path.join(b, "NativeMessagingHosts"), exist_ok=True)
                with open(os.path.join(b, "NativeMessagingHosts", NAME + ".json"), "w", encoding="utf-8") as f:
                    json.dump(data, f, indent=1)
    print("Done. Extension id: " + ", ".join(ids) + "\nGo back to the reader and press the button again.")


if __name__ == "__main__":
    main()
