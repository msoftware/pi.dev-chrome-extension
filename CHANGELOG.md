# Changelog

All notable changes to this project. Format: [Keep a Changelog](https://keepachangelog.com), versions: [SemVer](https://semver.org).

## [Unreleased]

## [0.2.2] - 2026-12-02

### Changed
- The bridge no longer shows a clear-text warning in pi on every start when `host` is not loopback (e.g. `0.0.0.0`). `/browser` still shows the bind address and the accepted Host names; the warning in the extension's settings and panel is unchanged.

## [0.2.1] - 2026-11-30

### Fixed
- The bridge now accepts the Chrome Web Store build of the extension (ID `kkkejmcjfgbmfpbefbpfdmkciaopeegh`) without an `extensionIds` entry in `~/.pi/agent/browser-bridge.json`. Before, only the fixed development ID was accepted, so the store version could not connect (API-08).

## [0.2.0] - 2026-11-30

### Added
- **Configurable bridge host** for a pi that runs in a sandbox or on another machine (e.g. over Tailscale/VPN). Bridge: `--browser-host` flag and `host`/`allowedHosts` in `~/.pi/agent/browser-bridge.json` (flag > file > default). The Host header check now parses name and port and accepts `127.0.0.1`, `localhost`, a concrete bind address and `allowedHosts`; everything else stays `403`. Extension: *Bridge host* setting and `bridgeHost` policy, automatic reconnect on change, `host:port` in the panel. Any non-loopback host shows a clear-text warning in the bridge, the settings and the panel. `pi-browser-host` passes `--browser-host` through. Default behaviour is unchanged (loopback only).
- **Animated phantom cursor**: the on-page cursor now flies along a gently curved path to wherever the agent acts next instead of jumping. It covers clicks, hover, drag, scroll, `scroll_to`, `type` and `key` (to the focused element), `form_input`, `file_upload` and `upload_image`. Clicks show a ripple (dashed for right-click, repeated for double/triple), drags show a held-button state, typing shows a small badge. The real input is dispatched only once the cursor has arrived; the cursor continues from its last position after a page load; background tabs and `prefers-reduced-motion` skip the animation.

### Changed
- Extension CSP: `connect-src 'self' http://*:*` instead of `http://127.0.0.1:* http://localhost:*`, so the extension can reach a configured bridge host (IPv4, IPv6 or hostname). No other scheme and no change to `script-src` (see docs/DECISIONS.md).

### Fixed
- Tabs the user opens while an agent tab is active are no longer added to the agent's tab group (and so are no longer operable by the agent); only tabs the agent opens itself are grouped (UI-07).

## [0.1.0] - 2026-10-17

First public release.

### Added
- **Chrome extension** (Manifest V3, side panel): chat UI with streaming Markdown, tool-call rows with screenshot previews, model/thinking/permission-mode controls, session history, German and English interface.
- 20 browser tools driven over the Chrome DevTools Protocol: `computer`, `navigate`, `read_page`, `find`, `form_input`, `get_page_text`, `javascript_tool`, `browser_batch`, `tabs_*`, `update_plan`, console/network readers, uploads, `resize_window`, `gif_creator`, shortcuts.
- Permission model: ask / follow a plan / automatic (with a second model check), per-domain one-time or permanent approvals, blocked / always-ask / allowed domain lists, enterprise policy via `storage.managed_schema`, local audit log (30 days).
- On-page indicators: glow frame, Stop button, status bar, phantom cursor. Tab group named "Agent" with a blinking dot while the agent works.
- **pi-browser-bridge** (pi extension / pi package): HTTP + SSE bridge on `127.0.0.1:47823`, pairing with a 6-digit code, `/browser` command.
- **pi-browser-host**: headless host (pi through the SDK, panel-led mode).
- Test suite: ~100 unit tests, ~75 Playwright end-to-end tests including runs against a real pi process.
