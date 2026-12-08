'use strict';

const COLORS = {
  grey: '#5f6368', blue: '#1a73e8', red: '#d93025', yellow: '#f9ab00', green: '#1e8e3e',
  pink: '#d01884', purple: '#9334e6', cyan: '#007b83', orange: '#fa903e',
};

const ICONS = {
  caret: '<path d="M9 6l6 6-6 6"/>',
  focus: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/>',
  collapse: '<path d="M7 4l5 5 5-5M7 20l5-5 5 5"/>',
  expand: '<path d="M7 9l5-5 5 5M7 15l5 5 5-5"/>',
  archive: '<path d="M3 4h18v5H3zM5 9v11h14V9M10 13h4"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  restore: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
  ungroup: '<path d="M14 4h6v6M20 4l-8 8"/><path d="M10 5H5v14h14v-5"/>',
  pencil: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13 7l4 4"/>',
};

const state = {
  query: '',
  expanded: new Set(),   // 'g<id>' for open groups, 's<id>' for saved entries, 'sec:<name>' for sections
  editing: false,
  dragTab: null,         // the open tab being dragged, while a drag is in progress
  renameGroupId: null,   // a group just made by dragging; its name field opens on the next render
};
let firstMatch = null;

const $ = (s) => document.querySelector(s);

// ---------- DOM helpers ----------
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

function icon(name, cls = '') {
  const span = document.createElement('span');
  span.innerHTML = `<svg viewBox="0 0 24 24" class="${cls}">${ICONS[name]}</svg>`;
  return span.firstElementChild;
}

function iconBtn(name, title, onClick, cls = '') {
  const b = h('button', { class: `ibtn ${cls}`, title, 'aria-label': title });
  b.append(icon(name));
  b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
  return b;
}

function textBtn(label, title, onClick) {
  return h('button', { class: 'ibtn text', title, onclick: (e) => { e.stopPropagation(); onClick(); } }, label);
}

function highlight(text, q) {
  const span = h('span', { class: 'title', title: text });
  if (!q) { span.textContent = text; return span; }
  const lower = text.toLowerCase();
  let i = 0;
  for (;;) {
    const j = lower.indexOf(q, i);
    if (j < 0) { span.append(text.slice(i)); break; }
    span.append(text.slice(i, j), h('mark', {}, text.slice(j, j + q.length)));
    i = j + q.length;
  }
  return span;
}

function favicon(url) {
  const u = new URL(chrome.runtime.getURL('/_favicon/'));
  u.searchParams.set('pageUrl', url || 'about:blank');
  u.searchParams.set('size', '32');
  return h('img', { class: 'fav', src: u.toString(), alt: '' });
}

function caret(open) { return icon('caret', 'caret' + (open ? ' open' : '')); }
function colorVar(color) { return `--c:${COLORS[color] || COLORS.grey}`; }

function ago(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  const m = Math.round(s / 60); if (m < 60) return `${m}m ago`;
  const hr = Math.round(m / 60); if (hr < 24) return `${hr}h ago`;
  const d = Math.round(hr / 24); if (d < 30) return `${d}d ago`;
  return new Date(ts).toLocaleDateString();
}

function toggle(key) {
  state.expanded.has(key) ? state.expanded.delete(key) : state.expanded.add(key);
  render();
}

// ---------- Actions ----------
async function activateTab(t) {
  if (t.groupId >= 0) {
    const g = await chrome.tabGroups.get(t.groupId).catch(() => null);
    if (g && g.collapsed) await chrome.tabGroups.update(g.id, { collapsed: false });
  }
  await chrome.tabs.update(t.id, { active: true });
  await chrome.windows.update(t.windowId, { focused: true });
}

