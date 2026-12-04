# Slides Remote

Run `node server.mjs` and open the address it prints. Choose a deck, press **R**, and scan the pairing code with your phone. For a phone on another network, the server prints a Tailscale Funnel command. To host the backup relay, run `npx wrangler deploy` from `cloudflare-worker/`.

Start a new deck from the [working example](decks/starter.html). For a standalone podium copy, configure your relays in `.env` using [.env.example](.env.example), then run `node export.mjs decks/starter.html`. See `node export.mjs --help` for export and saved-phone setup options.

When sharing a deck, select `--public` and review its contents, including speaker notes. The [BOOST audience reader](audience/export/index.html) is a separate, offline handout.
