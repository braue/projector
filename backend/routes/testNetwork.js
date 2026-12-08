// The test network: the last scan, a fresh scan, a device moved to a
// VLAN, a VLAN added / renamed / deleted, an RTAC's Eth_02 address, the bench device table
// (whole-list GET/PUT) and its RTACs written into AcRTAC's connection list,
// and an AcRTAC upload to / read from one bench RTAC
// (each a job). Under /rtac, one bench RTAC through its JSON API
// (services/rtac.js): overview, connections, network, tags (listed, followed
// over Server-Sent Events, written), watch lists, stored projects (upload
// from the tree or disk, activate / reload, delete, read the running one into AcRTAC)
// and firmware upgrades of one or several RTACs.

import { Router, uploads } from '../lib/router.js';

// Firmware images run to hundreds of MB; projects less, but not small.
const MAX_FILE_BYTES = 4 * 1024 * 1024 * 1024;
const HEARTBEAT_MS = 25_000;

function testNetworkRoutes(testNetwork, rtac = null, relay = null, remoteDesktop = null) {
  const router = Router();
  const upload = uploads({ disk: true, maxFileSize: MAX_FILE_BYTES, maxFiles: 1 });

  router.get('/', (_req, res) => {
    res.json(testNetwork.state());
  });

  router.post('/scan', async (_req, res) => {
    res.json(await testNetwork.scan());
  });

  router.get('/switches', async (_req, res) => {
    res.json({ switches: await testNetwork.switches() });
  });

  router.put('/switches', async (req, res) => {
    res.json({ switches: await testNetwork.saveSwitches(req.body?.switches, req.body?.moved) });
  });

  router.post('/move', async (req, res) => {
    res.json(await testNetwork.move(req.body ?? {}));
  });

  router.post('/vlan', async (req, res) => {
    res.json(await testNetwork.editVlan(req.body ?? {}));
  });

  router.post('/eth02', async (req, res) => {
    res.json(await testNetwork.setEth02(req.body ?? {}));
  });

  router.get('/interfaces', async (req, res) => {
    res.json(await testNetwork.interfaces(req.query.device));
  });

  router.post('/ip', async (req, res) => {
    res.json(await testNetwork.setIp(req.body ?? {}));
  });

  // Open Remote Desktop on a bench PC.
  router.post('/rdp', async (req, res) => {
    if (!remoteDesktop) return res.status(404).json({ error: 'Remote Desktop is not available' });
    return res.json(await remoteDesktop.open(req.body?.device));
  });

  router.get('/devices', async (_req, res) => {
    res.json({ devices: await testNetwork.devices() });
  });

  router.put('/devices', async (req, res) => {
    res.json({ devices: await testNetwork.saveDevices(req.body?.devices) });
  });

  router.post('/acrtac-connections', async (_req, res) => {
    res.json(await testNetwork.writeAcrtacConnections());
  });

  if (rtac) router.use('/rtac', rtacRoutes(rtac, upload));
  if (relay) router.use('/relay', relayRoutes(relay));

  return router;
}

function rtacRoutes(rtac, upload) {
  const router = Router();

  router.get('/watch-lists', async (req, res) => {
    res.json(await rtac.watchList(req.query.project));
  });
  router.put('/watch-lists', async (req, res) => {
    res.json(await rtac.saveWatchList(req.body?.project, req.body?.tags));
  });

  router.post('/upload', async (req, res) => {
    res.status(202).json(await rtac.upload(req.body ?? {}));
  });
  router.post('/upload-file', upload.single('file'), async (req, res) => {
    res.status(202).json(await rtac.upload(req.body ?? {}, req.file ?? null));
  });
  router.post('/command', async (req, res) => {
    res.status(202).json(await rtac.command(req.body ?? {}));
  });
  router.post('/upload-database', async (req, res) => {
    res.status(202).json(await rtac.uploadDatabase(req.body ?? {}));
  });
  router.post('/read', async (req, res) => {
    res.status(202).json(await rtac.read(req.body ?? {}));
  });
  router.post('/reboot', async (req, res) => {
    res.status(202).json(await rtac.reboot(req.body ?? {}));
  });
  router.post('/firmware', async (req, res) => {
    res.status(202).json(await rtac.firmware(req.body ?? {}));
  });
  router.post('/firmware-file', upload.single('file'), async (req, res) => {
    res.status(202).json(await rtac.firmware(req.body ?? {}, req.file ?? null));
  });
  router.get('/firmware-releases', async (req, res) => {
    res.json(await rtac.releases());
  });

  router.get('/:device/overview', async (req, res) => {
    res.json(await rtac.overview(req.params.device));
  });
  router.get('/:device/connections', async (req, res) => {
    res.json(await rtac.connections(req.params.device));
  });
  router.get('/:device/network', async (req, res) => {
    res.json(await rtac.network(req.params.device));
  });
  router.get('/:device/tags', async (req, res) => {
    res.json(await rtac.symbols(req.params.device, req.query.filter));
  });
  router.put('/:device/tags', async (req, res) => {
    res.json(await rtac.writeSymbol(req.params.device, req.body ?? {}));
  });
  router.get('/:device/projects', async (req, res) => {
    res.json(await rtac.projectFiles(req.params.device));
  });
  router.delete('/:device/projects', async (req, res) => {
    res.json(await rtac.deleteProject(req.params.device, req.query.file));
  });

  // Live tag values: `values` events [{name, value}], `problem` events
  // {message} while the RTAC can't be read. Names ride as repeated `name`.
  router.get('/:device/tags/watch', async (req, res) => {
    const names = [].concat(req.query.name ?? []);
    const controller = new AbortController();
    let headed = false;
    const send = (event, data) => {
      if (!headed) {
        res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.flushHeaders();
        res.write('retry: 3000\n\n');
        headed = true;
      }
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    req.on('close', () => controller.abort());
    const beat = setInterval(() => headed && res.write(': beat\n\n'), HEARTBEAT_MS);
    send('open', { names });
    try {
      await rtac.watch(req.params.device, names, {
        onValues: (values) => send('values', values),
        onError: (message) => send('problem', { message }),
        signal: controller.signal,
      });
    } catch (err) {
      if (!controller.signal.aborted) send('problem', { message: err?.message ?? String(err), fatal: true });
    } finally {
      clearInterval(beat);
      res.end();
    }
  });

  return router;
}

function relayRoutes(relay) {
  const router = Router();
  router.post('/event', async (req, res) => {
    res.status(202).json(await relay.event(req.body ?? {}));
  });
  router.get('/:device/overview', async (req, res) => {
    res.json(await relay.overview(req.params.device));
  });
  router.get('/:device/read/:what', async (req, res) => {
    res.json(await relay.read(req.params.device, req.params.what));
  });
  router.post('/:device/command', async (req, res) => {
    res.json(await relay.command(req.params.device, req.body?.command, req.body?.answer === true));
  });
  router.get('/:device/settings', async (req, res) => {
    res.json(await relay.settings(req.params.device, req.query.class ?? ''));
  });
  router.get('/:device/summary', async (req, res) => {
    res.json({ summary: await relay.savedSummary(req.params.device) });
  });
  router.post('/:device/summary', async (req, res) => {
    res.json(await relay.summary(req.params.device));
  });
  return router;
}

export { testNetworkRoutes };
