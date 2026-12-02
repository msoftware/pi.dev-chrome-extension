# pi-browser-host

Der Host startet eine pi-Sitzung **ohne Terminal-Oberfläche** über das pi-SDK und lädt dabei dieselbe Bridge wie `pi -e`. Das Seitenpanel der Erweiterung ist dann die einzige Oberfläche (Panel-geführter Modus, API-02). Übersicht und Protokoll: [README.md](README.md), Bridge: [bridge.md](bridge.md).

| Datei (`packages/host/`) | Aufgabe |
|---|---|
| `src/host.ts` | `startHost(options)`: Bridge einbetten, pi-Runtime erzeugen, Sitzungswechsel |
| `src/cli.ts` | Kommandozeile `pi-browser-host` |
| `bin/pi-browser-host.mjs` | Startskript im Monorepo: lädt `src/cli.ts` per jiti (wie pi seine Extensions lädt) |

---

## Kommandozeile

```bash
node packages/host/bin/pi-browser-host.mjs [Optionen]     # im Monorepo
pi-browser-host [Optionen]                                # nach npm i -g pi-browser-host
```

| Option | Bedeutung |
|---|---|
| `--cwd <dir>` | Arbeitsverzeichnis der pi-Sitzung (Standard: aktuelles Verzeichnis) |
| `--browser-port <port>` | Port der Bridge |
| `--browser-host <adresse>` | Bind-Adresse der Bridge (Standard `127.0.0.1`; alles andere ist unverschlüsseltes HTTP) |
| `--provider <p> --model <m>` | Modell beim Start; wird es nicht gefunden, nimmt pi sein Standardmodell |
| `-e`, `--extension <datei>` | weitere pi-Extensions laden (mehrfach möglich) |
| `--no-session` | Sitzungen nur im Speicher halten |
| `-h`, `--help` | Hilfe |

Beim Start druckt der Host einen Kopplungscode, falls noch kein Browser gekoppelt ist. `Ctrl+C` bzw. `SIGTERM` beendet ihn sauber (`dispose()`).

Die Bridge-Konfiguration aus `~/.pi/agent/browser-bridge.json` gilt unverändert; Flags haben Vorrang.

## API: `startHost(options)`

```ts
import { startHost } from "./packages/host/src/host";   // im Monorepo; das npm-Paket exportiert nur die CLI

const host = await startHost({ cwd: "/pfad/zum/projekt", port: 47823, host: "127.0.0.1" });
// … läuft, bis:
await host.dispose();
```

| Option | Bedeutung |
|---|---|
| `cwd` | Arbeitsverzeichnis (Pflicht) |
| `port`, `host` | werden als Flag-Werte `browser-port`/`browser-host` an die Bridge gereicht |
| `provider`, `model` | Startmodell |
| `extensions` | zusätzliche Extension-Dateien |
| `persistSessions` | `false` → `SessionManager.inMemory()`, sonst Sitzungsdateien wie bei pi |
| `log` | Ausgabe für Meldungen (Standard `console.log`) |

Rückgabe: `{ runtime, dispose() }`. `runtime` ist die `AgentSessionRuntime` des SDK, z. B. für Tests.

## Wie die Bridge eingebettet ist

`startHost` ruft `createBridgeExtension()` mit drei Optionen auf (siehe [bridge.md → Einbindung](bridge.md#einbindung-in-pi)):

* **`controller.newSession()`** – erst dadurch funktioniert „Neue Sitzung“ im Panel (`POST /v1/sessions`). Im Terminal-Modus antwortet die Bridge dort mit `409`.
* **`onNotify`** – Meldungen der Bridge (Kopplungscode, Fehler, Konfigurationswarnungen) gehen an `log` statt an eine Terminal-Oberfläche. Deshalb setzt die Bridge im Host-Modus auch keine Statuszeile.
* **`pairOnStart: "if-unpaired"`** – es gibt kein `/browser pair` zum Eintippen, also erzeugt die Bridge beim Start selbst einen Code, solange kein Browser gekoppelt ist.

Die Runtime entsteht über `createAgentSessionRuntime()` mit einer Factory, die bei jedem Sitzungswechsel neue Services anlegt:

1. `createAgentSessionServices({ cwd, extensionFlagValues, resourceLoaderOptions })` mit der Bridge als `extensionFactories`-Eintrag und den zusätzlichen Extension-Pfaden.
2. Optional das Startmodell über `services.modelRuntime.getModel(provider, model)`.
3. `createAgentSessionFromServices(...)`.

Danach löst `runtime.session.bindExtensions({})` das Ereignis `session_start` aus – erst jetzt startet die Bridge ihren Server.

## Sitzungswechsel aus dem Panel

Die Anfrage `POST /v1/sessions` kommt über die Bridge der *alten* Sitzung herein. Würde der Host sofort wechseln, würde er den Server abbauen, der gerade antworten soll. Darum:

1. `newSession()` antwortet sofort mit `{ id: "new" }` und plant den Wechsel 50 ms später ein.
2. `runtime.newSession()` beendet die alte Sitzung (`session_shutdown` → Server stoppt) und legt die neue an.
3. `bindExtensions({})` löst `session_start` aus; die Bridge startet wieder auf demselben Port und sendet `hello` mit der neuen Sitzungs-ID.
4. Die Erweiterung verbindet sich mit ihrem normalen Backoff neu und übernimmt die neue Sitzung. Der Token bleibt gültig, weil `TokenStore` die Geräte in der Datei hält.

Ein zweiter Wechsel, während der erste läuft, wird mit „A new session is already being created“ abgelehnt.

## Veröffentlichtes Paket

`npm run build:npm` bündelt `src/cli.ts` mitsamt Bridge und `shared` in `release/npm/pi-browser-host/dist/cli.js` (mit Shebang, ausführbar). `@earendil-works/pi-coding-agent` bleibt `peerDependency`, `typebox` ist echte Abhängigkeit. Die Bridge muss für den Host also nicht separat installiert werden; eine neue Bridge-Version erreicht Host-Nutzer erst mit einer neuen Host-Version.

Im Monorepo dagegen hängt `packages/host` per Workspace an `pi-browser-bridge` und lädt beide aus den TypeScript-Quellen.

## Tests

* `tests/e2e/real-pi.e2e.ts` mit `tests/e2e/real-pi.ts` prüft die echte Kette mit einem skriptgesteuerten Modell (`tests/e2e/fixtures/fake-llm.ts`), einmal mit pi im RPC-Modus und einmal über `packages/host/bin/pi-browser-host.mjs`. Der Test wartet auf die Ausgabe `pi-browser-host ready` – wer diese Meldung ändert, muss den Test anpassen.
* `tests/e2e/acceptance.real.e2e.ts` (nur mit `PI_ACCEPTANCE=1`) läuft gegen ein echtes Modell; Anbieter über `PI_PROVIDER`/`PI_MODEL`.

## Typische Erweiterungen

* **Eigene Werkzeuge neben der Bridge:** als pi-Extension schreiben und mit `-e` laden.
* **Anderes Sitzungsverhalten:** `persistSessions`, `cwd` oder eine eigene Factory in einem Fork von `startHost`.
* **Mehrere Hosts gleichzeitig:** je Host einen eigenen Port (`--browser-port`). Die Erweiterung verbindet sich immer nur mit einer Adresse (Einstellungen → Bridge-Host/-Port).
