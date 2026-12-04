"""Run a second, independently randomized block with the committed README in the worker prompt."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import random

import experiment as primary

REGISTRATION = primary.HERE / "supplied-preregistration.json"


def prompt_for(folder, row):
    registered = primary.read(REGISTRATION)
    body = b"" if row["condition"] == "C" else primary.git(folder, "show", "HEAD:README.md")
    if len(body) != row["optional_bytes"] or primary.digest(body) != row["supplied_sha256"]:
        raise ValueError("README payload differs from the supplemental assignment")
    return (primary.PLAN["task"] + "\n\n" + primary.PLAN["worker_instructions"] +
            registered["prefix"] + body.decode("utf-8") + registered["suffix"])


def prepare(lab):
    registration = primary.read(REGISTRATION)
    if primary.digest(Path(__file__).read_bytes()) != registration["driver_sha256"]:
        raise ValueError("Supplemental driver differs from preregistration")
    if primary.digest((primary.HERE / "preregistration.json").read_bytes()) != registration["primary_sha256"]:
        raise ValueError("Primary instrument differs from preregistration")
    primary.prepare(lab)
    initial = primary.read(lab / "assignments.json")
    assigned = []
    rng = random.Random(registration["seed"])
    for wave in (1, 2, 3):
        rows = sorted((r for r in initial if r["wave"] == wave), key=lambda r: r["condition"])
        rng.shuffle(rows)
        for row in rows:
            old = lab / row["id"]
            row["id"] = f"r{rng.getrandbits(32):08x}"
            target = lab / row["id"]
            if target.exists():
                raise ValueError("Duplicate masked run identifier")
            old.rename(target)
            folder = target / "source"
            files = primary.tracked(folder)
            if ("README.md" in files) != (row["condition"] != "C"):
                raise ValueError("Wrong README exposure for condition")
            payload = primary.git(folder, "show", "HEAD:README.md") if "README.md" in files else b""
            row.update(supplied_bytes=len(payload), supplied_sha256=primary.digest(payload))
            prompt_for(folder, row)
            assigned.append(row)
    primary.save(lab / "assignments.json", assigned)


def worker(lab, row):
    from model_session import run_model
    run = lab / row["id"]
    folder = run / "source"
    if primary.git(folder, "status", "--porcelain") or primary.git(folder, "rev-parse", "HEAD").decode().strip() != row["commit"]:
        raise ValueError("Worker must start on its assigned clean commit")
    result = run_model(folder, prompt_for(folder, row), primary.PLAN["worker_model"], run / "worker",
                       primary.tracked(folder), ["export.mjs"])
    print(row["id"], "worker", result["valid"], result["error"], flush=True)
    if not result["valid"]:
        raise RuntimeError(f'{row["id"]} requires a clean infrastructure retry')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=("prepare", "worker", "report"))
    parser.add_argument("lab", type=Path)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--wave", type=int, choices=(1, 2, 3))
    group.add_argument("--id")
    args = parser.parse_args()
    lab = args.lab.resolve()
    if (args.wave or args.id) and args.phase != "worker":
        parser.error("Only worker launches can be restricted to selected runs")
    if args.phase == "prepare":
        return prepare(lab)
    rows = primary.read(lab / "assignments.json")
    if args.phase == "report":
        primary.report(lab, rows)
        card = lab / "scorecard.json"
        primary.save(card, dict(primary.read(card), mode="supplied",
                                preregistration_sha256=primary.digest(REGISTRATION.read_bytes())))
        return
    selected = [r for r in rows if (not args.wave or r["wave"] == args.wave)
                and (not args.id or r["id"] == args.id)]
    if not selected:
        parser.error("No matching run")
    with ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(lambda row: worker(lab, row), selected))


if __name__ == "__main__":
    main()
