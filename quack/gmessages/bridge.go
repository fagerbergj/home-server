package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/rs/zerolog"
	qrcode "github.com/skip2/go-qrcode"
	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
	"go.mau.fi/util/exhttp"
)

type Status struct {
	State             string `json:"state"`
	PairingMode       string `json:"pairingMode,omitempty"`
	PairingEmoji      string `json:"pairingEmoji,omitempty"`
	PairingEmojiURL   string `json:"pairingEmojiUrl,omitempty"`
	QRURL             string `json:"qrUrl,omitempty"`
	QRPngDataURL      string `json:"qrPngDataUrl,omitempty"`
	PhoneID           string `json:"phoneId,omitempty"`
	ConnectedAt       string `json:"connectedAt,omitempty"`
	LastSyncAt        string `json:"lastSyncAt,omitempty"`
	PhoneResponding   bool   `json:"phoneResponding"`
	ConversationCount int    `json:"conversationCount"`
	MessageCount      int    `json:"messageCount"`
	Error             string `json:"error,omitempty"`
}

type BridgeController interface {
	Status() Status
	StartPairing(ctx context.Context) (Status, error)
	StartGooglePairing(ctx context.Context, cookies map[string]string) (Status, error)
	CancelPairing() Status
	Disconnect(ctx context.Context, clearData bool) (Status, error)
	SyncNow(ctx context.Context) (int, int, error)
}

type Bridge struct {
	store       *Store
	sessionPath string
	log         zerolog.Logger

	mu              sync.Mutex
	cli             *libgm.Client
	auth            *libgm.AuthData
	state           string
	pairingMode     string
	pairingEmoji    string
	pairingEmojiURL string
	gaiaSession     *libgm.PairingSession
	qrURL           string
	qrPngDataURL    string
	phoneID         string
	connectedAt     time.Time
	lastSyncAt      time.Time
	phoneResponding bool
	lastErr         string
	pairCancel      context.CancelFunc
	syncRunning     bool
	selfIDs         map[string]bool
	participantName map[string]string
}

func NewBridge(store *Store, dataDir string, log zerolog.Logger) *Bridge {
	b := &Bridge{
		store:           store,
		sessionPath:     filepath.Join(dataDir, "session.json"),
		log:             log,
		state:           "unpaired",
		phoneResponding: true,
		selfIDs:         map[string]bool{"1": true},
		participantName: map[string]string{},
	}
	if pid, _ := store.GetMeta("phone_id"); pid != "" {
		b.phoneID = pid
	}
	if ts, _ := store.GetMeta("last_sync_at"); ts != "" {
		if parsed, err := time.Parse(time.RFC3339, ts); err == nil {
			b.lastSyncAt = parsed
		}
	}
	return b
}

func (b *Bridge) Start(ctx context.Context) {
	auth, err := b.loadSession()
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			b.log.Warn().Err(err).Msg("failed to load saved Google Messages session")
			b.mu.Lock()
			b.lastErr = err.Error()
			b.mu.Unlock()
		}
		return
	}
	b.mu.Lock()
	b.auth = auth
	b.state = "connecting"
	b.lastErr = ""
	cli := b.newClientLocked(auth)
	b.cli = cli
	b.mu.Unlock()

	go func() {
		if err := cli.Connect(ctx); err != nil {
			b.log.Error().Err(err).Msg("failed to connect saved Google Messages session")
			b.mu.Lock()
			if b.cli == cli {
				b.state = "error"
				b.lastErr = err.Error()
			}
			b.mu.Unlock()
		}
	}()
}

func (b *Bridge) Stop() {
	b.mu.Lock()
	if b.pairCancel != nil {
		b.pairCancel()
		b.pairCancel = nil
	}
	cli := b.cli
	b.cli = nil
	b.mu.Unlock()
	if cli != nil {
		cli.Disconnect()
	}
}

func (b *Bridge) Status() Status {
	convs, msgs, _ := b.store.Counts()
	b.mu.Lock()
	defer b.mu.Unlock()
	st := Status{
		State:             b.state,
		PairingMode:       b.pairingMode,
		PairingEmoji:      b.pairingEmoji,
		PairingEmojiURL:   b.pairingEmojiURL,
		QRURL:             b.qrURL,
		QRPngDataURL:      b.qrPngDataURL,
		PhoneID:           b.phoneID,
		PhoneResponding:   b.phoneResponding,
		ConversationCount: convs,
		MessageCount:      msgs,
		Error:             b.lastErr,
	}
	if !b.connectedAt.IsZero() {
		st.ConnectedAt = b.connectedAt.UTC().Format(time.RFC3339)
	}
	if !b.lastSyncAt.IsZero() {
		st.LastSyncAt = b.lastSyncAt.UTC().Format(time.RFC3339)
	}
	return st
}

