import { PAGE_SIZE } from './search.js';

/** Add a line to the activity log. Call it in the same transaction as the change itself. */
export function record(db, action, subject, detail = '') {
  db.prepare('INSERT INTO activity (action, subject, detail) VALUES (?, ?, ?)').run(action, subject, detail);
}

/** One line for each changed field. fields: { key: [label, format] }. */
export function describeChanges(before, after, fields) {
  return Object.entries(fields)
    .filter(([key]) => before[key] !== after[key])
    .map(([key, [label, format = String]]) => `${label}: ${format(before[key]) || 'empty'} → ${format(after[key]) || 'empty'}`)
    .join('\n');
}

export function listActivity(db, page) {
  const { count } = db.prepare('SELECT COUNT(*) AS count FROM activity').get();
  return {
    rows: db.prepare('SELECT id, at, action, subject, detail FROM activity ORDER BY id DESC LIMIT ? OFFSET ?').all(PAGE_SIZE, (page - 1) * PAGE_SIZE),
    page,
    pages: Math.max(1, Math.ceil(count / PAGE_SIZE)),
  };
}
