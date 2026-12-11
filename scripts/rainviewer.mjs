// Radar de RainViewer (incluye el radar RMA2 de Ezeiza, a ~25 km del trayecto).
// Baja los cuadros de la última hora, arma un mosaico de 900 x 900 px centrado en el trayecto
// (zoom 7: 1 px ≈ 1 km a esta latitud), decodifica la reflectividad (dBZ) y calcula solo:
// lluvia sobre el trayecto, focos (celdas), su movimiento y cuándo llegarían al trayecto.
// Así la tarea de Claude lee números en vez de adivinar desde una captura de pantalla.
import fs from "node:fs";
import path from "node:path";
import { PNG } from "pngjs";

const Z = 7, TS = 256, W = 900, H = 900;
const CENTER = [-34.73, -58.415];
const ROUTE = [[-34.6355, -58.4372], [-34.73, -58.415], [-34.8286, -58.3925]]; // Chacabuco → Burzaco

const world = (lat, lon) => {
  const n = TS * 2 ** Z, s = Math.sin((lat * Math.PI) / 180);
  return [((lon + 180) / 360) * n, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n];
};
const kmPerPx = (40075.017 * Math.cos((CENTER[0] * Math.PI) / 180)) / (TS * 2 ** Z);
const [CX, CY] = world(...CENTER);
const X0 = Math.round(CX - W / 2), Y0 = Math.round(CY - H / 2);
const toLocal = (lat, lon) => { const [x, y] = world(lat, lon); return [x - X0, y - Y0]; };
const routePx = ROUTE.map(([a, b]) => toLocal(a, b));

// Distancia (km) de un píxel al segmento del trayecto.
function distRoute(px, py) {
  let best = Infinity;
  for (let i = 0; i < routePx.length - 1; i++) {
    const [ax, ay] = routePx[i], [bx, by] = routePx[i + 1];
    const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L));
    best = Math.min(best, Math.hypot(px - ax - t * dx, py - ay - t * dy));
  }
  return best * kmPerPx;
}
const MID = routePx[1];
const bearing = (dx, dy) => ((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360; // 0 = norte
const ROSE = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSO", "SO", "OSO", "O", "ONO", "NO", "NNO"];
const rose = (deg) => ROSE[Math.round(deg / 22.5) % 16];

async function getBuf(url, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": "clima-scooter" } });
      if (r.ok) return Buffer.from(await r.arrayBuffer());
      last = new Error(`HTTP ${r.status}`);
    } catch (e) { last = e; }
    await new Promise((ok) => setTimeout(ok, 2000 * (i + 1)));
  }
  throw last;
}

