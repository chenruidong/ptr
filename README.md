# ptr — Phone To Remote (slides-remote)

*Pronounced "pointer".* Turn your smartphone into a touch controller and laser pointer for **any** HTML presentation (including [Liv](https://github.com/chenruidong/liv)) — with zero dependencies, zero cloud accounts, and **no software or Tailscale needed on the projector computer**.

```
[Any Projector PC Browser]  ──HTTPS/WSS──▶  [Your Tailnet Machine]  ◀──HTTPS/WSS──  [Your Phone]
   (no Tailscale needed)                     ptr serve +                             Touchpad laser,
                                             tailscale funnel                        Prev/Next, notes,
                                                                                     & live demo sliders
```

## Install (Homebrew)

```bash
brew install chenruidong/tap/ptr
ptr --version
```

### CLI Quick Reference

```bash
ptr init --backup https://slides-remote.<you>.workers.dev   # saves ~/.config/ptr/config.json (+ generates key)
ptr deploy --secret                                         # pushes PRESENTER_KEY & deploys Cloudflare Worker
ptr setup                                                   # prints iPhone Home Screen App URL + one-time setup link
ptr bookmark https://<you>.github.io/<repo>/                # prints private #live=... laptop bookmark
ptr serve [dir|deck.html]                                   # runs local WebSocket relay (or: brew services start ptr)
ptr export talk.html --public -o index.html                 # packs standalone or GitHub Pages-safe HTML
ptr status                                                  # shows active relays, masked key, and derived room ID
ptr path                                                    # prints installed remote.js path
```

Configuration is loaded automatically from environment variables, `./.env`, `~/.config/ptr/config.json` (or `~/.config/ptr/.env`), `~/.config/liv/remote.json`, and legacy repo-local `.env` — preserving full backward compatibility with existing `slides-remote` setups, deployed Cloudflare Workers, and saved iPhone Home Screen PWAs.

## Features
- **Zero `npm install`, zero third-party cloud:** Pure Node.js (18+) HTTP + RFC-6455 WebSocket relay (`server.mjs`) and self-contained drop-in browser script (`remote.js`).
- **Touchpad laser pointer & spotlight ring:** Drag your thumb on a 16:9 dark touchpad on your phone to move a smooth red laser dot or orange spotlight ring directly on the projected slide (zero gyroscope drift).
- **Presenter slide picker.** Tap the slide number on your phone to browse the deck. The projector jumps directly to the slide you choose.
- **Synced speaker notes & talk timer:** Read your speaker notes and elapsed time on your phone while the projector stays uncluttered.
- **Declarative live demo controls:** Interactive slides can expose custom toggle buttons, prompt chips, or sliders directly on your phone screen (see `decks/ai-presentations.html` Slides 23–26 and `decks/starter.html` Slide 3).
- **Saved Phone App (Zero-QR Auto-Pairing):** Install `/app` to your iPhone Home Screen once with your persistent `PRESENTER_KEY`. Every future presentation sharing that key connects automatically — no QR code scanning on stage, with a 1-tap deck switcher if 2+ presentations are live at once.
- **Built-in scannable QR code pairing (`R`):** Still available for ad-hoc talks or guest phones (pure-JS ISO/IEC 18004 QR generator — no external CDN). In persistent-key mode, pressing `R` keeps your key hidden from the projector.
- **In-page Phone Simulator:** Press `R` → **Test Phone Simulator** to test pointer and controls on one screen before stepping on stage.

---

## Quick Start (Tailscale Funnel)

Run this on any always-on machine on your Tailnet (Mac mini, lab workstation, Linux box):

1. **Start the relay server:**
   ```bash
   node server.mjs
   ```
   *(Listens on `127.0.0.1:8787` by default. Set `PORT=8787` or `DECK=decks/ai-presentations.html` to customize.)*

2. **Expose it publicly with Tailscale Funnel:**
   ```bash
   tailscale funnel 8787
   ```
   > **Port `443` already in use by `tailscale serve`?** Tailscale Funnel also supports `--https=8443` and `--https=10000`:
   > ```bash
   > tailscale funnel --https=10000 8787
   > ```

3. **Present from *any* computer** (even an unfamiliar podium PC not on Tailscale):
   - Open your Funnel URL (e.g. `https://<your-machine>.<your-tailnet>.ts.net:10000/`).
   - Pick a deck from `decks/` (try `ai-presentations.html` or `starter.html`).
   - Press **`R`** before the talk starts and scan the QR code with your phone camera.
   - Press **`F`** for fullscreen. Standard keyboard arrows (`←` / `→`) always stay active as a fallback.

---

## Adding Your Own HTML Deck

Drop any `.html` file into `decks/` and refresh `/` — `server.mjs` lists it automatically without restarting.

To wire **any** HTML presentation (custom HTML, Reveal.js, [Liv](https://github.com/chenruidong/liv), etc.) into `ptr` (`slides-remote`), include `/remote.js` and call `SlideRemote.init(...)`:

```html
<script src="/remote.js"></script>
<script>
  const slideTitles = slides.map(slide => slide.title);
  const remote = SlideRemote.init({
    stageSelector: '#slideStage',          // Element where the laser dot overlays
    getState: () => ({
      index: currentIndex,
      id: currentIndex + 1,
      total: slides.length,
      slideTitles,
      section: 'Intro',
      title: slides[currentIndex].title,
      notes: slides[currentIndex].notes,
      // Optional: slide-specific buttons/sliders rendered on your phone!
      controls: null
    }),
    onNav: (action, index) => {
      if (action === 'next') nextSlide();
      else if (action === 'prev') prevSlide();
      else if (action === 'goto' && Number.isInteger(index) && index >= 0 && index < slides.length) {
        goToSlide(index);
      }
    },
    onAction: (action, payload) => {
      // Handle custom controls from your phone
    }
  });

  // Call remote.sync() whenever your slide or interactive state updates
</script>
```

The picker uses `slideTitles` in presentation order. The first slide has navigation index `0`. Older exports that handle `goto` can use the updated phone remote with numbered choices. If your deck supports only Previous and Next, return `canGoto: false` from `getState()` to disable the picker.

See [`decks/starter.html`](decks/starter.html) for a complete ~90-line working example, or [`decks/ai-presentations.html`](decks/ai-presentations.html) for a full 26-slide talk that looks like a classic slide deck and reveals live interactive plots, Q&A prompt editing, real-time rule checking, and a 1-page handout generator at the end.

---

## Backup Relay: Cloudflare Worker (When Your Tailnet Machine Is Offline)

Want phone control to keep working even if your home/lab machine is asleep *and* you're presenting on a locked-down podium PC? Deploy the included free-tier Cloudflare Worker once (~1 minute):

```bash
cd cloudflare-worker
npx wrangler login
npx wrangler secret put PRESENTER_KEY   # paste your PRESENTER_KEY from .env (required — Worker fails closed without it)
npx wrangler deploy
```

Cloudflare prints a permanent HTTPS/WSS URL such as `https://slides-remote.<your-subdomain>.workers.dev`.

* **Server-side protection:** Setting `PRESENTER_KEY` as a Worker secret puts the Worker in strict default-deny mode. Unauthorized or expired `/ws` and `/api/session/*` requests are rejected at the stateless Worker edge (`401`/`403`) before touching any Durable Object.
* **Automatic failover:** Press **`R`** in any deck, paste your `workers.dev` URL into **Backup Relay**, and click **Connect** (or pass `backupRelay: 'https://...'` in `SlideRemote.init`). If your Tailscale Funnel machine is unreachable, `remote.js` automatically fails over to the Cloudflare Worker and updates the QR code.
* **Works with standalone HTML files too:** Open a local `.html` presentation (e.g., downloaded from Google Drive), press **`R`**, paste your `workers.dev` URL, and scan the QR code — the Worker serves the phone touch controller directly.

### Secure Public GitHub Pages Hosting + Phone-Gated Audience QR

To publish a presentation publicly on GitHub Pages so anyone can read it and use local interactive demos **without ever exposing or contacting your Cloudflare Worker**:

1. **Export a public HTML file:**
   ```bash
   node export.mjs decks/my-talk.html --public -o index.html
   ```
   `--public` sets `publicMode: true` (zero network/WebSocket requests for public readers), strips all presenter credentials and Tailnet URLs, upgrades embedded `LiveAudience` decks to phone-gated mode, and wires `claimRelay` to your Cloudflare Worker so pressing `R` on a podium PC only asks for a 6-digit code. (Pass `--offline-only` to omit `claimRelay` too.)

2. **Connect the projector on talk day (two options, both supported):**
   - **Any podium computer (6-digit code):** In the saved phone app, tap **Get 6-Digit Podium Code** while waiting for a projector, or **Audience → Create 6-Digit Podium Code** (single-use, valid 5 min, brute-force locked after 5 failed guesses). On the podium PC, open your public presentation, press **`R`**, type or paste the **6 digits** — it connects straight to your phone remote and closes the dialog automatically. Revoke anytime via **Audience → End Podium Session**.
   - **Your own laptop (private bookmark):** Generate once from your Mac (`node export.mjs --presenter-bookmark https://<you>.github.io/<repo>/`) or inside **Audience → Own Laptop Bookmark**. The `#live=...` fragment carries only derived room credentials (never `PRESENTER_KEY`), is never sent to GitHub servers, and is immediately stripped from the address bar on load.

3. **Control the audience QR from your phone remote (`Audience` menu):**
   - **Start Audience QR:** Opens an ephemeral, HMAC-signed audience room on the Worker and displays the short `/j#r=...&t=...&e=...` QR code on the projector. Until started, no audience room exists and no QR code is shown.
   - **Lock New Joins** *(inside the `Audience` menu)*: Once people in the room have scanned, block new joins while keeping already-connected phones active across all live slides.
   - **End Audience Session** *(inside the `Audience` menu, with 2-tap confirmation)*: Permanently closes the audience room, disconnects all audience phones cleanly (`4000`, stopping reconnect loops), and removes the QR from the screen. Sessions also auto-expire automatically.

### LiveDeck audience participation

The Worker serves the LiveDeck phone page at `/decks/join.html` on the same HTTPS origin as its WebSocket relay.
A standalone LiveDeck projector can use the Worker as its relay, show a public audience QR and receive votes
or drawing strokes from phones on cellular. The audience scans once and follows the active slide.
The presenter pairs separately through `/remote`.

`cloudflare-worker/join.html` contains the participant UI shared with LiveDeck's `src/livedeck/web/join.html`.
Keep the shared participant protocol and controls in sync when either changes. This repository also supplies
the BOOST handout link in the outer join page. Wrangler bundles the join page as an HTML text module.

### Browse the BOOST audience slides

Open [the single-file reader](audience/export/index.html) in a browser. This synthetic preview follows
the working talk's 26 numbered positions with a fictional example. On the start screen, choose **Browse**
or **Search**. On any slide, **Ask about this slide** searches across the saved deck and links to
supporting excerpts. **Copy question + slide context** copies the question and the displayed slide for
manual use in another app. Previous, Next, left/right arrow keys and the slide picker support navigation.
Append `#slide-12` to the filename or served URL to open slide 12 directly.

To rehearse the audience entry point from an isolated checkout, run these commands from the repository root.

```sh
python3 audience/build.py --check
HOST=127.0.0.1 PORT=8797 node server.mjs
```

Open [the local audience page](http://127.0.0.1:8797/decks/join.html?talk=mit-boost-2026) and select
**Browse slides**. The link opens a separate tab. **Save HTML** on its start screen downloads the
original reader for offline use. Stop the rehearsal with Ctrl+C.

The talk's existing QR invitations identify a room. When the join page receives the talk's plot ballot
or maze activity (including their results), it adds the fixed handout link for the rest of that tab's
session. A talk that reuses the same activity identifiers and content can also match. The explicit
`?talk=mit-boost-2026` invitation selects the reader before a room is connected. A local launcher that
supplies its own `decks/join.html` continues to use that copy.

The exporter reads only [the audience content](audience/content.json) and [the reader template](audience/reader.html.in).
The build pins both reviewed inputs. It accepts plain text, approved public references, reviewed FAQ entries
and figures encoded as labeled bar values. For a release, confirm the talk revision, review each slide's
text and visual for audience distribution, and enter the approved material in the content file. Further
figure types need an explicit renderer and visual review. Review and update the corresponding SHA-256 pins
in [the builder](audience/build.py) when those inputs change. The preview contains no FAQ entries.

```sh
python3 audience/build.py
python3 audience/build.py --check
python3 tests/test_audience_export.py
python3 tests/test_audience_browser.py
```

The build and package checks use standard-library Python on macOS or Linux. Browser tests use Node and
Python Playwright with Chromium. Set `AUDIENCE_SCREENSHOTS` to a new directory for optional visual review
sheets (requires Pillow). For an audience archive, run the following with a new destination. The ZIP
contains a single `index.html`.

```sh
python3 audience/build.py --archive /tmp/boost-audience.zip
python3 audience/build.py --check-archive /tmp/boost-audience.zip
```

### Saved iPhone Web App (Skip QR Pairing for All Future Talks)

Instead of scanning a QR code before each talk, you can save the presenter remote to your iPhone Home Screen once and have all future presentations auto-pair via a shared private key:

1. **Generate a persistent private key and add it to gitignored `.env`:**
   ```bash
   node export.mjs --gen-key
   # Add PRESENTER_KEY=srk_... to your local .env
   ```
2. **Deploy the Cloudflare Worker** (`cd cloudflare-worker && npx wrangler deploy`) so `/app` is always reachable over cellular or conference Wi-Fi.
3. **Install once on iPhone:**
   - Open `https://slides-remote.<your-subdomain>.workers.dev/app` in Safari.
   - Tap **Share → Add to Home Screen** (creates a fullscreen **Slides Remote** app icon that never expires).
   - Run `node export.mjs --setup-link` on your Mac, copy the private setup link, open **Slides Remote** from your Home Screen, and tap **Paste from Clipboard** once.
   *(iOS keeps Safari and Home Screen storage separate, so pasting once inside the installed app saves your key permanently.)*
4. **Present without touching a QR code:**
   - Export any presentation with `node export.mjs decks/my-talk.html` (bakes in only derived channel credentials, never your raw `PRESENTER_KEY`) or serve via `node server.mjs`.
   - Open the presentation on any podium PC and open **Slides Remote** on your phone — it auto-connects across both your Cloudflare and Tailnet relays. If you accidentally left another deck open on a second laptop, a compact **2 live ▾** switcher lets you pick the right talk in 1 tap.
   - When exporting a deck to share publicly with attendees, pass `--public` (`node export.mjs decks/my-talk.html --public`) so the shared copy omits your presenter channel.

### Standalone Single-File Export (Works Without Tailscale or Any Server)

Want a single `.html` file you can copy to any podium PC (via USB, AirDrop, or Google Drive) with **both** relays baked in — without committing your personal URLs to Git?

1. **Configure your gitignored `.env` once:**
   ```bash
   cp .env.example .env
   ```
   Edit `.env` with your Tailscale Funnel `PRIMARY_RELAY` and Cloudflare `BACKUP_RELAY`. (`server.mjs` also reads `BACKUP_RELAY` from `.env` automatically.)

2. **Export standalone `.html` file(s) into gitignored `dist/`:**
   ```bash
   node export.mjs                      # exports all decks/*.html to dist/*.standalone.html
   node export.mjs decks/my-talk.html   # or export a single deck
   ```

3. **Open the exported `.standalone.html` directly in any browser (`file://`):**
   It tries your Tailnet primary relay first, and if your Tailnet machine is offline or unreachable, it automatically fails over to your Cloudflare Worker within 5 seconds.

---

## Repository Structure

```
slides-remote/
├── bin/
│   └── ptr.mjs                 # `ptr` CLI (serve, init, key, setup, bookmark, export, deploy, status, path)
├── config.mjs                  # Shared XDG/env config loader (~/.config/ptr/, ~/.config/liv/, .env)
├── server.mjs                  # Zero-dependency HTTP + WebSocket relay & deck server
├── export.mjs                  # Single-file standalone HTML exporter (inlines remote.js + relays)
├── pwa.mjs                     # Shared SHA-256 key derivation + iOS PWA manifest, icon & shell
├── remote.js                   # Reusable drop-in phone controller, persistent PWA, QR modal, auto-failover
├── .env.example                # Template for personal PRIMARY_RELAY / BACKUP_RELAY (copy to .env)
├── cloudflare-worker/
│   ├── worker.js               # Free-tier Durable Object WebSocket backup relay + mobile UI
│   ├── join.html               # Shared audience participant UI bundled into the Worker
│   └── wrangler.toml           # Cloudflare Workers config (SQLite Durable Objects)
├── decks/
│   ├── starter.html            # Minimal 4-slide template with phone slider demo
│   └── ai-presentations.html   # 26-slide interactive reveal talk showcase
├── LICENSE
└── README.md
```

## Talk-Day Tips
- Disable phone Auto-Lock (or set to 5 min) during your talk; `remote.js` also requests Screen Wake Lock and auto-reconnects on wake.
- Because `tailscale funnel` runs in the foreground without `--bg`, pressing `Ctrl+C` cleanly turns off the public Funnel endpoint when your talk ends.

## License
MIT
