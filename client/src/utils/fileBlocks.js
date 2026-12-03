// Helpers for \file{name, options} blocks. Kept free of React so they can be
// unit-tested with plain node.
//
//   \file{data.txt}             editable and saved as the student's work: in
//                               group runs the active student edits and
//                               teammates follow; in tests and assignments
//                               each student's copy is saved
//   \file{data.txt, readonly}   nobody can edit
//
// `shared` is still accepted for older activities but changes nothing now.

export const FILE_KEY_PREFIX = 'file:';

// Must match server/utils/questionId.js.
const SAFE_FILENAME = /^[A-Za-z0-9._-]{1,128}$/;

export function parseFileOptions(inner) {
  const parts = String(inner || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const flags = new Set(parts.slice(1).map((s) => s.toLowerCase()));
  const readonly = flags.has('readonly');
  return {
    filename: parts[0] || '',
    readonly,
    shared: flags.has('shared') && !readonly,
  };
}

export function isSaveableFilename(filename) {
  return SAFE_FILENAME.test(String(filename || ''));
}

// Response key used to store a file's contents, or null if the name can't be stored.
export function fileResponseKey(filename) {
  return isSaveableFilename(filename) ? `${FILE_KEY_PREFIX}${filename}` : null;
}

export function isFileResponseKey(key) {
  return String(key || '').startsWith(FILE_KEY_PREFIX);
}

const LANGUAGE_BY_EXTENSION = {
  h: 'cpp',
  hh: 'cpp',
  hpp: 'cpp',
  hxx: 'cpp',
  c: 'cpp',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  py: 'python',
};

// Prism language for syntax highlighting, or null for plain text.
export function fileLanguage(filename) {
  const match = /\.([A-Za-z0-9]+)$/.exec(String(filename || ''));
  return match ? LANGUAGE_BY_EXTENSION[match[1].toLowerCase()] || null : null;
}

// Authored contents of every \file block, by filename, from the run page's
// preamble and groups (files may sit outside question groups).
export function collectStarterFiles(preamble = [], groups = []) {
  const files = {};
  const lists = [preamble, ...groups.flatMap((g) => [g?.prelude, [g?.intro], g?.content])];
  for (const list of lists) {
    for (const block of list || []) {
      if (block?.type === 'file' && block.filename && !(block.filename in files)) {
        files[block.filename] = block.content || '';
      }
    }
  }
  return files;
}

// Names of the activity files that a code box uses and that differ from their
// starter text. A file counts as used when the box pulls it in with \include
// or its code names it in quotes, as in #include "account.h" or
// open("data.txt"). A question whose work is all in such files (the code box
// is only a test) counts as changed even when the box itself is untouched.
//   current, starters: { filename: content }
export function editedFilesUsedBy(code, includeFiles, current = {}, starters = {}) {
  const norm = (s) => String(s ?? '').replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').trim();
  const text = String(code ?? '');
  const used = new Set(Array.isArray(includeFiles) ? includeFiles : []);
  for (const name of Object.keys(starters)) {
    if (text.includes(`"${name}"`) || text.includes(`'${name}'`)) used.add(name);
  }
  return [...used].filter(
    (name) => name in starters && name in current && norm(current[name]) !== norm(starters[name]),
  );
}
