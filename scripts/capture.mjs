// Descarga capturas de Windguru, radar (RainViewer, Windy, weather.com, intento SMN) y datos numéricos.
// Todo se guarda en data/latest para que Claude lo lea después.
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { captureRainViewer } from "./rainviewer.mjs";

const OUT = "data/latest";
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

const meta = { capturedAtUTC: new Date().toISOString(), ok: {}, errors: {} };
const note = (k, ok, err) => { meta.ok[k] = ok; if (err) meta.errors[k] = String(err).slice(0, 300); };

const SPOTS = {
  buenos_aires: 261,
  quilmes: 114368,
  el_molino: 171334,
  peru_beach: 88345,
  obelisco: 509127,
};
const POINTS = {
  chacabuco: [-34.6355, -58.4372],
  intermedio: [-34.73, -58.415],
  burzaco: [-34.8286, -58.3925],
};

const browser = await chromium.launch();
const ctx = await browser.newContext({
  viewport: { width: 1400, height: 1000 },
  locale: "es-AR",
  timezoneId: "America/Argentina/Buenos_Aires",
  deviceScaleFactor: 2,
});

// 1) Windguru: captura de la tabla de pronóstico de cada spot.
for (const [name, id] of Object.entries(SPOTS)) {
  const key = `windguru_${name}`;
  try {
    const page = await ctx.newPage();
    await page.goto(`https://www.windguru.cz/${id}`, { waitUntil: "domcontentloaded", timeout: 90000 });
    await page.waitForTimeout(12000);
    // La página tiene dos bloques: arriba el modelo "WG" (el que usás) y abajo GFS 13 km.
    // Se recorta el bloque de arriba: desde la fila de pestañas ("Compare") hasta la fila de modelos ("GFS-Wave").
    const file = path.join(OUT, `${key}.png`);
    await page.evaluate(() => window.scrollTo(0, 0));
    const top = await page.getByText("Compare", { exact: true }).first().boundingBox().catch(() => null);
    // La fila de modelos varía según el spot: se prueba "GFS-Wave", y si no está, el botón "GFS 13".
    let bottom = await page.getByText(/^GFS-Wave/).first().boundingBox().catch(() => null);
    if (!bottom) bottom = await page.getByText(/^GFS 13$/).first().boundingBox().catch(() => null);
    if (top && bottom && bottom.y > top.y) {
      await page.screenshot({
        path: file,
        clip: { x: 0, y: Math.max(0, top.y - 30), width: 720, height: bottom.y - top.y + 22 },
      });
      meta.windguruModelo = "WG (bloque superior)";
    } else {
      await page.screenshot({ path: file, fullPage: false });
      meta.windguruModelo = "pantalla completa (no se encontró el bloque WG)";
    }
    await page.close();
    note(key, true);
  } catch (e) { note(key, false, e); }
}

// 2) Radar del SMN: mosaico ZH MAX, un cuadro cada 10 minutos (hora UTC en el nombre).
// Se baja el más reciente disponible y los 5 anteriores (última hora) para calcular el movimiento.
try {
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = (d) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}_${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}00Z`;
  const urlFor = (d) => `https://estaticos.smn.gob.ar/vmsr/radar/COMP_ARG_ZH_CMAX_${stamp(d)}.png`;
  const headers = { "User-Agent": "Mozilla/5.0 (clima-scooter)", Referer: "https://www.smn.gob.ar/" };
  const fetchImg = async (d) => {
    const r = await fetch(urlFor(d), { headers });
    (meta.radarDiag ||= []).push(`${stamp(d)} -> HTTP ${r.status} ${r.headers.get("content-type") || ""}`);
    if (!r.ok || !(r.headers.get("content-type") || "").startsWith("image/")) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    return buf.length > 20000 ? buf : null;
  };
  let t = new Date(Math.floor(Date.now() / 600000) * 600000);
  let latest = null, buf0 = null;
  for (let i = 0; i < 3 && !buf0; i++) {
    const d = new Date(t.getTime() - i * 600000);
    buf0 = await fetchImg(d);
    if (buf0) latest = d;
  }
  if (!buf0) throw new Error("No se encontró ningún cuadro reciente del radar");
  const frames = [];
  fs.writeFileSync(path.join(OUT, "radar_00.png"), buf0);
  frames.push(stamp(latest));
  for (let k = 1; k <= 5; k++) {
    const d = new Date(latest.getTime() - k * 600000);
    const b = await fetchImg(d);
    if (b) { fs.writeFileSync(path.join(OUT, `radar_${pad(k)}.png`), b); frames.push(stamp(d)); }
  }
  meta.radarCuadrosUTC = frames; // el primero es el más reciente
  note("radar", true);
} catch (e) { note("radar", false, e); }

