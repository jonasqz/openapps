-- 0026_git_credentials.sql — ausgestellte Git-Zugaenge fuer Agents (ADR 0026, 5).
--
-- `POST /api/git/credentials` stellt einem Agent mit `write` auf eine App
-- einen kurzlebigen Schreibzugang nur fuer ihr Repo aus (hoechstens
-- 60 Minuten). Die Plattform merkt sich jeden, damit der Widerruf der
-- Freigabe ihn beim Anbieter aktiv widerrufen kann
-- (src/domain/repo-access.ts).
--
-- **Das Token steht nur versiegelt hier** (`sealed_token`, AES-256-GCM mit
-- einem Schluessel aus OPENAPPS_AUTH_MASTER_SECRET), weil der Widerruf beim
-- Anbieter das Token selbst braucht. Nach Widerruf oder Ablauf wird es
-- geloescht; die Zeile bleibt als Nachweis. Gefunden wird ein Zugang ueber
-- `token_hash` (SHA-256), nie ueber das Token.
--
-- Keine neue Rolle, kein BYPASSRLS: Die Tabelle gehoert wie alle anderen der
-- Rolle der Control Plane.
--
-- 0001 bis 0025 bleiben unveraendert.

CREATE TABLE git_credentials (
  id            uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id        uuid         NOT NULL REFERENCES apps (id),
  holder_kind   grant_subject_kind NOT NULL,
  holder_id     text         NOT NULL CHECK (length(holder_id) BETWEEN 1 AND 320),
  token_hash    text         NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  sealed_token  text         CHECK (sealed_token IS NULL OR length(sealed_token) BETWEEN 1 AND 4096),
  issued_at     timestamptz  NOT NULL DEFAULT now(),
  expires_at    timestamptz  NOT NULL,
  revoked_at    timestamptz,
  -- Hoechstens 60 Minuten, wie im ADR; eine Minute Spiel fuer die Uhr.
  CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '61 minutes'),
  -- Ein widerrufener Zugang traegt kein Token mehr.
  CHECK (revoked_at IS NULL OR sealed_token IS NULL)
);

-- Die offenen Zugaenge einer App und eines Halters, beim Widerruf.
CREATE INDEX git_credentials_open_app_idx ON git_credentials (app_id, expires_at)
  WHERE revoked_at IS NULL;
CREATE INDEX git_credentials_open_holder_idx
  ON git_credentials (holder_kind, holder_id, expires_at)
  WHERE revoked_at IS NULL;
