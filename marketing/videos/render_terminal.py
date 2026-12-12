#!/usr/bin/env python3
"""Render an explainer from storyboards.json to MP4 + WebVTT + poster, free tools only.

  python3 marketing/videos/render_terminal.py <video> <wide|tall> [outDir] [--voice model.onnx] [--speaker N]

Frames: Pillow (big monospace terminal, burned-in captions). Narration: Piper TTS with a
CC BY 4.0 LibriTTS voice (optional; silent track without --voice). Encode: ffmpeg.
Terminal text comes only from recordings/ (real runs); see README.md.
"""
import json, os, subprocess, sys, tempfile, textwrap, wave
from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
FPS = 30
C = {
    'bg': (8, 11, 16), 'panel': (12, 17, 24), 'edge': (36, 50, 64), 'text': (236, 242, 248),
    'mut': (150, 163, 180), 'green': (86, 227, 159), 'cyan': (56, 215, 255), 'bad': (255, 107, 107),
    'warn': (255, 200, 87), 'cap': (0, 0, 0),
}
KIND = {'cmd': 'text', 'you': 'text', 'agent': 'text', 'out': 'text', 'ok': 'green', 'bad': 'bad',
        'warn': 'warn', 'info': 'cyan', 'dim': 'mut'}
PREFIX = {'cmd': ('$ ', 'green'), 'you': ('You> ', 'warn'), 'agent': ('Agent wants to run: ', 'cyan')}
FONTS = {
    'mono': '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',
    'monob': '/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf',
    'sans': '/usr/share/fonts/opentype/inter/Inter-SemiBold.otf',
    'bold': '/usr/share/fonts/opentype/inter/Inter-Bold.otf',
    'xbold': '/usr/share/fonts/opentype/inter/Inter-ExtraBold.otf',
}


def font(name, size):
    p = FONTS[name]
    if not os.path.exists(p):
        p = FONTS['bold'] if name == 'xbold' else p
    return ImageFont.truetype(p, size)


def args():
    a = sys.argv[1:]
    opts = {'voice': None, 'speaker': '0'}
    pos = []
    i = 0
    while i < len(a):
        if a[i] in ('--voice', '--speaker'):
            opts[a[i][2:]] = a[i + 1]
            i += 2
        else:
            pos.append(a[i])
            i += 1
    return pos, opts


def tts(text, voice, speaker, out_wav):
    subprocess.run([sys.executable, '-m', 'piper', '-m', voice, '-s', str(speaker), '-f', out_wav],
                   input=text.encode(), check=True, stderr=subprocess.DEVNULL)
    with wave.open(out_wav) as w:
        return w.getnframes() / w.getframerate()


def wrap_px(draw, text, fnt, width):
    words, lines, cur = text.split(' '), [], ''
    for w in words:
        t = (cur + ' ' + w).strip()
        if draw.textlength(t, font=fnt) <= width:
            cur = t
        else:
            if cur:
                lines.append(cur)
            cur = w
    if cur:
        lines.append(cur)
    return lines


class Layout:
    def __init__(self, fmt):
        self.tall = fmt == 'tall'
        self.W, self.H = (1080, 1920) if self.tall else (1920, 1080)
        s = 1.0
        self.pad = 64 if self.tall else 80
        self.mono = 35 if self.tall else 40
        self.title = 60 if self.tall else 58
        self.cap = 44 if self.tall else 42
        self.big = 92 if self.tall else 96
        self.top = 150 if self.tall else 70
        self.cap_lines = 3 if self.tall else 2


def scene_timeline(scene):
    """Seconds at which each terminal line starts/finishes appearing (typing for cmd/you)."""
    t, marks = 0.5, []
    for kind, text in scene.get('term', []):
        if kind in ('cmd', 'you'):
            dur = min(1.2, 0.25 + len(text) * 0.016)
            marks.append((t, t + dur, True))
            t += dur + 0.35
        else:
            marks.append((t, t, False))
            t += 0.4
    return marks, t


