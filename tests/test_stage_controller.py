"""Browser integration tests for remote.js, using synthetic pages and sockets only.

Run with Python Playwright and its Chromium installation, as for test_audience_browser.
"""
from pathlib import Path
import tempfile
import unittest

try:
    from playwright.sync_api import sync_playwright
except ImportError:
    sync_playwright = None


SCRIPT = Path(__file__).resolve().parents[1] / "remote.js"
SOCKETS = """
window.sockets = [];
window.WebSocket = class {
  static OPEN = 1;
  static CONNECTING = 0;
  constructor(url) { this.url = url; this.sent = []; this.readyState = 0; sockets.push(this); }
  open() { this.readyState = 1; this.onopen?.(); }
  send(s) { if (this.readyState !== 1) throw Error('offline'); this.sent.push(JSON.parse(s)); }
  close(code = 1006) { this.readyState = 3; this.onclose?.({code}); }
  receive(msg) { this.onmessage?.({data: JSON.stringify(msg)}); }
};
window.latest = () => sockets.at(-1);
window.state = (index, extra = {}) => latest().receive({
  type: 'state', slideTitles: ['Intro','Methods','Results','Questions'], index, id: index + 1,
  title: ['Intro','Methods','Results','Questions'][index], total: 4, deckId: 'one', ...extra
});
window.commands = () => latest().sent.filter(m => m.type === 'nav');
"""
PAGE = '<meta charset="utf-8"><main></main><div id="slideStage" style="width:300px;height:160px"></div>'


