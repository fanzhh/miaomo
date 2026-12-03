// 描摹帖生成器 — 全流程在浏览器内完成，无后端。
// PDF 渲染用 pdf.js，出图用 jsPDF，图像处理走 Canvas ImageData。

const PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174';
pdfjsLib.GlobalWorkerOptions.workerSrc = `${PDFJS}/pdf.worker.min.js`;

const $ = s => document.querySelector(s);
const PAPER = { A4: [210, 297], A3: [297, 420] };
const DPI = 300, PX = mm => Math.round(mm / 25.4 * DPI);
const RED = [188, 82, 76], DIAG = [214, 158, 154], INK = [32, 28, 26];
const TRACE_RED = [214, 148, 148], TRACE_GRAY = [176, 176, 176];
const HAIR = '#d0cac3', GRAY = '#989898';

const state = { pdf: null, pages: 0, name: '', busy: false };
const el = id => document.getElementById(id);

// ---------- 版面 ----------
function metrics(cellMm, paper) {
  const [pw, ph] = PAPER[paper];
  const cell = PX(cellMm);
  const gap = Math.max(6, Math.round(cell * 0.10));
  const margin = PX(10), header = PX(16), footer = PX(11);
  const cols = Math.max(1, Math.floor((pw - 20) / (cellMm * 1.1)));
  const rows = Math.max(1, Math.floor((ph - 37) / (cellMm * 1.1)));
  const W = PX(pw), H = PX(ph);
  const gw = cols * cell + (cols - 1) * gap;
  return { W, H, cell, gap, cols, rows, per: cols * rows,
           x0: Math.floor((W - gw) / 2), y0: header + margin, margin, header, footer };
}

function dashed(ctx, x0, y0, x1, y1, color, w, dash, gap) {
  const L = Math.hypot(x1 - x0, y1 - y0); if (!L) return;
  const ux = (x1 - x0) / L, uy = (y1 - y0) / L;
  ctx.strokeStyle = color; ctx.lineWidth = w; ctx.beginPath();
  for (let t = 0; t < L; t += dash + gap) {
    const e = Math.min(t + dash, L);
    ctx.moveTo(x0 + ux * t, y0 + uy * t); ctx.lineTo(x0 + ux * e, y0 + uy * e);
  }
  ctx.stroke();
}

function drawGrid(ctx, x, y, s, kind) {
  if (kind === 'none') return;
  const w = s >= 140 ? 2 : 1, thin = s >= 140 ? 2 : 1;
  ctx.strokeStyle = `rgb(${RED})`; ctx.lineWidth = w;
  ctx.strokeRect(x + .5, y + .5, s - 1, s - 1);
  if (kind === 'mizi' || kind === 'tian') {
    dashed(ctx, x + s / 2, y, x + s / 2, y + s, `rgb(${RED})`, thin, 9, 8);
    dashed(ctx, x, y + s / 2, x + s, y + s / 2, `rgb(${RED})`, thin, 9, 8);
  }
  if (kind === 'mizi') {
    const i = s * 0.05;
    dashed(ctx, x + i, y + i, x + s - i, y + s - i, `rgb(${DIAG})`, thin, 7, 12);
    dashed(ctx, x + i, y + s - i, x + s - i, y + i, `rgb(${DIAG})`, thin, 7, 12);
  }
}

// ---------- 页图分析 ----------
function smallGray(src, maxSide) {
  const s = Math.min(1, maxSide / Math.max(src.width, src.height));
  const w = Math.max(1, Math.round(src.width * s)), h = Math.max(1, Math.round(src.height * s));
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(src, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data;
  const out = new Uint8Array(w * h);
  for (let i = 0, j = 0; j < out.length; i += 4, j++)
    out[j] = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0;
  return { g: out, w, h, s };
}

function runsOf(mask) {
  const out = []; let s = -1;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] && s < 0) s = i;
    else if (!mask[i] && s >= 0) { out.push([s, i]); s = -1; }
  }
  if (s >= 0) out.push([s, mask.length]);
  return out;
}

