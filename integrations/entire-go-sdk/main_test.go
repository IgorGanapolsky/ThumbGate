package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"go.entire.com/entire-sdk-go/plugin"
)

func TestBuildCheckRequestFlagsDeniedCommands(t *testing.T) {
	now := time.Date(2026, 12, 18, 22, 0, 0, 0, time.UTC)
	req := buildCheckRequest("feat/agent", strings.Repeat("a", 40), []gateVerdict{
		{Command: "npm test", Decision: "allow"},
		{Command: "rm -rf /", Decision: "deny", Reason: "Catastrophic delete"},
	}, now)

	if req.Suite.Key != "thumbgate" {
		t.Fatalf("expected suite key thumbgate, got %q", req.Suite.Key)
	}
	if req.Suite.Conclusion != plugin.Failure {
		t.Fatalf("expected Failure conclusion, got %q", req.Suite.Conclusion)
	}
	if req.Suite.DetailsURL != defaultDetailsURL {
		t.Fatalf("expected DetailsURL %q, got %q", defaultDetailsURL, req.Suite.DetailsURL)
	}
	if len(req.Runs) != 1 || req.Runs[0].Key != "policy-gates" {
		t.Fatalf("unexpected check runs: %+v", req.Runs)
	}
}

func TestBuildCheckRequestPassesCleanCommands(t *testing.T) {
	now := time.Date(2026, 12, 18, 22, 0, 0, 0, time.UTC)
	req := buildCheckRequest("main", strings.Repeat("b", 40), []gateVerdict{
		{Command: "go test ./...", Decision: "allow"},
	}, now)
	if req.Suite.Conclusion != plugin.Success {
		t.Fatalf("expected Success conclusion, got %q", req.Suite.Conclusion)
	}
}

func TestPluginMuxServesHealthAndJWKS(t *testing.T) {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519 key: %v", err)
	}
	app, err := newPluginApp("thumbgate-ai", "tg-test-1", priv)
	if err != nil {
		t.Fatalf("newPluginApp: %v", err)
	}
	mux := newPluginMux(app, "https://thumbgate.ai/entire/callback")

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("/healthz status = %d, want 200", rec.Code)
	}

	jwksRec := httptest.NewRecorder()
	mux.ServeHTTP(jwksRec, httptest.NewRequest(http.MethodGet, "/.well-known/jwks.json", nil))
	if jwksRec.Code != http.StatusOK {
		t.Fatalf("/.well-known/jwks.json status = %d, want 200", jwksRec.Code)
	}
	var jwks struct {
		Keys []struct {
			Kid string `json:"kid"`
		} `json:"keys"`
	}
	if err := json.Unmarshal(jwksRec.Body.Bytes(), &jwks); err != nil {
		t.Fatalf("decode jwks: %v", err)
	}
	if len(jwks.Keys) != 1 || jwks.Keys[0].Kid != "tg-test-1" {
		t.Fatalf("unexpected jwks payload: %s", jwksRec.Body.String())
	}
}
