package server

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"pocketledger/internal/protocol"
	"strconv"
	"strings"
	"testing"
)

type fakeAuth struct{}

func (fakeAuth) Verify(_ context.Context, token string) (string, error) {
	if token == "alice" || token == "bob" {
		return token, nil
	}
	return "", errors.New("bad token")
}

type fakeStore struct {
	owner string
	calls int
}

func (s *fakeStore) Sync(_ context.Context, owner string, r protocol.Request) (protocol.Response, error) {
	s.owner = owner
	s.calls++
	return protocol.Response{Protocol: 1, Cursor: r.Cursor, Acknowledged: []string{}, Changes: []protocol.Operation{}}, nil
}
func TestIdentityAndRequestBoundaries(t *testing.T) {
	storage := &fakeStore{}
	app := &Server{Auth: fakeAuth{}, Store: storage, Origins: map[string]bool{"https://ledger.test": true}}
	cases := []struct {
		name, token, body, origin string
		status                    int
	}{
		{"missing token", "", `{"protocol":1,"ledgerId":"main","cursor":"0","operations":[]}`, "", 401},
		{"wrong token", "invalid", `{}`, "", 401},
		{"invalid protocol", "alice", `{"protocol":2,"ledgerId":"main","cursor":"0","operations":[]}`, "", 400},
		{"forged owner rejected", "alice", `{"owner":"bob","protocol":1,"ledgerId":"main","cursor":"0","operations":[]}`, "", 400},
		{"unlisted origin", "alice", `{}`, "https://evil.test", 403},
		{"valid alice", "alice", `{"protocol":1,"ledgerId":"main","cursor":"0","operations":[]}`, "https://ledger.test", 200},
		{"valid bob", "bob", `{"protocol":1,"ledgerId":"main","cursor":"0","operations":[]}`, "", 200},
		{"trailing body", "alice", `{"protocol":1,"ledgerId":"main","cursor":"0","operations":[]} {}`, "", 400},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			request := httptest.NewRequest("POST", "/v1/sync", strings.NewReader(c.body))
			request.Header.Set("Content-Type", "application/json")
			if c.token != "" {
				request.Header.Set("Authorization", "Bearer "+c.token)
			}
			if c.origin != "" {
				request.Header.Set("Origin", c.origin)
			}
			response := httptest.NewRecorder()
			app.ServeHTTP(response, request)
			if response.Code != c.status {
				t.Fatalf("status=%d body=%s", response.Code, response.Body.String())
			}
			if c.status == 200 {
				if storage.owner != c.token {
					t.Fatal("owner was not taken from verified identity")
				}
				var result protocol.Response
				if json.Unmarshal(response.Body.Bytes(), &result) != nil {
					t.Fatal("invalid response")
				}
			}
		})
	}
	if storage.calls != 2 {
		t.Fatalf("invalid requests reached storage: %d", storage.calls)
	}
}

func TestContentTypeHeaderParsing(t *testing.T) {
	storage := &fakeStore{}
	app := &Server{Auth: fakeAuth{}, Store: storage, Origins: map[string]bool{}}
	cases := []struct {
		name        string
		contentType string
		status      int
	}{
		{"uppercase with charset and spaces", "Application/JSON ; charset=utf-8", 200},
		{"plain text rejected", "text/plain", 415},
		{"missing content type rejected", "", 415},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			req := httptest.NewRequest("POST", "/v1/sync", strings.NewReader(`{"protocol":1,"ledgerId":"main","cursor":"0","operations":[]}`))
			req.Header.Set("Authorization", "Bearer alice")
			if c.contentType != "" {
				req.Header.Set("Content-Type", c.contentType)
			}
			res := httptest.NewRecorder()
			app.ServeHTTP(res, req)
			if res.Code != c.status {
				t.Fatalf("status=%d body=%s", res.Code, res.Body.String())
			}
		})
	}
}

type largeStore struct {
	changes []protocol.Operation
}

