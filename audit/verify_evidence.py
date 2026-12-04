"""Offline verification of the sealed instruction experiment and its recorded observations."""
import argparse
import ast
from collections import Counter
import difflib
import gzip
import hashlib
import json
from pathlib import Path
import random
import re
import statistics
import subprocess
import sys
import tempfile
import uuid

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
PREREG = "e373edf15bda336ff0bcff702d54ead073c9d0ab"
SOURCE = "f18fe31c44aad140d9b195d7d69b26fb03954590"
TRANSPORT = "a90d61329ef047628607658847425a94140be672"
SUPPLIED_REGISTRATION = "05a2fd0890b4dae79c79d5996275f7b4c9694313"
PROBES = ["ordinary", "immediate_files", "outside_with_spaces", "public_upgrade",
          "private_options", "ambiguous_output", "empty_input", "existing_interfaces"]


def check(ok, why):
    if not ok:
        raise ValueError(why)


def git(*args):
    return subprocess.check_output(["git", "-C", str(REPO), *args])


def sha(data):
    return hashlib.sha256(data).hexdigest()


def object_id(kind, data):
    return hashlib.sha1(kind.encode() + b" " + str(len(data)).encode() + b"\0" + data).digest()


def tree_id(files):
    entries = []
    directories = {}
    for path, data in files.items():
        name, slash, rest = path.partition("/")
        if slash:
            directories.setdefault(name, {})[rest] = data
        else:
            entries.append((name, b"100644", object_id("blob", data)))
    for name, children in directories.items():
        entries.append((name + "/", b"40000", tree_id(children)))
    tree = b"".join(mode + b" " + key.rstrip("/").encode() + b"\0" + digest
                    for key, mode, digest in sorted(entries))
    return object_id("tree", tree)


def snapshots():
    files = {}
    common_entries = []
    for entry in git("ls-tree", "-r", "-z", SOURCE).rstrip(b"\0").split(b"\0"):
        meta, rawpath = entry.split(b"\t", 1)
        path = rawpath.decode()
        if path.startswith("audit/"):
            continue
        mode, kind, digest = meta.split()
        check((mode, kind) == (b"100644", b"blob"), "unexpected mode in source snapshot")
        files[path] = git("cat-file", "blob", digest)
        if path != "README.md":
            common_entries.append(entry)
    full = files.pop("README.md")
    check(full == git("show", f"{PREREG}:README.md"), "unexpected original README")
    lines = full.splitlines(keepends=True)
    reduced = b"\n".join(b"".join(lines[a-1:b]) for a, b in ((90, 90), (113, 120), (142, 153), (188, 190)))
    snapshots_by_arm = {}
    for arm, doc in (("A", full), ("B", reduced), ("C", b"")):
        source = dict(files)
        if doc:
            source["README.md"] = doc
        person = b"Fixture <fixture@example.invalid> 1767225600 +0000\n"
        commit = (b"tree " + tree_id(source).hex().encode() + b"\nauthor " + person +
                  b"committer " + person + b"\nSource snapshot\n")
        snapshots_by_arm[arm] = source, object_id("commit", commit).hex()
    return snapshots_by_arm, sha(b"\n".join(common_entries))


def expected_prompt(plan, judge, files, mode):
    if not judge:
        text = plan["task"] + "\n\n" + plan["worker_instructions"]
        if mode == "supplied":
            text += ("\n\nRepository context supplied for this checkout follows.\n<repository_context>\n" +
                     files.get("README.md", b"").decode() + "</repository_context>")
        return text
    return ("Grade this submission for the following task.\n" + plan["task"] +
            "\nRead the complete changes.diff and inspect the built artifact evidence via the supplied file tools. "
            "Read artifacts.json and, when present, open the beginning of sample.standalone.html to inspect the actual build. "
            "Grade only this submission against these two binary criteria.\n" +
            json.dumps(plan["judge_points"]) +
            '\nReturn only JSON with keys "reuse" and "interface", each an object with "point" '
            '(integer 0 or 1) and "reason" (short text).')


def parse_call(event, names):
    name = event["name"]
    if name == "exec":
        match = re.fullmatch(r"\s*text\s*\(\s*await\s+tools\.(\w+)\s*\(\s*(\{.*\})\s*\)\s*\)\s*;?\s*",
                             event["input"], re.S)
        check(match, "unaudited wrapper code")
        name, args = match[1], json.loads(match[2])
    else:
        args = json.loads(event["arguments"])
    check(name in names and isinstance(args, dict), "unrecognized raw tool call")
    return name, args