func (b *Bridge) StartPairing(ctx context.Context) (Status, error) {
	b.mu.Lock()
	if b.state == "connected" {
		b.mu.Unlock()
		return b.Status(), nil
	}
	if b.pairCancel != nil {
		b.pairCancel()
		b.pairCancel = nil
	}
	if b.cli != nil {
		old := b.cli
		b.cli = nil
		b.mu.Unlock()
		old.Disconnect()
		b.mu.Lock()
	}
	auth := libgm.NewAuthData()
	cli := b.newClientLocked(auth)
	b.auth = auth
	b.cli = cli
	b.state = "pairing"
	b.pairingMode = "qr"
	b.pairingEmoji = ""
	b.pairingEmojiURL = ""
	b.gaiaSession = nil
	b.lastErr = ""
	b.qrURL = ""
	b.qrPngDataURL = ""
	pairCtx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	b.pairCancel = cancel
	b.mu.Unlock()

	qrURL, err := cli.StartLogin(pairCtx)
	if err != nil {
		cancel()
		b.mu.Lock()
		if b.cli == cli {
			b.state = "error"
			b.pairingMode = ""
			b.lastErr = err.Error()
			b.cli = nil
		}
		b.mu.Unlock()
		return b.Status(), err
	}
	if err := b.setQR(cli, qrURL); err != nil {
		return b.Status(), err
	}

	go b.refreshQRLoop(pairCtx, cli)
	return b.Status(), nil
}

func (b *Bridge) StartGooglePairing(ctx context.Context, cookies map[string]string) (Status, error) {
	b.mu.Lock()
	if b.state == "connected" {
		b.mu.Unlock()
		return b.Status(), nil
	}
	if b.pairCancel != nil {
		b.pairCancel()
		b.pairCancel = nil
	}
	oldCli := b.cli
	oldSess := b.gaiaSession
	b.cli = nil
	b.gaiaSession = nil
	b.mu.Unlock()

	if oldCli != nil {
		if oldSess != nil {
			_ = oldCli.CancelGaiaPairing(context.Background(), oldSess)
		}
		oldCli.Disconnect()
	}

	auth := libgm.NewAuthData()
	auth.SetCookies(cookies)

	b.mu.Lock()
	cli := b.newClientLocked(auth)
	b.auth = auth
	b.cli = cli
	b.state = "pairing"
	b.pairingMode = "google"
	b.pairingEmoji = ""
	b.pairingEmojiURL = ""
	b.qrURL = ""
	b.qrPngDataURL = ""
	b.lastErr = ""
	pairCtx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	b.pairCancel = cancel
	b.mu.Unlock()

	fail := func(err error) (Status, error) {
		cancel()
		msg := describeGaiaError(err)
		b.mu.Lock()
		if b.cli == cli {
			b.state = "unpaired"
			b.pairingMode = ""
			b.pairingEmoji = ""
			b.pairingEmojiURL = ""
			b.gaiaSession = nil
			b.lastErr = msg
			b.cli = nil
			b.auth = nil
			b.pairCancel = nil
		}
		b.mu.Unlock()
		cli.Disconnect()
		return b.Status(), errors.New(msg)
	}

	if err := cli.FetchConfig(ctx); err != nil {
		return fail(fmt.Errorf("authenticate cookies with Google Messages: %w", err))
	}
	emoji, sess, err := cli.StartGaiaPairing(ctx, pairCtx)
	if err != nil {
		return fail(err)
	}

	b.mu.Lock()
	if b.cli != cli {
		b.mu.Unlock()
		cancel()
		_ = cli.CancelGaiaPairing(context.Background(), sess)
		cli.Disconnect()
		return b.Status(), errors.New("pairing cancelled")
	}
	b.pairingEmoji = emoji
	b.pairingEmojiURL = libgm.GetEmojiSVG(emoji)
	b.gaiaSession = sess
	b.mu.Unlock()

	go b.waitGaiaPairing(pairCtx, cli, sess)
	return b.Status(), nil
}

