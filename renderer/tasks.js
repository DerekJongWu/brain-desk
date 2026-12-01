'use strict';
/* global api, S, $, esc, fmt, diff, addDays, T, call, refresh, toast, go, view, render, closeLayer */
// Tasks and Projects: quick-add parsing, the Tasks and Projects views, the task
// drawer and the Today card. Loaded before app.js; everything here runs at call time.

// ---------- state ----------
let tTab = 'open';             // open | waiting | done
let openTask = null;           // task id shown in the drawer
let taskDirty = false;         // drawer has unsaved edits: don't redraw it under the cursor
const taskDrafts = {};         // inline add boxes: key -> text, kept across re-renders
let taskFocus = null;          // inline add box to refocus after a re-render

// ---------- dates ----------
const pad = n => String(n).padStart(2, '0');
const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const dObj = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const WD = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MON = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const wdIndex = w => WD.indexOf(w.slice(0, 3).toLowerCase());
const PRE = '(?:\\b(?:due|by|on)\\s+)?';

// Finds the first date phrase in a line. Returns { date, match } or null.
function findDate(line, todayS) {
  const t = dObj(todayS), dow = t.getDay();
  const plus = n => { const d = new Date(t); d.setDate(d.getDate() + n); return iso(d); };
  const rules = [
    [/\b(today|tod|tonight)\b/i, () => todayS],
    [/\b(tomorrow|tmrw|tmr)\b/i, () => plus(1)],
    [/\bnext week\b/i, () => plus(((8 - dow) % 7) || 7)],
    [/\b(eow|end of (the )?week|this week)\b/i, () => plus(dow <= 5 ? 5 - dow : 6)],
    [/\b(eom|end of (the )?month)\b/i, () => iso(new Date(t.getFullYear(), t.getMonth() + 1, 0))],
    [/\bin (\d+) (day|days|week|weeks|month|months)\b/i, m => {
      const n = Number(m[1]), u = m[2][0].toLowerCase();
      if (u === 'm') { const d = new Date(t); d.setMonth(d.getMonth() + n); return iso(d); }
      return plus(u === 'w' ? n * 7 : n);
    }],
    [/\b(\d{1,2})(d|w)\b/i, m => plus(Number(m[1]) * (m[2].toLowerCase() === 'w' ? 7 : 1))],
    [/\bnext (mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)[a-z]*\b/i, m => {
      const nextMon = ((8 - dow) % 7) || 7;
      return plus(nextMon + ((wdIndex(m[1]) + 6) % 7));
    }],
    [/\b(mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(day|sday|nesday|rsday|urday)?\b/i, m => plus(((wdIndex(m[1]) - dow + 7) % 7) || 7)],
    [/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/, m => monthDay(t, Number(m[1]) - 1, Number(m[2]), m[3])],
    [/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/i, m => monthDay(t, MON.indexOf(m[1].slice(0, 3).toLowerCase()), Number(m[2]))],
    [/\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b/i, m => monthDay(t, MON.indexOf(m[2].slice(0, 3).toLowerCase()), Number(m[1]))],
  ];
  for (const [re, fn] of rules) {
    const full = new RegExp(PRE + re.source, re.flags);
    const m = line.match(full);
    if (!m) continue;
    const inner = m[0].match(re);
    const date = fn(inner);
    if (date) return { date, match: m[0] };
  }
  return null;
}
function monthDay(t, mo, day, yr) {
  if (mo < 0 || mo > 11 || day < 1 || day > 31) return null;
  let y = yr ? (String(yr).length === 2 ? 2000 + Number(yr) : Number(yr)) : t.getFullYear();
  let d = new Date(y, mo, day);
  if (d.getMonth() !== mo) return null;
  if (!yr && d < t) d = new Date(y + 1, mo, day);
  return iso(d);
}

// ---------- projects ----------
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// Every name a task can belong to: Projects/ notes, companies, Inbound, and names used on tasks.
function projectUniverse() {
  const m = new Map();
  const put = (name, rec) => { const k = norm(name); if (k && !m.has(k)) m.set(k, { name, ...rec }); };
  S.projects.forEach(p => put(p.name, { kind: 'project', id: p.id, status: p.status, live: p.status !== 'done' }));
  S.companies.forEach(c => put(c.name, { kind: 'company', id: c.id, status: c.status, live: c.status === 'active' }));
  S.inbound.forEach(c => put(c.name, { kind: 'inbound', id: c.id, status: c.status, live: ['pursuing', 'reached-out'].includes(c.status) }));
  S.tasks.forEach(t => t.project && put(t.project, { kind: 'adhoc', live: t.status !== 'done' }));
  return m;
}
const projectInfo = name => projectUniverse().get(norm(name)) || { name, kind: 'adhoc' };

function matchProjectTag(tag) {
  const k = norm(tag), all = [...projectUniverse().values()];
  return (all.find(p => norm(p.name) === k) || all.filter(p => p.live).find(p => norm(p.name).startsWith(k)) || all.find(p => norm(p.name).startsWith(k)) || {}).name
    || tag.replace(/[-_]/g, ' ');
}
// A live project's name written plainly in the title (longest wins).
function spotProject(text) {
  const low = ' ' + text.toLowerCase().replace(/[^a-z0-9 ]/g, ' ') + ' ';
  return [...projectUniverse().values()].filter(p => p.live && p.name.length >= 3)
    .filter(p => low.includes(' ' + p.name.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').trim() + ' '))
    .sort((a, b) => b.name.length - a.name.length)[0]?.name || '';
}

// "Send Tenera questions fri ! #tenera @Nicole" -> fields
function parseTaskLine(line, defaults = {}) {
  let s = ' ' + String(line || '') + ' ';
  const out = { title: '', due: '', priority: '', project: defaults.project || '', status: 'todo', waiting_on: '', check_back: '' };
  if (/(^|\s)!{1,3}(?=\s)/.test(s)) { out.priority = 'high'; s = s.replace(/(^|\s)!{1,3}(?=\s)/g, ' '); }
  const tag = s.match(/(^|\s)#([^\s#]+)/);
  if (tag) { out.project = matchProjectTag(tag[2]); s = s.replace(tag[0], ' '); }
  const who = s.match(/(^|\s)@([^\s@]+)/);
  if (who) { out.status = 'waiting'; out.waiting_on = who[2].replace(/[-_]/g, ' '); s = s.replace(who[0], ' '); }
  const d = findDate(s, T());
  if (d) { s = s.replace(d.match, ' '); if (out.status === 'waiting') out.check_back = d.date; else out.due = d.date; }
  let title = s.replace(/\s+/g, ' ').replace(/\s+([,.;:])/g, '$1').trim().replace(/[\s,;:-]+$/, '');
  title = title.charAt(0).toUpperCase() + title.slice(1);
  out.title = title;
  if (!out.project && !tag) out.project = spotProject(title);
  return out;
}

// ---------- display bits ----------
function dayLabel(s) {
  const n = diff(s, T());
  if (n === 0) return 'Today';
  if (n === 1) return 'Tomorrow';
  if (n === -1) return 'Yesterday';
  if (n > 1 && n < 7) return dObj(s).toLocaleDateString('en-US', { weekday: 'short' });
  return fmt(s);
}
function taskPill(t) {
  if (t.status === 'done') return `<span class="pill grey">Done ${esc(t.done_on ? fmt(t.done_on) : '')}</span>`;
  if (t.status === 'waiting') {
    const who = t.waiting_on ? 'Waiting on ' + esc(t.waiting_on) : 'Waiting';
    if (!t.check_back) return `<span class="pill wait">${who}</span>`;
    return `<span class="pill ${t.check_back <= T() ? 'due' : 'wait'}">${who} · check ${t.check_back <= T() ? 'now' : esc(dayLabel(t.check_back))}</span>`;
  }
  if (!t.due) return '';
  const n = diff(T(), t.due);
  if (n > 0) return `<span class="pill due">${n}d overdue</span>`;
  return `<span class="pill ${n === 0 ? 'due' : 'tdate'}">${esc(dayLabel(t.due))}</span>`;
}
function previewChips(p) {
  const bits = [];
  if (p.project) bits.push(`<span class="tag">#${esc(p.project)}</span>`);
  if (p.status === 'waiting') bits.push(`<span class="pill wait">Waiting on ${esc(p.waiting_on)}${p.check_back ? ' · check ' + esc(dayLabel(p.check_back)) : ''}</span>`);
  if (p.due) bits.push(`<span class="pill tdate">Due ${esc(dayLabel(p.due))} · ${esc(fmt(p.due))}</span>`);
  if (p.priority) bits.push('<span class="pill due">High priority</span>');
  return p.title ? `<span class="small">“${esc(p.title)}”</span> ${bits.join(' ')}` : '';
}
const ADD_HINT = 'fri, tomorrow, 12/5, in 2w · #project · ! for priority · @name if waiting on someone';

function trow(t, { showProject = true } = {}) {
  const done = t.status === 'done';
  const sub = t.notes ? (t.notes.split('\n').find(l => l.trim()) || '').replace(/^[-*]\s*/, '')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2').replace(/\[\[([^\]]+)\]\]/g, (_, l) => l.split('/').pop()) : '';
  return `<li class="prow trow${done ? ' isdone' : ''}" data-task="${esc(t.id)}" tabindex="0">
    <button class="tcheck" data-tdone="${esc(t.id)}" aria-pressed="${done}" aria-label="${done ? 'Reopen' : 'Mark done'}" title="${done ? 'Reopen' : 'Mark done'}"></button>
    <div class="who"><div class="n">${t.priority === 'high' && !done ? '<span class="flag" title="High priority">!</span>' : ''}${esc(t.title)}</div>${sub ? `<div class="c">${esc(sub)}</div>` : ''}</div>
    <div class="r">${taskPill(t)}${showProject && t.project ? `<span class="tag">${esc(t.project)}</span>` : ''}</div></li>`;
}
const addBox = (key, project = '', ph = 'Add a task…') => `<div class="tadd-wrap">
  <input class="in tadd" data-tkey="${esc(key)}" data-tproject="${esc(project)}" value="${esc(taskDrafts[key] || '')}" placeholder="${esc(ph)}" autocomplete="off">
  <div class="tprev" data-tprev="${esc(key)}">${taskDrafts[key] ? previewChips(parseTaskLine(taskDrafts[key], { project })) : `<span class="small">${esc(ADD_HINT)}</span>`}</div></div>`;

const byUrgency = (a, b) => (b.priority === 'high') - (a.priority === 'high') || (a.due || '9999').localeCompare(b.due || '9999') || (a.created || '').localeCompare(b.created || '');
const openTasks = () => S.tasks.filter(t => t.status === 'todo');
// What Today shows: due or overdue, and waiting tasks whose check-back date has come.
const tasksNow = () => [
  ...openTasks().filter(t => t.due && t.due <= T()).sort(byUrgency),
  ...S.tasks.filter(t => t.status === 'waiting' && t.check_back && t.check_back <= T()).sort((a, b) => a.check_back.localeCompare(b.check_back)),
];

// ---------- Tasks view ----------
function vTasks() {
  const open = openTasks(), waiting = S.tasks.filter(t => t.status === 'waiting');
  const cutoff = addDays(T(), -30);
  const done = S.tasks.filter(t => t.status === 'done' && (t.done_on || '') >= cutoff).sort((a, b) => (b.done_on || '').localeCompare(a.done_on || ''));
  const wk = addDays(T(), 7);
  const groups = tTab === 'open' ? [
    ['Overdue', open.filter(t => t.due && t.due < T())],
    ['Today', open.filter(t => t.due === T())],
    ['Next 7 days', open.filter(t => t.due > T() && t.due <= wk)],
    ['Later', open.filter(t => t.due > wk)],
    ['No date', open.filter(t => !t.due)],
  ] : tTab === 'waiting' ? [
    ['Check back now', waiting.filter(t => t.check_back && t.check_back <= T())],
    ['Waiting', waiting.filter(t => !t.check_back || t.check_back > T())],
  ] : [['Done in the last 30 days', done]];
  const sortFor = tTab === 'waiting' ? (a, b) => (a.check_back || '9999').localeCompare(b.check_back || '9999') : tTab === 'open' ? byUrgency : () => 0;
  const body = groups.filter(([, l]) => l.length).map(([h, l]) => `<div class="group">${h} <b>${l.length}</b></div><ul class="rowlist">${l.sort(sortFor).map(t => trow(t)).join('')}</ul>`).join('');
  const empty = { open: 'Nothing open. Add one above, or press T anywhere.', waiting: 'Not waiting on anyone. Add @name to a task to park it here.', done: 'Nothing finished in the last 30 days.' }[tTab];
  return `<div class="card"><div class="card-h"><h2>Add a task</h2><span class="sub">one line, press Enter</span></div><div class="tadd-card">${addBox('tasks')}</div></div>
  <div class="card">
    <div class="card-h"><div class="tabs">${[['open', 'Open', open.length], ['waiting', 'Waiting', waiting.length], ['done', 'Done', done.length]].map(([k, l, n]) => `<button data-ttab="${k}" aria-pressed="${tTab === k}">${l} <b>${n}</b></button>`).join('')}</div>
      <button class="btn sm ghost" data-go="projects">By project →</button></div>
    ${body || `<p class="empty">${empty}</p>`}
  </div>`;
}

// ---------- Projects view ----------
function vProjects() {
  const uni = projectUniverse();
  const open = S.tasks.filter(t => t.status !== 'done');
  const tasksOf = name => open.filter(t => norm(t.project) === norm(name)).sort(byUrgency);
  const card = (name, info) => {
    const list = tasksOf(name), key = 'p:' + name;
    const isNote = info.kind === 'project';
    const p = isNote ? S.projects.find(x => x.id === info.id) : null;
    const kindLabel = { project: 'Project', company: 'Company', inbound: 'Inbound', adhoc: 'No project note' }[info.kind];
    return `<div class="card pcard">
      <div class="card-h"><div style="min-width:0"><h2>${esc(name)}</h2><span class="sub">${kindLabel}${p && p.due ? ' · due ' + esc(fmt(p.due)) : ''}</span></div>
        <div class="actions">${isNote ? `<select class="sel" data-pstatus="${esc(p.id)}">${['active', 'paused', 'done'].map(s => `<option ${p.status === s ? 'selected' : ''} value="${s}">${s[0].toUpperCase() + s.slice(1)}</option>`).join('')}</select>` : ''}
        ${info.id ? `<button class="btn sm ghost" data-note="${esc(info.id)}">Open note</button>` : `<button class="btn sm ghost" data-mkproject="${esc(name)}">Make a project note</button>`}</div></div>
      ${p && p.goal ? `<p class="pgoal">${esc(p.goal)}</p>` : ''}
      <ul class="rowlist">${list.map(t => trow(t, { showProject: false })).join('') || '<li class="empty">No open tasks.</li>'}</ul>
      <div class="tadd-card">${addBox(key, name, `Add a task to ${name}…`)}</div>
    </div>`;
  };
  const named = [...uni.values()];
  const notes = named.filter(x => x.kind === 'project' && x.status !== 'done');
  const adhoc = named.filter(x => x.kind === 'adhoc' && tasksOf(x.name).length);
  const deals = named.filter(x => (x.kind === 'company' || x.kind === 'inbound') && tasksOf(x.name).length);
  const quietDeals = S.companies.filter(c => c.status === 'active' && !tasksOf(c.name).length).map(c => c.name);
  const doneNotes = S.projects.filter(p => p.status === 'done');
  const noProject = open.filter(t => !t.project);
  return `<div class="toolbar"><p class="small" style="margin:0;flex:1">Projects are notes in <span class="code">Projects/</span>. Any company is a project too: tag a task with its name.</p><button class="btn primary" data-tact="new-project">＋ New project</button></div>
    <div class="label">Projects</div>
    <div class="pgrid">${[...notes, ...adhoc].map(x => card(x.name, x)).join('') || '<p class="small">No projects yet. Make one for non-deal work like a thesis or an internal tool.</p>'}</div>
    ${deals.length ? `<div class="label">Deals</div><div class="pgrid">${deals.map(x => card(x.name, x)).join('')}</div>` : ''}
    ${noProject.length ? `<div class="label">No project</div><div class="card"><ul class="rowlist">${noProject.sort(byUrgency).map(t => trow(t)).join('')}</ul></div>` : ''}
    ${quietDeals.length ? `<details class="small"><summary>${quietDeals.length} active deal${quietDeals.length === 1 ? '' : 's'} with no open tasks</summary><p>${quietDeals.map(esc).join(', ')}. Add one with <span class="code">#Name</span>.</p></details>` : ''}
    ${doneNotes.length ? `<p class="small">Finished projects: ${doneNotes.map(p => `<button class="btn sm ghost" style="padding:0 4px" data-note="${esc(p.id)}">${esc(p.name)}</button>`).join(' ')}</p>` : ''}`;
}

// ---------- Today card ----------
function todayTasksCard() {
  const now = tasksNow();
  const soon = openTasks().filter(t => t.due > T() && t.due <= addDays(T(), 3)).sort(byUrgency);
  return `<div class="card">
    <div class="card-h"><h2>Tasks</h2><span class="sub">due today, overdue, and waiting to check on</span><button class="btn sm ghost" data-go="tasks">All tasks →</button></div>
    <ul class="rowlist">${now.map(t => trow(t)).join('') || '<li class="empty">Nothing due today.</li>'}</ul>
    ${soon.length ? `<div class="group">Next 3 days</div><ul class="rowlist">${soon.map(t => trow(t)).join('')}</ul>` : ''}
    <div class="tadd-card">${addBox('today')}</div>
  </div>`;
}
const tasksDueCount = () => tasksNow().length;

// ---------- drawer ----------
function renderTaskDrawer() {
  const t = S.tasks.find(x => x.id === openTask);
  if (!t) { closeLayer(); return; }
  if (taskDirty && $('taskForm') && $('taskForm').dataset.for === t.id) return;
  const quick = [['Today', T()], ['Tomorrow', addDays(T(), 1)], ['Next Mon', addDays(T(), (((8 - dObj(T()).getDay()) % 7) || 7))], ['+1w', addDays(T(), 7)]];
  $('layer').innerHTML = `<div class="scrim" data-scrim="1"><aside class="drawer" role="dialog" aria-label="Task">
    <div class="drawer-h"><div style="min-width:0;flex:1"><input class="ttitle" id="t-title" value="${esc(t.title)}" aria-label="Title"><div class="small mono">${esc(t.id)}</div></div>
      <button class="btn ghost sm" data-close="1" aria-label="Close">✕</button></div>
    <form class="drawer-b" id="taskForm" data-for="${esc(t.id)}">
      <div><p class="label">Status</p><div class="seg">${[['todo', 'To do'], ['waiting', 'Waiting'], ['done', 'Done']].map(([k, l]) => `<button type="button" data-tstatus="${k}" aria-pressed="${t.status === k}">${l}</button>`).join('')}</div></div>
      <div class="f2">
        <label class="f">Due<input type="date" id="t-due" value="${esc(t.due)}"></label>
        <label class="f">Project<input id="t-project" list="t-projects" value="${esc(t.project)}" placeholder="Company or project"></label>
      </div>
      <div class="actions">${quick.map(([l, d]) => `<button type="button" class="btn sm ghost" data-tdue="${d}">${l}</button>`).join('')}<button type="button" class="btn sm ghost" data-tdue="">No date</button></div>
      <datalist id="t-projects">${[...projectUniverse().values()].filter(p => p.live || p.kind === 'project').map(p => `<option value="${esc(p.name)}">`).join('')}</datalist>
      <label class="check"><input type="checkbox" id="t-prio" ${t.priority === 'high' ? 'checked' : ''}> High priority</label>
      ${t.status === 'waiting' ? `<div class="f2">
        <label class="f">Waiting on<input id="t-wait" value="${esc(t.waiting_on)}" placeholder="Who has the ball"></label>
        <label class="f">Check back<input type="date" id="t-check" value="${esc(t.check_back)}"></label></div>` : ''}
      <label class="f">Notes<textarea id="t-notes" rows="8" placeholder="Context, links, sub-steps">${esc(t.notes)}</textarea></label>
      <div class="actions" style="justify-content:space-between">
        <div class="actions"><button class="btn primary" type="submit">Save</button><button type="button" class="btn" data-note="${esc(t.id)}">Open in Obsidian</button></div>
        <button type="button" class="btn ghost danger" data-tdelete="1">Delete</button></div>
    </form></aside></div>`;
}
function openTaskDrawer(id) { openTask = id; taskDirty = false; renderTaskDrawer(); }
function taskFormFields() {
  const v = id => ($(id)?.value ?? '').trim();
  const f = { title: v('t-title'), due: v('t-due'), project: v('t-project'), priority: $('t-prio').checked ? 'high' : '', notes: $('t-notes').value };
  if ($('t-wait')) { f.waiting_on = v('t-wait'); f.check_back = v('t-check'); }
  return f;
}
async function saveTask(extra = {}) {
  const r = await call('updateTask', openTask, { ...taskFormFields(), ...extra });
  openTask = r.id; taskDirty = false;
  await refresh();
  return r;
}

// ---------- quick add (modal mode) ----------
function taskAddBody(pre = {}) {
  return `<div class="modal-b">
    <label class="f">Task<input id="qt-line" value="${esc(pre.line || '')}" placeholder="e.g. Send Tenera diligence questions fri !" autocomplete="off"></label>
    <div class="tprev" id="qt-prev"><span class="small">${esc(ADD_HINT)}</span></div>
  </div>
  <div class="modal-f"><span class="small">Saved to Tasks/. Press Enter to add.</span><div class="actions"><button type="button" class="btn ghost" data-close="1">Cancel</button><button class="btn primary">Add task</button></div></div>`;
}
function wireTaskAdd() {
  const inp = $('qt-line');
  const upd = () => { $('qt-prev').innerHTML = inp.value.trim() ? previewChips(parseTaskLine(inp.value)) : `<span class="small">${esc(ADD_HINT)}</span>`; };
  inp.addEventListener('input', upd); upd();
}
async function addFromLine(line, project = '') {
  const p = parseTaskLine(line, { project });
  if (!p.title) { toast('Write what the task is', true); return null; }
  const r = await call('addTask', p);
  toast(`Added: ${p.title}${p.due ? ' · due ' + dayLabel(p.due) : ''}${p.check_back ? ' · check ' + dayLabel(p.check_back) : ''}`);
  return r;
}
async function submitTaskAdd() {
  const line = ($('qt-line')?.value || '').trim();
  if (!line) return toast('Write the task first', true);
  const r = await addFromLine(line);
  if (!r) return;
  closeLayer(); await refresh();
}

// ---------- new project ----------
function openNewProject(name = '') {
  $('layer').innerHTML = `<div class="scrim center" data-scrim="1"><div class="modal" role="dialog" aria-label="New project">
    <div class="modal-h"><h3>New project</h3><button class="btn ghost sm" data-close="1">✕</button></div>
    <form id="npForm"><div class="modal-b">
      <label class="f">Name<input id="np-name" value="${esc(name)}" placeholder="e.g. AI strategy deck"></label>
      <label class="f">Goal (one line)<input id="np-goal" placeholder="What done looks like"></label>
      <label class="f">Target date (optional)<input type="date" id="np-due"></label>
    </div>
    <div class="modal-f"><span class="small">Creates a note in Projects/. Tag tasks with #name.</span><div class="actions"><button type="button" class="btn ghost" data-close="1">Cancel</button><button class="btn primary">Create</button></div></div></form></div></div>`;
  $('np-name').focus();
  $('npForm').onsubmit = async e => {
    e.preventDefault();
    const n = $('np-name').value.trim(); if (!n) return toast('Name the project', true);
    await call('addProject', { name: n, goal: $('np-goal').value.trim(), due: $('np-due').value });
    closeLayer(); await refresh(); toast(`Project ${n} created`);
  };
}

// ---------- events ----------
async function onTaskViewClick(e) {
  const t = e.target;
  const ck = t.closest('[data-tdone]');
  if (ck) {
    const task = S.tasks.find(x => x.id === ck.dataset.tdone); if (!task) return;
    const reopen = task.status === 'done';
    ck.setAttribute('aria-pressed', String(!reopen));
    await call('updateTask', task.id, { status: reopen ? 'todo' : 'done' });
    await refresh(); toast(reopen ? `Reopened: ${task.title}` : `Done: ${task.title}`);
    return;
  }
  const tt = t.closest('[data-ttab]'); if (tt) { tTab = tt.dataset.ttab; render(); return; }
  if (t.closest('[data-tact="new-project"]')) return openNewProject();
  const mk = t.closest('[data-mkproject]'); if (mk) return openNewProject(mk.dataset.mkproject);
  const row = t.closest('[data-task]'); if (row && !t.closest('button')) return openTaskDrawer(row.dataset.task);
}
async function onTaskLayerClick(e) {
  if (!openTask) return;
  const t = e.target;
  const st = t.closest('[data-tstatus]');
  if (st) {
    const s = st.dataset.tstatus;
    const extra = { status: s };
    if (s === 'waiting' && !$('t-wait')) extra.check_back = addDays(T(), 3);
    await saveTask(extra); taskDirty = false; renderTaskDrawer();
    toast(s === 'done' ? 'Marked done' : s === 'waiting' ? 'Waiting: set who and when to check back' : 'Back to To do');
    return;
  }
  const dd = t.closest('[data-tdue]'); if (dd) { $('t-due').value = dd.dataset.tdue; taskDirty = true; return; }
  if (t.closest('[data-tdelete]')) {
    const task = S.tasks.find(x => x.id === openTask);
    if (!confirm(`Delete "${task.title}"? This removes the note (it stays in git history).`)) return;
    await call('deleteTask', openTask); closeLayer(); await refresh(); toast('Task deleted');
  }
}
function onTaskInput(e) {
  const el = e.target;
  if (el.classList && el.classList.contains('tadd')) {
    const key = el.dataset.tkey; taskDrafts[key] = el.value;
    const prev = document.querySelector(`[data-tprev="${CSS.escape(key)}"]`);
    if (prev) prev.innerHTML = el.value.trim() ? previewChips(parseTaskLine(el.value, { project: el.dataset.tproject })) : `<span class="small">${esc(ADD_HINT)}</span>`;
  }
}
async function onTaskKeydown(e) {
  const el = e.target;
  if (e.key === 'Enter' && el.classList && el.classList.contains('tadd')) {
    e.preventDefault();
    const key = el.dataset.tkey, line = el.value.trim();
    if (!line) return;
    const r = await addFromLine(line, el.dataset.tproject);
    if (!r) return;
    taskDrafts[key] = ''; taskFocus = key;
    await refresh();
  }
}
// After app.js redraws the view: put the cursor back in the add box it was in.
function afterTaskRender() {
  const key = taskFocus || (document.activeElement && document.activeElement.dataset && document.activeElement.dataset.tkey);
  taskFocus = null;
  if (!key) return;
  const n = document.querySelector(`.tadd[data-tkey="${CSS.escape(key)}"]`);
  if (n) { n.focus(); n.setSelectionRange(n.value.length, n.value.length); }
}

// Called from app.js wire(), once app.js's helpers exist.
function wireTasks() {
  $('view').addEventListener('click', e => { onTaskViewClick(e).catch(() => {}); });
  $('view').addEventListener('input', onTaskInput);
  $('view').addEventListener('keydown', e => { onTaskKeydown(e).catch(() => {}); });
  $('view').addEventListener('change', async e => {
    const ps = e.target.closest && e.target.closest('[data-pstatus]');
    if (ps) { await call('updateProject', ps.dataset.pstatus, { status: ps.value }); await refresh(); toast(`Project ${ps.value}`); }
  });
  $('layer').addEventListener('click', e => { onTaskLayerClick(e).catch(() => {}); });
  $('layer').addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.id === 't-title') { e.preventDefault(); $('taskForm').requestSubmit(); } });
  $('layer').addEventListener('input', e => { if (openTask && e.target.closest('#taskForm, .drawer-h')) taskDirty = true; });
  $('layer').addEventListener('change', e => { if (openTask && e.target.closest('#taskForm')) taskDirty = true; });
  $('layer').addEventListener('submit', async e => {
    if (e.target.id !== 'taskForm') return;
    e.preventDefault();
    await saveTask(); renderTaskDrawer(); toast('Saved');
  });
}
