const { fetchGoogleDocLinesByUrl, loadActivitySourceLines } = require('./activityContent');

function normalizeActivityType(rawMode) {
  const mode = String(rawMode || '').trim().toLowerCase();

  if (mode === 'test') return 'test';
  if (mode === 'demo') return 'demo';
  if (mode === 'playground') return 'playground';
  if (mode === 'assignment') return 'assignment';
  // Practice runs per student like an assignment; only the runner tells them apart.
  if (mode === 'practice') return 'assignment';
  if (mode === 'group' || mode === 'normal') return 'group';

  return null;
}

function normalizeAuthoredMode(rawMode) {
  const mode = String(rawMode || '').trim().toLowerCase();

  if (mode === 'test') return 'test';
  if (mode === 'demo') return 'demo';
  if (mode === 'playground') return 'playground';
  if (mode === 'assignment') return 'assignment';
  if (mode === 'practice') return 'practice';
  if (mode === 'group' || mode === 'normal') return 'group';

  return null;
}

function inferActivityTypeFromLines(lines, { fallbackIsTest = false } = {}) {
  let sawLegacyTest = false;

  for (const line of Array.isArray(lines) ? lines : []) {
    const trimmed = String(line || '').trim();
    if (!trimmed) continue;

    if (trimmed === '\\test') {
      sawLegacyTest = true;
      continue;
    }

    const modeMatch = trimmed.match(/^\\mode\{([\s\S]*?)\}$/i);
    if (modeMatch) {
      const normalized = normalizeActivityType(modeMatch[1]);
      if (normalized) return normalized;
    }
  }

  if (sawLegacyTest) return 'test';
  return fallbackIsTest ? 'test' : 'group';
}

function inferAuthoredModeFromLines(lines, { fallbackIsTest = false } = {}) {
  let sawLegacyTest = false;

  for (const line of Array.isArray(lines) ? lines : []) {
    const trimmed = String(line || '').trim();
    if (!trimmed) continue;

    if (trimmed === '\\test') {
      sawLegacyTest = true;
      continue;
    }

    const modeMatch = trimmed.match(/^\\mode\{([\s\S]*?)\}$/i);
    if (modeMatch) {
      const normalized = normalizeAuthoredMode(modeMatch[1]);
      if (normalized) return normalized;
    }
  }

  if (sawLegacyTest) return 'test';
  return fallbackIsTest ? 'test' : 'group';
}

const fetchActivityLinesFromDocUrl = fetchGoogleDocLinesByUrl;

async function inferActivityTypeFromActivity(activity) {
  const fallbackIsTest = Number(activity?.is_test) === 1;

  try {
    const lines = await loadActivitySourceLines(activity);
    return inferActivityTypeFromLines(lines, { fallbackIsTest });
  } catch (err) {
    console.warn('[activityType] Falling back to DB flag:', err.message);
    return fallbackIsTest ? 'test' : 'group';
  }
}

async function inferAuthoredModeFromActivity(activity) {
  const fallbackIsTest = Number(activity?.is_test) === 1;

  try {
    const lines = await loadActivitySourceLines(activity);
    return inferAuthoredModeFromLines(lines, { fallbackIsTest });
  } catch (err) {
    console.warn('[activityType] Falling back to DB flag:', err.message);
    return fallbackIsTest ? 'test' : 'group';
  }
}

// Class pages list many activities, often for a whole class at the same moment,
// and Google allows only so many document reads a minute. For lists, each Google
// Doc is therefore read once and its type remembered for a few minutes; if Google
// refuses, the last known type stands. Decisions about one activity, such as
// starting a test, still read the document itself.
const LIST_TYPE_MS = 5 * 60 * 1000;
const LIST_RETRY_MS = 60 * 1000;
const listTypes = new Map(); // document URL -> { types, until, loading }

async function inferTypesForList(activity, { load = loadActivitySourceLines, now = Date.now } = {}) {
  const fallbackIsTest = Number(activity?.is_test) === 1;
  const typesOf = (lines) => ({
    activityType: inferActivityTypeFromLines(lines, { fallbackIsTest }),
    authoredMode: inferAuthoredModeFromLines(lines, { fallbackIsTest }),
  });
  const isLocal = String(activity?.source_type || 'remote').toLowerCase() === 'local' && activity?.content_text;
  if (isLocal || !activity?.sheet_url) return typesOf(await load(activity));

  const key = activity.sheet_url;
  const known = listTypes.get(key) || {};
  if (known.until > now()) return known.types;
  if (!known.loading) {
    known.loading = (async () => {
      try {
        known.types = typesOf(await load(activity));
        known.until = now() + LIST_TYPE_MS;
      } catch (err) {
        console.warn('[activityType] Listing with the last known type:', err.message);
        known.types = known.types || typesOf([]);
        known.until = now() + LIST_RETRY_MS;
      } finally {
        known.loading = null;
      }
      return known.types;
    })();
    listTypes.set(key, known);
  }
  return known.loading;
}

/**
 * Whether a class's students see an activity: once it is set up for the class.
 * Demos and playgrounds need no setting up, and in a demo class students form
 * the groups themselves, which leaves only its tests to be set up.
 */
function openToStudents({ activityType, setUp, hidden, demoClass }) {
  if (hidden) return false;
  return setUp || activityType === 'demo' || activityType === 'playground'
    || (demoClass && activityType !== 'test');
}

module.exports = {
  openToStudents,
  normalizeActivityType,
  inferActivityTypeFromLines,
  inferAuthoredModeFromLines,
  fetchActivityLinesFromDocUrl,
  inferActivityTypeFromActivity,
  inferAuthoredModeFromActivity,
  inferTypesForList,
};
