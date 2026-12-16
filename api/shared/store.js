"use strict";

/**
 * Room persistence. Cosmos DB serverless in Azure; an in-memory map when no
 * connection string is configured, so `swa start` works locally with nothing
 * provisioned. Rooms carry a TTL and expire themselves after six hours.
 */

const DB_NAME = process.env.COSMOS_DATABASE || "namethattune";
const ATTEMPTS = 18; // enough for a full room to serialise through one document
const CONTAINER_NAME = process.env.COSMOS_CONTAINER || "rooms";

let containerPromise = null;
const memory = new Map(); // dev fallback only

function usingCosmos() {
  return Boolean(process.env.COSMOS_CONNECTION_STRING);
}

async function container() {
  if (!containerPromise) {
    const { CosmosClient } = require("@azure/cosmos");
    const client = new CosmosClient(process.env.COSMOS_CONNECTION_STRING);
    containerPromise = (async () => {
      const { database } = await client.databases.createIfNotExists({ id: DB_NAME });
      const { container: c } = await database.containers.createIfNotExists({
        id: CONTAINER_NAME,
        partitionKey: { paths: ["/id"] },
        defaultTtl: -1 // per-item ttl governs; nothing expires unless it says so
      });
      return c;
    })();
  }
  return containerPromise;
}

async function get(code) {
  if (!usingCosmos()) return memory.get(code) || null;
  try {
    const { resource } = await (await container()).item(code, code).read();
    return resource || null;
  } catch (err) {
    if (err.code === 404) return null;
    throw err;
  }
}

async function put(room) {
  if (!usingCosmos()) {
    memory.set(room.id, room);
    return room;
  }
  const { resource } = await (await container()).items.upsert(room);
  return resource;
}

/** An apply that refused, or changed nothing, must not be written back. */
function declined(outcome) {
  return Boolean(outcome && (outcome.noWrite || outcome.fail));
}

function isConflict(err) {
  const code = err && (err.code !== undefined ? err.code : err.statusCode);
  return Number(code) === 412; // StatusCodes.PreconditionFailed
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Twenty phones answering at once serialise through one document, and a read
 * plus a conditional write is roughly 60ms, so the unluckiest writer has to
 * survive well over a second of losing. Full jitter — a random wait anywhere
 * up to the ceiling rather than a fixed step — is what stops the losers from
 * re-colliding in the same order on every pass; a fixed backoff kept them in
 * lockstep and ran a 19-player round out of attempts about one answer in ten.
 */
function backoff(attempt) {
  const ceiling = Math.min(220, 15 * Math.pow(1.6, attempt));
  return Math.floor(Math.random() * ceiling);
}

/**
 * Read a room, change it, write it back — but only if nobody else wrote to it
 * in between.
 *
 * Twenty phones answering the same question inside the same second all run
 * read-modify-write against one document. A plain upsert lets the last writer
 * win, which silently drops the answers of everyone it raced: the player sees
 * "locked in", the scoreboard never counts it. So the write carries the _etag
 * the room was read at, Cosmos rejects it with 412 if the room moved on, and
 * we read the new state and apply the change again. The work is re-run, not
 * the request, so a retry re-checks the phase and can decline on the second
 * pass — which is exactly what should happen to an answer that arrives just
 * as the question closes.
 *
 * `apply` returns `{ noWrite: true }` when it changed nothing, or
 * `{ fail: [status, message] }` to refuse; either way nothing is written, so a
 * poll that settles nothing costs the single read it always did.
 */
async function mutate(code, apply) {
  if (!usingCosmos()) {
    const room = memory.get(code) || null;
    if (!room) return { room: null, outcome: null };
    const outcome = apply(room);
    if (!declined(outcome)) memory.set(room.id, room);
    return { room, outcome };
  }

  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const room = await get(code);
    if (!room) return { room: null, outcome: null };

    const outcome = apply(room);
    if (declined(outcome)) return { room, outcome };

    try {
      const c = await container();
      await c.item(room.id, room.id).replace(room, {
        accessCondition: { type: "IfMatch", condition: room._etag }
      });
      return { room, outcome };
    } catch (err) {
      if (!isConflict(err)) throw err;
      await wait(backoff(attempt));
    }
  }

  const err = new Error("The room is being written to faster than it can settle.");
  err.busy = true;
  throw err;
}

/** Create with collision retry — codes are only 4 characters. */
async function create(room, regenerate) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const existing = await get(room.id);
    if (!existing) return put(room);
    room = regenerate();
  }
  throw new Error("Could not allocate a free room code.");
}

module.exports = { get, put, create, mutate, usingCosmos };
