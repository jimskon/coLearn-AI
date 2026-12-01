'use strict';

// Consent-form templates: converting an uploaded document to HTML, making it
// safe to print, and filling in one copy per student.

const { JSDOM } = require('jsdom');

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const PLACEHOLDER = /\{\{\s*(student_name|study_id|course)\s*\}\}/g;
const REMOVE_TAGS = 'script, iframe, frame, frameset, object, embed, link, meta, base, form, button, textarea, select, noscript, template';
const URL_ATTRS = ['href', 'src', 'xlink:href', 'action', 'formaction', 'poster'];

class ConsentTemplateError extends Error {}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Keeps the document's body content; drops scripts, embeds, event handlers, and javascript: links. */
function sanitizeHtml(html) {
  const dom = new JSDOM(`<!doctype html><body>${String(html || '')}</body>`);
  const { document } = dom.window;
  document.querySelectorAll(REMOVE_TAGS).forEach((el) => el.remove());
  for (const el of document.body.querySelectorAll('*')) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      const value = attr.value.trim().toLowerCase();
      if (name.startsWith('on')) el.removeAttribute(attr.name);
      else if (URL_ATTRS.includes(name) && !(value.startsWith('http') || value.startsWith('#') || value.startsWith('data:image/'))) {
        el.removeAttribute(attr.name);
      }
    }
  }
  // <style> in the uploaded document is kept, but only from the body.
  return document.body.innerHTML.trim();
}

function textToHtml(text, { markdown = false } = {}) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const heading = markdown && /^(#{1,3})\s+(.*)$/s.exec(block);
      if (heading) {
        const level = heading[1].length;
        return `<h${level}>${escapeHtml(heading[2])}</h${level}>`;
      }
      return `<p>${escapeHtml(block).replace(/\n/g, '<br>')}</p>`;
    })
    .join('\n');
}

function extensionOf(filename) {
  const m = /\.([a-z0-9]+)$/i.exec(String(filename || ''));
  return m ? m[1].toLowerCase() : '';
}

/** Uploaded file (base64) -> sanitized HTML. Accepts .docx, .html/.htm, .md, .txt. */
async function convertUpload(filename, base64) {
  const buffer = Buffer.from(String(base64 || ''), 'base64');
  if (!buffer.length) throw new ConsentTemplateError('The uploaded file is empty.');
  if (buffer.length > MAX_UPLOAD_BYTES) throw new ConsentTemplateError('The file is larger than 5 MB.');
  const ext = extensionOf(filename);
  let html;
  if (ext === 'docx') {
    const mammoth = require('mammoth');
    try {
      ({ value: html } = await mammoth.convertToHtml({ buffer }));
    } catch {
      throw new ConsentTemplateError('Could not read this Word file. Save it as .docx and try again.');
    }
  } else if (ext === 'html' || ext === 'htm') {
    html = buffer.toString('utf8');
  } else if (ext === 'md' || ext === 'txt') {
    html = textToHtml(buffer.toString('utf8'), { markdown: ext === 'md' });
  } else {
    throw new ConsentTemplateError('Upload a .docx, .html, .md, or .txt file.');
  }
  const clean = sanitizeHtml(html);
  if (!clean.replace(/<[^>]*>/g, '').trim()) throw new ConsentTemplateError('The uploaded file has no text.');
  return clean;
}

function hasStudyIdPlaceholder(html) {
  return /\{\{\s*study_id\s*\}\}/.test(String(html || ''));
}

/**
 * One student's form. Values are HTML-escaped. A template without
 * {{study_id}} gets a name and study ID line added at the top.
 */
function fillTemplate(html, { studentName, studyId, course }) {
  const values = { student_name: studentName, study_id: studyId, course };
  let body = String(html || '');
  if (!hasStudyIdPlaceholder(body)) {
    body = '<p class="consent-ids"><strong>Student:</strong> {{student_name}} &nbsp;·&nbsp; <strong>Study ID:</strong> {{study_id}} &nbsp;·&nbsp; {{course}}</p>\n' + body;
  }
  return body.replace(PLACEHOLDER, (_, key) => escapeHtml(values[key]));
}

module.exports = {
  ConsentTemplateError,
  MAX_UPLOAD_BYTES,
  convertUpload,
  sanitizeHtml,
  textToHtml,
  fillTemplate,
  hasStudyIdPlaceholder,
  escapeHtml,
};
