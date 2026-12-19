// Command entire-thumbgate integrates ThumbGate (https://thumbgate.ai) with
// Entire (https://entire.com) using the official Entire Go SDK
// (go.entire.com/entire-sdk-go) and project Service Accounts (OIDC workload identity).
package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"

	entire "go.entire.com/entire-sdk-go"
	"go.entire.com/entire-sdk-go/plugin"
)

const (
	defaultSlug       = "thumbgate-ai"
	defaultDetailsURL = "https://thumbgate.ai/entire"
	suiteKey          = "thumbgate"
)

type gateVerdict struct {
	Command  string `json:"command"`
	Decision string `json:"decision"`
	Reason   string `json:"reason"`
}

func runThumbGateCheck(ctx context.Context, command string) gateVerdict {
	payload, _ := json.Marshal(map[string]any{
		"tool_name":  "Bash",
		"tool_input": map[string]string{"command": command},
	})
	cmd := exec.CommandContext(ctx, "thumbgate", "gate-check")
	cmd.Stdin = bytes.NewReader(payload)
	var out bytes.Buffer
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil && out.Len() == 0 {
		// Deterministic fallback when the thumbgate CLI is not on PATH.
		lower := strings.ToLower(command)
		if strings.Contains(lower, "rm -rf /") || strings.Contains(lower, "drop table") {
			return gateVerdict{Command: command, Decision: "deny", Reason: "Blocked catastrophic command"}
		}
		return gateVerdict{Command: command, Decision: "allow", Reason: "Allowed (CLI unavailable; fallback clean)"}
	}
	var parsed struct {
		HookSpecificOutput struct {
			PermissionDecision       string `json:"permissionDecision"`
			PermissionDecisionReason string `json:"permissionDecisionReason"`
		} `json:"hookSpecificOutput"`
	}
	if err := json.Unmarshal(out.Bytes(), &parsed); err == nil && parsed.HookSpecificOutput.PermissionDecision != "" {
		return gateVerdict{
			Command:  command,
			Decision: strings.ToLower(parsed.HookSpecificOutput.PermissionDecision),
			Reason:   parsed.HookSpecificOutput.PermissionDecisionReason,
		}
	}
	return gateVerdict{Command: command, Decision: "allow", Reason: "Allowed by ThumbGate"}
}

func buildCheckRequest(branch, headSHA string, verdicts []gateVerdict, now time.Time) plugin.UpsertRequest {
	ts := now.UTC()
	attemptID := fmt.Sprintf("tg-go-%s-%d", shortSHA(headSHA), ts.Unix())
	conclusion := plugin.Success
	blocked := 0
	for _, v := range verdicts {
		switch v.Decision {
		case "deny":
			conclusion = plugin.Failure
			blocked++
		case "ask":
			if conclusion != plugin.Failure {
				conclusion = plugin.ActionRequired
			}
		}
	}
	summary := fmt.Sprintf("ThumbGate evaluated %d command(s): %d blocked. Enforce locally with `npx thumbgate init` (%s).", len(verdicts), blocked, defaultDetailsURL)
	return plugin.UpsertRequest{
		Branch: branch,
		Suite: plugin.Suite{
			Key:               suiteKey,
			Name:              "ThumbGate Pre-Action Firewall",
			ExternalID:        attemptID,
			DetailsURL:        defaultDetailsURL,
			Status:            plugin.Completed,
			Conclusion:        conclusion,
			ExternalUpdatedAt: ts,
			CompletedAt:       ts,
		},
		Runs: []plugin.Run{{
			Key:               "policy-gates",
			Name:              "ThumbGate Policy Gates",
			ExternalID:        attemptID + "/policy-gates",
			DetailsURL:        defaultDetailsURL,
			Status:            plugin.Completed,
			Conclusion:        conclusion,
			ExternalUpdatedAt: ts,
			CompletedAt:       ts,
			Output: &plugin.Output{
				Title:   fmt.Sprintf("ThumbGate verdict: %s", conclusion),
				Summary: summary,
			},
		}},
	}
}

func shortSHA(sha string) string {
	if len(sha) > 12 {
		return sha[:12]
	}
	if sha == "" {
		return "local"
	}
	return sha
}

func newPluginApp(slug, keyID string, key ed25519.PrivateKey) (*plugin.App, error) {
	issuer := "urn:entire:plugin:" + slug
	return plugin.New(plugin.Config{
		Slug:            slug,
		Issuer:          issuer,
		Audience:        issuer,
		Signer:          key,
		KeyID:           keyID,
		DeliveryJWKSURL: "https://us-east-2.entire-ci-webhooks.entire.io/.well-known/jwks.json",
		Permissions: plugin.Permissions{
			Contents: plugin.Read,
			Trails:   plugin.Read,
			Checks:   plugin.Write,
			Findings: plugin.Write,
		},
	})
}

