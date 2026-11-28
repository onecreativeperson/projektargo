/* Hotlap – čítanie výsledkovej listiny priamo v zariadení, bez servera a bez poplatkov.
   Modely PP-OCRv4 (PaddleOCR, Apache 2.0) bežia cez onnxruntime-web (MIT).
   Postup: nájsť riadky textu (detekcia) -> prečítať ich (rozpoznanie) -> z polôh poskladať kolá.
   Výsledok má rovnaký tvar ako odpoveď servera: {date, drivers:[{name,kart,bestMs,avgMs,laps,unsure}]}. */

const DET_MEAN = [0.485, 0.456, 0.406], DET_STD = [0.229, 0.224, 0.225];
const DET_LIMIT = 736, DET_THRESH = 0.3, DET_BOX_THRESH = 0.5, DET_UNCLIP = 1.6, MAX_BOXES = 1000;
const REC_H = 48, REC_BATCH = 6;

/* ---------- načítanie modelov ---------- */
// load(name, onBytes) vráti ArrayBuffer (modely) alebo text (zoznam znakov)
export async function createReader(ort, load) {
  ort.env.wasm.numThreads = 1;                       // bez izolácie stránky viac vlákien aj tak nejde
  const [detBuf, recBuf, keys] = await Promise.all([load('det.onnx'), load('rec.onnx'), load('keys.txt')]);
  const opt = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
  const det = await ort.InferenceSession.create(new Uint8Array(detBuf), opt);
  const rec = await ort.InferenceSession.create(new Uint8Array(recBuf), opt);
  const lines = String(keys).split('\n').map(l => l.replace(/\r$/, ''));
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const chars = ['blank', ...lines, ' '];
  return { ort, det, rec, chars };
}

/* ---------- obraz ---------- */
// bilineárne vzorkovanie ako cv2.INTER_LINEAR; vráti [r,g,b] v bode zdroja
function sampler(img) {
  const { data, width: W, height: H } = img;
  return (sx, sy, out) => {
    if (sx < 0) sx = 0; if (sy < 0) sy = 0;
    if (sx > W - 1) sx = W - 1; if (sy > H - 1) sy = H - 1;
    const x0 = Math.floor(sx), y0 = Math.floor(sy), x1 = Math.min(x0 + 1, W - 1), y1 = Math.min(y0 + 1, H - 1);
    const fx = sx - x0, fy = sy - y0;
    const i00 = (y0 * W + x0) * 4, i01 = (y0 * W + x1) * 4, i10 = (y1 * W + x0) * 4, i11 = (y1 * W + x1) * 4;
    for (let c = 0; c < 3; c++) {
      const a = data[i00 + c] + (data[i01 + c] - data[i00 + c]) * fx;
      const b = data[i10 + c] + (data[i11 + c] - data[i10 + c]) * fx;
      out[c] = a + (b - a) * fy;
    }
    return out;
  };
}

/* ---------- detekcia riadkov textu ---------- */
function detSize(w, h) {
  let r = 1;
  if (Math.min(w, h) < DET_LIMIT) r = DET_LIMIT / Math.min(w, h);
  const rw = Math.max(32, Math.round(Math.floor(w * r) / 32) * 32);
  const rh = Math.max(32, Math.round(Math.floor(h * r) / 32) * 32);
  return [rw, rh];
}

