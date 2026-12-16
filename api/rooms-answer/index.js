"use strict";

const engine = require("../shared/engine");
const { json, bearer, body, changeRoom, handler } = require("../shared/http");

module.exports = handler(async function (context, req) {
  const tok = bearer(req);
  const payload = body(req);
  const sent = parseInt(payload.questionIndex, 10);

  // Every check lives inside the apply so it runs again on the freshly read
  // room if this write loses a race. A whole room answering at once is the
  // normal case, not the exception.
  const done = await changeRoom(context, req, function (room) {
    const player = tok ? room.players.find((p) => p.token === tok) : null;
    if (!player) return { fail: [403, "You are not in this game."] };

    // guard against a stale phone answering the previous question
    if (!Number.isNaN(sent) && sent !== room.index) {
      return { fail: [409, "That question has already closed."] };
    }

    const outcome = engine.submitAnswer(room, player, payload.choiceIndex);
    if (outcome.error) return { fail: [outcome.status, outcome.error] };
    return {};
  });
  if (!done) return;

  const room = done.room;

  // the verdict stays sealed until the reveal, so all we confirm is the lock-in
  json(context, 202, {
    locked: true,
    questionIndex: room.index,
    answeredCount: room.players.filter((p) => p.answers[room.index] !== undefined).length,
    totalPlayers: room.players.length
  });
});
