package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

type Participant struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	Number          string `json:"number,omitempty"`
	FormattedNumber string `json:"formattedNumber,omitempty"`
	IsMe            bool   `json:"isMe,omitempty"`
}

type Conversation struct {
	ID            string        `json:"id"`
	Name          string        `json:"name"`
	IsGroup       bool          `json:"isGroup"`
	Unread        bool          `json:"unread"`
	LastMessageMs int64         `json:"lastMessageMs"`
	LastMessageAt string        `json:"lastMessageAt,omitempty"`
	LatestPreview string        `json:"latestPreview,omitempty"`
	LatestFromMe  bool          `json:"latestFromMe"`
	Participants  []Participant `json:"participants,omitempty"`
}

type Message struct {
	ID             string `json:"id"`
	ConversationID string `json:"conversationId"`
	SenderID       string `json:"senderId,omitempty"`
	SenderName     string `json:"senderName,omitempty"`
	FromMe         bool   `json:"fromMe"`
	Body           string `json:"body"`
	TimestampMs    int64  `json:"timestampMs"`
	Timestamp      string `json:"timestamp"`
	MediaType      string `json:"mediaType,omitempty"`
	Status         int    `json:"status,omitempty"`
}

type SearchHit struct {
	Message
	ConversationName string `json:"conversationName"`
	IsGroup          bool   `json:"isGroup"`
}

type UnansweredThread struct {
	Conversation
	LastMessageBody   string `json:"lastMessageBody"`
	LastSenderName    string `json:"lastSenderName,omitempty"`
	PendingReplyCount int    `json:"pendingReplyCount"`
}

type Store struct {
	db *sql.DB
}