// Paleta: hex RGBA → dBZ, desde la tabla oficial de RainViewer (columna del esquema usado).
async function loadPalette(col) {
  const csv = (await getBuf("https://www.rainviewer.com/files/rainviewer_api_colors_table.csv")).toString();
  const rows = csv.trim().split(/\r?\n/).slice(1).slice(0, 128); // primer bloque = lluvia
  return rows.map((l) => l.split(",")).map((c) => [Number(c[0]), parseInt(c[col].slice(1, 7), 16), parseInt(c[col].slice(7, 9), 16)])
    .filter(([, , a]) => a > 0).map(([dbz, rgb]) => [dbz, (rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255]);
}

// Arma el mosaico de un cuadro y devuelve dBZ por píxel (NaN = sin eco).
async function frameField(host, framePath, scheme, palette) {
  const field = new Float32Array(W * H).fill(NaN);
  const tx0 = Math.floor(X0 / TS), tx1 = Math.floor((X0 + W - 1) / TS);
  const ty0 = Math.floor(Y0 / TS), ty1 = Math.floor((Y0 + H - 1) / TS);
  for (let tx = tx0; tx <= tx1; tx++) for (let ty = ty0; ty <= ty1; ty++) {
    const png = PNG.sync.read(await getBuf(`${host}${framePath}/${TS}/${Z}/${tx}/${ty}/${scheme}/0_0.png`));
    for (let y = 0; y < TS; y++) for (let x = 0; x < TS; x++) {
      const gx = tx * TS + x - X0, gy = ty * TS + y - Y0;
      if (gx < 0 || gy < 0 || gx >= W || gy >= H) continue;
      const i = (y * TS + x) * 4, a = png.data[i + 3];
      if (a === 0) continue;
      const r = png.data[i], g = png.data[i + 1], b = png.data[i + 2];
      let dbz;
      if (scheme === 0) {
        // blanco y negro: valor = dBZ + 32. Si llega en colores, el esquema 0 no está disponible.
        if (Math.abs(r - g) > 8 || Math.abs(r - b) > 8) throw new Error("el esquema 0 llegó en colores");
        dbz = r - 32;
      }
      else {
        let best = Infinity;
        for (const [d, pr, pg, pb] of palette) {
          const e = (r - pr) ** 2 + (g - pg) ** 2 + (b - pb) ** 2;
          if (e < best) { best = e; dbz = d; }
        }
      }
      if (dbz >= 10) field[gy * W + gx] = dbz; // menos de 10 dBZ suele ser ruido o llovizna imperceptible
    }
  }
  return field;
}

// mm/h aproximados (Marshall-Palmer).
const mmh = (dbz) => Math.round(((10 ** (dbz / 10)) / 200) ** (1 / 1.6) * 10) / 10;

function cells(field, thr = 35) {
  const seen = new Uint8Array(W * H), out = [];
  for (let s = 0; s < W * H; s++) {
    if (seen[s] || !(field[s] >= thr)) continue;
    const stack = [s]; seen[s] = 1;
    let n = 0, sx = 0, sy = 0, max = 0;
    while (stack.length) {
      const p = stack.pop(), x = p % W, y = (p / W) | 0;
      n++; sx += x; sy += y; max = Math.max(max, field[p]);
      for (const q of [p - 1, p + 1, p - W, p + W]) {
        if (q < 0 || q >= W * H || seen[q] || !(field[q] >= thr)) continue;
        if (Math.abs((q % W) - x) > 1) continue;
        seen[q] = 1; stack.push(q);
      }
    }
    if (n < 6) continue; // menos de ~6 km² es ruido
    const cx = sx / n, cy = sy / n;
    out.push({ cx, cy, areaKm2: Math.round(n * kmPerPx ** 2), maxDbz: max });
  }
  return out.sort((a, b) => b.areaKm2 * b.maxDbz - a.areaKm2 * a.maxDbz).slice(0, 15);
}

// Movimiento medio del campo de lluvia: la traslación que mejor superpone el cuadro viejo con el nuevo.
function motion(a, b, minutes) {
  const F = 4, w = W / F, h = H / F, R = 25; // celdas de 4 km, búsqueda ±100 km
  const down = (f) => {
    const o = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let m = 0;
      for (let j = 0; j < F; j++) for (let i = 0; i < F; i++) { const v = f[(y * F + j) * W + x * F + i]; if (v > m) m = v; }
      o[y * w + x] = m >= 20 ? m : 0;
    }
    return o;
  };
  const A = down(a), B = down(b);
  let mass = 0; for (const v of A) mass += v;
  if (mass < 2000) return null; // muy poca lluvia para medir movimiento
  let best = -1, bx = 0, by = 0;
  for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
    let s = 0;
    for (let y = Math.max(0, -dy); y < Math.min(h, h - dy); y++) {
      const ra = y * w, rb = (y + dy) * w + dx;
      for (let x = Math.max(0, -dx); x < Math.min(w, w - dx); x++) { const va = A[ra + x]; if (va) s += va * B[rb + x]; }
    }
    if (s > best) { best = s; bx = dx; by = dy; }
  }
  const km = Math.hypot(bx, by) * F * kmPerPx;
  return { kmh: Math.round((km / minutes) * 60), haciaDeg: Math.round(bearing(bx, by)), hacia: rose(bearing(bx, by)), vx: (bx * F) / minutes, vy: (by * F) / minutes };
}

