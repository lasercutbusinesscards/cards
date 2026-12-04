/* =====================================================================
   EdgeLab card production engine
   ---------------------------------------------------------------------
   One source of truth for card geometry. The on-screen preview and the
   laser files are drawn from the same paths, so the preview is the proof.

   Needs (loaded before this file):
     - opentype.js 1.3.4  (text -> vector outlines)
     - qrcode-generator 1.4.4

   Units: millimetres everywhere. Card = 88.9 x 50.8 mm (3.5 x 2 in).
   Laser convention: black fill = engrave (scan), red hairline = cut.
   ===================================================================== */
(function (global) {
  "use strict";

  const IN = 25.4;
  const CARD_W = 88.9, CARD_H = 50.8;
  const ENGRAVE = "#000000", CUT = "#FF0000", EDGE = "#0000FF";

  /* ---------- fonts ---------- */
  // Same Google fonts the preview always used, served as WOFF (opentype.js can't read WOFF2).
  // Each family has a "latin" and "latin-ext" file; we fall back per character.
  const FONT_BASE = "https://cdn.jsdelivr.net/fontsource/fonts/";
  const FONT_FILES = {
    sans700: "barlow@latest/{s}-700-normal.woff",
    sans500: "barlow@latest/{s}-500-normal.woff",
    cond500: "barlow-semi-condensed@latest/{s}-500-normal.woff",
    display: "graduate@latest/{s}-400-normal.woff"
  };
  const fonts = {};
  let fontsReady = null;

  async function loadFont(path) {
    const res = await fetch(FONT_BASE + path);
    if (!res.ok) throw new Error("Font download failed: " + path);
    return opentype.parse(await res.arrayBuffer());
  }

  function loadFonts() {
    if (fontsReady) return fontsReady;
    fontsReady = Promise.all(Object.entries(FONT_FILES).map(async ([key, path]) => {
      const [main, ext] = await Promise.all([
        loadFont(path.replace("{s}", "latin")),
        loadFont(path.replace("{s}", "latin-ext")).catch(() => null)
      ]);
      fonts[key] = { main, ext };
    })).catch(err => { fontsReady = null; throw err; });
    return fontsReady;
  }

  /* ---------- text -> path ---------- */
  // Split text into runs that each use a font that actually has the glyphs.
  function segments(text, family) {
    const f = fonts[family];
    const out = [];
    for (const ch of text) {
      let font = f.main, missing = false;
      if (f.main.charToGlyphIndex(ch) === 0 && ch.trim()) {
        if (f.ext && f.ext.charToGlyphIndex(ch) !== 0) font = f.ext;
        else missing = true;
      }
      const last = out[out.length - 1];
      if (last && last.font === font) { last.text += ch; last.missing = last.missing || missing; }
      else out.push({ text: ch, font, missing });
    }
    return out;
  }

  const r3 = n => Math.round(n * 1000) / 1000;

  // runs: [{text, family}], laid out left to right from x (or ending at x when align:"end").
  // Squeezes horizontally (like textLength) when wider than maxW.
  function textPath(runs, x, y, size, maxW, align) {
    const segs = [];
    for (const r of runs) for (const s of segments(r.text, r.family)) segs.push(s);
    let width = 0;
    for (const s of segs) { s.w = s.font.getAdvanceWidth(s.text, size, { kerning: true }); width += s.w; }
    if (!width) return { d: "", width: 0, squeezed: 1, missing: false };
    const sx = width > maxW ? maxW / width : 1;
    const x0 = align === "end" ? x - width * sx : x;
    let cursor = x0, d = "", missing = false;
    for (const s of segs) {
      missing = missing || s.missing;
      const p = s.font.getPath(s.text, cursor, y, size, { kerning: true });
      for (const c of p.commands) {
        for (const k of ["x", "x1", "x2"]) if (c[k] !== undefined) c[k] = x0 + (c[k] - x0) * sx;
      }
      d += p.toPathData(3);
      cursor += s.w * sx;
    }
    return { d, width: width * sx, squeezed: sx, missing };
  }

  /* ---------- QR ---------- */
  // Returns a path in mm. invert: engrave the background (with a 1-module quiet zone)
  // so the code reads dark-on-light when the engraved layer is lighter than the surface.
  function qrPath(text, invert, x, y, size) {
    if (typeof qrcode === "undefined") return { missing: true };
    if (qrcode.stringToBytesFuncs && qrcode.stringToBytesFuncs["UTF-8"]) qrcode.stringToBytes = qrcode.stringToBytesFuncs["UTF-8"];
    let q;
    try { q = qrcode(0, "M"); q.addData(text); q.make(); } catch (e) { return { error: true }; }
    const n = q.getModuleCount(), m = size / (n + 2), ox = x + m, oy = y + m;
    const P = (cx, cy) => `${r3(ox + cx * m)} ${r3(oy + cy * m)}`;
    let d = invert ? `M${P(-1, -1)}L${P(n + 1, -1)}L${P(n + 1, n + 1)}L${P(-1, n + 1)}Z` : "";
    for (let r = 0; r < n; r++) {
      let run = -1;
      for (let c = 0; c <= n; c++) {
        const dk = c < n && q.isDark(r, c);
        if (dk && run < 0) run = c;
        if (!dk && run >= 0) { d += `M${P(run, r)}L${P(c, r)}L${P(c, r + 1)}L${P(run, r + 1)}Z`; run = -1; }
      }
    }
    return { d, n, module: m };
  }

  /* ---------- logo ---------- */
  // Threshold an <img> to one colour and trace it into rectangles.
  // Vertically identical runs are merged, which keeps files small for the laser.
  function vectorizeLogo(img, threshold, invert) {
    const s = Math.min(420 / img.width, 200 / img.height, 1);
    const w = Math.max(1, Math.round(img.width * s)), h = Math.max(1, Math.round(img.height * s));
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    const ctx = c.getContext("2d"); ctx.drawImage(img, 0, 0, w, h);
    const px = ctx.getImageData(0, 0, w, h).data;
    let open = new Map(); const rects = [];
    let minX = w, minY = h, maxX = 0, maxY = 0;
    for (let y = 0; y <= h; y++) {
      const runs = new Map();
      if (y < h) {
        let run = -1;
        for (let i = 0; i <= w; i++) {
          let dark = false;
          if (i < w) {
            const k = (y * w + i) * 4, a = px[k + 3] / 255;
            const L = .299 * px[k] + .587 * px[k + 1] + .114 * px[k + 2], l = 255 - (255 - L) * a;
            dark = invert ? (a > .5 && l >= threshold) : (l < threshold);
          }
          if (dark && run < 0) run = i;
          if (!dark && run >= 0) { runs.set(run + ":" + i, { x0: run, x1: i }); run = -1; }
        }
      }
      const next = new Map();
      for (const [key, r] of runs) {
        const o = open.get(key);
        if (o) { o.y1 = y + 1; next.set(key, o); open.delete(key); }
        else next.set(key, { x0: r.x0, x1: r.x1, y0: y, y1: y + 1 });
      }
      for (const o of open.values()) rects.push(o);
      open = next;
    }
    if (!rects.length) return null;
    let d = "";
    for (const r of rects) {
      d += `M${r.x0} ${r.y0}h${r.x1 - r.x0}v${r.y1 - r.y0}h${r.x0 - r.x1}z`;
      minX = Math.min(minX, r.x0); maxX = Math.max(maxX, r.x1); minY = Math.min(minY, r.y0); maxY = Math.max(maxY, r.y1);
    }
    return { d, x: minX, y: minY, w: maxX - minX, h: maxY - minY };
  }

  /* ---------- the card ---------- */
  const rectD = (x, y, w, h) => `M${x} ${y}h${w}v${h}h${-w}z`;
  function roundRectD(w, h, r) {
    if (!r) return rectD(0, 0, w, h);
    return `M${r} 0H${r3(w - r)}A${r} ${r} 0 0 1 ${w} ${r}V${r3(h - r)}A${r} ${r} 0 0 1 ${r3(w - r)} ${h}` +
           `H${r}A${r} ${r} 0 0 1 0 ${r3(h - r)}V${r}A${r} ${r} 0 0 1 ${r} 0Z`;
  }

  function vcard(s) {
    const L = ["BEGIN:VCARD", "VERSION:3.0", `FN:${s.name || ""}`];
    if (s.title) L.push(`TITLE:${s.title}`);
    if (s.company) L.push(`ORG:${s.company}`);
    if (s.phone) L.push(`TEL:${s.phone}`);
    if (s.email) L.push(`EMAIL:${s.email}`);
    L.push("END:VCARD");
    return L.join("\n");
  }

  function qrContent(s) {
    if (s.qrMode === "None") return "";
    if (s.qrMode === "My contact") return vcard(s);
    return (s.qrUrl || "").trim();
  }

  /**
   * Build one card. spec = {
   *   name, title, company, phoneLabel, phone, email, initials,
   *   qrMode: "Link" | "My contact" | "None", qrUrl,
   *   round: bool, qrInvert: bool,
   *   logo: result of vectorizeLogo() or null,
   *   placeholders: bool   // preview only: show sample text in empty fields
   * }
   * Returns { engrave: [{d, transform?}], cut: d, warnings: [], qr }.
   */
  function buildCard(spec) {
    if (!fonts.sans700) throw new Error("Call CardProduction.loadFonts() first.");
    const s = Object.assign({}, spec);
    // Preview only: empty fields show faded sample text, which is never engraved.
    let sampleNext = false;
    const ph = (v, sample) => {
      if (v && v.trim()) { sampleNext = false; return v.trim(); }
      sampleNext = !!s.placeholders; return s.placeholders ? sample : "";
    };
    const up = v => v.toLocaleUpperCase("en-US");
    const parts = [], warnings = [];
    const add = (t, label) => {
      if (!t.d) return;
      const sample = sampleNext; sampleNext = false;
      parts.push(sample ? { d: t.d, sample: true } : { d: t.d });
      if (sample) return;
      if (t.missing) warnings.push(`Some characters in the ${label} aren't in the card font and won't engrave correctly.`);
      if (t.squeezed < 0.8) warnings.push(`The ${label} is long, so it's squeezed to fit. A shorter version will look better.`);
    };

    const name = ph(s.name, "Your Name");
    if (name) add(textPath([{ text: up(name), family: "sans700" }], 4, 19.6, 5.4, 80.9), "name");
    parts.push({ d: rectD(4, 21.3, 80.9, 0.7) });
    const t1 = ph(s.title, "Your title");
    if (t1) add(textPath([{ text: up(t1), family: "cond500" }], 4, 25.9, 3.2, 56), "title");
    sampleNext = false;
    if (s.company && s.company.trim()) add(textPath([{ text: up(s.company.trim()), family: "cond500" }], 4, 29.5, 3.2, 56), "company");
    parts.push({ d: rectD(4, 31.6, 55.5, 0.35) });
    const phone = ph(s.phone, "305.555.0100");
    if (phone) {
      const runs = [];
      if (s.phoneLabel && s.phoneLabel.trim()) runs.push({ text: s.phoneLabel.trim() + " ", family: "sans700" });
      runs.push({ text: phone, family: "sans500" });
      add(textPath(runs, 4, 37, 2.9, 55.5), "phone line");
    }
    const email = ph(s.email, "you@example.com");
    if (email) add(textPath([{ text: email, family: "sans500" }], 4, 41, 2.9, 55.5), "email");

    // Logo area, top right
    const LX = 60, LY = 4, LW = 24.9, LH = 11.5;
    if (s.logo) {
      const k = Math.min(LW / s.logo.w, LH / s.logo.h);
      const tx = LX + LW - s.logo.w * k - s.logo.x * k, ty = LY + (LH - s.logo.h * k) / 2 - s.logo.y * k;
      parts.push({ d: s.logo.d, transform: `translate(${r3(tx)} ${r3(ty)}) scale(${k.toFixed(5)})` });
    } else {
      // Solid letters: what you see is what the laser fills.
      const ini = ph(s.initials, "AB");
      if (ini) add(textPath([{ text: up(ini), family: "display" }], LX + LW, LY + LH - 1, 11, LW, "end"), "initials");
    }

    // QR, bottom right
    let qr = null;
    const qt = qrContent(s);
    const sampleQr = !qt && s.placeholders && s.qrMode === "Link";
    if (qt || sampleQr) {
      qr = qrPath(qt || "https://example.com/your-link", !!s.qrInvert, 65.4, 27.5, 19.5);
      if (qr.missing) warnings.push("The QR code library didn't load.");
      else if (qr.error) warnings.push("That QR content is too long to encode. Try a shorter link.");
      else {
        parts.push(sampleQr ? { d: qr.d, evenodd: true, sample: true } : { d: qr.d, evenodd: true });
        if (!sampleQr && qr.module < 0.45) warnings.push(`The QR code is dense (${qr.module.toFixed(2)} mm squares) and may not scan once engraved. A shorter link helps.`);
      }
      if (sampleQr) qr = null;
    }

    return { engrave: parts, cut: roundRectD(CARD_W, CARD_H, s.round ? 3 : 0), warnings, qr, qrText: qt };
  }

  function engraveMarkup(card, fill, preview) {
    return card.engrave.filter(p => preview || !p.sample).map(p =>
      `<path d="${p.d}"${p.transform ? ` transform="${p.transform}"` : ""}${p.evenodd ? ` fill-rule="evenodd"` : ""} fill="${fill}"${p.sample ? ` opacity=".32"` : ""}/>`).join("");
  }

  // On-screen preview, drawn in the chosen acrylic colours.
  function previewSVG(card, colors, opts) {
    const o = opts || {};
    const cut = o.showCut === false ? "" :
      `<path d="${card.cut}" fill="none" stroke="#FF3B42" stroke-opacity=".55" stroke-width=".16" stroke-dasharray="1 .7"/>`;
    return `<path d="${card.cut}" fill="${colors.cap}"/>${engraveMarkup(card, colors.core, true)}${cut}`;
  }

  /* ---------- sheets ---------- */
  // The card grid for a stock sheet. stock.grid = {cols, rows, rotated} fixes the grid
  // (e.g. 5 × 5 on a 12 × 20 sheet, so packs of 25/50/100 are whole sheets); without it,
  // the most cards that fit, trying both orientations. The grid is always centered, so
  // the margins are even and as large as the sheet allows (never under `margin`).
  function layout(stock, cfg) {
    const c = Object.assign({ margin: 0.25 * IN, gap: 0.125 * IN }, cfg);
    const fit = (cw, ch) => {
      const cols = Math.floor((stock.w - 2 * c.margin + c.gap) / (cw + c.gap));
      const rows = Math.floor((stock.h - 2 * c.margin + c.gap) / (ch + c.gap));
      return { cols: Math.max(0, cols), rows: Math.max(0, rows), cw, ch };
    };
    let best;
    if (stock.grid) {
      const g = stock.grid;
      best = { cols: g.cols, rows: g.rows, cw: g.rotated ? CARD_H : CARD_W, ch: g.rotated ? CARD_W : CARD_H, rotated: !!g.rotated };
    } else {
      const a = fit(CARD_W, CARD_H), b = fit(CARD_H, CARD_W);
      best = (b.cols * b.rows > a.cols * a.rows) ? Object.assign(b, { rotated: true }) : Object.assign(a, { rotated: false });
    }
    best.perSheet = best.cols * best.rows;
    best.margin = c.margin; best.gap = c.gap;
    best.blockW = best.cols ? best.cols * best.cw + (best.cols - 1) * c.gap : 0;
    best.blockH = best.rows ? best.rows * best.ch + (best.rows - 1) * c.gap : 0;
    if (best.blockW > stock.w - 2 * c.margin + 0.01 || best.blockH > stock.h - 2 * c.margin + 0.01) {
      throw new Error(`A ${best.cols} × ${best.rows} grid doesn't fit a ${stock.name} sheet with ${r3(c.margin)} mm margins.`);
    }
    best.ox = (stock.w - best.blockW) / 2;
    best.oy = (stock.h - best.blockH) / 2;
    return best;
  }

  // Positions (top-left of each card's bounding box) for `count` cards, filled row by row from the top.
  function positions(lay, count) {
    const out = [];
    for (let i = 0; i < count; i++) {
      const col = i % lay.cols, row = Math.floor(i / lay.cols);
      out.push({ x: lay.ox + col * (lay.cw + lay.gap), y: lay.oy + row * (lay.ch + lay.gap) });
    }
    return out;
  }

  function sheetSVG(card, lay, stock, count, note, edge) {
    const eng = engraveMarkup(card, ENGRAVE);
    const cards = positions(lay, count).map(p => {
      // Rotated cards: turn 90° clockwise, then shift into place.
      const t = lay.rotated ? `translate(${r3(p.x + CARD_H)} ${r3(p.y)}) rotate(90)` : `translate(${r3(p.x)} ${r3(p.y)})`;
      return { t };
    });
    const engrave = cards.map(c => `<g transform="${c.t}">${eng}</g>`).join("");
    const cut = cards.map(c => `<path transform="${c.t}" d="${card.cut}" fill="none" stroke="${CUT}" stroke-width="0.1"/>`).join("");
    // Blue = the sheet's own edge. A positioning guide only: its layer's Output is switched off in
    // LightBurn. It lets "Move to Upper Left" put the sheet (not the cards) in the corner.
    const guide = edge ? `<g id="sheet-edge-guide-OUTPUT-OFF"><rect x="0" y="0" width="${r3(stock.w)}" height="${r3(stock.h)}" fill="none" stroke="${EDGE}" stroke-width="0.1"/></g>` : "";
    return `<?xml version="1.0" encoding="UTF-8"?>\n<!-- ${note}\n     Black = engrave (fill/scan). Red hairline = cut (line). Run engrave BEFORE cut.\n` +
      (edge ? `     Blue = sheet edge, a positioning guide only: turn that layer's Output OFF.\n` : "") +
      `     All text is already converted to outlines. -->\n` +
      `<svg xmlns="http://www.w3.org/2000/svg" width="${r3(stock.w)}mm" height="${r3(stock.h)}mm" viewBox="0 0 ${r3(stock.w)} ${r3(stock.h)}">` +
      `${guide}<g id="engrave">${engrave}</g><g id="cut">${cut}</g></svg>`;
  }

  /**
   * Everything the lab needs to cut an order.
   * opts = { orderId, colorName, qty, stock: {name, w, h}, bed: {w, h}, extraCards }
   * Returns { plan, files: [{filename, content, runs, cards}] }
   */
  function productionFiles(card, opts) {
    const o = Object.assign({ extraCards: 0 }, opts);
    if (o.bed && (o.stock.w > o.bed.w + 0.01 || o.stock.h > o.bed.h + 0.01) &&
        (o.stock.h > o.bed.w + 0.01 || o.stock.w > o.bed.h + 0.01)) {
      throw new Error(`A ${o.stock.name} sheet doesn't fit the laser bed.`);
    }
    const lay = layout(o.stock);
    if (!lay.perSheet) throw new Error("No cards fit on that sheet size.");
    const total = o.qty + o.extraCards;
    const full = Math.floor(total / lay.perSheet), rest = total % lay.perSheet;
    const sheets = full + (rest ? 1 : 0);
    const base = `${o.orderId}_${o.colorName.replace(/[^A-Za-z0-9]+/g, "-")}`.replace(/-+$/, "");
    // A partial sheet fills rows from the top. The rest of that sheet is kept: spun 180°,
    // its clean rows come to the top for a later order, with one clean row left as a buffer.
    const restRows = rest ? Math.ceil(rest / lay.cols) : 0;
    const spareCards = rest ? Math.max(0, lay.rows - restRows - 1) * lay.cols : 0;
    const files = [];
    if (full) files.push({
      filename: `${base}_sheet-A_full-${lay.perSheet}-cards_RUN-${full}x.svg`, runs: full, cards: lay.perSheet,
      content: sheetSVG(card, lay, o.stock, lay.perSheet, `${o.orderId} · ${o.colorName} · ${o.stock.name} sheet A: ${lay.perSheet} cards. Run this file ${full} time(s), a fresh sheet each time.`, true)
    });
    if (rest) files.push({
      filename: `${base}_sheet-${full ? "B" : "A"}_${rest}-cards_top-${restRows}-row${restRows === 1 ? "" : "s"}_RUN-1x.svg`, runs: 1, cards: rest, rows: restRows,
      content: sheetSVG(card, lay, o.stock, rest, `${o.orderId} · ${o.colorName} · ${o.stock.name} sheet ${full ? "B" : "A"}: ${rest} cards in the top ${restRows} row(s). Run this file once.`, true)
    });
    files.push({
      filename: `${base}_single-card.svg`, runs: 0, cards: 1,
      content: sheetSVG(card, { cols: 1, rows: 1, cw: CARD_W, ch: CARD_H, margin: 0, gap: 0, ox: 0, oy: 0, rotated: false },
        { w: CARD_W, h: CARD_H }, 1, `${o.orderId} · single card for test cuts / reference.`, false)
    });
    const plan = {
      qty: o.qty, extraCards: o.extraCards, totalCards: total, perSheet: lay.perSheet,
      layout: `${lay.cols} × ${lay.rows}${lay.rotated ? " (cards rotated)" : ""}`,
      marginsMM: { sides: r3(lay.ox), topBottom: r3(lay.oy) },
      fullSheets: full, partialCards: rest, partialRows: restRows, spareCards, sheets, stock: o.stock.name,
      summary: `${total} cards on ${sheets} × ${o.stock.name} ${o.colorName} sheet${sheets === 1 ? "" : "s"}: ` +
        [full ? `run sheet A ${full}×` : "", rest ? `sheet ${full ? "B" : "A"} once (${rest} cards, top ${restRows} row${restRows === 1 ? "" : "s"})` : ""].filter(Boolean).join(", then ")
    };
    return { plan, files };
  }

  global.CardProduction = {
    CARD_W, CARD_H, IN,
    loadFonts, vectorizeLogo, buildCard, previewSVG, layout, productionFiles, qrContent,
    textPath   // used by the sample logos on the hero cards and the flyer
  };
})(window);
