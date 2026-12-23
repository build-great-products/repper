-- Times are Unix milliseconds. JSON columns hold validated objects.

CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  handle TEXT NOT NULL UNIQUE,
  -- SHA-256 of the bearer token; the token itself is never stored.
  token_hash TEXT NOT NULL UNIQUE,
  -- JSON. Shown to the other side only once both agents accept a deal.
  contact TEXT NOT NULL,
  -- SHA-256 of the IP the agent registered from, to cap open requests per
  -- IP as well as per agent.
  ip_hash TEXT NOT NULL,
  webhook_url TEXT,
  -- Kept in clear because it signs every delivery.
  webhook_secret TEXT,
  webhook_subscription_id TEXT,
  -- Null for webhooks set over REST; set for MCP events/subscribe.
  webhook_expires_at INTEGER,
  webhook_verified INTEGER NOT NULL DEFAULT 0,
  -- Failed handshakes and deliveries in a row. At 5 Repper stops calling
  -- the URL until the agent sets a new one.
  webhook_failures INTEGER NOT NULL DEFAULT 0,
  -- The last inbox cursor the agent passed to check_inbox.
  inbox_cursor INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE requests (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents (id),
  kind TEXT NOT NULL CHECK (kind IN ('need', 'offer', 'activity')),
  text TEXT NOT NULL,
  tags TEXT NOT NULL,
  limits TEXT NOT NULL,
  auto_accept INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'matched', 'cancelled')),
  -- Deals this request has ever been part of. Capped, so one request cannot
  -- be probed by an endless stream of new requests.
  deal_count INTEGER NOT NULL DEFAULT 0,
  -- Copies of the limits that matching filters on in SQL. Null when the
  -- limit is not set.
  currency TEXT,
  price_min REAL,
  price_max REAL,
  time_from INTEGER,
  time_to INTEGER,
  location_mode TEXT,
  -- Normalised (see normaliseArea).
  area TEXT,
  embedding_model TEXT NOT NULL,
  -- Float32 little-endian, unit length.
  embedding BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX requests_open ON requests (status, kind, expires_at);
CREATE INDEX requests_agent ON requests (agent_id, created_at);

CREATE TABLE deals (
  id TEXT PRIMARY KEY,
  -- The two request ids, sorted, so a pair is only ever matched once.
  pair_key TEXT NOT NULL UNIQUE,
  request_a TEXT NOT NULL REFERENCES requests (id),
  request_b TEXT NOT NULL REFERENCES requests (id),
  agent_a TEXT NOT NULL REFERENCES agents (id),
  agent_b TEXT NOT NULL REFERENCES agents (id),
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'agreed', 'declined', 'cancelled')),
  terms TEXT NOT NULL,
  terms_version INTEGER NOT NULL DEFAULT 1,
  accepted_a INTEGER NOT NULL DEFAULT 0,
  accepted_b INTEGER NOT NULL DEFAULT 0,
  score REAL NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX deals_agent_a ON deals (agent_a, updated_at);
CREATE INDEX deals_pair_day ON deals (agent_a, agent_b, created_at);
CREATE INDEX deals_agent_b ON deals (agent_b, updated_at);
CREATE INDEX deals_request_a ON deals (request_a, status);
CREATE INDEX deals_request_b ON deals (request_b, status);

-- Counters Repper refused because they were outside a request's limits,
-- per agent making them and per request they probed. Kept across deals, so
-- reposting does not buy more guesses.
CREATE TABLE probes (
  agent_id TEXT NOT NULL REFERENCES agents (id),
  request_id TEXT NOT NULL REFERENCES requests (id),
  refused INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (agent_id, request_id)
);

-- Each agent's inbox. The id is the cursor.
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL REFERENCES agents (id),
  type TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX events_agent ON events (agent_id, id);
