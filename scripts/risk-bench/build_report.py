#!/usr/bin/env python3
"""build_report.py - assemble evals/risk-model-report.json from the Node eval and the Python benchmark.

    node scripts/eval-risk-model.js --corpus <corpus> --json > /private/eval.json
    python3 scripts/risk-bench/build_report.py --eval /private/eval.json --bench /private/bench.json [--tabpfn /private/tabpfn.json] --out evals/risk-model-report.json

Aggregate metrics only. The source path is redacted; no row content is copied.
"""
import argparse, json, datetime

KEEP = [
    ("baseline-baserate", "Constant base-rate predictor (what lift is measured against)"),
    ("adaboost-incumbent", "AdaBoost stumps as shipped (leak-free since #6458)"),
    ("logreg:struct:raw", "L2 logistic regression, structural + history features"),
    ("logreg:struct:isotonic", "  + isotonic calibration + split-conformal"),
    ("logreg:struct+emb:raw", "L2 logistic regression, + sentence embeddings (16 PCA dims)"),
    ("logreg:struct+emb:isotonic", "  + isotonic calibration + split-conformal"),
    ("lightgbm:struct:raw", "LightGBM, structural + history features"),
    ("lightgbm:struct:isotonic", "  + isotonic calibration + split-conformal"),
    ("lightgbm:struct+emb:raw", "LightGBM, + sentence embeddings (16 PCA dims)"),
    ("lightgbm:struct+emb:isotonic", "  + isotonic calibration + split-conformal"),
    ("xgboost:struct+emb:raw", "XGBoost, + sentence embeddings (16 PCA dims)"),
    ("xgboost:struct+emb:isotonic", "  + isotonic calibration + split-conformal"),
    ("tabpfn:struct:raw", "TabPFN v2 (reference only: Python/torch runtime cannot ship in the hook)"),
    ("tabpfn:struct:isotonic", "  + isotonic calibration + split-conformal"),
]

def r(v, d=4):
    return None if v is None else round(v, d)

def slim(split):
    out = {"folds": split["folds"], "foldsBeatingBaseline": split["foldsBeatingBaseline"]}
    for k in ("lift", "rocAuc", "mcc", "brier", "ece", "coverage", "askRate", "confidentWrongRate"):
        if k in split:
            out[k] = r(split[k]["mean"])
            if "ci95" in split[k]: out[k + "Ci95"] = [r(v) for v in split[k]["ci95"]]
    return out

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--eval", required=True); ap.add_argument("--bench", required=True); ap.add_argument("--tabpfn"); ap.add_argument("--out", required=True)
    ap.add_argument("--leaky", help="benchmark JSON produced by the pre-fix code (52c0abf), for the retired-numbers row")
    a = ap.parse_args()
    ev = json.load(open(a.eval)); bench = json.load(open(a.bench))
    models = dict(bench["models"])
    if a.tabpfn:
        tp = json.load(open(a.tabpfn))
        for k, v in tp["models"].items():
            if k.startswith("tabpfn"): models[k] = v
    table = []
    for key, label in KEEP:
        if key not in models: continue
        table.append({"model": key, "label": label, **{sp: slim(models[key][sp]) for sp in ("iid", "novel", "time") if sp in models[key]}})
    if a.leaky:
        lk = json.load(open(a.leaky))["models"].get("adaboost-asLogged")
        if lk:
            table.insert(1, {"model": "adaboost-leaky-pre-fix", "label": "AdaBoost on features as logged, before #6458 (label leak; retired, shown for scale)", **{sp: slim(lk[sp]) for sp in ("iid", "novel", "time")}})
    today = datetime.date.today().isoformat()
    ev = dict(ev)
    ev["source"] = "private feedback telemetry (redacted path); %d rows, %s to %s" % (ev["rows"], ev["dateRange"][0][:10], ev["dateRange"][1][:10])
    report = {
        "_provenance": {
            "generatedAt": today,
            "generator": "node scripts/eval-risk-model.js --corpus <private corpus> --json; python3 scripts/risk-bench/bench_risk_models.py; python3 scripts/risk-bench/build_report.py",
            "corpus": "operator feedback telemetry, PRIVATE, not distributable; row count and metrics only. %d unique rows merged by id from the three feedback-sequences.jsonl stores on the operator's machine (~/.thumbgate, ~/workspace/.thumbgate, ~/workspace/projects/.thumbgate). Real telemetry, no synthetic rows." % ev["rows"],
            "note": "Leak-free. The 2026-07-29 figures (1,791 rows; IID AUC 0.887, novel lift -0.105) were measured with each row's own verdict inside the sequence features and are retracted; that corpus no longer exists on disk. 'splits' holds iid, novel (whole action types held out) and a rolling-origin time split, each with the calibration + conformal guard the advisory now uses. 'benchmark' holds every candidate scored on the same folds.",
        },
        **{k: ev[k] for k in ev if k != "source"},
        "source": ev["source"],
        "benchmark": {
            "alpha": bench["alpha"],
            "embeddingModel": bench.get("embeddingModel"),
            "featureCount": len(bench["features"]),
            "splits": bench["splits"],
            "note": "Each train fold is split again into fit and calibration parts (group-aware for novel, past/future for time). Isotonic calibration and split-conformal thresholds are fitted on the calibration part only. Lift is accuracy at 0.5 minus the majority-class accuracy of the test fold.",
            "table": table,
        },
    }
    json.dump(report, open(a.out, "w"), indent=2)
    open(a.out, "a").write("\n")
    print("wrote", a.out, len(table), "benchmark rows")

if __name__ == "__main__":
    main()