// Máscara de cobertura de RainViewer: true = sin radar en ese píxel (no es "seco", es "sin datos").
async function coverageMask(host) {
  const mask = new Uint8Array(W * H);
  const tx0 = Math.floor(X0 / TS), tx1 = Math.floor((X0 + W - 1) / TS);
  const ty0 = Math.floor(Y0 / TS), ty1 = Math.floor((Y0 + H - 1) / TS);
  for (let tx = tx0; tx <= tx1; tx++) for (let ty = ty0; ty <= ty1; ty++) {
    const png = PNG.sync.read(await getBuf(`${host}/v2/coverage/0/${TS}/${Z}/${tx}/${ty}/0/0_0.png`));
    for (let y = 0; y < TS; y++) for (let x = 0; x < TS; x++) {
      const gx = tx * TS + x - X0, gy = ty * TS + y - Y0;
      if (gx < 0 || gy < 0 || gx >= W || gy >= H) continue;
      if (png.data[(y * TS + x) * 4 + 3] > 0) mask[gy * W + gx] = 1;
    }
  }
  return mask;
}

function render(field, file, mask) {
  const png = new PNG({ width: W, height: H });
  const col = (d) => d >= 55 ? [255, 0, 200] : d >= 50 ? [230, 20, 20] : d >= 45 ? [255, 110, 0] : d >= 40 ? [255, 190, 0]
    : d >= 35 ? [240, 240, 0] : d >= 30 ? [30, 180, 40] : d >= 25 ? [60, 220, 90] : d >= 20 ? [40, 120, 255] : [110, 170, 255];
  for (let p = 0; p < W * H; p++) {
    const x = p % W, y = (p / W) | 0, i = p * 4, d = field[p];
    let c = mask && mask[p] ? [48, 48, 52] : [22, 30, 38];
    const r = Math.hypot(x - MID[0], y - MID[1]) * kmPerPx;
    if ([50, 100, 200, 300].some((k) => Math.abs(r - k) < 0.8)) c = [90, 105, 120];
    if (!Number.isNaN(d)) c = col(d);
    if (distRoute(x, y) < 2.2) c = [92, 192, 223];
    png.data[i] = c[0]; png.data[i + 1] = c[1]; png.data[i + 2] = c[2]; png.data[i + 3] = 255;
  }
  fs.writeFileSync(file, PNG.sync.write(png));
}

