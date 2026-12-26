// Qimma Hub: static front end. All data access is checked on the server:
// reads by row level security, writes and file links by the hub-api function.
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

const sb = createClient(SUPABASE_URL, SUPABASE_KEY);
const $app = document.getElementById('app');
const $dlg = document.getElementById('dlg');
const $dlg2 = document.getElementById('dlg2');
const $toast = document.getElementById('toast');
const RETENTION_DAYS = 7;
const ZIP_LIB = 'https://cdn.jsdelivr.net/npm/client-zip@2.6.0/index.js';
const ZIP_MEMORY_LIMIT = 1024 ** 3; // largest folder zipped in memory when the browser cannot write straight to disk
const UPLOAD_WORKERS = 3;
const JUNK = /^(\.DS_Store|Thumbs\.db|desktop\.ini|\._.*)$/i;
const DAY = 86400000;
const REGIONS = ['BGD', 'KRG'];
const LINK_DAYS = 7;       // an outside link works this long
const LINK_DOWNLOADS = 50; // and for this many downloads
const LINK_COLUMNS = 'id,file_id,file_name,created_by,note,created_at,expires_at,revoked_at,revoked_by,download_count,max_downloads,last_download_at';
const DATA_FRESH_MS = 5 * 60000; // a data folder listing is read again after this long
const DATA_STALE_HOURS = 36;     // a data folder not refreshed for this long gets a warning
const DATA_MARK = 'Data · ';     // how a data download is named in the download log

const S = {
  user: null, me: null, depts: [], users: [], files: [], recips: [], events: [],
  companies: [], sections: [], userCos: [], links: [], linkFilter: 'active',
  folder: null, sec: 'all', hqFilter: 'all', temp: null, open: new Set(), dl: new Map(),
  data: null, dataOf: null, // read-only data folders: my own, and the one the admin has open
};
// Upload panel state (one panel at a time: inline on My space, or in the dialog).
// The page an outside person sees when they open a download link (no sign-in).
const P = { on: location.hash.startsWith('#/s/'), token: '', info: null, error: '', busy: false };
const U = { host: null, title: '', lock: false, scope: 'private', deptId: null, region: null, companyId: null, sectionId: null, label: '', recipients: new Set(), files: [], busy: false };

// ------------------------------------------------------------------ helpers

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const deptById = (id) => S.depts.find((d) => d.id === id);
const userById = (id) => S.users.find((u) => u.id === id);
const userName = (id) => userById(id)?.full_name ?? 'Unknown user';
const deptName = (id) => deptById(id)?.name ?? '';
const isSuper = () => S.me && (S.me.role === 'hq' || S.me.role === 'admin');
const isAdmin = () => S.me && S.me.role === 'admin';
const isDesigner = () => S.me && S.me.role === 'designer';
const superUser = (u) => u && (u.role === 'hq' || u.role === 'admin');
const canManage = (f) => isSuper() || f.owner_id === S.me.id;
const live = () => S.files.filter((f) => !f.deleted_at);
const initials = (name) => String(name ?? '?').trim().split(/\s+/).slice(0, 2).map((p) => p[0] ?? '').join('').toUpperCase() || '?';
const extOf = (name) => { const m = /\.([A-Za-z0-9]{1,5})$/.exec(name ?? ''); return m ? m[1].toUpperCase() : 'FILE'; };
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const peopleCount = (n) => (n === 1 ? '1 person' : `${n} people`);

// The tree of spaces: department -> region -> company line. A node is { deptId, region, companyId }.
const companyName = (id) => S.companies.find((c) => c.id === id)?.name ?? '';
const sectionName = (id) => S.sections.find((s) => s.id === id)?.name ?? '';
const companiesOf = (userId) => S.userCos.filter((r) => r.user_id === userId).map((r) => r.company_id);
const inRegion = (u, region) => u.region === 'ALL' || u.region === region;
const onLine = (u, companyId) => Boolean(u.all_companies) || S.userCos.some((r) => r.user_id === u.id && r.company_id === companyId);
const belongs = (u, node) => (!node.region || inRegion(u, node.region)) && (!node.companyId || onLine(u, node.companyId));
const fileNode = (f) => ({ deptId: f.department_id, region: f.region ?? null, companyId: f.company_id ?? null });
const atNode = (f, node) => f.department_id === node.deptId && (f.region ?? null) === (node.region ?? null) && (f.company_id ?? null) === (node.companyId ?? null);
const nodeHref = (n) => `#/dept/${n.deptId}${n.region ? `/r/${n.region}` : ''}${n.companyId ? `/c/${n.companyId}` : ''}`;
const nodeLabel = (n) => [deptName(n.deptId), n.region, n.companyId ? companyName(n.companyId) : ''].filter(Boolean).join(' · ');

// Regions of a department that the signed-in person may open.
function regionsOf(deptId) {
  if (!deptById(deptId)?.has_regions) return [];
  if (isSuper() || isDesigner()) return REGIONS;
  return S.me.department_id === deptId ? REGIONS.filter((r) => inRegion(S.me, r)) : [];
}

// Company lines under a region: only lines that have people or files there, and only the viewer's own lines.
function linesOf(deptId, region) {
  const staff = new Set(S.users.filter((u) => u.is_active && u.department_id === deptId && inRegion(u, region)).map((u) => u.id));
  const used = new Set(S.userCos.filter((r) => staff.has(r.user_id)).map((r) => r.company_id));
  for (const f of S.files) if (!f.deleted_at && f.department_id === deptId && f.region === region && f.company_id) used.add(f.company_id);
  const everything = isSuper() || isDesigner();
  return S.companies.filter((c) => used.has(c.id) && (everything || onLine(S.me, c.id)));
}

// Every node of the signed-in person's own department that they can share into.
function myNodes() {
  const base = { deptId: S.me.department_id, region: null, companyId: null };
  const out = [base];
  if (isDesigner()) return out;
  for (const r of regionsOf(base.deptId)) {
    out.push({ ...base, region: r });
    for (const c of linesOf(base.deptId, r)) out.push({ ...base, region: r, companyId: c.id });
  }
  return out;
}

function parseNode(parts) {
  return { deptId: parts[1], region: parts[2] === 'r' ? parts[3] ?? '' : null, companyId: parts[2] === 'r' && parts[4] === 'c' ? parts[5] ?? '' : null };
}

function nodeAllowed(node) {
  if (!deptById(node.deptId) || (!isSuper() && node.deptId !== S.me.department_id)) return false;
  if (node.region !== null && !regionsOf(node.deptId).includes(node.region)) return false;
  return node.companyId === null || linesOf(node.deptId, node.region).some((c) => c.id === node.companyId);
}

// What a person may see, in words, for the admin and overview tables.
function scopeLabel(u) {
  if (superUser(u)) return 'Everything';
  if (u.role === 'designer') return 'Designs only';
  if (!deptById(u.department_id)?.has_regions) return 'Whole department';
  const lines = companiesOf(u.id).map(companyName).filter(Boolean);
  if (!u.region && !u.all_companies && !lines.length) return 'Department level only';
  const region = u.region === 'ALL' ? 'All regions' : u.region || 'No region';
  return `${region} · ${u.all_companies ? 'all lines' : lines.length > 2 ? `${lines.slice(0, 2).join(', ')} +${lines.length - 2}` : lines.join(', ') || 'no line'}`;
}

function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

function fmtDate(value, withTime = false) {
  if (!value) return 'Never';
  const d = new Date(value), now = new Date();
  const dayStart = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((dayStart(now) - dayStart(d)) / DAY);
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (diff === 0) return withTime ? `Today ${time}` : 'Today';
  if (diff === 1) return withTime ? `Yesterday ${time}` : 'Yesterday';
  const opts = { day: 'numeric', month: 'short' };
  if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString('en-GB', opts);
}

// A date in the middle of a sentence: "today 11:53" and "yesterday", but "17 Dec" keeps its capital.
const fmtDateIn = (value, withTime = false) => fmtDate(value, withTime).replace(/^(Today|Yesterday|Never)/, (m) => m.toLowerCase());

