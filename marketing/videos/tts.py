import sys, asyncio, certifi, os
certifi.where = lambda: os.path.expanduser('~/.ccr/ca-bundle.crt')
import edge_tts
async def main(voice, text, out):
    await edge_tts.Communicate(text, voice, rate='-4%').save(out)
asyncio.run(main(sys.argv[1], sys.argv[2], sys.argv[3]))
