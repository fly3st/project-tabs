'use strict';

// Cross-device sync of Saved projects through chrome.storage.sync, which
// Chrome copies between the computers signed in to the same Google account
// (when Chrome sync is on with "Extensions" included). No server of ours is
// involved and no extra permission is needed.
//
// The library in storage.local stays the working copy that everything else
// reads and writes. This file mirrors it to storage.sync and merges in what
// other computers wrote. storage.sync is small (about 100 KB in all, 8 KB per
// item, 512 items, 120 writes a minute), so:
//   - each project is stored compactly under its own key ('p:<id>'), split
//     into 'p:<id>~1', '~2' … parts when it's bigger than one item;
//   - removals are recorded as tombstones in one 'deleted' item, so another
//     computer doesn't bring a removed project back;
//   - when everything doesn't fit, the most recently used projects sync and the
//     rest stay on this computer only (the panel says so);
//   - writes are throttled and only changed items are written.
// Loaded by background.js with importScripts, so it shares its globals
// (LIB_KEY, LINKS_KEY, serial).

const SYNC_ON_KEY = 'syncEnabled';     // storage.local: false turns sync off on this computer (default on)
const SYNC_STATUS_KEY = 'syncStatus';  // storage.local: { state: ok|full|error|off, synced, total, localOnly, error, at }
const TOMB_KEY = 'syncDeleted';        // storage.local: { [id]: deletedAt } removals not yet written to sync

const S_ENTRY = 'p:';
const S_DELETED = 'deleted';           // storage.sync: { [id]: deletedAt }
const S_FORMAT = 'v';
const FORMAT = 1;

const SYNC_AREA = chrome.storage.sync;
const ITEM_LIMIT = (SYNC_AREA && SYNC_AREA.QUOTA_BYTES_PER_ITEM) || 8192;
const TOTAL_LIMIT = (SYNC_AREA && SYNC_AREA.QUOTA_BYTES) || 102400;
const MAX_ITEMS = (SYNC_AREA && SYNC_AREA.MAX_ITEMS) || 512;
const HEADROOM = 2048;                 // leave a little room under the total quota
const TAB_TITLE_MAX = 70;              // tab titles are cut short in sync (the URL is what matters)
const URL_MAX = 2000;                  // longer URLs (data: and the like) stay on this computer
const TOMB_MAX_AGE = 90 * 864e5;
const TOMB_MAX = 100;

const COLOR_LIST = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'];
const HOUR = 36e5;

const enc = new TextEncoder();
const byteLen = (s) => enc.encode(s).length;
const itemSize = (key, value) => byteLen(key) + byteLen(JSON.stringify(value));
const updatedAt = (e) => e.updatedAt || e.lastSeen || e.createdAt || 0;

// JSON with sorted keys, to compare what's stored with what we'd write.
function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}

// Most URLs are https; drop that prefix and mark the others with '!'.
const packUrl = (u) => (u.startsWith('https://') ? u.slice(8) : '!' + u);
const unpackUrl = (u) => (u.startsWith('!') ? u.slice(1) : 'https://' + u);

// A library entry as storage.sync items: { 'p:<id>': {...}, 'p:<id>~1': {...} }.
function toItems(e) {
  const key = S_ENTRY + e.id;
  const u = updatedAt(e);
  const head = {
    t: e.title || '',
    c: Math.max(0, COLOR_LIST.indexOf(e.color)),
    a: Math.floor((e.createdAt || 0) / 1000),
    s: Math.floor((e.lastSeen || 0) / HOUR),  // hours: "last open" doesn't need more, and it keeps writes down
    u,
  };
  const limit = ITEM_LIMIT - 64;
  const parts = [[]];
  let size = itemSize(key, { ...head, n: 99, b: [] });
  for (const t of e.tabs || []) {
    if (!t.url || t.url.length > URL_MAX) continue;
    const title = (t.title || '').slice(0, TAB_TITLE_MAX);
    const tab = title ? [packUrl(t.url), title] : [packUrl(t.url)];
    const s = byteLen(JSON.stringify(tab)) + 1;
    if (size + s > limit) {
      parts.push([]);
      size = itemSize(`${key}~99`, { u, b: [] });
    }
    parts[parts.length - 1].push(tab);
    size += s;
  }
  const items = { [key]: parts.length > 1 ? { ...head, n: parts.length, b: parts[0] } : { ...head, b: parts[0] } };
  for (let i = 1; i < parts.length; i++) items[`${key}~${i}`] = { u, b: parts[i] };
  return items;
}

