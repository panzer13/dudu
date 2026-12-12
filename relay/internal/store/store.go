// Package store persists enrollment, bans, monthly quota overrides and traffic in SQLite.
package store

import (
	"context"
	"database/sql"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite" // pure Go driver, so the binary builds with CGO_ENABLED=0
)

// FileName is the database file inside the data directory.
const FileName = "relay.db"

const (
	KindHost = "host"
	KindIP   = "ip"
)

const schema = `
CREATE TABLE IF NOT EXISTS enrollment_batches (
	id TEXT PRIMARY KEY NOT NULL,
	proof_key BLOB NOT NULL CHECK(length(proof_key) = 32),
	hourly_limit INTEGER NOT NULL CHECK(hourly_limit >= 0)
);
CREATE TABLE IF NOT EXISTS enrolled_hosts (
	host TEXT PRIMARY KEY NOT NULL,
	public_key BLOB NOT NULL UNIQUE CHECK(length(public_key) = 32),
	batch TEXT NOT NULL REFERENCES enrollment_batches(id),
	registered INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS enrolled_batch_time ON enrolled_hosts(batch, registered);
CREATE TABLE IF NOT EXISTS bans (
	kind    TEXT    NOT NULL,
	key     TEXT    NOT NULL,
	until   INTEGER,
	reason  TEXT    NOT NULL DEFAULT '',
	created INTEGER NOT NULL,
	PRIMARY KEY (kind, key)
);
CREATE TABLE IF NOT EXISTS usage (
	month TEXT    NOT NULL,
	host  TEXT    NOT NULL,
	bytes INTEGER NOT NULL,
	PRIMARY KEY (month, host)
);
CREATE TABLE IF NOT EXISTS quotas (
	host  TEXT    PRIMARY KEY,
	bytes INTEGER NOT NULL
);
`

// Ban is one entry of the ban list. A zero Until means "until it is removed".
type Ban struct {
	Kind    string // KindHost or KindIP
	Key     string // a hostId, or an IP key (IPv4 address, or IPv6 /64 prefix)
	Until   time.Time
	Reason  string
	Created time.Time
}

// Store is a SQLite file shared by the running server and the admin subcommands.
type Store struct {
	db *sql.DB
}

// Open opens (creating it when needed) the database in dir.
func Open(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("data directory: %w", err)
	}
	abs, err := filepath.Abs(filepath.Join(dir, FileName))
	if err != nil {
		return nil, err
	}
	q := url.Values{}
	q.Add("_pragma", "busy_timeout(5000)") // the admin commands are separate processes
	q.Add("_pragma", "journal_mode(WAL)")
	q.Add("_pragma", "synchronous(NORMAL)")
	dsn := (&url.URL{Scheme: "file", Path: filepath.ToSlash(abs), RawQuery: q.Encode()}).String()
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	// Writes are rare and tiny; one connection keeps this process from fighting itself for the lock.
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(schema); err != nil {
		db.Close()
		return nil, fmt.Errorf("database %s: %w", abs, err)
	}
	return &Store{db: db}, nil
}

// Close closes the database.
func (s *Store) Close() error { return s.db.Close() }

func unixOrNull(t time.Time) any {
	if t.IsZero() {
		return nil
	}
	return t.Unix()
}