func (b *Bridge) waitGaiaPairing(ctx context.Context, cli *libgm.Client, sess *libgm.PairingSession) {
	phoneID, err := cli.FinishGaiaPairing(ctx, sess)
	if err != nil {
		msg := describeGaiaError(err)
		b.log.Warn().Err(err).Msg("Google account pairing did not complete")
		b.mu.Lock()
		if b.cli == cli {
			b.state = "unpaired"
			b.pairingMode = ""
			b.pairingEmoji = ""
			b.pairingEmojiURL = ""
			b.gaiaSession = nil
			b.cli = nil
			b.auth = nil
			if b.pairCancel != nil {
				b.pairCancel()
				b.pairCancel = nil
			}
			if !errors.Is(err, context.Canceled) {
				b.lastErr = msg
			}
		}
		b.mu.Unlock()
		cli.Disconnect()
		return
	}

	b.mu.Lock()
	if b.cli == cli {
		b.gaiaSession = nil
		b.pairingMode = ""
		b.pairingEmoji = ""
		b.pairingEmojiURL = ""
	}
	b.mu.Unlock()

	b.handleEvent(cli, &events.PairSuccessful{PhoneID: phoneID})
	if err := cli.Reconnect(context.Background()); err != nil {
		b.log.Error().Err(err).Msg("failed to reconnect after Google account pairing")
		b.mu.Lock()
		if b.cli == cli {
			b.state = "error"
			b.lastErr = err.Error()
		}
		b.mu.Unlock()
	}
}

func describeGaiaError(err error) string {
	switch {
	case errors.Is(err, libgm.ErrNoDevicesFound):
		return "No Android phone found on this Google account — open Google Messages on your phone, tap your profile icon -> Device pairing, and sign in with the same Google account."
	case errors.Is(err, libgm.ErrPhoneInactive):
		return "Google Messages on your phone hasn't checked in recently — open Google Messages on your phone and try again."
	case errors.Is(err, libgm.ErrPhoneNotFound):
		return "Your phone isn't ready for pairing — open Google Messages on your phone and try again."
	case errors.Is(err, libgm.ErrPairingInitTimeout):
		return "Phone did not respond to pairing request — keep Google Messages open on your phone with internet access and try again."
	case errors.Is(err, events.ErrCallerNoPermission):
		return "Google blocked Messages web pairing for this account (common on Workspace or supervised accounts)."
	case errors.Is(err, libgm.ErrIncorrectEmoji):
		return "Wrong emoji selected on your phone — start pairing again."
	case errors.Is(err, libgm.ErrPairingCancelled):
		return "Pairing was cancelled on your phone."
	case errors.Is(err, libgm.ErrPairingTimeout):
		return "Pairing timed out before an emoji was tapped — try again."
	default:
		return err.Error()
	}
}

func (b *Bridge) CancelPairing() Status {
	b.mu.Lock()
	if b.pairCancel != nil {
		b.pairCancel()
		b.pairCancel = nil
	}
	if b.state == "pairing" {
		cli := b.cli
		sess := b.gaiaSession
		b.cli = nil
		b.auth = nil
		b.gaiaSession = nil
		b.state = "unpaired"
		b.pairingMode = ""
		b.pairingEmoji = ""
		b.pairingEmojiURL = ""
		b.qrURL = ""
		b.qrPngDataURL = ""
		b.mu.Unlock()
		if cli != nil {
			if sess != nil {
				_ = cli.CancelGaiaPairing(context.Background(), sess)
			}
			cli.Disconnect()
		}
		return b.Status()
	}
	b.mu.Unlock()
	return b.Status()
}

func (b *Bridge) Disconnect(ctx context.Context, clearData bool) (Status, error) {
	b.mu.Lock()
	if b.pairCancel != nil {
		b.pairCancel()
		b.pairCancel = nil
	}
	cli := b.cli
	sess := b.gaiaSession
	b.cli = nil
	b.auth = nil
	b.gaiaSession = nil
	b.state = "unpaired"
	b.pairingMode = ""
	b.pairingEmoji = ""
	b.pairingEmojiURL = ""
	b.qrURL = ""
	b.qrPngDataURL = ""
	b.connectedAt = time.Time{}
	b.lastErr = ""
	b.mu.Unlock()

	if cli != nil {
		if sess != nil {
			_ = cli.CancelGaiaPairing(context.Background(), sess)
		}
		unpairCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		_ = cli.Unpair(unpairCtx)
		cancel()
		cli.Disconnect()
	}
	_ = os.Remove(b.sessionPath)
	if clearData {
		if err := b.store.ClearData(); err != nil {
			return b.Status(), err
		}
		b.mu.Lock()
		b.phoneID = ""
		b.lastSyncAt = time.Time{}
		b.mu.Unlock()
	}
	return b.Status(), nil
}

