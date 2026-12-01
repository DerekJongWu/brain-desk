'use strict';
/* global api, S, $, esc, fmt, diff, addDays, T, call, refresh, toast, go, render, closeLayer, when */
// Tasks and Projects. Tasks move Inbox (from Apple Reminders) → Focus (a short
// list you order by hand) or Backlog (grouped by project) → Waiting → Done.
// Deadlines surface on their own; who asked is recorded but doesn't rank.
// Loaded before app.js; app.js's wire() calls wireTasks().

// ---------- state ----------
let tTab = 'focus';            // focus | backlog | waiting | done
let reqFilter = '';            // Tasks view: only tasks requested by this person
let openTask = null;           // task id in the side panel
let taskDirty = false;         // side panel has unsaved edits: don't redraw it under the cursor
const taskDrafts = {};         // inline add boxes: key -> text, kept across re-renders
let taskFocus = null;          // add box to refocus after a re-render
let triage = null;             // { ids, i } while sorting the Inbox
let syncing = false;           // a Reminders sync started from the window is running
const STALE_DAYS = 14;

// ---------- dates ----------
const pad = n => String(n).padStart(2, '0');
const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const dObj = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const WD = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MON = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const wdIndex = w => WD.indexOf(w.slice(0, 3).toLowerCase());
const PRE = '(?:\\b(?:due|by|on)\\s+)?';

// The first date phrase in a line: { date, match } or null.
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
    [/\bnext (mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)[a-z]*\b/i, m => plus((((8 - dow) % 7) || 7) + ((wdIndex(m[1]) + 6) % 7))],
    [/\b(mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(day|sday|nesday|rsday|urday)?\b/i, m => plus(((wdIndex(m[1]) - dow + 7) % 7) || 7)],
    [/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/, m => monthDay(t, Number(m[1]) - 1, Number(m[2]), m[3])],
    [/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/i, m => monthDay(t, MON.indexOf(m[1].slice(0, 3).toLowerCase()), Number(m[2]))],
    [/\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b/i, m => monthDay(t, MON.indexOf(m[2].slice(0, 3).toLowerCase()), Number(m[1]))],
  ];
  for (const [re, fn] of rules) {
    const m = line.match(new RegExp(PRE + re.source, re.flags));
    if (!m) continue;
    const date = fn(m[0].match(re));
    if (date) return { date, match: m[0] };
  }
  return null;
}
function monthDay(t, mo, day, yr) {
  if (mo < 0 || mo > 11 || day < 1 || day > 31) return null;
  const y = yr ? (String(yr).length === 2 ? 2000 + Number(yr) : Number(yr)) : t.getFullYear();
  let d = new Date(y, mo, day);
  if (d.getMonth() !== mo) return null;
  if (!yr && d < t) d = new Date(y + 1, mo, day);
  return iso(d);
}

// ---------- projects ----------
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// Every name a task can belong to: Projects/ notes, companies, Inbound, and names already used on tasks.
function projectUniverse() {
  const m = new Map();
  const put = (name, rec) => { const k = norm(name); if (k && !m.has(k)) m.set(k, { name, ...rec }); };
  S.projects.forEach(p => put(p.name, { kind: 'project', id: p.id, status: p.status, live: p.status !== 'done' }));
  S.companies.forEach(c => put(c.name, { kind: 'company', id: c.id, status: c.status, live: c.status === 'active', deal: c.status === 'active' }));
  S.inbound.forEach(c => put(c.name, { kind: 'inbound', id: c.id, status: c.status, live: ['pursuing', 'reached-out'].includes(c.status),
    deal: !['passed', 'no-reply'].includes(c.status) && (['pursuing', 'reached-out'].includes(c.status) || c.round_status === 'raising') }));
  S.tasks.forEach(t => t.project && put(t.project, { kind: 'adhoc', live: t.status !== 'done' }));
  return m;
}
const isDeal = name => !!(name && (projectUniverse().get(norm(name)) || {}).deal);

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

