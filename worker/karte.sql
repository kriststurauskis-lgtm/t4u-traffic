CREATE TABLE IF NOT EXISTS alerts (
  id TEXT PRIMARY KEY, ev TEXT NOT NULL, title TEXT, place TEXT, descr TEXT, note TEXT, dir TEXT,
  lat REAL, lon REAL, created INTEGER NOT NULL, seen INTEGER NOT NULL, expires INTEGER NOT NULL, cleared INTEGER
);
CREATE INDEX IF NOT EXISTS alerts_expires ON alerts (expires);
