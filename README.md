# ptr — Phone To Remote

*Pronounced "pointer".* Turn your smartphone into a touch controller, laser pointer, and live audience hub for **any** HTML presentation (including [liv](https://github.com/chenruidong/liv)) — powered by a free-tier Cloudflare Worker so **no software, login, or local setup is needed on the podium computer**.

```
[Any Podium PC Browser]  ──HTTPS/WSS──▶  [Cloudflare Worker]  ◀──HTTPS/WSS──  [Your Phone (/app)]
   (no install or                         Free-tier Durable                    Touchpad laser,
    login needed)                         Object relay                         Prev/Next, notes,
                                                 ▲                             & audience controls
                                                 │ HTTPS/WSS
                                                 ▼
                                          [Audience Phones (/j)]
                                           Live polls, drawing,
                                           & interactive slides
```

<table>
  <tr>
    <td align="center"><img src="assets/presenter-ios.png" alt="iOS presenter controller screenshot" width="280" /></td>
    <td align="center"><img src="assets/audience-poll.png" alt="Audience multiple-choice controller screenshot" width="280" /></td>
  </tr>
  <tr>
    <td align="center"><strong>iOS Presenter Controller (<code>/app</code>)</strong></td>
    <td align="center"><strong>Audience Controller — Multiple Choice (<code>/j</code>)</strong></td>
  </tr>
</table>

## Install

### npm (macOS, Linux, Windows — no Xcode CLT needed)

```bash
npm install -g @chenruidong/ptr
ptr --version
```

### Homebrew (macOS, Apple Silicon)

Prebuilt bottles are published for Apple Silicon macOS (Intel Macs without Xcode CLT should use npm above):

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
ptr serve [dir|slides.html]                                 # runs local WebSocket relay (or: brew services start ptr)
ptr export talk.html --public -o index.html                 # packs standalone or GitHub Pages-safe HTML
ptr status                                                  # shows active relays, masked key, and derived room ID
ptr path                                                    # prints installed remote.js path
```

Configuration is loaded automatically from environment variables, `./.env`, `~/.config/ptr/config.json` (or `~/.config/ptr/.env`), `~/.config/liv/remote.json`, and legacy repo-local `.env` — preserving full backward compatibility with existing `slides-remote` setups, deployed Cloudflare Workers, and saved iPhone Home Screen PWAs.

## Features
- **Cloudflare Worker relay with zero podium setup:** Present from any locked-down podium browser over HTTPS/WSS without installing software, signing in on stage, or keeping a home machine awake.
- **Touchpad laser pointer & spotlight ring:** Drag your thumb on a 16:9 dark touchpad on your phone to move a smooth red laser dot or orange spotlight ring directly on the projected slide with zero gyroscope drift.
- **Saved iPhone app with zero-QR pairing & 6-digit podium codes:** Install `/app` to your iPhone Home Screen once to auto-pair with your talks or unlock any public slides on a podium PC with a single-use 6-digit code.
- **Synced speaker notes, slide picker, timer & live controls:** Read speaker notes, track elapsed time, jump to any slide from the picker or grid, and trigger slide-specific interactive controls right from your phone.
- **Phone-gated live audience participation:** Start, lock, and end ephemeral audience sessions from your phone so attendees can scan a QR code and vote in real-time multiple-choice polls or interactive activities over cellular or conference Wi-Fi.

---

## Quick Start (Cloudflare Worker)

Deploy the included free-tier Cloudflare Worker once (~1 minute) — it runs on Cloudflare's edge with SQLite Durable Objects and WebSocket Hibernation, so your podium computer never needs any software or local setup.

1. **Generate a persistent private key and save config:**
   ```bash
   ptr init --backup https://slides-remote.<your-subdomain>.workers.dev
   ```
   *(Or from source without Homebrew: `cp .env.example .env`, run `node export.mjs --gen-key`, and paste `PRESENTER_KEY=srk_...` and `BACKUP_RELAY=...` into `.env`.)*

2. **Deploy the Cloudflare Worker:**
   ```bash
   npx wrangler login
   ptr deploy --secret
   ```
   *(Or manually from `cloudflare-worker/`: `npx wrangler secret put PRESENTER_KEY` and `npx wrangler deploy`.)*

   Cloudflare prints a permanent HTTPS/WSS URL such as `https://slides-remote.<your-subdomain>.workers.dev`. If the URL differs from what you passed to `ptr init`, update it with `ptr init --backup <url>`.

   > **Server-side protection:** Setting `PRESENTER_KEY` as a Worker secret puts the Worker in strict default-deny mode. Unauthorized or expired `/ws` and `/api/session/*` requests are rejected at the stateless Worker edge (`401`/`403`) before touching any Durable Object.

3. **Install the saved iPhone app once (`/app`):**
   - Open `https://slides-remote.<your-subdomain>.workers.dev/app` in Safari on your iPhone.
   - Tap **Share → Add to Home Screen** to create a fullscreen **Slides Remote** app icon.
   - Run `ptr setup` (or `node export.mjs --setup-link`) on your computer, copy the private setup link, open **Slides Remote** from your Home Screen, and tap **Paste from Clipboard** once.
   *(iOS keeps Safari and Home Screen storage separate, so pasting once inside the installed app saves your key permanently.)*

4. **Present from *any* podium computer:**
   - Open your hosted or standalone HTML presentation on the podium PC (no software, no login, no local setup needed).
   - Connect with a **6-digit podium code** (press **`R`** on the podium PC and enter the 6 digits from your phone app) or let your standalone export / private laptop bookmark auto-pair directly with your phone.
   - Press **`F`** for fullscreen (or tap **Full** on your phone). Standard keyboard arrows (`←` / `→`) always stay active as a fallback.

---

## Hosting & Presenting Workflows

### Public GitHub Pages Hosting + Phone-Gated Audience QR

Publish a presentation publicly on GitHub Pages so anyone can browse it and use local interactive demos **without ever exposing or contacting your Cloudflare Worker**:

1. **Export a public HTML file:**
   ```bash
   ptr export my-talk.html --public -o index.html
   ```
   `--public` sets `publicMode: true` (zero network/WebSocket requests for public readers), strips all presenter credentials, upgrades embedded audience slides to phone-gated mode, and wires `claimRelay` to your Cloudflare Worker so pressing **`R`** on a podium PC only asks for a 6-digit code. (Pass `--offline-only` to omit `claimRelay` too.)

2. **Connect the projector on talk day:**
   - **Any podium computer (6-digit code):** In the saved phone app, tap **Get 6-Digit Podium Code** while waiting for a projector, or **Audience → Create 6-Digit Podium Code** (single-use, valid 5 min, per-IP brute-force protection after 5 failed guesses). On the podium PC, open your public presentation, press **`R`**, and enter the **6 digits** — it connects straight to your phone remote and closes the dialog automatically. Revoke anytime via **Audience → End Podium Session**.
   - **Your own laptop (private bookmark):** Generate once (`ptr bookmark https://<you>.github.io/<repo>/`) or inside **Audience → Own Laptop Bookmark**. The `#live=...` fragment carries only derived room credentials (never `PRESENTER_KEY`), is never sent to GitHub servers, and is immediately stripped from the address bar on load.

3. **Control the audience QR from your phone remote (`Audience` menu):**
   - **Start Audience QR:** Opens an ephemeral, HMAC-signed audience room on the Worker and displays the short `/j#r=...&t=...&e=...` QR code on the projector. Until started, no audience room exists and no QR code is shown.
   - **Lock New Joins:** Once people in the room have scanned, block new joins while keeping already-connected phones active across all live slides.
   - **End Audience Session** *(with 2-tap confirmation)*: Permanently closes the audience room, disconnects all audience phones cleanly (`4000`, stopping reconnect loops), and removes the QR from the screen. Sessions also auto-expire automatically.

### Standalone Single-File Export

To create a single self-contained `.html` file you can copy to any computer (via USB, AirDrop, or Google Drive) with `remote.js`, your Cloudflare Worker relay, and derived presenter channel credentials baked in — without committing personal URLs or secrets to Git:

```bash
ptr export my-talk.html
```

Open the exported `dist/my-talk.standalone.html` directly in any browser (`file://`) and open **Slides Remote** on your phone — it auto-pairs immediately. If two sets of slides are open at once, a compact **2 live ▾** switcher lets you pick the right talk in one tap.

### [liv](https://github.com/chenruidong/liv) Audience Participation

The Worker serves the [liv](https://github.com/chenruidong/liv) audience page at `/j` on the same HTTPS origin as its WebSocket relay. A standalone [liv](https://github.com/chenruidong/liv) presentation can use the Worker as its relay, show a phone-gated audience QR, and receive multiple-choice votes, drawing strokes, or joystick input from phones on cellular. The audience scans once and follows the active slide while the presenter pairs separately through `/app` or `/remote`.

`cloudflare-worker/join.html` contains the shared participant UI bundled by Wrangler as an HTML text module.

---

## Adding Your Own HTML Slides

To wire **any** HTML presentation (custom HTML, Reveal.js, [liv](https://github.com/chenruidong/liv), etc.) into `ptr`, include `remote.js` (or bundle it with `ptr export my-talk.html`) and call `SlideRemote.init(...)`:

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

The picker uses `slideTitles` in presentation order, with index `0` as the first slide. If your slides support only Previous and Next, return `canGoto: false` from `getState()` to disable the picker.

You can also press **`R`** → **Test Phone Simulator** on any slide to test pointer and controls on one screen before stepping on stage.

---

## Workaround: Self-Hosted Tailscale Funnel (If Cloudflare Worker Is Unavailable)

If Cloudflare Workers isn't available or you prefer a temporary self-hosted relay on a machine on your Tailnet, you can run the included zero-dependency Node.js (18+) relay (`server.mjs`) behind Tailscale Funnel:

1. **Start the local relay server:**
   ```bash
   ptr serve [dir|slides.html]        # or: node server.mjs
   ```
   *(Listens on `127.0.0.1:8787` by default. Pass `-p 8787` or set `PORT=8787` / `DECK=/path/to/my-talk.html` to customize.)*

2. **Expose it publicly with Tailscale Funnel:**
   ```bash
   tailscale funnel 8787
   ```
   *(If port `443` is already in use by `tailscale serve`, use `--https=8443` or `--https=10000`, e.g. `tailscale funnel --https=10000 8787`.)*

3. **Point your config or `.env` at the Funnel URL:**
   Run `ptr init --primary https://<your-machine>.<your-tailnet>.ts.net:10000` or set `PRIMARY_RELAY=...` in `.env` (or paste it into the **`R`** modal). If both `PRIMARY_RELAY` and `BACKUP_RELAY` are set, `remote.js` automatically fails over between them.

---

## Repository Structure

```
ptr/
├── bin/
│   └── ptr.mjs                 # `ptr` CLI (serve, init, key, setup, bookmark, export, deploy, status, path)
├── config.mjs                  # Shared XDG/env config loader (~/.config/ptr/, ~/.config/liv/, .env)
├── cloudflare-worker/
│   ├── worker.js               # Default free-tier Durable Object WebSocket relay + mobile PWA
│   ├── join.html               # Shared audience participation UI (/j)
│   └── wrangler.toml           # Cloudflare Workers config (SQLite Durable Objects)
├── remote.js                   # Reusable drop-in phone controller, persistent PWA, QR/6-digit modal
├── pwa.mjs                     # Shared SHA-256 key derivation + iOS PWA manifest, icon & shell
├── export.mjs                  # Single-file & public GitHub Pages HTML exporter
├── server.mjs                  # Optional zero-dependency Node.js HTTP + WebSocket relay (Tailscale Funnel workaround)
├── .env.example                # Template for personal relay URLs and PRESENTER_KEY (copy to .env)
├── assets/
│   ├── presenter-ios.png       # Screenshot of the iOS presenter controller
│   └── audience-poll.png       # Screenshot of the audience multiple-choice controller
├── LICENSE
└── README.md
```

## License
MIT
