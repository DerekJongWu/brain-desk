// Tasks and Projects: vault writes against a scratch copy, and the quick-add
// parser from renderer/tasks.js run with fixed dates. Usage: node test/tasks.js [/path/to/vault]
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const { Actions, Store } = require('../lib/actions');
const { today, addDays } = require('../lib/vault');

const SRC = process.argv[2] || path.join(os.homedir(), 'Desktop/canaan-brain');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-desk-tasks-'));
const vault = path.join(tmp, 'vault');
for (const p of ['People', 'Inbound', 'Companies', 'Tasks', 'VAULT_SCHEMA.md']) {
  if (fs.existsSync(path.join(SRC, p))) fs.cpSync(path.join(SRC, p), path.join(vault, p), { recursive: true });
}
const commits = [];
const A = new Actions({ vaultRoot: vault, store: new Store(path.join(tmp, 'state.json')), gitQueue: { add: (f, m) => commits.push({ f, m }) } });
const T = today();
const read = rel => fs.readFileSync(path.join(vault, rel), 'utf8');

// ---- vault: tasks ----
let snap = A.snapshot();
const before = snap.tasks.length;
const old = snap.tasks.find(t => t.title === 'Design living-topic sweep and review rhythm');
if (old) { assert.equal(old.status, 'todo'); assert.equal(old.project, 'Living topics'); assert(old.notes.startsWith('Parked on'), 'old body read, # title dropped'); }

const { id } = A.addTask({ title: 'Send Tenera diligence questions', due: addDays(T, 2), focus: true, project: 'Tenera', requested_by: 'Laura' });
assert.equal(id, 'Tasks/Send Tenera diligence questions.md');
let t = A.task(id);
assert.equal(t.status, 'todo'); assert.equal(t.due, addDays(T, 2)); assert.equal(t.focus, 1); assert.equal(t.project, 'Tenera'); assert.equal(t.requested_by, 'Laura');
assert(/^type: task$/m.test(read(id)) && /^created: \d{4}-/m.test(read(id)) && /^focus: 1$/m.test(read(id)));
assert.equal(commits.at(-1).m, '[file] Task — Send Tenera diligence questions');

// same title again gets its own file; a second focus task goes to the bottom of Focus
const dup = A.addTask({ title: 'Send Tenera diligence questions', focus: true });
assert.equal(dup.id, 'Tasks/Send Tenera diligence questions (2).md');
assert.equal(A.task(dup.id).focus, 2);
const third = A.addTask({ title: 'Book offsite dinner', focus: true });
A.setFocusOrder([third.id, id]); // reorder, and drop dup back to the backlog
assert.equal(A.task(third.id).focus, 1); assert.equal(A.task(id).focus, 2); assert.equal(A.task(dup.id).focus, 0);
A.deleteTask(dup.id); assert(!fs.existsSync(path.join(vault, dup.id)));
A.updateTask(third.id, { focus: false }); assert.equal(A.task(third.id).focus, 0);
A.deleteTask(third.id);

// waiting, then done (drops off Focus), then reopened
A.updateTask(id, { status: 'waiting', waiting_on: 'Nicole', check_back: addDays(T, 3) });
t = A.task(id); assert.equal(t.status, 'waiting'); assert.equal(t.waiting_on, 'Nicole'); assert.equal(t.check_back, addDays(T, 3));
A.updateTask(id, { status: 'done' });
t = A.task(id); assert.equal(t.status, 'done'); assert.equal(t.done_on, T); assert.equal(t.check_back, ''); assert.equal(t.focus, 0);
A.updateTask(id, { status: 'todo' });
t = A.task(id); assert.equal(t.done_on, '');

// notes and rename
const r = A.updateTask(id, { title: 'Send Tenera questions: round 2', notes: 'Ask about Bell Media renewal\n- pricing' });
assert.equal(r.id, 'Tasks/Send Tenera questions- round 2.md');
assert(!fs.existsSync(path.join(vault, id)));
t = A.task(r.id); assert.equal(t.notes, 'Ask about Bell Media renewal\n- pricing');
assert(commits.at(-1).f.includes(id) && commits.at(-1).f.includes(r.id), 'rename commits both paths');

// validation
assert.throws(() => A.addTask({ title: '' }));
assert.throws(() => A.addTask({ title: 'x', due: 'friday' }));
assert.throws(() => A.updateTask(r.id, { status: 'blocked' }));
assert.equal(A.snapshot().tasks.length, before + 1);