@unittest.skipUnless(sync_playwright, "Python Playwright is required")
class StageController(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.driver = sync_playwright().start()
        cls.browser = cls.driver.chromium.launch()

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.driver.stop()

    def setUp(self):
        self.context = self.browser.new_context(viewport={"width": 390, "height": 844})
        self.addCleanup(self.context.close)
        self.page = self.context.new_page()
        self.errors = []
        self.page.on("pageerror", lambda exc: self.errors.append(str(exc)))
        self.context.route("**/*", lambda route: route.fulfill(body=PAGE, content_type="text/html")
                           if route.request.resource_type == "document" else route.abort())
        self.page.add_init_script(SOCKETS)

    def tearDown(self):
        self.assertEqual(self.errors, [])

    def load(self, path="/remote?r=stage&t=example"):
        self.page.goto("https://stage.test" + path)
        self.page.add_script_tag(path=SCRIPT)
        self.page.clock.install()

    def phone(self, modern=True):
        self.load()
        self.mount()
        self.js("latest().open()")
        self.js("modern => state(0, {commandAck:modern, commandInstance:modern ? 'original' : null})", modern)

    def mount(self):
        self.js("SlideRemote.mountMobileController(document.querySelector('main'))")

    def js(self, expression, *args):
        return self.page.evaluate(expression, *args)

    def tap(self, selector):
        self.page.locator(selector).evaluate("el => el.click()")

    def title(self):
        return self.page.locator(".sr-slide-title").text_content()

    def test_picker_grid_and_double_tap_reconcile(self):
        self.phone()
        self.tap('[data-sr="chooseSlide"]')
        self.assertEqual(self.js("commands().length"), 0)
        self.tap('[data-slide-index="2"]')
        self.assertEqual(self.title(), "Results")
        self.assertEqual(self.page.locator(".sr-up-next").text_content(), "Next: Questions")
        self.tap('[data-sr="next"]')
        first, second = self.js("commands()")
        self.assertNotEqual(first["cmdId"], second["cmdId"])
        self.assertEqual(second["targetDeckId"], "one")
        self.js("id => state(2, {commandAck:true, appliedCmdId:id})", first["cmdId"])
        self.assertEqual(self.title(), "Questions")
        self.js("id => state(1, {commandAck:true, appliedCmdId:id, gridOpen:true})", second["cmdId"])
        self.assertEqual(self.title(), "Methods")
        self.tap('[data-grid-index="0"]')
        self.assertEqual(self.title(), "Intro")
        self.assertFalse(self.page.locator('[data-sr="gridPanel"]').is_visible())
        self.assertEqual(self.js("commands().at(-1).index"), 0)

    def test_lost_ack_replays_to_original_deck_only_then_stops(self):
        self.phone()
        self.tap('[data-sr="next"]')
        original = self.js("commands()[0]")
        self.js("latest().close()")
        self.page.clock.fast_forward(350)
        self.js("latest().open(); state(0,{deckId:'other'})")
        self.assertEqual(self.js("commands().length"), 0)
        self.js("state(0, {commandAck:true})")
        self.assertEqual(self.js("commands()"), [original])
        self.js("id => latest().receive({type:'ack',deckId:'other',cmdId:id})", original["cmdId"])
        self.page.clock.fast_forward(800)
        self.assertEqual(self.js("commands()"), [original, original])
        self.js("id => latest().receive({type:'ack',deckId:'one',cmdId:id})", original["cmdId"])
        self.page.clock.fast_forward(1500)
        self.assertEqual(self.js("commands().length"), 2)

    def test_legacy_relay_does_not_replay_an_ambiguous_click(self):
        self.phone(modern=False)
        self.tap('[data-sr="next"]')
        self.js("latest().close()")
        self.tap('[data-sr="next"]')  # Definitely unsent, safe to deliver once.
        self.page.clock.fast_forward(350)
        self.js("latest().open(); state(1)")
        self.assertEqual(self.js("commands().length"), 1)
        self.page.clock.fast_forward(1600)
        self.assertEqual(self.js("commands().length"), 1)

    def test_ttl_and_negative_ack_roll_back(self):
        self.phone()
        self.tap('[data-sr="next"]')
        self.js("latest().receive({type:'ack', deckId:'one', cmdId:commands()[0].cmdId, ok:false})")
        self.assertEqual(self.title(), "Intro")
        self.tap('[data-sr="next"]')
        self.page.clock.fast_forward(3200)
        self.assertEqual(self.title(), "Intro")
        self.assertIn("did not confirm", self.page.locator('[data-sr="delivery"]').text_content())
        self.js("latest().close()")
        self.tap('[data-sr="next"]')
        self.page.clock.fast_forward(3300)
        self.js("latest().open(); state(0)")
        self.assertEqual(self.js("commands().length"), 0)

    def test_notes_timer_and_connection_probe(self):
        self.phone()
        self.tap('[data-sr="toggleNotes"]')
        self.tap('[data-sr="timer"]')
        self.page.clock.fast_forward(3500)
        self.page.reload()
        self.page.add_script_tag(path=SCRIPT)
        self.mount()
        self.assertEqual(self.page.locator('[data-sr="toggleNotes"]').get_attribute('aria-expanded'), 'true')
        self.assertRegex(self.page.locator('[data-sr="timer"]').text_content(), r'00:0[3-4] ❚❚')
        self.js("latest().open(); state(0)")
        self.tap('[data-sr="conn"]')
        self.js("latest().receive({type:'pong', ts:latest().sent.at(-1).ts})")
        self.assertIn("ms", self.page.locator('[data-sr="conn"]').text_content())
        self.js("window.dispatchEvent(new Event('online'))")
        self.page.clock.fast_forward(1100)
        self.assertEqual(self.js("sockets.length"), 2)

    def test_deck_dedupe_instance_binding_and_pair_flash(self):
        self.load("/deck")
        self.js("""window.effects = []; window.deck = SlideRemote.init({
          relayBase:location.origin, getState:()=>({index:0,total:4}),
          onNav:action=>effects.push(action), onAction:(action,arg)=>effects.push([action,arg])
        }); latest().open(); deck.openModal()""")
        self.js("""const action = {type:'nav',action:'next',cmdId:'phone:1'};
          latest().receive(action); latest().receive(action);
          latest().receive({...action,cmdId:'phone:2',targetInstance:'previous-tab'});
          latest().receive({type:'qa_prompt',text:'Test',cmdId:'phone:3'});
          latest().receive({type:'nav',action:'prev'});""")
        self.assertEqual(self.js("effects"), ["next", ["qa_prompt", "Test"], "prev"])
        self.assertEqual(self.js("latest().sent.filter(m=>m.type==='ack').map(m=>m.ok)"), [True, True, False, True])
        self.js("latest().receive({type:'presence',remotes:1})")
        self.assertIn("Phone connected", self.page.locator('[data-sr-m="status"]').text_content())
        self.page.clock.fast_forward(500)
        self.assertEqual(self.page.locator(".sr-modal-bg").count(), 0)

    def test_waiting_code_times_out_on_primary_and_displays_before_status_refresh(self):
        self.load("/app")
        self.js("""localStorage.setItem('sr_pwa_key','synthetic_test_key');
          localStorage.setItem('sr_pwa_relays', JSON.stringify(['https://backup.test']));
          window.aborted = false; window.requests = [];
          window.fetch = (url, options) => {
            requests.push(url);
            if (url.endsWith('/status')) return new Promise(()=>{});
            if (url.startsWith(location.origin)) {
              options.signal.addEventListener('abort', () => { aborted = true; });
              return new Promise(()=>{});
            }
            return Promise.resolve(new Response(JSON.stringify({ok:true,code:'654321'})));
          }; void 0;""")
        self.mount()
        self.tap('[data-sr="getPodium"]')
        self.assertTrue(self.page.locator('[data-sr="getPodium"]').is_disabled())
        self.page.clock.fast_forward(4100)
        self.assertTrue(self.js("aborted"))
        self.assertEqual(self.page.locator('[data-sr="waitingCode"]').text_content(), '654 321')
        self.assertFalse(self.page.locator('[data-sr="getPodium"]').is_disabled())
        self.assertEqual(len(self.js("requests.filter(u => u.endsWith('/podium-link'))")), 2)
        self.js("latest().open(); state(0)")
        self.assertFalse(self.page.locator('[data-sr="waitingPodium"]').is_visible())

    def test_stroke_caches_geometry_and_sync_invalidates_it(self):
        self.load("/deck")
        self.js("""const stage = document.querySelector('#slideStage');
          stage.innerHTML = '<button data-sr-gesture="toggle">Control</button>';
          window.reads = 0;
          for (const el of [stage, stage.firstChild]) {
            const measure = el.getBoundingClientRect.bind(el);
            el.getBoundingClientRect = () => { reads++; return measure(); };
          }
          window.deck = SlideRemote.init({relayBase:location.origin,getState:()=>({total:4,index:0})});
          latest().open();
          window.stroke = phase => latest().receive({type:'pointer',phase,x:0.5,y:0.5});
          stroke('start'); for (let i=0;i<100;i++) stroke('move');""")
        self.page.clock.run_for(20)
        self.assertEqual(self.js("reads"), 2)
        self.assertIn("150px", self.js("document.querySelector('.sr-laser').style.transform"))
        self.js("document.querySelector('#slideStage').style.width='500px'; deck.sync(); stroke('move')")
        self.page.clock.run_for(20)
        self.assertEqual(self.js("reads"), 4)
        self.assertIn("250px", self.js("document.querySelector('.sr-laser').style.transform"))

    def test_projector_disconnect_with_phone_still_online_buffers_once(self):
        self.phone()
        self.js("latest().receive({type:'presence',deckList:[],decks:0})")
        self.tap('[data-sr="next"]')
        self.assertEqual(self.js("commands().length"), 0)
        self.js("state(0, {commandAck:true,commandInstance:'original'})")
        self.assertEqual(self.js("commands().length"), 1)
        self.js("latest().receive({type:'ack',cmdId:commands()[0].cmdId,deckId:'one'})")
        self.page.clock.fast_forward(2000)
        self.assertEqual(self.js("commands().length"), 1)

    def test_slow_backup_remains_open_and_is_preferred_on_reload(self):
        self.load("/deck")
        init = """SlideRemote.init({relayBase:location.origin,backupRelay:'https://backup.test',
                  getState:()=>({index:0,total:4})})"""
        self.js(init)
        self.page.clock.fast_forward(1050)
        self.assertIn("backup.test", self.js("latest().url"))
        self.page.clock.fast_forward(1100)
        self.assertEqual(self.js("sockets.length"), 2)
        self.js("latest().open()")
        self.page.reload()
        self.page.add_script_tag(path=SCRIPT)
        self.js(init)
        self.assertIn("backup.test", self.js("latest().url"))
        self.js("latest().open(); window.dispatchEvent(new Event('focus'))")
        self.page.clock.fast_forward(1050)
        self.assertEqual(self.js("sockets.length"), 2)

    def test_installed_controller_reopens_offline_from_real_service_worker(self):
        from test_audience_browser import rehearsal

        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            (work / "remote.js").write_bytes(SCRIPT.read_bytes())
            with rehearsal(work) as origin:
                context = self.browser.new_context()
                try:
                    page = context.new_page()
                    page.goto(origin + "/app")
                    page.evaluate("navigator.serviceWorker.ready.then(() => true)")
                    page.wait_for_function("Boolean(navigator.serviceWorker.controller)")
                    keys = page.evaluate("""async () => (await (await caches.open('slides-remote-pwa-v5')).keys())
                                            .map(r => new URL(r.url).pathname)""")
                    self.assertIn("/app", keys)
                    context.set_offline(True)
                    page.reload()
                    self.assertTrue(page.locator("#srSetupKey").is_visible())
                finally:
                    context.close()

    def test_wrong_pin_recovers_and_relay_host_digits_do_not_enter_code(self):
        self.load("/public")
        self.js("""window.claims = [];
          window.fetch = async (url, req) => {
            claims.push([url, JSON.parse(req.body).code]);
            return new Response(JSON.stringify({ok:false,error:'Expired code'}), {status:400});
          };
          SlideRemote.init({autoConnect:false, claimRelay:'https://relay.test'}).openModal();""")
        pin = self.page.locator('[data-sr-m="pin"]')
        pin.fill("https://relay123.test/p/654321")
        self.page.wait_for_function("document.querySelector('[data-sr-m=status]').textContent.includes('Expired')")
        pin.fill("123 456")
        self.assertEqual(self.js("claims"), [["https://relay.test/api/podium/claim", code]
                                             for code in ["654321", "123456"]])
        self.assertEqual(self.js("sockets.length"), 0)


if __name__ == "__main__":
    unittest.main()
