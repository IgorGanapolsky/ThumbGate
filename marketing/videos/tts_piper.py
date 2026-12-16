"""Free offline narration with Piper (https://github.com/OHF-Voice/piper1-gpl). Usage: tts_piper.py <voice.onnx> <text> <out.wav|mp3>
Voice model (free): huggingface.co/rhasspy/piper-voices en_US-ryan-high. The narrator is a synthetic voice; say so in video descriptions."""
import sys, wave, subprocess, warnings
warnings.filterwarnings('ignore')
from piper import PiperVoice
model, text, out = sys.argv[1:4]
v = PiperVoice.load(model)
wav = out if out.endswith('.wav') else out + '.wav'
with wave.open(wav, 'wb') as w:
    v.synthesize_wav(text, w)
if not out.endswith('.wav'):
    subprocess.check_call(['ffmpeg', '-y', '-loglevel', 'error', '-i', wav, out])
