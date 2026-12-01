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

const { id } = A.addTask({ title: 'Send Tenera diligence questions', due: addDays(T, 2), priority: 'high', project: 'Tenera' });
assert.equal(id, 'Tasks/Send Tenera diligence questions.md');
let t = A.task(id);
assert.equal(t.status, 'todo'); assert.equal(t.due, addDays(T, 2)); assert.equal(t.priority, 'high'); assert.equal(t.project, 'Tenera');
assert(/^type: task$/m.test(read(id)) && /^created: \d{4}-/m.test(read(id)));
assert.equal(commits.at(-1).m, '[file] Task — Send Tenera diligence questions');

// same title again gets its own file
const dup = A.addTask({ title: 'Send Tenera diligence questions' });
assert.equal(dup.id, 'Tasks/Send Tenera diligence questions (2).md');
A.deleteTask(dup.id); assert(!fs.existsSync(path.join(vault, dup.id)));

// waiting, then done, then reopened
A.updateTask(id, { status: 'waiting', waiting_on: 'Nicole', check_back: addDays(T, 3) });
t = A.task(id); assert.equal(t.status, 'waiting'); assert.equal(t.waiting_on, 'Nicole'); assert.equal(t.check_back, addDays(T, 3));
A.updateTask(id, { status: 'done' });
t = A.task(id); assert.equal(t.status, 'done'); assert.equal(t.done_on, T); assert.equal(t.check_back, '', 'check_back cleared off waiting');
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
assert.throws(() => A.addTask({ title: 'x', priority: 'urgent' }));
assert.throws(() => A.updateTask(r.id, { status: 'blocked' }));
assert.equal(A.snapshot().tasks.length, before + 1);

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
  ['Send Tenera questions fri !', { title: 'Send Tenera questions', due: '2026-12-04', priority: 'high', project: 'Tenera' }],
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
  ['deck from founder @Nicole fri #whitney', { title: 'Deck from founder', status: 'waiting', waiting_on: 'Nicole', check_back: '2026-12-04', due: '', project: 'Whitney AI' }],
  ['Queen follow up', { project: '' }],
  ['plain task', { title: 'Plain task', due: '', priority: '', project: '' }],
];
for (const [line, want] of cases) {
  const got = parse(line);
  for (const [k, v] of Object.entries(want)) assert.equal(got[k], v, `"${line}" → ${k}: got ${JSON.stringify(got[k])}, want ${JSON.stringify(v)}`);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`tasks: all checks passed (${cases.length} parser cases)`);