// A moment as "27 Dec 18:40", for dates that matter to the hour.
function fmtWhen(value) {
  const d = new Date(value);
  return `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
}

// Whether an outside link still works, as [style, label].
function linkState(l) {
  if (l.revoked_at) return ['off', 'Cancelled'];
  if (new Date(l.expires_at).getTime() <= Date.now()) return ['off', 'Expired'];
  const f = l.file_id ? S.files.find((x) => x.id === l.file_id) : null;
  if (!f) return ['off', 'File removed'];
  if (f.deleted_at) return ['temp', 'File in recycle bin'];
  if (l.download_count >= l.max_downloads) return ['off', 'Download limit reached'];
  return ['', 'Active'];
}
const linkWorks = (l) => linkState(l)[1] === 'Active';

let toastTimer;
function toast(message, isError = false) {
  $toast.textContent = message;
  $toast.className = `show${isError ? ' err' : ''}`;
  // Shown as a popover where the browser supports it, so the message sits above an open dialog.
  const popover = (open) => { try { if ($toast.matches(':popover-open')) $toast.hidePopover(); if (open) $toast.showPopover(); } catch { /* plain toast */ } };
  if ($toast.showPopover) popover(true);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $toast.className = ''; if ($toast.showPopover) popover(false); }, isError ? 7000 : 3500);
}

async function api(action, payload = {}, fn = 'hub-api') {
  const { data, error } = await sb.functions.invoke(fn, { body: { action, ...payload } });
  if (error) {
    let message = error.message, code = 'error';
    try { const j = await error.context.json(); message = j.error || message; code = j.code || code; } catch { /* keep default */ }
    const e = new Error(message); e.code = code; throw e;
  }
  return data;
}

async function fetchAll(table, orderings, maxPages = 20, columns = '*') {
  const out = [];
  for (let page = 0; page < maxPages; page++) {
    let q = sb.from(table).select(columns);
    for (const [col, asc] of orderings) q = q.order(col, { ascending: asc });
    const { data, error } = await q.range(page * 1000, page * 1000 + 999);
    if (error) throw error;
    out.push(...data);
    if (data.length < 1000) break;
  }
  return out;
}

async function loadData() {
  const [depts, users, files, recips, events, companies, sections, userCos, links] = await Promise.all([
    fetchAll('hub_departments', [['name', true]]),
    fetchAll('hub_users', [['full_name', true], ['id', true]]),
    fetchAll('hub_files', [['created_at', false], ['id', true]]),
    fetchAll('hub_file_recipients', [['file_id', true], ['user_id', true]]),
    fetchAll('hub_events', [['id', false]], 5),
    fetchAll('hub_companies', [['name', true]]),
    fetchAll('hub_sections', [['sort', true], ['name', true]]),
    fetchAll('hub_user_companies', [['user_id', true], ['company_id', true]]),
    fetchAll('hub_links', [['created_at', false], ['id', true]], 5, LINK_COLUMNS),
  ]);
  const dl = new Map();
  for (const e of events) if (e.action === 'download' && e.file_id) { if (!dl.has(e.file_id)) dl.set(e.file_id, []); dl.get(e.file_id).push(e); }
  Object.assign(S, { depts, users, files: files.filter((f) => f.status === 'active'), recips, events, dl, companies, sections, userCos, links });
  if (S.me) S.me = users.find((u) => u.id === S.me.id) ?? S.me; // picks up a region or company change made by the admin
}

// Read-only data folders. The hub-data function lists them straight from storage: a person's own folder,
// or, for the admin, anyone's. The listing is kept for a few minutes and read again when a data page opens.
const dataNav = () => Boolean(S.me) && (isAdmin() || Boolean(S.data?.files?.length));
const onData = () => /^#\/data(\/|$)/.test(location.hash);
const dataTarget = (userId) => (userId && userId !== S.me.id && isAdmin() && userById(userId) ? userId : null);
const dataFor = (other) => (other ? (S.dataOf?.userId === other ? S.dataOf : null) : S.data);
function openData(userId, force = false) {
  const other = dataTarget(userId), cur = dataFor(other), meId = S.me.id;
  if (cur && (cur.loading || (!force && Date.now() - cur.at < DATA_FRESH_MS))) return;
  const hold = { state: 'ok', files: [], folder: '', error: '', ...cur, userId: other, loading: true };
  if (other) S.dataOf = hold; else S.data = hold;
  const shown = dataNav();
  api('list', other ? { userId: other } : {}, 'hub-data')
    .then((r) => ({ state: r.state, files: r.files ?? [], folder: r.folder ?? '', error: '' }), (e) => ({ state: 'error', files: [], folder: '', error: e.message || 'The data folder could not be read.' }))
    .then((r) => {
      if (!S.me || S.me.id !== meId) return; // signed out, or someone else signed in, while it loaded
      const next = { ...r, userId: other, loading: false, at: Date.now() };
      if (!other) S.data = next; else if (S.dataOf?.userId === other) S.dataOf = next; else return;
      if ((onData() || shown !== dataNav()) && !$dlg.open && !$dlg2.open && !S.me.must_change_password) render();
    });
}

const recipientsOf = (fileId) => S.recips.filter((r) => r.file_id === fileId).map((r) => r.user_id);
const sentTo = (userId) => { const ids = new Set(S.recips.filter((r) => r.user_id === userId).map((r) => r.file_id)); return live().filter((f) => f.scope === 'direct' && ids.has(f.id)); };
const downloadsOf = (fileId) => S.dl.get(fileId) ?? [];
const openedBy = (fileId, userId) => downloadsOf(fileId).some((e) => e.actor_id === userId);
const partsOf = (f) => (f._bundle ? f._bundle.files : [f]);
const isNewForMe = (f) => f.owner_id !== S.me.id && !partsOf(f).some((c) => openedBy(c.id, S.me.id));

// Files uploaded together as a folder are shown as one row that can be opened.
function collapse(files) {
  const out = [], groups = new Map();
  for (const f of files) {
    if (!f.bundle_id) { out.push(f); continue; }
    let g = groups.get(f.bundle_id);
    if (!g) { g = { ...f, name: f.bundle_name || 'Folder', size_bytes: 0, _bundle: { id: f.bundle_id, files: [] } }; groups.set(f.bundle_id, g); out.push(g); }
    g._bundle.files.push(f);
    g.size_bytes += Number(f.size_bytes || 0);
    if (f.created_at > g.created_at) g.created_at = f.created_at;
  }
  return out;
}
const byPath = (a, b) => `${a.rel_dir || ''}/${a.name}`.localeCompare(`${b.rel_dir || ''}/${b.name}`);
const expand = (files, cells) => collapse(files).flatMap((e) => [cells(e), ...(e._bundle && S.open.has(e._bundle.id) ? [...e._bundle.files].sort(byPath).map((c) => cells({ ...c, _child: true })) : [])]);

function visibilityLabel(f) {
  if (f.scope === 'private') return 'You and HQ';
  if (f.scope === 'dept_member') return `Everyone in ${nodeLabel(fileNode(f))}`;
  if (f.scope === 'dept_hq') return `${nodeLabel(fileNode(f))} · From HQ${f.section_id ? ` · ${sectionName(f.section_id)}` : ''}`;
  if (f.scope === 'dept_design') return `${nodeLabel(fileNode(f))} · Designs${f.folder_label ? ` · ${f.folder_label}` : ''}`;
  const names = recipientsOf(f.id).map(userName);
  return `Sent to ${names.slice(0, 2).join(', ')}${names.length > 2 ? ` +${names.length - 2}` : ''}`;
}

function openedLabel(f) {
  const others = partsOf(f).flatMap((c) => downloadsOf(c.id)).filter((e) => e.actor_id !== f.owner_id).sort((a, b) => b.id - a.id);
  if (!others.length) return 'not opened yet';
  const people = new Set(others.map((e) => e.actor_id));
  const last = others[0];
  return people.size === 1 ? `downloaded by ${userName(last.actor_id)} ${fmtDateIn(last.at)}` : `${peopleCount(people.size)} downloaded it`;
}

function wasIn(f) {
  const owner = userName(f.owner_id);
  if (f.scope === 'dept_hq') return `${nodeLabel(fileNode(f))} · From HQ${f.section_id ? ` · ${sectionName(f.section_id)}` : ''}`;
  if (f.scope === 'dept_design') return `${nodeLabel(fileNode(f))} · Designs`;
  if (f.scope === 'dept_member') return `${nodeLabel(fileNode(f))} · ${owner}`;
  if (f.scope === 'direct') return `Sent files · ${owner}`;
  return `My space · ${owner}`;
}

// The same, as a two-line table cell: region on top, company lines underneath.
function scopeCell(u) {
  const [first, ...rest] = scopeLabel(u).split(' · ');
  return `<div class="fn" title="${esc(scopeLabel(u))}"><span class="cut muted">${esc(first)}</span>${rest.length ? `<span class="meta">${esc(rest.join(' · '))}</span>` : ''}</div>`;
}

// ------------------------------------------------------------------ icons

const svg = (paths, size = 18) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const I = {
  folder: svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path>'),
  user: svg('<circle cx="12" cy="8" r="4"></circle><path d="M4 20a8 8 0 0 1 16 0"></path>'),
  users: svg('<circle cx="9" cy="8" r="3.5"></circle><path d="M2.5 20a6.5 6.5 0 0 1 13 0"></path><path d="M16 4.8a3.5 3.5 0 0 1 0 6.4"></path><path d="M18 14.5a6.5 6.5 0 0 1 3.5 5.5"></path>'),
  grid: svg('<rect x="4" y="4" width="7" height="7" rx="1.5"></rect><rect x="13" y="4" width="7" height="7" rx="1.5"></rect><rect x="4" y="13" width="7" height="7" rx="1.5"></rect><rect x="13" y="13" width="7" height="7" rx="1.5"></rect>'),
  bin: svg('<path d="M4 7h16"></path><path d="M9 7V4h6v3"></path><path d="M6 7l1 13h10l1-13"></path>'),
  lock: svg('<rect x="5" y="11" width="14" height="9" rx="2"></rect><path d="M8 11V8a4 4 0 0 1 8 0v3"></path>', 16),
  upload: svg('<path d="M12 16V5"></path><path d="M7 9l5-5 5 5"></path><path d="M5 20h14"></path>'),
  download: svg('<path d="M12 4v11"></path><path d="M7 11l5 5 5-5"></path><path d="M5 20h14"></path>', 16),
  trash: svg('<path d="M4 7h16"></path><path d="M9 7V4h6v3"></path><path d="M6 7l1 13h10l1-13"></path>', 16),
  x: svg('<path d="M6 6l12 12"></path><path d="M18 6L6 18"></path>', 14),
  link: svg('<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"></path><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"></path>', 16),
  clock: svg('<circle cx="12" cy="12" r="8.5"></circle><path d="M12 7.5V12l3 2"></path>', 16),
  data: svg('<ellipse cx="12" cy="6" rx="7" ry="3"></ellipse><path d="M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6"></path><path d="M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6"></path>'),
  chart: svg('<path d="M4 20h16"></path><path d="M7 16v-5"></path><path d="M12 16V6"></path><path d="M17 16V9"></path>'),
};

// ------------------------------------------------------------------ shared pieces

function fileCell(f, meta = '', showNew = false) {
  const chip = showNew ? '<span class="chip new">New</span>' : '';
  if (f._bundle) {
    const open = S.open.has(f._bundle.id);
    return `<div class="fname"><span class="ext dir">${I.folder}</span><span class="fn"><span class="nm" title="${esc(f.name)}">${esc(f.name)}</span><span class="meta"><button type="button" class="linkish" data-act="toggle-bundle" data-id="${f._bundle.id}" aria-expanded="${open}">${open ? 'Hide files' : 'Show files'}</button> · ${plural(f._bundle.files.length, 'file')}${meta ? ` · ${esc(meta)}` : ''}</span></span>${chip}</div>`;
  }
  if (f._child) meta = f.rel_dir || '';
  return `<div class="fname${f._child ? ' child' : ''}"><span class="ext">${esc(extOf(f.name))}</span><span class="fn"><span class="nm" title="${esc(f.name)}">${esc(f.name)}</span>${meta ? `<span class="meta">${esc(meta)}</span>` : ''}</span>${f._child ? '' : chip}</div>`;
}

function fileActions(f, extra = '') {
  if (f._bundle) {
    return `<div class="acts"><button type="button" class="btn" data-act="download-bundle" data-id="${f._bundle.id}" data-name="${esc(f.name)}">${I.download}Download all</button>${canManage(f) ? `<button type="button" class="btn icon" data-act="delete-bundle" data-id="${f._bundle.id}" aria-label="Delete folder ${esc(f.name)}">${I.trash}</button>` : ''}</div>`;
  }
  return `<div class="acts"><button type="button" class="btn" data-act="download" data-id="${f.id}">${I.download}Download</button>${extra}${canManage(f) ? `<button type="button" class="btn icon" data-act="delete" data-id="${f.id}" aria-label="Delete ${esc(f.name)}">${I.trash}</button>` : ''}</div>`;
}

// "Link" makes a download link for someone outside the hub. Only for single files the person uploaded themselves.
const linkButton = (f) => (!f._bundle && f.owner_id === S.me.id ? `<button type="button" class="btn" data-act="link-new" data-id="${f.id}" title="Make a download link for someone outside the hub">${I.link}Link</button>` : '');

// Rows of the outside-links tables. withMaker adds who made the link (the HQ view).
function linkRows(links, withMaker) {
  return links.map((l) => {
    const [style, label] = linkState(l);
    const who = withMaker ? `<div class="who"><span class="avatar sm">${esc(initials(userName(l.created_by)))}</span><span class="cut">${esc(userName(l.created_by))}</span></div>` : '';
    const used = `<div class="fn"><span class="muted">${l.download_count} of ${l.max_downloads}</span>${l.last_download_at ? `<span class="meta">last ${esc(fmtDateIn(l.last_download_at, true))}</span>` : ''}</div>`;
    const end = label === 'Active' ? `<button type="button" class="btn" data-act="link-cancel" data-id="${l.id}">Cancel link</button>` : `<span class="status ${style}">${label}</span>`;
    return `<div class="fname"><span class="ext">${esc(extOf(l.file_name))}</span><span class="fn"><span class="nm" title="${esc(l.file_name)}">${esc(l.file_name)}</span>${l.note ? `<span class="meta">For: ${esc(l.note)}</span>` : ''}</span></div>${who}<div class="muted">${fmtDate(l.created_at)}</div><div class="${label === 'Active' ? 'strong' : 'muted'}">${esc(fmtWhen(l.expires_at))}</div>${used}<div class="acts">${end}</div>`;
  });
}

function table(cols, headers, rows, emptyText, minWidth = 0) {
  const head = `<div class="row th" style="--cols:${cols}">${headers.map((h) => `<div>${esc(h)}</div>`).join('')}</div>`;
  return `<div class="scroll-x"><div class="rows"${minWidth ? ` style="min-width:${minWidth}px"` : ''}>${head}${rows.length ? rows.map((r) => `<div class="row" style="--cols:${cols}">${r}</div>`).join('') : `<div class="empty">${esc(emptyText)}</div>`}</div></div>`;
}

function shell(content) {
  const me = S.me, route = location.hash || '#/';
  const under = (href) => route === href || route.startsWith(`${href}/`);
  const link = (href, label, icon, extra = '', cls = '') => {
    const state = route === href ? 'on' : href !== '#/' && under(href) ? 'anc' : '';
    const classes = [cls, state].filter(Boolean).join(' ');
    return `<a href="${href}"${classes ? ` class="${classes}"` : ''}${state === 'on' ? ' aria-current="page"' : ''}>${icon}${esc(label)}${extra}</a>`;
  };
  // A department with its regions and company lines underneath. Long trees open one region at a time.
  const tree = (deptId, label) => {
    const base = { deptId, region: null, companyId: null };
    let out = link(nodeHref(base), label, I.folder);
    const regions = regionsOf(deptId);
    if (!regions.length || (isSuper() && !under(nodeHref(base)))) return out;
    const total = regions.reduce((sum, r) => sum + linesOf(deptId, r).length, 0);
    for (const r of regions) {
      const node = { ...base, region: r };
      out += link(nodeHref(node), r, '', '', 'sub');
      if (total <= 6 || under(nodeHref(node))) out += linesOf(deptId, r).map((c) => link(nodeHref({ ...node, companyId: c.id }), c.name, '', '', 'sub2')).join('');
    }
    return out;
  };
  const newCount = collapse(sentTo(me.id)).filter(isNewForMe).length;
  const badge = newCount ? `<span class="chip new count">${newCount} new</span>` : '';
  const dataLink = dataNav() ? link('#/data', 'My data', I.data) : ''; // shown once the person has data files; always for the admin
  // The dashboard is its own site next to the hub (alkima-higen.com/dashboard): it uses the same sign-in and draws the person's own
  // figures from their data folder. A plain link that leaves the hub; shown to the same people as "My data".
  const dashLink = dataNav() ? link('../dashboard/', 'Dashboard', I.chart) : '';
  let nav;
  if (isSuper()) {
    nav = `<div class="nav"><div class="nav-title">HQ</div>${link('#/overview', 'Overview', I.grid)}${link('#/my', 'My space', I.user, badge)}${dataLink}${dashLink}${link('#/links', 'Outside links', I.link)}${link('#/bin', 'Recycle bin', I.bin)}</div>
      <div class="nav"><div class="nav-title">Departments</div>${S.depts.map((d) => tree(d.id, d.name)).join('')}</div>
      ${isAdmin() ? `<div class="nav"><div class="nav-title">Admin</div>${link('#/admin', 'Users', I.users)}</div>` : ''}`;
  } else {
    nav = `<div class="nav"><div class="nav-title">Your spaces</div>${isDesigner() ? link('#/designs', 'Designs', I.upload) : ''}${tree(me.department_id, `${deptName(me.department_id)} shared`)}${link('#/my', 'My space', I.user, badge)}${dataLink}${dashLink}${link('#/bin', 'Recycle bin', I.bin)}</div>`;
  }
  const roleLabel = me.role === 'admin' ? 'Admin' : me.role === 'hq' ? 'HQ' : (me.job_title || (me.role === 'designer' ? 'Designer' : deptName(me.department_id)));
  return `<div class="shell"><nav class="side" aria-label="Main">
    <div class="brand"><img src="assets/logo-colour.png" alt="Qimma Scientific Bureau"><span>Hub</span></div>
    ${nav}
    <div class="me"><span class="avatar me-av">${esc(initials(me.full_name))}</span><span class="me-text"><strong>${esc(me.full_name)}</strong><span class="small muted">${esc(roleLabel)} · <button type="button" class="linkish" data-act="signout">Sign out</button></span></span></div>
  </nav><main class="main">${content}</main></div>`;
}

// ------------------------------------------------------------------ views

function viewDept(node) {
  if (!nodeAllowed(node)) return viewNotFound();
  const dept = deptById(node.deptId);
  const top = !node.region;
  const line = node.companyId ? companyName(node.companyId) : '';
  const mine = S.me.department_id === node.deptId && belongs(S.me, node);
  const files = live().filter((f) => atNode(f, node));
  const hqAll = files.filter((f) => f.scope === 'dept_hq');
  const team = files.filter((f) => f.scope === 'dept_member');
  const designs = files.filter((f) => f.scope === 'dept_design');
  const members = S.users.filter((u) => u.department_id === node.deptId && u.is_active && belongs(u, node));
  if (S.folder && !members.some((m) => m.id === S.folder)) S.folder = null;
  // The standard folders (AI skills, AMS, ...) exist at department level only.
  const useSections = top && S.sections.length > 0;
  if (!useSections || !(S.sec === 'all' || S.sec === 'general' || S.sections.some((x) => x.id === S.sec))) S.sec = 'all';
  const inSection = (id) => hqAll.filter((f) => (id === 'all' ? true : id === 'general' ? !f.section_id : f.section_id === id));
  const fromHq = inSection(S.sec);
  const shown = S.folder ? team.filter((f) => f.owner_id === S.folder) : team;
  const cols = 'minmax(0,2.6fr) minmax(0,1.5fr) 110px 80px 190px';
  const wide = 'minmax(0,2.4fr) minmax(0,1.1fr) minmax(0,1.1fr) 110px 80px 190px';
  const hqWide = 'minmax(0,2fr) minmax(0,.9fr) minmax(0,1.5fr) 110px 80px 190px';

  const hqRows = expand(fromHq, (f) => `<div>${fileCell(f, '', isNewForMe(f))}</div>${useSections ? `<div class="cut muted">${esc(sectionName(f.section_id) || 'General')}</div>` : ''}<div class="cut muted">${esc(userName(f.owner_id))} <span class="tag">HQ</span></div><div class="muted">${fmtDate(f.created_at, true)}</div><div class="muted">${fmtSize(f.size_bytes)}</div>${fileActions(f)}`);
  const designRows = expand(designs, (f) => `<div>${fileCell(f, '', isNewForMe(f))}</div><div class="cut muted">${esc(f.folder_label || 'General')}</div><div class="cut muted">${esc(userName(f.owner_id))}</div><div class="muted">${fmtDate(f.created_at, true)}</div><div class="muted">${fmtSize(f.size_bytes)}</div>${fileActions(f)}`);
  const teamRows = expand(shown, (f) => `<div>${fileCell(f)}</div><div class="who"><span class="avatar sm">${esc(initials(userName(f.owner_id)))}</span><span class="cut">${esc(userName(f.owner_id))}</span></div><div class="muted">${fmtDate(f.created_at, true)}</div><div class="muted">${fmtSize(f.size_bytes)}</div>${fileActions(f)}`);
  const folders = members.map((u) => {
    const own = team.filter((f) => f.owner_id === u.id);
    const meta = own.length ? `${plural(own.length, 'file')} · last upload ${fmtDateIn(own[0].created_at)}` : 'No files yet';
    return `<button type="button" class="folder${S.folder === u.id ? ' on' : ''}" data-act="folder" data-id="${u.id}" aria-pressed="${S.folder === u.id}"><span class="avatar">${esc(initials(u.full_name))}</span><span class="folder-text"><span class="folder-name">${esc(u.full_name)}${u.id === S.me.id ? '<span class="chip mine">Your folder</span>' : ''}</span><span class="small muted">${esc(meta)}</span></span></button>`;
  }).join('');
  const pills = !useSections ? '' : `<div class="pills" role="group" aria-label="Folders">${[['all', 'All'], ['general', 'General'], ...S.sections.map((x) => [x.id, x.name])].map(([id, label]) => {
    const count = collapse(inSection(id)).length;
    return `<button type="button" class="pill${S.sec === id ? ' on' : ''}" data-act="section" data-id="${id}" aria-pressed="${S.sec === id}">${esc(label)}${count ? `<span class="n">${count}</span>` : ''}</button>`;
  }).join('')}</div>`;

  // The level below: regions of a department, or company lines of a region.
  const kids = top ? regionsOf(node.deptId).map((r) => ({ ...node, region: r })) : node.companyId ? [] : linesOf(node.deptId, node.region).map((c) => ({ ...node, companyId: c.id }));
  const kidCards = kids.map((k) => {
    const inside = live().filter((f) => f.department_id === k.deptId && f.region === k.region && (!k.companyId || f.company_id === k.companyId));
    const people = S.users.filter((u) => u.is_active && u.department_id === k.deptId && belongs(u, k)).length;
    const fresh = collapse(inside.filter((f) => f.scope !== 'dept_member')).filter(isNewForMe).length;
    return `<a class="dept" href="${nodeHref(k)}"><strong>${esc(k.companyId ? companyName(k.companyId) : k.region)}${fresh ? ` <span class="chip new">${fresh} new</span>` : ''}</strong><span class="small muted">${k.companyId ? `Company line in ${esc(k.region)}` : 'Region and its company lines'}</span><span class="small muted foot">${peopleCount(people)} · ${plural(collapse(inside).length, 'file')}</span></a>`;
  }).join('');
  const kidsBlock = node.companyId || (top && !kids.length) ? '' : `<section><div class="card-head" style="padding:0 0 14px"><h2>${top ? 'Regions' : 'Company lines'}</h2><div class="small muted">${top ? 'Files meant for one region or one company line are kept inside' : `Files meant for one company line in ${esc(node.region)} are kept inside`}</div></div>
      ${kids.length ? `<div class="depts">${kidCards}</div>` : `<div class="muted">${isSuper() ? 'No company line has people in this region yet. Set company lines for a person on the Users page.' : 'You are not on a company line in this region.'}</div>`}</section>`;

  const home = { deptId: node.deptId, region: null, companyId: null };
  const eyebrow = top ? esc(dept.name) : `<span class="crumbs"><a href="${nodeHref(home)}">${esc(dept.name)}</a> › ${node.companyId ? `<a href="${nodeHref({ ...home, region: node.region })}">${esc(node.region)}</a> › ${esc(line)}` : esc(node.region)}</span>`;
  const title = top ? `${dept.name} shared` : node.companyId ? `${line} · ${node.region}` : `${dept.name} · ${node.region}`;
  const audience = top ? `Only ${dept.name} managers and HQ can see these files.` : node.companyId ? `Only ${dept.name} managers on ${line} in ${node.region}, and HQ, can see these files.` : `Only ${dept.name} managers in ${node.region}, and HQ, can see these files.`;
  const target = top ? dept.name : node.companyId ? line : node.region;
  const where = `${node.region ? ` data-region="${esc(node.region)}"` : ''}${node.companyId ? ` data-company="${esc(node.companyId)}"` : ''}`;
  const picked = useSections && S.sec !== 'all' && S.sec !== 'general' ? ` data-section="${esc(S.sec)}"` : '';
  const hqEmpty = picked ? `Nothing in ${sectionName(S.sec)} yet.` : S.sec === 'general' ? 'No files outside the folders yet.' : top ? 'HQ has not shared any files with this department yet.' : 'HQ has not shared any files here yet.';

  return shell(`
    <div class="head"><div class="head-text"><div class="eyebrow">${eyebrow}</div><h1>${esc(title)}</h1><div class="muted">${esc(audience)}</div></div>
      <div class="head-actions">
        <label class="sr" for="q">Search files</label><input class="input" id="q" type="search" placeholder="Search files" style="width:220px" autocomplete="off">
        ${isSuper() ? `<button type="button" class="btn${mine ? '' : ' primary'}" data-act="upload" data-scope="dept_hq" data-dept="${dept.id}"${where}${picked}>${I.upload}Upload for ${esc(target)}</button>` : ''}
        ${mine ? `<button type="button" class="btn primary" data-act="upload" data-scope="dept_member"${where}>${I.upload}Upload to my folder</button>` : ''}
      </div></div>
    ${kidsBlock}
    <section class="card"><div class="card-head"><h2>From HQ</h2><div class="small muted">Only HQ can add or remove files here</div>${pills}</div>
      ${table(useSections ? hqWide : cols, useSections ? ['File', 'Folder', 'Uploaded by', 'Date', 'Size', ''] : ['File', 'Uploaded by', 'Date', 'Size', ''], hqRows, hqEmpty, useSections ? 900 : 780)}</section>
    <section class="card"><div class="card-head"><h2>Designs</h2><div class="small muted">Only the designer can add files here</div></div>
      ${table(wide, ['File', 'Folder', 'Designer', 'Date', 'Size', ''], designRows, top ? 'No designs have been delivered to this department yet.' : 'No designs have been delivered here yet.', 900)}</section>
    <section><div class="card-head" style="padding:0 0 14px"><h2>Team folders</h2><div class="small muted">Each manager uploads into the folder with their name, so the sender is always clear</div></div>
      <div class="folders">${folders || `<div class="muted">${top ? 'No managers in this department yet.' : 'Nobody is assigned here yet.'}</div>`}</div></section>
    <section class="card"><div class="card-head"><h2>${S.folder ? `${esc(userName(S.folder))}'s folder` : 'Latest from the team'}</h2>${S.folder ? '<button type="button" class="linkish" data-act="folder" data-id="">Show all folders</button>' : '<div class="small muted">Newest uploads across all team folders</div>'}</div>
      ${table(cols, ['File', 'From folder', 'Date', 'Size', ''], teamRows, 'Nothing has been shared here yet.', 780)}</section>`);
}

function viewMy() {
  const me = S.me;
  const inbox = sentTo(me.id);
  const mine = live().filter((f) => f.owner_id === me.id);
  const inboxRows = expand(inbox, (f) => { const o = userById(f.owner_id); return `<div>${fileCell(f, `From ${userName(f.owner_id)} · ${superUser(o) ? 'HQ' : deptName(o?.department_id)}`, isNewForMe(f))}</div><div class="muted">${fmtDate(f.created_at)}</div><div class="muted">${fmtSize(f.size_bytes)}</div>${fileActions(f)}`; });
  const mineRows = expand(mine, (f) => `<div>${fileCell(f, `${visibilityLabel(f)} · ${openedLabel(f)}`)}</div><div class="muted">${fmtDate(f.created_at)}</div><div class="muted">${fmtSize(f.size_bytes)}</div>${fileActions(f, linkButton(f))}`);
  const myLinks = S.links.filter((l) => l.created_by === me.id);
  const cols = 'minmax(0,1fr) 96px 72px 190px';
  if (U.host !== 'dialog' && U.host !== 'inline') resetUploader({ host: 'inline', title: 'Upload a file' });
  return shell(`
    <div class="head-text"><div class="eyebrow">${esc(me.full_name)}</div><h1>My space</h1><div class="lockline">${I.lock}Private. Only you and HQ can see this page.</div></div>
    <div class="cols"><div class="col-main">
      <section class="card"><div class="card-head"><h2>Sent to you</h2><div class="small muted">From HQ and colleagues · download only</div></div>${table(cols, ['File', 'Date', 'Size', ''], inboxRows, 'Nobody has sent you a file yet.')}</section>
      <section class="card"><div class="card-head"><h2>My uploads</h2><div class="small muted">Shows who can see each file and whether it was opened</div></div>${table('minmax(0,1fr) 96px 72px 270px', ['File', 'Date', 'Size', ''], mineRows, 'You have not uploaded anything yet.', 700)}</section>
      <section class="card"><div class="card-head"><h2>Outside links</h2><div class="small muted">Download links you made for people outside the hub · each works for ${LINK_DAYS} days · HQ can see them</div></div>${table('minmax(0,1fr) 84px 110px 96px 150px', ['File', 'Made', 'Works until', 'Downloads', ''], linkRows(myLinks, false), 'No links yet. Press Link next to one of your uploads to make one.', 700)}</section>
    </div><section class="card pad col-side"><div class="uploader" id="uploader-inline"></div></section></div>`);
}

function viewDesigns() {
  if (!isDesigner()) return viewNotFound();
  const mine = live().filter((f) => f.owner_id === S.me.id && f.scope === 'dept_design');
  const cards = S.depts.map((d) => `<div class="dept"><strong>${esc(d.name)}</strong><span class="small muted">${plural(mine.filter((f) => f.department_id === d.id).length, 'design')} delivered</span><button type="button" class="btn foot" data-act="upload" data-scope="dept_design" data-dept="${d.id}">${I.upload}Upload designs</button></div>`).join('');
  const rows = expand(mine, (f) => `<div>${fileCell(f, openedLabel(f))}</div><div class="cut muted">${esc(nodeLabel(fileNode(f)))}</div><div class="cut muted">${esc(f.folder_label || 'General')}</div><div class="muted">${fmtDate(f.created_at)}</div><div class="muted">${fmtSize(f.size_bytes)}</div>${fileActions(f)}`);
  return shell(`
    <div class="head-text"><div class="eyebrow">${esc(S.me.full_name)}</div><h1>Designs</h1><div class="muted">Upload finished work into a Designs area: a whole department, one of its regions, or one company line. Only you can add files there; the people of that space and HQ can download them.</div></div>
    <div class="depts">${cards}</div>
    <section class="card"><div class="card-head"><h2>Your deliveries</h2><div class="small muted">Shows whether each file was opened</div></div>
      ${table('minmax(0,2fr) minmax(0,1fr) minmax(0,1fr) 96px 72px 190px', ['File', 'Delivered to', 'Folder', 'Date', 'Size', ''], rows, 'You have not delivered any designs yet.')}</section>`);
}

function viewOverview() {
  if (!isSuper()) return viewNotFound();
  const files = live();
  const deptCards = S.depts.map((d) => {
    const people = S.users.filter((u) => u.department_id === d.id && u.is_active).length;
    const count = files.filter((f) => f.department_id === d.id || (!f.department_id && userById(f.owner_id)?.department_id === d.id)).length;
    return `<a class="dept" href="#/dept/${d.id}"><strong>${esc(d.name)}</strong><span class="small muted">${d.is_hq ? 'HQ team space' : 'Shared space and manager folders'}</span><span class="small muted foot">${peopleCount(people)} · ${plural(count, 'file')}</span></a>`;
  }).join('');
  const filters = [['all', 'All'], ...S.depts.map((d) => [d.id, d.name])];
  const people = S.users.filter((u) => u.is_active && u.id !== S.me.id && (S.hqFilter === 'all' || u.department_id === S.hqFilter));
  const cols = 'minmax(0,1.5fr) minmax(0,1fr) minmax(0,1.2fr) 60px 110px minmax(0,1.1fr) 124px';
  const rows = people.map((u) => {
    const own = files.filter((f) => f.owner_id === u.id);
    const fromHq = collapse(sentTo(u.id).filter((f) => superUser(userById(f.owner_id))));
    const pending = fromHq.filter((f) => !partsOf(f).some((c) => openedBy(c.id, u.id))).length;
    const sent = !fromHq.length ? '<span class="muted">None sent</span>' : pending ? `<span class="strong">${pending} not opened yet</span>` : '<span class="muted">All opened</span>';
    return `<div class="who"><span class="avatar sm" style="width:36px;height:36px;font-size:13px">${esc(initials(u.full_name))}</span><span class="cut" style="font-weight:500">${esc(u.full_name)}</span></div><div class="cut muted">${esc(deptName(u.department_id))}</div>${scopeCell(u)}<div class="muted">${own.length}</div><div class="muted">${own.length ? fmtDate(own[0].created_at) : 'Never'}</div><div>${sent}</div><div class="acts"><a class="btn" href="#/user/${u.id}">Open folder</a></div>`;
  });
  const receipts = S.events.filter((e) => e.action === 'download' && e.actor_id !== e.file_owner_id).slice(0, 12)
    .map((e) => `<div class="receipt"><div><span class="strong">${esc(userName(e.actor_id))}</span> downloaded <span style="font-weight:500">${esc(e.file_name)}</span></div><div class="muted">${fmtDate(e.at, true)}</div></div>`).join('');
  return shell(`
    <div class="head"><div class="head-text"><div class="eyebrow">HQ</div><h1>All departments</h1><div class="muted">HQ can open, download, upload and delete in every space.</div></div>
      <div class="head-actions"><button type="button" class="btn primary" data-act="upload" data-scope="direct">${I.upload}Send a file</button></div></div>
    <div class="depts">${deptCards}${isAdmin() ? '<button type="button" class="btn dashed" style="min-height:108px;border-radius:12px" data-act="add-dept">+ Add department</button>' : ''}</div>
    <section class="card"><div class="card-head" style="align-items:center"><h2>People</h2><div class="head-actions" style="gap:8px">${filters.map(([id, label]) => `<button type="button" class="pill${S.hqFilter === id ? ' on' : ''}" data-act="hq-filter" data-id="${id}" aria-pressed="${S.hqFilter === id}">${esc(label)}</button>`).join('')}</div></div>
      ${table(cols, ['Name', 'Department', 'Sees', 'Files', 'Last upload', 'Files sent by HQ', ''], rows, 'No users here yet.', 900)}</section>
    <section class="card"><div class="card-head"><h2>Download receipts</h2><div class="small muted">Who downloaded what, newest first</div></div>${receipts || '<div class="empty">No downloads yet.</div>'}</section>`);
}

function viewLinks() {
  if (!isSuper()) return viewNotFound();
  const working = S.links.filter(linkWorks);
  const shown = S.linkFilter === 'all' ? S.links : working;
  const pill = (id, label) => `<button type="button" class="pill${S.linkFilter === id ? ' on' : ''}" data-act="link-filter" data-id="${id}" aria-pressed="${S.linkFilter === id}">${label}</button>`;
  return shell(`
    <div class="head-text"><div class="eyebrow">HQ</div><h1>Outside links</h1>
      <div class="muted">Every download link made for someone outside the hub, and who made it. A link opens one file, works for ${LINK_DAYS} days and up to ${LINK_DOWNLOADS} downloads. People can only link files they uploaded themselves. You can cancel any link.</div></div>
    <section class="card"><div class="card-head" style="align-items:center"><h2>${S.linkFilter === 'all' ? 'All links' : 'Links that work now'}</h2><div class="head-actions" style="gap:8px">${pill('active', `Active<span class="n">${working.length}</span>`)}${pill('all', `All<span class="n">${S.links.length}</span>`)}</div></div>
      ${table('minmax(0,1.5fr) minmax(0,1fr) 84px 110px 96px 150px', ['File', 'Made by', 'Made', 'Works until', 'Downloads', ''], linkRows(shown, true), S.linkFilter === 'all' ? 'Nobody has made an outside link yet.' : 'No outside link is working right now.', 860)}</section>`);
}

// A person's data folder: company data they are allowed to see, written by the nightly refresh. Read-only.
function viewData(userId) {
  const other = dataTarget(userId);
  if (userId && userId !== S.me.id && !other) return viewNotFound();
  const who = other ? userById(other) : S.me;
  const d = dataFor(other), files = d?.files ?? [];
  const total = files.reduce((sum, f) => sum + Number(f.size || 0), 0);
  const newest = files.reduce((max, f) => Math.max(max, new Date(f.updatedAt).getTime() || 0), 0);
  const stale = newest > 0 && Date.now() - newest > DATA_STALE_HOURS * 3600000;
  const uid = other ? ` data-user="${other}"` : '';
  const rows = files.map((f) => {
    const cut = f.path.lastIndexOf('/'), name = f.path.slice(cut + 1), dir = cut > 0 ? f.path.slice(0, cut) : '';
    return `<div class="fname"><span class="ext">${esc(extOf(name))}</span><span class="fn"><span class="nm" title="${esc(f.path)}">${esc(name)}</span>${dir ? `<span class="meta">${esc(dir)}</span>` : ''}<span class="meta m-only">${fmtDate(f.updatedAt, true)} · ${fmtSize(f.size)}</span></span></div><div class="muted">${fmtDate(f.updatedAt, true)}</div><div class="muted">${fmtSize(f.size)}</div><div class="acts"><button type="button" class="btn" data-act="data-download" data-path="${esc(f.path)}" aria-label="Download ${esc(name)}"${uid}>${I.download}<span class="btn-text">Download</span></button></div>`;
  });
  let empty = 'No data files in this folder yet. They appear after the nightly refresh.', problem = '', setup = '';
  if (!d || (d.loading && !files.length)) empty = 'Reading the folder…';
  else if (d.state === 'error') { empty = 'The folder could not be read.'; problem = d.error; }
  else if (d.state === 'not_set_up') { empty = 'No data files yet.'; if (isAdmin()) setup = 'The data folders are not set up yet: the storage container "data" does not exist in the hub storage account. Nobody else sees a My data page until their folder has files.'; }
  else if (d.state === 'no_access') { empty = 'The data folder cannot be read right now.'; problem = isAdmin() ? 'The hub is not allowed to read the storage container "data". Give the hub\'s Azure app (al-kima-hub) the Storage Blob Data Reader role on that container.' : 'The data folder cannot be read right now. Please tell the admin.'; }
  const folder = d?.folder || String(who.email ?? '').trim().toLowerCase();
  const log = S.events.filter((e) => e.action === 'download' && !e.file_id && String(e.file_name).startsWith(DATA_MARK) && (!other || e.file_owner_id === other)).slice(0, 15)
    .map((e) => `<div class="receipt"><div><span class="strong">${esc(userName(e.actor_id))}</span> downloaded <span style="font-weight:500">${esc(String(e.file_name).slice(DATA_MARK.length))}</span>${e.file_owner_id && e.file_owner_id !== e.actor_id ? ` <span class="muted">from ${esc(userName(e.file_owner_id))}'s folder</span>` : ''}</div><div class="muted">${fmtDate(e.at, true)}</div></div>`).join('');
  const picker = isAdmin() ? `<div class="field data-pick"><label for="data-user">Folder of</label><select class="input" id="data-user">${S.users.map((u) => `<option value="${u.id}"${u.id === who.id ? ' selected' : ''}>${esc(u.full_name)}${u.id === S.me.id ? ' (me)' : ''}</option>`).join('')}</select></div>` : '';
  return shell(`
    <div class="head"><div class="head-text"><div class="eyebrow">${other ? '<a href="#/data" style="text-decoration:underline">My data</a> · Admin view' : 'Read-only'}</div><h1>${other ? `Data: ${esc(who.full_name)}` : 'My data'}</h1>
      <div class="muted">${other ? 'This is exactly what this person sees on their My data page.' : 'A copy of the company data you are allowed to see, refreshed every night.'} Download a file to work with it. Nothing here can be changed, uploaded or shared by link, and every download is recorded.</div></div>
      <div class="head-actions">${picker}${files.length > 1 ? `<button type="button" class="btn primary" data-act="data-zip"${uid}>${I.download}Download all</button>` : ''}</div></div>
    ${problem ? `<div class="notice err" role="alert">${esc(problem)}</div>` : ''}
    ${setup ? `<div class="notice">${I.data}<span>${esc(setup)}</span></div>` : ''}
    ${stale ? `<div class="notice">${I.clock}<span>These files were last refreshed <strong>${esc(fmtDateIn(newest, true))}</strong>. The nightly refresh may not have run${isAdmin() ? '' : '; tell the admin if this does not change'}.</span></div>` : ''}
    <section class="card"><div class="card-head" style="align-items:center"><h2>Files</h2><div class="small muted">${files.length ? `${plural(files.length, 'file')} · ${fmtSize(total)} · refreshed ${esc(fmtDateIn(newest, true))} · ` : ''}<button type="button" class="linkish" data-act="data-refresh"${uid}>${d?.loading ? 'Reading…' : 'Check again'}</button></div></div>
      <div class="data-table">${table('minmax(0,1fr) 130px 84px 140px', ['File', 'Refreshed', 'Size', ''], rows, empty, 560)}</div>
      ${isAdmin() ? `<div class="card-foot small muted">Folder in storage: <code>data/${esc(folder)}/</code></div>` : ''}</section>
    ${isSuper() ? `<section class="card"><div class="card-head"><h2>Data downloads</h2><div class="small muted">${other ? `From ${esc(who.full_name)}'s folder` : 'Who took which data file'}, newest first</div></div>${log || '<div class="empty">No data downloads yet.</div>'}</section>` : ''}`);
}

function viewUser(userId) {
  const u = userById(userId);
  if (!isSuper() || !u) return viewNotFound();
  const own = live().filter((f) => f.owner_id === u.id);
  const inbox = sentTo(u.id);
  const cols = 'minmax(0,1fr) 96px 72px 190px';
  const ownRows = expand(own, (f) => `<div>${fileCell(f, visibilityLabel(f).replace(/^You and HQ$/, 'Private: owner and HQ'))}</div><div class="muted">${fmtDate(f.created_at)}</div><div class="muted">${fmtSize(f.size_bytes)}</div>${fileActions(f)}`);
  const inboxRows = expand(inbox, (f) => `<div>${fileCell(f, `From ${userName(f.owner_id)} · ${partsOf(f).some((c) => openedBy(c.id, u.id)) ? 'opened' : 'not opened yet'}`)}</div><div class="muted">${fmtDate(f.created_at)}</div><div class="muted">${fmtSize(f.size_bytes)}</div>${fileActions(f)}`);
  return shell(`
    <div class="head"><div class="head-text"><div class="eyebrow"><a href="#/overview" style="text-decoration:underline">Overview</a> · ${esc(deptName(u.department_id))}</div><h1>${esc(u.full_name)}</h1><div class="muted">${esc(u.job_title || '')}${u.is_active ? '' : ' · Deactivated'}</div></div>
      <div class="head-actions"><button type="button" class="btn primary" data-act="upload" data-scope="direct" data-user="${u.id}">${I.upload}Send a file to ${esc(u.full_name.split(' ')[0])}</button></div></div>
    <section class="card"><div class="card-head"><h2>Their uploads</h2><div class="small muted">Everything this person has uploaded</div></div>${table(cols, ['File', 'Date', 'Size', ''], ownRows, 'No uploads yet.')}</section>
    <section class="card"><div class="card-head"><h2>Sent to them</h2><div class="small muted">Files from HQ and colleagues</div></div>${table(cols, ['File', 'Date', 'Size', ''], inboxRows, 'Nothing has been sent to this person yet.')}</section>`);
}

function viewBin() {
  const gone = S.files.filter((f) => f.deleted_at).sort((a, b) => new Date(b.deleted_at) - new Date(a.deleted_at));
  const left = (f) => { const days = Math.max(0, Math.ceil((new Date(f.deleted_at).getTime() + RETENTION_DAYS * DAY - Date.now()) / DAY)); return `<span class="${days <= 2 ? 'strong' : 'muted'}">${days <= 0 ? 'Today' : plural(days, 'day')}</span>`; };
  const acts = (f) => (f._bundle
    ? `<div class="acts"><button type="button" class="btn" data-act="restore-bundle" data-id="${f._bundle.id}">Restore</button><button type="button" class="btn" data-act="purge-bundle" data-id="${f._bundle.id}">Delete forever</button></div>`
    : `<div class="acts"><button type="button" class="btn" data-act="restore" data-id="${f.id}">Restore</button><button type="button" class="btn" data-act="purge" data-id="${f.id}">Delete forever</button></div>`);
  let body;
  if (isSuper()) {
    body = table('minmax(0,2fr) minmax(0,1.2fr) minmax(0,1.4fr) 110px 216px', ['File', 'Deleted by', 'Was in', 'Removed in', ''],
      expand(gone, (f) => `<div>${fileCell(f)}</div><div class="cut muted">${esc(userName(f.deleted_by))}</div><div class="cut muted">${esc(wasIn(f))}</div><div>${left(f)}</div>${acts(f)}`), 'The recycle bin is empty.');
  } else {
    body = table('minmax(0,2fr) minmax(0,1.4fr) 100px 110px 216px', ['File', 'Was in', 'Deleted', 'Removed in', ''],
      expand(gone, (f) => `<div>${fileCell(f)}</div><div class="cut muted">${esc(wasIn(f).replace(` · ${userName(f.owner_id)}`, ''))}</div><div class="muted">${fmtDate(f.deleted_at)}</div><div>${left(f)}</div>${acts(f)}`), 'Your recycle bin is empty.');
  }
  return shell(`
    <div class="head-text"><div class="eyebrow">${isSuper() ? 'HQ · all departments' : esc(S.me.full_name)}</div><h1>Recycle bin</h1>
      <div class="muted">${isSuper() ? 'Deleted files' : 'Files you deleted'} wait here for ${RETENTION_DAYS} days and can be restored, then they are removed automatically. Delete forever removes a file at once and cannot be undone.</div></div>
    <section class="card">${body}</section>
    <div class="small muted">${isSuper() ? 'Every delete, restore and permanent delete is logged.' : 'You see only your own deleted files. HQ can still restore them until they are removed.'}</div>`);
}

function viewAdmin() {
  if (!isAdmin()) return viewNotFound();
  const storage = (id) => S.files.filter((f) => f.owner_id === id).reduce((sum, f) => sum + Number(f.size_bytes || 0), 0);
  const roleName = { manager: 'Manager', hq: 'HQ super-user', admin: 'Admin', designer: 'Designer' };
  const rows = S.users.map((u) => {
    const status = !u.is_active ? ['off', 'Deactivated'] : u.must_change_password ? ['temp', 'Temporary password'] : ['', 'Active'];
    return `<div class="fn"><span class="nm">${esc(u.full_name)}</span><span class="meta">${esc(u.email)}</span></div><div class="fn"><span class="cut muted">${esc(deptName(u.department_id))}</span><span class="meta">${esc(roleName[u.role])}</span></div>${scopeCell(u)}<div><span class="status ${status[0]}">${status[1]}</span></div><div class="muted">${fmtSize(storage(u.id))}</div>
      <div class="acts"><button type="button" class="btn" data-act="user-form" data-id="${u.id}">Edit</button><button type="button" class="btn" data-act="reset-pw" data-id="${u.id}">New password</button>${u.id === S.me.id ? '' : `<button type="button" class="btn" data-act="toggle-active" data-id="${u.id}">${u.is_active ? 'Deactivate' : 'Reactivate'}</button>`}</div>`;
  });
  const temp = S.temp ? `<div class="temp-box" role="alert"><span>Temporary password for <strong>${esc(S.temp.name)}</strong>:</span><code id="temp-pw">${esc(S.temp.password)}</code><button type="button" class="btn" data-act="copy-temp">Copy</button><span class="small muted" style="flex-basis:100%">Shown once. Send it to them yourself; they must replace it the first time they sign in.</span></div>` : '';
  const pillRow = (title, items, action, add) => `<div class="dept-list"><h2 style="margin-right:8px">${title}</h2>${items.map((x) => `<span class="dept-pill">${esc(x.name)}</span>`).join('')}<button type="button" class="btn dashed" style="border-radius:999px" data-act="${action}">+ ${add}</button></div>`;
  const unset = S.users.filter((u) => u.is_active && scopeLabel(u) === 'Department level only').length;
  return shell(`
    <div class="head"><div class="head-text"><div class="eyebrow">Admin</div><h1>Users</h1><div class="muted">Create accounts, set what each person sees and issue temporary passwords.</div></div>
      <div class="head-actions"><button type="button" class="btn primary" data-act="user-form" data-id="">${I.users}Add a user</button></div></div>
    ${temp}
    ${unset ? `<div class="notice">${I.lock}<span><strong>${peopleCount(unset)}</strong> ${unset === 1 ? 'has' : 'have'} no region or company line yet, so they see the department level only. Press Edit on their row to set it.</span></div>` : ''}
    <section class="card"><div class="card-head"><h2>All users</h2><div class="small muted">${plural(S.users.length, 'user')}</div></div>
      ${table('minmax(0,1.5fr) minmax(0,1.2fr) minmax(0,1.3fr) 150px 76px 300px', ['User', 'Department and role', 'Sees', 'Status', 'Storage', ''], rows, 'No users yet.', 1040)}</section>
    <section class="card pad">
      ${pillRow('Departments', S.depts, 'add-dept', 'Add department')}
      ${pillRow('Company lines', S.companies, 'add-company', 'Add company line')}
      ${pillRow('Standard folders', S.sections, 'add-section', 'Add folder')}
      <div class="small muted">A company line appears under a region once a person is assigned to it. Standard folders appear in every department's From HQ area; only HQ and the admin can upload into them.</div></section>`);
}

// Add or edit a person: who they are, their department and role, and which region and company lines they see.
function openUserForm(userId) {
  const u = userId ? userById(userId) : null;
  const lines = new Set(u ? companiesOf(u.id) : []);
  const options = (list, current) => list.map(([value, label]) => `<option value="${esc(value)}"${value === current ? ' selected' : ''}>${esc(label)}</option>`).join('');
  $dlg2.innerHTML = `<form class="uploader" id="user-form" data-user="${u ? u.id : ''}">
    <h2>${u ? `Edit ${esc(u.full_name)}` : 'Add a user'}</h2>
    <div class="grid2">
      <div class="field"><label for="uf-name">Full name</label><input class="input" id="uf-name" required maxlength="120" autocomplete="off" value="${esc(u?.full_name ?? '')}"></div>
      <div class="field"><label for="uf-email">Email${u ? ' (cannot be changed)' : ''}</label><input class="input" id="uf-email" type="email" required autocomplete="off" value="${esc(u?.email ?? '')}"${u ? ' disabled' : ''}></div>
      <div class="field"><label for="uf-title">Job title</label><input class="input" id="uf-title" maxlength="120" autocomplete="off" value="${esc(u?.job_title ?? '')}"></div>
      <div class="field"><label for="uf-dept">Department</label><select class="input" id="uf-dept">${options(S.depts.map((d) => [d.id, d.name]), u?.department_id)}</select></div>
      <div class="field"><label for="uf-role">Role</label><select class="input" id="uf-role">${options([['manager', 'Manager'], ['designer', 'Designer'], ['hq', 'HQ super-user'], ['admin', 'Admin']], u?.role ?? 'manager')}</select></div>
      <div class="field" id="uf-region-field"><label for="uf-region">Region</label><select class="input" id="uf-region">${options([['', 'No region (department level only)'], ['BGD', 'BGD'], ['KRG', 'KRG'], ['ALL', 'All regions']], u?.region ?? '')}</select></div>
    </div>
    <fieldset id="uf-lines"><legend>Company lines</legend>
      <label class="check"><input type="checkbox" id="uf-all"${u?.all_companies ? ' checked' : ''}><span>All company lines</span></label>
      <div class="checks">${S.companies.map((c) => `<label class="check"><input type="checkbox" name="uf-co" value="${c.id}"${lines.has(c.id) ? ' checked' : ''}><span>${esc(c.name)}</span></label>`).join('')}</div>
    </fieldset>
    <div class="small muted" id="uf-note"></div>
    <div class="up-actions"><button type="submit" class="btn primary">${u ? 'Save changes' : 'Create user'}</button><button type="button" class="btn" data-act="user-form-close">Cancel</button></div>
  </form>`;
  paintUserForm();
  if (!$dlg2.open) $dlg2.showModal();
}

// Region and company lines apply only to managers of a department that is split by region.
const userFormScoped = (form) => form.querySelector('#uf-role').value === 'manager' && Boolean(deptById(form.querySelector('#uf-dept').value)?.has_regions);

function paintUserForm() {
  const form = $dlg2.querySelector('#user-form');
  if (!form) return;
  const scoped = userFormScoped(form), role = form.querySelector('#uf-role').value, all = form.querySelector('#uf-all').checked;
  form.querySelector('#uf-region-field').hidden = !scoped;
  form.querySelector('#uf-lines').hidden = !scoped;
  form.querySelectorAll('input[name="uf-co"]').forEach((box) => { box.disabled = all; });
  form.querySelector('#uf-note').textContent = scoped ? 'The region and company lines decide which region and company folders this person sees. With no region they see the department level only.'
    : role === 'manager' ? 'This department is not split by region, so everyone in it sees the same files.'
      : role === 'designer' ? 'Designers can deliver into every department, region and company line, and see only their own files.'
        : 'HQ super-users and admins see and can delete every file in every department.';
}

function closeUserForm() {
  if ($dlg2.open) $dlg2.close();
  $dlg2.innerHTML = '';
}

// Ask before making a link for someone outside the hub, so the person knows what they are handing out.
function openLinkForm(fileId) {
  const f = S.files.find((x) => x.id === fileId);
  if (!f) return;
  $dlg2.innerHTML = `<form class="uploader" id="link-form" data-file="${f.id}">
    <h2>Link for someone outside the hub</h2>
    <div class="fname"><span class="ext">${esc(extOf(f.name))}</span><span class="fn"><span class="nm" title="${esc(f.name)}">${esc(f.name)}</span><span class="meta">${fmtSize(f.size_bytes)}</span></span></div>
    <div class="notice">${I.lock}<span>Anyone who has the link can download this one file without signing in, for ${LINK_DAYS} days (until ${esc(fmtWhen(Date.now() + LINK_DAYS * DAY))}) and up to ${LINK_DOWNLOADS} times. HQ can see every link and who made it. You can cancel it at any time.</span></div>
    <div class="field"><label for="lf-note">Who is it for? (optional, HQ sees this)</label><input class="input" id="lf-note" maxlength="120" autocomplete="off" placeholder="For example: the printing house"></div>
    <div class="up-actions"><button type="submit" class="btn primary">Create link</button><button type="button" class="btn" data-act="user-form-close">Cancel</button></div>
  </form>`;
  if (!$dlg2.open) $dlg2.showModal();
}

// The link is shown once: the hub keeps only a fingerprint of it, so it cannot be read back later.
function showNewLink(token, expiresAt) {
  const url = `${location.origin}${location.pathname}#/s/${token}`;
  $dlg2.innerHTML = `<div class="uploader"><h2>Link ready</h2>
    <div class="temp-box" role="alert"><code id="link-url" class="url">${esc(url)}</code><button type="button" class="btn" data-act="copy-link">Copy</button></div>
    <div class="small muted">Copy it now and send it yourself. For safety the hub does not keep the link, so it cannot be shown again; if you lose it, make a new one. It works until ${esc(fmtWhen(expiresAt))}.</div>
    <div class="up-actions"><button type="button" class="btn primary" data-act="user-form-close">Done</button></div></div>`;
}

function viewPublic() {
  let body;
  if (P.error) {
    body = `<div><h2>This link cannot be used</h2></div><div class="notice err" role="alert">${esc(P.error)}</div><div class="muted">Ask the person who sent it to you for a new link.</div>`;
  } else if (!P.info) {
    body = '<div><h2>Checking the link…</h2></div>';
  } else {
    body = `<div><h2>A file for you</h2><div class="muted" style="margin-top:6px">${P.info.sharedBy ? `Shared by ${esc(P.info.sharedBy)}` : 'Shared from the Qimma Hub'}</div></div>
      <div class="fname pub"><span class="ext">${esc(extOf(P.info.name))}</span><span class="fn"><span class="nm" title="${esc(P.info.name)}">${esc(P.info.name)}</span><span class="meta">${fmtSize(P.info.size)}</span></span></div>
      <button type="button" class="btn primary" data-act="public-download"${P.busy ? ' disabled' : ''}>${I.download}${P.busy ? 'Starting…' : 'Download'}</button>
      <div class="notice">${I.lock}<span>This link works until ${esc(fmtWhen(P.info.expiresAt))}. If you were not expecting this file, do not open it and tell the person who sent it.</span></div>`;
  }
  $app.innerHTML = `<div class="auth">${authBrand('A file shared through the <span class="hl">Qimma Hub</span>', 'Someone at Qimma Scientific Bureau sent you this download link.', '')}
    <div class="auth-side"><div class="auth-form">${body}</div></div></div>`;
}

async function openPublic() {
  Object.assign(P, { on: true, token: location.hash.slice(4), info: null, error: '', busy: false });
  viewPublic();
  if (!/^[A-Za-z0-9_-]{43}$/.test(P.token)) {
    P.error = 'This link is not complete. It may have been cut off when it was copied.';
  } else {
    try { P.info = await api('open', { token: P.token }, 'hub-link'); } catch (e) { P.error = e.code && e.code !== 'error' ? e.message : 'The link could not be checked. Check your connection and open it again.'; }
  }
  viewPublic();
}

function viewNotFound() {
  return shell('<div class="head-text"><h1>Page not found</h1><div class="muted">That page does not exist or you do not have access to it.</div><p><a href="#/" style="text-decoration:underline">Go to the start page</a></p></div>');
}

const authBrand = (title, text, foot) => `<div class="auth-brand"><div class="peak a" aria-hidden="true"></div><div class="peak b" aria-hidden="true"></div>
  <div class="auth-logo"><img src="assets/logo-white.png" alt="Qimma Scientific Bureau"><span>Hub</span></div>
  <div class="auth-copy"><h1>${title}</h1><p>${text}</p></div>${foot}</div>`;

function viewSignIn(message = '') {
  $app.innerHTML = `<div class="auth">${authBrand('<span class="hl">One place</span> for HQ, Sales and Marketing files', 'Upload a file once and the right people can download it. No OneDrive needed.', '<div class="auth-tags"><span>HQ</span><span>Sales</span><span>Marketing</span></div>')}
    <div class="auth-side"><form class="auth-form" id="signin">
      <div><h2>Sign in</h2><div class="muted" style="margin-top:6px">Use the email and password the admin sent you.</div></div>
      ${message ? `<div class="notice err" role="alert">${esc(message)}</div>` : ''}
      <div class="field"><label for="si-email">Email</label><input class="input" id="si-email" type="email" required autocomplete="username" placeholder="name@example.com"></div>
      <div class="field"><label for="si-pw">Password</label><input class="input" id="si-pw" type="password" required autocomplete="current-password"></div>
      <button type="submit" class="btn primary">Sign in</button>
      <div class="notice">${I.lock}<span>There is no public sign-up. The admin creates each account and sets its department. Forgot your password? Ask the admin for a new one.</span></div>
    </form></div></div>`;
}

function viewSetPassword(message = '') {
  $app.innerHTML = `<div class="auth">${authBrand('Welcome. <span class="hl">One step</span> before you start', 'The password you were sent is temporary. Choose your own so that only you can sign in to your account.', `<div class="small">Signed in as ${esc(S.me.email)}</div>`)}
    <div class="auth-side"><form class="auth-form" id="setpw">
      <div><h2>Set your password</h2><div class="muted" style="margin-top:6px">You do this once, the first time you sign in.</div></div>
      ${message ? `<div class="notice err" role="alert">${esc(message)}</div>` : ''}
      <div class="field"><label for="sp-new">New password</label><input class="input" id="sp-new" type="password" required minlength="10" maxlength="72" autocomplete="new-password" placeholder="At least 10 characters"></div>
      <div class="field"><label for="sp-again">Repeat new password</label><input class="input" id="sp-again" type="password" required minlength="10" maxlength="72" autocomplete="new-password"></div>
      <button type="submit" class="btn primary">Save and continue</button>
      <div class="notice">${I.lock}<span>Nobody else sees this password, not even the admin. If you forget it, ask the admin for a new temporary one.</span></div>
      <button type="button" class="linkish" data-act="signout" style="align-self:flex-start">Sign out</button>
    </form></div></div>`;
}

// ------------------------------------------------------------------ routing

function render() {
  if (!S.me) return viewSignIn();
  if (S.me.must_change_password) return viewSetPassword();
  const parts = (location.hash || '#/').replace(/^#\/?/, '').split('/').filter(Boolean);
  if (!parts.length) { location.replace(isSuper() ? '#/overview' : isDesigner() ? '#/designs' : `#/dept/${S.me.department_id}`); return; }
  let html;
  if (parts[0] === 'dept') html = viewDept(parseNode(parts));
  else if (parts[0] === 'my') html = viewMy();
  else if (parts[0] === 'overview') html = viewOverview();
  else if (parts[0] === 'designs') html = viewDesigns();
  else if (parts[0] === 'user') html = viewUser(parts[1]);
  else if (parts[0] === 'links') html = viewLinks();
  else if (parts[0] === 'data') { openData(parts[1]); html = viewData(parts[1]); }
  else if (parts[0] === 'bin') html = viewBin();
  else if (parts[0] === 'admin') html = viewAdmin();
  else html = viewNotFound();
  if (parts[0] !== 'my' && U.host === 'inline' && !U.busy) U.host = null;
  $app.innerHTML = html;
  if (parts[0] === 'my' && U.host === 'inline') renderUploader();
}

async function refresh() {
  await loadData();
  render();
}

// ------------------------------------------------------------------ uploader

function resetUploader(opts) {
  if (U.busy) return;
  Object.assign(U, { host: null, title: 'Upload', lock: false, scope: 'private', deptId: null, region: null, companyId: null, sectionId: null, label: '', files: [] }, opts);
  U.recipients = new Set(opts.recipients ?? []);
}

function uploaderHost() {
  return U.host === 'dialog' ? $dlg : document.getElementById('uploader-inline');
}

function uploadGroups() {
  const groups = new Map();
  for (const item of U.files) {
    if (!item.bundleId) continue;
    let g = groups.get(item.bundleId);
    if (!g) { g = { id: item.bundleId, name: item.bundleName, count: 0, done: 0, failed: 0, total: 0, sent: 0 }; groups.set(item.bundleId, g); }
    g.count++; g.total += item.file.size; g.sent += item.sent || 0;
    if (item.done) g.done++;
    if (item.failed) g.failed++;
  }
  return [...groups.values()];
}

const groupState = (g) => (g.failed ? `${plural(g.failed, 'file')} failed` : g.done === g.count ? 'Done' : g.done || g.sent ? `${g.done} of ${g.count} files` : 'Ready');
const groupPct = (g) => (g.total ? Math.round((g.sent / g.total) * 100) : g.count ? Math.round((g.done / g.count) * 100) : 0);

// Updates progress text and bars in place while uploads run.
function paintUploads() {
  U.files.forEach((item, i) => {
    if (item.bundleId) return;
    const s = document.getElementById(`up-s-${i}`), b = document.getElementById(`up-b-${i}`);
    if (s) s.textContent = item.state;
    if (b) b.style.width = `${item.pct}%`;
  });
  for (const g of uploadGroups()) {
    const s = document.getElementById(`up-gs-${g.id}`), b = document.getElementById(`up-gb-${g.id}`);
    if (s) s.textContent = groupState(g);
    if (b) b.style.width = `${groupPct(g)}%`;
  }
}

function addPickedFiles(entries) {
  if (U.busy) return;
  const bundles = new Map();
  let skipped = 0;
  for (const { file, path } of entries) {
    if (JUNK.test(file.name)) { skipped++; continue; }
    const parts = String(path || '').split('/').filter(Boolean);
    const item = { file, state: 'Ready', pct: 0, sent: 0 };
    if (parts.length > 1) {
      if (!bundles.has(parts[0])) bundles.set(parts[0], crypto.randomUUID());
      Object.assign(item, { bundleId: bundles.get(parts[0]), bundleName: parts[0], relDir: parts.slice(1, -1).join('/') });
    }
    U.files.push(item);
  }
  if (!entries.length || skipped === entries.length) toast('No files found. Empty folders cannot be uploaded.', true);
  renderUploader();
}

async function walkEntry(entry, prefix, out) {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    out.push({ file, path: prefix + entry.name });
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    for (;;) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) break;
      for (const child of batch) await walkEntry(child, `${prefix}${entry.name}/`, out);
    }
  }
}