async function focusGroup(g, tabs) {
  const target = tabs.find((t) => t.active) || tabs[0];
  if (!target) return;
  if (g.collapsed) await chrome.tabGroups.update(g.id, { collapsed: false });
  await chrome.tabs.update(target.id, { active: true });
  await chrome.windows.update(g.windowId, { focused: true });
  const others = await chrome.tabGroups.query({ windowId: g.windowId });
  for (const o of others) {
    if (o.id !== g.id && !o.collapsed) await chrome.tabGroups.update(o.id, { collapsed: true }).catch(() => {});
  }
}

async function collapseOthers() {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  const groups = await chrome.tabGroups.query({ windowId: chrome.windows.WINDOW_ID_CURRENT });
  for (const g of groups) {
    if (!g.collapsed && (!active || g.id !== active.groupId)) {
      await chrome.tabGroups.update(g.id, { collapsed: true }).catch(() => {});
    }
  }
}

// Library changes go through the background worker so they never race.
async function ask(msg) {
  const res = await chrome.runtime.sendMessage(msg).catch((e) => ({ error: String(e.message || e) }));
  if (res && res.error) alert(res.error);
  return res || {};
}

async function openEntry(entry) {
  const win = await chrome.windows.getCurrent();
  await ask({ type: 'open', id: entry.id, windowId: win.id });
}

const closeGroup = (g) => ask({ type: 'close', groupId: g.id });
const saveToLibrary = (title, tabs) => ask({ type: 'add', entries: [{ title, tabs }] });

async function openDeviceSession(sessionId, tabs) {
  // Chrome reopens a synced window as a new window here; fall back to plain tabs if it can't.
  try { await chrome.sessions.restore(sessionId); }
  catch {
    const win = await chrome.windows.create({ url: tabs.map((t) => t.url) });
    if (win) await chrome.windows.update(win.id, { focused: true });
  }
}

// Swap a title for a text field. onSave gets the trimmed new name.
function startRename(el, current, onSave) {
  state.editing = true;
  const input = h('input', { class: 'rename', value: current || '', placeholder: 'Name this project' });
  el.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    state.editing = false;
    if (save && input.value.trim() !== (current || '')) await onSave(input.value.trim());
    render();
  };
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
}

const renameGroup = (g) => (name) => chrome.tabGroups.update(g.id, { title: name }).catch(() => {});
const renameEntry = (entry) => (name) => ask({ type: 'rename', id: entry.id, title: name });

// Title that renames on double-click, plus the pencil button that does the same.
function renamable(text, q, current, onSave) {
  const title = highlight(text, q);
  title.title = `${text}\nDouble-click to rename`;
  title.addEventListener('dblclick', (e) => { e.stopPropagation(); startRename(title, current, onSave); });
  const btn = iconBtn('pencil', 'Rename', () => startRename(title, current, onSave));
  return { title, btn };
}

// ---------- Drag and drop ----------
// Drag an open tab onto an ungrouped tab to make a new group of the two,
// onto a project to add it there, or onto "Ungrouped tabs" to take it out.
const DRAG_TYPE = 'application/x-project-tab';

function makeDraggable(row, t) {
  if (t.pinned) return;  // Chrome won't group pinned tabs
  row.draggable = true;
  row.addEventListener('dragstart', (e) => {
    state.dragTab = t;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData(DRAG_TYPE, String(t.id));
    document.body.classList.add('dragging');
    row.classList.add('drag-src');
  });
  row.addEventListener('dragend', endDrag);
}

function endDrag() {
  state.dragTab = null;
  document.body.classList.remove('dragging');
  for (const el of document.querySelectorAll('.drop, .drag-src')) el.classList.remove('drop', 'drag-src');
  scheduleRender();
}

