'use strict';
// Minimal ID3 tag reader (ID3v2.2 / 2.3 / 2.4, with ID3v1 fallback).
// readTags(file) -> { title, artist, albumArtist, album, track, disc, picture: Blob }
// Any field may be missing. Never throws for bad tags; returns what it could read.

async function readTags(file) {
  const tags = {};
  try { Object.assign(tags, await readId3v2(file)); } catch (e) { console.warn('ID3v2', file.name, e); }
  if (!tags.title || !tags.artist || !tags.album) {
    try {
      const v1 = await readId3v1(file);
      for (const k in v1) if (!tags[k] && v1[k]) tags[k] = v1[k];
    } catch (e) { /* ignore */ }
  }
  return tags;
}

async function readId3v2(file) {
  const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
  if (head.length < 10 || head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return {};
  const ver = head[3], flags = head[5];
  if (ver < 2 || ver > 4) return {};
  const size = syncsafe(head, 6);
  let data = new Uint8Array(await file.slice(10, 10 + size).arrayBuffer());
  if ((flags & 0x80) && ver < 4) data = unsync(data);

  let pos = 0;
  if ((flags & 0x40) && ver >= 3) pos = ver === 4 ? syncsafe(data, 0) : be32(data, 0) + 4;

  const out = {};
  let pic = null;
  const idLen = ver === 2 ? 3 : 4, hdrLen = ver === 2 ? 6 : 10;
  while (pos + hdrLen <= data.length) {
    const id = String.fromCharCode(...data.subarray(pos, pos + idLen));
    if (!/^[A-Z0-9]+$/.test(id)) break;               // reached padding
    const fsize = ver === 2 ? (data[pos + 3] << 16 | data[pos + 4] << 8 | data[pos + 5])
                : ver === 4 ? syncsafe(data, pos + 4) : be32(data, pos + 4);
    const fmt = ver >= 3 ? data[pos + 9] : 0;
    pos += hdrLen;
    if (fsize <= 0 || pos + fsize > data.length) break;
    let body = data.subarray(pos, pos + fsize);
    pos += fsize;
    if (ver === 3 && (fmt & 0xC0)) continue;           // compressed / encrypted
    if (ver === 4) {
      if (fmt & 0x0C) continue;                        // compressed / encrypted
      if (fmt & 0x01) body = body.subarray(4);         // data length indicator
      if (fmt & 0x02) body = unsync(body);
    }
    switch (id) {
      case 'TIT2': case 'TT2': out.title = text(body); break;
      case 'TPE1': case 'TP1': out.artist = text(body); break;
      case 'TPE2': case 'TP2': out.albumArtist = text(body); break;
      case 'TALB': case 'TAL': out.album = text(body); break;
      case 'TRCK': case 'TRK': out.track = parseInt(text(body), 10) || undefined; break;
      case 'TPOS': case 'TPA': out.disc = parseInt(text(body), 10) || undefined; break;
      case 'APIC': case 'PIC': {
        const p = picture(body, ver === 2);
        if (p && p.data.length && (!pic || (p.type === 3 && pic.type !== 3))) pic = p;
        break;
      }
    }
  }
  if (pic) out.picture = new Blob([pic.data], { type: pic.mime });
  return out;
}

async function readId3v1(file) {
  if (file.size < 128) return {};
  const b = new Uint8Array(await file.slice(file.size - 128).arrayBuffer());
  if (b[0] !== 0x54 || b[1] !== 0x41 || b[2] !== 0x47) return {};   // "TAG"
  const str = (s, e) => latin1(b.subarray(s, e)).replace(/\0.*$/s, '').trim();
  const out = { title: str(3, 33), artist: str(33, 63), album: str(63, 93) };
  if (b[125] === 0 && b[126]) out.track = b[126];
  return out;
}

function syncsafe(b, i) { return (b[i] & 0x7f) << 21 | (b[i + 1] & 0x7f) << 14 | (b[i + 2] & 0x7f) << 7 | (b[i + 3] & 0x7f); }
function be32(b, i) { return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0; }
function unsync(b) {
  const out = new Uint8Array(b.length); let j = 0;
  for (let i = 0; i < b.length; i++) { out[j++] = b[i]; if (b[i] === 0xff && b[i + 1] === 0x00) i++; }
  return out.subarray(0, j);
}
function latin1(b) { let s = ''; for (const c of b) s += String.fromCharCode(c); return s; }

function decode(b, enc) {
  if (enc === 0) return latin1(b);
  if (enc === 3) return new TextDecoder('utf-8').decode(b);
  if (enc === 2) return new TextDecoder('utf-16be').decode(b);
  // enc 1: UTF-16 with BOM
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2));
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2));
  return new TextDecoder('utf-16le').decode(b);
}
function text(body) {
  if (!body.length) return '';
  return decode(body.subarray(1), body[0]).split('\0').filter(Boolean)[0]?.trim() || '';
}
function picture(b, v22) {
  const enc = b[0]; let p, mime;
  if (v22) {
    const fmt = latin1(b.subarray(1, 4)).toLowerCase();
    mime = fmt === 'png' ? 'image/png' : 'image/jpeg'; p = 4;
  } else {
    const e = b.indexOf(0, 1); if (e < 0) return null;
    mime = latin1(b.subarray(1, e)).toLowerCase() || 'image/jpeg';
    if (!mime.includes('/')) mime = 'image/' + (mime === 'jpg' ? 'jpeg' : mime);
    p = e + 1;
  }
  const type = b[p++];
  if (enc === 1 || enc === 2) { while (p + 1 < b.length && !(b[p] === 0 && b[p + 1] === 0)) p += 2; p += 2; }
  else { while (p < b.length && b[p] !== 0) p++; p++; }
  return { type, mime, data: b.slice(p) };
}
