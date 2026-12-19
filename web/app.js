"use strict";

/**
 * Name That Tune — browser client for both roles.
 *
 * The server owns the game: it deals the questions, keeps the clock and does
 * the scoring. This file only renders what /api/v1/rooms/{code} reports and
 * posts the player's taps back. A native iOS client is the same contract.
 */

var API = "/api/v1";
var SHAPES = ["tri", "dia", "cir", "sq"];
var ERAS = ["80s", "90s", "00s", "10s", "20s"];
var STORE_KEY = "ntt.session";

var view = document.getElementById("view");

var S = {
  mode: null,          // "host" | "player"
  screen: "landing",
  code: null,
  hostToken: null,
  playerToken: null,
  playerId: null,
  room: null,          // most recent public view
  anchor: 0,           // Date.now() when `room` arrived
  settings: { eras: ERAS.slice(), genres: [], questionCount: 10, clockSeconds: 20 },
  seenPlayers: [],
  pendingChoice: null, // locked in locally before the server confirms
  painted: null,       // signature of what the DOM currently shows
  cap: null,           // server's player cap, learned from /health
  error: null
};

var pollTimer = null;
var clockTimer = null;

/* ------------------------------------------------------------------ utils */

function tpl(name) {
  var node = document.getElementById("t-" + name);
  return node.content.cloneNode(true);
}

function slot(root, name) {
  return root.querySelector('[data-slot="' + name + '"]');
}

function text(root, name, value) {
  var el = slot(root, name);
  if (el) el.textContent = value;
}

function save() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({
      mode: S.mode, code: S.code, hostToken: S.hostToken,
      playerToken: S.playerToken, playerId: S.playerId
    }));
  } catch (err) { /* private mode — the game still works, a refresh just loses it */ }
}