// Everything in storage.sync, as library entries. A project whose parts don't
// all carry the same version is mid-write from another computer; skip it until
// the rest arrives.
function readRemote(all) {
  const entries = new Map();
  for (const [k, v] of Object.entries(all)) {
    if (!k.startsWith(S_ENTRY) || k.includes('~') || !v || !Array.isArray(v.b)) continue;
    const tabs = v.b.slice();
    let complete = true;
    for (let i = 1; i < (v.n || 1); i++) {
      const p = all[`${k}~${i}`];
      if (!p || p.u !== v.u || !Array.isArray(p.b)) { complete = false; break; }
      tabs.push(...p.b);
    }
    if (!complete) continue;
    const id = k.slice(S_ENTRY.length);
    entries.set(id, {
      id,
      title: String(v.t || ''),
      color: COLOR_LIST[v.c] || 'grey',
      createdAt: (v.a || 0) * 1000,
      lastSeen: (v.s || 0) * HOUR,
      updatedAt: v.u || 0,
      tabs: tabs.filter((t) => Array.isArray(t) && t[0]).map(([url, title]) => ({ url: unpackUrl(String(url)), title: String(title || '') })),
    });
  }
  const deleted = all[S_DELETED] && typeof all[S_DELETED] === 'object' ? all[S_DELETED] : {};
  return { entries, deleted };
}

// Keep tombstones bounded: drop old ones, keep the newest TOMB_MAX.
function pruneTombs(map) {
  const cutoff = Date.now() - TOMB_MAX_AGE;
  const kept = Object.entries(map).filter(([, t]) => typeof t === 'number' && t > cutoff)
    .sort((a, b) => b[1] - a[1]).slice(0, TOMB_MAX);
  return Object.fromEntries(kept);
}

async function setSyncStatus(status) {
  const { [SYNC_STATUS_KEY]: old } = await chrome.storage.local.get(SYNC_STATUS_KEY);
  const { at = 0, ...rest } = old || {};
  if (stable(rest) === stable(status) && Date.now() - at < 60e3) return;  // nothing new to show
  await chrome.storage.local.set({ [SYNC_STATUS_KEY]: { ...status, at: Date.now() } });
}

// Called by background.js whenever a project is removed from the library.
async function recordRemoval(id) {
  const { [TOMB_KEY]: tombs = {} } = await chrome.storage.local.get(TOMB_KEY);
  tombs[id] = Date.now();
  await chrome.storage.local.set({ [TOMB_KEY]: pruneTombs(tombs) });
}

