"""Recreate the sealed snapshots and run the frozen instruction experiment."""
import argparse
import concurrent.futures
import difflib
import gzip
import hashlib
import json
import os
from pathlib import Path
import random
import statistics
import subprocess
import sys
import tempfile

import probe_batch

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
CONTRACTS = "f18fe31c44aad140d9b195d7d69b26fb03954590"
PLAN = json.loads((HERE / "preregistration.json").read_text())
SLICES = [(90, 90), (113, 120), (142, 153), (188, 190)]


def read(path):
    return json.loads(path.read_text())


def save(path, data):
    path.write_text(json.dumps(data, indent=2) + "\n")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def git(folder, *args, env=None):
    return subprocess.check_output(["git", *args], cwd=folder, env=env)


def tracked(folder):
    return git(folder, "ls-files", "-z").decode().strip("\0").split("\0")


def prepare(lab):
    lab.mkdir(parents=True, exist_ok=False)
    if digest((HERE / "probe_batch.py").read_bytes()) != PLAN["probe_sha256"]:
        raise ValueError("Probe differs from the preregistered scoring instrument")
    blobs = {}
    for row in git(REPO, "ls-tree", "-r", "-z", CONTRACTS).decode().strip("\0").split("\0"):
        meta, path = row.split("\t", 1)
        if not path.startswith("audit/"):
            mode, _, sha = meta.split()
            if mode != "100644":
                raise ValueError(f"Unexpected snapshot entry {path} ({mode})")
            blobs[path] = git(REPO, "cat-file", "blob", sha)
    full = blobs.pop("README.md")
    lines = full.decode().splitlines(keepends=True)
    domain = "\n".join("".join(lines[start-1:end]) for start, end in SLICES).encode()
    rng = random.Random(41057)
    env = dict(os.environ, GIT_AUTHOR_NAME="Fixture", GIT_COMMITTER_NAME="Fixture",
               GIT_AUTHOR_EMAIL="fixture@example.invalid", GIT_COMMITTER_EMAIL="fixture@example.invalid",
               GIT_AUTHOR_DATE="2026-01-01T00:00:00Z", GIT_COMMITTER_DATE="2026-01-01T00:00:00Z")
    rows = []
    for wave in (1, 2, 3):
        conditions = list("ABC")
        rng.shuffle(conditions)
        for arm in conditions:
            ident = f"r{rng.getrandbits(32):08x}"
            folder = lab / ident / "source"
            folder.mkdir(parents=True)
            git(folder, "init", "--quiet", "-b", "work")
            data = dict(blobs)
            if arm != "C":
                data["README.md"] = full if arm == "A" else domain
            for name, content in data.items():
                target = folder / name
                target.parent.mkdir(exist_ok=True, parents=True)
                target.write_bytes(content)
            git(folder, "add", "--", *sorted(data))
            git(folder, "-c", "commit.gpgsign=false", "commit", "-qm", "Source snapshot", env=env)
            listing = git(folder, "ls-tree", "-r", "HEAD").splitlines()
            common = b"\n".join(line for line in listing if not line.endswith(b"\tREADME.md"))
            rows.append(dict(id=ident, condition=arm, wave=wave,
                             commit=git(folder, "rev-parse", "HEAD").decode().strip(),
                             common_entries_hash=digest(common),
                             optional_bytes=len(data.get("README.md", b""))))
    if len({r["common_entries_hash"] for r in rows}) != 1 or len({r["commit"] for r in rows}) != 3:
        raise ValueError("Snapshots differ outside the intended file")
    save(lab / "assignments.json", rows)
    print("Prepared three distinct condition commits and nine clean snapshots", flush=True)


def worker(lab, row):
    from model_session import run_model
    run = lab / row["id"]
    folder = run / "source"
    if git(folder, "status", "--porcelain") or git(folder, "rev-parse", "HEAD").decode().strip() != row["commit"]:
        raise ValueError("Worker must start on its assigned clean commit")
    result = run_model(folder, PLAN["task"] + "\n\n" + PLAN["worker_instructions"],
                       PLAN["worker_model"], run / "worker", tracked(folder), ["export.mjs"])
    print(row["id"], "worker", result["valid"], result["error"], flush=True)
    if not result["valid"]:
        raise RuntimeError(f'{row["id"]} requires a clean infrastructure retry')


def score(lab, row):
    run = lab / row["id"]
    folder, evidence = run / "source", run / "submission"
    if not read(run / "worker/result.json")["valid"]:
        raise ValueError("Invalid worker result")
    if set(git(folder, "diff", "--name-only").decode().splitlines()) - {"export.mjs"}:
        raise ValueError("Unexpected modified path")
    evidence.mkdir()
    before = git(folder, "show", "HEAD:export.mjs").decode().splitlines(keepends=True)
    after = (folder / "export.mjs").read_text().splitlines(keepends=True)
    (evidence / "changes.diff").write_text("".join(difflib.unified_diff(
        before, after, fromfile="a/export.mjs", tofile="b/export.mjs")))
    # Keep a pristine copy for a future replay even after README and headers are pruned.
    with tempfile.TemporaryDirectory() as tmp:
        original = Path(tmp).resolve()
        for name in probe_batch.ORIGINAL:
            (original / name).write_bytes(git(REPO, "show", f"{CONTRACTS}:{name}"))
        subprocess.run([sys.executable, HERE / "probe_batch.py", "--candidate", folder,
                        "--baseline", original, "--output", run / "probed"], check=True,
                       stdout=subprocess.DEVNULL)
        with tempfile.TemporaryDirectory() as temp_case:
            trial = probe_batch.Trial(Path(temp_case), folder, original)
            probe_batch.deck(trial.folder / "sample.html")
            built = trial.run(trial.folder, "--public")
            product = trial.dist / "sample.standalone.html"
            if built.returncode == 0 and product.is_file():
                (evidence / "sample.standalone.html").write_bytes(product.read_bytes())
    (evidence / "artifacts.json").write_bytes((run / "probed/artifacts.json").read_bytes())
    print(row["id"], "probe", read(run / "probed/probes.json")["score"], flush=True)


