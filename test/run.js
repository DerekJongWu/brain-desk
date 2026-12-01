// Runs every action against a throwaway copy of the vault with a local bare
// git remote, then validates each touched note with the vault's own
// check-vocab hook. Usage: node test/run.js [/path/to/vault]
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const assert = require('assert');
const { Actions, Store } = require('../lib/actions');
const { GitQueue } = require('../lib/git');
const { today, addDays } = require('../lib/vault');

const SRC = process.argv[2] || path.join(os.homedir(), 'Desktop/canaan-brain');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-desk-test-'));
const vault = path.join(tmp, 'vault'), remote = path.join(tmp, 'remote.git');
const sh = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8' });

for (const p of ['People', 'Inbound', 'Companies', 'VAULT_SCHEMA.md', '.claude/hooks']) {
  fs.cpSync(path.join(SRC, p), path.join(vault, p), { recursive: true });
}
sh('git', ['init', '-q', '--bare', remote]);
sh('git', ['init', '-q'], vault);
sh('git', ['add', '-A'], vault);
sh('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base'], vault);
sh('git', ['remote', 'add', 'origin', remote], vault);
sh('git', ['push', '-q', '-u', 'origin', 'HEAD'], vault);

const hook = file => {
  try {
    execFileSync(path.join(vault, '.claude/hooks/check-vocab.sh'), { input: JSON.stringify({ tool_input: { file_path: path.join(vault, file) } }), encoding: 'utf8' });
    return null;
  } catch (e) { return e.stderr; }
};

