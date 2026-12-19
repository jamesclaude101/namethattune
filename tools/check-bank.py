# -*- coding: utf-8 -*-
"""A faithful mirror of tools/check-bank.js, which is the CI gate.

There is no Node on this machine, so the gate cannot be run here. Last time
the mirror drifted from the real thing (it allowed years before 1985 and did
not check duplicate prompts) and the deploy failed on a push. Keep the two in
step: every rule below exists because check-bank.js has it.
"""
import json, io, re, sys, datetime, collections

BANK = r"C:\Users\james\OneDrive\Personal_Claude\namethattune\api\shared\bank.json"
ERAS  = ["80s", "90s", "00s", "10s", "20s"]
DIFFS = ["easy", "medium", "hard"]
GENRES = ["pop", "rock", "alt", "hiphop", "dance", "country"]
THIS_YEAR = datetime.date.today().year

bank = json.loads(io.open(BANK, encoding="utf-8").read())
problems, ids, prompts = [], set(), set()

for i, q in enumerate(bank["questions"], 1):
    w = "#%d (%s)" % (i, q.get("id") or "no id")
    if not q.get("id"): problems.append(w + ": missing id")
    elif q["id"] in ids: problems.append(w + ": duplicate id")
    else: ids.add(q["id"])

    if not q.get("prompt"): problems.append(w + ": missing prompt")
    else:
        key = re.sub(r"\s+", " ", q["prompt"].lower()).strip()
        if key in prompts: problems.append(w + ": duplicate prompt")
        else: prompts.add(key)

    if not q.get("answer"): problems.append(w + ": missing answer")
    if len(q.get("wrong") or []) != 3:
        problems.append(w + ": needs exactly 3 wrong answers, found %d" % len(q.get("wrong") or []))

    choices = [q.get("answer")] + list(q.get("wrong") or [])
    low = [str(c).lower().strip() for c in choices]
    if len(set(low)) != len(low): problems.append(w + ": two choices are the same")
    if any(not str(c).strip() for c in choices): problems.append(w + ": a choice is blank")

    if q.get("era") not in ERAS: problems.append(w + ': era "%s" invalid' % q.get("era"))
    if q.get("difficulty") not in DIFFS: problems.append(w + ': difficulty "%s" invalid' % q.get("difficulty"))
    if q.get("genre") not in GENRES: problems.append(w + ': genre "%s" invalid' % q.get("genre"))
    if q.get("preview") is not None and not re.match(r"^https://\S+$", str(q["preview"])):
        problems.append(w + ": preview is not an https URL")
    if not q.get("song"): problems.append(w + ": missing song")
    if not q.get("artist"): problems.append(w + ": missing artist")
    y = q.get("year")
    if not (isinstance(y, int) and 1985 <= y <= THIS_YEAR):
        problems.append(w + ": year %r outside 1985-%d" % (y, THIS_YEAR))

eras = collections.Counter(q["era"] for q in bank["questions"])
for e in ERAS:
    if eras[e] < 5: problems.append('era "%s" has only %d questions' % (e, eras[e]))

o = io.open(1, "w", encoding="utf-8", closefd=False)
o.write("bank v%s: %d questions\n" % (bank.get("version"), len(bank["questions"])))
o.write("  eras       " + "  ".join("%s=%d" % (e, eras[e]) for e in ERAS) + "\n")
o.write("  difficulty " + "  ".join("%s=%d" % (d, n) for d, n in
        collections.Counter(q["difficulty"] for q in bank["questions"]).most_common()) + "\n")
o.write("  genres     " + "  ".join("%s=%d" % (g, n) for g, n in
        collections.Counter(q.get("genre") for q in bank["questions"]).most_common()) + "\n")
o.write("  clips      %d of %d questions have one\n"
        % (sum(1 for q in bank["questions"] if q.get("preview")), len(bank["questions"])))
if problems:
    o.write("\n%d PROBLEM(S) - CI would reject this:\n" % len(problems))
    for p in problems[:40]: o.write("  " + p + "\n")
    sys.exit(1)
o.write("\nbank looks good\n")
