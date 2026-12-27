'use strict';
// BobBox — a very simple album player. Plain JS, no dependencies.
// Storage: IndexedDB ('albums' + 'tracks' metadata, 'blobs' for audio files and cover art).
// Settings and the resume point live in localStorage.

const VERSION = '0.2.5';          // keep in step with CACHE in sw.js
const AUDIO_EXT = /\.(mp3|m4a|aac|wav|flac|aiff?)$/i;
const ART_FILE = /^(cover|folder|front|album|albumart)[^/]*\.(jpe?g|png)$/i;
const MIME = { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav',
               flac: 'audio/flac', aif: 'audio/aiff', aiff: 'audio/aiff' };
const TAP_GUARD_MS = 450;         // ignore a second tap this soon after one (accidental double-taps)

const $ = id => document.getElementById(id);
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const cmp = (a, b) => collator.compare(a || '', b || '');
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
const ICON_PLAY = '<svg viewBox="0 0 24 24"><path d="M7 4v16l13-8z"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 24 24"><path d="M6 4h4.5v16H6zM13.5 4H18v16h-4.5z"/></svg>';

// ---------------- settings & resume state ----------------
const SETTINGS_KEY = 'bobbox.settings', STATE_KEY = 'bobbox.state';
function loadJSON(k) { try { return JSON.parse(localStorage.getItem(k)) || null; } catch { return null; } }
const settings = Object.assign({ endMode: 'stop', keepAwake: true, pin: '', defaultCat: 'Unsorted',
                                 driveLink: '', driveKey: '', lastSync: 0 },
                               loadJSON(SETTINGS_KEY));
function saveSettings() { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); }

