# Read Along for Audible

![The audiobook plays in your browser while the reader highlights the sentence you hear](docs/how-it-works.png)

A browser extension that shows your own ebook in a calm, e-reader style page and highlights each sentence as Audible's web player reads it. Pages turn by themselves.

It works in Brave and other Chromium browsers (version 116 or later).

## What it does

- Follows the book playing in Audible's web player, or a local audiobook file
- Paper look with adjustable warmth, plus a dark mode
- Click a sentence to jump the audio there
- Page turning with the mouse wheel, the arrow keys or a click beside the page
- Playback speed control
- Finds the ebooks in the folders you choose, with covers and search
- Remembers your page and sync offset for each book
- **Recap**: a "previously on" up to your page, without spoilers (optional, uses Claude or ChatGPT)
- **Characters**: who's who up to your page; right-click a name in the text to see who it is (optional, uses Claude or ChatGPT)

You need your own DRM-free `.epub` and audiobook file. No books, audio or timings are included.

## Install

1. Download the zip from the [latest release](https://github.com/DiogoAlmMarques/read-along-for-audible/releases/latest) and unzip it.
2. Open `brave://extensions` or `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose the `extension` folder.
4. If you want the reader to find your books, open the extension's **Details** and check that **Allow access to file URLs** is on.
5. Click the extension's icon and add your book folders, or open an `.epub` directly.

## Make a book follow the audio

An ebook doesn't say when each sentence is spoken, so this has to be worked out once per book from an audiobook file. You need Python 3.10 or later. An NVIDIA graphics card makes it much faster.

```
cd tools
python -m venv venv
venv\Scripts\activate
pip install -r requirements.txt
python make_timings.py "BOOK.epub" "AUDIOBOOK.m4b"
```

On macOS or Linux, activate with `source venv/bin/activate`. The first run downloads a speech recognition model of about 1.6 GB. A 13.5 hour book took about 7 minutes on a recent NVIDIA card.

The report at the end shows how much of the text was matched. If it is low, the ebook and audiobook are probably different editions.

Then open the book in the reader, press play in Audible, and it follows. If the highlight runs early or late, use **Line up** in Settings.

## Recap and Characters

Both are optional and need your own API key for Claude or ChatGPT. Get a [Claude key](https://platform.claude.com/settings/keys) or a [ChatGPT key](https://platform.openai.com/api-keys), then paste it in the reader's Settings. A Claude or ChatGPT subscription doesn't include one: API credit is bought separately, and the reader uses each company's small, cheap model.

- **Recap** gets you back into the story. It is saved for each book, and the reader offers one when you come back after a week.
- **Characters** lists the people you have met so far. Right-click a name in the book to see who it is.

The AI only gets the text before your place in the book, so neither one can see what comes next. After the first time, an update sends only what you have read since, along with the earlier recap or list. They are written by AI, so a detail can be wrong now and then.

## Good to know

- **Audible's page can change.** The extension reads the position from the web player, so an update on their side can break it. The local audiobook option doesn't depend on Audible.
- **Speed:** Audible may put its own speed back. The reader says so, and follows whatever speed Audible uses.
- **Dramatized or abridged audiobooks** match poorly, because the words differ from the ebook.

## Privacy

The extension collects nothing. It only goes online when you ask for a recap or a character list. Then the book's title and the text up to your place go to Anthropic (Claude) or OpenAI (ChatGPT), whichever your key is for. Your key stays in the extension's storage in your browser and is sent only to that company. If you never use Recap or Characters, nothing is sent.

On Audible's player page it reads the playback position, speed and chapter label, and presses play, pause, jump and speed. It doesn't read your account or save any audio.

The browser's file permission covers your whole computer. The extension only reads the book folders you choose and the audiobooks you made timings for.

This project is not affiliated with Audible or Amazon.

## Author

Made by **Diogo Marques**: [github.com/DiogoAlmMarques](https://github.com/DiogoAlmMarques)

## License

[MIT](LICENSE). You can use, change and share it freely.
