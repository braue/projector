// PDF text: the text layer PDFium reads, page by page. A scanned page has
// none and comes back empty — scans are not read (there is no OCR).

import { pdfium } from '../pdfium.js';
import { flatten } from './text.js';

/** Every page's text layer, whitespace collapsed. Returns { pages: string[] }. */
async function pdfPages(bytes) {
  const library = await pdfium();
  const document = await library.loadDocument(Buffer.from(bytes));
  try {
    const pages = [];
    for (const page of document.pages()) pages.push(flatten(page.getText()));
    return { pages };
  } finally {
    document.destroy();
  }
}

export { pdfPages };