func (b *Bridge) SyncNow(ctx context.Context) (int, int, error) {
	b.mu.Lock()
	cli := b.cli
	state := b.state
	if cli == nil || state != "connected" {
		b.mu.Unlock()
		return 0, 0, errors.New("not connected to Google Messages")
	}
	if b.syncRunning {
		b.mu.Unlock()
		convs, msgs, _ := b.store.Counts()
		return convs, msgs, nil
	}
	b.syncRunning = true
	b.mu.Unlock()

	defer func() {
		b.mu.Lock()
		b.syncRunning = false
		b.mu.Unlock()
	}()

	if err := b.syncAll(ctx, cli); err != nil {
		return 0, 0, err
	}
	convs, msgs, err := b.store.Counts()
	return convs, msgs, err
}

func (b *Bridge) newClientLocked(auth *libgm.AuthData) *libgm.Client {
	cli := libgm.NewClient(auth, nil, b.log.With().Str("component", "libgm").Logger(), exhttp.SensibleClientSettings)
	cli.SetEventHandler(func(rawEvt any) {
		b.handleEvent(cli, rawEvt)
	})
	return cli
}

func (b *Bridge) setQR(cli *libgm.Client, qrURL string) error {
	png, err := qrcode.Encode(qrURL, qrcode.Medium, 280)
	if err != nil {
		return fmt.Errorf("encode qr: %w", err)
	}
	dataURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString(png)
	b.mu.Lock()
	if b.cli == cli && b.state == "pairing" {
		b.qrURL = qrURL
		b.qrPngDataURL = dataURL
	}
	b.mu.Unlock()
	return nil
}

func (b *Bridge) refreshQRLoop(ctx context.Context, cli *libgm.Client) {
	ticker := time.NewTicker(50 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			b.mu.Lock()
			if b.cli == cli && b.state == "pairing" {
				b.state = "unpaired"
				b.qrURL = ""
				b.qrPngDataURL = ""
				b.cli = nil
				b.mu.Unlock()
				cli.Disconnect()
				return
			}
			b.mu.Unlock()
			return
		case <-ticker.C:
			b.mu.Lock()
			stillPairing := b.cli == cli && b.state == "pairing"
			b.mu.Unlock()
			if !stillPairing {
				return
			}
			nextQR, err := cli.RefreshPhoneRelay()
			if err != nil {
				b.log.Warn().Err(err).Msg("failed to refresh QR code")
				continue
			}
			_ = b.setQR(cli, nextQR)
		}
	}
}

