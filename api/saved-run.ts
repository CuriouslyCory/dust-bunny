import { sessionUser } from '../server/auth.js';
import { accountRuns } from '../server/accountRunsPostgres.js';
import { ensureSchema } from '../server/db.js';
import { errorResponse, HttpError, json, readJson } from '../server/http.js';
import { MAX_SAVED_RUN_BYTES, validateSavedRunClaim, validateSavedRunUpload } from '../src/shared/savedRun.js';

const MAX_CLAIM_BYTES = 2_048;

async function requireUser(request: Request): Promise<string> {
  const user = await sessionUser(request);
  if (!user) throw new HttpError(401, 'unauthorized', 'Sign in to keep a saved Run with your account.');
  return user.id;
}

const REFUSALS = {
  carried_on: 'This Run is held by another device.',
  run_ended: 'This Run has already ended.',
  newer_saved_run: 'A saved Run from a newer version of the game is stored; update to replace it.',
} as const;

async function get(request: Request): Promise<Response> {
  await ensureSchema();
  const userId = await requireUser(request);
  return json(200, { savedRun: await accountRuns.savedRun(userId) });
}

async function put(request: Request): Promise<Response> {
  await ensureSchema();
  const userId = await requireUser(request);
  const v = validateSavedRunUpload(await readJson(request, MAX_SAVED_RUN_BYTES));
  if (!v.ok) throw new HttpError(400, 'invalid', v.message, { field: v.field });
  const res = await accountRuns.store(userId, v.value);
  if (!res.ok) throw new HttpError(409, res.reason, REFUSALS[res.reason]);
  return json(200, { stored: true, replaced: res.replaced, credits: res.credits });
}

async function take(request: Request): Promise<Response> {
  await ensureSchema();
  const userId = await requireUser(request);
  const v = validateSavedRunClaim(await readJson(request, MAX_CLAIM_BYTES), true);
  if (!v.ok) throw new HttpError(400, 'invalid', v.message, { field: v.field });
  const { runKey, lease, newLease } = v.value;
  if (newLease === undefined) throw new HttpError(400, 'invalid', 'newLease must be a non-empty string.', { field: 'newLease' });
  const res = await accountRuns.take(userId, { runKey, lease, newLease });
  if (!res.ok) throw new HttpError(409, res.reason, REFUSALS[res.reason], res.savedRun ? { savedRun: res.savedRun } : {});
  return json(200, { taken: true, snapshot: res.snapshot, version: res.version });
}

async function end(request: Request): Promise<Response> {
  await ensureSchema();
  const userId = await requireUser(request);
  const v = validateSavedRunClaim(await readJson(request, MAX_CLAIM_BYTES), false);
  if (!v.ok) throw new HttpError(400, 'invalid', v.message, { field: v.field });
  const res = await accountRuns.end(userId, v.value);
  return json(200, { deleted: res.deleted, snapshot: res.snapshot });
}

export default {
  async fetch(request: Request): Promise<Response> {
    try {
      if (request.method === 'GET') return await get(request);
      if (request.method === 'PUT') return await put(request);
      if (request.method === 'POST') return await take(request);
      if (request.method === 'DELETE') return await end(request);
      return json(405, { error: 'method_not_allowed', message: 'Use GET, PUT, POST or DELETE.' }, { Allow: 'GET, PUT, POST, DELETE' });
    } catch (err) {
      return errorResponse(err, 'saved-run');
    }
  },
};
