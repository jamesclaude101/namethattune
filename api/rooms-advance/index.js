"use strict";

const engine = require("../shared/engine");
const { json, bearer, body, changeRoom, handler } = require("../shared/http");

module.exports = handler(async function (context, req) {
  const tok = bearer(req);
  const incoming = body(req);

  const done = await changeRoom(context, req, function (room) {
    if (tok !== room.hostToken) return { fail: [403, "Only the host screen can do that."] };

    // What the host screen was showing when the button was pressed. A poll
    // may have settled the question in the meantime, in which case this click
    // is stale and must not push the room on a second beat.
    const result = engine.advance(room, incoming && incoming.at);
    if (result.error) return { fail: [result.status, result.error] };
    return {};
  });
  if (!done) return;

  json(context, 200, engine.publicView(done.room));
});
