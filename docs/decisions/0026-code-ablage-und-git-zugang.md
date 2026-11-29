# ADR 0026: Code-Ablage, Einrichtung und Git-Zugang fuer Agents

Stand: 29.11.2026 · angenommen (Nutzerentscheidung vom 29.11.2026)

## Kontext

Jede App ist ein Repo (ADR 0012). `create_app` legt es ueber den
`RepositoryBackend` aus einer Vorlage an, `request_deploy` holt genau einen
Commit, das Review-Gate prueft ihn, Coolify baut aus Git-URL und SHA.
Version und SHA stehen im Register, `rollback` tauscht den Zeiger.

Drei Luecken:

1. **Auf dem Server ist GitHub Pflicht und unsichtbar.** Fehlen
   `GITHUB_TOKEN`, `GITHUB_OWNER` oder `GITHUB_TEMPLATE_REPO`, wirft der
   Start der Control Plane. Niemand sieht vorher, was fehlt.
2. **Es gibt kein Einrichten fuer Betreiber.** „Get started“ richtet sich an
   Nutzer (Plugin, Zugang, Verbinden). Was die Plattform selbst noch braucht,
   steht nirgends.
3. **Wer pusht?** Ein Agent braucht heute eigene Git-Zugangsdaten. Die liegen
   ausserhalb des Rechtemodells (CLAUDE.md, Grundsatz 4): Ein Widerruf von
   `write` auf die App erreicht GitHub nicht, und ein geteilter Token zeigt
   nicht, wer gepusht hat.

Dazu: Auf GitHub ist nicht zu sehen, welche Version live ist. Das weiss nur
das Register.

**Befund zu „ohne Git“:** Coolify baut aus einem Git-Repo
(`git_repository` im Adapter). Eine Ablage nur aus Schnappschuessen in der
Plattform traegt deshalb auf dem Server nicht, ohne den Build-Weg zu
aendern. Sie faellt als Option weg.

## Entscheidung

1. **Code-Ablage ist auf dem Server noetig, der Anbieter waehlbar.**
   Empfohlen ist GitHub. Die Alternative ohne fremden Anbieter ist Gitea auf
   dem eigenen Server (in Coolify als Dienst installierbar), als weiterer
   Adapter hinter `RepositoryBackend`. Gebaut wird jetzt nur GitHub; Gitea
   folgt, wenn jemand es braucht. Lokal bleibt der lokale Adapter.
2. **Fehlt die Ablage, startet die Plattform trotzdem.** Ohne vollstaendige
   GitHub-Env laeuft die Control Plane, und `create_app` und
   `request_deploy` antworten mit einem klaren Fehler („code storage is not
   connected“), statt dass der Start scheitert. Alles andere (Login, Rechte,
   Suche, bestehende Apps) arbeitet weiter.
3. **Einrichtungs-Status, zuerst als Tool.** `get_setup_status` liefert die
   Punkte mit Zustand `done`, `missing` oder `optional`, je mit einem Satz,
   was fehlt und wo man es eintraegt: Code-Ablage (empfohlen: GitHub),
   Schreibzugang fuer Agents (GitHub App), Modell-Anbieter (optional),
   Scanner gitleaks und semgrep. Fuer Betreiber zeigt Home dieselbe Liste,
   solange etwas offen ist. Werte von Secrets erscheinen nie, nur ob sie
   gesetzt sind.
4. **Secrets nur in Env oder Coolify.** Die Einrichtung erklaert, welche
   Variablen noetig sind. Sie nimmt keine Secrets entgegen und speichert
   keine. GitHubs Manifest-Ablauf (ein Klick, Schluessel kommen an die
   Plattform zurueck) braeuchte Secrets in der Datenbank; das waere ein
   eigenes ADR.
5. **Git-Zugang fuer Agents ueber die Plattform.**
   - Eine GitHub App der Organisation; App-Id, Installations-Id und privater
     Schluessel liegen nur in der Env der Control Plane.
   - `RepositoryBackend` bekommt `issueWriteAccess(gitUrl)`: ein Token nur
     fuer dieses Repo, nur `contents: write`, hoechstens 60 Minuten. Das Wort
     GitHub bleibt im Adapter.
   - Die Domaene stellt nur aus, wenn der Aufrufer `write` auf die App hat,
     und schreibt einen Audit-Eintrag ohne Token. Ausgestellte Tokens merkt
     sie sich und widerruft sie beim Entzug der Freigabe und beim
     Abschalten des Agents aktiv. Weil der Widerruf beim Anbieter das Token
     selbst braucht, liegt es versiegelt in der Datenbank (AES-256-GCM,
     Schluessel aus `OPENAPPS_AUTH_MASTER_SECRET`, Migration 0026) und wird
     nach Widerruf oder Ablauf geloescht. Das ist die einzige Ausnahme von
     Punkt 4: ein Token, das die Plattform selbst ausgestellt hat, hoechstens
     eine Stunde, nie ein Secret von aussen.
   - `get_repo_access` braucht `write` auf die App und ist in Laeufen der
     Plattform-Agents gesperrt; Pushen ist Sache des eigenen Assistenten.
   - **Der Token geht nicht durch das Modell.** Die API
     `POST /api/git/credentials` gibt ihn nur an einen Git Credential Helper
     aus, den das Plugin mitbringt; Git fragt ihn beim Push selbst. Das
     MCP-Tool `get_repo_access` liefert Clone-URL, Branch und die Zeile zum
     Einrichten des Helpers, nie den Token.
6. **Tag beim Live-Gang.** Geht eine Version live, setzt die Plattform mit
   ihrem eigenen Zugang den Tag `v<version>` auf den SHA (auch bei
   `degraded`, denn die Version laeuft). Tags sind unveraenderlich: Steht
   der Tag schon auf einem anderen Commit, bleibt er, und das Audit-Log
   vermerkt es. Scheitert das Setzen, bleibt der Deploy live; der Fehler
   landet im Audit-Log.

## Folgen

- Betreiber sehen nach dem ersten Start, was fehlt, statt einen
  Startfehler zu lesen.
- Pushen ist an dieselbe Freigabe gebunden wie Deployen; ein Widerruf wirkt
  auch auf Git.
- Neue Env-Variablen fuer die GitHub App, dokumentiert im Betriebs-README.
- Das Review-Gate bleibt die Schranke: Gepusht heisst nicht live.
- Gitea ist vorgesehen, aber nicht gebaut. Ob Gitea kurzlebige Tokens pro
  Repo kann, ist ungeprueft; das klaert das Gitea-ADR.

## Alternativen

- **Schnappschuesse ohne Git:** traegt nicht, Coolify baut aus Git (siehe
  Befund).
- **Deploy-Keys pro Repo:** dauerhaft, ausserhalb des Rechtemodells.
- **Ein Organisations-Token fuer alle Agents:** zu maechtig, keine
  Zuordnung.
- **Token als Antwort eines MCP-Tools:** landet im Kontext des Modells.
- **Plattform als eigener Git-Server:** volle Kontrolle, aber deutlich mehr
  Arbeit, und Coolify holt ohnehin aus einem Git-Anbieter.
