// Wording for an activity's saved versions (server/activities/versions.js).

const HOUR = 3600 * 1000;
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function courseName(c) {
  const term = [c.semester && c.semester[0].toUpperCase() + c.semester.slice(1), c.year].filter(Boolean).join(' ');
  return [c.name, c.section ? `§${c.section}` : null, term].filter(Boolean).join(' · ');
}

/** How a version came to be, e.g. "Restored from version 2". */
export function versionSource(version) {
  switch (version.origin) {
    case 'existing': return 'The text when history began';
    case 'google_doc': return 'Text of the linked Google Doc';
    case 'google_import': return 'Imported from the Google Doc';
    case 'bundle_replace': return 'Replaced from an uploaded file';
    case 'restore': return `Restored from version ${version.restoredFrom}`;
    case 'created': return 'Created';
    default: return 'Saved in the editor';
  }
}

const unnamed = (text) => String(text ?? '').replace(/^(\s*\\question)\[[^\]\n{}]*\](?=\{)/gm, '$1');

/**
 * Two versions ready to compare. When only one of them has question names
 * (\question[2a]{...}, added when an activity is first edited), the names are
 * left out, or every question would look changed.
 */
export function comparable(from, to) {
  const [a, b] = [unnamed(from), unnamed(to)];
  const named = [a !== String(from ?? ''), b !== String(to ?? '')];
  const oneNamed = named[0] !== named[1] && String(from ?? '').trim() !== '' && String(to ?? '').trim() !== '';
  return oneNamed ? { from: a, to: b, namesAdded: named[1] } : { from, to, namesAdded: false };
}

export const groupsText = (n) => (n ? `Used by ${count(n, 'group')}` : '');

/**
 * What to tell an instructor right after a save: classes at work today, and
 * tests taken in the last two weeks, that are on the version before it.
 * Returns '' when there is nothing they are likely to act on.
 */
export function behindNotice(classes = [], now = Date.now()) {
  const since = (c, hours) => c.lastWorked && now - c.lastWorked < hours * HOUR;
  const sum = (key, hours) => classes.filter((c) => since(c, hours)).reduce((n, c) => n + c[key], 0);
  const working = sum('working', 12);
  const tests = sum('finishedTests', 14 * 24);
  return [
    working && `${count(working, 'group')} at work ${working === 1 ? 'stays' : 'stay'} on the version ${working === 1 ? 'it' : 'they'} started with.`,
    tests && `${count(tests, 'finished test')} will be regraded with the version ${tests === 1 ? 'it was' : 'they were'} taken on.`,
  ].filter(Boolean).join(' ');
}
