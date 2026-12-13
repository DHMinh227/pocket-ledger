package auth

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	firebaseauth "firebase.google.com/go/v4/auth"
)

type fakeVerifier struct {
	localCalls   atomic.Int32
	revokedCalls atomic.Int32
	delay        time.Duration
	uid          string
	iat          int64
}

func (f *fakeVerifier) VerifyIDToken(_ context.Context, _ string) (*firebaseauth.Token, error) {
	f.localCalls.Add(1)
	return &firebaseauth.Token{UID: f.uid, IssuedAt: f.iat}, nil
}

func (f *fakeVerifier) VerifyIDTokenAndCheckRevoked(_ context.Context, _ string) (*firebaseauth.Token, error) {
	if f.delay > 0 {
		time.Sleep(f.delay)
	}
	f.revokedCalls.Add(1)
	return &firebaseauth.Token{UID: f.uid, IssuedAt: f.iat}, nil
}

func TestRevocationCacheTTLAndExpiry(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	client := &fakeVerifier{uid: "alice", iat: 100}
	verifier := newWithVerifier(client, 60*time.Second, 100, func() time.Time { return now })

	uid, err := verifier.Verify(context.Background(), "token-1")
	if err != nil || uid != "alice" {
		t.Fatalf("first verify failed: uid=%q err=%v", uid, err)
	}
	if got := client.revokedCalls.Load(); got != 1 {
		t.Fatalf("revokedCalls=%d want 1", got)
	}

	// Within TTL: local JWT check only, no remote revocation lookup.
	now = now.Add(30 * time.Second)
	uid, err = verifier.Verify(context.Background(), "token-1")
	if err != nil || uid != "alice" {
		t.Fatalf("cached verify failed: uid=%q err=%v", uid, err)
	}
	if got := client.revokedCalls.Load(); got != 1 {
		t.Fatalf("revokedCalls=%d want 1 on cache hit", got)
	}
	if got := client.localCalls.Load(); got != 2 {
		t.Fatalf("localCalls=%d want 2", got)
	}

	// Past TTL: forces a fresh revocation lookup.
	now = now.Add(31 * time.Second)
	if _, err := verifier.Verify(context.Background(), "token-1"); err != nil {
		t.Fatalf("post-expiry verify failed: %v", err)
	}
	if got := client.revokedCalls.Load(); got != 2 {
		t.Fatalf("revokedCalls=%d want 2 after expiry", got)
	}
}

func TestRevocationCacheZeroTTLIsStrict(t *testing.T) {
	client := &fakeVerifier{uid: "alice", iat: 100}
	verifier := newWithVerifier(client, 0, 100, time.Now)

	for i := 0; i < 3; i++ {
		uid, err := verifier.Verify(context.Background(), "token-1")
		if err != nil || uid != "alice" {
			t.Fatalf("verify %d failed: uid=%q err=%v", i, uid, err)
		}
	}
	if got := client.revokedCalls.Load(); got != 3 {
		t.Fatalf("revokedCalls=%d want 3 when ttl=0", got)
	}
	if got := client.localCalls.Load(); got != 0 {
		t.Fatalf("localCalls=%d want 0 when ttl=0", got)
	}
}

func TestRevocationCacheSingleflightCoalescing(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	client := &fakeVerifier{uid: "bob", iat: 200, delay: 25 * time.Millisecond}
	verifier := newWithVerifier(client, 60*time.Second, 100, func() time.Time { return now })

	var wg sync.WaitGroup
	errs := make(chan error, 16)
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			uid, err := verifier.Verify(context.Background(), "token-bob")
			if err == nil && uid != "bob" {
				t.Errorf("uid=%q want bob", uid)
			}
			errs <- err
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("concurrent verify error: %v", err)
		}
	}
	if got := client.revokedCalls.Load(); got != 1 {
		t.Fatalf("revokedCalls=%d want 1 via singleflight coalescing", got)
	}
}

func TestRevocationCacheBoundedEviction(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	client := &fakeVerifier{uid: "alice", iat: 1}
	verifier := newWithVerifier(client, 60*time.Second, 3, func() time.Time { return now })

	for i := int64(1); i <= 5; i++ {
		client.iat = i
		if _, err := verifier.Verify(context.Background(), "token"); err != nil {
			t.Fatalf("verify iat=%d failed: %v", i, err)
		}
	}
	verifier.mu.Lock()
	size := len(verifier.cache)
	verifier.mu.Unlock()
	if size > 3 {
		t.Fatalf("cache size=%d exceeds maxEntries=3", size)
	}
}