func newPluginMux(app *plugin.App, callbackURL string) *http.ServeMux {
	mux := http.NewServeMux()
	var mu sync.Mutex
	states := map[string]time.Time{}

	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "docs": defaultDetailsURL})
	})
	mux.Handle("GET /.well-known/jwks.json", app.JWKSHandler())
	mux.HandleFunc("GET /install", func(w http.ResponseWriter, r *http.Request) {
		state := plugin.NewState()
		mu.Lock()
		states[state] = time.Now()
		mu.Unlock()
		link, err := app.InstallURL(callbackURL, state)
		if err != nil {
			http.Error(w, "install url failed", http.StatusInternalServerError)
			return
		}
		http.Redirect(w, r, link, http.StatusFound)
	})
	mux.HandleFunc("GET /callback", func(w http.ResponseWriter, r *http.Request) {
		state := r.URL.Query().Get("state")
		mu.Lock()
		_, ok := states[state]
		delete(states, state)
		mu.Unlock()
		if !ok {
			http.Error(w, "unknown install state", http.StatusBadRequest)
			return
		}
		receipt, err := app.AcceptReceipt(r.Context(), r.URL.Query(), state)
		if err != nil {
			http.Error(w, "receipt verification failed", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"installed":       true,
			"installation_id": receipt.InstallationID,
			"project_id":      receipt.ProjectID,
			"docs":            defaultDetailsURL,
		})
	})
	mux.Handle("POST /webhook", app.WebhookHandler(func(ctx context.Context, d *plugin.Delivery) error {
		if d.Event.Type != "ref.created" && d.Event.Type != "ref.updated" {
			return nil
		}
		ref, err := d.Event.RefChange()
		if err != nil || !strings.HasPrefix(ref.Ref, "refs/heads/") || strings.Trim(ref.After, "0") == "" {
			return nil
		}
		inst, err := app.Installation(d.InstallationID, d.CoreURL)
		if err != nil {
			return err
		}
		req := buildCheckRequest(strings.TrimPrefix(ref.Ref, "refs/heads/"), ref.After, nil, time.Now())
		_, err = inst.Checks.Upsert(ctx, ref.Repository.ID, ref.After, req)
		return err
	}))
	return mux
}

func runServiceAccountDemo(ctx context.Context, serviceAccountID string) error {
	var (
		client *entire.Client
		err    error
	)
	if serviceAccountID != "" {
		client, err = entire.NewClient("", entire.WithWorkloadIdentity(entire.WorkloadIdentity{
			ServiceAccountID: serviceAccountID,
		}))
	} else {
		client, err = entire.NewClient(os.Getenv("ENTIRE_TOKEN"))
	}
	if err != nil {
		return err
	}
	_ = client
	fmt.Printf("Entire Go SDK client initialized (serviceAccount=%q, docs=%s)\n", serviceAccountID, defaultDetailsURL)
	return nil
}

func main() {
	mode := flag.String("mode", "serve", "Mode: serve | service-account")
	slug := flag.String("slug", defaultSlug, "Entire plugin slug")
	keyPath := flag.String("key", "plugin-key.pem", "Ed25519 private key PEM path")
	kid := flag.String("kid", "tg-go-1", "JWKS key ID")
	addr := flag.String("addr", ":8790", "HTTP listen address")
	callback := flag.String("callback", "https://thumbgate.ai/entire/callback", "Post-install callback URL")
	serviceAccountID := flag.String("service-account", os.Getenv("ENTIRE_SERVICE_ACCOUNT_ID"), "Entire service account ID for OIDC workload identity")
	flag.Parse()

	if *mode == "service-account" {
		if err := runServiceAccountDemo(context.Background(), *serviceAccountID); err != nil {
			log.Fatal(err)
		}
		return
	}

	pemBytes, err := os.ReadFile(*keyPath)
	if err != nil {
		log.Fatalf("read key %s: %v", *keyPath, err)
	}
	key, err := plugin.ParsePrivateKey(pemBytes)
	if err != nil {
		log.Fatalf("parse private key: %v", err)
	}
	app, err := newPluginApp(*slug, *kid, key)
	if err != nil {
		log.Fatalf("init plugin app: %v", err)
	}
	log.Printf("ThumbGate Entire Go SDK plugin (%s) listening on %s", *slug, *addr)
	log.Fatal(http.ListenAndServe(*addr, newPluginMux(app, *callback)))
}
