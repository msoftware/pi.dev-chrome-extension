# Entwicklerdokumentation

Diese Dokumentation richtet sich an Entwicklerinnen und Entwickler, die am Browser Agent arbeiten: an der pi-Extension **pi-browser-bridge**, am Headless-Host **pi-browser-host** oder an der **Chrome-Erweiterung**. Für Installation und Bedienung siehe das [README](../../README.md), fürs Testen [test.md](../../test.md), fürs Veröffentlichen [publish.md](../../publish.md).

| Dokument | Inhalt |
|---|---|
| [bridge.md](bridge.md) | pi-browser-bridge: Lebenszyklus in pi, Konfiguration, HTTP/SSE-Server, Werkzeuge, Kopplung, `/browser` |
| [host.md](host.md) | pi-browser-host: Panel-geführter Modus über das pi-SDK, CLI, Sitzungswechsel |
| [extension.md](extension.md) | Chrome-Erweiterung: Service Worker, Werkzeugausführung, Berechtigungen, Tab-Gruppen, CDP, Content-Scripts, Panel, Einstellungen |

Auf dieser Seite: [Architektur](#architektur) · [Repository](#repository) · [Einrichtung](#einrichtung) · [Paket `@pi-browser/shared`](#paket-pi-browsershared) · [Protokoll](#protokoll-bridge--erweiterung) · [Ablauf eines Werkzeugaufrufs](#ablauf-eines-werkzeugaufrufs) · [Konventionen](#konventionen) · [Neues Werkzeug hinzufügen](#neues-werkzeug-hinzufügen) · [Bekannte Stolperstellen](#bekannte-stolperstellen)

---

## Architektur

Drei Laufzeitumgebungen, ein gemeinsames Protokoll:

```
 Chrome                                              Node (pi-Prozess)
┌───────────────────────────────────────┐          ┌────────────────────────────────────────┐
│ Seitenpanel (React)                   │          │ pi-browser-bridge (pi-Extension)        │
│   usePanel ── Port "panel" ──┐        │          │   registriert 20 Werkzeuge in pi        │
│ Einstellungsseite (React)    │        │          │   BridgeServer: HTTP + SSE              │
│                              ▼        │  HTTP    │     /v1/health, /v1/pair, /v1/events …  │
│ Service Worker                        │ ◄──────► │   TokenStore (Kopplung, Bearer-Token)   │
│   BridgeClient (einzige Verbindung)   │  + SSE   │   find/review über ein Hilfsmodell      │
│   ToolExecutor, PermissionManager     │          │                ▲                        │
│   Tab-Gruppen, CDP, Indikatoren       │          │ pi-Agent (Agenten-Schleife, Modelle)    │
│        │ chrome.scripting / debugger  │          └────────────────┼────────────────────────┘
│        ▼                              │                           │ entweder
│ Webseite: Content-Scripts             │          ┌────────────────┴────────────────────────┐
│   a11y-tree.ts (Seiten-API)           │          │ pi im Terminal (`pi -e …bridge`)  oder  │
│   indicator.ts (Rahmen, Stopp, Cursor)│          │ pi-browser-host (pi über das SDK)       │
└───────────────────────────────────────┘          └─────────────────────────────────────────┘
```

* **pi entscheidet, die Erweiterung handelt.** Modellaufrufe, Planung und die Agenten-Schleife laufen in pi. Die Erweiterung führt Werkzeugaufträge aus, prüft Berechtigungen und zeigt die Oberfläche.
* **Die Bridge ist ein Server, die Erweiterung ein Client.** Die Bridge kann den Browser nicht aktiv erreichen. Werkzeugaufträge schickt sie als SSE-Ereignis `tool_request`, die Erweiterung antwortet per `POST /v1/tool-results`.
* **Nur der Service Worker spricht mit der Bridge.** Panel und Einstellungsseite reden ausschließlich mit dem Service Worker.
* **Zwei Betriebsarten** (API-01/02): *Terminal-geführt* (pi läuft im Terminal mit der Bridge als Extension) und *Panel-geführt* (pi-browser-host startet pi unsichtbar, das Seitenpanel ist die einzige Oberfläche). Bridge und Erweiterung verhalten sich in beiden gleich.

## Repository

npm-Workspaces-Monorepo:

| Pfad | Paket | Inhalt |
|---|---|---|
| `packages/shared/` | `@pi-browser/shared` (privat) | Werkzeugdefinitionen, Protokolltypen, Berechtigungslogik, Host-Validierung, Skalierung, Tastentabelle, Ausgabefilter |
| `packages/bridge/` | `pi-browser-bridge` | pi-Extension (TypeScript-Quellen, von pi per jiti geladen) |
| `packages/host/` | `pi-browser-host` | Headless-Host (CLI + `startHost`) |
| `extension/` | `browser-agent-extension` (privat) | Chrome-Erweiterung (Vite + CRXJS, React) |
| `tests/unit/` | – | Vitest-Unit-Tests |
| `tests/e2e/` | – | Playwright-End-to-End-Tests, `FakePi`, Fixture-Website |
| `scripts/` | – | Build-, Release- und Hilfsskripte |
| `docs/` | – | Entscheidungen, Anforderungsabdeckung, Datenschutz, Store-Texte, diese Doku |

Die Workspace-Pakete referenzieren einander über Versionsnummern (`"@pi-browser/shared": "0.2.2"`), die `scripts/set-version.mjs` synchron hält. Auf npm landen nur gebündelte Fassungen von Bridge und Host ohne Workspace-Abhängigkeiten (siehe [bridge.md → Build](bridge.md#build-und-veröffentlichung)).

## Einrichtung

Voraussetzungen: Node ≥ 20, Chrome ≥ 116, für die echte Kette pi ≥ 1.0 (`@earendil-works/pi-coding-agent`; im Repository als devDependency 1.3.0).

```bash
npm install
npm run typecheck        # tsc für shared, bridge, host, extension
npm run build            # Erweiterung -> extension/dist (vorher: Sprachdateien aus strings.ts)
npm test                 # Vitest
npm run test:e2e         # Playwright (braucht extension/dist)
npm run test:all         # alles zusammen
```

Entwicklungsschleife:

* **Bridge:** `pi -e ./packages/bridge/src/index.ts` lädt die TypeScript-Quellen direkt. Nach Änderungen pi neu starten.
* **Host:** `node packages/host/bin/pi-browser-host.mjs --cwd <dir>` (lädt `src/cli.ts` per jiti).
* **Erweiterung:** `npm run build`, dann unter `chrome://extensions` → „Entpackte Erweiterung laden“ → `extension/dist`. Nach jedem Build dort auf „Neu laden“ klicken. Die ID ist dank `key` im Manifest immer `omfoefeoobddgdfoichknkcidfoippih`.

Debug-Ausgaben: Bridge mit `"debug": true` in `~/.pi/agent/browser-bridge.json` oder `PI_BROWSER_DEBUG=1` → `~/.pi/agent/logs/browser-bridge.log`. Erweiterung mit der Einstellung *Debug-Log* → Konsole des Service Workers (`chrome://extensions` → „Service Worker“ untersuchen).

## Paket `@pi-browser/shared`

Alles, was Bridge und Erweiterung gleich verstehen müssen, liegt hier (NFA-15). Die Erweiterung importiert es zur Build-Zeit, die Bridge bündelt es beim npm-Build mit ein.

| Modul | Inhalt |
|---|---|
| `protocol.ts` | Konstanten (`DEFAULT_PORT` 47823, `DEFAULT_HOST`, Heartbeat 15 s, Backlog 500 Ereignisse/5 min, Standard-Deadline 120 s, Pairing-TTL 5 min), Typen für Ereignisse, Werkzeugaufträge/-ergebnisse, Health, Modelle, Konfiguration, `BridgeFileConfig` |
| `tools.ts` | `TOOL_DEFS` (Name, Beschreibung, TypeBox-Schema, Annotationen, `tabScoped`, optionale Deadline), `BATCHABLE_TOOLS`, `deadlineFor()`, `SYSTEM_PROMPT_SECTION` |
| `permissions.ts` | Berechtigungstypen, `requiredPermission()`, `isMutatingAction()`, `categorizeDomain()`, `decide()`, Startliste „immer fragen“ |
| `host.ts` | `normalizeHost()`, `resolveHost()`, `isLoopbackHost()`, `isWildcardHost()`, `bridgeBaseUrl()`, `parseHostHeader()` |
| `extension-id.ts` | `EXTENSION_KEY`, `EXTENSION_ID` (Entwicklung/Zip), `STORE_EXTENSION_IDS`, `KNOWN_EXTENSION_IDS` |
| `scaling.ts` | Screenshot-Budget und Koordinatenumrechnung Bild → Viewport, JPEG-Qualitätsstufen |
| `keys.ts` | Tastentabelle und Parser für `key`/`type` (CDP-Tastenereignisse) |
| `filter.ts` | Ausgabefilter für `javascript_tool` (Tiefe 5, 1000 Zeichen/String, 100 Einträge, 51 200 Zeichen) |
| `sensitive.ts` | Erkennung sensibler Felder (Passwort, Kartendaten, `hidden`) |
| `tab-context.ts` | `formatTabContext()`, `wrapPageContent()` (`<page_content source="…">`) |

## Protokoll Bridge ↔ Erweiterung

HTTP/1.1 mit JSON, Basis-URL `http://<host>:<port>` (Standard `http://127.0.0.1:47823`). Typen in `packages/shared/src/protocol.ts`.

### Zugangsprüfung (API-08)

Jede Anfrage durchläuft in dieser Reihenfolge:

1. **Host-Header:** Name *und* Port müssen passen. Erlaubt sind `127.0.0.1`, `localhost`, die konkrete Bind-Adresse und Einträge aus `allowedHosts`; sonst `403 Bad Host header` (Schutz gegen DNS-Rebinding).
2. **Origin:** Wenn vorhanden, muss er `chrome-extension://<id>` mit einer bekannten ID sein (`KNOWN_EXTENSION_IDS` plus `extensionId(s)` aus der Konfiguration), sonst `403`. `POST /v1/pair` verlangt einen Origin.
3. **CORS:** `OPTIONS` wird immer mit `403` abgelehnt; die Erweiterung braucht dank `host_permissions` kein CORS.
4. **Bearer-Token:** alle Endpunkte außer `/v1/health` und `/v1/pair`; sonst `401`.

### Endpunkte

| Methode und Pfad | Token | Zweck |
|---|---|---|
| `GET /v1/health` | nein | `{ bridgeVersion, piVersion, paired, model, sessionId, running }` |
| `POST /v1/pair` | nein | `{ code, label }` → `{ token, deviceId }`; `401` bei falschem/abgelaufenem Code |
| `GET /v1/events` | ja | SSE-Strom, unterstützt `Last-Event-ID` |
| `POST /v1/prompt` | ja | `PromptBody` (Text, Bildanhänge, Tab-Kontext) → `202`; läuft der Agent, wird es als Follow-up eingereiht |
| `POST /v1/steer` | ja | wie Prompt, aber als Steuerung in den laufenden Lauf (`deliverAs: "steer"`) |
| `POST /v1/abort` | ja | bricht den Lauf ab und alle offenen Werkzeugaufträge |
| `POST /v1/tool-results` | ja | `ToolResult`; `404` bei unbekannter `requestId`, Duplikate werden mit `{ duplicate: true }` bestätigt |
| `POST /v1/tool-progress` | ja | `ToolProgress` (Fortschritt von `browser_batch` u. a.) |
| `POST /v1/find` | ja | Hilfsmodell-Schritt von `find` (für `find` innerhalb von `browser_batch`) |
| `POST /v1/review` | ja | Zweitprüfung im automatischen Modus (SEC-09) → `{ allow, reason }` |
| `GET /v1/sessions` | ja | Sitzungsliste des Arbeitsverzeichnisses |
| `POST /v1/sessions` | ja | neue Sitzung; nur im Host-Modus, im Terminal-Modus `409` |
| `GET /v1/sessions/:id/messages` | ja | Verlauf einer Sitzung (nur lesend) |
| `GET /v1/models` | ja | verfügbare Modelle, Denkstufen, aktuelle Auswahl |
| `PUT /v1/config` | ja | `ConfigBody`: Modell, Denkstufe, Berechtigungsmodus, `javascriptTool` an/aus |

Anfragekörper sind auf 40 MB begrenzt (`413`).

### Ereignisstrom (SSE)

Format je Ereignis: `id: <n>`, `event: <type>`, `data: <JSON>`. Die IDs steigen monoton, solange die Bridge läuft.

| Ereignis | Bedeutung |
|---|---|
| `hello` | nach jedem Verbindungsaufbau, zuletzt gesendet: Sitzungs-ID, Modell, Bridge-Version, `running` |
| `run_state` | `started`, `ended`, `settled` (mit `aborted`) |
| `assistant_delta` / `assistant_message` | gestreamter Text / fertige Antwort (optional mit Denktext) |
| `user_message` | Eingabe aus Terminal oder Panel (`source`) |
| `tool_request` | Werkzeugauftrag an die Erweiterung (`ToolRequest`) |
| `tool_cancel` | Auftrag abgebrochen (Abort, Deadline) |
| `tool_activity` | Start/Ende *jedes* Werkzeugs in pi, auch `bash`, `read` …, für die Anzeige im Panel |
| `error` | Modellfehler |
| `heartbeat` | alle 15 s, nicht im Backlog |

**Wiederaufnahme (API-10):** Die Bridge hält die letzten 500 Ereignisse bzw. 5 Minuten. Ein Client, der mit `Last-Event-ID` neu verbindet, bekommt alle neueren Ereignisse erneut; bereits beantwortete `tool_request`s werden dabei übersprungen. Pro gekoppeltem Browser gibt es genau einen Strom; ein neuer ersetzt den alten.

### Werkzeugauftrag und Ergebnis

```ts
interface ToolRequest { requestId: string; toolCallId: string; tool: string; args: Record<string, unknown>; sessionId: string; deadlineMs: number }
interface ToolResult  { requestId: string; ok: boolean; content: ({ type: "text"; text: string } | { type: "image"; mimeType: string; data: string })[]; details?: Record<string, unknown>; usage?: unknown }
```

* `requestId` erzeugt die Bridge pro Aufruf, `toolCallId` stammt von pi (eine Einmal-Freigabe gilt für genau diesen Aufruf).
* Deadline (API-11): 120 s, `browser_batch` 300 s, `computer` mit `wait` mindestens Dauer + 60 s. Danach schickt die Bridge `tool_cancel` und meldet pi einen Fehler.
* Zwei interne Werkzeuge ohne Eintrag in `TOOL_DEFS` nutzt nur die Bridge für `find`: `__get_tree` und `__get_rects`.

## Ablauf eines Werkzeugaufrufs

Am Beispiel `computer` mit `left_click`:

1. Das Modell ruft in pi `computer` auf. Die Bridge-Implementierung (`execute` in `packages/bridge/src/index.ts`) baut einen `ToolRequest` und ruft `BridgeServer.requestTool()`.
2. Der Server legt einen offenen Auftrag an, startet den Deadline-Timer und sendet `tool_request` über SSE.
3. Im Service Worker landet das Ereignis bei `handleToolRequest()`. Er merkt sich den Auftrag in `chrome.storage.session` (für den Fall eines Neustarts) und übergibt ihn dem `ToolExecutor`.
4. Der Executor ermittelt die Tab-Gruppe der Sitzung, prüft, dass der Tab dazugehört, holt die Berechtigung (ggf. Dialog im Panel), prüft den Tab unmittelbar vor der Aktion erneut (SEC-08) und führt die Aktion über CDP aus (`Input.dispatchMouseEvent`).
5. Das Ergebnis geht per `POST /v1/tool-results` zurück, mit bis zu 4 Versuchen.
6. Der Server löst den offenen Auftrag auf; die Bridge übersetzt das Ergebnis 1:1 in ein pi-Werkzeugergebnis. `ok: false` wird zu einem geworfenen Fehler, damit pi den Aufruf als fehlgeschlagen markiert (API-12).

## Konventionen

* **Anforderungs-IDs:** Code-Kommentare, Tests und Doku verweisen auf die IDs aus dem Anforderungsdokument (z. B. `API-08`, `SEC-10`, `EXT-11`). Die Zuordnung steht in [REQUIREMENTS-COVERAGE.md](../REQUIREMENTS-COVERAGE.md), Abweichungen und Annahmen in [DECISIONS.md](../DECISIONS.md). Neue Funktionen bekommen einen Eintrag dort, wenn sie eine Entscheidung enthalten.
* **Sprache:** Code, Kommentare, Fehlermeldungen an das Modell und Commit-Messages auf Englisch; Projektdokumentation (README, docs) auf Deutsch, Paket-READMEs auf Englisch. Oberflächentexte zweisprachig über `extension/src/common/strings.ts`.
* **Zeilenenden:** LF im Repository (`core.autocrlf=false`). Unter Windows darauf achten, dass Editoren keine CRLF schreiben, sonst zeigen Diffs ganze Dateien als geändert.
* **Keine neuen Abhängigkeiten ohne Grund.** Die Bridge läuft im pi-Prozess, pi-eigene Pakete (`@earendil-works/*`, `typebox`) sind dort `peerDependencies` und werden nie mitgebündelt.
* **Fehler an das Modell** formulieren, was passiert ist und was es stattdessen tun kann (z. B. „Call tabs_context to list the tabs you may use“). Ein Werkzeugauftrag darf nie hängen bleiben (NFA-06).
* **Changelog:** jede nutzersichtbare Änderung unter `## [Unreleased]` in `CHANGELOG.md`.

## Neues Werkzeug hinzufügen

1. **Definition** in `packages/shared/src/tools.ts` (`TOOL_DEFS`): Name, Label, Beschreibung für das Modell, TypeBox-Parameter, `annotations` (z. B. `readOnlyHint`), `tabScoped`, Anforderungsstufe, ggf. `deadlineMs`. Soll es in `browser_batch` erlaubt sein, in `BATCHABLE_TOOLS` aufnehmen.
2. **Berechtigung** in `packages/shared/src/permissions.ts`: `requiredPermission()` und, wenn es die Seite verändert, `isMutatingAction()`.
3. **Bridge:** nichts zu tun, außer das Werkzeug braucht pi-seitige Logik wie `find` oder `file_upload` (Sonderfall in `execute`). Registrierung und Weiterleitung passieren automatisch für alle Einträge in `TOOL_DEFS`.
4. **Erweiterung:** Fall in `ToolExecutor.dispatch()` bzw. `dispatchTab()` (`extension/src/background/executor.ts`), Implementierung in einem passenden Modul unter `extension/src/background/`. Vor verändernden Aktionen `env.authorize()` und `env.guard()` aufrufen.
5. **Tests:** Unit-Test für Logik in `shared`, E2E-Test in `tests/e2e/tools.e2e.ts` über `env.pi.tool("name", args)`.
6. **Doku:** README-Werkzeugliste/Blog, `REQUIREMENTS-COVERAGE.md`, `CHANGELOG.md`.

## Bekannte Stolperstellen

* **`BRIDGE_VERSION` ist eine feste Konstante** in `packages/shared/src/protocol.ts` (derzeit `"0.1.0"`) und wird von `scripts/set-version.mjs` nicht angepasst. `/v1/health` und `hello` melden deshalb nicht die npm-Version des Pakets. Wer die gemeldete Version braucht, muss die Konstante beim Release mitziehen.
* **Store-Build hat eine andere ID.** Der Chrome Web Store entfernt den `key`; die Store-ID muss in `STORE_EXTENSION_IDS` stehen, sonst lehnt die Bridge die Store-Version mit `Origin not allowed` ab.
* **Erweiterung nach dem Build neu laden.** Chrome lädt `extension/dist` nicht automatisch nach; ein alter Service Worker läuft sonst weiter.
* **Zwei pi-Instanzen** können nicht denselben Port belegen (`EADDRINUSE`); die zweite meldet das in pi und läuft ohne Bridge weiter. Abhilfe: `--browser-port`.
