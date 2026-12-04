'use strict';
/* VCFA Folder Bridge - GUI. No framework, no build step. All text from vCenter
   is inserted with textContent (never innerHTML), so odd folder names can't inject markup. */

const TOKEN = new URLSearchParams(location.search).get('t') || '';
let S = null;                       // server state
let view = 'workspace';             // workspace | plan | apply
const ui = { form: { source: { port: 443 }, target: { port: 443 } }, mode: { source: 'live' },
             srcQ: '', tgtQ: '', filter: 'all', busy: null, confirm: '', undoConfirm: '', lastPruned: 0,
             open: {}, drag: null };

const el = (tag, props, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === false || v == null) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'value') e.value = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c !== false && c != null) e.append(c.nodeType ? c : document.createTextNode(String(c)));
  return e;
};

async function api(path, body) {
  const opt = { headers: { 'X-VCFA-Token': TOKEN } };
  if (body !== undefined) { opt.method = 'POST'; opt.body = JSON.stringify(body); }
  const r = await fetch(path, opt);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || ('Request failed (' + r.status + ')'));
  return data;
}
function toast(msg, good) {
  const t = el('div', { class: 'toast' + (good ? ' good' : '') }, msg);
  document.getElementById('toasts').append(t);
  setTimeout(() => t.remove(), good ? 3500 : 9000);
}
async function act(label, fn) {
  ui.busy = label; render();
  try { const r = await fn(); if (r && r.version) S = r; }
  catch (e) { toast(e.message); }
  finally { ui.busy = null; }
  await refresh();
}
async function refresh() {
  const prevJob = S && S.job;
  S = await api('/api/state');
  if (S.selection_pruned && S.selection_pruned !== ui.lastPruned) {
    toast(plural(S.selection_pruned, 'selected folder') + ' no longer exist in this capture and were dropped.');
  }
  ui.lastPruned = S.selection_pruned || 0;
  // a run can create/remove folders on the target, so the cached read-only target
  // tree is stale the moment a job finishes - drop it and let the workspace refetch.
  if (prevJob && prevJob.state === 'running' && S.job && S.job.state !== 'running') tgtInv = null;
  const busy = S.job && S.job.state === 'running';
  if (busy) document.body.dataset.busy = '1'; else delete document.body.dataset.busy;
  render();
  if (busy) setTimeout(refresh, 400);
}

/* ---------- helpers ---------- */
const TAG = { create: ['ok', 'will be created'], exists: ['', 'already exists'], conflict: ['warn', 'conflict'],
              blocked: ['bad', 'blocked'], missing_dc: ['bad', 'datacenter missing'], extra: ['info', 'only on target'],
              pending: ['', 'selected'] };
const tagEl = (status, text) => { const [cls, title] = TAG[status];
  return el('span', { class: 'tag' + (cls ? ' ' + cls : ''), title }, text || title); };
const pstr = p => p.join('/');
const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
function buildTree(paths) {
  const root = { children: new Map(), path: [] };
  for (const p of paths) { let n = root;
    p.forEach((seg, i) => { if (!n.children.has(seg)) n.children.set(seg, { name: seg, path: p.slice(0, i + 1), children: new Map() }); n = n.children.get(seg); }); }
  return root;
}
const sortedKids = n => [...n.children.values()].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
function vmsByPath(dcInv) {
  const m = new Map();
  for (const v of dcInv.vms) { const k = pstr(v.path); (m.get(k) || m.set(k, []).get(k)).push(v); }
  return m;
}
function keepSet(paths, vmsBy, q) {
  if (!q) return null;
  const ql = q.toLowerCase(), keep = new Set();
  for (const p of paths) {
    const hit = pstr(p).toLowerCase().includes(ql) || (vmsBy.get(pstr(p)) || []).some(v => v.name.toLowerCase().includes(ql));
    if (hit) for (let i = 1; i <= p.length; i++) keep.add(pstr(p.slice(0, i)));
  }
  return keep;
}
function searchBox(value, onInput, key) {
  return el('input', { type: 'search', class: 'input', placeholder: 'Search folders or VMs…', 'aria-label': 'Search', value, 'data-search-key': key,
    oninput: e => { const c = e.target.selectionStart; onInput(e.target.value);
      const n = document.querySelector('[data-search-key="' + key + '"]'); if (n) { n.focus(); n.setSelectionRange(c, c); } } });
}

/* -- small line-icon glyphs (no external assets, no branded icon art - generic
   folder/VM/datacenter shapes only) so the two trees read like an inventory browser. */
const ICON_FOLDER = '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M1.5 4A1.5 1.5 0 0 1 3 2.5h3.1a1.5 1.5 0 0 1 1.2.6l.7.9H13A1.5 1.5 0 0 1 14.5 5.5v7A1.5 1.5 0 0 1 13 14H3A1.5 1.5 0 0 1 1.5 12.5V4Z"/></svg>';
const ICON_VM = '<svg viewBox="0 0 16 16" fill="currentColor"><rect x="1.5" y="2.4" width="13" height="4.6" rx="1"/><rect x="1.5" y="9" width="13" height="4.6" rx="1"/></svg>';
const ICON_DC = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><rect x="2" y="1.5" width="12" height="13" rx="1.3"/><line x1="4.2" y1="4.6" x2="11.8" y2="4.6"/><line x1="4.2" y1="8" x2="11.8" y2="8"/><line x1="4.2" y1="11.4" x2="11.8" y2="11.4"/></svg>';
function iconEl(cls, svg) { return elHTML('span', { class: 'w-ic ' + cls }, svg); }
function vmRowEl(v) {
  return el('div', { class: 'w-row vm', title: v.guest || '' },
    el('span', { class: 'w-indent' }),
    iconEl('vm', ICON_VM),
    el('span', { class: 'nm' }, v.name + (v.template ? ' (template)' : '')),
    el('span', { class: 'pwr-dot' + (v.power === 'poweredOn' ? ' on' : ''), title: (v.power || '').replace('powered', '') || 'unknown power state' }));
}