(async () => {
  const git = new GitQueue(vault, { delayMs: 50 });
  const touched = new Set();
  const origAdd = git.add.bind(git);
  git.add = (files, msg) => { files.forEach(f => touched.add(f)); origAdd(files, msg); };
  const A = new Actions({ vaultRoot: vault, store: new Store(path.join(tmp, 'state.json')), gitQueue: git });
  const T = today();
  let snap = A.snapshot();
  console.log(`loaded ${snap.people.length} people, ${snap.inbound.length} inbound, ${snap.companies.length} companies`);
  assert(snap.people.length > 0 && snap.inbound.length > 0);

  // existing person: set up outreach, draft, mark sent
  const p0 = snap.people.find(p => p.name === 'Ben Colman') || snap.people[0];
  A.setupOutreach(p0.id, { category: 'founder', channel: 'linkedin', cadence: 5 });
  A.saveDraft(p0.id, { text: 'Hi Ben: checking in on the deck #followup', cadence: 5 });
  assert(A.lookup({ url: 'https://www.linkedin.com/in/nobody-xyz/', name: p0.name }).draft, 'lookup by name finds pending draft');
  A.logSent(p0.id, {});
  let p = A.person(p0.id);
  assert.equal(p.lastOut, T); assert.equal(p.next, addDays(T, 5)); assert.equal(p.cadence, 5);
  assert.equal(p.log.at(-1).dir, 'out'); assert(p.log.at(-1).text.includes('checking in'));
  assert(!A.store.data.drafts[p0.id], 'draft cleared after send');
  A.logReply(p0.id, { note: 'Sent the deck: wants to meet Tuesday' });
  p = A.person(p0.id); assert.equal(p.lastIn, T); assert.equal(p.next, '');
  A.snooze(p0.id, 3); assert.equal(A.person(p0.id).next, addDays(T, 3));
  A.closeOut(p0.id); assert.equal(A.person(p0.id).next, '');

  // new person with a message, plus a new Inbound company (Chrome path)
  const r = A.chromeLogPerson({ name: 'Test Founder', role: 'CEO', company: 'Zzyzx Robotics', linkedin: 'https://www.linkedin.com/in/test-founder-123/?x=1', category: 'founder', note: 'Cold intro: liked the launch', days: 7, addCompany: true });
  p = A.person(r.id); assert.equal(p.linkedin, 'https://www.linkedin.com/in/test-founder-123'); assert.equal(p.next, addDays(T, 7));
  const z = A.vault.load().inbound.find(x => x.name === 'Zzyzx Robotics'); assert(z && z.status === 'reached-out', 'company added as reached-out');
  assert.equal(A.lookup({ url: 'https://www.linkedin.com/in/test-founder-123' }).person.state, 'waiting');
  // not met: no People page; tracked on the company's Inbound note
  assert(!fs.existsSync(path.join(vault, 'People/Test Founder.md')), 'no People page before meeting');
  assert.equal(r.id, z.id); assert.equal(p.unmet, true); assert.equal(p.log.length, 1);
  const zt = fs.readFileSync(path.join(vault, z.id), 'utf8');
  assert.match(zt, /^contact: Test Founder$/m); assert.match(zt, /## Outreach log\n\n- \d{4}-\d{2}-\d{2}, out · linkedin: Cold intro/);
  assert(zt.indexOf('## Outreach log') < zt.indexOf('## Touches'));
  assert.equal((zt.match(/Derek: /g) || []).length, 2, 'one setup touch + one message touch');
  // a VC with no deal: "<Name> (Stealth)"
  const vc = A.chromeLogPerson({ name: 'Vera Capital', role: 'Partner', company: 'Big Fund', linkedin: 'https://www.linkedin.com/in/vera-vc/', category: 'vc', note: 'Hi Vera', days: 14 });
  assert.equal(vc.id, 'Inbound/Vera Capital (Stealth).md'); assert.equal(vc.where, 'Vera Capital (Stealth)');
  assert.match(fs.readFileSync(path.join(vault, vc.id), 'utf8'), /^description: Outreach contact \(not a deal\) — VC · Partner at Big Fund$/m);
  // we met: People page gets the history; the note loses the contact
  const met = A.meet(vc.id);
  assert.equal(met.id, 'People/Vera Capital.md');
  const vp = A.person(met.id); assert.equal(vp.unmet, undefined); assert.equal(vp.log.length, 1); assert.equal(vp.category, 'vc'); assert.equal(vp.cadence, 14);
  const vn = fs.readFileSync(path.join(vault, vc.id), 'utf8');
  assert(!/^contact:/m.test(vn) && !vn.includes('## Outreach log') && !/^last_outbound:/m.test(vn)); assert.match(vn, /\[\[Vera Capital\]\]/);
  touched.add(vc.id); touched.add(met.id); touched.add(z.id);
  // a second founder at a company already tracking someone is refused
  assert.throws(() => A.chromeLogPerson({ name: 'Other Founder', company: 'Zzyzx Robotics', category: 'founder', note: 'x', days: 7 }), /already tracks outreach/);

  // inbound: add, dedupe by domain and by name, status, deal sheet, start outreach
  const ib = A.addInbound({ name: 'Quokka Data', website: 'https://www.quokka-data.example/about', referred_by: 'Brightline - Sam: K', how: 'Email', note: 'raising soon', raise: '$3M seed' });
  assert.equal(ib.existed, null);
  assert.equal(A.addInbound({ name: 'Something Else', website: 'quokka-data.example', note: 'again' }).existed, 'inbound');
  assert.equal(A.addInbound({ name: 'Quokka Data Inc.', note: 'third' }).existed, 'inbound');
  const firstCo = snap.companies.find(c => c.website);
  if (firstCo) assert.equal(A.addInbound({ name: 'whatever', website: firstCo.website, note: 'resurfaced' }).existed, 'company');
  A.setInboundStatus(ib.id, 'pursuing'); A.setDealSheet(ib.id, true);
  const q = A.vault.load().inbound.find(x => x.id === ib.id);
  assert.equal(q.status, 'pursuing'); assert.equal(q.deal_sheet, 'yes'); assert.equal(q.touches.length, 3);
  const so = A.startOutreach(ib.id, { role: 'CEO', name: 'Quinn Okafor', linkedin: '', email: 'quinn@quokka.example' });
  assert.equal(A.person(so.id).next, T);
  A.logSent(so.id, { text: 'Intro email' });
  assert.equal(A.vault.load().inbound.find(x => x.id === ib.id).status, 'reached-out', 'sending flips inbound to reached-out');

  // deal sheet on a Companies note, and re-sharing a sent one
  const co2 = A.vault.load().companies.find(c => !c.deal_sheet);
  A.setDealSheet(co2.id, true);
  assert.equal(A.vault.load().companies.find(c => c.id === co2.id).deal_sheet, 'yes');
  A.setDealSheet(co2.id, false);
  assert.equal(A.vault.load().companies.find(c => c.id === co2.id).deal_sheet, '');
  A.vault.updateInbound(ib.id, { deal_sheet: 'sent' });
  A.setDealSheet(ib.id, 'yes');
  assert.equal(A.vault.load().inbound.find(x => x.id === ib.id).deal_sheet, 'yes', 're-share');
  assert(Array.isArray(A.vault.load().dealSheets));
  touched.add(co2.id);

  // reach-out date: set, show, cleared when the company is reached out
  const later = A.addInbound({ name: 'Later Co', website: 'later-co.example', how: 'Outbound', note: 'too early', reach_out_on: '2027-03-01' });
  assert.equal(A.vault.load().inbound.find(x => x.id === later.id).reach_out_on, '2027-03-01');
  assert.throws(() => A.setReachOut(later.id, 'next march'));
  A.setReachOut(later.id, T);
  assert.equal(A.vault.load().inbound.find(x => x.id === later.id).reach_out_on, T);
  A.addInbound({ name: 'Later Co', note: 'resurfaced', reach_out_on: '2027-06-01' });
  assert.equal(A.vault.load().inbound.find(x => x.id === later.id).reach_out_on, '2027-06-01');
  A.setInboundStatus(later.id, 'reached-out');
  assert.equal(A.vault.load().inbound.find(x => x.id === later.id).reach_out_on, '', 'cleared on reached-out');

  // one date per person: setNext, a draft held for later, and drafting again brings it back to today
  const hold = A.addPerson({ name: 'Harper Hold', company: 'Hold Co', category: 'founder' });
  assert.equal(A.person(hold.id).next, T);
  A.saveDraft(hold.id, { text: 'Hi Harper' });
  assert.throws(() => A.setNext(hold.id, 'soon'));
  A.setNext(hold.id, addDays(T, 20));
  assert.equal(A.person(hold.id).next, addDays(T, 20)); assert(A.store.data.drafts[hold.id], 'draft kept when held');
  assert.equal(A.lookup({ url: 'https://www.linkedin.com/in/nobody-xyz/', name: 'Harper Hold' }).person.scheduled, true);
  A.saveDraft(hold.id, { text: 'Hi Harper, edited' });
  assert.equal(A.person(hold.id).next, T, 'saving a draft means acting now');
  touched.add(hold.id);

  // picking the first date when adding someone
  const pick = A.addPerson({ name: 'Pia Later', company: 'Pick Co', category: 'founder', next: '2027-04-01' });
  assert.equal(A.person(pick.id).next, '2027-04-01');
  assert.throws(() => A.addPerson({ name: 'Bad Date', company: 'Bad Co', category: 'founder', next: 'april' }));
  touched.add(pick.id);

  // the company's reach_out_on carries over to the founder, and the company's copy clears
  const carry = A.addInbound({ name: 'Carry Co', how: 'Outbound', note: 'later', reach_out_on: '2027-05-01' });
  const co3 = A.startOutreach(carry.id, { role: 'CEO', name: 'Cara Carry', linkedin: '', email: 'cara@carry.example' });
  assert.equal(A.person(co3.id).next, '2027-05-01');
  assert.equal(A.vault.load().inbound.find(x => x.id === carry.id).reach_out_on, '');
  const carry2 = A.addInbound({ name: 'Carry Two', how: 'Outbound', note: 'later', reach_out_on: '2027-07-01' });
  const cp = A.addPerson({ name: 'Cole Two', company: 'Carry Two', category: 'founder' });
  assert.equal(cp.id, carry2.id); assert.equal(A.person(cp.id).next, '2027-07-01');
  assert.equal(A.vault.load().inbound.find(x => x.id === carry2.id).reach_out_on, '');
  // setNext also takes over a leftover company date
  A.vault.updateInbound(carry2.id, { reach_out_on: '2027-08-01' });
  A.setNext(cp.id, '2027-09-01');
  assert.equal(A.vault.load().inbound.find(x => x.id === carry2.id).reach_out_on, '');
  touched.add(carry.id); touched.add(carry2.id);

  // hand edits from the drawer
  const ed = A.addInbound({ name: 'Edit Me Co', note: 'x' });
  const theme = A.vault.knownThemes()[0];
  let r2 = A.editInbound(ed.id, { description: 'Agent firewalls', website: 'https://editme.example', round_status: 'raising', raise: '$4M seed', themes: [theme], whatItIs: 'Two sentences. About the thing.' });
  assert.deepEqual(r2.changed.sort(), ['description', 'raise', 'round_status', 'themes', 'website', 'what it is'].sort());
  let e2 = A.vault.load().inbound.find(x => x.id === ed.id);
  assert.equal(e2.description, 'Agent firewalls'); assert.deepEqual(e2.themes, [theme]); assert.equal(e2.whatItIs, 'Two sentences. About the thing.');
  assert.equal(e2.team.length, 0, 'team untouched');
  assert.throws(() => A.editInbound(ed.id, { themes: ['made-up-theme'] }), /Unknown theme/);
  assert.throws(() => A.editInbound(ed.id, { round_status: 'hot' }));
  assert.deepEqual(A.editInbound(ed.id, { description: 'Agent firewalls' }).changed, []);
  touched.add(ed.id);

  // enrich (Claude stubbed): fills blanks only, adds team, keeps known themes
  const claude = require('../lib/claude'); const realRun = claude.run;
  claude.run = async () => 'Here: {"found": true, "website": "https://enrich.example", "description": "Should not overwrite", "what_it_is": "", "themes": ["' + theme + '", "not-a-theme"], "team": [{"role": "CEO", "name": "Ada Founder", "linkedin": "https://www.linkedin.com/in/ada-f/?x"}]}';
  const en = await A.enrich(ed.id);
  claude.run = realRun;
  e2 = A.vault.load().inbound.find(x => x.id === ed.id);
  assert.equal(e2.description, 'Agent firewalls', 'never overwrites'); assert.equal(e2.website, 'https://editme.example');
  assert.deepEqual(e2.themes, [theme]); assert.equal(e2.team[0].name, 'Ada Founder'); assert.equal(e2.team[0].linkedin, 'https://www.linkedin.com/in/ada-f');
  assert.deepEqual(en.changed, ['1 on the team']);
  assert(!fs.readFileSync(path.join(A.vault.root, ed.id), 'utf8').includes('not stated'), 'placeholder replaced');

  // passing files the note in Inbound/Passed/; un-passing brings it back; still found for dedupe
  const gy = A.addInbound({ name: 'Graveyard Co', website: 'graveyard.example', note: 'meh' });
  const moved = A.setInboundStatus(gy.id, 'passed');
  assert.equal(moved.id, 'Inbound/Passed/Graveyard Co.md'); assert(!fs.existsSync(path.join(vault, gy.id)));
  assert.equal(A.vault.load().inbound.find(x => x.name === 'Graveyard Co').status, 'passed');
  assert.equal(A.addInbound({ name: 'Graveyard Co.', note: 'back again' }).existed, 'inbound', 'dedupe sees the graveyard');
  assert.equal(A.setInboundStatus(moved.id, 'no-reply').id, 'Inbound/Graveyard Co.md');
  A.setInboundStatus('Inbound/Graveyard Co.md', 'passed'); touched.add('Inbound/Passed/Graveyard Co.md');

  // company site lookup
  assert.equal(A.lookup({ url: 'https://quokka-data.example/', siteName: 'Quokka' }).kind, 'company');
  assert.equal(A.lookup({ url: 'https://brand-new.example/', siteName: 'Brand New' }).kind, 'new-company');

  // every touched note passes the vault's own frontmatter hook
  for (const f of touched) { const e = hook(f); assert(!e, `${f}: ${e}`); }
  console.log(`hook OK on ${touched.size} notes`);

  // git: commits land and push to the remote
  await new Promise(r => setTimeout(r, 400));
  await git.flush();
  for (let i = 0; i < 40 && (git.running || git.pending.length); i++) await new Promise(r => setTimeout(r, 100));
  console.log('remote log:\n' + sh('git', ['--git-dir', remote, 'log', '--oneline', '-n', '4']));
  assert.equal(git.status.state, 'idle', 'git status: ' + JSON.stringify(git.status));
  assert.equal(sh('git', ['status', '--porcelain'], vault).trim(), '', 'nothing left uncommitted');

  console.log('\nSample note after edits:\n' + fs.readFileSync(path.join(vault, p0.id), 'utf8').split('\n').slice(0, 22).join('\n'));
  console.log('...\n' + fs.readFileSync(path.join(vault, p0.id), 'utf8').match(/## Outreach log[\s\S]*?---/)[0]);
  console.log('\nALL TESTS PASSED');
  fs.rmSync(tmp, { recursive: true, force: true });
})().catch(e => { console.error('FAILED:', e.message); console.error('temp vault kept at', vault); process.exit(1); });
