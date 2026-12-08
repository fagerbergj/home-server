package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

type fakeBridge struct {
	st Status
}

func (f *fakeBridge) Status() Status { return f.st }
func (f *fakeBridge) StartPairing(context.Context) (Status, error) {
	f.st.State = "pairing"
	f.st.QRURL = "https://support.google.com/messages/?p=web_computer#?c=test"
	f.st.QRPngDataURL = "data:image/png;base64,abc"
	return f.st, nil
}
func (f *fakeBridge) CancelPairing() Status {
	f.st.State = "unpaired"
	f.st.QRURL = ""
	f.st.QRPngDataURL = ""
	return f.st
}
func (f *fakeBridge) Disconnect(context.Context, bool) (Status, error) {
	f.st.State = "unpaired"
	return f.st, nil
}
func (f *fakeBridge) SyncNow(context.Context) (int, int, error) { return 1, 2, nil }

func TestHTTPAuthAndEndpoints(t *testing.T) {
	st, err := OpenStore(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	now := time.Date(2026, 12, 8, 17, 0, 0, 0, time.UTC)
	_ = st.UpsertConversation(Conversation{ID: "c1", Name: "Sam", LastMessageMs: now.Add(-time.Hour).UnixMilli(), LatestPreview: "Did you book the flights?", LatestFromMe: false})
	_ = st.UpsertMessage(Message{ID: "m1", ConversationID: "c1", SenderName: "Sam", FromMe: false, Body: "Did you book the flights?", TimestampMs: now.Add(-time.Hour).UnixMilli()})

	h := NewHandler(st, &fakeBridge{st: Status{State: "unpaired"}}, "secret-token", func() time.Time { return now })

	// Health stays open without token.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/health", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("health expected 200, got %d", rec.Code)
	}

	// Status requires token.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/status", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status without token expected 401, got %d", rec.Code)
	}

	// Start pairing with token.
	req := httptest.NewRequest(http.MethodPost, "/pair/start", nil)
	req.Header.Set("Authorization", "Bearer secret-token")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("pair/start expected 200, got %d", rec.Code)
	}
	var got Status
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || got.State != "pairing" || got.QRPngDataURL == "" {
		t.Fatalf("unexpected pairing status: %+v err=%v", got, err)
	}

	// Unanswered endpoint returns Sam's thread.
	req = httptest.NewRequest(http.MethodGet, "/unanswered?days=7", nil)
	req.Header.Set("Authorization", "Bearer secret-token")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("unanswered expected 200, got %d", rec.Code)
	}
	var uResp struct {
		Threads []UnansweredThread `json:"threads"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &uResp); err != nil || len(uResp.Threads) != 1 || uResp.Threads[0].Name != "Sam" {
		t.Fatalf("unexpected unanswered response: %+v err=%v", uResp, err)
	}
}
