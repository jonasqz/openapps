-- 0027_app_rollen_haerten.sql — App-Rollen haerten (Audit der Persistenz).
--
-- Vier Befunde an den Funktionen aus 0013, die hier mit CREATE OR REPLACE
-- ersetzt werden (0013 bleibt unveraendert, CLAUDE.md):
--
--  1. USAGE blieb nach dem letzten Widerruf stehen. `app_select_grant`
--     entzog beim Widerruf nur SELECT; USAGE auf das fremde Schema blieb fuer
--     immer. Allein wertlos, aber es laesst die Rolle Namen und Typen im
--     Schema aufloesen. Jetzt: Hat die Rolle danach kein SELECT mehr auf ein
--     Objekt im Schema, wird auch USAGE entzogen.
--     Dazu: Ein Widerruf scheiterte, wenn die App ihr Objekt oder ihr Schema
--     inzwischen geloescht hatte ("Objekt gibt es nicht"). Dann gibt es kein
--     Recht mehr, das zurueckzunehmen waere; der Widerruf muss gelingen,
--     sonst bleibt die Freigabe-Zeile fuer immer aktiv.
--  2. Funktionen, die eine App anlegt, waren fuer PUBLIC ausfuehrbar (der
--     Default von Postgres). Jetzt: `ALTER DEFAULT PRIVILEGES` der App-Rolle
--     nimmt PUBLIC das EXECUTE auf kuenftige Funktionen. Bestehende
--     Funktionen bleiben, wie sie sind (siehe Folgen im Bericht).
--  3. Keine Grenzen pro Rolle. Eine App mit einem Verbindungsleck oder einer
--     haengenden Transaktion konnte die Datenbank fuer alle blockieren.
--     Jetzt: CONNECTION LIMIT, statement_timeout und
--     idle_in_transaction_session_timeout. Die Werte sind Defaults der Rolle;
--     eine App kann sie fuer ihre Sitzung selbst setzen (etwa fuer eine
--     lange Migration: `SET statement_timeout = 0`), die Verbindungsgrenze
--     nicht.
--  4. `REVOKE ALL ON SCHEMA public FROM <rolle>` war wirkungslos: Die Rolle
--     hatte nie ein eigenes Recht auf public, sie bekam es ueber PUBLIC. Die
--     Zeile entfaellt; stattdessen nimmt diese Migration PUBLIC einmal alle
--     Rechte auf public. Die Control Plane braucht das nicht: Ihre Rolle ist
--     Eigentuemerin der Datenbank und damit Mitglied von pg_database_owner,
--     dem public ab Postgres 15 gehoert. Better Auth liegt in
--     `control_plane`, pgvector in `extensions`.
--
-- Laeuft mit den Rechten des Aufrufers (kein SECURITY DEFINER), wie 0013.
-- Keine Rolle bekommt SUPERUSER oder BYPASSRLS.

-- Grenzen und Default-Rechte einer App-Rolle. Eine Stelle fuer beides, damit
-- Provisioning und die Nachruestung unten dieselben Werte setzen.
CREATE OR REPLACE FUNCTION app_role_harden(p_role_name text) RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  IF p_role_name !~ '^app_[a-z0-9_]+$' THEN
    RAISE EXCEPTION 'ungueltiger Rollen-Name: %', p_role_name;
  END IF;

  -- 20 Verbindungen: zwei Instanzen mit einem Pool von je 10 (Default von
  -- `pg`) waehrend eines Rolling Deploys. Mehr braucht keine App in v1.
  EXECUTE format('ALTER ROLE %I CONNECTION LIMIT 20', p_role_name);
  EXECUTE format('ALTER ROLE %I SET statement_timeout = %L', p_role_name, '60s');
  EXECUTE format('ALTER ROLE %I SET idle_in_transaction_session_timeout = %L', p_role_name, '60s');

  -- Default-Rechte gelten fuer Objekte, die die Rolle selbst anlegt; also
  -- als diese Rolle setzen. Ohne `IN SCHEMA`: Pro Schema lassen sich
  -- Default-Rechte nur ergaenzen, nicht entziehen. SET LOCAL endet spaetestens
  -- mit der Transaktion; RESET ROLE stellt den Aufrufer schon vorher her.
  EXECUTE format('SET LOCAL ROLE %I', p_role_name);
  ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
  RESET ROLE;
