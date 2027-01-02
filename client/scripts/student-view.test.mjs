import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// studentView.js reads the build's settings through config.js, which node cannot load.
const source = readFileSync(new URL('../src/utils/studentView.js', import.meta.url), 'utf8')
  .replace("import { API_BASE_URL } from '../config';", "const API_BASE_URL = '';");
const { isApiRequest, linkedClass, startStudentView, studentViewLink, userStorage, endStudentView, studentView } =
  await import(`data:text/javascript,${encodeURIComponent(source)}`);

test('only the link for a class starts the student view', () => {
  const [path, query] = studentViewLink('/classes/12/tests').split('?');
  assert.equal(linkedClass(path, `?${query}`), '12');
  assert.equal(linkedClass('/classes/12', '?as=student'), '12');
  assert.equal(linkedClass('/classes/12', ''), null);
  assert.equal(linkedClass('/classes', '?as=student'), null);
  assert.equal(linkedClass('/run/12', '?as=student'), null);
});

test('the class is named to our own API and to nobody else', () => {
  const at = 'https://school.example';
  assert.equal(isApiRequest('/api/courses/1', '', at), true);
  assert.equal(isApiRequest('https://school.example/api/x', undefined, at), true);
  assert.equal(isApiRequest('http://localhost:4000/api/x', 'http://localhost:4000', at), true);
  assert.equal(isApiRequest('https://other.example/api/x', '', at), false);
  assert.equal(isApiRequest('/skulpt/skulpt.js', '', at), false);
});

test('a tab in student view marks its requests and keeps its user to itself', async () => {
  const store = () => {
    const kept = new Map();
    return { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k) };
  };
  const sent = [];
  let address = '/classes/7?as=student';
  globalThis.window = {
    location: { pathname: '/classes/7', search: '?as=student', origin: 'https://school.example' },
    history: { replaceState: (a, b, url) => { address = url; } },
    sessionStorage: store(),
    localStorage: store(),
    fetch: async (url, init) => { sent.push([url, new Headers(init?.headers)]); },
  };
  startStudentView();
  assert.equal(address, '/classes/7');
  assert.equal(studentView(), '7');
  assert.equal(userStorage(), window.sessionStorage);

  await window.fetch('/api/x', { headers: { 'Content-Type': 'application/json' } });
  await window.fetch('https://other.example/api/x');
  assert.equal(sent[0][1].get('X-View-As-Student'), '7');
  assert.equal(sent[0][1].get('Content-Type'), 'application/json');
  assert.equal(sent[1][1].has('X-View-As-Student'), false);

  endStudentView();
  await window.fetch('/api/x');
  assert.equal(sent[2][1].has('X-View-As-Student'), false);
  assert.equal(userStorage(), window.localStorage);
});
