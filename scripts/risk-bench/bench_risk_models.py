#!/usr/bin/env python3
"""bench_risk_models.py - offline benchmark of risk-model candidates on frozen ThumbGate splits.

    node scripts/risk-bench-export.js --corpus ~/.thumbgate/feedback-sequences.jsonl --out /private/bench-input.json
    node scripts/risk-bench-embed.js  --in /private/bench-input.json --out /private/bench-embeddings.json   # optional
    python3 scripts/risk-bench/bench_risk_models.py --in /private/bench-input.json [--emb /private/bench-embeddings.json] --out report.json

Offline only (numpy, scikit-learn, lightgbm, xgboost; tabpfn as an optional reference). Nothing here
runs in the hook: the shipped model is exported to JSON and scored by scripts/risk-model-v2.js.

Every candidate is scored on the SAME folds the incumbent AdaBoost is scored on (iid, novel group
held-out, rolling-origin time). Metrics are ports of scripts/model-eval.js so numbers are comparable.
Each train fold is split again into fit and calibration parts (group-aware for novel, past/future
for time). Calibration (isotonic) and split-conformal sets are fitted on the calibration part only.
The output holds aggregate metrics only: never raw rows.
"""
import argparse, json, math, sys, time, warnings
import numpy as np

warnings.filterwarnings("ignore")

# ---- metrics: ports of scripts/model-eval.js --------------------------------------------------
def evaluate(p, y, thr=0.5):
    p = np.asarray(p, float); y = np.asarray(y, int)
    n = len(y); pos = int(y.sum()); base = pos / n if n else 0
    pred = (p >= thr).astype(int)
    tp = int(((pred == 1) & (y == 1)).sum()); fp = int(((pred == 1) & (y == 0)).sum())
    tn = int(((pred == 0) & (y == 0)).sum()); fn = int(((pred == 0) & (y == 1)).sum())
    acc = (tp + tn) / n
    den = math.sqrt((tp + fp) * (tp + fn) * (tn + fp) * (tn + fn))
    mcc = ((tp * tn) - (fp * fn)) / den if den > 0 else 0.0
    auc = None
    if 0 < pos < n:
        order = np.argsort(p, kind="mergesort"); ps = p[order]; ys = y[order]
        ranks = np.empty(n); i = 0
        while i < n:
            j = i
            while j + 1 < n and ps[j + 1] == ps[i]: j += 1
            ranks[i:j + 1] = (i + 1 + j + 1) / 2; i = j + 1
        auc = (ranks[ys == 1].sum() - pos * (pos + 1) / 2) / (pos * (n - pos))
    brier = float(((p - y) ** 2).mean())
    pc = np.clip(p, 0, 0.999999); slot = np.minimum(9, np.floor(pc * 10).astype(int)); ece = 0.0
    for b in range(10):
        m = slot == b
        if m.any(): ece += m.sum() / n * abs(pc[m].mean() - y[m].mean())
    return dict(lift=acc - max(base, 1 - base), acc=acc, rocAuc=auc, mcc=mcc, brier=brier, ece=ece)

# ---- conformal ----------------------------------------------------------------------------------
def conformal_q(p_cal, y_cal, alpha):
    s = np.where(y_cal == 1, 1 - p_cal, p_cal)  # 1 - p(true class)
    n = len(s); k = math.ceil((n + 1) * (1 - alpha))
    return 1.0 if k > n else float(np.sort(s)[k - 1])

def conformal_eval(p, y, q):
    in1 = (1 - p) <= q; in0 = p <= q
    covered = np.where(y == 1, in1, in0)
    single = in1 ^ in0
    decided_pred = np.where(in1 & ~in0, 1, 0)
    sel = single
    sel_acc = float((decided_pred[sel] == y[sel]).mean()) if sel.any() else None
    # confident wrong decisions: a singleton set that excludes the truth
    wrong = float((sel & (decided_pred != y)).mean())
    return dict(coverage=float(covered.mean()), askRate=float(1 - sel.mean()), selectiveAcc=sel_acc, confidentWrongRate=wrong)

# ---- calibration ----------------------------------------------------------------------------------
def fit_isotonic(p, y):
    from sklearn.isotonic import IsotonicRegression
    iso = IsotonicRegression(out_of_bounds="clip", y_min=0.001, y_max=0.999)
    iso.fit(p, y); return iso

def fit_platt(p, y):
    from sklearn.linear_model import LogisticRegression
    z = np.log(np.clip(p, 1e-4, 1 - 1e-4) / (1 - np.clip(p, 1e-4, 1 - 1e-4))).reshape(-1, 1)
    lr = LogisticRegression(C=1.0).fit(z, y)
    return lambda q: lr.predict_proba(np.log(np.clip(q, 1e-4, 1 - 1e-4) / (1 - np.clip(q, 1e-4, 1 - 1e-4))).reshape(-1, 1))[:, 1]