async function addDropped(dataTransfer) {
  // Entries must be read from the drop event before any await.
  const entries = [...(dataTransfer.items || [])].map((it) => (it.kind === 'file' && it.webkitGetAsEntry ? it.webkitGetAsEntry() : null)).filter(Boolean);
  if (!entries.length) { addPickedFiles([...dataTransfer.files].map((file) => ({ file, path: file.name }))); return; }
  const out = [];
  try { for (const entry of entries) await walkEntry(entry, '', out); } catch (e) { toast('That folder could not be read. Try the Choose folder button.', true); return; }
  addPickedFiles(out);
}

function renderUploader() {
  const host = uploaderHost();
  if (!host) return;
  const myDept = deptName(S.me.department_id);
  const off = U.busy ? ' disabled' : '';
  const nodes = !U.lock && U.scope === 'dept_member' ? myNodes() : [];
  const where = nodeLabel({ deptId: U.scope === 'dept_member' ? S.me.department_id : U.deptId, region: U.region, companyId: U.companyId });
  const opt = (value, title, text) => `<label class="opt${U.scope === value ? ' on' : ''}"><input type="radio" name="up-scope" value="${value}"${U.scope === value ? ' checked' : ''}${U.busy ? ' disabled' : ''}><span class="opt-text"><strong>${esc(title)}</strong><span class="small muted">${esc(text)}</span></span></label>`;
  const whereField = nodes.length < 2 ? '' : `<div class="field"><label for="up-where">Share with</label><select class="input" id="up-where"${off}>${nodes.map((n) => {
    const value = `${n.region ?? ''}|${n.companyId ?? ''}`;
    return `<option value="${esc(value)}"${value === `${U.region ?? ''}|${U.companyId ?? ''}` ? ' selected' : ''}>${esc(n.companyId ? `${n.region} · ${companyName(n.companyId)}` : n.region ? `Everyone in ${n.region}` : `Everyone in ${myDept}`)}</option>`;
  }).join('')}</select></div>`;
  const scopes = U.lock ? '' : `<fieldset><legend>Who can see it?</legend>
    ${opt('private', 'Only me and HQ', 'Stays in My space')}
    ${opt('dept_member', `Everyone in ${myDept}`, myNodes().length > 1 ? 'Goes into the folder with your name. You can narrow it to your region or company line' : `Goes into the folder with your name in ${myDept} shared`)}${whereField}
    ${opt('direct', 'Specific people', 'Any department. Lands in their My space with your name on it')}</fieldset>`;
  const picker = U.scope !== 'direct' ? '' : `<div class="picker"><label class="label" for="up-q">Send to</label>
    <div class="picked">${[...U.recipients].map((id) => `<button type="button" class="person" data-remove="${id}" aria-label="Remove ${esc(userName(id))}"${U.busy ? ' disabled' : ''}>${esc(userName(id))} · ${esc(deptName(userById(id)?.department_id))}${I.x}</button>`).join('')}</div>
    <input class="input" id="up-q" type="text" placeholder="Type a name to add someone" autocomplete="off"${U.busy ? ' disabled' : ''}><div class="suggest" id="up-sug"></div></div>`;
  const sectionField = !(U.scope === 'dept_hq' && !U.region && S.sections.length) ? '' : `<div class="field"><label for="up-section">Folder</label><select class="input" id="up-section"${off}><option value="">General (no folder)</option>${S.sections.map((x) => `<option value="${x.id}"${U.sectionId === x.id ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select></div>`;
  const deliver = !(U.scope === 'dept_design' && deptById(U.deptId)?.has_regions) ? '' : `<div class="grid2"><div class="field"><label for="up-region">Deliver to</label><select class="input" id="up-region"${off}><option value="">Whole department</option>${REGIONS.map((r) => `<option value="${r}"${U.region === r ? ' selected' : ''}>${r} only</option>`).join('')}</select></div>
    ${U.region ? `<div class="field"><label for="up-company">Company line</label><select class="input" id="up-company"${off}><option value="">Everyone in ${esc(U.region)}</option>${linesOf(U.deptId, U.region).map((c) => `<option value="${c.id}"${U.companyId === c.id ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>` : ''}</div>`;
  const labels = [...new Set(S.files.filter((f) => f.scope === 'dept_design' && f.department_id === U.deptId && f.folder_label).map((f) => f.folder_label))];
  const labelField = U.scope !== 'dept_design' ? '' : `<div class="field"><label for="up-label">Folder name (optional)</label><input class="input" id="up-label" maxlength="60" list="up-labels" autocomplete="off" placeholder="For example: Ramadan campaign" value="${esc(U.label)}"${U.busy ? ' disabled' : ''}><datalist id="up-labels">${labels.map((l) => `<option value="${esc(l)}"></option>`).join('')}</datalist></div>`;
  const groupRows = uploadGroups().map((g) => `<div class="upfile"><span class="cut">${I.folder} ${esc(g.name)} <span class="muted">· ${plural(g.count, 'file')} · ${fmtSize(g.total)}</span></span><span class="muted" id="up-gs-${g.id}">${esc(groupState(g))}</span><div class="bar"><i id="up-gb-${g.id}" style="width:${groupPct(g)}%"></i></div></div>`).join('');
  const fileRows = U.files.map((f, i) => (f.bundleId ? '' : `<div class="upfile"><span class="cut">${esc(f.file.name)} <span class="muted">· ${fmtSize(f.file.size)}</span></span><span class="muted" id="up-s-${i}">${esc(f.state)}</span><div class="bar"><i id="up-b-${i}" style="width:${f.pct}%"></i></div></div>`)).join('');
  const lockNote = !U.lock ? '' : `<div class="notice">${I.lock}<span>${esc(U.scope === 'dept_hq' ? `Everyone in ${where} and HQ will see these files under From HQ.` : U.scope === 'dept_design' ? `Everyone in ${where} and HQ can download these files from Designs. Only designers can upload there.` : U.scope === 'dept_member' ? `Everyone in ${where} and HQ will see these files in your folder.` : 'Only the people you choose, you and HQ will see these files.')}</span></div>`;
  host.innerHTML = `${U.host === 'dialog' ? '<div class="uploader">' : ''}<h2>${esc(U.title)}</h2>
    <label class="drop" id="up-drop"><input type="file" id="up-input" multiple hidden${U.busy ? ' disabled' : ''}>${svg('<path d="M12 16V5"></path><path d="M7 9l5-5 5 5"></path><path d="M5 20h14"></path>', 28)}<span style="font-weight:500">Drop files or folders here</span><span class="pick-row"><span class="btn">Choose files</span><button type="button" class="btn" id="up-dir-btn"${U.busy ? ' disabled' : ''}>Choose folder</button></span><span class="small muted">No size limit. Large files upload in parts and retry if the connection drops.</span></label>
    <input type="file" id="up-dir" webkitdirectory multiple hidden>
    ${groupRows}${fileRows}${lockNote}${sectionField}${deliver}${labelField}${scopes}${picker}
    <div class="up-actions"><button type="button" class="btn primary" id="up-go"${U.busy || !U.files.length ? ' disabled' : ''}>${U.busy ? 'Uploading…' : 'Upload'}</button>${U.files.length && !U.busy ? '<button type="button" class="btn" id="up-clear">Clear</button>' : ''}${U.host === 'dialog' ? `<button type="button" class="btn" id="up-close"${U.busy ? ' disabled' : ''}>Close</button>` : ''}</div>${U.host === 'dialog' ? '</div>' : ''}`;

  host.querySelector('#up-input').addEventListener('change', (e) => addPickedFiles([...e.target.files].map((file) => ({ file, path: file.name }))));
  const dirInput = host.querySelector('#up-dir');
  dirInput.addEventListener('change', (e) => addPickedFiles([...e.target.files].map((file) => ({ file, path: file.webkitRelativePath || file.name }))));
  host.querySelector('#up-dir-btn').addEventListener('click', (e) => { e.preventDefault(); dirInput.click(); });
  const drop = host.querySelector('#up-drop');
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); if (!U.busy) addDropped(e.dataTransfer); });
  host.querySelectorAll('input[name="up-scope"]').forEach((r) => r.addEventListener('change', () => { U.scope = r.value; U.region = null; U.companyId = null; renderUploader(); }));
  host.querySelector('#up-where')?.addEventListener('change', (e) => { const [region, company] = e.target.value.split('|'); U.region = region || null; U.companyId = company || null; });
  host.querySelector('#up-section')?.addEventListener('change', (e) => { U.sectionId = e.target.value || null; });
  host.querySelector('#up-region')?.addEventListener('change', (e) => { U.region = e.target.value || null; U.companyId = null; renderUploader(); });
  host.querySelector('#up-company')?.addEventListener('change', (e) => { U.companyId = e.target.value || null; renderUploader(); });
  host.querySelectorAll('[data-remove]').forEach((b) => b.addEventListener('click', () => { U.recipients.delete(b.dataset.remove); renderUploader(); }));
  const q = host.querySelector('#up-q');
  if (q) {
    const sug = host.querySelector('#up-sug');
    q.addEventListener('input', () => {
      const term = q.value.trim().toLowerCase();
      const hits = !term ? [] : S.users.filter((u) => u.is_active && u.id !== S.me.id && !U.recipients.has(u.id) && u.full_name.toLowerCase().includes(term)).slice(0, 6);
      sug.innerHTML = hits.map((u) => `<button type="button" data-add="${u.id}">${esc(u.full_name)} <span class="muted">· ${esc(deptName(u.department_id))}</span></button>`).join('');
      sug.querySelectorAll('[data-add]').forEach((b) => b.addEventListener('click', () => { U.recipients.add(b.dataset.add); renderUploader(); host.querySelector('#up-q')?.focus(); }));
    });
  }
  host.querySelector('#up-label')?.addEventListener('input', (e) => { U.label = e.target.value; });
  host.querySelector('#up-go').addEventListener('click', runUploads);
  host.querySelector('#up-clear')?.addEventListener('click', () => { U.files = []; renderUploader(); });
  host.querySelector('#up-close')?.addEventListener('click', closeDialog);
}

