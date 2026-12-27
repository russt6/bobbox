'use strict';
// BobBox — a very simple album player. Plain JS, no dependencies.
// Storage: IndexedDB ('albums' + 'tracks' metadata, 'blobs' for audio files and cover art).
// Settings and the resume point live in localStorage.

const VERSION = '0.1.0';          // keep in step with CACHE in sw.js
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
const settings = Object.assign({ endMode: 'stop', keepAwake: true, pin: '', defaultCat: 'Unsorted' },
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
  renderLibList(); renderStorage();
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

function renderLibList() {
  const el = $('libList'); el.replaceChildren();
  $('catList').replaceChildren(...LIB.cats.map(c => Object.assign(document.createElement('option'), { value: c })));
  if (!LIB.cats.length) { el.innerHTML = '<p class="note">No albums yet.</p>'; return; }
  const row = (cls, label, btnText, data) => {
    const r = document.createElement('div'); r.className = 'row ' + cls;
    const s = document.createElement('span'); s.textContent = label;
    const b = document.createElement('button'); b.className = 'danger'; b.textContent = btnText;
    Object.assign(b.dataset, data);
    r.append(s, b); el.append(r);
  };
  for (const c of LIB.cats) {
    const albums = LIB.byCat.get(c);
    row('cat', `${c} (${albums.length} album${albums.length === 1 ? '' : 's'})`, 'Remove category', { cat: c });
    for (const a of albums) {
      const n = (LIB.tracks.get(a.key) || []).length;
      row('', `${a.artist} — ${a.album}  (${n} track${n === 1 ? '' : 's'})`, 'Remove', { key: a.key });
    }
  }
}
$('libList').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  let keys, what;
  if (b.dataset.cat) { keys = (LIB.byCat.get(b.dataset.cat) || []).map(a => a.key); what = `the whole "${b.dataset.cat}" category (${keys.length} albums)`; }
  else { const a = LIB.albums.get(b.dataset.key); keys = [b.dataset.key]; what = `"${a.artist} — ${a.album}"`; }
  if (!confirm(`Remove ${what} from this iPad?`)) return;
  for (const k of keys) await deleteAlbum(k);
  await afterLibraryChange();
  toast('Removed.');
});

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
  pruneUrls(); renderLists(); renderLibList(); renderStorage(); saveState();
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

// ---------------- import ----------------
const dirOf = f => (f.webkitRelativePath || '').split('/').slice(0, -1).join('/');
const cleanName = n => n.replace(/\.[^.]+$/, '').replace(/^\d{1,3}[\s.\-_]+/, '').trim() || n;
const numFromName = n => { const m = n.match(/^(\d{1,3})(?!\d)/); return m ? +m[1] : undefined; };

let importing = false;
function status(msg) { $('importStatus').textContent = msg; }

async function importFiles(fileList) {
  if (importing) return;
  const files = [...fileList];
  const audioFiles = files.filter(f => AUDIO_EXT.test(f.name) && !f.name.startsWith('._'));
  if (!audioFiles.length) { status('No music files found in that selection.'); return; }
  importing = true;
  document.querySelectorAll('.config .btn').forEach(b => b.style.opacity = .4);
  try {
    const defCat = settings.defaultCat = $('defaultCat').value.trim() || 'Unsorted';
    saveSettings();
    const artByDir = new Map();
    for (const f of files) if (ART_FILE.test(f.name) && !artByDir.has(dirOf(f))) artByDir.set(dirOf(f), f);

    // 1. read tags and group files into albums
    const groups = new Map();
    let n = 0;
    for (const f of audioFiles) {
      status(`Reading tags… ${++n} of ${audioFiles.length}`);
      const tags = await readTags(f);
      const parts = (f.webkitRelativePath || '').split('/').filter(Boolean);
      let cat = defCat, folder;
      if (parts.length >= 3) { cat = parts[parts.length - 3]; folder = parts[parts.length - 2]; }
      else if (parts.length === 2) folder = parts[0];
      else folder = [tags.albumArtist || tags.artist, tags.album].filter(Boolean).join(' - ') || 'Unknown album';
      const key = cat + '/' + folder;
      if (!groups.has(key)) groups.set(key, { key, cat, folder, dir: dirOf(f), items: [] });
      groups.get(key).items.push({ f, tags });
    }

    // 2. copy into the app's storage, one album at a time
    const d = await db();
    let copied = 0;
    for (const g of groups.values()) {
      await deleteAlbum(g.key);                        // re-import replaces
      const first = k => g.items.map(x => x.tags[k]).find(Boolean);
      const m = g.folder.match(/^(.+?)\s+-\s+(.+)$/);   // "Artist - Album" folder names
      const album = {
        key: g.key, category: g.cat, folder: g.folder,
        artist: first('albumArtist') || first('artist') || (m && m[1]) || 'Unknown artist',
        album: first('album') || (m ? m[2] : g.folder),
        added: Date.now(),
      };
      for (const { f, tags } of g.items) {
        status(`Copying ${++copied} of ${audioFiles.length}: ${f.name}`);
        const id = newId();
        const ext = f.name.split('.').pop().toLowerCase();
        const blob = f.type ? f : new Blob([f], { type: MIME[ext] || 'audio/mpeg' });
        const t = d.transaction(['tracks', 'blobs'], 'readwrite');
        t.objectStore('blobs').put(blob, id);
        t.objectStore('tracks').put({
          id, albumKey: g.key, fileName: f.name,
          title: tags.title || cleanName(f.name),
          trackNo: tags.track || numFromName(f.name), disc: tags.disc || 0,
        });
        await txDone(t);
      }
      const art = first('picture') || artByDir.get(g.dir);
      const t = d.transaction(['albums', 'blobs'], 'readwrite');
      if (art) t.objectStore('blobs').put(art, 'art:' + g.key);
      t.objectStore('albums').put(album);                // written last: marks the album complete
      await txDone(t);
    }
    if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
    await afterLibraryChange();
    status(`Added ${groups.size} album${groups.size === 1 ? '' : 's'} (${audioFiles.length} tracks).`);
  } catch (e) {
    console.error(e);
    status(`Import stopped: ${e.message || e}. ` +
           (e.name === 'QuotaExceededError' ? 'The iPad is out of space for BobBox.' : ''));
    await afterLibraryChange();
  } finally {
    importing = false;
    document.querySelectorAll('.config .btn').forEach(b => b.style.opacity = '');
  }
}
for (const id of ['folderInput', 'filesInput']) {
  $(id).addEventListener('change', async e => { await importFiles(e.target.files); e.target.value = ''; });
}
if (!('webkitdirectory' in document.createElement('input'))) $('folderBtn').hidden = true;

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
