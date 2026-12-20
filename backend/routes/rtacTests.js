// RTAC testing (services/rtacTests.js): a plan's summary for its view, and
// the two actions — build test inputs, and run a plan (loading its test copy
// first when needed). A run answers at once with the job that does the work.

import { Router } from '../lib/router.js';
import { httpError } from '../lib/http.js';

function rtacTestRoutes(tests) {
  const router = Router();
  const project = (req) => {
    const name = String(req.body?.project ?? req.query?.project ?? '').trim();
    if (!name) throw httpError(400, 'project is required');
    return name;
  };

  router.get('/plan', async (req, res) => {
    const { plan } = await tests.readPlan(project(req), req.query.path);
    res.json({ title: plan.title, device: plan.device, rtac: plan.rtac, tests: plan.tests.length });
  });

  router.post('/inputs', async (req, res) => {
    res.json(await tests.testInputs(project(req), req.body ?? {}));
  });

  router.post('/run', async (req, res) => {
    res.status(202).json(await tests.run(project(req), req.body ?? {}));
  });

  return router;
}

export { rtacTestRoutes };