function findPanels(sm) {
  const { g, w, h } = sm;
  const colDark = new Float32Array(w);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) if (g[row + x] < 130) colDark[x]++;
  }
  const cm = new Uint8Array(w);
  for (let x = 0; x < w; x++) cm[x] = colDark[x] / h > 0.22 ? 1 : 0;
  let boxes = runsOf(cm).filter(r => r[1] - r[0] > w * 0.10);
  const out = [];
  for (const [x0, x1] of boxes) {
    const rowDark = new Float32Array(h);
    for (let y = 0; y < h; y++) {
      let c = 0; const row = y * w;
      for (let x = x0; x < x1; x++) if (g[row + x] < 130) c++;
      rowDark[y] = c / (x1 - x0);
    }
    const rm = new Uint8Array(h);
    for (let y = 0; y < h; y++) rm[y] = rowDark[y] > 0.30 ? 1 : 0;
    const rr = runsOf(rm).filter(r => r[1] - r[0] > h * 0.12)
      .sort((a, b) => (b[1] - b[0]) - (a[1] - a[0]));
    if (rr.length) out.push([x0, rr[0][0], x1, rr[0][1]]);
  }
  if (!out.length) return [[0, 0, w, h]];
  return out.slice(0, 4);
}

function smooth(u, k) {
  const n = u.length, o = new Float64Array(n), half = k >> 1;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += u[i];
    if (i >= k) sum -= u[i - k];
    o[i] = sum / Math.min(i + 1, k);
  }
  return o;
}

function splitCells(sm, box, ncol, nrow, rightFirst) {
  const { g, w } = sm;
  const [bx0, by0, bx1, by1] = box;
  const W = bx1 - bx0, H = by1 - by0;
  const px = Math.floor(W * 0.02), py = Math.floor(H * 0.02);
  const subW = W - 2 * px, subH = H - 2 * py;
  const cp = new Float64Array(subW), rp = new Float64Array(subH);
  for (let y = 0; y < subH; y++) {
    const row = (by0 + py + y) * w + bx0 + px;
    for (let x = 0; x < subW; x++) if (g[row + x] > 125) { cp[x]++; rp[y]++; }
  }
  const scp = smooth(cp, 15), srp = smooth(rp, 15);
  const bound = (prof, lo, hi) => {
    lo = Math.max(0, lo); hi = Math.min(prof.length, hi);
    if (hi <= lo) return (lo + hi) >> 1;
    let bi = lo;
    for (let i = lo; i < hi; i++) if (prof[i] < prof[bi]) bi = i;
    return bi;
  };
  // 边界必须单调、且不得挤成零高——否则相邻两格会跨到同一行/列
  const axis = (prof, len, n) => {
    const out = [0], nominal = len / n, minGap = Math.max(6, Math.round(nominal * 0.55));
    let prev = 0;
    for (let i = 1; i < n; i++) {
      const e = Math.round(len * i / n), ww = Math.round(nominal * 0.45);
      const lo = Math.max(prev + minGap, e - ww);
      const hi = Math.min(len - (n - i) * minGap, e + ww);
      let b = hi > lo ? bound(prof, lo, hi) : e;
      if (b < prev + minGap) b = prev + minGap;
      if (b > len - (n - i) * minGap) b = len - (n - i) * minGap;
      out.push(b); prev = b;
    }
    out.push(len);
    return out;
  };
  const xs = axis(scp, subW, ncol), ys = axis(srp, subH, nrow);
  const ox = bx0 + px, oy = by0 + py;
  const order = [];
  for (let i = 0; i < ncol; i++) order.push(rightFirst ? ncol - 1 - i : i);
  const cells = [];
  for (const i of order) for (let j = 0; j < nrow; j++)
    cells.push([ox + xs[i], oy + ys[j], ox + xs[i + 1], oy + ys[j + 1]]);
  return cells;
}

// ---------- 取墨 ----------
const scratch = { canvas: null, ctx: null, img: null, g96: new Uint8Array(96 * 96) };

