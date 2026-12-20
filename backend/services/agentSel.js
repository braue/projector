// The SEL documentation library, handed to the Copilot agent.
//
// The library is the same full-text index Atlas searches (services/
// selFullText.js): every public SEL document, one row per PDF page, ranked.
// The agent gets it as three read-only tools that run HERE, in the backend,
// against that index — not as files on disk. That way it costs no disk
// access, no permission cards and no shell, works wherever the installer
// put the index, and a search returns a few ranked page snippets instead of
// the megabytes a grep over 1,700 documents would.
//
//   sel_docs_search  ranked pages for a question or term, grouped by type
//   sel_docs_find    documents by name or title ("487E instruction manual")
//   sel_docs_read    the text of particular pages, to quote and cite
//
// With no index (a build without it, a broken file) the agent simply does
// not get the tools or the instructions; nothing else changes.

/** Pages one read may return, and the text cap across them. */
const MAX_READ_PAGES = 6;
const MAX_READ_CHARS = 40_000;
/** Hits one search may list per document type. */
const MAX_HITS_PER_TYPE = 6;

/** "Title (path)" — the title when the index derived one. */
function label(hit) {
  return hit.title ? `${hit.title} — ${hit.path}` : hit.path;
}

/** What the agent is told, appended to its standing instructions. */
function selInstructions(status) {
  const types = status.folders.map((f) => f.folder).join(', ');
  return `
SEL documentation library: you have the complete public SEL (Schweitzer Engineering Laboratories) documentation — ${status.documents.toLocaleString('en-US')} documents, ${status.pages.toLocaleString('en-US')} pages (${types}) — through the sel_docs_search, sel_docs_find and sel_docs_read tools.
- Whenever a question or task touches SEL products — relay and RTAC settings, Relay Word bits, SELOGIC, protection elements, communications protocols, wiring, ordering, firmware — look it up instead of answering from memory: search, then read the pages you rely on.
- Cite what you used as document title and page (for example: SEL-487E Instruction Manual, page 412). Page numbers are PDF pages.
- The library is not in the project folder and not on disk for you; use only these tools for it.`;
}

/**
 * The agent's tools over `selText`, or [] when there is no index. Plain
 * objects in the SDK's Tool shape; the handlers return text for the model.
 */
function selTools(selText) {
  const status = selText?.status();
  if (!status?.available) return [];
  const folders = status.folders.map((f) => f.folder);

  const search = {
    name: 'sel_docs_search',
    description:
      'Search the full text of the public SEL documentation library (instruction manuals, application guides, data sheets, ' +
      'application notes, instruction sheets, ordering information). Returns the best-matching pages with a snippet each, ' +
      'grouped by document type. Use specific terms: setting names, Relay Word bits, element numbers, model numbers. ' +
      'Put exact phrases in double quotes.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words or "quoted phrases" to find, e.g. "87R" restrained differential SEL-487E' },
        type: { type: 'string', enum: folders, description: 'Only this document type (optional)' },
      },
      required: ['query'],
    },
    skipPermission: true,
    defer: 'never',
    handler: async ({ query, type }) => {
      // Instruction manuals are searched by NAME when scoped to them alone
      // (Atlas's rule for its own box); the agent wants their text.
      const result = selText.search(String(query ?? ''), type && type !== 'Instruction Manuals' ? { folder: type } : {});
      if (result.error) return `The search could not run: ${result.error}`;
      let groups = result.groups;
      if (type === 'Instruction Manuals') groups = groups.filter((g) => g.folder === type);
      if (!groups.length) return `No pages match ${JSON.stringify(query)}. Try fewer or different words, or sel_docs_find for a document by name.`;
      const lines = [`Pages matching ${JSON.stringify(query)}, best first within each document type:`];
      for (const group of groups) {
        lines.push('', `## ${group.label}`);
        for (const hit of group.hits.slice(0, MAX_HITS_PER_TYPE)) {
          lines.push(`- ${label(hit)}, page ${hit.page}`);
          if (hit.snippet) lines.push(`  ${hit.snippet}`);
        }
      }
      lines.push('', 'Read a page with sel_docs_read before relying on it.');
      return lines.join('\n');
    },
  };

  const find = {
    name: 'sel_docs_find',
    description:
      'Find SEL documents by file name or title, e.g. "487E instruction manual", "RTAC", "AG2014-12". ' +
      'Returns each document\'s path (for sel_docs_read), title, type and page count.',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Model number, document number or title words' } },
      required: ['name'],
    },
    skipPermission: true,
    defer: 'never',
    handler: async ({ name }) => {
      const hits = selText.findDocuments(String(name ?? ''));
      if (!hits.length) return `No document's name or title matches ${JSON.stringify(name)}. Try sel_docs_search for the words instead.`;
      return [
        `Documents matching ${JSON.stringify(name)}:`,
        ...hits.map((h) => `- ${label(h)} (${h.folder}, ${h.pages} pages)`),
      ].join('\n');
    },
  };

  const read = {
    name: 'sel_docs_read',
    description:
      `Read pages of one SEL document as text. Give the path exactly as sel_docs_search or sel_docs_find returned it, ` +
      `the first page, and how many pages (1-${MAX_READ_PAGES}). Page numbers are PDF pages.`,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Document path, e.g. "Instruction Manuals/487E_IM_20240405.pdf"' },
        page: { type: 'integer', minimum: 1, description: 'First page to read' },
        count: { type: 'integer', minimum: 1, maximum: MAX_READ_PAGES, description: 'Pages to read (default 2)' },
      },
      required: ['path', 'page'],
    },
    skipPermission: true,
    defer: 'never',
    handler: async ({ path: docPath, page, count }) => {
      const n = Math.min(MAX_READ_PAGES, Math.max(1, Number(count) || 2));
      const doc = selText.readPages(String(docPath ?? ''), page, n);
      if (!doc) return `No document at ${JSON.stringify(docPath)}. Use the exact path from sel_docs_search or sel_docs_find.`;
      if (!doc.pages.length) return `${label(doc)} has no text on pages ${page}-${Number(page) + n - 1} (blank, a scan, or past the end).`;
      const out = [`${label(doc)}`];
      let used = 0;
      for (const p of doc.pages) {
        const room = MAX_READ_CHARS - used;
        if (room <= 0) {
          out.push(`\n[stopped before page ${p.page}: too much text for one read; read it on its own]`);
          break;
        }
        const text = p.text.length > room ? `${p.text.slice(0, room)}\n[page cut short]` : p.text;
        used += text.length;
        out.push(`\n<<< page ${p.page} >>>\n${text}`);
      }
      return out.join('\n');
    },
  };

  return [search, find, read];
}

export { selInstructions, selTools, MAX_READ_PAGES };