// ---------------- IndexedDB ----------------
let dbPromise;
function db() {
  return dbPromise ||= new Promise((res, rej) => {
    const r = indexedDB.open('bobbox', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('albums', { keyPath: 'key' });
      d.createObjectStore('tracks', { keyPath: 'id' }).createIndex('album', 'albumKey');
      d.createObjectStore('blobs');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
const reqP = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const txDone = t => new Promise((res, rej) => {
  t.oncomplete = () => res(); t.onerror = t.onabort = () => rej(t.error || new Error('transaction aborted'));
});
async function getAll(store) { return reqP((await db()).transaction(store).objectStore(store).getAll()); }

// ---------------- library (metadata in memory) ----------------
const LIB = { cats: [], albums: new Map(), byCat: new Map(), tracks: new Map() };
const trackOrder = (a, b) => (a.disc || 1) - (b.disc || 1) || (a.trackNo || 1e9) - (b.trackNo || 1e9)
                             || cmp(a.fileName, b.fileName);

async function loadLibrary() {
  const [albums, tracks] = await Promise.all([getAll('albums'), getAll('tracks')]);
  LIB.albums = new Map(albums.map(a => [a.key, a]));
  LIB.tracks = new Map(); LIB.byCat = new Map();
  for (const t of tracks) {
    if (!LIB.albums.has(t.albumKey)) continue;           // orphan from an interrupted import
    if (!LIB.tracks.has(t.albumKey)) LIB.tracks.set(t.albumKey, []);
    LIB.tracks.get(t.albumKey).push(t);
  }
  for (const list of LIB.tracks.values()) list.sort(trackOrder);
  for (const a of albums) {
    if (!LIB.tracks.has(a.key)) continue;
    if (!LIB.byCat.has(a.category)) LIB.byCat.set(a.category, []);
    LIB.byCat.get(a.category).push(a);
  }
  for (const list of LIB.byCat.values()) list.sort((x, y) => cmp(x.artist, y.artist) || cmp(x.album, y.album));
  LIB.cats = [...LIB.byCat.keys()].sort(cmp);
}

// ---------------- object URLs for the browsed and the playing album ----------------
// Kept ready so a tap on a track can call audio.play() synchronously (iOS requires that).
const urls = new Map();                     // albumKey -> Map(trackId | 'art' -> objectURL)
async function ensureUrls(key) {
  if (urls.has(key)) return urls.get(key);
  const list = LIB.tracks.get(key) || [];
  const store = (await db()).transaction('blobs').objectStore('blobs');
  const [blobs, art] = await Promise.all([
    Promise.all(list.map(t => reqP(store.get(t.id)))),
    reqP(store.get('art:' + key)),
  ]);
  if (urls.has(key)) return urls.get(key);  // another call won the race
  const m = new Map();
  list.forEach((t, i) => { if (blobs[i]) m.set(t.id, URL.createObjectURL(blobs[i])); });
  if (art) m.set('art', URL.createObjectURL(art));
  urls.set(key, m);
  return m;
}
function dropUrls(key) {
  const m = urls.get(key); if (!m) return;
  for (const u of m.values()) URL.revokeObjectURL(u);
  urls.delete(key);
}
function pruneUrls() { for (const k of [...urls.keys()]) if (k !== UI.album && k !== P.albumKey) dropUrls(k); }

// ---------------- UI state & rendering ----------------
const UI = { cat: null, album: null };      // what is being browsed
const P = { albumKey: null, idx: -1 };      // what is loaded in the player
const audio = $('audio');

// Each control gets its own guard, so a quick tap on a *different* button still works.
function guarded(fn) {
  let lastTap = 0;
  return e => { const now = Date.now(); if (now - lastTap < TAP_GUARD_MS) return; lastTap = now; fn(e); };
}
function itemIndex(e) { const d = e.target.closest('.item'); return d ? +d.dataset.i : null; }

function fillList(el, items, emptyMsg, build) {
  el.replaceChildren();
  if (!items.length) {
    const d = document.createElement('div'); d.className = 'empty'; d.textContent = emptyMsg; el.append(d); return;
  }
  items.forEach((it, i) => {
    const d = document.createElement('div'); d.className = 'item'; d.dataset.i = i;
    build(d, it, i); el.append(d);
  });
}
function renderLists() {
  fillList($('cats'), LIB.cats, 'No music yet.\nAsk your helper to add albums.', (d, c) => { d.textContent = c; });
  const albums = UI.cat ? LIB.byCat.get(UI.cat) || [] : [];
  fillList($('albums'), albums, UI.cat ? 'No albums here.' : (LIB.cats.length ? 'Pick a category' : ''), (d, a) => {
    const l1 = document.createElement('div'); l1.className = 'l1'; l1.textContent = a.artist;
    const l2 = document.createElement('div'); l2.className = 'l2'; l2.textContent = a.album;
    d.classList.add('two'); d.append(l1, l2);
  });
  const tracks = UI.album ? LIB.tracks.get(UI.album) || [] : [];
  fillList($('tracks'), tracks, UI.cat ? 'Pick an album' : '', (d, t, i) => { d.textContent = `${i + 1}. ${t.title}`; });
  markLists();
}
// Update highlight classes without rebuilding (keeps scroll positions).
function markLists() {
  const playingAlbum = P.albumKey && LIB.albums.get(P.albumKey);
  [...$('cats').children].forEach((d, i) => {
    d.classList.toggle('selected', LIB.cats[i] === UI.cat);
    d.classList.toggle('playing', !!playingAlbum && LIB.cats[i] === playingAlbum.category);
  });
  const albums = UI.cat ? LIB.byCat.get(UI.cat) || [] : [];
  [...$('albums').children].forEach((d, i) => {
    if (!albums[i]) return;
    d.classList.toggle('selected', albums[i].key === UI.album);
    d.classList.toggle('playing', albums[i].key === P.albumKey);
  });
  [...$('tracks').children].forEach((d, i) => {
    const on = UI.album === P.albumKey && i === P.idx;
    d.classList.toggle('selected', on);
    d.classList.toggle('playing', on && !audio.paused);
  });
}
function scrollToSelected() {
  for (const id of ['cats', 'albums', 'tracks']) {
    $(id).querySelector('.selected')?.scrollIntoView({ block: 'center' });
  }
}
function fmtTime(s) {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}
function renderControls() {
  $('pp').innerHTML = audio.paused ? ICON_PLAY : ICON_PAUSE;
  const t = currentTrack(), a = t && LIB.albums.get(P.albumKey);
  $('nowTitle').textContent = t ? t.title : '';
  $('nowSub').textContent = a ? `${a.artist} — ${a.album}` : '';
  renderTime();
}
function renderTime() { $('time').textContent = fmtTime(pendingSeek || audio.currentTime); }

let toastTimer;
function toast(msg, ms = 3500) {
  const el = $('toast'); el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

// ---------------- browsing ----------------
function selectCat(c) {
  if (UI.cat === c) return;
  UI.cat = c; UI.album = null;
  pruneUrls(); renderLists(); $('albums').scrollTop = 0; saveState();
}
function selectAlbum(key) {
  if (UI.album !== key) {
    UI.album = key; ensureUrls(key).catch(console.error); pruneUrls();
    renderLists(); $('tracks').scrollTop = 0; saveState();
  }
}
$('cats').addEventListener('click', guarded(e => { const i = itemIndex(e); if (i != null) selectCat(LIB.cats[i]); }));
$('albums').addEventListener('click', guarded(e => {
  const i = itemIndex(e); const list = LIB.byCat.get(UI.cat) || [];
  if (i != null && list[i]) selectAlbum(list[i].key);
}));
$('tracks').addEventListener('click', guarded(e => {
  const i = itemIndex(e); if (i != null && UI.album) startTrack(UI.album, i);
}));

// ---------------- playback ----------------
let pendingSeek = 0, loadToken = 0;
function currentTrack() { return P.albumKey ? (LIB.tracks.get(P.albumKey) || [])[P.idx] : null; }
function playAudio() {
  const p = audio.play();
  if (p) p.catch(e => { if (e.name !== 'AbortError') { console.warn(e); toast("Couldn't start playing. Tap Play again."); } });
}
function startTrack(key, idx, autoplay = true, pos = 0) {
  const t = (LIB.tracks.get(key) || [])[idx]; if (!t) return;
  P.albumKey = key; P.idx = idx; pendingSeek = pos;
  const tok = ++loadToken;
  const go = m => {
    if (tok !== loadToken) return;
    const u = m.get(t.id);
    if (!u) { toast('This track is missing. Re-add the album in config.'); return; }
    audio.src = u;
    if (autoplay) playAudio();
    updateMediaSession(m.get('art'));
    renderControls();
  };
  const m = urls.get(key);
  if (m) go(m); else ensureUrls(key).then(go).catch(console.error);
  pruneUrls(); saveState(); markLists(); renderControls();
}
function stopPlayback() {
  audio.pause(); audio.removeAttribute('src'); audio.load();
  P.albumKey = null; P.idx = -1; pendingSeek = 0;
  saveState(); markLists(); renderControls(); setWake(false);
}
function togglePlay() {
  if (!P.albumKey) {                         // nothing loaded: play the browsed album from the top
    if (UI.album) startTrack(UI.album, 0);
    return;
  }
  if (audio.paused) playAudio(); else audio.pause();
}
function nextTrack() {
  if (!P.albumKey) return;
  if (P.idx + 1 < (LIB.tracks.get(P.albumKey) || []).length) startTrack(P.albumKey, P.idx + 1);
}
function prevTrack() {
  if (!P.albumKey) return;
  if (audio.currentTime > 3 || P.idx === 0) { audio.currentTime = 0; pendingSeek = 0; renderTime(); }
  else startTrack(P.albumKey, P.idx - 1);
}
function onEnded() {
  const key = P.albumKey, list = LIB.tracks.get(key) || [];
  if (P.idx + 1 < list.length) return startTrack(key, P.idx + 1);
  if (settings.endMode === 'loop') return startTrack(key, 0);
  if (settings.endMode === 'next') {
    const a = LIB.albums.get(key), sibs = LIB.byCat.get(a?.category) || [];
    const j = sibs.findIndex(x => x.key === key);
    if (j >= 0 && j + 1 < sibs.length) {
      const nk = sibs[j + 1].key;
      if (UI.album === key) { UI.album = nk; renderLists(); scrollToSelected(); }
      return startTrack(nk, 0);
    }
  }
  startTrack(key, 0, false);                 // stop, like a record: ready at track 1
}

$('pp').addEventListener('click', guarded(togglePlay));
$('next').addEventListener('click', guarded(nextTrack));
$('prev').addEventListener('click', guarded(prevTrack));

audio.addEventListener('loadedmetadata', () => {
  if (pendingSeek > 0 && pendingSeek < audio.duration) audio.currentTime = pendingSeek;
  pendingSeek = 0;
});
let lastSave = 0;
audio.addEventListener('timeupdate', () => {
  renderTime();
  if (Date.now() - lastSave > 2000) saveState();
});
audio.addEventListener('play', () => { renderControls(); markLists(); setWake(true); setMSState(); });
audio.addEventListener('pause', () => { renderControls(); markLists(); setWake(false); setMSState(); saveState(); });
audio.addEventListener('ended', onEnded);
audio.addEventListener('error', () => {
  if (audio.getAttribute('src')) toast("This track can't be played on this device.");
});

// Speaker: open the iPad's own audio output picker (AirPlay / Bluetooth).
$('output').addEventListener('click', guarded(() => {
  if (typeof audio.webkitShowPlaybackTargetPicker === 'function') {
    try { audio.webkitShowPlaybackTargetPicker(); return; } catch (e) { console.warn(e); }
  }
  toast("Choose a speaker from the iPad's Control Center (swipe down from the top-right corner).", 5000);
}));

// ---------------- resume point ----------------
function saveState() {
  lastSave = Date.now();
  const t = currentTrack();
  localStorage.setItem(STATE_KEY, JSON.stringify({
    cat: UI.cat, album: UI.album,
    trackId: t ? t.id : null,
    pos: t ? (pendingSeek || audio.currentTime || 0) : 0,
  }));
}
window.addEventListener('pagehide', saveState);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') saveState();
  else if (!audio.paused) setWake(true);     // wake locks are dropped when the page is hidden
});

async function restoreState() {
  const s = loadJSON(STATE_KEY) || {};
  if (s.cat && LIB.byCat.has(s.cat)) UI.cat = s.cat;
  if (s.album && LIB.albums.get(s.album)?.category === UI.cat && LIB.tracks.has(s.album)) UI.album = s.album;
  if (s.trackId) {
    for (const [key, list] of LIB.tracks) {
      const idx = list.findIndex(t => t.id === s.trackId);
      if (idx < 0) continue;
      if (!UI.album) { UI.cat = LIB.albums.get(key).category; UI.album = key; }
      await ensureUrls(key);
      startTrack(key, idx, false, s.pos || 0);
      break;
    }
  }
  if (UI.album) ensureUrls(UI.album).catch(console.error);
}

// ---------------- Media Session (lock screen / headphone buttons) ----------------
function updateMediaSession(artUrl) {
  if (!('mediaSession' in navigator)) return;
  const t = currentTrack(), a = t && LIB.albums.get(P.albumKey);
  if (!t) { navigator.mediaSession.metadata = null; return; }
  navigator.mediaSession.metadata = new MediaMetadata({
    title: t.title, artist: a.artist, album: a.album,
    artwork: artUrl ? [{ src: artUrl, sizes: '512x512' }] : [{ src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }],
  });
}
function setMSState() { if ('mediaSession' in navigator) navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing'; }
if ('mediaSession' in navigator) {
  const h = { play: playAudio, pause: () => audio.pause(), previoustrack: prevTrack, nexttrack: nextTrack,
              seekbackward: null, seekforward: null, seekto: null };
  for (const [k, fn] of Object.entries(h)) { try { navigator.mediaSession.setActionHandler(k, fn); } catch { /* unsupported */ } }
}

// ---------------- screen wake lock ----------------
let wakeLock = null;
async function setWake(on) {
  if (!('wakeLock' in navigator)) return;
  try {
    if (on && settings.keepAwake && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if ((!on || !settings.keepAwake) && wakeLock) {
      await wakeLock.release(); wakeLock = null;
    }
  } catch (e) { console.warn('wake lock', e); }
}

// ---------------- screens & PIN ----------------
function show(id) { document.querySelectorAll('.screen').forEach(s => s.classList.toggle('active', s.id === id)); }
$('openConfig').addEventListener('click', guarded(() => { if (settings.pin) openPinPad(); else openConfig(); }));
$('closeConfig').addEventListener('click', () => { show('main'); renderLists(); scrollToSelected(); });

let pinEntry = '';
function openPinPad() { pinEntry = ''; drawPin(); $('pinPad').hidden = false; }
function drawPin() { $('pinDots').textContent = '•'.repeat(pinEntry.length) || ' '; }
$('pinKeys').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const k = b.dataset.k || b.textContent;
  if (k === 'cancel') { $('pinPad').hidden = true; return; }
  if (k === 'del') pinEntry = pinEntry.slice(0, -1);
  else if (pinEntry.length < 8) pinEntry += k;
  drawPin();
  if (pinEntry.length === settings.pin.length) {
    if (pinEntry === settings.pin) { $('pinPad').hidden = true; openConfig(); }
    else {
      const d = $('pinDots'); d.classList.add('bad');
      setTimeout(() => { d.classList.remove('bad'); pinEntry = ''; drawPin(); }, 400);
    }
  }
});

// ---------------- config screen ----------------
function openConfig() {
  $('defaultCat').value = settings.defaultCat;
  $('endMode').value = settings.endMode;
  $('keepAwake').checked = settings.keepAwake;
  $('pinInput').value = settings.pin;
  $('versionInfo').textContent = `Version ${VERSION} installed`;
  $('updateStatus').textContent = '';
  $('driveLink').value = settings.driveLink;
  $('driveKey').value = settings.driveKey;
  if (!busy) driveSay('');
  renderLastSync();
  renderCatOptions(); renderStorage();
  show('config');
}
$('endMode').addEventListener('change', e => { settings.endMode = e.target.value; saveSettings(); });
$('keepAwake').addEventListener('change', e => { settings.keepAwake = e.target.checked; saveSettings(); setWake(!audio.paused); });
$('defaultCat').addEventListener('change', e => { settings.defaultCat = e.target.value.trim() || 'Unsorted'; saveSettings(); });
$('savePin').addEventListener('click', () => {
  const v = $('pinInput').value.trim();
  if (v && !/^\d{1,8}$/.test(v)) { toast('The PIN must be digits only.'); return; }
  settings.pin = v; saveSettings();
  toast(v ? 'PIN saved.' : 'PIN removed. Anyone can open this screen.');
});

// ---------------- app updates ----------------
// The service worker serves the saved copy of the app. This asks the server for a newer
// sw.js; if there is one it installs (fetching fresh app files) and we reload into it.
// Music, settings and the resume point are stored separately and are not touched.
$('checkUpdate').addEventListener('click', guarded(async () => {
  const say = m => { $('updateStatus').textContent = m; };
  const reg = 'serviceWorker' in navigator && await navigator.serviceWorker.getRegistration();
  if (!reg) { say('Updates only work in the installed app (opened from its https:// address).'); return; }
  say('Checking…');
  try {
    // reg.update() doesn't always report a failed network check, so test reachability first.
    const r = await fetch('sw.js?check=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    await reg.update();
  } catch (e) {
    console.warn('update check', e);
    say('Could not reach the update server (no internet?). Nothing was changed.');
    return;
  }
  const sw = reg.installing || reg.waiting;
  if (!sw) { say(`You have the latest version (${VERSION}).`); return; }
  say('Installing the new version…');
  const ok = await new Promise(res => {
    if (sw.state === 'activated') return res(true);
    sw.addEventListener('statechange', () => {
      if (sw.state === 'activated') res(true);
      else if (sw.state === 'redundant') res(false);
    });
  });
  if (!ok) { say('The update failed to install. The current version keeps working.'); return; }
  say('Updated. Restarting…');
  saveState();
  setTimeout(() => location.reload(), 600);
}));

// Suggestions for the "Category for a single album" field. (The library list with its Remove
// buttons was taken out on purpose: music changes only via import or Google Drive sync.)
function renderCatOptions() {
  $('catList').replaceChildren(...LIB.cats.map(c => Object.assign(document.createElement('option'), { value: c })));
}

async function deleteAlbum(key) {
  if (P.albumKey === key) stopPlayback();
  dropUrls(key);
  const d = await db();
  const ids = await reqP(d.transaction('tracks').objectStore('tracks').index('album').getAllKeys(key));
  const t = d.transaction(['albums', 'tracks', 'blobs'], 'readwrite');
  for (const id of ids) { t.objectStore('tracks').delete(id); t.objectStore('blobs').delete(id); }
  t.objectStore('blobs').delete('art:' + key);
  t.objectStore('albums').delete(key);
  await txDone(t);
}

async function afterLibraryChange() {
  await loadLibrary();
  if (UI.cat && !LIB.byCat.has(UI.cat)) { UI.cat = null; UI.album = null; }
  if (UI.album && !LIB.tracks.has(UI.album)) UI.album = null;
  if (UI.album) ensureUrls(UI.album).catch(console.error);
  pruneUrls(); renderLists(); renderCatOptions(); renderStorage(); saveState();
}

async function renderStorage() {
  const el = $('storageInfo');
  if (!navigator.storage?.estimate) { el.textContent = ''; return; }
  const { usage = 0, quota = 0 } = await navigator.storage.estimate();
  const persisted = navigator.storage.persisted ? await navigator.storage.persisted() : false;
  const gb = n => (n / 1e9).toFixed(n < 1e9 ? 2 : 1) + ' GB';
  let nt = 0; for (const l of LIB.tracks.values()) nt += l.length;
  el.textContent = `${LIB.albums.size} albums, ${nt} tracks. Using ${gb(usage)} of about ${gb(quota)} available. ` +
    (persisted ? 'Storage is marked persistent.' : 'Storage is not marked persistent yet (add BobBox to the Home Screen to help).');
}

// ---------------- import (shared by "Add folder/files" and Google Drive sync) ----------------
// An entry is one file: { name, path, get() -> Promise<Blob>, size?, id?, md5? }.
// path is relative and ends with the file name; its last two folders are Category / Album.
const cleanName = n => n.replace(/\.[^.]+$/, '').replace(/^\d{1,3}[\s.\-_]+/, '').trim() || n;
const numFromName = n => { const m = n.match(/^(\d{1,3})(?!\d)/); return m ? +m[1] : undefined; };
const isAudio = n => AUDIO_EXT.test(n) && !n.startsWith('._');
const parentOf = p => p.split('/').slice(0, -1).join('/');
const fmtBytes = n => n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : Math.max(1, Math.round(n / 1e6)) + ' MB';

let busy = false, stopRequested = false;           // one import or sync at a time
function status(msg) { $('importStatus').textContent = msg; }
function setBusy(on) {
  busy = on;
  document.querySelectorAll('.config .btn, #driveSync').forEach(b => b.classList.toggle('disabled', on));
}
function stopError() { const e = new Error('stopped'); e.name = 'StopError'; return e; }

// Group entries into albums: Map key -> { key, cat, folder, items, art }.
// Loose files (no folder) are grouped by their tags, or skipped when allowLoose is false.
async function groupEntries(entries, defCat, allowLoose = true) {
  const artByDir = new Map();
  for (const e of entries) {
    if (ART_FILE.test(e.name) && !artByDir.has(parentOf(e.path))) artByDir.set(parentOf(e.path), e);
  }
  const groups = new Map();
  for (const e of entries) {
    if (!isAudio(e.name)) continue;
    const parts = e.path.split('/').filter(Boolean);
    let cat = defCat, folder;
    if (parts.length >= 3) { cat = parts[parts.length - 3]; folder = parts[parts.length - 2]; }
    else if (parts.length === 2) folder = parts[0];
    else if (allowLoose) {
      e.blob = await e.get(); e.tags = await readTags(e.blob);
      folder = [e.tags.albumArtist || e.tags.artist, e.tags.album].filter(Boolean).join(' - ') || 'Unknown album';
    } else continue;
    const key = cat + '/' + folder;
    if (!groups.has(key)) groups.set(key, { key, cat, folder, items: [], art: artByDir.get(parentOf(e.path)) || null });
    groups.get(key).items.push(e);
  }
  return groups;
}

// Store one album (replacing any album with the same key). The album record is written last,
// so an interrupted album never shows up half-finished.
async function writeAlbum(g, extra, onFile) {
  await deleteAlbum(g.key);
  const d = await db();
  const meta = {}; let pic = null;
  for (const e of g.items) {
    if (stopRequested) throw stopError();
    onFile(e);
    const raw = e.blob || await e.get();
    const tags = e.tags || await readTags(raw);
    e.blob = null; e.tags = null;
    for (const k of ['albumArtist', 'artist', 'album']) if (!meta[k] && tags[k]) meta[k] = tags[k];
    if (!pic && tags.picture) pic = tags.picture;
    const ext = e.name.split('.').pop().toLowerCase();
    const blob = raw.type.startsWith('audio/') ? raw : new Blob([raw], { type: MIME[ext] || 'audio/mpeg' });
    const id = newId();
    const t = d.transaction(['tracks', 'blobs'], 'readwrite');
    t.objectStore('blobs').put(blob, id);
    t.objectStore('tracks').put({
      id, albumKey: g.key, fileName: e.name,
      title: tags.title || cleanName(e.name),
      trackNo: tags.track || numFromName(e.name), disc: tags.disc || 0,
    });
    await txDone(t);
  }
  const m = g.folder.match(/^(.+?)\s+-\s+(.+)$/);   // "Artist - Album" folder names
  const album = {
    key: g.key, category: g.cat, folder: g.folder,
    artist: meta.albumArtist || meta.artist || (m && m[1]) || 'Unknown artist',
    album: meta.album || (m ? m[2] : g.folder),
    added: Date.now(), ...extra,
  };
  const art = pic || (g.art ? await g.art.get() : null);
  const t = d.transaction(['albums', 'blobs'], 'readwrite');
  if (art) t.objectStore('blobs').put(art, 'art:' + g.key);
  t.objectStore('albums').put(album);
  await txDone(t);
}

// A "bobbox-settings.json" file picked along with the music (e.g. put on the iPad over USB)
// fills in the settings, so the Drive link and API key never have to be typed on the iPad.
const SETTINGS_FILE = /^bobbox-settings\.json$/i;
async function applySettingsFile(file) {
  let j;
  try { j = JSON.parse(await file.text()); } catch { return 'bobbox-settings.json could not be read (not valid JSON).'; }
  const got = [];
  if (typeof j.driveLink === 'string' && driveFolderId(j.driveLink)) { settings.driveLink = j.driveLink.trim(); got.push('Google Drive link'); }
  if (typeof j.driveKey === 'string' && /^AIza[\w-]{20,}$/.test(j.driveKey.trim())) { settings.driveKey = j.driveKey.trim(); got.push('API key'); }
  if (typeof j.pin === 'string' && /^\d{0,8}$/.test(j.pin)) { settings.pin = j.pin; got.push('PIN'); }
  if (['stop', 'loop', 'next'].includes(j.endMode)) { settings.endMode = j.endMode; got.push('end-of-album setting'); }
  if (typeof j.keepAwake === 'boolean') { settings.keepAwake = j.keepAwake; got.push('screen-on setting'); }
  if (!got.length) return 'bobbox-settings.json had no usable settings.';
  saveSettings();
  $('driveLink').value = settings.driveLink; $('driveKey').value = settings.driveKey;
  $('pinInput').value = settings.pin; $('endMode').value = settings.endMode; $('keepAwake').checked = settings.keepAwake;
  return `Settings loaded: ${got.join(', ')}.`;
}

async function importFiles(fileList) {
  if (busy) return;
  const files = [...fileList];
  const settingsFile = files.find(f => SETTINGS_FILE.test(f.name));
  const settingsMsg = settingsFile ? await applySettingsFile(settingsFile) : '';
  const entries = files.map(f => ({ name: f.name, path: f.webkitRelativePath || f.name, get: async () => f }));
  if (!entries.some(e => isAudio(e.name))) {
    status(settingsMsg || 'No music files found in that selection.'); return;
  }
  setBusy(true); stopRequested = false;
  try {
    const defCat = settings.defaultCat = $('defaultCat').value.trim() || 'Unsorted';
    saveSettings();
    status('Reading…');
    const groups = await groupEntries(entries, defCat);
    let total = 0, n = 0;
    for (const g of groups.values()) total += g.items.length;
    for (const g of groups.values()) {
      await writeAlbum(g, { source: 'local' }, e => status(`Copying ${++n} of ${total}: ${e.name}`));
    }
    if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
    status(`Added ${groups.size} album${groups.size === 1 ? '' : 's'} (${total} tracks).` + (settingsMsg ? ' ' + settingsMsg : ''));
  } catch (e) {
    console.error(e);
    status(`Import stopped: ${e.message || e}. ` +
           (e.name === 'QuotaExceededError' ? 'The iPad is out of space for BobBox.' : ''));
  } finally {
    await afterLibraryChange();
    setBusy(false);
  }
}
for (const id of ['folderInput', 'filesInput']) {
  $(id).addEventListener('change', async e => { await importFiles(e.target.files); e.target.value = ''; });
}
if (!('webkitdirectory' in document.createElement('input'))) $('folderBtn').hidden = true;

// ---------------- Google Drive sync ----------------
// Mirrors a Google Drive folder shared as "Anyone with the link" (Category / Album / tracks),
// using the Drive API with an API key: no Google sign-in. Albums that came from Drive and are
// no longer there are removed; albums added with "Add folder" are never touched.
const DRIVE_API = 'https://www.googleapis.com/drive/v3/files';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Google blocks networks that download "too fast" with only an API key (its "automated
// queries" page, which Safari reports as a network error). So: pace downloads, and when
// blocked, wait it out and carry on by ourselves. Overridable for tests via window.BOBBOX_TEST.
const DRIVE_PACE = Object.assign({
  gapMs: 4000,                 // minimum time between starting two downloads
  maxGapMs: 30000,             // the gap doubles after each block, up to this
  stallMs: 45000,              // a download that receives nothing for this long is retried
  blockWaitMs: 20 * 60000,     // how long to wait when Google is limiting downloads
  maxBlockWaits: 6,            // give up after this many waits in one sync (~2 hours)
}, window.BOBBOX_TEST || {});
let driveProgress = '';        // "Album 3 of 47 … track 5 of 12", shown above any wait message
function driveSay(msg) { $('driveStatus').textContent = msg; }
function driveNote(extra) { driveSay(driveProgress + (extra ? '\n' + extra : '')); }

function driveFolderId(link) {
  const s = (link || '').trim();
  const m = s.match(/\/folders\/([\w-]{10,})/) || s.match(/[?&]id=([\w-]{10,})/) || s.match(/^([\w-]{10,})$/);
  return m ? m[1] : null;
}
async function driveError(r) {
  let msg = '';
  try { msg = (await r.json()).error.message; } catch { /* not JSON */ }
  const e = new Error(msg || `HTTP ${r.status}`); e.status = r.status; return e;
}
function driveMessage(e) {
  const m = e.message || '';
  if (e instanceof TypeError) return 'Could not reach Google Drive (no internet?)';
  if (/API key not valid/i.test(m)) return "The API key isn't valid. Check it was pasted completely";
  if (/has not been used|is disabled/i.test(m)) return 'The Google Drive API is not enabled in the Google Cloud project of this API key';
  if (/referer|referrer/i.test(m)) return "This API key doesn't allow requests from this app's address (check the key's website restriction)";
  if (e.status === 404) return "Folder or file not found. Is the folder shared as 'Anyone with the link'?";
  if (e.status === 429) return m;
  if (e.status === 403) return 'Google Drive refused access: ' + m;
  if (e.name === 'QuotaExceededError') return 'The iPad is out of space for BobBox';
  return m || String(e);
}
async function driveList(folderId, key) {
  const files = []; let pageToken = '';
  do {
    const q = new URLSearchParams({
      q: `'${folderId}' in parents and trashed = false`, key, pageSize: '1000',
      fields: 'nextPageToken, files(id, name, mimeType, size, md5Checksum)',
      supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
    });
    if (pageToken) q.set('pageToken', pageToken);
    const r = await fetch(`${DRIVE_API}?${q}`);
    if (!r.ok) throw await driveError(r);
    const j = await r.json();
    files.push(...j.files); pageToken = j.nextPageToken;
  } while (pageToken);
  return files;
}
// fetch() a file as a Blob, aborting if no data arrives for DRIVE_PACE.stallMs.
async function fetchBlob(url) {
  const ctl = new AbortController(); let timer;
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => ctl.abort(), DRIVE_PACE.stallMs); };
  arm();
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) throw await driveError(r);
    const reader = r.body.getReader(), parts = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value); arm();
    }
    return new Blob(parts, { type: r.headers.get('content-type') || '' });
  } finally { clearTimeout(timer); }
}
async function waitWithCountdown(ms, why) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (stopRequested) throw stopError();
    driveNote(`${why} Continuing in ${fmtTime((end - Date.now()) / 1000)}. (Tap Stop to give up.)`);
    await sleep(1000);
  }
}
// Is Google answering at all? Listing still works while downloads are blocked, so a
// successful listing means "limited", a failed one means "offline".
async function driveReachable(key) {
  try {
    const q = new URLSearchParams({ q: `'${driveFolderId(settings.driveLink)}' in parents`, pageSize: '1', fields: 'files(id)', key });
    return (await fetch(`${DRIVE_API}?${q}`)).ok;
  } catch { return false; }
}
let lastDownload = 0, gapMs = DRIVE_PACE.gapMs, blockWaits = 0;
async function driveDownload(id, key) {
  const url = `${DRIVE_API}/${id}?alt=media&key=${encodeURIComponent(key)}`;
  for (let attempt = 1; ; attempt++) {
    const wait = lastDownload + gapMs - Date.now();
    if (wait > 0) await sleep(wait);
    if (stopRequested) throw stopError();
    lastDownload = Date.now();
    try {
      return await fetchBlob(url);
    } catch (e) {
      if ([400, 401, 404].includes(e.status)) throw e;           // won't get better by retrying
      if (stopRequested) throw stopError();
      if (attempt < 3) {                                          // a hiccup: quick retries first
        driveNote(`Download problem, retrying (${attempt} of 2)…`);
        await sleep(5000 * attempt);
        continue;
      }
      if (!(await driveReachable(key))) {
        const err = new TypeError('offline'); throw err;          // -> "Could not reach Google Drive"
      }
      if (++blockWaits > DRIVE_PACE.maxBlockWaits) {
        const err = new Error('Google Drive is still limiting downloads from this network. Try again in a few hours');
        err.status = 429; throw err;
      }
      gapMs = Math.min(gapMs * 2, DRIVE_PACE.maxGapMs);           // go slower from now on
      await waitWithCountdown(DRIVE_PACE.blockWaitMs, 'Google Drive is limiting downloads for a while.');
      attempt = 0;
    }
  }
}
async function driveWalk(folderId, key, path, depth, out) {
  if (stopRequested) throw stopError();
  for (const f of await driveList(folderId, key)) {
    const p = path ? `${path}/${f.name}` : f.name;
    if (f.mimeType === FOLDER_MIME) { if (depth < 4) await driveWalk(f.id, key, p, depth + 1, out); }
    else if (isAudio(f.name) || ART_FILE.test(f.name)) {
      out.push({ name: f.name, path: p, id: f.id, md5: f.md5Checksum, size: +f.size || 0,
                 get: () => driveDownload(f.id, key) });
    }
  }
  driveSay(`Looking through the Google Drive folder… ${out.length} files so far`);
  return out;
}
const albumSig = g => [...g.items, ...(g.art ? [g.art] : [])].map(e => `${e.id}:${e.md5 || e.size}`).sort().join(',');

