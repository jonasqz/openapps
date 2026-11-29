#!/bin/sh
# Laeuft genau einmal, beim ersten Start mit leerem Volume, nach 10-owner.sh
# und 20-vector.sh.
#
# Der Superuser darf sich nur noch ueber den lokalen Socket im Container
# anmelden (`docker exec … psql -U postgres`, `openapps-vector`). Ueber TCP
# wird er abgewiesen, egal mit welchem Passwort: Postgres haengt im
# Coolify-Netz, das alle Apps teilen, und eine App mit dem Passwort des
# Superusers stuende sonst ueber jeder Rolle und jedem Schema.
#
# Die Zeilen kommen **vor** die Zeile `host all all all scram-sha-256`, die das
# Image beim initdb anhaengt; pg_hba.conf gilt von oben nach unten, die erste
# passende Zeile entscheidet. Die Rolle der Control Plane und die App-Rollen
# melden sich weiter per Passwort ueber TCP an.
#
# Wirksam wird die Datei beim Neustart, mit dem der Entrypoint nach den
# Init-Skripten den eigentlichen Server startet. Fuer ein bestehendes Volume:
# infra/betrieb/README.md, Abschnitt "Postgres superuser".
set -eu

hba="$PGDATA/pg_hba.conf"
superuser="${POSTGRES_USER:-postgres}"

if grep -q '^# openapps: superuser local only' "$hba"; then
  exit 0
fi

tmp="$(mktemp)"
{
  echo '# openapps: superuser local only (30-superuser-local.sh)'
  echo "host    all             ${superuser}        0.0.0.0/0               reject"
  echo "host    all             ${superuser}        ::/0                    reject"
  cat "$hba"
} >"$tmp"
# Ueberschreiben statt verschieben: Besitzer und Rechte der Datei bleiben.
cat "$tmp" >"$hba"
rm -f "$tmp"