func BenchmarkRevocationCacheHit(b *testing.B) {
	now := time.Unix(1_700_000_000, 0)
	client := &fakeVerifier{uid: "alice", iat: 100}
	verifier := newWithVerifier(client, 60*time.Second, 10000, func() time.Time { return now })
	ctx := context.Background()
	if _, err := verifier.Verify(ctx, "token-bench"); err != nil {
		b.Fatal(err)
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := verifier.Verify(ctx, "token-bench"); err != nil {
			b.Fatal(err)
		}
	}
}

type adversarialVerifier struct {
	localCalls      atomic.Int32
	revokedCalls    atomic.Int32
	verifyLocalFn   func(ctx context.Context, idToken string) (*firebaseauth.Token, error)
	verifyRevokedFn func(ctx context.Context, idToken string) (*firebaseauth.Token, error)
}

func (a *adversarialVerifier) VerifyIDToken(ctx context.Context, idToken string) (*firebaseauth.Token, error) {
	a.localCalls.Add(1)
	return a.verifyLocalFn(ctx, idToken)
}

func (a *adversarialVerifier) VerifyIDTokenAndCheckRevoked(ctx context.Context, idToken string) (*firebaseauth.Token, error) {
	a.revokedCalls.Add(1)
	return a.verifyRevokedFn(ctx, idToken)
}

func TestVerifyRejectsEmptyOrWhitespaceBearer(t *testing.T) {
	client := &adversarialVerifier{
		verifyLocalFn:   func(context.Context, string) (*firebaseauth.Token, error) { return &firebaseauth.Token{UID: "alice"}, nil },
		verifyRevokedFn: func(context.Context, string) (*firebaseauth.Token, error) { return &firebaseauth.Token{UID: "alice"}, nil },
	}
	for _, ttl := range []time.Duration{0, 60 * time.Second} {
		verifier := newWithVerifier(client, ttl, 100, time.Now)
		for _, bearer := range []string{"", " ", "\t\r\n"} {
			if uid, err := verifier.Verify(context.Background(), bearer); err == nil || uid != "" {
				t.Fatalf("ttl=%v bearer=%q: expected error, got uid=%q err=%v", ttl, bearer, uid, err)
			}
		}
	}
	if client.localCalls.Load() != 0 || client.revokedCalls.Load() != 0 {
		t.Fatalf("expected 0 verifier calls for blank tokens, got local=%d revoked=%d", client.localCalls.Load(), client.revokedCalls.Load())
	}
}

func TestVerifyHandlesNilTokenWithoutPanic(t *testing.T) {
	t.Run("ttl=0 nil token", func(t *testing.T) {
		client := &adversarialVerifier{
			verifyLocalFn:   func(context.Context, string) (*firebaseauth.Token, error) { return nil, nil },
			verifyRevokedFn: func(context.Context, string) (*firebaseauth.Token, error) { return nil, nil },
		}
		verifier := newWithVerifier(client, 0, 100, time.Now)
		if _, err := verifier.Verify(context.Background(), "tok"); err == nil {
			t.Fatal("expected error for nil token when ttl=0")
		}
	})
	t.Run("ttl>0 nil local token", func(t *testing.T) {
		client := &adversarialVerifier{
			verifyLocalFn:   func(context.Context, string) (*firebaseauth.Token, error) { return nil, nil },
			verifyRevokedFn: func(context.Context, string) (*firebaseauth.Token, error) { return &firebaseauth.Token{UID: "alice"}, nil },
		}
		verifier := newWithVerifier(client, 60*time.Second, 100, time.Now)
		if _, err := verifier.Verify(context.Background(), "tok"); err == nil {
			t.Fatal("expected error for nil local token")
		}
	})
	t.Run("ttl>0 nil revoked token", func(t *testing.T) {
		client := &adversarialVerifier{
			verifyLocalFn:   func(context.Context, string) (*firebaseauth.Token, error) { return &firebaseauth.Token{UID: "alice", IssuedAt: 100}, nil },
			verifyRevokedFn: func(context.Context, string) (*firebaseauth.Token, error) { return nil, nil },
		}
		verifier := newWithVerifier(client, 60*time.Second, 100, time.Now)
		if _, err := verifier.Verify(context.Background(), "tok"); err == nil {
			t.Fatal("expected error for nil revoked token")
		}
	})
}