/* ---------- selection (client side of /api/select) ---------- */
function dcFolders(dc) { const d = invCache && invCache.datacenters.find(x => x.name === dc); return d ? d.folders : []; }
function dcSelSet(dc) { return new Set((S.selection[dc] || []).map(pstr)); }
function checkState(dc, path) {
  const sel = dcSelSet(dc), p = pstr(path);
  if (sel.has(p)) return 'on';
  for (const s of sel) if (s.startsWith(p + '/')) return 'mid';
  return 'off';
}
/* Where a source datacenter's folders land: a target datacenter plus an optional parent folder. */
const destDc = dc => (S.dest_dc || {})[dc] || dc;
const destParent = dc => (S.dest_parent || {})[dc] || [];
function destMaps(dc, targetDc, parent) {
  const dcs = { ...(S.dest_dc || {}) }, parents = { ...(S.dest_parent || {}) };
  if (targetDc !== dc) dcs[dc] = targetDc; else delete dcs[dc];
  if (parent.length) parents[dc] = parent; else delete parents[dc];
  return { dest_dc: dcs, dest_parent: parents };
}
function pushDest(dc, targetDc, parent) { act('dest', () => api('/api/dest-parent', destMaps(dc, targetDc, parent))); }
function selectNode(dc, path, startRect, dest) {
  /* Always turns a folder (and everything inside it) ON - used by drag/drop and the
     "+" button. Idempotent: dropping an already-selected folder again is a no-op.
     startRect (a DOMRect, from wherever the gesture began) triggers the "where did it
     land" flight once the target tree re-renders with this folder in it. */
  const p = pstr(path), folders = dcFolders(dc), sel = dcSelSet(dc);
  const result = [];
  for (const f of folders) {
    const fp = pstr(f);
    if (fp === p || fp.startsWith(p + '/') || sel.has(fp)) result.push(f);
  }
  const next = { ...S.selection };
  if (result.length) next[dc] = result; else delete next[dc];
  const tdc = dest ? dest.dc : destDc(dc), parent = dest ? dest.parent : destParent(dc);
  if (startRect) {
    // target rows are keyed by their datacenter and path ON THE TARGET
    const tpath = parent.concat(path), tp = pstr(tpath);
    ui.fly = { key: tdc + '\u0000' + tp, fromRect: startRect, name: path.length ? path[path.length - 1] : dc, t: Date.now() };
    // the landing row must actually be visible once the target re-renders, so force every
    // ancestor folder open there (the node's own default-open threshold is enough for itself)
    for (let i = 1; i < tpath.length; i++) ui.open['wtgt:' + tdc + '\u0000' + pstr(tpath.slice(0, i))] = true;
  }
  if (!dest || (tdc === destDc(dc) && pstr(parent) === pstr(destParent(dc)))) return pushSelection(next);
  if (sel.size) toast('Everything selected from ' + dc + ' now lands in ' + [tdc, ...parent].join(' / ') + '.', true);
  act('sel', async () => { await api('/api/dest-parent', destMaps(dc, tdc, parent)); return api('/api/select', { selection: next }); });
}
function deselectNode(dc, path) {
  const p = pstr(path), folders = dcFolders(dc), sel = dcSelSet(dc);
  const result = folders.filter(f => { const fp = pstr(f); return sel.has(fp) && fp !== p && !fp.startsWith(p + '/'); });
  const next = { ...S.selection };
  if (result.length) next[dc] = result; else delete next[dc];
  pushSelection(next);
}
function setAll(dc, on) {
  const next = { ...S.selection };
  if (on) next[dc] = dcFolders(dc).map(f => f.slice()); else delete next[dc];
  pushSelection(next);
}
function pushSelection(next) { act('sel', () => api('/api/select', { selection: next })); }
function selCounts(dc) {
  const d = invCache && invCache.datacenters.find(x => x.name === dc);
  if (!d) return { folders: 0, vms: 0 };
  const sel = dcSelSet(dc);
  return { folders: sel.size, vms: d.vms.filter(v => sel.has(pstr(v.path))).length };
}

/* ---------- shared: which-goes-where (route banner + per-DC move list) ---------- */
function elHTML(tag, props, htmlStr) {
  // ONLY for small, fixed, non-user-data markup (the SVG glyphs below) - every piece of
  // text that comes from vCenter (folder/VM names) must keep going through el()/textContent.
  const e = el(tag, props);
  e.innerHTML = htmlStr;
  return e;
}
function crumbsEl(path) {
  const wrap = el('span', { class: 'crumbs' });
  path.forEach((seg, i) => {
    if (i > 0) wrap.append(el('span', { class: 'sep' }, '›'));
    wrap.append(el('span', { class: i === path.length - 1 ? 'leaf' : '' }, seg));
  });
  return wrap;
}
const MV_ICON = { create: '+', exists: '✓', conflict: '!', blocked: '!' };
function moveRow(a, opts) {
  opts = opts || {};
  return el('div', { class: 'moverow' + (a.origin === 'ancestor' || a.origin === 'dest_parent' ? ' ancestor' : '') },
    el('span', { class: 'mv-icon' }, MV_ICON[a.status] || ''),
    crumbsEl(a.path),
    a.origin === 'ancestor' ? el('span', { class: 'tag', title: 'Pulled in automatically - it must exist before ' + pstr(a.path) + ' can be created' }, 'needed parent') : null,
    a.origin === 'dest_parent' ? el('span', { class: 'tag info', title: 'The destination parent folder you chose to nest everything under' }, 'destination parent') : null,
    a.source_path && (pstr(a.source_path) !== pstr(a.path) || a.source_dc !== a.dc) ? el('span', { class: 'muted', style: 'flex:none;font-size:11px', title: 'Where this folder comes from on the source' }, 'from ' + a.source_dc + ' / ' + pstr(a.source_path)) : null,
    el('span', { class: 'grow' }),
    tagEl(a.status),
    opts.onRemove ? el('button', { class: 'w-remove', title: 'Remove from selection', onclick: opts.onRemove }, '✕') : null,
    a.reason ? el('span', { class: 'why' }, a.reason) : null);
}
function dcCounts(actions) {
  const c = { create: 0, exists: 0, conflict: 0, blocked: 0 };
  for (const a of actions) if (c[a.status] != null) c[a.status]++;
  return c;
}
function dcSummary(c) {
  const parts = [];
  if (c.create) parts.push(plural(c.create, 'folder') + ' to create');
  if (c.exists) parts.push(plural(c.exists, 'folder') + ' already there');
  if (c.conflict) parts.push(plural(c.conflict, 'conflict'));
  if (c.blocked) parts.push(c.blocked + ' blocked');
  return parts.length ? parts.join(' · ') : 'Nothing to do here';
}
function moveList(plan, opts) {
  /* plan: {actions, datacenters, extras} - every datacenter in the selection, in order, so
     "which folder, which direction, which DC" never needs a tab click to answer.
     opts: filter(status)->bool, showExtras, emptyText, scrollKey */
  opts = opts || {};
  const box = el('div', { class: 'movelist', 'data-scroll-key': opts.scrollKey || null });
  if (!plan.datacenters.length) { box.append(el('p', { class: 'muted', style: 'padding:8px' }, opts.emptyText || 'Nothing in scope.')); return box; }
  plan.datacenters.forEach(dc => {
    const all = plan.actions.filter(a => a.dc === dc.name);
    const shown = opts.filter ? all.filter(a => opts.filter(a.status)) : all;
    const group = el('div', { class: 'mv-group' },
      el('div', { class: 'mv-dc-head' }, el('span', {}, '🏢 ' + dc.name + (dc.sources.join() === dc.name ? '' : ' (from ' + dc.sources.join(', ') + ')')),
        dc.status === 'missing_dc' ? tagEl('missing_dc') : el('span', { class: 'muted' }, dcSummary(dcCounts(all)))));
    if (dc.status === 'missing_dc') group.append(el('p', { class: 'note warn' }, dc.reason));
    else if (!shown.length) group.append(el('p', { class: 'muted', style: 'padding:4px 8px;font-size:12px' }, 'Nothing matches the current filter.'));
    else shown.forEach(a => group.append(moveRow(a)));
    box.append(group);
  });
  if (opts.showExtras && plan.extras.length) {
    const d = el('details', { class: 'mv-extras' }, el('summary', {}, plural(plan.extras.length, 'folder') + ' on the target only — left alone'));
    plan.extras.forEach(e => d.append(el('div', { class: 'moverow' }, el('span', { class: 'mv-icon' }, '•'),
      el('span', { class: 'muted', style: 'flex:none' }, '🏢 ' + e.dc), crumbsEl(e.path))));
    box.append(d);
  }
  return box;
}
function dcMapFrom(pl) { return pl ? pl.datacenters.map((d) => [d.sources.join() === d.name ? d.name : d.sources.join(', ') + ' → ' + d.name, d.status === 'ok']) : null; }
function routeBanner(opts) {
  opts = opts || {};
  const src = S.source, tgt = S.target;
  const kindTag = (s) => s.kind === 'demo' ? ' · demo' : s.kind === 'file' ? ' · file' : '';
  const arrow = elHTML('div', { class: 'route-arrow', onclick: opts.onArrow || null },
    '<svg viewBox="0 0 110 22"><line class="fl" x1="2" y1="11" x2="96" y2="11"/><path class="hd" d="M94 5 L108 11 L94 17 Z"/></svg>');
  if (opts.label) arrow.append(el('small', {}, opts.label));
  const side = (cls, icon, title, host) => el('div', { class: 'route-side ' + cls }, el('span', { class: 'ric' }, icon),
    el('div', { class: 'rt' }, el('b', {}, title), el('span', { title: host }, host)));
  const wrap = el('div', {}, el('div', { class: 'route' },
    side('src', '📤', 'Source' + kindTag(src), (src.info && src.info.host) || '—'),
    arrow,
    side('tgt', '📥', 'Target' + kindTag(tgt), (tgt.info && tgt.info.host) || '—')));
  if (opts.dcMap && opts.dcMap.length) wrap.append(el('div', { class: 'route-dcs' },
    opts.dcMap.map(([name, onTarget]) => el('span', {}, el('b', {}, name), onTarget ? ' → on target' : el('span', { class: 'miss' }, ' → not on target')))));
  return wrap;
}

