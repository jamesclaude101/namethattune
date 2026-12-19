"use strict";

const engine = require("../shared/engine");
const { json, bearer, changeRoom, handler } = require("../shared/http");

/**
 * Play again with the same people. The room keeps its code and its players
 * and drops back to the lobby, so nobody rejoins and latecomers can still
 * get in before the host starts.
 */
module.exports = handler(async function (context, req) {
  const tok = bearer(req);

  const done = await changeRoom(context, req, function (room) {
    if (tok !== room.hostToken) return { fail: [403, "Only the host screen can do that."] };

    const result = engine.replay(room);
    if (result.error) return { fail: [result.status, result.error] };
    return {};
  });
  if (!done) return;

  json(context, 200, engine.publicView(done.room));
});
