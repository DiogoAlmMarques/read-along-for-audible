# Read Along for Audible

![The audiobook plays in your browser while the reader highlights the sentence you hear](docs/how-it-works.png)

A browser extension that shows your own ebook in a calm, e-reader style page and highlights each sentence as Audible's web player reads it. Pages turn by themselves.

It works in Brave and other Chromium browsers (version 116 or later).

## What it does

- Follows the book playing in Audible's web player, or a local audiobook file
- Paper look with adjustable warmth, plus a dark mode
- Click a sentence to jump the audio there
- Page turning with the mouse wheel, the arrow keys or a click beside the page
- Playback speed and volume control
- Finds the ebooks in the folders you choose, with covers and search
- Makes any of your books follow its audiobook at the press of a button, and follows the part that is ready while the rest loads
- Remembers your page and sync offset for each book
- **Recap**: a "previously on" up to your page, without spoilers (optional, uses Claude, ChatGPT or Gemini)
- **Characters**: who's who up to your page; right-click a name in the text to see who it is (optional, uses Claude, ChatGPT or Gemini)

You need your own DRM-free `.epub` and audiobook file. No books, audio or timings are included.

## Install

1. Download the zip from the [latest release](https://github.com/DiogoAlmMarques/read-along-for-audible/releases/latest) and unzip it.
2. Open `brave://extensions` or `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose the `extension` folder.
4. If you want the reader to find your books, open the extension's **Details** and check that **Allow access to file URLs** is on.
5. Click the extension's icon and add your book folders, or open an `.epub` directly.

## Make a book follow the audio

An ebook doesn't say when each sentence is spoken, so your computer listens to the audiobook file once and works it out. The reader has a button for it.

**Set it up once (Windows):** install [Python](https://www.python.org/downloads/) 3.10 or later, then double-click `setup.bat` in the `tools` folder. It downloads about 1.5 GB and lets the extension start the helper.

**Then, for each book:**

1. Open the book from **Books** and press **Make it follow the audio**.
2. Check that the right audiobook is chosen and press **Start**. A bar shows how far it is and how long is left.
3. Start listening. The book follows as soon as the first half hour of audio is ready, and the bar at the bottom shows how much is loaded. You can close the reader; the work carries on.

The first book also downloads a speech recognition model of about 1.6 GB. An 11.5 hour audiobook took about 6 minutes on a recent NVIDIA card. Without one it works too, but takes much longer. You can stop and carry on later.

At the end the reader tells you how much of the narration it found in your ebook. If that is low, the two are probably different editions. If the highlight runs early or late, use **Line up** in Settings.

On macOS or Linux, run `python3 setup.py` in the `tools` folder instead (not tested yet). To disconnect the helper, run `python setup.py --remove`. You can also make timings without the button:

```
python make_timings.py "BOOK.epub" "AUDIOBOOK.m4b"
```

## Recap and Characters

Both are optional and need your own API key. Pick Claude, ChatGPT or Gemini in the reader and paste a [Claude key](https://platform.claude.com/settings/keys), a [ChatGPT key](https://platform.openai.com/api-keys) or a [Gemini key](https://aistudio.google.com/apikey). Gemini has free keys. For Claude and ChatGPT, a subscription doesn't include one: API credit is bought separately. The reader uses each company's small, cheap model.

- **Recap** gets you back into the story. It is saved for each book, and the reader offers one when you come back after a week.
- **Characters** lists the people you have met so far. Right-click a name in the book to see who it is.

The AI only gets the text before your place in the book, so neither one can see what comes next. After the first time, an update sends only what you have read since, along with the earlier recap or list. They are written by AI, so a detail can be wrong now and then.

## Good to know

- **Audible's page can change.** The extension reads the position from the web player, so an update on their side can break it. The local audiobook option doesn't depend on Audible.
- **Speed:** Audible may put its own speed back. The reader says so, and follows whatever speed Audible uses.
- **Dramatized or abridged audiobooks** match poorly, because the words differ from the ebook.

## Privacy

The extension collects nothing. It only goes online when you ask for a recap or a character list. Then the book's title and the text up to your place go to the company you picked: Anthropic (Claude), OpenAI (ChatGPT) or Google (Gemini). With a free Gemini key, Google may use that text to improve its products. Your keys stay in the extension's storage in your browser, and each is sent only to its own company. If you never use Recap or Characters, nothing is sent.

On Audible's player page it reads the playback position, speed, volume and chapter label, and changes play, pause, position, speed and volume. It doesn't read your account or save any audio.

The helper runs only when you ask for timings. It works on your computer, sends nothing anywhere apart from downloading the speech model, and only this extension can start it.

The browser's file permission covers your whole computer. The extension only reads the book folders you choose and the audiobooks you made timings for.

This project is not affiliated with Audible or Amazon.

## Author

Made by **Diogo Marques**: [github.com/DiogoAlmMarques](https://github.com/DiogoAlmMarques)

## License

[MIT](LICENSE). You can use, change and share it freely.
