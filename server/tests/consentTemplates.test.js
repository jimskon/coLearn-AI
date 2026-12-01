'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');

const { convertUpload, sanitizeHtml, fillTemplate, ConsentTemplateError } = require('../consent/templates');
const { DEFAULT_TEMPLATE_HTML } = require('../consent/defaultTemplate');

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

test('fills name, study ID and course, escaping the name', () => {
  const html = fillTemplate('<p>{{student_name}} / {{ study_id }} / {{course}}</p>', {
    studentName: 'Ada <script>x</script>', studyId: 'S-0123456789ab', course: 'COMP 118 · Fall 2026',
  });
  assert.equal(html, '<p>Ada &lt;script&gt;x&lt;/script&gt; / S-0123456789ab / COMP 118 · Fall 2026</p>');
});

test('a template without {{study_id}} gets an ID line at the top', () => {
  const html = fillTemplate('<p>Plain consent.</p>', { studentName: 'Ada', studyId: 'S-1', course: 'C' });
  assert.match(html, /^<p class="consent-ids">.*Ada.*S-1.*C<\/p>\n<p>Plain consent.<\/p>$/s);
});

test('the built-in form carries the study ID placeholder', () => {
  const html = fillTemplate(DEFAULT_TEMPLATE_HTML, { studentName: 'Ada', studyId: 'S-abc', course: 'C' });
  assert.equal((html.match(/S-abc/g) || []).length, 1);
  assert.doesNotMatch(html, /\{\{/);
});

test('sanitize removes scripts, handlers and javascript: links but keeps content', () => {
  const html = sanitizeHtml('<p onclick="x()">Hi <a href="javascript:alert(1)">l</a><img src="data:image/png;base64,AA"></p><script>alert(1)</script><iframe src="https://x"></iframe>');
  assert.equal(html, '<p>Hi <a>l</a><img src="data:image/png;base64,AA"></p>');
});

test('converts .txt and .md uploads to paragraphs', async () => {
  assert.equal(await convertUpload('c.txt', b64('One\nline\n\nTwo <b>')), '<p>One<br>line</p>\n<p>Two &lt;b&gt;</p>');
  assert.equal(await convertUpload('c.md', b64('# Title\n\nBody {{study_id}}')), '<h1>Title</h1>\n<p>Body {{study_id}}</p>');
});

test('rejects unsupported, empty, and unreadable uploads', async () => {
  await assert.rejects(convertUpload('c.pdf', b64('x')), ConsentTemplateError);
  await assert.rejects(convertUpload('c.txt', ''), ConsentTemplateError);
  await assert.rejects(convertUpload('c.docx', b64('not a zip')), ConsentTemplateError);
  await assert.rejects(convertUpload('c.html', b64('<script>x</script>')), /no text/);
});

test('converts a real .docx with mammoth', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const docx = path.join(__dirname, '../../docs/irb/IRB-Participant-Materials-coLearn-AI.docx');
  if (!fs.existsSync(docx)) return; // sample only exists in a working copy
  const html = await convertUpload('form.docx', fs.readFileSync(docx).toString('base64'));
  assert.match(html, /Consent to Take Part/);
  assert.doesNotMatch(html, /<script/i);
});
