"use strict";

/**
 * Pure game logic. No I/O, no Azure types — so this file is also the
 * reference for what a native iOS client can expect from the API.
 */

const BANK = require("./bank.json");

const ERAS = ["80s", "90s", "00s", "10s", "20s"];
const GENRES = ["pop", "rock", "alt", "hiphop", "dance", "country"];
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no I, O, 0, 1
const MAX_PLAYERS = 20;
const SEEN_CAP = 400; // question ids a single room remembers
const MAX_NAME = 24;

/**
 * Trim a name to MAX_NAME *characters as a person sees them*.
 *
 * String.slice counts UTF-16 code units, so it cuts an emoji in half and
 * leaves a lone surrogate in the room document — "A\u{1F3B5}B\u{1F3B6}C\u{1F3A4}D\u{1F941}E\u{1F3B8}"
 * came back as "A\u{1F3B5}B\u{1F3B6}C\u{1F3A4}D\u{1F941}E\\ud83c" on the live site. Intl.Segmenter
 * keeps families, flags and skin-tone modifiers whole; Array.from is the
 * fallback and at least never splits a surrogate pair.
 */
function trimName(input) {
  const raw = String(input == null ? "" : input).trim();
  let units;
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    units = Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(raw),
                       (s) => s.segment);
  } else {
    units = Array.from(raw);
  }
  return units.slice(0, MAX_NAME).join("").trim();
}

/** Strip what cannot be seen, so a name is either visible or rejected. */
function cleanName(input) {
  const stripped = String(input == null ? "" : input)
    // A newline or tab was meant as a gap, so it becomes one...
    .replace(/[\t\n\r\v\f]/g, " ")
    // ...while the rest were never meant to be seen at all: C0/C1 controls,
    // zero-width spaces and joiners on their own, and the bidi overrides.
    // Two players called "\u200b" are two blank name tags.
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200D\u2060\uFEFF\u202A-\u202E]/g, "")
    .replace(/\s+/g, " ");
  return trimName(stripped);
}
const ROOM_TTL_SECONDS = 6 * 60 * 60;
const GRACE_MS = 1200; // tolerance for network lag on a late answer

const DEFAULTS = { questionCount: 10, clockSeconds: 20, eras: ERAS.slice() };

function randomInt(n) {
  return Math.floor(Math.random() * n);
}

function roomCode() {
  let out = "";
  for (let i = 0; i < 4; i++) out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return out;
}