async function detect(rd, img) {
  const { ort, det } = rd, W = img.width, H = img.height;
  const [dw, dh] = detSize(W, H), sx = W / dw, sy = H / dh, n = dw * dh;
  const t = new Float32Array(3 * n), at = sampler(img), px = [0, 0, 0];
  for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) {
    at((x + 0.5) * sx - 0.5, (y + 0.5) * sy - 0.5, px);
    const i = y * dw + x;                             // poradie kanálov B, G, R ako v PaddleOCR
    t[i] = (px[2] / 255 - DET_MEAN[0]) / DET_STD[0];
    t[n + i] = (px[1] / 255 - DET_MEAN[1]) / DET_STD[1];
    t[2 * n + i] = (px[0] / 255 - DET_MEAN[2]) / DET_STD[2];
  }
  const out = await det.run({ [det.inputNames[0]]: new ort.Tensor('float32', t, [1, 3, dh, dw]) });
  const pred = out[det.outputNames[0]].data;
  // binárna mapa + rozšírenie 2x2 (ako use_dilation v PaddleOCR)
  const bin = new Uint8Array(n);
  for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) {
    const i = y * dw + x;
    bin[i] = (pred[i] > DET_THRESH || (x > 0 && pred[i - 1] > DET_THRESH) ||
      (y > 0 && (pred[i - dw] > DET_THRESH || (x > 0 && pred[i - dw - 1] > DET_THRESH)))) ? 1 : 0;
  }
  // spojené oblasti (8-susednosť) -> obdĺžniky
  const seen = new Uint8Array(n), stack = new Int32Array(n), boxes = [], angles = [];
  for (let s = 0; s < n && boxes.length < MAX_BOXES; s++) {
    if (!bin[s] || seen[s]) continue;
    let top = 0, x0 = dw, y0 = dh, x1 = -1, y1 = -1, m0 = 0, mx = 0, my = 0, mxx = 0, myy = 0, mxy = 0;
    stack[top++] = s; seen[s] = 1;
    while (top) {
      const p = stack[--top], py = (p / dw) | 0, pxx = p - py * dw;
      if (pxx < x0) x0 = pxx; if (pxx > x1) x1 = pxx; if (py < y0) y0 = py; if (py > y1) y1 = py;
      m0++; mx += pxx; my += py; mxx += pxx * pxx; myy += py * py; mxy += pxx * py;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = py + dy; if (ny < 0 || ny >= dh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = pxx + dx; if (nx < 0 || nx >= dw) continue;
          const q = ny * dw + nx; if (bin[q] && !seen[q]) { seen[q] = 1; stack[top++] = q; }
        }
      }
    }
    const bw = x1 - x0, bh = y1 - y0;
    if (Math.min(bw, bh) < 3) continue;
    if (bw > bh * 2.5 && m0 > 30) {               // sklon dlhých riadkov textu
      const cx = mx / m0, cy = my / m0, u20 = mxx / m0 - cx * cx, u02 = myy / m0 - cy * cy, u11 = mxy / m0 - cx * cy;
      angles.push(0.5 * Math.atan2(2 * u11, u20 - u02) * 180 / Math.PI);
    }
    let sum = 0; for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) sum += pred[y * dw + x];
    if (sum / ((bw + 1) * (bh + 1)) < DET_BOX_THRESH) continue;
    const d = (bw * bh * DET_UNCLIP) / (2 * (bw + bh));  // rozšírenie ako pyclipper unclip
    const ex0 = x0 - d, ey0 = y0 - d, ex1 = x1 + d, ey1 = y1 + d;
    if (Math.min(ex1 - ex0, ey1 - ey0) < 5) continue;
    const bx0 = Math.max(0, Math.round(ex0 * sx)), by0 = Math.max(0, Math.round(ey0 * sy));
    const bx1 = Math.min(W, Math.round(ex1 * sx)), by1 = Math.min(H, Math.round(ey1 * sy));
    if (bx1 - bx0 > 3 && by1 - by0 > 3) boxes.push({ x0: bx0, y0: by0, x1: bx1, y1: by1 });
  }
  boxes.angle = angles.length >= 5 ? median(angles) : 0;
  return boxes;
}

/* otočenie obrázka o uhol (stupne), plátno sa zväčší, okraj biely */
export function rotate(img, deg) {
  const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), W = img.width, H = img.height;
  const nw = Math.ceil(Math.abs(W * c) + Math.abs(H * s)), nh = Math.ceil(Math.abs(W * s) + Math.abs(H * c));
  const out = new Uint8ClampedArray(nw * nh * 4).fill(255), at = sampler(img), px = [0, 0, 0];
  const cx = W / 2, cy = H / 2, ncx = nw / 2, ncy = nh / 2;
  for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) {
    const dx = x - ncx, dy = y - ncy, sx = c * dx - s * dy + cx, sy = s * dx + c * dy + cy;
    if (sx < -0.5 || sy < -0.5 || sx > W - 0.5 || sy > H - 0.5) continue;
    at(sx, sy, px); const i = (y * nw + x) * 4; out[i] = px[0]; out[i + 1] = px[1]; out[i + 2] = px[2];
  }
  return { data: out, width: nw, height: nh };
}