function openUploadDialog(opts) {
  if (U.busy) { toast('An upload is already running.', true); return; }
  resetUploader({ host: 'dialog', ...opts });
  renderUploader();
  if (!$dlg.open) $dlg.showModal();
}

function closeDialog() {
  if (U.busy) return;
  if ($dlg.open) $dlg.close();
  U.host = null;
  $dlg.innerHTML = '';
  render();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function putWithRetry(url, body, headers) {
  let lastError;
  for (let attempt = 0; attempt < 7; attempt++) {
    if (attempt) await sleep(Math.min(30000, 1000 * 2 ** (attempt - 1)));
    while (!navigator.onLine) await sleep(2000);
    try {
      const res = await fetch(url, { method: 'PUT', headers, body });
      if (res.ok) return;
      lastError = new Error(`Storage refused the upload (${res.status}).`);
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) break;
    } catch (e) { lastError = e; }
  }
  throw lastError ?? new Error('The upload failed.');
}

async function uploadOne(item, options) {
  const file = item.file;
  const setState = (state, pct) => { item.state = state; item.pct = pct; item.sent = Math.round((pct / 100) * file.size); paintUploads(); };
  setState('Starting…', 0);
  const contentType = file.type || 'application/octet-stream';
  const extra = item.bundleId ? { bundleId: item.bundleId, bundleName: item.bundleName, relDir: item.relDir } : {};
  const start = await api('upload-start', { name: file.name, size: file.size, contentType, ...options, ...extra });
  try {
    const chunk = Math.max(4 * 1024 * 1024, Math.ceil(file.size / 40000));
    const ids = [];
    for (let offset = 0, n = 0; offset < file.size; offset += chunk, n++) {
      const id = btoa(String(n).padStart(8, '0'));
      ids.push(id);
      await putWithRetry(`${start.uploadUrl}&comp=block&blockid=${encodeURIComponent(id)}`, file.slice(offset, offset + chunk), {});
      const pct = Math.min(99, Math.round(((offset + chunk) / file.size) * 100));
      setState(`Uploading ${pct}%`, pct);
    }
    const xml = `<?xml version="1.0" encoding="utf-8"?><BlockList>${ids.map((id) => `<Latest>${id}</Latest>`).join('')}</BlockList>`;
    await putWithRetry(`${start.uploadUrl}&comp=blocklist`, xml, { 'Content-Type': 'application/xml', 'x-ms-blob-content-type': contentType });
    await api('upload-complete', { fileId: start.fileId });
    item.done = true;
    item.failed = false;
    setState('Done', 100);
  } catch (e) {
    api('upload-cancel', { fileId: start.fileId }).catch(() => {});
    throw e;
  }
}

