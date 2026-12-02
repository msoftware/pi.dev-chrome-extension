# pi-browser-bridge

Die Bridge ist eine **pi-Extension**. Sie stellt pi 20 Browser-Werkzeuge zur Verfügung, betreibt den HTTP/SSE-Server, über den die Chrome-Erweiterung Aufträge abholt, und spiegelt den Verlauf der pi-Sitzung ins Seitenpanel. Übersicht und Protokoll: [README.md](README.md).

| Datei (`packages/bridge/src/`) | Aufgabe |
|---|---|
| `index.ts` | `createBridgeExtension()`: Werkzeuge, Ereignisse, Lebenszyklus, `/browser`-Befehl; `export default createBridgeExtension()` |
| `server.ts` | `BridgeServer`: HTTP-Routing, Zugangsprüfung, SSE-Strom mit Backlog, offene Werkzeugaufträge |
| `config.ts` | `resolveConfig()`, Pfade (`agentDir()`, `configPath()`) |
| `token-store.ts` | `TokenStore`: Kopplungscodes und Bearer-Token |
| `find.ts` | Hilfsmodell für `find` und die Zweitprüfung im automatischen Modus |
| `upload-paths.ts` | Pfadprüfung für `file_upload` |
| `logger.ts` | optionales Datei-Log |

---

## Einbindung in pi

`index.ts` exportiert standardmäßig eine fertige Extension-Factory. pi lädt sie über

```bash
pi -e ./packages/bridge/src/index.ts     # Quellen, im Monorepo
pi -e ./packages/bridge/dist/index.js    # nach npm run bundle:bridge
pi install npm:pi-browser-bridge         # veröffentlichtes Paket (package.json → "pi.extensions")
```

Für andere Einbettungen (der Host nutzt das) gibt es `createBridgeExtension(options)`:

| Option | Wirkung |
|---|---|
| `controller.newSession()` | macht `POST /v1/sessions` möglich; ohne Controller antwortet die Bridge `409` (im Terminal startet man neue Sitzungen mit `/new`) |
| `tokenFile` | anderer Ort für die Token-Datei (Tests) |
| `onNotify(message, level)` | Meldungen an den Betreiber, wenn es keine Terminal-Oberfläche gibt; sonst `ctx.ui.notify()` |
| `pairOnStart` | `"if-unpaired"` oder `"always"`: beim Start einen Kopplungscode erzeugen und melden |

## Lebenszyklus

| pi-Ereignis | Was die Bridge tut |
|---|---|
| Laden der Extension | Flags `--browser-port` und `--browser-host` registrieren, alle Werkzeuge registrieren, `/browser` registrieren |
| `session_start` | Kontext merken, Konfiguration auflösen, Server starten (einmalig pro Prozess), Werkzeugzustand anwenden, ggf. Kopplungscode, `hello` senden, Statuszeile `browser :<port>` setzen |
| `session_shutdown` | Server stoppen (idempotent, offene Aufträge werden mit „Bridge shut down“ abgelehnt), Log schließen |
| `before_agent_start` | Abschnitt `browser_work` (`SYSTEM_PROMPT_SECTION`) in den Systemprompt einfügen, außer die Werkzeuge sind aus |

Startet der Server nicht, bleibt pi nutzbar; die Werkzeuge melden dann „Browser bridge is not running“. Bekannte Ursachen werden übersetzt: `EADDRINUSE` (Port belegt, meist eine zweite pi-Instanz) und `EADDRNOTAVAIL` (die konfigurierte Adresse existiert auf diesem Rechner nicht).

## Konfiguration

`resolveConfig(flagPort, flagHost, file)` in `config.ts`. Reihenfolge jeweils **Flag > Datei > Standard** (API-04). Ungültige Werte fallen auf die nächste Ebene zurück und landen in `warnings`, die beim Start als Warnung in pi erscheinen.

Datei: `~/.pi/agent/browser-bridge.json` (bzw. `$PI_CODING_AGENT_DIR/browser-bridge.json`).

| Schlüssel | Standard | Bedeutung |
|---|---|---|
| `port` | `47823` | Port des Servers (Flag `--browser-port`) |
| `host` | `127.0.0.1` | Bind-Adresse (Flag `--browser-host`). Nur Hostname, IPv4 oder IPv6, ohne Schema, Port oder Pfad |
| `allowedHosts` | `[]` | zusätzliche Namen im Host-Header; nötig bei `0.0.0.0`/`::` |
| `extensionIds` / `extensionId` | – | zusätzliche Erweiterungs-IDs; die eingebauten (`KNOWN_EXTENSION_IDS`) gelten immer |
| `helperModel` | günstigstes Modell des aktiven Anbieters | `provider/id` für `find` und die Zweitprüfung |
| `disabledTools` | `[]` | Werkzeuge, die pi nicht angeboten werden |
| `uploadRoots` | `[]` | weitere Ordner, aus denen `file_upload` lesen darf |
| `debug` | `false` | Log nach `~/.pi/agent/logs/browser-bridge.log` (auch `PI_BROWSER_DEBUG=1`) |

