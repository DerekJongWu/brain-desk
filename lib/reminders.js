// Apple Reminders bridge: reads the open items in one list (Inbox) and ticks
// items off once they've been sorted in Brain Desk. Uses JavaScript for
// Automation through osascript; macOS asks once for permission to control
// Reminders. Reads are slow (Reminders may wake up and sync with iCloud
// first), so callers run them in the background.
'use strict';
const { execFile } = require('child_process');

const LIST = 'Inbox';

function jxa(script, timeout = 120000) {
  return new Promise((resolve, reject) => {
    execFile('osascript', ['-l', 'JavaScript', '-e', script], { timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) { err.message = String(stderr || err.message).trim(); reject(err); } else resolve(String(stdout).trim());
    });
  });
}

// Each property is fetched for every item in one Apple Event; per-item reads take minutes.
function fetchOpen(list = LIST) {
  const script = `
    const R = Application('Reminders');
    const q = R.lists.byName(${JSON.stringify(list)}).reminders.whose({ completed: false });
    const ids = q.id(), names = q.name(), bodies = q.body(), due = q.dueDate(), created = q.creationDate();
    const day = d => d ? d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') : '';
    JSON.stringify(ids.map((id, i) => ({ id, title: names[i] || '', notes: bodies[i] || '', due: day(due[i]), created: day(created[i]) })));`;
  return jxa(script).then(out => JSON.parse(out || '[]'));
}

function complete(id, list = LIST) {
  const script = `
    const R = Application('Reminders');
    const hits = R.lists.byName(${JSON.stringify(list)}).reminders.whose({ id: ${JSON.stringify(id)} })();
    hits.forEach(r => { r.completed = true; });
    String(hits.length);`;
  return jxa(script, 60000).then(n => Number(n) || 0);
}

module.exports = { fetchOpen, complete, LIST };