async function runUploads() {
  if (U.busy || !U.files.length) return;
  if (U.scope === 'direct' && !U.recipients.size) { toast('Choose at least one person to send to.', true); return; }
  const options = { scope: U.scope };
  if (U.scope === 'dept_hq' || U.scope === 'dept_design') options.departmentId = U.deptId;
  if (U.scope === 'dept_hq' || U.scope === 'dept_design' || U.scope === 'dept_member') {
    if (U.region) options.region = U.region;
    if (U.region && U.companyId) options.companyId = U.companyId;
  }
  if (U.scope === 'dept_hq' && !U.region && U.sectionId) options.sectionId = U.sectionId;
  if (U.scope === 'dept_design' && U.label.trim()) options.folderLabel = U.label.trim();
  if (U.scope === 'direct') options.recipientIds = [...U.recipients];
  U.busy = true;
  renderUploader();
  const queue = U.files.filter((item) => !item.done);
  let failed = 0, next = 0;
  const worker = async () => {
    while (next < queue.length) {
      const item = queue[next++];
      try { await uploadOne(item, options); } catch (e) {
        failed++;
        item.failed = true;
        item.state = `Failed: ${e.message}`;
        paintUploads();
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(UPLOAD_WORKERS, queue.length) }, worker));
  U.busy = false;
  const total = queue.length;
  U.files = U.files.filter((f) => !f.done);
  toast(failed ? `${plural(failed, 'file')} failed to upload. Press Upload to try those again.` : `${plural(total, 'file')} uploaded.`, failed > 0);
  await loadData().catch(() => {});
  if (U.host === 'dialog' && !failed) closeDialog(); else { render(); if (U.host === 'dialog') renderUploader(); }
}

