---
status: accepted
---

# Leaderboard access survives account and API outages

A score submission is still accepted as anonymous when session lookup fails. The player keeps the score, and verification is available when the server can confirm an Account. Global boards list each signed-in player's best entry and count anonymous entries individually. The top-N query reads those two sets separately so each can use its index. A Run id makes retries safe across lost responses and concurrent posts.

When the online leaderboard is unavailable, the web client can store scores on the device. It treats a POST timeout as retryable because the server may already have stored the score. Signed-in submissions require an online response. If session lookup fails, the client still marks a successful anonymous response as posted, and a retry with the same Run id returns that entry with its original attribution.