Host-Regeln (Details in [DECISIONS.md](../DECISIONS.md)):

* Akzeptierte Host-Header-Namen: `127.0.0.1`, `localhost`, eine konkrete Bind-Adresse (nicht `0.0.0.0`/`::`) und alle `allowedHosts`, jeweils nur mit dem eigenen Port.
* Bei Wildcard-Bind ohne `allowedHosts` ist die Bridge von außen praktisch nicht erreichbar (`403 Bad Host header`).
* Bei einer Nicht-Loopback-Adresse ist die Verbindung **unverschlüsseltes HTTP**. Die Bridge zeigt dafür keine Startwarnung; `/browser` nennt Adresse und akzeptierte Namen, die Erweiterung warnt in Einstellungen und Panel.

## Werkzeuge

Für jeden Eintrag in `TOOL_DEFS` registriert die Bridge ein pi-Werkzeug mit `executionMode: "sequential"`. Der Standardweg in `execute()`:

1. Läuft der Server nicht oder ist das Werkzeug per `disabledTools` gesperrt → Fehler.
2. `callBrowser()` baut den `ToolRequest` (`requestId` zufällig, `deadlineMs` aus `deadlineFor()`) und wartet auf `server.requestTool()`. Ein Abbruch in pi (`signal`) sendet `tool_cancel`.
3. Fortschrittsmeldungen der Erweiterung (`POST /v1/tool-progress`) werden über `onUpdate` an pi weitergereicht.
4. `toAgentResult()` übersetzt das Ergebnis: Text- und Bildblöcke 1:1, leeres Ergebnis wird zu „Done.“, `ok: false` wird geworfen.

Sonderfälle:

* **`find`** läuft in der Bridge: Sie holt mit dem internen Werkzeug `__get_tree` den Seitenbaum (bis 120 000 Zeichen), fragt das Hilfsmodell (`runFind`, höchstens 20 Treffer, nur `ref_N`, die im Baum vorkommen) und ergänzt mit `__get_rects` die Positionen. Innerhalb von `browser_batch` führt die Erweiterung `find` aus und ruft für den Modellschritt `POST /v1/find`.
* **`file_upload`** prüft die Pfade vorher in pi (`checkUploadPaths`): absolut, existierend, eine Datei, aufgelöst (Symlinks) unterhalb des Arbeitsverzeichnisses oder eines `uploadRoots`-Ordners (AUX-08/09). Die Erweiterung bekommt nur geprüfte, aufgelöste Pfade.
* **Zweitprüfung (SEC-09):** Im automatischen Modus schickt die Erweiterung vor jeder verändernden Aktion `POST /v1/review`. `runReview` fragt das Hilfsmodell, ob die Aktion zur Aufgabe passt; ist es nicht verfügbar, wirft es einen Fehler, und die Erweiterung lässt die Aktion zu.

Werkzeuge ein- und ausschalten (`applyToolState()`): aktiv ist ein Werkzeug, wenn `/browser tools` nicht auf `off` steht, es nicht in `disabledTools` ist und – nur für `javascript_tool` – die Erweiterung es nicht per `PUT /v1/config { javascriptTool: false }` abgemeldet hat (JS-05, Richtlinie oder Einstellung).

## Prompts aus dem Panel

* `POST /v1/prompt`: Die Bridge sendet zuerst `user_message` (`source: "panel"`), hängt den Tab-Kontext an den Text an (`formatTabContext`) und übergibt Text und Bilder mit `pi.sendUserMessage()`. Läuft gerade ein Lauf, wird die Nachricht als Follow-up eingereiht.
* `POST /v1/steer`: wie oben mit `deliverAs: "steer"`, also in den laufenden Lauf hinein.
* `POST /v1/abort`: `ctx.abort()` und Abbruch aller offenen Werkzeugaufträge (jeweils `tool_cancel`).

## Ereignisse an die Erweiterung

| pi-Ereignis | SSE-Ereignis |
|---|---|
| `input` aus dem Terminal | `user_message` mit `source: "terminal"` |
| `agent_start` / `agent_end` / `agent_settled` | `run_state` `started` / `ended` / `settled` (`aborted`) |
| `message_update` (`text_delta`) | `assistant_delta` |
| `message_end` (Assistent) | `assistant_message` mit Text und ggf. Denktext; bei `stopReason: "error"` zusätzlich `error` |
| `tool_execution_start` / `_end` | `tool_activity` (für jedes pi-Werkzeug, mit kurzer Zusammenfassung aus `summarize()`) |

`hello` geht bei jedem Sitzungsstart und bei jedem neuen SSE-Strom raus. Sein Feld `running` erlaubt einer neu gestarteten Erweiterung, ihre Indikatoren wiederherzustellen.

## Sitzungen, Modelle, Konfiguration

