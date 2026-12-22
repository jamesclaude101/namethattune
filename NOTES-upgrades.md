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

---

## Round four — the television, and why songs still repeated

### The repeats were real, and the no-repeat work had missed them

James reported songs coming round again after the anti-repeat work shipped.
They were. Two separate causes, both invisible until the genre picker was
used, which is why the original smoke test passed:

**The avoid list counted questions; players hear songs.** 94 of the bank's
595 songs carry two or three questions — 189 questions, 27% of the bank.
Avoiding the exact question id let a song return the very next round through
its other question. To the room that is a repeat. To the old code it was a
brand new question, so nothing in the tests could see it.

**The era rotation forced repeats by itself.** It took turns across all five
eras at once, so the thinnest era set the pace. Rock is 55 songs in the '80s
and 7 in the '20s: a rock round drained the '20s almost immediately and then
served '20s repeats while eighty untouched '80s tracks sat waiting.

**Widening asked the wrong question.** It compared pool size to one round.
'90s hip-hop is 19 questions — ample for round one, empty by round two, and
the pool-size test waved it through to deal the same ten again.

Fixes: a third freshness tier (song heard, this question not asked) sitting
between fresh and already-asked; eras take turns only against others in the
same tier, so every fresh song everywhere is spent first; and widening now
measures what is still fresh rather than how big the pool is.

Measured by driving the real `startRound` over a night of replays, 25 runs
per case, host memory carried between rooms:

| selection | before | after |
|---|---|---|
| all genres | 0.9% | **0%** |
| rock only | 15.8%, first by round 3 | **0%** |
| alt only | 16.0%, by round 2 | **0%** |
| 80s rock | 14.8%, by round 2 | **0%** |
| dance only | 11.6%, by round 3 | **0%** |
| 90s hip-hop | 60.0%, by round 2 | **0%**, widens instead |

No short rounds anywhere. **This did not need more songs** — the bank was
fine and the dealer was wrong. More material would only help someone picking
one era *and* one genre, where a cell can be seven questions deep.

### Scaling for the TV

The host screens were sized for a laptop and then capped, so a 1080p TV got
the laptop layout in black margins: the question pinned at its 46px ceiling
(4% of the screen) and content stopping 54% down. 720p actually used the
space better, because the caps did not bite there.

Everything host-side is now `vh`-led with a floor and a ceiling, above a
860px height so laptops and 720p casts are untouched. At 1080p: question
46→78px, answers 25→39px, screens filling 89–97% instead of 54%.

The reveal needed its own scale — question, four answers, source card, four
vote bars and a button, and scaled like the question screen it ran 182px
past the bottom. It also had to restate `.prompt.small`, because the new
`.view.host .prompt` rule matches it just as tightly and sits later in the
file, silently blowing the reveal's question up to the full 78px.

The front page could not use the host class at all — it is the same markup a
player sees on their phone — so it is gated on width as well as height. Its
column had to grow with it: at 132px "Name That Tune" wants about 1,010px,
and inside the 760px column every size above 68px simply wrapped to two
lines. `:has(.hero)` scopes the wider column to that one page.

### Three harness bugs, and the lesson

The fit harness was wrong three times, and each time it reported success:

1. It measured `.pane` against the viewport, but `.view` wraps the pane in
   44px of vertical padding. **Every row read "44px spare"** while the real
   page scrolled by exactly that much.
2. It marked the correct answer `win`; `app.js` sets `right`. No
   reveal-specific CSS was ever exercised by it.
3. The renderer chain ended in a bare `else`, so the front page fell into
   the final screen's branch and took the whole run down.

It had also never rendered the question screen at all — which is precisely
why the empty half of the TV went unnoticed for a week.

> If a fit harness reports the same number on every screen, that number is
> the bug. And a harness that does not build what the app builds is testing
> its own markup, not yours.

It now measures the document, uses the app's real class names, covers all
six host screens, and reports what fraction of the screen each one fills —
the number that would have caught the whole thing immediately.

