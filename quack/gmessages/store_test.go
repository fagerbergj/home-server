package main

import (
	"testing"
	"time"
)

func TestStoreConversationsMessagesSearchAndUnanswered(t *testing.T) {
	st, err := OpenStore(":memory:")
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	now := time.Date(2026, 12, 8, 17, 0, 0, 0, time.UTC)
	if err := st.UpsertConversation(Conversation{
		ID:            "c1",
		Name:          "Mom",
		Unread:        true,
		LastMessageMs: now.Add(-10 * time.Minute).UnixMilli(),
		LatestPreview: "Can you bring dessert Thursday?",
		LatestFromMe:  false,
		Participants:  []Participant{{ID: "p1", Name: "Mom", Number: "+15550101"}},
	}); err != nil {
		t.Fatalf("upsert c1: %v", err)
	}
	if err := st.UpsertConversation(Conversation{
		ID:            "c2",
		Name:          "Alex",
		LastMessageMs: now.Add(-20 * time.Minute).UnixMilli(),
		LatestPreview: "Sounds good, see you then!",
		LatestFromMe:  true,
	}); err != nil {
		t.Fatalf("upsert c2: %v", err)
	}

	msgs := []Message{
		{ID: "m1", ConversationID: "c1", SenderID: "1", SenderName: "Me", FromMe: true, Body: "Hey Mom!", TimestampMs: now.Add(-30 * time.Minute).UnixMilli()},
		{ID: "m2", ConversationID: "c1", SenderID: "p1", SenderName: "Mom", FromMe: false, Body: "Dinner is at 6pm", TimestampMs: now.Add(-15 * time.Minute).UnixMilli()},
		{ID: "m3", ConversationID: "c1", SenderID: "p1", SenderName: "Mom", FromMe: false, Body: "Can you bring dessert Thursday?", TimestampMs: now.Add(-10 * time.Minute).UnixMilli()},
		{ID: "m4", ConversationID: "c2", SenderID: "p2", SenderName: "Alex", FromMe: false, Body: "Still on for golf?", TimestampMs: now.Add(-25 * time.Minute).UnixMilli()},
		{ID: "m5", ConversationID: "c2", SenderID: "1", SenderName: "Me", FromMe: true, Body: "Sounds good, see you then!", TimestampMs: now.Add(-20 * time.Minute).UnixMilli()},
	}
	for _, m := range msgs {
		if err := st.UpsertMessage(m); err != nil {
			t.Fatalf("upsert %s: %v", m.ID, err)
		}
	}

	convs, err := st.ListConversations("", false, 20)
	if err != nil || len(convs) != 2 || convs[0].ID != "c1" {
		t.Fatalf("expected c1 first, got %+v err=%v", convs, err)
	}

	unread, err := st.ListConversations("", true, 20)
	if err != nil || len(unread) != 1 || unread[0].ID != "c1" {
		t.Fatalf("expected 1 unread conv, got %+v err=%v", unread, err)
	}

	read, err := st.ListMessages("c1", 10, 0)
	if err != nil || len(read) != 3 || read[0].ID != "m1" || read[2].ID != "m3" {
		t.Fatalf("expected chronological messages m1..m3, got %+v err=%v", read, err)
	}

	hits, err := st.SearchMessages("dessert", "", 10)
	if err != nil || len(hits) != 1 || hits[0].ID != "m3" || hits[0].ConversationName != "Mom" {
		t.Fatalf("expected FTS hit m3, got %+v err=%v", hits, err)
	}

	unanswered, err := st.Unanswered(now.Add(-24*time.Hour).UnixMilli(), 10)
	if err != nil || len(unanswered) != 1 || unanswered[0].ID != "c1" || unanswered[0].PendingReplyCount != 2 {
		t.Fatalf("expected c1 with 2 pending replies, got %+v err=%v", unanswered, err)
	}

	cCount, mCount, err := st.Counts()
	if err != nil || cCount != 2 || mCount != 5 {
		t.Fatalf("unexpected counts %d/%d err=%v", cCount, mCount, err)
	}
}
