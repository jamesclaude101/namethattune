"use strict";

const engine = require("../shared/engine");
const { json, bearer, body, changeRoom, handler } = require("../shared/http");

module.exports = handler(async function (context, req) {
  const tok = bearer(req);
  const incoming = body(req);

  const done = await changeRoom(context, req, function (room) {
    if (tok !== room.hostToken) return { fail: [403, "Only the host screen can do that."] };

    // the host may change the settings right up until the round starts
    if (incoming && (incoming.eras || incoming.questionCount || incoming.clockSeconds)) {
      const settings = engine.normaliseSettings({
        eras: incoming.eras || room.eras,
        questionCount: incoming.questionCount || room.questionCount,
        clockSeconds: incoming.clockSeconds || room.clockSeconds
      });
      room.eras = settings.eras;
      room.questionCount = settings.questionCount;
      room.clockSeconds = settings.clockSeconds;
    }

    const result = engine.startRound(room);
    if (result.error) return { fail: [result.status, result.error] };
    return {};
  });
  if (!done) return;

  json(context, 200, engine.publicView(done.room));
});
