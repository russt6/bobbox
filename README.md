# BobBox

A very simple album player for an iPad, made for someone who just wants to pick an album and
press play. No account, no login, no internet needed once it's installed.

**Live app:** https://russt6.github.io/bobbox/

## Using it
- Three columns: **Category → Album → Track**. Tap a track to play it; it continues through
  the album. Big ⏮ ⏯ ⏭ buttons, a time readout, and a **Speaker…** button that opens the
  iPad's own audio output menu (AirPlay / Bluetooth).
- It remembers exactly where you stopped (album, track, position).
- **advanced config** (optionally PIN-protected) is for the helper: add albums (folder import
  or Google Drive sync), end-of-album behaviour, screen-awake, PIN, storage info, and
  **Check for updates**. There is deliberately no way to delete or rename albums on the iPad:
  the music changes only through an import or a sync (removing an album from the Drive
  folder removes it at the next sync).

## Installing on an iPad
1. Open the live URL in Safari, then Share › **Add to Home Screen**.
2. Open BobBox **from the Home Screen icon** (it has its own storage, separate from Safari).
3. advanced config › **Add folder…** and pick a folder laid out as `Category/Album/tracks`
   (a whole library, one category, or one album). The music is copied into BobBox.
4. Optional: lock the iPad to the app with Guided Access, which also fixes the orientation.

After that the app and music work offline; the web server is only needed for updates.

## Google Drive sync (optional)
Lets a helper add albums remotely: put them in a Google Drive folder, then tap
config › **Sync from Google Drive** on the iPad. No Google sign-in on the iPad.

1. **Drive folder:** lay it out as `Category/Album/tracks` and share it as
   *Anyone with the link – Viewer*. Copy the folder link.
2. **API key** (one time, free), at https://console.cloud.google.com :
   - create a project (e.g. "BobBox"),
   - APIs & Services › Library › **Google Drive API** › Enable,
   - APIs & Services › Credentials › Create credentials › **API key**, then edit the key:
     *Application restrictions* › Websites › add `https://russt6.github.io/*`;
     *API restrictions* › Restrict key › Google Drive API. Save and copy the key.
3. On the iPad, config › paste the folder link and the API key › **Sync from Google Drive**.
   To avoid typing, put a file named `bobbox-settings.json` in the folder you import with
   **Add folder…** (or pick it with **Add files…**):
   `{"driveLink": "https://drive.google.com/drive/folders/…", "driveKey": "AIza…"}`
   It may also set `"pin"`, `"endMode"` (`stop` / `loop` / `next`) and `"keepAwake"`.
   Don't put this file in the shared Drive folder.

Sync shows what it will do (add / update / remove, download size) and asks first. It
downloads new and changed albums, removes albums deleted from the Drive folder, and never
touches albums added with "Add folder". Keep BobBox open until it finishes; if it is
interrupted, finished albums are kept and the next sync continues.

Google blocks networks that download many files quickly with only an API key (its
"automated queries" page). Sync therefore paces its downloads and, if blocked, waits 20
minutes and carries on by itself (up to about two hours). For a large first load it is
quicker to copy the music onto the iPad and use **Add folder…**: a later sync recognises
those albums and doesn't download them again.

## Development
Plain HTML/CSS/JS, no build step or dependencies:
`index.html`, `style.css`, `app.js` (UI, playback, IndexedDB storage, import), `id3.js`
(ID3 tag reader), `sw.js` (offline cache), `manifest.webmanifest`, `icons/`
(drawn by `tools/make_icons.py`).

Run locally: `python3 -m http.server` in this folder, then open http://localhost:8000.

**Releasing:** bump `VERSION` in `app.js` *and* `CACHE` in `sw.js` to the same new number,
then push. The iPad picks it up via config › Check for updates, or by itself after a restart or two.
