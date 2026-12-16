#!/usr/bin/env node
/*
 * Check that the shared question engine names questions exactly as the run
 * page does, on every activity in a database.
 *
 *   node scripts/compareQuestionEngine.js            # activities with stored text
 *   node scripts/compareQuestionEngine.js --remote   # also fetch Google Doc activities
 *   node scripts/compareQuestionEngine.js --verbose  # list every difference
 *
 * Uses the DB_* settings from the environment or server/.env. Reads only.
 *
 * The page's parser (client/src/utils/parseSheet.jsx) is bundled with the
 * client's esbuild and run in Node, so the comparison is against the code that
 * created the stored answer keys, not a copy of it. For each activity it
 * compares the questions the page renders (name, code cells, tables) and the
 * number of groups with the engine's outline, and counts how often the older
 * numbering copies (research meta, structure diff, test question list, group
 * count) disagree with the page. Exit status 1 if the engine differs anywhere.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const engine = require('../../shared/questionEngine.cjs');
const { extractActivityResearchMeta } = require('../../shared/activityResearchMeta.cjs');
const { inventoryActivity } = require('../../shared/activityStructureDiff.cjs');
const { parseTestQuestionsFromLines } = require('../activity_instances/testQuestions');

const args = new Set(process.argv.slice(2));
const includeRemote = args.has('--remote');
const verbose = args.has('--verbose');

function bundleClientParser() {
  const clientDir = path.resolve(__dirname, '../../client');
  const esbuild = path.join(clientDir, 'node_modules/.bin/esbuild');
  if (!fs.existsSync(esbuild)) {
    throw new Error(`esbuild not found at ${esbuild}; run npm ci in client/ first`);
  }
  const outfile = path.join(os.tmpdir(), `parseSheet-bundle-${process.pid}.cjs`);
  execFileSync(esbuild, [
    path.join(clientDir, 'src/utils/parseSheet.jsx'),
    '--bundle', '--platform=node', '--format=cjs', `--outfile=${outfile}`,
    '--jsx=automatic', '--loader:.js=jsx', '--loader:.css=empty',
    '--define:import.meta.env={}', '--log-level=error',
  ], { stdio: 'inherit' });
  // Components the page imports (a terminal widget, for one) touch browser
  // globals when loaded; the parser itself never uses them.
  if (typeof globalThis.self === 'undefined') globalThis.self = globalThis;
  if (typeof globalThis.window === 'undefined') globalThis.window = globalThis;
  try {
    return require(outfile);
  } finally {
    fs.rmSync(outfile, { force: true });
  }
}

// The old copies of the numbering rule, as the server uses them today.
function legacyCountQuestionGroups(lines) {
  const count = lines.filter((line) => String(line || '').trimStart().startsWith('\\questiongroup')).length;
  return count > 0 ? count : 1;
}

function pageOutline(parseSheetToBlocks, lines) {
  const { blocks } = parseSheetToBlocks(lines, { returnIssues: true });
  const questions = blocks
    .filter((b) => b.type === 'question')
    .map((b) => ({
      name: `${b.groupId}${b.id}`,
      code: (b.codeBlocks || []).length,
      tables: (b.tableBlocks || []).length,
    }));
  const groups = blocks.filter((b) => b.type === 'groupIntro').length;
  return { questions, groups };
}

function compareOne(parseSheetToBlocks, lines) {
  const page = pageOutline(parseSheetToBlocks, lines);
  const outline = engine.outlineActivity(lines);
  const byName = new Map(outline.questions.map((q) => [q.name, q]));
  const differences = [];

  for (const pq of page.questions) {
    const eq = byName.get(pq.name);
    if (!eq) {
      differences.push(`page has ${pq.name}, engine does not`);
    } else if (eq.codeCells.length !== pq.code || eq.tables !== pq.tables) {
      differences.push(`${pq.name}: page ${pq.code} code/${pq.tables} tables, engine ${eq.codeCells.length}/${eq.tables}`);
    }
  }
  const pageNames = new Set(page.questions.map((q) => q.name));
  // A question the page never renders (left open, or replaced before its
  // \endquestion) still takes its letter on both sides; that is not a difference.
  const notRendered = outline.questions.filter((q) => !pageNames.has(q.name)).map((q) => q.name);
  if (page.groups !== outline.groups.length) {
    differences.push(`groups: page ${page.groups}, engine ${outline.groups.length}`);
  }

  // How the old copies compare with the page. Where the engine matches the
  // page, its full list (rendered or not) is the page's numbering.
  const pageList = page.questions.map((q) => q.name).join(' ');
  const engineList = outline.questions.map((q) => q.name).join(' ');
  const researchQuestions = extractActivityResearchMeta(lines).questions;
  const research = researchQuestions instanceof Map
    ? [...researchQuestions.keys()]
    : researchQuestions.map((q) => q.qid);
  const diff = [...inventoryActivity(lines.join('\n')).questions.keys()];
  const legacy = {
    researchMeta: research.join(' ') !== engineList,
    structureDiff: diff.join(' ') !== engineList,
    testQuestionCount: parseTestQuestionsFromLines(lines).length !== outline.questions.length,
    groupCount: legacyCountQuestionGroups(lines) !== Math.max(page.groups, 1),
  };

  return { differences, notRendered, legacy, pageList, questionCount: page.questions.length };
}

async function main() {
  const db = require('../db');
  const { loadActivitySourceLines } = require('../utils/activityContent');
  const { parseSheetToBlocks } = bundleClientParser();

  const [[{ dbName }]] = await db.query('SELECT DATABASE() AS dbName');
  const [activities] = await db.query(
    `SELECT id, name, title, source_type, content_text, sheet_url FROM pogil_activities ORDER BY id`
  );

  const totals = {
    activities: 0, skipped: 0, failedToLoad: 0, questions: 0, engineDiffers: 0, notRendered: 0,
    legacy: { researchMeta: 0, structureDiff: 0, testQuestionCount: 0, groupCount: 0 },
  };
  const examples = { researchMeta: [], structureDiff: [], testQuestionCount: [], groupCount: [] };

  for (const activity of activities) {
    const local = String(activity.source_type || '').toLowerCase() === 'local' && activity.content_text;
    if (!local && !includeRemote) { totals.skipped += 1; continue; }
    let lines;
    try {
      lines = await loadActivitySourceLines(activity);
    } catch (err) {
      totals.failedToLoad += 1;
      if (verbose) console.log(`activity ${activity.id}: could not load (${err.message})`);
      continue;
    }
    if (!lines.length) { totals.skipped += 1; continue; }

    totals.activities += 1;
    const result = compareOne(parseSheetToBlocks, lines);
    totals.questions += result.questionCount;
    totals.notRendered += result.notRendered.length;
    if (result.differences.length) {
      totals.engineDiffers += 1;
      console.log(`DIFFERS activity ${activity.id} "${activity.title}":`);
      for (const d of result.differences) console.log(`  ${d}`);
    }
    for (const [key, differs] of Object.entries(result.legacy)) {
      if (!differs) continue;
      totals.legacy[key] += 1;
      if (examples[key].length < 5) examples[key].push(activity.id);
    }
  }

  console.log(`\nDatabase ${dbName}: ${totals.activities} activities compared, ${totals.questions} questions rendered by the page.`);
  console.log(`Skipped ${totals.skipped} (Google Doc or empty${includeRemote ? '' : '; use --remote to fetch Google Docs'}), ${totals.failedToLoad} failed to load.`);
  console.log(`Engine differs from the page in ${totals.engineDiffers} activities.`);
  console.log(`Questions never rendered by the page (left open or replaced): ${totals.notRendered}.`);
  console.log('Other readers that disagree with the page (activities, first examples;');
  console.log('groupCount is the old raw \\questiongroup line count, kept for comparison):');
  for (const [key, n] of Object.entries(totals.legacy)) {
    console.log(`  ${key}: ${n}${n ? ` (e.g. ${examples[key].join(', ')})` : ''}`);
  }

  await db.end();
  process.exitCode = totals.engineDiffers ? 1 : 0;
}

if (require.main === module) {
  // Exit explicitly: modules the page imports leave timers running.
  main().then(
    () => process.exit(process.exitCode || 0),
    (err) => { console.error(err); process.exit(2); },
  );
}

module.exports = { compareOne, pageOutline };
