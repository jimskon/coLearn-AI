import collapseModule from '../../../shared/collapseBracedCommands.cjs';
import activityGrammar from '../../../shared/activityGrammar.cjs';

/*
 * Reads and writes the settings of a whole activity: the tags in its header.
 * The markup stays the only copy. Only the lines of a changed setting are
 * touched, so everything typed by hand is kept.
 */

const { collapseWithStarts } = collapseModule;

// In the order they are written in a new header.
const TAG_OF = {
  mode: 'mode',
  language: 'language',
  studentLevel: 'studentlevel',
  activityContext: 'activitycontext',
  aiCodeGuidance: 'aicodeguidance',
  aiMode: 'aimode',
};
const HEADER_ORDER = ['title', 'name', ...Object.values(TAG_OF)];

const flagsOf = (value) => String(value || '').split(',').map((flag) => flag.trim()).filter(Boolean);

/** \aimode as two settings. praise: 'on', 'off' or '' (not said). */
export function readAiMode(value) {
  const flags = flagsOf(value).map((flag) => flag.toLowerCase());
  let praise = '';
  if (flags.includes('no-positive')) praise = 'off';
  else if (flags.includes('positive')) praise = 'on';
  return { praise, lenient: flags.includes('lenient') };
}

/** The \aimode value with one or both settings changed; other flags are kept. */
export function writeAiMode(value, changes) {
  const { praise, lenient } = { ...readAiMode(value), ...changes };
  const others = flagsOf(value).filter((flag) => !['positive', 'no-positive', 'lenient'].includes(flag.toLowerCase()));
  return [
    ...(praise === 'on' ? ['positive'] : []),
    ...(praise === 'off' ? ['no-positive'] : []),
    ...(lenient ? ['lenient'] : []),
    ...others,
  ].join(',');
}

/** The header tags, with the source lines they span: [{ tag, value, from, to }]. */
function findHeaders(lines) {
  const { lines: joined, starts } = collapseWithStarts(lines);
  const found = [];
  let inside = ''; // 'code', or the tag that ends the block
  joined.forEach((line, i) => {
    const text = line.trim();
    if (inside) {
      if (inside === 'code' ? activityGrammar.isCodeCloseLine(text) : text === inside) inside = '';
      return;
    }
    if (activityGrammar.isCodeOpenLine(text)) { inside = 'code'; return; }
    if (/^\\question[[{]/.test(text)) { inside = '\\endquestion'; return; }
    if (/^\\file\{/.test(text)) { inside = '\\endfile'; return; }
    const span = { from: starts[i], to: (starts[i + 1] ?? lines.length) - 1 };
    if (text === '\\test') { found.push({ tag: 'test', value: '', ...span }); return; }
    const match = text.match(/^\\([a-z]+)\{([\s\S]*)\}$/);
    if (match && HEADER_ORDER.includes(match[1])) found.push({ tag: match[1], value: match[2].trim(), ...span });
  });
  return found;
}

export function readActivitySettings(sourceText) {
  const headers = findHeaders(String(sourceText || '').split('\n'));
  const valueOf = (tag) => headers.find((header) => header.tag === tag)?.value || '';
  const settings = Object.fromEntries(Object.entries(TAG_OF).map(([key, tag]) => [key, valueOf(tag)]));
  settings.mode = activityGrammar.canonicalMode(settings.mode) || settings.mode.toLowerCase() || (headers.some((header) => header.tag === 'test') ? 'test' : 'group');
  return settings;
}

/** A value that would break the markup, or '' when it is fine. */
export function settingProblem(value) {
  let depth = 0;
  for (const character of String(value || '')) {
    if (character === '{') depth += 1;
    else if (character === '}') depth -= 1;
    if (depth < 0) break;
  }
  return depth === 0 ? '' : 'Every { needs a matching }.';
}

/** The markup with `next` applied. An empty value removes the tag. */
export function writeActivitySettings(sourceText, next) {
  const before = readActivitySettings(sourceText);
  let lines = String(sourceText || '').split('\n');

  for (const [key, tag] of Object.entries(TAG_OF)) {
    const value = String(next?.[key] ?? before[key]).trim();
    if (value === before[key]) continue;

    const headers = findHeaders(lines);
    const old = headers.filter((header) => header.tag === tag || (key === 'mode' && header.tag === 'test'));
    const written = value ? `\\${tag}{${value}}`.split('\n') : [];
    let at = old[0]?.from;
    if (at === undefined) {
      const earlier = headers.filter((header) => HEADER_ORDER.indexOf(header.tag) < HEADER_ORDER.indexOf(tag) && header.tag !== 'test');
      at = earlier.length ? Math.max(...earlier.map((header) => header.to)) + 1 : 0;
    }
    const removed = new Set(old.flatMap(({ from, to }) => Array.from({ length: to - from + 1 }, (_, i) => from + i)));
    lines = [
      ...lines.slice(0, at),
      ...written,
      ...lines.slice(at).filter((_, i) => !removed.has(at + i)),
    ];
  }
  return lines.join('\n');
}