// "Send Tenera questions fri ! #tenera +Laura @Nicole" -> fields
function parseTaskLine(line, defaults = {}) {
  let s = ' ' + String(line || '') + ' ';
  const out = { title: '', due: '', focus: !!defaults.focus, project: defaults.project || '', requested_by: '', status: 'todo', waiting_on: '', check_back: '' };
  if (/(^|\s)!{1,3}(?=\s)/.test(s)) { out.focus = true; s = s.replace(/(^|\s)!{1,3}(?=\s)/g, ' '); }
  const tag = s.match(/(^|\s)#([^\s#]+)/);
  if (tag) { out.project = matchProjectTag(tag[2]); s = s.replace(tag[0], ' '); }
  const req = s.match(/(^|\s)\+([^\s+]+)/);
  if (req) { out.requested_by = req[2].replace(/[-_]/g, ' '); s = s.replace(req[0], ' '); }
  const who = s.match(/(^|\s)@([^\s@]+)/);
  if (who) { out.status = 'waiting'; out.waiting_on = who[2].replace(/[-_]/g, ' '); s = s.replace(who[0], ' '); }
  const d = findDate(s, T());
  if (d) { s = s.replace(d.match, ' '); if (out.status === 'waiting') out.check_back = d.date; else out.due = d.date; }
  const title = s.replace(/\s+/g, ' ').replace(/\s+([,.;:])/g, '$1').trim().replace(/[\s,;:-]+$/, '');
  out.title = title.charAt(0).toUpperCase() + title.slice(1);
  if (!out.project && !tag) out.project = spotProject(out.title);
  if (out.status === 'waiting') out.focus = false;
  return out;
}

// ---------- lists ----------
const byFocus = (a, b) => a.focus - b.focus;
const byDeadline = (a, b) => (a.due || '9999').localeCompare(b.due || '9999') || (a.created || '').localeCompare(b.created || '');
const inbox = () => S.tasks.filter(t => t.status === 'inbox').sort((a, b) => (a.created || '').localeCompare(b.created || ''));
const focusList = () => S.tasks.filter(t => t.status === 'todo' && t.focus).sort(byFocus);
const backlog = () => S.tasks.filter(t => t.status === 'todo' && !t.focus);
const waitingList = () => S.tasks.filter(t => t.status === 'waiting').sort((a, b) => (a.check_back || '9999').localeCompare(b.check_back || '9999'));
// Real deadlines within 3 days that aren't already on Focus.
const deadlines = () => backlog().filter(t => t.due && t.due <= addDays(T(), 3)).sort(byDeadline);
const checkBack = () => waitingList().filter(t => t.check_back && t.check_back <= T());
// What the Today badge counts: inbox to sort, deadlines due or past, check-backs due.
const tasksDueCount = () => inbox().length + backlog().concat(focusList()).filter(t => t.due && t.due <= T()).length + checkBack().length;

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
  if (n > 0) return `<span class="pill due">Due ${n}d ago</span>`;
  return `<span class="pill ${n === 0 ? 'due' : n >= -3 ? 'pursuing' : 'tdate'}">Due ${esc(dayLabel(t.due))}</span>`;
}
function previewChips(p) {
  const bits = [];
  if (p.focus) bits.push('<span class="pill new">★ Focus</span>');
  if (p.project) bits.push(`<span class="tag">#${esc(p.project)}</span>`);
  if (p.requested_by) bits.push(`<span class="pill grey">for ${esc(p.requested_by)}</span>`);
  if (p.status === 'waiting') bits.push(`<span class="pill wait">Waiting on ${esc(p.waiting_on)}${p.check_back ? ' · check ' + esc(dayLabel(p.check_back)) : ''}</span>`);
  if (p.due) bits.push(`<span class="pill tdate">Due ${esc(dayLabel(p.due))} · ${esc(fmt(p.due))}</span>`);
  return p.title ? `<span class="small">“${esc(p.title)}”</span> ${bits.join(' ')}` : '';
}
const ADD_HINT = '! focus · #project · +who asked · fri / 12/5 / in 2w for a deadline · @name if waiting on someone';
const plainLinks = s => String(s || '').replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2').replace(/\[\[([^\]]+)\]\]/g, (_, l) => l.split('/').pop());