/* ---------- steps (sidebar nav + topbar) ---------- */
const STEPS = [
  ['workspace', 'Workspace', 'Choose what to replicate', 'Connect, capture, and drag folders from the source into the target to select them.'],
  ['plan', 'Review plan', 'Review the plan', 'See exactly what will be created before anything changes.'],
  ['apply', 'Replicate', 'Replicate the folders', 'The only step that writes anything.'],
];
function reach(v) {
  const ready = S.source.connected && S.target.connected;
  return { workspace: true,
           plan: ready && !!S.source.captured && S.selection_total > 0,
           apply: !!S.plan && !S.plan.nothing_selected }[v];
}
function renderNav() {
  const nav = document.getElementById('nav'); nav.replaceChildren();
  const idx = STEPS.findIndex(s => s[0] === view);
  STEPS.forEach(([v, name], i) => {
    const done = idx > i && reach(v);
    nav.append(el('button', { class: 'nav-item' + (view === v ? ' active' : ''), disabled: !reach(v),
      'aria-current': view === v ? 'step' : false, onclick: () => { view = v; render(); } },
      el('span', { class: 'nav-step' + (done ? ' done' : '') }, done ? '✓' : String(i + 1)),
      el('span', { class: 'name' }, name)));
  });
}
function renderTopbar() {
  const tb = document.getElementById('topbar'); tb.replaceChildren();
  const [, , title, sub] = STEPS.find(s => s[0] === view);
  tb.append(el('div', { class: 'grow' }, el('h1', {}, title), el('p', { class: 'sub' }, sub)),
    S.demo ? el('span', { class: 'pill demo' }, 'DEMO MODE') : null,
    el('span', { class: 'muted', style: 'font-size:11.5px' }, 'v' + S.version));
}
function renderSideFoot() {
  const sf = document.getElementById('side-foot'); sf.replaceChildren(
    el('div', {}, 'Only ever creates empty folders (and, on Undo, removes just what it created, while still empty). Never touches a VM.'));
}

/* ---------- workspace: connect + capture + drag-and-drop select, side by side ---------- */
let invCache = null;  // source inventory: null = not loaded, false = load failed, object = loaded
let tgtInv = null;    // target inventory - read-only reference tree for the right pane (same states)
async function loadInv(role) {
  try {
    const inv = await api('/api/inventory?role=' + role);
    if (role === 'target') tgtInv = inv; else invCache = inv;
  } catch (e) {
    if (role === 'target') tgtInv = false; else invCache = false;
    toast(e.message);
  }
  render();
}
function loadError(role) {
  return el('div', { class: 'wcapture' }, el('p', { class: 'note warn', style: 'font-size:12px' }, 'Could not load the inventory.'),
    el('button', { class: 'btn sm mt', onclick: () => { if (role === 'target') tgtInv = null; else invCache = null; render(); } }, '↻ Retry'));
}

function connectForm(role) {
  const s = S[role], f = ui.form[role], isSrc = role === 'source';
  const wrap = el('div', { class: 'wconnect' });
  if (s.connected) {
    const i = s.info || {};
    wrap.append(el('div', { class: 'row', style: 'gap:14px;flex-wrap:wrap' },
      el('div', {}, el('div', { class: 'hint' }, 'Version'), tagEl('exists', 'vCenter ' + (i.version || '?'))),
      el('div', {}, el('div', { class: 'hint' }, 'Kind'), s.kind === 'live' ? 'Live' : s.kind === 'demo' ? 'Simulated (demo)' : 'Capture file')));
    (i.warnings || []).forEach(w => wrap.append(el('div', { class: 'note warn', style: 'margin-top:6px;font-size:12px' }, w)));
    if (!S.demo) wrap.append(el('div', { class: 'row mt' }, el('button', { class: 'btn sm', onclick: () => act('d', () => api('/api/disconnect', { role })) }, 'Disconnect')));
    return wrap;
  }
  if (isSrc) wrap.append(el('div', { class: 'tabs' },
    ['live', 'file'].map(m => el('button', { class: 'chip' + (ui.mode.source === m ? ' on' : ''), onclick: () => { ui.mode.source = m; render(); } },
      m === 'live' ? 'Connect to vCenter' : 'Load a capture file'))));
  if (isSrc && ui.mode.source === 'file') {
    wrap.append(el('p', { class: 'hint' }, 'Load a .json file saved earlier with Export.'),
      el('input', { type: 'file', class: 'input', accept: '.json,application/json', 'aria-label': 'Capture file', onchange: async e => {
        const file = e.target.files[0]; if (!file) return;
        let inv; try { inv = JSON.parse(await file.text()); } catch { return toast('That file is not valid JSON.'); }
        act('load', () => api('/api/load-capture', { inventory: inv })); } }));
    return wrap;
  }
  const inp = (k, lbl, type, ph) => [el('label', { for: role + k }, lbl),
    el('input', { id: role + k, class: 'input', type: type || 'text', value: f[k] ?? '', placeholder: ph || '', autocomplete: k === 'password' ? 'off' : 'on',
      oninput: e => { f[k] = e.target.value; } })];
  wrap.append(...inp('host', 'vCenter address', 'text', 'vcenter.example.com'), ...inp('user', 'Username', 'text', 'administrator@vsphere.local'),
    ...inp('password', 'Password', 'password'),
    el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: !!f.insecure, onchange: e => { f.insecure = e.target.checked; } }),
      el('span', {}, 'Accept self-signed certificate')),
    el('div', { class: 'row mt' }, el('button', { class: 'btn primary sm', disabled: !!ui.busy, onclick: () => {
      const body = { role, host: f.host, user: f.user, password: f.password, port: f.port, insecure: !!f.insecure };
      act('c-' + role, async () => { const r = await api('/api/connect', body); f.password = ''; return r; }); } },
      ui.busy === 'c-' + role ? [el('span', { class: 'spinner' }), ' Connecting…'] : 'Connect')),
    el('p', { class: 'hint' }, isSrc ? 'Tip: a read-only account is enough.' : 'Tip: needs the "Folder › Create folder" privilege.'));
  return wrap;
}