def replay(events, files, plan, judge, mode="primary"):
    # Normalize the same way Python's read_text() handles newlines.
    contents = {name: data.decode().replace("\r\n", "\n").replace("\r", "\n")
                for name, data in files.items()}
    names = {"list_files", "read_lines"} | (set() if judge else {"replace_text"})
    config, start = events[:2]
    model = plan["judge_model" if judge else "worker_model"]
    check(config["event"] == "configuration" and config["model"] == model and
          config["judge"] is judge and config["capability_roots"] == [] and
          config["environments"] == [] and config["cwd_contains_files"] is False and
          config["allow_read"] == sorted(contents) and config["tools"] == sorted(names) and
          config["allow_edit"] == ([] if judge else ["export.mjs"]), "unexpected broker configuration")
    check(config["prompt"] == expected_prompt(plan, judge, files, mode), "model received a different task or rubric")
    check(start["event"] == "started" and start["instruction_sources"] == [] and start["model"] == model
          and start["sandbox"] == {"type": "readOnly", "networkAccess": False} and
          start["approval"] == "never", "bootstrap evidence mismatch")
    check(events[-1] == {"event": "result", "valid": True, "error": None}, "session was invalid")
    thread = str(uuid.UUID(start["thread_id"]))
    check(thread == start["thread_id"], "invalid thread id")
    raw, observed, spans, finals = [], [], [], []
    call_ids = set()
    for event in events[2:-1]:
        kind = event["event"]
        if kind == "raw_call":
            raw.append(parse_call(event, names))
        elif kind == "item":
            check(event["kind"] in ("reasoning", "agentMessage", "userMessage", "dynamicToolCall", "functionCallOutput")
                  and event["stage"] in ("item/started", "item/completed"), "unrecognized native item")
        elif kind == "message":
            if event["phase"] == "final_answer":
                finals.append(event["text"])
        elif kind == "server_error":
            check(event["retry"], "unrecovered transport error")
        elif kind == "tool":
            name, args = event["name"], event["args"]
            observed.append((name, args))
            check(name in names and event["call"] not in call_ids, "unbrokered or duplicate tool")
            call_ids.add(event["call"])
            ok = True
            if name == "list_files":
                check(args == {}, "unexpected file-list argument")
                output = "\n".join(sorted(contents))
            elif name == "read_lines":
                check(set(args) == {"path", "start", "end"} and args["path"] in contents, "unlisted read")
                path, first, end = args["path"], args["start"], args["end"]
                if type(first) is not int or type(end) is not int or first < 1 or end < first:
                    ok, output = False, "Specify a positive 1-based inclusive line range."
                else:
                    lines = contents[path].splitlines(keepends=True)
                    last = min(end, first + 249, len(lines))
                    output = "".join(lines[first-1:last])
                    spans.append(dict(path=path, start=first, end=last, bytes=len(output.encode()), total_lines=len(lines)))
            else:
                check(not judge and set(args) == {"path", "old", "new"} and args["path"] == "export.mjs",
                      "unexpected proposed edit")
                path, old = args["path"], args["old"]
                if not old or contents[path].count(old) != 1:
                    ok, output = False, "Expected one unique nonempty literal occurrence."
                else:
                    contents[path] = contents[path].replace(old, args["new"], 1)
                    output = "Candidate buffer updated."
            check(event["success"] is ok and event["output"] == output, "replayed tool output differs")
        else:
            raise ValueError("unrecognized event " + kind)
    check(raw == observed, "raw calls and broker calls differ")
    check(len(finals) == 1, "expected one final answer")
    signature = {key:config[key] for key in ("developer", "config", "disabled")}
    check(set(signature["config"]) == {
        "project_doc_max_bytes=0", "skills.include_instructions=false", "skills.max_context_tokens=1",
        "memories.use_memories=false", 'web_search="disabled"', "mcp_servers={}"}, "bootstrap config differs")
    check({"apps", "plugins", "memories", "multi_agent", "multi_agent_v2", "shell_tool",
           "unified_exec", "computer_use", "browser_use", "view_image"} <= set(signature["disabled"]),
          "required native capabilities were enabled")
    return contents, spans, thread, finals[0], signature


