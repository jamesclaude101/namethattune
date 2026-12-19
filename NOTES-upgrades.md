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
