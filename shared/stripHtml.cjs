'use strict';

// Removes HTML markup from text before it goes into an AI prompt, while
// keeping everything else. Only real HTML tag names count as tags, so code and
// math that use angle brackets survive: pair<string, int>, vector<int>,
// #include <iostream>, x < y > z. An earlier pattern removed any <word...>,
// which turned pair<string, int> into "pair" and hid it from the grader.
const HTML_TAG_NAMES = [
  'a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'code', 'col', 'colgroup',
  'dd', 'del', 'details', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure',
  'font', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'ins', 'kbd',
  'label', 'li', 'mark', 'ol', 'p', 'pre', 'q', 's', 'samp', 'section', 'small',
  'span', 'strike', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td',
  'tfoot', 'th', 'thead', 'tr', 'tt', 'u', 'ul', 'var',
];

// <tag>, </tag>, <tag/>, or <tag attr="...">: the name must be followed by
// whitespace, a slash, or the closing >, so <s, t> or <iostream> are not tags.
const HTML_TAG = new RegExp(`</?(?:${HTML_TAG_NAMES.join('|')})(?=[\\s/>])[^<>]*>`, 'gi');
const BR_TAG = /<br\s*\/?>/gi;
const SCRIPT_OR_STYLE = /<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi;
const HTML_COMMENT = /<!--[\s\S]*?-->/g;

function stripHtml(s = '') {
  return String(s ?? '')
    .replace(SCRIPT_OR_STYLE, '')
    .replace(HTML_COMMENT, '')
    .replace(BR_TAG, '\n')
    .replace(HTML_TAG, '');
}

module.exports = { stripHtml };
