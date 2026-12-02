# pi-browser-bridge

A [pi](https://pi.dev) extension that lets a local pi agent **see and operate your Chrome browser**. It is the "brain side" of the *Browser Agent* project: it starts a small HTTP/SSE server on `127.0.0.1`, registers 20 browser tools (`computer`, `navigate`, `read_page`, `find`, `form_input`, `get_page_text`, `javascript_tool`, `browser_batch`, `tabs_*`, …) and forwards their execution to the **Browser Agent Chrome extension**, which performs them with the Chrome DevTools Protocol.

> You need both parts: this package **and** the Chrome extension (see "Chrome extension" below).

## Install

```bash
pi install npm:pi-browser-bridge            # permanent
# or try it once:
pi -e npm:pi-browser-bridge
```

## Pair the browser

1. Start pi with the extension loaded and run `/browser pair` – pi shows a 6-digit code (valid 5 minutes).
2. In Chrome click the Browser Agent icon on a tab to open the side panel and enter the code.
3. Give the agent a task in the panel or in the pi terminal.

Commands: `/browser` (status), `/browser pair`, `/browser revoke [id]`, `/browser tools on|off`, `/browser new`.

## Chrome extension

Install the extension from the [Chrome Web Store](https://chromewebstore.google.com/detail/kkkejmcjfgbmfpbefbpfdmkciaopeegh) or load the zip from the GitHub release: <https://github.com/msoftware/pi.dev-chrome-extension/releases>. The bridge only accepts requests from the extension's known IDs (the fixed development ID `omfoefeoobddgdfoichknkcidfoippih` and the Chrome Web Store ID `kkkejmcjfgbmfpbefbpfdmkciaopeegh`), addressed to `127.0.0.1`/`localhost` (or a host you allowed explicitly), with a bearer token you obtained by pairing – web pages can never reach it.

## Configuration

* Flag `--browser-port <port>` (default `47823`).
* Flag `--browser-host <address>` (default `127.0.0.1`): bind address. Flag > file > default, as for the port.
* File `~/.pi/agent/browser-bridge.json`:

```json
{
  "port": 47823,
  "host": "127.0.0.1",
  "allowedHosts": [],
  "helperModel": "provider/model-id",
  "disabledTools": ["javascript_tool"],
  "uploadRoots": ["/home/me/uploads"],
  "extensionIds": ["<id of another build, e.g. the Chrome Web Store build>"],
  "debug": false
}
```

Debug log (only with `"debug": true`): `~/.pi/agent/logs/browser-bridge.log`.

### Reaching the bridge from another machine

Only if pi runs elsewhere (sandbox, VM, another computer). **Prefer an SSH tunnel** (`ssh -N -L 47823:127.0.0.1:47823 user@pi-host`): the bridge stays on loopback and the traffic is encrypted. Otherwise bind to the VPN/Tailscale address (`--browser-host 100.101.102.103`, accepted as Host name automatically) or to `0.0.0.0`/`::` together with `"allowedHosts": ["100.101.102.103"]`, and enter the same address as *Bridge host* in the extension's settings. Requests with any other Host header get `403 Bad Host header` (DNS rebinding protection).

**The connection is unencrypted HTTP:** pairing code, token and page content travel in clear text. Use it only over a VPN, Tailscale or an SSH tunnel. `/browser` shows the bind address and the accepted Host names; the extension warns whenever its bridge host is not loopback.

## Security in one paragraph

Binds to loopback by default (other addresses only on request, with a clear-text warning), checks `Origin` and `Host` (name and port against an allowlist), requires a 256-bit bearer token (stored hashed), sends no CORS headers, has no telemetry. Page content is handed to the model wrapped in `<page_content>` markers and the system prompt tells the model it is data, not instructions. The extension asks the user before acting on a new domain, always asks for passwords and cards, and has a Stop button.

## Links

Source, documentation, issues: <https://github.com/msoftware/pi.dev-chrome-extension> · License: MIT