function captureBar() {
  const s = S.source;
  const wrap = el('div', { class: 'wcapture' });
  wrap.append(el('div', { class: 'row', style: 'flex-wrap:wrap' },
    s.kind !== 'file' && el('button', { class: 'btn sm primary', disabled: !!ui.busy,
      onclick: () => act('cap', async () => { const r = await api('/api/capture', { role: 'source' }); await loadInv('source'); return r; }) },
      ui.busy === 'cap' ? [el('span', { class: 'spinner' }), ' Capturing…'] : (s.captured ? 'Capture again' : 'Capture inventory')),
    s.captured && el('a', { class: 'btn sm', href: '/api/export?role=source&format=json&t=' + TOKEN, download: true }, '⬇ .json'),
    s.captured && el('a', { class: 'btn sm', href: '/api/export?role=source&format=csv&t=' + TOKEN, download: true }, '⬇ .csv')));
  return wrap;
}

/* -- drag and drop: drop on any target datacenter to land there, or on one of its existing
   folders to nest under it. The destination applies to everything selected from that source
   datacenter. */
function startDrag(e, dc, path) {
  ui.drag = { dc, path, rect: e.currentTarget.getBoundingClientRect() };
  try { e.dataTransfer.setData('text/plain', dc + '::' + pstr(path)); } catch (_) { /* ignore */ }
  e.dataTransfer.effectAllowed = 'copy';
  const arrow = document.getElementById('route-arrow'); if (arrow) arrow.classList.add('active');
  const hint = document.getElementById('drag-hint');
  if (hint) { hint.hidden = false; hint.className = 'drag-hint'; hint.textContent = 'Dragging ' + (path.length ? pstr(path) : '(datacenter root)') + '…'; }
}
function endDrag() {
  ui.drag = null;
  document.querySelectorAll('.w-dcgroup.drop-ok, .w-dcgroup.drop-bad').forEach(g => g.classList.remove('drop-ok', 'drop-bad'));
  const arrow = document.getElementById('route-arrow'); if (arrow) arrow.classList.remove('active');
  const hint = document.getElementById('drag-hint'); if (hint) hint.hidden = true;
}
function updateDragHint(targetDc, parent, path) {
  const hint = document.getElementById('drag-hint'); if (!hint) return;
  hint.hidden = false;
  hint.className = 'drag-hint';
  hint.textContent = '→ ' + [targetDc, ...parent, ...path].join(' / ');
}
/* parent === null means the datacenter itself: keeps the current parent folder if the
   datacenter is unchanged. */
function wireDropZone(node, targetDc, parent) {
  const into = () => parent || (destDc(ui.drag.dc) === targetDc ? destParent(ui.drag.dc) : []);
  const mark = on => node.classList.toggle('drop-ok', on);
  const over = e => {
    if (!ui.drag) return;
    e.preventDefault(); e.stopPropagation(); mark(true); updateDragHint(targetDc, into(), ui.drag.path);
  };
  node.addEventListener('dragenter', over);
  node.addEventListener('dragover', over);
  node.addEventListener('dragleave', e => { if (!node.contains(e.relatedTarget)) mark(false); });
  node.addEventListener('drop', e => {
    if (!ui.drag) return;
    e.preventDefault(); e.stopPropagation(); mark(false);
    selectNode(ui.drag.dc, ui.drag.path, ui.drag.rect, { dc: targetDc, parent: into() });
  });
}

/* The explicit "lands in" picker: one row per source datacenter. */
function destinationPanel() {
  const names = tgtInv.datacenters.map(d => d.name);
  const box = el('div', { class: 'wcapture' }, el('b', { style: 'font-size:12px' }, 'Where folders land'));
  invCache.datacenters.forEach((dc, i) => {
    const cur = destDc(dc.name), tdc = tgtInv.datacenters.find(d => d.name === cur), listId = 'dest-folders-' + i;
    const options = tdc ? names : [cur, ...names];
    const picker = el('select', { class: 'input', style: 'flex:1;min-width:0', 'aria-label': 'Target datacenter for ' + dc.name, disabled: !!ui.busy,
      onchange: e => pushDest(dc.name, e.target.value, e.target.value === cur ? destParent(dc.name) : []) },
      options.map(n => el('option', { value: n, selected: n === cur }, names.includes(n) ? n : n + ' (not on target)')));
    box.append(el('div', { class: 'row', style: 'gap:6px;margin-top:6px' },
      el('span', { class: 'muted', style: 'font-size:11.5px;flex:none' }, dc.name + ' →'), picker,
      el('input', { type: 'text', class: 'input', style: 'flex:1;min-width:0', list: listId, placeholder: 'parent folder (optional)',
        'aria-label': 'Parent folder for ' + dc.name, title: 'Pick an existing folder or type a new path, e.g. Migrated/SiteA (created if missing). Blank = datacenter root.',
        value: destParent(dc.name).join('/'), disabled: !!ui.busy,
        onchange: e => pushDest(dc.name, cur, e.target.value.split('/').map(x => x.trim()).filter(Boolean)) }),
      el('datalist', { id: listId }, (tdc ? tdc.folders.map(pstr).sort() : []).map(p => el('option', { value: p })))));
  });
  return box;
}

function sourceDcGroup(dc, q) {
  const group = el('div', { class: 'w-dcgroup' });
  const c = selCounts(dc.name);
  group.append(el('div', { class: 'w-dchead' },
    iconEl('dc', ICON_DC),
    el('span', { class: 'dcname' }, dc.name),
    c.folders ? el('span', { class: 'muted', style: 'font-size:11px' }, plural(c.folders, 'folder') + ' selected') : null,
    el('span', { class: 'grow' }),
    el('button', { class: 'btn xs', onclick: () => setAll(dc.name, true) }, 'All'),
    el('button', { class: 'btn xs ghost', onclick: () => setAll(dc.name, false) }, 'None')));
  const vmsBy = vmsByPath(dc);
  const keep = keepSet(dc.folders, vmsBy, q);
  const root = buildTree(dc.folders);
  const treeBox = el('div', { class: 'w-dctree' });
  const draw = (n, into, depth) => {
    for (const k of sortedKids(n)) {
      const p = pstr(k.path);
      if (keep && !keep.has(p)) continue;
      const vms = vmsBy.get(p) || [];
      const cs = checkState(dc.name, k.path);
      const hasKids = k.children.size > 0 || vms.length > 0;
      const row = el('div', { class: 'w-row src' + (cs === 'on' ? ' on' : cs === 'mid' ? ' mid' : ''),
        draggable: 'true', title: vms.length ? vms.map(v => v.name).join(', ') : '',
        ondragstart: e => startDrag(e, dc.name, k.path), ondragend: endDrag },
        el('span', { class: 'caret' }, hasKids ? '▸' : ''),
        iconEl('folder', ICON_FOLDER),
        el('span', { class: 'nm' }, k.name),
        el('button', { class: 'w-add' + (cs === 'on' ? ' rm' : ''), title: cs === 'on' ? 'Remove from selection' : 'Add to selection',
          onclick: e => { e.stopPropagation(); const r = e.currentTarget.closest('.w-row').getBoundingClientRect();
            cs === 'on' ? deselectNode(dc.name, k.path) : selectNode(dc.name, k.path, r); } },
          cs === 'on' ? '✕' : '+'));
      if (hasKids) {
        const nk = 'wsrc:' + dc.name + '\u0000' + p;
        const openState = keep ? true : (nk in ui.open ? ui.open[nk] : depth < 2);
        let last = openState;  // <details open> queues its own async toggle event for the state
        // it was created with - ignore that echo, only react to a real state change
        const d = el('details', { open: openState, ontoggle: e => { const now = e.target.open; if (now === last) return;
          last = now; ui.open[nk] = now; if (now && !openState) render(); } },
          el('summary', {}, row));
        if (openState) { draw(k, d, depth + 1); vms.forEach(v => d.append(vmRowEl(v))); }  // lazy: skip building a closed subtree
        into.append(d);
      } else into.append(row);
    }
  };
  draw(root, treeBox, 0);
  (vmsBy.get('') || []).filter(v => !q || v.name.toLowerCase().includes(q.toLowerCase())).forEach(v => treeBox.append(vmRowEl(v)));  // VMs directly in the datacenter root (never draggable - this tool never touches VMs)
  if (!treeBox.children.length) treeBox.append(el('p', { class: 'muted', style: 'padding:4px 8px;font-size:12px' }, q ? 'Nothing matches your search.' : 'No folders.'));
  group.append(treeBox);
  return group;
}