function ensureCell(size) {
  if (!scratch.canvas || scratch.canvas.width !== size) {
    scratch.canvas = document.createElement('canvas');
    scratch.canvas.width = scratch.canvas.height = size;
    scratch.ctx = scratch.canvas.getContext('2d');
    scratch.img = scratch.ctx.createImageData(size, size);
  }
  return scratch;
}

function extractCell(pageData, pw, ph, box, slotPx, color, gamma, ds) {
  // 内缩 5%：切格时会把邻字笔画带进来，缩一圈再映射到格内
  const bi = Math.round((box[2] - box[0]) * 0.05), bj = Math.round((box[3] - box[1]) * 0.05);
  const x0 = box[0] + bi, y0 = box[1] + bj, x1 = box[2] - bi, y1 = box[3] - bj;
  const sw = x1 - x0, sh = y1 - y0;
  if (sw < 24 || sh < 24) return null;

  // 直方图（步长采样）
  const hist = new Float64Array(256);
  let n = 0;
  const step = Math.max(1, Math.floor(Math.sqrt(sw * sh / 9000)));
  for (let y = 0; y < sh; y += step) {
    let idx = ((y0 + y) * pw + x0) * 4;
    for (let x = 0; x < sw; x += step, idx += 4 * step) {
      const r = pageData[idx], g = pageData[idx + 1], b = pageData[idx + 2];
      const gray = r * 0.299 + g * 0.587 + b * 0.114;
      if (gray > 200) continue;              // 托纸
      if (r - g > 25 && r > 90) continue;    // 朱印
      hist[gray | 0]++; n++;
    }
  }
  if (n < 200) return null;
  const q = p => { let acc = 0, t = n * p; for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= t) return i; } return 255; };
  const lo = q(0.06), hi = q(0.97), med = q(0.50);
  if (hi - lo < 18) return null;
  const darkPage = med < 120;
  if (!darkPage && hi - lo < 40) return null;

  const { ctx, img } = ensureCell(slotPx);
  const out = img.data;
  const span = hi - lo || 1;
  let cov = 0, red = 0, total = 0;
  let minx = 1e9, miny = 1e9, maxx = -1, maxy = -1;
  const g96 = scratch.g96; g96.fill(0);
  const gx = sw / 96, gy = sh / 96;

  for (let ty = 0; ty < slotPx; ty++) {
    const sy = y0 + Math.min(sh - 1, ((ty + 0.5) * sh / slotPx) | 0);
    const rowOut = ty * slotPx * 4;
    for (let tx = 0; tx < slotPx; tx++) {
      const sx = x0 + Math.min(sw - 1, ((tx + 0.5) * sw / slotPx) | 0);
      const i = (sy * pw + sx) * 4;
      const r = pageData[i], g = pageData[i + 1], b = pageData[i + 2];
      const gray = r * 0.299 + g * 0.587 + b * 0.114;
      total++;
      if (r - g > 25 && r > 90) { red++; out[rowOut + tx * 4 + 3] = 0; continue; }
      if (gray > 200) { out[rowOut + tx * 4 + 3] = 0; continue; }
      let a = darkPage ? (gray - lo) / span : (hi - gray) / span;
      if (a < 0) a = 0; else if (a > 1) a = 1;
      if (a < 0.10) a = 0;
      const av = Math.pow(a, gamma) * 255;
      if (av > 70) cov++;
      if (av > 120) { const bx = (tx / slotPx * 96) | 0, by = (ty / slotPx * 96) | 0; g96[by * 96 + bx] = 255; }
      if (a > 0.35) {
        if (tx < minx) minx = tx; if (tx > maxx) maxx = tx;
        if (ty < miny) miny = ty; if (ty > maxy) maxy = ty;
      }
      const o = rowOut + tx * 4;
      out[o] = color[0]; out[o + 1] = color[1]; out[o + 2] = color[2]; out[o + 3] = av;
    }
  }
  cov /= total;
  if (cov < 0.010) return null;
  if (cov > 0.46) return null;
  if (red / total > 0.045) return null;

  // 书口/装订线那种贯穿竖条
  if (maxx > minx) {
    const bw = maxx - minx + 1, bh = maxy - miny + 1;
    if (miny <= 2 && maxy >= slotPx - 3 && bw < slotPx * 0.45) return null;
    if (minx <= 2 && maxx >= slotPx - 3 && bh < slotPx * 0.45) return null;
  }
  // 石花：连通域过多
  const comps = labelCount(g96, 96, 96, 110);
  if (comps > 60) return null;

  ctx.putImageData(img, 0, 0);
  ds(cov);
  return scratch.canvas;
}

