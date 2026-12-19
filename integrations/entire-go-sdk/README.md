# ThumbGate × Entire Go SDK & Service Accounts

Reference Go integration built on the official zero-dependency Entire Go SDK (`go.entire.com/entire-sdk-go`) for teams self-hosting [ThumbGate](https://thumbgate.ai/entire) checks on [Entire](https://entire.com) or running CI with OIDC Service Accounts.

> Want zero-setup hosted protection? Install the official **ThumbGate** plugin directly on your Entire project:
> https://entire.com/plugins/thumbgate-ai · https://thumbgate.ai/entire

## Run as a Self-Serve Entire Plugin (Go SDK)

```bash
openssl genpkey -algorithm ed25519 -out plugin-key.pem
cd integrations/entire-go-sdk
go run . -mode serve -slug thumbgate-ai -key plugin-key.pem -addr :8790
```

Exposes `/install`, `/callback`, `/webhook`, `/.well-known/jwks.json`, and `/healthz` using `go.entire.com/entire-sdk-go/plugin`, reporting the `thumbgate` Check Suite via `inst.Checks.Upsert`.

## Run with an Entire Service Account (OIDC Workload Identity)

```bash
entire service-account create et/thumbgate-ai thumbgate-ci
entire service-account bind svc_01MA5H7WABMBH8MW7WCSPY3PVQ \
  --provider github-actions --pin repository=IgorGanapolsky/ThumbGate

ENTIRE_SERVICE_ACCOUNT_ID=svc_01MA5H7WABMBH8MW7WCSPY3PVQ \
  go run . -mode service-account
```

## Test

```bash
cd integrations/entire-go-sdk && go test -v ./...
```
