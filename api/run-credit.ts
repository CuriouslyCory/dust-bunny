import { sessionUser } from '../server/auth.js';
import { accountRuns } from '../server/accountRunsPostgres.js';
import { ensureSchema } from '../server/db.js';
import { errorResponse, HttpError, json, readJson } from '../server/http.js';
import { MAX_RUN_CREDIT_BYTES, RUN_CREDIT_LIST_LIMIT, RUN_CREDIT_LIST_MAX, validateRunCreditClaim } from '../src/shared/runCredit.js';

async function requireUser(request: Request): Promise<string> {
  const user = await sessionUser(request);
  if (!user) throw new HttpError(401, 'unauthorized', 'Sign in to credit a Run to your account.');
  return user.id;
}

async function list(request: Request): Promise<Response> {
  await ensureSchema();
  const userId = await requireUser(request);
  const raw = Number(new URL(request.url).searchParams.get('limit') ?? RUN_CREDIT_LIST_LIMIT);
  const limit = Number.isInteger(raw) && raw >= 1 ? Math.min(raw, RUN_CREDIT_LIST_MAX) : RUN_CREDIT_LIST_LIMIT;
  return json(200, { credits: await accountRuns.credits(userId, limit) });
}

async function claim(request: Request): Promise<Response> {
  await ensureSchema();
  const userId = await requireUser(request);
  const v = validateRunCreditClaim(await readJson(request, MAX_RUN_CREDIT_BYTES));
  if (!v.ok) throw new HttpError(400, 'invalid', v.message, { field: v.field });
  const res = await accountRuns.claim(userId, v.value);
  if (res.ok) return json(200, { credit: res.credit, created: res.created });
  if (res.reason === 'rate_limited') {
    const retry = res.retryAfterSec;
    throw new HttpError(429, 'rate_limited', 'Too many Runs credited recently; try again later.', { retryAfterSec: retry }, { 'Retry-After': String(retry) });
  }
  if (res.reason === 'run_ended') throw new HttpError(409, 'run_ended', 'This Run has already ended.');
  throw new HttpError(409, 'carried_on', 'This Run is held by another device.');
}

export default {
  async fetch(request: Request): Promise<Response> {
    try {
      if (request.method === 'GET') return await list(request);
      if (request.method === 'POST') return await claim(request);
      return json(405, { error: 'method_not_allowed', message: 'Use GET or POST.' }, { Allow: 'GET, POST' });
    } catch (err) {
      return errorResponse(err, 'run-credit');
    }
  },
};
