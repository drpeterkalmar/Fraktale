#!/usr/bin/env python3
"""7.6 – Flüssigkeit der 3D-Welten, zwei Stände im Wechsel (ABBA) auf einer echten Grafikkarte, ohne Fenster.
Aufruf: python3 tests/measure_welten.py ALT_ORDNER NEU_ORDNER [--secs=12]   ->  je Welt: angezeigte Bilder/s, p95 des Bildabstands,
Bilder > 50 ms, echte (gerechnete) Bilder/s, erreichte Sprosse der Qualitätsleiter (0 = beste)."""
import sys, time, json, subprocess, platform
from playwright.sync_api import sync_playwright
A, B = sys.argv[1:3]; secs = float(next((x[7:] for x in sys.argv if x.startswith('--secs=')), 12))
REC = """(ms) => new Promise(res => { const A = window.__fraktal, o = [], t0 = performance.now(), n0 = A.BULB.info().nMot || 0; let l = 0;
  const f = (t) => { if (l) o.push(t - l); l = t; if (t - t0 < ms) requestAnimationFrame(f); else { o.sort((x, y) => x - y); const i = A.BULB.info();
    res({ fps: +(1000 * o.length / o.reduce((x, y) => x + y)).toFixed(1), p95: +o[Math.floor(o.length * .95)].toFixed(1), gt50: o.filter(x => x > 50).length,
          echt: +((i.nMot - n0) / ms * 1000).toFixed(1), stufe: i.lvl, N: i.N, fly: A.FLY.on }); } }; requestAnimationFrame(f); })"""
srv = [subprocess.Popen([sys.executable, '-m', 'http.server', str(8491 + i), '--bind', '127.0.0.1'], cwd=d, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) for i, d in enumerate((A, B))]
time.sleep(1)
try:
    with sync_playwright() as p:
        args = ['--use-angle=metal'] if platform.system() == 'Darwin' else []
        b = p.chromium.launch(channel='chromium', args=args + ['--ignore-gpu-blocklist', '--mute-audio'])
        for run, i in enumerate((0, 1, 1, 0)):
            pg = b.new_context(viewport={'width': 1280, 'height': 800}, device_scale_factor=2).new_page(); er = []
            pg.on('pageerror', lambda e: er.append(str(e)[:200]))
            pg.goto(f'http://127.0.0.1:{8491 + i}/index.html?nosw&noanim&flugstat'); pg.wait_for_function('()=>window.__fraktal&&window.__fraktal.status')
            if run == 0: print('GPU', pg.evaluate("()=>{const g=document.createElement('canvas').getContext('webgl2'),e=g.getExtension('WEBGL_debug_renderer_info');return g.getParameter(e.UNMASKED_RENDERER_WEBGL)}"), flush=True)
            for f in (6, 8, 9, 16, 17, 18):
                pg.evaluate("(f)=>{const A=window.__fraktal;A.stopFly();A.setMode(f);A.S.flySpeed=.5}", f); time.sleep(3)
                pg.evaluate("()=>window.__fraktal.startFly()"); time.sleep(6)
                print(('ALT', 'NEU')[i], f, json.dumps(pg.evaluate(REC, secs * 1000)), er[:1], flush=True)
            pg.close()
        b.close()
finally:
    for s in srv: s.kill()
