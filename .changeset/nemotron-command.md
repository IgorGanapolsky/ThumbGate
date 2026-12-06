---
"thumbgate": minor
---

New `thumbgate nemotron "<prompt>"`: one chat call to an NVIDIA Nemotron model so an agent can use it for inference. It uses `NVIDIA_API_KEY` (build.nvidia.com), then `OPENROUTER_API_KEY` (free Nemotron models), then any OpenAI-compatible endpoint. Dry run by default; nothing leaves the machine without `--send`, and secrets are redacted first.