export async function captureRainViewer(OUT, meta) {
  const info = JSON.parse((await getBuf("https://api.rainviewer.com/public/weather-maps.json")).toString());
  const past = (info.radar?.past || []).slice(-7); // última hora, cada 10 min
  if (!past.length) throw new Error("RainViewer no devolvió cuadros");
  let scheme = 0, palette = null, fields = [];
  try { fields.push(await frameField(info.host, past[past.length - 1].path, 0, null)); }
  catch (e) {
    scheme = 2; palette = await loadPalette(3); // columna "Universal Blue"
    meta.rainviewerNota = `esquema 0 no disponible (${String(e).slice(0, 80)}); se usa el 2 con la tabla de colores`;
    fields.push(await frameField(info.host, past[past.length - 1].path, 2, palette));
  }
  for (let k = past.length - 2; k >= 0; k--) fields.unshift(await frameField(info.host, past[k].path, scheme, palette));
  const last = fields[fields.length - 1], first = fields[0];
  const tLast = past[past.length - 1].time, tFirst = past[0].time;
  const mov = motion(first, last, (tLast - tFirst) / 60);
  let mask = null;
  try { mask = await coverageMask(info.host); } catch (e) { meta.rainviewerCobertura = String(e).slice(0, 120); }
  // Sin radar sobre el trayecto, los datos no sirven: se avisa y no se inventan focos.
  if (mask) {
    let n = 0, sin = 0;
    for (let p = 0; p < W * H; p++) if (distRoute(p % W, (p / W) | 0) <= 50) { n++; sin += mask[p]; }
    if (n && sin / n > 0.5) {
      fs.writeFileSync(path.join(OUT, "radar_rainviewer.json"), JSON.stringify({ fuente: "RainViewer", sinCoberturaEnElTrayecto: true,
        nota: "RainViewer no tiene radar sobre Chacabuco–Burzaco: no usar estos datos." }, null, 2));
      render(last, path.join(OUT, "radar_rainviewer.png"), mask);
      throw new Error(`RainViewer no cubre el trayecto (${Math.round((100 * sin) / n)}% sin radar a 50 km)`);
    }
  }

  // Lluvia sobre el trayecto y alrededor (máximo dBZ y % de área con lluvia ≥ 20 dBZ).
  const rings = [5, 25, 50, 100, 200];
  const zone = rings.map((km) => ({ km, max: 0, n: 0, wet: 0 }));
  for (let p = 0; p < W * H; p++) {
    const d = distRoute(p % W, (p / W) | 0), v = last[p];
    for (const z of zone) if (d <= z.km) { z.n++; if (v >= 20) z.wet++; if (v > z.max) z.max = v; }
  }

  const fociList = cells(last).map((c, i) => {
    const dx = c.cx - MID[0], dy = c.cy - MID[1];
    const f = {
      n: i + 1, distKm: Math.round(distRoute(c.cx, c.cy)), rumboDesdeTrayecto: Math.round(bearing(dx, dy)),
      rumbo: rose(bearing(dx, dy)), areaKm2: c.areaKm2, maxDbz: c.maxDbz, mmh: mmh(c.maxDbz),
      intensidad: c.maxDbz >= 50 ? "fuerte" : c.maxDbz >= 42 ? "moderado" : "débil",
      radioKm: Math.round(Math.sqrt(c.areaKm2 / Math.PI)),
      px: [Math.round(c.cx), Math.round(c.cy)],
    };
    // Extrapolación lineal: ¿el borde del foco pasa a menos de 10 km del trayecto en las próximas 6 h? ¿cuándo?
    if (mov && mov.kmh >= 5) {
      for (let m = 0; m <= 360; m += 5) {
        const d = distRoute(c.cx + mov.vx * m, c.cy + mov.vy * m);
        if (d <= 10 + f.radioKm) { f.llegaEnMin = m; f.llegaHoraUTC = new Date((tLast + m * 60) * 1000).toISOString(); break; }
      }
      if (f.llegaEnMin === undefined) f.llega = "no (con el movimiento actual)";
    }
    return f;
  });

  const resumen = {
    fuente: "RainViewer (mosaico de radares)",
    cuadroMasRecienteUTC: new Date(tLast * 1000).toISOString(),
    cuadroMasViejoUTC: new Date(tFirst * 1000).toISOString(),
    esquema: scheme,
    escala: `zoom ${Z}, 1 px = ${kmPerPx.toFixed(2)} km, imagen ${W}x${H} centrada en ${CENTER.join(",")}`,
    trayecto: zone.map((z) => ({ radioKm: z.km, maxDbz: z.max || 0, mmhMax: z.max ? mmh(z.max) : 0, pctAreaConLluvia: z.n ? Math.round((100 * z.wet) / z.n) : 0 })),
    movimiento: mov || "sin lluvia suficiente para medirlo",
    focos: fociList,
    sinCoberturaPct: mask ? Math.round((100 * mask.reduce((a, b) => a + b, 0)) / (W * H)) : null,
    imagen: "radar_rainviewer.png: fondo azul oscuro = con radar y seco, gris = sin cobertura, línea celeste = trayecto, anillos a 50/100/200/300 km",
    nota: "dBZ ≥ 20 ≈ lluvia débil, ≥ 35 moderada, ≥ 45 fuerte, ≥ 55 granizo probable. Los focos son celdas ≥ 35 dBZ.",
  };
  fs.writeFileSync(path.join(OUT, "radar_rainviewer.json"), JSON.stringify(resumen, null, 2));
  render(last, path.join(OUT, "radar_rainviewer.png"), mask);
  if (fields.length > 3) render(fields[fields.length - 4], path.join(OUT, "radar_rainviewer_hace30min.png"), mask);
  return resumen;
}

// Exportado para pruebas.
export const _test = { world, toLocal, distRoute, cells, motion, kmPerPx, W, H, X0, Y0 };