function targetDcGroup(name, tgtDc, previewDc, q) {
  /* One merged tree: real target folders and "staged" (not-yet-real) ones side by side,
     sorted together (buildTree/sortedKids don't care which is which - a staged
     "Development" naturally lands right next to a real "development"). A staged row is
     exactly where this folder would land, which is what the fly-animation flies to. */
  const group = el('div', { class: 'w-dcgroup' });
  const exists = !!tgtDc;
  const dcOk = exists && previewDc && previewDc.status === 'ok';
  const actionsByPath = new Map((dcOk ? S.preview.actions.filter(a => a.dc === name) : []).map(a => [pstr(a.path), a]));
  const sources = Object.keys(S.selection).filter(dc => destDc(dc) === name);
  // staged rows for a datacenter that is not on the target: target path -> [source dc, source path]
  const pending = new Map();
  if (!exists) sources.forEach(dc => S.selection[dc].forEach(p => pending.set(pstr(destParent(dc).concat(p)), [dc, p])));
  const selectedCount = sources.reduce((n, dc) => n + S.selection[dc].length, 0);
  group.append(el('div', { class: 'w-dchead' },
    iconEl('dc', ICON_DC),
    el('span', { class: 'dcname' }, name),
    exists ? null : el('span', { class: 'tag bad' }, 'not on target'),
    el('span', { class: 'grow' }),
    selectedCount ? el('span', { class: 'muted', style: 'font-size:11px' }, plural(selectedCount, 'folder') + ' selected from ' + sources.join(', ')) : null));
  if (exists) wireDropZone(group, name, null);
  else group.append(el('p', { class: 'muted', style: 'padding:6px 7px;font-size:12px' },
    'This datacenter does not exist on the target. It is never created automatically - pick another destination under "Where folders land".'));

  const tgtSet = exists ? new Set(tgtDc.folders.map(pstr)) : new Set();
  const stagedPaths = dcOk ? [...actionsByPath.values()].map(a => a.path).filter(p => !tgtSet.has(pstr(p))) : [...pending.keys()].map(p => p.split('/'));
  const allPaths = (exists ? tgtDc.folders : []).concat(stagedPaths);
  const vmsBy = exists ? vmsByPath(tgtDc) : new Map();
  const keep = keepSet(allPaths, vmsBy, q);
  const root = buildTree(allPaths);
  const treeBox = el('div', { class: 'w-dctree' });
  const draw = (n, into, depth) => {
    for (const k of sortedKids(n)) {
      const p = pstr(k.path);
      if (keep && !keep.has(p)) continue;
      const vms = vmsBy.get(p) || [];
      const hasKids = k.children.size > 0 || vms.length > 0;
      const action = actionsByPath.get(p);
      let tagNode = null, extraTag = null, removeBtn = null, ghost = false;
      if (action) {
        ghost = action.status !== 'exists';
        tagNode = tagEl(action.status);
        if (action.origin === 'ancestor') extraTag = el('span', { class: 'tag', title: 'Pulled in automatically - it must exist before the selected folder below it can be created' }, 'needed parent');
        else if (action.origin === 'dest_parent') extraTag = el('span', { class: 'tag info', title: 'The destination parent you chose - everything selected is nested under it' }, 'destination parent');
        else if (ghost) removeBtn = el('button', { class: 'w-remove', title: 'Remove from selection', onclick: e => { e.stopPropagation(); deselectNode(action.source_dc, action.source_path); } }, '✕');
      } else if (pending.has(p)) {
        ghost = true;
        tagNode = tagEl('pending');
        removeBtn = el('button', { class: 'w-remove', title: 'Remove from selection', onclick: e => { e.stopPropagation(); deselectNode(...pending.get(p)); } }, '✕');
      } else if (!exists) {
        ghost = true;
        extraTag = el('span', { class: 'tag', title: 'Needed so the selected folder below it can exist' }, 'needed parent');
      }
      const row = el('div', { class: 'w-row tgt' + (ghost ? ' ghost' : '') + (action && (action.origin === 'ancestor' || action.origin === 'dest_parent') && ghost ? ' ancestor' : ''),
        title: vms.length ? vms.map(v => v.name).join(', ') : '' },
        el('span', { class: 'caret' }, hasKids ? '▸' : ''),
        iconEl('folder', ICON_FOLDER),
        el('span', { class: 'nm' }, k.name),
        extraTag, el('span', { class: 'grow' }), tagNode, removeBtn);
      row.dataset.key = name + '\u0000' + p;  // landing-row lookup for the fly animation - never built from folder-name text
      if (tgtSet.has(p)) wireDropZone(row, name, k.path);
      if (action && action.reason) row.append(el('span', { class: 'why' }, action.reason));
      if (hasKids) {
        const nk = 'wtgt:' + name + '\u0000' + p;
        const openState = keep ? true : (nk in ui.open ? ui.open[nk] : depth < 1);
        let last = openState;
        const d = el('details', { open: openState, ontoggle: e => { const now = e.target.open; if (now === last) return;
          last = now; ui.open[nk] = now; if (now && !openState) render(); } },
          el('summary', {}, row));
        if (openState) { draw(k, d, depth + 1); vms.forEach(v => d.append(vmRowEl(v))); }
        into.append(d);
      } else into.append(row);
    }
  };
  draw(root, treeBox, 0);
  (vmsBy.get('') || []).filter(v => !q || v.name.toLowerCase().includes(q.toLowerCase())).forEach(v => treeBox.append(vmRowEl(v)));
  if (!treeBox.children.length) treeBox.append(el('p', { class: 'muted', style: 'padding:4px 8px;font-size:12px' }, q ? 'Nothing matches your search.' : 'No folders yet.'));
  group.append(treeBox);
  return group;
}