function labelCount(bin, w, h, thr) {
  const seen = new Uint8Array(w * h);
  let count = 0, stack = new Int32Array(w * h);
  for (let i = 0; i < bin.length; i++) {
    if (bin[i] < thr || seen[i]) continue;
    count++;
    let sp = 0; stack[sp++] = i; seen[i] = 1;
    while (sp) {
      const p = stack[--sp], x = p % w, y = (p / w) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const q = ny * w + nx;
        if (!seen[q] && bin[q] >= thr) { seen[q] = 1; stack[sp++] = q; }
      }
    }
  }
  return count;
}

// ---------- 排版 ----------
function gridLine(ctx, m, pageNo, total, title) {
  ctx.fillStyle = `rgb(${INK})`;
  ctx.font = `${Math.round(m.header * 0.45)}px "Songti SC","Songti TC",serif`;
  ctx.textBaseline = 'top';
  if (title) ctx.fillText(title, m.x0, Math.round(m.header * 0.30));
  ctx.fillStyle = GRAY;
  const t = `${pageNo} / ${total}`;
  ctx.font = `${Math.round(m.header * 0.33)}px "Songti SC",serif`;
  ctx.fillText(t, m.W - m.x0 - ctx.measureText(t).width, Math.round(m.header * 0.34));
  ctx.strokeStyle = HAIR; ctx.lineWidth = 2;
  ctx.beginPath();
  const y = m.y0 - Math.round(m.header * 0.22);
  ctx.moveTo(m.x0, y); ctx.lineTo(m.W - m.x0, y); ctx.stroke();
}

// ---------- 主流程 ----------
async function processPDF(opt, onProgress) {
  const pdf = state.pdf;
  const m = metrics(opt.cellMm, opt.paper);
  const color = opt.style === 'read' ? INK : (opt.style === 'gray' ? TRACE_GRAY : TRACE_RED);
  const gamma = opt.style === 'read' ? 1.22 : 1.50;
  const first = Math.max(1, opt.first), last = Math.min(state.pages, opt.last);

  let doc = null, firstUrl = null, sheetCount = 0, cells = 0;
  let cur = null, slot = 0;
  const [pw, ph] = PAPER[opt.paper];
  const { jsPDF } = window.jspdf;

  const ctxSheet = () => {
    const c = document.createElement('canvas');
    c.width = m.W; c.height = m.H;
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, m.W, m.H);
    return { c, g };
  };

  const flush = () => {
    if (!cur || slot === 0) return;
    const url = cur.c.toDataURL('image/jpeg', 0.86);
    if (!doc) doc = new jsPDF({ unit: 'mm', format: opt.paper.toLowerCase(), orientation: 'portrait' });
    else doc.addPage();
    doc.addImage(url, 'JPEG', 0, 0, pw, ph);
    if (!firstUrl) firstUrl = url;
    sheetCount++;
    cur = null; slot = 0;
  };

  for (let p = first; p <= last; p++) {
    onProgress(((p - first) / (last - first + 1)) * 0.80, `渲染第 ${p} 页`);
    const page = await pdf.getPage(p);
    const vp0 = page.getViewport({ scale: 1 });
    const longSide = Math.max(vp0.width, vp0.height);
    let scale = Math.min(4, 3600 / longSide);
    if (vp0.width * vp0.height * scale * scale > 12e6) scale = Math.sqrt(12e6 / (vp0.width * vp0.height));
    const vp = page.getViewport({ scale });
    const pc = document.createElement('canvas');
    pc.width = Math.round(vp.width); pc.height = Math.round(vp.height);
    const pg = pc.getContext('2d', { willReadFrequently: true });
    pg.fillStyle = '#fff'; pg.fillRect(0, 0, pc.width, pc.height);
    await page.render({ canvasContext: pg, viewport: vp }).promise;

    const sm = smallGray(pc, 1000);
    const panels = findPanels(sm).sort((a, b) => a[0] - b[0]);
    const order = (panels.length >= 2 && opt.rightFirst) ? [panels[panels.length - 1], panels[0]] : panels;

    const data = pg.getImageData(0, 0, pc.width, pc.height).data;
    const inv = 1 / sm.s;
    const slotPx = Math.round(m.cell * 0.88);

    if (window.__DBG) window.__dbg = { page: p, sm: { w: sm.w, h: sm.h, s: sm.s }, panels: order.slice() };
    for (const pb of order) {
      const cellsBox = splitCells(sm, pb, opt.ncol, opt.nrow, opt.rightFirst);
      if (window.__DBG) window.__dbg.cells = cellsBox.map(c => c.map(v => Math.round(v)));
      for (const cb of cellsBox) {
        const box = [Math.round(cb[0] * inv), Math.round(cb[1] * inv),
                     Math.round(cb[2] * inv), Math.round(cb[3] * inv)];
        const img = extractCell(data, pc.width, pc.height, box, slotPx, color, gamma, () => {});
        if (!img) continue;
        if (!cur) cur = ctxSheet();
        const k = slot;
        const cx = m.x0 + (k % m.cols) * (m.cell + m.gap);
        const cy = m.y0 + Math.floor(k / m.cols) * (m.cell + m.gap);
        drawGrid(cur.g, cx, cy, m.cell, opt.grid);
        const off = Math.round((m.cell - slotPx) / 2);
        cur.g.drawImage(img, cx + off, cy + off);
        slot++; cells++;
        if (slot >= m.per) flush();
      }
    }
    page.cleanup();
    pc.width = pc.height = 0;
  }
  flush();
  if (!doc) throw new Error('没有切出可用的字，试试调整「源页切分」或页范围');
  onProgress(1, '完成');
  return { blob: doc.output('blob'), pages: sheetCount, cells, firstUrl };
}

