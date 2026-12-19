# Migros für Claude

Ein privater Remote-MCP-Connector: Claude liest und ändert die Einkaufslisten der Migros-App,
zeigt aktuelle Aktionen und Cumulus-Daten. Er läuft auf Vercel und ist vom iPhone aus nutzbar,
ohne eingeschalteten Computer. **Er bestellt und bezahlt nie.**

Fork von [herp75/migros-mcp](https://github.com/herp75/migros-mcp). Nicht von Migros.

## So funktioniert es

Migros lässt Anmeldungen von Vercel aus nicht zu (Bot-Prüfung). Das wird nicht umgangen.
Mit dem Migros-Konto spricht deshalb nur das iPhone der Kontoinhaberin oder des Kontoinhabers:

```
Claude ──► Connector auf Vercel ──► Warteschlange (Upstash, verschlüsselt)
                                          ▲  │
                          neuer Stand     │  ▼  Änderungen
                                    Scriptable auf dem iPhone ──► Migros
```

- **Produkte, Aktionen, Filialen, Rezepte** liest der Connector direkt. Dafür braucht es kein Konto.
- **Listen und Cumulus** zeigt er im Stand des letzten Abgleichs (`syncedAt`).
- **Änderungen** warten, bis das Skript läuft: beim Öffnen der Migros-App oder von Hand.
  Nach 7 Tagen verfallen sie.

Das Migros-Passwort und die Migros-Anmeldung liegen nur im Schlüsselbund des iPhones.

## Setup Vercel

1. Projekt aus diesem Repository anlegen. Region ist Frankfurt (`fra1`, siehe `vercel.json`).
2. Upstash Redis mit dem Projekt verbinden (Vercel → Storage). Das setzt `KV_REST_API_URL` und
   `KV_REST_API_TOKEN`.
3. In Google Cloud einen OAuth-Client vom Typ «Webanwendung» anlegen, mit der Weiterleitungs-URI
   `https://<domain>/google/callback`.
4. Diese Variablen für «Production» eintragen und neu deployen:

| Variable | Inhalt |
|---|---|
| `PUBLIC_BASE_URL` | Adresse des Projekts, z. B. `https://<domain>`, ohne `/` am Schluss |
| `ALLOWED_EMAILS` | Erlaubte Google-Adressen, mit Komma getrennt. **Die erste gehört zum Migros-Konto** und darf als einzige ein iPhone koppeln |
| `GOOGLE_CLIENT_ID` | vom OAuth-Client |
| `GOOGLE_CLIENT_SECRET` | vom OAuth-Client, geheim |
| `AUTH_SECRET` | `openssl rand -base64 32`, geheim. Ein neuer Wert meldet alle ab, auch das iPhone |
| `SESSION_KEY` | `openssl rand -base64 32`, geheim, anderer Wert als `AUTH_SECRET`. Verschlüsselt alles in Redis (AES-256-GCM) |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | setzt Vercel beim Verbinden von Upstash. Ohne Vercel-Verbindung: `UPSTASH_REDIS_REST_URL` und `UPSTASH_REDIS_REST_TOKEN` |

5. In Claude unter Einstellungen → Connectors `https://<domain>/mcp` hinzufügen.

## iPhone einrichten

1. [Scriptable](https://scriptable.app) installieren.
2. Auf dem iPhone `https://<domain>/iphone` öffnen, mit der ersten Adresse aus `ALLOWED_EMAILS`
   anmelden und das Skript kopieren.
3. In Scriptable einsetzen, **Migros Sync** nennen, innert 15 Minuten starten und bei Migros anmelden.
4. In Kurzbefehle eine Automation anlegen: App «Migros» wird geöffnet → sofort ausführen →
   «Run Script» mit **Migros Sync**.

Läuft das Skript in der Automation, fragt es nie etwas. Braucht Migros ein Passwort oder einen Code,
kommt eine Mitteilung. Nach einer fehlgeschlagenen Anmeldung pausiert es zuerst 15 Minuten, nach
einer Sperre oder Bot-Prüfung 60 Minuten, danach jedes Mal doppelt so lange.

iPhone verloren: `AUTH_SECRET` ändern und das Migros-Passwort wechseln.

## Entwicklung

```
npm ci --ignore-scripts
npm run typecheck
npm test
```

`tests/sync.test.ts` führt das iPhone-Skript unverändert gegen den echten Server-Code und eine
nachgebaute Migros aus. Die Tests sprechen nie mit Migros.

Im Vercel-Log steht pro Werkzeug-Aufruf die angemeldete Adresse und der Name des Werkzeugs, nie der Inhalt.