function sourcePane() {
  const pane = el('div', { class: 'wpane', 'data-role': 'source' });
  pane.append(el('div', { class: 'wpane-h' }, el('span', { class: 'wpane-badge src' }, 'Source'),
    el('b', {}, (S.source.info && S.source.info.host) || 'Not connected yet')));
  pane.append(connectForm('source'));
  if (!S.source.connected) return pane;
  if (!S.source.captured) { pane.append(captureBar()); return pane; }
  if (invCache === false) { pane.append(captureBar(), loadError('source')); return pane; }
  if (invCache === null) { loadInv('source'); pane.append(captureBar(), el('p', { class: 'muted', style: 'padding:11px 13px' }, 'Loading…')); return pane; }
  pane.append(captureBar());
  const sum = S.source.captured;
  const info = el('div', { class: 'wcapture' }, el('p', { class: 'muted', style: 'font-size:12px' },
    plural(sum.datacenters, 'datacenter') + ' · ' + plural(sum.folders, 'folder') + ' · ' + plural(sum.vms, 'VM')),
    searchBox(ui.srcQ, v => { ui.srcQ = v; render(); }, 'src'));
  ((S.source.info && S.source.info.warnings) || []).forEach(w => info.append(el('div', { class: 'note warn', style: 'margin-top:6px;font-size:12px' }, w)));
  pane.append(info);
  const body = el('div', { class: 'wtree', 'data-scroll-key': 'src' });
  invCache.datacenters.forEach(dc => body.append(sourceDcGroup(dc, ui.srcQ)));
  pane.append(body);
  return pane;
}

function targetPane() {
  const pane = el('div', { class: 'wpane', 'data-role': 'target' });
  pane.append(el('div', { class: 'wpane-h' }, el('span', { class: 'wpane-badge tgt' }, 'Target'),
    el('b', {}, (S.target.info && S.target.info.host) || 'Not connected yet')));
  pane.append(connectForm('target'));
  if (!S.target.connected) return pane;
  if (!invCache) { pane.append(el('p', { class: 'muted', style: 'padding:11px 13px' }, 'Capture the source first to see where things would land.')); return pane; }
  if (!S.has_target_snapshot) {
    pane.append(el('div', { class: 'wcapture' }, el('button', { class: 'btn sm primary', disabled: !!ui.busy,
      onclick: () => act('snap', () => api('/api/snapshot-target', {})) },
      ui.busy === 'snap' ? [el('span', { class: 'spinner' }), ' Reading…'] : 'Read target inventory')));
    return pane;
  }
  if (tgtInv === false) { pane.append(loadError('target')); return pane; }
  if (tgtInv === null) { loadInv('target'); pane.append(el('p', { class: 'muted', style: 'padding:11px 13px' }, 'Loading…')); return pane; }
  const info = el('div', { class: 'wcapture' }, el('div', { class: 'row' },
    el('span', { class: 'muted', style: 'font-size:12px' }, plural(tgtInv.datacenters.length, 'datacenter') + ' read on target'),
    el('span', { class: 'grow' }),
    el('button', { class: 'btn xs', disabled: !!ui.busy, onclick: () => { tgtInv = null; act('snap', () => api('/api/snapshot-target', {})); } }, '↻ Re-read')),
    searchBox(ui.tgtQ, v => { ui.tgtQ = v; render(); }, 'tgt'));
  pane.append(info, destinationPanel());
  const body = el('div', { class: 'wtree', 'data-scroll-key': 'tgt' });
  const previewByName = new Map((S.preview ? S.preview.datacenters : []).map(d => [d.name, d]));
  const tgtByName = new Map(tgtInv.datacenters.map(d => [d.name, d]));
  const missing = Object.keys(S.selection).map(destDc).filter(n => !tgtByName.has(n));
  [...tgtByName.keys(), ...new Set(missing)].forEach(n => body.append(targetDcGroup(n, tgtByName.get(n), previewByName.get(n), ui.tgtQ)));
  pane.append(body);
  return pane;
}

function renderWorkspace(m) {
  if (!S.demo && !S.source.connected && !S.target.connected) m.append(el('div', { class: 'card hero' },
    el('div', { class: 'card-h' }, el('h2', {}, 'Welcome to Folder Bridge')),
    el('div', { class: 'card-b' },
      el('p', {}, 'This tool reads the VM folder tree from one vCenter and recreates exactly the folders ',
        el('b', {}, 'you choose'), ' on another — vCenter 8.0 or 9.0, in either direction. Drag a folder from the source onto any datacenter or folder on the target to select it and choose where it lands. Nothing is written until you review and confirm a plan.'),
      el('div', { class: 'row mt' }, el('button', { class: 'btn primary', onclick: () => act('demo', () => api('/api/demo', { enable: true })) }, '▶ Try demo mode'),
        el('span', { class: 'muted' }, 'No vCenter needed — two simulated environments with a guided walkthrough.')),
      el('div', { class: 'note info mt' }, el('b', {}, 'Safety promise:'), ' this tool only ever creates empty folders you selected (and, on Undo, removes folders ',
        'it created that are still empty). It never renames, moves or deletes anything else, and never touches VMs. Credentials stay in memory on this computer.'))));

  const total = S.selection_total;
  const banner = routeBanner({ dcMap: dcMapFrom(S.preview), label: total ? plural(total, 'folder') + ' selected' : '' });
  const arrow = banner.querySelector('.route-arrow');
  if (arrow) { arrow.id = 'route-arrow'; arrow.append(el('small', { id: 'drag-hint', class: 'drag-hint', hidden: true })); }
  m.append(banner);

  m.append(el('div', { class: 'workspace' }, sourcePane(), targetPane()));

  const canPlan = reach('plan');
  m.append(el('div', { class: 'row end wbar' },
    total ? el('button', { class: 'btn ghost', onclick: () => pushSelection({}) }, 'Clear selection') : null,
    el('button', { class: 'btn primary', disabled: !canPlan || !!ui.busy, onclick: () => act('plan', async () => { const r = await api('/api/plan', {}); view = 'plan'; return r; }) },
      'Review plan' + (total ? ' (' + plural(total, 'folder') + ')' : '') + ' →'),
    !canPlan ? el('span', { class: 'muted' },
      !total ? 'Drag a folder from the source into the target to choose what to replicate'
        : !(S.source.connected && S.target.connected) ? 'Connect both sides to continue'
        : !S.source.captured ? 'Capture the source to continue' : 'Select at least one folder to continue') : null));
}

