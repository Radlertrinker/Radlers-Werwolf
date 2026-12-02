# Radlers Werwolf

Werwolf (Mafia) für Treffen vor Ort mit 8–20 Spielern (technisch ab 5). Alle sitzen zusammen und jeder hat sein eigenes Handy. Die App ersetzt die Rollenkarten und hilft dem Spielleiter. Gespielt wird klassisch am Tisch.

- **Spieler:** Die Rolle mit Bild, Beschreibung und Fähigkeit ist verdeckt und nur beim Gedrückthalten sichtbar. Verliebte sehen ihren Partner, Werwölfe ihr Rudel. Wer ausgeschieden ist, bekommt einen Hinweis. Nachts gibt es am Handy nichts zu tun.
- **Spielleiter:** Er sieht alle Rollen und hat einen Nachtablauf mit Ansagetexten zum Vorlesen. Dort trägt er das Opfer der Werwölfe, die Tränke der Hexe (je einmal im Spiel) und das Liebespaar von Amor ein. Für den Seher zeigt er eine Rolle groß an. Am Tag trägt er das Ergebnis der Abstimmung ein. Danach kommt bei Bedarf der Schuss des Jägers. Die App prüft automatisch, ob eine Seite gewonnen hat, und führt ein Protokoll.
- **Design:** eine abgedunkelte Variante des Radler-Designs (Dito, Spion) mit schwarzem Hintergrund und gedimmten Farben. Es gibt keinen Ton und keine Vibration.

## Rollen

Standard (`rollen.json`): Werwolf, Dorfbewohner, Amor, Seher, Hexe, Spiegelmädchen, Jäger sowie **Der Betrunkene** als Platzhalter für das Radler-Thema.

Jede Rolle hat diese Felder:

| Feld | Werte |
|---|---|
| `name`, `beschreibung`, `faehigkeit`, `ansage` | Texte (Ansage = Vorlesetext für den Spielleiter) |
| `icon` | wolf, dorf, amor, seher, hexe, jaeger, maedchen, krug, brezel, fass, flasche, krone, schild, mond, schluessel, maske, blume, totenkopf, stern, auge |
| `seite` | `dorf`, `woelfe`, `allein` (Einzelgänger, gewinnt als Letzter) |
| `wann` | `erste` Nacht, `jede` Nacht, beim `tod`, am `tag`, `keine` (passiv) |
| `aktion` | `keine`, `ziel` (Person wählen, kann ausscheiden), `zeigen` (Rolle zeigen); intern zusätzlich `opfer`, `zwei`, `traenke` |
| `reihenfolge` | Position in der Nacht (Amor 10, Seher 20, Werwölfe 30, Hexe 40) |
| `gruppe` | `standard`, `radler` (🍺 Bier-Rollen), `eigen` |

**Eigene Rollen** legt der Spielleiter in der Lobby unter **★ Eigene Rollen …** an. Sie erscheinen automatisch im Nachtablauf (bei `erste`/`jede`) oder nach dem Tod (bei `tod`). Gespeichert werden sie in `data/eigene-rollen.json` auf dem Server. **Auf Render Free gehen sie beim Neustart verloren.** Fertige Rollen trägst du deshalb auch in `rollen.json` ein, so wie die kommenden Radler-Rollen.

## Empfehlung und Regeln

- Werwölfe: 2 bei 8–11 Spielern, 3 bei 12–15, 4 bei 16–20 (darunter 1). Dazu kommen Seher, Hexe und Jäger, ab 7 Spielern Amor und ab 10 Spielern das Spiegelmädchen. Dorfbewohner füllen auf. Unter „Selbst wählen“ ist alles änderbar.
- Sonderregeln (in der Lobby umschaltbar):
  - gemischtes Liebespaar gewinnt zu zweit ✓
  - Jäger schießt auch bei Gift ✓
  - Hexe darf sich selbst heilen ✓
  - Spiegelmädchen kann erwischt werden ✗
  - Rolle beim Tod aufdecken ✓
- Verliebte sterben immer gemeinsam.
- Der Spielleiter erzählt standardmäßig nur. „Spielt mit“ ist für lockere Runden gedacht: Er bekommt dann eine Rolle, sieht aber trotzdem alle anderen.
- Sieg: Das **Dorf** gewinnt, wenn keine Werwölfe (und Einzelgänger) mehr leben. Die **Werwölfe** gewinnen, wenn nur noch Werwölfe leben. Ein **gemischtes Liebespaar** gewinnt, wenn es allein übrig ist. Ein **Einzelgänger** gewinnt, wenn er als Letzter übrig ist.

## Später: Modus ohne Spielleiter

Der Code ist darauf vorbereitet (siehe Kommentar oben in `server.js`):
- `settings.modus` ist bereits vorhanden.
- Jede Rolle beschreibt ihre Nachtaktion als Typ (`aktion`).
- Die Spiellogik (`resolveNight`, `kill`, `checkWin`) ist von der Eingabe getrennt.

Ein Erzähler-Gerät und Aktionen über die Spieler-Handys lassen sich deshalb ergänzen, ohne den Spielleiter-Modus umzubauen.

## Dateien

```
server.js          Spiellogik + Webserver
rollen.json        Standardrollen (und künftige Radler-Rollen)
public/index.html  komplettes Frontend (HTML/CSS/JS, Rollenbilder als SVG)
data/              eigene Rollen (automatisch, nicht im Git)
```

## Umgebungsvariablen

| Variable    | Pflicht | Bedeutung |
|-------------|---------|-----------|
| `HOST_PIN`  | ja      | Spielleiter-PIN zum Erstellen von Spielen |
| `PORT`      | –       | Standard 3000, setzt Render automatisch |
| `MAX_ROOMS` | –       | maximale Anzahl gleichzeitiger Räume (Standard 20) |
| `DATA_DIR`  | –       | Ordner für eigene Rollen (Standard `./data`) |
| `HUB_URL`   | –       | wird nicht mehr verwendet: Der 🏠-Knopf zeigt fest auf https://radlertrinker.github.io/Radlers-Bierkasten/ |

## Starten

```bash
npm install
HOST_PIN=1234 npm start     # dann http://localhost:3000 öffnen
```

Auf Render wird es wie Dito eingerichtet: Web Service, Region Frankfurt, Build `npm install`, Start `npm start`, Instance Type Free, `HOST_PIN` setzen, Health Check `/healthz`.

## Testcheckliste

- [ ] Raum erstellen, 8 Handys per QR-Code beitreten, die Empfehlung zeigt 2 Werwölfe.
- [ ] Rollen verteilen: Jede Rolle ist nur beim Gedrückthalten sichtbar. Werwölfe sehen ihr Rudel.
- [ ] Nacht: Amor wählt zwei Verliebte (sie sehen es auf ihrer Karte), der Seher bekommt eine Rolle groß gezeigt, die Werwölfe wählen ein Opfer, die Hexe heilt bzw. vergiftet (jeder Trank nur einmal).
- [ ] Morgen: Die Toten werden angesagt, ein verliebter Partner stirbt mit, der Jäger darf schießen.
- [ ] Tag: Abstimmungsergebnis eintragen, danach die Siegprüfung.
- [ ] Spielleiter-Handy sperren und wieder öffnen: Er ist wieder im Ablauf.