function trow(t, { showProject = true, drag = false } = {}) {
  const done = t.status === 'done';
  const sub = t.notes ? plainLinks((t.notes.split('\n').find(l => l.trim()) || '').replace(/^[-*]\s*/, '')) : '';
  const canFocus = t.status === 'todo';
  return `<li class="prow trow${done ? ' isdone' : ''}" data-task="${esc(t.id)}" tabindex="0"${drag ? ' draggable="true"' : ''}>
    ${drag ? '<span class="grip" aria-hidden="true">⋮⋮</span>' : ''}
    <button class="tcheck" data-tdone="${esc(t.id)}" aria-pressed="${done}" aria-label="${done ? 'Reopen' : 'Mark done'}" title="${done ? 'Reopen' : 'Mark done'}"></button>
    <div class="who"><div class="n">${esc(t.title)}</div>${sub ? `<div class="c">${esc(sub)}</div>` : ''}</div>
    <div class="r">${taskPill(t)}${t.requested_by ? `<span class="pill grey">for ${esc(t.requested_by)}</span>` : ''}${showProject && t.project ? `<span class="tag${isDeal(t.project) ? ' deal' : ''}" title="${isDeal(t.project) ? 'Live deal' : ''}">${esc(t.project)}</span>` : ''}
      ${canFocus ? `<button class="star" data-tstar="${esc(t.id)}" aria-pressed="${!!t.focus}" title="${t.focus ? 'Take off Focus' : 'Put on Focus'}">${t.focus ? '★' : '☆'}</button>` : ''}</div></li>`;
}
const addBox = (key, opts = {}) => `<div class="tadd-wrap">
  <input class="in tadd" data-tkey="${esc(key)}" data-tproject="${esc(opts.project || '')}" data-tfocus="${opts.focus ? 1 : ''}" value="${esc(taskDrafts[key] || '')}" placeholder="${esc(opts.ph || 'Add a task…')}" autocomplete="off">
  <div class="tprev" data-tprev="${esc(key)}" data-thint="${opts.quiet ? '' : 1}">${taskDrafts[key] ? previewChips(parseTaskLine(taskDrafts[key], opts)) : opts.quiet ? '' : `<span class="small">${esc(ADD_HINT)}</span>`}</div></div>`;

function syncLine() {
  const r = S.remindersSync;
  const btn = `<button class="btn sm ghost" data-tact="sync" ${syncing ? 'disabled' : ''}>${syncing ? 'Checking Reminders…' : 'Sync now'}</button>`;
  if (!r) return `<span class="small">Reminders: not checked yet</span>${btn}`;
  if (!r.ok) return `<span class="small err" title="${esc(r.error)}">Reminders: couldn't read the Inbox list</span>${btn}`;
  return `<span class="small">Reminders checked ${esc(when(r.at))}</span>${btn}`;
}
function inboxBanner() {
  const n = inbox().length;
  return `<div class="inboxbar${n ? ' has' : ''}">
    <div>${n ? `<b>${n} in your Inbox</b> <span class="small">from Apple Reminders. Sort each one into Focus or Backlog.</span>` : '<span class="small">Inbox is empty. New items in your Reminders Inbox list show up here.</span>'}</div>
    <div class="actions">${syncLine()}${n ? '<button class="btn primary sm" data-tact="triage">Sort inbox</button>' : ''}</div></div>`;
}

// ---------- Today card ----------
function todayTasksCard() {
  const f = focusList(), dl = deadlines(), cb = checkBack();
  return `<div class="card">
    <div class="card-h"><h2>Focus</h2><span class="sub">your list, in your order · drag to reorder</span><button class="btn sm ghost" data-go="tasks">All tasks →</button></div>
    ${inbox().length ? inboxBanner() : ''}
    <ul class="rowlist" data-focuslist="1">${f.map(t => trow(t, { drag: true })).join('') || '<li class="empty">Nothing on Focus. Star a task (☆) or add one below.</li>'}</ul>
    ${dl.length ? `<div class="group">Deadlines in the next 3 days</div><ul class="rowlist">${dl.map(t => trow(t)).join('')}</ul>` : ''}
    ${cb.length ? `<div class="group">Check back</div><ul class="rowlist">${cb.map(t => trow(t)).join('')}</ul>` : ''}
    <div class="tadd-card">${addBox('today', { focus: true, ph: 'Add to Focus…' })}</div>
  </div>`;
}

