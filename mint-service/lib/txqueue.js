/**
 * ONE SIGNER, ONE TRANSACTION AT A TIME.
 *
 * Every mint and every redeem in this service is sent by the same key. When
 * ethers builds a transaction it asks the node for that key's next nonce, so
 * two sends that overlap are handed the SAME nonce and the node rejects the
 * loser with NONCE_EXPIRED — "nonce has already been used".
 *
 * This is not theoretical. It happened the first time a post-event batch ran
 * beside another, and the worse version is two volunteers scanning at the
 * door at the same moment: both admits settle, both mint, one is thrown away
 * and a guest standing in front of you has no keepsake.
 *
 * Rather than ask every caller to remember, every chain write queues here and
 * waits its turn. One process, one signer, one queue — the same scope.
 *
 * A failed job must not stop the queue, so the tail swallows rejections. The
 * caller still sees its own error: `run` returns the job's own promise.
 */
let tail = Promise.resolve();
let depth = 0;

function run(fn) {
  depth++;
  const mine = tail.then(() => fn(), () => fn());
  // Keep the chain alive past a failure; the caller gets the real rejection.
  tail = mine.then(() => { depth--; }, () => { depth--; });
  return mine;
}

/** How many writes are queued or in flight — for logging, not for control. */
function waiting() {
  return depth;
}

module.exports = { run, waiting };
