"use strict";

const engine = require("../shared/engine");
const { json, body, changeRoom, handler } = require("../shared/http");

module.exports = handler(async function (context, req) {
  const name = body(req).name;
  let joined = null;

  // Twenty people scanning the same QR code land here within a second of each
  // other. Without the conditional write the last one in would erase the
  // players who joined while it was reading.
  const done = await changeRoom(context, req, function (room) {
    const result = engine.addPlayer(room, name);
    if (result.error) return { fail: [result.status, result.error] };
    joined = result.player; // a retry re-reads the room and re-assigns this
    return {};
  });
  if (!done) return;

  json(context, 201, {
    playerId: joined.id,
    playerToken: joined.token,
    name: joined.name,
    room: engine.publicView(done.room, joined.id)
  });
});
