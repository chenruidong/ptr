"""Exercise the phone and projector through an isolated Node relay."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

try:
    from playwright.sync_api import expect, sync_playwright
except ImportError:
    sync_playwright = None

from test_audience_browser import ROOT, observe_network, rehearsal


@unittest.skipUnless(sync_playwright, "Install Playwright and Chromium for the browser checks")
class PresenterFlow(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.runtime = sync_playwright().start()
        cls.addClassCleanup(cls.runtime.stop)
        cls.browser = cls.runtime.chromium.launch()
        cls.addClassCleanup(cls.browser.close)

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        self.context = self.browser.new_context(service_workers="block")
        self.addCleanup(self.context.close)

    def test_private_picker_and_legacy_decks(self):
        with rehearsal(self.directory) as origin:
            unexpected = observe_network(self.context, origin)
            projector = self.context.new_page()
            projector.goto(origin)
            # Copy after startup, exercising dynamic deck discovery.
            shutil.copyfile(ROOT / "decks/starter.html", self.directory / "decks/starter.html")
            projector.reload()
            projector.get_by_role("link", name="starter").click()
            expect(projector.locator("#counter")).to_have_text("1 / 4")
            projector.keyboard.press("r")
            expect(projector.locator('[data-sr-m="qr"] svg')).to_be_visible()
            pairing = projector.locator('[data-sr-m="link"]').input_value()
            projector.keyboard.press("Escape")

            phone = self.context.new_page()
            sent = []
            phone.on("websocket", lambda ws: ws.on("framesent", lambda frame: sent.append(json.loads(frame))))
            phone.goto(pairing)
            picker = phone.locator('[data-sr="chooseSlide"]')
            expect(picker).to_contain_text("Slide 1 / 4")
            picker.click()
            dialog = phone.get_by_role("dialog", name="Choose a slide")
            expect(dialog.get_by_role("button", name="Slide 1 · Minimal Starter Deck")).to_have_attribute(
                "aria-current", "page")
            dialog.get_by_role("button", name="Close").click()
            expect(projector.locator("#counter")).to_have_text("1 / 4")
            picker.click()
            dialog.get_by_role("button", name="Slide 3 · Interactive Slide Controlled from Phone").click()
            expect(projector.locator("#counter")).to_have_text("3 / 4")
            self.assertEqual([(m["action"], m["index"]) for m in sent if m["type"] == "nav"], [("goto", 2)])
            phone.get_by_role("button", name="Notes").click()
            expect(phone.locator('[data-sr="notes"]')).to_contain_text("Slide the custom control")
            expect(projector.get_by_text("Slide the custom control", exact=False)).to_have_count(0)
            slider = phone.get_by_role("slider")
            slider.press("End")
            expect(projector.locator("#slideStage strong")).to_have_text("3.0×")
            phone.get_by_role("button", name="Reset 1.0×").click()
            expect(projector.locator("#slideStage strong")).to_have_text("1.0×")

            # Exercise the public picker API with the two historical state formats.
            phone.evaluate("""() => {
                const trigger = document.createElement('button');
                document.body.replaceChildren(trigger);
                window.legacy = SlideRemote.mountSlidePicker(trigger, msg => window.chosen = msg);
                legacy.setConnected(true);
                legacy.renderState({id:2, total:3});
            }""")
            trigger = phone.locator("[aria-haspopup=dialog]")
            trigger.click()
            expect(dialog.get_by_role("button", name="Slide 2")).to_have_attribute("aria-current", "page")
            dialog.get_by_role("button", name="Slide 1").click()
            self.assertEqual(phone.evaluate("chosen"), {"type": "nav", "action": "goto", "index": 0})
            phone.evaluate("legacy.renderState({id:1, total:3, canGoto:false})")
            expect(trigger).to_be_disabled()
            self.assertEqual(unexpected, [])

    def test_saved_app_pairs_without_projecting_private_link(self):
        key = "synthetic-private-key"
        with rehearsal(self.directory, presenter_key=key) as origin:
            unexpected = observe_network(self.context, origin)
            shutil.copyfile(ROOT / "decks/starter.html", self.directory / "decks/starter.html")
            projector = self.context.new_page()
            projector.goto(origin + "/decks/starter.html")
            expect(projector.locator("#counter")).to_have_text("1 / 4")
            projector.keyboard.press("r")
            expect(projector.locator('[data-sr-m="link"]')).to_have_value(origin + "/app")
            expect(projector.locator('[data-sr-m="qr"] svg')).to_have_count(0)
            self.assertNotIn(key, projector.content())
            phone = self.context.new_page()
            phone.goto(origin + "/app#k=" + key)
            expect(phone.locator('[data-sr="chooseSlide"]')).to_contain_text("Slide 1 / 4")
            # Reopen the installed app URL without the private setup fragment.
            phone.goto(origin + "/app")
            phone.get_by_role("button", name="Next").click()
            expect(projector.locator("#counter")).to_have_text("2 / 4")
            # Two decks under the same key must receive commands independently.
            second = self.directory / "decks/second.html"
            second.write_text((ROOT / "decks/starter.html").read_text().replace(
                "<title>Starter Deck — slides-remote</title>", "<title>Second presentation</title>"))
            other = self.context.new_page()
            other.goto(origin + "/decks/second.html")
            bar = phone.locator('[data-sr="deckBar"]')
            expect(bar).to_contain_text("2 live")
            bar.click()
            phone.get_by_role("button", name="Second presentation").click()
            phone.get_by_role("button", name="Next").click()
            expect(other.locator("#counter")).to_have_text("2 / 4")
            expect(projector.locator("#counter")).to_have_text("2 / 4")
            bar.click()
            phone.get_by_role("button", name="Starter Deck — slides-remote").click()
            phone.get_by_role("button", name="Prev").click()
            expect(projector.locator("#counter")).to_have_text("1 / 4")
            expect(other.locator("#counter")).to_have_text("2 / 4")
            self.assertEqual(unexpected, [])

    @unittest.skipUnless(os.environ.get("WRANGLER_BIN"), "Set WRANGLER_BIN for local Worker checks")
    def test_file_export_switches_to_backup_after_primary_timeout(self):
        with rehearsal(self.directory, wrangler=os.environ["WRANGLER_BIN"]) as backup:
            shutil.copyfile(ROOT / "export.mjs", self.directory / "export.mjs")
            output = self.directory / "standalone.html"
            subprocess.run(
                ["node", "export.mjs", ROOT / "decks/starter.html", "--public", "-o", output,
                 "--primary", "https://primary.invalid", "--backup", backup],
                cwd=self.directory, env={"PATH": os.environ["PATH"]}, check=True, capture_output=True,
            )
            unexpected = observe_network(self.context, backup, allowed_file=output)
            projector = self.context.new_page()
            projector.clock.install()
            # A primary stuck in CONNECTING exercises the real five-second timer.
            projector.add_init_script("""{
                const Socket = window.WebSocket;
                window.attempts = [];
                window.WebSocket = class extends Socket {
                    constructor(url) {
                        window.attempts.push(new URL(url).host);
                        if (new URL(url).host === "primary.invalid") return {close() {}};
                        super(url);
                    }
                };
            }""")
            projector.goto(output.as_uri())
            self.assertEqual(projector.evaluate("attempts"), ["primary.invalid"])
            projector.clock.fast_forward(5000)
            projector.keyboard.press("r")
            expect(projector.locator('[data-sr-m="status"]')).to_contain_text("Relay ready (Backup)")
            pairing = projector.locator('[data-sr-m="link"]').input_value()
            self.assertTrue(pairing.startswith(backup + "/remote?"))
            phone = self.context.new_page()
            phone.goto(pairing)
            phone.get_by_role("button", name="Next").click()
            expect(projector.locator("#counter")).to_have_text("2 / 4")
            self.assertEqual(unexpected, [])


if __name__ == "__main__":
    unittest.main()
