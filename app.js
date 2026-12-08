// Qimma Hub: static front end. All data access is checked on the server:
// reads by row level security, writes and file links by the hub-api function.
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

const sb = createClient(SUPABASE_URL, SUPABASE_KEY);
const $app = document.getElementById('app');
const $dlg = document.getElementById('dlg');
const $toast = document.getElementById('toast');
const RETENTION_DAYS = 7;
const DAY = 86400000;

const S = {
  user: null, me: null, depts: [], users: [], files: [], recips: [], events: [],
  folder: null, hqFilter: 'all', temp: null,
};
// Upload panel state (one panel at a time: inline on My space, or in the dialog).
const U = { host: null, title: '', lock: false, scope: 'private', deptId: null, label: '', recipients: new Set(), files: [], busy: false };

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

let toastTimer;
function toast(message, isError = false) {
  $toast.textContent = message;
  $toast.className = `show${isError ? ' err' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $toast.className = ''; }, isError ? 7000 : 3500);
}

async function api(action, payload = {}) {
  const { data, error } = await sb.functions.invoke('hub-api', { body: { action, ...payload } });
  if (error) {
    let message = error.message, code = 'error';
    try { const j = await error.context.json(); message = j.error || message; code = j.code || code; } catch { /* keep default */ }
    const e = new Error(message); e.code = code; throw e;
  }
  return data;
}

async function fetchAll(table, orderings, maxPages = 20) {
  const out = [];
  for (let page = 0; page < maxPages; page++) {
    let q = sb.from(table).select('*');
    for (const [col, asc] of orderings) q = q.order(col, { ascending: asc });
    const { data, error } = await q.range(page * 1000, page * 1000 + 999);
    if (error) throw error;
    out.push(...data);
    if (data.length < 1000) break;
  }
  return out;
}

async function loadData() {
  const [depts, users, files, recips, events] = await Promise.all([
    fetchAll('hub_departments', [['name', true]]),
    fetchAll('hub_users', [['full_name', true], ['id', true]]),
    fetchAll('hub_files', [['created_at', false], ['id', true]]),
    fetchAll('hub_file_recipients', [['file_id', true], ['user_id', true]]),
    fetchAll('hub_events', [['id', false]], 5),
  ]);
  Object.assign(S, { depts, users, files: files.filter((f) => f.status === 'active'), recips, events });
}

const recipientsOf = (fileId) => S.recips.filter((r) => r.file_id === fileId).map((r) => r.user_id);
const sentTo = (userId) => { const ids = new Set(S.recips.filter((r) => r.user_id === userId).map((r) => r.file_id)); return live().filter((f) => f.scope === 'direct' && ids.has(f.id)); };
const downloadsOf = (fileId) => S.events.filter((e) => e.file_id === fileId && e.action === 'download');
const openedBy = (fileId, userId) => S.events.some((e) => e.file_id === fileId && e.action === 'download' && e.actor_id === userId);
const isNewForMe = (f) => f.owner_id !== S.me.id && !openedBy(f.id, S.me.id);

function visibilityLabel(f) {
  if (f.scope === 'private') return 'You and HQ';
  if (f.scope === 'dept_member') return `Everyone in ${deptName(f.department_id)}`;
  if (f.scope === 'dept_hq') return `${deptName(f.department_id)} · From HQ`;
  if (f.scope === 'dept_design') return `${deptName(f.department_id)} · Designs${f.folder_label ? ` · ${f.folder_label}` : ''}`;
  const names = recipientsOf(f.id).map(userName);
  return `Sent to ${names.slice(0, 2).join(', ')}${names.length > 2 ? ` +${names.length - 2}` : ''}`;
}

function openedLabel(f) {
  const others = downloadsOf(f.id).filter((e) => e.actor_id !== f.owner_id);
  if (!others.length) return 'not opened yet';
  const people = new Set(others.map((e) => e.actor_id));
  const last = others[0];
  return people.size === 1 ? `downloaded by ${userName(last.actor_id)} ${fmtDate(last.at).toLowerCase()}` : `${peopleCount(people.size)} downloaded it`;
}

function wasIn(f) {
  const owner = userName(f.owner_id);
  if (f.scope === 'dept_hq') return `${deptName(f.department_id)} · From HQ`;
  if (f.scope === 'dept_design') return `${deptName(f.department_id)} · Designs`;
  if (f.scope === 'dept_member') return `${deptName(f.department_id)} · ${owner}`;
  if (f.scope === 'direct') return `Sent files · ${owner}`;
  return `My space · ${owner}`;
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
};

// ------------------------------------------------------------------ shared pieces

function fileCell(f, meta = '', showNew = false) {
  return `<div class="fname"><span class="ext">${esc(extOf(f.name))}</span><span class="fn"><span class="nm" title="${esc(f.name)}">${esc(f.name)}</span>${meta ? `<span class="meta">${esc(meta)}</span>` : ''}</span>${showNew ? '<span class="chip new">New</span>' : ''}</div>`;
}

function fileActions(f) {
  return `<div class="acts"><button type="button" class="btn" data-act="download" data-id="${f.id}">${I.download}Download</button>${canManage(f) ? `<button type="button" class="btn icon" data-act="delete" data-id="${f.id}" aria-label="Delete ${esc(f.name)}">${I.trash}</button>` : ''}</div>`;
}

function table(cols, headers, rows, emptyText) {
  const head = `<div class="row th" style="--cols:${cols}">${headers.map((h) => `<div>${esc(h)}</div>`).join('')}</div>`;
  return `<div class="scroll-x"><div class="rows">${head}${rows.length ? rows.map((r) => `<div class="row" style="--cols:${cols}">${r}</div>`).join('') : `<div class="empty">${esc(emptyText)}</div>`}</div></div>`;
}

function shell(content) {
  const me = S.me, route = location.hash || '#/';
  const link = (href, label, icon, extra = '') => `<a href="${href}"${route === href || (href !== '#/' && route.startsWith(href + '/')) ? ' class="on" aria-current="page"' : ''}>${icon}${esc(label)}${extra}</a>`;
  const newCount = sentTo(me.id).filter(isNewForMe).length;
  const badge = newCount ? `<span class="chip new count">${newCount} new</span>` : '';
  let nav;
  if (isSuper()) {
    nav = `<div class="nav"><div class="nav-title">HQ</div>${link('#/overview', 'Overview', I.grid)}${link('#/my', 'My space', I.user, badge)}${link('#/bin', 'Recycle bin', I.bin)}</div>
      <div class="nav"><div class="nav-title">Departments</div>${S.depts.map((d) => link(`#/dept/${d.id}`, d.name, I.folder)).join('')}</div>
      ${isAdmin() ? `<div class="nav"><div class="nav-title">Admin</div>${link('#/admin', 'Users', I.users)}</div>` : ''}`;
  } else {
    nav = `<div class="nav"><div class="nav-title">Your spaces</div>${isDesigner() ? link('#/designs', 'Designs', I.upload) : ''}${link(`#/dept/${me.department_id}`, `${deptName(me.department_id)} shared`, I.folder)}${link('#/my', 'My space', I.user, badge)}${link('#/bin', 'Recycle bin', I.bin)}</div>`;
  }
  const roleLabel = me.role === 'admin' ? 'Admin' : me.role === 'hq' ? 'HQ' : (me.job_title || (me.role === 'designer' ? 'Designer' : deptName(me.department_id)));
  return `<div class="shell"><nav class="side" aria-label="Main">
    <div class="brand"><img src="assets/logo-colour.png" alt="Qimma Scientific Bureau"><span>Hub</span></div>
    ${nav}
    <div class="me"><span class="avatar me-av">${esc(initials(me.full_name))}</span><span class="me-text"><strong>${esc(me.full_name)}</strong><span class="small muted">${esc(roleLabel)} · <button type="button" class="linkish" data-act="signout">Sign out</button></span></span></div>
  </nav><main class="main">${content}</main></div>`;
}

// ------------------------------------------------------------------ views

function viewDept(deptId) {
  const dept = deptById(deptId);
  if (!dept || (!isSuper() && deptId !== S.me.department_id)) return viewNotFound();
  const mine = S.me.department_id === deptId;
  const files = live().filter((f) => f.department_id === deptId);
  const fromHq = files.filter((f) => f.scope === 'dept_hq');
  const team = files.filter((f) => f.scope === 'dept_member');
  const designs = files.filter((f) => f.scope === 'dept_design');
  const members = S.users.filter((u) => u.department_id === deptId && u.is_active);
  if (S.folder && !members.some((m) => m.id === S.folder)) S.folder = null;
  const shown = S.folder ? team.filter((f) => f.owner_id === S.folder) : team;
  const cols = 'minmax(0,2.6fr) minmax(0,1.5fr) 110px 80px 190px';

  const hqRows = fromHq.map((f) => `<div>${fileCell(f, '', isNewForMe(f))}</div><div class="cut muted">${esc(userName(f.owner_id))} <span class="tag">HQ</span></div><div class="muted">${fmtDate(f.created_at, true)}</div><div class="muted">${fmtSize(f.size_bytes)}</div>${fileActions(f)}`);
  const designRows = designs.map((f) => `<div>${fileCell(f, '', isNewForMe(f))}</div><div class="cut muted">${esc(f.folder_label || 'General')}</div><div class="cut muted">${esc(userName(f.owner_id))}</div><div class="muted">${fmtDate(f.created_at, true)}</div><div class="muted">${fmtSize(f.size_bytes)}</div>${fileActions(f)}`);
  const teamRows = shown.map((f) => `<div>${fileCell(f)}</div><div class="who"><span class="avatar sm">${esc(initials(userName(f.owner_id)))}</span><span class="cut">${esc(userName(f.owner_id))}</span></div><div class="muted">${fmtDate(f.created_at, true)}</div><div class="muted">${fmtSize(f.size_bytes)}</div>${fileActions(f)}`);
  const folders = members.map((u) => {
    const own = team.filter((f) => f.owner_id === u.id);
    const meta = own.length ? `${plural(own.length, 'file')} · last upload ${fmtDate(own[0].created_at).toLowerCase()}` : 'No files yet';
    return `<button type="button" class="folder${S.folder === u.id ? ' on' : ''}" data-act="folder" data-id="${u.id}" aria-pressed="${S.folder === u.id}"><span class="avatar">${esc(initials(u.full_name))}</span><span class="folder-text"><span class="folder-name">${esc(u.full_name)}${u.id === S.me.id ? '<span class="chip mine">Your folder</span>' : ''}</span><span class="small muted">${esc(meta)}</span></span></button>`;
  }).join('');

  return shell(`
    <div class="head"><div class="head-text"><div class="eyebrow">${esc(dept.name)}</div><h1>${esc(dept.name)} shared</h1><div class="muted">Only ${esc(dept.name)} managers and HQ can see these files.</div></div>
      <div class="head-actions">
        <label class="sr" for="q">Search files</label><input class="input" id="q" type="search" placeholder="Search files" style="width:220px" autocomplete="off">
        ${isSuper() ? `<button type="button" class="btn${mine ? '' : ' primary'}" data-act="upload" data-scope="dept_hq" data-dept="${dept.id}">${I.upload}Upload for ${esc(dept.name)}</button>` : ''}
        ${mine ? `<button type="button" class="btn primary" data-act="upload" data-scope="dept_member">${I.upload}Upload to my folder</button>` : ''}
      </div></div>
    <section class="card"><div class="card-head"><h2>From HQ</h2><div class="small muted">Only HQ can add or remove files here</div></div>
      ${table(cols, ['File', 'Uploaded by', 'Date', 'Size', ''], hqRows, 'HQ has not shared any files with this department yet.')}</section>
    <section class="card"><div class="card-head"><h2>Designs</h2><div class="small muted">Only the designer can add files here</div></div>
      ${table('minmax(0,2.4fr) minmax(0,1.1fr) minmax(0,1.1fr) 110px 80px 190px', ['File', 'Folder', 'Designer', 'Date', 'Size', ''], designRows, 'No designs have been delivered to this department yet.')}</section>
    <section><div class="card-head" style="padding:0 0 14px"><h2>Team folders</h2><div class="small muted">Each manager uploads into the folder with their name, so the sender is always clear</div></div>
      <div class="folders">${folders || '<div class="muted">No managers in this department yet.</div>'}</div></section>
    <section class="card"><div class="card-head"><h2>${S.folder ? `${esc(userName(S.folder))}'s folder` : 'Latest from the team'}</h2>${S.folder ? '<button type="button" class="linkish" data-act="folder" data-id="">Show all folders</button>' : '<div class="small muted">Newest uploads across all team folders</div>'}</div>
      ${table(cols, ['File', 'From folder', 'Date', 'Size', ''], teamRows, 'Nothing has been shared here yet.')}</section>`);
}

function viewMy() {
  const me = S.me;
  const inbox = sentTo(me.id);
  const mine = live().filter((f) => f.owner_id === me.id);
  const inboxRows = inbox.map((f) => { const o = userById(f.owner_id); return `<div>${fileCell(f, `From ${userName(f.owner_id)} · ${superUser(o) ? 'HQ' : deptName(o?.department_id)}`, isNewForMe(f))}</div><div class="muted">${fmtDate(f.created_at)}</div><div class="muted">${fmtSize(f.size_bytes)}</div>${fileActions(f)}`; });
  const mineRows = mine.map((f) => `<div>${fileCell(f, `${visibilityLabel(f)} · ${openedLabel(f)}`)}</div><div class="muted">${fmtDate(f.created_at)}</div><div class="muted">${fmtSize(f.size_bytes)}</div>${fileActions(f)}`);
  const cols = 'minmax(0,1fr) 96px 72px 190px';
  if (U.host !== 'dialog' && U.host !== 'inline') resetUploader({ host: 'inline', title: 'Upload a file' });
  return shell(`
    <div class="head-text"><div class="eyebrow">${esc(me.full_name)}</div><h1>My space</h1><div class="lockline">${I.lock}Private. Only you and HQ can see this page.</div></div>
    <div class="cols"><div class="col-main">
      <section class="card"><div class="card-head"><h2>Sent to you</h2><div class="small muted">From HQ and colleagues · download only</div></div>${table(cols, ['File', 'Date', 'Size', ''], inboxRows, 'Nobody has sent you a file yet.')}</section>
      <section class="card"><div class="card-head"><h2>My uploads</h2><div class="small muted">Shows who can see each file and whether it was opened</div></div>${table(cols, ['File', 'Date', 'Size', ''], mineRows, 'You have not uploaded anything yet.')}</section>
    </div><section class="card pad col-side"><div class="uploader" id="uploader-inline"></div></section></div>`);
}

function viewDesigns() {
  if (!isDesigner()) return viewNotFound();
  const mine = live().filter((f) => f.owner_id === S.me.id && f.scope === 'dept_design');
  const cards = S.depts.map((d) => `<div class="dept"><strong>${esc(d.name)}</strong><span class="small muted">${plural(mine.filter((f) => f.department_id === d.id).length, 'design')} delivered</span><button type="button" class="btn foot" data-act="upload" data-scope="dept_design" data-dept="${d.id}">${I.upload}Upload designs</button></div>`).join('');
  const rows = mine.map((f) => `<div>${fileCell(f, openedLabel(f))}</div><div class="cut muted">${esc(deptName(f.department_id))}</div><div class="cut muted">${esc(f.folder_label || 'General')}</div><div class="muted">${fmtDate(f.created_at)}</div><div class="muted">${fmtSize(f.size_bytes)}</div>${fileActions(f)}`);
  return shell(`
    <div class="head-text"><div class="eyebrow">${esc(S.me.full_name)}</div><h1>Designs</h1><div class="muted">Upload finished work into a department's Designs area. Only you can add files there; that department and HQ can download them.</div></div>
    <div class="depts">${cards}</div>
    <section class="card"><div class="card-head"><h2>Your deliveries</h2><div class="small muted">Shows whether each file was opened</div></div>
      ${table('minmax(0,2fr) minmax(0,1fr) minmax(0,1fr) 96px 72px 190px', ['File', 'Department', 'Folder', 'Date', 'Size', ''], rows, 'You have not delivered any designs yet.')}</section>`);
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
  const cols = 'minmax(0,1.5fr) minmax(0,1fr) 60px 110px minmax(0,1.1fr) 124px';
  const rows = people.map((u) => {
    const own = files.filter((f) => f.owner_id === u.id);
    const fromHq = sentTo(u.id).filter((f) => superUser(userById(f.owner_id)));
    const pending = fromHq.filter((f) => !openedBy(f.id, u.id)).length;
    const sent = !fromHq.length ? '<span class="muted">None sent</span>' : pending ? `<span class="strong">${pending} not opened yet</span>` : '<span class="muted">All opened</span>';
    return `<div class="who"><span class="avatar sm" style="width:36px;height:36px;font-size:13px">${esc(initials(u.full_name))}</span><span class="cut" style="font-weight:500">${esc(u.full_name)}</span></div><div class="cut muted">${esc(deptName(u.department_id))}</div><div class="muted">${own.length}</div><div class="muted">${own.length ? fmtDate(own[0].created_at) : 'Never'}</div><div>${sent}</div><div class="acts"><a class="btn" href="#/user/${u.id}">Open folder</a></div>`;
  });
  const receipts = S.events.filter((e) => e.action === 'download' && e.actor_id !== e.file_owner_id).slice(0, 12)
    .map((e) => `<div class="receipt"><div><span class="strong">${esc(userName(e.actor_id))}</span> downloaded <span style="font-weight:500">${esc(e.file_name)}</span></div><div class="muted">${fmtDate(e.at, true)}</div></div>`).join('');
  return shell(`
    <div class="head"><div class="head-text"><div class="eyebrow">HQ</div><h1>All departments</h1><div class="muted">HQ can open, download, upload and delete in every space.</div></div>
      <div class="head-actions"><button type="button" class="btn primary" data-act="upload" data-scope="direct">${I.upload}Send a file</button></div></div>
    <div class="depts">${deptCards}${isAdmin() ? '<button type="button" class="btn dashed" style="min-height:108px;border-radius:12px" data-act="add-dept">+ Add department</button>' : ''}</div>
    <section class="card"><div class="card-head" style="align-items:center"><h2>People</h2><div class="head-actions" style="gap:8px">${filters.map(([id, label]) => `<button type="button" class="pill${S.hqFilter === id ? ' on' : ''}" data-act="hq-filter" data-id="${id}" aria-pressed="${S.hqFilter === id}">${esc(label)}</button>`).join('')}</div></div>
      ${table(cols, ['Name', 'Department', 'Files', 'Last upload', 'Files sent by HQ', ''], rows, 'No users here yet.')}</section>
    <section class="card"><div class="card-head"><h2>Download receipts</h2><div class="small muted">Who downloaded what, newest first</div></div>${receipts || '<div class="empty">No downloads yet.</div>'}</section>`);
}

function viewUser(userId) {
  const u = userById(userId);
  if (!isSuper() || !u) return viewNotFound();
  const own = live().filter((f) => f.owner_id === u.id);
  const inbox = sentTo(u.id);
  const cols = 'minmax(0,1fr) 96px 72px 190px';
  const ownRows = own.map((f) => `<div>${fileCell(f, visibilityLabel(f).replace(/^You and HQ$/, 'Private: owner and HQ'))}</div><div class="muted">${fmtDate(f.created_at)}</div><div class="muted">${fmtSize(f.size_bytes)}</div>${fileActions(f)}`);
  const inboxRows = inbox.map((f) => `<div>${fileCell(f, `From ${userName(f.owner_id)} · ${openedBy(f.id, u.id) ? 'opened' : 'not opened yet'}`)}</div><div class="muted">${fmtDate(f.created_at)}</div><div class="muted">${fmtSize(f.size_bytes)}</div>${fileActions(f)}`);
  return shell(`
    <div class="head"><div class="head-text"><div class="eyebrow"><a href="#/overview" style="text-decoration:underline">Overview</a> · ${esc(deptName(u.department_id))}</div><h1>${esc(u.full_name)}</h1><div class="muted">${esc(u.job_title || '')}${u.is_active ? '' : ' · Deactivated'}</div></div>
      <div class="head-actions"><button type="button" class="btn primary" data-act="upload" data-scope="direct" data-user="${u.id}">${I.upload}Send a file to ${esc(u.full_name.split(' ')[0])}</button></div></div>
    <section class="card"><div class="card-head"><h2>Their uploads</h2><div class="small muted">Everything this person has uploaded</div></div>${table(cols, ['File', 'Date', 'Size', ''], ownRows, 'No uploads yet.')}</section>
    <section class="card"><div class="card-head"><h2>Sent to them</h2><div class="small muted">Files from HQ and colleagues</div></div>${table(cols, ['File', 'Date', 'Size', ''], inboxRows, 'Nothing has been sent to this person yet.')}</section>`);
}

function viewBin() {
  const gone = S.files.filter((f) => f.deleted_at).sort((a, b) => new Date(b.deleted_at) - new Date(a.deleted_at));
  const left = (f) => { const days = Math.max(0, Math.ceil((new Date(f.deleted_at).getTime() + RETENTION_DAYS * DAY - Date.now()) / DAY)); return `<span class="${days <= 2 ? 'strong' : 'muted'}">${days <= 0 ? 'Today' : plural(days, 'day')}</span>`; };
  const acts = (f) => `<div class="acts"><button type="button" class="btn" data-act="restore" data-id="${f.id}">Restore</button><button type="button" class="btn" data-act="purge" data-id="${f.id}">Delete forever</button></div>`;
  let body;
  if (isSuper()) {
    body = table('minmax(0,2fr) minmax(0,1.2fr) minmax(0,1.4fr) 110px 216px', ['File', 'Deleted by', 'Was in', 'Removed in', ''],
      gone.map((f) => `<div>${fileCell(f)}</div><div class="cut muted">${esc(userName(f.deleted_by))}</div><div class="cut muted">${esc(wasIn(f))}</div><div>${left(f)}</div>${acts(f)}`), 'The recycle bin is empty.');
  } else {
    body = table('minmax(0,2fr) minmax(0,1.4fr) 100px 110px 216px', ['File', 'Was in', 'Deleted', 'Removed in', ''],
      gone.map((f) => `<div>${fileCell(f)}</div><div class="cut muted">${esc(wasIn(f).replace(` · ${userName(f.owner_id)}`, ''))}</div><div class="muted">${fmtDate(f.deleted_at)}</div><div>${left(f)}</div>${acts(f)}`), 'Your recycle bin is empty.');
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
    return `<div class="fn"><span class="nm">${esc(u.full_name)}</span><span class="meta">${esc(u.email)}</span></div><div class="cut muted">${esc(deptName(u.department_id))}</div><div class="muted">${esc(roleName[u.role])}</div><div><span class="status ${status[0]}">${status[1]}</span></div><div class="muted">${fmtSize(storage(u.id))}</div>
      <div class="acts"><button type="button" class="btn" data-act="reset-pw" data-id="${u.id}">New password</button>${u.id === S.me.id ? '' : `<button type="button" class="btn" data-act="toggle-active" data-id="${u.id}">${u.is_active ? 'Deactivate' : 'Reactivate'}</button>`}</div>`;
  });
  const temp = S.temp ? `<div class="temp-box" role="alert"><span>Temporary password for <strong>${esc(S.temp.name)}</strong>:</span><code id="temp-pw">${esc(S.temp.password)}</code><button type="button" class="btn" data-act="copy-temp">Copy</button><span class="small muted" style="flex-basis:100%">Shown once. Send it to them yourself; they must replace it the first time they sign in.</span></div>` : '';
  return shell(`
    <div class="head-text"><div class="eyebrow">Admin</div><h1>Users</h1><div class="muted">Create accounts, set departments and issue temporary passwords.</div></div>
    ${temp}
    <section class="card pad"><h2>Add a user</h2>
      <form class="form-row" id="add-user">
        <div class="field"><label for="au-name">Full name</label><input class="input" id="au-name" required maxlength="120" autocomplete="off"></div>
        <div class="field" style="flex-basis:200px"><label for="au-email">Email</label><input class="input" id="au-email" type="email" required autocomplete="off"></div>
        <div class="field"><label for="au-title">Job title</label><input class="input" id="au-title" maxlength="120" autocomplete="off"></div>
        <div class="field"><label for="au-dept">Department</label><select class="input" id="au-dept">${S.depts.map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join('')}</select></div>
        <div class="field"><label for="au-role">Role</label><select class="input" id="au-role"><option value="manager">Manager</option><option value="designer">Designer</option><option value="hq">HQ super-user</option><option value="admin">Admin</option></select></div>
        <button type="submit" class="btn primary">Create user</button>
      </form>
      <div class="small muted">Creating a user shows a temporary password once for you to send. HQ super-users can see and delete every file. Designers can upload into every department's Designs area.</div></section>
    <section class="card"><div class="card-head"><h2>All users</h2><div class="small muted">${plural(S.users.length, 'user')}</div></div>
      ${table('minmax(0,1.6fr) minmax(0,1fr) 110px 150px 76px 232px', ['User', 'Department', 'Role', 'Status', 'Storage', ''], rows, 'No users yet.')}</section>
    <section class="card pad"><div class="dept-list"><h2 style="margin-right:8px">Departments</h2>${S.depts.map((d) => `<span class="dept-pill">${esc(d.name)}</span>`).join('')}<button type="button" class="btn dashed" style="border-radius:999px" data-act="add-dept">+ Add department</button></div></section>`);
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
  if (parts[0] === 'dept') html = viewDept(parts[1]);
  else if (parts[0] === 'my') html = viewMy();
  else if (parts[0] === 'overview') html = viewOverview();
  else if (parts[0] === 'designs') html = viewDesigns();
  else if (parts[0] === 'user') html = viewUser(parts[1]);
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
  Object.assign(U, { host: null, title: 'Upload', lock: false, scope: 'private', deptId: null, label: '', files: [] }, opts);
  U.recipients = new Set(opts.recipients ?? []);
}

function uploaderHost() {
  return U.host === 'dialog' ? $dlg : document.getElementById('uploader-inline');
}

function renderUploader() {
  const host = uploaderHost();
  if (!host) return;
  const myDept = deptName(S.me.department_id);
  const opt = (value, title, text) => `<label class="opt${U.scope === value ? ' on' : ''}"><input type="radio" name="up-scope" value="${value}"${U.scope === value ? ' checked' : ''}${U.busy ? ' disabled' : ''}><span class="opt-text"><strong>${esc(title)}</strong><span class="small muted">${esc(text)}</span></span></label>`;
  const scopes = U.lock ? '' : `<fieldset><legend>Who can see it?</legend>
    ${opt('private', 'Only me and HQ', 'Stays in My space')}
    ${opt('dept_member', `Everyone in ${myDept}`, `Goes into the folder with your name in ${myDept} shared`)}
    ${opt('direct', 'Specific people', 'Any department. Lands in their My space with your name on it')}</fieldset>`;
  const picker = U.scope !== 'direct' ? '' : `<div class="picker"><label class="label" for="up-q">Send to</label>
    <div class="picked">${[...U.recipients].map((id) => `<button type="button" class="person" data-remove="${id}" aria-label="Remove ${esc(userName(id))}"${U.busy ? ' disabled' : ''}>${esc(userName(id))} · ${esc(deptName(userById(id)?.department_id))}${I.x}</button>`).join('')}</div>
    <input class="input" id="up-q" type="text" placeholder="Type a name to add someone" autocomplete="off"${U.busy ? ' disabled' : ''}><div class="suggest" id="up-sug"></div></div>`;
  const labels = [...new Set(S.files.filter((f) => f.scope === 'dept_design' && f.department_id === U.deptId && f.folder_label).map((f) => f.folder_label))];
  const labelField = U.scope !== 'dept_design' ? '' : `<div class="field"><label for="up-label">Folder name (optional)</label><input class="input" id="up-label" maxlength="60" list="up-labels" autocomplete="off" placeholder="For example: Ramadan campaign" value="${esc(U.label)}"${U.busy ? ' disabled' : ''}><datalist id="up-labels">${labels.map((l) => `<option value="${esc(l)}"></option>`).join('')}</datalist></div>`;
  const list = U.files.map((f, i) => `<div class="upfile"><span class="cut">${esc(f.file.name)} <span class="muted">· ${fmtSize(f.file.size)}</span></span><span class="muted" id="up-s-${i}">${esc(f.state)}</span><div class="bar"><i id="up-b-${i}" style="width:${f.pct}%"></i></div></div>`).join('');
  const lockNote = !U.lock ? '' : `<div class="notice">${I.lock}<span>${esc(U.scope === 'dept_hq' ? `Everyone in ${deptName(U.deptId)} and HQ will see these files under From HQ.` : U.scope === 'dept_design' ? `Everyone in ${deptName(U.deptId)} and HQ can download these files from Designs. Only designers can upload there.` : U.scope === 'dept_member' ? `Everyone in ${myDept} and HQ will see these files in your folder.` : 'Only the people you choose, you and HQ will see these files.')}</span></div>`;
  host.innerHTML = `${U.host === 'dialog' ? '<div class="uploader">' : ''}<h2>${esc(U.title)}</h2>
    <label class="drop" id="up-drop"><input type="file" id="up-input" multiple hidden${U.busy ? ' disabled' : ''}>${svg('<path d="M12 16V5"></path><path d="M7 9l5-5 5 5"></path><path d="M5 20h14"></path>', 28)}<span style="font-weight:500">Drop files here</span><span class="btn">Choose files</span><span class="small muted">No size limit. Large files upload in parts and retry if the connection drops.</span></label>
    ${list}${lockNote}${labelField}${scopes}${picker}
    <div class="up-actions"><button type="button" class="btn primary" id="up-go"${U.busy || !U.files.length ? ' disabled' : ''}>${U.busy ? 'Uploading…' : 'Upload'}</button>${U.host === 'dialog' ? `<button type="button" class="btn" id="up-close"${U.busy ? ' disabled' : ''}>Close</button>` : ''}</div>${U.host === 'dialog' ? '</div>' : ''}`;

  const addFiles = (fileList) => { if (U.busy) return; for (const file of fileList) U.files.push({ file, state: 'Ready', pct: 0 }); renderUploader(); };
  host.querySelector('#up-input').addEventListener('change', (e) => addFiles(e.target.files));
  const drop = host.querySelector('#up-drop');
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); addFiles(e.dataTransfer.files); });
  host.querySelectorAll('input[name="up-scope"]').forEach((r) => r.addEventListener('change', () => { U.scope = r.value; renderUploader(); }));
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

async function uploadOne(item, index, options) {
  const file = item.file;
  const setState = (state, pct) => { item.state = state; item.pct = pct; const s = document.getElementById(`up-s-${index}`), b = document.getElementById(`up-b-${index}`); if (s) s.textContent = state; if (b) b.style.width = `${pct}%`; };
  setState('Starting…', 0);
  const contentType = file.type || 'application/octet-stream';
  const start = await api('upload-start', { name: file.name, size: file.size, contentType, ...options });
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
    setState('Done', 100);
    item.done = true;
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
  if (U.scope === 'dept_design' && U.label.trim()) options.folderLabel = U.label.trim();
  if (U.scope === 'direct') options.recipientIds = [...U.recipients];
  U.busy = true;
  renderUploader();
  let failed = 0;
  for (let i = 0; i < U.files.length; i++) {
    const item = U.files[i];
    if (item.done) continue;
    try { await uploadOne(item, i, options); } catch (e) {
      failed++;
      item.state = `Failed: ${e.message}`;
      const s = document.getElementById(`up-s-${i}`);
      if (s) s.textContent = item.state;
    }
  }
  U.busy = false;
  const total = U.files.length;
  U.files = U.files.filter((f) => !f.done);
  toast(failed ? `${plural(failed, 'file')} failed to upload. Try again.` : `${plural(total, 'file')} uploaded.`, failed > 0);
  await loadData().catch(() => {});
  if (U.host === 'dialog' && !failed) closeDialog(); else { render(); if (U.host === 'dialog') renderUploader(); }
}

// ------------------------------------------------------------------ actions

async function act(el) {
  const { act: name, id } = el.dataset;
  try {
    switch (name) {
      case 'signout': await sb.auth.signOut(); break;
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
      case 'folder': S.folder = id || null; render(); break;
      case 'hq-filter': S.hqFilter = id; render(); break;
      case 'upload': {
        const scope = el.dataset.scope;
        if (scope === 'dept_hq') openUploadDialog({ title: `Upload for ${deptName(el.dataset.dept)}`, lock: true, scope, deptId: el.dataset.dept });
        else if (scope === 'dept_design') openUploadDialog({ title: `Upload designs for ${deptName(el.dataset.dept)}`, lock: true, scope, deptId: el.dataset.dept });
        else if (scope === 'dept_member') openUploadDialog({ title: 'Upload to my folder', lock: true, scope });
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
    } else if (form.id === 'add-user') {
      const fullName = form.querySelector('#au-name').value.trim();
      const r = await api('admin-create-user', { fullName, email: form.querySelector('#au-email').value.trim(), jobTitle: form.querySelector('#au-title').value.trim(), departmentId: form.querySelector('#au-dept').value, role: form.querySelector('#au-role').value });
      S.temp = { name: fullName, password: r.tempPassword };
      await refresh();
      window.scrollTo(0, 0);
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

$dlg.addEventListener('cancel', (e) => { e.preventDefault(); closeDialog(); });
window.addEventListener('hashchange', () => { if (S.me && !S.me.must_change_password) { S.temp = location.hash === '#/admin' ? S.temp : null; render(); window.scrollTo(0, 0); } });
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
  api('sweep').catch(() => {});
}

sb.auth.onAuthStateChange((event, session) => {
  if (event === 'SIGNED_OUT') { Object.assign(S, { user: null, me: null, files: [], users: [], events: [], recips: [], temp: null }); if ($dlg.open) $dlg.close(); viewSignIn(); return; }
  if (event === 'INITIAL_SESSION' && !session) { viewSignIn(); return; }
  if ((event === 'SIGNED_IN' || event === 'INITIAL_SESSION') && session?.user && (!S.me || S.me.id !== session.user.id)) {
    // Defer: Supabase asks callers not to await its own client inside this callback.
    setTimeout(() => { entering = (entering ?? Promise.resolve()).then(() => (S.me && S.me.id === session.user.id ? null : enter(session.user))).catch((e) => viewSignIn(e.message)); }, 0);
  }
});