def draw_frame(L, scene, t, idx, total, caption_lines):
    im = Image.new('RGB', (L.W, L.H), C['bg'])
    d = ImageDraw.Draw(im)
    # subtle top glow
    for y in range(0, 260, 4):
        a = int(18 * (1 - y / 260))
        d.rectangle([0, y, L.W, y + 4], fill=(8 + a // 2, 11 + a, 16 + a))
    # brand row
    bf = font('bold', 34 if L.tall else 30)
    d.ellipse([L.pad, L.top, L.pad + 40, L.top + 40], fill=C['green'])
    d.text((L.pad + 56, L.top + 1), 'ThumbGate', font=bf, fill=C['text'])
    # progress dots
    for i in range(total):
        x = L.W - L.pad - (total - i) * 26
        d.ellipse([x, L.top + 14, x + 12, L.top + 26], fill=C['green'] if i <= idx else C['edge'])

    y = L.top + (90 if L.tall else 80)
    if 'big' in scene:
        bigf = font('xbold', L.big)
        lines = wrap_px(d, scene['big'], bigf, L.W - 2 * L.pad)
        block_h = len(lines) * int(L.big * 1.12)
        yy = (L.H - block_h) // 2 - (120 if L.tall else 90)
        for ln in lines:
            d.text((L.pad, yy), ln, font=bigf, fill=C['text'])
            yy += int(L.big * 1.12)
        yy += 24
        if scene.get('sub'):
            sf = font('sans', int(L.big * 0.42))
            for ln in wrap_px(d, scene['sub'], sf, L.W - 2 * L.pad):
                d.text((L.pad, yy), ln, font=sf, fill=C['mut'])
                yy += int(L.big * 0.55)
        if scene.get('url'):
            uf = font('monob', int(L.big * 0.5))
            tw = d.textlength(scene['url'], font=uf)
            d.rounded_rectangle([L.pad, yy + 10, L.pad + tw + 56, yy + 10 + int(L.big * 0.5) + 44], radius=18,
                                outline=C['green'], width=4)
            d.text((L.pad + 28, yy + 32), scene['url'], font=uf, fill=C['green'])
            yy += int(L.big * 0.5) + 80
        if scene.get('fine'):
            ff = font('sans', 30)
            d.text((L.pad, yy + 6), scene['fine'], font=ff, fill=C['mut'])
    else:
        cf = font('bold', 26 if L.tall else 24)
        chip = scene.get('chip', '')
        cw = d.textlength(chip, font=cf)
        d.rounded_rectangle([L.pad, y, L.pad + cw + 40, y + 46], radius=23, outline=C['cyan'], width=3)
        d.text((L.pad + 20, y + 9), chip, font=cf, fill=C['cyan'])
        y += 66
        tf = font('xbold', L.title)
        for ln in wrap_px(d, scene.get('title', ''), tf, L.W - 2 * L.pad):
            d.text((L.pad, y), ln, font=tf, fill=C['text'])
            y += int(L.title * 1.15)
        y += 18
        # terminal panel
        mf, mbf = font('mono', L.mono), font('monob', L.mono)
        cwid = d.textlength('M', font=mf)
        inner = L.W - 2 * L.pad - 64
        cols = int(inner // cwid)
        lh = int(L.mono * 1.42)
        marks, _ = scene_timeline(scene)
        rows = []  # (text, colorkey, bold, is_prefix_len)
        for (kind, text), (start, end, typed) in zip(scene.get('term', []), marks):
            if t < start:
                break
            shown = text
            if typed and t < end:
                shown = text[:max(0, int(len(text) * (t - start) / max(0.01, end - start)))]
            pre, pc = PREFIX.get(kind, ('', None))
            full = pre + shown
            wrapped = textwrap.wrap(full, cols, break_long_words=True, replace_whitespace=False,
                                    drop_whitespace=False) or ['']
            for j, w in enumerate(wrapped):
                rows.append((w, KIND[kind], kind in ('cmd', 'you', 'agent'), pre if j == 0 else '', pc,
                             typed and t < end and j == len(wrapped) - 1))
        panel_top = y
        final_rows = sum(len(textwrap.wrap(PREFIX.get(k, ('', None))[0] + tx, cols, break_long_words=True,
                                           replace_whitespace=False, drop_whitespace=False) or [''])
                         for k, tx in scene.get('term', []))
        max_rows = max(6, final_rows + (2 if scene.get('stamp') else 0))
        panel_h = 70 + max_rows * lh + 30
        d.rounded_rectangle([L.pad, panel_top, L.W - L.pad, panel_top + panel_h], radius=22, fill=C['panel'],
                            outline=C['edge'], width=3)
        for k, col in enumerate([(255, 95, 86), (255, 189, 46), (39, 201, 63)]):
            d.ellipse([L.pad + 28 + k * 34, panel_top + 24, L.pad + 48 + k * 34, panel_top + 44], fill=col)
        yy = panel_top + 70
        for text, ck, bold, pre, pc, caret in rows:
            x = L.pad + 32
            body = text
            if pre:
                d.text((x, yy), pre, font=mbf, fill=C[pc])
                x += d.textlength(pre, font=mbf)
                body = text[len(pre):]
            fnt = mbf if bold else mf
            d.text((x, yy), body, font=fnt, fill=C[ck])
            if caret and int(t * 2.5) % 2 == 0:
                cx = x + d.textlength(body, font=fnt) + 4
                d.rectangle([cx, yy + 4, cx + cwid * 0.6, yy + L.mono + 4], fill=C['green'])
            yy += lh
        # stamp after last line appears
        if scene.get('stamp') and marks and t >= marks[-1][0] + 0.15:
            label, tone = scene['stamp']
            sf = font('xbold', 54 if L.tall else 50)
            sw = d.textlength(label, font=sf)
            sx, sy = L.W - L.pad - sw - 76, panel_top + panel_h - 104
            d.rounded_rectangle([sx, sy, sx + sw + 48, sy + 80], radius=14, fill=C['bg'],
                                outline=C[{'bad': 'bad', 'ok': 'green', 'warn': 'warn'}[tone]], width=6)
            d.text((sx + 24, sy + 10), label, font=sf, fill=C[{'bad': 'bad', 'ok': 'green', 'warn': 'warn'}[tone]])
        if scene.get('note'):
            nf = font('sans', 26 if L.tall else 24)
            ny = panel_top + panel_h + 16
            for ln in wrap_px(d, scene['note'], nf, L.W - 2 * L.pad):
                d.text((L.pad + 4, ny), ln, font=nf, fill=C['mut'])
                ny += 34

    # burned-in caption (the narration)
    capf = font('bold', L.cap)
    lh = int(L.cap * 1.25)
    ch = len(caption_lines) * lh + 44
    cy = L.H - ch - (150 if L.tall else 40)
    cw = max(d.textlength(ln, font=capf) for ln in caption_lines) if caption_lines else 0
    cx = (L.W - cw) // 2
    if caption_lines:
        d.rounded_rectangle([cx - 30, cy, cx + cw + 30, cy + ch], radius=16, fill=(0, 0, 0))
        yy = cy + 22
        for ln in caption_lines:
            lw = d.textlength(ln, font=capf)
            d.text(((L.W - lw) // 2, yy), ln, font=capf, fill=(255, 255, 255))
            yy += lh
    return im


def caption_chunks(d, text, L):
    """Split a scene's caption into screens of at most L.cap_lines lines."""
    capf = font('bold', L.cap)
    lines = wrap_px(d, text, capf, L.W - 2 * L.pad - 80)
    return [lines[i:i + L.cap_lines] for i in range(0, len(lines), L.cap_lines)]


def vtt_time(s):
    h, m = int(s // 3600), int(s % 3600 // 60)
    return f'{h:02d}:{m:02d}:{s % 60:06.3f}'


def main():
    pos, opts = args()
    if not pos:
        sys.exit('usage: render_terminal.py <video> <wide|tall> [outDir] [--voice model.onnx] [--speaker N]')
    name, fmt = pos[0], (pos[1] if len(pos) > 1 else 'wide')
    out_dir = pos[2] if len(pos) > 2 else os.path.join(HERE, 'out')
    os.makedirs(out_dir, exist_ok=True)
    boards = json.load(open(os.path.join(HERE, 'storyboards.json')))
    v = boards[name]
    L = Layout(fmt)
    tmp = tempfile.mkdtemp()
    scratch = ImageDraw.Draw(Image.new('RGB', (10, 10)))

    # timing: each scene lasts as long as its narration (or a reading-speed estimate) and its terminal animation
    plan, t0 = [], 0.0
    for i, s in enumerate(v['scenes']):
        say = s['say']
        dur_voice = None
        wav = os.path.join(tmp, f'{i}.wav')
        if opts['voice']:
            dur_voice = tts(s.get('tts', say), opts['voice'], opts['speaker'], wav)
        speech = dur_voice if dur_voice else len(say.split()) / 2.6
        _, anim_end = scene_timeline(s)
        dur = max(speech + 0.9, anim_end + 2.8, 3.0)
        plan.append({'scene': s, 'start': t0, 'dur': dur, 'wav': wav if dur_voice else None,
                     'speech': speech, 'chunks': caption_chunks(scratch, say, L)})
        t0 += dur
    total = t0

    base = os.path.join(out_dir, f'{name}-{fmt}')
    enc = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s',
                            f'{L.W}x{L.H}', '-r', str(FPS), '-i', '-', '-c:v', 'libx264', '-preset', 'medium',
                            '-crf', '22', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', base + '.video.mp4'],
                           stdin=subprocess.PIPE)
    vtt = ['WEBVTT', '']
    cue = 1
    for i, p in enumerate(plan):
        n = len(p['chunks'])
        span = p['speech'] / n if n else p['dur']
        for k, ch in enumerate(p['chunks']):
            a = p['start'] + k * span
            b = p['start'] + p['dur'] if k == n - 1 else a + span
            vtt += [str(cue), f'{vtt_time(a)} --> {vtt_time(b)}', ' '.join(ch), '']
            cue += 1
        frames = int(round(p['dur'] * FPS))
        for f in range(frames):
            t = f / FPS
            k = min(n - 1, int(t / span)) if n else 0
            im = draw_frame(L, p['scene'], t, i, len(plan), p['chunks'][k] if n else [])
            enc.stdin.write(im.tobytes())
    enc.stdin.close()
    enc.wait()

    # audio: narration placed at each scene start, padded to full length; silence if no voice
    audio = base + '.audio.m4a'
    if any(p['wav'] for p in plan):
        inputs, filters = [], []
        for j, p in enumerate([p for p in plan if p['wav']]):
            inputs += ['-i', p['wav']]
            ms = int((p['start'] + 0.35) * 1000)
            filters.append(f'[{j}:a]adelay={ms}|{ms}[a{j}]')
        mix = ''.join(f'[a{j}]' for j in range(len(filters)))
        fc = ';'.join(filters) + f';{mix}amix=inputs={len(filters)}:normalize=0,apad,atrim=0:{total:.3f},' \
            'loudnorm=I=-16:TP=-1.5:LRA=11,aresample=44100[out]'
        subprocess.run(['ffmpeg', '-v', 'error', '-y', *inputs, '-filter_complex', fc, '-map', '[out]',
                        '-ac', '1', '-c:a', 'aac', '-b:a', '96k', audio], check=True)
    else:
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-t',
                        f'{total:.3f}', '-c:a', 'aac', '-b:a', '64k', audio], check=True)
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', base + '.video.mp4', '-i', audio, '-c', 'copy',
                    '-shortest', '-movflags', '+faststart', base + '.mp4'], check=True)
    os.remove(base + '.video.mp4')
    os.remove(audio)
    open(base + '.generated.vtt', 'w').write('\n'.join(vtt))
    # poster: the first terminal scene, fully drawn
    pi = next((i for i, p in enumerate(plan) if p['scene'].get('stamp')), 1)
    p = plan[pi]
    draw_frame(L, p['scene'], p['dur'] - 0.1, pi, len(plan), p['chunks'][-1]).save(
        base + '-poster.jpg', quality=86)
    print(f'{base}.mp4 {total:.1f}s')


if __name__ == '__main__':
    main()