function token() {
  let out = "";
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  for (let i = 0; i < 32; i++) out += chars[randomInt(chars.length)];
  return out;
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Normalise whatever the client sent into a safe room configuration. */
function normaliseSettings(input) {
  const raw = input || {};
  // Deduplicated: the "did they pick everything?" test below counts entries,
  // so six copies of "country" used to be read as all six genres.
  const uniq = (list, allowed) =>
    Array.isArray(list) ? allowed.filter((x) => list.includes(x)) : [];
  const eras = uniq(raw.eras, ERAS);
  // No genres chosen means every genre, which is also what the old rooms that
  // predate this field will send.
  const genres = uniq(raw.genres, GENRES);
  const count = parseInt(raw.questionCount, 10);
  const clock = parseInt(raw.clockSeconds, 10);
  return {
    eras: eras.length ? eras : DEFAULTS.eras,
    genres: genres.length === GENRES.length ? [] : genres,
    questionCount: [5, 10, 15, 20].includes(count) ? count : DEFAULTS.questionCount,
    clockSeconds: [15, 20, 30].includes(clock) ? clock : DEFAULTS.clockSeconds
  };
}

/**
 * Deal a round, round-robin across the chosen eras so a single decade
 * can never dominate. Returns fewer questions than asked if the pool is short.
 */
function dealQuestions(settings) {
  const eraOk = BANK.questions.filter((q) => settings.eras.includes(q.era));
  const picky = settings.genres && settings.genres.length;
  let inPlay = picky ? eraOk.filter((q) => settings.genres.includes(q.genre)) : eraOk;

  /*
   * One song, one key - however the bank happens to spell it.
   *
   * Two questions on the same song must never land in the same round, and
   * the bank spells songs more than one way: "Umbrella" is filed both to
   * "Rihanna" and to "Rihanna ft. Jay-Z", and "I Wanna Dance with Somebody"
   * appears with and without its "(Who Loves Me)". On a literal key each
   * pair reads as two different songs, so both halves could be dealt
   * together and give away each other's answers. Eight such pairs were
   * sitting in the bank, including "Texas Hold 'Em" twice over its
   * apostrophe.
   *
   * So the title drops anything in brackets, and the artist keeps only who
   * it is really by. Splitting on "&" would in principle merge Brooks &
   * Dunn into Garth Brooks - but only for an identical song title, and no
   * two artists here share one.
   */
  const songKey = (q) => {
    const norm = (s) => String(s).toLowerCase().normalize("NFKD")
      .replace(/[\u2018\u2019\u201C\u201D]/g, "'");
    const title = norm(q.song).replace(/\s*[([][^)\]]*[)\]]/g, "");
    const artist = norm(q.artist)
      .split(/\s+(?:ft\.?|feat\.?|featuring|with|&|and|x|vs\.?|\+)\s+/)[0]
      .split(",")[0];
    return title.replace(/[^a-z0-9]+/g, "") + "\u0000" +
           artist.replace(/[^a-z0-9]+/g, "");
  };

  /*
   * How recently-played material is pushed back.
   *
   * The avoid list holds question ids, but a player hears SONGS, and 94 of
   * the bank's songs carry two or three questions each. Avoiding only the
   * exact question let "Don't Stop Believin'" come back the very next round
   * through its other one - a repeat to everyone in the room, and not one
   * the old code could even see. So a song that has been heard is held back
   * too, just not as firmly as a question that has actually been asked:
   *
   *   0  song never heard            <- always dealt first
   *   1  song heard, this question never asked
   *   2  this exact question asked   <- last resort
   */
  const avoid = new Set(settings.avoid || []);
  const avoidSong = new Set();
  for (const q of BANK.questions) if (avoid.has(q.id)) avoidSong.add(songKey(q));
  const tierOf = (q) =>
    avoid.has(q.id) ? 2 : avoidSong.has(songKey(q)) ? 1 : 0;

  /*
   * Era and genre together can starve a round - "late '80s country" is a
   * handful of questions, not ten. Widening beats failing: keep everything
   * that matches both, then top up from the chosen eras regardless of genre.
   * publicView tells the host it happened, so the screen can be honest.
   *
   * The test is how much is still FRESH, not how big the pool is. '90s
   * hip-hop is 19 questions: ample for one round, empty by the second, and
   * the old pool-size test waved it through to serve the same ten again.
   * Asking how much has not been heard catches that on the round it starts
   * to matter, and a host who hears a wider round is told why.
   */
  let widened = false;
  if (picky) {
    // Distinct SONGS, not questions. '90s alternative is 22 questions over
    // 18 songs: after one round, twelve questions remain but only eight
    // songs, so counting questions said "plenty left" and the next round
    // repeated two of them. What the room notices is songs, so that is what
    // decides whether the net has to widen.
    const fresh = new Set(
      inPlay.filter((q) => tierOf(q) === 0).map(songKey)
    ).size;
    if (fresh < settings.questionCount) {
      widened = true;
      const have = new Set(inPlay.map((q) => q.id));
      inPlay = inPlay.concat(shuffle(eraOk.filter((q) => !have.has(q.id))));
    }
  }

  const ordered = shuffle(inPlay);
  // Stable since ES2019, so the shuffle survives inside each tier.
  ordered.sort((a, b) => tierOf(a) - tierOf(b));

  const want = Math.min(settings.questionCount, inPlay.length);
  const picks = [];
  // Some songs carry more than one question. Hearing the same track twice in
  // one round feels like a bug to players, so a song is used once per round.
  const used = new Set();

  /*
   * Eras take turns, but only against others in the same tier.
   *
   * The rotation used to run across all five eras at once, which quietly
   * forced a repeat whenever one era ran dry. Rock is the clear case: the
   * bank has 55 rock songs in the '80s and 7 in the '20s, so a rock round
   * drained the '20s almost at once and then served '20s repeats while
   * eighty untouched '80s tracks sat waiting. A rock night repeated a song
   * 16% of the time and hit its first by round three.
   *
   * Draining tier by tier fixes that: every fresh song in every era is spent
   * before anything heard before is considered. Measured over 120 simulated
   * nights it takes rock, dance, alt and '80s rock from 12-16% repeats to
   * none at all, and rounds still come out full length.
   */
  const byTier = new Map();
  for (const q of ordered) {
    const t = tierOf(q);
    if (!byTier.has(t)) byTier.set(t, {});
    const byEra = byTier.get(t);
    if (!byEra[q.era]) byEra[q.era] = [];
    byEra[q.era].push(q);
  }

  for (const t of [...byTier.keys()].sort((a, b) => a - b)) {
    if (picks.length >= want) break;
    const byEra = byTier.get(t);
    const order = shuffle(settings.eras.filter((e) => byEra[e] && byEra[e].length));
    while (picks.length < want) {
      let took = 0;
      for (const era of order) {
        if (picks.length >= want) break;
        const list = byEra[era];
        while (list && list.length) {
          const q = list.shift();
          if (used.has(songKey(q))) continue;
          used.add(songKey(q));
          picks.push(q);
          took++;
          break;
        }
      }
      if (!took) break; // nothing left at this tier
    }
  }

  // Only if the pool is so thin that even repeats could not fill the round:
  // a song heard twice still beats a round that stops early.
  if (picks.length < want) {
    for (const q of ordered) {
      if (picks.length >= want) break;
      if (!picks.includes(q)) picks.push(q);
    }
  }

  const dealt = shuffle(picks).map((q) => {
    const choices = shuffle([q.answer].concat(q.wrong));
    return {
      id: q.id,
      prompt: q.prompt,
      choices,
      correctIndex: choices.indexOf(q.answer),
      song: q.song,
      artist: q.artist,
      year: q.year,
      era: q.era,
      genre: q.genre || null,
      preview: q.preview || null,
      difficulty: q.difficulty
    };
  });

  // Returned, not stashed on the function: Azure reuses the Node process, so
  // two rooms starting in the same instant would otherwise read each other's
  // flag.
  return {
    questions: dealt,
    widened,
    repeated: picks.filter((q) => avoid.has(q.id)).length
  };
}

