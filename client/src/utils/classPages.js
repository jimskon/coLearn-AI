// What the class pages say and offer, worked out from the server's data.
import { parseUtcDbDatetime } from './time.js';

const SEASONS = { spring: 1, summer: 2, fall: 3 };

/** Classes by term, the newest term first. */
export function groupByTerm(courses) {
  const terms = new Map();
  for (const c of courses) {
    const season = String(c.semester || '').toLowerCase();
    const key = Number(c.year || 0) * 10 + (SEASONS[season] || 0);
    if (!terms.has(key)) {
      const label = [season && season[0].toUpperCase() + season.slice(1), c.year].filter(Boolean).join(' ');
      terms.set(key, { key, label: label || 'No term', courses: [] });
    }
    terms.get(key).courses.push(c);
  }
  return [...terms.values()].sort((a, b) => b.key - a.key);
}

export const KIND_LABELS = {
  group: 'Group',
  assignment: 'Assignment',
  practice: 'Practice test',
  test: 'Test',
  playground: 'Playground',
  demo: 'Demo',
};

export function kindOf(activity) {
  const kind = activity.authored_mode || activity.activity_type;
  return KIND_LABELS[kind] ? kind : 'group';
}

const isTestKind = (kind) => kind === 'test' || kind === 'practice';
const isOpenKind = (kind) => kind === 'playground' || kind === 'demo';

/** The tabs of a class that list its work, each with its own kinds. */
export const WORK_TABS = [
  { id: 'activities', label: 'Activities', one: 'activity', kinds: ['group'] },
  { id: 'assignments', label: 'Assignments', one: 'assignment', kinds: ['assignment'] },
  { id: 'tests', label: 'Tests', one: 'test', kinds: ['test', 'practice'] },
  { id: 'demos', label: 'Demos', one: 'demo', kinds: ['demo', 'playground'] },
];

export const workTab = (id) => WORK_TABS.find((t) => t.id === id) || WORK_TABS[0];

/** The address of a class's tab. Activities is the class's own address. */
export const classPath = (courseId, tab) =>
  `/classes/${courseId}${!tab || tab === 'activities' ? '' : `/${tab}`}`;

export function formatWhen(value, now = new Date()) {
  const date = value ? parseUtcDbDatetime(value) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  const near = date > now && date - now < 6 * 24 * 3600 * 1000;
  return date.toLocaleString([], {
    ...(near ? { weekday: 'short' } : { month: 'short', day: 'numeric' }),
    hour: 'numeric',
    minute: '2-digit',
  });
}

const isPast = (value, now) => {
  const date = value ? parseUtcDbDatetime(value) : null;
  return !!date && date < now;
};
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const capital = (text) => text[0].toUpperCase() + text.slice(1);
const ROLE_NAMES = { qc: 'Quality Control' };

function timeTags(kind, times, now) {
  if (!times) return [];
  if (kind === 'assignment' && times.due_at) {
    return [{ text: `Due ${formatWhen(times.due_at, now)}`, tone: 'due' }];
  }
  if (kind === 'test' && times.opens_at && !isPast(times.opens_at, now)) {
    return [{ text: `Opens ${formatWhen(times.opens_at, now)}`, tone: 'plain' }];
  }
  return [];
}

/** One activity as its student sees it. */
export function studentCard(activity, { demoClass = false, now = new Date() } = {}) {
  const kind = kindOf(activity);
  const run = activity.run;
  const open = isOpenKind(kind);
  const joinDemo = demoClass && !isTestKind(kind) && !open && !activity.instance_id;
  const finished = activity.student_status === 'complete' || activity.student_status === 'ended' || !!run?.submitted;
  const done = !open && finished;

  const facts = [];
  if (kind === 'group' && run) {
    if (run.members > 1) facts.push(`Group ${run.group_number}`);
    if (run.members > 1 && run.role) facts.push(`your role: ${ROLE_NAMES[run.role] || capital(run.role)}`);
    if (!done && run.total_groups > 0) facts.push(`${run.completed_groups} of ${run.total_groups} parts done`);
  }
  if (kind === 'test' && run?.minutes && !done) facts.push(`${run.minutes} minutes`);
  if (kind === 'practice' && !done) facts.push('Feedback right away; does not count');
  if (kind === 'playground') facts.push('Not graded');

  let outcome = '';
  if (done) {
    if (run?.score) outcome = `Score ${run.score.earned}/${run.score.possible}`;
    else if (run?.reviewed) outcome = 'Reviewed';
    else if (run?.submitted && kind !== 'practice') outcome = 'Submitted, waiting for review';
    else if (activity.student_status === 'ended') outcome = 'Ended before it was finished';
    else outcome = 'Completed';
  }

  let action = null;
  if (open) action = { label: 'Open', how: 'demo' };
  else if (joinDemo) action = { label: 'Join a group', how: 'join' };
  else if (activity.instance_id) {
    const label = done ? 'Review' : activity.student_status === 'in_progress' ? 'Continue' : 'Start';
    action = { label, how: 'run' };
  }
  // The test student gets its own run when it opens one (view as student).
  if (activity.can_try) action = { label: action?.label || 'Start', how: 'try' };
  // Set up for the class, but without this student.
  if (!action) facts.push('You have not been added to this yet. Ask your instructor.');

  return {
    kind,
    done,
    tags: done ? [] : timeTags(kind, run, now),
    facts,
    outcome,
    progress: kind === 'group' && !done && run?.total_groups > 0
      ? Math.min(1, run.completed_groups / run.total_groups)
      : null,
    action,
  };
}

/** One activity as the instructor sees it. `to` is the page the main button opens. */
export function staffCard(activity, courseId, { now = new Date() } = {}) {
  const kind = kindOf(activity);
  const c = activity.counts;
  const open = isOpenKind(kind);
  const ready = !!c;
  const groupsPage = `/view-groups/${courseId}/${activity.activity_id}`;

  const facts = [];
  if (open) {
    if (kind === 'playground') facts.push('Not graded');
    if (c) facts.push(`opened by ${c.runs}`);
  } else if (!c) {
    facts.push('Not set up yet');
  } else if (kind === 'group') {
    facts.push(plural(c.runs, 'group'));
    if (c.working) facts.push(`${c.working} working`);
    if (c.finished) facts.push(`${c.finished} finished`);
  } else {
    facts.push(`${c.submitted} of ${c.runs} submitted`);
    if (kind === 'test' && c.minutes) facts.push(`${c.minutes} minutes`);
  }

  let main;
  if (open) main = { label: 'Open', how: 'demo' };
  else if (activity.activity_type === 'test') {
    main = c
      ? { label: c.to_review ? `Review ${c.to_review}` : 'View tests', to: `/view-tests/${courseId}/${activity.activity_id}` }
      : { label: 'Set up', to: `/test-setup/${courseId}/${activity.activity_id}` };
  } else if (!c) main = { label: 'Set up', to: groupsPage };
  else if (kind === 'group') main = { label: 'Run live', to: groupsPage };
  else main = { label: c.to_review ? `Review ${c.to_review}` : 'View work', to: groupsPage };

  return { kind, ready, open, tags: timeTags(kind, c, now), facts, main, toReview: c?.to_review || 0 };
}

const lastKey = (userId) => `lastClass:${userId}`;

export function rememberClass(userId, course, storage = globalThis.localStorage) {
  try { storage.setItem(lastKey(userId), JSON.stringify({ id: course.id, name: course.name })); } catch { /* private window */ }
}

export function lastClass(userId, storage = globalThis.localStorage) {
  try { return JSON.parse(storage.getItem(lastKey(userId))) || null; } catch { return null; }
}