// ---------- Tasks view ----------
function vTasks() {
  const reqs = [...new Set(S.tasks.filter(t => t.status !== 'done' && t.requested_by).map(t => t.requested_by))].sort();
  if (reqFilter && !reqs.includes(reqFilter)) reqFilter = '';
  const keep = t => !reqFilter || t.requested_by === reqFilter;
  const done = S.tasks.filter(t => t.status === 'done' && (t.done_on || '') >= addDays(T(), -30)).sort((a, b) => (b.done_on || '').localeCompare(a.done_on || ''));
  const counts = { focus: focusList().filter(keep).length, backlog: backlog().filter(keep).length, waiting: waitingList().filter(keep).length, done: done.filter(keep).length };
  let body = '';
  if (tTab === 'focus') {
    const l = focusList().filter(keep);
    body = l.length ? `<ul class="rowlist" data-focuslist="${reqFilter ? '' : '1'}">${l.map(t => trow(t, { drag: !reqFilter })).join('')}</ul>` : '';
  } else if (tTab === 'backlog') {
    const groups = new Map();
    backlog().filter(keep).sort(byDeadline).forEach(t => { const k = t.project || ''; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(t); });
    const order = [...groups.keys()].sort((a, b) => (!a) - (!b) || isDeal(b) - isDeal(a) || a.localeCompare(b));
    body = order.map(k => `<div class="group">${k ? esc(k) + (isDeal(k) ? ' <span class="dealmark">live deal</span>' : '') : 'No project'} <b>${groups.get(k).length}</b></div><ul class="rowlist">${groups.get(k).map(t => trow(t, { showProject: false })).join('')}</ul>`).join('');
  } else if (tTab === 'waiting') {
    const l = waitingList().filter(keep);
    body = l.length ? `<ul class="rowlist">${l.map(t => trow(t)).join('')}</ul>` : '';
  } else {
    const l = done.filter(keep);
    body = l.length ? `<ul class="rowlist">${l.map(t => trow(t)).join('')}</ul>` : '';
  }
  const empty = { focus: 'Nothing on Focus. Star (☆) tasks in the Backlog, or add one with ! .', backlog: 'Backlog is empty.', waiting: 'Not waiting on anyone. Add @name to a task to park it here.', done: 'Nothing finished in the last 30 days.' }[tTab];
  return `${inboxBanner()}
  <div class="card"><div class="tadd-card">${addBox('tasks', { ph: 'Add a task… (goes to Backlog; add ! for Focus)' })}</div></div>
  <div class="card">
    <div class="card-h"><div class="tabs">${[['focus', 'Focus'], ['backlog', 'Backlog'], ['waiting', 'Waiting'], ['done', 'Done']].map(([k, l]) => `<button data-ttab="${k}" aria-pressed="${tTab === k}">${l} <b>${counts[k]}</b></button>`).join('')}</div>
      <div class="actions">${reqs.length ? `<select class="sel" data-reqfilter="1"><option value="">Anyone asked</option>${reqs.map(r => `<option ${r === reqFilter ? 'selected' : ''}>${esc(r)}</option>`).join('')}</select>` : ''}<button class="btn sm ghost" data-go="projects">Projects →</button></div></div>
    ${body || `<p class="empty">${empty}</p>`}
  </div>`;
}

