-- 0028_audit_log_unveraenderlich.sql — Audit-Log: Index fuer die Liste und
-- append-only in der Datenbank, nicht nur im Code.
--
-- 0004 sagt "append-only; es gibt absichtlich kein UPDATE und kein DELETE im
-- Code". Das galt nur fuer den Code. Wer mit der Rolle der Control Plane
-- verbunden ist (oder einen Fehler in ihr ausnutzt), konnte Eintraege
-- aendern oder loeschen. Jetzt lehnt ein Trigger UPDATE und DELETE ab, ein
-- zweiter TRUNCATE.
--
-- Ein Aufraeumen alter Eintraege (Aufbewahrungsfrist) gibt es heute nicht.
-- Kommt es, braucht es eine eigene Migration, die diese Regel bewusst und
-- sichtbar lockert — etwa ueber eine eigene Funktion —, statt den Trigger
-- im Betrieb abzuschalten.
--
-- Grenze: Die Eigentuemerin der Tabelle kann den Trigger mit ALTER TABLE
-- abschalten. Das ist dann eine Schema-Aenderung, keine stille Korrektur, und
-- ohne neue Migration nicht vorgesehen.

-- `list` sortiert nach (occurred_at DESC, id DESC) ueber alle Eintraege; die
-- Indizes aus 0004 beginnen alle mit einer anderen Spalte.
CREATE INDEX audit_log_occurred_idx ON audit_log (occurred_at DESC, id DESC);

CREATE OR REPLACE FUNCTION audit_log_append_only() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION USING
    ERRCODE = 'insufficient_privilege',
    MESSAGE = format('audit_log is append-only: %s is not allowed', TG_OP);
END;
$$;

REVOKE ALL ON FUNCTION audit_log_append_only() FROM PUBLIC;

CREATE TRIGGER audit_log_no_update_delete
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();

CREATE TRIGGER audit_log_no_truncate
  BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_append_only();
