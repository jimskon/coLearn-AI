// client/src/utils/moodleCsv.js
// Grade export for Moodle's "Import grades → CSV file".
// Moodle matches each row to an account by one identifying column (we use
// email) and takes one numeric column per grade item. Ungraded work is left
// blank so the import skips it rather than writing a zero.

function csvCell(value) {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// Users have one name field; Moodle's own exports use first/last, so split
// on the last space ("Mary Ann Smith" → "Mary Ann", "Smith").
export function splitName(name) {
  const trimmed = String(name || '').trim().replace(/\s+/g, ' ');
  const i = trimmed.lastIndexOf(' ');
  if (i < 0) return { first: trimmed, last: '' };
  return { first: trimmed.slice(0, i), last: trimmed.slice(i + 1) };
}

function pointsCell(score) {
  if (!score || score.pointsPossible == null || score.pointsPossible <= 0) return '';
  if (score.pointsEarned == null) return '';
  const n = Number(score.pointsEarned);
  if (!Number.isFinite(n)) return '';
  return String(Math.round(n * 100) / 100);
}

/**
 * items:    [{ id, title, name }]   one grade column each
 * students: [{ name, email, scores: { [itemId]: { pointsEarned, pointsPossible } } }]
 */
export function toMoodleGradesCsv(items, students) {
  const header = ['First name', 'Last name', 'Email address', ...items.map((it) => it.title || it.name)];
  const rows = students.map((s) => {
    const { first, last } = splitName(s.name);
    return [first, last, s.email || '', ...items.map((it) => pointsCell(s.scores?.[it.id]))];
  });
  return [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
}

export function downloadCsv(filename, text) {
  const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export function moodleCsvFilename(courseId, kind) {
  const stamp = new Date().toISOString().slice(0, 10);
  return `instance-${courseId}-${kind}-grades-moodle-${stamp}.csv`;
}