let syncLock = null;                               // keep the screen on while downloading
async function holdScreen(on) {
  try {
    if (on && !syncLock && 'wakeLock' in navigator) syncLock = await navigator.wakeLock.request('screen');
    else if (!on && syncLock) { await syncLock.release(); syncLock = null; }
  } catch { /* not available */ }
}

async function driveSync() {
  if (busy) return;
  const link = $('driveLink').value.trim(), key = $('driveKey').value.trim();
  settings.driveLink = link; settings.driveKey = key; saveSettings();
  const folderId = driveFolderId(link);
  if (!folderId) { driveSay('Paste the link of the shared Google Drive folder first.'); return; }
  if (!key) { driveSay('Paste the Google API key first.'); return; }
  setBusy(true); stopRequested = false; $('driveStop').hidden = false; holdScreen(true);
  gapMs = DRIVE_PACE.gapMs; blockWaits = 0; driveProgress = '';
  let changed = false;
  try {
    driveSay('Looking through the Google Drive folder…');
    const entries = await driveWalk(folderId, key, '', 0, []);
    const groups = await groupEntries(entries, settings.defaultCat, false);
    if (!groups.size) {
      driveSay('No albums found. The Drive folder should contain Category folders, each holding Album folders with the music files.');
      return;
    }
    const add = [], update = [], adopt = [], remove = [];
    for (const g of groups.values()) {
      g.sig = albumSig(g);
      const a = LIB.albums.get(g.key);
      if (!a) add.push(g);
      else if (a.sig === g.sig) continue;
      else if (!a.sig && (LIB.tracks.get(g.key) || []).length === g.items.length) adopt.push(g);  // same album added by hand
      else update.push(g);
    }
    for (const a of LIB.albums.values()) if (a.source === 'drive' && !groups.has(a.key)) remove.push(a);

    for (const g of adopt) {                      // already here: just remember it came from Drive
      const a = { ...LIB.albums.get(g.key), source: 'drive', sig: g.sig };
      const t = (await db()).transaction('albums', 'readwrite'); t.objectStore('albums').put(a); await txDone(t);
    }
    const todo = [...add, ...update];
    if (!todo.length && !remove.length) {
      driveSay(`Up to date: all ${groups.size} albums from Google Drive are on this iPad.`);
      settings.lastSync = Date.now(); saveSettings();
      return;
    }
    const bytes = todo.reduce((s, g) => s + g.items.reduce((t, e) => t + e.size, 0) + (g.art ? g.art.size : 0), 0);
    const plan = [];
    if (add.length) plan.push(`• add ${add.length} new album${add.length === 1 ? '' : 's'}`);
    if (update.length) plan.push(`• update ${update.length} changed album${update.length === 1 ? '' : 's'}`);
    if (remove.length) plan.push(`• remove ${remove.length} album${remove.length === 1 ? '' : 's'} no longer in the Drive folder`);
    if (bytes) plan.push(`• download about ${fmtBytes(bytes)}`);
    if (!confirm(`Google Drive sync will:\n${plan.join('\n')}\n\nKeep BobBox open on this screen until it finishes. Go ahead?`)) {
      driveSay('Sync cancelled. Nothing was changed.');
      return;
    }
    changed = true;
    for (const a of remove) await deleteAlbum(a.key);
    let i = 0;
    for (const g of todo) {
      i++; let n = 0;
      await writeAlbum(g, { source: 'drive', sig: g.sig },
        e => { driveProgress = `Album ${i} of ${todo.length}: ${g.folder}\nDownloading track ${++n} of ${g.items.length}: ${e.name}`; driveNote(''); });
    }
    if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
    settings.lastSync = Date.now(); saveSettings();
    driveSay(`Sync finished: ${plan.filter(l => !l.includes('download')).map(l => l.slice(2)).join(', ')}.`);
  } catch (e) {
    console.error(e);
    driveSay(e.name === 'StopError'
      ? 'Stopped. Albums finished so far are kept; tap Sync again to continue.'
      : `Sync stopped: ${driveMessage(e)}.` + (changed ? ' Albums finished so far are kept; tap Sync again to continue.' : ''));
  } finally {
    await afterLibraryChange();
    setBusy(false); $('driveStop').hidden = true; holdScreen(false);
    renderLastSync();
  }
}
function renderLastSync() {
  $('driveLast').textContent = settings.lastSync
    ? 'Last synced ' + new Date(settings.lastSync).toLocaleString() : 'Not synced yet.';
}
$('driveSync').addEventListener('click', guarded(driveSync));
$('driveStop').addEventListener('click', () => { stopRequested = true; driveNote('Stopping…'); });

// ---------------- desktop testing: drag lists with the mouse (touch scrolls natively) ----------------
document.querySelectorAll('.list').forEach(list => {
  let down = false, startY = 0, startTop = 0, moved = false;
  list.addEventListener('mousedown', e => { down = true; moved = false; startY = e.clientY; startTop = list.scrollTop; });
  window.addEventListener('mousemove', e => {
    if (!down) return; const dy = e.clientY - startY;
    if (Math.abs(dy) > 6) moved = true;
    if (moved) list.scrollTop = startTop - dy;
  });
  window.addEventListener('mouseup', () => { down = false; });
  list.addEventListener('click', e => { if (moved) { e.stopImmediatePropagation(); moved = false; } }, true);
});
document.addEventListener('gesturestart', e => e.preventDefault());   // no pinch-zoom on iPad

// ---------------- start ----------------
(async function init() {
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('sw.js').catch(e => console.warn('service worker', e));
  }
  try {
    await loadLibrary();
    await restoreState();
  } catch (e) {
    console.error(e); toast('Could not open the music library: ' + (e.message || e), 8000);
  }
  renderLists(); renderControls(); scrollToSelected();
})();