// ---------- UI ----------
function segVal(id) {
  const e = document.getElementById(id).querySelector('.seg.on');
  return e ? e.dataset.v : null;
}

function readOpt() {
  return {
    cellMm: parseFloat(el('cell').value),
    paper: segVal('paper'), style: segVal('style'), grid: segVal('grid'),
    ncol: Math.max(1, parseInt(el('ncol').value) || 1),
    nrow: Math.max(1, parseInt(el('nrow').value) || 1),
    rightFirst: segVal('order') === '1',
    first: Math.max(1, parseInt(el('first').value) || 1),
    last: Math.min(state.pages, parseInt(el('last').value) || state.pages),
    title: (state.name || '').replace(/\.pdf$/i, '').slice(0, 24),
  };
}

function refreshFacts() {
  const m = metrics(parseFloat(el('cell').value), segVal('paper'));
  el('f-per').textContent = `${m.cols} 列 × ${m.rows} 行 = ${m.per} 字／页`;
  el('f-pages').textContent = state.pages ? state.pages + ' 页' : '—';
}

async function loadPDF(file) {
  el('fileinfo').textContent = '正在解析…';
  try {
    const buf = await file.arrayBuffer();
    state.pdf = await pdfjsLib.getDocument({ data: buf }).promise;
    state.pages = state.pdf.numPages;
    state.name = file.name || 'example.pdf';
    el('fileinfo').textContent = `${state.name}　${state.pages} 页`;
    el('f-name').textContent = state.name;
    el('first').value = 1; el('last').value = state.pages;
    el('preview').disabled = el('gen').disabled = false;
    el('facts').hidden = false;
    refreshFacts();
  } catch (e) {
    el('fileinfo').textContent = '解析失败：' + e.message;
  }
}

