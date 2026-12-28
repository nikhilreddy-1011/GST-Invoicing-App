import { PAGE_SIZE } from './search.js';

/** Add a line to the activity log. Call it in the same transaction as the change itself. */
export async function record(db, action, subject, detail = '') {
  await db.run('INSERT INTO activity (action, subject, detail) VALUES (?, ?, ?)', [action, subject, detail]);
}

/** One line for each changed field. fields: { key: [label, format] }. */
export function describeChanges(before, after, fields) {
  return Object.entries(fields)
    .filter(([key]) => before[key] !== after[key])
    .map(([key, [label, format = String]]) => `${label}: ${format(before[key]) || 'empty'} → ${format(after[key]) || 'empty'}`)
    .join('\n');
}

export async function listActivity(db, page) {
  return await db.read(async (tx) => {
    const { count } = await tx.get('SELECT COUNT(*) AS count FROM activity');
    return {
      rows: await tx.all('SELECT id, at, action, subject, detail FROM activity ORDER BY id DESC LIMIT ? OFFSET ?', [PAGE_SIZE, (page - 1) * PAGE_SIZE]),
      page,
      pages: Math.max(1, Math.ceil(count / PAGE_SIZE)),
    };
  });
}
