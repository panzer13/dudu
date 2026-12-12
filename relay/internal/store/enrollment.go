package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/weiwenhao/dudu/relay/internal/enrollment"
)

var (
	ErrBatchClosed = errors.New("batch is closed or unknown")
	ErrBatchLimit  = errors.New("batch enrollment limit reached")
)

func (s *Store) AddBatch(ctx context.Context, batch string, key []byte, limit int) error {
	if !enrollment.ValidBatch(batch) || len(key) != 32 || limit <= 0 {
		return errors.New("invalid batch, key or hourly limit")
	}
	_, err := s.db.ExecContext(ctx, "INSERT INTO enrollment_batches(id,proof_key,hourly_limit) VALUES(?,?,?)", batch, key, limit)
	return err
}

func (s *Store) SetBatchLimit(ctx context.Context, batch string, limit int) error {
	if !enrollment.ValidBatch(batch) || limit < 0 {
		return errors.New("invalid batch or hourly limit")
	}
	res, err := s.db.ExecContext(ctx, "UPDATE enrollment_batches SET hourly_limit=? WHERE id=?", limit, batch)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err == nil && n == 0 {
		return fmt.Errorf("unknown batch %q", batch)
	}
	return err
}

type BatchStats struct {
	ID                     string
	Limit, LastHour, Total int
}

func (s *Store) Batches(ctx context.Context, now time.Time) ([]BatchStats, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT b.id, b.hourly_limit, COUNT(CASE WHEN h.registered > ? THEN 1 END), COUNT(h.host)
		FROM enrollment_batches b LEFT JOIN enrolled_hosts h ON h.batch=b.id GROUP BY b.id ORDER BY b.id`, now.Add(-time.Hour).Unix())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []BatchStats
	for rows.Next() {
		var b BatchStats
		if err := rows.Scan(&b.ID, &b.Limit, &b.LastHour, &b.Total); err != nil {
			return nil, err
		}
		result = append(result, b)
	}
	return result, rows.Err()
}

func (s *Store) Enrolled(ctx context.Context, host string, pub []byte) (bool, error) {
	var known bool
	err := s.db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM enrolled_hosts WHERE host=? AND public_key=?)", host, pub).Scan(&known)
	return known, err
}

func (s *Store) BatchKey(ctx context.Context, batch string) ([]byte, error) {
	var key []byte
	err := s.db.QueryRowContext(ctx, "SELECT proof_key FROM enrollment_batches WHERE id=? AND hourly_limit>0", batch).Scan(&key)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrBatchClosed
	}
	return key, err
}

// RecordEnrollment rechecks the batch under SQLite's write lock. Pausing the batch or another
// host claiming the last slot can race the proof check, but cannot race this admission.
func (s *Store) RecordEnrollment(ctx context.Context, host string, pub []byte, batch string, key []byte, now time.Time) error {
	result, err := s.db.ExecContext(ctx, `INSERT INTO enrolled_hosts(host,public_key,batch,registered)
		SELECT ?,?,id,? FROM enrollment_batches
		WHERE id=? AND proof_key=? AND hourly_limit >
			(SELECT COUNT(*) FROM enrolled_hosts WHERE batch=? AND registered>?)
		ON CONFLICT DO NOTHING`, host, pub, now.Unix(), batch, key, batch, now.Add(-time.Hour).Unix())
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil || n > 0 {
		return err
	}
	// Another request from this same key may already have succeeded.
	if known, err := s.Enrolled(ctx, host, pub); err != nil || known {
		return err
	}
	if _, err := s.BatchKey(ctx, batch); err != nil {
		return err
	}
	return ErrBatchLimit
}