// 2a) SMN desde un navegador real: el pedido directo de la imagen da 403 desde GitHub.
// Se abre la página del radar (para obtener cookies) y se piden las imágenes con ese contexto.
// Si el bloqueo es por IP no va a funcionar, pero queda el diagnóstico en meta.smnNavegador.
meta.smnNavegador = {};
try {
  const sp = await ctx.newPage();
  const r1 = await sp.goto("https://www.smn.gob.ar/radar", { waitUntil: "domcontentloaded", timeout: 60000 }).catch((e) => ({ status: () => String(e).slice(0, 80) }));
  meta.smnNavegador.paginaRadar = r1 && r1.status();
  await sp.waitForTimeout(8000);
  await sp.screenshot({ path: path.join(OUT, "smn_radar_pagina.png") }).catch(() => {});
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = (d) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}_${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}00Z`;
  const t = Math.floor(Date.now() / 600000) * 600000;
  for (let i = 1; i <= 4 && !meta.ok.radar; i++) {
    const d = new Date(t - i * 600000);
    const url = `https://estaticos.smn.gob.ar/vmsr/radar/COMP_ARG_ZH_CMAX_${stamp(d)}.png`;
    const r = await sp.request.get(url, { headers: { Referer: "https://www.smn.gob.ar/radar" } }).catch(() => null);
    const st = r ? r.status() : "error";
    meta.smnNavegador[stamp(d)] = st;
    if (r && r.ok() && (r.headers()["content-type"] || "").startsWith("image/")) {
      fs.writeFileSync(path.join(OUT, "radar_00.png"), await r.body());
      meta.radarCuadrosUTC = [stamp(d)];
      note("radar", true); delete meta.errors.radar;
    }
  }
  const r2 = await sp.goto("https://www.smn.gob.ar/alertas", { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => null);
  meta.smnNavegador.paginaAlertas = r2 && r2.status();
  if (r2 && r2.ok()) {
    await sp.waitForTimeout(8000);
    await sp.screenshot({ path: path.join(OUT, "smn_alertas_pagina.png"), fullPage: true }).catch(() => {});
    fs.writeFileSync(path.join(OUT, "smn_alertas_pagina.txt"), (await sp.innerText("body").catch(() => "")).slice(0, 20000));
  }
  await sp.close();
} catch (e) { meta.smnNavegador.error = String(e).slice(0, 200); }

// 2a'') Radar del SMN a través de meteo.deroweb.com.ar (estación Daireaux), que lista los cuadros
// reales del SMN (Ezeiza RMA2 y Mosaico Centro). Las imágenes siguen alojadas en estaticos.smn.gob.ar:
// se prueba si cargan dentro de esa página o con un pedido directo. Diagnóstico en meta.smnDeroweb.
meta.smnDeroweb = {};
for (const [nombre, pagina] of [["ezeiza", "imagen_radar-eze.php"], ["centro", "imagen_radar-centro.php"]]) {
  const diag = (meta.smnDeroweb[nombre] = {});
  try {
    const dp = await ctx.newPage();
    const r = await dp.goto(`https://meteo.deroweb.com.ar/${pagina}`, { waitUntil: "domcontentloaded", timeout: 60000 });
    diag.pagina = r && r.status();
    await dp.waitForTimeout(10000);
    const imgs = await dp.$$eval("img", (els) => els.filter((e) => e.src.includes("smn.gob.ar")).map((e) => ({ src: e.src, w: e.naturalWidth })));
    diag.cuadros = imgs.length;
    diag.masReciente = imgs[0] && imgs[0].src.split("/").pop();
    diag.cargadosEnLaPagina = imgs.filter((i) => i.w > 0).length;
    if (imgs.length) {
      const first = await dp.$(`img[src="${imgs[0].src}"]`);
      if (imgs[0].w > 0 && first) {
        await first.screenshot({ path: path.join(OUT, `radar_smn_${nombre}.png`) });
        diag.guardado = "captura del cuadro dentro de la página";
      } else {
        const rr = await dp.request.get(imgs[0].src, { headers: { Referer: `https://meteo.deroweb.com.ar/${pagina}` } }).catch(() => null);
        diag.pedidoDirecto = rr ? `${rr.status()} ${rr.headers()["content-type"] || ""}` : "error";
        if (rr && rr.ok() && (rr.headers()["content-type"] || "").startsWith("image/")) {
          fs.writeFileSync(path.join(OUT, `radar_smn_${nombre}.png`), await rr.body());
          diag.guardado = "pedido directo";
        }
      }
      if (diag.guardado) { note(`radar_smn_${nombre}`, true); meta[`radarSmn_${nombre}`] = diag.masReciente; }
      else note(`radar_smn_${nombre}`, false, "las imágenes del SMN no cargan desde GitHub");
    } else note(`radar_smn_${nombre}`, false, "la página no listó cuadros del SMN");
    await dp.screenshot({ path: path.join(OUT, `smn_deroweb_${nombre}_pagina.png`) }).catch(() => {});
    await dp.close();
  } catch (e) { diag.error = String(e).slice(0, 200); note(`radar_smn_${nombre}`, false, e); }
}