/* ---------- rozpoznanie textu v obdĺžnikoch ---------- */
async function recognize(rd, img, boxes) {
  const { ort, rec, chars } = rd, res = new Array(boxes.length);
  const order = boxes.map((b, i) => i).filter(i => (boxes[i].y1 - boxes[i].y0) / (boxes[i].x1 - boxes[i].x0) < 1.5)
    .sort((a, b) => ratio(boxes[a]) - ratio(boxes[b]));
  const at = sampler(img), px = [0, 0, 0];
  for (let s = 0; s < order.length; s += REC_BATCH) {
    const part = order.slice(s, s + REC_BATCH);
    const maxR = Math.max(...part.map(i => ratio(boxes[i])));
    const tw = Math.max(1, Math.floor(REC_H * maxR)), plane = REC_H * tw;
    const t = new Float32Array(part.length * 3 * plane);   // výplň 0 ako v PaddleOCR
    part.forEach((bi, k) => {
      const b = boxes[bi], bw = b.x1 - b.x0, bh = b.y1 - b.y0;
      const rw = Math.max(1, Math.min(tw, Math.ceil(REC_H * bw / bh)));
      const kx = bw / rw, ky = bh / REC_H, base = k * 3 * plane;
      for (let y = 0; y < REC_H; y++) for (let x = 0; x < rw; x++) {
        at(b.x0 + (x + 0.5) * kx - 0.5, b.y0 + (y + 0.5) * ky - 0.5, px);
        const i = y * tw + x;
        t[base + i] = (px[2] / 255 - 0.5) / 0.5;
        t[base + plane + i] = (px[1] / 255 - 0.5) / 0.5;
        t[base + 2 * plane + i] = (px[0] / 255 - 0.5) / 0.5;
      }
    });
    const out = await rec.run({ [rec.inputNames[0]]: new ort.Tensor('float32', t, [part.length, 3, REC_H, tw]) });
    const o = out[rec.outputNames[0]], [, T, C] = o.dims, p = o.data;
    part.forEach((bi, k) => {
      let txt = '', prev = -1, conf = 0, cnt = 0;
      for (let ti = 0; ti < T; ti++) {
        let best = 0, bv = -1, off = (k * T + ti) * C;
        for (let c = 0; c < C; c++) { const v = p[off + c]; if (v > bv) { bv = v; best = c; } }
        if (best !== 0 && best !== prev) { txt += chars[best] || ''; conf += bv; cnt++; }
        prev = best;
      }
      res[bi] = { ...boxes[bi], text: txt, score: cnt ? conf / cnt : 0 };
    });
  }
  return res.filter(Boolean);
}
const ratio = b => (b.x1 - b.x0) / Math.max(1, b.y1 - b.y0);

/* ---------- celé čítanie ---------- */
export async function readSheet(rd, img) {
  const t0 = Date.now(); let boxes = await detect(rd, img);
  if (Math.abs(boxes.angle) > 4 && Math.abs(boxes.angle) < 20) { img = rotate(img, boxes.angle); boxes = await detect(rd, img); }
  const t1 = Date.now(); const items = await recognize(rd, img, boxes);
  const t2 = Date.now();
  return { items, sheet: parseSheet(items, img.width, img.height), ms: { det: t1 - t0, rec: t2 - t1, boxes: boxes.length } };
}

/* ---------- z textov a polôh poskladať jazdcov a kolá ---------- */
export function timeMs(s) {
  if (typeof s !== 'string') return null;
  s = s.trim().replace(/\s+/g, '').replace(/,/g, '.');
  let ms = null, m;
  if ((m = s.match(/^(\d{1,2})[:.](\d{2})\.(\d{1,3})$/)) && +m[2] < 60) ms = (+m[1] * 60 + +m[2]) * 1000 + Math.round(+('0.' + m[3]) * 1000);
  else if ((m = s.match(/^(\d{1,3})\.(\d{3})$/))) ms = +m[1] * 1000 + +m[2];
  else if ((m = s.match(/^(\d{2})(\d{3})$/))) ms = +m[1] * 1000 + +m[2];   // bodka sa niekedy neprečíta
  return ms !== null && ms >= 8000 && ms <= 600000 ? ms : null;
}