func TestVerifyExactTTLBoundaryExpired(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	client := &fakeVerifier{uid: "alice", iat: 100}
	verifier := newWithVerifier(client, 60*time.Second, 100, func() time.Time { return now })

	if _, err := verifier.Verify(context.Background(), "tok"); err != nil {
		t.Fatal(err)
	}
	now = now.Add(60 * time.Second) // exact boundary: now == expiresAt
	if _, err := verifier.Verify(context.Background(), "tok"); err != nil {
		t.Fatal(err)
	}
	if got := client.revokedCalls.Load(); got != 2 {
		t.Fatalf("revokedCalls=%d want 2 when now == expiresAt", got)
	}
}

func TestVerifyNegativeTTLActsAsStrict(t *testing.T) {
	client := &fakeVerifier{uid: "alice", iat: 100}
	verifier := newWithVerifier(client, -5*time.Second, 100, time.Now)

	for i := 0; i < 3; i++ {
		if uid, err := verifier.Verify(context.Background(), "tok"); err != nil || uid != "alice" {
			t.Fatalf("call %d failed: uid=%q err=%v", i, uid, err)
		}
	}
	if client.revokedCalls.Load() != 3 || client.localCalls.Load() != 0 {
		t.Fatalf("expected strict mode (revoked=3, local=0), got revoked=%d local=%d", client.revokedCalls.Load(), client.localCalls.Load())
	}
}

func TestVerifyRevokedErrorNotCached(t *testing.T) {
	revokedErr := errors.New("token revoked")
	client := &adversarialVerifier{
		verifyLocalFn:   func(context.Context, string) (*firebaseauth.Token, error) { return &firebaseauth.Token{UID: "alice", IssuedAt: 500}, nil },
		verifyRevokedFn: func(context.Context, string) (*firebaseauth.Token, error) { return nil, revokedErr },
	}
	verifier := newWithVerifier(client, 60*time.Second, 100, time.Now)

	if _, err := verifier.Verify(context.Background(), "tok"); !errors.Is(err, revokedErr) {
		t.Fatalf("expected revokedErr, got %v", err)
	}
	if _, err := verifier.Verify(context.Background(), "tok"); !errors.Is(err, revokedErr) {
		t.Fatalf("expected revokedErr on retry, got %v", err)
	}
	if got := client.revokedCalls.Load(); got != 2 {
		t.Fatalf("revokedCalls=%d want 2 because errors must not be cached", got)
	}
}

func TestVerifySingleflightRespectsCancelledWaitingCaller(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	client := &adversarialVerifier{
		verifyLocalFn: func(context.Context, string) (*firebaseauth.Token, error) {
			return &firebaseauth.Token{UID: "alice", IssuedAt: 700}, nil
		},
		verifyRevokedFn: func(context.Context, string) (*firebaseauth.Token, error) {
			close(started)
			<-release
			return &firebaseauth.Token{UID: "alice", IssuedAt: 700}, nil
		},
	}
	now := time.Unix(1_700_000_000, 0)
	verifier := newWithVerifier(client, 60*time.Second, 100, func() time.Time { return now })

	var wg sync.WaitGroup
	wg.Add(1)
	var firstUID string
	var firstErr error
	go func() {
		defer wg.Done()
		firstUID, firstErr = verifier.Verify(context.Background(), "tok-alice")
	}()

	<-started
	shortCtx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	begin := time.Now()
	_, secondErr := verifier.Verify(shortCtx, "tok-alice")
	elapsed := time.Since(begin)
	if !errors.Is(secondErr, context.DeadlineExceeded) {
		close(release)
		wg.Wait()
		t.Fatalf("expected context.DeadlineExceeded for cancelled waiting caller, got %v", secondErr)
	}
	if elapsed > 120*time.Millisecond {
		close(release)
		wg.Wait()
		t.Fatalf("waiting caller blocked for %v instead of aborting on ctx.Done()", elapsed)
	}

	close(release)
	wg.Wait()
	if firstErr != nil || firstUID != "alice" {
		t.Fatalf("first caller failed: uid=%q err=%v", firstUID, firstErr)
	}
	// Cache should now be warm so a third caller hits cache without invoking revoked check again.
	if uid, err := verifier.Verify(context.Background(), "tok-alice"); err != nil || uid != "alice" {
		t.Fatalf("post-warmup verify failed: uid=%q err=%v", uid, err)
	}
	if got := client.revokedCalls.Load(); got != 1 {
		t.Fatalf("revokedCalls=%d want 1", got)
	}
}

