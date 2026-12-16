"""Free offline narration with Kokoro-82M via kokoro-onnx (Apache-2.0).
Usage: tts_kokoro.py <voice:speed> <text> <out.wav|mp3>   e.g. am_michael:0.88
Files: kokoro-v1.0.int8.onnx + voices-v1.0.bin from github.com/thewh1teagle/kokoro-onnx releases (model-files-v1.0).
KOKORO_DIR (default /tmp/kokoro) holds them as kokoro.onnx and voices.bin. The narrator is synthetic: say so in descriptions."""
import sys, os, subprocess, warnings
warnings.filterwarnings('ignore')
import soundfile as sf
from kokoro_onnx import Kokoro
spec, text, out = sys.argv[1:4]
voice, speed = (spec.split(':') + ['0.9'])[:2]
d = os.environ.get('KOKORO_DIR', '/tmp/kokoro')
k = Kokoro(os.path.join(d, 'kokoro.onnx'), os.path.join(d, 'voices.bin'))
s, sr = k.create(text, voice=voice, speed=float(speed), lang='en-us' if voice[0] == 'a' else 'en-gb')
wav = out if out.endswith('.wav') else out + '.wav'
sf.write(wav, s, sr)
if not out.endswith('.wav'):
    subprocess.check_call(['ffmpeg', '-y', '-loglevel', 'error', '-i', wav, out])