function poolSize(eras, genres) {
  const list = Array.isArray(eras) && eras.length ? eras : ERAS;
  const g = Array.isArray(genres) && genres.length ? genres : null;
  return BANK.questions.filter(
    (q) => list.includes(q.era) && (!g || g.includes(q.genre))
  ).length;
}

/** Questions matching this room's settings that it has not used yet. */
function freshPool(room) {
  const seen = new Set(room.seen || []);
  const g = (room.genres && room.genres.length) ? room.genres : null;
  return BANK.questions.filter(
    (q) => room.eras.includes(q.era) && (!g || g.includes(q.genre)) && !seen.has(q.id)
  ).length;
}

function newRoom(settingsInput) {
  const settings = normaliseSettings(settingsInput);
  const code = roomCode();
  return {
    id: code,
    code,
    hostToken: token(),
    phase: "lobby", // lobby | question | reveal | final
    eras: settings.eras,
    genres: settings.genres || [],
    questionCount: settings.questionCount,
    clockSeconds: settings.clockSeconds,
    index: -1,
    questionStartedAt: null,
    questions: [],
    players: [],
    createdAt: new Date().toISOString(),
    ttl: ROOM_TTL_SECONDS
  };
}

function addPlayer(room, nameInput) {
  const name = cleanName(nameInput);
  if (!name) return { error: "A name is required.", status: 400 };

  // Latecomers drop straight into the round in progress. At a party someone
  // is always still parking, and making them watch until the next round is a
  // worse answer than letting them in on nil points. `answers` is keyed by
  // question index, so a player who missed the first four simply has nothing
  // recorded against them — no backfill, no zeros they did not earn.
  if (room.phase === "final") {
    return { error: "That game has finished. Ask the host to start a new one.", status: 409 };
  }
  if (room.phase === "ended") {
    return { error: "The host ended that game. Ask them for a new code.", status: 409 };
  }
  if (room.players.length >= MAX_PLAYERS) {
    return { error: "That room is full (" + MAX_PLAYERS + " players).", status: 409 };
  }

  const taken = room.players.some((p) => p.name.toLowerCase() === name.toLowerCase());
  if (taken) return { error: "Someone in the room already took that name.", status: 409 };

  const player = {
    id: token().slice(0, 12),
    token: token(),
    name,
    score: 0,
    right: 0,
    streak: 0,
    best: 0,
    // which question they walked in on; 0 means they were here from the start
    joinedAtIndex: room.phase === "lobby" ? 0 : room.index + 1,
    answers: {}
  };
  room.players.push(player);
  return { player };
}

