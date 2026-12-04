"""Exercise the actual participant route, then reopen the served HTML offline.

Requires Node and Python Playwright with its Chromium install. Run directly,
optionally setting AUDIENCE_SCREENSHOTS to a new directory for review sheets
(Pillow required for that option). Only synthetic room messages are sent.
"""
from contextlib import contextmanager
from io import BytesIO
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
import unittest
from urllib.parse import urlsplit
from urllib.request import urlopen

try:
    from playwright.sync_api import expect, sync_playwright
except ImportError:
    sync_playwright = None


ROOT = Path(__file__).resolve().parents[1]
READER_PATH = "/decks/boost-audience.html"
PARTICIPANT_PATH = "/decks/join.html"
OPTIONS = ["Individual subjects (n = 12)", "Control condition (no switch)", "Trial-5 cued advantage"]
QUESTION = "Which slide compares a missing arrow and a missing point?"


@contextmanager
def rehearsal(directory, *, presenter_key="", wrangler=None):
    # Stage just the files used by the actual handlers. Never load a real .env
    # or open the presenter build, which would try to connect to its relays.
    (directory / "decks").mkdir()
    files = ["server.mjs", "pwa.mjs", "remote.js", "cloudflare-worker/join.html", "audience/export/index.html"]
    if wrangler:
        files.extend(["cloudflare-worker/worker.js", "cloudflare-worker/wrangler.toml"])
    for name in files:
        target = directory / name
        target.parent.mkdir(exist_ok=True, parents=True)
        shutil.copyfile(ROOT / name, target)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    env = {"PATH": os.environ["PATH"], "HOST": "127.0.0.1", "PORT": str(port)}
    env["PRESENTER_KEY"] = presenter_key
    command = ["node", "server.mjs"]
    if wrangler:
        command = [wrangler, "dev", "--local", "--ip", "127.0.0.1", "--port", str(port),
                   "--config", "cloudflare-worker/wrangler.toml", "--show-interactive-dev-session=false"]
        env.update({"CI": "1", "WRANGLER_SEND_METRICS": "false", "XDG_CONFIG_HOME": str(directory),
                    "WRANGLER_LOG_PATH": str(directory / "wrangler.log")})
    with tempfile.TemporaryFile(mode="w+") as log, subprocess.Popen(
        command, cwd=directory, env=env, stdout=log, stderr=log,
    ) as process:
        try:
            deadline = time.monotonic() + 25
            while process.poll() is None and time.monotonic() < deadline:
                try:
                    with urlopen(origin + PARTICIPANT_PATH, timeout=1) as response:
                        if response.status == 200:
                            break
                except OSError:
                    time.sleep(.05)
            else:
                log.seek(0)
                raise RuntimeError(f"Isolated loopback rehearsal did not start.\n{log.read()[-2500:]}")
            yield origin
        finally:
            process.terminate()
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                process.kill()


def expect_fit(page):
    assert page.evaluate("document.documentElement.scrollWidth") <= page.viewport_size["width"], (
        "Page overflows the phone viewport"
    )


def expect_slide(page, number):
    expect(page.locator("#position")).to_have_text(f"Slide {number} of 26")
    assert urlsplit(page.url).fragment == f"slide-{number}"
    expect_fit(page)


def observe_network(context, origin=None, *, allowed_file=None):
    """Fail even on attempted external requests, including in an offline context."""
    unexpected = []
    endpoint = urlsplit(origin).netloc if origin else None

    def request(route):
        url = urlsplit(route.request.url)
        local_file = url.scheme == "file" and (
            not origin or (allowed_file and url.geturl() == allowed_file.as_uri())
        )
        if local_file or (origin and url.scheme == "http" and url.netloc == endpoint):
            route.continue_()
        else:
            unexpected.append("request")
            route.abort()

    def websocket(route):
        url = urlsplit(route.url)
        if origin and url.scheme == "ws" and url.netloc == endpoint and url.path == "/ws":
            route.connect_to_server()
        else:
            unexpected.append("websocket")
            route.close()

    context.route("**/*", request)
    context.route_web_socket("**/*", websocket)
    return unexpected