// 2a') RainViewer: datos numéricos del radar (dBZ), focos, movimiento y llegada al trayecto.
try {
  const rv = await captureRainViewer(OUT, meta);
  meta.radarRainViewerUTC = rv.cuadroMasRecienteUTC;
  note("radar_rainviewer", true);
} catch (e) { note("radar_rainviewer", false, e); }

// 2b) Radar de Windy (agrega el radar de Argentina), centrado en el trayecto. El SMN bloquea a GitHub.
// Se hacen clics en la línea de tiempo (última hora) para obtener cuadros de distintas horas;
// la hora que muestra cada pantalla permite ordenarlos y calcular el movimiento.
meta.radarTerceros = {};
try {
  const rctx = await browser.newContext({
    viewport: { width: 1200, height: 900 },
    locale: "es-AR",
    timezoneId: "America/Argentina/Buenos_Aires",
    deviceScaleFactor: 1,
  });
  const url = "https://www.windy.com/-Weather-radar-radar?radar,-34.73,-58.415,7";
  const page = await rctx.newPage();
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 90000 });
  await page.waitForTimeout(15000);
  for (const label of [/aceptar/i, /accept/i, /agree/i, /entendido/i]) {
    try { await page.getByRole("button", { name: label }).first().click({ timeout: 1500 }); break; } catch {}
  }
  // Los clics sobre la barra de tiempo no cambiaron el cuadro (la hora visible no se movía).
  // Método A: flechas del teclado (Windy mueve la línea de tiempo con izquierda/derecha).
  // Método B: botón de reproducir y capturas seguidas mientras anima.
  // En ambos casos la hora de cada cuadro está en la etiqueta amarilla de la pantalla.
  const caps = [];
  const snap = async (nombre, metodo) => {
    await page.waitForTimeout(2500);
    const archivo = `radar_windy_${nombre}.png`;
    await page.screenshot({ path: path.join(OUT, archivo) });
    caps.push({ archivo, metodo, capturaUTC: new Date().toISOString() });
  };
  await page.mouse.move(600, 300);
  // Cada flecha mueve la línea de tiempo 5 minutos. Más de ~1 h atrás Windy pone marca de agua Premium,
  // así que se retrocede 10 pasos (~50 min) y se avanza hasta el cuadro actual: -50, -30, -10 min y ahora.
  for (let i = 0; i < 10; i++) { await page.keyboard.press("ArrowLeft"); await page.waitForTimeout(250); }
  await snap("0", "teclado: 10 pasos atras (~-50 min)");
  const avances = [4, 4, 2];
  let acumulado = 0;
  for (let k = 0; k < avances.length; k++) {
    for (let i = 0; i < avances[k]; i++) { await page.keyboard.press("ArrowRight"); await page.waitForTimeout(250); }
    acumulado += avances[k];
    await snap(String(k + 1), `teclado: +${acumulado} pasos`);
  }
  meta.radarTerceros.windy = { url, cuadros: caps, nota: "radar_windy_0..3: 0 = más antiguo (~-50 min), 3 = más reciente; cada paso son 5 min. Confirmar con la hora de la etiqueta amarilla de cada pantalla" };
  await page.close();
  note("radar_windy", true);
} catch (e) { note("radar_windy", false, e); }

