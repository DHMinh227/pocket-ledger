package server

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"

	"pocketledger/internal/protocol"
	"pocketledger/internal/store"
)

type Authenticator interface {
	Verify(context.Context, string) (string, error)
}
type Store interface {
	Sync(context.Context, string, protocol.Request) (protocol.Response, error)
}
type CheckpointStore interface {
	Checkpoint(context.Context, string, protocol.Request) (protocol.Response, error)
}
type Server struct {
	Auth    Authenticator
	Store   Store
	Origins map[string]bool
}

const gzipMinBytes = 1024

func acceptsGzip(header string) bool {
	for _, part := range strings.Split(header, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		segments := strings.Split(part, ";")
		if !strings.EqualFold(strings.TrimSpace(segments[0]), "gzip") {
			continue
		}
		q := 1.0
		for _, param := range segments[1:] {
			kv := strings.SplitN(strings.TrimSpace(param), "=", 2)
			if len(kv) == 2 && strings.EqualFold(strings.TrimSpace(kv[0]), "q") {
				parsed, err := strconv.ParseFloat(strings.TrimSpace(kv[1]), 64)
				if err != nil {
					q = 0
				} else {
					q = parsed
				}
			}
		}
		return q > 0
	}
	return false
}

func write(w http.ResponseWriter, r *http.Request, code int, body any) {
	var raw bytes.Buffer
	if err := json.NewEncoder(&raw).Encode(body); err != nil {
		slog.Error("encode response failed", "error", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Add("Vary", "Accept-Encoding")
	payload := raw.Bytes()
	if len(payload) > gzipMinBytes && r != nil && acceptsGzip(r.Header.Get("Accept-Encoding")) {
		var compressed bytes.Buffer
		gz := gzip.NewWriter(&compressed)
		if _, err := gz.Write(payload); err == nil {
			if err := gz.Close(); err == nil {
				w.Header().Set("Content-Encoding", "gzip")
				w.Header().Set("Content-Length", strconv.Itoa(compressed.Len()))
				w.WriteHeader(code)
				w.Write(compressed.Bytes())
				return
			}
		}
	}
	w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
	w.WriteHeader(code)
	w.Write(payload)
}
func failure(w http.ResponseWriter, r *http.Request, code int, message string) {
	write(w, r, code, map[string]string{"error": message})
}
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	origin := r.Header.Get("Origin")
	if origin != "" {
		w.Header().Add("Vary", "Origin")
		if !s.Origins[origin] {
			failure(w, r, 403, "origin is not allowed")
			return
		}
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Set("Access-Control-Allow-Methods", "POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
	}
	if r.Method == http.MethodOptions {
		w.WriteHeader(204)
		return
	}
	if r.URL.Path == "/healthz" && r.Method == http.MethodGet {
		write(w, r, 200, map[string]string{"status": "ok"})
		return
	}
	if r.URL.Path != "/v1/sync" && r.URL.Path != "/v1/checkpoint" {
		failure(w, r, 404, "not found")
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST")
		failure(w, r, 405, "use POST")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	authorization := r.Header.Get("Authorization")
	if !strings.HasPrefix(authorization, "Bearer ") {
		failure(w, r, 401, "sign in to sync")
		return
	}
	owner, err := s.Auth.Verify(ctx, strings.TrimPrefix(authorization, "Bearer "))
	if err != nil || owner == "" {
		failure(w, r, 401, "sign-in is invalid, expired, or revoked")
		return
	}
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		failure(w, r, 415, "use application/json")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1024*1024)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	var request protocol.Request
	if err = decoder.Decode(&request); err != nil {
		failure(w, r, 400, "invalid sync request")
		return
	}
	if err = decoder.Decode(new(any)); !errors.Is(err, io.EOF) {
		failure(w, r, 400, "request must contain one JSON object")
		return
	}
	if err = request.Validate(time.Now()); err != nil {
		failure(w, r, 400, err.Error())
		return
	}
	var result protocol.Response
	if r.URL.Path == "/v1/checkpoint" {
		if len(request.Operations) > 0 {
			failure(w, r, 400, "checkpoints cannot upload changes")
			return
		}
		checkpoint, ok := s.Store.(CheckpointStore)
		if !ok {
			failure(w, r, 503, "checkpoints unavailable")
			return
		}
		result, err = checkpoint.Checkpoint(ctx, owner, request)
	} else {
		if request.Through != "" {
			failure(w, r, 400, "through is only valid for checkpoints")
			return
		}
		result, err = s.Store.Sync(ctx, owner, request)
	}
	if err != nil {
		if errors.Is(err, store.ErrCursor) || errors.Is(err, store.ErrOperation) || errors.Is(err, store.ErrCapacity) {
			failure(w, r, 409, err.Error())
			return
		}
		slog.Error("sync failed", "error", err)
		failure(w, r, 503, "sync storage unavailable; your pending changes are safe on this device")
		return
	}
	write(w, r, 200, result)
}
