// Every change the app can make, shared by the window (IPC) and the Chrome
// button (local server). Each action writes the vault, queues a git commit,
// and records a line in the app's activity feed.
'use strict';
const fs = require('fs');
const path = require('path');
const { Vault, today, addDays, CATEGORIES, CHANNELS, INBOUND_STATUSES, TASK_STATUSES, linkedinSlug } = require('./vault');
const claude = require('./claude');
const reminders = require('./reminders');

class Store {
  constructor(file) {
    this.file = file;
    try { this.data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { this.data = {}; }
    this.data.drafts = this.data.drafts || {};
    this.data.activity = this.data.activity || [];
  }
  save() { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2)); }
  get(k) { return this.data[k]; }
  set(k, v) { this.data[k] = v; this.save(); }
}

const channelLabel = c => (c === 'email' ? 'email' : 'LinkedIn');
const CAT_LABEL = { founder: 'Founder', vc: 'VC', operator: 'Operator', lp: 'LP', other: 'Contact' };

class Actions {
  constructor({ vaultRoot, store, gitQueue, onChange, autoEnrich = false }) {
    this.vault = new Vault(vaultRoot);
    this.autoEnrich = autoEnrich; // enrich new Inbound notes in the background
    this.enriching = new Set();
    this.store = store;
    this.git = gitQueue;
    this.onChange = onChange || (() => {});
  }

  done(files, commit, activity) {
    if (files && files.length && this.git) this.git.add(files, commit);
    if (activity) {
      const a = this.store.data.activity;
      a.unshift({ ts: new Date().toISOString(), text: activity });
      a.length = Math.min(a.length, 60);
      this.store.save();
    }
    this.onChange();
  }

  snapshot() {
    const data = this.vault.load();
    // drop drafts whose note has disappeared
    const drafts = this.store.data.drafts;
    for (const k of Object.keys(drafts)) if (!data.people.find(p => p.id === k)) delete drafts[k];
    return { ...data, drafts, activity: this.store.data.activity.slice(0, 25), git: this.git ? this.git.status : null,
      enriching: [...this.enriching], themes: this.vault.knownThemes(), remindersSync: this.store.data.remindersSync || null };
  }

  person(id) {
    const p = this.vault.load().people.find(x => x.id === id);
    if (!p) throw new Error(`No note at ${id}`);
    return p;
  }

  linkedInbound(p, data = this.vault.load()) {
    if (!p.company) return null;
    const m = this.vault.findCompany(p.company, '', data);
    return m && m.kind === 'inbound' ? m.rec : null;
  }

  // ---------- drafting ----------
  async draft(id, { instructions = '', channel = '' } = {}) {
    const p = this.person(id);
    const kind = p.owe ? 'reply' : p.lastOut ? 'followup' : 'first';
    const data = this.vault.load();
    const m = p.company ? this.vault.findCompany(p.company, '', data) : null;
    const prompt = claude.draftPrompt({ person: p, kind, channel: channel || p.channel || 'linkedin', instructions, companyNote: m ? m.rec.id : '' });
    const text = await claude.run(this.vault.root, prompt);
    return { text, kind };
  }

  saveDraft(id, { text, cadence, channel = '' }) {
    const p = this.person(id);
    if (channel && !CHANNELS.includes(channel)) throw new Error('Unknown channel');
    this.store.data.drafts[id] = { text, cadence: Number(cadence) || p.cadence || 7, channel: channel || p.channel || 'linkedin', createdAt: today() };
    this.store.save();
    // Saving a draft (Copy & open) means acting now: a later date comes back to today.
    // To hold a draft for later, set the date afterwards with setNext.
    const files = p.next && p.next > today() ? this.vault.updatePerson(id, { next_follow_up: today() }) : [];
    this.done(files, files.length ? `[file] ${p.name} — reaching out today` : null, `Drafted a message to ${p.name}, waiting for you to send it`);
    return this.store.data.drafts[id];
  }

  discardDraft(id) {
    delete this.store.data.drafts[id];
    this.store.save();
    this.onChange();
  }