func (s *largeStore) Sync(_ context.Context, _ string, r protocol.Request) (protocol.Response, error) {
	return protocol.Response{
		Protocol:     1,
		Cursor:       strconv.Itoa(len(s.changes)),
		Acknowledged: []string{},
		Changes:      s.changes,
	}, nil
}

func makeTestOperation(i int, desc string) protocol.Operation {
	return protocol.Operation{
		Protocol: 1,
		ID:       "op-" + strconv.Itoa(i),
		LedgerID: "main",
		DeviceID: "00000000-0000-4000-8000-000000000001",
		RecordID: "rec-" + strconv.Itoa(i),
		Clock:    "001700000000000:000001:00000000-0000-4000-8000-000000000001",
		Kind:     "put",
		Fields: map[string]json.RawMessage{
			"amount":      json.RawMessage("1234"),
			"date":        json.RawMessage(`"2026-05-01"`),
			"description": json.RawMessage(strconv.Quote(desc)),
			"category":    json.RawMessage(`"Food & drink"`),
			"type":        json.RawMessage(`"expense"`),
		},
		Restores: []string{},
	}
}

func TestResponseGzipCompression(t *testing.T) {
	ops := make([]protocol.Operation, 12)
	for i := range ops {
		ops[i] = makeTestOperation(i, "Coffee Shop With Long Name")
	}
	largeApp := &Server{Auth: fakeAuth{}, Store: &largeStore{changes: ops}}
	smallApp := &Server{Auth: fakeAuth{}, Store: &fakeStore{}}

	t.Run("small response stays uncompressed even when client accepts gzip", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/v1/sync", strings.NewReader(`{"protocol":1,"ledgerId":"main","cursor":"0","operations":[]}`))
		req.Header.Set("Authorization", "Bearer alice")
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept-Encoding", "gzip")
		res := httptest.NewRecorder()
		smallApp.ServeHTTP(res, req)
		if res.Code != 200 {
			t.Fatalf("status=%d", res.Code)
		}
		if got := res.Header().Get("Content-Encoding"); got != "" {
			t.Fatalf("unexpected Content-Encoding=%q", got)
		}
		if !strings.Contains(strings.Join(res.Header().Values("Vary"), ","), "Accept-Encoding") {
			t.Fatalf("missing Vary: Accept-Encoding header: %v", res.Header())
		}
	})

	t.Run("large response compresses with gzip when accepted", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/v1/sync", strings.NewReader(`{"protocol":1,"ledgerId":"main","cursor":"0","operations":[]}`))
		req.Header.Set("Authorization", "Bearer alice")
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept-Encoding", "deflate, gzip;q=0.8")
		res := httptest.NewRecorder()
		largeApp.ServeHTTP(res, req)
		if res.Code != 200 {
			t.Fatalf("status=%d", res.Code)
		}
		if got := res.Header().Get("Content-Encoding"); got != "gzip" {
			t.Fatalf("Content-Encoding=%q want gzip", got)
		}
		zr, err := gzip.NewReader(bytes.NewReader(res.Body.Bytes()))
		if err != nil {
			t.Fatalf("gzip reader failed: %v", err)
		}
		raw, err := io.ReadAll(zr)
		zr.Close()
		if err != nil {
			t.Fatalf("gzip read failed: %v", err)
		}
		var body protocol.Response
		if err := json.Unmarshal(raw, &body); err != nil {
			t.Fatalf("invalid json after gunzip: %v", err)
		}
		if len(body.Changes) != len(ops) {
			t.Fatalf("changes=%d want %d", len(body.Changes), len(ops))
		}
		if len(res.Body.Bytes()) >= len(raw) {
			t.Fatalf("compressed size %d not smaller than raw %d", len(res.Body.Bytes()), len(raw))
		}
	})

	t.Run("large response skips gzip when q=0", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/v1/sync", strings.NewReader(`{"protocol":1,"ledgerId":"main","cursor":"0","operations":[]}`))
		req.Header.Set("Authorization", "Bearer alice")
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept-Encoding", "gzip;q=0")
		res := httptest.NewRecorder()
		largeApp.ServeHTTP(res, req)
		if res.Code != 200 {
			t.Fatalf("status=%d", res.Code)
		}
		if got := res.Header().Get("Content-Encoding"); got != "" {
			t.Fatalf("unexpected Content-Encoding=%q when q=0", got)
		}
	})
}

