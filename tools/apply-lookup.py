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
PINS   = r"C:\Users\james\OneDrive\Personal_Claude\namethattune\tools\genre-pins.json"
LOOKUP = r"C:\Users\james\AppData\Local\Temp\claude\s\802478897767\scratchpad\lookup\out.json"

BUCKET = {
    "rock": ["rock", "hard rock", "metal", "heavy metal", "classic rock", "punk",
             "rock & roll", "glam rock", "prog-rock/art rock", "arena rock",
             "soft rock", "pop rock", "adult alternative"],
    "alt":  ["alternative", "indie", "indie pop", "indie rock", "college rock",
             "grunge", "emo", "alternative rap", "britpop", "new wave", "post-punk"],
    "hiphop": ["hip-hop/rap", "hip hop/rap", "rap", "r&b/soul", "soul", "funk",
               "contemporary r&b", "gangsta rap", "hardcore rap", "east coast rap",
               "west coast rap", "dirty south", "urbano latino", "reggaeton",
               "afrobeats", "neo-soul", "motown", "trap"],
    "dance": ["dance", "electronic", "house", "techno", "disco", "edm", "trance",
              "electronica", "dubstep", "drum & bass", "garage"],
    "country": ["country", "americana", "contemporary country", "country rock",
                "honky tonk", "bluegrass"],
    "pop": ["pop", "adult contemporary", "vocal", "singer/songwriter", "soundtrack",
            "teen pop", "pop/rock", "k-pop", "dance pop", "easy listening",
            "pop latino", "reggae", "classical crossover", "britpop/pop"],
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
           "anime", "j-pop", "fitness & workout", "instrumental", "tribute",
           "sound effects", "books & spoken"}

# Genre by artist, decided here rather than taken from iTunes.
#
# Two reasons this table exists. Apple throttled the lookup and 115 artists
# never got a record at all, and where it did answer it is unreliable on
# exactly the artists that matter - it filed Bad Bunny under Children's Music
# (it had matched a Rockabye Baby lullaby cover) and Beck's "Loser" under Pop.
# An entry here wins over whatever iTunes said.
ARTIST_OVERRIDE = {
    # Soul, R&B and pop that the lookup filed as hip-hop. Invisible until the
    # genre picker shipped, at which point asking for hip-hop handed you
    # Prince, Whitney Houston and Seal. iTunes files a lot of Black pop and
    # R&B under "Hip-Hop/Rap"; these are the ones that reached the bank.
    "prince": "pop", "whitney houston": "pop", "seal": "pop",
    "amy winehouse": "pop", "alicia keys": "pop", "boyz ii men": "pop",
    "destiny's child": "pop", "destiny\u2019s child": "pop",
    "janet jackson": "pop", "john legend": "pop", "lizzo": "pop",
    "tlc": "pop", "usher": "pop", "silk sonic": "pop",
    "mark morrison": "pop", "cameo": "pop", "doja cat": "pop",
    "steve lacy": "pop", "tommy richman": "pop", "right said fred": "pop",
    "jay-z": "hiphop",        # 99 Problems had come through as alt
    "shaboozey": "country",   # A Bar Song (Tipsy) had come through as dance
    # the ones iTunes got wrong
    "bad bunny": "hiphop", "daddy yankee": "hiphop", "beck": "alt",
    "luis fonsi": "pop", "ricky martin": "pop", "glee cast": "pop",
    "the lonely island": "hiphop",

    # rock
    "3 doors down": "rock", "billy joel": "rock", "blink-182": "rock",
    "counting crows": "rock", "goo goo dolls": "rock", "green day": "rock",
    "lifehouse": "rock", "mr. mister": "rock", "my chemical romance": "rock",
    "rage against the machine": "rock", "santana ft. rob thomas": "rock",
    "starship": "rock", "the proclaimers": "rock", "santana": "rock",

    # alternative
    "alanis morissette": "alt", "alien ant farm": "alt", "billie eilish": "alt",
    "coldplay": "alt", "deep blue something": "alt", "fun.": "alt",
    "gigi perez": "alt", "gotye ft. kimbra": "alt", "hozier": "alt",
    "jimmy eat world": "alt", "lorde": "alt", "mumford & sons": "alt",
    "noah kahan": "alt", "plain white t’s": "alt", "r.e.m.": "alt",
    "radiohead": "alt", "tame impala": "alt", "tears for fears": "alt",
    "the lumineers": "alt", "twenty one pilots": "alt", "vance joy": "alt",

    # hip-hop and R&B
    "50 cent": "hiphop", "amy winehouse": "hiphop", "beastie boys": "hiphop",
    "beyoncé": "hiphop", "cardi b": "hiphop", "destiny’s child": "hiphop",
    "doja cat": "hiphop", "drake": "hiphop", "eminem": "hiphop",
    "flo rida ft. t-pain": "hiphop", "jack harlow": "hiphop",
    "kendrick lamar": "hiphop", "lil nas x": "hiphop", "lil uzi vert": "hiphop",
    "lizzo": "hiphop", "macklemore & ryan lewis": "hiphop",
    "mark morrison": "hiphop", "migos": "hiphop", "nelly ft. kelly rowland": "hiphop",
    "pinkpantheress & ice spice": "hiphop", "puff daddy & faith evans": "hiphop",
    "roddy ricch": "hiphop", "snoop doggy dogg": "hiphop", "sza": "hiphop",
    "tone lōc": "hiphop", "usher": "hiphop", "wu-tang clan": "hiphop",
    "young mc": "hiphop", "rihanna ft. jay-z": "pop",

    # dance
    "avicii": "dance", "daft punk": "dance", "eiffel 65": "dance",
    "lmfao": "dance", "major lazer & dj snake": "dance", "the prodigy": "dance",
    "the chainsmokers & coldplay": "dance", "the chainsmokers ft. halsey": "dance",

    # country
    "zach bryan": "country",

    # pop
    "ariana grande": "pop", "britney spears": "pop", "bruno mars": "pop",
    "camila cabello": "pop", "cast of encanto": "pop", "christina aguilera": "pop",
    "dua lipa": "pop", "ed sheeran": "pop", "idina menzel": "pop",
    "james blunt": "pop", "jason mraz": "pop", "jung kook": "pop",
    "justin bieber": "pop", "justin timberlake": "pop", "karol g & shakira": "pop",
    "katrina and the waves": "pop", "katy perry": "pop", "lady gaga": "pop",
    "leona lewis": "pop", "mark ronson ft. bruno mars": "pop",
    "maroon 5 ft. christina aguilera": "pop", "michael jackson": "pop",
    "miley cyrus": "pop", "nelly furtado ft. timbaland": "pop", "nsync": "pop",
    "olivia rodrigo": "pop", "one direction": "pop", "onerepublic": "pop",
    "psy": "pop", "richard marx": "pop", "rihanna": "pop", "robin thicke": "pop",
    "rosé and bruno mars": "pop", "sabrina carpenter": "pop", "sam smith": "pop",
    "sean kingston": "pop", "shakira": "pop", "taylor swift": "pop",
    "the kid laroi and justin bieber": "pop", "the weeknd": "pop",
    "timbaland featuring onerepublic": "pop", "toni braxton": "pop", "tyla": "pop",
}