function startRound(room, extraAvoid) {
  if (room.phase === "ended") return { error: "That game is over. Start a new one.", status: 409 };
  if (room.phase !== "lobby") return { error: "That game has already started.", status: 409 };
  if (!room.players.length) return { error: "Nobody has joined yet.", status: 409 };

  // Two memories feed this. `room.seen` is every question this room has
  // already used, which is what stops the replay button serving the same ten
  // questions again. `extraAvoid` is the host screen's own list from previous
  // rooms, so last night's game is not repeated tonight either.
  const avoid = (room.seen || []).concat(
    Array.isArray(extraAvoid) ? extraAvoid.filter((x) => typeof x === "string") : []
  );

  const deal = dealQuestions({
    eras: room.eras,
    genres: room.genres || [],
    questionCount: room.questionCount,
    clockSeconds: room.clockSeconds,
    avoid
  });
  room.questions = deal.questions;
  if (!room.questions.length) return { error: "No questions match those settings.", status: 409 };
  room.widened = deal.widened;
  room.repeated = deal.repeated;

  // Remember what was dealt. Capped so a long night cannot grow the room
  // document without limit; the oldest drop off first.
  room.seen = (room.seen || []).concat(deal.questions.map((q) => q.id)).slice(-SEEN_CAP);

  room.index = 0;
  room.phase = "question";
  room.questionStartedAt = new Date().toISOString();
  return { ok: true };
}

function msElapsed(room, now) {
  if (!room.questionStartedAt) return 0;
  return (now || Date.now()) - new Date(room.questionStartedAt).getTime();
}

function clockExpired(room, now) {
  return msElapsed(room, now) > room.clockSeconds * 1000 + GRACE_MS;
}

function everyoneAnswered(room) {
  return room.players.length > 0 && room.players.every((p) => p.answers[room.index] !== undefined);
}

/**
 * Points: half guaranteed for a correct answer, half riding on the clock,
 * plus a streak bonus. Scored from the server's own timestamps, never the
 * client's, so a doctored request cannot buy points.
 */
function scoreAnswer(room, player, choiceIndex, now) {
  const q = room.questions[room.index];
  const elapsed = msElapsed(room, now);
  const limit = room.clockSeconds * 1000;
  const late = elapsed > limit + GRACE_MS;
  const correct = !late && choiceIndex === q.correctIndex;

  let points = 0;
  if (correct) {
    const frac = Math.max(0, Math.min(1, 1 - elapsed / limit));
    points = Math.round((500 + 500 * frac) / 10) * 10;
    player.streak += 1;
    if (player.streak > 1) points += Math.min(250, 50 * (player.streak - 1));
    player.best = Math.max(player.best, player.streak);
    player.score += points;
    player.right += 1;
  } else {
    player.streak = 0;
  }

  player.answers[room.index] = { choiceIndex, correct, points, elapsedMs: elapsed, late };
  return { correct, points, late };
}

function submitAnswer(room, player, choiceIndexInput) {
  if (room.phase !== "question") return { error: "Not taking answers right now.", status: 409 };
  if (player.answers[room.index] !== undefined) return { error: "You already locked one in.", status: 409 };

  // Someone who joined midway through this question has had it on screen the
  // whole time they were typing their name. addPlayer already records that
  // they start from the next one; this is what enforces it.
  if ((player.joinedAtIndex || 0) > room.index) {
    return { error: "You joined midway through this one — you are in from the next question.", status: 409 };
  }

  // parseInt is far too forgiving here: it turned 2.7, " 2 ", "2abc" and [1]
  // into a valid pick. Only a real integer 0-3, or a plain digit string, counts.
  const raw = typeof choiceIndexInput === "string" && /^[0-3]$/.test(choiceIndexInput.trim())
    ? Number(choiceIndexInput.trim())
    : choiceIndexInput;
  const choiceIndex = typeof raw === "number" && Number.isInteger(raw) ? raw : NaN;
  if (!(choiceIndex >= 0 && choiceIndex <= 3)) return { error: "Pick one of the four answers.", status: 400 };

  return { result: scoreAnswer(room, player, choiceIndex, Date.now()) };
}

/**
 * Play again with the people already in the room.
 *
 * The old "Run another round" button was a link back to host setup, which
 * made a brand-new room with a new code — so everyone had to rejoin and
 * retype their name, which at a party is where the energy goes to die.
 *
 * This drops the room back to the lobby with its players intact. That covers
 * both things James asked for at once: nobody rejoins, AND because the lobby
 * is open again, anyone who turned up late can still scan the same code and
 * get in before the host presses start.
 *
 * Scores reset to zero — his call. Each round is its own contest.
 */
