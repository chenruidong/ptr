"""Run the standalone exporter with synthetic relay settings and inspect its HTML."""
import hashlib
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from urllib.parse import parse_qs, urlsplit


ROOT = Path(__file__).resolve().parents[1]
KEY = "synthetic-presentation-key"
PRIMARY = "https://primary.example.invalid"
BACKUP = "https://backup.example.invalid"


class Scripts(HTMLParser):
    def __init__(self, html):
        super().__init__()
        self.inline = []
        self.external = []
        self.in_script = False
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        if tag == "script":
            self.in_script = True
            if src := dict(attrs).get("src"):
                self.external.append(src)

    def handle_endtag(self, tag):
        if tag == "script":
            self.in_script = False

    def handle_data(self, data):
        if self.in_script:
            self.inline.append(data)


class PresenterExportTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        for name in ("export.mjs", "pwa.mjs", "remote.js"):
            shutil.copyfile(ROOT / name, self.root / name)
        (self.root / ".env").write_text(
            f"PRIMARY_RELAY={PRIMARY}/\nBACKUP_RELAY={BACKUP}/\nPRESENTER_KEY={KEY}\n"
        )
        decks = self.root / "decks"
        decks.mkdir()
        shutil.copyfile(ROOT / "decks/starter.html", decks / "starter.html")

    def run_cli(self, *args):
        result = subprocess.run(
            ["node", "export.mjs", *args], cwd=self.root, env={"PATH": os.environ["PATH"]},
            check=True, capture_output=True, text=True, timeout=10,
        )
        return result.stdout + result.stderr

    def read_deck(self, filename):
        html = (self.root / filename).read_text()
        scripts = Scripts(html)
        self.assertEqual(scripts.external, [])
        runtimes = [script for script in scripts.inline if "window.SLIDE_REMOTE_DEFAULTS=" in script]
        self.assertEqual(len(runtimes), 1)
        self.assertNotIn(KEY, html)
        self.assertIn("SlideRemote.init(", scripts.inline[-1])
        assignment = runtimes[0].split("window.SLIDE_REMOTE_DEFAULTS=", 1)[1]
        defaults, _ = json.JSONDecoder().raw_decode(assignment)
        return html, defaults

    def test_private_key_and_public_reexport(self):
        private_output = self.run_cli()
        self.assertNotIn(KEY, private_output)
        private = "dist/starter.standalone.html"
        _, defaults = self.read_deck(private)

        def digest(label):
            return hashlib.sha256(f"slides-remote:{label}:v1:{KEY}".encode()).hexdigest()

        room = "pk_" + digest("room")[:24]
        token = digest("token")[:32]
        common = {"relayBase": PRIMARY, "backupRelay": BACKUP}
        self.assertEqual(defaults, {**common, "room": room, "token": token, "persistent": True})
        for source in (private, "decks/starter.html"):
            with self.subTest(source=source):
                log = self.run_cli(source, "--public", "-o", "public.html")
                html, public = self.read_deck("public.html")
                self.assertEqual(public, common)
                for credential in (KEY, room, token):
                    self.assertNotIn(credential, html + log)

    def test_generated_key_and_private_setup_link(self):
        first = self.run_cli("--gen-key").strip()
        self.assertRegex(first, r"^srk_[A-Za-z0-9_-]{32}$")
        self.assertNotEqual(self.run_cli("--gen-key").strip(), first)
        setup = urlsplit(self.run_cli("--setup-link").strip().splitlines()[-1])
        self.assertEqual(f"{setup.scheme}://{setup.netloc}{setup.path}", BACKUP + "/app")
        self.assertEqual(setup.query, "")
        self.assertEqual(parse_qs(setup.fragment), {"k": [KEY], "r": [PRIMARY]})

    def test_output_override_requires_an_explicit_single_deck(self):
        destination = self.root / "custom.html"
        existing = self.root / "dist/starter.standalone.html"
        existing.parent.mkdir()
        existing.write_text("previous batch export")
        for flag in ("-o", "--out"):
            with self.subTest(flag=flag):
                destination.write_text("keep this destination")
                with self.assertRaises(subprocess.CalledProcessError) as error:
                    self.run_cli(flag, destination)
                self.assertIn("single deck", error.exception.stderr.lower())
                self.assertEqual(destination.read_text(), "keep this destination")
                self.assertEqual(existing.read_text(), "previous batch export")
                self.run_cli("decks/starter.html", flag, destination)
                self.read_deck(destination)
                self.assertEqual(existing.read_text(), "previous batch export")
        help_text = self.run_cli("--help")
        self.assertRegex(help_text, r"(?im)^\s*-o, --out[^\n]*single [^\n]*only")

    def test_default_batch_exports_only_html_files(self):
        decks = self.root / "decks"
        subdir = decks / "folder.html"
        subdir.mkdir()
        shutil.copyfile(decks / "starter.html", subdir / "nested.html")
        (decks / "alias.html").symlink_to("starter.html")
        self.run_cli()
        outputs = self.root / "dist"
        self.assertEqual(sorted(path.name for path in outputs.iterdir()),
                         ["alias.standalone.html", "starter.standalone.html"])
        self.assertEqual(self.read_deck(outputs / "alias.standalone.html"),
                         self.read_deck(outputs / "starter.standalone.html"))

    def test_upgrade_legacy_runtime_preserves_surrounding_scripts(self):
        before = 'window.deckLabel = "$&";'
        after = "SlideRemote.init({});"
        legacy = r'''<script>
window.SLIDE_REMOTE_DEFAULTS={"room":"retired-room","token":"retired-token"};
/**
 * remote.js — Drop-in smartphone touch controller + laser pointer + QR pairing
 * Projector usage:
 *   <script src="/remote.js"><\/script>
 */
(function (global) {
  global.SlideRemote = { legacyRuntime: true };
})(window);
</script>'''
        (self.root / "old.html").write_text(f"<script>{before}</script>{legacy}<script>{after}</script>")
        self.run_cli("old.html", "--public", "-o", "upgraded.html")
        html, defaults = self.read_deck("upgraded.html")
        self.assertEqual(defaults, {"relayBase": PRIMARY, "backupRelay": BACKUP})
        first, runtime, last = Scripts(html).inline
        self.assertEqual((first, last), (before, after))
        self.assertIn("global.SlideRemote =", runtime)
        for obsolete in ("retired-room", "retired-token", "legacyRuntime"):
            self.assertNotIn(obsolete, html)


if __name__ == "__main__":
    unittest.main()
