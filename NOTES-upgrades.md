# Party upgrades — working notes

Branch `feature/party-upgrades`. **Never push to `main` until James approves**: he is
playing on namethattune.checkthislist.com while this is built. PR previews are
configured in deploy.yml, so the PR gets its own URL to test against.

## Decisions he made (2026-12-19)
- **Restart**: scores reset to zero each round.
- **Reveal screen**: the answer bars REPLACE the mini leaderboard between questions.
  Full standings already show on the final screen and on every phone.
- **Audio**: yes — play ~10s of the iTunes preview on the host/TV at the reveal.
  It cannot be aimed at the specific lyric; Apple picks the segment. He knows.
- **Genre**: a filter alongside eras, not a replacement. Thin era+genre
  combinations must widen rather than fail.

## Order
1. Phone question text bigger (CSS only)
2. Names: longer + fix the emoji truncation bug (engine MAX_NAME=14 slices UTF-16
   code units, so `A🎵B🎶C🎤D🥁E🎸` comes back with a broken half-emoji — verified live)
3. Everyone on screen — largely absorbed by (5); verify lobby + final handle 20
4. Restart with same players (new engine fn + route + buttons; phones follow by polling)
5. Answer bars (per-player choiceIndex is ALREADY stored; needs a tally in publicView)
6. TV scaling — host CSS is fixed px, so a 65" TV renders laptop-sized. Scale with vh/clamp.
7. Genre picker
8. Song clips

## The one data pass behind 7 and 8
iTunes Search API returns `primaryGenreName` AND `previewUrl` in the same call.
Measured: 30/30 songs had previews; 22/24 titles matched cleanly.
Genre is NOISY — Bad Bunny came back as "Children's Music", "Ridin'" matched
"Ridin' Dirty". Needs review, not blind trust.

## Gotchas already paid for
- No node locally. `tools/check-bank.js` cannot be run here; mirror its rules exactly
  in Python. It requires **year >= 1985** and rejects duplicate prompts.
- Parse-check JS via `new Function(src)` in a browser tab.
- One browser profile holds ONE seat (host and player share localStorage).

## Deploy decision (2026-12-19)
James: "we aren't going to be playing for a while so fully deploy when you are
ready so we can play later". So this goes to `main` and to production once CI
is green, rather than sitting on a preview URL. Verify the live site after.

## Round two (2026-12-19, after the first deploy)
Bank v8, 711 questions, 686 with a clip. Country 8 -> 50, dance 19 -> 58,
plus 18 modern rock because the genre picker exposed that the bank had no
rock at all after 2009 (it had all been filed as alt). Every genre x era
cell now holds at least 5 questions, so no combination silently widens.

**Genre is pinned per song** in `tools/genre-pins.json`, which beats the
per-artist table in `tools/apply-lookup.py`. Artists cross genres: Beyonce
is hiphop for "Formation" and country for "Texas Hold 'Em". If you add
questions, pin their genre there or the artist table will drag them.

### Anti-repeat, three parts
1. `room.seen` - every question id the room has used, capped at SEEN_CAP
   (400). `replay()` deliberately does NOT clear it; that is what makes a
   second round a different ten questions.
2. `ntt.recent` in the HOST's localStorage - ids with timestamps, 45 days,
   capped 500. Sent as `exclude` on start. Ids are logged at the REVEAL,
   never earlier, so nothing leaks while the clock runs.
3. Seen questions sort to the BACK of their era queue rather than being
   removed, so a repeat only appears once the bank is genuinely exhausted.
   `publicView.fresh` reports what is left and the lobby warns first.

Verified on production: 90s rock pool is 33; rounds 1-3 dealt 30 distinct
questions with zero repeats, and repeats began only at round 4.

### Apple throttling
The iTunes Search API clamps hard on bursts and the clamp lasts. 0.3s
between calls lost 141 of 521 songs to 403/429. 2.6s with a 90s backoff
got 603 of 604. Do not speed it up.

## Round three (2026-12-19): what the test agents found

Three agents went over the deployed game. The API came out clean on the
things that would have been serious - no 500s anywhere, no way for a
player token to drive host actions or reach another room, and no leak of
`correctIndex`, `song` or `preview` in a poll before the reveal.

### The two bugs that would have spoilt a real game

**A stale advance skipped a whole beat.** A poll settles an expired
question by itself, so a host click landing just after that settle moved
the room a SECOND time: the reveal was skipped, the right answer never
appeared, and everybody scored zero on a question that flashed past. Two
clicks at once did the same. `advance(room, at)` now takes what the host
screen was showing and refuses a stale one; `settle` calls `advanceNow`
instead, since it has no expectation to check. The client treats the 409
as "catch up", not as an error, so nobody sees a message.

**The lobby could not be started on a 720p television.** With a full
room, "Start the round" sat 146px BELOW the bottom of the screen, and a
cast screen cannot be scrolled. The room code and QR now scale with
screen height.

### The trap in the harness

`cast-check.html` measured `.pane` against the viewport, but `.view`
wraps the pane in vertical padding. Every row reported exactly "44px
spare" - which was the padding, not spare room - while the real page
scrolled by exactly that much. **If a fit harness reports the same
number on every screen, that number is the bug.** It measures
`documentElement.scrollHeight` now.

### The genre picker exposed old data

37 questions were in the wrong bucket. Asking for hip-hop handed you
Prince, Whitney Houston, Seal, Amy Winehouse and TLC, because iTunes
files a lot of soul and R&B under Hip-Hop/Rap. Nobody could see this
until the picker shipped. The artist table in `tools/apply-lookup.py`
now carries them.

### Why the song-dedupe key is normalised

The bank holds both "Texas Hold ’Em" and "Texas Hold 'Em" - curly versus
straight apostrophe. On a literal key those are two different songs, so
the pair could land in one round and give each other's answers away.
Seven pairs were escaping that way, including
`we-didnt-start-the-fire` / `ly-world-turning`. All 112 same-song groups
are protected now. **This is also why ~30 near-duplicate questions are
not a problem**: two questions on one song can never share a round.

### Known and left

The host lobby at 1366x768 scrolls by exactly one pixel. Removing three
pixels of padding did not move it, so it is a rendering artifact at that
size rather than content height, and 1366x768 is a laptop rather than a
television. Every other host screen fills its screen exactly.

Bank v9: 690 questions, 666 with a clip, no genre x era cell under five.
