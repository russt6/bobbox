# BobBox

A very simple album player for an iPad, made for someone who just wants to pick an album and
press play. No account, no login, no internet needed once it's installed.

**Live app:** https://russt6.github.io/bobbox/

## Using it
- Three columns: **Category → Album → Track**. Tap a track to play it; it continues through
  the album. Big ⏮ ⏯ ⏭ buttons, a time readout, and a **Speaker…** button that opens the
  iPad's own audio output menu (AirPlay / Bluetooth).
- It remembers exactly where you stopped (album, track, position).
- **advanced config** (optionally PIN-protected) is for the helper: add or remove albums,
  end-of-album behaviour, screen-awake, PIN, storage info, and **Check for updates**.

## Installing on an iPad
1. Open the live URL in Safari, then Share › **Add to Home Screen**.
2. Open BobBox **from the Home Screen icon** (it has its own storage, separate from Safari).
3. advanced config › **Add folder…** and pick a folder laid out as `Category/Album/tracks`
   (a whole library, one category, or one album). The music is copied into BobBox.
4. Optional: lock the iPad to the app with Guided Access, which also fixes the orientation.

After that the app and music work offline; the web server is only needed for updates.

## Development
Plain HTML/CSS/JS, no build step or dependencies:
`index.html`, `style.css`, `app.js` (UI, playback, IndexedDB storage, import), `id3.js`
(ID3 tag reader), `sw.js` (offline cache), `manifest.webmanifest`, `icons/`
(drawn by `tools/make_icons.py`).

Run locally: `python3 -m http.server` in this folder, then open http://localhost:8000.

**Releasing:** bump `VERSION` in `app.js` *and* `CACHE` in `sw.js` to the same new number,
then push. The iPad picks it up via config › Check for updates, or by itself after a restart or two.