/* ---------- plan ---------- */
const KPI_COLOR = { create: 'var(--ok)', exists: 'var(--muted)', conflict: 'var(--warn)', blocked: 'var(--bad)', missing_dc: 'var(--bad)', extra: 'var(--accent)' };
function renderPlan(m) {
  const p = S.plan;
  if (!p) { m.append(el('div', { class: 'card' }, el('div', { class: 'card-b' }, el('p', {}, 'No plan yet.'),
    el('button', { class: 'btn primary mt', onclick: () => act('plan', () => api('/api/plan', {})) }, 'Build plan')))); return; }
  m.append(routeBanner({ dcMap: dcMapFrom(p), label: p.nothing_selected ? '' : plural(p.summary.create, 'to create'),
    onArrow: p.nothing_selected ? null : () => { ui.filter = 'create'; render(); } }));
  if (p.nothing_selected) {
    m.append(el('div', { class: 'card' }, el('div', { class: 'card-b' },
      el('div', { class: 'callout warn' }, el('div', { class: 'ic' }, '!'),
        el('div', {}, el('h3', {}, 'Nothing selected'), el('p', {}, 'Go back to the workspace and choose at least one folder.'))))));
    m.append(el('div', { class: 'row end' }, el('button', { class: 'btn primary', onclick: () => { view = 'workspace'; render(); } }, '← Back to workspace')));
    return;
  }
  const c = p.summary;
  const FILTER_FOR = { create: 'create', exists: 'exists', conflict: 'issues', blocked: 'issues' };
  const card = el('div', { class: 'card' }, el('div', { class: 'card-h' }, el('h2', {}, 'Review the plan')),
    el('div', { class: 'card-b' },
      el('p', {}, 'Comparing ', el('b', {}, p.source_host), ' → ', el('b', {}, p.target_host), ' for the ',
        el('b', {}, plural(S.selection_total, 'folder')), ' you selected across ', el('b', {}, plural(p.datacenters.length, 'datacenter')),
        '. The target was just re-read, so this is up to date. ', el('b', {}, 'Nothing has been changed yet.')),
      el('div', { class: 'kpis' }, [['create', 'to create'], ['exists', 'already exist'], ['conflict', 'conflicts'], ['blocked', 'blocked'],
        ['missing_dc', 'datacenters missing'], ['extra', 'only on target']].map(([k, l]) =>
        el('div', { class: 'kpi' + (FILTER_FOR[k] ? ' link' : ''), style: '--c:' + KPI_COLOR[k],
          onclick: FILTER_FOR[k] ? () => { ui.filter = FILTER_FOR[k]; render(); } : null },
          el('div', { class: 'v' }, c[k]), el('div', { class: 'l' }, l))))));
  const body = card.lastChild;
  p.datacenters.filter(d => d.status === 'missing_dc').forEach(d => body.append(el('div', { class: 'note warn' }, tagEl('missing_dc', d.name), ' ' + d.reason)));
  if (c.conflict || c.blocked) body.append(el('div', { class: 'note warn' }, 'Conflicts and blocked folders are ', el('b', {}, 'skipped'), ' (the tool never renames or merges). Fix the name on the target in vCenter, then rebuild the plan.'));
  const filt = [['all', 'Everything'], ['create', 'To create'], ['exists', 'Existing'], ['issues', 'Problems']];
  body.append(el('div', { class: 'tabs' }, filt.map(([k, l]) => el('button', { class: 'chip' + (ui.filter === k ? ' on' : ''), onclick: () => { ui.filter = k; render(); } }, l))));
  const filter = ui.filter === 'all' ? null : ui.filter === 'issues' ? st => ['conflict', 'blocked'].includes(st) : st => st === ui.filter;
  body.append(moveList(p, { filter, showExtras: true, scrollKey: 'plan' }));
  m.append(card);
  m.append(el('div', { class: 'row end' }, el('button', { class: 'btn', onclick: () => { view = 'workspace'; render(); } }, '← Back to workspace'),
    el('button', { class: 'btn', onclick: () => act('plan', () => api('/api/plan', {})) }, '↻ Rebuild plan'),
    el('button', { class: 'btn primary', onclick: () => { view = 'apply'; render(); } }, 'Next: Replicate →')));
}

/* ---------- apply ---------- */
function logBox(job) {
  const box = el('div', { class: 'log', role: 'log' }, (job.log || []).map(l => el('div', { class: 'ln ' + l.result }, l.message)));
  setTimeout(() => { box.scrollTop = box.scrollHeight; }); return box;
}
function renderApply(m) {
  const p = S.plan, n = p ? p.summary.create : 0, job = S.job, running = job && job.state === 'running';
  m.append(routeBanner({ dcMap: dcMapFrom(p), label: p ? plural(n, 'to create') : '' }));
  const card = el('div', { class: 'card' }, el('div', { class: 'card-h' }, el('h2', {}, 'Replicate the folders')));
  const body = el('div', { class: 'card-b' }); card.append(body);
  if (!p) { body.append(el('p', {}, 'Build a plan first.')); m.append(card); return; }
  body.append(el('p', {}, n ? [el('b', {}, plural(n, 'folder')), ' will be created on ', el('b', {}, p.target_host), '.'] : 'Nothing to create — the target already matches your selection (for everything that can be replicated).'),
    el('ul', { style: 'margin:.6rem 0 0;padding-left:1.1rem' }, el('li', {}, 'Only the folders you selected (and their required parents) are created. Nothing is renamed, moved or deleted. No VM is touched.'),
      el('li', {}, 'Right before the run the target is re-read, and your current selection is re-applied; anything that appeared in the meantime is skipped, never duplicated.'),
      el('li', {}, 'Every change is recorded in an audit log, and Undo can remove exactly what the most recent run created (only while still empty). An earlier run can still be undone from the CLI with ',
        el('code', {}, 'vcfa-folders rollback --log <file>'), '.')));
  if (n && !running) {
    body.append(el('div', { class: 'row mt' }, el('button', { class: 'btn', disabled: !!ui.busy, onclick: () => act('dry', () => api('/api/apply', { dry_run: true })) }, '1. Dry run (changes nothing)')));
    body.append(el('label', { for: 'cf' }, '2. When you are happy, type REPLICATE to enable the real run'),
      el('div', { class: 'row' }, el('input', { id: 'cf', class: 'input', type: 'text', value: ui.confirm, placeholder: 'REPLICATE', style: 'max-width:14rem', autocomplete: 'off',
        oninput: e => { ui.confirm = e.target.value; document.getElementById('go').disabled = ui.confirm.trim() !== 'REPLICATE'; } }),
        el('button', { id: 'go', class: 'btn primary', disabled: ui.confirm.trim() !== 'REPLICATE', onclick: () => act('apply', async () => { const r = await api('/api/apply', { dry_run: false, confirm: ui.confirm.trim() }); ui.confirm = ''; return r; }) },
          'Create ' + plural(n, 'folder'))));
  }
  if (job && job.kind) {
    const pct = job.total ? Math.round(100 * job.done / job.total) : (job.state === 'done' ? 100 : 0);
    const title = job.kind === 'undo' ? 'Undo' : (job.result && job.result.dry_run) ? 'Dry run' : 'Replication';
    body.append(el('h3', { class: 'mt' }, title, running ? ' — working…' : ''),
      el('div', { class: 'progress' }, el('i', { style: 'width:' + pct + '%' })), logBox(job));
    const r = job.result;
    if (job.state === 'error') body.append(el('div', { class: 'note warn' }, 'Stopped: ' + r.error));
    else if (r && job.state === 'done') {
      const k = r.counts, ok = r.ok !== false;
      body.append(el('div', { class: 'note' + (ok ? ' ok' : ' warn') }, ok ? '✓ ' : '⚠ ',
        r.kind === 'rollback' ? `${k.removed} removed, ${k.kept} kept (not empty), ${k.gone} already gone, ${k.failed} failed.`
          : r.dry_run ? `Dry run: ${k.would_create} folders would be created. Nothing was changed.`
          : `${k.created} created, ${k.skipped} skipped, ${k.failed} failed. ${r.aborted || ''}`,
        r.log_file ? el('div', { class: 'hint' }, 'Audit log: ' + r.log_file) : null));
      if (r.kind === 'apply' && !r.dry_run && ok) body.append(el('p', { class: 'hint' }, 'Tip: the plan above has been refreshed from the target — go back to "Review plan" to confirm your selected folders now show as existing.'));
    }
  }
  m.append(card);
  if (S.can_undo && !running) m.append(el('div', { class: 'card' }, el('div', { class: 'card-h' }, el('h3', {}, 'Undo this run')),
    el('div', { class: 'card-b' },
      el('p', {}, 'Removes only the folders the most recent run created, and only if they are still empty. Anything that has since received VMs or sub-folders is kept.'),
      el('div', { class: 'row mt' }, el('input', { class: 'input', type: 'text', placeholder: 'type UNDO', style: 'max-width:12rem', value: ui.undoConfirm, autocomplete: 'off',
        oninput: e => { ui.undoConfirm = e.target.value; document.getElementById('undo').disabled = ui.undoConfirm.trim() !== 'UNDO'; } }),
        el('button', { id: 'undo', class: 'btn danger', disabled: ui.undoConfirm.trim() !== 'UNDO', onclick: () => act('undo', async () => { const r = await api('/api/undo', { confirm: 'UNDO' }); ui.undoConfirm = ''; return r; }) }, 'Undo')))));
  m.append(el('div', { class: 'row end' }, el('button', { class: 'btn', onclick: () => { view = 'plan'; render(); } }, '← Back to plan')));
}