// ---- Apple Reminders import (stand-ins: nothing touches the real Reminders app) ----
(async () => {
const ticked = [];
A.completeReminder = async rid => { ticked.push(rid); return 1; };
const fake = [
  { id: 'x-apple-reminder://A', title: 'Send Caddi to Felipe', notes: '', due: '', created: '2026-11-24' },
  { id: 'x-apple-reminder://B', title: 'Work on performance review', notes: 'Self review first', due: addDays(T, 5), created: '2026-11-24' },
  { id: 'x-apple-reminder://C', title: '   ', notes: '', due: '', created: '' },
];
let imp = await A.importReminders(async () => fake);
assert.equal(imp.added, 2);
let inbox = A.snapshot().tasks.filter(x => x.status === 'inbox');
assert.equal(inbox.length, 2);
const caddi = inbox.find(x => x.title === 'Send Caddi to Felipe');
const perf = inbox.find(x => x.title === 'Work on performance review');
assert.equal(caddi.source, 'reminders'); assert.equal(caddi.reminder_id, 'x-apple-reminder://A'); assert.equal(caddi.created, '2026-11-24');
assert.equal(perf.due, addDays(T, 5)); assert.equal(perf.notes, 'Self review first');
assert.equal(commits.at(-1).m, '[file] Inbox — 2 from Reminders');
// a second run imports nothing, even after an item is sorted or deleted
imp = await A.importReminders(async () => fake);
assert.equal(imp.added, 0);
A.updateTask(caddi.id, { status: 'todo', focus: true, project: 'Caddi', requested_by: 'Laura' });
A.deleteTask(perf.id);
await new Promise(res => setTimeout(res, 20));
assert.deepEqual(ticked.sort(), ['x-apple-reminder://A', 'x-apple-reminder://B'], 'sorted and deleted items are ticked off in Reminders');
imp = await A.importReminders(async () => fake);
assert.equal(imp.added, 0, 'never re-imported');
const sorted = A.task('Tasks/Send Caddi to Felipe.md');
assert.equal(sorted.status, 'todo'); assert(sorted.focus > 0); assert.equal(sorted.project, 'Caddi');
assert.equal(A.store.data.remindersSync.ok, true);
// a failed read is recorded for the window
A.remindersFailed(new Error('Not authorized to send Apple events to Reminders'));
assert.equal(A.store.data.remindersSync.ok, false);

// ---- vault: projects ----
const p = A.addProject({ name: 'AI strategy deck', goal: 'Partner meeting: where Canaan plays in AI infra', due: addDays(T, 20) });
assert.equal(p.id, 'Projects/AI strategy deck.md');
let pr = A.snapshot().projects.find(x => x.id === p.id);
assert.equal(pr.status, 'active'); assert.equal(pr.goal, 'Partner meeting: where Canaan plays in AI infra');
assert(/^goal: 'Partner meeting: where/m.test(read(p.id)), 'goal with ": " is quoted');
A.updateProject(p.id, { status: 'paused' });
assert.equal(A.snapshot().projects.find(x => x.id === p.id).status, 'paused');
assert.throws(() => A.addProject({ name: 'AI strategy deck' }), /already exists/);
assert.throws(() => A.updateProject(p.id, { status: 'archived' }));
A.logProject(p.id, 'Outlined sections 1-3; need comps for section 4');
pr = A.snapshot().projects.find(x => x.id === p.id);
assert.deepEqual(pr.log.at(-1), { date: T, text: 'Outlined sections 1-3; need comps for section 4' });
assert(/## Log\n\n- \d{4}-\d{2}-\d{2}: Outlined/.test(read(p.id)));

// ---- parser (renderer/tasks.js in a sandbox) ----
function loadParser(todayS, data) {
  const el = { addEventListener() {} };
  const ctx = {
    S: { today: todayS, projects: [], companies: [], inbound: [], tasks: [], ...data },
    $: () => el, document: { querySelector: () => null }, CSS: { escape: s => s },
    esc: s => String(s), fmt: s => s,
  };
  ctx.T = () => ctx.S.today;
  ctx.diff = (a, b) => { const d = s => { const [y, m, dd] = s.split('-').map(Number); return new Date(y, m - 1, dd); }; return Math.round((d(a) - d(b)) / 864e5); };
  ctx.addDays = addDays;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../renderer/tasks.js'), 'utf8') + '\n;this.parseTaskLine = parseTaskLine;', ctx);
  return ctx.parseTaskLine;
}
// 2026-12-01 is a Tuesday
const parse = loadParser('2026-12-01', {
  projects: [{ id: 'Projects/AI strategy deck.md', name: 'AI strategy deck', status: 'active' }],
  companies: [{ id: 'Companies/Tenera.md', name: 'Tenera', status: 'active' }, { id: 'Companies/Queen.md', name: 'Queen', status: 'passed' }],
  inbound: [{ id: 'Inbound/Whitney AI.md', name: 'Whitney AI', status: 'pursuing' }],
});
const cases = [
  ['Send Tenera questions fri !', { title: 'Send Tenera questions', due: '2026-12-04', focus: true, project: 'Tenera' }],
  ['Send Tenera questions +Laura', { title: 'Send Tenera questions', requested_by: 'Laura', focus: false }],
  ['call back on tomorrow', { title: 'Call back', due: '2026-12-02' }],
  ['review deck tue', { due: '2026-12-08' }],
  ['review deck next tue', { due: '2026-12-08' }],
  ['review deck next fri', { due: '2026-12-11' }],
  ['memo by 12/15', { title: 'Memo', due: '2026-12-15' }],
  ['memo 1/5', { due: '2027-01-05' }],
  ['memo dec 20', { due: '2026-12-20' }],
  ['memo 3 jan', { due: '2027-01-03' }],
  ['memo in 2 weeks', { due: '2026-12-15' }],
  ['memo 3d', { due: '2026-12-04' }],
  ['memo eow', { due: '2026-12-04' }],
  ['memo next week', { due: '2026-12-07' }],
  ['outline #ai', { title: 'Outline', project: 'AI strategy deck' }],
  ['outline #new-thing', { project: 'new thing' }],
  ['deck from founder @Nicole fri #whitney !', { title: 'Deck from founder', status: 'waiting', waiting_on: 'Nicole', check_back: '2026-12-04', due: '', project: 'Whitney AI', focus: false }],
  ['Queen follow up', { project: '' }],
  ['plain task', { title: 'Plain task', due: '', focus: false, project: '', requested_by: '' }],
];
for (const [line, want] of cases) {
  const got = parse(line);
  for (const [k, v] of Object.entries(want)) assert.equal(got[k], v, `"${line}" → ${k}: got ${JSON.stringify(got[k])}, want ${JSON.stringify(v)}`);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`tasks: all checks passed (${cases.length} parser cases)`);
})().catch(e => { console.error('FAILED', e); process.exit(1); });
