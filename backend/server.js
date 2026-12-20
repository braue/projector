// projector backend — a versioned project file tree for substation settings,
// plus the tools and reference library around it.
//
// Loopback-only HTTP app on node:http (lib/router.js). Two ways in:
//
//   - DEVELOPMENT: `npm run dev` runs index.js, the Vite dev server serves the
//     UI on its own port and proxies /api here.
//   - PACKAGED: electron/main.js forks electron/backendHost.js as a utility
//     process, which calls startServer(); main points a window at the URL.
//     There is no proxy then — this server also serves the built frontend,
//     so the UI and the API share one origin.
//
// State is a data directory of self-contained projects (each one versioned
// file tree of artifacts, documents, and notes) plus a few machine-global
// stores (todos, settings), the AcRTAC catalog and the SEL document
// library. The data directory is a parameter because the packaged app must
// write under the user's profile, not into Program Files.

import { readFileSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAcRtacClient } from './lib/acrtac/pythonClient.js';
import { EventHub } from './lib/events.js';
import { Router, createServer, serveStatic } from './lib/router.js';
import { DEFAULT_SEL_ROOT, INDEX_FILENAME } from './lib/selPaths.js';
import { acrtacRoutes } from './routes/acrtac.js';
import { agentRoutes } from './routes/agent.js';
import { eventRoutes, jobRoutes } from './routes/jobs.js';
import { projectRoutes } from './routes/projects.js';
import { selRoutes } from './routes/sel.js';
import { settingsRoutes } from './routes/settings.js';
import { testNetworkRoutes } from './routes/testNetwork.js';
import { rtacTestRoutes } from './routes/rtacTests.js';
import { todoRoutes } from './routes/todos.js';
import { toolsRoutes } from './routes/tools.js';
import { AgentService } from './services/agent.js';
import { AgentKit } from './services/agentKit.js';
import { JobRegistry } from './services/jobs.js';
import { ProjectsService } from './services/projects.js';
import { RtacCatalog } from './services/rtacCatalog.js';
import { SelFullText } from './services/selFullText.js';
import { SelLibrary } from './services/selLibrary.js';
import { SettingsService } from './services/settings.js';
import { RemoteDesktopService } from './services/remoteDesktop.js';
import { RelayService } from './services/relay.js';
import { RtacService } from './services/rtac.js';
import { RtacTestService } from './services/rtacTests.js';
import { TestNetworkService } from './services/testNetwork.js';
import { TodosService } from './services/todos.js';
import { createTools } from './services/tools/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Where projects live when nobody says otherwise (the dev-server layout). */
const DEFAULT_DATA_DIR = path.join(HERE, 'data');

/**
 * The full-text index when running from source: the repo root, where
 * `npm run sel:index` writes it. The packaged app passes its own path —
 * resources/, where the installer put the same file.
 */
const DEFAULT_SEL_INDEX = path.join(HERE, '..', INDEX_FILENAME);

/**
 * The app version, so the UI can show what is running — the first question
 * to ask anyone reporting a problem, and the only way to tell at a glance
 * whether an upgrade took. Electron passes its own (authoritative); this
 * fallback covers running from source.
 */