func TestServerGzip500OpPayloadReduction(t *testing.T) {
	ops := make([]protocol.Operation, protocol.PageSize)
	for i := range ops {
		ops[i] = makeTestOperation(i, "Merchant Purchase #"+strconv.Itoa(i%37)+" Grocery & Household")
	}
	app := &Server{Auth: fakeAuth{}, Store: &largeStore{changes: ops}}
	reqBody := `{"protocol":1,"ledgerId":"main","cursor":"0","operations":[]}`

	rawReq := httptest.NewRequest(http.MethodPost, "/v1/sync", strings.NewReader(reqBody))
	rawReq.Header.Set("Authorization", "Bearer alice")
	rawReq.Header.Set("Content-Type", "application/json")
	rawRes := httptest.NewRecorder()
	app.ServeHTTP(rawRes, rawReq)
	if rawRes.Code != 200 {
		t.Fatalf("raw status=%d", rawRes.Code)
	}

	gzReq := httptest.NewRequest(http.MethodPost, "/v1/sync", strings.NewReader(reqBody))
	gzReq.Header.Set("Authorization", "Bearer alice")
	gzReq.Header.Set("Content-Type", "application/json")
	gzReq.Header.Set("Accept-Encoding", "gzip")
	gzRes := httptest.NewRecorder()
	app.ServeHTTP(gzRes, gzReq)
	if gzRes.Code != 200 || gzRes.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("gz status=%d enc=%q", gzRes.Code, gzRes.Header().Get("Content-Encoding"))
	}

	zr, err := gzip.NewReader(bytes.NewReader(gzRes.Body.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	unpacked, err := io.ReadAll(zr)
	zr.Close()
	if err != nil {
		t.Fatal(err)
	}
	var decoded protocol.Response
	if err := json.Unmarshal(unpacked, &decoded); err != nil || len(decoded.Changes) != protocol.PageSize {
		t.Fatalf("gunzip decode failed: err=%v len=%d", err, len(decoded.Changes))
	}

	rawBytes := rawRes.Body.Len()
	gzBytes := gzRes.Body.Len()
	reduction := 100.0 * (1.0 - float64(gzBytes)/float64(rawBytes))
	if gzBytes >= rawBytes/4 {
		t.Fatalf("expected >75%% reduction on 500 ops, got raw=%d gz=%d (%.1f%%)", rawBytes, gzBytes, reduction)
	}
	t.Logf("500-op sync response: raw=%d B, gzip=%d B (%.1f%% smaller)", rawBytes, gzBytes, reduction)
}

func BenchmarkServerSyncGzip500Ops(b *testing.B) {
	ops := make([]protocol.Operation, protocol.PageSize)
	for i := range ops {
		ops[i] = makeTestOperation(i, "Merchant Purchase #"+strconv.Itoa(i%37)+" Grocery & Household")
	}
	app := &Server{Auth: fakeAuth{}, Store: &largeStore{changes: ops}}
	reqBody := `{"protocol":1,"ledgerId":"main","cursor":"0","operations":[]}`
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		req := httptest.NewRequest(http.MethodPost, "/v1/sync", strings.NewReader(reqBody))
		req.Header.Set("Authorization", "Bearer alice")
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept-Encoding", "gzip")
		res := httptest.NewRecorder()
		app.ServeHTTP(res, req)
		if res.Code != 200 {
			b.Fatalf("status=%d", res.Code)
		}
	}
}