// accepts(tab) says whether this target takes the dragged tab; onDrop(tab) does the work.
function dropTarget(el, accepts, onDrop) {
  const ok = (e) => state.dragTab && e.dataTransfer.types.includes(DRAG_TYPE) && accepts(state.dragTab);
  el.addEventListener('dragover', (e) => {
    if (!ok(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    for (const d of document.querySelectorAll('.drop')) if (d !== el) d.classList.remove('drop');
    el.classList.add('drop');
  });
  el.addEventListener('dragleave', (e) => { if (!el.contains(e.relatedTarget)) el.classList.remove('drop'); });
  el.addEventListener('drop', async (e) => {
    if (!ok(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const t = state.dragTab;
    endDrag();
    try { await onDrop(t); }
    catch (err) { alert(`Couldn't move that tab: ${err.message || err}`); }
    render();
  });
}

async function groupWith(dragged, target) {
  const groupId = await chrome.tabs.group({
    tabIds: [target.id, dragged.id],
    createProperties: { windowId: target.windowId },
  });
  state.expanded.add('g' + groupId);
  state.renameGroupId = groupId;
}

const addToGroup = (t, g) => chrome.tabs.group({ tabIds: [t.id], groupId: g.id });
const ungroupTab = (t) => chrome.tabs.ungroup([t.id]);

// ---------- Rendering ----------
function tabRow(t, q, { onOpen, onClose, onUngroup, drag }) {
  const row = h('div', { class: 'row tab' + (t.active ? ' active' : ''), onclick: onOpen, title: t.url },
    favicon(t.url),
    highlight(t.title || t.url || 'Untitled', q),
    (onClose || onUngroup) && h('span', { class: 'actions' },
      onUngroup && iconBtn('ungroup', 'Remove from group (keeps the tab open)', onUngroup),
      onClose && iconBtn('close', 'Close tab', onClose, 'danger')),
  );
  if (drag) makeDraggable(row, t);
  return row;
}

function groupCard(g, tabs, visTabs, { q, winLabel }) {
  const key = 'g' + g.id;
  const open = !!q || state.expanded.has(key);
  const { title, btn: renameBtn } = renamable(g.title || 'Untitled', q, g.title, renameGroup(g));
  title.dataset.gid = g.id;

  const head = h('div', { class: 'row head', onclick: () => toggle(key) },
    caret(open), h('span', { class: 'dot' }), title,
    winLabel && h('span', { class: 'badge' }, winLabel),
    h('span', { class: 'count' }, tabs.length),
    h('span', { class: 'actions' },
      renameBtn,
      iconBtn('focus', 'Focus: switch to this project and collapse the others', () => focusGroup(g, tabs), 'primary'),
      iconBtn(g.collapsed ? 'expand' : 'collapse', g.collapsed ? 'Expand in tab strip' : 'Collapse in tab strip',
        () => chrome.tabGroups.update(g.id, { collapsed: !g.collapsed })),
      iconBtn('close', 'Close: unload its tabs and keep it in Saved projects', () => closeGroup(g)),
    ),
  );
  const card = h('div', { class: 'card' + (g.collapsed ? ' is-collapsed' : ''), style: colorVar(g.color) }, head);
  dropTarget(card, (t) => t.groupId !== g.id, (t) => addToGroup(t, g));
  if (open) {
    card.append(h('div', { class: 'tabs' }, visTabs.map((t) =>
      tabRow(t, q, { onOpen: () => activateTab(t),
        // Closing a project's last tab closes the project, the same way as its
        // close button, so Chrome doesn't keep a saved copy of the group.
        onClose: () => (tabs.length === 1 ? closeGroup(g) : chrome.tabs.remove(t.id)),
        onUngroup: () => ungroupTab(t).then(render), drag: true }))));
  }
  return card;
}

function savedCard(entry, visTabs, { q, localOnly }) {
  const key = 's' + entry.id;
  const open = !!q || state.expanded.has(key);
  const { title, btn: renameBtn } = renamable(entry.title || 'Untitled', q, entry.title, renameEntry(entry));
  const head = h('div', { class: 'row head', onclick: () => toggle(key) },
    caret(open), h('span', { class: 'dot' }), title,
    localOnly && h('span', { class: 'badge', title: 'Sync storage is full, so this project is only on this computer' }, 'not synced'),
    h('span', { class: 'when', title: 'Last open' }, ago(entry.lastSeen)),
    h('span', { class: 'count' }, entry.tabs.length),
    textBtn('Open', 'Open this project as a group in this window', () => openEntry(entry)),
    h('span', { class: 'actions' },
      renameBtn,
      iconBtn('trash', 'Remove from Project Tabs', () => {
        if (confirm(`Remove "${entry.title || 'Untitled'}" from Project Tabs? Its ${entry.tabs.length} saved tabs will be gone.`)) {
          ask({ type: 'forget', id: entry.id });
        }
      }, 'danger'),
    ),
  );
  const card = h('div', { class: 'card', style: colorVar(entry.color) }, head);
  if (open) {
    card.append(h('div', { class: 'tabs' }, visTabs.map((t) =>
      tabRow(t, q, { onOpen: () => chrome.tabs.create({ url: t.url }) }))));
  }
  return card;
}

function deviceCard(item, visTabs, { q }) {
  const key = 'd' + item.sessionId;
  const open = !!q || state.expanded.has(key);
  const head = h('div', { class: 'row head', onclick: () => toggle(key) },
    caret(open), h('span', { class: 'dot' }), highlight(item.title, q),
    item.modified && h('span', { class: 'when' }, ago(item.modified)),
    h('span', { class: 'count' }, item.tabs.length),
    textBtn('Open', 'Open these tabs in a new window on this computer', () => openDeviceSession(item.sessionId, item.tabs)),
    h('span', { class: 'actions' },
      iconBtn('archive', 'Save to Saved projects (open it later as a group)', () => saveToLibrary(item.title, item.tabs)),
    ),
  );
  const card = h('div', { class: 'card' }, head);
  if (open) {
    card.append(h('div', { class: 'tabs' }, visTabs.map((t) =>
      tabRow(t, q, { onOpen: () => chrome.tabs.create({ url: t.url }) }))));
  }
  return card;
}

// Synced windows from the user's other signed-in devices (needs Chrome Sync).
async function getDeviceItems() {
  if (!chrome.sessions || !chrome.sessions.getDevices) return [];
  const devices = await chrome.sessions.getDevices({ maxResults: 25 }).catch(() => []);
  const items = [];
  for (const d of devices) {
    const windows = d.sessions.filter((s) => (s.window && s.window.tabs && s.window.tabs.length) || s.tab);
    windows.forEach((s, i) => {
      const tabs = (s.window ? s.window.tabs : [s.tab]).filter((t) => t.url);
      if (!tabs.length) return;
      items.push({
        sessionId: s.window ? s.window.sessionId : s.tab.sessionId,
        title: windows.length > 1 ? `${d.deviceName} · window ${i + 1}` : d.deviceName,
        modified: s.lastModified ? s.lastModified * 1000 : 0,
        tabs,
      });
    });
  }
  return items;
}

let hideSavedHint = false;
try { hideSavedHint = localStorage.getItem('hideSavedHint') === '1'; } catch {}

function savedGroupsHint() {
  return h('div', { class: 'hint' },
    h('span', {}, 'Groups saved only in Chrome\u2019s bookmarks bar are invisible to extensions until opened. Click each one once: Project Tabs records it, then close it here (\u00d7) and it lives under Saved projects.'),
    iconBtn('close', 'Hide this tip', () => {
      hideSavedHint = true;
      try { localStorage.setItem('hideSavedHint', '1'); } catch {}
      render();
    }),
  );
}

const isOpen = (key) => !key || state.expanded.has(key) || !!state.query.trim();

function sectionHead(label, count, { key, extra } = {}) {
  const open = isOpen(key);
  const head = h('div', { class: 'section-head' + (key ? ' clickable' : ''), onclick: key ? () => toggle(key) : null },
    key && caret(open), label, h('span', {}, `· ${count}`), h('span', { class: 'grow' }), extra);
  return { head, open };
}

async function render() {
  if (state.editing || state.dragTab) return;
  const [groups, tabs, win, stored, deviceItems, links] = await Promise.all([
    chrome.tabGroups.query({}),
    chrome.tabs.query({ windowType: 'normal' }),
    chrome.windows.getCurrent(),
    chrome.storage.local.get(['library', 'syncStatus', 'syncEnabled']),
    getDeviceItems(),
    chrome.storage.session.get('links'),
  ]);
  const library = stored.library || [];
  const syncStatus = stored.syncEnabled === false ? { state: 'off' } : (stored.syncStatus || {});
  const localOnly = new Set(syncStatus.state === 'full' ? syncStatus.localOnly || [] : []);
  renderSyncMenu(syncStatus);
  const openIds = new Set(Object.entries(links.links || {})
    .filter(([gid]) => groups.some((g) => String(g.id) === gid)).map(([, id]) => id));
  const saved = library.filter((e) => !openIds.has(e.id)).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
  const q = state.query.trim().toLowerCase();
  const matches = (s) => (s || '').toLowerCase().includes(q);
  const tabMatches = (t) => !q || matches(t.title) || matches(t.url);
  firstMatch = null;

  // Index tabs by group, number windows.
  const byGroup = new Map();
  const ungrouped = [];
  const windowOrder = [];
  for (const t of tabs.sort((a, b) => a.windowId - b.windowId || a.index - b.index)) {
    if (!windowOrder.includes(t.windowId)) windowOrder.push(t.windowId);
    if (t.groupId >= 0) {
      if (!byGroup.has(t.groupId)) byGroup.set(t.groupId, []);
      byGroup.get(t.groupId).push(t);
    } else ungrouped.push(t);
  }
  const multiWindow = windowOrder.length > 1;
  const winLabel = (id) => !multiWindow ? null : id === win.id ? 'this window' : `window ${windowOrder.indexOf(id) + 1}`;

  const openGroups = groups
    .filter((g) => byGroup.has(g.id))
    .sort((a, b) => (b.windowId === win.id) - (a.windowId === win.id)
      || windowOrder.indexOf(a.windowId) - windowOrder.indexOf(b.windowId)
      || byGroup.get(a.id)[0].index - byGroup.get(b.id)[0].index);

  const frag = document.createDocumentFragment();
  let shown = 0;

  // Open projects
  const openCards = [];
  for (const g of openGroups) {
    const gTabs = byGroup.get(g.id);
    const vis = q && matches(g.title) ? gTabs : gTabs.filter(tabMatches);
    if (q && !vis.length) continue;
    if (q && !firstMatch) firstMatch = vis[0];
    openCards.push(groupCard(g, gTabs, vis, { q, winLabel: winLabel(g.windowId) }));
  }
  shown += openCards.length;
  if (!q || openCards.length) {
    const sec = h('section', { class: 'section' }, sectionHead('Open projects', openCards.length).head);
    sec.append(...(openCards.length ? openCards
      : [h('div', { class: 'empty' }, 'No tab groups open. Drag one ungrouped tab onto another below to start a project.')]));
    if (!q && !hideSavedHint) sec.append(savedGroupsHint());
    frag.append(sec);
  }

  // Ungrouped tabs
  const ungroupedVis = ungrouped.filter(tabMatches);
  if (ungroupedVis.length) {
    if (q && !firstMatch) firstMatch = ungroupedVis[0];
    const { head, open } = sectionHead('Ungrouped tabs', ungroupedVis.length, {
      key: 'sec:ungrouped',
      extra: isOpen('sec:ungrouped') && ungroupedVis.length > 1 && h('span', { class: 'tip' }, 'Drag one onto another to group'),
    });
    const sec = h('section', { class: 'section' }, head);
    dropTarget(sec, (t) => t.groupId >= 0, ungroupTab);
    if (open) {
      sec.append(h('div', { class: 'card' }, h('div', { class: 'tabs', style: 'border-top:0' },
        ungroupedVis.map((t) => {
          const row = tabRow(t, q, { onOpen: () => activateTab(t), onClose: () => chrome.tabs.remove(t.id), drag: true });
          dropTarget(row, (d) => d.id !== t.id, (d) => groupWith(d, t));
          return row;
        }))));
    }
    shown += ungroupedVis.length;
    frag.append(sec);
  }

  // Saved projects: every group Project Tabs has seen that isn't open now
  const savedCards = [];
  for (const e of saved) {
    const vis = q && matches(e.title) ? e.tabs : e.tabs.filter(tabMatches);
    if (q && !vis.length) continue;
    savedCards.push(savedCard(e, vis, { q, localOnly: localOnly.has(e.id) }));
  }
  if (savedCards.length || !q) {
    shown += savedCards.length;
    const sec = h('section', { class: 'section' }, sectionHead('Saved projects', savedCards.length).head);
    const notice = !q && syncNotice(syncStatus);
    if (notice) sec.append(notice);
    sec.append(...(savedCards.length ? savedCards
      : [h('div', { class: 'empty' }, 'Closed projects land here. Hover an open project and hit \u00d7 to close it and keep it.')]));
    frag.append(sec);
  }

  // Other devices
  const deviceCards = [];
  for (const item of deviceItems) {
    const vis = q && matches(item.title) ? item.tabs : item.tabs.filter(tabMatches);
    if (q && !vis.length) continue;
    deviceCards.push(deviceCard(item, vis, { q }));
  }
  if (deviceCards.length || !q) {
    shown += deviceCards.length;
    const { head, open } = sectionHead('Other devices', deviceCards.length, { key: 'sec:devices' });
    const sec = h('section', { class: 'section' }, head);
    if (open) sec.append(...(deviceCards.length ? deviceCards
      : [h('div', { class: 'empty' }, 'No other devices found. Turn on Chrome Sync (with "Open tabs") on your other computers and phone to see their tabs here.')]));
    frag.append(sec);
  }

  if (q && !shown) frag.append(h('div', { class: 'empty' }, `No matches for "${state.query.trim()}".`));

  // Something may have started while we were reading tabs; don't pull the DOM out from under it.
  if (state.editing || state.dragTab) return;
  $('#list').replaceChildren(frag);

  // A group just made by dragging: ask for its name straight away.
  if (state.renameGroupId != null) {
    const gid = state.renameGroupId;
    state.renameGroupId = null;
    const el = document.querySelector(`.title[data-gid="${gid}"]`);
    const g = groups.find((x) => x.id === gid);
    if (el && g) {
      el.scrollIntoView({ block: 'nearest' });
      startRename(el, g.title, renameGroup(g));
    }
  }
  $('#stats').textContent =
    `${openGroups.length} open · ${saved.length} saved · ${tabs.length} tabs`;
}

let renderTimer = null;
function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(render, 120);
}

// ---------- Sync between computers ----------
// The background worker does the syncing (sync.js) and leaves a status in
// storage.local; the panel shows it and offers the on/off switch.

function syncNotice(st) {
  if (st.state === 'full') {
    const n = (st.localOnly || []).length;
    return h('div', { class: 'notice' },
      `Sync storage is full. ${st.synced} of ${st.total} saved projects sync to your other computers; ` +
      `${n === 1 ? 'the one marked \u201cnot synced\u201d stays' : `the ${n} marked \u201cnot synced\u201d stay`} on this computer only. ` +
      'Remove projects you no longer need to make room.');
  }
  if (st.state === 'error') {
    return h('div', { class: 'notice' },
      'Sync is paused for now. Your projects are safe on this computer, and Project Tabs will try again in a minute. ',
      h('span', { class: 'muted' }, `(${st.error || 'unknown error'})`));
  }
  return null;
}

function renderSyncMenu(st) {
  const on = st.state !== 'off';
  $('#syncToggle').checked = on;
  $('#syncNowBtn').hidden = !on;
  const text = {
    off: 'Off on this computer. Saved projects stay here only.',
    ok: `${st.total || 0} saved project${st.total === 1 ? '' : 's'} synced${st.at ? `, ${ago(st.at)}` : ''}.`,
    full: `Sync storage full: ${st.synced} of ${st.total} synced.`,
    error: 'Paused after an error; retrying soon.',
  }[st.state] || 'Starting\u2026';
  $('#syncInfo').textContent = `${text} Uses Chrome sync (with Extensions turned on) in your Google account.`;
}

async function setSync(on) {
  await ask({ type: 'setSync', on });
  render();
}

// ---------- Backup ----------
async function exportBackup() {
  const { library = [] } = await chrome.storage.local.get('library');
  const data = { app: 'project-tabs', version: 2, exportedAt: new Date().toISOString(), library };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = h('a', { href: URL.createObjectURL(blob), download: `project-tabs-${new Date().toISOString().slice(0, 10)}.json` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

async function importBackup(file) {
  let data;
  try { data = JSON.parse(await file.text()); }
  catch { alert('That file could not be read as a Project Tabs backup.'); return; }
  // v2 backups have "library"; v1 had openProjects / archives / recentlyClosed.
  const entries = [...(data.library || []), ...(data.openProjects || []), ...(data.archives || []), ...(data.recentlyClosed || [])]
    .filter((e) => e && Array.isArray(e.tabs))
    .map((e) => ({ title: e.title, color: COLORS[e.color] ? e.color : 'grey', tabs: e.tabs, lastSeen: e.lastSeen || e.savedAt }));
  const res = await ask({ type: 'add', entries });
  if (res.ok) alert(`Imported ${res.added} project(s) into Saved projects.`);
}

// ---------- Wiring ----------
const search = $('#search');
search.addEventListener('input', () => { state.query = search.value; render(); });
search.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && firstMatch) activateTab(firstMatch);
  if (e.key === 'Escape') { search.value = ''; state.query = ''; render(); }
});
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && document.activeElement !== search && !state.editing) {
    e.preventDefault();
    search.focus();
  }
});

