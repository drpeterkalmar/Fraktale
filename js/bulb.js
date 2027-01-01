// bulb.js — 7.0 Mandelbulb „richtig“: freie 3D-Kamera (Position/Blick in f64), Raymarching mit Licht, weichen Schatten,
// Ambient Occlusion, Material-Stilen, Farbe nach Struktur (Orbit-Traps), echtem Hineinzoomen (Kegel-Epsilon, Iterationen
// wachsen mit dem Zoom, Taylor-Anker gegen die float32-Grenze), Ruhebild-Mittelung, Flug und Parametern (Exponent,
// Julia-Bulb, Tiefenunschärfe, Nebel). Bis 6.9 zeichnete renderer.js/presentBulb ein einfaches Bild ohne Licht – das bleibt
// als Rückfall (Shader defekt, kein Float-Renderziel).
//
// Aufbau eines Bilds:
//  1. MARSCH-Pass (BULB_FS, drei Ausgaben, RGBA16F): je Pixel Strahl durch die Kamera, Schnitt mit der umhüllenden Kugel,
//     Raymarching mit Distanzschätzung; am Treffer Normale (Tetraeder), weicher Schatten, AO, Licht. Die Palette wird NICHT
//     hier angewandt: geschrieben werden nur palettenunabhängige Lichtterme und der Paletten-Index (mal Deckung) – so kann die
//     Farbanimation im Stillstand laufen, ohne neu zu marschieren, und Mittelung über Bilder bleibt linear.
//       o0 = (diffuses Licht RGB, Index·Deckung)  o1 = (Zusatzlicht RGB: Glanz, Rand, Himmel/Nebel; Metallglanz-Stärke)
//       o2 = (Leuchten im Inneren, Halo am Rand außen, Deckung, –)
//  2. Bewegung: ein Bild in angepasster Auflösung (Skala nach Bildrate), POST-Pass bilinear hochskaliert.
//     Stillstand: in voller Auflösung gemittelt (Subpixel-Versatz, wechselnde AO/Schatten-Proben, Linse bei Tiefenunschärfe),
//     in Streifen über mehrere App-Bilder verteilt (kein GPU-Stau), Gewicht 1/(k+1) per Konstant-Blending.
//  3. POST-Pass: Palette je Pixel aus dem gemittelten Index, Stil-Albedo, Tonkurve, Vignette, Gamma.
// Präzision (Etappe 3): Positionen sind float32 (≈ 6·10⁻⁸). Ab Zoom ~100 wird die erste Iteration um einen Anker P0 nahe der
// Bildmitte entwickelt (F(P0) + J·δ + ½ δᵀHδ, P0/J/H in f64 in JS gerechnet, δ = p − P0 klein und genau in f32): die
// Rundung der Position fällt weg, es bleibt die Rundung von w₁ (≈ 6·10⁻⁸ / |F'| ≈ 4·10⁻⁹). Zoomgrenze dort, wo ein Pixel
// kleiner als ~8 dieser Einheiten wird.
(function (root) {
'use strict';
const SH = root.FKShaders;

const PALF = `
uniform vec3 u_palA, u_palB, u_palC, u_palD;
uniform int u_palCustom;
uniform vec3 u_custom[6];
vec3 palette(float t) {
    t = fract(t);
    if (u_palCustom == 1) {
        t *= 6.0; int s = int(t); float f = t - float(s);
        vec3 a = u_custom[0], b = u_custom[1];
        if (s == 1) { a = u_custom[1]; b = u_custom[2]; } else if (s == 2) { a = u_custom[2]; b = u_custom[3]; }
        else if (s == 3) { a = u_custom[3]; b = u_custom[4]; } else if (s == 4) { a = u_custom[4]; b = u_custom[5]; }
        else if (s >= 5) { a = u_custom[5]; b = u_custom[0]; }
        return mix(a, b, f);
    }
    return u_palA + u_palB * cos(6.28318 * (u_palC * t + u_palD));
}`;

// ---------------------------------------------------------------- MARSCH-Pass
const BULB_FS = `#version 300 es
precision highp float;
precision highp int;
uniform vec4 u_vp;          // Lage des Ziels im ganzen Bild (x, y, Breite, Höhe in Pixeln des ganzen Bilds)
uniform vec2 u_jit;         // Subpixel-Versatz (Pixel)
uniform float u_stride;     // 7.1.8 Raster: dieses Ziel rechnet jedes u_stride-te Pixel des ganzen Bilds (1 = alle) …
uniform vec2 u_off;         // … ab diesem Versatz (temporales Hochrechnen im Flug)
uniform vec3 u_ro, u_fw, u_rt, u_up;
uniform float u_tanF;       // tan(halber senkrechter Bildwinkel)
uniform float u_power;      // Exponent (2–16, stufenlos)
uniform int u_iter, u_steps, u_shN, u_aoN;
uniform float u_shF;        // 7.1.8 kleinster Schritt des Schattenstrahls (Anteil der Szene; 0 = wie bisher nach u_shN)
uniform int u_julia;        // 1 = Julia-Bulb (fester c = u_jc)
uniform vec3 u_jc;
uniform float u_bound;      // Radius der umhüllenden Kugel
uniform float u_epsK;       // Treffer, wenn Abstand < u_epsK · Pixelkegel
uniform float u_stepK;      // Schrittfaktor (Distanzschätzung ist nur ungefähr)
uniform float u_scale;      // Bezugsgröße: Abstand Kamera–Oberfläche (AO, Schatten, Nebel, Halo zoom-unabhängig)
uniform int u_style;        // 0 Klassisch, 1 Stein, 2 Metall, 3 Glas/Neon
uniform int u_outM;         // 6.9 Außen: 0 Verlauf + Sterne, 1 schwarz mit Leuchten am Rand, 2 schwarz
uniform float u_outW;       // Leuchtbreite (Pixel)
uniform float u_fog;        // Nebel/Atmosphäre 0..1
uniform vec4 u_lens;        // Tiefenunschärfe: Linsenversatz xy (Bruchteil der Blende), Blende z, Fokusabstand w (z = 0: aus)
uniform float u_seed;       // Bildnummer der Mittelung (AO-/Schatten-Proben variieren)
// Taylor-Anker (Präzision im Tiefzoom)
uniform int u_tay;
uniform vec3 u_d0;          // Kamera − Anker (klein, genau)
uniform vec3 u_P0;          // Anker (float32, nur für c)
uniform vec3 u_K;           // F(P0) = c(P0) + T(P0)
uniform mat3 u_J;           // Jacobi-Matrix von F in P0
uniform mat3 u_H[3];        // Hesse-Matrizen der drei Komponenten
uniform float u_tayR;       // Gültigkeitsradius
uniform float u_dr1;        // Ableitung nach dem ersten Schritt in P0 (skalar wie die Distanzschätzung)
uniform int u_kind;         // 7.0 Etappe 7: 0 Mandelbulb, 1 Mandelbox, 2 Menger-Schwamm; 7.1: 3 Quaternionen-Julia, 4 Kaleidoskop-IFS, 5 Apollonian
uniform float u_boxS;       // Mandelbox: Skalierung
uniform int u_tag;          // 7.6 Tageslicht: 1 = Sonne fest im Raum, Himmel, Dunst; 0 = Licht bis 7.5 (?licht=0)
uniform highp sampler2D u_pre;   // 7.6 Vorlauf: je 8×8 Pixel der Weg, der für alle ihre Strahlen sicher leer ist
uniform int u_usePre;
uniform vec2 u_hz;          // 7.6 Dunst: Maß (Entfernung, in der er deutlich wird) und Beginn
uniform vec4 u_qc;          // 7.1 Quaternionen-Julia: c (4D)
uniform vec4 u_kp;          // 7.1 Kaleidoskop-IFS: Skalierung, Winkel 1, Winkel 2, –; Apollonian: x = Inversionsstärke
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
layout(location = 2) out vec4 o2;

vec4 g_trap;    // Orbit-Trap der letzten Auswertung: min |x|, |y|, |z|, |w|²
float g_tayD;   // Abstand zum Anker der letzten Auswertung

// ein Schritt der Bulb-Abbildung (Triplex-Potenz in Kugelkoordinaten)
vec3 bulbPow(vec3 w, float r, out float rp) {
    rp = pow(r, u_power - 1.0);
    float th = u_power * acos(clamp(w.y / max(r, 1e-30), -1.0, 1.0));
    float ph = u_power * atan(w.x, w.z);
    float st = sin(th);
    return rp * r * vec3(st * sin(ph), cos(th), st * cos(ph));
}
// Mandelbox (Kastenfaltung, Kugelfaltung, Skalierung): Abstandsschätzung |z| / |dr|
float deBox(vec3 p) {
    vec3 c = u_julia == 1 ? u_jc : p;
    vec3 z = p;
    float dr = 1.0;
    vec4 tr = vec4(abs(z), dot(z, z));
    for (int i = 0; i < 64; i++) {
        if (i >= u_iter) break;
        z = clamp(z, -1.0, 1.0) * 2.0 - z;
        float r2 = dot(z, z);
        if (r2 < 0.25) { z *= 4.0; dr *= 4.0; } else if (r2 < 1.0) { z /= r2; dr /= r2; }
        z = u_boxS * z + c;
        dr = dr * abs(u_boxS) + 1.0;
        tr = min(tr, vec4(abs(z), r2));
        if (dot(z, z) > 1e5) break;
    }
    g_trap = vec4(tr.xyz * 0.25, tr.w);
    return length(z) / abs(dr);
}
// Menger-Schwamm: Würfel, aus dem je Stufe die mittleren Kreuze herausgeschnitten werden (Abstand exakt bis auf die Stufe)
float deMenger(vec3 p) {
    vec3 qb = abs(p) - vec3(1.0);
    float d = length(max(qb, 0.0)) + min(max(qb.x, max(qb.y, qb.z)), 0.0);
    float s = 1.0;
    vec4 tr = vec4(0.5, 0.5, 0.5, 1.0);
    for (int m = 0; m < 24; m++) {
        if (m >= u_iter) break;
        vec3 a = mod(p * s, 2.0) - 1.0;
        s *= 3.0;
        vec3 r = abs(1.0 - 3.0 * abs(a));
        float da = max(r.x, r.y), db = max(r.y, r.z), dc = max(r.z, r.x);
        float cc = (min(da, min(db, dc)) - 1.0) / s;
        if (cc > d) { d = cc; tr = vec4(abs(a), float(m + 1) * 0.12); }
    }
    g_trap = vec4(tr.xyz, tr.w * tr.w);
    return d;
}
// 7.1 Quaternionen-Julia: q' = q² + c im 4D-Raum, gezeigt der Schnitt w = 0; Abstand 0,25·ln|q|·|q| / |dq|
float deQJ(vec3 p) {
    vec4 z = vec4(p, 0.0);
    float dr = 1.0, m = dot(z, z);
    vec4 tr = vec4(abs(z.xyz), m);
    for (int i = 0; i < 64; i++) {
        if (i >= u_iter) break;
        dr = 2.0 * sqrt(m) * dr;
        z = vec4(z.x * z.x - dot(z.yzw, z.yzw), 2.0 * z.x * z.yzw) + u_qc;
        m = dot(z, z);
        tr = min(tr, vec4(abs(z.xyz), m));
        if (m > 256.0) break;
    }
    g_trap = tr;
    return 0.25 * log(m) * sqrt(m) / dr;
}
// 7.1 Kaleidoskopisches IFS (nach Knighty): drehen, Betrag + Sortieren (oktaedrische Faltung), drehen, skalieren um die
// Ecke (1,1,1); Abstand zum Würfel der letzten Stufe geteilt durch die Gesamtskalierung
float deKIFS(vec3 p) {
    float s = u_kp.x, k = 1.0, c1 = cos(u_kp.y), s1 = sin(u_kp.y), c2 = cos(u_kp.z), s2 = sin(u_kp.z);
    vec4 tr = vec4(1e9);
    for (int i = 0; i < 32; i++) {
        if (i >= u_iter) break;
        p.xy = vec2(c1 * p.x - s1 * p.y, s1 * p.x + c1 * p.y);
        p = abs(p);
        if (p.x < p.y) p.xy = p.yx;
        if (p.x < p.z) p.xz = p.zx;
        if (p.y < p.z) p.yz = p.zy;
        p.yz = vec2(c2 * p.y - s2 * p.z, s2 * p.y + c2 * p.z);
        p = p * s - vec3(s - 1.0);
        if (p.z < -0.5 * (s - 1.0)) p.z += s - 1.0;
        k *= s;
        tr = min(tr, vec4(abs(p) * 0.3, dot(p, p)));
    }
    g_trap = tr;
    vec3 d = abs(p) - vec3(1.0);
    return (min(max(d.x, max(d.y, d.z)), 0.0) + length(max(d, 0.0))) / k;
}
// 7.1 Apollonian (Kleinian-artig, nach I. Quilez): falten in die Zelle [−1, 1]³, an der Kugel invertieren (Stärke u_kp.x);
// unendlich wiederholt – ein Schaum aus Kugeln, durch den man fliegen kann
float deApol(vec3 p) {
    float scale = 1.0;
    vec4 tr = vec4(1000.0);
    for (int i = 0; i < 24; i++) {
        if (i >= u_iter) break;
        p = -1.0 + 2.0 * fract(0.5 * p + 0.5);
        float r2 = dot(p, p);
        tr = min(tr, vec4(abs(p), r2));
        float k = u_kp.x / r2;
        p *= k; scale *= k;
    }
    g_trap = tr;
    return 0.25 * abs(p.y) / scale;
}
// Distanzschätzung. q = Position relativ zur Kamera (q = rd·t): p = u_ro + q; im Taylor-Bereich δ = u_d0 + q
float deQ(vec3 q) {
    if (u_kind == 1) return deBox(u_ro + q);
    if (u_kind == 2) return deMenger(u_ro + q);
    if (u_kind == 3) return deQJ(u_ro + q);
    if (u_kind == 4) return deKIFS(u_ro + q);
    if (u_kind == 5) return deApol(u_ro + q);
    vec3 p = u_ro + q;
    vec3 c = u_julia == 1 ? u_jc : p;
    vec3 w = p;
    float m = dot(w, w), dr = 1.0, rp;
    vec4 tr = vec4(abs(w), m);
    int i0 = 0;
    if (u_tay == 1) {
        vec3 d = u_d0 + q;
        float dd = dot(d, d);
        g_tayD = sqrt(dd);
        if (dd < u_tayR * u_tayR) {
            // erste Iteration aus der Entwicklung um den Anker: keine Rundung der Position (|δ| ≪ 1, genau in f32)
            w = u_K + u_J * d + 0.5 * vec3(dot(d, u_H[0] * d), dot(d, u_H[1] * d), dot(d, u_H[2] * d));
            if (u_julia == 0) c = u_P0 + d;
            dr = u_dr1;
            m = dot(w, w);
            tr = min(tr, vec4(abs(w), m));
            i0 = 1;
        }
    }
    bool p8 = u_power == 8.0;
    for (int i = 0; i < 64; i++) {
        if (i < i0) continue;
        if (i >= u_iter || m > 256.0) break;
        float r = sqrt(m);
        vec3 t;
        if (p8) {
            // Exponent 8 ohne Winkelfunktionen (Polynom-Form derselben Abbildung, nach I. Quilez) – ~2× schneller
            float x = w.x, x2 = x * x, x4 = x2 * x2, y = w.y, y2 = y * y, y4 = y2 * y2, z = w.z, z2 = z * z, z4 = z2 * z2;
            float k3 = x2 + z2;
            float k2 = inversesqrt(max(k3 * k3 * k3 * k3 * k3 * k3 * k3, 1e-38));
            float k1 = x4 + y4 + z4 - 6.0 * y2 * z2 - 6.0 * x2 * y2 + 2.0 * z2 * x2;
            float k4 = x2 - y2 + z2;
            t = vec3(64.0 * x * y * z * (x2 - z2) * k4 * (x4 - 6.0 * x2 * z2 + z4) * k1 * k2,
                     -16.0 * y2 * k3 * k4 * k4 + k1 * k1,
                     -8.0 * y * k4 * (x4 * x4 - 28.0 * x4 * x2 * z2 + 70.0 * x4 * z4 - 28.0 * x2 * z2 * z4 + z4 * z4) * k1 * k2);
            rp = m * m * m * r;          // r⁷
        } else t = bulbPow(w, r, rp);
        dr = u_power * rp * dr + (u_julia == 1 ? 0.0 : 1.0);
        w = c + t;
        m = dot(w, w);
        tr = min(tr, vec4(abs(w), m));
        if (dr > 1e30) break;
    }
    g_trap = tr;
    return 0.25 * log(m) * sqrt(m) / dr;
}
vec3 normalQ(vec3 q, float h) {
    const vec2 k = vec2(1.0, -1.0);
    return normalize(k.xyy * deQ(q + k.xyy * h) + k.yyx * deQ(q + k.yyx * h) + k.yxy * deQ(q + k.yxy * h) + k.xxx * deQ(q + k.xxx * h));
}
float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
// weicher Schatten (Penumbra aus dem kleinsten Verhältnis Abstand/Weg), Reichweite relativ zur Szene
float softShadow(vec3 q, vec3 L, float s, float jit) {
    float res = 1.0, t = s * (0.004 + 0.004 * jit);
    for (int i = 0; i < 128; i++) {
        if (i >= u_shN) break;
        float h = deQ(q + L * t);
        res = min(res, 9.0 * h / t);
        t += clamp(h, s * (u_shF > 0.0 ? u_shF : (u_shN < 16 ? 0.02 : 0.003)), s * 0.2);
        if (res < 0.002 || t > s * 2.5) break;
    }
    res = clamp(res, 0.0, 1.0);
    return res * res * (3.0 - 2.0 * res);
}
// Ambient Occlusion: Proben entlang der Normale (Abstände relativ zur Szene, je Bild leicht versetzt)
float ambientOcc(vec3 q, vec3 n, float s, float jit) {
    float o = 0.0, w = 1.0, ws = 0.0;
    for (int i = 1; i <= 8; i++) {
        if (i > u_aoN) break;
        float h = s * 0.035 * (float(i) + jit - 0.5) / float(u_aoN);
        o += w * clamp((h - deQ(q + n * h)) / h, 0.0, 1.0);
        ws += w;
        w *= 0.75;
    }
    return clamp(1.0 - 1.15 * o / max(ws, 1e-4), 0.0, 1.0);
}
// ---- 7.6 Tageslicht (Peter 01.01.2027: die Welten sollen so gut aussehen wie der beige Endlos-Sturz): die Sonne steht fest im Raum
// statt an der Kamera – erst dadurch wirken Größe und Tiefe; im Flug wandern die Schatten nicht mehr mit.
uniform vec3 u_sun;         // Sonnenstand je Welt (gesucht: in den Sehenswürdigkeiten viel Streiflicht, s. LICHTW)
uniform float u_fill;       // Fülllicht von der Kamera her (enge Räume, in die keine Sonne fällt)
#define SUN u_sun
vec3 skyDay(vec3 rd) {
    if (u_outM == 2) return vec3(0.0);       // nur „Außen: Schwarz“ bleibt schwarz
    float sd = max(dot(rd, SUN), 0.0);
    return mix(vec3(0.34, 0.25, 0.18), vec3(0.34, 0.41, 0.50), smoothstep(-0.6, 0.8, rd.y)) + vec3(0.46, 0.31, 0.15) * pow(sd, 4.0) + vec3(0.9, 0.7, 0.4) * pow(sd, 90.0);
}
// Schattenstrahl mit wachsenden Schritten: reicht in ~20 Schritten vom Pixel bis über die ganze Szene
float shadowT(vec3 q, vec3 n, vec3 L, float cone, float jit) {
    float res = 1.0, s = cone * (3.0 + 2.0 * jit), mx = u_hz.x * 0.8 + u_hz.y;
    int N = clamp(u_shN, 12, 40);
    float gr = clamp(pow(max(mx / s, 1.0), 1.0 / float(N)) - 1.0, 0.06, 0.6);      // gleiche Reichweite mit wenigen (Flug) und vielen Schritten (Ruhebild)
    for (int i = 0; i < 64; i++) {
        if (i >= N) break;
        float h = deQ(q + n * cone * 2.0 + L * s);
        res = min(res, 10.0 * h / s);
        s += max(h * 0.9, s * gr);
        if (res < 0.01 || s > mx) break;
    }
    res = clamp(res, 0.0, 1.0);
    return res * res * (3.0 - 2.0 * res);
}
// Verdeckung über viele Größenordnungen, bezogen auf die Entfernung (nicht auf den Abstand der Kamera: das pumpte im Flug)
float aoT(vec3 q, vec3 n, float t, float jit) {
    float o = 0.0, w = 1.0, ws = 0.0, na = float(max(u_aoN, 3));
    for (int i = 0; i < 8; i++) {
        if (float(i) >= na) break;
        float h = t * 0.008 * pow(28.0, (float(i) + 0.5 * jit) / na);
        o += w * clamp(deQ(q + n * h) / h, 0.0, 1.0); ws += w; w *= 0.85;
    }
    return o / ws;
}
// Hintergrund (palettenfrei): Verlauf + Sterne; Außen schwarz: schwarz. skyGrad = Verlauf allein (Nebelfarbe)
vec3 skyGrad(vec3 rd) {
    if (u_outM != 0) return vec3(0.0);
    float h = dot(rd, vec3(0.0, 1.0, 0.0));
    vec3 c = mix(vec3(0.030, 0.026, 0.060), vec3(0.008, 0.010, 0.030), smoothstep(-0.2, 0.9, h));
    return c + vec3(0.060, 0.035, 0.080) * pow(1.0 - abs(h), 6.0);
}
vec3 background(vec3 rd) {
    if (u_tag == 1) return skyDay(rd);
    if (u_outM != 0) return vec3(0.0);
    vec3 c = skyGrad(rd);
    // Sterne: fest an der Richtung (schwimmen beim Zoomen nicht), klein und spärlich
    vec3 a = abs(rd);
    vec2 uv = a.x > a.y && a.x > a.z ? rd.yz / a.x : (a.y > a.z ? rd.xz / a.y : rd.xy / a.z);
    float face = a.x > a.y && a.x > a.z ? 1.0 : (a.y > a.z ? 2.0 : 3.0);
    vec2 g = uv * 140.0 + face * 37.0;
    vec2 cell = floor(g), f = fract(g) - 0.5;
    float hs = hash12(cell);
    if (hs > 0.985) {
        vec2 off = vec2(hash12(cell + 7.1), hash12(cell + 3.7)) - 0.5;
        float d = length(f - off * 0.6);
        c += vec3(0.9, 0.92, 1.0) * (hs - 0.985) * 60.0 * exp(-d * d * 90.0);
    }
    return c;
}
void main() {
    vec2 pc = (gl_FragCoord.xy - 0.5) * u_stride + 0.5 + u_off + u_vp.xy;    // Pixelmitte im ganzen Bild
    vec2 px = pc + u_jit;
    float mn = min(u_vp.z, u_vp.w);                           // Bildwinkel gilt für die kürzere Seite (hoch und quer gleich)
    vec2 uv = (px - 0.5 * u_vp.zw) / (0.5 * mn);
    vec3 rd = normalize(u_fw + (uv.x * u_rt + uv.y * u_up) * u_tanF);
    float pix = 2.0 * u_tanF / mn;                            // Pixelwinkel (Kegel je Pixel)
    vec3 qo = vec3(0.0);                                      // Strahlstart relativ zur Kamera
    if (u_lens.z > 0.0) {
        // Tiefenunschärfe: Linsenpunkt verschoben, Strahl durch den Fokuspunkt (Fokusebene senkrecht zur Blickrichtung)
        vec3 fq = rd * (u_lens.w / dot(rd, u_fw));
        qo = (u_rt * u_lens.x + u_up * u_lens.y) * u_lens.z;
        rd = normalize(fq - qo);
    }
    vec3 ro = u_ro + qo;
    // umhüllende Kugel
    float b = dot(ro, rd), cc = dot(ro, ro) - u_bound * u_bound, disc = b * b - cc;
    float t0 = 0.0, t1 = -1.0;
    if (disc > 0.0) { float sq = sqrt(disc); t0 = max(0.0, -b - sq); t1 = -b + sq; }
    bool hit = false;
    float t = t0, qmin = 1e9, d = 1e9;
    if (u_usePre == 1) t = max(t, texelFetch(u_pre, ivec2(gl_FragCoord.xy) >> 3, 0).r);
    int i = 0;
    if (t1 > 0.0) {
        for (i = 0; i < 2048; i++) {
            if (i >= u_steps) break;
            d = deQ(qo + rd * t);
            float cone = pix * max(t, 1e-9);
            qmin = min(qmin, d / cone);
            if (d < u_epsK * cone) { hit = true; break; }
            t += d * u_stepK;
            if (t > t1) break;
        }
    }
    float sc = u_scale;
    vec3 bg = background(rd);
    float halo = 0.0;
    if (u_outM != 2 && !hit) {
        halo = u_outM == 1 ? exp2(-3.0 * max(qmin, 0.0) / max(u_outW, 1.0)) : 0.12 * exp2(-max(qmin, 0.0) / 6.0);
        // zur umhüllenden Kugel hin weich aus (dahinter gibt es keine Schätzung – sonst stünde dort eine harte Kreiskante)
        float lineD = length(ro - rd * b);
        halo *= 1.0 - smoothstep(0.82 * u_bound, 0.98 * u_bound, lineD);
        if (u_tag == 1) halo = 0.0;      // am Tag kein Leuchtsaum
    }
    if (!hit && i >= u_steps && t1 > 0.0 && t < t1) {
        // Schritte aufgebraucht (streifender Blick an Strukturen entlang): als ferne, dunstige Fläche statt Loch
        hit = true;
    }
    if (!hit) {
        o0 = vec4(0.0); o1 = vec4(bg, 0.0); o2 = vec4(0.0, halo, 0.0, 0.0);
        return;
    }
    // 7.6 Treffer auf dieselbe Abstandsfläche nachrücken: sonst hinge er davon ab, wo der Strahl begann (Kachel-Stufen und Ringe im Schatten)
    if (u_tag == 1 && i < u_steps) for (int r = 0; r < 3; r++) { float e = 0.5 * u_epsK * pix * t; t += clamp((deQ(qo + rd * t) - e) * u_stepK, -4.0 * e, 4.0 * e); }
    vec3 q = qo + rd * t;
    vec4 trap = g_trap;
    float cone = pix * t;
    vec3 n = normalQ(q, max(cone * 0.6, 1e-9));
    if (dot(n, rd) > 0.0) n = -n;
    float jit = hash12(floor(pc) + u_seed * 17.31);    // Bildkoordinaten: Kachel = ganzes Bild
    // Licht: Hauptlicht schräg von oben links hinter der Kamera (wandert mit dem Blick – was man ansieht, ist beleuchtet),
    // Himmelslicht von oben, Rückstreulicht gegenüber
    bool day = u_tag == 1;
    // (Apollonian ist ein Schaum ohne Himmel: eine feste Sonne erreicht dort nur 4–17 % der Flächen -> Licht weiter vom Betrachter)
    vec3 L = day && u_kind != 5 ? SUN : normalize(-0.55 * u_rt + 0.75 * u_up - 0.35 * u_fw);
    vec3 B = normalize(0.6 * u_rt - 0.2 * u_up + 0.75 * u_fw);
    vec3 V = -rd;
    float nl = max(dot(n, L), 0.0);
    float sh = nl > 0.0 && u_shN > 0 ? (day && u_kind != 5 ? shadowT(q, n, L, cone, jit) : softShadow(q + n * cone * 2.0, L, sc, jit)) : 1.0;
    float ao = u_aoN > 0 ? (day ? aoT(q, n, t, jit) : ambientOcc(q, n, sc, jit)) : 1.0;
    // Leuchten in Rissen: viele Schritte bis zum Treffer = Strahl kroch an Strukturen entlang
    float crev = smoothstep(0.25, 0.85, float(i) / float(u_steps));
    float trapO = clamp(sqrt(trap.w), 0.0, 1.5);
    float occT = mix(0.55, 1.0, smoothstep(0.0, 0.6, trapO));    // Orbit-Trap als Vertiefungs-Maß (dunkelt tiefe Kerben)
    float skyF = 0.5 + 0.5 * dot(n, u_up);
    float back = max(dot(n, B), 0.0);
    vec3 keyC = vec3(1.00, 0.90, 0.78) * 2.4, skyC = vec3(0.32, 0.42, 0.62), backC = vec3(0.34, 0.24, 0.20);
    vec3 H = normalize(L + V);
    float nh = max(dot(n, H), 0.0), nv = max(dot(n, V), 0.0);
    float fre = pow(1.0 - nv, 5.0);
    vec3 Ld = keyC * nl * sh + skyC * skyF * ao + backC * back * ao * 0.8;
    if (day) {
        keyC = vec3(2.90, 2.12, 1.34) * (u_kind == 5 ? 0.62 : u_kind == 3 || u_kind == 4 ? 0.8 : u_kind == 1 ? 0.88 : 1.0);
        skyC = vec3(0.21, 0.27, 0.38) * (u_kind == 4 ? 0.38 : u_kind == 3 ? 0.65 : 1.0);
        ao = 0.04 + 0.96 * ao * ao;
        float a2 = ao, fl = max(dot(n, normalize(-0.55 * u_rt + 0.75 * u_up - 0.45 * u_fw)), 0.0);
        Ld = keyC * nl * sh + skyC * (0.55 + 0.45 * n.y) * ao + vec3(0.26, 0.16, 0.08) * (u_kind == 4 ? 0.45 : 1.0) * (0.5 - 0.5 * n.y) * a2 + vec3(1.30, 1.06, 0.80) * u_fill * fl * a2;
        occT = mix(0.8, 1.0, occT); crev *= 0.15;
    }
    Ld *= occT;
    vec3 add = vec3(0.0);
    float mSpec = 0.0, emis = 0.0;
    if (u_style == 0) {             // Klassisch: satiniert
        add += keyC * pow(nh, 40.0) * 0.30 * sh + skyC * fre * 0.5 * ao;
        emis = crev * 0.25;
    } else if (u_style == 1) {      // Stein: matt, kräftige Verdeckung
        Ld *= mix(0.65, 1.0, ao);
        add += skyC * fre * 0.15 * ao;
        emis = 0.0;
    } else if (u_style == 2) {      // Metall: spiegelt eine helle Studio-Umgebung in der Palettenfarbe, scharfes Glanzlicht
        vec3 R = reflect(rd, n);
        float env = 0.12 + 0.9 * smoothstep(-0.35, 0.95, dot(R, u_up)) + 0.5 * pow(max(dot(R, L), 0.0), 6.0);
        float occR = mix(sh, 1.0, 0.35) * ao;
        mSpec = (env * 0.9 * occR + pow(nh, 120.0) * 4.0 * sh) * (0.75 + 0.25 * fre);
        add += vec3(1.0) * fre * 0.2 * ao;
        Ld *= 0.6;
        emis = crev * 0.1;
    } else {                        // Glas/Neon: dunkler Körper, Kanten und Risse leuchten
        Ld *= 0.35;
        add += skyC * fre * 0.3;
        emis = pow(fre, 1.5) * 1.6 + crev * 1.2;
    }
    // Nebel/Atmosphäre: relativ zur Szene (gleich bei jedem Zoom), zum Hintergrund hin
    float fogK = u_fog > 0.0 ? 1.0 - exp(-u_fog * 0.45 * max(t / sc - 1.5, 0.0)) : 0.0;
    if (day) fogK = 1.0 - exp(-pow(max(t - u_hz.y, 0.0) / u_hz.x * (0.6 + 2.67 * u_fog), 1.35)) ;
    if (day) fogK *= 0.92;
    float keep = 1.0 - fogK;
    float idx = 1.1 * trapO + 0.35 * clamp(trap.y, 0.0, 2.0) + 0.08 * log2(1.0 + t / sc);
    o0 = vec4(Ld * keep, idx);
    o1 = vec4(add * keep + (day ? skyDay(rd) : skyGrad(rd)) * fogK, mSpec * keep);
    o2 = vec4(emis * keep, 0.0, 1.0, t / sc);     // a: Tiefe relativ zur Szene (7.1.8 Reprojektion; 0 = Hintergrund)
}`;

// ---------------------------------------------------------------- POST-Pass
// Schattierung aus den drei Marsch-Ausgaben (Farbe der Palette erst hier: Farbzyklus ohne neues Marschieren) und Abschluss
// (Belichtung, Sättigung, Vignette, Gamma) – gemeinsam für POST, Schattier- und Auflöse-Pass (7.1.8)
const SHADEF = `
uniform int u_tag;
vec3 lin(vec3 c) { return c * c; }
vec3 keyTint() { return vec3(1.0, 0.9, 0.78); }
vec3 shadeV(vec4 A, vec4 B, vec4 C) {
    float cov = C.b;
    float idx = cov > 1e-4 ? A.a / cov : 0.0;
    vec3 pal = lin(palette(idx * u_density + u_cycle));
    vec3 alb = u_style == 1 ? mix(vec3(0.42, 0.39, 0.35), pal, 0.35) : (u_style == 2 ? pal * 0.10 : (u_style == 3 ? pal * 0.25 : pal * 0.85));
    // Tageslicht: Palette als gedämpfte Gesteinsfarbe (volle Sättigung wirkte selbstleuchtend)
    if (u_tag == 1 && u_style < 2) {
        float l = dot(pal, vec3(0.3, 0.59, 0.11));
        vec3 tint = mix(vec3(l), pal, 1.15) / max(l, 0.02) * (0.09 + 0.40 * sqrt(l));
        alb = mix(vec3(0.56, 0.44, 0.31) * (0.72 + 0.5 * sqrt(l)), min(tint, vec3(0.62)), u_style == 1 ? 0.30 : 0.88);
    }
    vec3 col = alb * A.rgb + B.rgb + pal * keyTint() * B.a + lin(palette(idx * u_density + 0.5 + u_cycle)) * C.r * 1.4
             + lin(palette(0.15 + u_cycle)) * C.g * 0.9;
    return col;
}
vec3 tone(vec3 x) {           // ACES-Näherung (Narkowicz), Belichtung davor
    x *= u_expo;
    return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}
vec3 finish(vec3 col, vec2 pxAll, vec2 resAll) {
    col = tone(col);
    float lum = dot(col, vec3(0.299, 0.587, 0.114));
    col = mix(vec3(lum), col, 1.08);
    vec2 vv = pxAll / resAll - 0.5;
    col *= 1.0 - dot(vv, vv) * 0.3;
    return pow(max(col, vec3(0.0)), vec3(1.0 / 2.2));
}`;

const POST_FS = `#version 300 es
precision highp float;
uniform sampler2D u_s0, u_s1, u_s2;      // Quelle A (Bewegungsbild oder Mittelung)
uniform sampler2D u_t0, u_t1, u_t2;      // Quelle B (Überblendung)
uniform vec4 u_sr, u_tr;                 // Quelle: genutzter Bereich (Breite, Höhe) und Texturgröße (Breite, Höhe)
uniform float u_mix;                     // 0 = nur A, 1 = nur B
uniform vec2 u_res;                      // Zielgröße
uniform vec4 u_vp;                       // Lage des Ziels im ganzen Bild (Vignette)
uniform int u_style;
uniform float u_cycle, u_density, u_expo;
uniform int u_aMode;
${PALF}
${SHADEF}
out vec4 fragColor;
vec3 shade(sampler2D a, sampler2D b, sampler2D c, vec2 uv) {
    return shadeV(texture(a, uv), texture(b, uv), texture(c, uv));
}
void main() {
    vec2 f = gl_FragCoord.xy / u_res;
    // 7.1.8: Quelle A ist im Flug das schon schattierte Bild des temporalen Hochrechnens (u_aMode = 1)
    vec3 col = u_aMode == 1 ? texture(u_s0, f * u_sr.xy / u_sr.zw).rgb : shade(u_s0, u_s1, u_s2, f * u_sr.xy / u_sr.zw);
    if (u_mix > 0.0) col = mix(col, shade(u_t0, u_t1, u_t2, f * u_tr.xy / u_tr.zw), u_mix);
    fragColor = vec4(finish(col, gl_FragCoord.xy + u_vp.xy, u_vp.zw), 1.0);
}`;

// ---------------------------------------------------------------- 7.1.8 Schattier-Pass (Viertelbild bzw. Mittelung -> Farbe + Tiefe)
const SHADE_FS = `#version 300 es
precision highp float;
uniform sampler2D u_s0, u_s1, u_s2;
uniform int u_style;
uniform float u_cycle, u_density, u_expo;
${PALF}
${SHADEF}
out vec4 o;
void main() {
    ivec2 p = ivec2(gl_FragCoord.xy);
    vec4 C = texelFetch(u_s2, p, 0);
    o = vec4(shadeV(texelFetch(u_s0, p, 0), texelFetch(u_s1, p, 0), C), C.b > 0.5 ? C.a / C.b : 0.0);
}`;

// ---------------------------------------------------------------- 7.1.8 Auflöse-Pass (temporales Hochrechnen)
// Je Flugbild ist nur jedes u_stride²-te Pixel neu gerechnet (u_cur, Raster mit Versatz u_off); alle anderen Pixel kommen
// aus dem Verlauf u_hist (volles Bild, Farbe + Tiefe), reprojiziert mit der Tiefe: Kandidaten-Tiefen sind die vier
// umliegenden neuen Proben – gewählt wird die, deren Punkt im Verlauf zur dort gespeicherten Tiefe passt. Passt keine
// (frei gewordene Fläche, Rand), füllt das Pixel aus den neuen Proben. Gegen Schlieren: Verlaufsfarbe in den (leicht
// geweiteten) Wertebereich der 3×3 umliegenden neuen Proben geklemmt. Ohne neue Proben (Zwischenbild bei 30 echten
// Bildern/s, u_hasCur = 0): reine Reprojektion per Fixpunkt-Suche in der Verlaufs-Tiefe, direkt aufs Canvas (u_toCanvas).
// Positionen relativ zur Kamera (u_dpos = Kamera jetzt − Kamera des Verlaufs, in f64 gerechnet): genau auch im Tiefzoom.
const RESOLVE_FS = `#version 300 es
precision highp float;
uniform sampler2D u_cur, u_hist;
uniform vec2 u_res;
uniform ivec2 u_qn;                 // genutzte Größe des Viertelbilds
uniform float u_stride;
uniform vec2 u_off;
uniform int u_hasCur, u_hasHist, u_toCanvas;
uniform vec3 u_fw, u_rt, u_up, u_pfw, u_prt, u_pup, u_dpos;
uniform float u_tanF, u_ptanF, u_scale, u_pscale, u_alpha, u_expo;
uniform vec4 u_vp;
out vec4 o;
vec3 tone(vec3 x) { x *= u_expo; return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
vec3 finish(vec3 col, vec2 pxAll, vec2 resAll) {
    col = tone(col);
    float lum = dot(col, vec3(0.299, 0.587, 0.114));
    col = mix(vec3(lum), col, 1.08);
    vec2 vv = pxAll / resAll - 0.5;
    col *= 1.0 - dot(vv, vv) * 0.3;
    return pow(max(col, vec3(0.0)), vec3(1.0 / 2.2));
}
vec3 rayDir(vec2 px, vec3 fw, vec3 rt, vec3 up, float tf) {
    float mn = min(u_res.x, u_res.y);
    vec2 uv = (px - 0.5 * u_res) / (0.5 * mn);
    return normalize(fw + (uv.x * rt + uv.y * up) * tf);
}
vec2 proj(vec3 v, vec3 fw, vec3 rt, vec3 up, float tf) {
    float z = dot(v, fw);
    if (z <= 1e-30) return vec2(-1e6);
    return vec2(dot(v, rt), dot(v, up)) / (z * tf) * 0.5 * min(u_res.x, u_res.y) + 0.5 * u_res;
}
vec4 hist(vec2 px) { return texture(u_hist, px / u_res); }
// Verlaufsfarbe mit Catmull-Rom (9 bilineare Abgriffe): bilinear verwischte jede Reprojektion das Bild ein wenig mehr
vec3 histCR(vec2 px) {
    vec2 pos = px - 0.5, tc = floor(pos), f = pos - tc;
    vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f)), w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
    vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f)), w3 = f * f * (-0.5 + 0.5 * f);
    vec2 w12 = w1 + w2, o12 = w2 / w12;
    vec2 t0 = (tc - 0.5) / u_res, t3 = (tc + 2.5) / u_res, t12 = (tc + o12 + 0.5) / u_res;
    vec3 r = texture(u_hist, vec2(t0.x, t0.y)).rgb * w0.x * w0.y + texture(u_hist, vec2(t12.x, t0.y)).rgb * w12.x * w0.y
           + texture(u_hist, vec2(t3.x, t0.y)).rgb * w3.x * w0.y + texture(u_hist, vec2(t0.x, t12.y)).rgb * w0.x * w12.y
           + texture(u_hist, vec2(t12.x, t12.y)).rgb * w12.x * w12.y + texture(u_hist, vec2(t3.x, t12.y)).rgb * w3.x * w12.y
           + texture(u_hist, vec2(t0.x, t3.y)).rgb * w0.x * w3.y + texture(u_hist, vec2(t12.x, t3.y)).rgb * w12.x * w3.y
           + texture(u_hist, vec2(t3.x, t3.y)).rgb * w3.x * w3.y;
    return max(r, vec3(0.0));
}
bool inside(vec2 px) { return px.x >= 0.5 && px.y >= 0.5 && px.x <= u_res.x - 0.5 && px.y <= u_res.y - 0.5; }
vec4 cur(ivec2 q) { return texelFetch(u_cur, clamp(q, ivec2(0), u_qn - 1), 0); }
// Verlauf für einen Punkt mit Abstand t (0 = Hintergrund) auf dem Strahl rd: Pixel im Verlauf und Fehlermaß
vec2 histPx(vec3 rd, float t) { return t > 0.0 ? proj(rd * t + u_dpos, u_pfw, u_prt, u_pup, u_ptanF) : proj(rd, u_pfw, u_prt, u_pup, u_ptanF); }
float histErr(vec3 rd, float t, vec2 hp) {
    if (!inside(hp)) return 1e9;
    float hd = hist(hp).a * u_pscale;
    if (t <= 0.0) return hd <= 0.0 ? 0.0 : 1e9;
    if (hd <= 0.0) return 1e9;
    float e = length(rd * t + u_dpos);
    return abs(hd - e) / e;
}
void main() {
    vec2 px = gl_FragCoord.xy;
    vec3 rd = rayDir(px, u_fw, u_rt, u_up, u_tanF);
    // Stelle im Verlauf, deren Punkt auf dieses Pixel fällt (Fixpunkt-Suche in der Verlaufs-Tiefe); itT = ihr Abstand in der
    // jetzigen Kamera (0 = Hintergrund)
    vec2 hp = px; float itT = 0.0;
    for (int k = 0; k < 4; k++) {
        vec4 h = hist(clamp(hp, vec2(0.5), u_res - 0.5));
        if (h.a <= 0.0) { hp = histPx(rd, 0.0); itT = 0.0; break; }
        vec3 Q = rayDir(hp, u_pfw, u_prt, u_pup, u_ptanF) * (h.a * u_pscale) - u_dpos;
        hp += px - proj(Q, u_fw, u_rt, u_up, u_tanF);
        itT = length(Q);
    }
    if (u_hasCur == 0) {
        // Zwischenbild: reine Reprojektion
        vec4 h = hist(clamp(hp, vec2(0.5), u_res - 0.5));
        o = u_toCanvas == 1 ? vec4(finish(h.rgb, px + u_vp.xy, u_vp.zw), 1.0) : vec4(h.rgb, itT / u_scale);
        return;
    }
    vec2 g = (px - 0.5 - u_off) / u_stride;
    ivec2 g0 = ivec2(floor(g + 1e-4));
    vec2 fr = g - vec2(g0);
    bool exact = all(lessThan(abs(fr), vec2(1e-3)));
    // 3×3 neue Proben: Wertebereich (Klemme) und die vier nächsten als Tiefen-Kandidaten
    vec3 mn = vec3(1e9), mx = vec3(-1e9);
    for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) { vec3 c = cur(g0 + ivec2(i, j) + ivec2(fr.x > 0.5 ? 1 : 0, fr.y > 0.5 ? 1 : 0)).rgb; mn = min(mn, c); mx = max(mx, c); }
    vec4 s00 = cur(g0), s10 = cur(g0 + ivec2(1, 0)), s01 = cur(g0 + ivec2(0, 1)), s11 = cur(g0 + ivec2(1, 1));
    float best = 1e9, bt = 0.0; vec2 bp = vec2(0.0);
    if (u_hasHist == 1) {
        float ts[4] = float[4](s00.a, s10.a, s01.a, s11.a);
        for (int k = 0; k < 4; k++) {
            if (exact && k > 0) break;
            float t = ts[k] * u_scale;
            vec2 hp = histPx(rd, t);
            float e = histErr(rd, t, hp);
            if (e < best) { best = e; bt = ts[k]; bp = hp; }
        }
    }
    bool ok = best < 0.03;
    if (!ok && u_hasHist == 1 && inside(hp) && !exact) {
        // keine Nachbarprobe passt (raue Oberfläche: die Tiefe am Pixel liegt zwischen denen der Proben) – dann gilt die
        // Fixpunkt-Stelle, wenn ihre Tiefe im Bereich der vier Proben liegt (sonst wäre es frei geworden)
        float lo = min(min(s00.a, s10.a), min(s01.a, s11.a)) * u_scale, hi = max(max(s00.a, s10.a), max(s01.a, s11.a)) * u_scale;
        bool bgAll = hi <= 0.0, fit = itT <= 0.0 ? bgAll : (lo > 0.0 && itT >= lo * 0.97 && itT <= hi * 1.03);
        if (fit) { ok = true; best = 0.02; bp = hp; bt = itT / u_scale; }
    }
    // Klemme nur, wo die Reprojektion unsicher ist: passt die Tiefe sehr gut (< 0,5 %), gilt der Verlauf – sonst klemmte sie
    // feine Einzelheiten zwischen den Proben weg (Löcher des Menger-Schwamms: Kantenschärfe 0,6 statt ~0,9)
    float cl = smoothstep(0.004, 0.012, best);
    vec3 ext = (mx - mn) * 0.35 + 0.02 * (mx + mn);
    vec3 hc = ok ? histCR(bp) : vec3(0.0);
    hc = mix(hc, clamp(hc, mn - ext, mx + ext), cl);
    if (exact) {
        vec3 c = s00.rgb;
        o = vec4(ok ? mix(hc, c, u_alpha) : c, s00.a);
    } else if (ok) {
        o = vec4(hc, bt);
    } else {
        // frei geworden: aus den neuen Proben – bilinear, aber nur über Proben mit ähnlicher Tiefe wie die nächste
        // (sonst Säume aus Vorder- und Hintergrund)
        vec4 nn = fr.x < 0.5 ? (fr.y < 0.5 ? s00 : s01) : (fr.y < 0.5 ? s10 : s11);
        vec4 sv[4] = vec4[4](s00, s10, s01, s11);
        float wb[4] = float[4]((1.0 - fr.x) * (1.0 - fr.y), fr.x * (1.0 - fr.y), (1.0 - fr.x) * fr.y, fr.x * fr.y);
        vec3 acc = vec3(0.0); float ws = 0.0;
        for (int k = 0; k < 4; k++) {
            float same = (nn.a <= 0.0) == (sv[k].a <= 0.0) && abs(sv[k].a - nn.a) <= 0.05 * max(nn.a, 1e-6) ? 1.0 : 0.25;
            acc += sv[k].rgb * wb[k] * same; ws += wb[k] * same;
        }
        o = vec4(acc / max(ws, 1e-6), nn.a);
    }
    if (u_toCanvas == 1) o = vec4(finish(o.rgb, px + u_vp.xy, u_vp.zw), 1.0);
}`;

// ---------------------------------------------------------------- Mathe in f64 (Kamera, Antippen, Flug, Taylor-Anker)
const V = {
    add: (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
    sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
    mul: (a, s) => [a[0] * s, a[1] * s, a[2] * s],
    dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
    len: (a) => Math.hypot(a[0], a[1], a[2]),
    norm: (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; },
    cross: (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
    lerp: (a, b, u) => [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u],
};
// T(p) = r^n · (sin θ sin φ, cos θ, sin θ cos φ), θ = n·acos(y/r), φ = n·atan2(x, z) (wie im Shader)
function tPow(x, y, z, n) {
    const r = Math.sqrt(x * x + y * y + z * z);
    if (r < 1e-300) return [0, 0, 0];
    const th = n * Math.acos(Math.max(-1, Math.min(1, y / r))), ph = n * Math.atan2(x, z), rn = Math.pow(r, n), st = Math.sin(th);
    return [rn * st * Math.sin(ph), rn * Math.cos(th), rn * st * Math.cos(ph)];
}
function deBoxJS(p, P) {
    const c = P.julia ? P.jc : p, s = P.boxS;
    let x = p[0], y = p[1], z = p[2], dr = 1;
    for (let i = 0; i < P.iter; i++) {
        x = Math.max(-1, Math.min(1, x)) * 2 - x; y = Math.max(-1, Math.min(1, y)) * 2 - y; z = Math.max(-1, Math.min(1, z)) * 2 - z;
        const r2 = x * x + y * y + z * z;
        if (r2 < 0.25) { x *= 4; y *= 4; z *= 4; dr *= 4; } else if (r2 < 1) { x /= r2; y /= r2; z /= r2; dr /= r2; }
        x = s * x + c[0]; y = s * y + c[1]; z = s * z + c[2];
        dr = dr * Math.abs(s) + 1;
        if (x * x + y * y + z * z > 1e5) break;
    }
    return Math.sqrt(x * x + y * y + z * z) / Math.abs(dr);
}
function deMengerJS(p, P) {
    const qb = [Math.abs(p[0]) - 1, Math.abs(p[1]) - 1, Math.abs(p[2]) - 1];
    let d = Math.hypot(Math.max(qb[0], 0), Math.max(qb[1], 0), Math.max(qb[2], 0)) + Math.min(Math.max(qb[0], qb[1], qb[2]), 0);
    let s = 1;
    const md = (v) => v - 2 * Math.floor(v / 2);
    for (let m = 0; m < P.iter; m++) {
        const a = [md(p[0] * s) - 1, md(p[1] * s) - 1, md(p[2] * s) - 1];
        s *= 3;
        const r = a.map(v => Math.abs(1 - 3 * Math.abs(v)));
        const c = (Math.min(Math.max(r[0], r[1]), Math.max(r[1], r[2]), Math.max(r[2], r[0])) - 1) / s;
        if (c > d) d = c;
    }
    return d;
}
// 7.1 Quaternionen-Julia, Kaleidoskop-IFS, Apollonian (wie im Shader)
function deQJJS(p, P) {
    const c = P.qc;
    let a = p[0], b = p[1], cc = p[2], d = 0, m = a * a + b * b + cc * cc, dr = 1;
    for (let i = 0; i < P.iter; i++) {
        dr = 2 * Math.sqrt(m) * dr;
        const na = a * a - b * b - cc * cc - d * d + c[0], nb = 2 * a * b + c[1], nc = 2 * a * cc + c[2], nd = 2 * a * d + c[3];
        a = na; b = nb; cc = nc; d = nd;
        m = a * a + b * b + cc * cc + d * d;
        if (m > 256) break;
    }
    return 0.25 * Math.log(m) * Math.sqrt(m) / dr;
}
function deKIFSJS(p, P) {
    const s = P.kp[0], c1 = Math.cos(P.kp[1]), s1 = Math.sin(P.kp[1]), c2 = Math.cos(P.kp[2]), s2 = Math.sin(P.kp[2]);
    let x = p[0], y = p[1], z = p[2], k = 1, t;
    for (let i = 0; i < P.iter; i++) {
        t = c1 * x - s1 * y; y = s1 * x + c1 * y; x = t;
        x = Math.abs(x); y = Math.abs(y); z = Math.abs(z);
        if (x < y) { t = x; x = y; y = t; }
        if (x < z) { t = x; x = z; z = t; }
        if (y < z) { t = y; y = z; z = t; }
        t = c2 * y - s2 * z; z = s2 * y + c2 * z; y = t;
        x = x * s - (s - 1); y = y * s - (s - 1); z = z * s - (s - 1);
        if (z < -0.5 * (s - 1)) z += s - 1;
        k *= s;
    }
    const dx = Math.abs(x) - 1, dy = Math.abs(y) - 1, dz = Math.abs(z) - 1;
    return (Math.min(Math.max(dx, dy, dz), 0) + Math.hypot(Math.max(dx, 0), Math.max(dy, 0), Math.max(dz, 0))) / k;
}
function deApolJS(p, P) {
    let x = p[0], y = p[1], z = p[2], scale = 1;
    const fr = (v) => -1 + 2 * (0.5 * v + 0.5 - Math.floor(0.5 * v + 0.5));
    for (let i = 0; i < P.iter; i++) {
        x = fr(x); y = fr(y); z = fr(z);
        const r2 = x * x + y * y + z * z, k = P.kp[0] / Math.max(r2, 1e-300);
        x *= k; y *= k; z *= k; scale *= k;
    }
    return 0.25 * Math.abs(y) / scale;
}
// Distanzschätzung in f64 (gleiche Formel wie der Shader); P: { kind, power, boxS, julia, jc, iter, qc, kp }
function deJS(p, P) {
    if (P.kind === 1) return deBoxJS(p, P);
    if (P.kind === 2) return deMengerJS(p, P);
    if (P.kind === 3) return deQJJS(p, P);
    if (P.kind === 4) return deKIFSJS(p, P);
    if (P.kind === 5) return deApolJS(p, P);
    const n = P.power, c = P.julia ? P.jc : p;
    let w = p, m = V.dot(w, w), dr = 1;
    for (let i = 0; i < P.iter; i++) {
        if (m > 256) break;
        const r = Math.sqrt(m);
        dr = n * Math.pow(r, n - 1) * dr + (P.julia ? 0 : 1);
        const t = tPow(w[0], w[1], w[2], n);
        w = [c[0] + t[0], c[1] + t[1], c[2] + t[2]];
        m = V.dot(w, w);
        if (dr > 1e300) break;
    }
    return 0.25 * Math.log(m) * Math.sqrt(m) / dr;
}
function boundOf(P) {
    // Mandelbox: Ausdehnung hängt stark von der Skalierung ab (s = 2: Würfel ±6, s = −1,5: ±~2,6) -> abgetastet
    if (P.kind === 1) return boxExtent(P.boxS || 2, P.julia ? P.jc : null) * 1.08 + 0.05;
    if (P.kind === 2) return 1.75;
    if (P.kind === 3) return 1.9;
    if (P.kind === 4) return 2.4;
    if (P.kind === 5) return 400;       // Apollonian: unendlicher Schaum – die Kamera fliegt darin (keine Hülle; Schritte begrenzen)
    return P.julia ? 2.2 : (P.power < 3.5 ? 2.2 : (P.power < 6 ? 1.7 : 1.45));
}
// Ausdehnung der Mandelbox (größter Abstand eines Oberflächenpunkts vom Ursprung): Strahlen aus 14 Richtungen (Achsen,
// Raumdiagonalen) von außen auf den Ursprung zu; zwischengespeichert je Skalierung/Julia-c
const EXT = new Map();
function boxExtent(sc, jc) {
    const key = sc + '|' + (jc ? jc.join(',') : '');
    if (EXT.has(key)) return EXT.get(key);
    const P = { kind: 1, boxS: sc, julia: !!jc, jc: jc || [0, 0, 0], iter: 14 };
    const dirs = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
    for (const a of [1, -1]) for (const b of [1, -1]) for (const c of [1, -1]) dirs.push(V.norm([a, b, c]));
    let R = 0.5;
    for (const d of dirs) {
        let t = 0;
        const R0 = 40;
        for (let i = 0; i < 400; i++) {
            const p = V.mul(d, R0 - t);
            const e = deBoxJS(p, P);
            if (e < 1e-3) { R = Math.max(R, R0 - t); break; }
            t += e * 0.9;
            if (t > R0) break;
        }
    }
    EXT.set(key, R);
    return R;
}
// Strahl gegen die Oberfläche (f64). Rückgabe: { t, p, steps, hit }
function marchJS(ro, rd, P, pix, maxT) {
    const R = boundOf(P);
    const b = V.dot(ro, rd), cc = V.dot(ro, ro) - R * R, disc = b * b - cc;
    if (disc <= 0) return { hit: false, t: Infinity, steps: 0 };
    const sq = Math.sqrt(disc);
    let t = Math.max(0, -b - sq);
    const t1 = Math.min(-b + sq, maxT || Infinity);
    for (let i = 0; i < 600; i++) {
        const p = V.add(ro, V.mul(rd, t));
        const d = deJS(p, P);
        if (d < Math.max(pix * t, 1e-12) * 0.5) return { hit: true, t, p, steps: i };
        t += d * 0.9;
        if (t > t1) break;
    }
    return { hit: false, t: Infinity, steps: 600 };
}
// Anker für die Entwicklung der ersten Iteration: F(P0), Jacobi J (3×3) und Hesse H_k (je 3×3), Spaltenweise (GLSL mat3)
function anchorJS(P0, P) {        // (nur Mandelbulb)
    const n = P.power;
    const F = (p) => { const t = tPow(p[0], p[1], p[2], n); const c = P.julia ? P.jc : p; return [c[0] + t[0], c[1] + t[1], c[2] + t[2]]; };
    const K = F(P0);
    const h1 = 1e-5 * Math.max(1e-3, V.len(P0));
    const J = new Float64Array(9);
    for (let j = 0; j < 3; j++) {
        const e = [0, 0, 0]; e[j] = h1;
        const a = F(V.add(P0, e)), b = F(V.sub(P0, e));
        for (let k = 0; k < 3; k++) J[j * 3 + k] = (a[k] - b[k]) / (2 * h1);      // Spalte j, Zeile k
    }
    const h2 = 4e-4 * Math.max(1e-3, V.len(P0));
    const H = [new Float64Array(9), new Float64Array(9), new Float64Array(9)];
    for (let a = 0; a < 3; a++) for (let b = a; b < 3; b++) {
        const ea = [0, 0, 0], eb = [0, 0, 0]; ea[a] = h2; eb[b] = h2;
        const pp = F(V.add(V.add(P0, ea), eb)), pm = F(V.sub(V.add(P0, ea), eb)), mp = F(V.add(V.sub(P0, ea), eb)), mm = F(V.sub(V.sub(P0, ea), eb));
        for (let k = 0; k < 3; k++) { const v = (pp[k] - pm[k] - mp[k] + mm[k]) / (4 * h2 * h2); H[k][b * 3 + a] = v; H[k][a * 3 + b] = v; }
    }
    const r = V.len(P0);
    const dr1 = n * Math.pow(r, n - 1) + (P.julia ? 0 : 1);
    return { P0, K, J, H, dr1 };
}

root.FKBulb = { BULB_FS, POST_FS, SHADE_FS, RESOLVE_FS, deJS, marchJS, anchorJS, tPow, boundOf, V, create(ctx) {
    let R, S, HP, look, toast, t, emit, canvas;          // aus app.js, gesetzt in link()
    const gl = () => R.gl;
    const Q = ctx.Q;
    const RM = () => ctx.RM && ctx.RM.matches;       // „Bewegung reduzieren“: kein Atmen
    const B = {
        // Kamera (f64): Position, Gieren (um die Welt-Hochachse), Nicken; Drehpunkt für Orbit-Gesten
        pos: [1.38, 1.05, -2.15], yaw: -0.5706, pitch: -0.39, pivot: [0, 0, 0],
        fov: 50 * Math.PI / 180,
        // Parameter
        // (Stil, Nebel, Tiefenunschärfe, Atmen sind Einstellungen: S.bulbStyle, S.bulbFog, S.bulbDof, S.bulbBreathe)
        power: 8, power0: 8, julia: false, jc: [0.35, 0.45, -0.25], focus: 0, boxS: 2,
        // 7.1: Quaternionen-Julia c (4D, qa = Animation an), Kaleidoskop-IFS (Skalierung, Winkel 1, 2), Apollonian (Stärke)
        qc: [-0.08, 0.0, -0.83, -0.025], qa: false, kp: [1.9, 0.7, 0.2, 0], ap: 1.18,
        // Laufzeit
        anim: null, inertia: null, gest: null, zoom: 1, dSurf: 1.45, limit: false, limitWarned: false,
        ok: null, why: '', key: '', still: null, mot: null, scaleM: 0.6, rows: 0, info: {},
    };
    // Etappe 7: Art des 3D-Fraktals aus der Welt (6 Mandelbulb, 8 Mandelbox, 9 Menger-Schwamm)
    const KIND = { 6: 0, 8: 1, 9: 2, 16: 3, 17: 4, 18: 5 };
    const kindOf = () => KIND[S.formula] || 0;
    // Startansicht: schräg von oben (3/4-Ansicht), Abstand je Art (Mandelbulb 2,76; Mandelbox ~2,1 × Hülle; Menger 4,6)
    const HDIR = V.norm([1.38, 1.05, -2.15]);
    function homeOf(k) {
        const d = k === 1 ? 2.3 * boxExtent(B.boxS, null) : k === 2 ? 4.6 : k === 3 ? 3.3 : k === 4 ? 5.2 : k === 5 ? 2.9 : 2.7621;
        return { pos: V.mul(HDIR, d), yaw: Math.atan2(-HDIR[0], -HDIR[2]), pitch: Math.asin(-HDIR[1]) };
    }
    let HOME = homeOf(0);
    let Z0 = 1.45;                     // Abstandsschätzung der Startansicht (Zoom 1)
    function setHome() {
        HOME = homeOf(kindOf());
        Z0 = deJS(HOME.pos, Object.assign(params(), { iter: iterFor(1) + 2 }));
    }

    // ---------------- Kamera
    // Blickrichtung aus Gieren/Nicken; rt zeigt im Bild nach rechts, up nach oben
    // 7.1.9: gezeigte Kamera = Kurs (B.yaw/B.pitch) + sanftes Schwanken (B.swY/B.swP) + Rollen (B.roll: Schwanken und
    // Querneigung in Kurven); raw = nur der Kurs (Autopilot, Sonden, Kollision – das Schwanken stört die Bahn nicht)
    function camBasis(raw) {
        const yaw = B.yaw + (raw ? 0 : B.swY || 0), pitch = Math.max(-1.52, Math.min(1.52, B.pitch + (raw ? 0 : B.swP || 0)));
        const cp = Math.cos(pitch);
        const fw = [cp * Math.sin(yaw), Math.sin(pitch), cp * Math.cos(yaw)];
        let rt = [Math.cos(yaw), 0, -Math.sin(yaw)];
        let up = V.cross(fw, rt);
        if (V.dot(up, [0, 1, 0]) < 0) up = V.mul(up, -1);
        const rl = raw ? 0 : B.roll || 0;
        if (rl) { const c = Math.cos(rl), sn = Math.sin(rl); const rt2 = V.add(V.mul(rt, c), V.mul(up, sn)); up = V.sub(V.mul(up, c), V.mul(rt, sn)); rt = rt2; }
        return { fw, rt, up };
    }
    // Iterationen in JS (Antippen, Zoom, Kollision) wie im Ruhebild – dieselbe Oberfläche wie im Bild
    const kpNow = () => kindOf() === 5 ? [B.ap, 0, 0, 0] : B.kp;
    const params = (extra) => ({ kind: kindOf(), power: B.power, boxS: B.boxS, julia: B.julia && kindOf() <= 1, jc: B.jc, qc: B.qc, kp: kpNow(), iter: iterFor(B.zoom) + 2 + (extra || 0) });
    function iterFor(z) {
        const lz = Math.log10(Math.max(1, z)), k = kindOf();
        if (k === 1) return Math.max(10, Math.min(30, Math.round(11 + 2.6 * lz)));      // Mandelbox
        if (k === 2) return Math.max(4, Math.min(16, Math.round(5 + 2.2 * lz)));        // Menger: eine Stufe je Faktor 3
        if (k === 3) return Math.max(9, Math.min(26, Math.round(10 + 2.6 * lz)));       // Quaternionen-Julia
        if (k === 4) return Math.max(8, Math.min(24, Math.round(9 + 2.2 * lz)));        // Kaleidoskop-IFS
        if (k === 5) return Math.max(7, Math.min(18, Math.round(8 + 1.8 * lz)));        // Apollonian
        return Math.max(8, Math.min(28, Math.round(8 + 2.6 * lz)));
    }
    // Strahl durch einen Bildschirmpunkt (CSS-Pixel)
    function rayAt(x, y) {
        const cb = camBasis(), H = ctx.cssH, W = ctx.cssW, tf = Math.tan(B.fov / 2), mn = Math.min(W, H);
        const u = (x - W / 2) / (mn / 2), v = -(y - H / 2) / (mn / 2);
        return { ro: B.pos, rd: V.norm(V.add(cb.fw, V.add(V.mul(cb.rt, u * tf), V.mul(cb.up, v * tf)))), pix: 2 * tf / mn };
    }
    function pick(x, y, extra) { const r = rayAt(x, y); const h = marchJS(r.ro, r.rd, params(extra), r.pix); return h.hit ? h : null; }
    // Abstand zur Oberfläche an der Kamera -> Zoom (1 = Startansicht) und Iterationen
    function updateZoom() {
        const d = Math.max(1e-12, deJS(B.pos, params()));
        B.dSurf = d;
        B.zoom = Math.max(0.05, Z0 / d);
        S.cam = { cx: S.cam.cx, cy: S.cam.cy, zoom: B.zoom };
    }
    // kleinster erlaubter Abstand: ein Pixel an der Oberfläche ≥ PIXMIN (Taylor-Anker, s. o.)
    const PIXMIN = +(Q.get('bulbpix') || 2e-8);     // gemessen: mit Anker sauber bis ~8·10⁴ (ohne Anker dort schon körnig), 1,6·10⁵ körnig
    // Mandelbox/Menger ohne Anker: float32 allein (Positionen bis ~6 groß) – Grenze am Bild bestimmt
    const PIXK = [1, 12, 8, 10, 8, 8];
    function minDist() { return PIXMIN * PIXK[kindOf()] / (2 * Math.tan(B.fov / 2) / Math.max(1, Math.min(canvas.width, canvas.height))); }
    function setPos(p) {
        // Kollision: nie in die Oberfläche (Abstand ≥ halber Mindestabstand) und nicht beliebig weit weg
        const d = deJS(p, params()), lim = minDist();
        if (d < lim) {
            if (!B.limitWarned) { B.limitWarned = true; toast(t('bulb_limit'), 3600); }
            B.limit = true;
            return false;
        }
        if (d > lim * 3) B.limitWarned = false;
        B.limit = false;
        if (V.len(p) > 12) p = V.mul(V.norm(p), 12);
        B.pos = p;
        ctx.camDirty = true;
        return true;
    }
    // Kamera um einen Punkt drehen (Gieren um die Welt-Hochachse, Nicken um die Kamera-Rechte); der Punkt bleibt im Bild stehen
    function orbit(base, dyaw, dpitch) {
        const piv = base.pivot;
        let pitch = Math.max(-1.45, Math.min(1.45, base.pitch + dpitch));
        dpitch = pitch - base.pitch;
        let rel = V.sub(base.pos, piv);
        // Nicken um die Rechte der Ausgangskamera
        const rt = [Math.cos(base.yaw), 0, -Math.sin(base.yaw)];
        rel = rotAxis(rel, rt, -dpitch);
        // Gieren um die Welt-Hochachse
        rel = rotAxis(rel, [0, 1, 0], dyaw);
        B.yaw = base.yaw + dyaw; B.pitch = pitch;
        setPos(V.add(piv, rel));
        ctx.camDirty = true;
    }
    function rotAxis(v, k, a) {      // Rodrigues
        const c = Math.cos(a), s = Math.sin(a), kv = V.cross(k, v), kd = V.dot(k, v);
        return [v[0] * c + kv[0] * s + k[0] * kd * (1 - c), v[1] * c + kv[1] * s + k[1] * kd * (1 - c), v[2] * c + kv[2] * s + k[2] * kd * (1 - c)];
    }
    // Zoomen auf einen Punkt zu (der Punkt bleibt an seiner Bildstelle): Abstand ÷ f
    function zoomToward(base, P, f) {
        const np = V.add(P, V.mul(V.sub(base.pos, P), 1 / f));
        if (setPos(np) || f <= 1) return;
        // Grenze: so nah wie erlaubt (Halbierung zwischen Ausgangspunkt und Ziel)
        let lo = 0, hi = 1;
        for (let k = 0; k < 24; k++) { const m = (lo + hi) / 2; if (setPos(V.lerp(base.pos, np, m))) lo = m; else hi = m; }
        if (lo > 0) setPos(V.lerp(base.pos, np, lo));
    }
    // Drehpunkt: Oberfläche in der Bildmitte, in der Übersicht der Ursprung
    function pivotNow() {
        if (B.zoom < 1.6 && V.len(B.pos) > 1.8) return [0, 0, 0];
        const h = pick(ctx.cssW / 2, ctx.cssH / 2);
        if (h) return h.p;
        return V.add(B.pos, V.mul(camBasis().fw, Math.max(B.dSurf, 0.05)));
    }
    // Punkt unter dem Finger: Treffer, sonst Punkt auf dem Strahl in der Tiefe des Drehpunkts
    function pointUnder(x, y, fallbackDist) {
        const h = pick(x, y);
        if (h) return h.p;
        const r = rayAt(x, y);
        return V.add(r.ro, V.mul(r.rd, fallbackDist));
    }

    // ---------------- Gesten (aus app.js weitergereicht, wenn der Mandelbulb aktiv ist)
    const G = {
        start(ax, ay) {
            B.anim = null; B.inertia = null;
            const piv = pivotNow();
            B.gest = { pos: B.pos, yaw: B.yaw, pitch: B.pitch, pivot: piv, ax, ay, zp: null, n: 1 };
        },
        transform(ax0, ay0, ax, ay, scale, rot, n) {
            const g = B.gest;
            if (!g) return;
            if (ctx.FLY.on && ctx.FLY.mode === 'bulb') {
                if (n >= 2 || Math.abs(scale - 1) > 0.02) { ctx.stopFly(); }      // zwei Finger: Flug aus, normal zoomen
                else { flySteer(ax - (g.lx === undefined ? ax0 : g.lx), ay - (g.ly === undefined ? ay0 : g.ly)); g.lx = ax; g.ly = ay; return; }
            }
            if (n >= 2 || Math.abs(scale - 1) > 0.01) {
                if (!g.zp) g.zp = pointUnder(ax0, ay0, V.len(V.sub(g.pivot, g.pos)));
                const base = { pos: g.pos, yaw: g.yaw, pitch: g.pitch, pivot: g.zp };
                zoomToward(base, g.zp, scale);
                // zwei Finger gemeinsam verschieben = drehen um den Zoompunkt
                const k = Math.PI / Math.max(320, ctx.cssW) * 0.9;
                if (Math.hypot(ax - ax0, ay - ay0) > 2) {
                    const b2 = { pos: B.pos, yaw: g.yaw, pitch: g.pitch, pivot: g.zp };
                    orbit(b2, (ax - ax0) * k, -(ay - ay0) * k);
                }
                return;
            }
            const k = Math.PI / Math.max(320, ctx.cssW) * 1.1;
            orbit(g, (ax - ax0) * k, -(ay - ay0) * k);
        },
        end(vx, vy, vs) {
            const g = B.gest; B.gest = null;
            if (!g || ctx.FLY.on) return;
            const k = Math.PI / Math.max(320, ctx.cssW) * 1.1;
            if (Math.hypot(vx, vy) > 60) B.inertia = { vy: vx * k, vp: -vy * k, pivot: g.pivot };
        },
        doubleTap(x, y) {
            const h = pick(x, y);
            if (h) flyToPoint(h.p, 3, 0.55, true);
            else flyToPoint(pivotNow(), 3, 0.45, false);
        },
        twoFingerTap() { flyToPoint(pivotNow(), 1 / 3, 0.45, false); },
        wheel(x, y, f) {
            B.anim = null; B.inertia = null;
            const P = pointUnder(x, y, Math.max(B.dSurf, 0.05) * 1.5);
            zoomToward({ pos: B.pos }, P, f);
        },
        orbitMouse(dx, dy, phase) {
            if (phase === 'start') { G.start(0, 0); return; }
            if (phase === 'end') { B.gest = null; return; }
            const g = B.gest; if (!g) return;
            const k = Math.PI / Math.max(320, ctx.cssW) * 1.1;
            orbit(g, dx * k, -dy * k);
        },
        // Tiefenunschärfe an: Tipp setzt den Fokus auf die Oberfläche unter dem Finger (true = Tipp erledigt)
        tap(x, y) {
            if (!(S.bulbDof > 0)) return false;
            const h = pick(x, y);
            if (!h) return false;
            B.focus = h.t * V.dot(rayAt(x, y).rd, camBasis().fw);
            invalidate();
            toast(t('bulb_focus'), 1400);
            return true;
        },
        longPress(x, y) {
            if (kindOf() > 1) return false;              // Julia-Variante nur für Mandelbulb und Mandelbox
            const h = pick(x, y);
            if (!h) return false;
            // Julia-Bulb: c = dieser Oberflächenpunkt
            B.julia = true; B.jc = h.p.slice();
            if (navigator.vibrate) try { navigator.vibrate(12); } catch (e) {}
            invalidate(); emit('bulb');
            toast(t('bulb_julia_here') + ' (' + h.p.map(v => v.toFixed(3)).join(', ') + ')', 3200);
            return true;
        },
    };
    // Kamerafahrt zu einem Punkt: Abstand ÷ f, Blick dreht weich zum Punkt (center = true)
    function flyToPoint(P, f, dur, center) {
        B.inertia = null;
        const a = { pos: B.pos, yaw: B.yaw, pitch: B.pitch };
        let endPos = V.add(P, V.mul(V.sub(B.pos, P), 1 / f));
        const lim = minDist(), Pp = params();
        let k = 0;
        while (deJS(endPos, Pp) < lim && k++ < 40) endPos = V.add(P, V.mul(V.sub(endPos, P), 1.25));
        if (k > 0 && !B.limitWarned) { B.limitWarned = true; toast(t('bulb_limit'), 3600); }
        const dir = V.norm(V.sub(P, endPos));
        const by = center ? Math.atan2(dir[0], dir[2]) : B.yaw, bp = center ? Math.asin(Math.max(-1, Math.min(1, dir[1]))) : B.pitch;
        let dy = by - a.yaw; while (dy > Math.PI) dy -= 2 * Math.PI; while (dy < -Math.PI) dy += 2 * Math.PI;
        B.anim = { t0: performance.now(), dur: dur * 1000, a, P, f, la: Math.log(V.len(V.sub(a.pos, P))), lb: Math.log(V.len(V.sub(endPos, P))), dir0: V.norm(V.sub(a.pos, P)), dir1: V.norm(V.sub(endPos, P)), yaw1: a.yaw + dy, pitch1: bp };
        B.pivot = P;
    }
    const ease = (u) => u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
    function update(now, dt) {
        // Atmen: der Exponent schwingt langsam um den eingestellten Wert (±1,5, eine Schwingung in ~18 s)
        if (S.bulbBreathe && S.anim && !RM()) B.power = Math.max(2, Math.min(16, B.power0 + 1.5 * Math.sin(S.time * 0.35)));
        else if (B.power !== B.power0) B.power = B.power0;
        // 7.1 Quaternionen-Julia animiert: c wandert langsam auf einer Bahn um den eingestellten Wert (die Form fließt)
        if (kindOf() === 3 && B.qa && !RM()) {
            B.qT = (B.qT || 0) + dt;
            const t = B.qT * 0.25, c0 = B.qc0 || (B.qc0 = B.qc.slice());
            B.qc = [c0[0] + 0.12 * Math.sin(t), c0[1] + 0.1 * Math.sin(t * 0.77 + 1), c0[2] + 0.12 * Math.cos(t * 0.61), c0[3] + 0.1 * Math.sin(t * 0.53 + 2)];
            ctx.RC.dirty = true;
        } else if (B.qc0) { B.qc = B.qc0; B.qc0 = null; }
        if (B.anim) {
            const A = B.anim, u = Math.min(1, (now - A.t0) / A.dur), e = ease(u);
            const r = Math.exp(A.la + (A.lb - A.la) * e);
            const dir = V.norm(V.lerp(A.dir0, A.dir1, e));
            B.pos = V.add(A.P, V.mul(dir, r));
            B.yaw = A.a.yaw + (A.yaw1 - A.a.yaw) * e; B.pitch = A.a.pitch + (A.pitch1 - A.a.pitch) * e;
            ctx.camDirty = true;
            if (u >= 1) { if (A.endPos) { B.pos = A.endPos.slice(); B.yaw = A.yaw1; B.pitch = A.pitch1; } B.anim = null; }
        } else if (B.inertia) {
            const I = B.inertia, k = Math.exp(-dt / 0.32);
            orbit({ pos: B.pos, yaw: B.yaw, pitch: B.pitch, pivot: I.pivot }, I.vy * dt, I.vp * dt);
            I.vy *= k; I.vp *= k;
            if (Math.hypot(I.vy, I.vp) < 0.02) B.inertia = null;
        }
        // 7.1.9 Fluglage nach dem Flug weich zurück (Schwanken, Rollen, Blick nach unten beim Gleiten)
        if (!(ctx.FLY.on && ctx.FLY.mode === 'bulb') && (B.swY || B.swP || B.roll)) {
            const k = Math.exp(-dt / 0.6);
            B.swY *= k; B.swP *= k; B.roll *= k; F.bank = (F.bank || 0) * k;
            if (Math.abs(B.swY) + Math.abs(B.swP) + Math.abs(B.roll) < 1e-5) B.swY = B.swP = B.roll = 0;
            ctx.camDirty = true;
        }
        updateZoom();
        if (TAG && B.ok) haze(dt);
    }
    function moving() { return !!(B.anim || B.inertia || B.gest); }
    // (ein per Tipp gesetzter Fokus gilt, bis sich die Kamera bewegt; danach wieder Auto-Fokus auf die Bildmitte)
    function home() {
        setHome();
        B.pos = HOME.pos.slice(); B.yaw = HOME.yaw; B.pitch = HOME.pitch; B.anim = null; B.inertia = null; B.limit = false; sunHere();
        ctx.camDirty = true; updateZoom();
    }
    function invalidate() { B.key = ''; }

    // ---------------- GPU
    let FLOAT = null;
    const T = { mot: null, acc: null, tmp: null, qc: null, h0: null, h1: null };     // Ziele: { w, h, tex: [1 oder 3], fbo }
    function target(w, h, n, fmt) {
        const g = gl(), nt = n || 3;
        const tex = [], fbo = g.createFramebuffer();
        g.bindFramebuffer(g.FRAMEBUFFER, fbo);
        for (let i = 0; i < nt; i++) {
            const tx = g.createTexture();
            g.bindTexture(g.TEXTURE_2D, tx);
            g.texStorage2D(g.TEXTURE_2D, 1, fmt || g.RGBA16F, w, h);
            g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, fmt ? g.NEAREST : g.LINEAR);
            g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, fmt ? g.NEAREST : g.LINEAR);
            g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
            g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
            g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0 + i, g.TEXTURE_2D, tx, 0);
            tex.push(tx);
        }
        g.drawBuffers([g.COLOR_ATTACHMENT0, g.COLOR_ATTACHMENT1, g.COLOR_ATTACHMENT2].slice(0, nt));
        const ok = g.checkFramebufferStatus(g.FRAMEBUFFER) === g.FRAMEBUFFER_COMPLETE;
        g.bindFramebuffer(g.FRAMEBUFFER, null);
        if (!ok) { tex.forEach(x => g.deleteTexture(x)); g.deleteFramebuffer(fbo); return null; }
        return { w, h, tex, fbo };
    }
    function freeTarget(x) { if (!x || R.lost) return; if (x.pre) { freeTarget(x.pre); x.pre = null; } const g = gl(); x.tex.forEach(t => g.deleteTexture(t)); g.deleteFramebuffer(x.fbo); }
    function ensure(name, w, h, n) {
        const x = T[name];
        if (x && x.w === w && x.h === h) return x;
        freeTarget(x);
        T[name] = target(w, h, n);
        return T[name];
    }
    function reset() { T.mot = T.acc = T.tmp = T.qc = T.h0 = T.h1 = null; B.still = null; B.key = ''; FLOAT = null; B.fence = null; H.ok = false; WARM.k = 0; }
    // Kann die neue Darstellung laufen? (Float-Renderziel + Shader übersetzt); sonst Rückfall auf presentBulb (6.x)
    // 7.6 ein gemeinsames Programm für alle Welten; ?spez=1 = je Welt ein eigenes mit festem u_kind (am M1 kaum schneller, aber bis 29 s Übersetzung beim Weltwechsel): der Übersetzer wirft die fünf anderen Formeln
    // und außerhalb des Mandelbulbs den Taylor-Anker weg – kleinerer Shader, weniger Register, schneller auf jeder GPU
    const SPEZ = Q.get('spez') === '1', TAG = Q.get('licht') !== '0' ? 1 : 0, PFS = {};
    const prog = () => progOf(kindOf());
    function progOf(k) {
        if (!SPEZ) return ['bulb7', BULB_FS];
        if (!PFS[k]) {
            let s = BULB_FS.replace('uniform int u_kind;', `const int u_kind = ${k};`);
            if (k !== 0) s = s.replace('uniform int u_tay;', 'const int u_tay = 0;');
            if (k > 1) s = s.replace('uniform int u_julia;', 'const int u_julia = 0;');
            PFS[k] = s;
        }
        return ['bulb7k' + k, PFS[k]];
    }
    // Die Programme der übrigen Welten nacheinander im Stillstand vorbereiten (nie im Flug, nie zwei zugleich, nur mit paralleler
    // Übersetzung): der Wechsel in die nächste 3D-Welt zeigte sonst erst nach Sekunden das fertige Bild
    const WARM = { k: 0, timer: 0 };
    function warmNext() {
        if (!SPEZ || !R.parallelCompile || R.noWarm || WARM.k > 5 || WARM.timer) return;
        WARM.timer = setTimeout(() => {
            WARM.timer = 0;
            if (R.lost || document.hidden || !B.still || !B.still.done || (ctx.FLY && ctx.FLY.on)) return;     // (das nächste fertige Ruhebild setzt fort)
            try { if (R.programReady(...progOf(WARM.k))) WARM.k++; } catch (e) { WARM.k++; }
            warmNext();
        }, 250);
    }
    // 7.6 Vorlauf (?vorlauf=0 = aus): ein Strahl je 8×8-Kachel tastet sich als Kegel voran, der alle Strahlen der Kachel einschließt,
    // und hält, bevor eine Fläche den Kegel berühren kann. Die Pixel starten dort statt an der Kamera – gleiches Bild, weniger Schritte
    const VOR = TAG && Q.get('vorlauf') !== '0', VFS = {};
    const PRE_MAIN = `void main() {
    vec2 px = (floor(gl_FragCoord.xy) * 8.0 + 3.5) * u_stride + 0.5 + u_off + u_vp.xy;
    float mn = min(u_vp.z, u_vp.w);
    vec2 uv = (px - 0.5 * u_vp.zw) / (0.5 * mn);
    vec3 rd = normalize(u_fw + (uv.x * u_rt + uv.y * u_up) * u_tanF);
    float k = (2.0 * u_tanF / mn) * (5.66 * u_stride + 1.5) * 1.1;
    float ol = length(u_ro), t = max(0.0, ol - u_bound), tE = ol + u_bound;
    for (int i = 0; i < 128; i++) {
        float s = (deQ(rd * t) * u_stepK - k * t) / (1.0 + k);
        if (s < 0.25 * k * t || s <= 0.0) break;
        t += s;
        if (t > tE) break;
    }
    o0 = vec4(t * 0.9995, 0.0, 0.0, 0.0); o1 = vec4(0.0); o2 = vec4(0.0);
}
`;
    function preProg() {
        const [k, s] = prog();
        if (!VFS[k]) VFS[k] = s.slice(0, s.lastIndexOf('void main() {')) + PRE_MAIN;
        return [k + 'v', VFS[k]];
    }
    // Dunst nach der wirklichen Blicktiefe: 15 Strahlen über das Bild (f64); Beginn nahe dem vorderen Fünftel, Maß nach dem hinteren.
    // Sprung (Link, Sehenswürdigkeit, Welt): alle sofort; Bewegung: ein Strahl je Bild, ~1,2 s geglättet – kein Pumpen im Flug
    const HZ = { key: '', v: null, r: [], l: [], i: 0, pos: null, sk: '' };
    const HZR = [[0, 0], [-0.6, 0.3], [0.6, -0.3], [-0.3, -0.6], [0.3, 0.6], [-0.9, -0.2], [0.9, 0.2], [0, 0.85], [0, -0.85], [-0.75, 0.75], [0.75, -0.75], [-0.75, -0.75], [0.75, 0.75], [-0.3, 0.1], [0.3, -0.1]];
    function haze(dt) {
        const key = [B.pos[0], B.pos[1], B.pos[2], B.yaw, B.pitch].join(), sk = [kindOf(), B.boxS, B.ap, kindOf() === 4 ? B.kp.join() : '', B.julia, B.power0].join();
        if (HZ.v && key === HZ.key && sk === HZ.sk) return HZ.v;
        const P = params(), cb = camBasis(), tf = Math.tan(B.fov / 2), far = [6, 30, 8, 8, 12, 16][P.kind] + (P.kind === 5 ? 0 : V.len(B.pos));
        const ray = (i) => { const h = marchJS(B.pos, V.norm(V.add(cb.fw, V.add(V.mul(cb.rt, HZR[i][0] * tf), V.mul(cb.up, HZR[i][1] * tf)))), P, 0.004, far); HZ.r[i] = h.hit ? h.t : -1;
            // kommt an dieser Stelle Sonne an? (regelt das Fülllicht: Tunnel und Gänge wären sonst dunkel)
            HZ.l[i] = 0;
            if (h.hit && P.kind !== 5) { const n = nrmAt(h.p), L = V.norm(lichtOf(P.kind).slice(0, 3)); if (V.dot(n, L) > 0.1) HZ.l[i] = marchJS(V.add(h.p, V.mul(n, h.t * 0.012)), L, P, 0.004, 0.8 * far).hit ? 0 : 1; } };
        const jump = !HZ.v || sk !== HZ.sk || V.len(V.sub(B.pos, HZ.pos)) > 1.5 * B.dSurf + 1e-12;
        if (jump) for (let i = 0; i < HZR.length; i++) ray(i); else { HZ.i = (HZ.i + 1) % HZR.length; ray(HZ.i); }
        HZ.key = key; HZ.sk = sk; HZ.pos = B.pos.slice();
        const t = HZ.r.filter(x => x > 0).sort((x, y) => x - y);
        const f0 = lichtOf(P.kind)[3];
        let w = HZ.v ? HZ.v.slice() : [B.dSurf * 4, B.dSurf * 0.7, f0];
        if (t.length > 3) {
            const lo = 0.9 * t[Math.floor(t.length * 0.2)], hi = t[Math.floor((t.length - 1) * 0.8)];
            w = [[11, 8, 7, 8, 10, 6.5][P.kind] * Math.max(hi - lo, 0.5 * hi), lo, 0];
            const lit = HZ.l.reduce((x, y) => x + y, 0) / t.length;
            // (in der Mandelbox voll; bei den anderen nur dicht an der Fläche: von außen nahm es den Schatten die Form, aus der Nähe
            // wurde der Flug auf der Schattenseite sonst fast schwarz)
            const nah = Math.min(1, Math.max(0, 1.3 - B.dSurf / 0.15));
            w[2] = P.kind === 5 ? f0 : f0 + (P.kind === 1 ? 1.5 - f0 : 0.15 + (1.0 - f0) * nah) * Math.max(0, 1 - 4 * lit);
        }
        const k = jump ? 1 : 1 - Math.exp(-Math.min(dt || 0.016, 0.1) / 1.2);
        HZ.v = jump ? w : [0, 1, 2].map(i => Math.exp(Math.log(HZ.v[i]) + (Math.log(Math.max(w[i], 1e-12)) - Math.log(HZ.v[i])) * k));
        return HZ.v;
    }
    // Sonnenstand und Fülllicht je Welt: aus 96 Richtungen die mit dem meisten Streiflicht in den Sehenswürdigkeiten
    const LICHTW = [[-0.814, 0.343, 0.47, 0.45], [-0.664, 0.343, -0.664, 0.55], [-0.47, 0.343, -0.814, 0.4], [0.732, 0.682, 0, 0.2], [0.907, 0.343, -0.243, 0.03], [0.939, 0.343, 0, 0.15]];
    { const s = (Q.get('sonne') || '').split(',').map(Number); if (s.length === 4 && s.every(Number.isFinite) && Math.hypot(s[0], s[1], s[2]) > 0.1) LICHTW.forEach((_, i) => { LICHTW[i] = s; }); }      // ?sonne=x,y,z,Fülllicht (Abstimmung)
    // Mandelbulb: ein fester Stand ließ je nach Seite ganze Ansichten im Dunkeln. Die Sonne steht dort beim Anspringen einer Ansicht
    // schräg vor dem Motiv (vorn, rechts, oben – bezogen auf diese Kamera) und bleibt dann im Raum stehen (Flug, Drehen)
    const SREL = (() => { const s = (Q.get('sonnerel') || '').split(',').map(Number); return s.length === 4 && s.every(Number.isFinite) ? s : [0.6, -0.65, 0.5, 0.6]; })();
    const sunHere = () => { B.sunCam = [B.yaw, B.pitch]; HZ.v = null; };
    function lichtOf(k) {
        if (k !== 0 || !B.sunCam || Q.get('sonne')) return LICHTW[k];
        const [y, p] = B.sunCam, cp = Math.cos(p), [a, b, c, f] = SREL;
        return [-a * cp * Math.sin(y) + b * Math.cos(y), -a * Math.sin(p) + c, -a * cp * Math.cos(y) - b * Math.sin(y), f];
    }
    function ready() {
        if (B.ok === false) return false;
        const g = gl();
        if (FLOAT === null) FLOAT = !!g.getExtension('EXT_color_buffer_float');
        if (!FLOAT || Q.get('bulb') === '0') { B.ok = false; B.why = FLOAT ? 'param' : 'float'; return false; }
        try {
            if (!R.programReady(...prog()) || !R.programReady('bulb7post', POST_FS)) return null;
        } catch (e) {
            B.ok = false; B.why = 'shader';
            toast(t('shader_fallback'), 4500);
            return false;
        }
        if (B.ok !== true) { B.ok = true; emit('fly'); }      // Bedienung neu abgleichen (✈-Knopf erscheint, sobald der Flug geht)
        return true;
    }
    // Stufen je Gerät/Qualität: Bewegung (Skala adaptiv bis sMax) und Ruhebild (Mittelung)
    function tier() {
        const q = S.quality;
        // Bewegung: ohne weiche Schatten (Akku/Ausgewogen), wenige AO-Proben, gröberes Treffer-Epsilon, weniger Schritte
        if (q === 'eco') return { sMax: 0.5, sMin: 0.25, shM: 5, aoM: 2, shS: 24, aoS: 4, K: 6, stepsM: 72, stepsS: 200, epsM: 1.6 };
        if (q === 'max') return { sMax: 0.85, sMin: 0.3, shM: 12, aoM: 3, shS: 64, aoS: 6, K: 24, stepsM: 120, stepsS: 340, epsM: 1.0 };
        return { sMax: 0.7, sMin: 0.28, shM: 7, aoM: 2, shS: 40, aoS: 5, K: 12, stepsM: 90, stepsS: 260, epsM: 1.3 };
    }
    // Uniforms des Marsch-Pass (o: { W, H, x, y, jit, still, k })
    function setMarch(L, o, lk) {
        const g = gl(), cb = camBasis(), tr = tier();
        const zoom = B.zoom;
        g.uniform4f(L.u_vp, o.x || 0, o.y || 0, o.W, o.H);
        g.uniform2f(L.u_jit, o.jit ? o.jit[0] : 0, o.jit ? o.jit[1] : 0);
        g.uniform1f(L.u_stride, o.stride || 1);
        g.uniform2f(L.u_off, o.off ? o.off[0] : 0, o.off ? o.off[1] : 0);
        g.uniform3f(L.u_ro, B.pos[0], B.pos[1], B.pos[2]);
        g.uniform3fv(L.u_fw, cb.fw); g.uniform3fv(L.u_rt, cb.rt); g.uniform3fv(L.u_up, cb.up);
        g.uniform1f(L.u_tanF, Math.tan(B.fov / 2));
        g.uniform1f(L.u_power, B.power);
        if (L.u_kind) g.uniform1i(L.u_kind, kindOf());
        g.uniform1i(L.u_tag, TAG); { const h = haze(); g.uniform2f(L.u_hz, h[0], h[1]); }     // (gleiche Kamera: gemerkter Wert; nach einem Sprung sofort neu)
        { const s = lichtOf(kindOf()), l = Math.hypot(s[0], s[1], s[2]); g.uniform3f(L.u_sun, s[0] / l, s[1] / l, s[2] / l); g.uniform1f(L.u_fill, HZ.v[2]); }
        g.uniform1f(L.u_boxS, B.boxS);
        // (7.1.8: die scharfe Bewegung rechnet dieselbe Oberfläche wie das Ruhebild – gleiche Iterationen, Epsilon nach Stufe)
        const full = o.still || (o.lv && o.lv.full);
        g.uniform1i(L.u_iter, iterFor(zoom) + (full ? 2 : 0));
        const lz = Math.log10(Math.max(1, zoom));
        const lv = o.lv;            // 7.1.7: Stufe der Qualitätsleiter in der Bewegung (Schatten, AO, Schritte)
        g.uniform1i(L.u_steps, Math.round((o.still ? tr.stepsS : lv && lv.full ? tr.stepsS * lv.st : tr.stepsM * (lv ? lv.st : 1)) * (1 + (full ? 0.25 : 0.12) * lz)));
        g.uniform1i(L.u_shN, o.still ? tr.shS : lv ? lv.sh : tr.shM);
        g.uniform1i(L.u_aoN, o.still ? tr.aoS : lv ? lv.ao : tr.aoM);
        // (scharfe Bewegung mit weniger Schatten-Schritten als das Ruhebild: gleiche Reichweite – kleinster Schritt 0,12/n der
        // Szene; mit dem festen 0,003 endeten 24 Schritte zu früh, das Flugbild war ~25 % heller)
        g.uniform1f(L.u_shF, !o.still && lv && lv.full && lv.sh > 0 ? Math.max(0.003, 0.12 / lv.sh) : 0);
        g.uniform1i(L.u_julia, B.julia && kindOf() <= 1 ? 1 : 0);
        g.uniform4f(L.u_qc, B.qc[0], B.qc[1], B.qc[2], B.qc[3]);
        { const kp = kpNow(); g.uniform4f(L.u_kp, kp[0], kp[1], kp[2], kp[3] || 0); }
        g.uniform3fv(L.u_jc, B.jc);
        g.uniform1f(L.u_bound, boundOf(params()));
        g.uniform1f(L.u_epsK, o.still ? 0.5 : lv && lv.full ? lv.eps : tr.epsM);
        g.uniform1f(L.u_stepK, [B.power < 4 || B.julia ? 0.75 : 0.9, 0.85, 1.0, 0.8, 0.9, 0.75][kindOf()]);
        g.uniform1f(L.u_scale, Math.max(1e-9, B.dSurf * 1.1));
        g.uniform1i(L.u_style, S.bulbStyle);
        g.uniform1i(L.u_outM, lk.outM || 0);
        g.uniform1f(L.u_outW, (lk.outW || 24) * (o.W / canvas.width));
        g.uniform1f(L.u_fog, S.bulbFog);
        g.uniform1f(L.u_seed, o.k || 0);
        if (o.still && S.bulbDof > 0) {
            const lr = lensSample(o.k || 0);
            const fd = B.focus > 0 ? B.focus : centerDist();
            g.uniform4f(L.u_lens, lr[0], lr[1], fd * 0.02 * S.bulbDof, fd);
        } else g.uniform4f(L.u_lens, 0, 0, 0, 0);
        // Taylor-Anker
        const A = anchorNow();
        g.uniform1i(L.u_tay, A ? 1 : 0);
        if (A) {
            g.uniform3f(L.u_d0, B.pos[0] - A.P0[0], B.pos[1] - A.P0[1], B.pos[2] - A.P0[2]);
            g.uniform3fv(L.u_P0, A.P0); g.uniform3fv(L.u_K, A.K);
            g.uniformMatrix3fv(L.u_J, false, new Float32Array(A.J));
            const h = new Float32Array(27); h.set(A.H[0], 0); h.set(A.H[1], 9); h.set(A.H[2], 18);
            g.uniformMatrix3fv(L.u_H, false, h);
            g.uniform1f(L.u_tayR, A.R);
            g.uniform1f(L.u_dr1, A.dr1);
        }
    }
    // Abstand zur Oberfläche in der Bildmitte (Auto-Fokus der Tiefenunschärfe), je Kamerastand einmal
    let CD = { key: '', d: 1 };
    function centerDist() {
        const k = B.pos.join(',') + B.yaw + ',' + B.pitch + ',' + B.power;
        if (CD.key !== k) { const r = rayAt(ctx.cssW / 2, ctx.cssH / 2), h = marchJS(r.ro, r.rd, params(), r.pix); CD = { key: k, d: h.hit ? h.t * V.dot(r.rd, camBasis().fw) : B.dSurf }; }
        return CD.d;
    }
    let ANC = null;
    function anchorNow() {
        if (B.zoom < 60 || Q.get('bulbtay') === '0' || B.noTay || kindOf() !== 0) { ANC = null; return null; }     // (B.noTay: Vergleich im Test)
        // Anker = Oberfläche in der Bildmitte (sonst Punkt im Abstand der Oberfläche); neu, wenn er aus dem halben Gültigkeitsradius läuft
        const R0 = 6e-4;
        const center = (() => { const r = rayAt(ctx.cssW / 2, ctx.cssH / 2); const h = marchJS(r.ro, r.rd, params(), r.pix); return h.hit ? h.p : V.add(B.pos, V.mul(r.rd, B.dSurf)); })();
        const key = [B.power, B.julia, B.jc.join(',')].join('|');
        if (!ANC || ANC.key !== key || V.len(V.sub(ANC.P0, center)) > R0 * 0.25) {
            // P0 in float32 darstellbar wählen (dann ist c = P0 + δ im Shader exakt der Anker)
            const P0 = Array.from(new Float32Array(center));
            ANC = Object.assign(anchorJS(P0, { power: B.power, julia: B.julia, jc: B.jc }), { key, R: R0 });
        }
        return ANC;
    }
    const halton = (i, b) => { let f = 1, r = 0; while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b); } return r; };
    function lensSample(k) { const a = 2 * Math.PI * halton(k + 1, 3), r = Math.sqrt(halton(k + 1, 2)); return [r * Math.cos(a), r * Math.sin(a)]; }
    function drawMarch(fb, w, h, o, lk, scissor) {
        const g = gl(), pr = R.program(...prog());
        let pre = null;
        if (VOR && !(o.still && S.bulbDof > 0)) {
            let ok = false;
            try { ok = R.programReady(...preProg()); } catch (e) { ok = false; }
            if (ok && !fb.pre) fb.pre = target(Math.ceil(fb.w / 8), Math.ceil(fb.h / 8), 1, g.R32F);
            if (ok && fb.pre) {
                const pv = R.program(...preProg()), pw = Math.ceil(w / 8), ph = Math.ceil(h / 8);
                pre = fb.pre;
                g.useProgram(pv.p); g.bindFramebuffer(g.FRAMEBUFFER, pre.fbo); g.viewport(0, 0, pw, ph);
                if (scissor) { const y0 = Math.floor(scissor[1] / 8), x0 = Math.floor(scissor[0] / 8); g.enable(g.SCISSOR_TEST); g.scissor(x0, y0, Math.ceil((scissor[0] + scissor[2]) / 8) - x0, Math.ceil((scissor[1] + scissor[3]) / 8) - y0); }
                setMarch(pv.loc, o, lk);
                g.drawArrays(g.TRIANGLES, 0, 3);
                if (scissor) g.disable(g.SCISSOR_TEST);
            }
        }
        g.useProgram(pr.p);
        g.bindFramebuffer(g.FRAMEBUFFER, fb.fbo);
        g.viewport(0, 0, w, h);
        if (scissor) { g.enable(g.SCISSOR_TEST); g.scissor(scissor[0], scissor[1], scissor[2], scissor[3]); }
        setMarch(pr.loc, o, lk);
        g.uniform1i(pr.loc.u_usePre, pre ? 1 : 0);
        g.activeTexture(g.TEXTURE0); g.bindTexture(g.TEXTURE_2D, pre ? pre.tex[0] : null); g.uniform1i(pr.loc.u_pre, 0);
        g.drawArrays(g.TRIANGLES, 0, 3);
        if (scissor) g.disable(g.SCISSOR_TEST);
        g.bindTexture(g.TEXTURE_2D, null);
        g.bindFramebuffer(g.FRAMEBUFFER, null);
        R.submitted = (R.submitted || 0) + 1;
    }
    // POST: Quelle a (und b mit Überblendung mix) ins Ziel (null = Canvas)
    function drawPost(a, aw, ah, b, bw, bh, mix, lk, out, vp, aMode) {
        const g = gl(), pr = R.program('bulb7post', POST_FS), L = pr.loc;
        g.useProgram(pr.p);
        g.bindFramebuffer(g.FRAMEBUFFER, out ? out.fbo : null);
        const ow = out ? out.w : canvas.width, oh = out ? out.h : canvas.height;
        g.viewport(0, 0, ow, oh);
        const bind = (u, tx, unit) => { g.activeTexture(g.TEXTURE0 + unit); g.bindTexture(g.TEXTURE_2D, tx); g.uniform1i(L[u], unit); };
        bind('u_s0', a.tex[0], 0); bind('u_s1', a.tex[1], 1); bind('u_s2', a.tex[2], 2);
        const bb = b || a;
        bind('u_t0', bb.tex[0], 3); bind('u_t1', bb.tex[1], 4); bind('u_t2', bb.tex[2], 5);
        g.uniform4f(L.u_sr, aw, ah, a.w, a.h);
        g.uniform4f(L.u_tr, b ? bw : aw, b ? bh : ah, bb.w, bb.h);
        g.uniform1f(L.u_mix, b ? mix : 0);
        g.uniform2f(L.u_res, ow, oh);
        g.uniform4f(L.u_vp, vp ? vp[0] : 0, vp ? vp[1] : 0, vp ? vp[2] : ow, vp ? vp[3] : oh);
        g.uniform1i(L.u_style, S.bulbStyle); g.uniform1i(L.u_tag, TAG);
        g.uniform1f(L.u_density, lk.density);
        g.uniform1f(L.u_expo, 1.3);
        g.uniform1i(L.u_aMode, aMode ? 1 : 0);
        R.setPalette(L, lk);
        g.drawArrays(g.TRIANGLES, 0, 3);
        g.bindFramebuffer(g.FRAMEBUFFER, null);
        g.activeTexture(g.TEXTURE0);
    }
    // ---------------- 7.1.8 Im Flug immer scharf (Peter: „… nicht das Bild unscharf und pixelig wird, sondern immer perfekt
    // aussieht“). Gemessen (7.1.7): im Flug Auflösungsskala 0,44–0,70 – grob. Jetzt in voller Auflösung:
    //  * Temporales Hochrechnen: je Bewegungsbild wird nur jedes 4. Pixel neu marschiert (2×2-Raster, Versatz wechselt
    //    jedes Bild), die übrigen kommen per Tiefen-Reprojektion aus dem Verlauf (RESOLVE_FS) – volle Auflösung für etwa die
    //    Kosten von Skala 0,5. Startbild des Verlaufs = das geglättete Ruhebild, wenn die Kamera noch dort steht.
    //  * Zwischenbilder: rastet der Takt auf 30 (20, 15 …) echte Bilder/s ein, zeigen die Takte dazwischen das reprojizierte
    //    Bild der neuen Kamera statt eines stehenden Bilds (60 angezeigte Bilder/s).
    //  * Schärfe vor Tempo: reicht auch das nicht, wird nicht die Auflösung gröber, sondern es kommen weniger echte Bilder
    //    und der Flug wird weich langsamer (so bleibt der Weg je echtem Bild klein genug für eine saubere Reprojektion).
    // Leiter (LAD, s. ladder): volle Abtastung 60/30 → Raster 2×2 60/30 → 20/15/10/7,5/5 echte Bilder/s mit Tempo ×2/N.
    // ?scharf=0 = Regler 7.1.7 (Auflösung sinkt), ?taau=0 = jedes Bild voll marschiert (Raster 1, nur Zwischenbilder).
    const SCHARF = Q.get('bulbpace') !== '0' && Q.get('scharf') !== '0', TAAU = SCHARF && Q.get('taau') !== '0';
    const H = { ok: false, cur: 0, cam: null, k: 0, fail: false, sceneKey: '', w: 0, h: 0, band: null };
    const LADFIX = Q.has('bulblad') ? +Q.get('bulblad') : -1;     // Test: feste Sprosse der Leiter
    // Gewicht der neuen Probe auf ihrem Pixel und Subpixel-Versatz: gemessen schärfer mit 0,8 und ohne Versatz (0,5 + Versatz
    // glättete Kanten, kostete aber Kantenschärfe 0,94 -> 0,83)
    const ALPHA = +(Q.get('taaualpha') || 0.8), JIT = +(Q.get('taaujit') || 0);
    const OFFS = { 1: [[0, 0]], 2: [[0, 0], [1, 1], [1, 0], [0, 1]] };
    function taauReady() {
        if (!SCHARF || H.fail) return false;
        try { return R.programReady('bulb7shade', SHADE_FS) && R.programReady('bulb7res', RESOLVE_FS); }
        catch (e) { H.fail = true; return false; }          // defekt: Flug wie 7.1.7
    }
    // Kamera festhalten bzw. für die Dauer von fn einsetzen (Streifen eines echten Bilds über mehrere Takte)
    function snapCam() { return { pos: B.pos.slice(), yaw: B.yaw, pitch: B.pitch, swY: B.swY || 0, swP: B.swP || 0, roll: B.roll || 0, zoom: B.zoom, dSurf: B.dSurf, c: camNow() }; }
    // Vorausrendern (?voraus=0 = aus): im Autopiloten ist die Bahn für die nächsten Takte bekannt – Kamera und Blick folgen
    // gedämpften Federn mit stetiger Geschwindigkeit (F.vC, F.wy/F.wp). Ein Bild in Streifen über N Takte wird darum für die
    // Kamera gerechnet, die beim Fertigwerden erreicht ist (lineare Vorausschau über N − 1 Takte), statt für die beim Beginn:
    // das frische Bild muss dann kaum noch reprojiziert werden. Nicht bei Gesten/Lenken (dort ist die Bahn nicht bekannt).
    const VORAUS = Q.get('voraus') !== '0';
    function snapCamAhead(ticks) {
        const FLY = ctx.FLY, c0 = snapCam();
        if (!VORAUS || ticks <= 0 || !FLY.on || FLY.paused || FLY.mode !== 'bulb' || moving() || !F.vC || (FLY.sp || 0) <= 0) return c0;
        const dt = ticks * (ctx.RC.vsync || 16.67) / 1000;
        const s0 = { pos: B.pos, yaw: B.yaw, pitch: B.pitch };
        B.pos = V.add(B.pos, V.mul(F.vC, dt));
        B.yaw += (F.wy || 0) * dt / Math.max(0.2, Math.cos(B.pitch)); B.pitch = Math.max(-1.45, Math.min(1.45, B.pitch + (F.wp || 0) * dt));
        const c = snapCam();
        Object.assign(B, s0);
        c.ahead = ticks;
        return c;
    }
    function withCam(sc, fn) {
        const s0 = { pos: B.pos, yaw: B.yaw, pitch: B.pitch, swY: B.swY, swP: B.swP, roll: B.roll, zoom: B.zoom, dSurf: B.dSurf };
        Object.assign(B, { pos: sc.pos, yaw: sc.yaw, pitch: sc.pitch, swY: sc.swY, swP: sc.swP, roll: sc.roll, zoom: sc.zoom, dSurf: sc.dSurf });
        try { fn(); } finally { Object.assign(B, s0); }
    }
    function camNow() { const cb = camBasis(); return { pos: B.pos.slice(), fw: cb.fw, rt: cb.rt, up: cb.up, tanF: Math.tan(B.fov / 2), scale: Math.max(1e-9, B.dSurf * 1.1) }; }
    const camSame = (c) => { if (!c || V.len(V.sub(c.pos, B.pos)) !== 0) return false; const b = camBasis(); return V.dot(c.fw, b.fw) > 1 - 1e-12 && V.dot(c.up, b.up) > 1 - 1e-12; };
    const histT = () => H.cur ? T.h1 : T.h0, histOther = () => H.cur ? T.h0 : T.h1;
    function sceneKey(lk) { return [B.power, S.formula, B.boxS, B.julia, B.jc.join(','), B.qc.join(','), kpNow().join(','), S.bulbStyle, S.bulbFog, S.quality, lk.outM, Math.round(lk.outW)].join('|'); }
    function drawShade(src, w, h, out, lk) {
        const g = gl(), pr = R.program('bulb7shade', SHADE_FS), L = pr.loc;
        g.useProgram(pr.p);
        g.bindFramebuffer(g.FRAMEBUFFER, out.fbo);
        g.viewport(0, 0, w, h);
        for (let i = 0; i < 3; i++) { g.activeTexture(g.TEXTURE0 + i); g.bindTexture(g.TEXTURE_2D, src.tex[i]); g.uniform1i(L['u_s' + i], i); }
        g.uniform1i(L.u_style, S.bulbStyle); g.uniform1i(L.u_tag, TAG);
        g.uniform1f(L.u_density, lk.density);
        R.setPalette(L, lk);
        g.drawArrays(g.TRIANGLES, 0, 3);
        g.bindFramebuffer(g.FRAMEBUFFER, null);
        g.activeTexture(g.TEXTURE0);
    }
    // o: { cur, qn, stride, off, alpha, out (null = Canvas, dann mit Abschluss) }; Verlauf = histT() mit Kamera H.cam
    function drawResolve(o) {
        const g = gl(), pr = R.program('bulb7res', RESOLVE_FS), L = pr.loc, cw = canvas.width, ch = canvas.height;
        const c = camNow(), p = H.cam || c, hs = histT();
        g.useProgram(pr.p);
        g.bindFramebuffer(g.FRAMEBUFFER, o.out ? o.out.fbo : null);
        g.viewport(0, 0, cw, ch);
        g.activeTexture(g.TEXTURE0); g.bindTexture(g.TEXTURE_2D, o.cur ? o.cur.tex[0] : hs.tex[0]); g.uniform1i(L.u_cur, 0);
        g.activeTexture(g.TEXTURE1); g.bindTexture(g.TEXTURE_2D, hs.tex[0]); g.uniform1i(L.u_hist, 1);
        g.uniform2f(L.u_res, cw, ch);
        g.uniform2i(L.u_qn, o.qn ? o.qn[0] : 1, o.qn ? o.qn[1] : 1);
        g.uniform1f(L.u_stride, o.stride || 1);
        g.uniform2f(L.u_off, o.off ? o.off[0] : 0, o.off ? o.off[1] : 0);
        g.uniform1i(L.u_hasCur, o.cur ? 1 : 0);
        g.uniform1i(L.u_hasHist, H.ok ? 1 : 0);
        g.uniform1i(L.u_toCanvas, o.out ? 0 : 1);
        g.uniform3fv(L.u_fw, c.fw); g.uniform3fv(L.u_rt, c.rt); g.uniform3fv(L.u_up, c.up);
        g.uniform3fv(L.u_pfw, p.fw); g.uniform3fv(L.u_prt, p.rt); g.uniform3fv(L.u_pup, p.up);
        g.uniform3fv(L.u_dpos, V.sub(c.pos, p.pos));
        g.uniform1f(L.u_tanF, c.tanF); g.uniform1f(L.u_ptanF, p.tanF);
        g.uniform1f(L.u_scale, c.scale); g.uniform1f(L.u_pscale, p.scale);
        g.uniform1f(L.u_alpha, o.alpha === undefined ? 0.6 : o.alpha);
        g.uniform1f(L.u_expo, 1.3);
        g.uniform4f(L.u_vp, 0, 0, cw, ch);
        g.drawArrays(g.TRIANGLES, 0, 3);
        g.bindFramebuffer(g.FRAMEBUFFER, null);
        g.activeTexture(g.TEXTURE0);
        R.submitted = (R.submitted || 0) + 1;
    }
    // Schlüssel: Änderung = neu marschieren (Kamera, Parameter, Größe, Qualität, Stil, Außen); Palette/Farbzyklus nur POST
    function marchKey(lk) {
        return [B.pos.join(','), B.yaw, B.pitch, (B.swY || 0) + ':' + (B.swP || 0) + ':' + (B.roll || 0), B.power, S.formula, B.boxS, B.julia, B.jc.join(','), B.qc.join(','), kpNow().join(','), S.bulbStyle, S.bulbFog, S.bulbDof, B.focus, canvas.width, canvas.height, S.quality, lk.outM, Math.round(lk.outW)].join('|');
    }
    // ---------------- Bild je App-Takt
    let lastPost = '';
    const ROWS = +(Q.get('bulbrows') || 0);      // Test: feste Streifenhöhe der Mittelung
    const KFIX = +(Q.get('bulbk') || 0);         // Test: feste Zahl gemittelter Bilder
    const SLOW = Math.max(1, +(Q.get('bulbslow') || 1));   // Test: langsamere GPU simulieren (Marsch-Pass n-mal)
    // ---------------- 7.1.7 Gleichmäßiger Takt in der Bewegung (Peter: „Mandelbulb-Flug ist ziemlich ruckelnd“)
    // Gemessen (7.0/7.1.6, Mittelklasse-Profil): der alte Regler stellte die Auflösung fast jedes Bild um ×0,9/×1,04 nach
    // (26 Wechsel/s, Skala pumpte 0,28–0,7), die Bilder sprangen zwischen 16 und 33 ms (p95 = 2 × Median). Jetzt:
    //  * Takt einrasten: ein Bewegungsbild je N Bildschirmtakte (N = 1: 60/s, N = 2: stabile 30/s, 3: 20/s); in den Takten
    //    dazwischen wird nichts gezeichnet, das letzte Bild bleibt stehen – gleichmäßig statt 60↔30.
    //  * Qualitätsleiter mit Ruhe: höchstens eine Änderung je Sekunde (Totzone, Last aus GPU-Fences und Bildabständen),
    //    erst die teuren Effekte (weiche Schatten, AO), dann die Marsch-Schritte, zuletzt die Pixel; eine Stufe, die
    //    gerade gescheitert ist, wird 30 s lang nicht wieder versucht, eine gescheiterte Probe geht auf die vorige Stufe
    //    zurück, aus 30/s geht es frühestens 30 s nach dem Einrasten wieder auf 60/s (kein Pendeln); „spät“ = die GPU war
    //    zum eigenen Takt nicht fertig (Fence) bzw. ein Bild fiel aus.
    //  * (Timer-Queries geprüft und verworfen: unter Metal/ANGLE maßen sie bei geteilter GPU die Wartezeit mit, und
    //    Safari auf dem iPhone kennt sie nicht.)
    //  * Kamera: Zeitschritt auf ganze Bildschirmtakte (flight.js taktDt), Bahn an einer Ideal-Stelle, Kamera und Blick über
    //    kritisch gedämpfte Federn, Sonde auf 5 Bilder verteilt (flyUpdate, lookSpring, probe).
    // A/B: ?bulbpace=0 = Regler und Kamera bis 7.1.6.
    const PACEON = Q.get('bulbpace') !== '0';
    const PACE = { log: [], idx: 0, memT: {}, blockT: {}, blockNT: {}, N: 1, tick: 0, lvl: 0, tChange: -1e9, tUp: -1e9, tMov: 0, wasMov: false, mem: {}, block: {}, smp: [], fence: null, fTick: 0, fN: 1 };
    function paceLevels(tr) {
        const L = [{ sh: tr.shM, ao: tr.aoM, st: 1, sc: tr.sMax }, { sh: 0, ao: tr.aoM, st: 1, sc: tr.sMax }, { sh: 0, ao: 1, st: 0.85, sc: tr.sMax }];
        for (let s = tr.sMax * 0.85; s >= tr.sMin * 0.999; s *= 0.86) L.push({ sh: 0, ao: 1, st: 0.85, sc: s });
        return L;
    }
    // Last-Probe: Fence nach dem Bewegungsbild; „spät“ = nach N + 1 Takten noch nicht fertig (ein Bild Puffer ist erlaubt),
    // „schnell“ = schon nach einem Takt fertig (Reserve: dann passt die nächste Stufe bzw. N − 1)
    function paceProbe(now, dt, vs) {
        const g = gl(), F = PACE.fence;
        if (F) {
            const el = PACE.tick - PACE.fTick, done = g.getSyncParameter(F, g.SYNC_STATUS) === g.SIGNALED;
            // (der Browser puffert ein Bild: die GPU darf einen Takt hinterherhängen, ohne dass ein Bild ausfällt)
            if (done || el >= PACE.fN + 1) {
                // fast: nach einem Takt fertig – dann trägt die GPU auch den vollen Takt (N − 1)
                PACE.smp.push({ late: !done, fast: done && el <= 1, t: now });
                g.deleteSync(F); PACE.fence = null;
            }
        }
        // (lange Bildabstände ohne GPU-Rückstand – Prozessor-Aussetzer – zählen nicht: weniger Grafik hilft dagegen nicht)
        if (PACE.smp.length > 90) PACE.smp.splice(0, PACE.smp.length - 90);
    }
    function paceControl(now, L) {
        const since = now - PACE.tChange;
        // nach einem Wechsel bzw. dem Bewegungsbeginn 0,3 s Ruhe (Übersetzen, Anfahrt), dann mindestens 20 Proben
        const sm = PACE.smp.filter(x => x.t > Math.max(PACE.tChange, PACE.tMov) + 300);
        if (sm.length < 20) return;
        const nl = sm.filter(x => x.late).length, late = nl / sm.length, fast = sm.filter(x => x.fast).length / sm.length;
        if (since < (late > 0.3 ? 500 : 1000)) return;          // starke Überlast: schneller abwärts
        const set = (lvl, N) => {
            if (now - PACE.tUp < 3000 && (lvl > PACE.lvl || N > PACE.N)) PACE.block[PACE.lvl + ':' + PACE.N] = now;   // eben hochgeschaltet, gleich gescheitert
            if (lvl < PACE.lvl || N < PACE.N) { PACE.tUp = now; PACE.upFrom = { lvl: PACE.lvl, N: PACE.N }; }
            PACE.log.push([Math.round(now), PACE.lvl, PACE.N, lvl, N, nl, sm.filter(x => x.gap).length, sm.length, +fast.toFixed(2)]);
            if (PACE.log.length > 40) PACE.log.shift();
            PACE.lvl = lvl; PACE.N = N; PACE.tChange = now; PACE.smp.length = 0;
            PACE.mem[kindOf()] = { lvl, N };
        };
        const ok = (lvl, N) => !(now - (PACE.block[lvl + ':' + N] || -1e9) < 30000);
        const maxL = L.length - 1, l60 = Math.min(maxL, 5);
        const down = (lvl, N) => { if (N > PACE.N) PACE.block['N' + PACE.N] = now; set(lvl, N); };
        if (nl >= 3 && late > 0.05) {
            // abwärts: bei 60/s bis Stufe 5 (Skala ~0,55 × Max), dann auf 30/s einrasten (doppeltes Budget, eine Stufe besser),
            // dann weiter abwärts; besser wird es nur über die vorsichtige Probe (eine Stufe je ≥ 2,5 s ohne späte Bilder)
            // eben eine Stufe besser probiert und gescheitert: zurück auf die vorige (set sperrt die Probe 30 s), nicht einrasten
            if (now - PACE.tUp < 3000 && PACE.upFrom && PACE.upFrom.N === PACE.N && PACE.upFrom.lvl > PACE.lvl) set(PACE.upFrom.lvl, PACE.N);
            else if (PACE.N === 1 && late > 0.5 && PACE.lvl >= 3) down(PACE.lvl, 2);   // trotz weniger Effekte massiv überlastet: einrasten
            else if (PACE.N === 1 && PACE.lvl >= l60) down(Math.max(0, PACE.lvl - 1), 2);
            else if (PACE.lvl < maxL) set(Math.min(maxL, PACE.lvl + (late > 0.5 ? 2 : 1)), PACE.N);   // massiv: zwei Stufen
            else if (PACE.N < 3) down(PACE.lvl, PACE.N + 1);
        } else if (nl === 0 && since > 2500) {
            // schneller Takt erst wieder, wenn die GPU das Bild 4 s lang fast immer binnen eines Takts fertig hatte, und
            // frühestens 30 s nach dem Einrasten (kein Pendeln 60↔30 – genau das sah man als Ruckeln)
            if (PACE.N > 1 && fast > 0.9 && since > 4000 && now - (PACE.block['N' + (PACE.N - 1)] || -1e9) > 30000 && ok(PACE.lvl, PACE.N - 1)) set(PACE.lvl, PACE.N - 1);
            // bessere Stufe: eingerastet nur, wenn die GPU meist schon nach einem Takt fertig war (Reserve ≥ 50 %, die nächste
            // Stufe kostet ×1,2–1,35); bei 60/s vorsichtig nach 4 s ohne späte Bilder (jeder Fehlversuch kostet Bilder)
            else if (PACE.lvl > 0 && ok(PACE.lvl - 1, PACE.N) && since > 4000 && (PACE.N === 1 || fast > 0.5)) set(PACE.lvl - 1, PACE.N);
        }
    }
    // 7.1.8 Leiter der scharfen Bewegung: je Sprosse Effekte (sh/ao/st wie 7.1.7), Raster s (1/s² der Pixel je Bild neu) und
    // Takt N (ein echtes Bild je N Bildschirmtakte); abwärts sinkt die Last je Takt stetig, die Auflösung nie
    // Effekte bleiben auf jeder Sprosse gleich und nahe am Ruhebild (Iterationen wie dort, 60 % der Schatten-Schritte mit
    // gleicher Reichweite, volle AO, 70 % der Marsch-Schritte, Treffer-Epsilon 0,6 statt 0,5): so sieht das Flugbild fast
    // aus wie das Ruhebild, und ein Wechsel der Sprosse ist nicht als Helligkeitssprung zu sehen. Gemessen (Helligkeit
    // Flug/Ruhebild): Effekt-Stufen aus 7.1.7 1,4–2,2; dieser Satz ≈ 1,05–1,1; volle Ruhebild-Effekte 0,97–1,0, kosten aber
    // so viel, dass der Mandelbulb im Mittelklasse-Profil nur noch das 3×3-Raster flüssig schafft (weniger Schärfe).
    // Bezahlt wird über weniger echte Bilder (Streifen + Zwischenbilder) bzw. Tempo, nie über die Auflösung.
    function ladder(tr) {
        const fx = (Q.get('scharffx') || '').split(':').map(Number);          // (Test: Schatten:AO:Schritte:Epsilon)
        const E = fx.length === 4 ? { sh: fx[0], ao: fx[1], st: fx[2], eps: fx[3], full: true }
            : { sh: Math.round(tr.shS * 0.6), ao: tr.aoS, st: 0.7, eps: 0.6, full: true };
        // nach Kosten je Takt: alle Pixel 60/s (1) → alle Pixel 30/s + Zwischenbilder (½) → Raster 2×2 60/s (¼) → 2×2 30/s
        // (⅛) → weniger echte Bilder mit Tempo ×2/N. Volle Abtastung zuerst: das Raster verliert feinste Muster (Menger-Löcher:
        // Kantenschärfe 0,75 mit Raster, 1,0 ohne). Kein 3×3-Raster: es zeigte Treppen an Silhouetten und Streifen (Bildfolge) –
        // Peter will lieber langsamer als pixelig
        const L = TAAU ? [[1, 1], [1, 2], [2, 1], [2, 2], [2, 3], [2, 4], [2, 6], [2, 8], [2, 12]] : [[1, 1], [1, 2], [1, 3], [1, 4], [1, 6], [1, 8], [1, 12]];
        return L.map(([sN, N]) => Object.assign({ s: sN, N, sc: 1 }, E));
    }
    function paceControlT(now, LAD) {
        const since = now - PACE.tChange;
        const sm = PACE.smp.filter(x => x.t > Math.max(PACE.tChange, PACE.tMov) + 300);
        if (sm.length < 20) return;
        const nl = sm.filter(x => x.late).length, late = nl / sm.length, fast = sm.filter(x => x.fast).length / sm.length;
        if (since < (late > 0.3 ? 500 : 1000)) return;
        const i = PACE.idx, maxI = LAD.length - 1;
        const set = (j) => {
            if (now - PACE.tUp < 3000 && j > i) PACE.blockT[i] = now;          // eben hochgeschaltet, gleich gescheitert
            if (j < i) { PACE.tUp = now; PACE.upFrom = i; }
            if (LAD[j].N > LAD[i].N) PACE.blockNT[LAD[i].N] = now;
            PACE.log.push([Math.round(now), i, j, nl, sm.length, +fast.toFixed(2)]);
            if (PACE.log.length > 40) PACE.log.shift();
            PACE.idx = j; PACE.tChange = now; PACE.smp.length = 0;
            PACE.memT[kindOf()] = j;
        };
        // (Sperren kürzer als in 7.1.7: ein Wechsel der Sprosse ist dank Streifen und Zwischenbildern nicht mehr als Takt-
        // wechsel zu sehen – nur das Tempo gleitet; nach einer Lastspitze soll es bald wieder schneller gehen)
        const ok = (j) => !(now - (PACE.blockT[j] || -1e9) < 15000);
        if (nl >= 3 && late > 0.05) {
            // abwärts (massiv: zwei Sprossen); eine eben probierte, gescheiterte Sprosse: zurück, 30 s gesperrt
            if (now - PACE.tUp < 3000 && PACE.upFrom > i) set(PACE.upFrom);
            else if (i < maxI) set(Math.min(maxI, i + (late > 0.5 ? 2 : 1)));
        } else if (nl === 0 && since > 3000 && i > 0 && ok(i - 1)) {
            // aufwärts: mehr echte Bilder erst, wenn die GPU fast immer schon nach einem Takt fertig war, frühestens 10 s
            // nach dem Einrasten; sonst bei eingerastetem Takt mit Reserve (≥ 50 % der Bilder nach einem Takt fertig)
            const a = LAD[i], b = LAD[i - 1];
            if (b.N < a.N) { if (fast > 0.9 && now - (PACE.blockNT[b.N] || -1e9) > 10000) set(i - 1); }
            else if (a.N === 1 || fast > 0.5) set(i - 1);
        }
    }
    // scharfe Bewegung (temporales Hochrechnen); false = nicht möglich (Ziele fehlen) -> Weg wie 7.1.7
    function presentT(now, key, mov, lk, tr) {
        const g = gl(), cw = canvas.width, ch = canvas.height, vs = ctx.RC.vsync || 16.67;
        PACE.tPrev = now; PACE.tick++;
        if (mov && !PACE.wasMov) {
            PACE.tMov = now; PACE.smp.length = 0; PACE.tDraw = 0;
            const m = PACE.memT[kindOf()]; PACE.idx = m !== undefined ? m : 0;
        }
        PACE.wasMov = mov;
        const LAD = ladder(tr);
        if (mov) { paceProbe(now, 0, vs); paceControlT(now, LAD); } else PACE.smp.length = 0;
        PACE.idx = Math.min(LADFIX >= 0 ? LADFIX : PACE.idx, LAD.length - 1);
        const st = LAD[PACE.idx], N = mov ? st.N : 1;
        PACE.N = N; PACE.lvl = PACE.idx;
        F.spKT = Math.min(1, 2 / N);                    // Schärfe vor Tempo: weniger echte Bilder -> langsamer
        const sk = sceneKey(lk);
        if (H.sceneKey !== sk || H.w !== cw || H.h !== ch) { H.ok = false; H.band = null; H.sceneKey = sk; H.w = cw; H.h = ch; }
        const h0 = ensure('h0', cw, ch, 1), h1 = ensure('h1', cw, ch, 1);
        // Marsch-Ziel = das Ziel der Ruhebild-Mittelung (in der Bewegung beginnt die ohnehin neu; gelesen wird es vorher nur
        // für das Startbild) – spart ein eigenes Ziel (Pixel 7: 61 MB). Gesamt: Mittelung 24 + Farbe 8 + 2 × Verlauf 8 B/Pixel.
        const q = ensure('acc', cw, ch), qc = ensure('qc', cw, ch, 1);
        if (!h0 || !h1 || !q || !qc) { H.fail = true; return false; }
        if (!mov) H.band = null;
        // Startbild aus dem Ruhebild (geglättet, volle Auflösung) mit dessen Kamera – bewegt sich die Kamera schon (erster
        // Flug-Takt), reprojiziert der erste Auflöse-Pass. k ≥ 1: seit dem letzten Bewegungsbild ist mindestens ein Durchgang
        // der Mittelung fertig – sie ist neuer und schärfer als der Verlauf
        if (!H.band && B.still && B.still.k >= 1 && B.stillCam && T.acc && T.acc.w === cw && T.acc.h === ch) {
            drawShade(T.acc, cw, ch, histOther(), lk);
            H.cur = 1 - H.cur; H.cam = B.stillCam; H.ok = true; H.seeds = (H.seeds || 0) + 1;
        }
        // Ein echtes Bild wird bei Takt N in N Streifen über N Takte gerechnet – für eine feste Kamera (die beim Beginn) –
        // und erst danach in den Verlauf eingearbeitet; jeder Takt zeigt den Verlauf reprojiziert in seine Kamera. So kostet
        // jeder Takt gleich viel, und ein teures Bild verdrängt die Anzeige nicht (gemessen mit simulierter 4× langsamerer GPU:
        // am Stück gerechnet 49 statt 60 angezeigte Bilder/s, 32 Bilder > 50 ms).
        if (!H.band) {
            // Raster-Versatz wechselt jedes Bild; je vollem Umlauf ein neuer Subpixel-Versatz (Halton, Standard aus)
            const sN = st.s, kk = H.k++, ofs = OFFS[sN][kk % (sN * sN)], ji = Math.floor(kk / (sN * sN)) % 16;
            const jit = TAAU ? [(halton(ji + 1, 2) - 0.5) * JIT, (halton(ji + 1, 3) - 0.5) * JIT] : [0, 0];
            const nb = mov && H.ok ? N : 1;
            H.band = { cam: snapCamAhead(nb - 1), n: nb, i: 0, sN, kk, ofs, jit, st,
                       qw: Math.ceil((cw - ofs[0]) / sN), qh: Math.ceil((ch - ofs[1]) / sN) };
        }
        const bd = H.band, rows = Math.ceil(bd.qh / bd.n), r0 = bd.i * rows;
        withCam(bd.cam, () => {
            for (let r = 0; r < SLOW; r++) drawMarch(q, bd.qw, bd.qh, { W: cw, H: ch, still: false, lv: bd.st, stride: bd.sN, off: bd.ofs, jit: bd.jit, k: bd.kk }, lk,
                                                     bd.n > 1 ? [0, r0, bd.qw, Math.max(0, Math.min(rows, bd.qh - r0))] : null);
        });
        bd.i++;
        const done = bd.i >= bd.n;
        if (done) {
            withCam(bd.cam, () => {
                drawShade(q, bd.qw, bd.qh, qc, lk);
                drawResolve({ cur: qc, qn: [bd.qw, bd.qh], stride: bd.sN, off: bd.ofs, out: histOther(), alpha: TAAU ? ALPHA : 1 });
            });
            H.cur = 1 - H.cur; H.cam = bd.cam.c; H.ok = true; H.band = null;
            B.nMot = (B.nMot || 0) + 1;
        } else B.nInt = (B.nInt || 0) + 1;
        // Anzeige: Verlauf in der Kamera dieses Takts (ein Bild aus einem Takt: direkt)
        if (done && bd.n === 1) drawPost(histT(), cw, ch, null, 0, 0, 0, lk, null, null, true);
        else if (H.ok) drawResolve({ out: null });
        if (mov) {
            // jeder Takt zeigt ein Bild; Last-Probe = Fence je Takt (die GPU hängt mehr als einen Takt hinterher). Ausfälle
            // zählen erst ab zwei Takten am Stück – einzelne sind meist Prozessor-Aussetzer, gegen die weniger Grafik nicht hilft
            if (PACE.tDraw && now - PACE.tDraw > vs * 2.45 && now - PACE.tDraw < 1000) PACE.smp.push({ late: true, fast: false, gap: true, t: now });
            PACE.tDraw = now;
            if (!PACE.fence) { PACE.fence = g.fenceSync(g.SYNC_GPU_COMMANDS_COMPLETE, 0); PACE.fTick = PACE.tick; PACE.fN = 1; }
        }
        B.mot = { w: cw, h: ch, taau: true };
        if (T.mot) { freeTarget(T.mot); T.mot = null; }       // (Bewegungsziel des alten Wegs wird nicht mehr gebraucht)
        if (B.key && B.focusKey !== key.split('|').slice(0, 3).join('|')) B.focus = 0;
        B.focusKey = key.split('|').slice(0, 3).join('|');
        B.key = key;
        B.still = { k: 0, row: 0, t0: now + 90, K: KFIX || tr.K, done: false, shown: false };
        B.stillWait = now; B.stillCam = camNow();
        lastPost = '';
        if (done) B.info = { scale: 1, w: cw, h: ch, still: 0, K: tr.K, N, lvl: PACE.idx, s: bd.sN, spK: +(F.spK === undefined ? 1 : F.spK).toFixed(3) };
        return true;
    }
    function present(now, camChanged) {
        const rd = ready();
        if (rd !== true) {
            // Rückfall (6.x) bzw. solange die Shader übersetzt werden
            B.info = {}; B.key = '';          // (Zähler der vorigen Welt gilt hier nicht)
            const lc = legacyCam();
            R.presentBulb({ cx: HP.fromNumber(lc.rot[0]), cy: HP.fromNumber(lc.rot[1]), zoom: lc.zoom }, look());
            return;
        }
        const lk = look(), cw = canvas.width, ch = canvas.height;
        const key = marchKey(lk);
        const mov = moving() || (ctx.FLY.on && !ctx.FLY.paused) || (S.bulbBreathe && S.anim && !RM()) || camChanged;
        const tr = tier();
        let lv = null;
        const tReady = taauReady();          // (auch im Stand: übersetzt die Shader des scharfen Flugs vorab, asynchron)
        if ((key !== B.key || mov) && tReady && presentT(now, key, mov, lk, tr)) return;
        if (key !== B.key || mov) {
            F.spKT = 1;
            if (PACEON) {
                const vs = ctx.RC.vsync || 16.67, dt = now - (PACE.tPrev || now);
                PACE.tPrev = now; PACE.tick++;
                if (mov && !PACE.wasMov) {          // Bewegungsbeginn: Stufe dieser Welt vom letzten Mal
                    PACE.tMov = now; PACE.smp.length = 0; PACE.tDraw = 0;
                    const m = PACE.mem[kindOf()]; if (m) { PACE.lvl = m.lvl; PACE.N = m.N; } else { PACE.lvl = 0; PACE.N = 1; }
                }
                PACE.wasMov = mov;
                if (mov) paceProbe(now, dt, vs);
                const L = paceLevels(tr);
                if (mov) paceControl(now, L); else { PACE.smp.length = 0; }
                PACE.lvl = Math.min(PACE.lvl, L.length - 1);
                // eingerastet: nur jeden N-ten Takt zeichnen (dazwischen bleibt das letzte Bild stehen)
                // (nach der Zeit, nicht nach der Takt-Nummer: fiel ein Takt aus, kommt das nächste Bild gleich zum nächsten Takt
                // statt erst nach N weiteren – sonst wurden aus 33 ms 50 ms)
                if (mov && PACE.N > 1 && B.mot && PACE.tDraw && now - PACE.tDraw < vs * (PACE.N - 0.5)) return;
                lv = L[PACE.lvl];
                B.scaleM = lv.sc;
            } else {
                // Bewegungsbild in angepasster Auflösung; Skala folgt der Bildrate (bis 7.1.6)
                const dtm = ctx.RC.dtEMA || 16;
                if (B.key && key !== B.key) {
                    if (dtm > 24) B.scaleM = Math.max(tr.sMin, B.scaleM * 0.9);
                    else if (dtm < 18.5) B.scaleM = Math.min(tr.sMax, B.scaleM * 1.04);
                }
            }
            B.scaleM = Math.max(tr.sMin, Math.min(tr.sMax, B.scaleM));
            const w = Math.max(16, Math.round(cw * B.scaleM)), h = Math.max(16, Math.round(ch * B.scaleM));
            const mt = ensure('mot', Math.round(cw * tr.sMax) + 2, Math.round(ch * tr.sMax) + 2);
            if (!mt) { B.ok = false; B.why = 'fbo'; return; }
            for (let r = 0; r < SLOW; r++) drawMarch(mt, w, h, { W: w, H: h, still: false, lv }, lk);
            if (PACEON && mov) {
                // Abstand zum letzten Bewegungsbild: über 1,45 × N Takten = ein Bild ausgefallen (der Browser bremst bei vollem
                // GPU-Puffer den Takt selbst – dann sind die Fences zum verspäteten Takt schon fertig)
                const vs = ctx.RC.vsync || 16.67;
                if (PACE.tDraw && now - PACE.tDraw > vs * PACE.N * 1.45 && now - PACE.tDraw < 1000) PACE.smp.push({ late: true, fast: false, gap: true, t: now });
                PACE.tDraw = now;
                if (!PACE.fence) { const g = gl(); PACE.fence = g.fenceSync(g.SYNC_GPU_COMMANDS_COMPLETE, 0); PACE.fTick = PACE.tick; PACE.fN = PACE.N; }
            }
            B.mot = { w, h }; B.nMot = (B.nMot || 0) + 1;          // nMot: Zahl der Bewegungsbilder (Messung)
            B.stillCam = null;
            if (B.key && B.focusKey !== key.split('|').slice(0, 3).join('|')) B.focus = 0;
            B.focusKey = key.split('|').slice(0, 3).join('|');
            B.key = key;
            B.still = { k: 0, row: 0, t0: now + 90, K: KFIX || tr.K, done: false, shown: false };
            B.stillWait = now;
            drawPost(mt, w, h, null, 0, 0, 0, lk);
            lastPost = '';
            B.info = { scale: B.scaleM, w, h, still: 0, K: tr.K, N: PACE.N, lvl: PACE.lvl };
            return;
        }
        // Stillstand: Mittelung in voller Auflösung, in Streifen (Häppchen) über mehrere Bilder
        const st = B.still;
        if (st && !st.done && !B.hold && now - B.stillWait > 90) {
            const acc = ensure('acc', cw, ch);
            if (!acc) { B.ok = false; B.why = 'fbo'; return; }
            // Häppchen-Größe nach der GPU: ist der Streifen des letzten Bilds schon fertig (Fence), darf es mehr sein; sonst
            // weniger, und dieses Bild bleibt frei (kein GPU-Stau, Gesten bleiben flüssig – unabhängig von der Bildrate)
            const g = gl();
            if (!B.rows) B.rows = Math.max(16, Math.round(ch / 8));
            if (B.fence) {
                const done = g.getSyncParameter(B.fence, g.SYNC_STATUS) === g.SIGNALED;
                if (!done) { B.rows = Math.max(8, Math.round(B.rows * 0.7)); B.fenceWait = (B.fenceWait || 0) + 1; if (B.fenceWait < 6) return postOnly(now, lk, st); }
                g.deleteSync(B.fence); B.fence = null; B.fenceWait = 0;
                if (done) B.rows = Math.min(ch, Math.round(B.rows * 1.15) + 1);
            }
            if (ROWS) B.rows = ROWS;
            H.band = null;          // (die Mittelung schreibt in dasselbe Ziel wie die Streifen der Bewegung)
            if (st.k === 0 && st.row === 0) B.stillCam = camNow();      // Kamera des Ruhebilds (Startbild des scharfen Flugs)
            const k = st.k, rows = Math.min(B.rows, ch - st.row);
            const jit = k === 0 ? [0, 0] : [halton(k + 1, 2) - 0.5, halton(k + 1, 3) - 0.5];
            if (k > 0) { g.enable(g.BLEND); g.blendFunc(g.CONSTANT_ALPHA, g.ONE_MINUS_CONSTANT_ALPHA); g.blendColor(0, 0, 0, 1 / (k + 1)); }
            for (let r = 0; r < SLOW; r++) {
                if (r > 0) { g.enable(g.BLEND); g.blendFunc(g.ZERO, g.ONE); }      // Simulation: Mehrarbeit ohne Wirkung
                drawMarch(acc, cw, ch, { W: cw, H: ch, still: true, jit, k }, lk, [0, st.row, cw, rows]);
                if (r > 0) g.disable(g.BLEND);
            }
            if (k > 0) g.disable(g.BLEND);
            B.fence = g.fenceSync(g.SYNC_GPU_COMMANDS_COMPLETE, 0);
            st.row += rows;
            if (st.row >= ch) {
                st.row = 0; st.k++;
                // Zahl der Durchgänge nach der Dauer des ersten: fertig nach ≈ 2 s auf jedem Gerät (höchstens K der Stufe, mind. 3)
                if (st.k === 1 && !KFIX) { st.t1 = now - st.t0; st.K = Math.max(6, Math.min(st.K, Math.round(2500 / Math.max(1, st.t1)))); }
                if (st.k >= st.K) { st.done = true; st.tDone = now; warmNext(); }
            }
            B.info = { scale: 1, w: cw, h: ch, still: st.k, K: st.K, rows: B.rows };
        }
        postOnly(now, lk, st);
    }
    function postOnly(now, lk, st) {
        const cw = canvas.width, ch = canvas.height;
        const showAcc = st && (st.k >= 1);
        if (showAcc && !st.shown) { st.shown = true; st.tShow = now; }
        const fade = showAcc ? Math.min(1, (now - st.tShow) / 180) : 0;
        const pk = [lk.cycle, lk.density, lk.pal.id, st ? st.k + ':' + st.row : '', fade, cw, ch].join('|');
        if (pk === lastPost && !(st && !st.done)) return;
        lastPost = pk;
        // 7.1.8: Bewegungsbild = schattierter Verlauf in voller Auflösung; stammt er (Streifen über mehrere Takte) von einer
        // älteren Kamera, einmal in die jetzige reprojizieren – sonst spränge das Bild beim Anhalten um diese Takte zurück
        if (B.mot && B.mot.taau && H.ok && H.cam && !camSame(H.cam)) {
            H.band = null;
            drawResolve({ out: histOther() });
            H.cur = 1 - H.cur; H.cam = camNow();
        }
        const ta = B.mot && B.mot.taau && histT();
        if (showAcc && fade >= 1) drawPost(T.acc, cw, ch, null, 0, 0, 0, lk);
        else if (ta) drawPost(ta, cw, ch, showAcc ? T.acc : null, cw, ch, showAcc ? fade : 0, lk, null, null, true);
        else if (showAcc) drawPost(T.mot, B.mot.w, B.mot.h, T.acc, cw, ch, fade, lk);
        else drawPost(T.mot, B.mot.w, B.mot.h, null, 0, 0, 0, lk);
    }
    function legacyCam() {
        // Rückfall-Shader: Drehung aus Gieren/Nicken, Abstand aus der Kameraposition
        return { rot: [-B.yaw / 3, B.pitch / 3], zoom: 2.5 / Math.max(0.3, V.len(B.pos)) };
    }

    // ---------------- Flug (Etappe 4): ✈ taucht an der Oberfläche entlang in die Tiefe
    // Die Kamera fliegt auf einen Zielpunkt T auf der Oberfläche zu (Abstand schrumpft um FLY.sp Zehnerpotenzen/s – endloser
    // Zoom wie in 2D), T gleitet weich zu „interessanten“ Stellen (Sonde: 3×3 Strahlen um die Bildmitte, Wertung nach
    // Strukturdichte = Marsch-Schritte bis zum Treffer, Nähe zur Bildmitte, Schrägsicht). Der Blick folgt T gedämpft; die
    // Kamera hält eine Schrägsicht (~40° zur Normale) statt senkrecht hinabzustürzen. Kollision: Mindestabstand zur Oberfläche
    // (Distanzschätzung an der Kamera) – zu nah, dann weicht sie entlang der Normale aus. An der Genauigkeitsgrenze gleitet sie
    // in gleichem Abstand weiter. Rückwärts: auf dem aufgezeichneten Weg (je 1/100 Zehnerpotenz Position und Blick), ohne Weg
    // vom Ziel weg bis zur Übersicht („Ganz draußen“). Ziehen = um T herum lenken, Tippen = Pause (app.js).
    const F = { T: null, Tg: null, tProbe: 0, trail: [], score: 0, glide: false };
    function canFly() { return ready() === true; }
    function nrmAt(p) {
        const P = params(), h = Math.max(1e-9, deJS(p, P) * 0.2 + minDist() * 0.1);
        const d = (e) => deJS(V.add(p, e), P) - deJS(V.sub(p, e), P);
        return V.norm([d([h, 0, 0]), d([0, h, 0]), d([0, 0, h])]);
    }
    // Sonde: 5×5 Strahlen um die Bildmitte. Wertung: Rauheit (Tiefensprünge zu den Nachbarn – Kerben, Knospen, Ränder statt
    // glatter „Sahne“), Strukturdichte (Schritte), Nähe zur Mitte, nicht viel tiefer als das jetzige Ziel. Neues Ziel nur, wenn
    // deutlich besser (Hysterese) oder das alte erreicht ist.
    // 7.1.7: die 25 Strahlen verteilt auf 5 Bilder (eine Zeile je Bild) – alle auf einmal kosteten im Mittelklasse-Profil
    // (Mandelbox) bis ~20 ms Prozessorzeit und ließen alle 250 ms ein Bild ausfallen
    function probe(now) {
        const W = ctx.cssW, H = ctx.cssH, mn = Math.min(W, H), N = 5, st = mn * 0.11;
        if (PACEON) {
            if (!F.pg) F.pg = { g: [], j: 0 };
            const pg = F.pg, j = pg.j++;
            for (let i = 0; i < N; i++) pg.g.push(pick(W / 2 + (i - 2) * st, H / 2 + (j - 2) * st));
            if (pg.j < N) return;
            F.pg = null; probeEval(now, pg.g, N);
            return;
        }
        const g = [];
        for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) g.push(pick(W / 2 + (i - 2) * st, H / 2 + (j - 2) * st));
        probeEval(now, g, N);
    }
    function probeEval(now, g, N) {
        F.tProbe = now;
        const D = V.len(V.sub(B.pos, F.T));
        let best = null;
        for (let j = 1; j < N - 1; j++) for (let i = 1; i < N - 1; i++) {
            const h = g[j * N + i];
            if (!h || h.t > D * 2.2) continue;
            let rough = 0, nn = 0;
            for (const [a, b] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) { const q = g[(j + b) * N + i + a]; rough += q ? Math.min(1, Math.abs(q.t - h.t) / h.t * 4) : 1; nn++; }
            rough /= nn;
            const c = Math.hypot(i - 2, j - 2);
            const sc = rough + 0.3 * Math.min(1, h.steps / 80) - 0.22 * c - (h.t < D * 0.35 ? 0.6 : 0);
            if (!best || sc > best.sc) best = { p: h.p, sc };
        }
        if (best && (!F.Tg || best.sc > F.score + 0.15 || V.len(V.sub(F.Tg, F.T)) < D * 0.03)) { F.Tg = best.p; F.score = best.sc; }
        else if (F.Tg) F.score *= 0.97;     // altes Ziel verliert langsam an Wert
    }
    function startFly(place) {
        const FLY = ctx.FLY;
        if (!canFly()) return false;
        B.anim = null; B.inertia = null; F.vT = null; F.vC = null; F.npP = null; F.Pi = null; F.rev = null; F.Dd = null; F.glideT = false; F.gw = null; F.pg = null; F.wy = 0; F.wp = 0;
        if (place && place.b) { tourTo(place.b, 6); FLY.mode = 'bulbtour'; }
        else {
            const h = pick(ctx.cssW / 2, ctx.cssH / 2) || pick(ctx.cssW / 2, ctx.cssH * 0.4) || pick(ctx.cssW / 2, ctx.cssH * 0.6);
            F.T = h ? h.p : V.mul(V.norm(B.pos), 1.0);
            F.Tg = F.T; F.score = 0; F.tProbe = 0; F.glide = false;
            FLY.mode = 'bulb';
            F.mode = flyMode();
            if (F.mode === 'durch') {
                const U0 = F.du;
                F.du = { pi: 0, free: new Array(35), tgt: null, L: null, med: 0, ahead: 0, n: null, glide: false, vn: 0, glP: 0, s: 0,
                         trail: U0 && F.trailEnd && V.len(V.sub(F.trailEnd, B.pos)) < 1e-12 ? U0.trail : [], st: statNew() };
                if (F.du.trail.length) F.du.s = F.du.trail[F.du.trail.length - 1].s;
            } else F.du = null;
            F.st = statNew();
            const te = F.trailEnd;
            if (!te || V.len(V.sub(te, B.pos)) > 1e-12) F.trail = [];
        }
        return true;
    }
    function trailRec() {
        const lz = Math.log10(B.zoom), tr = F.trail;
        while (tr.length && tr[tr.length - 1].lz > lz + 1e-9) tr.pop();
        if (!tr.length || lz - tr[tr.length - 1].lz >= 0.01) tr.push({ lz, pos: B.pos.slice(), yaw: B.yaw, pitch: B.pitch, T: F.T.slice() });
    }
    function flyUpdate(now, dt) {
        const FLY = ctx.FLY;
        F.simT = (F.simT || 0) + dt;            // Messung: Flugzeit der Kamera (auf Bildschirmtakte gerundet, flight.js)
        if (FLY.mode === 'bulbtour') { if (!B.anim) { ctx.stopFly(); } return; }
        if (!F.T) return;
        // 7.1.8 Schärfe vor Tempo: kommen weniger echte Bilder (Takt N > 2), fliegt die Kamera weich langsamer (Faktor 2/N)
        F.spK = F.spK === undefined ? 1 : F.spK + ((F.spKT === undefined ? 1 : F.spKT) - F.spK) * Math.min(1, dt / 1.2);
        // 7.2.1 Lavalampen-Flug (flight.js lavaStep): Tempo mit Vorzeichen; um 0 herum mit Hysterese (LV.rev), damit nicht jeder
        // kleine Unterschwinger den Rückweg auslöst
        const LV = FLY.lava && FLY.lava.on ? FLY.lava : null;
        const sp = (LV ? (LV.rev ? Math.min(0, LV.r) : Math.max(0, LV.r)) : FLY.sp || 0) * F.spK;
        if (F.mode === 'durch' && F.du) { flyThrough(now, dt, sp); attitude(dt); return; }
        const D = V.len(V.sub(B.pos, F.T));
        if (sp < 0) {
            // rückwärts: auf dem Weg des Hinflugs (Position/Blick je log10 Zoom interpoliert), sonst vom Ziel weg
            const lz = Math.log10(Math.max(1e-9, B.zoom)), lz2 = lz + sp * dt, tr = F.trail;
            // 7.1.8 Wächter: sinkt der Zoom 1 s Flugzeit lang nicht (einmal im langen Testlauf beobachtet: Rückflug blieb bei
            // Zoom ~200 stehen, nicht nachstellbar), gilt der aufgezeichnete Weg nicht mehr -> vom Ziel weg heraus
            if (!F.rev || F.rev.sp > 0) F.rev = { t: 0, lz, sp };
            F.rev.t += dt; F.rev.sp = sp;
            if (F.rev.t > 1) { if (Math.abs(sp) > 0.05 && F.rev.lz - lz < 0.1 * Math.abs(sp) * F.rev.t && tr.length) { tr.length = 0; F.revStuck = (F.revStuck || 0) + 1; } F.rev = { t: 0, lz, sp }; }
            // (Lavalampe: nicht auf der aufgezeichneten Bahn – nach dem Gleiten über die Oberfläche liegt sie woanders, die Kamera
            // spränge dorthin; stattdessen stetig vom Ziel weg, der Abstand zur Oberfläche wächst)
            if (!LV && tr.length >= 2 && lz2 >= tr[0].lz && lz2 <= tr[tr.length - 1].lz + 0.02) {
                let k = tr.length - 1; while (k > 0 && tr[k - 1].lz > lz2) k--;
                const a = tr[Math.max(0, k - 1)], b = tr[k], u = b.lz > a.lz ? Math.max(0, Math.min(1, (lz2 - a.lz) / (b.lz - a.lz))) : 0;
                B.pos = V.lerp(a.pos, b.pos, u); B.yaw = a.yaw + angD(b.yaw, a.yaw) * u; B.pitch = a.pitch + (b.pitch - a.pitch) * u; F.T = V.lerp(a.T, b.T, u); F.Tg = F.T;
                while (tr.length > 1 && tr[tr.length - 1].lz > lz2 + 0.02) tr.pop();
            } else {
                const dir = V.norm(V.sub(B.pos, F.T));
                // (scheitert der Schritt an einer Wand, rückwärts entlang der Blickrichtung ausweichen)
                // (unter dem Mindestabstand – etwa nach dem Gleiten an der Genauigkeitsgrenze – ist jeder Schritt erlaubt, der vom Rand
                // wegführt; sonst kam der Rückflug dort nie los)
                const away = (q) => setPos(q) || (deJS(q, params()) > deJS(B.pos, params()) && ((B.pos = q), (ctx.camDirty = true)));
                if (LV) {
                    // 7.2.1 Lavalampe: zurückweichen = Abstand zur OBERFLÄCHE vergrößern – entlang der geglätteten Normale aufsteigen,
                    // um |Tempo| Zehnerpotenzen/s (der Zoom sinkt genau so), Blick bleibt weich beim Ziel. (Radial vom Ziel weg kam
                    // die Kamera einer nahen Knospe sogar näher – gemessen Zoom 5·10³ -> 6·10⁴ – und blieb an der Grenze hängen)
                    const P0 = params(), dS = Math.max(minDist(), deJS(B.pos, P0)), n0 = nrmAt(B.pos);
                    F.gnR = F.gnR ? V.norm(V.lerp(F.gnR, n0, Math.min(1, dt * 2))) : n0;
                    B.pos = V.add(B.pos, V.mul(F.gnR, dS * (Math.pow(10, -sp * dt) - 1)));
                    ctx.camDirty = true;
                    if (PACEON) lookSpring(F.T, dt); else lookAt(F.T, dt, 2.5);
                } else {
                    if (!away(V.add(F.T, V.mul(dir, D * Math.pow(10, -sp * dt))))) away(V.add(B.pos, V.mul(camBasis().fw, -D * (Math.pow(10, -sp * dt) - 1))));
                    lookAt(F.T, dt, 2.5);
                }
            }
            F.Pi = null; F.npP = null; F.vC = null;
            attitude(dt);
            ctx.camDirty = true;
            updateZoom();
            if (B.zoom <= 1.02) { FLY.out = true; ctx.setFlySpeed(0); toast(t('fly_out'), 2000); }
            return;
        }
        // 7.1.7: die Bahn wird an der Ideal-Stelle F.Pi weitergerechnet, die Kamera folgt ihr über die Feder (unten). Ginge
        // die nachlaufende Kamera selbst wieder in die Rechnung ein, stieße jeder ausgefallene Takt eine kleine Schwingung an
        // (gemessen: +27 % Tempo, über ~0,1 s abklingend)
        F.rev = null; F.gnR = null;
        const Pc = PACEON && F.Pi ? F.Pi : B.pos, Dc = V.len(V.sub(Pc, F.T));
        if (now - F.tProbe > 250 || F.pg) probe(now);
        // Ziel gleitet weich zur gewählten Stelle (höchstens 0,5 Abstände je Sekunde)
        const d = V.sub(F.Tg, F.T), dl = V.len(d), mx = 0.3 * Dc * dt * Math.max(0.3, Math.abs(sp) / 0.5);
        if (PACEON) {
            // 7.1.7: Ziel mit gedämpfter Geschwindigkeit (die neue Zielwahl alle 250 ms ließ es sonst sprunghaft anfahren)
            const vd = dl > 0 && dt > 0 ? V.mul(d, Math.min(1, mx / dl) / dt) : [0, 0, 0];
            F.vT = F.vT ? V.add(F.vT, V.mul(V.sub(vd, F.vT), Math.min(1, dt * 5))) : vd;
            F.T = V.add(F.T, V.mul(F.vT, dt));
            // 7.1.9: das Ziel bleibt auf der Oberfläche (auf gerader Linie zum nächsten Zielpunkt läge es zwischendurch in der
            // Luft – der Flug tauchte dann auf einen Luftpunkt zu und hing an der Genauigkeitsgrenze; gemessen im Dauerflug)
            if (GLIDE) F.T = onSurf(F.T, Dc, params());
        } else if (dl > 0) F.T = V.add(F.T, V.mul(d, Math.min(1, mx / dl)));
        // Abstand: um sp Zehnerpotenzen/s kleiner; an der Grenze gleiten (gleicher Abstand)
        let Dn = (GLIDE && F.glideT && F.Dd ? F.Dd : Dc) * Math.pow(10, -sp * dt);
        // (im Gleiten schrumpft der Tauch-Abstand unabhängig vom Hochschieben weiter – sonst hoben sich beide auf und man glitt in
        // gleicher Höhe, gemessen: 56 s Gleiten bei Zoom ≤ 4500; so gleitet man immer tiefer ins Detail)
        const lim = minDist() * 1.6;
        F.glide = Dn < lim;
        if (F.glide) Dn = Math.max(Math.min(Dc, F.Dd || Dc), lim);
        F.Dd = Dn;
        // Schrägsicht: Richtung Ziel->Kamera dreht langsam auf ~40° zur Normale
        const n = nrmAt(F.T);
        let dir = V.norm(V.sub(Pc, F.T));
        const cn = V.dot(dir, n);
        const tang = V.norm(V.sub(dir, V.mul(n, cn)));
        const ideal = V.norm(V.add(V.mul(n, 0.87), V.mul(V.len(tang) > 1e-6 ? tang : [1, 0, 0], 0.5)));
        dir = V.norm(V.lerp(dir, ideal, Math.min(1, dt * 0.35)));
        let np = V.add(F.T, V.mul(dir, Dn));
        // Kollision: Abstand zur Oberfläche an der Kamera mindestens 12 % des Zielabstands. 7.1.7: genau um das Defizit
        // entlang der Normale (bis 7.1.6 in festen Sprüngen von 6 % – die Kamera fuhr 3 Bilder vor und sprang 1 Bild zurück,
        // ein Sägezahn, der als Ruckeln zu sehen war; gemessen: Kamera-Schritt ±40 % trotz gleichmäßigem Takt)
        const P = params(), mD = GLIDE && PACEON ? Math.max(0.12 * Dn, minDist()) : 0.12 * Dn;   // (Gleithöhe nie unter die Grenze der Handsteuerung)
        if (GLIDE && PACEON) {
            // 7.1.9 Gleiten (Peter: „wenn an Oberfläche eines 3D-Objektes, dann darüber hinweggleiten“): unterschreitet der
            // Abstand die Gleithöhe (12 % des Zielabstands – schrumpft mit dem Zoom, man gleitet immer tiefer ins Detail),
            // wird nicht mehr abgestoßen: die Höhe wird weich gehalten (Normale tiefpassgefiltert – keine Hüpfer über kleine
            // Knospen) und das Ziel wandert tangential voraus, die Kamera zieht über die Oberfläche hinweg
            const de = deJS(np, P), nn = nrmAt(np);
            F.gn = F.gn ? V.norm(V.lerp(F.gn, nn, Math.min(1, dt * 3))) : nn;
            const gl = F.glideT ? de < mD * 1.6 : de < mD;
            if (gl !== !!F.glideT) { F.glideT = gl; if (gl && F.st) F.st.glides++; }
            if (gl) {
                // (volle Korrektur des Defizits, aber entlang der geglätteten Normale; die Kamerafeder glättet die Bewegung –
                // eine nur anteilige Korrektur je Takt ließ die Kamera unter die Gleithöhe sinken, gemessen bis 0)
                for (let k = 0; k < 3; k++) { const e = deJS(np, P); if (e >= mD) break; np = V.add(np, V.mul(F.gn, mD - e)); }
                // Ziel wandert tangential voraus (die Kamera zieht über die Oberfläche); kommt der Zoom dabei 1,5 s nicht voran (das
                // Ziel liegt hinter einer Erhebung, Hochschieben und Tauchen heben sich auf – gemessen: 30 s Stillstand), neues Ziel
                // suchen (schneller vorauswandern ließ den Abstand zum Ziel wachsen – Zoom fiel)
                const lzN = Math.log10(Math.max(1e-9, B.zoom));
                if (!F.gw || F.gw.t > 1.5) { if (F.gw && lzN - F.gw.lz < 0.05 * Math.abs(sp) * F.gw.t) { F.score = -9; F.tProbe = 0; } F.gw = { t: 0, lz: lzN }; }
                F.gw.t += dt;
                const fwR = camBasis(true).fw, tg = V.sub(fwR, V.mul(F.gn, V.dot(fwR, F.gn)));
                if (V.len(tg) > 1e-6) {
                    // (verschobenes Ziel zurück auf die Oberfläche – sonst zielte der Flug auf einen Punkt in der Luft und blieb dort
                    // an der Genauigkeitsgrenze hängen)
                    const adv = V.mul(V.norm(tg), 0.1 * Dn * dt);
                    F.T = onSurf(V.add(F.T, adv), Dn, P); F.Tg = onSurf(V.add(F.Tg, adv), Dn, P);
                }
                if (F.st) F.st.gt += dt;
            } else F.gw = null;
        } else for (let k = 0; k < 4; k++) { const de = deJS(np, P); if (de >= mD) break; np = V.add(np, V.mul(nrmAt(np), (mD - de) * (PACEON ? 1.02 : 0) + (PACEON ? 0 : 0.06 * Dn))); }
        if (PACEON && dt > 0) {
            // 7.1.7: Kamera folgt der berechneten Stelle über eine kritisch gedämpfte Feder (ω = 10/s): Knicke in der Bahn
            // (Kollision schiebt, Wand wechselt in engen Räumen, Gleiten beginnt) ändern nur die Beschleunigung, nie sprunghaft
            // das Tempo; harte Untergrenze: halber Mindestabstand
            // (in Takt-Schritten: fiel ein Takt aus, rechnet die Feder zwei kleine Schritte zur Zwischenstelle statt eines großen,
            // der überschwang)
            let p2 = B.pos;
            // (7.2.1 Lavalampe: nach dem Zurückweichen schwingt die Feder aus der Ruhe auf die Bahn ein – vorher sprang die Kamera
            // im ersten Takt auf die Ideal-Stelle)
            if (LV && (!F.vC || !F.npP)) { F.vC = [0, 0, 0]; F.npP = B.pos.slice(); }
            if (!F.vC || !F.npP) { F.vC = V.mul(V.sub(np, B.pos), 1 / dt); p2 = V.add(B.pos, V.mul(F.vC, dt)); }
            else {
                const w = 10, m = Math.max(1, Math.round(dt / ((ctx.RC.vsync || 16.67) / 1000))), h = dt / m;
                for (let i = 1; i <= m; i++) {
                    const tg = V.lerp(F.npP, np, i / m);
                    F.vC = V.add(F.vC, V.mul(V.sub(V.mul(V.sub(tg, p2), w * w), V.mul(F.vC, 2 * w)), h));
                    p2 = V.add(p2, V.mul(F.vC, h));
                }
            }
            F.npP = np; F.Pi = np;
            for (let k = 0; k < 3; k++) { const de = deJS(p2, P); if (de >= mD * 0.5) break; p2 = V.add(p2, V.mul(nrmAt(p2), (mD * 0.5 - de) * 1.02)); }
            np = p2;
        }
        if (GLIDE && PACEON) {
            // 7.1.9 Kollision auf der ganzen Strecke (nicht nur am Endpunkt): streift der Schritt eine Knospe, landet die Kamera über
            // der Trefferstelle (gemessen: dicht über der Genauigkeitsgrenze 2 Durchdringungen in 90 s)
            // Schritt höchstens der halbe Abstand zur Oberfläche (Kugel-Schritt: die Distanzschätzung garantiert dann freie Bahn;
            // springt das Ziel über eine Kante, zieht die Kamera sonst in einem großen Schritt nach)
            const de0 = deJS(B.pos, P), seg0 = V.sub(np, B.pos), sl0 = V.len(seg0);
            if (de0 > 0 && sl0 > 0.5 * de0) { np = V.add(B.pos, V.mul(seg0, 0.5 * de0 / sl0)); if (F.vC) F.vC = V.mul(F.vC, 0.5 * de0 / sl0); }
            const seg = V.sub(np, B.pos), sl = V.len(seg), pix = 2 * Math.tan(B.fov / 2) / Math.max(1, Math.min(canvas.width, canvas.height));
            if (sl > 0) { const h = marchJS(B.pos, V.mul(seg, 1 / sl), P, pix * 0.05, sl); if (h.hit && h.t < sl * 0.999) np = V.add(h.p, V.mul(nrmAt(h.p), mD)); }
            // (an Kanten und Ecken: Mindesthöhe gegen alle Flächen, wiederholt entlang der jeweiligen Normale)
            const fl = Math.max(0.5 * mD, minDist());
            for (let k = 0; k < 4; k++) { const e = deJS(np, P); if (e >= fl) break; np = V.add(np, V.mul(nrmAt(np), fl - e + 0.05 * mD)); }
        }
        if (STAT && F.st) diveStat(np, P, sp, dt, mD);
        B.pos = np;
        if (PACEON) lookSpring(F.T, dt); else lookAt(F.T, dt, 3);
        attitude(dt);
        ctx.camDirty = true;
        updateZoom();
        trailRec();
    }
    const angD = (a, b) => { let d = a - b; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return d; };
    // ---------------- 7.1.9 Durchflug (Peter: „durch den Menger-Schwamm und andere 3D-Dinger darüber und durchfliegen statt
    // reinzoomen“). Die Kamera fliegt in Blickrichtung wie ein Flugzeug; Tempo ∝ Abstand zur Oberfläche (v = DK · Tempo ·
    // Abstand, vor einer Wand zusätzlich nach dem freien Weg geradeaus gebremst) – in engen Gängen langsam, in offenen Räumen
    // schnell, wegen der Selbstähnlichkeit ein endloser Flug durch immer feinere Gänge; Iterationen und Epsilon folgen dem
    // Abstand (Zoom = Z0/Abstand wie im Tauchflug). Autopilot: Sonde aus 7 × 5 Strahlen im Blickkegel (±36° × ±24°, verteilt auf
    // 5 Takte), Kurs weich (Federn, ≤ 20°/s) auf den Strahl mit dem längsten freien Weg (Hysterese 15 %, etwas Trägheit,
    // Flug ins Leere weniger wert); Sackgasse (alles nah) -> zur Seite mit dem meisten Platz. Gleiten: unter der Gleithöhe
    // (4 % der lokalen Skala) tangential weiter, Höhe gedämpft geregelt, Blick 8° nach unten. Kollision: kein Schritt länger
    // als der halbe Abstand (die Distanzschätzung ist eine Schranke – so kann der Flug keine Wand überspringen), Mindestabstand
    // 35 % der Gleithöhe. Rückwärts: auf dem aufgezeichneten Weg (je ¼ Abstand ein Punkt) zurück.
    const DEG = Math.PI / 180;
    const MODE_DEF = ['tauch', 'durch', 'durch', 'tauch', 'durch', 'durch'];   // Mandelbulb, Mandelbox, Menger, Q-Julia, KIFS, Apollonian
    function flyMode(k) { const kk = k === undefined ? kindOf() : k, m = (S.bulbFly || {})[kk]; return m === 'durch' || m === 'tauch' ? m : MODE_DEF[kk]; }
    // Flug-Art wechseln (Leiste ✈/🔍, Bedienfeld): im Flug weich weiter in der neuen Art (Tempo und Takt bleiben)
    function setFlyMode(m, kk) {
        const k = kk === undefined ? kindOf() : kk;
        S.bulbFly = Object.assign({}, S.bulbFly, { [k]: m });
        const FLY = ctx.FLY;
        if (FLY.on && FLY.mode === 'bulb' && k === kindOf() && F.mode !== m) {
            const sp = FLY.sp, ease = FLY.ease;
            startFly();
            FLY.sp = sp; FLY.ease = ease;
        }
        emit('fly');
    }
    const SWAYQ = Q.has('schwanken') ? Math.max(0, +Q.get('schwanken') || 0) : null;
    const GLIDE = Q.get('gleiten') !== '0', STAT = Q.has('flugstat');
    const swayK = () => RM() ? 0 : SWAYQ !== null ? SWAYQ : (S.bulbSway === false ? 0 : 1);
    const PA = [-36, -24, -12, 0, 12, 24, 36], PB = [-24, -12, 0, 12, 24];
    const DK = 2.6;
    // Höhe im Gleiten (Abstand/Gleithöhe) ab 0,5 s nach dem Einsetzen – für das Pumpen-Kriterium (p10–p90 innerhalb ±30 %)
    // (je Gleitphase ohne die erste und die letzte halbe Sekunde: Einsetzen und Ausstieg über einer Kante sind kein Pumpen)
    function glideSample(st, r, dt) {
        st.gAge = (st.gAge || 0) + dt;
        if (st.gAge > 0.5) (st.gc || (st.gc = [])).push([st.gAge, +r.toFixed(3)]);
    }
    function glideEnd(st) {
        const c = st.gc || [];
        if (c.length) { const tEnd = c[c.length - 1][0]; for (const [a, r] of c) if (a < tEnd - 0.5) (st.gr || (st.gr = [])).push(r); }
        if (st.gr && st.gr.length > 20000) st.gr.splice(0, 10000);
        st.gc = []; st.gAge = 0;
    }
    // Punkt auf die Oberfläche setzen (entlang der Normale um die Distanzschätzung, höchstens 3 Schritte)
    function onSurf(q, scale, P) { for (let k = 0; k < 3; k++) { const e = deJS(q, P); if (Math.abs(e) < 1e-3 * scale) break; q = V.sub(q, V.mul(nrmAt(q), e)); } return q; }
    function statNew() { return { pen: 0, push: 0, glides: 0, gt: 0, gmin: 1e9, gmax: 0, slow: 0, stuckMax: 0, stuck: 0, dead: 0, nan: 0, t: 0 }; }
    function flyThrough(now, dt, sp) {
        const P = params(), U = F.du, cb = camBasis(true);
        let d = deJS(B.pos, P);
        if (!(d > 0)) {
            // (in der Oberfläche – Rundung tief im Detail): entlang der Normale heraus
            const n = nrmAt(B.pos);
            for (let k = 0; k < 8 && !(d > 0); k++) { B.pos = V.add(B.pos, V.mul(n, Math.abs(d) * 1.5 + minDist())); d = deJS(B.pos, P); }
            U.st.pen++;
        }
        // lokale Skala = Trefferweiten der Sonde (Median, geglättet) – nicht der Abstand selbst: der wüchse im Leeren mit
        // (gemessen: ohne diese Trennung entkam der Flug aus dem Menger-Schwamm und wurde dabei exponentiell schneller)
        if (!U.L) U.L = d;
        if (U.med) U.L += (U.med - U.L) * Math.min(1, dt * 0.7);
        const gh = Math.max(minDist() * 3, 0.04 * U.L);
        if (sp < 0) { throughBack(dt, sp, d); return; }
        // Sonde: 7 Strahlen je Takt
        const cap = 12 * U.L, pix = 2 * Math.tan(B.fov / 2) / Math.max(1, Math.min(canvas.width, canvas.height));
        for (let r = 0; r < 7; r++) {
            const i = U.pi % 35; U.pi++;
            const a = Math.tan(PA[i % 7] * DEG), b = Math.tan(PB[(i / 7) | 0] * DEG);
            const dir = V.norm(V.add(cb.fw, V.add(V.mul(cb.rt, a), V.mul(cb.up, b))));
            const h = marchJS(B.pos, dir, P, pix, cap);
            // ohne Treffer: Tunnel (am Strahl-Ende noch Struktur in der Nähe) oder Leere (weit weg von allem) – Leere zählt wenig
            // (skalenfrei: am Ende eines Strahls der Länge cap ist im Tunnel eine Wand nah, in der Leere ist alles ~cap weit weg)
            const vq = Math.min(1, 0.15 * cap / Math.max(1e-30, deJS(V.add(B.pos, V.mul(dir, cap)), P)));
            const voidK = h.hit ? 1 : Math.max(0.02, vq * vq);
            U.free[i] = { dir, f: h.hit ? h.t : cap, hit: h.hit, voidK };
            if (i === 34) throughEval(U, cb, d, cap, P, pix);
        }
        // Kurs: Ziel-Richtung; im Gleiten nicht in die Oberfläche hinein (tangential, leicht nach oben)
        const nn = nrmAt(B.pos);
        U.n = U.n ? V.norm(V.lerp(U.n, nn, Math.min(1, dt * 3))) : nn;
        // Gleiten nur über offenen Flächen: gegenüber (entlang der Normale) muss Platz sein – im engen Gang regelte es sonst gegen
        // eine Wand, während die geglättete Normale zwischen beiden Wänden wechselte (gemessen: Höhe 1,4–1,5 statt 1)
        if (!U.tc || now - U.tc > 250) { U.tc = now; const h = marchJS(B.pos, nn, P, pix, 6 * gh); U.open = !h.hit; }
        const gl = GLIDE && U.open && (U.glide ? d < gh * 1.8 : d < gh);
        if (gl !== U.glide) { U.glide = gl; if (gl) U.st.glides++; }
        let tgt = U.tgt || cb.fw;
        // Ziel (fast) genau hinter dem Kurs: über die Seite wenden (sonst ist die Drehrichtung unbestimmt – gemessen: Flug hing mit
        // Blick nach oben, Ziel genau gegenüber)
        if (V.dot(tgt, cb.fw) < -0.7) tgt = V.norm(V.add(V.mul(cb.fw, 0.2), V.mul(V.norm(V.sub(tgt, V.mul(cb.fw, V.dot(tgt, cb.fw)))).every(Number.isFinite) && V.len(V.sub(tgt, V.mul(cb.fw, V.dot(tgt, cb.fw)))) > 0.05 ? V.norm(V.sub(tgt, V.mul(cb.fw, V.dot(tgt, cb.fw)))) : cb.rt, 1)));
        // im Gleiten Kurs ganz tangential (die Höhe regelt die Höhenregelung; ein Kurs weg von der Oberfläche ließ die Höhe über
        // gewölbten Flächen pumpen – gemessen bei Q-Julia 0,68–1,49 der Gleithöhe)
        if (U.glide) { const c = V.dot(tgt, U.n); const tt = V.sub(tgt, V.mul(U.n, c)); if (V.len(tt) > 1e-3) tgt = V.norm(tt); }
        // (vor Leere oder Wand geradeaus darf der Blick schneller wenden: 30°/s statt 20°/s – sonst kroch der Flug beim Wenden über
        // 2 s mit Bremstempo, gemessen bei KIFS)
        const tight = (U.free[17] && U.free[17].voidK < 0.3) || (U.ahead || cap) < 2 * d;
        lookSpring(V.add(B.pos, V.mul(tgt, Math.max(d, 1e-12))), dt, tight ? 30 * DEG : 0);
        const fw = camBasis(true).fw;
        // Tempo ∝ Abstand, gedeckelt durch die lokale Skala und den freien Weg geradeaus; geradeaus Leere: gebremst (≥ 35 %,
        // ganz bremsen ließ ihn über der Würfelkante stehen bleiben), die Lenkung wendet
        const aV = U.free[17] ? U.free[17].voidK : 1;
        const v = DK * Math.abs(sp) * Math.min(d, 0.35 * (U.ahead || cap), 2 * U.L) * Math.max(0.35, aV);
        let np = V.add(B.pos, V.mul(fw, Math.min(v * dt, 0.5 * d)));
        // Gleiten: Höhe gedämpft auf gh (Normale tiefpassgefiltert)
        if (U.glide) {
            U.vn += (4 * (gh - d) - U.vn) * Math.min(1, dt * 6);      // Höhenregelung: Sollgeschwindigkeit 4/s × Abweichung, geglättet
            np = V.add(np, V.mul(U.n, U.vn * dt));
            const r = d / gh; U.st.gmin = Math.min(U.st.gmin, r); U.st.gmax = Math.max(U.st.gmax, r); U.st.gt += dt;
            if (STAT) glideSample(U.st, r, dt);
        } else { U.vn = 0; if (U.st.gAge) glideEnd(U.st); }
        const dn = deJS(np, P);
        if (dn < 0.35 * gh) { np = V.add(np, V.mul(nrmAt(np), 0.35 * gh - dn)); U.st.push++; }
        if (STAT) {
            // Prüfung: Strecke alt -> neu frei (kein Durchdringen), Steckenbleiben = 2 s am Stück unter 15 % des Solltempos
            const seg = V.sub(np, B.pos), sl = V.len(seg);
            if (sl > 0) { const h = marchJS(B.pos, V.mul(seg, 1 / sl), P, pix * 0.05, sl); if (h.hit && h.t < sl * 0.999) U.st.pen++; }
            if (!np.every(Number.isFinite)) U.st.nan++;
            const want = DK * Math.abs(sp) * d;
            U.st.slow = sl / Math.max(dt, 1e-6) < 0.15 * want && Math.abs(sp) > 0.05 ? U.st.slow + dt : 0;
            U.st.stuckMax = Math.max(U.st.stuckMax, U.st.slow); U.st.t += dt;
        }
        U.s += V.len(V.sub(np, B.pos));
        B.pos = np;
        U.glP += ((U.glide ? -8 * DEG : 0) - U.glP) * Math.min(1, dt * 1.5);
        const tr = U.trail, last = tr[tr.length - 1];
        if (!last || U.s - last.s > 0.25 * d) { tr.push({ s: U.s, pos: B.pos.slice(), yaw: B.yaw, pitch: B.pitch }); if (tr.length > 20000) tr.splice(0, 5000); }
        ctx.camDirty = true;
        updateZoom();
    }
    function throughEval(U, cb, d, cap, P, pix) {
        const cur = U.tgt || cb.fw, med = [];
        let best = null, curSc = -1e9, ca = -2, mx = 0;
        for (const r of U.free) {
            if (!r) continue;
            if (r.hit) med.push(r.f);
            // freier Weg (bis zur Obergrenze), Flug ins Leere (aus dem Gebilde hinaus) wenig wert, etwas Trägheit
            r.sc = r.f * r.voidK + 0.25 * cap * V.dot(r.dir, cur);
            if (!best || r.sc > best.sc) best = r;
            const c = V.dot(r.dir, cur); if (c > ca) { ca = c; curSc = r.sc; }
            mx = Math.max(mx, r.f);
        }
        med.sort((a, b) => a - b);
        if (med.length >= 5) U.med = med[med.length >> 1];
        U.ahead = U.free[17] ? U.free[17].f : cap;               // geradeaus (Strahl 17: 0°/0°)
        if (!U.tgt || best.sc > curSc * 1.15 + 0.02 * cap) U.tgt = best.dir;
        // alles voraus führt ins Leere: zurück zur Mitte des Gebildes (alle 3D-Welten liegen um den Ursprung; beim Gleiten macht
        // die Gleit-Regel daraus die Richtung über die Oberfläche – „zur Oberfläche hin“ hob sich mit ihr auf, der Kurs stand)
        if (best.voidK < 0.3) { U.tgt = V.norm(V.mul(B.pos, -1)); U.st.voids = (U.st.voids || 0) + 1; }
        else if (mx < 3 * d) {
            // Sackgasse: zur Seite (oder zurück) mit dem meisten Platz
            let bd = null;
            for (const dir of [cb.rt, V.mul(cb.rt, -1), cb.up, V.mul(cb.up, -1), V.mul(cb.fw, -1)]) {
                const h = marchJS(B.pos, dir, P, pix, cap), f = h.hit ? h.t : cap;
                if (!bd || f > bd.f) bd = { dir, f };
            }
            U.tgt = bd.dir; U.st.dead++;
        }
    }
    function throughBack(dt, sp, d) {
        const U = F.du, tr = U.trail, s2 = U.s - DK * Math.abs(sp) * d * dt;
        if (tr.length < 2 || s2 <= tr[0].s) {
            if (tr.length) { const a = tr[0]; B.pos = a.pos.slice(); B.yaw = a.yaw; B.pitch = a.pitch; U.s = a.s; }
            ctx.FLY.out = true; ctx.setFlySpeed(0); toast(t('fly_back_start'), 2000);
            ctx.camDirty = true; updateZoom();
            return;
        }
        let k = tr.length - 1; while (k > 1 && tr[k - 1].s > s2) k--;
        const a = tr[k - 1], b = tr[k], u = b.s > a.s ? Math.max(0, Math.min(1, (s2 - a.s) / (b.s - a.s))) : 0;
        B.pos = V.lerp(a.pos, b.pos, u); B.yaw = a.yaw + angD(b.yaw, a.yaw) * u; B.pitch = a.pitch + (b.pitch - a.pitch) * u;
        while (tr.length > k + 1) tr.pop();
        U.s = s2;
        ctx.camDirty = true;
        updateZoom();
    }
    // Tauchflug: Prüfwerte (Durchdringen, Steckenbleiben = 2 s ohne Zoom-Fortschritt)
    function diveStat(np, P, sp, dt, gh) {
        const st = F.st, seg = V.sub(np, B.pos), sl = V.len(seg), pix = 2 * Math.tan(B.fov / 2) / Math.max(1, Math.min(canvas.width, canvas.height));
        if (F.glideT) { const r = deJS(np, P) / gh; st.gmin = Math.min(st.gmin, r); st.gmax = Math.max(st.gmax, r); glideSample(st, r, dt); } else if (st.gAge) glideEnd(st);
        if (sl > 0) { const h = marchJS(B.pos, V.mul(seg, 1 / sl), P, pix * 0.05, sl); if (h.hit && h.t < sl * 0.999) { st.pen++; (st.penLog || (st.penLog = [])).length < 8 && st.penLog.push([deJS(B.pos, P), deJS(np, P), h.t / sl, deJS(h.p, P), sl, gh]); } }
        if (!np.every(Number.isFinite)) st.nan++;
        const lz = Math.log10(Math.max(1e-9, B.zoom));
        // Steckenbleiben = die Kamera bewegt sich 2 s lang kaum (weniger als ein Fünftel ihres Abstands zur Oberfläche); Zoom ohne
        // Fortschritt (Gleiten über einen Grat) wird getrennt gezählt
        if (st.lz0 === undefined || st.tw > 2) {
            if (st.lz0 !== undefined && Math.abs(sp) > 0.05 && !F.glide) {
                if (lz - st.lz0 < 0.02 * Math.abs(sp) * st.tw) st.noZoom = (st.noZoom || 0) + 1;
                if (V.len(V.sub(np, st.p0)) < 0.2 * deJS(np, P)) { st.stuck++; st.stuckMax = Math.max(st.stuckMax, (st.stuckRun = (st.stuckRun || 0) + st.tw)); } else st.stuckRun = 0;
            }
            st.lz0 = lz; st.p0 = np.slice(); st.tw = 0;
        }
        st.tw += dt; st.t += dt;
    }
    // Fluglage: sanftes Schwanken (Summe langsamer Sinusse, Perioden 6–12 s: Gieren ±4°, Nicken ±3°, Rollen ±6°, Regler
    // ?schwanken=0/1/2 bzw. Schalter) und Querneigung in Kurven (∝ Drehrate, höchstens 15°); nur Blick/Roll – die Bahn bleibt.
    // Beim Start mit der Anfahrt eingeblendet, nach dem Flug in ~0,6 s ausgeblendet (update)
    function attitude(dt) {
        const k = swayK(), t = F.simT || 0, e = ctx.FLY.ease === undefined ? 1 : ctx.FLY.ease, w = 2 * Math.PI;
        const sy = 4 * DEG * (0.65 * Math.sin(w * t / 8.7 + 0.3) + 0.35 * Math.sin(w * t / 11.9 + 2.1));
        const spi = 3 * DEG * (0.6 * Math.sin(w * t / 7.1 + 1.2) + 0.4 * Math.sin(w * t / 10.3 + 0.7));
        const sr = 6 * DEG * (0.6 * Math.sin(w * t / 9.4 + 2.5) + 0.4 * Math.sin(w * t / 6.3 + 0.2));
        F.bank = (F.bank || 0) + (Math.max(-15 * DEG, Math.min(15 * DEG, 0.7 * (F.wy || 0))) - (F.bank || 0)) * Math.min(1, dt * 2);
        B.swY = k * e * sy; B.swP = k * e * spi + (F.du ? F.du.glP : 0);
        B.roll = Math.max(-15 * DEG, Math.min(15 * DEG, k * e * sr + F.bank));       // gesamt höchstens 15°
    }
    // Blick gedämpft auf einen Punkt (Gieren/Nicken)
    function lookAt(P, dt, k) {
        const dir = V.norm(V.sub(P, B.pos));
        const yaw = Math.atan2(dir[0], dir[2]), pitch = Math.asin(Math.max(-1, Math.min(1, dir[1])));
        const a = Math.min(1, dt * k);
        B.yaw += angD(yaw, B.yaw) * a; B.pitch += (Math.max(-1.45, Math.min(1.45, pitch)) - B.pitch) * a;
    }
    // 7.1.7 Blick als kritisch gedämpfte Feder (Peter: „Flug ist noch zu unruhig“): Gieren/Nicken haben eine eigene
    // Drehgeschwindigkeit (F.wy, F.wp), die der Zielrichtung weich folgt – ein neues Ziel ändert erst die Beschleunigung,
    // nie sprunghaft die Drehrate; Drehrate höchstens LOOK_MAX (20°/s), Drehbeschleunigung höchstens LOOK_ACC.
    // Bis 7.1.6: Blick exponentiell (k = 3/s) – jeder Zielwechsel ein Sprung in der Drehrate.
    const LOOK_W = 2.2, LOOK_MAX = 20 * Math.PI / 180, LOOK_ACC = 40 * Math.PI / 180;
    function lookSpring(P, dt, maxRate) {
        if (!(dt > 0)) return;
        const dir = V.norm(V.sub(P, B.pos));
        const yaw = Math.atan2(dir[0], dir[2]), pitch = Math.max(-1.45, Math.min(1.45, Math.asin(Math.max(-1, Math.min(1, dir[1])))));
        const ey = angD(yaw, B.yaw) * Math.cos(B.pitch), ep = pitch - B.pitch;     // Gieren auf dem Bildschirm (cos Nicken)
        let ay = LOOK_W * LOOK_W * ey - 2 * LOOK_W * F.wy, ap = LOOK_W * LOOK_W * ep - 2 * LOOK_W * F.wp;
        const al = Math.hypot(ay, ap); if (al > LOOK_ACC) { ay *= LOOK_ACC / al; ap *= LOOK_ACC / al; }
        F.wy += ay * dt; F.wp += ap * dt;
        const LM = maxRate || LOOK_MAX, wl = Math.hypot(F.wy, F.wp); if (wl > LM) { F.wy *= LM / wl; F.wp *= LM / wl; }
        B.yaw += F.wy * dt / Math.max(0.2, Math.cos(B.pitch)); B.pitch = Math.max(-1.45, Math.min(1.45, B.pitch + F.wp * dt));
    }
    // Lenken im Flug: Ziehen dreht die Kamera um das Ziel (wie die Orbit-Geste), das Ziel wird danach neu gesucht
    function flySteer(dx, dy) {
        if (F.mode === 'durch' && F.du) {
            // Durchflug: Ziehen lenkt (Gieren/Nicken des Kurses); danach übernimmt der Autopilot weich (neues Ziel = Kurs)
            const k = Math.PI / Math.max(320, ctx.cssW) * 0.9;
            B.yaw += dx * k; B.pitch = Math.max(-1.45, Math.min(1.45, B.pitch - dy * k));
            F.wy = 0; F.wp = 0; F.du.tgt = camBasis(true).fw; F.du.pi = 0;
            ctx.camDirty = true;
            return;
        }
        if (!F.T) return;
        const k = Math.PI / Math.max(320, ctx.cssW) * 0.9;
        orbit({ pos: B.pos, yaw: B.yaw, pitch: B.pitch, pivot: F.T }, dx * k, -dy * k);
        F.Pi = null; F.npP = null; F.wy = 0; F.wp = 0;      // (gelenkt: Bahn ab der neuen Stelle, Blick folgt ohne Nachlauf)
        F.tProbe = 0; F.score = -9;
    }
    function flyStopped() { F.trailEnd = B.pos.slice(); }
    // Rundflug zu einem gespeicherten Zustand (Orte ▶/✈): von der Startansicht aus, Ziel wird exakt erreicht
    function tourTo(st, dur) {
        const cam = parseState(st);
        if (!cam) return;
        Object.assign(B, { power0: cam.power, power: cam.power, boxS: cam.boxS, julia: cam.julia, jc: cam.jc, qc: cam.qc, qc0: null, kp: cam.kp, ap: cam.ap });
        setHome();
        B.pos = HOME.pos.slice(); B.yaw = HOME.yaw; B.pitch = HOME.pitch;
        updateZoom();
        const cb = basisOf(cam.yaw, cam.pitch);
        const P = params();
        const r = marchJS(cam.pos, cb.fw, P, 1e-4);
        const Q = r.hit ? r.p : V.add(cam.pos, V.mul(cb.fw, 0.1));
        animTo(Q, cam.pos, cam.yaw, cam.pitch, dur);
    }
    function basisOf(yaw, pitch) { const cp = Math.cos(pitch); return { fw: [cp * Math.sin(yaw), Math.sin(pitch), cp * Math.cos(yaw)] }; }
    // Fahrt um einen Bezugspunkt Q: Abstand logarithmisch, Richtung von Q aus gedreht, Blick interpoliert -> exakt am Ziel
    function animTo(Q, endPos, yaw1, pitch1, dur) {
        const a = { pos: B.pos, yaw: B.yaw, pitch: B.pitch };
        let dy = yaw1 - a.yaw; while (dy > Math.PI) dy -= 2 * Math.PI; while (dy < -Math.PI) dy += 2 * Math.PI;
        B.anim = { t0: performance.now(), dur: dur * 1000, a, P: Q, la: Math.log(V.len(V.sub(a.pos, Q))), lb: Math.log(V.len(V.sub(endPos, Q))),
                   dir0: V.norm(V.sub(a.pos, Q)), dir1: V.norm(V.sub(endPos, Q)), yaw1: a.yaw + dy, pitch1, endPos };
    }
    // Zurück zur Startansicht (Taste R, Knopf „Zurücksetzen“): weiche Fahrt um den Ursprung
    function goHome() { B.inertia = null; animTo([0, 0, 0], HOME.pos, HOME.yaw, HOME.pitch, 0.9); }
    // Tasten: Pfeile drehen um den Drehpunkt, Bild↑/↓ zoomen
    function keyOrbit(dx, dy) { B.anim = null; orbit({ pos: B.pos, yaw: B.yaw, pitch: B.pitch, pivot: pivotNow() }, dx * 0.15, dy * 0.1); }
    function keyZoom(f) { flyToPoint(pivotNow(), f, 0.42, false); }
    // ---------------- Zustand für Link und Orte: Position (x,y,z), Gieren, Nicken; Exponent; Julia-c
    const f10 = (v) => (+v).toPrecision(12).replace(/\.?0+(e|$)/, '$1');
    function stateString() {
        const k = kindOf();
        // 7.1: Parameter je Art – Quaternionen-Julia c (4 Werte), Kaleidoskop-IFS Skalierung + 2 Winkel, Apollonian Stärke
        const prm = k === 1 ? f10(B.boxS) : k === 3 ? (B.qc0 || B.qc).map(f10).join(':') : k === 4 ? B.kp.slice(0, 3).map(f10).join(':') : k === 5 ? f10(B.ap) : f10(B.power0);
        return [B.pos[0], B.pos[1], B.pos[2], B.yaw, B.pitch].map(f10).join(',') + ';' + prm + (B.julia && k <= 1 ? ';' + B.jc.map(f10).join(',') : '');
    }
    function parseState(str) {
        if (!str) return null;
        const [a, pw, jc] = String(str).split(';');
        const v = a.split(',').map(Number);
        if (v.length < 5 || v.some(x => !isFinite(x))) return null;
        const j = jc ? jc.split(',').map(Number) : null;
        const k = kindOf();
        const pl = String(pw || '').split(':').map(Number);
        const qc = k === 3 && pl.length === 4 && pl.every(isFinite) ? pl.map(x => Math.max(-1.5, Math.min(1.5, x))) : B.qc;
        const kp = k === 4 && pl.length === 3 && pl.every(isFinite) ? [Math.max(1.3, Math.min(3.5, pl[0])), pl[1], pl[2], 0] : B.kp;
        const ap = k === 5 && isFinite(pl[0]) && pl.length === 1 ? Math.max(0.9, Math.min(1.6, pl[0])) : B.ap;
        return { qc, kp, ap, pos: v.slice(0, 3), yaw: v[3], pitch: Math.max(-1.45, Math.min(1.45, v[4])), power: k === 0 ? Math.max(2, Math.min(16, +pw || 8)) : B.power0,
                 boxS: k === 1 && isFinite(+pw) && Math.abs(+pw) >= 1.05 ? Math.max(-3, Math.min(3, +pw)) : B.boxS,
                 julia: !!(j && j.length === 3 && j.every(isFinite)), jc: j && j.length === 3 ? j : B.jc };
    }
    function applyState(str) {
        const c = parseState(str);
        if (!c) return false;
        setHome();
        B.pos = c.pos; B.yaw = c.yaw; B.pitch = c.pitch; B.power0 = B.power = c.power; B.boxS = c.boxS; B.julia = c.julia; B.jc = c.jc;
        B.qc = c.qc; B.qc0 = null; B.kp = c.kp; B.ap = c.ap;
        B.anim = null; B.inertia = null; sunHere(); ctx.camDirty = true; invalidate(); updateZoom();
        return true;
    }
    // Links bis 6.9 (m=6, x/y = Drehung, z = Abstand): Blick auf den Ursprung aus dieser Richtung
    function applyLegacy(x, y, z) {
        const yaw = x * 3, pitch = Math.max(-1.4, Math.min(1.4, -y * 3)), d = 2.75 / Math.max(0.3, z || 1);
        const fw = basisOf(yaw, pitch).fw;
        B.pos = V.mul(fw, -d); B.yaw = yaw; B.pitch = pitch; B.anim = null; sunHere(); ctx.camDirty = true; updateZoom();
    }

    // ---------------- Screenshot in Kacheln (6.8.1-Kachel-Rendern): gleiche Kamera, Ausschnitt des ganzen Bilds je Kachel
    // (u_vp), Mittelung wie im Ruhebild (Subpixel-Versatz im ganzen Bild, Linse), in Streifen über App-Bilder verteilt.
    // Jeder Bildpunkt wird genau wie im Bild aus einem Stück gerechnet -> bitgleich.
    function capTile(C, T, tile, ct) {
        const P = C.P, g = gl(), lk = C.look || look();
        if (T.st === 'start') {
            T.tg = ensure('cap', tile.w, tile.h);
            if (!T.tg) throw new Error('fbo');
            T.k = 0; T.row = 0; T.K = P.bulbK || 12; T.st = 'acc';
        }
        if (T.st === 'acc') {
            const rows = Math.min(T.rows || 256, tile.h - T.row);
            const jit = T.k === 0 ? [0, 0] : [halton(T.k + 1, 2) - 0.5, halton(T.k + 1, 3) - 0.5];
            if (T.k > 0) { g.enable(g.BLEND); g.blendFunc(g.CONSTANT_ALPHA, g.ONE_MINUS_CONSTANT_ALPHA); g.blendColor(0, 0, 0, 1 / (T.k + 1)); }
            drawMarch(T.tg, tile.w, tile.h, { W: P.W, H: P.H, x: tile.gx, y: tile.gy, still: true, jit, k: T.k }, lk, [0, T.row, tile.w, rows]);
            if (T.k > 0) g.disable(g.BLEND);
            T.row += rows;
            if (T.row >= tile.h) { T.row = 0; T.k++; }
            C.sub = (T.k + T.row / tile.h) / (T.K + 1);
            if (T.k >= T.K) T.st = 'post';
            return false;
        }
        drawPost(T.tg, tile.w, tile.h, null, 0, 0, 0, lk, ct, [tile.gx, tile.gy, P.W, P.H]);
        T.st = 'read';
        return true;
    }
    // Messung (Tests): GPU-Zeit eines Bewegungsbilds (Skala s) bzw. eines Ruhebild-Durchgangs in voller Auflösung, Median aus n
    function bench(s, still, n, lv) {
        const g = gl(), ext = g.getExtension('EXT_disjoint_timer_query_webgl2');
        if (!ext || ready() !== true) return Promise.resolve(null);
        const lk = look(), cw = canvas.width, ch = canvas.height;
        const w = Math.round(cw * s), h = Math.round(ch * s);
        const tg = still ? ensure('acc', cw, ch) : ensure('mot', Math.round(cw * tier().sMax) + 2, Math.round(ch * tier().sMax) + 2);
        const qs = [];
        for (let i = 0; i < (n || 5); i++) {
            const q = g.createQuery(); g.beginQuery(ext.TIME_ELAPSED_EXT, q);
            drawMarch(tg, still ? cw : w, still ? ch : h, { W: still ? cw : w, H: still ? ch : h, still: !!still, k: i, lv }, lk);
            g.endQuery(ext.TIME_ELAPSED_EXT); qs.push(q);
        }
        B.key = '';
        return new Promise((res) => { const poll = () => { if (!qs.every(q => g.getQueryParameter(q, g.QUERY_RESULT_AVAILABLE))) { setTimeout(poll, 20); return; }
            const ms = qs.map(q => g.getQueryParameter(q, g.QUERY_RESULT) / 1e6).sort((a, b) => a - b); qs.forEach(q => g.deleteQuery(q));
            res({ ms: +ms[ms.length >> 1].toFixed(2), w: still ? cw : w, h: still ? ch : h }); }; poll(); });
    }
    // ein Bild ohne Neuberechnung (Überblendung, Screenshot des Bildschirms): POST aus dem letzten Stand
    function redraw() { lastPost = ''; present(performance.now(), false); }
    return {
        B, G, V, update, present, redraw, bench, startFly, flyUpdate, flySteer, flyStopped, canFly, stateString, applyState, applyLegacy, tourTo, capTile,
        goHome, keyOrbit, keyZoom,
        capK: () => Math.max(8, tier().K),
        // 7.6 Messung: Rechenzeit eines vollen Bewegungsbilds (beste Sprosse) in ms – n Bilder, mit readPixels abgewartet (unabhängig
        // von Bildtakt und Regler); js = Prozessorzeit der Blicktiefen-Messung je Bild
        bench(n, w, h) {
            if (ready() !== true) return null;
            const g = gl(), tr = tier(), q = ensure('acc', w, h), px = new Float32Array(4), lk = look(), out = [];
            const one = () => { const t = performance.now(); drawMarch(q, w, h, { W: w, H: h, still: false, lv: ladder(tr)[0], stride: 1, off: [0, 0], jit: [0, 0], k: 0 }, lk, null);
                g.bindFramebuffer(g.FRAMEBUFFER, q.fbo); g.readPixels(0, 0, 1, 1, g.RGBA, g.FLOAT, px); g.bindFramebuffer(g.FRAMEBUFFER, null); return performance.now() - t; };
            one(); for (let i = 0; i < n; i++) out.push(one());
            out.sort((x, y) => x - y);
            const t0 = performance.now(); for (let i = 0; i < 60; i++) { HZ.key = ''; if (TAG) haze(0.016); }
            invalidate();
            return { ms: +out[n >> 1].toFixed(2), min: +out[0].toFixed(2), js: +((performance.now() - t0) / 60).toFixed(3) };
        },
        hazeInfo: () => ({ v: HZ.v, n: HZ.r.filter(x => x > 0).length, t: HZ.r.filter(x => x > 0).map(x => +x.toPrecision(3)), lit: HZ.l.reduce((x, y) => x + y, 0), d: B.dSurf }),
        hold(v) { B.hold = !!v; }, flyMode, setFlyMode, flyDbg: () => F.du && { free: F.du.free.map(r => r && [+r.f.toPrecision(3), r.hit, +r.voidK.toFixed(2), +(r.sc || 0).toPrecision(3)]), tgt: F.du.tgt, fw: camBasis(true).fw, L: F.du.L, med: F.du.med, ahead: F.du.ahead, voids: F.du.st.voids || 0, dead: F.du.st.dead, sp: ctx.FLY.sp, spK: F.spK, d: deJS(B.pos, params()), pos: B.pos }, flyStat: () => { const st0 = F.mode === 'durch' && F.du ? F.du.st : F.st; if (st0 && st0.gAge) glideEnd(st0); return F.mode === 'durch' && F.du ? Object.assign({ mode: 'durch', glide: F.du.glide, L: F.du.L, trail: F.du.trail.length }, F.du.st) : Object.assign({ mode: 'tauch', glide: !!F.glideT }, F.st || {}); }, mem: () => Object.values(T).reduce((m, x) => m + (x ? x.w * x.h * 8 * x.tex.length : 0), 0), paceLog: () => PACE.log, taau: () => ({ on: SCHARF && taauReady(), ok: H.ok, seeds: H.seeds || 0, band: H.band ? H.band.n : 0, fail: H.fail, taau: TAAU, idx: PACE.idx, nInt: B.nInt || 0 }), flyInfo: () => ({ T: F.T, Tg: F.Tg, glide: F.glide, trail: F.trail.length, revStuck: F.revStuck || 0, simT: F.simT || 0, spK: F.spK === undefined ? 1 : F.spK }), moving, home, invalidate, reset, ready, pick, camBasis, rayAt, pivotNow, flyToPoint, setPos, orbit,
        params, iterFor, minDist, zoomToward,
        info: () => Object.assign({ ok: B.ok, why: B.why, zoom: B.zoom, dSurf: B.dSurf, iter: iterFor(B.zoom), limit: B.limit, anchor: !!ANC && B.zoom >= 60,
                                    nMot: B.nMot || 0, nInt: B.nInt || 0, flyD: F.T ? V.len(V.sub(B.pos, F.T)) : null }, B.info),
        link() { ({ R, S, HP, look, toast, t, emit, canvas } = ctx); Z0 = deJS(HOME.pos, { kind: 0, power: 8, julia: false, jc: [0, 0, 0], iter: 10 }); },
        setBoxS(v) { B.boxS = v; setHome(); invalidate(); },
        kindOf,
    };
} };
})(typeof self !== 'undefined' ? self : globalThis);