/* ---------- demo coach ---------- */
const COACH = {
  workspace: ['Welcome to demo mode', [
    'Both vCenters are <b>simulated in memory</b> — <b>vCenter 8.0</b> (source, left) and <b>vCenter 9.0</b> (target, right). No network traffic, nothing real is touched.',
    'Capture the source (read-only — it only reads folders and VMs). Then drag a folder from the left onto a datacenter or folder on the right to select it and set where it lands (or use <b>Where folders land</b>); dropping it pulls in everything inside it too. The + button on a row does the same thing without dragging.',
    'The target pane shows exactly what is already there, plus what would be newly created once you drop something. The target is only read once per "Read target"/"Re-read" click, never on every drag.'],
    'Pick at least one folder, then click <b>Review plan</b>.'],
  plan: ['Step 2: the plan (still read-only)', [
    'The tool re-reads the target and compares <i>only the folders you selected</i>. Each one gets a label:',
    '<b>will be created</b> – missing on target.<br><b>already exists</b> – nothing to do.<br><b>conflict</b> – e.g. target has <code>development</code> but source has <code>Development</code>. Skipped, never renamed.<br><b>blocked</b> – inside a conflict, so skipped too.',
    '<b>datacenter missing</b> – a selected datacenter is not on the target at all. The tool never creates datacenters.',
    '<b>only on target</b> – anything in scope but outside your selection, left completely alone.'],
    'Use the filter tabs, then continue to <b>Replicate</b>.'],
  apply: ['Step 3: replicate (the only step that writes)', [
    'Do the <b>Dry run</b> first — it lists exactly what would happen and changes nothing.',
    'Then type <code>REPLICATE</code> and press <b>Create folders</b>. Watch the progress bar and log.',
    'Afterwards go back to <b>Review plan</b>: your selected folders should now say "already exists" (conflicts remain — they need a human decision).',
    'Finally try <b>Undo</b> — it removes just the folders this run created. Use <b>Reset demo</b> any time to start over.'],
    'On a real vCenter the exact same screens appear.'],
};
function renderCoach() {
  const c = document.getElementById('coach');
  c.hidden = !S.demo;
  if (!S.demo) return;
  const [title, paras, next] = COACH[view] || COACH.workspace;
  const card = el('div', { class: 'card coach-card' }, el('div', { class: 'card-h' }, el('h3', {}, '🎓 ' + title)), el('div', { class: 'card-b' }));
  const body = card.lastChild;
  const html = (tag, h) => { const e = el(tag); e.innerHTML = h; return e; };  // static strings written above only
  paras.forEach(h => body.append(html('p', h)));
  body.append(html('div', '<b>Next:</b> ' + next));
  body.lastChild.className = 'peek';
  body.append(el('div', { class: 'row mt' }, el('button', { class: 'btn sm', onclick: () => { invCache = null; tgtInv = null; act('demo', () => api('/api/demo', { enable: true })).then(() => { view = 'workspace'; render(); }); } }, '↺ Reset demo'),
    S.demo_locked
      ? el('span', { class: 'small muted', title: 'This server was started for LAN demo viewing, so leaving demo mode (which would let someone type in a real vCenter password) is turned off here.' }, 'Exit demo (disabled on this network-shared server)')
      : el('button', { class: 'btn sm ghost', onclick: () => { invCache = null; tgtInv = null; act('demo', () => api('/api/demo', { enable: false })).then(() => { view = 'workspace'; render(); }); } }, 'Exit demo')));
  c.replaceChildren(card);
}

/* ---------- main ---------- */
/* "Where did it land" flight: selectNode() stashes ui.fly = {key, fromRect, name, t} and
   this runs after every render until it finds that row (the render right after a drop/+
   click still shows the old selection - the one after the server round-trip has it) or
   two seconds pass. Reduced-motion/motion-off skips the flight itself but keeps the pulse,
   so the "it landed here" signal survives even with the travelling ghost turned off. */
function runFly() {
  if (!ui.fly) return;
  const fly = ui.fly;
  const row = [...document.querySelectorAll('.wpane[data-role="target"] .w-row.tgt')].find(r => r.dataset.key === fly.key);
  if (!row) { if (Date.now() - fly.t > 2000) ui.fly = null; return; }
  ui.fly = null;
  const wtree = row.closest('.wtree');
  if (wtree) { const r = row.getBoundingClientRect(), w = wtree.getBoundingClientRect();
    if (r.top < w.top || r.bottom > w.bottom) wtree.scrollTop += (r.top - w.top) - w.height / 2 + r.height / 2; }
  requestAnimationFrame(() => {
    const toRect = row.getBoundingClientRect();
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches || document.body.dataset.motion === 'off';
    if (!reduced) {
      const speed = parseFloat(getComputedStyle(document.body).getPropertyValue('--motion-speed')) || 1;
      const ghost = el('div', { class: 'fly-ghost' }, iconEl('folder', ICON_FOLDER), el('span', {}, fly.name));
      ghost.style.cssText = 'left:' + fly.fromRect.left + 'px;top:' + fly.fromRect.top + 'px;width:' + fly.fromRect.width + 'px;height:' + fly.fromRect.height + 'px;';
      document.body.append(ghost);
      requestAnimationFrame(() => {
        ghost.style.transform = 'translate(' + (toRect.left - fly.fromRect.left) + 'px,' + (toRect.top - fly.fromRect.top) + 'px)';
        ghost.style.opacity = '0';
      });
      setTimeout(() => ghost.remove(), 480 * speed);
    }
    row.classList.add('just-landed');
    setTimeout(() => row.classList.remove('just-landed'), 1200);
  });
}
function render() {
  if (!S) return;
  if (!reach(view)) view = 'workspace';
  if (!S.source.captured) invCache = null;
  if (!S.target.connected) tgtInv = null;
  renderNav(); renderTopbar(); renderCoach(); renderSideFoot();
  const m = document.getElementById('view');
  const scrolls = {};
  m.querySelectorAll('[data-scroll-key]').forEach(n => { scrolls[n.dataset.scrollKey] = n.scrollTop; });
  m.replaceChildren();
  ({ workspace: renderWorkspace, plan: renderPlan, apply: renderApply })[view](m);
  m.querySelectorAll('[data-scroll-key]').forEach(n => { if (n.dataset.scrollKey in scrolls) n.scrollTop = scrolls[n.dataset.scrollKey]; });
  runFly();
}
refresh().catch(e => { document.getElementById('view').textContent = 'Cannot reach the app: ' + e.message + '. Open the exact link printed in the terminal.'; });