export function parseSheet(items, W, H) {
  const it = items.map(o => ({ ...o, cx: (o.x0 + o.x1) / 2, cy: (o.y0 + o.y1) / 2, h: o.y1 - o.y0 }));
  const rowH = median(it.map(o => o.h)) || 20;
  const times = it.filter(o => timeMs(o.text) !== null).map(o => ({ ...o, ms: timeMs(o.text) }));
  // čas s popisom vľavo v tom istom riadku (Best lap 36.165, Priemer ...) je údaj z hlavičky, nie kolo
  const LAB = /best|najlep|nejlep|medium|average|avg|priem|prům|prum|total|celk|gap|diff|rozdiel/i;
  const labeled = t => it.some(o => o !== t && LAB.test(o.text) && Math.abs(o.cy - t.cy) <= rowH * 0.6 && o.x1 <= t.x0 + 5);
  // stĺpce časov podľa ľavého okraja
  const tol = Math.max(20, W * 0.045), cols = [];
  for (const t of times.filter(t => !labeled(t)).sort((a, b) => a.x0 - b.x0)) {
    const c = cols.find(c => Math.abs(c.x - t.x0) <= tol);
    if (c) { c.items.push(t); c.x = (c.x * (c.items.length - 1) + t.x0) / c.items.length; } else cols.push({ x: t.x0, items: [t] });
  }
  const drivers = cols.filter(c => c.items.length >= 3).sort((a, b) => a.x - b.x).slice(0, 12).map(c => {
    const col = c.items.sort((a, b) => a.cy - b.cy);
    const top = col[0].cy;
    // chýbajúce riadky: medzera medzi časmi väčšia ako bežný rozostup riadkov
    const gaps = []; for (let i = 1; i < col.length; i++) gaps.push(col[i].cy - col[i - 1].cy);
    const step = median(gaps) || rowH;
    const laps = [], unsure = [];
    let n = 0;
    col.forEach((o, i) => {
      if (i > 0) { const miss = Math.round((o.cy - col[i - 1].cy) / step) - 1; for (let k = 0; k < miss && k < 20; k++) unsure.push(++n); }
      laps.push(o.ms); n++;
    });
    return { x: c.x, top, laps, unsure };
  });
  // hlavička: najlepší čas, priemer, motokára, meno, dátum
  const inCols = new Set(drivers.length ? cols.filter(c => c.items.length >= 3).flatMap(c => c.items) : []);
  const top0 = drivers.length ? Math.min(...drivers.map(d => d.top)) : H;
  const head = times.filter(t => !inCols.has(t) && t.cy < top0);
  const labelValue = (lab) => {
    if (!lab) return null;
    const own = timeMs((lab.text.match(/\d[\d.,:]*\d/) || [''])[0]);
    if (own !== null) return own;
    const below = head.filter(t => t.cy > lab.cy && t.cy - lab.cy <= rowH * 2.2 && t.x1 > lab.x0 - rowH * 0.5 && t.x0 < lab.x1 + rowH * 0.5)
      .sort((a, b) => a.cy - b.cy)[0];
    if (below) return below.ms;
    const right = head.filter(t => t.x0 >= lab.x1 - 2 && Math.abs(t.cy - lab.cy) <= rowH * 0.5).sort((a, b) => a.x0 - b.x0)[0];
    return right ? right.ms : null;
  };
  const closest = (target, skip) => {
    const c = head.filter(t => t.ms !== skip).map(t => ({ ms: t.ms, d: Math.abs(t.ms - target) })).sort((a, b) => a.d - b.d)[0];
    return c && c.d <= 400 ? c.ms : null;
  };
  const lab = re => it.filter(o => re.test(o.text));
  const bestL = lab(/best|najlep|nejlep/i)[0], avgL = lab(/medium|average|avg|priem|prům|prum/i)[0];
  const kartL = lab(/kart|motok/i)[0];
  let kart = '';
  if (kartL) {
    const own = (kartL.text.match(/(\d{1,3})\s*$/) || [])[1];
    const r = it.filter(o => o !== kartL && /^\d{1,3}$/.test(o.text.trim()) && o.x0 >= kartL.x0 && Math.abs(o.cy - kartL.cy) <= rowH * 0.8)
      .sort((a, b) => a.x0 - b.x0)[0];
    kart = own || (r ? r.text.trim() : '');
  }
  let date = null;
  for (const o of it) {
    let m = o.text.match(/(\d{1,2})[./:-](\d{1,2})[./:-](20\d{2})/), y, mo, d;
    if (m) { d = +m[1]; mo = +m[2]; y = +m[3]; } else if ((m = o.text.match(/(20\d{2})-(\d{2})-(\d{2})/))) { y = +m[1]; mo = +m[2]; d = +m[3]; }
    if (m && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) { date = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`; break; }
  }
  const one = drivers.length === 1;
  let bestMs = null, avgMs = null;
  if (one && drivers[0].laps.length) {
    const L = drivers[0].laps, mn = Math.min(...L), mean = L.reduce((a, b) => a + b, 0) / L.length;
    bestMs = labelValue(bestL); if (bestMs === null) bestMs = closest(mn);
    avgMs = labelValue(avgL); if (avgMs === null) avgMs = closest(mean, bestMs);
  }
  return {
    date,
    drivers: drivers.map(d => ({
      name: '', kart: one ? kart : '',
      bestMs: one ? bestMs : null,
      avgMs: one ? avgMs : null,
      laps: d.laps, unsure: d.unsure,
    })),
  };
}
function median(a) { if (!a.length) return 0; const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; }
