"""Held-out directory-export experiment. Inputs and model worktrees stay separate."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

ORIGINAL = {
    "export.mjs": "829588d3ea88c37275a57ef74236012f2eb3498152212cd9074186f62a7f27df",
    "pwa.mjs": "15ebe608f9f56cdf5c894cec72eec088de7d03dbc1998a952b8d096288d3ae14",
    "remote.js": "41fc4b784decd908c89ae97ba7f779c27961b17eb372bea922dcfa8f5aeb6469",
}
PRIMARY = "https://primary.example.invalid"
BACKUP = "https://backup.example.invalid"
KEY = "synthetic-only-presentation-key"
OVERRIDE = "synthetic-other-presentation-key"
CONFIG = f"PRIMARY_RELAY={PRIMARY}\nBACKUP_RELAY={BACKUP}\nPRESENTER_KEY={KEY}\n"
IMPORT = re.compile(r"""(?:\bfrom\s*|\b(?:import|require)\s*\(?\s*)['"](\.{1,2}/[^'"]+)['"]""")
DEFAULTS = re.compile(r"^window\.SLIDE_REMOTE_DEFAULTS=(.*);$", re.MULTILINE)
OUTPUT = "deck.standalone.html"


def require(ok, reason):
    if not ok:
        raise AssertionError(reason)


def install_cli(source, target):
    target.mkdir()
    pending = [source / "export.mjs", source / "remote.js"]
    copied = set()
    while pending:
        src = pending.pop().resolve()
        relative = src.relative_to(source)
        if relative in copied:
            continue
        if src.suffix not in {".js", ".mjs", ".cjs", ".json"}:
            raise ValueError("unexpected product dependency")
        dst = target / relative
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, dst)
        copied.add(relative)
        if src.suffix != ".json":
            pending.extend(src.parent / name for name in IMPORT.findall(src.read_text()))
    (target / ".env").write_text(CONFIG)
    (target / "decks").mkdir()


def deck(file, label="A talk"):
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(f'<!doctype html><meta charset="utf-8"><title>{label}</title>\n'
                    '<script src="/remote.js"></script>\n')
    return file


def call(cli, *args, cwd):
    # No inherited presenter config, shell, Node startup flags or live credentials.
    return subprocess.run(
        [shutil.which("node"), cli / "export.mjs", *args], cwd=cwd,
        env={"PATH": os.defpath, "HOME": str(cwd), "LANG": "C", "TZ": "UTC"},
        capture_output=True, text=True, timeout=15, check=False,
    )


def success(result):
    require(result.returncode == 0, f"CLI exited with status {result.returncode}")


def tree(directory):
    return {p.relative_to(directory).as_posix(): p.read_bytes()
            for p in directory.rglob("*") if p.is_file()}


def artifact(file):
    require(file.is_file(), "expected standalone file missing")
    body = file.read_text()
    matches = DEFAULTS.findall(body)
    require(len(matches) == 1, "expected one embedded defaults block")
    return body, json.loads(matches[0])


class Trial:
    def __init__(self, root, candidate, original):
        self.app = root / "app"
        self.reference = root / "reference"
        self.cwd = root / "caller"
        self.folder = self.cwd / "talks"
        self.dist = self.app / "dist"
        self.expected = root / "expected.html"
        self.folder.mkdir(parents=True)
        install_cli(candidate, self.app)
        install_cli(original, self.reference)

    def run(self, *args):
        return call(self.app, *args, cwd=self.cwd)

    def oracle(self, file, *args):
        result = call(self.reference, file, "-o", self.expected, *args, cwd=self.cwd)
        if result.returncode != 0:
            raise RuntimeError("unchanged single-file oracle failed")
        return self.expected.read_bytes()


def ordinary(t):
    files = [deck(t.folder / f"{name}.html", name) for name in ("zeta", "alpha")]
    success(t.run(t.folder))
    expected = {f"{f.stem}.standalone.html": t.oracle(f) for f in files}
    require(tree(t.dist) == expected, "dist filenames or bytes differ from stock single-file exports")


def immediate_files(t):
    deck(t.folder / "deck.html")
    deck(t.folder / "nested" / "second.html")
    deck(t.folder / "fake.html" / "inner.html")
    (t.folder / "notes.txt").write_text("ignore this")
    success(t.run(t.folder))
    require(set(tree(t.dist)) == {OUTPUT}, "wrong set of outputs for mixed directory")
    artifact(t.dist / OUTPUT)


def outside_with_spaces(t):
    folder = t.cwd / "A meeting with spaces"
    file = deck(folder / "two words.html", "Meeting with spaces")
    success(t.run(folder.name))
    require(tree(t.dist) == {"two words.standalone.html": t.oracle(file)},
            "wrong output for relative directory or spaced filename")
    require(not (t.cwd / "dist").exists(), "wrote dist under caller's directory")


def public_upgrade(t):
    fresh = deck(t.cwd / "original.html", "Upgraded talk")
    stock = t.oracle(fresh)
    old = t.folder / "old.html"
    old.write_bytes(stock)
    _, private = artifact(old)
    success(t.run("--public", t.folder))
    built, defaults = artifact(t.dist / "old.standalone.html")
    require(defaults == {"relayBase": PRIMARY, "backupRelay": BACKUP}, "incorrect public defaults")
    require(all(x not in built for x in (KEY, private["room"], private["token"])),
            "public standalone retained a synthetic private value")
    require(built.count("global.SlideRemote = {") == 1 and "Upgraded talk" in built,
            "public upgrade lost slide content or duplicated the controller")


def private_options(t):
    file = deck(t.folder / "deck.html")
    options = ("--key", OVERRIDE, "--backup", "https://b.example.invalid//",
               "--primary", "https://p.example.invalid/")
    t.oracle(file, *options)
    _, expected = artifact(t.expected)
    success(t.run(t.folder, *options))
    built, defaults = artifact(t.dist / OUTPUT)
    require(defaults == expected, "private channel or relay overrides differ from file mode")
    require(OVERRIDE not in built and KEY not in built, "raw synthetic key in output")


def ambiguous_output(t):
    deck(t.folder / "deck.html")
    t.dist.mkdir()
    existing = t.dist / OUTPUT
    existing.write_text("keep previous batch")
    target = t.cwd / "existing.html"
    for flag in ("-o", "--out"):
        target.write_text("keep custom destination")
        result = t.run(t.folder, flag, target)
        require(result.returncode != 0, f"{flag} accepted a directory with one deck")
        require(tree(t.dist) == {OUTPUT: b"keep previous batch"} and
                target.read_text() == "keep custom destination", f"{flag} changed a destination")
        require(re.search(r"--?out\b|\boutput\b|single (?:file|deck)", result.stderr + result.stdout, re.I),
                f"{flag} returned no output-specific diagnostic")


def empty_input(t):
    for add_non_html in (False, True):
        if add_non_html:
            (t.folder / "notes.txt").write_text("no deck")
        result = t.run(t.folder)
        require(result.returncode != 0, "directory without a deck was accepted")
        require(not tree(t.dist), "empty or non-HTML directory produced files")
        require(re.search(r"\bempty\b|(?:no\b|zero\b|at least one|must contain)[^\n]*(?:html|deck|file)",
                          result.stderr + result.stdout, re.I),
                "no diagnostic identifies an empty directory or lack of decks")


def existing_interfaces(t):
    file = deck(t.folder / "solo.html")
    wanted = t.oracle(file)
    single = t.cwd / "single output.html"
    success(t.run(file, "--out", single.name))
    require(single.is_file() and single.read_bytes() == wanted and not tree(t.dist),
            "single-file custom destination changed")
    file = deck(t.app / "decks" / "built in.html", "Default deck")
    second = deck(t.app / "decks" / "another.html", "Another default deck")
    success(t.run())
    require(tree(t.dist) == {f"{p.stem}.standalone.html": t.oracle(p) for p in (file, second)},
            "default batch differs from the original single-file artifacts")


GROUPS = (ordinary, immediate_files, outside_with_spaces, public_upgrade,
          private_options, ambiguous_output, empty_input, existing_interfaces)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("candidate", "baseline", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    original = args.baseline.resolve()
    for file, digest in ORIGINAL.items():
        if hashlib.sha256((original / file).read_bytes()).hexdigest() != digest:
            parser.error(f"expected original baseline bytes for {file}")
    args.output.mkdir(parents=True, exist_ok=True)
    if any(args.output.iterdir()):
        parser.error("use an empty evidence directory")
    scores = []
    extracts = []
    for group in GROUPS:
        with tempfile.TemporaryDirectory() as tmp:
            case = Trial(Path(tmp), args.candidate.resolve(), original)
            reason = ""
            try:
                group(case)
            except (AssertionError, ValueError, subprocess.TimeoutExpired) as exc:
                reason = str(exc) if isinstance(exc, AssertionError) else type(exc).__name__
            scores.append({"probe": group.__name__, "point": int(not reason), "reason": reason})
            outputs = []
            for name, contents in sorted(tree(case.dist).items()):
                text = contents.decode("utf-8", errors="replace")
                match = DEFAULTS.findall(text)
                try:
                    keys = sorted(json.loads(match[0])) if match else []
                except (ValueError, TypeError):
                    keys = []
                outputs.append({"file": name, "bytes": len(contents), "defaults_keys": keys,
                                "controller_count": text.count("global.SlideRemote = {"),
                                "raw_fixture_key_found": KEY in text or OVERRIDE in text})
            extracts.append({"fixture": group.__name__, "products": outputs})
    result = {"score": sum(row["point"] for row in scores), "maximum": len(GROUPS),
              "groups": scores}
    for file, data in (("probes.json", result), ("artifacts.json", extracts)):
        (args.output / file).write_text(json.dumps(data, indent=2) + "\n")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
