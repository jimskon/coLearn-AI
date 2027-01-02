#!/usr/bin/env node
/*
 * Check that the shared question engine names questions exactly as the run
 * page does, on every activity in a database.
 *
 *   node scripts/compareQuestionEngine.js            # activities with stored text
 *   node scripts/compareQuestionEngine.js --remote   # also fetch Google Doc activities
 *   node scripts/compareQuestionEngine.js --verbose  # list every difference
 *   node scripts/compareQuestionEngine.js --self-test  # named questions, no database
 *   node scripts/compareQuestionEngine.js --name-first # name each activity first
 *
 * --name-first gives every activity names (nameQuestions, with the names its
 * stored answers hold) before comparing, and also checks that the page gives
 * every question the same key after naming as before: naming must never move
 * an answer. The database is not changed.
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
const selfTest = args.has('--self-test');
const nameFirst = args.has('--name-first');
const verbose = args.has('--verbose');

function bundleClientParser() {
  const clientDir = path.resolve(__dirname, '../../client');
  const esbuild = path.join(clientDir, 'node_modules/.bin/esbuild');
  if (!fs.existsSync(esbuild)) {
    throw new Error(`esbuild not found at ${esbuild}; run npm ci in client/ first`);
  }
  const outfile = path.join(os.tmpdir(), `parseSheet-bundle-${process.pid}.cjs`);
  // The page parser, plus React's server renderer from the same copy of React,
  // so the self-test can render a page and read its answer keys.
  const entry = [
    "export * from './src/utils/parseSheet.jsx';",
    "export { renderToStaticMarkup } from 'react-dom/server';",
    "export { createElement, Fragment } from 'react';",
  ].join('\n');
  execFileSync(esbuild, [
    '--bundle', '--platform=node', '--format=cjs', `--outfile=${outfile}`,
    '--sourcefile=compare-entry.jsx', '--loader=jsx',
    '--jsx=automatic', '--loader:.js=jsx', '--loader:.css=empty',
    '--define:import.meta.env={}', '--log-level=error',
  ], { cwd: clientDir, input: entry, stdio: ['pipe', 'inherit', 'inherit'] });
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
      name: b.qid || `${b.groupId}${b.id}`,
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

// Named questions through the real page: the keys it renders must be the
// names, wherever the questions sit, and naming mistakes must reach authors.
function runSelfTest(page) {
  const assert = require('assert/strict');
  const activity = [
    '\\title{Named}',
    '\\questiongroup{One}',
    '\\question[1a]{First}', '\\textresponse{2}', '\\endquestion',
    '\\endquestiongroup',
    '\\questiongroup{Two}',
    // 1b was moved here from group one; it keeps its name.
    '\\question[1b]{Moved', 'over two lines}', '\\python', 'print(1)', '\\endpython',
    '\\table{T}', '\\row x & \\tresponse', '\\endtable', '\\endquestion',
    '\\question[2a]{Third}', '\\endquestion',
    '\\endquestiongroup',
  ];
  const { blocks, issues } = page.parseSheetToBlocks(activity, { returnIssues: true });
  const questions = blocks.filter((b) => b.type === 'question');
  assert.deepEqual(questions.map((b) => [page.questionKey(b), b.groupId, b.label]),
    [['1a', 1, 'a.'], ['1b', 2, 'a.'], ['2a', 2, 'b.']]);
  assert.deepEqual(issues.filter((i) => /name/.test(i.message)), []);
  const engineNames = engine.outlineActivity(activity).questions.map((q) => q.name);
  assert.deepEqual(questions.map((b) => b.qid), engineNames);

  // Render as the run page does and collect every answer key on it.
  const html = page.renderToStaticMarkup(page.createElement(page.Fragment, null,
    ...page.renderBlocks(blocks, { mode: 'run', editable: true, isActive: true, currentGroupIndex: 1 })));
  const keys = [...new Set([...html.matchAll(/data-response-key="([^"]+)"/g)].map((m) => m[1]))];
  console.log(`rendered answer keys: ${keys.join(' ')}`);
  for (const key of keys) {
    assert.ok(/^(1a|1b|2a)/.test(key), `key ${key} is not under a question name`);
  }
  assert.ok(keys.includes('1bcode1'), 'the moved question\'s code cell is 1bcode1');
  assert.ok(keys.some((k) => k.startsWith('1btable0cell')), 'the moved question\'s table cells are under 1b');
  assert.ok(!keys.some((k) => /^2b/.test(k)), 'no key uses the moved question\'s position');

  // Mistakes reach the author through the page's issues.
  const broken = activity.map((l) => l.replace('\\question[2a]', '\\question'));
  const brokenIssues = page.parseSheetToBlocks(broken, { returnIssues: true }).issues;
  assert.ok(brokenIssues.some((i) => /has no name/.test(i.message)), 'an unnamed question among named ones is reported');
  console.log('self-test passed');
}

async function main() {
  if (selfTest) {
    runSelfTest(bundleClientParser());
    return;
  }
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
    if (nameFirst) {
      const [keyRows] = await db.query(
        `SELECT DISTINCT r.question_id AS qid FROM responses r
           JOIN activity_instances ai ON ai.id = r.activity_instance_id
          WHERE ai.activity_id = ?`,
        [activity.id]
      );
      const usedNames = engine.namesInAnswerKeys(keyRows.map((r) => r.qid));
      const before = pageOutline(parseSheetToBlocks, lines).questions.map((q) => q.name);
      const named = engine.nameQuestions(lines.join('\n'), { usedNames }).text.split('\n');
      const after = pageOutline(parseSheetToBlocks, named).questions.map((q) => q.name);
      const nameIssues = engine.outlineActivity(named).issues.filter((i) => i.kind === 'name');
      // A position that is not a valid name (a question before the first
      // group, "0a"; or past the 26th in a group, "1{") gets a fresh name:
      // reported, but not a failure. Every other key must stay the same.
      const { isQuestionName } = require('../../shared/activityGrammar.cjs');
      const changed = before.filter((name, i) => isQuestionName(name) && after[i] !== name);
      const fixed = before.filter((name, i) => !isQuestionName(name) && after[i] !== name);
      totals.renamed = totals.renamed || 0;
      totals.fixedNames = (totals.fixedNames || 0) + fixed.length;
      if (changed.length || before.length !== after.length || named.length !== lines.length || nameIssues.length) {
        totals.renamed += 1;
        console.log(`NAMING CHANGED activity ${activity.id} "${activity.title}": ${before.join(' ')} -> ${after.join(' ')}${nameIssues.length ? `; ${nameIssues[0].message}` : ''}`);
      } else if (fixed.length && verbose) {
        console.log(`activity ${activity.id}: ${fixed.length} positions that are not valid names were given fresh names`);
      }
      lines = named;
    }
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
  if (nameFirst) {
    console.log(`Naming changed a key or reported a problem in ${totals.renamed || 0} activities.`);
    console.log(`Positions that were not valid names (before the first group, or past 26 in a group), given fresh names: ${totals.fixedNames || 0}.`);
  }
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