function replay(room) {
  if (room.phase === "ended") {
    return { error: "That game is already over. Start a new one.", status: 409 };
  }
  if (room.phase === "lobby") {
    return { error: "You have not played a round yet.", status: 409 };
  }

  for (const p of room.players) {
    p.score = 0;
    p.streak = 0;
    p.best = 0;
    p.right = 0;
    p.answers = [];
    // Everyone is present from the first question now, so nobody carries a
    // "joined late" handicap into a round they were actually here for.
    p.joinedAtIndex = 0;
  }

  // room.seen is deliberately kept: it is what makes the next round a
  // different ten questions rather than the same ten again.
  room.questions = [];
  room.index = -1;
  room.questionStartedAt = null;
  room.phase = "lobby";
  room.roundNumber = (room.roundNumber || 1) + 1;

  return { ok: true };
}

/**
 * Move the room forward one beat. Host-driven, plus lazy time-outs.
 *
 * `at` is what the host screen believed when the button was pressed. A poll
 * settles an expired question on its own, so without this check a click that
 * lands just after that settle would move reveal -> next question and skip
 * the reveal entirely: the right answer never appears and the room is left
 * wondering. Two clicks at once did the same thing. A mismatch is not an
 * error worth shouting about — the screen simply already moved on.
 */
function advance(room, at) {
  if (at && typeof at.phase === "string") {
    const stale = at.phase !== room.phase ||
      (typeof at.index === "number" && at.index !== room.index);
    if (stale) return { error: "The screen has already moved on.", status: 409, stale: true };
  }
  return advanceNow(room);
}

function advanceNow(room) {
  if (room.phase === "question") {
    room.phase = "reveal";
    // anyone who never answered takes a zero and loses their streak
    for (const p of room.players) {
      if (p.answers[room.index] === undefined) {
        p.streak = 0;
        p.answers[room.index] = { choiceIndex: null, correct: false, points: 0, elapsedMs: null, late: true };
      }
    }
    return { ok: true };
  }

  if (room.phase === "reveal") {
    if (room.index + 1 >= room.questions.length) {
      room.phase = "final";
      room.questionStartedAt = null;
    } else {
      room.index += 1;
      room.phase = "question";
      room.questionStartedAt = new Date().toISOString();
    }
    return { ok: true };
  }

  return { error: "Nothing to advance.", status: 409 };
}

/**
 * Stop the game dead, from any phase. The host screen is the only thing
 * driving the round, so abandoning a tab leaves every phone frozen on a
 * question with nothing to tap — the players' own screens have no way out
 * mid-round by design, to stop a mis-tap dropping someone out of a live game.
 * This is the way out: one host tap puts the room in `ended`, and the next
 * poll from each phone sends it home. The room is left in place rather than
 * deleted so those polls get an answer instead of a 404 reading as "expired".
 */
function endRound(room) {
  if (room.phase === "ended") return { error: "That game is already over.", status: 409 };
  room.phase = "ended";
  room.questionStartedAt = null;
  room.endedAt = new Date().toISOString();
  return { ok: true };
}

/**
 * Called on every host poll: closes a question whose clock has run out or
 * whose players have all answered. Returns true if the room changed and
 * needs saving. This is why the game needs no timer service.
 */
function settle(room) {
  if (room.phase !== "question") return false;
  if (everyoneAnswered(room) || clockExpired(room)) {
    // advanceNow, not advance: the settle path has no host expectation to
    // check against, and must never be refused as stale.
    advanceNow(room);
    return true;
  }
  return false;
}

function leaderboard(room) {
  return room.players
    .slice()
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .map((p, i, all) => ({
      // Equal scores share a place. Showing two people on 2,400 as 2nd and
      // 3rd starts an argument at the table, and the table is always right.
      rank: i > 0 && all[i - 1].score === p.score ? undefined : i + 1,
      id: p.id, name: p.name, score: p.score,
      right: p.right, best: p.best, joinedAtIndex: p.joinedAtIndex || 0
    }))
    .map((row, i, all) => ({
      ...row,
      rank: row.rank !== undefined ? row.rank
        : all.slice(0, i).reverse().find((r) => r.rank !== undefined).rank
    }));
}

/**
 * The only shape any client ever sees. Correct answers are withheld until
 * the room is in `reveal`, and future questions are never sent at all.
 */