END;
$$;

REVOKE ALL ON FUNCTION app_role_harden(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION provision_app_schema(
  p_schema_name text,
  p_role_name   text,
  p_password    text
) RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  IF p_schema_name !~ '^app_[a-z0-9_]+$' THEN
    RAISE EXCEPTION 'ungueltiger Schema-Name: %', p_schema_name;
  END IF;
  IF p_role_name !~ '^app_[a-z0-9_]+$' THEN
    RAISE EXCEPTION 'ungueltiger Rollen-Name: %', p_role_name;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = p_role_name) THEN
    -- Unveraendert aus 0013.
    EXECUTE format(
      'CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION',
      p_role_name, p_password
    );
  ELSE
    -- Unveraendert aus 0013: setzen, was die Control Plane setzen darf, den
    -- Rest pruefen.
    IF EXISTS (
      SELECT 1 FROM pg_roles
      WHERE rolname = p_role_name AND (rolsuper OR rolbypassrls OR rolreplication OR rolcreatedb)
    ) THEN
      RAISE EXCEPTION 'Rolle % hat SUPERUSER, BYPASSRLS, REPLICATION oder CREATEDB — Abbruch', p_role_name;
    END IF;
    EXECUTE format(
      'ALTER ROLE %I LOGIN PASSWORD %L NOCREATEROLE NOINHERIT',
      p_role_name, p_password
    );
  END IF;

  IF current_setting('server_version_num')::int >= 160000 THEN
    EXECUTE format('GRANT %I TO %I WITH INHERIT FALSE, SET TRUE', p_role_name, current_user);
  ELSE
    EXECUTE format('GRANT %I TO %I', p_role_name, current_user);
  END IF;

  EXECUTE format('CREATE SCHEMA IF NOT EXISTS %I AUTHORIZATION %I', p_schema_name, p_role_name);

  -- Kein `REVOKE ALL ON SCHEMA public FROM <rolle>` mehr (Befund 4 oben).
  EXECUTE format('ALTER ROLE %I SET search_path = %I', p_role_name, p_schema_name);

  -- Neu: Grenzen und Default-Rechte, bei jedem Deploy. So bekommt auch eine
  -- Rolle, die vor dieser Migration entstand, sie spaetestens beim
  -- naechsten Deploy.
  PERFORM app_role_harden(p_role_name);
END;
$$;