function readVersion() {
  try {
    return JSON.parse(readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

/**
 * Start the app on the loopback interface.
 *
 * @param {object} [options]
 * @param {number} [options.port]      0 asks the OS for a free one — what the
 *                                     packaged app wants, since 3003 may be
 *                                     taken by anything.
 * @param {string} [options.dataDir]   project store.
 * @param {string|null} [options.staticDir] built frontend to serve at /, or
 *                                     null to run API-only behind Vite.
 * @param {string} [options.version]   shown in the UI; Electron passes its own.
 * @param {string} [options.selIndex]  the SEL full-text index. The packaged
 *                                     app passes the copy the installer put in
 *                                     resources/; from source this defaults to
 *                                     the repo root.
 * @param {string} [options.nodeExe]   what runs the agent kit's script
 *                                     (services/agentKit.js): Electron passes
 *                                     its own executable; from source, node.
 * @param {(line: string) => void} [options.log]
 * @returns {Promise<{url: string, port: number, close: () => Promise<void>}>}
 */
export async function startServer(options = {}) {
  const {
    port = Number(process.env.PROJECTOR_API_PORT ?? process.env.PORT ?? 3003),
    dataDir = process.env.PROJECTOR_DATA ?? DEFAULT_DATA_DIR,
    staticDir = null,
    version = readVersion(),
    selIndex = DEFAULT_SEL_INDEX,
    nodeExe = process.execPath,
    log = console.log,
  } = options;

  // The SEL PDF library — this machine's own folder rather than project state;
  // override with SEL_LIBRARY if it lives somewhere else.
  const selRoot = process.env.SEL_LIBRARY ?? DEFAULT_SEL_ROOT;

  // DRAFT: canned network + AcRTAC for building the Test page away from the bench.
  const demo = process.env.PROJECTOR_TEST_NETWORK_DEMO ? await import('./services/testNetworkDemo.js') : null;
  const catalog = new RtacCatalog({ client: demo?.demoCatalogClient ?? createAcRtacClient() });
  const selLibrary = new SelLibrary({ root: selRoot });
  const selText = new SelFullText();
  selText.open(selIndex);
  // Background work and change notices are machine-global: one job registry
  // for everything slow, one event stream to the window. Todos sit at the
  // top of the data directory rather than inside a project.
  const events = new EventHub();
  const jobs = new JobRegistry({ events });
  const todos = new TodosService({ file: path.join(dataDir, 'todos.json'), events });
  const projects = new ProjectsService({ dataDir, catalog, jobs, events, todos });
  await projects.init();
  // The Copilot agent: its runtime starts on first use, not here.
  // DRAFT: PROJECTOR_AGENT_DEMO=1 plays a scripted agent (no sign-in needed).
  const agentDemo = process.env.PROJECTOR_AGENT_DEMO ? await import('./services/agentDemo.js') : null;
  const agent = new AgentService({
    projects, events, log, selText,
    ...(agentDemo ? { loadSdk: async () => agentDemo.demoAgentSdk } : {}),
  });
  projects.onRelease = (name) => agent.forget(name);
  const settings = new SettingsService({ dataDir });
  const testNetwork = new TestNetworkService({
    dataDir, events, settings,
    bridge: demo?.demoBridge ?? null,
  });
  await testNetwork.init();
  const tools = await createTools({ dataDir, jobs, catalog, settings });
  const rtac = new RtacService({
    dataDir, jobs, events, testNetwork, projects,
    workspace: tools.workspace,
    client: demo?.demoRtacClient ?? null,
    acrtac: demo?.demoAcrtac ?? null,
    catalog,
  });
  const relay = new RelayService({
    dataDir, testNetwork, jobs,
    workspace: tools.workspace,
    client: demo?.demoRelayClient ?? null,
  });
  const remoteDesktop = new RemoteDesktopService({
    testNetwork,
    ...(demo ? { launch: demo.demoRdpLaunch, check: demo.demoRdpCheck } : {}),
  });
  testNetwork.relays = relay;
  testNetwork.pcs = remoteDesktop;
  testNetwork.rtacs = rtac;
  // RTAC testing: plans run on bench RTACs, for the window and Copilot.
  const rtacTests = new RtacTestService({ projects, rtac, jobs, dataDir, acrtac: demo ? demo.demoAcrtacImporter(jobs) : tools.acrtac });
  agent.rtacTests = rtacTests;
  agent.testNetwork = testNetwork;
  // The same tools for a Copilot agent outside Projector (the Copilot app on
  // a project's files/ folder): a .github kit in every project.
  const agentKit = new AgentKit({ agent, projects, nodeExe, log });
  projects.onReady = (name) => agentKit.write(name);

  // The database list can take a while (it spawns the Python bridge) and the
  // server is useful without it — projects on disk are fully browsable — so
  // refresh it in the background rather than blocking listen(). The packaged
  // app ships without Python at all, which lands here every time.
  catalog.refresh().then((listError) => {
    if (listError) log(`AcRTAC database unavailable: ${listError}`);
  });

  const textStatus = selText.status();
  if (textStatus.available) {
    log(`SEL full text: ${textStatus.pages} pages from ${textStatus.documents} documents (${textStatus.sizeMb} MB)`);
  } else if (textStatus.error) {
    log(`SEL full-text index unusable: ${textStatus.error}`);
  } else {
    // Different advice depending on who is reading: a packaged install has no
    // npm scripts, and its index should have shipped with it.
    log(selIndex === DEFAULT_SEL_INDEX
      ? `No SEL full-text index at ${selIndex}; run \`npm run sel:index\` to build one.`
      : `No SEL full-text index — none shipped at ${selIndex}.`);
  }

  const app = Router();
  // No CORS, on purpose: the window is served from this same origin (Vite
  // proxies /api in dev), and allowing other origins would let any web page
  // open in a browser on this machine read the local API.

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, version });
  });
  app.use('/api/events', eventRoutes(events, jobs));
  app.use('/api/jobs', jobRoutes(jobs));
  app.use('/api/acrtac', acrtacRoutes(catalog));
  app.use('/api/agent', agentRoutes(agent));
  app.use('/api/projects', projectRoutes(projects));
  app.use('/api/sel', selRoutes(selLibrary, selText));
  app.use('/api/todos', todoRoutes(todos));
  app.use('/api/settings', settingsRoutes(settings));
  app.use('/api/test-network', testNetworkRoutes(testNetwork, rtac, relay, remoteDesktop));
  app.use('/api/rtac-tests', rtacTestRoutes(rtacTests));
  app.use('/api/tools', toolsRoutes(tools, projects));

  // The API always speaks JSON, including for failures the routers never see.
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'no such endpoint' });
  });

  // Packaged mode: serve the built UI from this same origin. The SPA has no
  // router, so the index fallback is only there to survive a manual reload on
  // a deep URL.
  const fallback = staticDir
    ? async (req, res) => {
      if (!(await serveStatic(staticDir, req, res))) await res.sendFile(path.join(staticDir, 'index.html'));
    }
    : null;

  const server = await new Promise((resolve, reject) => {
    const s = createServer(app, { fallback }).listen(port, '127.0.0.1');
    s.once('listening', () => resolve(s));
    s.once('error', reject);
  });

  const actual = server.address().port;
  // Where the agent kit's script finds this backend (its port changes with
  // every start of the packaged app). Then refresh every project's kit.
  const apiFile = path.join(dataDir, 'api.json');
  await writeFile(apiFile, `${JSON.stringify({ port: actual, pid: process.pid, version })}\n`)
    .catch((err) => log(`could not write ${apiFile}: ${err?.message ?? err}`));
  agentKit.writeAll();
  return {
    port: actual,
    url: `http://127.0.0.1:${actual}`,
    /**
     * Shut down without hanging. `server.close()` alone waits for existing
     * connections to end, and the UI holds keep-alive sockets — which is
     * enough to stop the app from ever quitting, and to leave an installer
     * that is waiting for it to exit stuck forever. Drop the sockets, and
     * give up after a moment regardless.
     */
    close: () =>
      new Promise((resolve) => {
        rm(apiFile, { force: true }).catch(() => {});
        tools.terminal.closeAll();
        agent.close();
        relay.closeAll();
        events.closeAll();
        projects.close();
        const done = setTimeout(resolve, 2000);
        server.close(() => {
          clearTimeout(done);
          resolve();
        });
        server.closeAllConnections?.();
      }),
  };
}