---

## Round five — filling the thin cells, and two more dealer bugs

Picking one era **and** one genre used to run the bank dry: '20s rock was
seven songs, '80s alternative five. The dealer coped by widening, but "'80s
country" quietly becoming an '80s pop round is not what was asked for.

150 new questions across the 18 thinnest cells, so all 30 now hold at least
20. Bank v9 → v10, 690 → 840 questions.

| genre | added | genre | added |
|---|---|---|---|
| country | +47 | alt | +23 |
| dance | +46 | rock | +18 |
| hiphop | +15 | | |

Three rounds of ten in **every** era-and-genre cell, ten runs each: no song
repeats anywhere, no short rounds. Eight rounds of ordinary play: none either.

### Two more ways the dealer was repeating songs

**The song key was comparing spellings, not songs.** "Umbrella" by "Rihanna"
and by "Rihanna ft. Jay-Z" were two different songs to it, as were "I Wanna
Dance with Somebody" with and without its "(Who Loves Me)", and "Texas Hold
'Em" either side of its apostrophe. **23 such pairs** were in the bank, each
able to put the same song in a round twice and give away its own answer. The
key now drops bracketed text and keeps only the primary artist. Every group
it merges was checked across all 840: each really is one song.

**Widening counted questions when it should have counted songs.** '90s
alternative is 22 questions over 18 songs — after one round twelve questions
remain but only eight songs. "Plenty left," said the old count, and the next
round repeated two of them.

### What checking the new questions caught

Writing 150 questions produced mistakes worth catching before they shipped:

- **28 songs were already in the bank** under another genre, caught only
  because the check compared songs rather than ids.
- **Five more** surfaced only once the comparison ignored featured artists —
  "Walk This Way" was filed to "Run-DMC & Aerosmith", so my "Run-DMC" version
  looked new.
- **Regard's "Ride It" is a 2019 record** and had no business in a '20s cell.
- **"Moody" was a wrong answer** to a Megan Thee Stallion question — she sings
  it two lines after the right one.
- **Three questions contained their own answers**, including a 2 Unlimited
  question whose answer was "Limit".

### Clips

823 of 840 now play one, up from 666 of 690 — the lookup also filled twelve
gaps in the older questions. Two matches were thrown out on inspection: a
Rage Against the Machine **tribute act** called "Rage Against Power Machines",
and a "You Oughta Know" by someone who is not Alanis Morissette. Both got in
through the same hole — the loose matcher compared artist *prefixes*, and an
artist written in non-Latin characters squashed to an empty string, which is
a prefix of everything. 25 clips sampled at random all play.

> A clip of the wrong song is worse than silence, so a doubtful match stores
> nothing. The same goes for the matcher that decides it.

### Filled, and then actually filled

The first 150 got every cell to around 20 *questions*, and three rounds of
ten ran clean everywhere. But a round can be **twenty** questions, and at that
length 14 of the 30 cells still had to widen — because what a round draws on
is distinct **songs**, and 20 questions is only 16 to 19 songs once a cell has
two questions on anything.

31 more songs fixed that. Every cell now holds at least 20:

| | 80s | 90s | 00s | 10s | 20s |
|---|---|---|---|---|---|
| pop | 38 | 37 | 41 | 52 | 57 |
| rock | 43 | 28 | 20 | 20 | 20 |
| hiphop | 20 | 20 | 23 | 23 | 20 |
| alt | 20 | 20 | 21 | 20 | 20 |
| dance | 20 | 20 | 20 | 20 | 20 |
| country | 20 | 20 | 20 | 20 | 20 |

Rounds of 5, 10, 15 **and 20** now stay inside their chosen era and genre in
all 30 cells. Bank v11, 871 questions, 762 distinct songs.

Ten of the first 31 had to be swapped: the song was already in the bank under
another genre. A song lives in exactly one cell, so a thin cell cannot be
filled with one the bank already has — it needs songs it has never seen.
