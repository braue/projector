// The Copilot agent (services/agent.js):
//
//   GET    /api/agent/status                      signed in? { available, authenticated, login, message }
//   GET    /api/agent/models                      { models: [{ id, label }] }
//   GET    /api/agent/statuses                    { statuses: { project: status } }
//   GET    /api/agent/chats/:project              the chat { status, model, title, items }
//   POST   /api/agent/chats/:project/messages     { text, model?, allowAll? } → 202
//   POST   /api/agent/chats/:project/allow-all    { on } approve everything without asking
//   POST   /api/agent/chats/:project/abort        stop the current turn
//   POST   /api/agent/chats/:project/permissions/:requestId   { decision: once | session | deny }
//   DELETE /api/agent/chats/:project              start a new chat
//   POST   /api/agent/tools/:project/:tool        args → { text }: one tool for an
//          agent outside Projector (the project's .github kit, services/agentKit.js)
//
// Everything after a send arrives as `agent` events on /api/events.

import { Router } from '../lib/router.js';

function agentRoutes(agent) {
  const router = Router();

  router.get('/status', async (_req, res) => {
    res.json(await agent.status());
  });

  router.get('/models', async (_req, res) => {
    res.json({ models: await agent.models() });
  });

  router.get('/statuses', (_req, res) => {
    res.json({ statuses: agent.statuses() });
  });

  router.get('/chats/:project', (req, res) => {
    res.json(agent.snapshot(req.params.project));
  });

  router.post('/chats/:project/messages', async (req, res) => {
    const { text, model, allowAll } = req.body ?? {};
    await agent.send(req.params.project, {
      text,
      model: typeof model === 'string' && model ? model : null,
      ...(typeof allowAll === 'boolean' ? { allowAll } : {}),
    });
    res.status(202).json({ ok: true });
  });

  router.post('/chats/:project/allow-all', async (req, res) => {
    agent.setAllowAll(req.params.project, req.body?.on === true);
    res.json({ ok: true });
  });

  router.post('/chats/:project/abort', async (req, res) => {
    await agent.abort(req.params.project);
    res.json({ ok: true });
  });

  router.post('/chats/:project/permissions/:requestId', (req, res) => {
    const decision = req.body?.decision;
    agent.decide(req.params.project, req.params.requestId,
      decision === 'once' || decision === 'session' ? decision : 'deny');
    res.json({ ok: true });
  });

  router.delete('/chats/:project', async (req, res) => {
    await agent.reset(req.params.project);
    res.json({ ok: true });
  });

  router.post('/tools/:project/:tool', async (req, res) => {
    res.json({ text: await agent.runTool(req.params.project, req.params.tool, req.body ?? {}) });
  });

  return router;
}

export { agentRoutes };