  // Log a message as sent: the outreach log, dates, and the company's Inbound status.
  logSent(id, { text, cadence, channel, source = 'app' } = {}) {
    const p = this.person(id);
    const draft = this.store.data.drafts[id];
    const body = (text || (draft && draft.text) || '').trim();
    if (!body) throw new Error('Nothing to log: add a line about what you sent.');
    if (channel && !CHANNELS.includes(channel)) throw new Error('Unknown channel');
    const ch = channel || (draft && draft.channel) || p.channel || 'linkedin';
    const cad = Number(cadence) || (draft && draft.cadence) || p.cadence || 7;
    const t = today();
    const wasReply = p.owe;
    const short = body.length > 220 ? body.slice(0, 217).trimEnd() + '…' : body;
    const files = this.vault.updatePerson(id, {
      channel: ch, cadence_days: cad, last_outbound: t, next_follow_up: addDays(t, cad),
    }, { dir: 'out', channel: ch, text: (wasReply ? 'Replied: ' : '') + short });
    delete this.store.data.drafts[id];
    this.store.save();
    let extra = '';
    const ib = p.unmet ? (p.noteKind === 'inbound' ? this.vault.load().inbound.find(x => x.id === p.id) : null) : this.linkedInbound(p);
    if (ib) {
      // the company's note records the outreach: touch line, the person on its Team, and the status
      const who = p.unmet ? p.name : `[[${p.name}]]`;
      const flip = ['new', 'pursuing'].includes(ib.status);
      const ch2 = { last_touch: t, ...(flip ? { status: 'reached-out' } : {}), ...(flip && ib.reach_out_on ? { reach_out_on: '' } : {}) };
      files.push(...this.vault.updateInbound(ib.id, ch2, `${t}, Derek: ${wasReply ? 'replied to' : 'messaged'} ${who} on ${channelLabel(ch)}`));
      this.vault.addTeamMember(ib.id, { role: p.role || 'Founder', name: p.name, linkedin: p.linkedin, link: !p.unmet });
      extra = flip ? `; ${ib.name} moved to Reached out` : `; logged on ${ib.name}`;
    }
    this.done(files, `[file] ${p.name} — outreach logged`, `Logged a ${channelLabel(ch)} message to ${p.name}${source === 'chrome' ? ' from the Chrome button' : ''}${extra}`);
    return { next: addDays(t, cad) };
  }

  logReply(id, { note: text, channel } = {}) {
    const p = this.person(id);
    if (!text) throw new Error('Add a line about what they said.');
    const ch = channel || p.channel || 'linkedin';
    const files = this.vault.updatePerson(id, { last_inbound: today(), next_follow_up: '' }, { dir: 'in', channel: ch, text });
    this.done(files, `[file] ${p.name} — reply logged`, `${p.name} replied: ${text}`);
  }

