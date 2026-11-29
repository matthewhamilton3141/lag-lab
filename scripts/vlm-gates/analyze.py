"""Summarize gates.py runs: how well each gate flags wrong "which one" answers, and its cost.

    python analyze.py run7b.jsonl run3b.jsonl [footage7b.jsonl]

Rows from footage.py (they have a "clip") and presq.py (a "question") get their own tables
at the end.

Per model, query and scene kind (target and twin both in view):
  acc        answers on the target / twin / neither
  AUROC      for each per-answer signal, the chance that a right answer scores higher than a
             wrong one (0.5 = no better than a coin; ties count half). Signals:
               logprob  mean log-prob of the first box's tokens (free)
               samples  share of the sampled answers that agree with the greedy one ((1+K)x)
               flip     1 if the mirrored copy of the same frame picked the same ball (2x)
               other    1 if the other model picked the same ball (an extra model)
  consistency  share of answers whose mirrored copy agreed: what the interleaved mirror
             test estimates, at no extra cost, from consecutive frames
  left%      share of answers on the ball further left (50% = no side preference; scenes
             put the target on the left half the time)
Presence ("Is there <query> in the image?"): P(yes) on frames with the target in view vs
frames without it (only the twin, or neither), as an AUROC and the share right at 0.5.
"""
import json
import sys
from collections import defaultdict


def auroc(pos, neg):
    if not pos or not neg:
        return None
    s = 0.0
    for p in pos:
        for n in neg:
            s += 1.0 if p > n else 0.5 if p == n else 0.0
    return s / (len(pos) * len(neg))


allrows = [json.loads(l) for f in sys.argv[1:] for l in open(f)]
rows = [r for r in allrows if "clip" not in r and "question" not in r]
foot = [r for r in allrows if "clip" in r]
presq = [r for r in allrows if "question" in r]
short = lambda m: "7B" if "7B" in m else "3B" if "3B" in m else m
by = defaultdict(list)
for r in rows:
    by[(short(r["model"]), r["query"], r["kind"])].append(r)
pick_of = {(short(r["model"]), r["query"], r["file"]): r["pick"] for r in rows}
models = sorted({short(r["model"]) for r in rows})

f = lambda x: "  -  " if x is None else f"{x:.2f}"
print("Which one: target/twin/none, then AUROC of each gate for right vs wrong (twin) answers")
print(f"{'model':5} {'query':10} {'kind':10} {'T/D/N':>10} {'wrong%':>7} {'logprob':>8} {'samples':>8} {'flip':>6} {'other':>6} {'consist':>8} {'left%':>6}")
for (m, q, kind), rs in sorted(by.items()):
    if kind not in ("crop-ring", "crop-halo", "full-ring"):
        continue
    T = sum(r["pick"] == "T" for r in rs); D = sum(r["pick"] == "D" for r in rs); N = len(rs) - T - D
    ans = [r for r in rs if r["pick"] in "TD"]
    def sig(r, key):
        if key == "logprob":
            return r["lpMean"]
        if key == "samples":
            return sum(s == r["pick"] for s in r["samples"]) / max(1, len(r["samples"])) if r["samples"] else None
        if key == "flip":
            return 1.0 if r["flip"] == r["pick"] else 0.0
        if key == "other":
            others = [mm for mm in models if mm != m]
            if not others:
                return None
            o = pick_of.get((others[0], q, r["file"]))
            return None if o is None else (1.0 if o == r["pick"] else 0.0)
    out = []
    for key in ("logprob", "samples", "flip", "other"):
        vals = [(sig(r, key), r["pick"] == "T") for r in ans]
        if any(v is None for v, _ in vals):
            out.append(None)
            continue
        out.append(auroc([v for v, ok in vals if ok], [v for v, ok in vals if not ok]))
    cons = sum(r["flip"] == r["pick"] for r in ans) / len(ans) if ans else None
    lefts = [r["leftmost"] for r in ans if r.get("leftmost") is not None]
    left = 100 * sum(lefts) / len(lefts) if lefts else None
    qs = "plain" if q == "the black ball" else "descr."
    print(f"{m:5} {qs:10} {kind:10} {f'{T}/{D}/{N}':>10} {100 * D / max(1, T + D):6.0f}% {f(out[0]):>8} {f(out[1]):>8} {f(out[2]):>6} {f(out[3]):>6} {f(cons):>8} {'-' if left is None else f'{left:.0f}%':>6}")