def review_sheet(page, directory, slides):
    from PIL import Image, ImageDraw

    directory.mkdir(parents=True, exist_ok=False)
    pages = []
    for number in range(0, len(slides) + 1):
        page.evaluate("route => { location.hash = route; }", f"slide-{number}" if number else "home")
        if number:
            expect_slide(page, number)
            area = page.locator("#slide")
        else:
            area = page.locator("#home")
            expect(area).to_be_visible()
        capture = Image.open(BytesIO(area.screenshot())).convert("RGB")
        pages.append(capture)
    cell_width = max(image.width for image in pages) + 24
    cell_height = max(image.height for image in pages) + 44
    for start in range(0, len(pages), 6):
        sheet = Image.new("RGB", (cell_width * 3, cell_height * 2), "#ffffff")
        draw = ImageDraw.Draw(sheet)
        for i, image in enumerate(pages[start:start + 6]):
            x, y = (i % 3) * cell_width + 12, (i // 3) * cell_height + 8
            number = start + i
            draw.text((x, y), f"Slide {number}" if number else "Start", fill="#222222")
            sheet.paste(image, (x, y + 22))
        sheet.save(directory / f"review-{start:02d}.png")


@unittest.skipUnless(sync_playwright, "Install Playwright and Chromium for the browser checks")
class AudienceFlow(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.runtime = sync_playwright().start()
        cls.addClassCleanup(cls.runtime.stop)
        cls.browser = cls.runtime.chromium.launch()
        cls.addClassCleanup(cls.browser.close)
        cls.slides = json.loads((ROOT / "audience/content.json").read_text())["slides"]

    def test_entry_and_saved_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            saved = work / "saved talk.html"
            with rehearsal(work) as origin:
                self.live_flow(origin, saved)
            self.offline_flow(saved)

    @unittest.skipUnless(os.environ.get("WRANGLER_BIN"), "Set WRANGLER_BIN for local Worker checks")
    def test_local_worker_participant_flow(self):
        with tempfile.TemporaryDirectory() as tmp:
            work = Path(tmp)
            with rehearsal(work, wrangler=os.environ["WRANGLER_BIN"]) as origin:
                self.live_flow(origin, work / "worker.html")

    def test_source_and_reviewed_faq_search(self):
        with self.browser.new_context(offline=True, service_workers="block") as context:
            unexpected = observe_network(context)
            page = context.new_page()
            page.goto((ROOT / "audience/export/index.html").as_uri() + "#search")
            query = page.get_by_role("searchbox")
            query.fill("Complex images")
            query.press("Enter")
            source_hit = page.locator("#hits li").filter(has=page.locator('a[href="#slide-6"]'))
            expect(source_hit.locator("p")).to_contain_text("Complex images · W3C")
            source_hit.get_by_role("link").click()
            expect(page.locator("#source-list a", has_text="Complex images")).to_have_attribute(
                "href", "https://www.w3.org/WAI/tutorials/images/complex/"
            )
            # The published preview has no FAQ entries. Supply one synthetic
            # reviewed entry only in this test tab's in-memory audience model.
            entry = {"question": "What marks the practice route?", "answer": "Vermilion marks the practice route."}
            page.evaluate("entry => deck.slides[8].faq.push(entry)", entry)
            query.fill("vermilion")
            query.press("Enter")
            faq_hit = page.locator("#hits li").filter(has=page.locator('a[href="#slide-9"]'))
            expect(faq_hit.locator("p")).to_contain_text(entry["answer"])
            faq_hit.get_by_role("link").click()
            page.get_by_text(entry["question"], exact=True).click()
            expect(page.locator("#faq-list p")).to_have_text(entry["answer"])
            self.assertEqual(unexpected, [])

    def live_flow(self, origin, saved):
        with self.browser.new_context(viewport={"width": 390, "height": 844},
                                      is_mobile=True, has_touch=True, service_workers="block") as context:
            unexpected = observe_network(context, origin)
            host = context.new_page()
            host.goto(origin + PARTICIPANT_PATH)
            link = host.get_by_role("link", name="Browse slides")
            expect(link).to_have_count(0)
            dry = context.new_page()
            dry.goto(origin + PARTICIPANT_PATH + "?talk=mit-boost-2026")
            expect(dry.get_by_role("link", name="Browse slides")).to_have_attribute("href", READER_PATH)
            dry.close()
            # Stand in for the projector without loading its private contents.
            host.evaluate("""() => new Promise((resolve, reject) => {
                const address = new URL('/ws', location.href);
                address.protocol = 'ws:';
                address.search = new URLSearchParams({room:'synthetic-room', token:'fixture-only', role:'deck'});
                const socket = window.fixtureSocket = new WebSocket(address);
                window.choices = [];
                socket.onopen = () => resolve(true);
                socket.onerror = () => reject(Error('Local fixture socket did not connect'));
                socket.onmessage = event => {
                    const msg = JSON.parse(event.data);
                    if (msg.type === 'vote') {
                        choices.push(msg.choice);
                        socket.send(JSON.stringify({type:'receipt', key:msg.key, receipt:msg.receipt, accepted:true}));
                    }
                };
            })""")
            remote = context.new_page()
            room_url = origin + PARTICIPANT_PATH + "#r=synthetic-room&t=fixture-only"
            remote.goto(room_url)
            state = {"type": "state", "key": "another-room-poll",
                     "activity": {"kind": "vote", "prompt": "Synthetic room question", "options": ["One", "Two"]}}

            def broadcast():
                host.evaluate("state => fixtureSocket.send(JSON.stringify(state))", state)

            broadcast()
            expect(remote.get_by_role("heading", name="Synthetic room question")).to_be_visible()
            browse = remote.get_by_role("link", name="Browse slides")
            expect(browse).to_have_count(0)
            state.update(key="plot-view", activity={"kind": "vote", "prompt": "Which plot view should we show?",
                                                   "options": OPTIONS, "hideCounts": True})
            broadcast()
            expect(browse).to_be_visible()
            choice = remote.get_by_role("button", name=OPTIONS[0])
            choice.click()
            expect(choice).to_have_attribute("aria-pressed", "true")
            requests = []
            context.on("request", lambda req: requests.append(req) if req.url == origin + READER_PATH else None)
            with context.expect_page() as tab:
                browse.click()
            reader = tab.value
            expect(reader.get_by_role("link", name="Browse", exact=True)).to_be_visible()
            self.assertEqual(reader.url, origin + READER_PATH)
            self.assertEqual(reader.evaluate("[window.opener === null, document.referrer]"), [True, ""])
            reader_requests = []
            reader.on("request", lambda _: reader_requests.append("request"))
            reader.on("websocket", lambda _: reader_requests.append("websocket"))
            self.assertEqual(len(requests), 1)
            self.assertNotIn("referer", requests[0].all_headers())
            reader.get_by_role("link", name="Browse", exact=True).click()
            expect_slide(reader, 1)
            self.assertEqual(remote.url, room_url)
            expect(choice).to_have_attribute("aria-pressed", "true")
            remote.get_by_role("button", name=OPTIONS[1]).click()
            expect(remote.get_by_role("button", name=OPTIONS[1])).to_have_attribute("aria-pressed", "true")
            self.assertEqual(host.evaluate("choices"), [0, 1])
            personal_question = "Is the garden example clear? Unique offline download sentinel."
            reader.get_by_role("searchbox", name="Ask about this slide").fill(personal_question)
            reader.get_by_role("button", name="Search slides", exact=True).click()
            reader.get_by_role("link", name="Start", exact=True).click()
            self.assertEqual(reader_requests, [])
            save_link = reader.get_by_role("link", name="Save HTML", exact=True)
            with reader.expect_download() as next_download:
                save_link.click()
            download = next_download.value
            self.assertEqual(download.url, origin + READER_PATH)
            self.assertEqual(download.suggested_filename, "mit-boost-audience.html")
            download.save_as(saved)
            self.assertEqual(saved.read_bytes(), (ROOT / "audience/export/index.html").read_bytes())
            self.assertNotIn(personal_question.encode(), saved.read_bytes())
            self.check_livedeck_drawing(host, remote)
            self.assertEqual(unexpected, [])

    def check_livedeck_drawing(self, host, remote):
        # start/after are publicState() snapshots around submit(message) from the
        # versioned LiveDeck host in the fixture. Exercise the actual phone control.
        fixture = json.loads((ROOT / "tests/fixtures/livedeck_drawing.json").read_text())
        host.evaluate("""state => {
            fixtureSocket.addEventListener('message', function receive(event) {
                const message = JSON.parse(event.data);
                if (message.type === 'stroke') {
                    fixtureSocket.removeEventListener('message', receive);
                    window.strokeReceived = message;
                }
            });
            fixtureSocket.send(JSON.stringify(state));
        }""", fixture["start"])
        remote.get_by_role("button", name="Clay").click()
        canvas = remote.get_by_label("Group drawing canvas", exact=False)
        for key in ("Space", "ArrowRight", "Space"):
            canvas.press(key)
        host.wait_for_function("() => !!window.strokeReceived", timeout=5000)
        event = host.evaluate("strokeReceived")
        # The relay may add transport metadata. The host reads these message fields.
        expected = fixture["message"]
        for field in ("type", "key", "color", "points"):
            self.assertEqual(event[field], expected[field], field)
        for field in ("id", "client", "receipt"):
            self.assertRegex(event[field], r"^[A-Za-z0-9_-]{1,80}$", field)
        host.evaluate("""({after, receipt}) => {
            fixtureSocket.send(JSON.stringify(after));
            fixtureSocket.send(JSON.stringify({type:'receipt', key:after.key, receipt, accepted:true}));
        }""", {"after": fixture["after"], "receipt": event["receipt"]})
        expect(remote.get_by_text("Stroke added to the drawing.")).to_be_visible()

        # A fresh participant can paint the cached host snapshot without drawing.
        late = remote.context.new_page()
        late.goto(remote.url)
        expect(late.get_by_role("heading", name="Draw a line")).to_be_visible()
        pixel = late.locator("canvas").evaluate("""canvas =>
            [...canvas.getContext('2d').getImageData(canvas.width * .5125, canvas.height * .5, 1, 1).data]
        """)
        self.assertEqual(pixel, [184, 77, 47, 255])
        late.close()

    def offline_flow(self, saved):
        with self.browser.new_context(viewport={"width": 320, "height": 740}, is_mobile=True,
                                      has_touch=True, offline=True, service_workers="block") as context:
            unexpected = observe_network(context)
            context.add_init_script("""window.writes = [];
                Object.defineProperty(navigator, 'clipboard', {configurable:true, value:{
                    writeText: async text => { window.writes.push(text); }
                }});
                window.violations = [];
                document.addEventListener('securitypolicyviolation', e => violations.push(e.violatedDirective));""")
            page = context.new_page()
            errors = []
            page.on("pageerror", lambda _: errors.append("script error"))
            page.goto(saved.as_uri())
            expect(page.get_by_role("heading", name="References", exact=True)).to_be_visible()
            expect(page.get_by_role("link", name="Save HTML", exact=True)).to_have_count(0)
            expect_fit(page)
            page.get_by_role("link", name="Search", exact=True).click()
            expect(page.get_by_role("heading", name="Search slides", exact=True)).to_be_visible()
            page.go_back()
            page.get_by_role("link", name="Browse", exact=True).focus()
            page.keyboard.press("Enter")
            expect_slide(page, 1)
            page.keyboard.press("ArrowRight")
            expect_slide(page, 2)
            page.keyboard.press("ArrowLeft")
            expect_slide(page, 1)
            page.get_by_role("link", name="Next", exact=True).click()
            expect_slide(page, 2)
            page.get_by_role("link", name="Previous", exact=True).click()
            expect_slide(page, 1)
            page.get_by_label("Jump to slide").select_option("24")
            expect_slide(page, 24)
            page.reload()
            expect_slide(page, 24)
            question = page.get_by_role("searchbox", name="Ask about this slide")
            question.fill(QUESTION)
            question.press("ArrowLeft")
            expect_slide(page, 24)
            page.get_by_role("button", name="Search slides", exact=True).click()
            result = page.locator('#hits li').filter(has=page.locator('a[href="#slide-4"]'))
            expect(result.locator("p")).to_contain_text("arrow", ignore_case=True)
            self.assertEqual(page.evaluate("writes"), [])
            page.get_by_role("button", name="Copy question + slide context").click()
            selected = self.slides[23]
            copied = f"{QUESTION}\n\nSynthetic preview · Slide 24 · {selected['title']}\n\n{selected['caption']}"
            self.assertEqual(page.evaluate("writes"), [copied])
            page.evaluate("Object.defineProperty(navigator, 'clipboard', {value:undefined})")
            page.get_by_role("button", name="Copy question + slide context").click()
            manual = page.get_by_role("textbox", name="Question and slide context")
            expect(manual).to_have_value(copied)
            result.get_by_role("link").click()
            expect_slide(page, 4)
            page.go_back()
            expect_slide(page, 24)
            question.fill("zephyrxyzzymarmalade")
            question.press("Enter")
            expect(page.locator("#result-status")).to_contain_text("No match")
            expect(page.locator("#hits li")).to_have_count(0)
            page.goto(saved.as_uri() + "#slide-23")
            expect_slide(page, 23)
            expect(page.locator("#figure")).to_be_visible()
            for selector in ["#figure .figure-label", "#slide-caption"]:
                selectable = page.locator(selector).first.evaluate("""el => {
                    const range = document.createRange();
                    range.selectNodeContents(el);
                    const selection = getSelection();
                    selection.removeAllRanges();
                    selection.addRange(range);
                    return getComputedStyle(el).userSelect !== 'none' && !!selection.toString().trim();
                }""")
                self.assertTrue(selectable)
            for slide in self.slides:
                page.get_by_label("Jump to slide").select_option(str(slide["number"]))
                expect_slide(page, slide["number"])
                expect(page.locator("#slide-title")).to_have_text(slide["title"])
                expect(page.locator("#slide-caption")).to_have_text(slide["caption"])
            if output := os.environ.get("AUDIENCE_SCREENSHOTS"):
                page.set_viewport_size({"width": 390, "height": 844})
                review_sheet(page, Path(output), self.slides)
            self.assertEqual(page.evaluate("violations"), [])
            self.assertEqual(errors, [])
            self.assertEqual(unexpected, [])


if __name__ == "__main__":
    unittest.main()