REVOKE ALL ON FUNCTION provision_app_schema(text, text, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app_select_grant(
  p_schema_name text,
  p_object_name text,
  p_grantee     text,
  p_direction   text
) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_owner text;
  v_object_owner text;
BEGIN
  IF p_schema_name !~ '^app_[a-z0-9_]+$' THEN
    RAISE EXCEPTION 'ungueltiger Schema-Name: %', p_schema_name;
  END IF;
  IF p_grantee !~ '^app_[a-z0-9_]+$' THEN
    RAISE EXCEPTION 'ungueltige empfangende Rolle: %', p_grantee;
  END IF;
  IF p_object_name !~ '^[a-z_][a-z0-9_]*$' THEN
    RAISE EXCEPTION 'ungueltiger Objekt-Name: %', p_object_name;
  END IF;
  IF p_direction NOT IN ('grant', 'revoke') THEN
    RAISE EXCEPTION 'ungueltige Richtung: %', p_direction;
  END IF;

  SELECT r.rolname INTO v_owner
  FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner
  WHERE n.nspname = p_schema_name;
  IF v_owner IS NULL THEN
    -- Neu: Ohne Schema gibt es kein Recht mehr darauf; ein Widerruf ist
    -- damit schon erfuellt.
    IF p_direction = 'revoke' THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'Schema % gibt es nicht', p_schema_name;
  END IF;
  IF v_owner !~ '^app_[a-z0-9_]+$' THEN
    RAISE EXCEPTION 'Schema % gehoert keiner App-Rolle', p_schema_name;
  END IF;

  SELECT r.rolname INTO v_object_owner
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_roles r ON r.oid = c.relowner
  WHERE n.nspname = p_schema_name AND c.relname = p_object_name;
  IF v_object_owner IS NULL AND p_direction = 'grant' THEN
    RAISE EXCEPTION 'Objekt %.% gibt es nicht', p_schema_name, p_object_name;
  END IF;
  IF v_object_owner IS NOT NULL AND v_object_owner <> v_owner THEN
    RAISE EXCEPTION 'Objekt %.% gehoert nicht der Rolle des Schemas', p_schema_name, p_object_name;
  END IF;

  EXECUTE format('SET LOCAL ROLE %I', v_owner);
  IF p_direction = 'grant' THEN
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', p_schema_name, p_grantee);
    EXECUTE format('GRANT SELECT ON %I.%I TO %I', p_schema_name, p_object_name, p_grantee);
  ELSE
    -- Ein geloeschtes Objekt hat seine Rechte mitgenommen.
    IF v_object_owner IS NOT NULL THEN
      EXECUTE format('REVOKE SELECT ON %I.%I FROM %I', p_schema_name, p_object_name, p_grantee);
    END IF;
    -- Neu: USAGE nur, solange noch ein Objekt im Schema lesbar ist. Gezaehlt
    -- wird auch ein Recht auf einzelne Spalten, damit eine von Hand
    -- erteilte Spaltenfreigabe nicht stillschweigend unbrauchbar wird.
    IF NOT EXISTS (
      SELECT 1
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = p_schema_name
         AND c.relkind IN ('r', 'v', 'm', 'p', 'f')
         AND has_any_column_privilege(p_grantee, c.oid, 'SELECT')
    ) THEN
      EXECUTE format('REVOKE USAGE ON SCHEMA %I FROM %I', p_schema_name, p_grantee);
    END IF;
  END IF;
  RESET ROLE;
END;
$$;

REVOKE ALL ON FUNCTION app_select_grant(text, text, text, text) FROM PUBLIC;

-- Befund 4: PUBLIC verliert alle Rechte auf public. Nur, wenn die Control
-- Plane das darf (Mitglied der Eigentuemer-Rolle von public); sonst bliebe es
-- eine WARNING ohne Wirkung, und die Migration meldet das, statt zu scheitern
-- — die App-Rollen hatten ab Postgres 15 ohnehin nur USAGE, kein CREATE.
DO $$
DECLARE
  v_public_owner oid;
BEGIN
  SELECT nspowner INTO v_public_owner FROM pg_namespace WHERE nspname = 'public';
  IF v_public_owner IS NULL THEN
    RETURN;
  END IF;
  IF pg_has_role(current_user, v_public_owner, 'USAGE') THEN
    REVOKE ALL ON SCHEMA public FROM PUBLIC;
  ELSE
    RAISE NOTICE 'schema public gehoert nicht der Control Plane; PUBLIC behaelt seine Rechte darauf';
  END IF;
END;
$$;

-- Nachruesten fuer bestehende App-Rollen. Jede Rolle einzeln und fehlertolerant:
-- Eine Rolle, die die Control Plane nicht (mehr) verwalten kann, etwa ohne
-- die Mitgliedschaft aus 0013, bekommt die Grenzen beim naechsten Deploy und
-- haelt die Migration nicht auf.
DO $$
DECLARE
  v_role text;
BEGIN
  FOR v_role IN
    SELECT a.db_role FROM apps a JOIN pg_roles r ON r.rolname = a.db_role ORDER BY a.db_role
  LOOP
    BEGIN
      PERFORM app_role_harden(v_role);
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'Rolle % nicht nachgeruestet (%): beim naechsten Deploy', v_role, SQLERRM;
    END;
  END LOOP;
END;
$$;
