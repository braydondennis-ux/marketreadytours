"use strict";
/* Multi-location writes for one tour, without rewriting the database.

   A Realtime Database transaction covers one path, so keeping a tour, its public copy, its
   reminders, its payments and its notices in step used to mean a transaction on the root: every
   save sent the whole database back. Instead, writers of one tour take turns by holding a lock
   on it, read only the records they need, and commit only what changed in a single update(),
   which the database applies completely or not at all.

   Everything that changes a tour's version, sponsors or cancellation must hold its lock. */
const crypto = require("node:crypto");
const {HttpsError} = require("firebase-functions/v2/https");

// Longer than the 60-second limit of every function that takes a lock.
const LEASE_MS = 90000;
const WAIT_MS = 20000;
const KEY = /^[^.#$[\]/\u0000-\u001f\u007f]{1,128}$/;
const isTree = (value) => value !== null && typeof value === "object";

function setStatePath(state, path, value) {
  const parts = path.split("/");
  let node = state;
  for (const key of parts.slice(0, -1)) node = node[key] ||= {};
  if (value === null) delete node[parts.at(-1)]; else node[parts.at(-1)] = value;
}

/* The smallest set of path writes that turns `before` into `after`. */
function changedPaths(before, after, path = "", updates = {}) {
  if (isTree(before) && isTree(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      changedPaths(before[key] ?? null, after[key] ?? null, path ? `${path}/${key}` : key, updates);
    }
  } else if (before !== after) updates[path] = after;
  return updates;
}

async function withTourLock(db, tourId, work, {leaseMs = LEASE_MS, waitMs = WAIT_MS} = {}) {
  if (!KEY.test(String(tourId || ""))) throw new HttpsError("invalid-argument", "Invalid tour identifier.");
  const ref = db.ref(`mrt_tour_locks/${tourId}`);
  const owner = crypto.randomUUID();
  const giveUpAt = Date.now() + waitMs;
  for (;;) {
    const claim = await ref.transaction((current) => {
      if (current && Number(current.expiresAt) > Date.now()) return;
      return {owner, expiresAt: Date.now() + leaseMs};
    });
    if (claim.committed) break;
    if (Date.now() >= giveUpAt) throw new HttpsError("aborted", "This tour is being updated. Try again in a moment.");
    await new Promise((resolve) => setTimeout(resolve, 100 + Math.random() * 200));
  }
  const lock = {
    tourId,
    async commit(updates) {
      if (Object.keys(updates).length === 0) return;
      const held = (await ref.get()).val();
      // Half the lease must remain, so a slow write cannot land in the next holder's turn.
      if (held?.owner !== owner || held.expiresAt - Date.now() < leaseMs / 2) {
        throw new HttpsError("aborted", "Data changed. Reload and try again.");
      }
      await db.ref().update(updates);
    },
    /* Loads `paths` into a partial state shaped like the database, lets `change` edit it, and
       commits the difference. `change` may throw to abandon the write. */
    async change(paths, change) {
      const values = await Promise.all(paths.map(async (path) => (await db.ref(path).get()).val()));
      const state = {};
      paths.forEach((path, index) => { if (values[index] !== null) setStatePath(state, path, values[index]); });
      const before = structuredClone(state);
      change(state);
      await lock.commit(changedPaths(before, state));
    },
  };
  try {
    return await work(lock);
  } finally {
    // An unreleased lock expires by itself; failing here must not hide the result.
    await ref.transaction((current) => (current === null || current.owner === owner ? null : undefined)).catch(() => {});
  }
}

module.exports = {changedPaths, setStatePath, withTourLock};
