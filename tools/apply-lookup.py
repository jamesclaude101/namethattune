# -*- coding: utf-8 -*-
"""Fold the iTunes pass into bank.json: a genre and a clip URL per question.

Run after scratchpad/lookup/fetch.py. Two separate judgements here:

  genre   - taken from iTunes, mapped into the six buckets the picker offers,
            with an override table for the ones iTunes plainly gets wrong
            (it filed Bad Bunny under Children's Music).

  preview - only kept when the track iTunes returned really is the track the
            question is about. A clip of the wrong song is worse than silence,
            so a doubtful match stores nothing and that question plays no clip.
"""
import json, io, re, sys, unicodedata, collections

BANK   = r"C:\Users\james\OneDrive\Personal_Claude\namethattune\api\shared\bank.json"
LOOKUP = r"C:\Users\james\AppData\Local\Temp\claude\s\802478897767\scratchpad\lookup\out.json"

BUCKET = {
    "rock": ["rock", "hard rock", "metal", "heavy metal", "classic rock", "punk",
             "rock & roll", "glam rock", "prog-rock/art rock", "arena rock"],
    "alt":  ["alternative", "indie", "indie pop", "indie rock", "college rock",
             "grunge", "emo", "alternative rap", "britpop"],
    "hiphop": ["hip-hop/rap", "hip hop/rap", "rap", "r&b/soul", "soul", "funk",
               "contemporary r&b", "gangsta rap", "hardcore rap", "east coast rap",
               "west coast rap", "dirty south", "urbano latino", "reggaeton"],
    "dance": ["dance", "electronic", "house", "techno", "disco", "edm", "trance",
              "electronica", "dubstep", "drum & bass", "garage"],
    "country": ["country", "americana", "contemporary country", "country rock",
                "honky tonk", "bluegrass"],
    "pop": ["pop", "adult contemporary", "vocal", "singer/songwriter", "soundtrack",
            "teen pop", "pop/rock", "k-pop", "dance pop", "easy listening"],
}
TO_BUCKET = {}
for b, names in BUCKET.items():
    for n in names:
        TO_BUCKET[n] = b

# iTunes genres that are simply wrong for the track, or too vague to use.
# Anything landing here is decided by hand below instead.
SUSPECT = {"children's music", "holiday", "christmas", "comedy", "spoken word",
           "soundtrack", "tv soundtrack", "musicals", "karaoke", "new age",
           "world", "latin", "pop latino", "christian & gospel", "inspirational",
           "anime", "j-pop", "fitness & workout", "instrumental"}

# Hand calls for artists iTunes files oddly. Keyed by lowercase artist.
ARTIST_OVERRIDE = {
    "bad bunny": "hiphop", "daddy yankee": "hiphop", "luis fonsi": "pop",
    "shakira": "pop", "ricky martin": "pop", "santana": "rock",
    "glee cast": "pop", "the lonely island": "hiphop",
}

def fold(s):
    s = unicodedata.normalize("NFKD", (s or "").lower())
    s = "".join(c for c in s if not unicodedata.combining(c))
    s = re.sub(r"\(.*?\)|\[.*?\]", " ", s)          # drop (Remastered), [Live]
    s = re.sub(r"\b(feat|ft|featuring|with)\b.*$", " ", s)
    s = re.sub(r"[^a-z0-9]+", "", s)
    return s

def matches(want, got):
    a, b = fold(want), fold(got)
    if not a or not b:
        return False
    return a == b or (len(a) >= 6 and (a in b or b in a))

def main():
    bank = json.loads(io.open(BANK, encoding="utf-8").read())
    look = json.loads(io.open(LOOKUP, encoding="utf-8").read())

    stats = collections.Counter()
    raw_genres = collections.Counter()
    unmapped = collections.Counter()
    no_clip = []

    for q in bank["questions"]:
        rec = look.get("%s\u0000%s" % (q["song"], q["artist"]))
        g = None
        if rec and rec.get("ok"):
            raw = (rec.get("genre") or "").strip().lower()
            raw_genres[raw] += 1
            art = (q["artist"] or "").lower()
            if art in ARTIST_OVERRIDE:
                g = ARTIST_OVERRIDE[art]; stats["genre by artist override"] += 1
            elif raw in SUSPECT or raw not in TO_BUCKET:
                if raw not in TO_BUCKET:
                    unmapped[raw] += 1
            else:
                g = TO_BUCKET[raw]; stats["genre from itunes"] += 1

        if g is None:
            g = "pop"                      # the broadest bucket, never empty
            stats["genre fell back to pop"] += 1
        q["genre"] = g

        # the clip, only when the match is convincing on BOTH title and artist
        clip = None
        if rec and rec.get("preview"):
            if matches(q["song"], rec.get("gotTrack")) and matches(q["artist"], rec.get("gotArtist")):
                clip = rec["preview"]
                stats["clip kept"] += 1
            else:
                stats["clip dropped, match not convincing"] += 1
                no_clip.append("%s / %s  ->  %s / %s"
                               % (q["song"], q["artist"], rec.get("gotTrack"), rec.get("gotArtist")))
        else:
            stats["clip none offered"] += 1
        q["preview"] = clip

    bank["version"] = bank.get("version", 6) + 1
    io.open(BANK, "w", encoding="utf-8", newline="\n").write(
        json.dumps(bank, ensure_ascii=False, indent=2) + "\n")

    o = io.open(1, "w", encoding="utf-8", closefd=False)
    o.write("bank v%d written\n\n" % bank["version"])
    for k, v in stats.most_common():
        o.write("  %-34s %d\n" % (k, v))
    o.write("\ngenres now on the bank:\n")
    for g, n in collections.Counter(q["genre"] for q in bank["questions"]).most_common():
        o.write("  %-10s %d\n" % (g, n))
    if unmapped:
        o.write("\niTunes genres with no bucket (fell back to pop):\n")
        for g, n in unmapped.most_common(25):
            o.write("  %-28s %d\n" % (g or "(none)", n))
    o.write("\nquestions with no clip: %d\n" % sum(1 for q in bank["questions"] if not q["preview"]))
    if no_clip:
        o.write("\ndropped as a doubtful match (first 25):\n")
        for line in no_clip[:25]:
            o.write("  " + line + "\n")

if __name__ == "__main__":
    main()
