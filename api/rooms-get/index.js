"use strict";

const engine = require("../shared/engine");
const { json, bearer, changeRoom, handler } = require("../shared/http");

/**
 * The poll endpoint, and the only clock the game has.
 *
 * Any poll settles a question whose time is up — not just the host's. The
 * host screen used to be the sole heartbeat, which made it a single point of
 * failure: a cast laptop that slept, or a host tab pushed to the background
 * where browsers throttle timers to about once a minute, froze the game for
 * everyone with no way for the players to shake it loose. Twenty phones are a
 * far more reliable heartbeat than one laptop, and settling is idempotent —
 * whoever gets there first moves the room to reveal and the rest read it.
 */
module.exports = handler(async function (context, req) {
  const tok = bearer(req);
  let viewerId = null;

  const done = await changeRoom(context, req, function (room) {
    const me = tok ? room.players.find((p) => p.token === tok) : null;
    viewerId = me ? me.id : null;

    if (!engine.settle(room)) return { noWrite: true };
    return {};
  });
  if (!done) return;

  json(context, 200, engine.publicView(done.room, viewerId));
});
