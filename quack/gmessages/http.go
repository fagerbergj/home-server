package main

import (
	"bytes"
	"crypto/subtle"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

func NewHandler(store *Store, bridge BridgeController, token string, now func() time.Time) http.Handler {
	if now == nil {
		now = time.Now
	}
	mux := http.NewServeMux()

	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	})

	authed := func(h http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if token != "" {
				got := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
				if subtle.ConstantTimeCompare([]byte(got), []byte(token)) != 1 {
					writeError(w, http.StatusUnauthorized, "unauthorized")
					return
				}
			}
			h(w, r)
		}
	}

	mux.HandleFunc("GET /status", authed(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, bridge.Status())
	}))

	mux.HandleFunc("POST /pair/start", authed(func(w http.ResponseWriter, r *http.Request) {
		rawBody, err := io.ReadAll(io.LimitReader(r.Body, 64*1024+1))
		if err != nil {
			writeError(w, http.StatusBadRequest, "failed to read request body")
			return
		}
		if len(rawBody) > 64*1024 {
			writeError(w, http.StatusRequestEntityTooLarge, "request body too large")
			return
		}
		trimmed := bytes.TrimSpace(rawBody)
		if len(trimmed) > 0 {
			var body struct {
				Cookies json.RawMessage `json:"cookies"`
			}
			if err := json.Unmarshal(trimmed, &body); err != nil {
				writeError(w, http.StatusBadRequest, "malformed JSON body")
				return
			}
			if len(bytes.TrimSpace(body.Cookies)) > 0 && string(bytes.TrimSpace(body.Cookies)) != "null" {
				cookies, err := decodeCookiesField(body.Cookies)
				if err != nil {
					writeError(w, http.StatusBadRequest, err.Error())
					return
				}
				st, err := bridge.StartGooglePairing(r.Context(), cookies)
				if err != nil {
					writeError(w, http.StatusBadGateway, err.Error())
					return
				}
				writeJSON(w, http.StatusOK, st)
				return
			}
		}
		st, err := bridge.StartPairing(r.Context())
		if err != nil {
			writeError(w, http.StatusBadGateway, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, st)
	}))

	mux.HandleFunc("POST /pair/cancel", authed(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, bridge.CancelPairing())
	}))

	mux.HandleFunc("POST /pair/disconnect", authed(func(w http.ResponseWriter, r *http.Request) {
		clearData := r.URL.Query().Get("clearData") == "true"
		st, err := bridge.Disconnect(r.Context(), clearData)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, st)
	}))

	mux.HandleFunc("POST /sync", authed(func(w http.ResponseWriter, r *http.Request) {
		convs, msgs, err := bridge.SyncNow(r.Context())
		if err != nil {
			writeError(w, http.StatusBadGateway, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"conversationCount": convs,
			"messageCount":      msgs,
			"status":            bridge.Status(),
		})
	}))

	mux.HandleFunc("GET /conversations", authed(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		limit := parseInt(q.Get("limit"), 30)
		unreadOnly := q.Get("unreadOnly") == "true"
		convs, err := store.ListConversations(q.Get("q"), unreadOnly, limit)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"conversations": convs})
	}))

	mux.HandleFunc("GET /conversations/{id}/messages", authed(func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		q := r.URL.Query()
		limit := parseInt(q.Get("limit"), 50)
		beforeMs := parseInt64(q.Get("before"), 0)
		conv, err := store.GetConversation(id)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		msgs, err := store.ListMessages(id, limit, beforeMs)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"conversation": conv, "messages": msgs})
	}))

	mux.HandleFunc("GET /search", authed(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		query := strings.TrimSpace(q.Get("q"))
		if query == "" {
			writeError(w, http.StatusBadRequest, "q is required")
			return
		}
		limit := parseInt(q.Get("limit"), 30)
		hits, err := store.SearchMessages(query, q.Get("conversationId"), limit)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"query": query, "results": hits})
	}))

	mux.HandleFunc("GET /unanswered", authed(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		days := parseInt(q.Get("days"), 14)
		if days <= 0 || days > 365 {
			days = 14
		}
		limit := parseInt(q.Get("limit"), 25)
		sinceMs := now().Add(-time.Duration(days) * 24 * time.Hour).UnixMilli()
		threads, err := store.Unanswered(sinceMs, limit)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"days": days, "threads": threads})
	}))

	return mux
}

func decodeCookiesField(raw json.RawMessage) (map[string]string, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) > 0 && trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return nil, err
		}
		return ParseGoogleCookies(s)
	}
	var m map[string]string
	if err := json.Unmarshal(trimmed, &m); err != nil {
		return nil, err
	}
	return ValidateGoogleCookies(m)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func parseInt(s string, fallback int) int {
	if s == "" {
		return fallback
	}
	n, err := strconv.Atoi(s)
	if err != nil {
		return fallback
	}
	return n
}

func parseInt64(s string, fallback int64) int64 {
	if s == "" {
		return fallback
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		return fallback
	}
	return n
}