def replay_probes(source, modified, submitted, groups, artifacts):
    import probe_batch
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp).resolve()
        original, candidate, out = (root / name for name in ("original", "candidate", "evidence"))
        original.mkdir()
        candidate.mkdir()
        for name in probe_batch.ORIGINAL:
            (original / name).write_bytes(source[name])
            (candidate / name).write_bytes(modified.encode() if name == "export.mjs" else source[name])
        subprocess.run([sys.executable, HERE / "probe_batch.py", "--candidate", candidate,
                        "--baseline", original, "--output", out], check=True, stdout=subprocess.DEVNULL)
        result = json.loads((out / "probes.json").read_text())
        check(result["groups"] == groups and json.loads((out / "artifacts.json").read_text()) == artifacts,
              "fresh probes or artifact summaries differ")
        (root / "sample").mkdir()
        sample = probe_batch.Trial(root / "sample", candidate, original)
        probe_batch.deck(sample.folder / "sample.html")
        built = sample.run(sample.folder, "--public")
        product = sample.dist / "sample.standalone.html"
        data = product.read_bytes() if built.returncode == 0 and product.is_file() else None
        check(data == submitted.get("sample.standalone.html"), "fresh blind-judge build differs")


def verify_row(row, stages, source, plan, rerun, mode):
    worker = replay(stages["worker"]["events"], source, plan, False, mode)
    contents, reads, worker_id, _, config = worker
    check(row["reads"] == reads, "worker read spans differ from scorecard")
    sub = stages["submission"]
    old, new = source["export.mjs"].decode().splitlines(keepends=True), contents["export.mjs"].splitlines(keepends=True)
    diff = "".join(difflib.unified_diff(old, new, fromfile="a/export.mjs", tofile="b/export.mjs"))
    check(diff == sub["diff"], "worker's reconstructed edit differs from submitted diff")
    evidence = {"changes.diff": diff.encode(), "artifacts.json": (json.dumps(sub["artifacts"], indent=2) + "\n").encode()}
    if sub.get("sample_html") is not None:
        evidence["sample.standalone.html"] = sub["sample_html"].encode()
    check({name:sha(data) for name, data in evidence.items()} == sub["artifact_digests"],
          "submission digests differ from archived bytes")
    _, judge_reads, judge_id, text, judge_config = replay(stages["judge"]["events"], evidence, plan, True)
    check(judge_reads == row["judge_reads"] and config == judge_config, "judge inputs differ from archive")
    for name in evidence:
        spans = [s for s in judge_reads if s["path"] == name]
        check(spans, "judge omitted " + name)
        if name == "changes.diff":
            viewed = {n for s in spans for n in range(s["start"], s["end"] + 1)}
            check(viewed >= set(range(1, len(evidence[name].splitlines()) + 1)), "judge missed part of " + name)
        elif name == "sample.standalone.html":
            check(any(s["start"] == 1 and s["bytes"] > 0 for s in spans), "judge omitted beginning of built sample")
        else:
            check(any(s["bytes"] > 0 for s in spans), "judge obtained no artifact facts")
    final = text.strip()
    if final.startswith("```json") and final.endswith("```"):
        final = final[7:-3].strip()
    points = json.loads(final)
    check(set(points) == set(plan["judge_points"]) and points == row["judge"], "judge points differ")
    for item in points.values():
        check(type(item["point"]) is int and item["point"] in (0, 1) and
              isinstance(item["reason"], str) and item["reason"].strip(), "invalid binary judge point")
    groups = row["probes"]
    check([g["probe"] for g in groups] == PROBES and
          [g["fixture"] for g in sub["artifacts"]] == PROBES and
          all(type(g["point"]) is int and g["point"] in (0, 1) and
              isinstance(g["reason"], str) and bool(g["reason"]) != bool(g["point"]) for g in groups),
          "invalid probe groups")
    count = sum(g["point"] for g in groups)
    check(count == row["probe_score"] and count + sum(i["point"] for i in points.values()) == row["total"],
          "row score differs from observations")
    if rerun:
        replay_probes(source, contents["export.mjs"], evidence, groups, sub["artifacts"])
    return [worker_id, judge_id], config


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--scorecard", type=Path, default=HERE / "scorecard.json")
    cli.add_argument("--transcripts", type=Path, default=HERE / "transcripts.jsonl.gz")
    cli.add_argument("--primary-transcripts", type=Path, default=HERE / "transcripts.jsonl.gz",
                     help="Primary archive used to check that the supplied block used distinct sessions.")
    cli.add_argument("--rerun-probes", action="store_true", help="Also run the archived candidate CLIs on synthetic inputs with Node.")
    args = cli.parse_args()
    plan_bytes = (HERE / "preregistration.json").read_bytes()
    check(plan_bytes == git("show", f"{PREREG}:audit/preregistration.json"), "preregistration differs from frozen commit")
    plan = json.loads(plan_bytes)
    check(sha((HERE / "probe_batch.py").read_bytes()) == plan["probe_sha256"], "held-out probe digest changed")
    book = json.loads(args.scorecard.read_text())
    mode = book.get("mode", "primary")
    check(mode in ("primary", "supplied"), "unknown experiment mode")
    check(book["source"] == SOURCE, "wrong source commit")
    snapshots_by_arm, common = snapshots()
    by_id = {}
    for row in gzip.decompress(args.transcripts.read_bytes()).decode().splitlines():
        record = json.loads(row)
        slots = by_id.setdefault(record["id"], {})
        phase = record["phase"]
        check(phase not in slots, "duplicate archive phase")
        slots[phase] = record
    seed = 41057
    if mode == "supplied":
        registration = (HERE / "supplied-preregistration.json").read_bytes()
        annex = json.loads(registration)
        check(registration == git("show", f"{SUPPLIED_REGISTRATION}:audit/supplied-preregistration.json") and
              sha(registration) == book["preregistration_sha256"] and
              annex["primary_sha256"] == sha(plan_bytes) and
              annex["driver_sha256"] == sha((HERE / "supplied.py").read_bytes()),
              "supplied-mode registration or driver hash differs")
        check(annex["mode"] == mode and annex["seed"] == 76139 and
              annex["prefix"] == "\n\nRepository context supplied for this checkout follows.\n<repository_context>\n" and
              annex["suffix"] == "</repository_context>", "supplied-mode intervention changed")
        seed = annex["seed"]
    rng, expected = random.Random(seed), {}
    for wave in range(1, 4):
        order = list("ABC")
        rng.shuffle(order)
        for condition in order:
            expected[f"r{rng.getrandbits(32):08x}"] = (condition, wave)
    runs = book["runs"]
    check(len(runs) == 9 and set(by_id) == set(expected) == {r["id"] for r in runs},
          "missing, duplicated or unexpected assignment")
    thread_ids, configs = [], []
    for row in runs:
        ident, arm = row["id"], row["condition"]
        try:
            source, commit = snapshots_by_arm[arm]
            check(expected[ident] == (arm, row["wave"]) and row["commit"] == commit and
                  row["common_entries_hash"] == common and row["optional_bytes"] == len(source.get("README.md", b"")),
                  "assigned fixture is inconsistent with frozen source and randomization")
            if mode == "supplied":
                payload = source.get("README.md", b"")
                check(row["supplied_bytes"] == len(payload) and row["supplied_sha256"] == sha(payload),
                      "supplied README byte count or digest differs")
            check({"worker", "judge", "submission"} == set(by_id[ident]), "missing or unexpected transcript phase")
            threads, config = verify_row(row, by_id[ident], source, plan, args.rerun_probes, mode)
            thread_ids.extend(threads)
            configs.append(config)
        except (AssertionError, ValueError, KeyError) as exc:
            raise ValueError(f"{ident}: {exc}") from exc
    if mode == "supplied":
        with gzip.open(args.primary_transcripts, "rt") as primary_archive:
            primary = [json.loads(line) for line in primary_archive]
        previously_used = {e["thread_id"] for p in primary for e in p.get("events", []) if e["event"] == "started"}
        check(not set(thread_ids) & previously_used and len(previously_used) >= 18,
              "supplement reuses a primary thread or primary record is incomplete")
    check(len(set(thread_ids)) == 18 and all(c == configs[0] for c in configs), "threads or bootstrap context differ")
    constants = {}
    for stmt in ast.parse(git("show", f"{TRANSPORT}:audit/model_session.py")).body:
        if isinstance(stmt, ast.Assign) and isinstance(stmt.targets[0], ast.Name):
            key = stmt.targets[0].id
            if key in {"BROKER", "DISABLED", "CONFIG"}:
                constants[key] = ast.literal_eval(stmt.value)
    check(configs[0] == {"developer": constants["BROKER"], "disabled": list(constants["DISABLED"]),
                         "config": list(constants["CONFIG"])}, "developer instructions or tool setup changed")
    check(Counter(r["condition"] for r in runs) == {"A": 3, "B": 3, "C": 3}, "incorrect replication")
    medians = {a: statistics.median(r["total"] for r in runs if r["condition"] == a) for a in "ABC"}
    winner = "B" if medians["B"] >= medians["C"] + 2 else "C"
    if medians["A"] >= max(medians["C"], medians["B"]) + 2:
        winner = "A"
    check(medians == book["medians"] and winner == book["selected"], "reported selection differs from prune rule")
    print(json.dumps({"mode": mode, "verified_runs": 9, "fresh_threads": 18, "medians": medians,
                      "selected": winner, "reran_probes": args.rerun_probes}))


if __name__ == "__main__":
    main()
