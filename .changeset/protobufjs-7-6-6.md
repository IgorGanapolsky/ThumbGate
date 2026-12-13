---
"thumbgate": patch
---

Pin the nested protobufjs used by @google/genai and onnxruntime-web to 7.6.6, which fixes unbounded recursion in Any.fromObject and decoding across field and message boundaries (Dependabot alerts #63 and #64).
