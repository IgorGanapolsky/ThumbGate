# Narration voice standard (set 16 Dec 2026)

Igor, 16 Dec 2026: the Shorts "sound awful". Target: the delivery of a credible senior engineering leader explaining an incident to peers. Calm, low, unhurried, plain, confident. No imitation or cloning of any real person (named CTOs included) and no clone of Igor's voice unless he asks. Narration is always a synthetic voice, and descriptions say so.

## What we measured on our own audio
Same 5-sentence script, 53 words:

| Voice | Pace | Median pitch (crude autocorrelation) |
| --- | --- | --- |
| Piper en_US-ryan-high (old default) | about 220 words/min | 138 Hz |
| Kokoro am_michael, speed 0.88 (new default) | about 145 words/min | 117 Hz |
| Kokoro am_onyx, speed 0.78 (runner-up, deeper) | about 147 words/min | 85 Hz |

The old voice was reading at roughly 220 words per minute, far above the 130 to 145 words per minute that technical explainer guidance recommends (Syllaby voiceover pacing guide, 120 to 135 for dense technical content, 200 to 400 ms pauses between topic changes). Pace was the biggest cause of the "robot" feel, ahead of timbre. Pitch figures are a rough check, not a quality rating; a person has to listen and judge.

## Script style for speech
- One idea per sentence. Under 14 words where possible. Declarative, no "we are excited to".
- Say the verdict plainly: "ThumbGate denies this command before it runs." State the limit once, flat, no hedging.
- Spell acronyms the way a person says them in `say` ("J S O N", "S H A two fifty six", "thumbgate dot A I"). Numbers as words.
- Expect narration to run 40 percent longer than the old voice. Scene length follows the audio, so check the final runtime.

## Engine and settings
- Engine: Kokoro-82M through `kokoro-onnx` (Apache-2.0, free, offline, no account). Files: `kokoro-v1.0.int8.onnx` and `voices-v1.0.bin` from github.com/thewh1teagle/kokoro-onnx release `model-files-v1.0`, saved as `/tmp/kokoro/kokoro.onnx` and `/tmp/kokoro/voices.bin` (override with `KOKORO_DIR`). `pip install kokoro-onnx soundfile`.
- Default: `KOKORO_VOICE=am_michael:0.88`. Runner-up: `am_onyx:0.78`. American English voices start with `am_`.
- Render: `KOKORO_VOICE=am_michael:0.88 FPS=15 node render2.js <video> <wide|tall> <outDir>`. Delete `/tmp/tg-audio-*` first, because audio is cached by script text only, not by voice.
- Piper (`PIPER_MODEL`) and Edge TTS stay as fallbacks. Edge is blocked in the cloud sandbox.

## Rejected
- ElevenLabs free plan: 10,000 characters a month at no cost, but the free plan carries no commercial license and requires attribution in the title (elevenlabs.io help center, "Can I publish the content I generate"). ThumbGate videos are marketing, so a paid plan would be needed, and paid spend is not allowed.
- Cloning anyone's voice, including Igor's. Not done.

Sources: Syllaby, voiceover pacing guide; promptquorum.com Piper vs Kokoro (Kokoro Apache-2.0 and more natural than Piper; Piper voices carry their own licenses); ElevenLabs help center.