  // The one date per person: when Derek next needs to act. A pending draft waits until then.
  setNext(id, date) {
    const d = String(date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error('Use a date like 2027-03-01');
    const p = this.person(id);
    const files = this.vault.updatePerson(id, { next_follow_up: d });
    files.push(...this.takeCompanyDate(p).files); // the person's date replaces the company's
    const drafted = !!this.store.data.drafts[id];
    this.done(files, `[file] ${p.name} — next reach-out ${d}`, `${drafted && d > today() ? `Holding the draft to ${p.name} until` : `Next reach-out to ${p.name}:`} ${d}`);
    return { next: d };
  }

  snooze(id, days) { return this.setNext(id, addDays(today(), Number(days))); }

  // The Inbound note a person's outreach rolls up to (their own note if not met).
  inboundFor(p, data = this.vault.load()) {
    if (p.unmet) return p.noteKind === 'inbound' ? data.inbound.find(x => x.id === p.id) || null : null;
    return this.linkedInbound(p, data);
  }

  // A company's reach_out_on moves to the person once outreach to them starts.
  takeCompanyDate(p) {
    const ib = this.inboundFor(p);
    if (!ib || !ib.reach_out_on) return { date: '', files: [] };
    return { date: ib.reach_out_on, files: this.vault.updateInbound(ib.id, { reach_out_on: '' }) };
  }

  // First date for someone just being tracked: the one picked, else the company's, else today.
  startDate(p, picked) {
    if (picked && !/^\d{4}-\d{2}-\d{2}$/.test(picked)) throw new Error('Use a date like 2027-03-01');
    const carried = this.takeCompanyDate(p);
    return { next: picked || carried.date || today(), files: carried.files };
  }

  closeOut(id) {
    const p = this.person(id);
    const files = this.vault.updatePerson(id, { next_follow_up: '' }, { dir: 'note', channel: 'app', text: 'Closed out, no more follow-ups' });
    delete this.store.data.drafts[id]; this.store.save();
    this.done(files, `[file] ${p.name} — closed out`, `Closed out ${p.name}`);
  }

  setupOutreach(id, { category, channel, cadence }) {
    const p = this.person(id);
    if (category && !CATEGORIES.includes(category)) throw new Error('Unknown category');
    if (channel && !CHANNELS.includes(channel)) throw new Error('Unknown channel');
    const ch = {};
    if (category) ch.category = category;
    if (channel) ch.channel = channel;
    if (cadence) ch.cadence_days = Number(cadence);
    const files = [];
    if (!p.next && !p.lastOut) { const s0 = this.startDate(p); ch.next_follow_up = s0.next; files.push(...s0.files); }
    files.push(...this.vault.updatePerson(id, ch));
    this.done(files, `[file] ${p.name} — outreach set up`, `Set up outreach for ${p.name}${ch.next_follow_up && ch.next_follow_up !== today() ? ` (reach out ${ch.next_follow_up})` : ''}`);
  }

  // Create (or reuse) a person and optionally log a message already sent.
  // People pages are only for people Derek has met (met: true). Anyone else is
  // tracked on an Inbound note: their company's, or "<Name> (Stealth)".
  addPerson({ name, role, company, linkedin, email, category = 'other', channel = 'linkedin', cadence = 7, note: sent, relationship, met = false, status, next: picked = '', source = 'app' }) {
    if (!name) throw new Error('Add their name.');
    const data = this.vault.load();
    let p = this.vault.findPerson({ linkedin, name, email }, data);
    const files = [];
    let created = false, where = null;
    if (!p && met) {
      const rel = this.vault.createPerson({ name, role, company, linkedin, email, category, channel, cadence, relationship });
      files.push(rel); created = true;
      p = this.person(rel);
    } else if (!p) {
      const r = this.placeContact({ name, role, company, linkedin, email, category, channel, cadence: Number(cadence) || 7, status: status || (sent ? 'reached-out' : 'pursuing'), source, data });
      files.push(...r.files); created = r.created; where = r.where;
      p = this.person(r.id);
    } else {
      const ch = {};
      if (!p.category && category) ch.category = category;
      if (!p.channel && channel) ch.channel = channel;
      if (!p.cadence && cadence) ch.cadence_days = Number(cadence);
      if (!p.linkedin && linkedin) ch.linkedin = linkedin;
      if (Object.keys(ch).length) files.push(...this.vault.updatePerson(p.id, ch));
    }
    if (sent) {
      if (files.length) this.git && this.git.add([...new Set(files)], `[file] ${name} — ${p.unmet ? 'outreach set up on ' + p.noteName : 'person page'}`);
      this.logSent(p.id, { text: sent, cadence, channel, source });
    } else {
      if (!p.next && !p.lastOut) { const s0 = this.startDate(p, picked); files.push(...s0.files, ...this.vault.updatePerson(p.id, { next_follow_up: s0.next })); }
      else if (picked) files.push(...this.vault.updatePerson(p.id, { next_follow_up: picked }));
      this.done([...new Set(files)], `[file] ${p.name} — ${p.unmet ? 'outreach set up on ' + p.noteName : created ? 'person page' : 'outreach set up'}`,
        `${created || where ? 'Added' : 'Updated'} ${p.name}${p.unmet ? ` (tracked on ${p.noteName})` : ''}${source === 'chrome' ? ' from the Chrome button' : ''}`);
    }
    return { id: p.id, created, where: p.unmet ? p.noteName : null };
  }

  // Pick (or create) the note that tracks outreach to someone Derek hasn't met.
  placeContact({ name, role = '', company = '', linkedin = '', email = '', category = '', channel = 'linkedin', cadence = 7, status = 'pursuing', source = 'app', data = this.vault.load() }) {
    const member = { role: role || (category === 'founder' || !category ? 'Founder' : 'Contact'), name, linkedin };
    const t = today();
    const files = [];
    let rel, created = false;
    const isFounder = category === 'founder' || !category;
    const match = isFounder && company ? this.vault.findCompany(company, '', data) : null;
    if (match) {
      rel = match.rec.id;
      const cur = data.people.find(x => x.id === rel);
      if (cur && cur.name.toLowerCase() !== name.toLowerCase() && (cur.lastOut || cur.next))
        throw new Error(`${match.rec.name} already tracks outreach to ${cur.name}. Close that out in Brain Desk first, or log this there.`);
      if (match.kind === 'inbound') {
        const ch = { last_touch: t };
        if (status === 'pursuing' && match.rec.status === 'new') ch.status = 'pursuing';
        files.push(...this.vault.updateInbound(rel, ch, status === 'pursuing' ? `${t}, Derek: want to reach out to ${name}` : ''));
      }
      files.push(...this.vault.addTeamMember(rel, member));
    } else {
      // a founder's company that isn't in the vault yet, or "<Name> (Stealth)" for everyone else
      const noteName = isFounder && company ? company : `${name} (Stealth)`;
      const existing = this.vault.findCompany(noteName, '', data);
      if (existing) { rel = existing.rec.id; files.push(...this.vault.addTeamMember(rel, member)); }
      else {
        const stealth = noteName !== company;
        const r = this.addInbound({ name: noteName, status: 'pursuing', how: '', note: status === 'pursuing' ? `want to reach out to ${name}` : `outreach to ${name}`, team: [member], enrich: !stealth, source, quiet: true });
        rel = r.id; created = true;
        if (stealth && !isFounder) {
          const what = [CAT_LABEL[category] || 'Contact', role && company ? `${role} at ${company}` : role || company].filter(Boolean).join(' · ');
          this.vault.editInbound(rel, { description: `Outreach contact (not a deal) — ${what}` });
        }
      }
      files.push(rel);
    }
    files.push(...this.vault.setContact(rel, { name, role: member.role, category, linkedin, email, channel, cadence }));
    return { id: rel, files: [...new Set(files)], created, where: rel };
  }

  // After a first meeting: give them a People page and move the outreach there.
  meet(id) {
    const p = this.person(id);
    if (!p.unmet) throw new Error(`${p.name} already has a People page`);
    const files = [];
    let rel = p.metPage;
    if (!rel) {
      rel = this.vault.createPerson({ name: p.name, role: p.role, company: p.company, linkedin: p.linkedin, email: p.email,
        category: p.category || 'founder', channel: p.channel, cadence: p.cadence, relationship: `Outreach (tracked on ${p.noteName} before meeting)` });
    } else {
      const page = this.person(rel), ch = {};
      for (const [k, v] of [['category', p.category || 'founder'], ['channel', p.channel], ['cadence_days', p.cadence || ''], ['linkedin', p.linkedin], ['email', p.email]])
        if (v && !page[k === 'cadence_days' ? 'cadence' : k]) ch[k] = v;
      if (Object.keys(ch).length) this.vault.updatePerson(rel, ch);
    }
    const page = this.person(rel);
    const ch = {};
    if (p.lastOut > (page.lastOut || '')) ch.last_outbound = p.lastOut;
    if (p.lastIn > (page.lastIn || '')) ch.last_inbound = p.lastIn;
    if (p.next && !page.next) ch.next_follow_up = p.next;
    if (Object.keys(ch).length) this.vault.updatePerson(rel, ch);
    for (const l of p.log) this.vault.updatePerson(rel, null, l);
    files.push(rel, ...this.vault.clearContact(id), ...this.vault.linkTeamMember(id, p.name));
    if (this.store.data.drafts[id]) { this.store.data.drafts[rel] = this.store.data.drafts[id]; delete this.store.data.drafts[id]; this.store.save(); }
    this.done([...new Set(files)], `[file] ${p.name} — met; outreach moved to People page`, `${p.name} now has a People page; ${p.log.length} outreach line${p.log.length === 1 ? '' : 's'} moved from ${p.noteName}`);
    return { id: rel };
  }

  // ---------- inbound ----------
  addInbound({ name, website, referred_by = '', how = 'Email', note: line = '', raise = '', deck_link = '', status = 'new', setStatus = '', team = [], reach_out_on = '', enrich, quiet = false, source = 'app' }) {
    if (!name) throw new Error('Company name is required');
    if (!INBOUND_STATUSES.includes(status) || (setStatus && !INBOUND_STATUSES.includes(setStatus))) throw new Error('Unknown status');
    if (reach_out_on && !/^\d{4}-\d{2}-\d{2}$/.test(reach_out_on)) throw new Error('Use a date like 2027-03-01');
    const t = today();
    const [firm, person] = referred_by.includes(' - ') ? referred_by.split(' - ') : ['', referred_by];
    const who = referred_by ? (firm ? `${person.trim()} (${firm.trim()})` : person.trim()) : 'Derek';
    // Without a referrer the touch is in Derek's name, so say how it reached him ("came in by email"), not "emailed".
    const verb = { outbound: 'found it', email: referred_by ? 'emailed' : 'came in by email', text: referred_by ? 'texted' : 'came in by text', intro: 'intro', event: 'met at an event', 'told to track': 'told to track' }[String(how || '').toLowerCase()] || String(how || '').toLowerCase();
    const what = [verb, line].filter(Boolean).join(' — ') || 'resurfaced';
    const touch = `${t}, ${who}: ${what}${raise ? `; raise ${raise}` : ''}`;
    const match = this.vault.findCompany(name, website);
    if (match) {
      let files;
      if (match.kind === 'inbound') {
        const ch = { last_touch: t };
        if (raise && !match.rec.raise) ch.raise = raise;
        if (deck_link && !match.rec.deck_link) ch.deck_link = deck_link;
        if (setStatus && setStatus !== match.rec.status) ch.status = setStatus;
        if (reach_out_on) ch.reach_out_on = reach_out_on;
        files = this.vault.updateInbound(match.rec.id, ch, touch);
      } else {
        files = this.vault.addCompanyTouch(match.rec.id, touch);
      }
      this.done(files, `[file] ${match.rec.name} — new touch`, `Added a touch to ${match.rec.name}${source === 'chrome' ? ' from the Chrome button' : ''}`);
      return { id: match.rec.id, existed: match.kind };
    }
    const rel = this.vault.createInbound({ name, website, referred_by, raise, deck_link, round_status: raise ? 'raising' : '', status, touch, team, reach_out_on });
    if (quiet) { if (this.git) this.git.add([rel], `[file] Inbound quick-add — ${name}`); }
    else this.done([rel], `[file] Inbound quick-add — ${name}`, `Added ${name} to Inbound${source === 'chrome' ? ' from the Chrome button' : ''}`);
    const enriching = this.autoEnrich && enrich !== false;
    if (enriching) this.enrichLater(rel);
    return { id: rel, existed: null, enriching };
  }

  setInboundStatus(id, status) {
    if (!INBOUND_STATUSES.includes(status)) throw new Error('Unknown status');
    const rec = this.vault.load().inbound.find(x => x.id === id);
    if (!rec) throw new Error(`No note at ${id}`);
    if (rec.status === status) return;
    const ch = { status };
    if (status === 'reached-out' && rec.reach_out_on) ch.reach_out_on = '';
    const files = this.vault.updateInbound(id, ch);
    // Passed notes go to Inbound/Passed/ (the graveyard); un-passing brings them back
    const moved = this.vault.fileByStatus(id, status);
    if (moved.id !== id && this.store.data.drafts[id]) { this.store.data.drafts[moved.id] = this.store.data.drafts[id]; delete this.store.data.drafts[id]; this.store.save(); }
    this.done([...new Set([...files, ...moved.files])], `[file] ${rec.name} — status ${status}${moved.files.length ? (status === 'passed' ? ' (moved to Inbound/Passed)' : ' (back from Inbound/Passed)') : ''}`, `${rec.name} → ${status}`);
    return { id: moved.id };
  }

  // Hand edits from the drawer. Only these fields; themes must be in the vault's registry.
  editInbound(id, fields = {}) {
    const rec = this.vault.load().inbound.find(x => x.id === id);
    if (!rec) throw new Error(`No note at ${id}`);
    const EDITABLE = ['website', 'description', 'referred_by', 'round_status', 'raise', 'valuation', 'lead', 'deck_link', 'themes'];
    const ch = {};
    for (const k of EDITABLE) {
      if (!(k in fields)) continue;
      if (k === 'themes') {
        const list = (Array.isArray(fields.themes) ? fields.themes : String(fields.themes || '').split(/[,\s]+/)).map(t => t.trim()).filter(Boolean);
        const known = this.vault.knownThemes(), bad = list.filter(t => !known.includes(t));
        if (bad.length) throw new Error(`Unknown theme: ${bad.join(', ')}. Themes come from the table in VAULT_SCHEMA.md.`);
        if (list.join(',') !== rec.themes.join(',')) ch.themes = [...new Set(list)];
        continue;
      }
      const v = String(fields[k] ?? '').replace(/\s+/g, ' ').trim();
      if (k === 'round_status' && v && !['tracking', 'raising'].includes(v)) throw new Error('Round status is tracking, raising or blank');
      if (v !== (rec[k] || '')) ch[k] = v;
    }
    let what;
    if ('whatItIs' in fields && String(fields.whatItIs || '').trim() !== rec.whatItIs.trim()) what = String(fields.whatItIs || '').trim();
    if (!Object.keys(ch).length && what === undefined) return { changed: [] };
    const changed = [...Object.keys(ch), ...(what !== undefined ? ['what it is'] : [])];
    this.done(this.vault.editInbound(id, ch, what), `[file] ${rec.name} — edited ${changed.join(', ')}`, `Edited ${rec.name}: ${changed.join(', ')}`);
    return { changed };
  }

  // Look the company up in Specter (via headless Claude) and fill what's blank:
  // website, description, What it is, themes (added), founders on the Team.
  async enrich(id) {
    if (this.enriching.has(id)) throw new Error('Already enriching this one');
    const rec0 = this.vault.load().inbound.find(x => x.id === id);
    if (!rec0) throw new Error(`No note at ${id}`);
    this.enriching.add(id); this.onChange();
    try {
      const out = await claude.run(this.vault.root, claude.enrichPrompt(id), { allowTools: [...claude.SPECTER_TOOLS, 'WebSearch', 'WebFetch'], maxTurns: 14, timeoutMs: 240000 });
      const j = claude.parseJson(out);
      if (!j.found) { this.done([], null, `Couldn't find ${rec0.name} in Specter or on the web`); return { found: false, changed: [] }; }
      const rec = this.vault.load().inbound.find(x => x.id === id); // re-read: the note may have changed meanwhile
      if (!rec) throw new Error('The note was moved while enriching');
      const ch = {}, changed = [];
      const clean = v => String(v || '').replace(/\s+/g, ' ').trim();
      if (!rec.website && /^https?:\/\//.test(clean(j.website))) { ch.website = clean(j.website); changed.push('website'); }
      if (!rec.description && clean(j.description)) { ch.description = clean(j.description); changed.push('description'); }
      const known = this.vault.knownThemes();
      const themes = [...new Set([...rec.themes, ...(j.themes || []).filter(t => known.includes(t))])];
      if (themes.length > rec.themes.length) { ch.themes = themes; changed.push('themes'); }
      const what = !rec.whatItIs.trim() && clean(j.what_it_is) ? clean(j.what_it_is) : undefined;
      if (what) changed.push('what it is');
      let files = [];
      if (Object.keys(ch).length || what) files = this.vault.editInbound(id, ch, what);
      let added = 0;
      for (const m of (j.team || []).slice(0, 4)) {
        if (!clean(m.name)) continue;
        const li = /linkedin\.com\/in\//i.test(m.linkedin || '') ? cleanLinkedin(m.linkedin) : '';
        const f = this.vault.addTeamMember(id, { role: clean(m.role) || 'Founder', name: clean(m.name), linkedin: li });
        if (f.length) { added++; files = [...new Set([...files, ...f])]; }
      }
      if (added) changed.push(`${added} on the team`);
      this.done(files, `[file] ${rec.name} — enriched (Specter)`, changed.length ? `Enriched ${rec.name}: ${changed.join(', ')}` : `Enriched ${rec.name}: nothing blank to fill`);
      return { found: true, changed };
    } finally {
      this.enriching.delete(id); this.onChange();
    }
  }

  enrichLater(id) {
    this.enrich(id).catch(e => this.done([], null, `Couldn't enrich ${id.replace(/^Inbound\/|\.md$/g, '')}: ${e.message}`));
  }

  // The date Derek wants to reach out to a company he's tracking for later ('' clears it).
  setReachOut(id, date) {
    const d = String(date || '').trim();
    if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error('Use a date like 2027-03-01');
    const rec = this.vault.load().inbound.find(x => x.id === id);
    if (!rec) throw new Error(`No note at ${id}`);
    if ((rec.reach_out_on || '') === d) return;
    this.done(this.vault.updateInbound(id, { reach_out_on: d }), `[file] ${rec.name} — reach out ${d || 'date cleared'}`, d ? `Reach out to ${rec.name} on ${d}` : `Cleared the reach-out date for ${rec.name}`);
  }

  // deal_sheet on an Inbound or Companies note: true/'yes' queues it, false/'' removes it.
  setDealSheet(id, on) {
    const data = this.vault.load();
    const rec = data.inbound.find(x => x.id === id) || data.companies.find(x => x.id === id);
    if (!rec) throw new Error(`No note at ${id}`);
    const v = on === true || on === 'yes' ? 'yes' : '';
    const verb = v ? (rec.deal_sheet === 'sent' ? 're-queued for' : 'queued for') : 'removed from';
    this.done(this.vault.updateInbound(id, { deal_sheet: v }), `[file] ${rec.name} — deal_sheet ${v || 'cleared'}`, `${rec.name} ${verb} the deal sheet`);
  }

  addTouch(id, line) {
    const rec = this.vault.load().inbound.find(x => x.id === id);
    if (!rec) throw new Error(`No note at ${id}`);
    const t = today();
    this.done(this.vault.updateInbound(id, { last_touch: t }, `${t}, Derek: ${line}`), `[file] ${rec.name} — new touch`, `Added a touch to ${rec.name}`);
  }

  // Start outreach to someone on an Inbound note's team: tracked on that note until they meet.
  startOutreach(inboundId, member) {
    const rec = this.vault.load().inbound.find(x => x.id === inboundId);
    if (!rec) throw new Error(`No note at ${inboundId}`);
    const page = this.vault.findPerson({ linkedin: member.linkedin, name: member.name, email: member.email });
    if (page) return { id: page.id, created: false };
    const channel = member.linkedin || !member.email ? 'linkedin' : 'email';
    const next = rec.reach_out_on || today(); // the company's date carries over to the founder
    const files = [...this.vault.setContact(inboundId, { name: member.name, role: member.role, category: 'founder', linkedin: member.linkedin, email: member.email, channel, cadence: 7, next })];
    const ch = { ...(rec.status === 'new' ? { status: 'pursuing' } : {}), ...(rec.reach_out_on ? { reach_out_on: '' } : {}) };
    if (Object.keys(ch).length) files.push(...this.vault.updateInbound(inboundId, ch));
    this.done([...new Set(files)], `[file] ${rec.name} — outreach to ${member.name}`, `Started outreach to ${member.name} (tracked on ${rec.name})`);
    return { id: inboundId, created: false };
  }

  // ---------- tasks ----------
  task(id) {
    const t = this.vault.load().tasks.find(x => x.id === id);
    if (!t) throw new Error(`No task at ${id}`);
    return t;
  }

  // Next free Focus position (the list is 1..n, top first).
  nextFocus(tasks = this.vault.load().tasks) {
    return Math.max(0, ...tasks.filter(t => t.status !== 'done' && t.focus).map(t => t.focus)) + 1;
  }

  // fields: title, notes, status, focus (true = append to the Focus list), project, requested_by, due, waiting_on, check_back
  addTask(fields = {}) {
    const f = cleanTaskFields(fields);
    if (fields.focus === true) f.focus = this.nextFocus();
    const rel = this.vault.createTask({ ...f, title: fields.title, notes: fields.notes || '' });
    const title = rel.replace(/^Tasks\/|\.md$/g, '');
    this.done([rel], `[file] Task — ${title}`, `Added task: ${title}${f.project ? ` (${f.project})` : ''}${f.focus ? ', on Focus' : ''}`);
    return { id: rel };
  }

  updateTask(id, fields = {}) {
    const t = this.task(id);
    const f = cleanTaskFields(fields);
    if (fields.focus === true) f.focus = t.focus || this.nextFocus();
    if (fields.focus === false) f.focus = '';
    if (fields.title !== undefined) f.title = fields.title;
    if (fields.notes !== undefined) f.notes = fields.notes;
    const { id: newId, files } = this.vault.updateTask(id, f);
    const title = newId.replace(/^Tasks\/|\.md$/g, '');
    const what = f.status === 'done' ? 'done' : f.status === 'waiting' ? `waiting${f.waiting_on ? ' on ' + f.waiting_on : ''}`
      : f.status === 'todo' && t.status === 'done' ? 'reopened'
      : f.status === 'todo' && t.status === 'inbox' ? (f.focus ? 'sorted to Focus' : 'sorted to Backlog')
      : fields.focus === true && !t.focus ? 'on Focus' : fields.focus === false && t.focus ? 'off Focus' : 'updated';
    this.done(files, `[file] Task — ${title}: ${what}`, f.status === 'done' ? `Done: ${title}` : `Task ${what}: ${title}`);
    if (t.status === 'inbox' && f.status && f.status !== 'inbox') this.tickReminder(t);
    return { id: newId };
  }

  // Rewrite the Focus order: ids top first. Tasks dropped from the list go back to the backlog.
  setFocusOrder(ids = []) {
    const tasks = this.vault.load().tasks;
    const files = [];
    tasks.filter(t => t.focus && !ids.includes(t.id)).forEach(t => files.push(...this.vault.updateTask(t.id, { focus: '' }).files));
    ids.forEach((id, i) => {
      const t = tasks.find(x => x.id === id);
      if (t && t.focus !== i + 1) files.push(...this.vault.updateTask(id, { focus: i + 1 }).files);
    });
    if (files.length) this.done([...new Set(files)], '[file] Tasks — Focus reordered', null);
  }

  deleteTask(id) {
    const t = this.task(id);
    this.done(this.vault.deleteTask(id), `[file] Task — deleted ${t.title}`, `Deleted task: ${t.title}`);
    if (t.status === 'inbox') this.tickReminder(t);
  }

  // ---------- Apple Reminders (Inbox list) ----------
  // Pull open reminders that haven't been imported before into Tasks/ as status inbox.
  async importReminders(fetch = reminders.fetchOpen) {
    const items = await fetch();
    const seen = new Set(this.store.data.importedReminders || []);
    const known = new Set(this.vault.load().tasks.map(t => t.reminder_id).filter(Boolean));
    const fresh = items.filter(r => r.id && !seen.has(r.id) && !known.has(r.id) && String(r.title || '').trim());
    const files = fresh.map(r => this.vault.createTask({
      title: r.title, notes: r.notes || '', status: 'inbox', due: DATE_RE.test(r.due || '') ? r.due : '',
      source: 'reminders', reminder_id: r.id, created: DATE_RE.test(r.created || '') ? r.created : today(),
    }));
    this.store.data.importedReminders = [...new Set([...seen, ...items.map(r => r.id).filter(Boolean)])].slice(-2000);
    this.store.data.remindersSync = { at: new Date().toISOString(), ok: true, open: items.length, added: fresh.length };
    this.store.save();
    if (files.length) this.done(files, `[file] Inbox — ${files.length} from Reminders`, `Imported ${files.length} from Reminders: ${fresh.map(r => r.title).slice(0, 3).join(', ')}${fresh.length > 3 ? '…' : ''}`);
    else this.onChange();
    return { added: fresh.length, open: items.length };
  }

  remindersFailed(err) {
    this.store.data.remindersSync = { at: new Date().toISOString(), ok: false, error: String(err && err.message || err).slice(0, 300) };
    this.store.save();
    this.onChange();
  }

  // Once an imported item is sorted (or deleted) here, tick it off in Reminders.
  tickReminder(t, complete = this.completeReminder || reminders.complete) {
    if (!t.reminder_id) return;
    Promise.resolve().then(() => complete(t.reminder_id))
      .catch(e => this.done([], null, `Couldn't tick off "${t.title}" in Reminders: ${e.message}`));
  }

  // ---------- projects ----------
  addProject({ name, goal = '', due = '' }) {
    if (due && !DATE_RE.test(due)) throw new Error('Use a date like 2027-03-01');
    const rel = this.vault.createProject({ name, goal, due });
    this.done([rel], `[file] Project — ${name}`, `New project: ${name}`);
    return { id: rel };
  }

  updateProject(id, fields = {}) {
    const p = this.project(id);
    const ch = {};
    for (const k of ['status', 'goal', 'due']) if (fields[k] !== undefined) ch[k] = String(fields[k]).trim();
    if (ch.due && !DATE_RE.test(ch.due)) throw new Error('Use a date like 2027-03-01');
    this.done(this.vault.updateProject(id, ch), `[file] Project — ${p.name}: ${ch.status || 'updated'}`, `Project ${p.name}: ${ch.status || 'updated'}`);
    return { id };
  }

  logProject(id, line) {
    const p = this.project(id);
    this.done(this.vault.logProject(id, line), `[file] Project — ${p.name}: log`, `${p.name}: ${line}`);
  }

  project(id) {
    const p = this.vault.load().projects.find(x => x.id === id);
    if (!p) throw new Error(`No project at ${id}`);
    return p;
  }

  // ---------- Chrome button ----------
  lookup({ url = '', name = '', headline = '', siteName = '', website = '', description = '' }) {
    const data = this.vault.load();
    if (/linkedin\.com\/company\//i.test(url)) {
      const guessName = (siteName || '').trim();
      if (!guessName && !website) return { kind: 'unknown' };
      const m = this.vault.findCompany(guessName, website, data);
      if (m) return { kind: 'company', match: { id: m.rec.id, name: m.rec.name, kind: m.kind, status: m.rec.status, description: m.rec.description || '', reach_out_on: m.rec.reach_out_on || '' } };
      return { kind: 'new-company', guess: { name: guessName, website, description } };
    }
    if (/linkedin\.com\/in\//i.test(url) || (/linkedin\.com\/messaging/i.test(url) && name)) {
      const slugUrl = linkedinSlug(url) ? url : '';
      const p = this.vault.findPerson({ linkedin: slugUrl, name }, data);
      if (p) {
        const draft = this.store.data.drafts[p.id] || null;
        const state = p.owe ? 'owe' : p.next ? 'waiting' : p.lastOut ? 'closed' : 'new';
        const draftKind = p.owe ? 'reply' : p.lastOut ? 'followup' : 'first';
        return { kind: 'person', person: { id: p.id, name: p.name, role: p.role, company: p.company, lastOut: p.lastOut, next: p.next, due: !!p.next && p.next <= data.today, scheduled: !!draft && !!p.next && p.next > data.today, cadence: p.cadence || 7, state, draftKind, linkedinMissing: !p.linkedin, where: p.unmet ? p.noteName : '' }, draft };
      }
      const parsed = parseHeadline(headline);
      const companyMatch = parsed.company ? this.vault.findCompany(parsed.company, '', data) : null;
      return { kind: 'new-person', guess: { name, role: parsed.role, company: parsed.company, linkedin: slugUrl ? cleanLinkedin(slugUrl) : '' },
        company: companyMatch ? { name: companyMatch.rec.name, kind: companyMatch.kind, status: companyMatch.rec.status } : null,
        // every company in the vault, so the popup can match and spell-check what's typed
        companies: [...data.inbound.map(c => ({ name: c.name, aliases: c.aliases, kind: 'inbound', status: c.status })),
          ...data.companies.map(c => ({ name: c.name, aliases: c.aliases, kind: 'company', status: c.status }))] };
    }
    if (/^https?:/i.test(url) && !/linkedin\.com|google\.com|mail\.|outlook\./i.test(url)) {
      const guessName = (siteName || '').trim();
      const m = this.vault.findCompany(guessName, url, data);
      if (m) return { kind: 'company', match: { id: m.rec.id, name: m.rec.name, kind: m.kind, status: m.rec.status, description: m.rec.description || '', reach_out_on: m.rec.reach_out_on || '' } };
      return { kind: 'new-company', guess: { name: guessName, website: url } };
    }
    return { kind: 'unknown' };
  }

  // A LinkedIn profile from the Chrome button: someone Derek wants to reach out to.
  // Not met yet, so they're tracked on their company's Inbound note (or "<Name> (Stealth)"), due today.
  chromeAddProspect({ name, role, company, linkedin, category = 'founder', days = 7, met = false, next = '' }) {
    const r = this.addPerson({ name, role, company, linkedin: cleanLinkedin(linkedin), category, channel: 'linkedin', cadence: Number(days) || 7, met, next, status: 'pursuing', relationship: 'Outbound (LinkedIn)', source: 'chrome' });
    const ib = r.where ? this.vault.load().inbound.find(x => x.id === this.person(r.id).id) : null;
    return { id: r.id, created: r.created, where: r.where, inbound: ib ? { name: ib.name, status: ib.status, created: r.created } : null };
  }

  // Draft from the Chrome button. The result is saved as a pending draft right
  // away, so closing the popup mid-draft loses nothing.
  async chromeDraft({ id, instructions = '', days }) {
    const { text, kind } = await this.draft(id, { instructions });
    const draft = this.saveDraft(id, { text, cadence: days });
    return { text, kind, draft };
  }

  chromeSaveDraft({ id, text, days }) {
    if (!String(text || '').trim()) throw new Error('The draft is empty.');
    return { draft: this.saveDraft(id, { text: String(text).trim(), cadence: days }) };
  }

  // A LinkedIn profile from the Chrome button: confirm a pending draft, or log a message written on LinkedIn.
  chromeLogPerson({ id, name, role, company, linkedin, category, note: sent, days, met = false }) {
    let personId = id;
    if (personId) {
      if (linkedin && !this.person(personId).linkedin && cleanLinkedin(linkedin)) this.vault.updatePerson(personId, { linkedin: cleanLinkedin(linkedin) });
      this.logSent(personId, { text: sent, cadence: days, channel: 'linkedin', source: 'chrome' });
    } else {
      personId = this.addPerson({ name, role, company, linkedin: cleanLinkedin(linkedin), category, channel: 'linkedin', cadence: days, note: sent, met, relationship: 'Outbound (LinkedIn)', source: 'chrome' }).id;
    }
    const p = this.person(personId);
    return { id: personId, next: p.next, where: p.unmet ? p.noteName : null };
  }
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// Validate the frontmatter fields a task edit may set; fields not passed stay untouched.
function cleanTaskFields(f) {
  const out = {};
  for (const k of ['status', 'project', 'requested_by', 'due', 'waiting_on', 'check_back']) {
    if (f[k] !== undefined && f[k] !== null) out[k] = String(f[k]).trim();
  }
  for (const k of ['due', 'check_back']) if (out[k] && !DATE_RE.test(out[k])) throw new Error('Use a date like 2027-03-01');
  if (out.status && !TASK_STATUSES.includes(out.status)) throw new Error(`status must be one of ${TASK_STATUSES.join(', ')}`);
  return out;
}

function cleanLinkedin(u) {
  const m = String(u || '').match(/linkedin\.com\/in\/([^/?#]+)/i);
  return m ? `https://www.linkedin.com/in/${m[1]}` : '';
}
function parseHeadline(h) {
  const s = String(h || '').trim();
  const m = s.match(/^(.*?)\s+(?:at|@)\s+([^|·,]+)/i);
  if (m) return { role: m[1].trim(), company: m[2].trim() };
  return { role: s.split('|')[0].trim(), company: '' };
}

module.exports = { Actions, Store, cleanLinkedin };
