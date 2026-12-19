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
