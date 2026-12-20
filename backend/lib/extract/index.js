// The formats the app can show in-app, by extension: which viewer a file
// gets (lib/extract/views.js builds the models) and the MIME type its raw
// bytes are served as.

import path from 'node:path';

const FORMATS = {
  txt: 'text', md: 'text', csv: 'csv', json: 'json', xml: 'xml',
  pdf: 'pdf',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image',
  docx: 'docx', xlsx: 'xlsx', xlsm: 'xlsx', pptx: 'pptx',
  msg: 'mail', eml: 'mail',
  zip: 'zip',
};

const MIME = {
  txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', csv: 'text/csv; charset=utf-8',
  json: 'application/json', xml: 'application/xml', pdf: 'application/pdf',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  msg: 'application/vnd.ms-outlook', eml: 'message/rfc822', zip: 'application/zip',
};

function extOf(name) {
  return path.extname(String(name)).slice(1).toLowerCase();
}

/** The format family of a file name, or null for one we do not read. */
function formatOf(name) {
  return FORMATS[extOf(name)] ?? null;
}

function mimeOf(name) {
  return MIME[extOf(name)] ?? 'application/octet-stream';
}

export { formatOf, mimeOf };