# ---- models ---------------------------------------------------------------------------------------
def make_model(name, seed):
    if name == "logreg":
        from sklearn.pipeline import make_pipeline
        from sklearn.preprocessing import StandardScaler
        from sklearn.linear_model import LogisticRegression
        return make_pipeline(StandardScaler(), LogisticRegression(C=0.1, max_iter=2000))
    if name == "lightgbm":
        import lightgbm as lgb
        return lgb.LGBMClassifier(n_estimators=150, learning_rate=0.05, num_leaves=7, max_depth=3, min_child_samples=15,
                                  subsample=0.8, subsample_freq=1, colsample_bytree=0.8, reg_lambda=1.0, random_state=seed, verbose=-1, n_jobs=1)
    if name == "xgboost":
        import xgboost as xgb
        return xgb.XGBClassifier(n_estimators=150, learning_rate=0.05, max_depth=3, subsample=0.8, colsample_bytree=0.8,
                                 reg_lambda=1.0, min_child_weight=2, random_state=seed, verbosity=0, n_jobs=1)
    if name == "tabpfn":
        from tabpfn import TabPFNClassifier
        return TabPFNClassifier(device="cpu", random_state=seed, n_estimators=1)
    raise ValueError(name)

def inner_split(train_idx, split_kind, rows, seed):
    train_idx = np.asarray(train_idx)
    if split_kind == "time":
        order = sorted(train_idx, key=lambda i: (rows[i]["timestamp"], i))
        cut = int(len(order) * 0.75); return np.array(order[:cut]), np.array(order[cut:])
    rng = np.random.RandomState(seed)
    if split_kind == "novel":
        groups = sorted({rows[i]["group"] for i in train_idx}); rng.shuffle(groups)
        cal_groups = set(groups[: max(1, len(groups) // 4)])
        cal = np.array([i for i in train_idx if rows[i]["group"] in cal_groups])
        fit = np.array([i for i in train_idx if rows[i]["group"] not in cal_groups])
        return fit, cal
    y = np.array([rows[i]["label"] for i in train_idx]); fit = []; cal = []
    for cls in (0, 1):
        members = train_idx[y == cls].copy(); rng.shuffle(members); c = len(members) // 4
        cal += list(members[:c]); fit += list(members[c:])
    return np.array(fit), np.array(cal)

def summarize(list_of_dicts, key):
    vals = [d[key] for d in list_of_dicts if d.get(key) is not None]
    if not vals: return None
    # Percentile bootstrap over folds (2000 resamples, fixed seed). Folds share rows, so this is
    # an approximate interval for the mean across resplits, not an exact sampling interval.
    rng = np.random.RandomState(0); arr = np.array(vals, float)
    boots = arr[rng.randint(0, len(arr), size=(2000, len(arr)))].mean(axis=1)
    return dict(mean=float(arr.mean()), sd=float(arr.std()), ci95=[float(np.percentile(boots, 2.5)), float(np.percentile(boots, 97.5))])

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--in", dest="inp", required=True); ap.add_argument("--emb"); ap.add_argument("--out", required=True)
    ap.add_argument("--alpha", type=float, default=0.1); ap.add_argument("--models", default="logreg,lightgbm,xgboost")
    ap.add_argument("--tabpfn", action="store_true")
    ap.add_argument("--max-folds", type=int, default=0, help="limit iid/novel resamples (TabPFN on CPU is slow)")
    ap.add_argument("--only-splits", default="", help="comma list, e.g. novel,time")
    a = ap.parse_args()
    bench = json.load(open(a.inp)); rows = bench["rows"]
    names = sorted(rows[0]["features"].keys())
    X = np.array([[float(r["features"][k]) for k in names] for r in rows]); y = np.array([int(r["label"]) for r in rows])
    E = None; emb_model = None
    if a.emb:
        e = json.load(open(a.emb)); E = np.array(e["vectors"], float); emb_model = e.get("model")
    feature_sets = {"struct": None}
    if E is not None: feature_sets["struct+emb"] = "emb"
    models = [m for m in a.models.split(",") if m]
    if a.tabpfn: models.append("tabpfn")
    results = {}; timing = {}

    def add(key, split, metrics):
        results.setdefault(key, {}).setdefault(split, []).append(metrics)

    for split, folds in bench["splits"].items():
        if a.only_splits and split not in a.only_splits.split(","): continue
        if a.max_folds and split != "time": folds = folds[: a.max_folds]
        for fi, fold in enumerate(folds):
            tr = np.array(fold["train"], dtype=int); te = np.array(fold["test"], dtype=int)
            if len(tr) == 0 or len(te) == 0 or len(set(y[tr].tolist())) < 2:
                print("skip unavailable fold", split, fi, file=sys.stderr, flush=True); continue
            yte = y[te]
            # incumbent AdaBoost, scored by its own JS code
            for variant in sorted(bench["adaboost"].keys()):
                p = np.array(bench["adaboost"][variant][split][fi], float)
                add("adaboost-" + variant, split, evaluate(p, yte))
            # majority / base-rate predictor (what "lift" is measured against)
            add("baseline-baserate", split, evaluate(np.full(len(te), y[tr].mean()), yte))
            fit, cal = inner_split(tr, split, rows, seed=fi)
            fit = np.asarray(fit, dtype=int); cal = np.asarray(cal, dtype=int)
            # an inner fit with < 2 rows or one class cannot train calibrated variants; raw still runs
            fit_ok = len(fit) >= 2 and len(set(y[fit].tolist())) >= 2 and len(cal) > 0
            print("fold", split, fi, file=sys.stderr, flush=True)
            for fs_name, extra in feature_sets.items():
                def mat(idx, pca=None):
                    base = X[idx]
                    if extra == "emb" and pca is not None:
                        return np.hstack([base, pca.transform(E[idx])])
                    return base
                pca = None
                if extra == "emb" and fit_ok:
                    from sklearn.decomposition import PCA
                    pca = PCA(n_components=max(1, min(16, len(fit) - 1, E.shape[1])), random_state=0).fit(E[fit])
                for mname in models:
                    if mname == "tabpfn" and fs_name != "struct": continue
                    key = mname + ":" + fs_name
                    try:
                        # raw: trained on the WHOLE outer train fold, like the incumbent's probe
                        full = make_model(mname, fi)
                        if extra == "emb":
                            from sklearn.decomposition import PCA
                            pca_full = PCA(n_components=max(1, min(16, len(tr) - 1, E.shape[1])), random_state=0).fit(E[tr])
                        else:
                            pca_full = None
                        t0 = time.time(); full.fit(mat(tr, pca_full), y[tr])
                        p_raw = full.predict_proba(mat(te, pca_full))[:, 1]
                        timing.setdefault(key, []).append(time.time() - t0)
                    except Exception as err:
                        print("skip", key, split, fi, err, file=sys.stderr); continue
                    raw = evaluate(p_raw, yte)
                    try:
                        # calibrated variants: fit part only, calibrator on held-out cal part
                        if not fit_ok: raise ValueError("inner fit unavailable (empty or single-class)")
                        model = make_model(mname, fi)
                        model.fit(mat(fit, pca), y[fit])
                        p_cal = model.predict_proba(mat(cal, pca))[:, 1]; p_te = model.predict_proba(mat(te, pca))[:, 1]
                    except Exception as err:
                        # keep the raw result so every model is scored on the same folds
                        add(key + ":raw", split, raw); print("calibration fit failed", key, split, fi, err, file=sys.stderr); continue
                    if len(set(y[cal].tolist())) < 2:
                        # single-class calibration slice: calibrated variants are undefined here
                        add(key + ":raw", split, raw); print("calibration slice single-class", key, split, fi, file=sys.stderr)
                        continue
                    # isotonic on one half of the calibration rows, conformal quantile on the other
                    rng2 = np.random.RandomState(fi + 7); order = rng2.permutation(len(cal)); h = len(cal) // 2
                    ia, ib = order[:h], order[h:]
                    iso = fit_isotonic(p_cal[ia], y[cal][ia]); p_iso = iso.predict(p_te); p_cal_iso = iso.predict(p_cal)
                    cal_m = evaluate(p_iso, yte)
                    platt = fit_platt(p_cal, y[cal]); plt_m = evaluate(platt(p_te), yte)
                    q = conformal_q(p_cal_iso[ib], y[cal][ib], a.alpha); conf = conformal_eval(p_iso, yte, q)
                    # guarded: if the model cannot beat the base rate on the held-out calibration part, fall back
                    cal_lift = evaluate(p_cal_iso, y[cal])["lift"]
                    guarded = cal_m if cal_lift > 0 else evaluate(np.full(len(te), y[fit].mean()), yte)
                    add(key + ":raw", split, raw); add(key + ":isotonic", split, {**cal_m, **conf})
                    add(key + ":platt", split, plt_m); add(key + ":guarded", split, {**guarded, "fellBack": cal_lift <= 0})
    out = {"rows": len(rows), "positives": int(y.sum()), "dateRange": [min(r["timestamp"] for r in rows), max(r["timestamp"] for r in rows)],
           "features": names, "embeddingModel": emb_model, "alpha": a.alpha, "splits": {k: len(v) for k, v in bench["splits"].items()}, "models": {}}
    for key, per_split in results.items():
        out["models"][key] = {}
        for split, lst in per_split.items():
            s = {m: summarize(lst, m) for m in ("lift", "rocAuc", "mcc", "brier", "ece", "coverage", "askRate", "selectiveAcc", "confidentWrongRate")}
            s = {k: v for k, v in s.items() if v is not None}
            s["folds"] = len(lst); s["foldsBeatingBaseline"] = int(sum(1 for d in lst if d["lift"] > 0))
            if "fellBack" in lst[0]: s["foldsFellBack"] = int(sum(1 for d in lst if d["fellBack"]))
            out["models"][key][split] = s
    out["fitSeconds"] = {k: float(np.mean(v)) for k, v in timing.items()}
    json.dump(out, open(a.out, "w"), indent=1)
    print("wrote", a.out)

if __name__ == "__main__":
    main()
