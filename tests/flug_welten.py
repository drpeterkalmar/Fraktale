#!/usr/bin/env python3
"""7.6 – Flug der 3D-Welten fensterlos prüfen: je Welt --secs Sekunden Autopilot, alle ~0,35 s ein Bild. Meldet Durchstoßen (pen),
Zahlenfehler (nan), Hänger (stuck), größten Helligkeitssprung zwischen zwei Bildern und den zwischen letztem Flugbild und Ruhebild.
Aufruf: python3 tests/flug_welten.py [--secs=14] [--out=ORDNER] [--query=licht=0] [--orte=DATEI.json (Liste 3D-Zustände der Mandelbox)]"""
import sys, os, io, json, time, platform, threading, functools, http.server
from playwright.sync_api import sync_playwright
from PIL import Image, ImageStat
arg = lambda k, d: next((x.split('=', 1)[1] for x in sys.argv if x.startswith(f'--{k}=')), d)
secs, out, qs, orte = float(arg('secs', 14)), arg('out', 'flug'), arg('query', 'x=1'), arg('orte', None)
R = os.path.dirname(os.path.dirname(os.path.abspath(__file__))); os.makedirs(out, exist_ok=True)
class Srv(http.server.ThreadingHTTPServer): request_queue_size = 128
class Hd(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = Srv(('127.0.0.1', 8492), functools.partial(Hd, directory=R)); threading.Thread(target=srv.serve_forever, daemon=True).start()
def grab(pg): return Image.open(io.BytesIO(pg.locator('#gl').screenshot())).convert('RGB')
lum = lambda im: ImageStat.Stat(im.convert('L')).mean[0]
def ruhe(pg):
    time.sleep(1); t = time.time()
    while time.time() - t < 40 and pg.evaluate("()=>window.__fraktal.BULB.info().still||0") < 8: time.sleep(0.3)
    pg.evaluate("()=>window.__fraktal.snapshot()"); return grab(pg)
with sync_playwright() as p:
    b = p.chromium.launch(channel='chromium', args=(['--use-angle=metal'] if platform.system() == 'Darwin' else []) + ['--ignore-gpu-blocklist', '--mute-audio'])
    pg = b.new_context(viewport={'width': 640, 'height': 400}).new_page(); pg.set_default_timeout(120000); er = []
    pg.on('pageerror', lambda e: er.append(str(e)[:200])); pg.on('console', lambda c: er.append(c.text[:200]) if c.type == 'error' else None)
    pg.goto(f'http://127.0.0.1:8492/index.html?nosw&noanim&flugstat&bulbk=8&{qs}'); pg.wait_for_function('()=>window.__fraktal&&window.__fraktal.status')
    pg.evaluate("()=>document.body.classList.add('immersive')")
    if orte:
        for i, s in enumerate(json.load(open(orte))):
            pg.evaluate("(s)=>{const A=window.__fraktal;A.setMode(8,true);A.BULB.applyState(s)}", s); ruhe(pg).save(f'{out}/ort_{i}.png')
    for f in (6, 8, 9, 16, 17, 18):
        pg.evaluate("(f)=>{const A=window.__fraktal;A.stopFly();A.setMode(f);A.S.flySpeed=.5}", f); ruhe(pg)
        pg.evaluate("()=>window.__fraktal.startFly()"); t = time.time(); L = []; n = 0
        while time.time() - t < secs:
            im = grab(pg); L.append(lum(im))
            if n % 4 == 2: im.save(f'{out}/flug_{f}_{n:02d}.png')
            n += 1; time.sleep(0.25)
        st = pg.evaluate("()=>{const s=window.__fraktal.BULB.flyStat()||{};return{pen:s.pen,nan:s.nan,stuck:s.stuckMax,fly:window.__fraktal.FLY.on,zoom:window.__fraktal.BULB.info().zoom,d:window.__fraktal.BULB.B.dSurf,min:window.__fraktal.BULB.minDist(),fuell:(window.__fraktal.BULB.hazeInfo().v||[])[2]}}")
        pg.evaluate("()=>window.__fraktal.stopFly()"); time.sleep(0.1); a = lum(grab(pg)); r = lum(ruhe(pg))
        print(f, 'Bilder', n, 'Helligkeit', f'{min(L):.0f}-{max(L):.0f}', 'größter Sprung', round(max(abs(x - y) for x, y in zip(L, L[1:])), 1), 'Flug->Ruhe', round(r - a, 1), json.dumps(st), flush=True)
    print('FERTIG Fehler', er[:3], flush=True); b.close()
srv.shutdown()