async function preview() {
  if (!state.pdf) return;
  el('view').innerHTML = '<div class="ph">处理中…</div>';
  el('msg').textContent = '正在生成预览';
  try {
    const opt = readOpt();
    // 预览：自动跳过切不出字的封面/题签
    let best = null;
    for (let p = opt.first; p <= Math.min(state.pages, opt.first + 7); p++) {
      const r = await processPDF({ ...opt, first: p, last: p }, () => {});
      if (!best || r.cells > best.cells) best = { p, ...r };
      if (r.cells >= opt.ncol * opt.nrow) break;
    }
    if (!best) throw new Error('前几页没有切出可用的字');
    el('view').innerHTML = `<img src="${best.firstUrl}">`;
    el('msg').textContent = `预览取自第 ${best.p} 页，共切出 ${best.cells} 字`;
  } catch (e) {
    el('view').innerHTML = `<div class="ph">${e.message}</div>`;
    el('msg').textContent = '';
  }
}

async function generate() {
  if (!state.pdf || state.busy) return;
  state.busy = true;
  el('gen').disabled = el('preview').disabled = true;
  el('prog').style.display = 'block';
  el('dlbox').innerHTML = '';
  try {
    const opt = readOpt();
    const r = await processPDF(opt, (pct, msg) => {
      el('prog').firstElementChild.style.width = (pct * 100).toFixed(0) + '%';
      el('msg').textContent = `${msg}　${(pct * 100).toFixed(0)}%`;
    });
    const url = URL.createObjectURL(r.blob);
    const name = `${opt.title || '描摹帖'}-${opt.cellMm}mm-${r.pages}页.pdf`;
    el('dlbox').innerHTML = `<a class="dl" href="${url}" download="${name}">下载 PDF　${r.pages} 页 · ${(r.blob.size / 1048576).toFixed(1)} MB</a>`;
    el('msg').textContent = `共 ${r.cells} 字，${r.pages} 页`;
  } catch (e) {
    console.error(e);
    el('msg').textContent = '出错：' + e.message;
  } finally {
    state.busy = false;
    el('gen').disabled = el('preview').disabled = false;
  }
}

function initUI() {
  ['paper', 'style', 'grid', 'order'].forEach(id => {
    document.getElementById(id).addEventListener('click', e => {
      const t = e.target.closest('.seg'); if (!t) return;
      [...e.currentTarget.children].forEach(c => c.classList.toggle('on', c === t));
      refreshFacts();
    });
  });
  el('cell').addEventListener('input', e => { el('cellv').textContent = e.target.value; refreshFacts(); });

  const drop = el('drop'), file = el('file');
  drop.onclick = () => file.click();
  ['dragenter', 'dragover'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(t => drop.addEventListener(t, e => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', e => { const f = e.dataTransfer.files[0]; if (f) loadPDF(f); });
  file.onchange = () => { if (file.files[0]) loadPDF(file.files[0]); };

  el('sample').onclick = async e => {
    e.preventDefault();
    const r = await fetch('sample.pdf');
    const b = await r.blob();
    loadPDF(new File([b], 'sample.pdf', { type: 'application/pdf' }));
  };
  el('preview').onclick = preview;
  el('gen').onclick = generate;
  refreshFacts();
}

// 自检入口：?selftest=1 自动跑一遍示例，把结果挂到 window.__selftest
async function selfTest() {
  const out = { ok: false, steps: [] };
  const t0 = performance.now();
  try {
    const r = await fetch('sample.pdf');
    out.steps.push('fetch:' + r.status);
    const b = await r.blob();
    await loadPDF(new File([b], 'sample.pdf', { type: 'application/pdf' }));
    out.steps.push('pages:' + state.pages);
    const res = await processPDF({ ...readOpt(), ncol: 4, nrow: 8, first: 1, last: 1 }, () => {});
    out.pages = res.pages; out.cells = res.cells;
    out.bytes = res.blob.size;
    out.ms = Math.round(performance.now() - t0);
    out.ok = res.pages >= 1 && res.cells > 10 && res.blob.size > 20000;
  } catch (e) {
    out.error = String(e && e.message || e);
  }
  window.__selftest = out;
  return out;
}

window.addEventListener('DOMContentLoaded', () => {
  initUI();
  if (new URLSearchParams(location.search).has('selftest')) selfTest();
});
