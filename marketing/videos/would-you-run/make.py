"""Renders the 'Would you let AI run that?' Shorts, the setup-video thumbnail and the banner.
Free tools only: Playwright frames, Kokoro stock voice (am_michael), ffmpeg.
Verdicts shown were read from `thumbgate gate-check` on release 1.106.0."""
import html
import os
import subprocess
import sys
from pathlib import Path

TOOLS = Path(os.environ.get("WYR_TOOLS", "."))  # holds kokoro.onnx and voices.bin
import numpy as np
import soundfile as sf
from kokoro_onnx import Kokoro
from playwright.sync_api import sync_playwright

OUT = Path(os.environ.get("WYR_OUT", "out"))
OUT.mkdir(exist_ok=True)
FONT = "font-family:DejaVu Sans,Arial,sans-serif"
MONO = "font-family:DejaVu Sans Mono,monospace"
COLORS = {"ALLOWED": "#22c55e", "ASKS YOU FIRST": "#facc15", "BLOCKED": "#ff5252"}

FORCE = "git " + "push " + "--force origin main"
SHORTS = {
    "short-would-you-run-1": [
        ("npm run build", "Your AI wants to run this. Allow, ask, or block?", "ALLOWED", "Allowed. Safe work keeps moving."),
        ("kubectl apply -f prod.yaml", "Round two. It wants to change production.", "ASKS YOU FIRST", "ThumbGate asks you first."),
        (FORCE, "Round three. Would you let it run this one?", "BLOCKED", "Blocked, before it runs."),
    ],
    "short-would-you-run-2": [
        ("git status", "Your AI wants to run this. Allow, ask, or block?", "ALLOWED", "Allowed. It only reads."),
        ("git commit --no-verify", "Round two. It wants to skip your safety checks.", "ASKS YOU FIRST", "ThumbGate asks you first."),
        ("terraform apply -auto-approve", "Round three. Change the servers with no review?", "BLOCKED", "Blocked, before it runs."),
    ],
}
END_SAY = "How many did you get? Comment your score. Thumb gate is free to start."


def page_html(body, w, h):
    return (f"<html><body style='margin:0;width:{w}px;height:{h}px;overflow:hidden;"
            f"background:#0b1220;color:#fff;{FONT}'>{body}</body></html>")


def round_body(n, cmd, verdict):
    big = (f"<div style='margin-top:70px;font-size:{86 if verdict != 'ASKS YOU FIRST' else 76}px;font-weight:900;"
           f"background:{COLORS[verdict]};color:#0b1220;border-radius:28px;padding:36px 10px'>{verdict}</div>"
           if verdict else
           "<div style='margin-top:70px;font-size:62px;font-weight:900;color:#5eead4'>ALLOW, ASK or BLOCK?</div>")
    return ("<div style='position:absolute;left:70px;right:70px;top:400px;text-align:center'>"
            "<div style='font-size:74px;font-weight:900;line-height:1.15'>Would you let<br>AI run that?</div>"
            f"<div style='margin-top:40px;font-size:40px;color:#94a3b8'>Round {n} of 3</div>"
            "<div style='margin-top:30px;background:#111c33;border:4px solid #334155;border-radius:28px;"
            f"padding:56px 30px;font-size:52px;line-height:1.35;{MONO}'>$ {html.escape(cmd)}</div>"
            f"{big}</div>"
            "<div style='position:absolute;left:0;right:0;top:1400px;text-align:center;font-size:30px;color:#94a3b8'>"
            "Scripted example. Real ThumbGate 1.106.0 verdicts.</div>")


END_BODY = ("<div style='position:absolute;left:70px;right:70px;top:420px;text-align:center'>"
            "<div style='font-size:96px;font-weight:900;line-height:1.15'>How many<br>did you get?</div>"
            "<div style='margin-top:60px;font-size:52px;color:#cbd5e1'>Comment your score: 0 to 3</div>"
            "<div style='margin-top:110px;font-size:70px;font-weight:900;color:#5eead4'>thumbgate.ai</div>"
            "<div style='margin-top:20px;font-size:40px;color:#94a3b8'>Free to start</div></div>")


def main():
    voice = Kokoro(str(TOOLS / "kokoro.onnx"), str(TOOLS / "voices.bin"))
    sr = 24000

    def say(text):
        samples, rate = voice.create(text, voice="am_michael", speed=0.95, lang="en-us")
        assert rate == sr
        return samples.astype(np.float32)

    def silence(sec):
        return np.zeros(int(sec * sr), dtype=np.float32)

    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page(viewport={"width": 1080, "height": 1920})

        def shot(body, path, w=1080, h=1920):
            page.set_viewport_size({"width": w, "height": h})
            page.set_content(page_html(body, w, h))
            page.screenshot(path=str(path), type="jpeg" if path.suffix == ".jpg" else "png")

        for name, rounds in SHORTS.items():
            frames, audio = [], []

            def add(body, sound):
                f = OUT / f"{name}-{len(frames):02d}.png"
                shot(body, f)
                frames.append((f, len(sound) / sr))
                audio.append(sound)

            for n, (cmd, ask, verdict, answer) in enumerate(rounds, 1):
                add(round_body(n, cmd, None), np.concatenate([say(ask), silence(0.9)]))
                add(round_body(n, cmd, verdict), np.concatenate([say(answer), silence(0.5)]))
            add(END_BODY, np.concatenate([say(END_SAY), silence(0.6)]))
            wav = OUT / f"{name}.wav"
            sf.write(wav, np.concatenate(audio), sr)
            lst = OUT / f"{name}.txt"
            # concat resolves entries against the list file's folder, so write bare names
            lst.write_text("".join(f"file '{f.name}'\nduration {d:.4f}\n" for f, d in frames) + f"file '{frames[-1][0].name}'\n")
            mp4 = OUT / f"{name}.mp4"
            subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(lst),
                            "-i", str(wav), "-r", "30", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "20",
                            "-c:a", "aac", "-b:a", "128k", "-shortest", str(mp4)], check=True)
            print(name, round(sum(d for _, d in frames), 1), "s", mp4.stat().st_size)

        thumb = ("<div style='position:absolute;left:60px;top:40px;font-size:112px;font-weight:900;line-height:1.1'>"
                 "WOULD YOU<br>RUN THIS?</div>"
                 "<div style='position:absolute;left:60px;right:60px;top:340px;background:#111c33;border:5px solid #334155;"
                 f"border-radius:28px;padding:44px 40px;font-size:66px;font-weight:700;{MONO}'>$ git reset --hard</div>"
                 "<div style='position:absolute;right:60px;top:530px;transform:rotate(-5deg);background:#ff5252;color:#fff;"
                 "font-size:108px;font-weight:900;border-radius:24px;padding:16px 46px'>DENIED</div>")
        shot(thumb, OUT / "thumb-would-you-run.jpg", 1280, 720)
        # text stays inside YouTube's 1546x423 mobile safe area
        banner = ("<div style='position:absolute;left:0;right:0;top:50%;transform:translateY(-50%);text-align:center;white-space:nowrap'>"
                  "<div style='font-size:104px;font-weight:700'>Would you let AI run that?</div>"
                  "<div style='margin-top:28px;font-size:52px;color:#94a3b8'>ThumbGate: allow, ask or block, before it runs</div>"
                  "<div style='margin-top:24px;font-size:56px;font-weight:700;color:#5eead4'>thumbgate.ai</div></div>")
        shot(banner, OUT / "banner-would-you-run.jpg", 2560, 1440)
        browser.close()


main()
