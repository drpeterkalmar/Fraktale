#!/usr/bin/env python3
"""7.6.1 – Sonnenstände einer 3D-Welt nebeneinander rendern (fensterlos). Je Zeile ein ?sonnerel=-Wert (vorn,rechts,oben,Fülllicht), je Spalte Startansicht und Sehenswürdigkeiten.
Aufruf: python3 tests/bild_licht.py --welt=6 --out=bogen.jpg "v,r,o,f" "v,r,o,f" … (leer = eingebauter Stand)"""
import sys, os, io, time, platform, threading, functools, http.server
from playwright.sync_api import sync_playwright
from PIL import Image, ImageDraw
arg = lambda k, d: next((x.split('=', 1)[1] for x in sys.argv if x.startswith(f'--{k}=')), d)
welt, out, VAR = int(arg('welt', 6)), arg('out', 'bogen.jpg'), [''] + [x for x in sys.argv[1:] if not x.startswith('--')]
R = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
class Srv(http.server.ThreadingHTTPServer): request_queue_size = 128
class Hd(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = Srv(('127.0.0.1', 8493), functools.partial(Hd, directory=R)); threading.Thread(target=srv.serve_forever, daemon=True).start()
rows = []
with sync_playwright() as p:
    b = p.chromium.launch(channel='chromium', args=(['--use-angle=metal'] if platform.system() == 'Darwin' else []) + ['--ignore-gpu-blocklist', '--mute-audio'])
    for v in VAR:
        pg = b.new_context(viewport={'width': 640, 'height': 400}).new_page(); pg.set_default_timeout(120000)
        pg.goto(f'http://127.0.0.1:8493/index.html?nosw&noanim&sonnerel={v}'); pg.wait_for_function('()=>window.__fraktal&&window.__fraktal.status')
        pg.evaluate("()=>document.body.classList.add('immersive')"); row = []
        sights = [None] + pg.evaluate("(w)=>(window.__fraktal.SIGHTS[w]||[]).map(s=>s.b)", welt)
        for s in sights:
            pg.evaluate("([w,s])=>{const A=window.__fraktal;A.setMode(w,!!s);if(s)A.BULB.applyState(s)}", [welt, s]); time.sleep(2); t = time.time()
            while time.time() - t < 40 and pg.evaluate("()=>{const i=window.__fraktal.BULB.info();return (i.still||0)<(i.K||99)}"): time.sleep(0.3)
            pg.evaluate("()=>window.__fraktal.snapshot()"); im = Image.open(io.BytesIO(pg.locator('#gl').screenshot())).convert('RGB'); row.append(im)
            c = sorted(im.convert('L').crop((213, 100, 427, 300)).tobytes()); print(v or 'eingebaut', 'Start' if not s else s[:12], 'P10/50/90', [c[int(len(c) * q)] for q in (.1, .5, .9)], flush=True)
        rows.append((v or 'eingebaut', row)); pg.close()
    b.close()
n = max(len(r) for _, r in rows); B = Image.new('RGB', (n * 480, len(rows) * 320), 'black'); D = ImageDraw.Draw(B)
for y, (v, r) in enumerate(rows):
    D.text((6, y * 320 + 3), v, fill='white')
    for x, im in enumerate(r): B.paste(im.resize((480, 300)), (x * 480, y * 320 + 20))
B.save(out, quality=90); srv.shutdown(); print('FERTIG', out)