// ---------- Projects view ----------
// Last sign of life: the project's start, its log, or any of its tasks being added or finished.
function lastActivity(name, p) {
  const dates = [p && p.created, ...(p ? p.log.map(l => l.date) : []),
    ...S.tasks.filter(t => norm(t.project) === norm(name)).flatMap(t => [t.created, t.done_on])].filter(Boolean);
  return dates.sort().pop() || '';
}
function vProjects() {
  const uni = projectUniverse();
  const open = S.tasks.filter(t => t.status === 'todo' || t.status === 'waiting');
  const tasksOf = name => open.filter(t => norm(t.project) === norm(name))
    .sort((a, b) => (a.status === 'waiting') - (b.status === 'waiting') || (b.focus ? 1 : 0) - (a.focus ? 1 : 0) || (a.focus - b.focus) || byDeadline(a, b));
  const card = (name, info) => {
    const list = tasksOf(name), key = 'p:' + name;
    const p = info.kind === 'project' ? S.projects.find(x => x.id === info.id) : null;
    const next = list.find(t => t.status === 'todo');
    const last = lastActivity(name, p);
    const stale = p && p.status === 'active' && last && diff(T(), last) >= STALE_DAYS;
    const kindLabel = { project: 'Project', company: 'Company', inbound: 'Inbound', adhoc: 'No project note' }[info.kind];
    const lastLog = p && p.log.length ? p.log[p.log.length - 1] : null;
    return `<div class="card pcard${stale ? ' stale' : ''}">
      <div class="card-h"><div style="min-width:0"><h2>${esc(name)}${info.deal ? ' <span class="dealmark">live deal</span>' : ''}</h2><span class="sub">${kindLabel}${p && p.due ? ' · target ' + esc(fmt(p.due)) : ''}${p && p.status === 'paused' ? ' · paused' : ''}</span></div>
        <div class="actions">${p ? `<select class="sel" data-pstatus="${esc(p.id)}">${['active', 'paused', 'done'].map(s => `<option ${p.status === s ? 'selected' : ''} value="${s}">${s[0].toUpperCase() + s.slice(1)}</option>`).join('')}</select>` : ''}
        ${info.id ? `<button class="btn sm ghost" data-note="${esc(info.id)}">Open note</button>` : `<button class="btn sm ghost" data-mkproject="${esc(name)}">Make a project note</button>`}</div></div>
      ${p && p.goal ? `<p class="pgoal">${esc(p.goal)}</p>` : ''}
      ${stale ? `<div class="stalebar"><span>No activity for ${diff(T(), last)} days.</span><span class="actions"><button class="btn sm" data-pfocusadd="${esc(key)}">Add a next step</button><button class="btn sm ghost" data-ppause="${esc(p.id)}">Pause it</button></span></div>` : ''}
      ${next ? '' : '<div class="nonext">No next step. Add one below.</div>'}
      <ul class="rowlist">${list.map((t, i) => trow(t, { showProject: false }).replace('<div class="who">', i === 0 && t === next ? '<div class="who"><span class="nextlabel">Next</span>' : '<div class="who">')).join('')}</ul>
      <div class="tadd-card">${addBox(key, { project: name, quiet: true, ph: `Add a step to ${name}…` })}</div>
      ${p ? `<div class="plog">${lastLog ? `<div class="small"><b>Left off ${esc(fmt(lastLog.date))}:</b> ${esc(lastLog.text)}</div>` : ''}
        <div class="inline"><input class="in" data-plog="${esc(p.id)}" placeholder="Where I left off…"><button class="btn sm" data-plogbtn="${esc(p.id)}">Log</button></div></div>` : ''}
    </div>`;
  };
  const named = [...uni.values()];
  const notes = named.filter(x => x.kind === 'project' && x.status !== 'done')
    .sort((a, b) => (a.status === 'paused') - (b.status === 'paused') || a.name.localeCompare(b.name));
  const adhoc = named.filter(x => x.kind === 'adhoc' && tasksOf(x.name).length);
  const deals = named.filter(x => (x.kind === 'company' || x.kind === 'inbound') && tasksOf(x.name).length);
  const quietDeals = S.companies.filter(c => c.status === 'active' && !tasksOf(c.name).length).map(c => c.name);
  const doneNotes = S.projects.filter(p => p.status === 'done');
  return `<div class="toolbar"><p class="small" style="margin:0;flex:1">Every active project should show a next step. Projects untouched for ${STALE_DAYS} days are flagged so you push them or pause them.</p><button class="btn primary" data-tact="new-project">＋ New project</button></div>
    <div class="label">Projects</div>
    <div class="pgrid">${[...notes, ...adhoc].map(x => card(x.name, x)).join('') || '<p class="small">No projects yet. Make one for a thesis or an internal tool.</p>'}</div>
    ${deals.length ? `<div class="label">Deals with open tasks</div><div class="pgrid">${deals.map(x => card(x.name, x)).join('')}</div>` : ''}
    ${quietDeals.length ? `<details class="small"><summary>${quietDeals.length} active deal${quietDeals.length === 1 ? '' : 's'} with no open tasks</summary><p>${quietDeals.map(esc).join(', ')}. Add one with <span class="code">#Name</span>.</p></details>` : ''}
    ${doneNotes.length ? `<p class="small">Finished projects: ${doneNotes.map(p => `<button class="btn sm ghost" style="padding:0 4px" data-note="${esc(p.id)}">${esc(p.name)}</button>`).join(' ')}</p>` : ''}`;
}

// ---------- side panel ----------
const peopleNames = () => [...new Set([...S.tasks.map(x => x.requested_by), ...S.people.filter(p => !p.unmet).map(p => p.name)].filter(Boolean))];
const projectOptions = () => [...projectUniverse().values()].filter(p => p.live || p.kind === 'project').map(p => `<option value="${esc(p.name)}">`).join('');
function renderTaskDrawer() {
  const t = S.tasks.find(x => x.id === openTask);
  if (!t) { closeLayer(); return; }
  if (taskDirty && $('taskForm') && $('taskForm').dataset.for === t.id) return;
  const quick = [['Today', T()], ['Tomorrow', addDays(T(), 1)], ['Next Mon', addDays(T(), (((8 - dObj(T()).getDay()) % 7) || 7))], ['+1w', addDays(T(), 7)]];
  const statuses = [...(t.status === 'inbox' ? [['inbox', 'Inbox']] : []), ['todo', 'To do'], ['waiting', 'Waiting'], ['done', 'Done']];
  $('layer').innerHTML = `<div class="scrim" data-scrim="1"><aside class="drawer" role="dialog" aria-label="Task">
    <div class="drawer-h"><div style="min-width:0;flex:1"><input class="ttitle" id="t-title" value="${esc(t.title)}" aria-label="Title"><div class="small mono">${esc(t.id)}${t.source === 'reminders' ? ' · from Reminders' : ''}</div></div>
      <button class="btn ghost sm" data-close="1" aria-label="Close">✕</button></div>
    <form class="drawer-b" id="taskForm" data-for="${esc(t.id)}">
      <div><p class="label">Status</p><div class="seg">${statuses.map(([k, l]) => `<button type="button" data-tstatus="${k}" aria-pressed="${t.status === k}">${l}</button>`).join('')}</div></div>
      ${t.status === 'todo' ? `<label class="check"><input type="checkbox" id="t-focus" ${t.focus ? 'checked' : ''}> On Focus</label>` : ''}
      <div class="f2">
        <label class="f">Project<input id="t-project" list="t-projects" value="${esc(t.project)}" placeholder="Company or project"></label>
        <label class="f">Who asked<input id="t-req" list="t-people" value="${esc(t.requested_by)}" placeholder="e.g. Laura"></label>
      </div>
      <label class="f">Deadline (only if it's real)<input type="date" id="t-due" value="${esc(t.due)}"></label>
      <div class="actions">${quick.map(([l, d]) => `<button type="button" class="btn sm ghost" data-tdue="${d}">${l}</button>`).join('')}<button type="button" class="btn sm ghost" data-tdue="">No deadline</button></div>
      <datalist id="t-projects">${projectOptions()}</datalist>
      <datalist id="t-people">${peopleNames().map(n => `<option value="${esc(n)}">`).join('')}</datalist>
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
  const f = { title: v('t-title'), due: v('t-due'), project: v('t-project'), requested_by: v('t-req'), notes: $('t-notes').value };
  if ($('t-focus')) f.focus = $('t-focus').checked;
  if ($('t-wait')) { f.waiting_on = v('t-wait'); f.check_back = v('t-check'); }
  return f;
}
async function saveTask(extra = {}) {
  const r = await call('updateTask', openTask, { ...taskFormFields(), ...extra });
  openTask = r.id; taskDirty = false;
  await refresh();
  return r;
}

// ---------- sorting the Inbox ----------
function openTriage() {
  const ids = inbox().map(t => t.id);
  if (!ids.length) return toast('Inbox is empty');
  openTask = null; triage = { ids, i: 0 };
  renderTriage();
}
function renderTriage() {
  while (triage && triage.i < triage.ids.length && !S.tasks.find(t => t.id === triage.ids[triage.i] && t.status === 'inbox')) triage.i++;
  if (!triage || triage.i >= triage.ids.length) { const had = !!triage; triage = null; closeLayer(); if (had) toast('Inbox sorted'); return; }
  const t = S.tasks.find(x => x.id === triage.ids[triage.i]);
  const guess = t.project || spotProject(t.title);
  $('layer').innerHTML = `<div class="scrim center" data-scrim="1"><div class="modal" role="dialog" aria-label="Sort inbox">
    <div class="modal-h"><h3>Sort inbox</h3><span class="small">${triage.i + 1} of ${triage.ids.length}</span></div>
    <form id="triageForm" data-for="${esc(t.id)}"><div class="modal-b">
      <label class="f">Task<input id="tr-title" value="${esc(t.title)}" autocomplete="off"></label>
      ${t.notes ? `<p class="small" style="margin:0;white-space:pre-wrap">${esc(plainLinks(t.notes))}</p>` : ''}
      <div class="f2"><label class="f">Project<input id="tr-project" list="tr-projects" value="${esc(guess)}" placeholder="Company or project"></label>
        <label class="f">Who asked<input id="tr-req" list="tr-people" placeholder="e.g. Laura"></label></div>
      <label class="f">Deadline (only if it's real)<input type="date" id="tr-due" value="${esc(t.due)}"></label>
      <datalist id="tr-projects">${projectOptions()}</datalist>
      <datalist id="tr-people">${peopleNames().map(n => `<option value="${esc(n)}">`).join('')}</datalist>
    </div>
    <div class="modal-f"><span class="small"><span class="kbd">F</span> Focus · <span class="kbd">B</span> Backlog · <span class="kbd">D</span> delete · <span class="kbd">S</span> skip</span>
      <div class="actions"><button type="button" class="btn ghost" data-tri="skip">Skip</button><button type="button" class="btn ghost danger" data-tri="delete">Delete</button><button type="button" class="btn" data-tri="backlog">Backlog</button><button type="button" class="btn primary" data-tri="focus">★ Focus</button></div></div>
    </form></div></div>`;
}
let triageBusy = false;
async function triageAct(kind) {
  if (!triage || triageBusy) return;
  const id = triage.ids[triage.i];
  const t = S.tasks.find(x => x.id === id);
  if (!t || kind === 'skip') { triage.i++; return renderTriage(); }
  triageBusy = true;
  try {
    if (kind === 'delete') {
      await call('deleteTask', id);
    } else {
      const v = k => ($(k)?.value || '').trim();
      // tokens typed into the title (#project, +who, a date) fill the fields left blank
      const p = parseTaskLine(v('tr-title'));
      await call('updateTask', id, {
        title: p.title || t.title, status: 'todo', focus: kind === 'focus',
        project: v('tr-project') || p.project, requested_by: v('tr-req') || p.requested_by, due: v('tr-due') || p.due,
      });
    }
    triage.i++;
    await refresh();
    renderTriage();
  } finally { triageBusy = false; }
}

// ---------- quick add (modal) ----------
function taskAddBody(pre = {}) {
  return `<div class="modal-b">
    <label class="f">Task<input id="qt-line" value="${esc(pre.line || '')}" placeholder="e.g. Send Tenera diligence questions +Laura fri" autocomplete="off"></label>
    <div class="tprev" id="qt-prev"><span class="small">${esc(ADD_HINT)}</span></div>
  </div>
  <div class="modal-f"><span class="small">Goes to the Backlog unless you add ! for Focus.</span><div class="actions"><button type="button" class="btn ghost" data-close="1">Cancel</button><button class="btn primary">Add task</button></div></div>`;
}
function wireTaskAdd() {
  const inp = $('qt-line');
  const upd = () => { $('qt-prev').innerHTML = inp.value.trim() ? previewChips(parseTaskLine(inp.value)) : `<span class="small">${esc(ADD_HINT)}</span>`; };
  inp.addEventListener('input', upd); upd();
}
async function addFromLine(line, defaults = {}) {
  const p = parseTaskLine(line, defaults);
  if (!p.title) { toast('Write what the task is', true); return null; }
  const r = await call('addTask', p);
  toast(`Added to ${p.status === 'waiting' ? 'Waiting' : p.focus ? 'Focus' : 'Backlog'}: ${p.title}${p.due ? ' · due ' + dayLabel(p.due) : ''}`);
  return r;
}
async function submitTaskAdd() {
  const line = ($('qt-line')?.value || '').trim();
  if (!line) return toast('Write the task first', true);
  if (!await addFromLine(line)) return;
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
async function syncNow() {
  syncing = true; render();
  try { const r = await api.syncReminders(); toast(r && r.added ? `${r.added} new from Reminders` : 'Reminders checked: nothing new'); }
  catch (e) { toast('Couldn\'t read Reminders: ' + String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), true); }
  finally { syncing = false; await refresh(); }
}
async function logFrom(pid) {
  const inp = document.querySelector(`[data-plog="${CSS.escape(pid)}"]`);
  const line = (inp && inp.value || '').trim(); if (!line) return;
  await call('logProject', pid, line); await refresh(); toast('Logged');
}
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
  const st = t.closest('[data-tstar]');
  if (st) {
    const task = S.tasks.find(x => x.id === st.dataset.tstar); if (!task) return;
    await call('updateTask', task.id, { focus: !task.focus });
    await refresh(); toast(task.focus ? `Off Focus: ${task.title}` : `On Focus: ${task.title}`);
    return;
  }
  const tt = t.closest('[data-ttab]'); if (tt) { tTab = tt.dataset.ttab; render(); return; }
  const ta = t.closest('[data-tact]');
  if (ta && ta.dataset.tact === 'new-project') return openNewProject();
  if (ta && ta.dataset.tact === 'triage') return openTriage();
  if (ta && ta.dataset.tact === 'sync') return syncNow();
  const mk = t.closest('[data-mkproject]'); if (mk) return openNewProject(mk.dataset.mkproject);
  const pp = t.closest('[data-ppause]'); if (pp) { await call('updateProject', pp.dataset.ppause, { status: 'paused' }); await refresh(); return toast('Project paused'); }
  const pf = t.closest('[data-pfocusadd]'); if (pf) { const n = document.querySelector(`.tadd[data-tkey="${CSS.escape(pf.dataset.pfocusadd)}"]`); if (n) n.focus(); return; }
  const pl = t.closest('[data-plogbtn]'); if (pl) return logFrom(pl.dataset.plogbtn);
  const row = t.closest('[data-task]'); if (row && !t.closest('button')) return openTaskDrawer(row.dataset.task);
}
async function onTaskLayerClick(e) {
  const t = e.target;
  const tri = t.closest('[data-tri]'); if (tri) return triageAct(tri.dataset.tri);
  if (!openTask) return;
  const st = t.closest('[data-tstatus]');
  if (st) {
    const s = st.dataset.tstatus;
    const extra = { status: s };
    if (s === 'waiting' && !$('t-wait')) extra.check_back = addDays(T(), 3);
    await saveTask(extra); renderTaskDrawer();
    toast(s === 'done' ? 'Marked done' : s === 'waiting' ? 'Waiting: set who and when to check back' : s === 'todo' ? 'To do' : 'Back to Inbox');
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
    if (prev) prev.innerHTML = el.value.trim() ? previewChips(parseTaskLine(el.value, { project: el.dataset.tproject, focus: !!el.dataset.tfocus })) : prev.dataset.thint ? `<span class="small">${esc(ADD_HINT)}</span>` : '';
  }
}
async function onTaskKeydown(e) {
  const el = e.target;
  if (e.key !== 'Enter' || !el.classList) return;
  if (el.classList.contains('tadd')) {
    e.preventDefault();
    const key = el.dataset.tkey, line = el.value.trim();
    if (!line) return;
    if (!await addFromLine(line, { project: el.dataset.tproject, focus: !!el.dataset.tfocus })) return;
    taskDrafts[key] = ''; taskFocus = key;
    await refresh();
  } else if (el.dataset && el.dataset.plog) { e.preventDefault(); logFrom(el.dataset.plog); }
}
// After app.js redraws the view: put the cursor back in the add box it was in.
function afterTaskRender() {
  const key = taskFocus || (document.activeElement && document.activeElement.dataset && document.activeElement.dataset.tkey);
  taskFocus = null;
  if (!key) return;
  const n = document.querySelector(`.tadd[data-tkey="${CSS.escape(key)}"]`);
  if (n) { n.focus(); n.setSelectionRange(n.value.length, n.value.length); }
}