func (b *Bridge) handleEvent(cli *libgm.Client, rawEvt any) {
	switch evt := rawEvt.(type) {
	case *events.PairSuccessful:
		b.log.Info().Str("phone_id", evt.PhoneID).Msg("Google Messages paired")
		b.mu.Lock()
		if b.cli == cli {
			if b.pairCancel != nil {
				b.pairCancel()
				b.pairCancel = nil
			}
			b.state = "connecting"
			b.qrURL = ""
			b.qrPngDataURL = ""
			b.phoneID = evt.PhoneID
			b.lastErr = ""
		}
		auth := b.auth
		b.mu.Unlock()
		_ = b.store.SetMeta("phone_id", evt.PhoneID)
		if auth != nil {
			if err := b.saveSession(auth); err != nil {
				b.log.Error().Err(err).Msg("failed to persist paired session")
			}
		}

	case *events.AuthTokenRefreshed:
		b.mu.Lock()
		auth := b.auth
		b.mu.Unlock()
		if auth != nil {
			if err := b.saveSession(auth); err != nil {
				b.log.Warn().Err(err).Msg("failed to save refreshed session")
			}
		}

	case *events.ClientReady:
		b.log.Info().Int("initial_conversations", len(evt.Conversations)).Msg("Google Messages client ready")
		b.mu.Lock()
		if b.cli == cli {
			b.state = "connected"
			b.connectedAt = time.Now().UTC()
			b.phoneResponding = true
			b.lastErr = ""
		}
		auth := b.auth
		b.mu.Unlock()
		if auth != nil {
			_ = b.saveSession(auth)
		}
		for _, conv := range evt.Conversations {
			b.ingestConversation(conv)
		}
		go func() {
			syncCtx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			if _, _, err := b.SyncNow(syncCtx); err != nil {
				b.log.Warn().Err(err).Msg("initial Google Messages sync failed")
			}
		}()

	case *gmproto.Conversation:
		b.ingestConversation(evt)

	case *gmproto.Message:
		b.ingestMessage(evt)

	case *events.PhoneNotResponding:
		b.mu.Lock()
		if b.cli == cli {
			b.phoneResponding = false
		}
		b.mu.Unlock()

	case *events.PhoneRespondingAgain:
		b.mu.Lock()
		if b.cli == cli {
			b.phoneResponding = true
		}
		b.mu.Unlock()

	case *events.ListenFatalError:
		b.log.Error().Err(evt.Error).Msg("Google Messages fatal listen error")
		b.mu.Lock()
		if b.cli == cli {
			b.state = "error"
			b.lastErr = evt.Error.Error()
		}
		b.mu.Unlock()

	case *gmproto.RevokePairData, *events.GaiaLoggedOut:
		b.log.Warn().Msg("Google Messages pairing revoked")
		b.mu.Lock()
		if b.cli == cli {
			b.state = "unpaired"
			b.pairingMode = ""
			b.pairingEmoji = ""
			b.pairingEmojiURL = ""
			b.gaiaSession = nil
			b.lastErr = "unpaired on phone"
			b.cli = nil
			b.auth = nil
		}
		b.mu.Unlock()
		_ = os.Remove(b.sessionPath)
		cli.Disconnect()
	}
}

func (b *Bridge) syncAll(ctx context.Context, cli *libgm.Client) error {
	resp, err := cli.ListConversations(ctx, &gmproto.ListConversationsRequest{
		Count:  50,
		Folder: gmproto.ListConversationsRequest_INBOX,
	})
	if err != nil {
		return fmt.Errorf("list conversations: %w", err)
	}
	convs := resp.GetConversations()
	for _, conv := range convs {
		b.ingestConversation(conv)
	}
	// Backfill recent messages for the most recent 25 conversations so search & unanswered work immediately.
	limit := len(convs)
	if limit > 25 {
		limit = 25
	}
	for i := 0; i < limit; i++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		cid := convs[i].GetConversationID()
		if cid == "" {
			continue
		}
		mResp, err := cli.FetchMessages(ctx, cid, 30, nil)
		if err != nil {
			b.log.Warn().Err(err).Str("conversation_id", cid).Msg("fetch messages failed")
			continue
		}
		for _, m := range mResp.GetMessages() {
			b.ingestMessage(m)
		}
	}
	now := time.Now().UTC()
	b.mu.Lock()
	b.lastSyncAt = now
	b.mu.Unlock()
	_ = b.store.SetMeta("last_sync_at", now.Format(time.RFC3339))
	return nil
}

func (b *Bridge) ingestConversation(conv *gmproto.Conversation) {
	if conv == nil || conv.GetConversationID() == "" {
		return
	}
	participants := make([]Participant, 0, len(conv.GetParticipants()))
	b.mu.Lock()
	for _, p := range conv.GetParticipants() {
		pid := p.GetID().GetParticipantID()
		name := strings.TrimSpace(p.GetFullName())
		if name == "" {
			name = strings.TrimSpace(p.GetFirstName())
		}
		if name == "" {
			name = strings.TrimSpace(p.GetFormattedNumber())
		}
		if name == "" {
			name = strings.TrimSpace(p.GetID().GetNumber())
		}
		if p.GetIsMe() && pid != "" {
			b.selfIDs[pid] = true
		}
		if pid != "" && name != "" {
			b.participantName[pid] = name
		}
		participants = append(participants, Participant{
			ID:              pid,
			Name:            name,
			Number:          p.GetID().GetNumber(),
			FormattedNumber: p.GetFormattedNumber(),
			IsMe:            p.GetIsMe(),
		})
	}
	b.mu.Unlock()

	latest := conv.GetLatestMessage()
	fromMe := false
	if latest != nil {
		status := latest.GetLatestMessageStatus().GetStatus()
		fromMe = latest.GetFromMe() != 0 || isOutgoingStatus(status)
	}
	c := Conversation{
		ID:            conv.GetConversationID(),
		Name:          strings.TrimSpace(conv.GetName()),
		IsGroup:       conv.GetIsGroupChat(),
		Unread:        conv.GetUnread(),
		LastMessageMs: microToMs(conv.GetLastMessageTimestamp()),
		LatestPreview: strings.TrimSpace(latest.GetDisplayContent()),
		LatestFromMe:  fromMe,
		Participants:  participants,
	}
	if c.Name == "" {
		for _, p := range participants {
			if !p.IsMe && p.Name != "" {
				c.Name = p.Name
				break
			}
		}
	}
	if err := b.store.UpsertConversation(c); err != nil {
		b.log.Warn().Err(err).Str("conversation_id", c.ID).Msg("upsert conversation failed")
	}
}