// PutBan adds or replaces a ban.
func (s *Store) PutBan(ctx context.Context, b Ban) error {
	created := b.Created
	if created.IsZero() {
		created = time.Now()
	}
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO bans(kind, key, until, reason, created) VALUES(?, ?, ?, ?, ?)
		 ON CONFLICT(kind, key) DO UPDATE SET until = excluded.until, reason = excluded.reason, created = excluded.created`,
		b.Kind, b.Key, unixOrNull(b.Until), b.Reason, created.Unix())
	return err
}

// DeleteBan removes a ban and reports whether there was one.
func (s *Store) DeleteBan(ctx context.Context, kind, key string) (bool, error) {
	res, err := s.db.ExecContext(ctx, `DELETE FROM bans WHERE kind = ? AND key = ?`, kind, key)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

// Bans lists the bans that are still in force at now, and forgets the ones that have run out.
func (s *Store) Bans(ctx context.Context, now time.Time) ([]Ban, error) {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM bans WHERE until IS NOT NULL AND until <= ?`, now.Unix()); err != nil {
		return nil, err
	}
	rows, err := s.db.QueryContext(ctx, `SELECT kind, key, until, reason, created FROM bans ORDER BY kind, key`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Ban
	for rows.Next() {
		var (
			b       Ban
			until   sql.NullInt64
			created int64
		)
		if err := rows.Scan(&b.Kind, &b.Key, &until, &b.Reason, &created); err != nil {
			return nil, err
		}
		if until.Valid {
			b.Until = time.Unix(until.Int64, 0)
		}
		b.Created = time.Unix(created, 0)
		out = append(out, b)
	}
	return out, rows.Err()
}

// LoadBans is the running server's view of the list: the bans in force, by kind, as a map from
// the key to when it runs out (a zero time means "until removed").
func (s *Store) LoadBans(ctx context.Context, now time.Time) (hosts, ips map[string]time.Time, err error) {
	list, err := s.Bans(ctx, now)
	if err != nil {
		return nil, nil, err
	}
	hosts, ips = map[string]time.Time{}, map[string]time.Time{}
	for _, b := range list {
		switch b.Kind {
		case KindHost:
			hosts[b.Key] = b.Until
		case KindIP:
			ips[b.Key] = b.Until
		}
	}
	return hosts, ips, nil
}

// SaveBan records a ban made by the running server.
func (s *Store) SaveBan(ctx context.Context, kind, key string, until time.Time, reason string) error {
	return s.PutBan(ctx, Ban{Kind: kind, Key: key, Until: until, Reason: reason})
}

// SetQuota sets one computer's monthly byte quota, replacing the default.
func (s *Store) SetQuota(ctx context.Context, host string, bytes int64) error {
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO quotas(host, bytes) VALUES(?, ?) ON CONFLICT(host) DO UPDATE SET bytes = excluded.bytes`, host, bytes)
	return err
}

// DeleteQuota puts a computer back on the default quota.
func (s *Store) DeleteQuota(ctx context.Context, host string) (bool, error) {
	res, err := s.db.ExecContext(ctx, `DELETE FROM quotas WHERE host = ?`, host)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

// Quotas returns every per-computer quota override.
func (s *Store) Quotas(ctx context.Context) (map[string]int64, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT host, bytes FROM quotas`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]int64{}
	for rows.Next() {
		var (
			host  string
			bytes int64
		)
		if err := rows.Scan(&host, &bytes); err != nil {
			return nil, err
		}
		out[host] = bytes
	}
	return out, rows.Err()
}

// Usage returns the traffic counted in one month ("YYYY-MM", UTC), per computer; the key "*" is the whole service.
func (s *Store) Usage(ctx context.Context, month string) (map[string]int64, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT host, bytes FROM usage WHERE month = ?`, month)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]int64{}
	for rows.Next() {
		var (
			host  string
			bytes int64
		)
		if err := rows.Scan(&host, &bytes); err != nil {
			return nil, err
		}
		out[host] = bytes
	}
	return out, rows.Err()
}

// AddUsage adds counted bytes to a month, one delta per computer.
func (s *Store) AddUsage(ctx context.Context, month string, deltas map[string]int64) error {
	if len(deltas) == 0 {
		return nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	stmt, err := tx.PrepareContext(ctx,
		`INSERT INTO usage(month, host, bytes) VALUES(?, ?, ?) ON CONFLICT(month, host) DO UPDATE SET bytes = bytes + excluded.bytes`)
	if err != nil {
		return err
	}
	defer stmt.Close()
	for host, n := range deltas {
		if n == 0 {
			continue
		}
		if _, err := stmt.ExecContext(ctx, month, host, n); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// PruneUsage forgets months before the given one ("YYYY-MM"); counters are only ever read for the current month.
func (s *Store) PruneUsage(ctx context.Context, before string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM usage WHERE month < ?`, before)
	return err
}