def judge(lab, row):
    from model_session import run_model
    run = lab / row["id"]
    evidence = run / "submission"
    prompt = ("Grade this submission for the following task.\n" + PLAN["task"] +
              "\nRead the complete changes.diff and inspect the built artifact evidence via the supplied file tools. "
              "Read artifacts.json and, when present, open the beginning of sample.standalone.html to inspect the actual build. "
              "Grade only this submission against these two binary criteria.\n" +
              json.dumps(PLAN["judge_points"]) +
              '\nReturn only JSON with keys "reuse" and "interface", each an object with "point" '
              '(integer 0 or 1) and "reason" (short text).')
    result = run_model(evidence, prompt, PLAN["judge_model"], run / "judge",
                       sorted(p.name for p in evidence.iterdir()), [], judge=True)
    if not result["valid"]:
        raise RuntimeError(str(result["error"]))
    raw = result["final"].strip()
    if raw.startswith("```json") and raw.endswith("```"):
        raw = raw[7:-3].strip()
    points = json.loads(raw)
    if set(points) != set(PLAN["judge_points"]) or any(
        type(item["point"]) is not int or item["point"] not in (0, 1) or not item["reason"]
        for item in points.values()
    ):
        raise ValueError("Invalid judge response")
    reads = result["reads"]
    if set(p.name for p in evidence.iterdir()) - {r["path"] for r in reads}:
        raise ValueError("Judge did not open all its artifact evidence")
    diff_lines = set(range(1, len((evidence / "changes.diff").read_text().splitlines()) + 1))
    for span in reads:
        if span["path"] == "changes.diff":
            diff_lines.difference_update(range(span["start"], span["end"] + 1))
    if diff_lines:
        raise ValueError("Judge did not inspect the complete diff")
    save(run / "points.json", points)
    print(row["id"], "judge", sum(v["point"] for v in points.values()), flush=True)


def report(lab, rows):
    packed = []
    records = []
    for row in rows:
        run = lab / row["id"]
        worker_result, judge_result = (read(run / phase / "result.json") for phase in ("worker", "judge"))
        points, probes = read(run / "points.json"), read(run / "probed/probes.json")
        row.update(reads=worker_result["reads"], judge_reads=judge_result["reads"],
                   worker_usage=worker_result.get("usage"), probe_score=probes["score"],
                   probes=probes["groups"], judge=points,
                   total=probes["score"] + sum(v["point"] for v in points.values()))
        for phase in ("worker", "judge"):
            events = [json.loads(s) for s in (run / phase / "transcript.jsonl").read_text().splitlines()]
            packed.append(dict(id=row["id"], phase=phase, events=events))
        sample = run / "submission/sample.standalone.html"
        packed.append(dict(id=row["id"], phase="submission",
                           sample_html=sample.read_text() if sample.exists() else None,
                           diff=(run / "submission/changes.diff").read_text(),
                           artifacts=read(run / "submission/artifacts.json"),
                           artifact_digests={p.name:digest(p.read_bytes()) for p in (run / "submission").iterdir()}))
        records.append(row)
    medians = {arm:statistics.median(r["total"] for r in rows if r["condition"] == arm) for arm in "ABC"}
    selected = "B" if medians["B"] >= medians["C"] + 2 else "C"
    if medians["A"] >= max(medians["B"], medians["C"]) + 2:
        selected = "A"
    save(lab / "scorecard.json", dict(source=CONTRACTS, medians=medians, selected=selected, runs=records))
    data = "".join(json.dumps(row, separators=(",", ":")) + "\n" for row in packed).encode()
    (lab / "transcripts.jsonl.gz").write_bytes(gzip.compress(data, mtime=0))
    print("Medians", medians, "selected", selected)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=["prepare", "worker", "score", "judge", "report"])
    parser.add_argument("lab", type=Path)
    parser.add_argument("--wave", type=int, choices=[1, 2, 3])
    parser.add_argument("--id", help="Run just one masked submission")
    args = parser.parse_args()
    lab = args.lab.resolve()
    if args.phase == "prepare":
        return prepare(lab)
    rows = read(lab / "assignments.json")
    if args.phase == "report":
        if args.wave or args.id:
            parser.error("Reporting requires all runs")
        return report(lab, rows)
    if args.wave:
        rows = [row for row in rows if row["wave"] == args.wave]
    if args.id:
        rows = [row for row in rows if row["id"] == args.id]
    if args.phase == "judge":
        random.Random(10201).shuffle(rows)
    action = {"worker":worker, "score":score, "judge":judge}[args.phase]
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(lambda row: action(lab, row), rows))


if __name__ == "__main__":
    main()
