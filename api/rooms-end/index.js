"use strict";

const engine = require("../shared/engine");
const { json, bearer, changeRoom, handler } = require("../shared/http");

module.exports = handler(async function (context, req) {
  const tok = bearer(req);

  const done = await changeRoom(context, req, function (room) {
    if (tok !== room.hostToken) return { fail: [403, "Only the host screen can do that."] };

    const result = engine.endRound(room);
    if (result.error) return { fail: [result.status, result.error] };
    return {};
  });
  if (!done) return;

  json(context, 200, engine.publicView(done.room));
});
