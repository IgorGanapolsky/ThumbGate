import sys, asyncio, certifi, os
# Optional custom CA bundle (for TLS-inspecting proxies): SSL_CERT_FILE, else certifi's default.
_bundle = os.environ.get('SSL_CERT_FILE')
if _bundle and os.path.exists(_bundle):
    certifi.where = lambda: _bundle
import edge_tts
async def main(voice, text, out):
    await edge_tts.Communicate(text, voice, rate=os.environ.get('TG_TTS_RATE', '-4%')).save(out)
asyncio.run(main(sys.argv[1], sys.argv[2], sys.argv[3]))
