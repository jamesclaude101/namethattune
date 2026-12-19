"use strict";

const engine = require("../shared/engine");
const { json, bearer, body, changeRoom, handler } = require("../shared/http");

module.exports = handler(async function (context, req) {
  const tok = bearer(req);
  const incoming = body(req);

  const done = await changeRoom(context, req, function (room) {
    if (tok !== room.hostToken) return { fail: [403, "Only the host screen can do that."] };

    // the host may change the settings right up until the round starts
    if (incoming && (incoming.eras || incoming.genres ||
                     incoming.questionCount || incoming.clockSeconds)) {
      const settings = engine.normaliseSettings({
        eras: incoming.eras || room.eras,
        genres: incoming.genres || room.genres,
        questionCount: incoming.questionCount || room.questionCount,
        clockSeconds: incoming.clockSeconds || room.clockSeconds
      });
      room.eras = settings.eras;
      room.genres = settings.genres;
      room.questionCount = settings.questionCount;
      room.clockSeconds = settings.clockSeconds;
    }

    // The host screen's own memory of questions it has served before, from
    // earlier rooms. Capped here as well as on the client, because this is a
    // public endpoint and the body is whatever someone chose to send.
    const recent = Array.isArray(incoming && incoming.exclude)
      ? incoming.exclude.slice(0, 600)
      : [];

    const result = engine.startRound(room, recent);
    if (result.error) return { fail: [result.status, result.error] };
    return {};
  });
  if (!done) return;

  json(context, 200, engine.publicView(done.room));
});