// Drag to reorder the Focus list.
let dragId = null;
function onDragStart(e) {
  const li = e.target.closest && e.target.closest('[data-focuslist="1"] [data-task]'); if (!li) return;
  dragId = li.dataset.task; li.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move';
}
function onDragOver(e) {
  const list = e.target.closest && e.target.closest('[data-focuslist="1"]'); if (!list || !dragId) return;
  e.preventDefault();
  const li = e.target.closest('[data-task]'); const dragged = list.querySelector(`[data-task="${CSS.escape(dragId)}"]`);
  if (!li || !dragged || li === dragged) return;
  const r = li.getBoundingClientRect();
  list.insertBefore(dragged, e.clientY > r.top + r.height / 2 ? li.nextSibling : li);
}
async function onDrop(e) {
  const list = e.target.closest && e.target.closest('[data-focuslist="1"]'); if (!list || !dragId) return;
  e.preventDefault();
  const ids = [...list.querySelectorAll('[data-task]')].map(li => li.dataset.task);
  dragId = null;
  await call('setFocusOrder', ids); await refresh();
}

// Called from app.js wire(), once app.js's helpers exist.
function wireTasks() {
  $('view').addEventListener('click', e => { onTaskViewClick(e).catch(() => {}); });
  $('view').addEventListener('input', onTaskInput);
  $('view').addEventListener('keydown', e => { onTaskKeydown(e).catch(() => {}); });
  $('view').addEventListener('change', async e => {
    const ps = e.target.closest && e.target.closest('[data-pstatus]');
    if (ps) { await call('updateProject', ps.dataset.pstatus, { status: ps.value }); await refresh(); toast(`Project ${ps.value}`); }
    if (e.target.dataset && e.target.dataset.reqfilter) { reqFilter = e.target.value; render(); }
  });
  $('view').addEventListener('dragstart', onDragStart);
  $('view').addEventListener('dragover', onDragOver);
  $('view').addEventListener('drop', e => { onDrop(e).catch(() => {}); });
  $('view').addEventListener('dragend', () => { if (dragId) { dragId = null; render(); } });
  $('layer').addEventListener('click', e => { onTaskLayerClick(e).catch(() => {}); });
  $('layer').addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.id === 't-title') { e.preventDefault(); $('taskForm').requestSubmit(); }
  });
  $('layer').addEventListener('input', e => { if (openTask && e.target.closest('#taskForm, .drawer-h')) taskDirty = true; });
  $('layer').addEventListener('change', e => { if (openTask && e.target.closest('#taskForm')) taskDirty = true; });
  $('layer').addEventListener('submit', async e => {
    if (e.target.id === 'taskForm') { e.preventDefault(); await saveTask(); renderTaskDrawer(); toast('Saved'); }
    if (e.target.id === 'triageForm') { e.preventDefault(); triageAct('backlog'); }
  });
  // Sorting keys work whenever the cursor isn't in a text box.
  document.addEventListener('keydown', e => {
    if (!triage || !$('triageForm') || e.metaKey || e.ctrlKey || e.altKey) return;
    if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) return;
    const k = { f: 'focus', b: 'backlog', d: 'delete', s: 'skip' }[e.key.toLowerCase()];
    if (k) { e.preventDefault(); e.stopPropagation(); triageAct(k); }
  }, true);
}