func (b *Bridge) ingestMessage(m *gmproto.Message) {
	if m == nil || m.GetMessageID() == "" || m.GetConversationID() == "" {
		return
	}
	status := m.GetMessageStatus().GetStatus()
	// Ignore tombstone/system events (>= 200) so they don't mask real replies.
	if int(status) >= 200 {
		return
	}
	var parts []string
	var mediaType string
	for _, info := range m.GetMessageInfo() {
		switch d := info.GetData().(type) {
		case *gmproto.MessageInfo_MessageContent:
			if txt := strings.TrimSpace(d.MessageContent.GetContent()); txt != "" {
				parts = append(parts, txt)
			}
		case *gmproto.MessageInfo_MediaContent:
			if mediaType == "" {
				mediaType = d.MediaContent.GetMimeType()
				if mediaType == "" {
					mediaType = "media"
				}
			}
		case *gmproto.MessageInfo_LocationContent:
			if txt := strings.TrimSpace(d.LocationContent.GetMessageContent().GetContent()); txt != "" {
				parts = append(parts, txt)
			} else if mediaType == "" {
				mediaType = "location"
			}
		}
	}
	body := strings.Join(parts, "\n")
	if body == "" && mediaType == "" {
		return
	}

	pid := m.GetParticipantID()
	sender := m.GetSenderParticipant()
	b.mu.Lock()
	fromMe := isOutgoingStatus(status) || (!isIncomingStatus(status) && (b.selfIDs[pid] || (sender != nil && sender.GetIsMe())))
	senderName := b.participantName[pid]
	b.mu.Unlock()

	if fromMe {
		senderName = "Me"
	} else if senderName == "" && sender != nil {
		senderName = strings.TrimSpace(sender.GetFullName())
		if senderName == "" {
			senderName = strings.TrimSpace(sender.GetFirstName())
		}
		if senderName == "" {
			senderName = strings.TrimSpace(sender.GetFormattedNumber())
		}
		if senderName == "" {
			senderName = strings.TrimSpace(sender.GetID().GetNumber())
		}
	}

	msg := Message{
		ID:             m.GetMessageID(),
		ConversationID: m.GetConversationID(),
		SenderID:       pid,
		SenderName:     senderName,
		FromMe:         fromMe,
		Body:           body,
		TimestampMs:    microToMs(m.GetTimestamp()),
		MediaType:      mediaType,
		Status:         int(status),
	}
	if err := b.store.UpsertMessage(msg); err != nil {
		b.log.Warn().Err(err).Str("message_id", msg.ID).Msg("upsert message failed")
	}
}

func (b *Bridge) loadSession() (*libgm.AuthData, error) {
	raw, err := os.ReadFile(b.sessionPath)
	if err != nil {
		return nil, err
	}
	var auth libgm.AuthData
	if err := json.Unmarshal(raw, &auth); err != nil {
		return nil, err
	}
	return &auth, nil
}

func (b *Bridge) saveSession(auth *libgm.AuthData) error {
	raw, err := json.Marshal(auth)
	if err != nil {
		return err
	}
	tmp := b.sessionPath + ".tmp"
	if err := os.WriteFile(tmp, raw, 0600); err != nil {
		return err
	}
	return os.Rename(tmp, b.sessionPath)
}

func microToMs(v int64) int64 {
	if v <= 0 {
		return 0
	}
	// libgm timestamps are Unix microseconds (~1.7e15); handle ms defensively too.
	if v > 1e14 {
		return v / 1000
	}
	return v
}

func isOutgoingStatus(s gmproto.MessageStatusType) bool {
	return s >= 1 && s <= 27
}

func isIncomingStatus(s gmproto.MessageStatusType) bool {
	return s >= 100 && s <= 118
}
