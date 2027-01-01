#!/usr/bin/env python3
"""7.6 – Rechenzeit der 3D-Welten je vollem Bewegungsbild (BULB.bench: beste Qualitätssprosse, mit readPixels abgewartet), fensterlos.
Unabhängig von Bildtakt und Qualitätsregler (fensterloses Chromium taktet am Mac nur mit 15–19 Bildern/s, Bildraten zählen dort nicht).
Varianten: alt = Licht und gemeinsames Programm wie 7.5.1 (?licht=0&spez=0), spez = nur eigene Programme je Welt (?licht=0), neu.
Aufruf: python3 tests/measure_welten.py [--n=15] [--w=1280] [--h=800] [--runs=2]   (Varianten je Lauf in wechselnder Reihenfolge)"""
import sys, os, time, json, subprocess, platform
from playwright.sync_api import sync_playwright
arg = lambda k, d: type(d)(next((x.split('=')[1] for x in sys.argv if x.startswith(f'--{k}=')), d))
n, W, H, runs = arg('n', 15), arg('w', 1280), arg('h', 800), arg('runs', 2)
V = {'alt': 'licht=0&spez=0', 'spez': 'licht=0', 'neu': 'x=1'}
NAMES = {6: 'Mandelbulb', 8: 'Mandelbox', 9: 'Menger', 16: 'Quaternionen-Julia', 17: 'Kaleidoskop-IFS', 18: 'Apollonian'}
R = os.path.dirname(os.path.dirname(os.path.abspath(__file__))); res = {}
srv = subprocess.Popen([sys.executable, '-m', 'http.server', '8491', '--bind', '127.0.0.1'], cwd=R, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); time.sleep(1)
try:
    with sync_playwright() as p:
        soft = '--soft' in sys.argv
        b = p.chromium.launch(channel=None if soft else 'chromium', args=(['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] if soft else ['--use-angle=metal'] if platform.system() == 'Darwin' else []) + ['--ignore-gpu-blocklist', '--mute-audio'])
        for run in range(runs):
            for v in (list(V) if run % 2 == 0 else list(V)[::-1]):
                pg = b.new_context(viewport={'width': 320, 'height': 200}).new_page(); pg.set_default_timeout(120000); er = []
                pg.on('pageerror', lambda e: er.append(str(e)[:200]))
                pg.goto(f'http://127.0.0.1:8491/index.html?nosw&noanim&{V[v]}'); pg.wait_for_function('()=>window.__fraktal&&window.__fraktal.status')
                if not res: print('GPU', pg.evaluate("()=>{const g=document.createElement('canvas').getContext('webgl2'),e=g.getExtension('WEBGL_debug_renderer_info');return g.getParameter(e.UNMASKED_RENDERER_WEBGL)}"), flush=True)
                for f in NAMES:
                    k = pg.evaluate("(f)=>window.__fraktal.SIGHTS[f].length", f)
                    for s in range(k):
                        pg.evaluate("([f,s])=>{const A=window.__fraktal;A.setMode(f,true);A.BULB.applyState(A.SIGHTS[f][s].b)}", [f, s])
                        r = None; t = time.time()
                        while r is None and time.time() - t < 60:
                            time.sleep(0.4); r = pg.evaluate("([n,w,h])=>window.__fraktal.BULB.bench(n,w,h)", [n, W, H])
                        res.setdefault((f, s), {}).setdefault(v, []).append(r)
                if er: print('FEHLER', v, er[:2], flush=True)
                pg.close()
        b.close()
finally: srv.kill()
tot = {v: 0 for v in V}
for (f, s), d in res.items():
    m = {v: min(x['ms'] for x in d[v]) for v in V}
    for v in V: tot[v] += m[v]
    print(f"{NAMES[f]:20s} {s}  " + '  '.join(f'{v} {m[v]:8.2f} ms' for v in V) + f"  neu/alt {m['neu'] / m['alt']:.2f}  js {d['neu'][0]['js']} ms  roh {json.dumps({v: [x['ms'] for x in d[v]] for v in V})}", flush=True)
print('SUMME', {v: round(x, 1) for v, x in tot.items()}, 'neu/alt', round(tot['neu'] / tot['alt'], 2))