function publicView(room, viewerId) {
  const q = room.index >= 0 ? room.questions[room.index] : null;
  const revealing = room.phase === "reveal";

  const view = {
    code: room.code,
    phase: room.phase,
    index: room.index,
    total: room.questions.length || room.questionCount,
    clockSeconds: room.clockSeconds,
    maxPlayers: MAX_PLAYERS, // the screen reads the cap from here, so it cannot drift
    eras: room.eras,
    genres: room.genres || [],
    widened: !!room.widened,
    repeated: room.repeated || 0,
    // How many questions actually match the room's eras and genres. The lobby
    // shows it, so a host who picked "late '80s country" finds out before the
    // round rather than halfway through it.
    pool: poolSize(room.eras, room.genres),
    // What is left that this room has not already asked. The lobby shows it
    // once it drops below a full round, so the host hears about repeats
    // before they happen rather than noticing them mid-game.
    fresh: freshPool(room),
    serverNow: new Date().toISOString(),
    questionStartedAt: room.questionStartedAt,
    msRemaining: room.phase === "question" ? Math.max(0, room.clockSeconds * 1000 - msElapsed(room)) : 0,
    answeredCount: room.players.filter((p) => p.answers[room.index] !== undefined).length,
    players: room.players.map((p) => {
      const a = p.answers[room.index];
      return {
        id: p.id,
        name: p.name,
        score: p.score,
        streak: p.streak,
        joinedAtIndex: p.joinedAtIndex || 0,
        answered: a !== undefined,
        // what they picked stays private until the reveal
        lastCorrect: revealing && a ? a.correct : null,
        lastPoints: revealing && a ? a.points : null
      };
    }),
    question: null,
    reveal: null,
    you: null
  };

  if (q && (room.phase === "question" || revealing)) {
    view.question = {
      index: room.index,
      prompt: q.prompt,
      choices: q.choices,
      era: q.era,
      difficulty: q.difficulty
    };
  }

  if (q && revealing) {
    // Who picked what. Each player's choice was always recorded; it simply was
    // never surfaced. It goes out at the reveal and not a moment earlier — on
    // the question screen it would leak the shape of the room's thinking while
    // the clock is still running, and the late answerers are exactly the ones
    // who would use it.
    const tally = [0, 0, 0, 0];
    const pickedBy = [[], [], [], []];
    let noAnswer = 0;
    for (const p of room.players) {
      const a = p.answers[room.index];
      // An answer that landed after the clock is not a vote. It scores zero,
      // and it must not appear in the bars either, or the reveal shows four
      // people picking an answer two of them never got in on time.
      const c = a && !a.late ? a.choiceIndex : null;
      if (c === null || c === undefined) {
        noAnswer++;
      } else {
        tally[c]++;
        pickedBy[c].push(p.name);
      }
    }
    view.reveal = {
      id: q.id,          // safe now the question is done; the host logs it
      correctIndex: q.correctIndex,
      correctText: q.choices[q.correctIndex],
      song: q.song,
      artist: q.artist,
      year: q.year,
      // A 30-second preview from Apple, hot-linked, played on the host screen
      // only. Apple chooses the segment, so it cannot be aimed at the lyric
      // the question is about.
      preview: q.preview || null,
      tally,
      pickedBy,
      noAnswer,
      answered: tally[0] + tally[1] + tally[2] + tally[3]
    };
  }

  if (room.phase === "final" || room.phase === "ended") view.leaderboard = leaderboard(room);

  if (viewerId) {
    const me = room.players.find((p) => p.id === viewerId);
    if (me) {
      const a = me.answers[room.index];
      view.you = {
        id: me.id,
        name: me.name,
        score: me.score,
        streak: me.streak,
        right: me.right,
        best: me.best,
        picked: a ? a.choiceIndex : null,
        lastCorrect: revealing && a ? a.correct : null,
        lastPoints: revealing && a ? a.points : null
      };
    }
  }

  return view;
}

module.exports = {
  ERAS,
  GENRES,
  trimName,
  MAX_PLAYERS,
  DEFAULTS,
  bankVersion: BANK.version,
  roomCode,
  token,
  poolSize,
  normaliseSettings,
  newRoom,
  addPlayer,
  startRound,
  submitAnswer,
  endRound,
  advance,
  replay,
  settle,
  publicView,
  leaderboard,
  clockExpired,
  everyoneAnswered
};
