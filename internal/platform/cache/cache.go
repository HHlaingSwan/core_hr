package cache

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/redis/go-redis/v9"
)

const maxL1Entries = 4096

type l1Entry struct {
	payload   []byte
	expiresAt time.Time
}

// Store provides a two-tier cache: L1 bounded in-memory TTL cache + optional L2 Redis.
// When Redis is unreachable, Store degrades transparently to L1 without failing requests.
type Store struct {
	redis     *redis.Client
	redisUp   atomic.Bool
	mu        sync.RWMutex
	l1        map[string]l1Entry
	logger    *slog.Logger
	closeOnce sync.Once
	cancelBg  context.CancelFunc
	wg        sync.WaitGroup
}

func NewStore(parentCtx context.Context, redisURL string, logger *slog.Logger) *Store {
	ctx, cancel := context.WithCancel(parentCtx)
	s := &Store{
		l1:       make(map[string]l1Entry, 256),
		logger:   logger,
		cancelBg: cancel,
	}

	if strings.TrimSpace(redisURL) != "" {
		opts, err := redis.ParseURL(redisURL)
		if err == nil {
			opts.DialTimeout = 750 * time.Millisecond
			opts.ReadTimeout = 750 * time.Millisecond
			opts.WriteTimeout = 750 * time.Millisecond
			opts.MaxRetries = 1
			client := redis.NewClient(opts)
			s.redis = client

			pingCtx, pingCancel := context.WithTimeout(ctx, 750*time.Millisecond)
			if pingErr := client.Ping(pingCtx).Err(); pingErr == nil {
				s.redisUp.Store(true)
			} else if logger != nil {
				logger.Warn("redis unavailable at startup; using bounded L1 in-memory cache",
					slog.String("reason", pingErr.Error()),
				)
			}
			pingCancel()
		}
	}

	s.wg.Add(1)
	go s.janitorLoop(ctx)

	return s
}

func (s *Store) janitorLoop(ctx context.Context) {
	defer s.wg.Done()
	ticker := time.NewTicker(45 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			now := time.Now()
			s.mu.Lock()
			for k, v := range s.l1 {
				if !now.Before(v.expiresAt) {
					delete(s.l1, k)
				}
			}
			s.mu.Unlock()

			if s.redis != nil {
				pingCtx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
				err := s.redis.Ping(pingCtx).Err()
				cancel()
				s.redisUp.Store(err == nil)
			}
		}
	}
}

func (s *Store) IsRedisUp() bool {
	return s.redisUp.Load()
}

func (s *Store) Close() error {
	var closeErr error
	s.closeOnce.Do(func() {
		if s.cancelBg != nil {
			s.cancelBg()
		}
		s.wg.Wait()
		if s.redis != nil {
			closeErr = s.redis.Close()
		}
	})
	return closeErr
}

func (s *Store) GetBytes(ctx context.Context, key string) ([]byte, bool) {
	now := time.Now()
	s.mu.RLock()
	entry, ok := s.l1[key]
	s.mu.RUnlock()
	if ok && now.Before(entry.expiresAt) {
		out := make([]byte, len(entry.payload))
		copy(out, entry.payload)
		return out, true
	}

	if s.redis != nil && s.redisUp.Load() {
		raw, err := s.redis.Get(ctx, key).Bytes()
		if err == nil {
			s.setL1(key, raw, 30*time.Second)
			return raw, true
		}
	}

	return nil, false
}

func (s *Store) SetBytes(ctx context.Context, key string, raw []byte, ttl time.Duration) {
	if ttl <= 0 {
		return
	}
	s.setL1(key, raw, min(ttl, 60*time.Second))

	if s.redis != nil && s.redisUp.Load() {
		if err := s.redis.Set(ctx, key, raw, ttl).Err(); err != nil {
			s.redisUp.Store(false)
		}
	}
}

func (s *Store) setL1(key string, raw []byte, ttl time.Duration) {
	copied := make([]byte, len(raw))
	copy(copied, raw)
	now := time.Now()

	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.l1) >= maxL1Entries {
		// Evict expired first; if still full, evict one arbitrary key to keep memory strictly bounded.
		for k, v := range s.l1 {
			if !now.Before(v.expiresAt) {
				delete(s.l1, k)
			}
		}
		if len(s.l1) >= maxL1Entries {
			for k := range s.l1 {
				delete(s.l1, k)
				break
			}
		}
	}
	s.l1[key] = l1Entry{
		payload:   copied,
		expiresAt: now.Add(ttl),
	}
}

func (s *Store) GetJSON(ctx context.Context, key string, dest any) bool {
	raw, ok := s.GetBytes(ctx, key)
	if !ok {
		return false
	}
	return json.Unmarshal(raw, dest) == nil
}

func (s *Store) SetJSON(ctx context.Context, key string, val any, ttl time.Duration) error {
	raw, err := json.Marshal(val)
	if err != nil {
		return fmt.Errorf("marshaling cache value for %q: %w", key, err)
	}
	s.SetBytes(ctx, key, raw, ttl)
	return nil
}

func (s *Store) Delete(ctx context.Context, keys ...string) {
	if len(keys) == 0 {
		return
	}
	s.mu.Lock()
	for _, k := range keys {
		delete(s.l1, k)
	}
	s.mu.Unlock()

	if s.redis != nil && s.redisUp.Load() {
		_ = s.redis.Del(ctx, keys...).Err()
	}
}

func (s *Store) InvalidatePrefix(ctx context.Context, prefix string) {
	s.mu.Lock()
	for k := range s.l1 {
		if strings.HasPrefix(k, prefix) {
			delete(s.l1, k)
		}
	}
	s.mu.Unlock()

	if s.redis != nil && s.redisUp.Load() {
		var cursor uint64
		pattern := prefix + "*"
		for {
			keys, next, err := s.redis.Scan(ctx, cursor, pattern, 100).Result()
			if err != nil {
				break
			}
			if len(keys) > 0 {
				_ = s.redis.Del(ctx, keys...).Err()
			}
			cursor = next
			if cursor == 0 {
				break
			}
		}
	}
}
