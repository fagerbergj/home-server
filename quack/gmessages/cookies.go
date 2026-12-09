package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

var requiredGoogleCookies = []string{"SID", "HSID", "SSID", "OSID", "APISID", "SAPISID"}

var (
	curlCookieFlagRe = regexp.MustCompile(`(?i)(?:^|\s)(?:-b|--cookie)\s+(?:'([^']+)'|"([^"]+)"|\$'([^']+)')`)
	curlCookieHdrRe  = regexp.MustCompile(`(?i)(?:^|\s)(?:-H|--header)\s+(?:'cookie\s*:\s*([^']+)'|"cookie\s*:\s*([^"]+)"|\$'cookie\s*:\s*([^']+)')`)
)

// ParseGoogleCookies accepts a JSON object, a browser DevTools "Copy as cURL" snippet,
// or a raw Cookie header string and validates that all required Google Messages cookies are present.
func ParseGoogleCookies(raw string) (map[string]string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, errors.New("cookies are required")
	}

	var cookies map[string]string
	if strings.HasPrefix(trimmed, "{") {
		if err := json.Unmarshal([]byte(trimmed), &cookies); err != nil {
			return nil, fmt.Errorf("invalid JSON cookies: %w", err)
		}
	} else {
		header := extractCookieHeader(trimmed)
		cookies = parseCookiePairs(header)
	}

	cleaned := make(map[string]string, len(cookies))
	for k, v := range cookies {
		key := strings.TrimSpace(k)
		val := strings.TrimSpace(v)
		if key != "" && val != "" {
			cleaned[key] = val
		}
	}
	return ValidateGoogleCookies(cleaned)
}

// ValidateGoogleCookies checks that the six cookies required by libgm Gaia pairing are set.
func ValidateGoogleCookies(cookies map[string]string) (map[string]string, error) {
	var missing []string
	for _, name := range requiredGoogleCookies {
		if strings.TrimSpace(cookies[name]) == "" {
			missing = append(missing, name)
		}
	}
	if len(missing) > 0 {
		return nil, fmt.Errorf("missing required Google cookies: %s (copy the request to messages.google.com/web/config as cURL while signed in)", strings.Join(missing, ", "))
	}
	return cookies, nil
}

func extractCookieHeader(raw string) string {
	// Normalize line continuations from bash (\) and Windows cmd (^) cURL exports.
	flat := strings.ReplaceAll(raw, "\\\r\n", " ")
	flat = strings.ReplaceAll(flat, "\\\n", " ")
	flat = strings.ReplaceAll(flat, "^\r\n", " ")
	flat = strings.ReplaceAll(flat, "^\n", " ")

	if m := curlCookieFlagRe.FindStringSubmatch(flat); m != nil {
		return firstNonEmpty(m[1], m[2], m[3])
	}
	if m := curlCookieHdrRe.FindStringSubmatch(flat); m != nil {
		return firstNonEmpty(m[1], m[2], m[3])
	}

	// Handle pasted "Cookie: ..." headers (possibly with other headers on separate lines).
	for _, line := range strings.Split(raw, "\n") {
		l := strings.TrimSpace(line)
		if len(l) >= 7 && strings.EqualFold(l[:7], "cookie:") {
			return strings.TrimSpace(l[7:])
		}
	}
	return flat
}

func parseCookiePairs(header string) map[string]string {
	out := map[string]string{}
	// Strip Windows cmd caret escapes (e.g. ^; or ^").
	header = strings.ReplaceAll(header, "^", "")
	for _, part := range strings.Split(header, ";") {
		p := strings.TrimSpace(part)
		if p == "" {
			continue
		}
		k, v, ok := strings.Cut(p, "=")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.Trim(strings.TrimSpace(v), `"'`)
		if k != "" && v != "" {
			out[k] = v
		}
	}
	return out
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}