// Zips files in the browser. Streams straight to disk where the browser allows it.
async function saveZip(label, total, getFiles, oneByOne) {
  const name = (label || 'folder').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'folder';
  let handle = null;
  if (window.showSaveFilePicker) {
    try { handle = await window.showSaveFilePicker({ suggestedName: `${name}.zip`, types: [{ description: 'Zip archive', accept: { 'application/zip': ['.zip'] } }] }); } catch (e) { if (e.name === 'AbortError') return; handle = null; }
  }
  if (!handle && total > ZIP_MEMORY_LIMIT) {
    toast(`This folder is ${fmtSize(total)}, too large to zip in this browser. Use Chrome or Edge on a computer, or ${oneByOne}.`, true);
    return;
  }
  toast('Preparing the folder…');
  const files = await getFiles();
  const { downloadZip } = await import(ZIP_LIB);
  let n = 0;
  async function* entries() {
    for (const f of files) {
      const res = await fetch(f.url);
      if (!res.ok) throw new Error(`Could not fetch ${f.name} (${res.status}).`);
      toast(`Zipping ${++n} of ${files.length}…`);
      yield { name: `${name}/${f.relDir ? `${f.relDir}/` : ''}${f.name}`, lastModified: new Date(f.createdAt), input: res };
    }
  }
  const zip = downloadZip(entries());
  if (handle) {
    await zip.body.pipeTo(await handle.createWritable());
  } else {
    const url = URL.createObjectURL(await zip.blob());
    const a = document.createElement('a'); a.href = url; a.download = `${name}.zip`; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  toast(`${name}.zip is ready.`);
  loadData().then(() => { if (!$dlg.open) render(); }).catch(() => {});
}

// A folder someone uploaded.
async function downloadBundle(bundleId, label) {
  const total = live().filter((f) => f.bundle_id === bundleId).reduce((sum, f) => sum + Number(f.size_bytes || 0), 0);
  await saveZip(label, total, async () => (await api('bundle-links', { bundleId })).files, 'press Show files and download them one by one');
}

// Every file of a data folder: my own, or the one the admin has open.
async function downloadData(userId) {
  const other = dataTarget(userId), who = other ? userById(other) : S.me;
  const total = (dataFor(other)?.files ?? []).reduce((sum, f) => sum + Number(f.size || 0), 0);
  await saveZip(`Data ${who.full_name}`, total, async () => (await api('links', other ? { userId: other } : {}, 'hub-data')).files, 'download the files one by one');
}

// ------------------------------------------------------------------ actions

async function act(el) {
  const { act: name, id } = el.dataset;
  try {
    switch (name) {
      case 'signout': await sb.auth.signOut({ scope: 'local' }); break;      // this browser only: the connector and other devices stay signed in
      case 'download': {
        el.disabled = true;
        const { url } = await api('download', { fileId: id });
        const a = document.createElement('a'); a.href = url; a.rel = 'noopener'; document.body.appendChild(a); a.click(); a.remove();
        el.disabled = false;
        loadData().then(() => { if (!$dlg.open) render(); }).catch(() => {});
        break;
      }
      case 'delete': if (confirm('Move this file to the recycle bin? It can be restored for 7 days.')) { await api('delete', { fileId: id }); toast('Moved to the recycle bin.'); await refresh(); } break;
      case 'restore': await api('restore', { fileId: id }); toast('File restored.'); await refresh(); break;
      case 'purge': if (confirm('Delete this file forever? This cannot be undone.')) { await api('purge', { fileId: id }); toast('File deleted forever.'); await refresh(); } break;
      case 'toggle-bundle': if (S.open.has(id)) S.open.delete(id); else S.open.add(id); render(); break;
      case 'download-bundle': el.disabled = true; try { await downloadBundle(id, el.dataset.name); } finally { el.disabled = false; } break;
      case 'delete-bundle': if (confirm('Move this folder and all its files to the recycle bin? It can be restored for 7 days.')) { await api('bundle-delete', { bundleId: id }); toast('Folder moved to the recycle bin.'); await refresh(); } break;
      case 'restore-bundle': await api('bundle-restore', { bundleId: id }); toast('Folder restored.'); await refresh(); break;
      case 'purge-bundle': if (confirm('Delete this folder and its files forever? This cannot be undone.')) { el.disabled = true; let r; do { r = await api('bundle-purge', { bundleId: id }); } while (r.remaining > 0); toast('Folder deleted forever.'); await refresh(); } break;
      case 'data-download': {
        el.disabled = true;
        const { url } = await api('download', { path: el.dataset.path, ...(el.dataset.user ? { userId: el.dataset.user } : {}) }, 'hub-data');
        const a = document.createElement('a'); a.href = url; a.rel = 'noopener'; document.body.appendChild(a); a.click(); a.remove();
        el.disabled = false;
        loadData().then(() => { if (!$dlg.open) render(); }).catch(() => {});
        break;
      }
      case 'data-zip': el.disabled = true; try { await downloadData(el.dataset.user); } finally { el.disabled = false; } break;
      case 'data-refresh': openData(el.dataset.user, true); render(); break;
      case 'folder': S.folder = id || null; render(); break;
      case 'section': S.sec = id || 'all'; render(); break;
      case 'user-form': openUserForm(id); break;
      case 'link-new': openLinkForm(id); break;
      case 'link-filter': S.linkFilter = id; render(); break;
      case 'link-cancel': if (confirm('Cancel this link? It stops working at once and cannot be switched back on.')) { await api('revoke', { linkId: id }, 'hub-link'); toast('Link cancelled.'); await refresh(); } break;
      case 'copy-link': await navigator.clipboard.writeText(document.getElementById('link-url')?.textContent ?? ''); toast('Link copied.'); break;
      case 'public-download': {
        P.busy = true; viewPublic();
        try {
          const { url } = await api('fetch', { token: P.token }, 'hub-link');
          const a = document.createElement('a'); a.href = url; a.rel = 'noopener'; document.body.appendChild(a); a.click(); a.remove();
        } catch (e) { P.error = e.code && e.code !== 'error' ? e.message : 'The download could not be started. Check your connection and try again.'; }
        P.busy = false; viewPublic();
        break;
      }
      case 'user-form-close': closeUserForm(); break;
      case 'add-company': {
        const lineName = prompt('Name of the new company line:');
        if (lineName && lineName.trim()) { await api('admin-add-company', { name: lineName.trim() }); toast('Company line added.'); await refresh(); }
        break;
      }
      case 'add-section': {
        const folderName = prompt('Name of the new standard folder (it appears in every department):');
        if (folderName && folderName.trim()) { await api('admin-add-section', { name: folderName.trim() }); toast('Folder added.'); await refresh(); }
        break;
      }
      case 'hq-filter': S.hqFilter = id; render(); break;
      case 'upload': {
        const scope = el.dataset.scope;
        const at = { deptId: el.dataset.dept || null, region: el.dataset.region || null, companyId: el.dataset.company || null };
        if (scope === 'dept_hq') openUploadDialog({ title: `Upload for ${nodeLabel(at)}`, lock: true, scope, ...at, sectionId: el.dataset.section || null });
        else if (scope === 'dept_design') openUploadDialog({ title: `Upload designs for ${deptName(at.deptId)}`, lock: true, scope, deptId: at.deptId });
        else if (scope === 'dept_member') openUploadDialog({ title: 'Upload to my folder', lock: true, scope, region: at.region, companyId: at.companyId });
        else openUploadDialog({ title: 'Send a file', lock: true, scope: 'direct', recipients: el.dataset.user ? [el.dataset.user] : [] });
        break;
      }
      case 'add-dept': {
        const deptLabel = prompt('Name of the new department:');
        if (deptLabel && deptLabel.trim()) { await api('admin-add-department', { name: deptLabel.trim() }); toast('Department added.'); await refresh(); }
        break;
      }
      case 'reset-pw': if (confirm(`Issue a new temporary password for ${userName(id)}? Their current password stops working.`)) { const r = await api('admin-reset-password', { userId: id }); S.temp = { name: userName(id), password: r.tempPassword }; await refresh(); window.scrollTo(0, 0); } break;
      case 'toggle-active': { const u = userById(id); if (confirm(u.is_active ? `Deactivate ${u.full_name}? They will not be able to sign in. Their files stay.` : `Reactivate ${u.full_name}?`)) { await api('admin-set-active', { userId: id, active: !u.is_active }); await refresh(); } break; }
      case 'copy-temp': await navigator.clipboard.writeText(S.temp?.password ?? ''); toast('Password copied.'); break;
    }
  } catch (e) {
    el.disabled = false;
    toast(e.message || 'Something went wrong.', true);
  }
}

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (el) { e.preventDefault(); act(el); }
});