// Merge storage.sync into the local library, then write back what changed.
async function cloudSync() {
  const { [SYNC_ON_KEY]: on } = await chrome.storage.local.get(SYNC_ON_KEY);
  if (on === false || !SYNC_AREA) return setSyncStatus({ state: 'off' });

  const [all, loc, ses] = await Promise.all([
    SYNC_AREA.get(null),
    chrome.storage.local.get([LIB_KEY, TOMB_KEY]),
    chrome.storage.session.get(LINKS_KEY),
  ]);
  let lib = loc[LIB_KEY] || [];
  const links = ses[LINKS_KEY] || {};
  const localBefore = JSON.stringify(lib);
  const linksBefore = JSON.stringify(links);
  const remote = readRemote(all);
  const openIds = new Set(Object.values(links));

  const deleted = { ...remote.deleted };
  for (const [id, t] of Object.entries(loc[TOMB_KEY] || {})) deleted[id] = Math.max(deleted[id] || 0, t);

  // 1. Projects removed on another computer. One that's open here stays, and
  //    counts as newer than the removal so it comes back everywhere.
  lib = lib.filter((e) => {
    const d = deleted[e.id];
    if (!d || d < updatedAt(e)) return true;
    if (openIds.has(e.id)) { e.updatedAt = Date.now(); return true; }
    return false;
  });

  // 2. Projects from other computers.
  const byId = new Map(lib.map((e) => [e.id, e]));
  for (const r of remote.entries.values()) {
    if ((deleted[r.id] || 0) >= r.updatedAt) continue;
    let e = byId.get(r.id);
    if (!e) {
      // The first time two computers meet, each has its own copy of the same
      // project under a different id. Match never-synced local projects by name.
      const title = r.title.trim();
      const same = title ? lib.filter((x) => !x.synced && !remote.entries.has(x.id) && (x.title || '').trim() === title) : [];
      e = same.find((x) => x.color === r.color) || same[0];
      if (e) {
        for (const gid of Object.keys(links)) if (links[gid] === e.id) links[gid] = r.id;
        byId.delete(e.id);
        e.id = r.id;
        byId.set(e.id, e);
      }
    }
    if (!e) {
      e = { ...r, synced: true };
      lib.push(e);
      byId.set(e.id, e);
      continue;
    }
    if (r.updatedAt > updatedAt(e)) {
      e.title = r.title;
      e.color = r.color;
      if (r.tabs.length) e.tabs = r.tabs;
      e.updatedAt = r.updatedAt;
    }
    e.lastSeen = Math.max(e.lastSeen || 0, r.lastSeen || 0);
    if (r.createdAt && (!e.createdAt || r.createdAt < e.createdAt)) e.createdAt = r.createdAt;
    e.synced = true;
  }

  // 3. What storage.sync should hold: most recently used projects first, as
  //    many as fit. Every computer orders them the same way.
  const tombs = pruneTombs(deleted);
  for (const e of lib) delete tombs[e.id];
  const want = { [S_FORMAT]: FORMAT, [S_DELETED]: tombs };
  let used = itemSize(S_FORMAT, FORMAT) + itemSize(S_DELETED, tombs);
  let count = 2;
  const inSync = [];
  const localOnly = [];
  const order = [...lib].sort((a, b) =>
    Math.floor((b.lastSeen || 0) / HOUR) - Math.floor((a.lastSeen || 0) / HOUR) || (a.id < b.id ? -1 : 1));
  for (const e of order) {
    const items = toItems(e);
    const keys = Object.keys(items);
    const size = keys.reduce((n, k) => n + itemSize(k, items[k]), 0);
    if (used + size > TOTAL_LIMIT - HEADROOM || count + keys.length > MAX_ITEMS) { localOnly.push(e.id); continue; }
    Object.assign(want, items);
    used += size;
    count += keys.length;
    inSync.push(e);
  }

  // 4. Save locally first: the library is safe whatever happens to the write below.
  if (JSON.stringify(lib) !== localBefore) await chrome.storage.local.set({ [LIB_KEY]: lib });
  if (JSON.stringify(links) !== linksBefore) await chrome.storage.session.set({ [LINKS_KEY]: links });

  const stale = Object.keys(all).filter((k) => !(k in want));
  const changed = {};
  for (const [k, v] of Object.entries(want)) if (stable(all[k]) !== stable(v)) changed[k] = v;
  try {
    if (stale.length) await SYNC_AREA.remove(stale);
    if (Object.keys(changed).length) await SYNC_AREA.set(changed);
  } catch (err) {
    const msg = String((err && err.message) || err);
    await setSyncStatus({ state: 'error', error: msg, synced: 0, total: lib.length, localOnly: [] });
    // Over the write limit: wait it out. Anything else: try again in a while.
    scheduleCloud(/WRITE_OPERATIONS_PER_HOUR/.test(msg) ? 15 * 60e3 : 60e3);
    return;
  }

  // Mark what's now in sync (used to match projects by name only the first time).
  let marked = false;
  for (const e of inSync) if (!e.synced) { e.synced = true; marked = true; }
  if (marked) await chrome.storage.local.set({ [LIB_KEY]: lib });
  if (loc[TOMB_KEY]) await chrome.storage.local.remove(TOMB_KEY);

  await setSyncStatus({
    state: localOnly.length ? 'full' : 'ok',
    synced: inSync.length,
    total: lib.length,
    localOnly,
    usedKB: Math.round(used / 1024),
  });
}

// Throttle: run once things settle, but never put a pending run off further.
let cloudTimer = null;
let cloudDue = 0;
function scheduleCloud(ms = 3000) {
  const due = Date.now() + ms;
  if (cloudTimer && cloudDue <= due) return;
  clearTimeout(cloudTimer);
  cloudDue = due;
  cloudTimer = setTimeout(() => {
    cloudTimer = null;
    serial(cloudSync);
  }, ms);
}

async function setSyncEnabled(on) {
  await chrome.storage.local.set({ [SYNC_ON_KEY]: !!on });
  // Turning it off keeps what's already in sync, so other computers keep their copy.
  await cloudSync();
  return { ok: true };
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync') scheduleCloud(1500);
  // Local edits are batched: busy tab groups change the library often.
  if (area === 'local' && LIB_KEY in changes) scheduleCloud(10e3);
});

scheduleCloud(2000);
