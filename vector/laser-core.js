/* laser-core.js — image → laser-ready vectors (SVG + DXF R12)
 * No dependencies, no network. Works in browser (window.LaserCore) and Node (module.exports).
 * Pipeline: grayscale → (blur) → threshold (Otsu or manual) → boundary loops
 *           → drop specks → simplify (Douglas–Peucker) → smooth (Chaikin)
 *           → nesting depth → layers (CUT red / ENGRAVE black) → SVG / DXF.
 */
(function (root) {
  'use strict';

  // ---------- 1. pixels ----------
  // rgba: Uint8ClampedArray (w*h*4). Transparent pixels count as white (background).
  function toGray(rgba, w, h) {
    var g = new Uint8Array(w * h);
    for (var i = 0, p = 0; i < w * h; i++, p += 4) {
      var a = rgba[p + 3] / 255;
      var lum = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
      g[i] = Math.round(lum * a + 255 * (1 - a));
    }
    return g;
  }

  function boxBlur(g, w, h, r) {
    if (!r) return g;
    var tmp = new Float32Array(w * h), out = new Uint8Array(w * h), x, y, k, s, n;
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      s = 0; n = 0;
      for (k = -r; k <= r; k++) { var xx = x + k; if (xx >= 0 && xx < w) { s += g[y * w + xx]; n++; } }
      tmp[y * w + x] = s / n;
    }
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      s = 0; n = 0;
      for (k = -r; k <= r; k++) { var yy = y + k; if (yy >= 0 && yy < h) { s += tmp[yy * w + x]; n++; } }
      out[y * w + x] = Math.round(s / n);
    }
    return out;
  }

  function otsu(g) {
    var hist = new Array(256).fill(0), i, total = g.length;
    for (i = 0; i < total; i++) hist[g[i]]++;
    var sum = 0; for (i = 0; i < 256; i++) sum += i * hist[i];
    var sumB = 0, wB = 0, best = 0, th = 128;
    for (i = 0; i < 256; i++) {
      wB += hist[i]; if (!wB) continue;
      var wF = total - wB; if (!wF) break;
      sumB += i * hist[i];
      var mB = sumB / wB, mF = (sum - sumB) / wF;
      var v = wB * wF * (mB - mF) * (mB - mF);
      if (v > best) { best = v; th = i; }
    }
    return th;
  }

  // foreground = dark pixels (<= threshold), unless invert
  function binarize(g, threshold, invert) {
    var b = new Uint8Array(g.length);
    for (var i = 0; i < g.length; i++) { var on = g[i] <= threshold; b[i] = (invert ? !on : on) ? 1 : 0; }
    return b;
  }

  // ---------- 2. boundary loops (pixel-edge tracing, foreground kept on one side) ----------
  function traceLoops(bin, w, h) {
    var W1 = w + 1;
    var fg = function (x, y) { return x >= 0 && y >= 0 && x < w && y < h && bin[y * w + x] === 1; };
    var ex = [], ey = [], tx = [], ty = [];
    var out = new Map(); // vertex key -> [edge ids]
    function add(x0, y0, x1, y1) {
      var id = ex.length; ex.push(x0); ey.push(y0); tx.push(x1); ty.push(y1);
      var k = y0 * W1 + x0, l = out.get(k); if (l) l.push(id); else out.set(k, [id]);
    }
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
      if (!bin[y * w + x]) continue;
      if (!fg(x, y - 1)) add(x, y, x + 1, y);
      if (!fg(x + 1, y)) add(x + 1, y, x + 1, y + 1);
      if (!fg(x, y + 1)) add(x + 1, y + 1, x, y + 1);
      if (!fg(x - 1, y)) add(x, y + 1, x, y);
    }
    var used = new Uint8Array(ex.length), loops = [];
    for (var s = 0; s < ex.length; s++) {
      if (used[s]) continue;
      var pts = [], e = s;
      while (true) {
        used[e] = 1; pts.push([ex[e], ey[e]]);
        var cand = out.get(ty[e] * W1 + tx[e]), next = -1;
        if (cand) {
          var dx = tx[e] - ex[e], dy = ty[e] - ey[e];
          for (var c = 0; c < cand.length; c++) {
            var f = cand[c]; if (used[f] && f !== s) continue;
            if (f === s) { if (next < 0) next = f; continue; }
            var cx = tx[f] - ex[f], cy = ty[f] - ey[f];
            var cross = dx * cy - dy * cx;
            if (next < 0 || next === s || cross > 0) next = f; // prefer right turn at saddles
          }
        }
        if (next < 0 || next === s) break;
        e = next;
      }
      if (pts.length >= 4) loops.push(removeCollinear(pts));
    }
    return loops;
  }

  function removeCollinear(p) {
    var n = p.length, r = [];
    for (var i = 0; i < n; i++) {
      var a = p[(i - 1 + n) % n], b = p[i], c = p[(i + 1) % n];
      if ((b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]) !== 0) r.push(b);
    }
    return r.length >= 3 ? r : p;
  }

  function area(p) { var s = 0; for (var i = 0, n = p.length; i < n; i++) { var a = p[i], b = p[(i + 1) % n]; s += a[0] * b[1] - b[0] * a[1]; } return s / 2; }

  // ---------- 3. simplify + smooth ----------
  function dp(pts, tol) {
    if (pts.length < 3) return pts.slice();
    var keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
    var stack = [[0, pts.length - 1]];
    while (stack.length) {
      var seg = stack.pop(), a = pts[seg[0]], b = pts[seg[1]], idx = -1, dmax = 0;
      var vx = b[0] - a[0], vy = b[1] - a[1], len = Math.hypot(vx, vy) || 1e-9;
      for (var i = seg[0] + 1; i < seg[1]; i++) {
        var d = Math.abs(vx * (a[1] - pts[i][1]) - (a[0] - pts[i][0]) * vy) / len;
        if (d > dmax) { dmax = d; idx = i; }
      }
      if (dmax > tol && idx > 0) { keep[idx] = 1; stack.push([seg[0], idx], [idx, seg[1]]); }
    }
    return pts.filter(function (_, i) { return keep[i]; });
  }
  function simplifyClosed(loop, tol) {
    if (tol <= 0 || loop.length < 8) return loop.slice();
    var far = 0, d = -1;
    for (var i = 1; i < loop.length; i++) { var q = Math.hypot(loop[i][0] - loop[0][0], loop[i][1] - loop[0][1]); if (q > d) { d = q; far = i; } }
    var A = dp(loop.slice(0, far + 1), tol), B = dp(loop.slice(far).concat([loop[0]]), tol);
    var r = A.slice(0, -1).concat(B.slice(0, -1));
    return r.length >= 3 ? r : loop.slice();
  }
  // Corner-aware Chaikin: vertices turning more than cornerDeg stay sharp.
  function chaikin(loop, iters, cornerDeg) {
    var lim = (cornerDeg == null ? 55 : cornerDeg) * Math.PI / 180;
    var n = loop.length, p = [], i;
    for (i = 0; i < n; i++) {
      var a = loop[(i - 1 + n) % n], b = loop[i], c = loop[(i + 1) % n];
      var t = Math.abs(Math.atan2((b[0]-a[0])*(c[1]-b[1]) - (b[1]-a[1])*(c[0]-b[0]), (b[0]-a[0])*(c[0]-b[0]) + (b[1]-a[1])*(c[1]-b[1])));
      p.push({ x: b[0], y: b[1], c: t > lim });
    }
    for (var k = 0; k < iters; k++) {
      var q = []; n = p.length;
      for (i = 0; i < n; i++) {
        var P = p[i], A = p[(i - 1 + n) % n], C = p[(i + 1) % n];
        if (P.c) { q.push(P); continue; }
        q.push({ x: 0.75 * P.x + 0.25 * A.x, y: 0.75 * P.y + 0.25 * A.y, c: false },
               { x: 0.75 * P.x + 0.25 * C.x, y: 0.75 * P.y + 0.25 * C.y, c: false });
      }
      p = q;
    }
    return p.map(function (o) { return [o.x, o.y]; });
  }

  function pointInPoly(pt, poly) {
    var x = pt[0], y = pt[1], inside = false;
    for (var i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      var xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  // ---------- 4. main ----------
  /* opts: { threshold: 'auto'|0..255, invert, blur (0..3 px), widthMm,
   *         minSpeckMm2, simplify (px tol, default 0.8), smooth (0..3 iters),
   *         cornerDeg (corners sharper than this stay sharp, default 55),
 *         mode: 'cut'|'engrave'|'both' }
   */
  function process(rgba, w, h, opts) {
    opts = opts || {};
    var gray = boxBlur(toGray(rgba, w, h), w, h, opts.blur | 0);
    var th = (opts.threshold === undefined || opts.threshold === 'auto') ? otsu(gray) : +opts.threshold;
    var bin = binarize(gray, th, !!opts.invert);
    var raw = traceLoops(bin, w, h);
    var mmPerPx = (opts.widthMm || 100) / w;
    var minPx2 = (opts.minSpeckMm2 == null ? 0.5 : opts.minSpeckMm2) / (mmPerPx * mmPerPx);
    var tol = opts.simplify == null ? 0.8 : opts.simplify;
    var sm = opts.smooth == null ? 2 : opts.smooth;

    var loops = [];
    raw.forEach(function (l) {
      var a = area(l); if (Math.abs(a) < minPx2) return;
      var s = chaikin(simplifyClosed(l, tol), sm, opts.cornerDeg);
      if (sm > 0) s = simplifyClosed(s, 0.08);
      loops.push({ pts: s, absArea: Math.abs(a), hole: a < 0 });
    });
    // nesting depth (outer silhouettes have depth 0)
    loops.sort(function (a, b) { return b.absArea - a.absArea; });
    for (var i = 0; i < loops.length; i++) {
      var d = 0, probe = loops[i].pts[0];
      for (var j = 0; j < i; j++) if (pointInPoly(probe, loops[j].pts)) d++;
      loops[i].depth = d;
    }
    var mode = opts.mode || 'cut', paths = [];
    loops.forEach(function (L) {
      var mm = L.pts.map(function (p) { return [p[0] * mmPerPx, p[1] * mmPerPx]; });
      if (mode === 'cut') paths.push({ layer: 'CUT', pts: mm });
      else if (mode === 'engrave') paths.push({ layer: 'ENGRAVE', pts: mm });
      else { paths.push({ layer: 'ENGRAVE', pts: mm }); if (L.depth === 0) paths.push({ layer: 'CUT', pts: mm }); }
    });
    var stats = { threshold: th, loops: loops.length, cut: 0, engrave: 0, points: 0,
      widthMm: +(w * mmPerPx).toFixed(2), heightMm: +(h * mmPerPx).toFixed(2) };
    paths.forEach(function (p) { stats.points += p.pts.length; if (p.layer === 'CUT') stats.cut++; else stats.engrave++; });
    return { paths: paths, widthMm: w * mmPerPx, heightMm: h * mmPerPx, stats: stats, binary: bin };
  }

  // ---------- 5. export ----------
  var COLORS = { CUT: '#FF0000', ENGRAVE: '#000000' };
  function f(n) { return (Math.round(n * 1000) / 1000).toString(); }

  function toSVG(res) {
    var W = f(res.widthMm), H = f(res.heightMm);
    var eng = res.paths.filter(function (p) { return p.layer === 'ENGRAVE'; });
    var cut = res.paths.filter(function (p) { return p.layer === 'CUT'; });
    function d(list) { return list.map(function (p) { return 'M' + p.pts.map(function (q) { return f(q[0]) + ' ' + f(q[1]); }).join('L') + 'Z'; }).join(''); }
    var s = '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="' + W + 'mm" height="' + H + 'mm" viewBox="0 0 ' + W + ' ' + H + '">\n';
    if (eng.length) s += '<g id="ENGRAVE"><path fill="#000000" fill-rule="evenodd" stroke="none" d="' + d(eng) + '"/></g>\n';
    if (cut.length) s += '<g id="CUT"><path fill="none" stroke="#FF0000" stroke-width="0.1" d="' + d(cut) + '"/></g>\n';
    return s + '</svg>\n';
  }

  // DXF R12 (AC1009): closed POLYLINEs only, mm, Y flipped (DXF Y goes up).
  // Layer CUT = ACI 1 (red); ENGRAVE = ACI 7 (black/white).
  function toDXF(res) {
    var H = res.heightMm, o = [];
    function g(code, val) { o.push(String(code), String(val)); }
    g(0, 'SECTION'); g(2, 'HEADER');
    g(9, '$ACADVER'); g(1, 'AC1009');
    g(9, '$INSUNITS'); g(70, 4);
    g(9, '$EXTMIN'); g(10, 0); g(20, 0); g(30, 0);
    g(9, '$EXTMAX'); g(10, f(res.widthMm)); g(20, f(H)); g(30, 0);
    g(0, 'ENDSEC');
    g(0, 'SECTION'); g(2, 'TABLES');
    g(0, 'TABLE'); g(2, 'LAYER'); g(70, 2);
    [['CUT', 1], ['ENGRAVE', 7]].forEach(function (L) { g(0, 'LAYER'); g(2, L[0]); g(70, 0); g(62, L[1]); g(6, 'CONTINUOUS'); });
    g(0, 'ENDTAB'); g(0, 'ENDSEC');
    g(0, 'SECTION'); g(2, 'ENTITIES');
    res.paths.forEach(function (p) {
      var col = p.layer === 'CUT' ? 1 : 7;
      g(0, 'POLYLINE'); g(8, p.layer); g(62, col); g(66, 1); g(10, 0); g(20, 0); g(30, 0); g(70, 1);
      p.pts.forEach(function (q) { g(0, 'VERTEX'); g(8, p.layer); g(62, col); g(10, f(q[0])); g(20, f(H - q[1])); g(30, 0); });
      g(0, 'SEQEND'); g(8, p.layer);
    });
    g(0, 'ENDSEC'); g(0, 'EOF');
    return o.join('\r\n') + '\r\n';
  }

  var api = { process: process, toSVG: toSVG, toDXF: toDXF, otsu: otsu, toGray: toGray, COLORS: COLORS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.LaserCore = api;
})(typeof window !== 'undefined' ? window : this);