func TestVerifyRejectsMismatchedUIDFromRevocationCheck(t *testing.T) {
	client := &adversarialVerifier{
		verifyLocalFn:   func(context.Context, string) (*firebaseauth.Token, error) { return &firebaseauth.Token{UID: "alice", IssuedAt: 10}, nil },
		verifyRevokedFn: func(context.Context, string) (*firebaseauth.Token, error) { return &firebaseauth.Token{UID: "bob", IssuedAt: 10}, nil },
	}
	verifier := newWithVerifier(client, 60*time.Second, 100, time.Now)

	if uid, err := verifier.Verify(context.Background(), "tok"); err == nil || uid != "" {
		t.Fatalf("expected mismatch error, got uid=%q err=%v", uid, err)
	}
	verifier.mu.Lock()
	cacheLen := len(verifier.cache)
	verifier.mu.Unlock()
	if cacheLen != 0 {
		t.Fatalf("cache must stay empty on mismatch, got %d entries", cacheLen)
	}
}

func TestVerifyDifferentIATDoesNotShareCacheEntry(t *testing.T) {
	var currentIAT atomic.Int64
	currentIAT.Store(100)
	client := &adversarialVerifier{
		verifyLocalFn: func(context.Context, string) (*firebaseauth.Token, error) {
			return &firebaseauth.Token{UID: "alice", IssuedAt: currentIAT.Load()}, nil
		},
		verifyRevokedFn: func(context.Context, string) (*firebaseauth.Token, error) {
			return &firebaseauth.Token{UID: "alice", IssuedAt: currentIAT.Load()}, nil
		},
	}
	verifier := newWithVerifier(client, 60*time.Second, 100, time.Now)

	if _, err := verifier.Verify(context.Background(), "tok-100"); err != nil {
		t.Fatal(err)
	}
	currentIAT.Store(200)
	if _, err := verifier.Verify(context.Background(), "tok-200"); err != nil {
		t.Fatal(err)
	}
	if got := client.revokedCalls.Load(); got != 2 {
		t.Fatalf("revokedCalls=%d want 2 for distinct IssuedAt claims", got)
	}
}

func TestVerifyConcurrentMixedTokensAndEvictionStress(t *testing.T) {
	var nowUnix atomic.Int64
	nowUnix.Store(1_700_000_000)
	parseTestBearer := func(bearer string) (string, int64) {
		uid, rawIAT, ok := strings.Cut(bearer, ":")
		if !ok {
			return "", 0
		}
		iat, _ := strconv.ParseInt(rawIAT, 10, 64)
		return uid, iat
	}
	client := &adversarialVerifier{
		verifyLocalFn: func(_ context.Context, bearer string) (*firebaseauth.Token, error) {
			uid, iat := parseTestBearer(bearer)
			return &firebaseauth.Token{UID: uid, IssuedAt: iat}, nil
		},
		verifyRevokedFn: func(_ context.Context, bearer string) (*firebaseauth.Token, error) {
			uid, iat := parseTestBearer(bearer)
			if iat%5 == 0 {
				return nil, errors.New("revoked")
			}
			return &firebaseauth.Token{UID: uid, IssuedAt: iat}, nil
		},
	}
	verifier := newWithVerifier(client, 10*time.Second, 4, func() time.Time { return time.Unix(nowUnix.Load(), 0) })

	var wg sync.WaitGroup
	for g := 0; g < 32; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for step := 0; step < 25; step++ {
				if step%7 == 0 {
					nowUnix.Add(5)
				}
				iat := int64((id*step)%10 + 1)
				bearer := fmt.Sprintf("user-%d:%d", (id+step)%6, iat)
				uid, err := verifier.Verify(context.Background(), bearer)
				if iat%5 == 0 {
					if err == nil {
						t.Errorf("expected error for revoked bearer %s", bearer)
					}
				} else if err != nil || uid == "" {
					t.Errorf("unexpected verify error for %s: uid=%q err=%v", bearer, uid, err)
				}
			}
		}(g)
	}
	wg.Wait()

	verifier.mu.Lock()
	size := len(verifier.cache)
	verifier.mu.Unlock()
	if size > 4 {
		t.Fatalf("cache size=%d exceeds maxEntries=4", size)
	}
}
