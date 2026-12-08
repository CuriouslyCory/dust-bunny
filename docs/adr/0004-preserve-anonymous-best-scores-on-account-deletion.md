---
status: accepted
---

# Account deletion preserves a player's best scores anonymously

The leaderboard shows one best entry per signed-in player in each board view. Deleting an Account keeps the best Run entry per Character and the best Area entry per Area and Character. These entries become anonymous. The user id and IP hash are cleared and the displayed name becomes `Anonymous Bunny`. Keeping every historical entry would inflate the board because anonymous entries are ranked individually.

The deletion runs in one transaction that locks the user row before reading scores. A concurrent submission carrying that user id either lands first and is covered by the deletion, or fails the foreign key check after deletion. A submission without a resolved session can be stored with a null user id and retain its submitted name and IP hash. Account deletion only processes scores linked to the user id. The transaction removes the remaining linked scores and the user. Foreign key cascades remove sessions, provider links, cloud progress, saved Runs, holder records, and ledger rows. Better Auth clears the session cookie after its deletion hook returns.

The confirmation names the Account shown by the UI. If another tab changes the shared session before confirmation, the server compares the submitted Account id against the authenticated user id and returns `ACCOUNT_CHANGED`. The client discards session reads begun before a confirmed deletion and broadcasts the deleted id so other tabs can discard it as well.

Each tab removes the deleted Account's local saved Run and queued claims. The server ledger has been deleted, so those claims can no longer settle. The tab preserves saved data belonging to other Accounts.