document.addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target, button = form.querySelector('button[type="submit"]');
  if (button) button.disabled = true;
  try {
    if (form.id === 'signin') {
      const { error } = await sb.auth.signInWithPassword({ email: form.querySelector('#si-email').value.trim(), password: form.querySelector('#si-pw').value });
      if (error) { viewSignIn(/banned/i.test(error.message) ? 'This account has been deactivated. Contact the admin.' : 'Wrong email or password.'); return; }
    } else if (form.id === 'setpw') {
      const pw = form.querySelector('#sp-new').value;
      if (pw !== form.querySelector('#sp-again').value) { viewSetPassword('The two passwords do not match.'); return; }
      await api('set-password', { newPassword: pw });
      const { error } = await sb.auth.signInWithPassword({ email: S.me.email, password: pw });
      if (error) { await sb.auth.signOut(); viewSignIn('Password saved. Sign in with your new password.'); return; }
      await enter((await sb.auth.getUser()).data.user);
    } else if (form.id === 'link-form') {
      const r = await api('create', { fileId: form.dataset.file, note: form.querySelector('#lf-note').value.trim() }, 'hub-link');
      showNewLink(r.token, r.expiresAt);
      await loadData().catch(() => {});
      render();
    } else if (form.id === 'user-form') {
      const userId = form.dataset.user, scoped = userFormScoped(form), all = scoped && form.querySelector('#uf-all').checked;
      const fullName = form.querySelector('#uf-name').value.trim();
      const person = {
        fullName, jobTitle: form.querySelector('#uf-title').value.trim(), departmentId: form.querySelector('#uf-dept').value, role: form.querySelector('#uf-role').value,
        region: scoped ? form.querySelector('#uf-region').value : '', allCompanies: all,
        companyIds: scoped && !all ? [...form.querySelectorAll('input[name="uf-co"]:checked')].map((box) => box.value) : [],
      };
      if (userId) { await api('admin-update-user', { userId, ...person }); toast('Saved.'); } else {
        const r = await api('admin-create-user', { email: form.querySelector('#uf-email').value.trim(), ...person });
        S.temp = { name: fullName, password: r.tempPassword };
      }
      closeUserForm();
      await refresh();
      if (!userId) window.scrollTo(0, 0);
    }
  } catch (err) {
    if (form.id === 'setpw') viewSetPassword(err.message); else toast(err.message || 'Something went wrong.', true);
  } finally {
    if (button && button.isConnected) button.disabled = false;
  }
});

