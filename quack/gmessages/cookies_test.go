package main

import (
	"strings"
	"testing"
)

func TestParseGoogleCookies(t *testing.T) {
	t.Run("bash curl -b", func(t *testing.T) {
		raw := `curl 'https://messages.google.com/web/config' \
  -H 'accept: */*' \
  -b 'SID=s1; HSID=h1; SSID=ss1; OSID=o1; APISID=a1; SAPISID=sa1; __Secure-1PSIDTS=ts1'`
		got, err := ParseGoogleCookies(raw)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got["OSID"] != "o1" || got["SAPISID"] != "sa1" || got["__Secure-1PSIDTS"] != "ts1" {
			t.Fatalf("unexpected cookies: %+v", got)
		}
	})

	t.Run("curl -H cookie header", func(t *testing.T) {
		raw := `curl "https://messages.google.com/web/config" -H "Cookie: SID=s1; HSID=h1; SSID=ss1; OSID=o1; APISID=a1; SAPISID=sa1"`
		got, err := ParseGoogleCookies(raw)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got["SID"] != "s1" || got["HSID"] != "h1" {
			t.Fatalf("unexpected cookies: %+v", got)
		}
	})

	t.Run("raw Cookie header", func(t *testing.T) {
		raw := "Cookie: SID=s1; HSID=h1; SSID=ss1; OSID=o1; APISID=a1; SAPISID=sa1"
		got, err := ParseGoogleCookies(raw)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got["APISID"] != "a1" {
			t.Fatalf("unexpected cookies: %+v", got)
		}
	})

	t.Run("JSON object", func(t *testing.T) {
		raw := `{"SID":"s1","HSID":"h1","SSID":"ss1","OSID":"o1","APISID":"a1","SAPISID":"sa1"}`
		got, err := ParseGoogleCookies(raw)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got["SSID"] != "ss1" {
			t.Fatalf("unexpected cookies: %+v", got)
		}
	})

	t.Run("missing required cookie names what is missing", func(t *testing.T) {
		_, err := ParseGoogleCookies("SID=s1; HSID=h1")
		if err == nil || !strings.Contains(err.Error(), "OSID") || !strings.Contains(err.Error(), "SAPISID") {
			t.Fatalf("expected missing cookie list, got %v", err)
		}
	})
}