print("\nCost per answer (median ms): one grounding pass, presence question")
for m in models:
    g = sorted(r["groundMs"] for r in rows if short(r["model"]) == m)
    p = sorted(r["presenceMs"] for r in rows if short(r["model"]) == m and r.get("presenceMs") is not None)
    K = max((len(r["samples"]) for r in rows if short(r["model"]) == m), default=0)
    print(f"  {m}: grounding {g[len(g) // 2]} ms (flip 2x{f', samples {1 + K}x = {(1 + K) * g[len(g) // 2]} ms' if K else ''}), presence {p[len(p) // 2] if p else '-'} ms")

print("\nNot here: P(yes) for 'Is there <query>?' with the target in view vs not")
for m in models:
    for q in sorted({r["query"] for r in rows}):
        rs = [r for r in rows if short(r["model"]) == m and r["query"] == q and r.get("pYes") is not None]
        pos = [r["pYes"] for r in rs if r["kind"] in ("crop-ring", "crop-halo")]
        neg_tw = [r["pYes"] for r in rs if r["kind"] == "absent"]
        neg_em = [r["pYes"] for r in rs if r["kind"] == "empty"]
        ok = lambda xs, want: sum((x >= 0.5) == want for x in xs) / len(xs) if xs else None
        box_absent = [r for r in rows if short(r["model"]) == m and r["query"] == q and r["kind"] == "absent"]
        boxed = sum(r["pick"] != "N" for r in box_absent)
        qs = "plain" if q == "the black ball" else "descr."
        print(f"  {m} {qs:7} AUROC vs twin-only {f(auroc(pos, neg_tw))} vs empty {f(auroc(pos, neg_em))} | right at 0.5: present {f(ok(pos, True))} twin-only {f(ok(neg_tw, False))} empty {f(ok(neg_em, False))} | grounding boxed the twin on {boxed}/{len(box_absent)} target-absent frames")

if foot:
    print("\nReal footage (footage.py): one object per clip, so these measure the checks, not identity")
    for m in sorted({short(r["model"]) for r in foot}):
        for clip in sorted({r["clip"] for r in foot}):
            rs = [r for r in foot if short(r["model"]) == m and r["clip"] == clip]
            seen = [r for r in rs if r["seen"]]
            on = sum(bool(r["onObject"]) for r in seen)
            both = [r for r in seen if r["flipSame"] is not None]
            right = [r for r in both if r["onObject"]]
            fa = sum(not r["flipSame"] for r in right)
            pos = [r["pYes"] for r in seen if r["pYes"] is not None]
            neg = [r["pYesHalf"] for r in seen if r.get("pYesHalf") is not None]
            ok = lambda xs, want: sum((x >= 0.5) == want for x in xs) / len(xs) if xs else None
            print(f"  {m} {clip:7} frames {len(rs)} (object seen {len(seen)}) | box on the object {on}/{len(seen)}"
                  f" | mirror disagreed on {fa}/{len(right)} right answers"
                  f" | P(yes) whole frame vs the half without it: AUROC {f(auroc(pos, neg))},"
                  f" right at 0.5 {f(ok(pos, True))} / {f(ok(neg, False))} (n {len(pos)} / {len(neg)})")

if presq:
    print("\nPresence wording (presq.py): share answered yes (P(yes) >= 0.5) per scene kind")
    kinds = ["alone", "crop-halo", "absent", "empty"]
    print(f"  {'question':8} " + " ".join(f"{k:>10}" for k in kinds) + "   AUROC target in view vs not")
    for q in dict.fromkeys(r["question"] for r in presq):
        rs = [r for r in presq if r["question"] == q]
        yes = lambda k: [r["pYes"] >= 0.5 for r in rs if r["kind"] == k]
        cells = [f"{100 * sum(yes(k)) / len(yes(k)):9.0f}%" if yes(k) else "         -" for k in kinds]
        pos = [r["pYes"] for r in rs if r["kind"] in ("alone", "crop-halo")]
        neg = [r["pYes"] for r in rs if r["kind"] in ("absent", "empty")]
        print(f"  {q:8} " + " ".join(cells) + f"   {f(auroc(pos, neg))}")