function restore() {
  try {
    var raw = localStorage.getItem(STORE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (err) {
    return null;
  }
}

function clearSession() {
  try { localStorage.removeItem(STORE_KEY); } catch (err) {}
  S.mode = S.code = S.hostToken = S.playerToken = S.playerId = null;
  S.room = null;
  S.pendingChoice = null;
  S.seenPlayers = [];
}

function myToken() {
  return S.mode === "host" ? S.hostToken : S.playerToken;
}

async function call(method, path, payload) {
  var opts = { method: method, headers: {} };
  var tok = myToken();
  if (tok) {
    // Static Web Apps swallows Authorization before the API sees it, so the
    // token rides in its own header. Both are sent: the fallback matters if
    // the API is ever hosted somewhere that passes Authorization through.
    opts.headers["X-Game-Token"] = tok;
    opts.headers["Authorization"] = "Bearer " + tok;
  }
  if (payload !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(payload);
  }
  var res = await fetch(API + path, opts);
  var data = null;
  try { data = await res.json(); } catch (err) { data = {}; }
  if (!res.ok) {
    var err = new Error((data && data.error) || "Request failed.");
    err.status = res.status;
    throw err;
  }
  return data;
}

/**
 * Failures a phone should not have to care about: the room was too busy to
 * write (503), a gateway hiccup while the API scaled up (502/504), or the
 * radio dropped the request on the floor. Twenty people tap at once, so these
 * are normal, not exceptional. The alternative to retrying is a player who
 * answered in time and is scored nothing.
 *
 * 409 is deliberately not in here. That is the server saying the question has
 * closed or the answer is already in, and repeating it would not change that.
 */
function transient(err) {
  return !err.status || err.status === 502 || err.status === 503 || err.status === 504;
}

async function callRetrying(method, path, payload, tries) {
  for (var attempt = 1; ; attempt++) {
    try {
      return await call(method, path, payload);
    } catch (err) {
      if (attempt >= tries || !transient(err)) throw err;
      await sleep(100 * attempt + Math.random() * 200);
    }
  }
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

/* ------------------------------------------------------------- wake lock */

var wakeLock = null;

/**
 * The tablet or laptop casting to the TV will dim and sleep part way through
 * a round otherwise, and on this design that costs more than the picture —
 * the host screen is a poll as well as a display. Players get it too: a phone
 * that locks itself between questions is a player who misses the next one and
 * blames the game. Supported in Chrome, Edge and Safari 16.4 and up;
 * everywhere else this quietly does nothing.
 */
async function holdScreenAwake() {
  if (!("wakeLock" in navigator) || wakeLock) return;
  try {
    wakeLock = await navigator.wakeLock.request("screen");
    wakeLock.addEventListener("release", function () { wakeLock = null; });
  } catch (err) {
    wakeLock = null; // refused, or the tab was hidden — nothing worth saying
  }
}

/* ----------------------------------------------------------------- clocks */

function msLeft() {
  if (!S.room || S.room.phase !== "question") return 0;
  var drift = Date.now() - S.anchor;
  return Math.max(0, S.room.msRemaining - drift);
}

function paintClock() {
  var ring = document.querySelector("[data-slot=ring]");
  if (!ring || !S.room) return;
  var total = S.room.clockSeconds * 1000;
  var left = msLeft();
  ring.style.setProperty("--pct", (total ? (left / total) * 100 : 0) + "%");
  ring.classList.toggle("urgent", left <= 5000);
  var out = slot(ring, "clock");
  if (out) out.textContent = Math.ceil(left / 1000);
}

function startClock() {
  stopClock();
  clockTimer = setInterval(paintClock, 100);
}

function stopClock() {
  if (clockTimer) clearInterval(clockTimer);
  clockTimer = null;
}

/* ------------------------------------------------------------------ polls */

/**
 * Jittered, because twenty phones that joined off the same QR code within a
 * few seconds of each other will otherwise poll in near lockstep for the rest
 * of the night and arrive as a spike every time.
 */
function pollDelay() {
  var base = 1200;
  if (S.room) {
    if (S.room.phase === "question") base = S.mode === "host" ? 600 : 1100;
    else if (S.room.phase === "final") base = 4000;
  }
  return base + Math.random() * base * 0.25;
}

function stopPolling() {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
}

function schedulePoll() {
  stopPolling();
  pollTimer = setTimeout(poll, pollDelay());
}

async function poll() {
  if (!S.code) return;
  try {
    var room = await call("GET", "/rooms/" + S.code);
    applyRoom(room);
    if (room.phase === "ended") {
      stopPolling();
      stopClock();
      clearSession();
      return;
    }
  } catch (err) {
    if (err.status === 404) {
      fatal("That game is over or expired.");
      return;
    }
    // transient: a dropped request is normal on a phone, just try again
  }
  schedulePoll();
}

/* ---------- what this screen has already served ----------
 *
 * The room itself remembers the questions it has used, which is what makes
 * the replay button deal a different ten. This is the longer memory: the host
 * screen keeps its own list across rooms, so tonight's game is not a repeat of
 * last night's. Ids only, with a timestamp, pruned by age and capped.
 */
var RECENT_KEY = "ntt.recent";
var RECENT_DAYS = 45;
var RECENT_CAP = 500;

function recentList() {
  try {
    var raw = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
    if (!Array.isArray(raw)) return [];
    var cutoff = Date.now() - RECENT_DAYS * 86400000;
    return raw.filter(function (r) { return r && typeof r.id === "string" && r.at > cutoff; });
  } catch (err) { return []; }
}

function recentIds() {
  return recentList().map(function (r) { return r.id; });
}

function rememberQuestion(id) {
  if (!id) return;
  try {
    var list = recentList();
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return;
    list.push({ id: id, at: Date.now() });
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(-RECENT_CAP)));
  } catch (err) { /* private mode: the room's own memory still applies */ }
}

/* ---------- the song clip ----------
 *
 * Apple's 30-second preview, hot-linked, played on the host screen at the
 * reveal. Apple chooses which thirty seconds, so this is "the song", not
 * "the line the question asked about" — it usually lands near the chorus,
 * but there is no way to aim it at a particular lyric.
 *
 * Host screen only. Twenty phones playing the same track a half-second
 * apart is a noise, not a tune.
 */
var clip = { el: null, playedAt: -1, timer: null,
             muted: (function () { try { return localStorage.getItem("ntt.muted") === "1"; }
                                   catch (e) { return false; } })() };

function stopClip() {
  if (clip.timer) { clearInterval(clip.timer); clip.timer = null; }
  if (clip.el) { try { clip.el.pause(); } catch (e) {} }
}

function playClip(url, index) {
  if (!url || clip.muted || clip.playedAt === index) return;
  clip.playedAt = index;              // once per question, not once per poll
  stopClip();

  if (!clip.el) { clip.el = new Audio(); clip.el.preload = "none"; }
  var a = clip.el;
  a.src = url;
  a.volume = 0;
  var p = a.play();
  // The host reached this screen by clicking, so autoplay is unlocked; if a
  // browser refuses anyway the game simply carries on in silence.
  if (p && p.catch) p.catch(function () {});

  // Fade in, hold, fade out. Cutting a track dead mid-bar sounds like a fault.
  var t0 = Date.now();
  clip.timer = setInterval(function () {
    var ms = Date.now() - t0;
    if (ms < 400) a.volume = (ms / 400) * 0.85;
    else if (ms < 8500) a.volume = 0.85;
    else if (ms < 10500) a.volume = 0.85 * (1 - (ms - 8500) / 2000);
    else { a.volume = 0; stopClip(); }
  }, 60);
}

function toggleMute() {
  clip.muted = !clip.muted;
  try { localStorage.setItem("ntt.muted", clip.muted ? "1" : "0"); } catch (e) {}
  if (clip.muted) stopClip();
  render();
}

function applyRoom(room) {
  var prev = S.room;
  S.room = room;
  S.anchor = Date.now();

  // The clip belongs to the reveal and nowhere else.
  if (room.phase !== "reveal") stopClip();

  // Log the question once it is over, on the host screen only — that is the
  // screen that will be hosting the next game too.
  if (S.mode === "host" && room.phase === "reveal" && room.reveal && room.reveal.id) {
    rememberQuestion(room.reveal.id);
  }

  // a new question clears any local lock-in
  if (!prev || prev.index !== room.index || prev.phase !== room.phase) {
    if (room.phase === "question") S.pendingChoice = null;
  }

  // Rebuilding the view on every poll yanks the node out from under a finger
  // that is mid-press on an answer tile: the pointer goes down on a button
  // that no longer exists when it comes up, no click fires, and the player is
  // scored zero for a question they answered. So repaint only when something
  // other than the clock changed. The countdown is unaffected — paintClock
  // runs on its own interval and reads S.room and S.anchor directly.
  if (viewSignature() !== S.painted) render();
}

/**
 * Everything the current screen draws, except the clock. Deliberately not a
 * hash of the whole room: serverNow, msRemaining and questionStartedAt move
 * every poll and would make this always differ.
 */
function viewSignature() {
  var r = S.room;
  var head = [screenName(), S.pendingChoice, S.error, S.joinError || null,
              S.answerState || null, S.answerError || null];
  if (!r) return JSON.stringify(head);
  return JSON.stringify(head.concat([
    r.phase, r.index, r.total, r.answeredCount,
    r.question && r.question.prompt, r.question && r.question.choices,
    r.reveal, r.leaderboard || null, r.players, r.you || null
  ]));
}

/* ----------------------------------------------------------------- screens */

function screenName() {
  if (S.error) return "error";
  if (!S.room) return S.screen;
  if (S.room.phase === "ended") return "ended";
  if (S.mode === "host") {
    if (S.room.phase === "lobby") return "host-lobby";
    if (S.room.phase === "question") return "host-question";
    if (S.room.phase === "reveal") return "host-reveal";
    if (S.room.phase === "final") return "host-final";
  }
  if (S.mode === "player") {
    if (S.room.phase === "lobby") return "player-wait";
    if (S.room.phase === "question") {
      var picked = S.pendingChoice !== null ||
        (S.room.you && S.room.you.picked !== null && S.room.you.picked !== undefined);
      return picked ? "player-locked" : "player-question";
    }
    if (S.room.phase === "reveal") return "player-reveal";
    if (S.room.phase === "final") return "player-final";
  }
  return S.screen;
}

function render() {
  var name = screenName();
  var node;

  switch (name) {
    case "landing":        node = renderLanding(); break;
    case "host-setup":     node = renderHostSetup(); break;
    case "host-lobby":     node = renderHostLobby(); break;
    case "host-question":  node = renderHostQuestion(); break;
    case "host-reveal":    node = renderHostReveal(); break;
    case "host-final":     node = renderHostFinal(); break;
    case "join":           node = renderJoin(); break;
    case "player-wait":    node = renderPlayerWait(); break;
    case "player-question":node = renderPlayerQuestion(); break;
    case "player-locked":  node = renderPlayerLocked(); break;
    case "player-reveal":  node = renderPlayerReveal(); break;
    case "player-final":   node = renderPlayerFinal(); break;
    case "ended":          node = renderEnded(); break;
    default:               node = renderError(); break;
  }

  view.classList.toggle("host", S.mode === "host");
  view.innerHTML = "";
  view.appendChild(node);
  S.painted = viewSignature();

  if (S.room && S.room.phase === "question") {
    paintClock();
    startClock();
  } else {
    stopClock();
  }
}

function renderLanding() {
  return tpl("landing");
}

function renderEnded() {
  var node = tpl("ended");
  var board = (S.room && S.room.leaderboard) || [];
  var scored = board.some(function (row) { return row.score > 0; });

  slot(node, "endnote").textContent = scored
    ? "Here is where it stood."
    : "Nothing was scored.";

  if (scored) fillBoard(node, S.room, { final: true });
  else slot(node, "board").remove();

  return node;
}

function renderError() {
  var node = tpl("error");
  text(node, "msg", S.error || "Something went sideways.");
  var msg = slot(node, "msg");
  msg.setAttribute("role", "alert");
  return node;
}

/* --------------------------------------------------------------- host side */

function renderHostSetup() {
  var node = tpl("host-setup");

  node.querySelectorAll("[data-chips]").forEach(function (wrap) {
    var key = wrap.dataset.chips;
    wrap.querySelectorAll(".chip").forEach(function (chip) {
      if (key === "eras") chip.classList.toggle("on", S.settings.eras.indexOf(chip.dataset.era) > -1);
      // No genres chosen means every genre, so every chip reads as on.
      else if (key === "genres") chip.classList.toggle("on",
        !S.settings.genres.length || S.settings.genres.indexOf(chip.dataset.genre) > -1);
      else chip.classList.toggle("on", String(S.settings[key]) === chip.dataset.value);
      // A chip is a toggle, so say so rather than leaving it to colour alone.
      chip.setAttribute("aria-pressed", chip.classList.contains("on") ? "true" : "false");
    });
  });

  var pool = slot(node, "pool");
  if (!S.settings.eras.length) pool.textContent = "Pick at least one era.";
  else {
    var ng = S.settings.genres.length;
    pool.textContent = S.settings.eras.length + " era" +
      (S.settings.eras.length > 1 ? "s" : "") +
      (ng ? " · " + ng + " genre" + (ng > 1 ? "s" : "") : " · all genres") +
      " · up to " + roomCap() + " players";
  }

  return node;
}

/** The cap comes from the server, so raising it there is enough. */
function roomCap() {
  return (S.room && S.room.maxPlayers) || S.cap || 20;
}

/** qr.js is a separate file; if it failed to load the lobby still works. */
function global_QR() {
  return typeof window !== "undefined" && window.QR ? window.QR : null;
}

function renderHostLobby() {
  var node = tpl("host-lobby");
  var origin = location.origin + location.pathname.replace(/index\.html$/, "");
  text(node, "joinurl", origin.replace(/^https?:\/\//, "").replace(/\/$/, ""));
  text(node, "code", S.room.code);

  // The link carries the room code, so a scan lands on the join screen with
  // the code already in it and the player only types a name. Twenty people
  // typing a domain by hand is the slowest part of starting a game.
  var qr = slot(node, "qr");
  if (S.mode === "host" && global_QR()) {
    try {
      qr.appendChild(global_QR().svg(origin + "?c=" + S.room.code, { label: "Scan to join room " + S.room.code }));
    } catch (err) {
      qr.remove(); // the code and the link are still on screen
    }
  } else {
    qr.remove();
  }

  var roster = slot(node, "roster");
  roster.classList.toggle("dense", S.room.players.length > 10);
  if (!S.room.players.length) {
    roster.innerHTML = '<span class="empty">Waiting for the first phone…</span>';
  } else {
    S.room.players.forEach(function (p) {
      var el = document.createElement("span");
      el.className = "who" + (S.seenPlayers.indexOf(p.id) === -1 ? " fresh" : "");
      el.textContent = p.name;
      roster.appendChild(el);
    });
  }
  S.seenPlayers = S.room.players.map(function (p) { return p.id; });

  var btn = node.querySelector('[data-action="start"]');
  btn.disabled = S.room.players.length === 0;
  // A thin era-and-genre combination is worth knowing about here, while the
  // host can still widen it, rather than after the round has been topped up
  // with songs they did not ask for.
  var short = S.room.pool != null && S.room.pool < S.room.total;
  // Separate from `short`: the bank may hold plenty for these settings while
  // this room has already used most of them.
  var stale = !short && S.room.fresh != null && S.room.fresh < S.room.total;
  var note = S.room.players.length
    ? S.room.players.length + " of " + roomCap() + " in. Start whenever."
    : "Nobody can score until somebody joins.";
  if (short) {
    note += S.room.pool === 0
      ? "  Nothing in the bank matches those eras and genres together, so the " +
        "whole round will come from those eras in other genres."
      : "  Only " + S.room.pool + " question" + (S.room.pool === 1 ? "" : "s") +
        " match those eras and genres, so the rest of the round comes from the " +
        "same eras in other genres.";
  } else if (stale) {
    note += S.room.fresh === 0
      ? "  This room has been through every question for these settings, so " +
        "the next round repeats. Widen the eras or genres for fresh ones."
      : "  " + S.room.fresh + " question" + (S.room.fresh === 1 ? "" : "s") +
        " left that this room has not asked yet, so a few will repeat. Widen " +
        "the eras or genres for a fresh set.";
  }
  text(node, "lobbynote", note);

  return node;
}

function questionTiles(room, opts) {
  var frag = document.createDocumentFragment();
  var reveal = room.reveal;
  (room.question ? room.question.choices : []).forEach(function (choiceText, i) {
    var b = document.createElement("button");
    b.className = "ans";
    b.dataset.choice = String(i);
    if (opts.locked) b.disabled = true;
    if (reveal) {
      if (i === reveal.correctIndex) b.classList.add("right");
      else b.classList.add("dim");
    }
    if (opts.chosen === i) b.classList.add("chosen");
    var sh = document.createElement("span");
    sh.className = "sh " + SHAPES[i];
    var tx = document.createElement("span");
    tx.className = "txt";
    tx.textContent = choiceText;
    b.appendChild(sh);
    b.appendChild(tx);
    frag.appendChild(b);
  });
  return frag;
}

function renderHostQuestion() {
  var node = tpl("host-question");
  var r = S.room;
  text(node, "qnum", (r.index + 1) + "/" + r.total);
  text(node, "answered", r.answeredCount + "/" + r.players.length);
  text(node, "prompt", r.question ? r.question.prompt : "");

  var tags = slot(node, "tags");
  if (r.question) {
    tags.innerHTML = '<span class="tag">' + eraLabel(r.question.era) + '</span>' +
      '<span class="tag' + (r.question.difficulty === "hard" ? " hard" : "") + '">' +
      r.question.difficulty + "</span>";
  }

  slot(node, "prog").style.width = (r.index / r.total * 100) + "%";
  slot(node, "choices").appendChild(questionTiles(r, { locked: true }));
  return node;
}

function renderHostReveal() {
  var node = tpl("host-reveal");
  var r = S.room;
  text(node, "qnum", (r.index + 1) + "/" + r.total);
  text(node, "prompt", r.question ? r.question.prompt : "");
  slot(node, "choices").appendChild(questionTiles(r, { locked: true }));

  if (r.reveal) {
    text(node, "song", "“" + r.reveal.song + "”");
    text(node, "meta", r.reveal.artist + " · " + r.reveal.year);
    playClip(r.reveal.preview, r.index);
  }
  text(node, "mute", clip.muted ? "Sound off" : "Sound on");

  slot(node, "bars").appendChild(answerBars(r));
  text(node, "nextbtn", r.index + 1 >= r.total ? "Show the final scores" : "Next question");
  return node;
}

/**
 * Who picked what, as four bars in the answer colours.
 *
 * This replaces the running leaderboard that used to sit here. The board was
 * capped at six names anyway, and between questions the interesting thing is
 * not the standings — it is seeing that four people fell for the same wrong
 * answer. The full standings are one screen away at the end, and every player
 * has their own score and place on their phone the whole time.
 */
function answerBars(r) {
  var frag = document.createDocumentFragment();
  var rev = r.reveal;
  if (!rev || !rev.tally) return frag;

  var choices = (r.question && r.question.choices) || [];
  // Bars are drawn against the biggest group, not against the whole room, so
  // a split vote still fills the screen and reads from across it.
  var peak = Math.max(1, rev.tally[0], rev.tally[1], rev.tally[2], rev.tally[3]);

  for (var i = 0; i < 4; i++) {
    var n = rev.tally[i] || 0;
    var row = document.createElement("div");
    row.className = "vbar t" + (i + 1) + (i === rev.correctIndex ? " right" : "") + (n ? "" : " empty");

    var fill = document.createElement("div");
    fill.className = "fill";
    fill.style.width = (n / peak * 100) + "%";
    row.appendChild(fill);

    var lab = document.createElement("div");
    lab.className = "vlab";

    var count = document.createElement("b");
    count.textContent = n;
    lab.appendChild(count);

    var who = document.createElement("span");
    who.className = "who";
    // The answer text is already on the tiles directly above, so the bar
    // spends its width on the names instead of repeating it.
    who.textContent = n ? (rev.pickedBy[i] || []).join(", ") : choices[i] || "";
    lab.appendChild(who);

    row.appendChild(lab);
    frag.appendChild(row);
  }

  if (rev.noAnswer) {
    var note = document.createElement("p");
    note.className = "note";
    note.textContent = rev.noAnswer === 1 ? "1 player ran out of time"
      : rev.noAnswer + " players ran out of time";
    frag.appendChild(note);
  }
  return frag;
}

/** Play again with the people already here. The room keeps its code. */
async function replayRoom() {
  var btn = view.querySelector('[data-action="replay"]');
  if (btn) { btn.disabled = true; btn.textContent = "Setting up\u2026"; }
  try {
    var room = await call("POST", "/rooms/" + S.code + "/replay");
    applyRoom(room);
    schedulePoll();
  } catch (err) {
    if (btn) { btn.disabled = false; btn.textContent = "Play again, same players"; }
  }
}

function renderHostFinal() {
  var node = tpl("host-final");
  var board = S.room.leaderboard || [];
  var champ = board.length && board[0].score > 0 ? board[0] : null;

  // Lucy only speaks when there is something to announce; "Lucy says nobody
  // scored" is a worse joke than it looks on a television.
  text(node, "eyebrow", champ ? "Lucy says" : "That's the round");
  text(node, "winner", champ ? champ.name + " is the winner" : "Nobody scored");

  // A full room needs the picture smaller or the last rows and the buttons
  // fall off the bottom of the cast screen.
  if (board.length > 8) slot(node, "champ").classList.add("packed");

  fillBoard(node, S.room, { final: true });
  return node;
}

/* ------------------------------------------------------------- player side */

function renderJoin() {
  var node = tpl("join");
  var err = slot(node, "joinerr");
  err.textContent = S.joinError || "";
  setTimeout(function () {
    var codeInput = document.getElementById("f-code");
    if (codeInput && S.prefillCode) codeInput.value = S.prefillCode;
    var nameEl2 = node.querySelector("#f-name");
    if (nameEl2 && S.prefillName) nameEl2.value = S.prefillName;
    var target = codeInput && !codeInput.value ? codeInput : document.getElementById("f-name");
    if (target) target.focus();
  }, 0);
  return node;
}

function renderPlayerWait() {
  var node = tpl("player-wait");
  text(node, "name", (S.room.you && S.room.you.name) || "");
  var roster = slot(node, "roster");
  roster.classList.toggle("dense", S.room.players.length > 10);
  S.room.players.forEach(function (p) {
    var el = document.createElement("span");
    el.className = "who";
    el.textContent = p.name;
    roster.appendChild(el);
  });
  text(node, "waitnote", S.room.players.length + " of " + roomCap() + " here. Watch the big screen.");
  return node;
}

function renderPlayerQuestion() {
  var node = tpl("player-question");
  var r = S.room;
  text(node, "score", r.you ? r.you.score : 0);
  text(node, "qnum", (r.index + 1) + "/" + r.total);
  text(node, "prompt", r.question ? r.question.prompt : "");
  slot(node, "choices").appendChild(questionTiles(r, { locked: false }));
  return node;
}

function renderPlayerLocked() {
  var node = tpl("player-locked");
  var r = S.room;
  var picked = S.pendingChoice !== null ? S.pendingChoice : (r.you ? r.you.picked : null);
  var label = (r.question && picked !== null && r.question.choices[picked]) || "Your answer";

  // Confirmed once our own view carries the pick back from the server.
  var confirmed = !!(r.you && r.you.picked !== null && r.you.picked !== undefined) ||
    S.answerState === "in";

  text(node, "eyebrow", confirmed ? "Locked in" : "Sending\u2026");
  text(node, "picked", label);
  text(node, "lede", confirmed ? "Nothing to do but sweat."
    : "Hold on \u2014 making sure that reached the room.");
  // The clock keeps running whether or not the answer landed, so it belongs
  // on this screen too: a player who sees it stop knows to tap again.
  text(node, "clock", String(Math.max(0, Math.ceil(msLeft() / 1000))));
  text(node, "waiting", r.answeredCount + " of " + r.players.length + " locked in");
  return node;
}

function renderPlayerReveal() {
  var node = tpl("player-reveal");
  var r = S.room;
  var you = r.you || {};
  var ok = you.lastCorrect === true;

  var v = slot(node, "verdict");
  v.className = "verdict " + (ok ? "ok" : "no");
  // "Nope" was shown both to someone who guessed wrong and to someone whose
  // answer never arrived, which is how a player blames the game rather than
  // their own thumbs.
  var answered = you.picked !== null && you.picked !== undefined;
  v.textContent = ok ? (you.streak >= 3 ? "Streak ×" + you.streak : "Correct")
    : answered ? "Nope" : "Time's up";

  text(node, "pts", ok ? "+" + you.lastPoints : "+0");
  text(node, "correct", r.reveal ? revealLine(r.reveal) : "");
  text(node, "score", you.score || 0);
  text(node, "place", ordinal(placeOf(r, you.id)));
  return node;
}

/**
 * "The answer was Bastille — “Pompeii”, Bastille" stutters, and plenty of
 * questions ask for the artist or the title itself. Name the song and the
 * artist only where they are not already the answer.
 */
function revealLine(rev) {
  var same = function (a, b) {
    return String(a).toLowerCase() === String(b).toLowerCase();
  };
  var bits = [];
  if (!same(rev.correctText, rev.song)) bits.push("“" + rev.song + "”");
  if (!same(rev.correctText, rev.artist)) bits.push(rev.artist);
  return "The answer was " + rev.correctText +
    (bits.length ? " — " + bits.join(", ") : "");
}

function renderPlayerFinal() {
  var node = tpl("player-final");
  var board = S.room.leaderboard || [];
  var mine = board.find(function (row) { return row.id === S.playerId; });

  text(node, "eyebrow", mine ? "Lucy says" : "Final");
  text(node, "place", !mine ? "That's a wrap"
    : mine.rank === 1 ? "you're the winner"
    : "you came " + ordinal(mine.rank));
  text(node, "summary", mine
    ? mine.score.toLocaleString() + " points · " + mine.right + " right · best streak " + mine.best
    : "");
  fillBoard(node, S.room, { final: true });
  return node;
}

/* ------------------------------------------------------------- shared bits */

function eraLabel(era) {
  return { "80s": "Late ’80s", "90s": "’90s", "00s": "’00s", "10s": "’10s", "20s": "’20s" }[era] || era;
}

function ordinal(n) {
  if (!n) return "—";
  var s = ["th", "st", "nd", "rd"];
  var v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

function ranked(room) {
  if (room.leaderboard) return room.leaderboard;
  return room.players
    .slice()
    .sort(function (a, b) { return b.score - a.score || a.name.localeCompare(b.name); })
    .map(function (p, i) {
      return { rank: i + 1, id: p.id, name: p.name, score: p.score, lastPoints: p.lastPoints };
    });
}

function placeOf(room, id) {
  var rows = ranked(room);
  for (var i = 0; i < rows.length; i++) if (rows[i].id === id) return rows[i].rank;
  return 0;
}

/**
 * Twenty names will not fit down one side of a television at host size, so
 * past eight players the board goes to two columns and past fourteen it tucks
 * the rows in. Everyone still appears: people want to find themselves on the
 * screen, and a top-five with "and 15 others" is the version nobody likes.
 */
function fillBoard(node, room, opts) {
  var el = slot(node, "board");
  var o = opts || {};
  var n = (room.leaderboard || room.players || []).length;

  // Between questions the board is the smaller half of the screen, under the
  // question and the four answers, so a full room is cut to the top of the
  // table. Nobody is left guessing: every player's own score and place is on
  // their phone at the same moment. The final screen shows everyone.
  var limit = (!o.final && n > 6) ? 6 : 0;

  var shown = limit || n;
  el.classList.toggle("two", shown > 4);
  el.classList.toggle("tight", shown > 14);
  el.appendChild(boardLines(room, Object.assign({}, o, { limit: limit })));

  if (limit && n > limit) {
    var rest = document.createElement("p");
    rest.className = "note rest";
    rest.textContent = "and " + (n - limit) + " more — check your phone for your place";
    el.appendChild(rest);
  }
}

function boardLines(room, opts) {
  var frag = document.createDocumentFragment();
  var rows = ranked(room);
  if (opts && opts.limit) rows = rows.slice(0, opts.limit);
  var byId = {};
  room.players.forEach(function (p) { byId[p.id] = p; });

  rows.forEach(function (row) {
    var line = document.createElement("div");
    line.className = "line" + (row.rank === 1 ? " lead" : "") + (row.id === S.playerId ? " me" : "");

    var rank = document.createElement("span");
    rank.className = "rank";
    rank.textContent = row.rank;

    var who = document.createElement("span");
    who.className = "who";
    who.textContent = row.name;

    var score = document.createElement("b");
    score.textContent = row.score.toLocaleString();

    line.appendChild(rank);
    line.appendChild(who);

    if (opts && opts.showDelta) {
      var p = byId[row.id];
      var gained = p && typeof p.lastPoints === "number" ? p.lastPoints : 0;
      var delta = document.createElement("span");
      delta.className = "delta" + (gained ? "" : " zero");
      delta.textContent = gained ? "+" + gained : "+0";
      line.appendChild(delta);
    }

    line.appendChild(score);
    frag.appendChild(line);
  });

  if (!rows.length) {
    var empty = document.createElement("p");
    empty.className = "note";
    empty.textContent = "No players.";
    frag.appendChild(empty);
  }

  return frag;
}

function fatal(message) {
  stopPolling();
  stopClock();
  clearSession();
  S.error = message;
  render();
}

/* ------------------------------------------------------------------ actions */

function goLanding() {
  stopPolling();
  stopClock();
  clearSession();
  S.error = null;
  S.joinError = null;
  S.screen = "landing";
  S.mode = null;
  history.replaceState(null, "", location.pathname);
  render();
}

function goHostSetup() {
  stopPolling();
  stopClock();
  clearSession();
  S.error = null;
  S.mode = "host";
  S.screen = "host-setup";
  render();
}

function goJoin() {
  stopPolling();
  stopClock();
  clearSession();
  S.error = null;
  S.joinError = null;
  S.mode = "player";
  S.screen = "join";
  render();
}

async function createRoom() {
  if (!S.settings.eras.length) return;
  var btn = view.querySelector('[data-action="create"]');
  if (btn) { btn.disabled = true; btn.textContent = "Opening…"; }
  try {
    var out = await call("POST", "/rooms", S.settings);
    S.code = out.code;
    S.hostToken = out.hostToken;
    S.mode = "host";
    holdScreenAwake(); // still inside the click that opened the room
    save();
    applyRoom(out.room);
    schedulePoll();
  } catch (err) {
    if (btn) { btn.disabled = false; btn.textContent = "Open the room"; }
    S.error = err.message;
    render();
  }
}

async function startRound() {
  var btn = view.querySelector('[data-action="start"]');
  if (btn) { btn.disabled = true; btn.textContent = "Dealing…"; }
  try {
    var settings = Object.assign({}, S.settings, { exclude: recentIds() });
    var room = await call("POST", "/rooms/" + S.code + "/start", settings);
    applyRoom(room);
    schedulePoll();
  } catch (err) {
    if (btn) { btn.disabled = false; btn.textContent = "Start the round"; }
  }
}

async function advanceRoom() {
  var btn = view.querySelector('[data-action="advance"]');
  if (btn) btn.disabled = true;

  // Tell the server what this screen was showing. A poll settles a question
  // whose clock has run out, so without this a click landing just after that
  // would push the room on a second beat and skip the reveal entirely.
  var at = S.room ? { phase: S.room.phase, index: S.room.index } : null;

  try {
    var room = await call("POST", "/rooms/" + S.code + "/advance", { at: at });
    applyRoom(room);
    schedulePoll();
  } catch (err) {
    // 409 means the room had already moved on by itself. That is not a
    // failure worth showing anyone — this screen is simply a beat behind, so
    // catch up instead of complaining.
    if (btn) btn.disabled = false;
    if (err && err.status === 409) poll();
    else schedulePoll();
  }
}

/**
 * Kill the room from any phase. Confirmed because on the reveal screen this
 * sits on the same pane as "Next question", and because the host screen is
 * the only one that can do it — there is no undo and no second chance to ask.
 */
async function endGame() {
  if (!window.confirm("End this game for everyone? The round cannot be resumed.")) return;

  var btn = view.querySelector('[data-action="end"]');
  if (btn) { btn.disabled = true; btn.textContent = "Ending…"; }

  stopPolling();
  stopClock();
  try {
    await call("POST", "/rooms/" + S.code + "/end");
  } catch (err) {
    // The room may already be gone or ended; either way the host is leaving,
    // and the phones settle themselves off their own polls.
  }
  goLanding();
}

async function joinRoom() {
  var codeEl = document.getElementById("f-code");
  var nameEl = document.getElementById("f-name");
  var code = (codeEl.value || "").trim().toUpperCase();
  var name = (nameEl.value || "").trim();

  if (!/^[A-Z0-9]{4}$/.test(code)) {
    S.joinError = "That code should be four characters.";
    return render();
  }
  if (!name) {
    S.joinError = "Pick a name so the scoreboard knows you.";
    return render();
  }

  var btn = view.querySelector('[data-action="join"]');
  if (btn) { btn.disabled = true; btn.textContent = "Joining…"; }

  try {
    S.playerToken = null; // join is unauthenticated
    var out = await call("POST", "/rooms/" + code + "/players", { name: name });
    S.code = code;
    S.playerId = out.playerId;
    S.playerToken = out.playerToken;
    S.mode = "player";
    S.joinError = null;
    holdScreenAwake(); // still inside the tap that joined
    save();
    applyRoom(out.room);
    schedulePoll();
  } catch (err) {
    S.joinError = err.message;
    S.prefillCode = code;
    // Retyping a name on a phone, at a party, after an error the player did
    // not cause, is how someone gives up and just watches.
    S.prefillName = name;
    render();
  }
}

async function sendAnswer(choiceIndex) {
  if (S.mode !== "player" || !S.room || S.room.phase !== "question") return;
  if (S.pendingChoice !== null) return;

  S.pendingChoice = choiceIndex; // lock the UI immediately; the clock is unforgiving
  // ...but do not claim it arrived. On party wi-fi with twenty phones this is
  // the likeliest way to lose a point, and a screen reading "Locked in" when
  // nothing was sent is how the game gets blamed for it.
  S.answerState = "sending";
  S.answerError = null;
  render();

  try {
    await callRetrying("POST", "/rooms/" + S.code + "/answers", {
      questionIndex: S.room.index,
      choiceIndex: choiceIndex
    }, 5);
    S.answerState = "in";
  } catch (err) {
    if (err.status === 409) {
      // closed under us, or already answered — the poll sorts it out
      S.answerState = "in";
    } else {
      S.pendingChoice = null;
      S.answerState = null;
      S.answerError = "That did not go through. Tap again.";
    }
  }
  render();
  poll();
}

/* ------------------------------------------------------------- interaction */

view.addEventListener("click", function (e) {
  var go = e.target.closest("[data-go]");
  if (go) {
    var dest = go.dataset.go;
    if (dest === "landing") goLanding();
    else if (dest === "host") goHostSetup();
    else if (dest === "join") goJoin();
    return;
  }

  var act = e.target.closest("[data-action]");
  if (act) {
    var which = act.dataset.action;
    if (which === "create") createRoom();
    else if (which === "start") startRound();
    else if (which === "advance") advanceRoom();
    else if (which === "end") endGame();
    else if (which === "replay") replayRoom();
    else if (which === "mute") toggleMute();
    else if (which === "join") joinRoom();
    return;
  }

  var ans = e.target.closest(".ans[data-choice]");
  if (ans && !ans.disabled) {
    sendAnswer(parseInt(ans.dataset.choice, 10));
    return;
  }

  var chip = e.target.closest("[data-chips] .chip");
  if (chip) {
    var key = chip.closest("[data-chips]").dataset.chips;
    if (key === "eras") {
      var era = chip.dataset.era;
      var at = S.settings.eras.indexOf(era);
      if (at > -1) S.settings.eras.splice(at, 1);
      else S.settings.eras.push(era);
    } else if (key === "genres") {
      var all = ["pop", "rock", "alt", "hiphop", "dance", "country"];
      var g = chip.dataset.genre;
      // An empty list means everything, so the first click starts from the
      // full set and removes one. Otherwise turning one genre off would
      // silently turn every other genre off with it.
      var cur = S.settings.genres.length ? S.settings.genres.slice() : all.slice();
      var gi = cur.indexOf(g);
      if (gi > -1) cur.splice(gi, 1);
      else cur.push(g);
      if (!cur.length) cur = all.slice();          // never leave nothing in play
      S.settings.genres = cur.length === all.length ? [] : cur;
    } else {
      S.settings[key] = parseInt(chip.dataset.value, 10);
    }
    render();
  }
});

view.addEventListener("keydown", function (e) {
  if (e.key === "Enter" && e.target.classList.contains("input")) {
    e.preventDefault();
    joinRoom();
  }
});

document.addEventListener("keydown", function (e) {
  if (!S.room) return;
  if (S.mode === "player" && S.room.phase === "question" && S.pendingChoice === null) {
    var n = parseInt(e.key, 10);
    if (n >= 1 && n <= 4) {
      e.preventDefault();
      sendAnswer(n - 1);
    }
  }
  if (S.mode === "host" && S.room.phase === "reveal" && (e.key === " " || e.key === "Enter")) {
    e.preventDefault();
    advanceRoom();
  }
});

// a backgrounded phone stops polling; catch up the moment it comes back
document.addEventListener("visibilitychange", function () {
  if (document.hidden || !S.code) return;
  poll();
  // a wake lock does not survive the tab being hidden, so take it again
  holdScreenAwake();
});

/* ------------------------------------------------------------------- boot */

(function boot() {
  var params = new URLSearchParams(location.search);
  var invited = (params.get("c") || "").trim().toUpperCase();

  // Wake the API up while the first person is still reading the screen. On
  // consumption hosting a cold start costs seconds, and the one moment it is
  // guaranteed to be cold is twenty people scanning the code at once.
  fetch(API + "/health")
    .then(function (r) { return r.json(); })
    .then(function (h) {
      if (!h || !h.maxPlayers) return;
      S.cap = h.maxPlayers;
      if (S.screen === "host-setup") render();
    })
    .catch(function () {});

  var saved = restore();
  if (saved && saved.code && (saved.hostToken || saved.playerToken)) {
    S.mode = saved.mode;
    S.code = saved.code;
    S.hostToken = saved.hostToken;
    S.playerToken = saved.playerToken;
    S.playerId = saved.playerId;
    render();
    poll();
    holdScreenAwake();
    return;
  }

  if (/^[A-Z0-9]{4}$/.test(invited)) {
    S.mode = "player";
    S.screen = "join";
    S.prefillCode = invited;
    render();
    return;
  }

  render();
})();
