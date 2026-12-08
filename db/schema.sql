-- Dust Bunny schema (Neon Postgres): accounts, leaderboard, cloud save.
-- The functions in api/ run the same statements lazily on first use (server/schema.ts), so
-- applying this file by hand is optional: psql "$DATABASE_URL" -f db/schema.sql

CREATE TABLE IF NOT EXISTS "user" (
  "id"            text        NOT NULL PRIMARY KEY,
  "name"          text        NOT NULL,
  "email"         text        NOT NULL UNIQUE,
  "emailVerified" boolean     NOT NULL,
  "image"         text,
  "createdAt"     timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updatedAt"     timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE IF NOT EXISTS "session" (
  "id"        text        NOT NULL PRIMARY KEY,
  "expiresAt" timestamptz NOT NULL,
  "token"     text        NOT NULL UNIQUE,
  "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updatedAt" timestamptz NOT NULL,
  "ipAddress" text,
  "userAgent" text,
  "userId"    text        NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS "account" (
  "id"                    text        NOT NULL PRIMARY KEY,
  "accountId"             text        NOT NULL,
  "providerId"            text        NOT NULL,
  "userId"                text        NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "accessToken"           text,
  "refreshToken"          text,
  "idToken"               text,
  "accessTokenExpiresAt"  timestamptz,
  "refreshTokenExpiresAt" timestamptz,
  "scope"                 text,
  "password"              text,
  "createdAt"             timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updatedAt"             timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS "verification" (
  "id"         text        NOT NULL PRIMARY KEY,
  "identifier" text        NOT NULL,
  "value"      text        NOT NULL,
  "expiresAt"  timestamptz NOT NULL,
  "createdAt"  timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updatedAt"  timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE INDEX IF NOT EXISTS "session_userId_idx" ON "session" ("userId");
CREATE INDEX IF NOT EXISTS "account_userId_idx" ON "account" ("userId");
CREATE INDEX IF NOT EXISTS "verification_identifier_idx" ON "verification" ("identifier");
-- One row per provider identity (Better Auth fails a lookup that matches two).
CREATE UNIQUE INDEX IF NOT EXISTS "account_provider_account_idx" ON "account" ("providerId", "accountId");

CREATE TABLE IF NOT EXISTS leaderboard_scores (
  id              bigserial PRIMARY KEY,
  name            text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 16),
  character       text        NOT NULL,
  score           integer     NOT NULL CHECK (score >= 0),
  max_radius      real        NOT NULL,
  debris_absorbed integer     NOT NULL,
  tier_reached    smallint    NOT NULL,
  duration_ms     integer     NOT NULL,
  victory         boolean     NOT NULL DEFAULT false,
  difficulty      text        NOT NULL DEFAULT 'casual',
  -- SHA-256 of the client IP (salted with LEADERBOARD_IP_SALT); used only for rate limiting.
  ip_hash         text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE leaderboard_scores ADD COLUMN IF NOT EXISTS difficulty text NOT NULL DEFAULT 'casual';
ALTER TABLE leaderboard_scores ADD COLUMN IF NOT EXISTS user_id text REFERENCES "user" ("id") ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS leaderboard_scores_score_idx ON leaderboard_scores (score DESC, id);
CREATE INDEX IF NOT EXISTS leaderboard_scores_character_idx ON leaderboard_scores (character, score DESC, id);
CREATE INDEX IF NOT EXISTS leaderboard_scores_ip_idx ON leaderboard_scores (ip_hash, created_at);
ALTER TABLE leaderboard_scores ADD COLUMN IF NOT EXISTS run_id text;
CREATE UNIQUE INDEX IF NOT EXISTS leaderboard_scores_run_idx ON leaderboard_scores (run_id) WHERE run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS leaderboard_scores_user_idx ON leaderboard_scores (user_id, score DESC) WHERE user_id IS NOT NULL;

-- Area boards: one row per Area (house | neighborhood | city | region | continent | globe | solar_system | galaxy | universe) a Run cleared. Radii are in the Area's unit (the Region's is 10 m, the Continent's 10 km, the Globe's 1,000 km, the Solar System's 0.01 AU, the Galaxy's 100 ly, the Universe's 10 Mly).
CREATE TABLE IF NOT EXISTS area_scores (
  id              bigserial PRIMARY KEY,
  area            text        NOT NULL,
  name            text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 16),
  character       text        NOT NULL,
  score           integer     NOT NULL CHECK (score >= 0),
  radius_in       real        NOT NULL,
  max_radius      real        NOT NULL,
  debris_absorbed integer     NOT NULL,
  duration_ms     integer     NOT NULL,
  difficulty      text        NOT NULL DEFAULT 'casual',
  run_id          text,
  ip_hash         text,
  user_id         text        REFERENCES "user" ("id") ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS area_scores_score_idx ON area_scores (area, score DESC, id);
CREATE INDEX IF NOT EXISTS area_scores_character_idx ON area_scores (area, character, score DESC, id);
CREATE INDEX IF NOT EXISTS area_scores_ip_idx ON area_scores (ip_hash, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS area_scores_run_idx ON area_scores (run_id, area) WHERE run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS area_scores_user_idx ON area_scores (user_id, area, score DESC) WHERE user_id IS NOT NULL;

ALTER TABLE leaderboard_scores ADD COLUMN IF NOT EXISTS loadout jsonb;
ALTER TABLE area_scores ADD COLUMN IF NOT EXISTS loadout jsonb;

ALTER TABLE leaderboard_scores ADD COLUMN IF NOT EXISTS universes integer;

CREATE TABLE IF NOT EXISTS player_progress (
  user_id    text        PRIMARY KEY REFERENCES "user" ("id") ON DELETE CASCADE,
  fluff      integer     NOT NULL CHECK (fluff >= 0),
  upgrades   jsonb       NOT NULL,
  stats      jsonb       NOT NULL,
  characters jsonb       NOT NULL DEFAULT '{}',
  universes  integer     NOT NULL DEFAULT 0 CHECK (universes >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS characters jsonb NOT NULL DEFAULT '{}';
ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS universes integer NOT NULL DEFAULT 0 CHECK (universes >= 0);

CREATE TABLE IF NOT EXISTS saved_runs (
  user_id    text        PRIMARY KEY REFERENCES "user" ("id") ON DELETE CASCADE,
  run_key    text        NOT NULL,
  lease      text        NOT NULL,
  snapshot   jsonb,
  version    integer,
  ended_at   timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE saved_runs ADD COLUMN IF NOT EXISTS ended_at timestamptz;

CREATE TABLE IF NOT EXISTS run_credits (
  id          bigserial   PRIMARY KEY,
  user_id     text        NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  run_key     text        NOT NULL,
  lease       text,
  reason      text        NOT NULL CHECK (reason IN ('died', 'victory', 'quit')),
  stats       jsonb       NOT NULL,
  credited_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, run_key)
);
CREATE INDEX IF NOT EXISTS run_credits_user_idx ON run_credits (user_id, id DESC);

ALTER TABLE player_progress ADD COLUMN IF NOT EXISTS credited_runs jsonb;

CREATE TABLE IF NOT EXISTS run_holders (
  user_id    text        NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  run_key    text        NOT NULL,
  lease      text        NOT NULL,
  ended_at   timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, run_key)
);
CREATE INDEX IF NOT EXISTS run_holders_user_updated_idx ON run_holders (user_id, updated_at DESC);