func OpenStore(path string) (*Store, error) {
	dsn := path
	if path != ":memory:" {
		dsn = path + "?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(ON)"
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if err := initSchema(db); err != nil {
		_ = db.Close()
		return nil, err
	}
	return &Store{db: db}, nil
}

func initSchema(db *sql.DB) error {
	_, err := db.Exec(`
		CREATE TABLE IF NOT EXISTS conversations (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL DEFAULT '',
			is_group INTEGER NOT NULL DEFAULT 0,
			unread INTEGER NOT NULL DEFAULT 0,
			last_message_ms INTEGER NOT NULL DEFAULT 0,
			latest_preview TEXT NOT NULL DEFAULT '',
			latest_from_me INTEGER NOT NULL DEFAULT 0,
			participants_json TEXT NOT NULL DEFAULT '[]',
			updated_at_ms INTEGER NOT NULL DEFAULT 0
		);
		CREATE INDEX IF NOT EXISTS idx_conversations_last_msg ON conversations(last_message_ms DESC);

		CREATE TABLE IF NOT EXISTS messages (
			id TEXT PRIMARY KEY,
			conversation_id TEXT NOT NULL,
			sender_id TEXT NOT NULL DEFAULT '',
			sender_name TEXT NOT NULL DEFAULT '',
			from_me INTEGER NOT NULL DEFAULT 0,
			body TEXT NOT NULL DEFAULT '',
			timestamp_ms INTEGER NOT NULL DEFAULT 0,
			media_type TEXT NOT NULL DEFAULT '',
			status INTEGER NOT NULL DEFAULT 0
		);
		CREATE INDEX IF NOT EXISTS idx_messages_conv_ts ON messages(conversation_id, timestamp_ms DESC);
		CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(timestamp_ms DESC);

		CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
			message_id UNINDEXED,
			conversation_id UNINDEXED,
			sender_name,
			body
		);

		CREATE TABLE IF NOT EXISTS meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);
	`)
	return err
}

func (s *Store) Close() error {
	return s.db.Close()
}

func (s *Store) SetMeta(key, value string) error {
	_, err := s.db.Exec(
		`INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
		key, value,
	)
	return err
}

func (s *Store) GetMeta(key string) (string, error) {
	var val string
	err := s.db.QueryRow(`SELECT value FROM meta WHERE key = ?`, key).Scan(&val)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return val, err
}

func (s *Store) ClearData() error {
	_, err := s.db.Exec(`DELETE FROM messages_fts; DELETE FROM messages; DELETE FROM conversations; DELETE FROM meta WHERE key IN ('last_sync_at', 'phone_id');`)
	return err
}

func (s *Store) Counts() (conversations int, messages int, err error) {
	if err = s.db.QueryRow(`SELECT COUNT(*) FROM conversations`).Scan(&conversations); err != nil {
		return 0, 0, err
	}
	if err = s.db.QueryRow(`SELECT COUNT(*) FROM messages`).Scan(&messages); err != nil {
		return 0, 0, err
	}
	return conversations, messages, nil
}

func (s *Store) UpsertConversation(c Conversation) error {
	if c.ID == "" {
		return nil
	}
	pJSON, err := json.Marshal(c.Participants)
	if err != nil {
		return err
	}
	nowMs := time.Now().UnixMilli()
	_, err = s.db.Exec(`
		INSERT INTO conversations(id, name, is_group, unread, last_message_ms, latest_preview, latest_from_me, participants_json, updated_at_ms)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE conversations.name END,
			is_group = excluded.is_group,
			unread = excluded.unread,
			last_message_ms = MAX(conversations.last_message_ms, excluded.last_message_ms),
			latest_preview = CASE WHEN excluded.last_message_ms >= conversations.last_message_ms AND excluded.latest_preview <> '' THEN excluded.latest_preview ELSE conversations.latest_preview END,
			latest_from_me = CASE WHEN excluded.last_message_ms >= conversations.last_message_ms THEN excluded.latest_from_me ELSE conversations.latest_from_me END,
			participants_json = CASE WHEN excluded.participants_json <> '[]' AND excluded.participants_json <> 'null' THEN excluded.participants_json ELSE conversations.participants_json END,
			updated_at_ms = excluded.updated_at_ms
	`, c.ID, c.Name, boolInt(c.IsGroup), boolInt(c.Unread), c.LastMessageMs, c.LatestPreview, boolInt(c.LatestFromMe), string(pJSON), nowMs)
	return err
}

func (s *Store) UpsertMessage(m Message) error {
	if m.ID == "" || m.ConversationID == "" {
		return nil
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	_, err = tx.Exec(`
		INSERT INTO messages(id, conversation_id, sender_id, sender_name, from_me, body, timestamp_ms, media_type, status)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			sender_id = CASE WHEN excluded.sender_id <> '' THEN excluded.sender_id ELSE messages.sender_id END,
			sender_name = CASE WHEN excluded.sender_name <> '' THEN excluded.sender_name ELSE messages.sender_name END,
			from_me = excluded.from_me,
			body = CASE WHEN excluded.body <> '' THEN excluded.body ELSE messages.body END,
			timestamp_ms = MAX(messages.timestamp_ms, excluded.timestamp_ms),
			media_type = CASE WHEN excluded.media_type <> '' THEN excluded.media_type ELSE messages.media_type END,
			status = CASE WHEN excluded.status <> 0 THEN excluded.status ELSE messages.status END
	`, m.ID, m.ConversationID, m.SenderID, m.SenderName, boolInt(m.FromMe), m.Body, m.TimestampMs, m.MediaType, m.Status)
	if err != nil {
		return err
	}

	if _, err = tx.Exec(`DELETE FROM messages_fts WHERE message_id = ?`, m.ID); err != nil {
		return err
	}
	if strings.TrimSpace(m.Body) != "" {
		if _, err = tx.Exec(
			`INSERT INTO messages_fts(message_id, conversation_id, sender_name, body) VALUES(?, ?, ?, ?)`,
			m.ID, m.ConversationID, m.SenderName, m.Body,
		); err != nil {
			return err
		}
	}

	// Keep conversation timestamp/preview current when a newer message arrives live.
	preview := m.Body
	if preview == "" && m.MediaType != "" {
		preview = "[" + m.MediaType + "]"
	}
	_, err = tx.Exec(`
		INSERT INTO conversations(id, name, is_group, unread, last_message_ms, latest_preview, latest_from_me, participants_json, updated_at_ms)
		VALUES(?, ?, 0, ?, ?, ?, ?, '[]', ?)
		ON CONFLICT(id) DO UPDATE SET
			last_message_ms = CASE WHEN excluded.last_message_ms > conversations.last_message_ms THEN excluded.last_message_ms ELSE conversations.last_message_ms END,
			latest_preview = CASE WHEN excluded.last_message_ms >= conversations.last_message_ms AND excluded.latest_preview <> '' THEN excluded.latest_preview ELSE conversations.latest_preview END,
			latest_from_me = CASE WHEN excluded.last_message_ms >= conversations.last_message_ms THEN excluded.latest_from_me ELSE conversations.latest_from_me END,
			updated_at_ms = excluded.updated_at_ms
	`, m.ConversationID, m.SenderName, boolInt(!m.FromMe), m.TimestampMs, preview, boolInt(m.FromMe), time.Now().UnixMilli())
	if err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) ListConversations(query string, unreadOnly bool, limit int) ([]Conversation, error) {
	if limit <= 0 || limit > 100 {
		limit = 30
	}
	var where []string
	var args []any
	if unreadOnly {
		where = append(where, "unread = 1")
	}
	if q := strings.TrimSpace(query); q != "" {
		like := "%" + strings.ToLower(q) + "%"
		where = append(where, "(LOWER(name) LIKE ? OR LOWER(participants_json) LIKE ? OR LOWER(latest_preview) LIKE ?)")
		args = append(args, like, like, like)
	}
	qStr := `SELECT id, name, is_group, unread, last_message_ms, latest_preview, latest_from_me, participants_json FROM conversations`
	if len(where) > 0 {
		qStr += " WHERE " + strings.Join(where, " AND ")
	}
	qStr += " ORDER BY last_message_ms DESC LIMIT ?"
	args = append(args, limit)

	rows, err := s.db.Query(qStr, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Conversation{}
	for rows.Next() {
		c, err := scanConversation(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Store) GetConversation(id string) (*Conversation, error) {
	row := s.db.QueryRow(`SELECT id, name, is_group, unread, last_message_ms, latest_preview, latest_from_me, participants_json FROM conversations WHERE id = ?`, id)
	c, err := scanConversation(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &c, nil
}

func (s *Store) ListMessages(conversationID string, limit int, beforeMs int64) ([]Message, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	args := []any{conversationID}
	qStr := `SELECT id, conversation_id, sender_id, sender_name, from_me, body, timestamp_ms, media_type, status FROM messages WHERE conversation_id = ?`
	if beforeMs > 0 {
		qStr += ` AND timestamp_ms < ?`
		args = append(args, beforeMs)
	}
	qStr += ` ORDER BY timestamp_ms DESC LIMIT ?`
	args = append(args, limit)

	rows, err := s.db.Query(qStr, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	desc := []Message{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, err
		}
		desc = append(desc, m)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// Return chronological order (oldest -> newest) for easy reading.
	for i, j := 0, len(desc)-1; i < j; i, j = i+1, j-1 {
		desc[i], desc[j] = desc[j], desc[i]
	}
	return desc, nil
}

func (s *Store) SearchMessages(query, conversationID string, limit int) ([]SearchHit, error) {
	q := strings.TrimSpace(query)
	if q == "" {
		return []SearchHit{}, nil
	}
	if limit <= 0 || limit > 100 {
		limit = 30
	}
	hits, err := s.searchFTS(q, conversationID, limit)
	if err == nil && len(hits) > 0 {
		return hits, nil
	}
	return s.searchLike(q, conversationID, limit)
}

func (s *Store) searchFTS(query, conversationID string, limit int) ([]SearchHit, error) {
	ftsQuery := buildFTSQuery(query)
	if ftsQuery == "" {
		return nil, nil
	}
	args := []any{ftsQuery}
	qStr := `
		SELECT m.id, m.conversation_id, m.sender_id, m.sender_name, m.from_me, m.body, m.timestamp_ms, m.media_type, m.status,
		       COALESCE(c.name, ''), COALESCE(c.is_group, 0)
		FROM messages_fts f
		JOIN messages m ON m.id = f.message_id
		LEFT JOIN conversations c ON c.id = m.conversation_id
		WHERE messages_fts MATCH ?
	`
	if conversationID != "" {
		qStr += ` AND m.conversation_id = ?`
		args = append(args, conversationID)
	}
	qStr += ` ORDER BY m.timestamp_ms DESC LIMIT ?`
	args = append(args, limit)
	return s.querySearchHits(qStr, args...)
}

func (s *Store) searchLike(query, conversationID string, limit int) ([]SearchHit, error) {
	like := "%" + strings.ToLower(query) + "%"
	args := []any{like, like}
	qStr := `
		SELECT m.id, m.conversation_id, m.sender_id, m.sender_name, m.from_me, m.body, m.timestamp_ms, m.media_type, m.status,
		       COALESCE(c.name, ''), COALESCE(c.is_group, 0)
		FROM messages m
		LEFT JOIN conversations c ON c.id = m.conversation_id
		WHERE (LOWER(m.body) LIKE ? OR LOWER(m.sender_name) LIKE ?)
	`
	if conversationID != "" {
		qStr += ` AND m.conversation_id = ?`
		args = append(args, conversationID)
	}
	qStr += ` ORDER BY m.timestamp_ms DESC LIMIT ?`
	args = append(args, limit)
	return s.querySearchHits(qStr, args...)
}

func (s *Store) querySearchHits(qStr string, args ...any) ([]SearchHit, error) {
	rows, err := s.db.Query(qStr, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SearchHit{}
	for rows.Next() {
		var h SearchHit
		var fromMe, isGroup int
		if err := rows.Scan(
			&h.ID, &h.ConversationID, &h.SenderID, &h.SenderName, &fromMe,
			&h.Body, &h.TimestampMs, &h.MediaType, &h.Status,
			&h.ConversationName, &isGroup,
		); err != nil {
			return nil, err
		}
		h.FromMe = fromMe != 0
		h.IsGroup = isGroup != 0
		h.Timestamp = formatMs(h.TimestampMs)
		out = append(out, h)
	}
	return out, rows.Err()
}

func (s *Store) Unanswered(sinceMs int64, limit int) ([]UnansweredThread, error) {
	if limit <= 0 || limit > 100 {
		limit = 25
	}
	rows, err := s.db.Query(`
		SELECT c.id, c.name, c.is_group, c.unread, c.last_message_ms, c.latest_preview, c.latest_from_me, c.participants_json
		FROM conversations c
		WHERE c.last_message_ms >= ? AND c.latest_from_me = 0
		ORDER BY c.last_message_ms DESC
		LIMIT ?
	`, sinceMs, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var convs []Conversation
	for rows.Next() {
		c, err := scanConversation(rows)
		if err != nil {
			return nil, err
		}
		convs = append(convs, c)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	out := make([]UnansweredThread, 0, len(convs))
	for _, c := range convs {
		thread := UnansweredThread{
			Conversation:    c,
			LastMessageBody: c.LatestPreview,
		}
		msgs, err := s.ListMessages(c.ID, 15, 0)
		if err == nil && len(msgs) > 0 {
			last := msgs[len(msgs)-1]
			if last.FromMe {
				continue
			}
			if last.Body != "" {
				thread.LastMessageBody = last.Body
			}
			thread.LastSenderName = last.SenderName
			for i := len(msgs) - 1; i >= 0; i-- {
				if msgs[i].FromMe {
					break
				}
				thread.PendingReplyCount++
			}
		} else {
			thread.PendingReplyCount = 1
		}
		out = append(out, thread)
	}
	return out, nil
}

func buildFTSQuery(raw string) string {
	fields := strings.Fields(raw)
	if len(fields) == 0 {
		return ""
	}
	terms := make([]string, 0, len(fields))
	for _, f := range fields {
		clean := strings.ReplaceAll(f, `"`, `""`)
		terms = append(terms, fmt.Sprintf(`"%s"*`, clean))
	}
	return strings.Join(terms, " AND ")
}

type scanner interface {
	Scan(dest ...any) error
}

func scanConversation(sc scanner) (Conversation, error) {
	var c Conversation
	var isGroup, unread, fromMe int
	var pJSON string
	if err := sc.Scan(&c.ID, &c.Name, &isGroup, &unread, &c.LastMessageMs, &c.LatestPreview, &fromMe, &pJSON); err != nil {
		return c, err
	}
	c.IsGroup = isGroup != 0
	c.Unread = unread != 0
	c.LatestFromMe = fromMe != 0
	c.LastMessageAt = formatMs(c.LastMessageMs)
	_ = json.Unmarshal([]byte(pJSON), &c.Participants)
	return c, nil
}

func scanMessage(sc scanner) (Message, error) {
	var m Message
	var fromMe int
	if err := sc.Scan(&m.ID, &m.ConversationID, &m.SenderID, &m.SenderName, &fromMe, &m.Body, &m.TimestampMs, &m.MediaType, &m.Status); err != nil {
		return m, err
	}
	m.FromMe = fromMe != 0
	m.Timestamp = formatMs(m.TimestampMs)
	return m, nil
}

func formatMs(ms int64) string {
	if ms <= 0 {
		return ""
	}
	return time.UnixMilli(ms).UTC().Format(time.RFC3339)
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}
