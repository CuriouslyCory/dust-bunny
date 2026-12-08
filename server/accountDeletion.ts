import { APIError } from 'better-auth/api';
import { DELETE_ACCOUNT_USER_HEADER } from '../src/shared/account.js';
import { FALLBACK_NAME } from '../src/shared/leaderboard.js';
import { transaction } from './db.js';

export const DELETED_ACCOUNT_NAME = FALLBACK_NAME;

export async function beforeDeleteAccount(user: { id: string }, request?: Request): Promise<void> {
  if (request?.headers.get(DELETE_ACCOUNT_USER_HEADER) !== user.id) {
    throw new APIError('CONFLICT', { code: 'ACCOUNT_CHANGED', message: 'You are signed in to a different account now. Nothing was deleted.' });
  }
  await deleteAccount(user.id);
}

export async function deleteAccount(userId: string): Promise<void> {
  await transaction(async (q) => {
    const [user] = await q<{ id: string }>('SELECT "id" FROM "user" WHERE "id" = $1 FOR UPDATE', [userId]);
    if (!user) return;
    await q(
      `DELETE FROM leaderboard_scores WHERE user_id = $1 AND id NOT IN (
         SELECT DISTINCT ON (character) id FROM leaderboard_scores WHERE user_id = $1 ORDER BY character, score DESC, id ASC)`,
      [userId],
    );
    await q(
      `DELETE FROM area_scores WHERE user_id = $1 AND id NOT IN (
         SELECT DISTINCT ON (area, character) id FROM area_scores WHERE user_id = $1 ORDER BY area, character, score DESC, id ASC)`,
      [userId],
    );
    for (const table of ['leaderboard_scores', 'area_scores']) {
      await q(`UPDATE ${table} SET user_id = NULL, name = $2, ip_hash = NULL WHERE user_id = $1`, [userId, DELETED_ACCOUNT_NAME]);
    }
    await q('DELETE FROM "user" WHERE "id" = $1', [userId]);
  });
}