document.addEventListener('input', (e) => {
  if (e.target.id !== 'q') return;
  const term = e.target.value.trim().toLowerCase();
  document.querySelectorAll('.rows .row:not(.th)').forEach((row) => { row.hidden = Boolean(term) && !(row.querySelector('.nm')?.textContent ?? '').toLowerCase().includes(term); });
});

document.addEventListener('change', (e) => {
  if (e.target.id === 'data-user') location.hash = e.target.value === S.me?.id ? '#/data' : `#/data/${e.target.value}`;
});

$dlg.addEventListener('cancel', (e) => { e.preventDefault(); closeDialog(); });
$dlg2.addEventListener('close', () => { $dlg2.innerHTML = ''; });
$dlg2.addEventListener('change', (e) => { if (['uf-dept', 'uf-role', 'uf-all'].includes(e.target.id)) paintUserForm(); });
window.addEventListener('hashchange', () => {
  if (P.on || location.hash.startsWith('#/s/')) { location.reload(); return; } // moving between the hub and a download link starts clean
  if (S.me && !S.me.must_change_password) { S.temp = location.hash === '#/admin' ? S.temp : null; render(); window.scrollTo(0, 0); }
});
window.addEventListener('beforeunload', (e) => { if (U.busy) { e.preventDefault(); e.returnValue = ''; } });

// ------------------------------------------------------------------ session

let entering = null;
async function enter(user) {
  S.user = user;
  let { data: me, error } = await sb.from('hub_users').select('*').eq('id', user.id).maybeSingle();
  if (error) throw error;
  if (!me) {
    try { await api('bootstrap-admin'); ({ data: me } = await sb.from('hub_users').select('*').eq('id', user.id).maybeSingle()); } catch (e) { me = null; }
  }
  if (!me || !me.is_active) {
    S.me = null;
    await sb.auth.signOut();
    viewSignIn(me ? 'This account has been deactivated. Contact the admin.' : 'This account has no access to the hub. Ask the admin to add you.');
    return;
  }
  S.me = me;
  if (me.must_change_password) { viewSetPassword(); return; }
  await loadData();
  render();
  if (!onData()) openData(null); // decides whether "My data" shows in the menu
  api('sweep').catch(() => {});
}

sb.auth.onAuthStateChange((event, session) => {
  if (P.on) return; // a download link is open: no sign-in screens, whoever is or is not signed in
  if (event === 'SIGNED_OUT') { Object.assign(S, { user: null, me: null, files: [], users: [], events: [], recips: [], links: [], temp: null, data: null, dataOf: null }); if ($dlg.open) $dlg.close(); closeUserForm(); viewSignIn(); return; }
  if (event === 'INITIAL_SESSION' && !session) { viewSignIn(); return; }
  if ((event === 'SIGNED_IN' || event === 'INITIAL_SESSION') && session?.user && (!S.me || S.me.id !== session.user.id)) {
    // Defer: Supabase asks callers not to await its own client inside this callback.
    setTimeout(() => { entering = (entering ?? Promise.resolve()).then(() => (S.me && S.me.id === session.user.id ? null : enter(session.user))).catch((e) => viewSignIn(e.message)); }, 0);
  }
});

if (P.on) openPublic();
