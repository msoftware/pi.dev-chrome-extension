# Chrome-Erweiterung

Die Erweiterung („der Arm“) führt die Werkzeugaufträge der Bridge im Browser aus, setzt das Berechtigungsmodell durch und stellt Seitenpanel, Einstellungsseite und die Anzeigen auf der Webseite bereit. Manifest V3, TypeScript, React, gebaut mit Vite und CRXJS. Übersicht und Protokoll: [README.md](README.md).

Auf dieser Seite: [Aufbau](#aufbau) · [Build](#build) · [Kommunikation](#kommunikation-zwischen-den-teilen) · [Service Worker](#service-worker) · [Bridge-Client](#bridge-client) · [Werkzeugausführung](#werkzeugausführung) · [Berechtigungen](#berechtigungen) · [Tab-Gruppen](#tab-gruppen) · [CDP](#cdp-debugger) · [Content-Scripts](#content-scripts) · [Offscreen-Dokument](#offscreen-dokument) · [Speicher](#speicher) · [Seitenpanel](#seitenpanel) · [Einstellungsseite](#einstellungsseite-und-richtlinien) · [Texte](#texte-und-sprachen) · [Manifest und CSP](#manifest-id-und-csp) · [Tests](#tests) · [Fehlersuche](#fehlersuche)

---

## Aufbau

| Pfad (`extension/`) | Inhalt |
|---|---|
| `manifest.config.ts` | Manifest als Code (Version aus `package.json`, `key` aus `shared`) |
| `vite.config.ts` | Vite + CRXJS, Einstiegsseiten, Plugin `stripWar` |
| `sidepanel.html`, `options.html`, `blocked.html`, `offscreen.html` | HTML-Einstiege |
| `public/` | Icons, `managed-schema.json`, `_locales/` (generiert) |
| `scripts/build-locales.mjs` | erzeugt `public/_locales/{en,de}/messages.json` aus `src/common/strings.ts` |
| `src/background/` | Service Worker und alle Module, die er nutzt |
| `src/content/` | Content-Scripts: `a11y-tree.ts` (Seiten-API, alle Frames), `indicator.ts` (Anzeigen, nur Hauptframe) |
| `src/sidepanel/` | Seitenpanel (React) |
| `src/options/` | Einstellungsseite (React) |
| `src/offscreen/` | Offscreen-Dokument: GIF-Kodierung, Töne |
| `src/blocked/` | Seite, auf die gesperrte Domains umgeleitet werden |
| `src/common/` | geteilter Code: Speicher, Nachrichtentypen, Texte, IndexedDB, Domain-Hilfen, Log |

Module in `src/background/`:

| Modul | Aufgabe |
|---|---|
| `service-worker.ts` | Einstieg; verdrahtet alles, Ereignis-Listener von Chrome, Panel-Nachrichten, Wiederherstellung |
| `bridge-client.ts` | einzige Verbindung zur Bridge (HTTP + SSE, Backoff, Wiederaufnahme) |
| `executor.ts` | `ToolExecutor`: führt Werkzeugaufträge aus, `browser_batch` |
| `env.ts` | `ToolEnv` (Kontext pro Auftrag), `ToolError`, Hilfen für Ergebnisblöcke |
| `permissions.ts` | `PermissionManager`: Freigaben, Domainlisten, Plan, Dialoge |
| `security.ts` | `preCheck()`: Tab-Prüfung direkt vor der Aktion (SEC-08) |
| `panel-hub.ts` | Verbindungen zu Panels, Freigabedialoge, Systembenachrichtigungen |
| `tab-groups.ts` | Tab-Gruppen als Arbeitsbereich, Tab-Kontext, Änderungsnotizen |
| `cdp.ts` | Debugger anhängen/lösen, Ereignisse, Konsolen- und Netzwerkpuffer, Dialoge |
| `computer.ts`, `input.ts` | Aktion `computer` (Klicks, Tippen, Scrollen, Ziehen, Screenshots, Warten) über CDP-Eingabeereignisse |
| `screenshot.ts` | Screenshots, Skalierung auf das Bildbudget, IDs `ss_…` |
| `page.ts` | Aufrufe der Seiten-API in Content-Scripts über `chrome.scripting` |
| `page-tools.ts` | `read_page`, `get_page_text`, `form_input`, `javascript_tool`, interne `__get_tree`/`__get_rects` |
| `aux-tools.ts` | Konsole, Netzwerk, `upload_image`, `file_upload`, `resize_window` |
| `gif.ts`, `offscreen-client.ts` | GIF-Aufnahme; Offscreen-Dokument öffnen, Töne, GIF-Kodierung |
| `indicators.ts` | Nachrichten an `indicator.ts`, Phantom-Cursor |
| `picker.ts` | Element- und Bereichsauswahl im Panel (UI-16) |
| `shortcuts.ts` | Prompt-Kurzbefehle, Zeitpläne, Workflow-Aufnahme |
| `audit.ts` | Protokoll jedes Werkzeugaufrufs (SEC-14) |

## Build

```bash
npm run build            # im Wurzelverzeichnis; ruft "npm run build -w extension"
```

1. `prebuild` → `scripts/build-locales.mjs` schreibt die Sprachdateien aus `strings.ts`.
2. `vite build` mit CRXJS erzeugt `extension/dist` samt `manifest.json`.
3. Das Plugin `stripWar` entfernt danach `web_accessible_resources` aus dem Manifest. Content-Scripts sind eigenständige Bündel ohne dynamische Imports, sodass Webseiten die Erweiterung nicht über Ressourcen-URLs erkennen können (EXT-09). Ein Unit-Test prüft das am gebauten Ergebnis.

Zum Verteilen: `npm run pack:extension` erzeugt `release/extension/browser-agent-<version>-store.zip` (Manifest **ohne** `key`) und `…-unpacked.zip` (mit `key`).

## Kommunikation zwischen den Teilen

| Von → nach | Weg | Typen |
|---|---|---|
| Service Worker ↔ Bridge | `fetch` (HTTP) und SSE über `fetch`-Stream | `@pi-browser/shared/protocol` |
| Panel ↔ Service Worker | langlebiger Port `chrome.runtime.connect({ name: "panel" })` | `PanelMsg` / `SwMsg` in `src/common/messages.ts` |
| Content-Script / Einstellungen → Service Worker | `chrome.runtime.sendMessage` | `RuntimeMsg` und weitere `type`-Nachrichten (`FRAME_ID`, `STOP_AGENT`, `INDICATOR_HEARTBEAT`, `REC_STEP`, `OPT_GRANTS_CHANGED`) |
| Service Worker → Seite | `chrome.scripting.executeScript` mit kleiner Runner-Funktion, die `globalThis.__piA11y[method](...)` aufruft | `page.ts` |
| Service Worker → Anzeigen | `chrome.tabs.sendMessage` an `indicator.ts` | `IndicatorMsg` in `indicators.ts` |
| Service Worker → Seite (Eingaben) | `chrome.debugger.sendCommand` (CDP 1.3) | `cdp.ts`, `input.ts` |

Webseiten können die Erweiterung nicht ansprechen: kein `externally_connectable`, keine `web_accessible_resources`, Content-Scripts laufen in der isolierten Welt.

## Service Worker

`service-worker.ts` ist das Rückgrat. Es hält wenig Zustand im Speicher (`running`, `activeGroupId`, letzte Prompt-Zeile, pi-Sitzungs-ID) und legt alles, was einen Neustart überdauern muss, in `chrome.storage` ab.

**Start (`init()`):** CDP-Listener installieren, Tab-Gruppen aus dem Speicher laden, Alarme anlegen (`keepalive` alle 30 s, `purge` alle 12 h), Kurzbefehl-Zeitpläne setzen, Bridge-Verbindung starten, verwaiste Aufträge melden. `init()` läuft beim Laden des Skripts, bei `onInstalled` und `onStartup`.

**Am Leben bleiben (NFA-04):** Der Alarm `keepalive` weckt den Worker spätestens alle 30 s und stößt die Verbindung an (`bridge.nudge()`); der SSE-Heartbeat (15 s) hält ihn zwischen den Alarmen wach.

**Neustart während eines Auftrags:** Laufende Aufträge stehen in `chrome.storage.session` (`inflight`). Nach einem Neustart meldet `failOrphanedRequests()` sie als fehlgeschlagen mit dem Hinweis, den Seitenzustand zu prüfen – statt die Bridge bis zur Deadline warten zu lassen. `hello` mit `running` stellt die Anzeigen wieder her.

**Bridge-Ereignisse:**

| Ereignis | Reaktion |
|---|---|
| `hello` | Sitzungs-ID übernehmen, Anzeigen an `running` angleichen, Panels aktualisieren |
| `run_state` | `started` → Gruppe „arbeitet“, Rahmen und Stopp-Button; `settled` → Debugger lösen (INP-03), Anzeigen aus, Gruppe „fertig“, ggf. Benachrichtigung |
| `tool_request` | `handleToolRequest()` |
| `tool_cancel` | `cancelRequest(requestId)` → `AbortSignal` des laufenden Auftrags |
| alle anderen | an alle Panels weiterreichen |

**Stoppen (SEC-13):** `stopAgent()` bricht alle laufenden Aufträge ab, lehnt offene Freigaben ab, ruft `POST /v1/abort`, löst alle Debugger und blendet die Anzeigen aus. Auslöser: Stopp-Button auf der Seite, Stopp im Panel, Schließen des Panels oder des Haupt-Tabs während eines Laufs.

**Einstellungsänderungen:** `chrome.storage.onChanged` invalidiert den Berechtigungs-Cache, sendet den Status neu und meldet `javascriptTool` an die Bridge. Nur eine geänderte Adresse (Host oder Port, Nutzer oder Richtlinie) baut die Verbindung neu auf.

## Bridge-Client

`BridgeClient` in `bridge-client.ts`:

* **Schleife:** `GET /v1/health` (ohne Token) → ohne Kopplung Status `unpaired` und alle 3 s erneut; mit Kopplung SSE-Strom öffnen. Fehler → Status `disconnected`, Backoff 1 s, verdoppelt bis 30 s (NFA-05). `401` → Status `unauthorized`, neuer Versuch nach 5 s.
* **Status** (`BridgeStatus`): `disconnected`, `connecting`, `connected`, `unpaired`, `unauthorized`; jede Änderung geht an alle Panels.
* **SSE-Parser:** liest den `fetch`-Strom als Text, trennt Blöcke an Leerzeilen, wertet `id:` und `data:` aus. Ein Watchdog bricht nach 40 s ohne Daten ab (Heartbeat kommt alle 15 s).
* **Wiederaufnahme (API-10):** Die letzte Ereignis-ID steht in `chrome.storage.session` und geht als `Last-Event-ID` mit. Ein `hello` mit kleinerer ID als der gespeicherten bedeutet, dass die Bridge neu gestartet ist; der Zähler beginnt dann von vorn. Doppelte IDs nach dem Neuverbinden werden verworfen.
* **Adresse:** `baseUrl()` baut aus den Einstellungen `bridgeBaseUrl(host, port)` (IPv6 in eckigen Klammern).
* `pair(code)` speichert `{ token, deviceId }` in `chrome.storage.local` unter `bridgeAuth` und startet neu; `unpair()` löscht ihn.
* `nudge()` verbindet sofort neu, wenn die Schleife gerade im Backoff wartet (Alarm, Panel-Ping, Klick aufs Icon).

## Werkzeugausführung

**Annahme (`handleToolRequest`):** Ein bereits beantworteter Auftrag (die letzten 30 Ergebnisse) wird nur erneut gemeldet; ein gerade laufender oder kürzlich erledigter (300 IDs) wird ignoriert. Das macht das Replay nach einem Neuverbinden harmlos. Ergebnisse gehen mit bis zu 4 Versuchen an `POST /v1/tool-results`; `404`/`400` heißt „abgebrochen oder unbekannt“ und beendet die Versuche.

**`ToolExecutor.execute(req)`** (`executor.ts`):

1. Abbruch-Controller anlegen (für `tool_cancel` und Stopp), Eintrag im Werkzeugprotokoll des Panels.
2. **Gruppe bestimmen:** Mit `tabId` muss der Tab zu einer Agent-Gruppe gehören, sonst Fehler mit Verweis auf `tabs_context`. Ohne `tabId` gilt die Gruppe des Panels, das zuletzt einen Prompt geschickt hat.
3. **`ToolEnv` bauen** (`env.ts`): Auftrag, Signal, Gruppe, Einstellungen, Fortschritt, `authorize()`, `guard()`.
4. **`dispatch()`** auf das Werkzeug. Gruppenweite Werkzeuge (`tabs_context`, `tabs_create`, `update_plan`, `shortcuts_*`) laufen direkt; Tab-Werkzeuge prüfen zuerst, dass der Tab in der Gruppe ist (`assertInGroup`), und gehen dann in `dispatchTab()`.
5. Hat sich die Tab-Gruppe seit dem letzten Bericht verändert, hängt der Executor eine Änderungsnotiz an das Ergebnis (UI-08).
6. Fehler werden nie geworfen, sondern als `ok: false` mit Text zurückgegeben (NFA-06).

**`authorize()`** ruft den `PermissionManager`, schreibt jeden Entscheid ins Protokoll und merkt sich für den Tab die Domain, für die freigegeben wurde. Im automatischen Modus folgt bei verändernden Aktionen die Zweitprüfung über `POST /v1/review` (SEC-09); lehnt sie ab, fragt ein Dialog „Abweichung von deiner Aufgabe“ den Nutzer.

**`guard()`** = `preCheck()` (`security.ts`) direkt vor der Aktion: Tab existiert noch, zeigt eine `http(s)`-Seite, Domain ist nicht gesperrt, ist noch dieselbe, für die freigegeben wurde, und ist freigegeben; eine laufende Navigation wird kurz abgewartet und ihr Ziel geprüft. Schlägt das fehl, passiert nichts („Nothing was done“).

**`browser_batch`:** führt die Teilaktionen nacheinander mit demselben Tab aus, meldet Fortschritt `i/n` (TOOL-07) und bricht beim ersten Fehler ab. Das Ergebnis nennt, wie viele Aktionen gelaufen sind und wie viele übersprungen wurden (TOOL-05). Erlaubt sind nur `BATCHABLE_TOOLS`.

**Werkzeuge implementieren:** Eine Implementierung bekommt `env`, `tabId` und die Argumente und gibt `{ content, details? }` zurück (`Out`). Vor allem, was die Seite verändert oder liest: `await env.authorize({ tabUrl, preview, … })`, dann `await env.guard(tabId, "…")`. Abbrüche mit `throwIfAborted(env)` prüfen. Fehlermeldungen als `ToolError` werfen.

## Berechtigungen

Logik in `packages/shared/src/permissions.ts` (testbar ohne Chrome), Zustand im `PermissionManager`.

**Benötigte Berechtigung** je Werkzeug/Aktion: `NAVIGATE`, `READ_PAGE_CONTENT`, `CLICK`, `TYPE`, `EXECUTE_JS`, `UPLOAD`, `PLAN_APPROVAL`, `DOMAIN_TRANSITION` oder keine (`requiredPermission()`).

**Domain-Kategorie** (`categorizeDomain`, registrierbare Domain über `tldts`): `blocked`, `always_ask`, `allowed`, `default`. Listen aus Richtlinie und Einstellungen; „immer fragen“ hat eine mitgelieferte Startliste (Banken, Zahlungen, Behörden, Gesundheit, Passwortmanager).

**Entscheidung `decide()`** in dieser Reihenfolge:

1. `blocked` → ablehnen.
2. Keine Berechtigung nötig → erlauben.
3. Passende Freigabe („immer“ für die Domain oder „einmal“ für genau diesen `toolCallId`) und nicht `always_ask` → erlauben.
4. `always_ask` → nur mit Einmal-Freigabe für diesen Aufruf; sonst fragen, nur „einmal“ anbieten.
5. `allowed` und Lesen/Navigieren → erlauben.
6. `PLAN_APPROVAL` → immer fragen.
7. Modus *Plan* und Domain im genehmigten Plan → erlauben.
8. Modus *Automatisch* → erlauben (mit Zweitprüfung, s. o.).
9. sonst fragen.

Zusätzlich verlangen Eingaben in Passwort- und Kartenfelder immer eine Einmal-Freigabe (SEC-10), und ein Link-Klick, der die Domain verlässt, wird wie eine Navigation geprüft (SEC-05).

**Dialoge:** `PanelHub.ask()` schickt `approval_request` an das Panel des Haupt-Tabs (oder an alle), zeigt eine Systembenachrichtigung, wenn der Tab im Hintergrund ist, und wartet auf `approval`. Offene Anfragen werden an ein später geöffnetes Panel erneut geschickt; Stopp lehnt alle ab.

**Speicher:** „Immer“-Freigaben in `chrome.storage.local` unter `grants`; Einmal-Freigaben nur im Speicher und am Ende des Aufrufs verworfen (`endToolCall`). Einstellungen und Freigaben werden 5 Minuten gecacht; `invalidate()` leert den Cache bei jeder Änderung.

## Tab-Gruppen

Die Tab-Gruppe ist der Arbeitsbereich einer Sitzung (`tab-groups.ts`, UI-02/07):

* `openForTab(tabId)`: Tab ohne Gruppe → neue Gruppe mit Titel und Farbe aus den Einstellungen (`owned: true`). Tab in fremder Gruppe → Gruppe übernehmen, ohne Titel oder Farbe zu ändern (`owned: false`).
* Gespeichert in `chrome.storage.local` unter `groupSessions` (`groupId`, `mainTabId`, `windowId`, `owned`).
* **Neue Tabs** kommen nur in die Gruppe, wenn eine Seite der Gruppe sie öffnet (`webNavigation.onCreatedNavigationTarget`: Link mit `target=_blank`, `window.open`, Formular) **und** der Agent in dieser Seite gerade handelt (`agentActingIn`, mit 3 s Nachlauf). Tabs, die der Nutzer selbst öffnet, bleiben draußen, auch wenn Chrome einen `openerTabId` setzt.
* Nutzer können Tabs von Hand in die Gruppe ziehen; sie gehören dann dazu.
* **Tab-Kontext:** Jeder Prompt trägt die Tabs der Gruppe mit (`tabContext`). Ändert sich die Gruppe während eines Laufs, hängt der nächste Werkzeugaufruf eine Notiz „Tab group changed“ an (`takeChangeNote`, UI-08).
* `setGroupStatus()` zeigt im Gruppentitel, ob der Agent arbeitet (animiertes Zeichen hinter dem Titel) oder fertig ist (`✓`), nur bei eigenen Gruppen.
* Schließen des Haupt-Tabs oder der Gruppe beendet die Sitzung und einen laufenden Lauf.

## CDP (Debugger)

`cdp.ts` kapselt `chrome.debugger`:

* `attach(tabId)`: CDP 1.3, 5 s Timeout, parallele Aufrufe für denselben Tab werden zusammengelegt (INP-01..04). Nach dem Anhängen werden `Runtime`, `Network` und `Page` aktiviert und Ereignisse in Puffer pro Tab geschrieben: Konsole bis 1000, Netzwerk bis 500 Einträge (AUX-01..03). Request-Bodies nur mit der Einstellung *capturePostData* (bis 64 KB).
* `detachAll()` nach jedem Lauf (`settled`) und beim Stopp (INP-03). Hat der Nutzer die Debugging-Leiste geschlossen, scheitert ein laufender Auftrag mit klarer Meldung.
* JavaScript-Dialoge (`alert`, `confirm`, `prompt`) werden erkannt und im Panel angezeigt; die Antwort geht über `Page.handleJavaScriptDialog` (AUX-04/05). `sendRacingDialog()` verhindert, dass ein Klick hängt, der einen Dialog öffnet.
* Eingaben laufen über `Input.dispatchMouseEvent`/`Input.dispatchKeyEvent` (`input.ts`); Koordinaten aus dem letzten Screenshot rechnet `toViewport()` mit `shared/scaling.ts` in Viewport-Koordinaten um.

## Content-Scripts

**`a11y-tree.ts`** (alle Frames, `document_start`) legt die Seiten-API `globalThis.__piA11y` in der isolierten Welt an. Der Service Worker ruft sie über `callPage()`/`callAllFrames()` auf; fehlt das Skript (Tab war vor der Installation offen), injiziert `ensureContent()` es nach (EXT-10).

| Methode | Zweck |
|---|---|
| `generate` | Zugänglichkeitsbaum (Rollen, Namen, `ref_N`) mit Filter, Tiefe, Zeichenlimit; Logik in `tree-core.ts` (max. 10 000 Elemente) |
| `extractText` | Haupttext der Seite für `get_page_text` |
| `describe`, `ownsRef`, `rectOf`, `rects`, `info`, `focusedInfo`, `linkOf` | Auskünfte zu Elementen und Referenzen |
| `setValue` | `form_input` |
| `sensitiveValues` | aktuelle Werte sensibler Felder, um sie aus Ergebnissen zu schwärzen (JS-07) |
| `tagForUpload`, `untagUpload`, `placeImage` | Datei- und Bild-Upload |
| `captureBlank`, `viewportInfo` | Hilfen für Screenshots |

**Referenzen** kodieren ihren Frame: `ref_N` mit `N = frameId × 100 000 + laufende Nummer` (`frameOfRef()` in `page.ts`).

**`indicator.ts`** (nur Hauptframe, `document_idle`) zeichnet Leuchtrahmen, Stopp-Button, Statusleiste und Phantom-Cursor in einem geschlossenen Shadow-Root, damit Seiten-CSS nichts verändert (IND-04). Es meldet sich regelmäßig per `INDICATOR_HEARTBEAT`; der Service Worker antwortet mit `show`/`hide`, falls die Seite den Zustand verloren hat (Neuladen, IND-02). Der Cursor fliegt auf einer Kurve zum nächsten Ziel; die echte Eingabe folgt erst, wenn er angekommen ist.

## Offscreen-Dokument

Service Worker haben weder DOM noch Audio. Das Offscreen-Dokument (`offscreen.html`, `src/offscreen/`) übernimmt:

* **GIF-Kodierung** für `gif_creator` (`gif-encoder.ts` in einem Worker); die Einzelbilder liegen bis dahin in IndexedDB.
* **Töne** für „fertig“ und „Freigabe nötig“ (abschaltbar).

`offscreen-client.ts` öffnet das Dokument bei Bedarf und tauscht Nachrichten mit `target: "offscreen"`.

## Speicher

| Ort | Schlüssel / Store | Inhalt |
|---|---|---|
| `chrome.storage.local` | `settings` | Nutzereinstellungen (`Settings` in `src/common/storage.ts`) |
| | `bridgeAuth` | Token und Geräte-ID der Kopplung |
| | `grants` | „Immer“-Freigaben |
| | `groupSessions` | Tab-Gruppen der Sitzungen |
| | `shortcuts` | Prompt-Kurzbefehle mit Zeitplänen |
| `chrome.storage.session` | `inflight`, `lastEventId` | laufende Aufträge, letzte SSE-ID (überleben Worker-Neustarts, nicht Browser-Neustarts) |
| `chrome.storage.managed` | Richtlinie | Unternehmensrichtlinie (`managed-schema.json`) |
| IndexedDB `pi-browser` | `screenshots` | Screenshots und Anhänge (`ss_…`), höchstens 25 MB je Sitzung |
| | `audit` | Werkzeugprotokoll, nach 30 Tagen gelöscht (SEC-14) |
| | `frames` | Einzelbilder laufender GIF-Aufnahmen |

`getSettings()` liefert immer die **wirksamen** Einstellungen: Standardwerte, darüber die gespeicherten, darüber die Richtlinie (`bridgeHost`, `bridgePort`, `permissionMode`, `javascriptToolEnabled: false`); der Host wird zum Schluss validiert (`resolveHost`, ungültig → `127.0.0.1`). Das Ergebnis enthält zusätzlich `policy`, damit die Oberfläche gesperrte Felder anzeigen kann.

„Alle Daten löschen“ in den Einstellungen leert Speicher und IndexedDB.

## Seitenpanel

* Pro Tab registriert: Klick aufs Icon oder `Ctrl+E`/`Cmd+E` ruft `sidePanel.setOptions({ tabId, path: "sidepanel.html?tabId=…" })` und sofort `sidePanel.open()` – ohne `await` dazwischen, sonst verfällt die Nutzergeste (UI-01). Ein zweites `Ctrl+E` schließt das Panel (UI-03).
* `usePanel.ts` hält den Zustand in einem Reducer: Verbindungsstatus, Modelle, Sitzungen, Chatverlauf (Nutzer, Assistent, Werkzeuge, Terminal-Aktivität), offene Freigaben, Dialoge, Toasts, Auswahl/Bildschirmfoto. Beim Öffnen schickt es `hello` mit seiner `tabId`; der Service Worker antwortet mit Status, Modellen, Sitzungen und Tab-Kontext.
* `Markdown.tsx`: `marked` (GFM) → `DOMPurify` (Links mit `target="_blank" rel="noopener noreferrer"`). Syntaxhervorhebung (shiki), Formeln (KaTeX) und Diagramme (mermaid) werden erst geladen, wenn eine Antwort sie braucht.
* `components.tsx`: Statuszeile, Kopplungsformular, Starthilfe mit `host:port`, Warnung bei Nicht-Loopback-Bridge, Freigabedialog (per Tastatur bedienbar, `Escape` lehnt ab), Werkzeugzeilen mit Screenshot-Vorschau.
* Schließt sich das Panel des Haupt-Tabs während eines Laufs, stoppt der Service Worker den Lauf (SEC-13).

## Einstellungsseite und Richtlinien

`src/options/OptionsApp.tsx`, geöffnet als Tab. Abschnitte: *Verbindung* (Bridge-Host, -Port), *Berechtigungen* (Modus, Domainlisten, gespeicherte Freigaben), *Agent* (Gruppentitel und -farbe, Denktext anzeigen, Ton, GIF-Qualität, Request-Bodies mitschneiden, Debug-Log), *Kurzbefehle*, *Protokoll* (Ansicht, Filter, Export JSON/CSV), *Daten* (alles löschen).

* Felder, die eine Richtlinie festlegt, sind gesperrt und markiert.
* Der Bridge-Host wird beim Verlassen des Feldes oder mit Enter gespeichert; ungültige Eingaben fallen auf `127.0.0.1` zurück und zeigen einen Hinweis.
* Änderungen landen in `chrome.storage.local`; der Service Worker reagiert über `storage.onChanged`.

Richtlinien (EXT-05) sind in `public/managed-schema.json` beschrieben: `bridgeHost`, `bridgePort`, `blockedDomains`, `allowedDomains`, `alwaysAskDomains`, `permissionMode`, `javascriptToolEnabled`. Zum Ausprobieren unter Windows per Registry (`HKCU\Software\Policies\Google\Chrome\3rdparty\extensions\<id>\policy`), unter macOS per Profil, unter Linux per JSON in `/etc/opt/chrome/policies/managed/`.

**Neue Einstellung hinzufügen:** Feld und Standardwert in `Settings`/`DEFAULT_SETTINGS` (`src/common/storage.ts`), ggf. Richtlinie in `ManagedPolicy`, `getSettings()` und `managed-schema.json`, Bedienelement in `OptionsApp.tsx`, Texte in `strings.ts`, Unit-Test in `tests/unit/settings.test.ts`.

## Texte und Sprachen

Alle Oberflächentexte stehen zweisprachig in `src/common/strings.ts` (`{ en, de }`). Platzhalter heißen `$1`, `$2`. Der Prebuild-Schritt erzeugt daraus `public/_locales/{en,de}/messages.json`; die Oberfläche liest sie mit `chrome.i18n.getMessage()` (`src/common/i18n.ts`), sodass Chrome die Sprache des Browsers wählt (UI-01/NFA-12). Neue Schlüssel immer in beiden Sprachen anlegen; `tests/unit/i18n.test.ts` prüft, dass jeder verwendete Schlüssel in beiden Sprachen existiert und deutsche Texte nicht einfach englisch geblieben sind.

## Manifest, ID und CSP

* **ID:** Der öffentliche Schlüssel `EXTENSION_KEY` im Manifest legt die ID auf `omfoefeoobddgdfoichknkcidfoippih` fest (EXT-04). Nicht ändern, sonst verbindet sich keine Bridge mehr. Die Store-Fassung hat ohne `key` eine eigene ID, die in `STORE_EXTENSION_IDS` stehen muss.
* **Berechtigungen:** genau `activeTab`, `alarms`, `debugger`, `downloads`, `notifications`, `offscreen`, `scripting`, `sidePanel`, `storage`, `tabGroups`, `tabs`, `unlimitedStorage`, `webNavigation` und `host_permissions: <all_urls>`. Ein Unit-Test hält die Liste fest; jede neue Berechtigung braucht eine Begründung im Store.
* **CSP:** `script-src 'self'; object-src 'self'; connect-src 'self' http://*:*`. Kein entfernter Code, kein `unsafe-eval`. `http://*:*` ist die engste Form, die einen frei konfigurierbaren Bridge-Host (auch IPv6) erlaubt; welche Adresse kontaktiert wird, entscheidet der Code, und die Bridge verlangt zusätzlich Origin und Token (Begründung in [DECISIONS.md](../DECISIONS.md)). Folge: `fetch(data:)` ist verboten; Data-URLs werden von Hand dekodiert (`dataUrlToBlob`).
* **Tastenkürzel:** `toggle-side-panel` mit `Ctrl+E`/`Command+E`, änderbar unter `chrome://extensions/shortcuts`.

## Tests

| Test | Inhalt |
|---|---|
| `tests/unit/manifest.test.ts` | Manifest: Version, ID, Berechtigungen, CSP, Richtlinienschema; am Build: keine `web_accessible_resources`, keine entfernten Skripte, keine Telemetrie-Hosts |
| `tests/unit/permissions.test.ts` | `decide()` und Domainkategorien |
| `tests/unit/settings.test.ts` | `getSettings()`: Standardwerte, Host-Validierung, Vorrang der Richtlinie |
| `tests/unit/tree*.test.ts` | Zugänglichkeitsbaum mit jsdom, Snapshots |
| `tests/unit/keys.test.ts`, `scaling.test.ts`, `filter.test.ts`, `gif.test.ts`, `idb.test.ts`, `shortcuts.test.ts`, `domain.test.ts`, `i18n.test.ts` | einzelne Module |
| `tests/e2e/*.e2e.ts` | Playwright mit echtem Chromium und geladener Erweiterung gegen `FakePi` und die Fixture-Website |

E2E-Hilfen in `tests/e2e/helpers.ts`: `launch({ settings })` startet Chromium mit der Erweiterung aus `extension/dist`, die Fixture-Website und `FakePi`; `openPanel()`, `pairViaPanel()`, `autoDecide()` (beantwortet Freigaben automatisch) und `expectEventually()` erleichtern die Tests. Die Tests sind von der Sprache der Oberfläche unabhängig; Texte im Test deshalb als `/English|Deutsch/` formulieren oder über `data-testid` suchen.

## Fehlersuche

* **Service-Worker-Konsole:** `chrome://extensions` → Browser Agent → „Service Worker“. Mit der Einstellung *Debug-Log* erscheinen dort Werkzeugnamen und Auftrags-IDs (kein Seiteninhalt).
* **Panel-Konsole:** Rechtsklick ins Panel → „Untersuchen“.
* **„Getrennt“ im Panel:** Läuft die Bridge (`/browser`)? Stimmen Host und Port in den Einstellungen? Bridge-Log mit `debug` zeigt `Bad Host header` (Host nicht erlaubt) oder `Origin not allowed` (unbekannte Erweiterungs-ID).
* **„Kopplung nötig“ trotz Kopplung:** Die Bridge kennt das Token nicht mehr (andere Bridge, `revoke`, gelöschte Token-Datei) → neu koppeln.
* **Aktion „passiert nicht“:** Meist hat `preCheck` abgebrochen (Domain gewechselt, nicht freigegeben) oder der Tab gehört nicht zur Gruppe. Die Fehlermeldung steht im Werkzeugprotokoll des Panels und im Protokoll der Einstellungsseite.
* **Nach Codeänderungen ändert sich nichts:** `npm run build` und unter `chrome://extensions` „Neu laden“.
