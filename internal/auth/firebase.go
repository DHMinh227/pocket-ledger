package auth

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	firebase "firebase.google.com/go/v4"
	firebaseauth "firebase.google.com/go/v4/auth"
	"golang.org/x/sync/singleflight"
)

const DefaultRevocationCacheTTL = 60 * time.Second
const defaultMaxCacheEntries = 10000

type tokenVerifier interface {
	VerifyIDToken(ctx context.Context, idToken string) (*firebaseauth.Token, error)
	VerifyIDTokenAndCheckRevoked(ctx context.Context, idToken string) (*firebaseauth.Token, error)
}

type revocationKey struct {
	uid string
	iat int64
}

type Firebase struct {
	client     tokenVerifier
	ttl        time.Duration
	maxEntries int
	now        func() time.Time
	group      singleflight.Group
	mu         sync.Mutex
	cache      map[revocationKey]time.Time
}

func newWithVerifier(client tokenVerifier, ttl time.Duration, maxEntries int, now func() time.Time) *Firebase {
	if ttl < 0 {
		ttl = 0
	}
	if maxEntries <= 0 {
		maxEntries = defaultMaxCacheEntries
	}
	if now == nil {
		now = time.Now
	}
	return &Firebase{
		client:     client,
		ttl:        ttl,
		maxEntries: maxEntries,
		now:        now,
		cache:      make(map[revocationKey]time.Time),
	}
}

func New(ctx context.Context, projectID string) (*Firebase, error) {
	return NewWithTTL(ctx, projectID, DefaultRevocationCacheTTL)
}

func NewWithTTL(ctx context.Context, projectID string, ttl time.Duration) (*Firebase, error) {
	app, err := firebase.NewApp(ctx, &firebase.Config{ProjectID: projectID})
	if err != nil {
		return nil, err
	}
	client, err := app.Auth(ctx)
	if err != nil {
		return nil, err
	}
	return newWithVerifier(client, ttl, defaultMaxCacheEntries, time.Now), nil
}

func (f *Firebase) Verify(ctx context.Context, bearer string) (string, error) {
	if strings.TrimSpace(bearer) == "" {
		return "", errors.New("missing bearer token")
	}
	if f.ttl <= 0 {
		token, err := f.client.VerifyIDTokenAndCheckRevoked(ctx, bearer)
		if err != nil {
			return "", err
		}
		if token == nil || token.UID == "" {
			return "", errors.New("missing user identity")
		}
		return token.UID, nil
	}

	token, err := f.client.VerifyIDToken(ctx, bearer)
	if err != nil {
		return "", err
	}
	if token == nil || token.UID == "" {
		return "", errors.New("missing user identity")
	}

	key := revocationKey{uid: token.UID, iat: token.IssuedAt}
	now := f.now()
	f.mu.Lock()
	if expiresAt, ok := f.cache[key]; ok && now.Before(expiresAt) {
		f.mu.Unlock()
		return token.UID, nil
	}
	f.mu.Unlock()

	sfKey := fmt.Sprintf("%s:%d", key.uid, key.iat)
	ch := f.group.DoChan(sfKey, func() (any, error) {
		f.mu.Lock()
		if expiresAt, ok := f.cache[key]; ok && f.now().Before(expiresAt) {
			f.mu.Unlock()
			return token.UID, nil
		}
		f.mu.Unlock()

		checkCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		revokedToken, checkErr := f.client.VerifyIDTokenAndCheckRevoked(checkCtx, bearer)
		if checkErr != nil {
			return nil, checkErr
		}
		if revokedToken == nil || revokedToken.UID == "" {
			return nil, errors.New("missing user identity")
		}
		if revokedToken.UID != token.UID {
			return nil, errors.New("token identity mismatch")
		}
		f.mu.Lock()
		ts := f.now()
		if len(f.cache) >= f.maxEntries {
			for k, exp := range f.cache {
				if !ts.Before(exp) {
					delete(f.cache, k)
				}
			}
			for k := range f.cache {
				if len(f.cache) < f.maxEntries {
					break
				}
				delete(f.cache, k)
			}
		}
		f.cache[key] = ts.Add(f.ttl)
		f.mu.Unlock()
		return revokedToken.UID, nil
	})
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case res := <-ch:
		if res.Err != nil {
			return "", res.Err
		}
		uid, _ := res.Val.(string)
		if uid == "" || uid != token.UID {
			return "", errors.New("token identity mismatch")
		}
		return uid, nil
	}
}