* `GET /v1/sessions` liest mit `SessionManager.list(cwd)` die Sitzungen des Arbeitsverzeichnisses, neueste zuerst.
* `GET /v1/sessions/:id/messages` öffnet die Sitzungsdatei und liefert Nutzer-, Assistenten- und Werkzeugnachrichten des aktuellen Zweigs. Das Panel zeigt sie nur lesend.
* `GET /v1/models` liefert `modelRegistry.getAvailable()` (nur Modelle mit Zugangsdaten) und die Denkstufen `off` … `max`.
* `PUT /v1/config` setzt Modell (`pi.setModel`, `400` ohne Zugangsdaten), Denkstufe, den angezeigten Berechtigungsmodus und den Zustand von `javascript_tool`. Den Berechtigungsmodus *durchsetzen* tut die Erweiterung; die Bridge zeigt ihn nur in `/browser` an.

## Kopplung und Token (API-06/09)

`TokenStore` in `token-store.ts`:

* `createPairingCode()`: 6 Ziffern aus `crypto.randomInt`, 5 Minuten gültig, nur ein Code gleichzeitig.
* `redeem(code, label)`: Vergleich mit `timingSafeEqual`; nach 5 Fehlversuchen ist der Code verbraucht. Erfolg erzeugt ein 256-Bit-Token (`base64url`) und ein Gerät mit eigener ID.
* Gespeichert werden nur SHA-256-Hashes der Token in `~/.pi/agent/browser-bridge-tokens.json` (Dateirechte `0600`). Mehrere Browserprofile sind mehrere Geräte.
* `revoke(id?)` löscht ein Gerät oder alle.

## `/browser`

| Befehl | Wirkung |
|---|---|
| `/browser` | Adresse, bei Nicht-Loopback die akzeptierten Host-Namen, Verbindungsstatus, gekoppelte Browser, Werkzeugstatus, Modus, aktiver Code |
| `/browser pair` | neuer Kopplungscode |
| `/browser revoke [id]` | Gerät(e) entkoppeln |
| `/browser tools on\|off` | Browser-Werkzeuge an/aus, Verbindung bleibt (API-18) |
| `/browser new` | neue Sitzung (`ctx.newSession()`) |

## Interna von `BridgeServer`

* **Offene Aufträge:** `requestTool()` legt einen Eintrag in `pending` an und löst ihn über Ergebnis, Abbruch-Signal oder Deadline auf. Erledigte IDs kommen in `finished` (bis 2000), damit doppelt gesendete Ergebnisse mit `200 { duplicate: true }` statt `404` beantwortet werden und beim Replay keine erledigten Aufträge erneut erscheinen.
* **Backlog:** `emit()` vergibt fortlaufende IDs und speichert alle Ereignisse außer `heartbeat`; `trim()` begrenzt auf 500 Einträge bzw. 5 Minuten.
* **SSE:** ein Client pro Gerät; `hello` wird nach dem Replay gesendet, damit die IDs beim Client in Reihenfolge bleiben. `requestTimeout = 0`, damit der lange Strom nicht abbricht. Der Heartbeat-Timer ist `unref()`, er hält den Prozess nicht am Leben.
* **Fehler:** `HttpError(status, message)` wird als `{ error }` mit diesem Status beantwortet, alles andere als `500`.

## Tests

| Test | Inhalt |
|---|---|
| `tests/unit/bridge-server.test.ts` | Server gegen echten Port: Host-/Origin-Prüfung, Kopplung, Token, SSE-Replay, Deadlines, Abbruch, konfigurierbarer Host (IPv4, IPv6, Wildcard, `allowedHosts`) |
| `tests/unit/bridge-config.test.ts` | Reihenfolge Flag > Datei > Standard, ungültige Werte, `allowedHosts`, akzeptierte Erweiterungs-IDs |
| `tests/unit/host.test.ts` | Host-Validierung und URL-Bau aus `shared` |
| `tests/e2e/real-pi.e2e.ts` | echte Kette pi → Bridge → Erweiterung mit skriptgesteuertem Modell (`tests/e2e/fixtures/fake-llm.ts`) |

In den übrigen E2E-Tests spielt `FakePi` (`tests/e2e/helpers.ts`) die pi-Seite: Es startet denselben `BridgeServer` mit Testhandlern, sodass Tests gezielt `env.pi.tool(...)` aufrufen und `env.pi.emit(...)` senden können.

## Build und Veröffentlichung

* `npm run bundle:bridge` erzeugt `packages/bridge/dist/index.js` für den lokalen Gebrauch ohne Monorepo.
* `npm run build:npm` (`scripts/build-npm-packages.mjs`) bündelt mit esbuild nach `release/npm/pi-browser-bridge/dist/index.js` (ESM, Node 20). `@earendil-works/*`, `typebox` und `node:*` bleiben extern und sind `peerDependencies`. Die erzeugte `package.json` enthält das Keyword `pi-package` (Galerie auf pi.dev), `pi.extensions` und `pi.image`.
* Version und Ablauf: [publish.md](../../publish.md). Die Paketversion setzt `npm run version:set`; die Konstante `BRIDGE_VERSION` ist davon unabhängig (siehe [Stolperstellen](README.md#bekannte-stolperstellen)).