def fold(s):
    s = unicodedata.normalize("NFKD", (s or "").lower())
    s = "".join(c for c in s if not unicodedata.combining(c))
    s = re.sub(r"\(.*?\)|\[.*?\]", " ", s)          # drop (Remastered), [Live]
    s = s.replace("&", " and ")                      # "Huey Lewis & The News"
    # Drop a featuring credit. "with" only counts mid-string: stripping it
    # anywhere killed "With or Without You", which folded away to nothing and
    # then failed to match itself.
    s = re.sub(r"\b(feat|ft|featuring)\b.*$", " ", s)
    s = re.sub(r"(?<=.)\bwith\b.*$", " ", s)
    s = re.sub(r"[^a-z0-9]+", "", s)
    return s

def primary(name):
    """The lead artist only. Billing differs constantly between the bank and
    iTunes - 'Christina Aguilera, Lil' Kim, Mya & Pink' against the same list
    ending 'P!nk' - and the lead is the part both agree on."""
    return fold(re.split(r",|&| and | feat| ft\.| featuring| with ", (name or "").lower())[0])

def matches(want, got):
    a, b = fold(want), fold(got)
    if not a or not b:
        return False
    return a == b or (len(a) >= 6 and (a in b or b in a))

def artist_matches(want, got):
    if matches(want, got):
        return True
    a, b = primary(want), primary(got)
    return bool(a) and bool(b) and (a == b or (len(a) >= 5 and (a in b or b in a)))

def main():
    bank = json.loads(io.open(BANK, encoding="utf-8").read())
    look = json.loads(io.open(LOOKUP, encoding="utf-8").read())
    # Genre pinned per SONG, which beats the per-artist table. Artists cross
    # genres: Beyonce is hip-hop for "Formation" and country for "Texas Hold
    # 'Em", and Taylor Swift is pop everywhere except "Our Song".
    try:
        pins = json.loads(io.open(PINS, encoding="utf-8").read())
    except IOError:
        pins = {}

    stats = collections.Counter()
    raw_genres = collections.Counter()
    unmapped = collections.Counter()
    no_clip = []

    for q in bank["questions"]:
        rec = look.get("%s\u0000%s" % (q["song"], q["artist"]))
        art = (q["artist"] or "").strip().lower()
        g = None
        pin = pins.get("%s\u0000%s" % (q["song"].lower(), art))
        if pin:
            g = pin; stats["genre pinned to the song"] += 1
        elif art in ARTIST_OVERRIDE:
            g = ARTIST_OVERRIDE[art]; stats["genre set by hand"] += 1
        elif rec and rec.get("ok"):
            raw = (rec.get("genre") or "").strip().lower()
            raw_genres[raw] += 1
            if raw in SUSPECT or raw not in TO_BUCKET:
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
            if matches(q["song"], rec.get("gotTrack")) and artist_matches(q["artist"], rec.get("gotArtist")):
                clip = rec["preview"]
                stats["clip kept"] += 1
            else:
                stats["clip dropped, match not convincing"] += 1
                no_clip.append("%s / %s  ->  %s / %s"
                               % (q["song"], q["artist"], rec.get("gotTrack"), rec.get("gotArtist")))
        else:
            stats["clip none offered"] += 1
        q["preview"] = clip

    # Fixed, not incremented: this script is run more than once while the
    # lookup fills in, and the version should not climb each time.
    bank["version"] = 7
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
