'use strict';

// Joins a \tag{...} command whose braces span several lines into one logical
// line, keeping the line breaks inside it. Everything else passes through.
//
// The page (client/src/utils/parseSheet.jsx, collapseBracedCommands) does this
// before parsing, so a choice written as
//   \choice{HQ
//   40.7}
// is the single value "HQ\n40.7" there. Server-side readers must join lines the
// same way or they disagree with the page: grading then finds no answer key and
// answer-key redaction misses the key. The page imports this module, so there
// is one list. \question may carry a name: \question[2a]{...}. A \score line is
// joined only when its rubric is in braces too: \score{1,response}{...}.
const TAG_START = /^\s*\\(?:title|name|activitycontext|studentlevel|aicodeguidance|aimode|mode|text|section\*?|questiongroup|question(?:\[[^\]\n{}]*\])?|responsemode|multiplechoice|choice|sampleresponses|feedbackprompt|followupprompt|info|table|image|link|file|pythonturtle|pythonremote|cpp|include|score\{[^{}\n]*\}\s*)\{/;

function braceDelta(s) {
  return (s.match(/\{/g)?.length || 0) - (s.match(/\}/g)?.length || 0);
}

/**
 * @param {string[]} rawLines
 * @returns {string[]} lines, with each multi-line braced command joined by "\n"
 */
function collapseBracedCommands(rawLines) {
  return collapseWithStarts(rawLines).lines;
}

/**
 * As collapseBracedCommands, and also where each joined line starts:
 * starts[i] is the index in rawLines of joined line i's first line. Used to
 * edit the author's text at a line found in the joined lines.
 * @param {string[]} rawLines
 * @returns {{lines: string[], starts: number[]}}
 */
function collapseWithStarts(rawLines) {
  const lines = [];
  const starts = [];
  let buf = null;
  let depth = 0;

  const list = Array.isArray(rawLines) ? rawLines : [];
  for (let i = 0; i < list.length; i += 1) {
    const line = String(list[i] ?? '');
    if (buf === null) {
      starts.push(i);
      if (TAG_START.test(line)) {
        buf = line;
        depth = braceDelta(line);
        if (depth <= 0) { lines.push(buf); buf = null; }
      } else {
        lines.push(line);
      }
    } else {
      buf += '\n' + line;
      depth += braceDelta(line);
      if (depth <= 0) { lines.push(buf); buf = null; }
    }
  }
  if (buf !== null) lines.push(buf); // unclosed: let the reader report it
  return { lines, starts };
}

const api = { collapseBracedCommands, collapseWithStarts, TAG_START };
// CommonJS for the server; a global for the browser, like the other shared
// modules (the page reads the question engine, which needs this).
if (typeof module === 'object' && module.exports) module.exports = api;
if (typeof globalThis !== 'undefined') globalThis.coLearnCollapseBracedCommands = api;