$('#collapseOthers').addEventListener('click', collapseOthers);
const menu = $('#menu');
$('#menuBtn').addEventListener('click', (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; });
document.addEventListener('click', () => { menu.hidden = true; });
// The sync switch and Sync now keep the menu open; the other items close it.
menu.addEventListener('click', (e) => { if (e.target.closest('.toggle, #syncNowBtn')) e.stopPropagation(); });
$('#syncToggle').addEventListener('change', (e) => setSync(e.target.checked));
$('#syncNowBtn').addEventListener('click', async () => {
  $('#syncInfo').textContent = 'Syncing\u2026';
  await ask({ type: 'syncNow' });
  render();
});
$('#exportBtn').addEventListener('click', exportBackup);
$('#importBtn').addEventListener('click', () => $('#importFile').click());
$('#importFile').addEventListener('change', (e) => {
  const f = e.target.files[0];
  if (f) importBackup(f);
  e.target.value = '';
});

for (const ev of ['onCreated', 'onRemoved', 'onUpdated', 'onMoved', 'onAttached', 'onDetached', 'onActivated']) {
  chrome.tabs[ev].addListener(scheduleRender);
}
for (const ev of ['onCreated', 'onRemoved', 'onUpdated', 'onMoved']) {
  chrome.tabGroups[ev].addListener(scheduleRender);
}
chrome.windows.onFocusChanged.addListener(scheduleRender);
chrome.storage.onChanged.addListener(scheduleRender);

render();
search.focus();
