"""Exercise public package boundaries exclusively with synthetic private inputs."""

import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

AUDIENCE = Path(__file__).resolve().parents[1] / "audience"
spec = importlib.util.spec_from_file_location("audience_build", AUDIENCE / "build.py")
build = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build)

SENTINEL = "SYNTHETIC_FIXTURE_ONLY_83"
TEMPLATE = """<!doctype html><html><head>
<meta http-equiv="Content-Security-Policy" content="__AUDIENCE_CSP__">
<style>body { color: black; }</style></head><body>
<script type="application/json" id="deck-data">__AUDIENCE_JSON__</script>
<script>document.title = 'Fixture';</script></body></html>"""


class AudienceExportTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / "audience"
        self.root.mkdir()
        self.data = dict(
            title="Test & fixture", subtitle="Synthetic slides", preview=True, references=[],
            slides=[dict(number=1, title="First", caption="Sample caption",
                         sources=[], faq=[], figure=None)])
        (self.root / "reader.html.in").write_text(TEMPLATE)
        self.enter_patch(patch.object(build, "ROOT", self.root))
        self.enter_patch(patch.object(build, "TEMPLATE_SHA256", self.digest("reader.html.in")))
        self.write_content()
        self.enter_patch(patch.object(build, "CONTENT_SHA256", self.digest("content.json")))

    def enter_patch(self, patcher):
        patcher.start()
        self.addCleanup(patcher.stop)

    def digest(self, name):
        return hashlib.sha256((self.root / name).read_bytes()).hexdigest()

    def write_content(self):
        (self.root / "content.json").write_text(json.dumps(self.data))

    def cli(self, *args, valid=True):
        stderr, stdout = io.StringIO(), io.StringIO()
        with patch.object(sys, "argv", ["build.py", *map(str, args)]), \
                contextlib.redirect_stderr(stderr), contextlib.redirect_stdout(stdout):
            if valid:
                build.main()
            else:
                with self.assertRaises(SystemExit) as error:
                    build.main()
                self.assertEqual(error.exception.code, 1)
        self.assertNotIn(SENTINEL, stderr.getvalue() + stdout.getvalue())
        return stderr.getvalue()

    def test_exact_files_and_deterministic_rebuild(self):
        for name in ["speaker-notes.md", "projector.html", "source.js.map", ".env", "embedded-qr.png"]:
            (self.root / name).write_text(SENTINEL)
        self.cli()
        index = self.root / "export/index.html"
        first = index.read_bytes()
        self.assertNotIn(SENTINEL.encode(), first)
        self.assertIn(b"default-src 'none'", first)
        self.assertIn(build.csp_hash("document.title = 'Fixture';").encode(), first)
        self.assertIn(build.csp_hash("body { color: black; }").encode(), first)
        self.assertIn(b"\\u0026", first)
        self.cli()
        self.cli("--check")
        self.assertEqual(index.read_bytes(), first)
        self.assertEqual(list(index.parent.iterdir()), [index])

    def test_reject_content_or_template_change_even_if_it_looks_ordinary(self):
        self.cli()
        index = self.root / "export/index.html"
        before = index.read_bytes()
        for name in ("content.json", "reader.html.in"):
            path = self.root / name
            original = path.read_bytes()
            marker = b"Sample caption" if name == "content.json" else b"Fixture"
            self.assertIn(marker, original)
            path.write_bytes(original.replace(marker, SENTINEL.encode()))
            self.cli(valid=False)
            self.assertEqual(index.read_bytes(), before)
            path.write_bytes(original)

    def test_scan_rejects_re_pinned_caption_secrets_and_notes(self):
        self.cli()
        index = self.root / "export/index.html"
        before = index.read_bytes()
        for marker in ("Bearer ", "token=", "sk-proj-", "-----BEGIN PRIVATE KEY----- ",
                       "Speaker notes: ", "Presenter QR: ", "/Users/", "/api/"):
            with self.subTest(marker=marker):
                self.data["slides"][0]["caption"] = marker + SENTINEL
                self.write_content()
                with patch.object(build, "CONTENT_SHA256", self.digest("content.json")):
                    self.assertEqual(self.cli(valid=False), "Audience export refused. " + build.SCAN_ERROR + "\n")
                self.assertEqual(index.read_bytes(), before)

    def test_scan_rejects_re_pinned_template_hazards(self):
        public_url = sorted(build.PUBLIC_URLS)[0]
        # Include valid public links as data and as markup in the known-good case.
        self.data["references"] = [{"label": "Approved source", "url": public_url}]
        self.write_content()
        self.enter_patch(patch.object(build, "CONTENT_SHA256", self.digest("content.json")))
        template = TEMPLATE.replace("</body>", f'<a href="{public_url}">Source</a></body>')
        path = self.root / "reader.html.in"
        path.write_text(template)
        with patch.object(build, "TEMPLATE_SHA256", self.digest("reader.html.in")):
            self.cli()
        index = self.root / "export/index.html"
        before = index.read_bytes()
        fixtures = [
            f"<!-- sourceMappingURL={SENTINEL}.map -->",
            f"<!-- wss://example.invalid/{SENTINEL} -->",
            f'<a href="{public_url}?extra={SENTINEL}">Source</a>',
            f'<img alt="fixture" src="{SENTINEL}.png">',
            f'<svg><title>{SENTINEL}</title></svg>',
            f'<iframe srcdoc="{SENTINEL}"></iframe>',
            f'<link rel="preload" href="{SENTINEL}.woff">',
            f'<script src="{SENTINEL}.js"></script>',
            f'<!-- data:image/png;base64,{SENTINEL} -->',
            f'<!-- navigator.sendBeacon("{SENTINEL}") -->',
            f'<!-- fetch("{SENTINEL}") -->',
            f'<!-- new WebSocket("{SENTINEL}") -->',
        ]
        for number, fixture in enumerate(fixtures):
            with self.subTest(fixture=number):
                path.write_text(template.replace("</body>", fixture + "</body>"))
                with patch.object(build, "TEMPLATE_SHA256", self.digest("reader.html.in")):
                    self.assertEqual(self.cli(valid=False), "Audience export refused. " + build.SCAN_ERROR + "\n")
                self.assertEqual(index.read_bytes(), before)

    def test_closed_schema_and_public_references(self):
        slide = self.data["slides"][0]
        for key, value in [
            ("notes", SENTINEL), ("figure", {"image": f"{SENTINEL}.png"}),
            ("caption", "<script>" + SENTINEL), ("title", "wss://example.invalid/" + SENTINEL),
            ("faq", [{"question": "Synthetic?", "answer": "Example.", "internal": SENTINEL}]),
            ("sources", [SENTINEL]), ("number", True),
        ]:
            with self.subTest(key=key), patch.dict(slide, {key: value}):
                with self.assertRaises(build.ExportError):
                    build.validate(self.data)
        self.data["references"] = [{"label": "Unreviewed", "url": "https://example.invalid/" + SENTINEL}]
        with self.assertRaises(build.ExportError):
            build.validate(self.data)

    def test_linked_inputs_refused(self):
        for name in ("content.json", "reader.html.in"):
            with self.subTest(name=name):
                original = self.root / name
                other = self.root / "outside"
                original.rename(other)
                original.symlink_to(other)
                self.cli(valid=False)
                original.unlink()
                other.rename(original)

    def test_extra_files_and_symlinks_are_rejected_without_mutation(self):
        self.cli()
        folder = self.root / "export"
        for name in ("source.js.map", ".hidden", "private.zip", "asset.png"):
            extra = folder / name
            extra.write_text(SENTINEL)
            self.cli("--check", valid=False)
            self.cli(valid=False)
            self.assertEqual(extra.read_text(), SENTINEL)
            extra.unlink()
        extra = folder / "sidecar"
        extra.mkdir()
        self.cli("--check", valid=False)
        extra.rmdir()
        index = folder / "index.html"
        outside = self.root / "private"
        outside.write_text(SENTINEL)
        index.unlink()
        index.symlink_to(outside)
        self.cli(valid=False)
        self.assertEqual(outside.read_text(), SENTINEL)
        index.unlink()
        folder.rmdir()
        folder.symlink_to(self.root)
        self.cli(valid=False)

    def test_filesystem_metadata_is_refused_without_disclosing_it(self):
        self.cli()
        folder = self.root / "export"
        index = folder / "index.html"
        if sys.platform == "darwin":
            fixtures = [(folder, "com.example.private"), (index, "com.apple.ResourceFork"),
                        (index, "com.apple.metadata:kMDItemFinderComment"),
                        (folder, "com.apple.metadata:_kMDItemUserTags")]
            for path, name in fixtures:
                with self.subTest(attribute=name):
                    subprocess.run(["/usr/bin/xattr", "-w", name, SENTINEL, path],
                                   check=True, capture_output=True)
                    self.cli("--check", valid=False)
                    self.cli("--archive", self.root / "private.zip", valid=False)
                    subprocess.run(["/usr/bin/xattr", "-d", name, path],
                                   check=True, capture_output=True)
        elif hasattr(os, "setxattr"):
            for path in (index, folder):
                os.setxattr(path, "user.synthetic_fixture", SENTINEL.encode())
                self.cli("--check", valid=False)
                os.removexattr(path, "user.synthetic_fixture")
        self.cli("--check")

    def test_incomplete_archive_is_never_published(self):
        self.cli()
        target = self.root / "audience.zip"
        with patch.object(build.os, "fchmod", side_effect=OSError("Synthetic failure " + SENTINEL)):
            self.cli("--archive", target, valid=False)
        self.assertFalse(target.exists())
        self.assertEqual(list(target.parent.glob(".audience-*.part")), [])
        target.write_text(SENTINEL)
        self.cli("--archive", target, valid=False)
        self.assertEqual(target.read_text(), SENTINEL)

    def test_changed_html_and_tampered_archives(self):
        self.cli()
        approved_zip = self.root / "clean.zip"
        self.cli("--archive", approved_zip)
        self.cli("--check-archive", approved_zip)
        with zipfile.ZipFile(approved_zip) as archive:
            self.assertEqual(archive.namelist(), ["index.html"])
            public_html = archive.read("index.html")
        index = self.root / "export/index.html"
        self.assertEqual(public_html, index.read_bytes())
        index.write_bytes(public_html + SENTINEL.encode())
        self.cli("--check", valid=False)
        self.cli("--archive", self.root / "bad.zip", valid=False)
        self.cli()

        original = approved_zip.read_bytes()
        for mutation in ("extra entry", "comment", "trailing data"):
            with self.subTest(mutation=mutation):
                approved_zip.write_bytes(original)
                if mutation == "trailing data":
                    with approved_zip.open("ab") as stream:
                        stream.write(SENTINEL.encode())
                else:
                    with zipfile.ZipFile(approved_zip, "a") as archive:
                        if mutation == "comment":
                            archive.comment = SENTINEL.encode()
                        else:
                            archive.writestr("speaker/notes.txt", SENTINEL)
                self.cli("--check-archive", approved_zip, valid=False)
        self.cli("--archive", self.root / "export/extra.zip", valid=False)


if __name__ == "__main__":
    unittest.main()
