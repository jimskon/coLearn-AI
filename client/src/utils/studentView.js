// View as student: this browser tab shows one class as its test student sees
// it. Every API request from the tab names the class, and the server answers as
// that student (server/courses/testStudent.js). Other tabs are not affected, so
// an instructor can run the class in one tab and be a student in another.
import { API_BASE_URL } from '../config';

const KEY = 'studentView';
const HEADER = 'X-View-As-Student';

/** Opening this address starts the student view. */
export const studentViewLink = (courseId, tab) => `/classes/${courseId}${tab === 'tests' ? '/tests' : ''}?as=student`;

/** The class id of a student view link, or null. */
export function linkedClass(pathname, search) {
  if (new URLSearchParams(search).get('as') !== 'student') return null;
  return /^\/classes\/(\d+)(\/|$)/.exec(pathname)?.[1] || null;
}

/** Whether a request goes to this app's API, and not to some other site. */
export function isApiRequest(url, apiBase, origin) {
  try {
    const target = new URL(url, origin);
    return target.origin === new URL(apiBase || '/', origin).origin && target.pathname.startsWith('/api/');
  } catch {
    return false;
  }
}

/** The class this tab views as a student (its id), or null. */
export function studentView() {
  try { return window.sessionStorage.getItem(KEY); } catch { return null; }
}

export function endStudentView() {
  try {
    window.sessionStorage.removeItem(KEY);
    window.sessionStorage.removeItem('user');
  } catch { /* nothing was kept */ }
}

/** Where the signed-in user is remembered: a student view must not replace the one of other tabs. */
export const userStorage = () => (studentView() ? window.sessionStorage : window.localStorage);

/** Call once, before the app starts. */
export function startStudentView() {
  const linked = linkedClass(window.location.pathname, window.location.search);
  if (linked) {
    try { window.sessionStorage.setItem(KEY, linked); } catch { /* the page then opens as the instructor */ }
    window.history.replaceState(null, '', window.location.pathname);
  }

  const plainFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const courseId = studentView();
    const url = input instanceof Request ? input.url : String(input);
    if (!courseId || !isApiRequest(url, API_BASE_URL, window.location.origin)) return plainFetch(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set(HEADER, courseId);
    return plainFetch(input, { ...init, headers });
  };
}