// 2c) Radar de weather.com (The Weather Company). La barra de abajo trae ~2 h de pasado y ~6 h de pronóstico
// (la parte gris es lo ya observado, la azul lo que viene). Se emula un celular porque así lo vio Gabriel.
// Se toca la barra en varios puntos y se captura cada cuadro; la hora sale de la etiqueta sobre la barra.
meta.radarTerceros.weathercom = { cuadros: [] };
try {
  const wurl = "https://weather.com/es-US/tiempo/mapas/interactive/l/dc71ebb7365c3a814803e13f346d871b84e0a3f2339d50715f29c014bf30c2fe";
  const wctx = await browser.newContext({
    viewport: { width: 360, height: 800 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36",
    locale: "es-AR",
    timezoneId: "America/Argentina/Buenos_Aires",
  });
  const wp = await wctx.newPage();
  const resp = await wp.goto(wurl, { waitUntil: "domcontentloaded", timeout: 90000 });
  await wp.waitForTimeout(15000);
  for (const label of [/aceptar/i, /accept/i, /agree/i, /entendido/i]) {
    try { await wp.getByRole("button", { name: label }).first().click({ timeout: 1500 }); break; } catch {}
  }
  const W = meta.radarTerceros.weathercom;
  W.http = resp && resp.status();
  W.titulo = await wp.title();
  // La etiqueta dice, por ejemplo, "sábado 9:05 p.m." (día completo y "p.m." con puntos).
  const reHora = /(lun|mar|mi[eé]|jue|vie|s[aá]b|dom)\w*\.?\s+\d{1,2}:\d{2}\s*[ap]\.?\s?m/i;
  const etiqueta = wp.getByText(reHora).first();
  const leer = async () => (await etiqueta.innerText({ timeout: 3000 }).catch(() => null));
  const box = await etiqueta.boundingBox().catch(() => null);
  W.etiquetaBox = box;
  // El mapa abre muy cerca de Buenos Aires: se aleja con la rueda para ver el SO de la provincia (Olavarría, Tandil).
  await wp.mouse.move(180, 330);
  for (let i = 0; i < 8; i++) { await wp.mouse.wheel(0, 300); await wp.waitForTimeout(400); }
  await wp.waitForTimeout(3000);
  try { await wp.screenshot({ path: path.join(OUT, "radar_weathercom_inicial.png"), timeout: 90000, animations: "disabled" }); } catch (e) { console.log("weather.com inicial falló:", e.message.split("\n")[0]); }
  W.cuadros.push({ archivo: "radar_weathercom_inicial.png", hora: await leer(), capturaUTC: new Date().toISOString(), como: "estado inicial, con zoom alejado" });
  if (box) {
    // La barra va de ~5 % a ~95 % del ancho. "AHORA" cae en ~26,7 % y cada hora son ~11,6 % del ancho.
    // El deslizador está ~43 px debajo de la etiqueta de hora.
    const y = box.y + box.height / 2 + 43;
    const puntos = [["pasado_1h", -1], ["ahora", 0], ["mas1h", 1], ["mas2h", 2], ["mas3h", 3], ["mas4h", 4]];
    for (const [nombre, horas] of puntos) {
      const x = 360 * (0.267 + 0.116 * horas);
      const antes = await leer();
      await wp.mouse.click(x, y);
      await wp.waitForTimeout(2500);
      let hora = await leer();
      if (hora === antes && horas !== 0) { await wp.touchscreen.tap(x, y); await wp.waitForTimeout(2500); hora = await leer(); }
      const archivo = `radar_weathercom_${nombre}.png`;
      try { await wp.screenshot({ path: path.join(OUT, archivo), timeout: 90000, animations: "disabled" }); } catch (e) { console.log("weather.com cuadro falló:", archivo, e.message.split("\n")[0]); }
      W.cuadros.push({ archivo, hora, capturaUTC: new Date().toISOString(), como: `toque en x=${Math.round(x)} y=${Math.round(y)}` });
    }
  }
  await wp.close();
  note("radar_weathercom", true);
} catch (e) { note("radar_weathercom", false, e); }

await browser.close();

// 3) Open-Meteo: modelos ICON, GFS y ECMWF en tres puntos del trayecto.
for (const [name, [lat, lon]] of Object.entries(POINTS)) {
  const key = `openmeteo_${name}`;
  try {
    const url = "https://api.open-meteo.com/v1/forecast?" + new URLSearchParams({
      latitude: lat, longitude: lon,
      hourly: "precipitation,precipitation_probability,wind_speed_10m,wind_gusts_10m,wind_direction_10m,temperature_2m,cape",
      models: "icon_seamless,gfs_seamless,ecmwf_ifs025",
      timezone: "America/Argentina/Buenos_Aires",
      forecast_days: "3",
    });
    let r, lastErr;
    for (let intento = 0; intento < 4; intento++) {
      try {
        r = await fetch(url, { headers: { "User-Agent": "clima-scooter" } });
        if (r.ok) break;
        lastErr = new Error(`HTTP ${r.status}`);
      } catch (e) { lastErr = new Error(`${e.message} (${e.cause?.code || e.cause?.message || "sin detalle"})`); }
      r = null;
      await new Promise((ok) => setTimeout(ok, 4000 * (intento + 1)));
    }
    if (!r) throw lastErr;
    fs.writeFileSync(path.join(OUT, `${key}.json`), JSON.stringify(await r.json()));
    note(key, true);
  } catch (e) { note(key, false, e); }
}

// 4) Avisos oficiales del SMN.
try {
  const r = await fetch("https://ws.smn.gob.ar/alerts/type/AL", { headers: { "User-Agent": "clima-scooter" } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  fs.writeFileSync(path.join(OUT, "smn_avisos.json"), await r.text());
  note("smn_avisos", true);
} catch (e) { note("smn_avisos", false, e); }

meta.finishedAtUTC = new Date().toISOString();
fs.writeFileSync(path.join(OUT, "meta.json"), JSON.stringify(meta, null, 2));
console.log(JSON.stringify(meta, null, 2));