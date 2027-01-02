#!/usr/bin/env node
/*
 * Check that every stored answer key belongs to a question in its activity.
 *
 *   node scripts/auditAnswerKeys.js            # activities with stored text
 *   node scripts/auditAnswerKeys.js --remote   # also fetch Google Doc activities
 *   node scripts/auditAnswerKeys.js --verbose  # list unmatched keys per run
 *
 * Uses the DB_* settings from the environment or server/.env. Reads only.
 *
 * For each run (activity instance), the activity's current text is read with
 * the question engine, and each distinct key in responses is matched:
 *   - question keys: a question name, optionally followed by a suffix
 *     ("2a", "2acode1", "2atable0cell1_2", "2aFM", "2aAI3", ...);
 *   - group bookkeeping: "<g>state", "attempt:<g>", "R...:<g>", "<g>code<n>",
 *     "<g>ai...", standalone "table<t>cell...", saved files "file:...", and a
 *     test's totals ("testTotalScore", ...).
 * A key that matches none belongs to no question in today's text: usually the
 * activity was edited after the run (questions added, removed or moved), which
 * is what stable question names fix. Run before and after a change to the
 * engine or the page: the unmatched keys must not change.
 */
const engine = require('../../shared/questionEngine.cjs');
const { isFileResponseKey } = require('../utils/questionId');

const args = new Set(process.argv.slice(2));
const includeRemote = args.has('--remote');
const verbose = args.has('--verbose');

const GROUP_KEY = [
  /^\d+state$/i,
  /^attempt:\d+$/i,
  /^R(?:cnt|max|hash):\d+$/i,
  /^\d+code\d+$/, // a code cell in a group, outside any question
  /^\d+ai[a-z]?(AI\d+)?$/i, // a group-level AI panel and its turns
  /^table\d+cell\d+_\d+$/, // a standalone table
  /^\d+sS$/, // stray per-group progress flag written until April 2026
  /^test(TotalScore|MaxScore|Summary)$/, // a test's totals
  /^(Code|Run|Response)(Feedback|Score)$/, // early test grading, no question prefix
];

/**
 * The question a key belongs to, from this activity's names, or null. The
 * longest name wins; what follows it must start a suffix, not continue the
 * name's letters ("2acode1" is 2a's, "2ab" is not 2a's).
 */
function questionOf(key, names) {
  let best = null;
  for (const name of names) {
    if (!key.startsWith(name)) continue;
    const rest = key.slice(name.length);
    const startsSuffix = rest === '' || /^[A-Z0-9_]/.test(rest) || /^(code\d|table\d|output|attempts)/.test(rest);
    if (startsSuffix && (!best || name.length > best.length)) best = name;
  }
  return best;
}

function classify(key, names) {
  if (questionOf(key, names)) return 'question';
  if (isFileResponseKey(key) || GROUP_KEY.some((re) => re.test(key))) return 'group';
  return 'unmatched';
}

async function main() {
  const db = require('../db');
  const { loadActivitySourceLines } = require('../utils/activityContent');
  const [[{ dbName }]] = await db.query('SELECT DATABASE() AS dbName');

  const [activities] = await db.query(
    `SELECT a.id, a.title, a.source_type, a.content_text, a.sheet_url
       FROM pogil_activities a
      WHERE EXISTS (SELECT 1 FROM activity_instances ai WHERE ai.activity_id = a.id)
      ORDER BY a.id`
  );

  const totals = { activities: 0, skipped: 0, failed: 0, runs: 0, keys: 0, question: 0, group: 0, unmatched: 0, runsWithUnmatched: 0 };
  const byActivity = [];

  for (const activity of activities) {
    const local = String(activity.source_type || '').toLowerCase() === 'local' && activity.content_text;
    if (!local && !includeRemote) { totals.skipped += 1; continue; }
    let lines;
    try {
      lines = await loadActivitySourceLines(activity);
    } catch (err) {
      totals.failed += 1;
      if (verbose) console.log(`activity ${activity.id}: could not load (${err.message})`);
      continue;
    }
    if (!lines.length) { totals.skipped += 1; continue; }
    totals.activities += 1;
    const names = engine.outlineActivity(lines).questions.map((q) => q.name);

    const [rows] = await db.query(
      `SELECT r.activity_instance_id AS run, r.question_id AS qid, COUNT(*) AS n
         FROM responses r
         JOIN activity_instances ai ON ai.id = r.activity_instance_id
        WHERE ai.activity_id = ?
        GROUP BY r.activity_instance_id, r.question_id`,
      [activity.id]
    );
    const unmatchedByRun = new Map();
    const runs = new Set();
    for (const row of rows) {
      runs.add(row.run);
      totals.keys += 1;
      const kind = classify(String(row.qid || '').trim(), names);
      totals[kind] += 1;
      if (kind === 'unmatched') {
        if (!unmatchedByRun.has(row.run)) unmatchedByRun.set(row.run, []);
        unmatchedByRun.get(row.run).push(row.qid);
      }
    }
    totals.runs += runs.size;
    totals.runsWithUnmatched += unmatchedByRun.size;
    if (unmatchedByRun.size) {
      const keys = [...new Set([...unmatchedByRun.values()].flat())].sort();
      byActivity.push({ id: activity.id, title: activity.title, runs: unmatchedByRun.size, keys });
      if (verbose) {
        for (const [run, list] of unmatchedByRun) console.log(`activity ${activity.id} run ${run}: ${list.sort().join(' ')}`);
      }
    }
  }

  console.log(`Database ${dbName}: ${totals.activities} activities with runs read, ${totals.runs} runs, ${totals.keys} distinct keys per run.`);
  console.log(`Skipped ${totals.skipped}${includeRemote ? '' : ' (Google Docs: use --remote)'}, ${totals.failed} failed to load.`);
  console.log(`Keys: ${totals.question} on questions, ${totals.group} group or file bookkeeping, ${totals.unmatched} on no question in today's text (${totals.runsWithUnmatched} runs).`);
  for (const a of byActivity) {
    const shown = a.keys.slice(0, 12).join(' ');
    console.log(`  activity ${a.id} "${a.title}": ${a.runs} runs; ${shown}${a.keys.length > 12 ? ` ... (${a.keys.length} keys)` : ''}`);
  }
  await db.end();
}

if (require.main === module) {
  main().then(
    () => process.exit(0),
    (err) => { console.error(err); process.exit(2); },
  );
}

module.exports = { questionOf, classify };
