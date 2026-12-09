/**
 * remote.js — Drop-in smartphone touch controller + laser pointer + QR pairing
 * for any HTML presentation. Zero external dependencies, zero CDN calls.
 *
 * Projector usage:
 *   <script src="/remote.js"></script>
 *   <script>
 *     const remote = SlideRemote.init({
 *       stageSelector: '#slideStage',
 *       getState: () => ({ id: 1, total: 10, section: 'Intro', title: 'Hello', notes: '...', controls: null }),
 *       onNav: (action, index) => { ... },
 *       onAction: (action, payload) => { ... }
 *     });
 *     // Call remote.sync() whenever slide or interactive state changes.
 *   </script>
 */
(function (global) {
  'use strict';

  /* ==========================================================================
     1. PURE-JS ISO/IEC 18004 QR CODE GENERATOR (Versions 1–6, EC L, <=134 B)
     ========================================================================== */
  const QR_VER = [
    null,
    { size: 21, dataCw: 19,  ecPerBlk: 7,  blocks: 1, align: [] },
    { size: 25, dataCw: 34,  ecPerBlk: 10, blocks: 1, align: [6, 18] },
    { size: 29, dataCw: 55,  ecPerBlk: 15, blocks: 1, align: [6, 22] },
    { size: 33, dataCw: 80,  ecPerBlk: 20, blocks: 1, align: [6, 26] },
    { size: 37, dataCw: 108, ecPerBlk: 26, blocks: 1, align: [6, 30] },
    { size: 41, dataCw: 136, ecPerBlk: 18, blocks: 2, align: [6, 34] }
  ];
  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (() => {
    let x = 1;
    for (let i = 0; i < 255; i++) { GF_EXP[i] = x; GF_LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; }
    for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
  })();
  const gfMul = (a, b) => (a === 0 || b === 0) ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
  function rsRemainder(data, ecLen) {
    let gen = [1];
    for (let i = 0; i < ecLen; i++) {
      const next = new Array(gen.length + 1).fill(0);
      const root = GF_EXP[i];
      for (let j = 0; j < gen.length; j++) { next[j] ^= gen[j]; next[j + 1] ^= gfMul(gen[j], root); }
      gen = next;
    }
    const rem = new Uint8Array(ecLen);
    for (let i = 0; i < data.length; i++) {
      const factor = data[i] ^ rem[0];
      for (let j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1];
      rem[ecLen - 1] = 0;
      if (factor !== 0) for (let j = 0; j < ecLen; j++) rem[j] ^= gfMul(gen[j + 1], factor);
    }
    return rem;
  }
  function renderQRSvg(text) {
    const bytes = Array.from(new TextEncoder().encode(text));
    let v = 1;
    while (v <= 6 && bytes.length + 2 > QR_VER[v].dataCw) v++;
    if (v > 6) return `<div style="font-size:11px;text-align:center;color:#b34712;padding:8px">URL too long (${bytes.length} B) for QR</div>`;
    const spec = QR_VER[v], n = spec.size, bits = [];
    const pushBits = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
    pushBits(0b0100, 4); pushBits(bytes.length, 8);
    for (const b of bytes) pushBits(b, 8);
    const maxBits = spec.dataCw * 8;
    for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);
    const dataBytes = [];
    for (let i = 0; i < bits.length; i += 8) {
      let b = 0; for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
      dataBytes.push(b);
    }
    const pads = [0xec, 0x11]; let pi = 0;
    while (dataBytes.length < spec.dataCw) dataBytes.push(pads[(pi++) & 1]);
    const blkLen = spec.dataCw / spec.blocks, dBlks = [], eBlks = [];
    for (let b = 0; b < spec.blocks; b++) {
      const s = dataBytes.slice(b * blkLen, (b + 1) * blkLen);
      dBlks.push(s); eBlks.push(rsRemainder(s, spec.ecPerBlk));
    }
    const cw = [];
    for (let i = 0; i < blkLen; i++) for (let b = 0; b < spec.blocks; b++) cw.push(dBlks[b][i]);
    for (let i = 0; i < spec.ecPerBlk; i++) for (let b = 0; b < spec.blocks; b++) cw.push(eBlks[b][i]);

    const mat = Array.from({ length: n }, () => new Int8Array(n));
    const fn = Array.from({ length: n }, () => new Uint8Array(n));
    const setFn = (r, c, val) => { if (r >= 0 && r < n && c >= 0 && c < n) { mat[r][c] = val ? 1 : 0; fn[r][c] = 1; } };
    const drawFinder = (r0, c0) => {
      for (let dr = -1; dr <= 7; dr++) for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr, c = c0 + dc;
        if (r < 0 || r >= n || c < 0 || c >= n) continue;
        setFn(r, c, dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)));
      }
    };
    drawFinder(0, 0); drawFinder(0, n - 7); drawFinder(n - 7, 0);
    for (let i = 8; i < n - 8; i++) { setFn(6, i, (i & 1) === 0); setFn(i, 6, (i & 1) === 0); }
    for (const r0 of spec.align) for (const c0 of spec.align) {
      if (fn[r0][c0]) continue;
      for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) setFn(r0 + dr, c0 + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
    }
    for (let i = 0; i <= 8; i++) if (i !== 6) { setFn(8, i, 0); setFn(i, 8, 0); }
    for (let i = 0; i < 8; i++) setFn(8, n - 1 - i, 0);
    for (let i = 0; i < 7; i++) setFn(n - 1 - i, 8, 0);
    setFn(4 * v + 9, 8, 1);

    let bitIdx = 0, totalBits = cw.length * 8, upward = true;
    for (let right = n - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let step = 0; step < n; step++) {
        const r = upward ? (n - 1 - step) : step;
        for (let dx = 0; dx < 2; dx++) {
          const c = right - dx;
          if (!fn[r][c]) {
            let bit = 0;
            if (bitIdx < totalBits) { bit = (cw[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1; bitIdx++; }
            mat[r][c] = bit;
          }
        }
      }
      upward = !upward;
    }
    const maskFns = [
      (r, c) => (r + c) % 2 === 0, (r, c) => r % 2 === 0, (r, c) => c % 3 === 0, (r, c) => (r + c) % 3 === 0,
      (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
      (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
      (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
      (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
    ];
    const tlCoords = [[8,0],[8,1],[8,2],[8,3],[8,4],[8,5],[8,7],[8,8],[7,8],[5,8],[4,8],[3,8],[2,8],[1,8],[0,8]];
    let bestScore = Infinity, bestGrid = null;
    for (let m = 0; m < 8; m++) {
      const g = mat.map((row, r) => row.map((val, c) => (!fn[r][c] && maskFns[m](r, c)) ? (val ^ 1) : val));
      const d5 = (0b01 << 3) | m;
      let rem = d5 << 10;
      for (let i = 14; i >= 10; i--) if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
      const fmt = ((d5 << 10) | rem) ^ 0x5412;
      const gb = i => (fmt >>> i) & 1;
      for (let i = 0; i < 15; i++) g[tlCoords[i][0]][tlCoords[i][1]] = gb(14 - i);
      for (let i = 0; i < 7; i++) g[n - 1 - i][8] = gb(14 - i);
      for (let i = 0; i < 8; i++) g[8][n - 8 + i] = gb(7 - i);
      let score = 0, dark = 0;
      for (let r = 0; r < n; r++) {
        let run = 1;
        for (let c = 0; c < n; c++) {
          dark += g[r][c];
          if (c > 0 && g[r][c] === g[r][c - 1]) { run++; if (run === 5) score += 3; else if (run > 5) score += 1; } else run = 1;
        }
      }
      score += Math.abs(dark * 2 - n * n);
      if (score < bestScore) { bestScore = score; bestGrid = g; }
    }
    const q = 3, dim = n + q * 2;
    let paths = '';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (bestGrid[r][c]) paths += `M${c + q},${r + q}h1v1h-1z`;
    return `<svg viewBox="0 0 ${dim} ${dim}" style="width:100%;height:100%;display:block" shape-rendering="crispEdges" xmlns="http://www.w3.org/2000/svg"><rect width="${dim}" height="${dim}" fill="#fff"/><path d="${paths}" fill="#0b0f14"/></svg>`;
  }

  /* ==========================================================================
     2. SHARED STYLES & HELPERS
     ========================================================================== */
  function injectStyles() {
    if (document.getElementById('sr-styles')) return;
    const style = document.createElement('style');
    style.id = 'sr-styles';
    style.textContent = `
      .sr-laser { position:absolute; left:0; top:0; pointer-events:none; z-index:999; opacity:0; will-change:transform,opacity; transition:opacity .16s ease; }
      .sr-laser.visible { opacity:1; }
      .sr-laser-dot { width:18px; height:18px; margin:-9px 0 0 -9px; border-radius:9999px; background:radial-gradient(circle,#fff 0%,#ef4444 42%,rgba(239,68,68,.25) 75%,transparent 100%); box-shadow:0 0 14px 4px rgba(239,68,68,.7),0 0 28px 8px rgba(239,68,68,.28); }
      .sr-laser-spot { width:78px; height:78px; margin:-39px 0 0 -39px; border-radius:9999px; border:3px solid rgba(224,112,22,.92); background:radial-gradient(circle,rgba(249,213,102,.22) 0%,rgba(224,112,22,.08) 70%,transparent 100%); box-shadow:0 0 20px rgba(224,112,22,.35); }
      .sr-modal-bg { position:fixed; inset:0; z-index:9999; background:rgba(15,23,42,.62); backdrop-filter:blur(4px); display:flex; align-items:center; justify-content:center; padding:16px; font-family:ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
      .sr-modal { width:100%; max-width:520px; background:#fff; color:#14213d; border:1px solid #d9d2c7; border-radius:16px; padding:20px; box-shadow:0 24px 60px rgba(0,0,0,.3); }
      .sr-modal input { width:100%; padding:7px 10px; border:1px solid #cbd5e1; border-radius:8px; font-family:ui-monospace,Menlo,Consolas,monospace; font-size:11.5px; color:#14213d; background:#f8fafc; }
      .sr-btn { cursor:pointer; border:none; border-radius:8px; padding:7px 12px; font-size:12px; font-weight:600; transition:opacity .15s; }
      .sr-btn:hover { opacity:.9; }
      .sr-sim-drawer { position:fixed; right:16px; bottom:16px; width:320px; max-width:calc(100vw - 32px); z-index:9998; border-radius:22px; background:#0f172a; color:#f1f5f9; border:2px solid #334155; padding:14px; box-shadow:0 20px 50px rgba(0,0,0,.45); font-family:ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
      .sr-pad { touch-action:none; user-select:none; -webkit-user-select:none; position:relative; width:100%; border-radius:14px; background:#020617; border:2px solid #334155; overflow:hidden; display:flex; align-items:center; justify-content:center; cursor:crosshair; }
      .sr-remote-wrap { display:flex; flex-direction:column; gap:10px; max-width:460px; margin:0 auto; padding:calc(env(safe-area-inset-top, 0px) + 22px) 14px calc(env(safe-area-inset-bottom, 0px) + 14px); height:100%; min-height:0; overflow-y:auto; -webkit-overflow-scrolling:touch; }
      .sr-remote-wrap.sr-standalone { padding-top:calc(env(safe-area-inset-top, 0px) + 38px); padding-bottom:calc(env(safe-area-inset-bottom, 0px) + 16px); }
      @media (display-mode: standalone) {
        .sr-remote-wrap { padding-top:calc(env(safe-area-inset-top, 0px) + 38px); padding-bottom:calc(env(safe-area-inset-bottom, 0px) + 16px); }
      }
      .sr-remote-wrap .sr-pad { flex:1; min-height:165px; }
      .sr-sim-wrap { display:flex; flex-direction:column; gap:9px; }
      .sr-sim-wrap .sr-pad { aspect-ratio:16/10; min-height:165px; }
      .sr-icon-btn { cursor:pointer; display:inline-flex; align-items:center; justify-content:center; min-width:32px; height:30px; padding:0 9px; border-radius:9999px; background:#1e293b; color:#cbd5e1; border:1px solid #334155; font-size:13px; font-weight:700; }
      .sr-view-bar { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:8px; flex-shrink:0; }
      .sr-view-bar.has-session { grid-template-columns:repeat(4,minmax(0,1fr)); gap:6px; }
      .sr-view-btn { cursor:pointer; display:inline-flex; align-items:center; justify-content:center; gap:5px; min-height:36px; padding:6px 8px; border-radius:10px; background:#1e293b; color:#cbd5e1; border:1px solid #334155; font:inherit; font-size:12px; font-weight:700; touch-action:manipulation; user-select:none; -webkit-user-select:none; transition:background .12s ease, border-color .12s ease, color .12s ease, transform .08s ease; }
      .sr-view-btn:active { transform:scale(0.97); }
      .sr-view-btn[aria-pressed="true"], .sr-view-btn[aria-expanded="true"] { background:#1d5ca8; border-color:#60a5fa; color:#fff; }
      .sr-view-btn.aud-live { background:rgba(21,128,61,.28); border-color:#22c55e; color:#dcfce7; }
      .sr-view-btn.aud-locked { background:rgba(180,83,9,.32); border-color:#f59e0b; color:#fef3c7; }
      .sr-view-btn:disabled { opacity:.45; cursor:default; }
      .sr-menu-section { background:#1e293b; border:1px solid #334155; border-radius:12px; padding:12px; display:flex; flex-direction:column; gap:9px; }
      .sr-status-pill { display:inline-flex; align-items:center; gap:6px; font-size:11.5px; font-weight:700; padding:3px 9px; border-radius:9999px; background:#0f172a; color:#cbd5e1; border:1px solid #334155; }
      .sr-status-pill.live { background:rgba(21,128,61,.25); color:#86efac; border-color:rgba(34,197,94,.45); }
      .sr-status-pill.locked { background:rgba(180,83,9,.28); color:#fcd34d; border-color:rgba(245,158,11,.45); }
      .sr-sim-wrap .sr-view-btn { min-height:30px; font-size:11px; padding:4px 8px; border-radius:8px; }
      .sr-phone-grid { flex:1; min-height:165px; overflow-y:auto; -webkit-overflow-scrolling:touch; overscroll-behavior:contain; display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); align-content:start; gap:8px; padding:8px; border-radius:14px; background:#020617; border:2px solid #1d5ca8; }
      .sr-phone-grid.numbered { grid-template-columns:repeat(4,minmax(0,1fr)); }
      .sr-sim-wrap .sr-phone-grid { max-height:220px; min-height:165px; }
      .sr-phone-grid-card { cursor:pointer; display:flex; flex-direction:column; justify-content:flex-start; gap:4px; min-height:74px; padding:9px 10px; border-radius:10px; background:#1e293b; border:1px solid #334155; color:#f1f5f9; text-align:left; font:inherit; touch-action:manipulation; user-select:none; -webkit-user-select:none; transition:background .1s ease, border-color .1s ease, transform .08s ease; }
      .sr-phone-grid-card:active { transform:scale(0.97); }
      .sr-phone-grid-card[aria-current="page"] { background:#1d4e89; border-color:#93c5fd; box-shadow:inset 0 0 0 1px rgba(147,197,253,.4); color:#fff; }
      .sr-phone-grid.numbered .sr-phone-grid-card { align-items:center; justify-content:center; min-height:48px; text-align:center; }
      .sr-phone-grid-num { flex:none; font-family:ui-monospace,Menlo,Consolas,monospace; font-size:11px; line-height:1.2; font-weight:800; color:#93c5fd; }
      .sr-phone-grid-card[aria-current="page"] .sr-phone-grid-num { color:#e0f2fe; }
      .sr-phone-grid-title { flex:none; font-size:12px; font-weight:600; line-height:1.3; max-height:2.6em; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
      .sr-deck-bar { display:none; align-items:center; justify-content:space-between; gap:8px; width:100%; flex-shrink:0; padding:7px 11px; border-radius:10px; background:rgba(29,92,168,.22); border:1px solid rgba(96,165,250,.45); color:#e0f2fe; font:inherit; font-size:12px; cursor:pointer; text-align:left; }
      .sr-deck-bar-title { font-weight:700; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; min-width:0; flex:1; }
      .sr-deck-bar-badge { flex:none; font-size:10.5px; font-weight:700; padding:2px 7px; border-radius:9999px; background:#1d5ca8; color:#fff; }
      .sr-install-tip { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:8px 10px; border-radius:10px; background:rgba(30,41,59,.95); border:1px solid #334155; font-size:11.5px; line-height:1.35; color:#cbd5e1; flex-shrink:0; }
      .sr-setup-wrap { display:flex; flex-direction:column; justify-content:center; gap:14px; max-width:440px; height:100%; min-height:100%; overflow-y:auto; -webkit-overflow-scrolling:touch; margin:0 auto; padding:calc(env(safe-area-inset-top, 0px) + 28px) 16px calc(env(safe-area-inset-bottom, 0px) + 20px); }
      .sr-fs-backdrop { position:fixed; inset:0; z-index:9989; background:#000; }
      .sr-fs-wrap { position:fixed !important; inset:0 !important; width:100vw !important; height:100vh !important; max-width:none !important; max-height:none !important; padding:0 !important; margin:0 !important; background:#000 !important; z-index:9990 !important; }
      .sr-fs-wrap #slideStage { border-radius:0 !important; box-shadow:none !important; }
      .sr-fs-stage { position:fixed !important; left:50% !important; top:50% !important; transform:translate(-50%,-50%) !important; width:min(100vw,calc(100vh * 16 / 9)) !important; height:min(100vh,calc(100vw * 9 / 16)) !important; max-width:none !important; max-height:none !important; margin:0 !important; border-radius:0 !important; box-shadow:none !important; z-index:9990 !important; }
      .sr-stage-fs-active, .sr-stage-fs-active body { overflow:hidden !important; }
      .sr-stage-fs-active #gridModal, .sr-stage-fs-active #handoutView, .sr-stage-fs-active .sr-grid-overlay { z-index:9995 !important; }
      .sr-grid-overlay { position:fixed; inset:0; z-index:9995; background:rgba(15,23,42,.72); backdrop-filter:blur(6px); display:flex; align-items:center; justify-content:center; padding:20px; font-family:ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
      .sr-grid-panel { width:100%; max-width:960px; max-height:85vh; overflow:auto; background:#fff; color:#14213d; border:1px solid #d9d2c7; border-radius:16px; padding:20px; box-shadow:0 24px 60px rgba(0,0,0,.35); }
      .sr-grid-cards { display:grid; grid-template-columns:repeat(auto-fill,minmax(175px,1fr)); gap:10px; margin-top:14px; }
      .sr-grid-card { cursor:pointer; text-align:left; padding:12px; border-radius:11px; border:1.5px solid #d9d2c7; background:#fdfbf6; color:#14213d; font:inherit; transition:border-color .12s, background .12s; }
      .sr-grid-card:hover { border-color:#1d5ca8; }
      .sr-grid-card[aria-current="page"] { border-color:#1d5ca8; background:#eff6ff; box-shadow:0 0 0 1px #1d5ca8; }
      .sr-setup-card { background:#0f172a; border:1px solid #334155; border-radius:18px; padding:20px; display:flex; flex-direction:column; gap:12px; box-shadow:0 18px 50px rgba(0,0,0,.4); }
      .sr-field-label { display:block; font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:.05em; color:#94a3b8; margin-bottom:5px; }
      .sr-dark-input { width:100%; padding:10px 12px; border-radius:10px; border:1px solid #475569; background:#020617; color:#f8fafc; font-family:ui-monospace,Menlo,Consolas,monospace; font-size:13px; }
      .sr-dark-input:focus { outline:2px solid #3b82f6; border-color:transparent; }
      .sr-dark-btn { cursor:pointer; border:none; border-radius:10px; padding:11px 14px; font-size:13.5px; font-weight:700; font-family:inherit; }
      .sr-dark-btn.primary { background:#1d5ca8; color:#fff; }
      .sr-dark-btn.secondary { background:#1e293b; color:#e2e8f0; border:1px solid #475569; }
      .sr-dark-btn.danger { background:rgba(185,28,28,.2); color:#fca5a5; border:1px solid rgba(248,113,113,.4); }
      .sr-settings-body { display:flex; flex-direction:column; gap:12px; padding:14px 16px 18px; overflow:auto; }
      .sr-relay-row { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:8px 10px; border-radius:9px; background:#1e293b; font-size:12px; }
      .sr-deck-item { display:flex; flex-direction:column; gap:2px; padding:10px 12px; border-radius:10px; background:#1e293b; color:#f8fafc; text-align:left; border:1px solid transparent; }
      .sr-deck-item[aria-current="true"] { background:#1d4e89; border-color:#93c5fd; }
      .sr-slide-trigger { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:2px 10px; width:100%; flex:none; min-height:48px; padding:8px 11px; border:1px solid #475569; border-radius:12px; background:#1e293b; color:#f8fafc; text-align:left; font:inherit; cursor:pointer; }
      .sr-slide-trigger:enabled::after { content:'▾'; grid-column:2; grid-row:1 / 3; color:#93c5fd; }
      .sr-up-next { grid-column:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:#94a3b8; }
      .sr-up-next:empty { display:none; }
      .sr-slide-trigger:disabled { cursor:default; border-color:#334155; opacity:1; }
      .sr-slide-meta { grid-column:1; font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:.06em; color:#93c5fd; }
      .sr-slide-title { grid-column:1; font-size:13px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .sr-slide-dialog { box-sizing:border-box; width:min(28rem,calc(100vw - 24px)); max-height:85dvh; margin:auto; padding:0; overflow:hidden; border:1px solid #475569; border-radius:16px; background:#0f172a; color:#f8fafc; font:14px/1.4 ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; box-shadow:0 16px 60px #0006; }
      .sr-slide-dialog[open] { display:flex; flex-direction:column; }
      .sr-slide-dialog::backdrop { background:rgba(2,6,23,.7); }
      .sr-slide-dialog header { display:flex; flex:none; align-items:center; justify-content:space-between; padding:8px 16px; border-bottom:1px solid #334155; }
      .sr-slide-dialog h2 { margin:0; font-family:inherit; font-size:17px; line-height:1.3; font-weight:700; color:inherit; }
      .sr-slide-dialog button { min-height:44px; border:0; font:inherit; cursor:pointer; }
      .sr-slide-close { padding:0 8px; color:#93c5fd; background:transparent; }
      .sr-slide-list { display:grid; gap:4px; padding:8px; overflow:auto; overscroll-behavior:contain; }
      .sr-slide-list button { display:flex; gap:12px; align-items:center; padding:9px 12px; border-radius:8px; background:#1e293b; color:#e2e8f0; text-align:left; overflow-wrap:anywhere; }
      .sr-slide-list button::before { content:attr(data-number); min-width:2ch; color:#93c5fd; font-weight:700; font-variant-numeric:tabular-nums; }
      .sr-slide-list.numbered { grid-template-columns:repeat(auto-fill,minmax(52px,1fr)); }
      .sr-slide-list.numbered button { justify-content:center; text-align:center; }
      .sr-slide-list button[aria-current="page"] { background:#1d4e89; box-shadow:inset 0 0 0 1px #93c5fd; color:#fff; }
      .sr-slide-list button[aria-current="page"]::before { color:#fff; }
      .sr-slide-dialog button:focus-visible, .sr-slide-trigger:focus-visible { outline:2px solid #bae6fd; outline-offset:-3px; }
      .sr-nav-btn { cursor:pointer; touch-action:manipulation; user-select:none; -webkit-user-select:none; -webkit-tap-highlight-color:transparent; transition:transform .08s ease, filter .08s ease; }
      .sr-nav-btn:active { transform:scale(0.97); filter:brightness(1.12); }
      .sr-gesture-hover { outline:2px dashed rgba(29,92,168,.65); outline-offset:4px; border-radius:8px; transition:outline-color .12s, box-shadow .12s; }
      .sr-gesture-active { outline:2.5px solid #1d5ca8; outline-offset:4px; border-radius:8px; box-shadow:0 0 0 5px rgba(29,92,168,.18); transition:outline-color .12s, box-shadow .12s; }
      .sr-gesture-hud { position:absolute; left:50%; bottom:12px; transform:translateX(-50%); z-index:998; pointer-events:none; background:rgba(15,23,42,.92); color:#f8fafc; border:1px solid #3b82f6; border-radius:9999px; padding:5px 12px; font-size:11.5px; font-weight:600; white-space:nowrap; box-shadow:0 8px 24px rgba(0,0,0,.28); opacity:0; transition:opacity .15s ease; }
      .sr-gesture-hud.visible { opacity:1; }
    `;
    document.head.appendChild(style);
  }

  const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ]);

  function sha256Hex(str) {
    const bytes = new TextEncoder().encode(String(str ?? ''));
    const bitLen = bytes.length * 8;
    const paddedLen = (((bytes.length + 9) + 63) >> 6) << 6;
    const buf = new Uint8Array(paddedLen);
    buf.set(bytes);
    buf[bytes.length] = 0x80;
    const view = new DataView(buf.buffer);
    view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
    view.setUint32(paddedLen - 4, bitLen >>> 0, false);

    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const w = new Uint32Array(64);

    for (let off = 0; off < paddedLen; off += 64) {
      for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
      for (let i = 16; i < 64; i++) {
        const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
        const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const temp2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + temp1) >>> 0;
        d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }

    return [h0, h1, h2, h3, h4, h5, h6, h7].map(v => v.toString(16).padStart(8, '0')).join('');
  }

  function deriveKeyCredentials(presenterKey) {
    const key = String(presenterKey ?? '').trim();
    if (key.length < 8) return null;
    return {
      room: 'pk_' + sha256Hex('slides-remote:room:v1:' + key).slice(0, 24),
      token: sha256Hex('slides-remote:token:v1:' + key).slice(0, 32),
      apiToken: sha256Hex('slides-remote:api:v1:' + key).slice(0, 48),
      persistent: true
    };
  }

  function encodeLivePayload(obj) {
    const bytes = new TextEncoder().encode(JSON.stringify(obj));
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function decodeLivePayload(str) {
    try {
      const raw = String(str ?? '').trim().replace(/-/g, '+').replace(/_/g, '/');
      if (!raw || raw.length > 2048) return null;
      const pad = raw.length % 4 ? '='.repeat(4 - (raw.length % 4)) : '';
      const bin = atob(raw + pad);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const parsed = JSON.parse(new TextDecoder().decode(bytes));
      return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : null;
    } catch {
      return null;
    }
  }

  function parseLiveLink(raw) {
    const text = String(raw ?? '').trim();
    if (!text) return null;
    let encoded = '';
    if (text.includes('live=')) {
      const idx = text.indexOf('#');
      const frag = idx >= 0 ? text.slice(idx + 1) : text.replace(/^[?#]/, '');
      const sp = new URLSearchParams(frag);
      encoded = (sp.get('live') || '').trim();
    } else if (/^[A-Za-z0-9_-]{20,}$/.test(text)) {
      encoded = text;
    }
    if (!encoded) return null;
    const obj = decodeLivePayload(encoded);
    if (!obj) return null;
    const relay = normalizeRelayUrl(obj.r || obj.relay || '');
    const backupRelay = normalizeRelayUrl(obj.b || obj.backup || '');
    const room = String(obj.room || '').trim();
    const token = String(obj.t || obj.token || '').trim();
    const podId = String(obj.pod || obj.podId || '').trim();
    const exp = Number.isSafeInteger(Number(obj.e)) && Number(obj.e) > 0 ? Number(obj.e) : null;
    const persistent = Boolean(obj.p) && !podId;
    if (!relay || !room || token.length < 6) return null;
    return { relay, backupRelay, room, token, podId, exp, persistent };
  }

  function normalizeRelayUrl(u) {
    const s = String(u ?? '').trim().replace(/\/+$/, '');
    return /^https?:\/\//i.test(s) ? s : '';
  }

  function parseSetupInput(raw) {
    const text = String(raw ?? '').trim();
    if (!text) return { key: '', extraRelays: [] };
    if (text.startsWith('{')) {
      try {
        const obj = JSON.parse(text);
        const key = String(obj.key || obj.presenterKey || obj.k || '').trim();
        const rawRelays = Array.isArray(obj.relays) ? obj.relays : (obj.relay ? [obj.relay] : []);
        const extraRelays = rawRelays.map(normalizeRelayUrl).filter(Boolean);
        return { key, extraRelays };
      } catch {}
    }
    if (/^https?:\/\//i.test(text) || text.startsWith('#') || text.includes('k=')) {
      try {
        const u = /^https?:\/\//i.test(text) ? new URL(text) : new URL('https://example.invalid/' + (text.startsWith('#') ? text : '#' + text));
        const hashParams = new URLSearchParams(u.hash.replace(/^#/, ''));
        const key = (hashParams.get('k') || hashParams.get('key') || u.searchParams.get('k') || u.searchParams.get('key') || '').trim();
        if (key) {
          const relays = [];
          const collect = (v) => {
            if (!v) return;
            for (const part of v.split(',')) {
              const norm = normalizeRelayUrl(part);
              if (norm) relays.push(norm);
            }
          };
          collect(hashParams.get('r'));
          collect(hashParams.get('relays'));
          collect(u.searchParams.get('r'));
          collect(u.searchParams.get('relays'));
          if (/^https?:\/\//i.test(text)) {
            const originNorm = normalizeRelayUrl(u.origin);
            if (originNorm) relays.push(originNorm);
          }
          return { key, extraRelays: Array.from(new Set(relays)) };
        }
      } catch {}
    }
    const envMatch = text.match(/^(?:export\s+)?PRESENTER_KEY\s*=\s*["']?([^"'\s]+)["']?/m);
    if (envMatch) return { key: envMatch[1].trim(), extraRelays: [] };
    return { key: text, extraRelays: [] };
  }

  function randId(len) {
    const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
    const arr = new Uint8Array(len);
    crypto.getRandomValues(arr);
    return Array.from(arr, b => chars[b % chars.length]).join('');
  }

  function esc(str) {
    return String(str ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
  }

  function buildWsUrl(base, room, token, role, extra = {}) {
    if (!base || !/^https?:\/\//i.test(base)) return null;
    const clean = base.replace(/\/+$/, '');
    const proto = clean.startsWith('https://') ? 'wss://' : 'ws://';
    const host = clean.replace(/^https?:\/\//i, '');
    let url = `${proto}${host}/ws?room=${encodeURIComponent(room)}&token=${encodeURIComponent(token)}&role=${role}`;
    if (extra.deckId) url += `&deckId=${encodeURIComponent(extra.deckId)}`;
    if (extra.deckTitle) url += `&deckTitle=${encodeURIComponent(String(extra.deckTitle).slice(0, 120))}`;
    if (extra.podId) url += `&podium=${encodeURIComponent(extra.podId)}`;
    if (extra.exp) url += `&e=${encodeURIComponent(String(extra.exp))}`;
    return url;
  }

  /* ==========================================================================
     3. SHARED PHONE CONTROLLER UI (Used on /remote AND in Simulator Drawer)
     ========================================================================== */
  const criticalCommands = new Set(['nav', 'view', 'action', 'demo1', 'qa_prompt', 'audit_limit', 'handout']);
  const nextFrame = fn => global.requestAnimationFrame ? global.requestAnimationFrame(fn) : setTimeout(fn, 16);
  const cancelFrame = id => global.cancelAnimationFrame ? global.cancelAnimationFrame(id) : clearTimeout(id);

  function retryDelay(connection) {
    const delay = connection.backoffMs;
    connection.backoffMs = Math.min(4000, delay * 2);
    return Math.round(delay * (0.8 + Math.random() * 0.2));
  }

  function monitorSocket(sock, reconnect, onRtt) {
    let sentAt = 0, deadline, confirmed = false;
    function probe(urgent = true) {
      if (sock.readyState !== WebSocket.OPEN) return;
      if (deadline) return;
      sentAt = Date.now();
      try { sock.send(JSON.stringify({ type: 'ping', ts: sentAt })); }
      catch { reconnect(); return; }
      // Older relays do not implement pong. Probe them on wake, without
      // repeatedly disconnecting an otherwise healthy legacy session.
      if (urgent || confirmed) deadline = setTimeout(reconnect, 650);
    }
    const interval = setInterval(() => probe(false), 12000);
    return {
      probe,
      receive(msg) {
        if (msg.type !== 'pong') return false;
        if (msg.ts === sentAt || msg.ts == null) {
          confirmed = true;
          clearTimeout(deadline);
          deadline = null;
          onRtt?.(Math.max(0, Date.now() - sentAt));
        }
        return true;
      },
      noteActivity() {
        if (deadline) {
          clearTimeout(deadline);
          deadline = null;
        }
      },
      stop() { clearInterval(interval); clearTimeout(deadline); }
    };
  }

  function mountSlidePicker(trigger, sendMsg) {
    injectStyles();
    trigger.classList.add('sr-slide-trigger');
    trigger.disabled = true;
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.title = 'Choose a slide';
    trigger.innerHTML = `<span class="sr-slide-meta">Waiting for deck…</span><strong class="sr-slide-title">—</strong><small class="sr-up-next"></small>`;

    const dialog = document.createElement('dialog');
    dialog.className = 'sr-slide-dialog';
    dialog.setAttribute('aria-label', 'Choose a slide');
    dialog.innerHTML = `<header><h2>Choose a slide</h2><button type="button" class="sr-slide-close">Close</button></header>
      <div class="sr-slide-list"></div>`;
    trigger.after(dialog);
    const list = dialog.querySelector('.sr-slide-list');
    let state = null;
    let connected = false;

    function currentIndex() {
      return state?.index ?? (Number(state?.id) - 1);
    }

    function updateAvailability() {
      trigger.disabled = !connected || !Number.isSafeInteger(state?.total) || state.total < 1 || state.canGoto === false;
      if (trigger.disabled && dialog.open) dialog.close();
    }

    function renderList() {
      const titles = state.slideTitles;
      const hasTitles = Array.isArray(titles) && titles.length === state.total;
      list.classList.toggle('numbered', !hasTitles);
      while (list.childElementCount > state.total) list.lastElementChild.remove();
      for (let index = 0; index < state.total; index++) {
        let choice = list.children[index];
        if (!choice) {
          choice = document.createElement('button');
          choice.type = 'button';
          choice.dataset.slideIndex = index;
          choice.dataset.number = index + 1;
          list.appendChild(choice);
        }
        const title = hasTitles ? (titles[index] || '') : '';
        if (choice.textContent !== title) choice.textContent = title;
        choice.setAttribute('aria-label', `Slide ${index + 1}${title ? ' · ' + title : ''}`);
        if (index === currentIndex()) choice.setAttribute('aria-current', 'page');
        else choice.removeAttribute('aria-current');
      }
    }

    trigger.addEventListener('click', () => {
      renderList();
      dialog.showModal();
      const current = list.querySelector('[aria-current]') || list.firstElementChild;
      current.focus({ preventScroll: true });
      current.scrollIntoView({ block: 'center' });
    });
    // In the simulator the deck's keyboard shortcuts share this document.
    for (const element of [trigger, dialog]) {
      element.addEventListener('keydown', event => event.stopPropagation());
    }
    dialog.querySelector('.sr-slide-close').addEventListener('click', () => dialog.close());
    list.addEventListener('click', event => {
      const choice = event.target.closest('[data-slide-index]');
      if (!choice || trigger.disabled) return;
      const index = Number(choice.dataset.slideIndex);
      dialog.close();
      if (index !== currentIndex()) {
        navigator.vibrate?.(12);
        sendMsg({ type: 'nav', action: 'goto', index });
      }
    });

    return {
      renderState(nextState) {
        state = nextState;
        const position = state.id ?? (Number.isInteger(state.index) ? state.index + 1 : '?');
        trigger.querySelector('.sr-slide-meta').textContent = `Slide ${position} / ${state.total ?? '?'}${state.section ? ' · ' + state.section : ''}`;
        trigger.querySelector('.sr-slide-title').textContent = state.title || '—';
        const nextTitle = state.slideTitles?.[currentIndex() + 1] || state.nextTitle;
        trigger.querySelector('.sr-up-next').textContent = nextTitle ? 'Next: ' + nextTitle : '';
        const progress = Number.isInteger(state.total) && state.total > 0
          ? clampNum(((currentIndex() + 1) / state.total) * 100, 0, 100)
          : 0;
        trigger.style.backgroundImage = progress > 0 ? 'linear-gradient(#60a5fa,#60a5fa)' : 'none';
        trigger.style.backgroundSize = progress > 0 ? `${progress.toFixed(1)}% 2px` : '0 2px';
        trigger.style.backgroundPosition = 'left bottom';
        trigger.style.backgroundRepeat = 'no-repeat';
        updateAvailability();
        if (dialog.open) renderList();
      },
      reset(metaText = 'Waiting for presentation…') {
        state = null;
        trigger.querySelector('.sr-up-next').textContent = '';
        trigger.querySelector('.sr-slide-meta').textContent = metaText;
        trigger.querySelector('.sr-slide-title').textContent = '—';
        trigger.style.backgroundSize = '0 2px';
        updateAvailability();
      },
      setConnected(value) {
        connected = value;
        updateAvailability();
      }
    };
  }

  function createControllerUI(mountEl, { isSim, sendMsg, onCloseSim, onReconnect, onOpenSettings, onOpenDeckPicker, onOpenSessionMenu }) {
    injectStyles();
    let pointerMode = 'dot';
    const read = key => { try { return !isSim && global.sessionStorage?.getItem(key); } catch {} };
    const save = (key, value) => { try { if (!isSim) global.sessionStorage?.setItem(key, value); } catch {} };
    let notesOpen = read('sr_notes_open') === '1';
    let elapsed = Number(read('sr_timer_elapsed')) || 0;
    let started = Number(read('sr_timer_started')) || 0;
    let timerId;

    const prevStyle = isSim
      ? 'min-height:56px;border-radius:12px;background:#1e293b;border:1px solid #334155;color:#f8fafc;font-weight:700;font-size:14px'
      : 'min-height:clamp(92px,16dvh,140px);border-radius:16px;background:#1e293b;border:1.5px solid #475569;color:#f8fafc;font-weight:700;font-size:18px';
    const nextStyle = isSim
      ? 'min-height:56px;border-radius:12px;background:#1d5ca8;border:none;color:#fff;font-weight:800;font-size:16px'
      : 'min-height:clamp(92px,16dvh,140px);border-radius:16px;background:#1d5ca8;border:none;color:#fff;font-weight:800;font-size:21px;box-shadow:0 6px 20px rgba(29,92,168,.35)';

    mountEl.innerHTML = `<div class="${isSim ? 'sr-sim-wrap' : ('sr-remote-wrap' + (isStandalonePwa() ? ' sr-standalone' : ''))}">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-shrink:0">
        <button type="button" data-sr="conn" title="Check connection" style="border:none;background:transparent;cursor:pointer;display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:700;min-width:0;color:${isSim ? '#86efac' : '#fcd34d'}">
          <span style="width:8px;height:8px;flex:none;border-radius:9999px;background:${isSim ? '#22c55e' : '#f59e0b'}"></span>
          <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${isSim ? 'Phone Simulator' : 'Connecting…'}</span>
        </button>
        <div style="display:flex;align-items:center;gap:6px;flex:none">
          <button data-sr="timer" style="cursor:pointer;font-family:ui-monospace,monospace;font-size:11.5px;height:30px;padding:0 10px;border-radius:9999px;background:#1e293b;color:#cbd5e1;border:1px solid #334155">00:00 ▸</button>
          ${onOpenSettings ? `<button type="button" data-sr="openSettings" class="sr-icon-btn" aria-label="Remote settings" title="Settings">⚙</button>` : ''}
          ${isSim ? `<button data-sr="closeSim" style="cursor:pointer;background:transparent;border:none;color:#94a3b8;font-size:12px;padding:3px 6px">✕</button>` : ''}
        </div>
      </div>

      <small data-sr="delivery" role="status" style="display:none;color:#fcd34d"></small>
      <div data-sr="installTip" style="display:none"></div>

      <button type="button" data-sr="deckBar" class="sr-deck-bar" aria-haspopup="dialog">
        <span data-sr="deckBarTitle" class="sr-deck-bar-title"></span>
        <span data-sr="deckBarBadge" class="sr-deck-bar-badge"></span>
      </button>

      <button type="button" data-sr="chooseSlide"></button>
      ${onOpenSessionMenu ? `<section data-sr="waitingPodium" style="padding:11px 12px;background:#1e293b;border:1px solid #334155;border-radius:12px;display:flex;flex-direction:column;gap:7px">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
          <strong style="font-size:12.5px;color:#f8fafc">Connect a Projector</strong>
          <small data-sr="waitingHint" style="font-size:11px;color:#94a3b8">Press R on projector</small>
        </div>
        <button type="button" class="sr-dark-btn primary" data-sr="getPodium" style="padding:9px 12px;font-size:13px">Get 6-Digit Podium Code</button>
        <output data-sr="waitingCode" aria-live="polite" style="display:none;text-align:center;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:28px;font-weight:800;letter-spacing:.18em;color:#f8fafc;font-variant-numeric:tabular-nums"></output>
        <small data-sr="waitingRelay" style="display:none;text-align:center;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11px;color:#94a3b8;word-break:break-all;user-select:all"></small>
      </section>` : ''}

      <div class="sr-view-bar${onOpenSessionMenu ? ' has-session' : ''}">
        <button type="button" data-sr="toggleGrid" class="sr-view-btn" aria-pressed="false" title="Toggle slide grid overview"${isSim ? '' : ' disabled'}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="1.8" y="1.8" width="5" height="5" rx="1"/><rect x="9.2" y="1.8" width="5" height="5" rx="1"/><rect x="1.8" y="9.2" width="5" height="5" rx="1"/><rect x="9.2" y="9.2" width="5" height="5" rx="1"/></svg>
          <span>Grid</span>
        </button>
        <button type="button" data-sr="toggleFull" class="sr-view-btn" aria-pressed="false" title="Toggle fullscreen"${isSim ? '' : ' disabled'}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 6V2.5A.5.5 0 0 1 2.5 2H6M10 2h3.5a.5.5 0 0 1 .5.5V6M14 10v3.5a.5.5 0 0 1-.5.5H10M6 14H2.5a.5.5 0 0 1-.5-.5V10"/></svg>
          <span>Full</span>
        </button>
        <button type="button" data-sr="toggleNotes" class="sr-view-btn" aria-expanded="false" title="Toggle speaker notes">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><rect x="2.2" y="2" width="11.6" height="12" rx="1.6"/><path d="M5 5.5h6M5 8.2h6M5 10.9h4"/></svg>
          <span>Notes</span>
        </button>
        ${onOpenSessionMenu ? `<button type="button" data-sr="openSession" class="sr-view-btn" aria-haspopup="dialog" title="Audience QR and Podium menu">
          <span data-sr="sessionDot" style="width:7px;height:7px;border-radius:9999px;background:#64748b;flex:none"></span>
          <span data-sr="sessionLabel" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">Audience</span>
        </button>` : ''}
      </div>

      <div data-sr="notesCard" style="display:none;border-radius:12px;background:rgba(30,41,59,.9);border:1px solid #334155;padding:9px 12px;max-height:22dvh;overflow-y:auto;flex-shrink:0">
        <div style="font-size:10px;text-transform:uppercase;letter-spacing:.06em;font-weight:700;color:#94a3b8;margin-bottom:4px">Speaker Notes</div>
        <div data-sr="notes" style="font-size:12.5px;line-height:1.45;color:#e2e8f0"></div>
      </div>

      <div data-sr="controls" style="display:none;border-radius:12px;background:rgba(23,37,84,.65);border:1px solid #1d5ca8;padding:9px 10px;flex-direction:column;gap:8px;flex-shrink:0"></div>

      <div data-sr="padPanel" style="display:flex;flex-direction:column;${isSim ? '' : 'flex:1;min-height:0;'}">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:5px;font-size:11px;color:#94a3b8;flex-shrink:0">
          <span style="font-weight:600">Touchpad Laser Pointer</span>
          <div style="display:flex;gap:4px">
            <button data-sr="modeDot" style="cursor:pointer;border:none;padding:3px 9px;border-radius:6px;font-size:10.5px;font-weight:700;background:#ef4444;color:#fff">Dot</button>
            <button data-sr="modeSpot" style="cursor:pointer;border:none;padding:3px 9px;border-radius:6px;font-size:10.5px;font-weight:700;background:#1e293b;color:#94a3b8">Spotlight</button>
          </div>
        </div>
        <div data-sr="pad" class="sr-pad">
          <div style="position:absolute;inset:0;opacity:.16;pointer-events:none;background-image:linear-gradient(to right,#64748b 1px,transparent 1px),linear-gradient(to bottom,#64748b 1px,transparent 1px);background-size:25% 25%"></div>
          <span data-sr="padHint" style="font-size:11.5px;color:#64748b;pointer-events:none;text-align:center;padding:0 12px">Drag finger here to point on slide</span>
          <div data-sr="thumb" style="display:none;position:absolute;left:0;top:0;width:16px;height:16px;margin:-8px 0 0 -8px;border-radius:9999px;background:#ef4444;box-shadow:0 0 0 4px rgba(239,68,68,.3);pointer-events:none"></div>
        </div>
      </div>

      <div data-sr="gridPanel" style="display:none;flex-direction:column;${isSim ? '' : 'flex:1;min-height:0;'}">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:5px;font-size:11px;color:#94a3b8;flex-shrink:0">
          <span data-sr="gridPanelTitle" style="font-weight:700;color:#93c5fd">Slide Grid · Tap a slide to jump</span>
          <button type="button" data-sr="closeGridPanel" style="cursor:pointer;border:1px solid #334155;padding:3px 9px;border-radius:6px;font-size:10.5px;font-weight:700;background:#1e293b;color:#cbd5e1">Pointer</button>
        </div>
        <div data-sr="phoneGrid" class="sr-phone-grid" role="region" aria-label="Slide grid"></div>
      </div>

      <div style="display:grid;grid-template-columns:1fr 1.85fr;gap:10px;flex-shrink:0">
        <button data-sr="prev" class="sr-nav-btn" style="${prevStyle}">← Prev</button>
        <button data-sr="next" class="sr-nav-btn" style="${nextStyle}">Next →</button>
      </div>
    </div>`;

    const q = name => mountEl.querySelector(`[data-sr="${name}"]`);
    const pad = q('pad'), thumb = q('thumb'), modeDot = q('modeDot'), modeSpot = q('modeSpot');
    const padPanel = q('padPanel'), gridPanel = q('gridPanel'), phoneGrid = q('phoneGrid'), gridPanelTitle = q('gridPanelTitle');
    const notesBtn = q('toggleNotes'), notesCard = q('notesCard');
    const gridBtn = q('toggleGrid'), fullBtn = q('toggleFull');
    const deckBar = q('deckBar'), deckBarTitle = q('deckBarTitle'), deckBarBadge = q('deckBarBadge');
    const installTip = q('installTip');
    const picker = mountSlidePicker(q('chooseSlide'), sendMsg);
    picker.setConnected(isSim);

    let lastRenderedState = null;
    let phoneGridOpen = false;
    let serverControlsGrid = false;

    function getStateCurrentIndex(st) {
      if (!st) return -1;
      if (Number.isInteger(st.index)) return st.index;
      if (Number.isInteger(st.id)) return st.id - 1;
      return -1;
    }

    function renderPhoneGrid(st, scrollToActive) {
      if (!phoneGrid) return;
      const total = Number.isSafeInteger(st?.total) && st.total > 0 ? st.total : 0;
      const titles = Array.isArray(st?.slideTitles) && st.slideTitles.length === total ? st.slideTitles : null;
      const currentIdx = getStateCurrentIndex(st);
      if (gridPanelTitle) {
        gridPanelTitle.textContent = total ? `Slide Grid (${total}) · Tap to jump` : 'Slide Grid · Tap to jump';
      }
      phoneGrid.classList.toggle('numbered', !titles);
      if (total === 0) {
        phoneGrid.innerHTML = '<div style="grid-column:1 / -1;padding:18px;text-align:center;font-size:12.5px;color:#94a3b8">No slides reported yet.</div>';
        return;
      }
      // Rebuild cleanly when count or layout mode changes; otherwise update in place to preserve scroll
      const hasTitleEl = Boolean(phoneGrid.firstElementChild?.querySelector?.('.sr-phone-grid-title'));
      const needsRebuild = phoneGrid.childElementCount !== total || !phoneGrid.firstElementChild?.dataset?.gridIndex || hasTitleEl !== Boolean(titles);
      if (needsRebuild) {
        phoneGrid.innerHTML = '';
        for (let i = 0; i < total; i++) {
          const card = document.createElement('button');
          card.type = 'button';
          card.className = 'sr-phone-grid-card';
          card.dataset.gridIndex = String(i);
          const numEl = document.createElement('span');
          numEl.className = 'sr-phone-grid-num';
          numEl.textContent = `#${i + 1}`;
          card.appendChild(numEl);
          if (titles) {
            const titleEl = document.createElement('span');
            titleEl.className = 'sr-phone-grid-title';
            titleEl.textContent = titles[i] || `Slide ${i + 1}`;
            card.appendChild(titleEl);
          }
          phoneGrid.appendChild(card);
        }
      }
      for (let i = 0; i < total; i++) {
        const card = phoneGrid.children[i];
        const title = titles ? (titles[i] || `Slide ${i + 1}`) : '';
        if (titles) {
          const titleEl = card.querySelector('.sr-phone-grid-title');
          if (titleEl && titleEl.textContent !== title) titleEl.textContent = title;
        }
        card.setAttribute('aria-label', `Slide ${i + 1}${title ? ' · ' + title : ''}`);
        if (i === currentIdx) card.setAttribute('aria-current', 'page');
        else card.removeAttribute('aria-current');
      }
      if (scrollToActive) {
        const cur = phoneGrid.querySelector('[aria-current="page"]');
        cur?.scrollIntoView?.({ block: 'center', behavior: 'auto' });
      }
    }

    function setPhoneGridVisible(open, st) {
      const wasOpen = phoneGridOpen;
      phoneGridOpen = Boolean(open);
      gridBtn?.setAttribute('aria-pressed', String(phoneGridOpen));
      if (padPanel) padPanel.style.display = phoneGridOpen ? 'none' : 'flex';
      if (gridPanel) gridPanel.style.display = phoneGridOpen ? 'flex' : 'none';
      if (phoneGridOpen) {
        renderPhoneGrid(st || lastRenderedState, !wasOpen);
      }
    }

    q('conn').addEventListener('click', () => onReconnect?.());
    notesCard.style.display = notesOpen ? 'block' : 'none';
    notesBtn.setAttribute('aria-expanded', String(notesOpen));
    notesBtn?.addEventListener('click', () => {
      notesOpen = !notesOpen;
      save('sr_notes_open', notesOpen ? '1' : '0');
      notesCard.style.display = notesOpen ? 'block' : 'none';
      notesBtn.setAttribute?.('aria-expanded', String(notesOpen));
    });

    gridBtn?.addEventListener('click', () => {
      if (gridBtn.disabled) return;
      navigator.vibrate?.(10);
      sendMsg({ type: 'view', action: 'grid' });
      if (!serverControlsGrid) setPhoneGridVisible(!phoneGridOpen);
    });

    q('closeGridPanel')?.addEventListener('click', () => {
      navigator.vibrate?.(10);
      sendMsg({ type: 'view', action: 'grid', open: false });
      setPhoneGridVisible(false);
    });

    phoneGrid?.addEventListener('click', (e) => {
      const card = e.target.closest?.('[data-grid-index]');
      if (!card) return;
      const index = Number(card.dataset.gridIndex);
      if (!Number.isInteger(index) || index < 0) return;
      navigator.vibrate?.(12);
      const cur = getStateCurrentIndex(lastRenderedState);
      if (index === cur) {
        sendMsg({ type: 'view', action: 'grid', open: false });
      } else {
        sendMsg({ type: 'nav', action: 'goto', index });
      }
      setPhoneGridVisible(false);
    });

    fullBtn?.addEventListener('click', () => {
      if (fullBtn.disabled) return;
      navigator.vibrate?.(10);
      sendMsg({ type: 'view', action: 'fullscreen' });
    });

    q('openSettings')?.addEventListener('click', () => onOpenSettings?.());
    q('openSession')?.addEventListener('click', () => onOpenSessionMenu?.());
    deckBar?.addEventListener('click', () => onOpenDeckPicker?.());
    q('closeSim')?.addEventListener('click', () => onCloseSim?.());
    q('prev').addEventListener('click', () => { navigator.vibrate?.(12); sendMsg({ type: 'nav', action: 'prev' }); });
    q('next').addEventListener('click', () => { navigator.vibrate?.(12); sendMsg({ type: 'nav', action: 'next' }); });

    const setMode = (m) => {
      pointerMode = m;
      modeDot.style.background = m === 'dot' ? '#ef4444' : '#1e293b';
      modeDot.style.color = m === 'dot' ? '#fff' : '#94a3b8';
      modeSpot.style.background = m === 'spotlight' ? '#e07016' : '#1e293b';
      modeSpot.style.color = m === 'spotlight' ? '#fff' : '#94a3b8';
    };
    modeDot.addEventListener('click', () => setMode('dot'));
    modeSpot.addEventListener('click', () => setMode('spotlight'));

    const timerBtn = q('timer');
    const drawTimer = () => {
      const seconds = Math.floor((elapsed + (started ? Date.now() - started : 0)) / 1000);
      const m = String(Math.floor(seconds / 60)).padStart(2, '0');
      const s = String(seconds % 60).padStart(2, '0');
      timerBtn.textContent = `${m}:${s} ${started ? '❚❚' : '▸'}`;
    };
    const refreshTimer = () => {
      clearInterval(timerId);
      drawTimer();
      if (started) timerId = setInterval(drawTimer, 1000);
    };
    refreshTimer();
    timerBtn.addEventListener('click', () => {
      if (started) {
        elapsed += Date.now() - started;
        started = 0;
      } else started = Date.now();
      save('sr_timer_elapsed', elapsed);
      save('sr_timer_started', started);
      refreshTimer();
    });

    // Pointer / touch tracking (with lossless relative drag + tap detection)
    const padHint = q('padHint');
    let dragging = false, lastSent = 0, downTime = 0, downX = 0, downY = 0, prevX = 0, prevY = 0, accDx = 0, accDy = 0, moved = false;
    let padRect, moveFrame, activePointer;
    const invalidatePad = () => { padRect = null; };
    global.addEventListener?.('resize', invalidatePad);
    const roundWire = n => Math.round(n * 10000) / 10000;
    const padPos = (cx, cy) => {
      const r = padRect || (padRect = pad.getBoundingClientRect());
      const w = r.width || 1, h = r.height || 1;
      return [
        roundWire(Math.max(0, Math.min(1, (cx - r.left) / w))),
        roundWire(Math.max(0, Math.min(1, (cy - r.top) / h)))
      ];
    };
    const showThumb = (nx, ny) => {
      thumb.style.display = 'block';
      thumb.style.transform = `translate3d(${nx * padRect.width}px,${ny * padRect.height}px,0)`;
    };
    pad.addEventListener('pointerdown', e => {
      if (dragging) return;
      invalidatePad();
      activePointer = e.pointerId;
      dragging = true;
      moved = false;
      downTime = performance.now();
      pad.setPointerCapture?.(e.pointerId);
      const [nx, ny] = padPos(e.clientX, e.clientY);
      downX = prevX = nx;
      downY = prevY = ny;
      accDx = 0;
      accDy = 0;
      lastSent = downTime;
      showThumb(nx, ny);
      sendMsg({ type: 'pointer', phase: 'start', x: nx, y: ny, dx: 0, dy: 0, mode: pointerMode });
    });
    pad.addEventListener('pointermove', e => {
      if (!dragging || e.pointerId !== activePointer) return;
      const sample = e.getCoalescedEvents?.().at(-1) || e;
      const [nx, ny] = padPos(sample.clientX, sample.clientY);
      accDx += nx - prevX;
      accDy += ny - prevY;
      prevX = nx;
      prevY = ny;
      if (!moved && Math.hypot(nx - downX, ny - downY) > 0.03) moved = true;
      if (moveFrame == null) moveFrame = nextFrame(flushMove);
    });
    function flushMove() {
      moveFrame = null;
      if (!dragging) return;
      if (padRect) showThumb(prevX, prevY);
      const now = performance.now();
      if (now - lastSent < 15) {
        moveFrame = nextFrame(flushMove);
        return;
      }
      const sent = sendMsg({ type: 'pointer', phase: 'move', x: prevX, y: prevY, dx: roundWire(accDx), dy: roundWire(accDy), mode: pointerMode });
      if (sent !== false) {
        accDx = 0;
        accDy = 0;
      }
      lastSent = now;
    }
    const endDrag = (id, isCancel) => {
      if (!dragging || id !== activePointer) return;
      dragging = false;
      cancelFrame(moveFrame);
      moveFrame = null;
      thumb.style.display = 'none';
      if (moved && (accDx !== 0 || accDy !== 0)) {
        sendMsg({ type: 'pointer', phase: 'move', x: prevX, y: prevY, dx: roundWire(accDx), dy: roundWire(accDy), mode: pointerMode });
        accDx = 0;
        accDy = 0;
      }
      if (!isCancel && !moved && (performance.now() - downTime) < 350) {
        navigator.vibrate?.(10);
        sendMsg({ type: 'pointer_tap', x: prevX, y: prevY, mode: pointerMode });
      }
      sendMsg({ type: 'pointer_hide' });
    };
    pad.addEventListener('pointerup', e => endDrag(e.pointerId, false));
    pad.addEventListener('pointercancel', e => endDrag(e.pointerId, true));
    pad.addEventListener('lostpointercapture', e => endDrag(e.pointerId, true));

    function setGestureState(msg) {
      if (msg && msg.active) {
        pad.style.borderColor = '#3b82f6';
        pad.style.boxShadow = '0 0 0 2px rgba(59,130,246,.35)';
        if (padHint) {
          padHint.textContent = `${msg.label || 'Control'} · ${msg.hint || 'Drag to adjust · tap away to release'}`;
          padHint.style.color = '#93c5fd';
        }
      } else {
        pad.style.borderColor = '#334155';
        pad.style.boxShadow = 'none';
        if (padHint) {
          padHint.textContent = 'Drag finger here to point on slide';
          padHint.style.color = '#64748b';
        }
      }
    }

    function setConnectionStatus(status, peers, customLabel) {
      if (isSim) return;
      const isLive = status === 'connected' && peers > 0;
      picker.setConnected(isLive);
      if (gridBtn) gridBtn.disabled = !isLive;
      if (fullBtn) fullBtn.disabled = !isLive;
      const el = q('conn');
      if (isLive) {
        el.style.color = '#86efac';
        el.innerHTML = `<span style="width:8px;height:8px;flex:none;border-radius:9999px;background:#22c55e"></span><span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(customLabel || 'Connected to Projector')}</span>`;
      } else if (status === 'connected') {
        el.style.color = '#fcd34d';
        el.innerHTML = `<span style="width:8px;height:8px;flex:none;border-radius:9999px;background:#f59e0b"></span><span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(customLabel || 'Relay ready · waiting for presentation')}</span>`;
      } else {
        el.style.color = '#fca5a5';
        el.innerHTML = `<span style="width:8px;height:8px;flex:none;border-radius:9999px;background:#ef4444"></span><span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(customLabel || 'Reconnecting…')}</span>`;
      }
    }

    function setDeckBar({ visible, title, badge }) {
      if (!deckBar) return;
      if (!visible) {
        deckBar.style.display = 'none';
        return;
      }
      deckBar.style.display = 'flex';
      deckBarTitle.textContent = title || 'Presentation';
      deckBarBadge.textContent = badge || 'Switch ▾';
    }

    function resetState(metaText) {
      lastRenderedState = null;
      serverControlsGrid = false;
      picker.reset(metaText);
      setPhoneGridVisible(false);
      fullBtn?.setAttribute('aria-pressed', 'false');
      const notesEl = q('notes');
      if (notesEl) notesEl.textContent = 'Waiting for presentation…';
      const box = q('controls');
      if (box) { box.style.display = 'none'; box.innerHTML = ''; }
      setGestureState({ active: false });
    }

    function renderState(st) {
      lastRenderedState = st;
      picker.renderState(st);
      if ('gridOpen' in st) {
        serverControlsGrid = true;
        setPhoneGridVisible(Boolean(st.gridOpen), st);
      } else if (phoneGridOpen) {
        renderPhoneGrid(st, false);
      }
      if (fullBtn) fullBtn.setAttribute('aria-pressed', String(Boolean(st.fullscreen)));
      q('notes').textContent = st.notes || 'No speaker notes on this slide.';

      const box = q('controls');
      if (st.controls && Array.isArray(st.controls.items) && st.controls.items.length > 0) {
        box.style.display = 'flex';
        box.innerHTML = `<div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#93c5fd">${esc(st.controls.title || 'Live Controls')}</div>`;

        const btnRow = document.createElement('div');
        btnRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px';
        let hasButtons = false;

        st.controls.items.forEach(item => {
          if (item.type === 'slider') {
            const row = document.createElement('div');
            row.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:11.5px;color:#cbd5e1';
            const lbl = document.createElement('span');
            lbl.style.cssText = 'min-width:74px;font-family:ui-monospace,monospace';
            lbl.textContent = `${item.label}: ${item.value}${item.suffix || ''}`;
            const inp = document.createElement('input');
            inp.type = 'range';
            inp.min = item.min; inp.max = item.max; inp.step = item.step || 1; inp.value = item.value;
            inp.style.flex = '1';
            inp.addEventListener('input', () => {
              const val = parseFloat(inp.value);
              lbl.textContent = `${item.label}: ${val}${item.suffix || ''}`;
              sendMsg({ type: 'action', action: item.action, payload: val });
            });
            row.append(lbl, inp);
            box.appendChild(row);
          } else {
            hasButtons = true;
            const b = document.createElement('button');
            b.textContent = item.label;
            const bg = item.active ? (item.color || '#1d5ca8') : (item.primary ? '#1d5ca8' : '#0f172a');
            const fg = (item.active || item.primary) ? '#fff' : '#e2e8f0';
            b.style.cssText = `cursor:pointer;border:1px solid ${item.active || item.primary ? 'transparent' : '#334155'};background:${bg};color:${fg};padding:6px 10px;border-radius:8px;font-size:11px;font-weight:700;${item.full ? 'width:100%' : ''}`;
            b.addEventListener('click', () => {
              navigator.vibrate?.(10);
              sendMsg({ type: 'action', action: item.action, payload: item.payload });
            });
            btnRow.appendChild(b);
          }
        });
        if (hasButtons) box.appendChild(btnRow);
        return;
      }

      // Backwards-compatible fallback for standalone Google Drive HTML deck (Slides 23-26)
      if (!('controls' in st)) {
        if (st.id === 23 && st.demo1) {
          const d = st.demo1;
          box.style.display = 'flex';
          box.innerHTML = '';
          const h = document.createElement('div');
          h.style.cssText = 'font-size:10px;font-weight:700;text-transform:uppercase;color:#93c5fd';
          h.textContent = 'Live Plot Controls (Slide 23)';
          box.appendChild(h);
          const row = document.createElement('div');
          row.style.cssText = 'display:flex;gap:6px';
          [['Subjects', 'showSubjects', '#1d5ca8'], ['Control', 'showControl', '#2d7a5e'], ['Trial-5 Gap', 'showGap', '#b34712']].forEach(([lbl, key, col]) => {
            const b = document.createElement('button');
            b.textContent = lbl;
            b.style.cssText = 'flex:1;cursor:pointer;border:none;padding:7px;border-radius:8px;font-size:11px;font-weight:700;color:#fff;background:' + (d[key] ? col : '#0f172a');
            b.onclick = () => sendMsg({ type: 'demo1', patch: { [key]: !d[key] } });
            row.appendChild(b);
          });
          box.appendChild(row);
          const sr = document.createElement('div');
          sr.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:11px';
          const sl = document.createElement('span');
          sl.textContent = 'Cue: ' + (d.cueBoost || 1).toFixed(1) + '×';
          const si = document.createElement('input');
          si.type = 'range'; si.min = 0.4; si.max = 2.2; si.step = 0.2; si.value = d.cueBoost || 1; si.style.flex = '1';
          si.oninput = () => { sl.textContent = 'Cue: ' + parseFloat(si.value).toFixed(1) + '×'; sendMsg({ type: 'demo1', patch: { cueBoost: parseFloat(si.value) } }); };
          sr.append(sl, si);
          box.appendChild(sr);
          return;
        } else if (st.id === 24 && (st.qaPrompt !== undefined || st.demo1 !== undefined || st.auditLimit !== undefined || st.handoutOpen !== undefined)) {
          box.style.display = 'flex';
          box.innerHTML = '<div style="font-size:10px;font-weight:700;text-transform:uppercase;color:#93c5fd">Live Q&amp;A Prompt (Slide 24)</div>';
          const row = document.createElement('div');
          row.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px';
          ['Highlight trials 1–10', 'Make uncued teal', 'Zoom to 15 trials', 'Add threshold 0.8', 'Reset'].forEach(c => {
            const b = document.createElement('button');
            b.textContent = c;
            b.style.cssText = 'cursor:pointer;border:1px solid #334155;background:#0f172a;color:#e2e8f0;padding:5px 8px;border-radius:7px;font-size:11px;font-weight:600';
            b.onclick = () => sendMsg({ type: 'qa_prompt', text: c });
            row.appendChild(b);
          });
          box.appendChild(row);
          return;
        } else if (st.id === 25 && st.auditLimit !== undefined) {
          box.style.display = 'flex';
          box.innerHTML = '<div style="font-size:10px;font-weight:700;text-transform:uppercase;color:#93c5fd">Live Rule Audit (Slide 25)</div>';
          const sr = document.createElement('div');
          sr.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:11px';
          const sl = document.createElement('span');
          sl.textContent = 'Limit: ' + (st.auditLimit || 45) + 'w';
          const si = document.createElement('input');
          si.type = 'range'; si.min = 15; si.max = 75; si.step = 5; si.value = st.auditLimit || 45; si.style.flex = '1';
          si.oninput = () => { sl.textContent = 'Limit: ' + si.value + 'w'; sendMsg({ type: 'audit_limit', limit: parseInt(si.value, 10) }); };
          sr.append(sl, si);
          box.appendChild(sr);
          return;
        } else if (st.id === 26 && st.handoutOpen !== undefined) {
          box.style.display = 'flex';
          box.innerHTML = '<div style="font-size:10px;font-weight:700;text-transform:uppercase;color:#93c5fd">Closing Controls (Slide 26)</div>';
          const hb = document.createElement('button');
          hb.textContent = st.handoutOpen ? '← Back to Slides' : '📄 Reveal 1-Page Handout';
          hb.style.cssText = 'width:100%;cursor:pointer;border:none;padding:9px;border-radius:8px;font-size:12px;font-weight:700;color:#fff;background:' + (st.handoutOpen ? '#b34712' : '#1d5ca8');
          hb.onclick = () => sendMsg({ type: 'handout', open: !st.handoutOpen });
          box.appendChild(hb);
          return;
        }
      }

      box.style.display = 'none';
      box.innerHTML = '';
    }

    function setSessionBadge(info) {
      const btn = q('openSession');
      if (!btn) return;
      const dot = q('sessionDot');
      const lbl = q('sessionLabel');
      btn.classList.remove('aud-live', 'aud-locked');
      if (!info || !info.active) {
        if (dot) dot.style.background = '#64748b';
        if (lbl) lbl.textContent = 'Audience';
        return;
      }
      const n = Number.isInteger(info.phones) && info.phones > 0 ? info.phones : 0;
      if (info.locked) {
        btn.classList.add('aud-locked');
        if (dot) dot.style.background = '#f59e0b';
        if (lbl) lbl.textContent = n ? `Locked · ${n}` : 'Locked';
      } else {
        btn.classList.add('aud-live');
        if (dot) dot.style.background = '#22c55e';
        if (lbl) lbl.textContent = n ? `Live · ${n}` : 'Live';
      }
    }

    function dispose() {
      clearInterval(timerId);
      cancelFrame(moveFrame);
      global.removeEventListener?.('resize', invalidatePad);
    }
    return { dispose, setConnectionStatus, renderState, setGestureState, setDeckBar, setSessionBadge, resetState, installTip };
  }

  /* ==========================================================================
     4. STANDALONE MOBILE CONTROLLER & PERSISTENT IOS PWA (/app & /remote)
     ========================================================================== */
  function isStandalonePwa() {
    try {
      return Boolean(global.navigator?.standalone === true || global.matchMedia?.('(display-mode: standalone)').matches);
    } catch {
      return false;
    }
  }

  function relayDisplayLabel(url, defaultLabel) {
    if (defaultLabel && normalizeRelayUrl(url) === normalizeRelayUrl(location.origin)) return defaultLabel;
    try {
      const h = new URL(url).hostname;
      if (h.endsWith('.workers.dev')) return 'Cloudflare';
      if (h.endsWith('.ts.net')) return 'Tailnet';
      return h;
    } catch {
      return 'Relay';
    }
  }

  function mountMobileController(rootEl, mountOpts = {}) {
    injectStyles();
    const params = new URLSearchParams(location.search);
    const urlRoom = (params.get('r') || '').trim();
    const urlToken = (params.get('t') || '').trim();
    const urlRelay = normalizeRelayUrl(params.get('relay') || '');

    const lsGet = (k) => { try { return global.localStorage?.getItem(k) ?? null; } catch { return null; } };
    const lsSet = (k, v) => { try { global.localStorage?.setItem(k, v); } catch {} };
    const lsDel = (k) => { try { global.localStorage?.removeItem(k); } catch {} };

    function loadExtraRelays() {
      try {
        const parsed = JSON.parse(lsGet('sr_pwa_relays') || '[]');
        return Array.isArray(parsed) ? parsed.map(normalizeRelayUrl).filter(Boolean) : [];
      } catch {
        return [];
      }
    }

    function saveExtraRelays(list) {
      const origin = normalizeRelayUrl(location.origin);
      const cleaned = Array.from(new Set((list || []).map(normalizeRelayUrl).filter(Boolean)))
        .filter(u => u !== origin);
      if (cleaned.length) lsSet('sr_pwa_relays', JSON.stringify(cleaned));
      else lsDel('sr_pwa_relays');
      return cleaned;
    }

    function buildSetupLink(key, extraRelays) {
      const base = (normalizeRelayUrl(location.origin) || 'https://slides-remote.you.workers.dev') + '/app';
      const parts = ['k=' + encodeURIComponent(key)];
      const filtered = (extraRelays || []).map(normalizeRelayUrl).filter(u => u && u !== normalizeRelayUrl(location.origin));
      if (filtered.length) parts.push('r=' + encodeURIComponent(filtered.join(',')));
      return base + '#' + parts.join('&');
    }

    let wakeLock, requestingWake = false;
    async function keepAwake() {
      if (!navigator.wakeLock || requestingWake || (wakeLock && !wakeLock.released)) return;
      requestingWake = true;
      try { wakeLock = await navigator.wakeLock.request('screen'); } catch {}
      finally { requestingWake = false; }
    }

    // Check for one-time setup hash/query (#k=...&r=...) when not in explicit ?r=&t= session mode
    if (!urlRoom || !urlToken) {
      const parsedFromUrl = parseSetupInput(location.hash || location.search);
      if (parsedFromUrl.key && parsedFromUrl.key.length >= 8) {
        lsSet('sr_pwa_key', parsedFromUrl.key);
        if (parsedFromUrl.extraRelays.length) {
          saveExtraRelays([...loadExtraRelays(), ...parsedFromUrl.extraRelays]);
        }
        try {
          if (location.hash || params.has('k') || params.has('key')) {
            history.replaceState(null, '', location.pathname);
          }
        } catch {}
      }
    }

    let cleanupActiveSession = null;

    function startControllerSession({ mode, room, token, relays, presenterKey = '', extraRelays = [] }) {
      cleanupActiveSession?.();
      cleanupActiveSession = null;

      keepAwake();
      let destroyed = false;
      const relayList = Array.from(new Set(relays.map(normalizeRelayUrl).filter(Boolean)));
      const relayConns = new Map();
      const lastStates = new Map();
      const knownKeys = new Set();
      let activeCompositeKey = null;
      let pinnedByUser = false;

      function getAllDecks() {
        const list = [];
        for (const conn of relayConns.values()) {
          for (const deck of conn.decks.values()) {
            list.push({
              ...deck,
              relayUrl: conn.url,
              relayLabel: conn.label,
              compositeKey: conn.url + '::' + deck.deckId
            });
          }
        }
        return list.sort((a, b) => (b.updatedAt - a.updatedAt) || (b.connectedAt - a.connectedAt));
      }

      function getActiveDeck() {
        if (!activeCompositeKey) return null;
        return getAllDecks().find(d => d.compositeKey === activeCompositeKey) || null;
      }

      const controllerId = randId(12);
      let sequence = 0, reconnectTarget = null, targetTimer;
      const pending = new Map();
      const previews = new Map();
      let feedbackTimer;
      function deliveryNotice(message) {
        const label = rootEl.querySelector('[data-sr="delivery"]');
        label.textContent = message;
        label.style.display = 'block';
        clearTimeout(feedbackTimer);
        feedbackTimer = setTimeout(() => { label.style.display = 'none'; }, 2200);
      }

      function sendToRelay(relayUrl, msg) {
        const sock = relayConns.get(relayUrl)?.ws;
        if (sock?.readyState !== WebSocket.OPEN) return false;
        if (msg.type === 'pointer' && msg.phase === 'move' && sock.bufferedAmount > 8192) return false;
        try { sock.send(JSON.stringify(msg)); return true; } catch {
          const conn = relayConns.get(relayUrl);
          if (conn.ws === sock) connectRelay(conn);
          return false;
        }
      }

      function renderCurrent() {
        const state = lastStates.get(activeCompositeKey);
        if (!state) return;
        const preview = previews.get(activeCompositeKey);
        if (!preview) { ui.renderState(state); return; }
        const index = preview.index;
        ui.renderState({ ...state, index, id: index + 1, title: state.slideTitles?.[index] || '',
          section: '', notes: '', controls: null, gridOpen: false });
      }

      function forget(entry) {
        clearTimeout(entry.timer);
        clearTimeout(entry.retry);
        pending.delete(entry.msg.cmdId);
        if (previews.get(entry.key) === entry) {
          previews.delete(entry.key);
          if (activeCompositeKey === entry.key) renderCurrent();
        }
      }

      function transmit(entry, conn, retry = false) {
        if (Date.now() >= entry.expires) { forget(entry); return; }
        if (!conn.ws || (!retry && entry.sentOn === conn.ws)) return;
        if (!conn.decks.has(entry.deckId)) return;
        if (!sendToRelay(conn.url, entry.msg)) return;
        entry.sentOn = conn.ws;
        // Re-send on the same connection too: the projector can reconnect
        // independently while the controller's relay socket stays open, or the
        // phone socket may have gone half-open without firing onclose.
        if (entry.retrySafe) {
          clearTimeout(entry.retry);
          entry.retry = setTimeout(() => {
            if (!entry.acked && conn.decks.has(entry.deckId)) {
              conn.monitor?.probe(false);
              transmit(entry, conn, true);
            }
          }, 750);
        }
      }

      function flush(conn) {
        for (const entry of pending.values()) {
          if (entry.url !== conn.url || entry.acked) continue;
          // A legacy deck cannot deduplicate a command previously sent to it.
          if (entry.sentOn && !entry.retrySafe) continue;
          if (entry.msg.targetDeckId && !conn.decks.has(entry.msg.targetDeckId)) continue;
          if (!entry.msg.targetDeckId && conn.decks.size !== 1) continue;
          transmit(entry, conn);
        }
      }

      const sendMsg = msg => {
        const target = reconnectTarget || getActiveDeck();
        if (!target) {
          // Early versions of the relay sent neither deck lists nor identifiers.
          // Before their first state, preserve the single-relay live send only.
          const conn = relayConns.get(relayList[0]);
          if (relayList.length === 1 && !conn?.discovered && conn?.status === 'connected') {
            return sendToRelay(conn.url, criticalCommands.has(msg.type)
              ? { ...msg, cmdId: controllerId + ':' + (++sequence) } : msg);
          }
          return false;
        }
        const url = target.relayUrl;
        const conn = relayConns.get(url);
        const deckId = target.deckId;
        const payload = deckId === 'default' ? { ...msg } : { ...msg, targetDeckId: deckId };
        if (!criticalCommands.has(msg.type)) return sendToRelay(url, payload);
        pinnedByUser = true;
        const key = url + '::' + deckId;
        const state = lastStates.get(key);
        const id = controllerId + ':' + (++sequence);
        if (state?.commandInstance) payload.targetInstance = state.commandInstance;
        const entry = { msg: { ...payload, cmdId: id }, deckId, key, url, retrySafe: !!state?.commandAck,
          expires: Date.now() + 3000 };
        if (pending.size >= 8) {
          const settled = [...pending.values()].find(item => item.acked || (item.sentOn && !item.retrySafe));
          if (!settled) { deliveryNotice('Waiting for projector · try again'); return false; }
          forget(settled);
        }
        pending.set(id, entry);
        entry.timer = setTimeout(() => {
          if (!entry.acked && (!entry.sentOn || entry.retrySafe)) deliveryNotice('Projector did not confirm command');
          forget(entry);
        }, 3000);
        const current = previews.get(key)?.index ?? state?.index ?? (Number(state?.id) - 1);
        if (msg.type === 'nav' && Number.isInteger(current) && state?.total > 0) {
          const index = msg.action === 'goto' ? msg.index : current + (msg.action === 'next' ? 1 : -1);
          entry.index = clampNum(index, 0, state.total - 1);
          previews.set(key, entry);
          if (activeCompositeKey === key) renderCurrent();
        }
        if (conn.status === 'connected') transmit(entry, conn);
        return true;
      };

      const apiCreds = (mode === 'pwa' && presenterKey) ? deriveKeyCredentials(presenterKey) : null;
      const apiToken = apiCreds?.apiToken || '';
      let audienceSession = null;
      let podiumList = [];
      let lastPodiumUrl = '';
      let lastPodiumCode = '';
      let sessionDialog = null;

      function getSessionRelayUrl() {
        const active = getActiveDeck();
        if (active && active.relayUrl) return active.relayUrl;
        const connected = Array.from(relayConns.values()).filter(c => c.status === 'connected');
        if (connected.length) return connected[0].url;
        return relayList[0] || normalizeRelayUrl(location.origin);
      }

      let healthyApiRelay, audienceOwner;
      const podiumOwners = new Set();
      async function callSessionApi(path, body, owner) {
        if (!apiToken) throw new Error('Presenter key not ready');
        const connected = [...relayConns.values()].filter(c => c.status === 'connected').map(c => c.url);
        // Audience and podium records live on the relay that created them.
        // A different relay cannot confirm that an existing session was revoked.
        if (!owner && ['/api/session/lock-audience', '/api/session/end-audience', '/api/session/status'].includes(path)) {
          owner = audienceOwner;
        }
        const candidates = owner ? [owner] : new Set([
          getActiveDeck()?.relayUrl, healthyApiRelay, ...connected, ...relayList
        ].filter(Boolean));
        let lastError;
        for (const base of candidates) {
          let timeout;
          const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
          try {
            const request = async () => {
              const res = await fetch(base + path, {
                method: body === undefined ? 'GET' : 'POST',
                headers: { Authorization: 'Bearer ' + apiToken,
                  ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
                body: body !== undefined ? JSON.stringify(body) : undefined,
                signal: controller?.signal, redirect: 'error', cache: 'no-store'
              });
              const data = await res.json();
              if (!res.ok || data.ok === false) {
                const err = new Error(data.error || `Request failed (${res.status})`);
                err.terminal = res.status === 429 || res.status === 400 || res.status === 409;
                throw err;
              }
              return data;
            };
            const data = await Promise.race([request(), new Promise((_, reject) => {
              timeout = setTimeout(() => { controller?.abort(); reject(new Error('Relay timed out')); }, 4000);
            })]);
            healthyApiRelay = base;
            if (path.endsWith('/podium-link') || data.podiums?.length) podiumOwners.add(base);
            if (path.endsWith('/start-audience') || data.audience?.active) audienceOwner = base;
            else if (base === audienceOwner && (path.endsWith('/status') || path.endsWith('/end-audience'))) audienceOwner = null;
            return data;
          } catch (err) {
            if (err.terminal) throw err;
            lastError = err;
          } finally { clearTimeout(timeout); }
        }
        throw lastError || new Error('Relay not ready');
      }

      function updateAudienceState(next) {
        if (next && next.active) {
          const prevPhones = (audienceSession && audienceSession.room === next.room) ? (audienceSession.phones || 0) : 0;
          audienceSession = {
            active: true,
            relay: next.relay || audienceSession?.relay || getSessionRelayUrl(),
            room: next.room || '',
            joinUrl: next.joinUrl || '',
            exp: Number(next.exp) || 0,
            locked: Boolean(next.locked),
            phones: Number.isInteger(next.phones) ? next.phones : prevPhones
          };
        } else {
          audienceSession = null;
        }
        ui.setSessionBadge(audienceSession);
        if (sessionDialog?.open) renderSessionDialogBody();
      }

      async function refreshSessionStatus() {
        if (!apiToken) return;
        try {
          const data = await callSessionApi('/api/session/status');
          podiumList = Array.isArray(data.podiums) ? data.podiums : [];
          updateAudienceState(data.audience || null);
        } catch {}
      }

      const ui = createControllerUI(rootEl, {
        isSim: false,
        sendMsg, onReconnect: wakeConnections,
        onOpenSettings: mode === 'pwa' ? () => openSettingsDialog() : null,
        onOpenDeckPicker: () => openDeckPickerDialog(),
        onOpenSessionMenu: apiToken ? () => openSessionMenuDialog() : null
      });

      const waitingCard = rootEl.querySelector('[data-sr="waitingPodium"]');
      const waitingButton = rootEl.querySelector('[data-sr="getPodium"]');
      const waitingOutput = rootEl.querySelector('[data-sr="waitingCode"]');
      const waitingRelay = rootEl.querySelector('[data-sr="waitingRelay"]');
      const waitingHint = rootEl.querySelector('[data-sr="waitingHint"]');
      const resumeKey = 'sr_pwa_preview';
      let resumePreview = null, savedPreview = '', hasConnectedDeck = false;
      if (mode === 'pwa') {
        try {
          const saved = JSON.parse(lsGet(resumeKey));
          if (saved?.room === room && Date.now() - saved.at < 6 * 60 * 60 * 1000) resumePreview = saved.state;
        } catch {}
      }
      function savePreview(st) {
        if (mode !== 'pwa' || !st) return;
        const index = Number.isInteger(st.index) ? st.index : (Number.isInteger(st.id) ? st.id - 1 : null);
        if (!Number.isInteger(index) || !Number.isInteger(st.total)) return;
        const preview = {
          index,
          total: st.total,
          title: String(st.title || '').slice(0, 180),
          section: 'Last seen',
          nextTitle: String(st.slideTitles?.[index + 1] || '').slice(0, 180)
        };
        const serialized = JSON.stringify(preview);
        if (serialized !== savedPreview) {
          savedPreview = serialized;
          lsSet(resumeKey, JSON.stringify({ room, at: Date.now(), state: preview }));
        }
      }
      let codeExpiry, codeTick, codeDeadline = 0;
      function updateWaitingCountdown() {
        if (!waitingHint) return;
        if (!lastPodiumCode || !codeDeadline) {
          waitingHint.textContent = 'Press R on projector';
          clearInterval(codeTick);
          codeTick = null;
          return;
        }
        const rem = Math.max(0, Math.ceil((codeDeadline - Date.now()) / 1000));
        if (rem <= 0) {
          lastPodiumCode = '';
          codeDeadline = 0;
          if (waitingOutput) { waitingOutput.textContent = ''; waitingOutput.style.display = 'none'; }
          if (waitingRelay) { waitingRelay.textContent = ''; waitingRelay.style.display = 'none'; }
          waitingHint.textContent = 'Press R on projector';
          clearInterval(codeTick);
          codeTick = null;
          if (sessionDialog?.open) renderSessionDialogBody();
          return;
        }
        waitingHint.textContent = `Press R on projector · ${Math.floor(rem / 60)}:${String(rem % 60).padStart(2, '0')}`;
      }
      async function createPodium(deckUrl) {
        const data = await callSessionApi('/api/session/podium-link', { deckUrl });
        lastPodiumCode = String(data.code || '');
        lastPodiumUrl = data.shortUrl || data.launchUrl || ('#live=' + data.payload);
        if (destroyed) return data;
        codeDeadline = data.claimExp ? data.claimExp * 1000 : Date.now() + 300000;
        if (waitingOutput) {
          waitingOutput.textContent = lastPodiumCode.replace(/^(\d{3})(\d{3})$/, '$1 $2');
          waitingOutput.style.display = lastPodiumCode ? 'block' : 'none';
        }
        if (waitingRelay) {
          const relayUrl = normalizeRelayUrl(data.relay || healthyApiRelay || '');
          waitingRelay.textContent = relayUrl;
          waitingRelay.style.display = (lastPodiumCode && relayUrl) ? 'block' : 'none';
        }
        clearTimeout(codeExpiry);
        clearInterval(codeTick);
        updateWaitingCountdown();
        codeTick = setInterval(updateWaitingCountdown, 1000);
        codeExpiry = setTimeout(updateWaitingCountdown, Math.max(0, codeDeadline - Date.now()) + 50);
        void refreshSessionStatus();
        return data;
      }
      waitingButton?.addEventListener('click', async () => {
        if (waitingButton.disabled) return;
        waitingButton.disabled = true;
        try { await createPodium(lsGet('sr_default_deck_url') || ''); }
        catch (err) {
          if (waitingOutput) {
            waitingOutput.textContent = err.message || 'Try again';
            waitingOutput.style.display = 'block';
          }
          if (waitingRelay) { waitingRelay.textContent = ''; waitingRelay.style.display = 'none'; }
        }
        finally { waitingButton.disabled = false; }
      });

      // Dismissible tip when opened in mobile Safari (not yet saved to Home Screen)
      if (mode === 'pwa' && !isStandalonePwa() && lsGet('sr_pwa_tip_dismissed') !== '1') {
        ui.installTip.style.display = 'block';
        ui.installTip.innerHTML = `<div class="sr-install-tip">
          <span><strong>Save as App:</strong> Tap Share → <em>Add to Home Screen</em>. Copy your setup link first so you can paste it once inside the Home Screen app.</span>
          <div style="display:flex;gap:5px;flex:none">
            <button type="button" data-sr-tip="copy" class="sr-icon-btn" style="background:#1d5ca8;border-color:transparent;color:#fff">Copy</button>
            <button type="button" data-sr-tip="close" class="sr-icon-btn" aria-label="Dismiss tip">✕</button>
          </div>
        </div>`;
        ui.installTip.querySelector('[data-sr-tip="copy"]')?.addEventListener('click', (e) => {
          const link = buildSetupLink(presenterKey, extraRelays);
          navigator.clipboard?.writeText(link).catch(() => {});
          e.target.textContent = 'Copied!';
          setTimeout(() => { e.target.textContent = 'Copy'; }, 1200);
        });
        ui.installTip.querySelector('[data-sr-tip="close"]')?.addEventListener('click', () => {
          lsSet('sr_pwa_tip_dismissed', '1');
          ui.installTip.style.display = 'none';
        });
      }

      // Deck switcher dialog (shown when tapping deck bar with 2+ live presentations)
      const deckDialog = document.createElement('dialog');
      deckDialog.className = 'sr-slide-dialog';
      deckDialog.setAttribute('aria-label', 'Switch live presentation');
      deckDialog.innerHTML = `<header><h2>Live Presentations</h2><button type="button" class="sr-slide-close">Close</button></header>
        <div class="sr-slide-list" data-sr-decks="list"></div>`;
      rootEl.appendChild(deckDialog);
      deckDialog.querySelector('.sr-slide-close').addEventListener('click', () => deckDialog.close());

      function renderDeckDialogList() {
        const listEl = deckDialog.querySelector('[data-sr-decks="list"]');
        const decks = getAllDecks();
        listEl.innerHTML = '';
        if (decks.length === 0) {
          listEl.innerHTML = '<div style="padding:14px;color:#94a3b8;font-size:13px">No live presentations connected yet.</div>';
          return;
        }
        for (const d of decks) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'sr-deck-item';
          if (d.compositeKey === activeCompositeKey) btn.setAttribute('aria-current', 'true');
          const pos = Number.isInteger(d.index) && Number.isInteger(d.total)
            ? `Slide ${d.index + 1}/${d.total}`
            : 'Live';
          const subtitle = [pos, d.slideTitle, d.relayLabel].filter(Boolean).join(' · ');
          btn.innerHTML = `<strong style="font-size:14px">${esc(d.deckTitle || 'Presentation')}</strong>
            <span style="font-size:11.5px;color:#93c5fd">${esc(subtitle)}</span>`;
          btn.addEventListener('click', () => {
            selectDeck(d.compositeKey, true);
            deckDialog.close();
          });
          listEl.appendChild(btn);
        }
      }

      function openDeckPickerDialog() {
        renderDeckDialogList();
        deckDialog.showModal();
      }

      // Session & Audience Menu dialog (PWA mode: Start/Lock/End Audience + 1-Time Podium Link + Laptop Bookmark)
      let sessionMsg = '';
      let sessionErr = '';
      let sessionBusy = false;
      let confirmEndAud = false;
      let confirmEndPod = false;
      let confirmTimer = null;

      function resetConfirms() {
        confirmEndAud = false;
        confirmEndPod = false;
        clearTimeout(confirmTimer);
        confirmTimer = null;
      }

      function formatExpTime(expSec) {
        if (!expSec) return '';
        try {
          return new Date(expSec * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        } catch {
          return '';
        }
      }

      function buildLaptopBookmarkUrl(deckUrlRaw) {
        const cleanDeck = String(deckUrlRaw || '').trim().split('#')[0];
        if (!/^https?:\/\//i.test(cleanDeck) || !apiCreds) return '';
        const primary = getSessionRelayUrl();
        const others = relayList.filter(u => u && u !== primary);
        const obj = { v: 1, r: primary, room: apiCreds.room, t: apiCreds.token, p: 1 };
        if (others.length) obj.b = others[0];
        return `${cleanDeck}#live=${encodeLivePayload(obj)}`;
      }

      function renderSessionDialogBody() {
        if (!sessionDialog) return;
        const body = sessionDialog.querySelector('[data-sr-sess="body"]');
        if (!body) return;
        const deckInputEl = body.querySelector('#srSessDeckUrl');
        const currentDeckUrl = deckInputEl ? deckInputEl.value : (lsGet('sr_default_deck_url') || '');
        const aud = audienceSession;
        const audStatusClass = aud ? (aud.locked ? 'locked' : 'live') : '';
        const audStatusText = aud
          ? (aud.locked ? `Locked · ${aud.phones || 0} connected` : `Live · Open (${aud.phones || 0} joined)`)
          : 'Off · QR hidden';
        const expLabel = aud?.exp ? `Auto-expires at ${formatExpTime(aud.exp)}` : 'QR stays off until you start it.';
        const activePods = podiumList.length;

        body.innerHTML = `
          <div class="sr-menu-section">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
              <div class="sr-field-label" style="margin:0">Audience QR Session</div>
              <span class="sr-status-pill ${audStatusClass}">${esc(audStatusText)}</span>
            </div>
            <div style="font-size:12px;color:#94a3b8;line-height:1.4">${esc(expLabel)}</div>
            ${!aud ? `
              <button type="button" data-sr-sess="startAud" class="sr-dark-btn primary"${sessionBusy ? ' disabled' : ''}>Start Audience QR</button>
            ` : `
              <div style="display:flex;flex-direction:column;gap:8px">
                <button type="button" data-sr-sess="lockAud" class="sr-dark-btn secondary"${sessionBusy ? ' disabled' : ''}>${aud.locked ? 'Unlock New Joins' : 'Lock New Joins'}</button>
                ${aud.joinUrl ? `<button type="button" data-sr-sess="copyAud" class="sr-dark-btn secondary" style="font-size:12.5px;padding:9px 12px">Copy Audience Join Link</button>` : ''}
                <button type="button" data-sr-sess="endAud" class="sr-dark-btn danger"${sessionBusy ? ' disabled' : ''}>${confirmEndAud ? 'Tap again to confirm End Audience' : 'End Audience Session'}</button>
              </div>
            `}
          </div>

          <div class="sr-menu-section">
            <div class="sr-field-label" style="margin:0">Podium Computer</div>
            <button type="button" data-sr-sess="newPodium" class="sr-dark-btn primary"${sessionBusy ? ' disabled' : ''}>Create 6-Digit Podium Code</button>
            ${lastPodiumCode ? `
              <div style="display:flex;flex-direction:column;gap:5px;background:#020617;border:1px solid #334155;border-radius:10px;padding:11px">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
                  <span style="font-size:10.5px;font-weight:700;color:#93c5fd">6-digit podium code</span>
                  <span style="font-size:10px;color:#94a3b8">Single-use · 5 min</span>
                </div>
                <div style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:30px;font-weight:800;letter-spacing:.18em;text-align:center;color:#f8fafc;padding:4px 0">${esc(lastPodiumCode.slice(0, 3) + ' ' + lastPodiumCode.slice(3))}</div>
                <div style="font-size:11.5px;color:#94a3b8;text-align:center">Press <strong>R</strong> on the podium computer and type these 6 digits.</div>
              </div>
            ` : ''}
            ${activePods > 0 ? `
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;color:#94a3b8">
                <span>${activePods} active podium session${activePods === 1 ? '' : 's'}</span>
              </div>
              <button type="button" data-sr-sess="endPodium" class="sr-dark-btn danger"${sessionBusy ? ' disabled' : ''}>${confirmEndPod ? 'Tap again to revoke Podium Session' : 'End Podium Session'}</button>
            ` : ''}
            <details style="font-size:12px;color:#94a3b8;border-top:1px solid #334155;padding-top:8px">
              <summary style="cursor:pointer;font-weight:700;color:#cbd5e1">Own Laptop Bookmark (optional)</summary>
              <div style="display:flex;flex-direction:column;gap:8px;margin-top:8px">
                <div>
                  <label class="sr-field-label" for="srSessDeckUrl" style="font-size:10px">Public Deck URL</label>
                  <input id="srSessDeckUrl" type="url" class="sr-dark-input" value="${esc(currentDeckUrl)}" placeholder="https://you.github.io/talk/" autocomplete="off" spellcheck="false" />
                </div>
                <button type="button" data-sr-sess="copyBookmark" class="sr-dark-btn secondary" style="font-size:12px;padding:9px 10px">Copy Private Laptop Bookmark</button>
              </div>
            </details>
          </div>

          ${sessionMsg ? `<div style="font-size:12px;color:#86efac;padding:2px 2px">${esc(sessionMsg)}</div>` : ''}
          ${sessionErr ? `<div style="font-size:12px;color:#fca5a5;padding:2px 2px">${esc(sessionErr)}</div>` : ''}
        `;

        const deckUrlInp = body.querySelector('#srSessDeckUrl');
        deckUrlInp?.addEventListener('change', () => {
          const val = deckUrlInp.value.trim();
          if (val) lsSet('sr_default_deck_url', val);
          else lsDel('sr_default_deck_url');
        });

        body.querySelector('[data-sr-sess="startAud"]')?.addEventListener('click', async () => {
          resetConfirms();
          sessionBusy = true; sessionErr = ''; sessionMsg = '';
          renderSessionDialogBody();
          try {
            const data = await callSessionApi('/api/session/start-audience', {});
            sessionMsg = 'Audience QR is now live on the projector.';
            updateAudienceState(data.audience);
          } catch (err) {
            sessionErr = err.message || 'Could not start audience session';
          } finally {
            sessionBusy = false;
            renderSessionDialogBody();
          }
        });

        body.querySelector('[data-sr-sess="lockAud"]')?.addEventListener('click', async () => {
          resetConfirms();
          if (!audienceSession) return;
          sessionBusy = true; sessionErr = ''; sessionMsg = '';
          renderSessionDialogBody();
          try {
            const nextLocked = !audienceSession.locked;
            const data = await callSessionApi('/api/session/lock-audience', { locked: nextLocked });
            sessionMsg = nextLocked
              ? 'New joins locked. Connected audience phones stay active.'
              : 'New joins unlocked. QR code is active again.';
            updateAudienceState(data.audience);
          } catch (err) {
            sessionErr = err.message || 'Could not update join lock';
          } finally {
            sessionBusy = false;
            renderSessionDialogBody();
          }
        });

        body.querySelector('[data-sr-sess="copyAud"]')?.addEventListener('click', () => {
          if (!audienceSession?.joinUrl) return;
          navigator.clipboard?.writeText(audienceSession.joinUrl).catch(() => {});
          sessionMsg = 'Copied audience join link.';
          sessionErr = '';
          renderSessionDialogBody();
        });

        body.querySelector('[data-sr-sess="endAud"]')?.addEventListener('click', async () => {
          if (!confirmEndAud) {
            confirmEndAud = true;
            confirmEndPod = false;
            clearTimeout(confirmTimer);
            confirmTimer = setTimeout(() => { confirmEndAud = false; renderSessionDialogBody(); }, 4500);
            renderSessionDialogBody();
            return;
          }
          resetConfirms();
          sessionBusy = true; sessionErr = ''; sessionMsg = '';
          renderSessionDialogBody();
          try {
            await callSessionApi('/api/session/end-audience', {});
            sessionMsg = 'Audience session ended and all audience phones disconnected.';
            updateAudienceState(null);
          } catch (err) {
            sessionErr = err.message || 'Could not end audience session';
          } finally {
            sessionBusy = false;
            renderSessionDialogBody();
          }
        });

        body.querySelector('[data-sr-sess="newPodium"]')?.addEventListener('click', async () => {
          resetConfirms();
          const deckUrl = (deckUrlInp?.value || '').trim();
          if (deckUrl) lsSet('sr_default_deck_url', deckUrl);
          sessionBusy = true; sessionErr = ''; sessionMsg = '';
          renderSessionDialogBody();
          try {
            const data = await createPodium(deckUrl);
            sessionMsg = data.code
              ? `Code ${data.code.slice(0, 3)} ${data.code.slice(3)} ready (valid 5 min). Press R on the podium computer.`
              : '1-time podium code ready!';
          } catch (err) {
            sessionErr = err.message || 'Could not create podium link';
          } finally {
            sessionBusy = false;
            renderSessionDialogBody();
          }
        });

        body.querySelector('[data-sr-sess="copyPodium"]')?.addEventListener('click', () => {
          if (!lastPodiumUrl) return;
          navigator.clipboard?.writeText(lastPodiumUrl).catch(() => {});
          sessionMsg = 'Copied 1-time podium link.';
          sessionErr = '';
          renderSessionDialogBody();
        });

        body.querySelector('[data-sr-sess="sharePodium"]')?.addEventListener('click', () => {
          if (!lastPodiumUrl || typeof navigator.share !== 'function') return;
          navigator.share({ title: 'Presenter Podium Link', url: /^https?:\/\//i.test(lastPodiumUrl) ? lastPodiumUrl : undefined, text: lastPodiumUrl }).catch(() => {});
        });

        body.querySelector('[data-sr-sess="copyBookmark"]')?.addEventListener('click', () => {
          resetConfirms();
          const deckUrl = (deckUrlInp?.value || '').trim();
          if (deckUrl) lsSet('sr_default_deck_url', deckUrl);
          const url = buildLaptopBookmarkUrl(deckUrl);
          if (!url) {
            sessionErr = 'Enter your public GitHub Pages deck URL (https://...) first.';
            sessionMsg = '';
            renderSessionDialogBody();
            return;
          }
          navigator.clipboard?.writeText(url).catch(() => {});
          sessionErr = '';
          sessionMsg = 'Copied private laptop bookmark! Save it in your laptop browser (never share publicly).';
          renderSessionDialogBody();
        });

        body.querySelector('[data-sr-sess="endPodium"]')?.addEventListener('click', async () => {
          if (!confirmEndPod) {
            confirmEndPod = true;
            confirmEndAud = false;
            clearTimeout(confirmTimer);
            confirmTimer = setTimeout(() => { confirmEndPod = false; renderSessionDialogBody(); }, 4500);
            renderSessionDialogBody();
            return;
          }
          resetConfirms();
          sessionBusy = true; sessionErr = ''; sessionMsg = '';
          renderSessionDialogBody();
          try {
            for (const owner of podiumOwners.size ? [...podiumOwners] : [getSessionRelayUrl()]) {
              await callSessionApi('/api/session/end-podium', {}, owner);
              podiumOwners.delete(owner);
            }
            lastPodiumUrl = '';
            lastPodiumCode = '';
            if (waitingOutput) waitingOutput.textContent = '';
            sessionMsg = 'All 1-time podium links revoked and disconnected.';
            await refreshSessionStatus();
          } catch (err) {
            sessionErr = err.message || 'Could not revoke podium links';
          } finally {
            sessionBusy = false;
            renderSessionDialogBody();
          }
        });
      }

      function openSessionMenuDialog() {
        resetConfirms();
        sessionMsg = '';
        sessionErr = '';
        if (!sessionDialog) {
          sessionDialog = document.createElement('dialog');
          sessionDialog.className = 'sr-slide-dialog';
          sessionDialog.setAttribute('aria-label', 'Session and audience controls');
          sessionDialog.innerHTML = `<header><h2>Session &amp; Audience</h2><button type="button" class="sr-slide-close">Close</button></header>
            <div class="sr-settings-body" data-sr-sess="body"></div>`;
          rootEl.appendChild(sessionDialog);
          sessionDialog.querySelector('.sr-slide-close').addEventListener('click', () => {
            resetConfirms();
            sessionDialog.close();
          });
        }
        renderSessionDialogBody();
        sessionDialog.showModal();
        refreshSessionStatus();
      }

      // Settings dialog (PWA mode)
      let settingsDialog = null;
      function openSettingsDialog() {
        if (settingsDialog) settingsDialog.remove();
        settingsDialog = document.createElement('dialog');
        settingsDialog.className = 'sr-slide-dialog';
        settingsDialog.setAttribute('aria-label', 'Presenter remote settings');
        const relayRows = Array.from(relayConns.values()).map(conn => {
          const color = conn.status === 'connected' ? '#22c55e' : (conn.status === 'connecting' ? '#f59e0b' : '#ef4444');
          const label = conn.status === 'connected'
            ? `Online · ${conn.decks.size} deck${conn.decks.size === 1 ? '' : 's'}`
            : (conn.status === 'connecting' ? 'Connecting…' : 'Offline');
          return `<div class="sr-relay-row">
            <div style="min-width:0">
              <div style="font-weight:700;color:#f8fafc">${esc(conn.label)}</div>
              <div style="font-size:10.5px;color:#94a3b8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(conn.url)}</div>
            </div>
            <div style="display:inline-flex;align-items:center;gap:5px;flex:none;font-size:11px;font-weight:700;color:${color}">
              <span style="width:7px;height:7px;border-radius:9999px;background:${color}"></span>${esc(label)}
            </div>
          </div>`;
        }).join('');

        settingsDialog.innerHTML = `<header><h2>Remote Settings</h2><button type="button" class="sr-slide-close">Close</button></header>
          <div class="sr-settings-body">
            <div>
              <div class="sr-field-label">Relays</div>
              <div style="display:flex;flex-direction:column;gap:6px">${relayRows}</div>
            </div>
            <div>
              <label class="sr-field-label" for="srSetKey">Persistent Private Key</label>
              <div style="display:flex;gap:6px">
                <input id="srSetKey" type="password" class="sr-dark-input" value="${esc(presenterKey)}" autocomplete="off" spellcheck="false" />
                <button type="button" data-sr-set="toggle" class="sr-dark-btn secondary" style="padding:0 11px;flex:none">Show</button>
              </div>
              <div style="margin-top:6px;display:flex;gap:6px">
                <button type="button" data-sr-set="copyLink" class="sr-dark-btn secondary" style="flex:1;padding:8px 10px;font-size:12px">Copy Setup Link</button>
              </div>
            </div>
            <div>
              <label class="sr-field-label" for="srSetRelays">Extra Relay URLs (optional, one per line)</label>
              <textarea id="srSetRelays" rows="2" class="sr-dark-input" placeholder="https://machine.tailnet.ts.net:10000">${esc(extraRelays.join('\n'))}</textarea>
            </div>
            <div data-sr-set="err" style="display:none;color:#fca5a5;font-size:12px"></div>
            <div style="display:flex;gap:8px">
              <button type="button" data-sr-set="save" class="sr-dark-btn primary" style="flex:1">Save &amp; Reconnect</button>
              <button type="button" data-sr-set="forget" class="sr-dark-btn danger">Forget Key</button>
            </div>
          </div>`;
        rootEl.appendChild(settingsDialog);
        const keyInp = settingsDialog.querySelector('#srSetKey');
        const relaysInp = settingsDialog.querySelector('#srSetRelays');
        const errEl = settingsDialog.querySelector('[data-sr-set="err"]');
        settingsDialog.querySelector('.sr-slide-close').addEventListener('click', () => settingsDialog.close());
        settingsDialog.querySelector('[data-sr-set="toggle"]').addEventListener('click', (e) => {
          keyInp.type = keyInp.type === 'password' ? 'text' : 'password';
          e.target.textContent = keyInp.type === 'password' ? 'Show' : 'Hide';
        });
        settingsDialog.querySelector('[data-sr-set="copyLink"]').addEventListener('click', (e) => {
          const parsed = parseSetupInput(keyInp.value);
          const rels = relaysInp.value.split(/\r?\n|,/).map(normalizeRelayUrl).filter(Boolean);
          const link = buildSetupLink(parsed.key || presenterKey, [...rels, ...parsed.extraRelays]);
          navigator.clipboard?.writeText(link).catch(() => {});
          e.target.textContent = 'Copied Setup Link!';
          setTimeout(() => { e.target.textContent = 'Copy Setup Link'; }, 1300);
        });
        settingsDialog.querySelector('[data-sr-set="save"]').addEventListener('click', () => {
          const parsed = parseSetupInput(keyInp.value);
          const creds = deriveKeyCredentials(parsed.key);
          if (!creds) {
            errEl.textContent = 'Private key must be at least 8 characters.';
            errEl.style.display = 'block';
            return;
          }
          const manualRelays = relaysInp.value.split(/\r?\n|,/).map(normalizeRelayUrl).filter(Boolean);
          const savedExtras = saveExtraRelays([...manualRelays, ...parsed.extraRelays]);
          lsSet('sr_pwa_key', parsed.key);
          settingsDialog.close();
          bootPwa(parsed.key, savedExtras);
        });
        settingsDialog.querySelector('[data-sr-set="forget"]').addEventListener('click', () => {
          lsDel('sr_pwa_key');
          lsDel(resumeKey);
          settingsDialog.close();
          cleanupActiveSession?.();
          cleanupActiveSession = null;
          renderSetupScreen();
        });
        settingsDialog.showModal();
      }

      function refreshHeaderAndBar() {
        const allDecks = getAllDecks();
        const active = getActiveDeck();
        const onlineRelays = Array.from(relayConns.values()).filter(c => c.status === 'connected');

        if (waitingCard) {
          const hadCode = Boolean(lastPodiumCode) && waitingCard.style.display !== 'none';
          waitingCard.style.display = allDecks.length ? 'none' : 'flex';
          if (allDecks.length && hadCode) navigator.vibrate?.(25);
        }
        if (active) {
          const rtt = relayConns.get(active.relayUrl).rtt;
          const suffix = relayList.length > 1 || mode === 'pwa' ? ` · ${active.relayLabel}` : '';
          const titleBit = active.deckTitle ? active.deckTitle : 'Connected to Projector';
          ui.setConnectionStatus('connected', allDecks.length, `${titleBit}${suffix}${Number.isFinite(rtt) ? " · " + rtt + "ms" : ""}`);
        } else if (onlineRelays.length > 0) {
          const waitText = relayList.length > 1
            ? `${onlineRelays.length}/${relayList.length} relays ready · waiting for presentation`
            : 'Relay ready · waiting for presentation';
          ui.setConnectionStatus('connected', 0, waitText);
        } else {
          ui.setConnectionStatus('offline', 0, 'Reconnecting…');
        }

        if (allDecks.length >= 2 && active) {
          ui.setDeckBar({
            visible: true,
            title: `${active.deckTitle || 'Presentation'} (${active.relayLabel})`,
            badge: `${allDecks.length} live ▾`
          });
        } else {
          ui.setDeckBar({ visible: false });
        }

        if (deckDialog.open) renderDeckDialogList();
      }

      function selectDeck(compositeKey, byUser) {
        if (byUser) { reconnectTarget = null; pinnedByUser = true; }
        if (activeCompositeKey === compositeKey) {
          refreshHeaderAndBar();
          return;
        }
        activeCompositeKey = compositeKey;
        ui.setGestureState({ active: false });
        const target = getActiveDeck();
        if (!target) {
          ui.resetState();
          refreshHeaderAndBar();
          return;
        }
        const cached = lastStates.get(compositeKey);
        if (cached) renderCurrent();
        else ui.resetState(`Connecting to ${target.deckTitle || 'presentation'}…`);
        sendToRelay(target.relayUrl, target.deckId !== 'default'
          ? { type: 'request_state', targetDeckId: target.deckId }
          : { type: 'request_state' });
        refreshHeaderAndBar();
      }

      function reconcileDecks() {
        const allDecks = getAllDecks();
        const currentKeys = new Set(allDecks.map(d => d.compositeKey));
        const newlyArrived = allDecks.filter(d => !knownKeys.has(d.compositeKey));
        knownKeys.clear();
        for (const k of currentKeys) knownKeys.add(k);

        if (reconnectTarget && currentKeys.has(reconnectTarget.compositeKey)) {
          const restoredKey = reconnectTarget.compositeKey;
          reconnectTarget = null;
          selectDeck(restoredKey, false);
          return;
        }
        if (allDecks.length === 0 || reconnectTarget) {
          activeCompositeKey = null;
          pinnedByUser = false;
          if (!hasConnectedDeck && !reconnectTarget && resumePreview) ui.renderState(resumePreview);
          else ui.resetState();
          refreshHeaderAndBar();
          return;
        }

        if (!activeCompositeKey || !currentKeys.has(activeCompositeKey)) {
          pinnedByUser = false;
          selectDeck(allDecks[0].compositeKey, false);
          return;
        }

        // If user hasn't interacted yet and a brand-new presentation just opened, follow it automatically
        if (!pinnedByUser && newlyArrived.length > 0) {
          selectDeck(newlyArrived[0].compositeKey, false);
          return;
        }

        refreshHeaderAndBar();
      }

      function connectRelay(conn) {
        if (destroyed) return;
        clearTimeout(conn.reconnectTimer);
        conn.monitor?.stop();
        if (conn.ws) {
          conn.ws.onopen = conn.ws.onclose = conn.ws.onmessage = conn.ws.onerror = null;
          try { conn.ws.close(); } catch {}
          conn.ws = null;
        }
        conn.status = 'connecting';
        rememberTarget(conn);
        conn.decks.clear();
        reconcileDecks();

        const wsUrl = buildWsUrl(conn.url, room, token, 'remote');
        if (!wsUrl) {
          conn.status = 'offline';
          reconcileDecks();
          return;
        }

        let sock;
        try { sock = new WebSocket(wsUrl); } catch {
          conn.status = 'offline';
          conn.reconnectTimer = setTimeout(() => connectRelay(conn), retryDelay(conn));
          reconcileDecks();
          return;
        }
        conn.ws = sock;
        conn.reconnectTimer = setTimeout(() => connectRelay(conn), 4000);

        sock.onopen = () => {
          if (destroyed || sock !== conn.ws) return;
          clearTimeout(conn.reconnectTimer);
          conn.backoffMs = 250;
          conn.monitor = monitorSocket(sock, () => connectRelay(conn), ms => {
            conn.rtt = ms;
            refreshHeaderAndBar();
          });
          conn.monitor.probe(false);
          conn.status = 'connected';
          reconcileDecks();
          sendToRelay(conn.url, { type: 'request_state' });
          if (apiToken) refreshSessionStatus();
        };

        sock.onmessage = (ev) => {
          if (destroyed || sock !== conn.ws) return;
          let msg;
          try { msg = JSON.parse(ev.data); } catch { return; }

          if (!msg || conn.monitor?.receive(msg)) return;
          conn.monitor?.noteActivity();
          if (msg.type === 'ack') {
            const entry = pending.get(msg.cmdId);
            if (entry?.url === conn.url && (!entry.msg.targetDeckId || entry.msg.targetDeckId === msg.deckId)) {
              if (msg.ok === false) {
                deliveryNotice('Projector could not apply command');
                forget(entry);
                return;
              }
              entry.acked = true;
              clearTimeout(entry.retry);
              if (previews.get(entry.key) !== entry) forget(entry);
            }
            return;
          }
          if (msg.type === 'presence') {
            conn.discovered = true;
            const previousTarget = getActiveDeck();
            conn.status = 'connected';
            conn.decks.clear();
            if (Array.isArray(msg.deckList)) {
              for (const d of msg.deckList) {
                if (!d || !d.deckId) continue;
                conn.decks.set(d.deckId, {
                  deckId: d.deckId,
                  deckTitle: d.deckTitle || '',
                  slideTitle: d.slideTitle || '',
                  index: Number.isInteger(d.index) ? d.index : null,
                  total: Number.isInteger(d.total) ? d.total : null,
                  connectedAt: Number(d.connectedAt) || Date.now(),
                  updatedAt: Number(d.updatedAt) || Date.now()
                });
              }
            } else if ((msg.decks || 0) > 0) {
              // Backwards compatibility with older relays that omit deckList
              conn.decks.set('default', {
                deckId: 'default',
                deckTitle: '',
                slideTitle: '',
                index: null,
                total: null,
                connectedAt: Date.now(),
                updatedAt: Date.now()
              });
            }
            if (previousTarget?.relayUrl === conn.url && !conn.decks.has(previousTarget.deckId)) {
              holdTarget(previousTarget);
            }
            for (const entry of pending.values()) {
              if (entry.url === conn.url && entry.retrySafe && !conn.decks.has(entry.deckId)) entry.sentOn = null;
            }
            reconcileDecks();
            flush(conn);
          } else if (msg.type === 'state') {
            conn.discovered = true;
            const deckId = (typeof msg.deckId === 'string' && msg.deckId) ? msg.deckId : 'default';
            const compositeKey = conn.url + '::' + deckId;
            const existing = conn.decks.get(deckId) || {
              deckId,
              deckTitle: '',
              slideTitle: '',
              index: null,
              total: null,
              connectedAt: Date.now(),
              updatedAt: Date.now()
            };
            if (typeof msg.deckTitle === 'string' && msg.deckTitle.trim()) existing.deckTitle = msg.deckTitle.trim();
            if (typeof msg.title === 'string') existing.slideTitle = msg.title;
            if (Number.isInteger(msg.index)) existing.index = msg.index;
            else if (Number.isInteger(msg.id)) existing.index = msg.id - 1;
            if (Number.isInteger(msg.total)) existing.total = msg.total;
            existing.updatedAt = Date.now();
            conn.decks.set(deckId, existing);
            // A deck may reach the backup before the phone loses its primary.
            // Only the same live page can carry an in-flight command across relays.
            if (msg.commandInstance) {
              for (const entry of pending.values()) {
                if (entry.acked || entry.url === conn.url || entry.deckId !== deckId ||
                    entry.msg.targetInstance !== msg.commandInstance) continue;
                if (previews.get(entry.key) === entry) {
                  previews.delete(entry.key);
                  previews.set(compositeKey, entry);
                }
                entry.url = conn.url;
                entry.key = compositeKey;
                if (reconnectTarget?.deckId === deckId) reconnectTarget = null;
              }
            }
            lastStates.set(compositeKey, msg);
            hasConnectedDeck = true;
            if (!activeCompositeKey || compositeKey === activeCompositeKey) {
              resumePreview = null;
              savePreview(msg);
            }
            const preview = previews.get(compositeKey);
            if (preview && (!msg.commandAck || preview.acked || msg.appliedCmdId === preview.msg.cmdId)) {
              previews.delete(compositeKey);
            }
            flush(conn);

            if (!activeCompositeKey) {
              reconcileDecks();
            } else if (compositeKey === activeCompositeKey) {
              renderCurrent();
              refreshHeaderAndBar();
            } else {
              refreshHeaderAndBar();
            }
          } else if (msg.type === 'gesture_state') {
            const deckId = (typeof msg.deckId === 'string' && msg.deckId) ? msg.deckId : 'default';
            const compositeKey = conn.url + '::' + deckId;
            if (!activeCompositeKey || compositeKey === activeCompositeKey) {
              ui.setGestureState(msg);
            }
          } else if (msg.type === 'audience_session') {
            if (msg.active) audienceOwner = conn.url;
            else if (audienceOwner && audienceOwner !== conn.url) return;
            else audienceOwner = null;
            updateAudienceState(msg.active ? msg : null);
          } else if (msg.type === 'audience_status') {
            if (audienceSession && Number.isInteger(msg.phones)) {
              audienceSession.phones = msg.phones;
              ui.setSessionBadge(audienceSession);
              if (sessionDialog?.open) renderSessionDialogBody();
            }
          }
        };

        sock.onclose = () => {
          if (destroyed || sock !== conn.ws) return;
          clearTimeout(conn.reconnectTimer);
          conn.monitor?.stop();
          rememberTarget(conn);
          conn.ws = null;
          conn.status = 'offline';
          conn.decks.clear();
          reconcileDecks();
          conn.reconnectTimer = setTimeout(() => connectRelay(conn), retryDelay(conn));
        };

        sock.onerror = () => {};
      }

      for (const rUrl of relayList) {
        const conn = {
          url: rUrl,
          label: relayDisplayLabel(rUrl, mountOpts.relayLabel),
          ws: null,
          status: 'connecting',
          reconnectTimer: null,
          backoffMs: 250,
          decks: new Map()
        };
        relayConns.set(rUrl, conn);
        connectRelay(conn);
      }

      function holdTarget(target) {
        reconnectTarget = target;
        clearTimeout(targetTimer);
        targetTimer = setTimeout(() => {
          reconnectTarget = null;
          reconcileDecks();
        }, 3000);
      }
      function rememberTarget(conn) {
        const target = getActiveDeck();
        if (target?.relayUrl === conn.url) holdTarget(target);
      }
      function wakeConnections() {
        keepAwake();
        for (const conn of relayConns.values()) {
          conn.backoffMs = 250;
          if (conn.ws?.readyState === WebSocket.OPEN) conn.monitor?.probe();
          else connectRelay(conn);
        }
      }
      const onVisibility = () => { if (document.visibilityState === 'visible') wakeConnections(); };
      const wakeEvents = ['pageshow', 'focus', 'online'];
      for (const name of wakeEvents) global.addEventListener?.(name, wakeConnections);
      document.addEventListener('pointerdown', keepAwake, { once: true });
      document.addEventListener('visibilitychange', onVisibility);

      cleanupActiveSession = () => {
        destroyed = true;
        ui.dispose();
        clearTimeout(codeExpiry);
        clearInterval(codeTick);
        clearTimeout(feedbackTimer);
        clearTimeout(targetTimer);
        for (const entry of pending.values()) { clearTimeout(entry.timer); clearTimeout(entry.retry); }
        for (const name of wakeEvents) global.removeEventListener?.(name, wakeConnections);
        document.removeEventListener('pointerdown', keepAwake);
        document.removeEventListener('visibilitychange', onVisibility);
        for (const conn of relayConns.values()) {
          clearTimeout(conn.reconnectTimer);
          conn.monitor?.stop();
          if (conn.ws) {
            conn.ws.onopen = conn.ws.onclose = conn.ws.onmessage = conn.ws.onerror = null;
            try { conn.ws.close(); } catch {}
          }
        }
        deckDialog?.remove();
        settingsDialog?.remove();
        sessionDialog?.remove();
        resetConfirms();
      };
    }

    function bootPwa(presenterKey, extraRelays) {
      const creds = deriveKeyCredentials(presenterKey);
      if (!creds) {
        renderSetupScreen();
        return;
      }
      const baseOrigin = normalizeRelayUrl(location.origin);
      const relays = [
        ...(baseOrigin ? [baseOrigin] : []),
        ...(Array.isArray(mountOpts.defaultRelays) ? mountOpts.defaultRelays : []),
        ...(Array.isArray(extraRelays) ? extraRelays : [])
      ];
      startControllerSession({
        mode: 'pwa',
        room: creds.room,
        token: creds.token,
        relays,
        presenterKey,
        extraRelays
      });
    }

    function renderSetupScreen() {
      const extraRelays = loadExtraRelays();
      const showIosHint = !isStandalonePwa();
      rootEl.innerHTML = `<div class="sr-setup-wrap">
        <div class="sr-setup-card">
          <div>
            <div style="font-size:21px;font-weight:800;letter-spacing:-0.02em">Slides Remote</div>
            <div style="font-size:13px;color:#94a3b8;margin-top:4px;line-height:1.45">
              Enter your persistent private key once to auto-connect to all your future presentations — no QR code needed.
            </div>
          </div>
          <div>
            <label class="sr-field-label" for="srSetupKey">Private Key or Setup Link</label>
            <input id="srSetupKey" type="text" class="sr-dark-input" placeholder="Paste PRESENTER_KEY or setup URL" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" />
          </div>
          <div style="display:flex;gap:8px">
            <button type="button" data-sr-setup="paste" class="sr-dark-btn secondary" style="flex:1">Paste from Clipboard</button>
            <button type="button" data-sr-setup="save" class="sr-dark-btn primary" style="flex:1.25">Save &amp; Connect</button>
          </div>
          <details style="font-size:12px;color:#94a3b8">
            <summary style="cursor:pointer;font-weight:700;color:#cbd5e1">Optional: Extra Relay URLs &amp; One-Off Room</summary>
            <div style="display:flex;flex-direction:column;gap:10px;margin-top:10px">
              <div>
                <label class="sr-field-label" for="srSetupRelays">Extra Relay URLs (e.g. Tailscale Funnel)</label>
                <textarea id="srSetupRelays" rows="2" class="sr-dark-input" placeholder="https://machine.tailnet.ts.net:10000">${esc(extraRelays.join('\n'))}</textarea>
              </div>
              <div style="border-top:1px solid #334155;padding-top:10px">
                <div class="sr-field-label">Or join a one-off session</div>
                <div style="display:grid;grid-template-columns:1fr 1fr auto;gap:6px">
                  <input id="srOneOffRoom" class="sr-dark-input" placeholder="Room" />
                  <input id="srOneOffToken" class="sr-dark-input" placeholder="PIN" />
                  <button type="button" data-sr-setup="join" class="sr-dark-btn secondary" style="padding:0 12px">Join</button>
                </div>
              </div>
            </div>
          </details>
          <div data-sr-setup="err" style="display:none;color:#fca5a5;font-size:12.5px"></div>
          ${showIosHint ? `<div style="font-size:11.5px;color:#94a3b8;background:#020617;border:1px solid #1e293b;border-radius:10px;padding:10px;line-height:1.45">
            <strong style="color:#e2e8f0">iPhone tip:</strong> Tap <strong>Share → Add to Home Screen</strong> first, then open the Home Screen icon and paste your key once (iOS keeps Safari and Home Screen storage separate).
          </div>` : ''}
        </div>
      </div>`;

      const keyInp = rootEl.querySelector('#srSetupKey');
      const relaysInp = rootEl.querySelector('#srSetupRelays');
      const errEl = rootEl.querySelector('[data-sr-setup="err"]');

      const applyKey = () => {
        const parsed = parseSetupInput(keyInp.value);
        const creds = deriveKeyCredentials(parsed.key);
        if (!creds) {
          errEl.textContent = 'Enter a private key (at least 8 characters) or paste a full setup link.';
          errEl.style.display = 'block';
          return;
        }
        const manualRelays = (relaysInp?.value || '').split(/\r?\n|,/).map(normalizeRelayUrl).filter(Boolean);
        const savedExtras = saveExtraRelays([...manualRelays, ...parsed.extraRelays]);
        lsSet('sr_pwa_key', parsed.key);
        bootPwa(parsed.key, savedExtras);
      };

      rootEl.querySelector('[data-sr-setup="paste"]').addEventListener('click', async () => {
        errEl.style.display = 'none';
        try {
          const text = await navigator.clipboard.readText();
          if (text) {
            keyInp.value = text.trim();
            const parsed = parseSetupInput(keyInp.value);
            if (parsed.extraRelays.length && relaysInp) {
              const merged = Array.from(new Set([
                ...relaysInp.value.split(/\r?\n|,/).map(normalizeRelayUrl).filter(Boolean),
                ...parsed.extraRelays
              ])).filter(u => u !== normalizeRelayUrl(location.origin));
              relaysInp.value = merged.join('\n');
            }
            if (deriveKeyCredentials(parsed.key)) applyKey();
          }
        } catch {
          keyInp.focus();
          errEl.textContent = 'Tap inside the box above and choose Paste.';
          errEl.style.display = 'block';
        }
      });

      rootEl.querySelector('[data-sr-setup="save"]').addEventListener('click', applyKey);
      keyInp.addEventListener('keydown', (e) => { if (e.key === 'Enter') applyKey(); });

      rootEl.querySelector('[data-sr-setup="join"]')?.addEventListener('click', () => {
        const r = rootEl.querySelector('#srOneOffRoom').value.trim();
        const t = rootEl.querySelector('#srOneOffToken').value.trim();
        if (!r || t.length < 6) {
          errEl.textContent = 'Enter a valid Room and PIN (6+ characters).';
          errEl.style.display = 'block';
          return;
        }
        const base = normalizeRelayUrl(location.origin);
        startControllerSession({ mode: 'session', room: r, token: t, relays: base ? [base] : [] });
      });
    }

    // Mode 1: Explicit ?r=...&t=... session URL (QR code scan)
    if (urlRoom && urlToken) {
      const relay = urlRelay || normalizeRelayUrl(location.origin);
      startControllerSession({ mode: 'session', room: urlRoom, token: urlToken, relays: relay ? [relay] : [] });
      return;
    }

    // Mode 2: Persistent Saved Web App (PWA)
    const savedKey = (lsGet('sr_pwa_key') || '').trim();
    if (savedKey && deriveKeyCredentials(savedKey)) {
      bootPwa(savedKey, loadExtraRelays());
    } else {
      renderSetupScreen();
    }
  }

  /* ==========================================================================
     5. REUSABLE STAGE GESTURE CONTROLS (Registry + Built-in Handlers)
     ========================================================================== */
  function clampNum(v, min, max) {
    return Math.min(max, Math.max(min, v));
  }

  function dispatchSimpleEvent(el, name) {
    if (!el || typeof el.dispatchEvent !== 'function' || typeof Event !== 'function') return;
    el.dispatchEvent(new Event(name, { bubbles: true }));
  }

  function dispatchCustomEvent(el, name, detail) {
    if (!el || typeof el.dispatchEvent !== 'function') return;
    if (typeof CustomEvent === 'function') {
      el.dispatchEvent(new CustomEvent(name, { bubbles: true, detail }));
    }
  }

  function createRangeSliderHandler(axis) {
    return {
      hint: axis === 'y'
        ? 'Drag ↑ ↓ to adjust · tap away to release'
        : 'Drag ← → to adjust · tap away to release',
      onActivate(ctx) {
        const { el, target, config } = ctx;
        const inp = (target && target.type === 'range')
          ? target
          : ((el.tagName === 'INPUT' && el.type === 'range') ? el : el.querySelector?.('input[type="range"]'));
        if (!inp) return false;
        const min = Number.isFinite(Number(inp.min)) && inp.min !== '' ? Number(inp.min) : 0;
        const max = Number.isFinite(Number(inp.max)) && inp.max !== '' ? Number(inp.max) : 100;
        const step = Number(inp.step) > 0 ? Number(inp.step) : 1;
        const decMatch = String(step).match(/\.(\d+)/);
        const decimals = decMatch ? decMatch[1].length : 0;
        const current = Number.isFinite(Number(inp.value)) ? Number(inp.value) : min;
        ctx.state = {
          inp,
          min,
          max,
          step,
          decimals,
          raw: current,
          lastApplied: current,
          sensitivity: Number(config.sensitivity) > 0 ? Number(config.sensitivity) : 1.4,
          invert: config.invert === true || config.invert === 'true'
        };
      },
      onDrag(ctx) {
        const s = ctx.state;
        if (!s) return;
        const deltaNorm = axis === 'y' ? -(ctx.dy || 0) : (ctx.dx || 0);
        const signed = s.invert ? -deltaNorm : deltaNorm;
        const span = s.max - s.min;
        if (span <= 0) return;
        s.raw = clampNum(s.raw + signed * span * s.sensitivity, s.min, s.max);
        const snapped = s.min + Math.round((s.raw - s.min) / s.step) * s.step;
        const val = Number(clampNum(snapped, s.min, s.max).toFixed(s.decimals));
        if (val !== s.lastApplied) {
          s.lastApplied = val;
          s.inp.value = String(val);
          dispatchSimpleEvent(s.inp, 'input');
          dispatchSimpleEvent(s.inp, 'change');
        }
      }
    };
  }

  const gestureTypes = {
    'slider-x': createRangeSliderHandler('x'),
    'slider-y': createRangeSliderHandler('y'),
    counter: {
      hint: 'Tap to step · drag ← → to adjust · tap away to release',
      onActivate(ctx) {
        const { el, target, config } = ctx;
        const vt = config.valueTarget ? (el.querySelector?.(config.valueTarget) || document.querySelector?.(config.valueTarget)) : target;
        const step = Number(config.step) > 0 ? Number(config.step) : 1;
        const min = config.min !== undefined && config.min !== '' && Number.isFinite(Number(config.min)) ? Number(config.min) : -Infinity;
        const max = config.max !== undefined && config.max !== '' && Number.isFinite(Number(config.max)) ? Number(config.max) : Infinity;
        const rawInit = el.dataset?.srValue !== undefined ? Number(el.dataset.srValue) : (('value' in vt && vt.value !== undefined && vt.value !== '') ? Number(vt.value) : parseFloat(vt?.textContent || '0'));
        const value = Number.isFinite(rawInit) ? rawInit : 0;
        ctx.state = { vt: vt || el, step, min, max, value, dragAccum: 0 };
        const applyDelta = (delta) => {
          const s = ctx.state;
          const next = clampNum(s.value + delta, s.min, s.max);
          if (next === s.value) return;
          s.value = next;
          if (el.dataset) el.dataset.srValue = String(next);
          if (s.vt && 'value' in s.vt && s.vt.tagName === 'INPUT') s.vt.value = String(next);
          else if (s.vt) s.vt.textContent = String(next);
          dispatchCustomEvent(el, 'sr-gesture-change', { value: next, delta, type: 'counter' });
        };
        ctx.state.applyDelta = applyDelta;
        if (config.activateStep !== false && config.activateStep !== 'false') {
          applyDelta(step);
        }
      },
      onTap(ctx) {
        ctx.state?.applyDelta(ctx.state.step);
      },
      onDrag(ctx) {
        const s = ctx.state;
        if (!s) return;
        s.dragAccum += (ctx.dx || 0);
        const unit = 0.08;
        while (Math.abs(s.dragAccum) >= unit) {
          const dir = s.dragAccum > 0 ? 1 : -1;
          s.dragAccum -= dir * unit;
          s.applyDelta(dir * s.step);
        }
      }
    },
    resize: {
      hint: 'Drag to resize · tap away to release',
      onActivate(ctx) {
        const { el, target, config } = ctx;
        const box = target || el;
        const rect = box.getBoundingClientRect ? box.getBoundingClientRect() : { width: 120, height: 80 };
        const w = rect.width || box.offsetWidth || 120;
        const h = rect.height || box.offsetHeight || 80;
        ctx.state = {
          box,
          w,
          h,
          ratio: w / Math.max(1, h),
          minW: Number(config.minW) > 0 ? Number(config.minW) : 40,
          maxW: Number(config.maxW) > 0 ? Number(config.maxW) : Infinity,
          minH: Number(config.minH) > 0 ? Number(config.minH) : 40,
          maxH: Number(config.maxH) > 0 ? Number(config.maxH) : Infinity,
          aspect: config.aspect === true || config.aspect === 'true'
        };
      },
      onDrag(ctx) {
        const s = ctx.state;
        if (!s) return;
        const sw = ctx.stageRect?.width || 1000;
        const sh = ctx.stageRect?.height || 562.5;
        const dxPx = (ctx.dx || 0) * sw;
        const dyPx = (ctx.dy || 0) * sh;
        s.w = clampNum(s.w + dxPx, s.minW, s.maxW);
        if (s.aspect) {
          s.h = clampNum(s.w / Math.max(0.01, s.ratio), s.minH, s.maxH);
        } else {
          s.h = clampNum(s.h + dyPx, s.minH, s.maxH);
        }
        const rw = Math.round(s.w), rh = Math.round(s.h);
        if (s.box.style) {
          s.box.style.width = `${rw}px`;
          s.box.style.height = `${rh}px`;
        }
        dispatchCustomEvent(ctx.el, 'sr-gesture-resize', { width: rw, height: rh });
      }
    },
    toggle: {
      hint: 'Tap to toggle',
      onActivate(ctx) {
        (ctx.target || ctx.el).click?.();
        return false;
      }
    }
  };

  function registerGestureType(name, handler) {
    if (!name || !handler) return;
    gestureTypes[name] = handler;
  }

  /* ==========================================================================
     6. PROJECTOR DECK INTEGRATION: SlideRemote.init(options)
     ========================================================================== */
  function init(opts = {}) {
    injectStyles();
    const { stageSelector = '#slideStage', fullscreenSelector = '', getState, onNav, onAction, onGrid, onFullscreen, onStatusChange, onAudienceSession, bindKeyR = true, gesture = {} } = opts;
    const gestureOpts = {
      activateRadius: Number(gesture.activateRadius) > 0 ? Number(gesture.activateRadius) : 0.045,
      deactivateRadius: Number(gesture.deactivateRadius) > 0 ? Number(gesture.deactivateRadius) : 0.09
    };
    const params = new URLSearchParams(location.search);

    function safeGet(kind, key) { try { return global[kind]?.getItem(key) ?? null; } catch { return null; } }
    function safeSet(kind, key, val) { try { global[kind]?.setItem(key, val); } catch {} }
    function safeRemove(kind, key) { try { global[kind]?.removeItem(key) ?? null; } catch {} }

    const isHttpUrl = (u) => Boolean(u && /^https?:\/\//i.test(u));
    const defaults = global.SLIDE_REMOTE_DEFAULTS || {};
    const isPublicMode = Boolean(defaults.publicMode || opts.autoConnect === false);
    const claimRelay = normalizeRelayUrl(opts.claimRelay || defaults.claimRelay || '');

    // Bootstrap private presenter/podium session from #live=<base64url> without leaking to GitHub or URL bar
    function consumeHashLiveSession() {
      const rawHash = String(location.hash || '');
      if (!rawHash.includes('live=')) return null;
      const parsed = parseLiveLink(rawHash);
      if (!parsed) return null;
      // Preserve any slide hash like #s12 if combined as #s12&live=...
      const keptParts = rawHash.replace(/^#/, '').split('&').filter(p => p && !p.startsWith('live='));
      try {
        const cleanUrl = location.pathname + location.search + (keptParts.length ? '#' + keptParts.join('&') : '');
        history.replaceState(null, '', cleanUrl);
      } catch {}
      if (parsed.exp && Date.now() / 1000 >= parsed.exp) return null;
      safeSet('sessionStorage', 'sr_live_session', JSON.stringify(parsed));
      return parsed;
    }

    function loadStoredLiveSession() {
      try {
        const raw = safeGet('sessionStorage', 'sr_live_session');
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || !parsed.relay || !parsed.room || !parsed.token) return null;
        if (parsed.exp && Date.now() / 1000 >= parsed.exp) {
          safeRemove('sessionStorage', 'sr_live_session');
          return null;
        }
        return parsed;
      } catch {
        return null;
      }
    }

    let liveSession = consumeHashLiveSession() || loadStoredLiveSession();

    const rawPersistentKey = isPublicMode ? '' : (opts.presenterKey || defaults.presenterKey || safeGet('localStorage', 'sr_presenter_key') || '');
    const persistentCreds = deriveKeyCredentials(rawPersistentKey) ||
      ((opts.persistent && opts.room && opts.token) ? { room: opts.room, token: opts.token, persistent: true } : null) ||
      ((defaults.persistent && defaults.room && defaults.token) ? { room: defaults.room, token: defaults.token, persistent: true } : null);

    let useTempSession = safeGet('sessionStorage', 'sr_temp_mode') === '1';
    let room = '', token = '', podId = '', sessionExp = null, isPersistent = false;
    function resolveCredentials() {
      if (liveSession) {
        room = liveSession.room;
        token = liveSession.token;
        podId = liveSession.podId || '';
        sessionExp = liveSession.exp || null;
        isPersistent = Boolean(liveSession.persistent || liveSession.podId);
        return;
      }
      podId = '';
      sessionExp = null;
      const qRoom = (params.get('room') || '').trim();
      const qToken = (params.get('token') || '').trim();
      if (qRoom && qToken.length >= 6) {
        room = qRoom;
        token = qToken;
        isPersistent = false;
        return;
      }
      if (persistentCreds && !useTempSession) {
        room = persistentCreds.room;
        token = persistentCreds.token;
        isPersistent = true;
        return;
      }
      isPersistent = false;
      room = safeGet('sessionStorage', 'sr_room') || randId(6);
      token = safeGet('sessionStorage', 'sr_token') || randId(10);
      safeSet('sessionStorage', 'sr_room', room);
      safeSet('sessionStorage', 'sr_token', token);
    }
    resolveCredentials();

    // Tab-scoped deckId so a 1-time podium tab survives refresh while separate tabs stay distinct
    const deckId = safeGet('sessionStorage', 'sr_deck_id') || ('d_' + randId(8));
    safeSet('sessionStorage', 'sr_deck_id', deckId);
    function getDeckTitle() {
      const raw = opts.deckTitle || document.title || (location.pathname.split('/').pop() || '').replace(/\.html?$/i, '') || 'Presentation';
      return String(raw).trim().slice(0, 120) || 'Presentation';
    }

    let relayBase = liveSession?.relay
      || params.get('relay')
      || (isPublicMode ? '' : (safeGet('localStorage', 'sr_relay_base') || opts.relayBase || defaults.relayBase ||
        ((location.protocol === 'http:' || location.protocol === 'https:') ? location.origin : '')));
    let backupRelay = liveSession?.backupRelay
      || params.get('backup')
      || (isPublicMode ? '' : (safeGet('localStorage', 'sr_backup_relay') || opts.backupRelay || defaults.backupRelay || ''));
    let usingBackup = false;
    let audienceSession = null;

    function emitAudienceSession(next) {
      audienceSession = (next && next.active) ? { ...next, active: true } : null;
      onAudienceSession?.(audienceSession);
      try {
        global.dispatchEvent?.(new CustomEvent('slides-remote:audience', { detail: audienceSession }));
      } catch {}
    }

    function reportAudiencePhones(phones) {
      if (!Number.isInteger(phones) || phones < 0) return;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: 'audience_status', phones })); } catch {}
      }
    }

    function applyLiveLink(raw) {
      const parsed = parseLiveLink(raw);
      if (!parsed) return false;
      if (parsed.exp && Date.now() / 1000 >= parsed.exp) return false;
      liveSession = parsed;
      safeSet('sessionStorage', 'sr_live_session', JSON.stringify(parsed));
      relayBase = parsed.relay;
      backupRelay = parsed.backupRelay || '';
      resolveCredentials();
      connect(false);
      refreshModal();
      return true;
    }

    let ws = null, reconnectTimer = null, connectTimer = null, remoteCount = 0;
    let modalEl = null, simEl = null, simUI = null, laserEl = null, laserVis = null, laserTimer = null;
    let hudEl = null, activeGesture = null, hoveredEl = null;
    let stageFsActive = false, fsBackdropEl = null, fsStageEl = null, fsWrapEl = null, builtinGridEl = null;
    const manualGestures = [];

    let geometry, laserFrame, pendingLaser, laserX = 0, laserY = 0, laserPaintedAt = 0, laserSnapNext = true;
    const invalidateGeometry = () => { geometry = null; laserSnapNext = true; };
    function stageGeometry() {
      if (geometry) return geometry;
      const stage = document.querySelector(stageSelector);
      if (!stage) return null;
      const entries = getGestureEntries(stage).map(entry => ({ ...entry, rect: entry.el.getBoundingClientRect() }));
      geometry = { stage, rect: stage.getBoundingClientRect(), width: stage.clientWidth,
        height: stage.clientHeight, entries };
      return geometry;
    }

    function ensureLaser(stage) {
      if (!stage) return null;
      if (!laserEl || !stage.contains(laserEl)) {
        if (getComputedStyle(stage).position === 'static') stage.style.position = 'relative';
        laserEl = document.createElement('div');
        laserEl.className = 'sr-laser';
        laserVis = document.createElement('div');
        laserVis.className = 'sr-laser-dot';
        laserEl.appendChild(laserVis);
        stage.appendChild(laserEl);
      }
      return stage;
    }

    function ensureHud(stage) {
      if (!stage) return null;
      if (!hudEl || !stage.contains(hudEl)) {
        hudEl = document.createElement('div');
        hudEl.className = 'sr-gesture-hud';
        stage.appendChild(hudEl);
      }
      return hudEl;
    }

    function paintLaser(now) {
      laserFrame = null;
      const point = pendingLaser;
      const frame = stageGeometry();
      if (!point || !frame || !ensureLaser(frame.stage)) return;
      const targetX = clampNum(point.nx, 0, 1) * frame.width;
      const targetY = clampNum(point.ny, 0, 1) * frame.height;
      laserVis.className = point.mode === 'spotlight' ? 'sr-laser-spot' : 'sr-laser-dot';
      const ts = typeof now === 'number' ? now : performance.now();
      const shouldSnap = point.snap || laserSnapNext || !laserPaintedAt || (ts - laserPaintedAt > 120) || !global.requestAnimationFrame;
      if (shouldSnap) {
        laserX = targetX;
        laserY = targetY;
        laserSnapNext = false;
      } else {
        const blend = 1 - Math.exp(-Math.max(1, ts - laserPaintedAt) / 12);
        laserX += (targetX - laserX) * blend;
        laserY += (targetY - laserY) * blend;
        if (Math.hypot(targetX - laserX, targetY - laserY) < 0.45) {
          laserX = targetX;
          laserY = targetY;
        } else {
          laserFrame = nextFrame(paintLaser);
        }
      }
      laserPaintedAt = ts;
      point.snap = false;
      laserEl.style.transform = `translate3d(${laserX.toFixed(1)}px, ${laserY.toFixed(1)}px, 0)`;
      laserEl.classList.add('visible');
      clearTimeout(laserTimer);
      laserTimer = setTimeout(hideLaser, point.duration);
    }

    function showLaser(nx, ny, mode, duration = 2200, snap = false) {
      pendingLaser = { nx, ny, mode, duration, snap: Boolean(snap) };
      if (laserFrame != null) return;
      laserFrame = nextFrame(paintLaser);
    }

    function hideLaser() {
      cancelFrame(laserFrame);
      laserFrame = null;
      pendingLaser = null;
      laserPaintedAt = 0;
      laserSnapNext = true;
      if (laserEl) laserEl.classList.remove('visible');
    }

    function sendGestureState(payload) {
      const msg = { ...payload, type: 'gesture_state' };
      if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify(msg)); } catch {}
      }
      if (simUI) simUI.setGestureState?.(msg);
    }

    function clearHover() {
      if (hoveredEl) {
        hoveredEl.classList?.remove('sr-gesture-hover');
        hoveredEl = null;
      }
    }

    function parseDomGestureConfig(el) {
      const ds = el.dataset || {};
      return {
        type: ds.srGesture,
        label: ds.srLabel || '',
        target: ds.srTarget || '',
        sensitivity: ds.srSensitivity,
        radius: ds.srRadius,
        step: ds.srStep,
        min: ds.srMin,
        max: ds.srMax,
        invert: ds.srInvert,
        aspect: ds.srAspect,
        minW: ds.srMinW,
        maxW: ds.srMaxW,
        minH: ds.srMinH,
        maxH: ds.srMaxH,
        valueTarget: ds.srValueTarget,
        activateStep: ds.srActivateStep
      };
    }

    function getGestureEntries(stage) {
      const entries = [];
      const seen = new Set();
      for (const m of manualGestures) {
        if (m.el && stage.contains(m.el)) {
          entries.push(m);
          seen.add(m.el);
        }
      }
      const nodes = stage.querySelectorAll ? stage.querySelectorAll('[data-sr-gesture]') : [];
      for (const el of nodes) {
        if (seen.has(el)) continue;
        const config = parseDomGestureConfig(el);
        if (config.type) entries.push({ el, type: config.type, config });
      }
      return entries;
    }

    function measureControls(stage, nx, ny) {
      const { entries, rect: sr } = stageGeometry();
      if (entries.length === 0) return [];
      const sw = sr.width || stage.clientWidth || 1;
      const sh = sr.height || stage.clientHeight || 1;
      const diag = Math.hypot(sw, sh) || 1;
      const px = sr.left + clampNum(nx, 0, 1) * sw;
      const py = sr.top + clampNum(ny, 0, 1) * sh;
      return entries.map(entry => {
        const er = entry.rect;
        const cx = clampNum(px, er.left, er.right);
        const cy = clampNum(py, er.top, er.bottom);
        const distPx = Math.hypot(px - cx, py - cy);
        const centerDistPx = Math.hypot(px - (er.left + er.width / 2), py - (er.top + er.height / 2));
        return {
          entry,
          er,
          sr,
          distPx,
          normDist: distPx / diag,
          centerDistPx
        };
      }).sort((a, b) => (a.normDist - b.normDist) || (a.centerDistPx - b.centerDistPx));
    }

    function resolveTarget(el, config) {
      if (!config.target) return el;
      if (typeof config.target === 'string') {
        return el.querySelector?.(config.target) || document.querySelector?.(config.target) || el;
      }
      return config.target;
    }

    function buildGestureCtx(active, stage, extra = {}) {
      const frame = stage && stageGeometry();
      const stageRect = frame?.rect;
      const elRect = frame?.entries.find(entry => entry.el === active.el)?.rect;
      return {
        el: active.el,
        target: active.target,
        config: active.config,
        stage,
        stageRect,
        elRect,
        state: active.state,
        ...extra
      };
    }

    function deactivateGesture() {
      if (!activeGesture) return;
      const prev = activeGesture;
      const stage = document.querySelector(stageSelector);
      try {
        prev.handler.onDeactivate?.(buildGestureCtx(prev, stage));
      } catch {}
      prev.el.classList?.remove('sr-gesture-active');
      if (hudEl) hudEl.classList.remove('visible');
      activeGesture = null;
      sendGestureState({ active: false });
    }

    function activateGesture(entry, stage, nx, ny) {
      const handler = gestureTypes[entry.type];
      if (!handler) return false;
      if (activeGesture && activeGesture.el !== entry.el) {
        deactivateGesture();
      }
      clearHover();
      const target = resolveTarget(entry.el, entry.config);
      const next = {
        el: entry.el,
        target,
        type: entry.type,
        config: entry.config,
        handler,
        state: null,
        strokeStart: { x: nx, y: ny },
        strokeLast: { x: nx, y: ny },
        totalDx: 0,
        totalDy: 0
      };
      const ctx = buildGestureCtx(next, stage, { nx, ny });
      const res = handler.onActivate?.(ctx);
      next.state = ctx.state;
      if (res === false) {
        return false;
      }
      activeGesture = next;
      entry.el.classList?.add('sr-gesture-active');
      hideLaser();
      const label = entry.config.label || entry.type;
      const hint = entry.config.hint || handler.hint || 'Drag to adjust · tap away to release';
      const hud = ensureHud(stage);
      if (hud) {
        hud.textContent = `● ${label} · ${hint}`;
        hud.classList.add('visible');
      }
      sendGestureState({ active: true, label, hint, gestureType: entry.type });
      return true;
    }

    function registerGesture(elOrSelector, config = {}) {
      const el = typeof elOrSelector === 'string' ? document.querySelector(elOrSelector) : elOrSelector;
      if (!el) return () => {};
      const entry = { el, type: config.type || el.dataset?.srGesture || 'slider-x', config };
      manualGestures.push(entry);
      invalidateGeometry();
      return () => {
        invalidateGeometry();
        const idx = manualGestures.indexOf(entry);
        if (idx !== -1) manualGestures.splice(idx, 1);
        if (activeGesture?.el === el) deactivateGesture();
      };
    }

    function isNativeFullscreen() {
      return Boolean(document.fullscreenElement || document.webkitFullscreenElement);
    }

    function enterStageFullscreen() {
      const stage = document.querySelector(stageSelector);
      if (!stage) return;
      const wrap = (fullscreenSelector ? document.querySelector(fullscreenSelector) : null) ||
        document.querySelector('#stageWrap');
      const useWrap = Boolean(wrap && wrap !== stage && wrap.contains(stage));
      if (useWrap) {
        if (fsStageEl) { fsStageEl.classList.remove('sr-fs-stage'); fsStageEl = null; }
        if (fsBackdropEl) { fsBackdropEl.remove(); fsBackdropEl = null; }
        if (fsWrapEl && fsWrapEl !== wrap) fsWrapEl.classList.remove('sr-fs-wrap');
        fsWrapEl = wrap;
        fsWrapEl.classList.add('sr-fs-wrap');
      } else {
        if (fsWrapEl) { fsWrapEl.classList.remove('sr-fs-wrap'); fsWrapEl = null; }
        if (!fsBackdropEl) {
          fsBackdropEl = document.createElement('div');
          fsBackdropEl.className = 'sr-fs-backdrop';
          document.body.appendChild(fsBackdropEl);
        }
        if (fsStageEl && fsStageEl !== stage) fsStageEl.classList.remove('sr-fs-stage');
        fsStageEl = stage;
        fsStageEl.classList.add('sr-fs-stage');
      }
      document.documentElement.classList.add('sr-stage-fs-active');
      stageFsActive = true;
    }

    function exitStageFullscreen() {
      if (fsWrapEl) {
        fsWrapEl.classList.remove('sr-fs-wrap');
        fsWrapEl = null;
      }
      if (fsStageEl) {
        fsStageEl.classList.remove('sr-fs-stage');
        fsStageEl = null;
      }
      if (fsBackdropEl) {
        fsBackdropEl.remove();
        fsBackdropEl = null;
      }
      document.documentElement.classList.remove('sr-stage-fs-active');
      stageFsActive = false;
    }

    function closeBuiltinGrid() {
      if (builtinGridEl) {
        builtinGridEl.remove();
        builtinGridEl = null;
      }
    }

    function isDeckGridOpen() {
      if (builtinGridEl) return true;
      const m = document.getElementById('gridModal');
      if (!m) return false;
      if (m.hidden || m.classList.contains('hidden')) return false;
      try { return getComputedStyle(m).display !== 'none'; } catch { return true; }
    }

    function toggleBuiltinGrid(force) {
      const wantOpen = typeof force === 'boolean' ? force : !builtinGridEl;
      if (!wantOpen) {
        closeBuiltinGrid();
        return;
      }
      closeBuiltinGrid();
      const st = typeof getState === 'function' ? (getState() || {}) : {};
      const total = Number.isSafeInteger(st.total) && st.total > 0 ? st.total : 0;
      const currentIdx = Number.isInteger(st.index) ? st.index : (Number.isInteger(st.id) ? st.id - 1 : -1);
      const titles = Array.isArray(st.slideTitles) ? st.slideTitles : [];
      const overlay = document.createElement('div');
      overlay.className = 'sr-grid-overlay';
      overlay.innerHTML = `<div class="sr-grid-panel">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:12px">
          <div>
            <div style="font-size:16px;font-weight:800">Slide Overview${total ? ` (${total} slides)` : ''}</div>
            <div style="font-size:12px;color:#5b6472;margin-top:2px">Click any slide to jump directly</div>
          </div>
          <button type="button" data-sr-grid-close class="sr-btn" style="background:#f1f5f9;color:#14213d">Close (Esc)</button>
        </div>
        <div class="sr-grid-cards"></div>
      </div>`;
      const cardsEl = overlay.querySelector('.sr-grid-cards');
      for (let i = 0; i < total; i++) {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'sr-grid-card';
        if (i === currentIdx) card.setAttribute('aria-current', 'page');
        const t = titles[i] || `Slide ${i + 1}`;
        card.innerHTML = `<div style="font-size:11px;font-weight:800;color:#1d5ca8;font-family:ui-monospace,Menlo,monospace;margin-bottom:4px">#${i + 1}</div>
          <div style="font-size:12.5px;font-weight:600;line-height:1.3">${esc(t)}</div>`;
        card.addEventListener('click', () => {
          closeBuiltinGrid();
          onNav?.('goto', i);
          sync();
        });
        cardsEl.appendChild(card);
      }
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) { closeBuiltinGrid(); sync(); }
      });
      overlay.querySelector('[data-sr-grid-close]')?.addEventListener('click', () => {
        closeBuiltinGrid();
        sync();
      });
      document.body.appendChild(overlay);
      builtinGridEl = overlay;
    }

    function toggleGridRemote(force) {
      if (typeof onGrid === 'function') {
        onGrid(force);
      } else if (typeof global.toggleGrid === 'function') {
        global.toggleGrid(force);
      } else {
        toggleBuiltinGrid(force);
      }
      sync();
    }

    function toggleFullscreenRemote(force) {
      const currentlyFull = isNativeFullscreen() || stageFsActive;
      const wantOpen = typeof force === 'boolean' ? force : !currentlyFull;
      if (typeof onFullscreen === 'function') {
        onFullscreen(wantOpen);
        sync();
        return;
      }
      if (!wantOpen) {
        if (isNativeFullscreen()) {
          const exitFn = document.exitFullscreen || document.webkitExitFullscreen;
          Promise.resolve().then(() => exitFn?.call(document)).catch(() => {}).finally(() => {
            exitStageFullscreen();
            sync();
          });
        } else {
          exitStageFullscreen();
          sync();
        }
        return;
      }
      const targetEl = (fullscreenSelector ? document.querySelector(fullscreenSelector) : null) ||
        document.querySelector('#stageWrap') ||
        document.querySelector(stageSelector) ||
        document.documentElement;
      const reqFn = targetEl && (targetEl.requestFullscreen || targetEl.webkitRequestFullscreen);
      if (typeof reqFn === 'function') {
        Promise.resolve().then(() => reqFn.call(targetEl)).then(() => {
          exitStageFullscreen();
          sync();
        }).catch(() => {
          enterStageFullscreen();
          sync();
        });
      } else {
        enterStageFullscreen();
        sync();
      }
    }

    function handleCommand(msg) {
      if (typeof msg?.type !== 'string') return;
      if (msg.phase === 'start' || msg.type === 'pointer_tap') invalidateGeometry();
      const stage = msg.type.startsWith('pointer') ? stageGeometry()?.stage : document.querySelector(stageSelector);
      if (activeGesture && (!stage || !stage.contains(activeGesture.el))) {
        deactivateGesture();
      }
      if (msg.type === 'request_state') {
        sync();
      } else if (msg.type === 'nav') {
        deactivateGesture();
        hideLaser();
        closeBuiltinGrid();
        onNav?.(msg.action, msg.index);
        if (msg.action === 'goto' && isDeckGridOpen()) {
          toggleGridRemote(false);
        }
      } else if (msg.type === 'view') {
        if (msg.action === 'grid') {
          deactivateGesture();
          hideLaser();
          toggleGridRemote(typeof msg.open === 'boolean' ? msg.open : undefined);
        } else if (msg.action === 'fullscreen') {
          toggleFullscreenRemote(typeof msg.open === 'boolean' ? msg.open : undefined);
        }
      } else if (msg.type === 'pointer_tap') {
        if (!stage) return;
        const measured = measureControls(stage, msg.x, msg.y);
        if (!activeGesture) {
          const hit = measured[0];
          const rad = hit ? (Number(hit.entry.config.radius) > 0 ? Number(hit.entry.config.radius) : gestureOpts.activateRadius) : 0;
          if (hit && hit.normDist <= rad) {
            activateGesture(hit.entry, stage, msg.x, msg.y);
          } else {
            showLaser(msg.x, msg.y, msg.mode || 'dot', 500);
          }
          return;
        }
        const activeM = measured.find(m => m.entry.el === activeGesture.el);
        const otherHit = measured.find(m => {
          if (m.entry.el === activeGesture.el) return false;
          const r = Number(m.entry.config.radius) > 0 ? Number(m.entry.config.radius) : gestureOpts.activateRadius;
          return m.normDist <= r;
        });
        const activeDist = activeM ? activeM.normDist : Infinity;
        if (otherHit && otherHit.normDist < activeDist) {
          activateGesture(otherHit.entry, stage, msg.x, msg.y);
        } else if (activeDist <= gestureOpts.deactivateRadius) {
          const ctx = buildGestureCtx(activeGesture, stage, { nx: msg.x, ny: msg.y });
          activeGesture.handler.onTap?.(ctx);
        } else {
          deactivateGesture();
        }
      } else if (msg.type === 'pointer') {
        if (activeGesture && stage) {
          if (msg.phase === 'start' || !activeGesture.strokeLast) {
            activeGesture.strokeStart = { x: msg.x, y: msg.y };
            activeGesture.strokeLast = { x: msg.x, y: msg.y };
            activeGesture.totalDx = 0;
            activeGesture.totalDy = 0;
            if (msg.phase === 'start') {
              activeGesture.handler.onDragStart?.(buildGestureCtx(activeGesture, stage, { nx: msg.x, ny: msg.y, dx: 0, dy: 0, totalDx: 0, totalDy: 0 }));
              return;
            }
          }
          const dx = typeof msg.dx === 'number' ? msg.dx : (msg.x - activeGesture.strokeLast.x);
          const dy = typeof msg.dy === 'number' ? msg.dy : (msg.y - activeGesture.strokeLast.y);
          activeGesture.strokeLast = { x: msg.x, y: msg.y };
          activeGesture.totalDx += dx;
          activeGesture.totalDy += dy;
          activeGesture.handler.onDrag?.(buildGestureCtx(activeGesture, stage, {
            nx: msg.x,
            ny: msg.y,
            dx,
            dy,
            totalDx: activeGesture.totalDx,
            totalDy: activeGesture.totalDy
          }));
          return;
        }
        showLaser(msg.x, msg.y, msg.mode || 'dot', 2200, msg.phase === 'start');
        if (stage) {
          const measured = measureControls(stage, msg.x, msg.y);
          const hit = measured[0];
          const rad = hit ? (Number(hit.entry.config.radius) > 0 ? Number(hit.entry.config.radius) : gestureOpts.activateRadius) : 0;
          const nextHover = (hit && hit.normDist <= rad) ? hit.entry.el : null;
          if (nextHover !== hoveredEl) {
            clearHover();
            if (nextHover) {
              nextHover.classList?.add('sr-gesture-hover');
              hoveredEl = nextHover;
            }
          }
        }
      } else if (msg.type === 'pointer_hide') {
        clearHover();
        if (activeGesture && stage) {
          activeGesture.handler.onDragEnd?.(buildGestureCtx(activeGesture, stage, {
            totalDx: activeGesture.totalDx,
            totalDy: activeGesture.totalDy
          }));
        }
        hideLaser();
      } else if (msg.type === 'action') {
        onAction?.(msg.action, msg.payload);
      } else if (criticalCommands.has(msg.type)) {
        onAction?.(msg.type, msg.patch ?? msg.text ?? msg.limit ?? msg.open);
      }
    }

    let appliedCmdId;
    const commandInstance = randId(12);
    const seenCommands = new Map();
    function receiveCommand(sock, msg) {
      const id = msg.cmdId;
      if (!criticalCommands.has(msg.type) || id == null) { handleCommand(msg); return; }
      if (!(Number.isSafeInteger(id) || (typeof id === 'string' && id.length <= 96))) return;
      let ok = false;
      if (!msg.targetInstance || msg.targetInstance === commandInstance) {
        if (!seenCommands.has(id)) {
          if (seenCommands.size >= 256) seenCommands.delete(seenCommands.keys().next().value);
          appliedCmdId = id;
          try {
            handleCommand(msg);
            ok = true;
          } catch (err) {
            console.error('Slide command failed', err);
          }
          seenCommands.set(id, ok);
        } else ok = seenCommands.get(id);
      }
      sock.send(JSON.stringify({ type: 'ack', cmdId: id, ok }));
    }

    function sync() {
      invalidateGeometry();
      const stage = document.querySelector(stageSelector);
      if (activeGesture && (!stage || !stage.contains(activeGesture.el))) {
        deactivateGesture();
      }
      if (typeof getState !== 'function') return;
      const st = {
        type: 'state',
        deckTitle: getDeckTitle(),
        gridOpen: isDeckGridOpen(),
        fullscreen: isNativeFullscreen() || stageFsActive,
        ...getState(), commandAck: true, commandInstance, appliedCmdId
      };
      if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify(st)); } catch {}
      }
      if (simUI) simUI.renderState(st);
    }

    function getActiveBase() {
      if (usingBackup && isHttpUrl(backupRelay)) return backupRelay;
      if (isHttpUrl(relayBase)) return relayBase;
      if (isHttpUrl(backupRelay)) return backupRelay;
      return '';
    }

    function getPairingUrl() {
      const active = getActiveBase();
      const base = active ? active.replace(/\/+$/, '') : 'https://<your-machine>.<your-tailnet>.ts.net:10000';
      if (isPersistent) return `${base}/app`;
      return `${base}/remote?r=${encodeURIComponent(room)}&t=${encodeURIComponent(token)}`;
    }

    function emitStatus(status) {
      onStatusChange?.({ status, rtt: projectorRtt, remotes: remoteCount, usingBackup, persistent: isPersistent });
      updateModalStatus(status);
    }

    const deckRetry = { backoffMs: 250 };
    const dialCandidates = new Set();
    let deckMonitor, projectorRtt, dialTimeout = 4500, suspended = false, raceTimer = null;
    function cancelDialCandidates(keepSock = null) {
      clearTimeout(connectTimer);
      clearTimeout(raceTimer);
      connectTimer = null;
      raceTimer = null;
      for (const s of Array.from(dialCandidates)) {
        if (s === keepSock) continue;
        s.onopen = s.onmessage = s.onclose = s.onerror = null;
        try { s.close(); } catch {}
        dialCandidates.delete(s);
      }
      if (keepSock) dialCandidates.delete(keepSock);
    }

    function connect(preferBackup = false) {
      suspended = false;
      deckMonitor?.stop();
      clearTimeout(reconnectTimer);
      cancelDialCandidates();
      if (ws) {
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        try { ws.close(); } catch {}
        ws = null;
      }
      remoteCount = 0;

      const hasPrimary = isHttpUrl(relayBase);
      const hasBackup = !podId && isHttpUrl(backupRelay);
      const canFailoverToBackup = hasBackup && backupRelay !== relayBase;
      usingBackup = (preferBackup && hasBackup) || (!hasPrimary && hasBackup);

      const targetBase = getActiveBase();
      if (sessionExp && Date.now() / 1000 >= sessionExp) {
        liveSession = null;
        safeRemove('sessionStorage', 'sr_live_session');
        if (isPublicMode) { relayBase = ''; backupRelay = ''; }
        resolveCredentials();
        emitAudienceSession(null);
        suspended = true;
        emitStatus('ended');
        return;
      }
      if (!targetBase || !room || !token) { emitStatus('local'); return; }

      emitStatus('connecting');
      const alternateBase = (hasPrimary && canFailoverToBackup) ? (usingBackup ? relayBase : backupRelay) : '';
      let alternateDialed = false;
      let won = false;

      function onCandidateFailed() {
        if (won) return;
        if (alternateBase && !alternateDialed) {
          clearTimeout(raceTimer);
          raceTimer = null;
          dial(alternateBase);
          return;
        }
        if (dialCandidates.size === 0 && !ws) {
          clearTimeout(connectTimer);
          emitStatus('offline');
          reconnectTimer = setTimeout(() => connect(alternateBase ? !usingBackup : usingBackup), retryDelay(deckRetry));
        }
      }

      function dial(base) {
        if (won || suspended) return;
        if (base === alternateBase) alternateDialed = true;
        const wsUrl = buildWsUrl(base, room, token, 'deck', { deckId, deckTitle: getDeckTitle(), podId, exp: sessionExp });
        if (!wsUrl) { onCandidateFailed(); return; }
        let sock;
        try { sock = new WebSocket(wsUrl); } catch {
          onCandidateFailed();
          return;
        }
        dialCandidates.add(sock);

        sock.onopen = () => {
          if (won || !dialCandidates.has(sock)) {
            try { sock.close(); } catch {}
            return;
          }
          won = true;
          cancelDialCandidates(sock);
          ws = sock;
          usingBackup = base === backupRelay && base !== relayBase;
          deckRetry.backoffMs = 250;
          dialTimeout = 4500;
          safeSet('sessionStorage', 'sr_last_relay', base);
          deckMonitor = monitorSocket(sock, () => connect(usingBackup), ms => {
            projectorRtt = ms;
          });
          deckMonitor.probe(false);
          refreshModal();
          emitStatus('connected');
          sync();
        };
        sock.onmessage = (ev) => {
          if (sock !== ws) return;
          let msg; try { msg = JSON.parse(ev.data); } catch { return; }
          if (!msg || deckMonitor?.receive(msg)) return;
          deckMonitor?.noteActivity();
          if (msg.type === 'presence') {
            const wasPaired = remoteCount > 0;
            remoteCount = msg.remotes || 0;
            emitStatus('connected');
            if (remoteCount > 0) {
              sync();
              if (!wasPaired && modalEl) {
                const pairedModal = modalEl;
                const label = modalEl.querySelector('[data-sr-m="status"]');
                if (label) label.textContent = '✓ Phone connected';
                setTimeout(() => { if (modalEl === pairedModal && remoteCount) closeModal(); }, 450);
              }
            }
          } else if (msg.type === 'audience_session') {
            emitAudienceSession(msg.active ? msg : null);
          } else {
            receiveCommand(sock, msg);
          }
        };
        sock.onclose = (ev) => {
          const wasWinner = sock === ws;
          const wasCandidate = dialCandidates.delete(sock);
          if (!wasWinner && !wasCandidate) return;
          if (wasWinner) {
            clearTimeout(connectTimer);
            deckMonitor?.stop();
            ws = null;
            remoteCount = 0;
          }
          if (ev?.code === 4001) {
            cancelDialCandidates();
            suspended = true;
            emitStatus('offline');
            return;
          }
          if (ev && (ev.code === 4000 || ev.code === 4003)) {
            cancelDialCandidates();
            liveSession = null;
            safeRemove('sessionStorage', 'sr_live_session');
            if (isPublicMode) { relayBase = ''; backupRelay = ''; }
            resolveCredentials();
            emitAudienceSession(null);
            suspended = true;
            emitStatus('ended');
            return;
          }
          if (wasWinner) {
            emitStatus('offline');
            reconnectTimer = setTimeout(() => connect(usingBackup), retryDelay(deckRetry));
          } else {
            onCandidateFailed();
          }
        };
        sock.onerror = () => {};
      }

      // Happy-Eyeballs: start preferred relay immediately, race backup after 380ms
      // without aborting primary so slow networks still succeed on whichever connects first.
      if (alternateBase) {
        raceTimer = setTimeout(() => dial(alternateBase), 380);
      }
      dial(targetBase);
      if (dialCandidates.size > 0) {
        connectTimer = setTimeout(() => {
          if (won) return;
          dialTimeout = Math.min(12000, Math.round(dialTimeout * 1.5));
          connect(alternateBase ? !usingBackup : usingBackup);
        }, dialTimeout);
      }
    }

    function updateModalStatus(status) {
      if (!modalEl) return;
      const el = modalEl.querySelector('[data-sr-m="status"]');
      if (!el) return;
      const tag = usingBackup ? ' (Backup)' : '';
      if (status === 'connected' && remoteCount > 0) el.innerHTML = `<span style="color:#15803d;font-weight:700">● ${remoteCount} phone connected${tag}</span>`;
      else if (status === 'connected') el.innerHTML = `<span style="color:#1d5ca8;font-weight:600">● Relay ready${tag} · ${isPersistent ? 'open saved app' : 'scan QR'}</span>`;
      else if (status === 'connecting') el.innerHTML = `<span style="color:#5b6472">Connecting${tag}…</span>`;
      else if (status === 'ended') el.innerHTML = `<span style="color:#b34712;font-weight:600">Session ended by presenter</span>`;
      else if (status === 'local') el.innerHTML = `<span>${isPublicMode ? 'Public reader mode · offline' : 'Local preview · paste Relay URL or test Simulator'}</span>`;
      else el.innerHTML = `<span style="color:#b34712">Relay offline · trying backup / reconnect</span>`;
    }

    function renderModalLeftBox(link) {
      if (podId) {
        return `<div style="width:100%;height:100%;border-radius:8px;background:#0f172a;color:#f8fafc;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:12px;gap:6px">
          <div style="font-size:26px;line-height:1">🔒</div>
          <div style="font-size:12.5px;font-weight:800;color:#86efac">1-Time Podium</div>
          <div style="font-size:10.5px;line-height:1.35;color:#cbd5e1">Bound to this tab. Revocable from your phone remote.</div>
        </div>`;
      }
      if (isPersistent) {
        return `<div style="width:100%;height:100%;border-radius:8px;background:#0f172a;color:#f8fafc;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:12px;gap:6px">
          <div style="font-size:26px;line-height:1">🔑</div>
          <div style="font-size:12.5px;font-weight:800;color:#93c5fd">Persistent Key</div>
          <div style="font-size:10.5px;line-height:1.35;color:#cbd5e1">Auto-pairs with your saved Slides Remote app. No QR exposed on projector.</div>
        </div>`;
      }
      if (isPublicMode && !getActiveBase()) {
        return `<div style="width:100%;height:100%;border-radius:8px;background:#f8fafc;color:#475569;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:12px;gap:6px">
          <div style="font-size:24px;line-height:1">📖</div>
          <div style="font-size:12px;font-weight:800;color:#14213d">Public Reader</div>
          <div style="font-size:10.5px;line-height:1.35">No relay connected. Presenters can paste a private podium link.</div>
        </div>`;
      }
      return renderQRSvg(link);
    }

    function openSimulator() {
      if (simEl) return;
      simEl = document.createElement('div');
      simEl.className = 'sr-sim-drawer';
      document.body.appendChild(simEl);
      simUI = createControllerUI(simEl, {
        isSim: true,
        sendMsg: handleCommand,
        onCloseSim: () => { simUI.dispose(); simEl.remove(); simEl = null; simUI = null; deactivateGesture(); hideLaser(); }
      });
      sync();
    }

    function disconnectLiveSession() {
      deckMonitor?.stop();
      clearTimeout(reconnectTimer);
      cancelDialCandidates();
      if (ws) {
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        try { ws.close(1000, 'Disconnected by presenter'); } catch {}
        ws = null;
      }
      remoteCount = 0;
      liveSession = null;
      safeRemove('sessionStorage', 'sr_live_session');
      relayBase = '';
      backupRelay = '';
      resolveCredentials();
      emitAudienceSession(null);
      emitStatus('local');
    }

    function openPublicModal() {
      const connected = Boolean(getActiveBase());
      modalEl = document.createElement('div');
      modalEl.className = 'sr-modal-bg';
      if (connected) {
        modalEl.innerHTML = `
          <div class="sr-modal" style="max-width:400px">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;border-bottom:1px solid #e2ddd3;padding-bottom:10px;margin-bottom:14px">
              <div>
                <div style="font-size:16px;font-weight:800">Presenter Remote</div>
                <div style="font-size:12px;color:#5b6472;margin-top:2px">${podId ? '1-time podium session (bound to this tab)' : 'Private laptop bookmark active'}</div>
              </div>
              <button data-sr-m="close" class="sr-btn" style="background:#f1f5f9;color:#14213d">Esc</button>
            </div>
            <div style="display:flex;flex-direction:column;gap:12px;align-items:center;text-align:center;padding:8px 0">
              <div style="font-size:28px;line-height:1">${podId ? '🔒' : '🔑'}</div>
              <div data-sr-m="status" style="font-size:13px;color:#14213d"></div>
              <div style="font-size:12px;color:#5b6472;line-height:1.45">Control slides and start/lock/end the audience QR from your phone remote.</div>
              <div style="display:flex;gap:8px;width:100%;margin-top:4px">
                <button data-sr-m="sim" class="sr-btn" style="flex:1;background:#f1f5f9;color:#14213d">📱 Simulator</button>
                <button data-sr-m="disconnect" class="sr-btn" style="flex:1;background:#fee2e2;color:#991b1b">Disconnect</button>
              </div>
            </div>
          </div>`;
        modalEl.addEventListener('click', e => { if (e.target === modalEl) closeModal(); });
        modalEl.querySelector('[data-sr-m="close"]').onclick = closeModal;
        modalEl.querySelector('[data-sr-m="sim"]').onclick = () => { closeModal(); openSimulator(); };
        modalEl.querySelector('[data-sr-m="disconnect"]').onclick = () => {
          disconnectLiveSession();
          closeModal();
          openModal();
        };
      } else {
        modalEl.innerHTML = `
          <div class="sr-modal" style="max-width:390px">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;border-bottom:1px solid #e2ddd3;padding-bottom:10px;margin-bottom:14px">
              <div>
                <div style="font-size:16px;font-weight:800">Presenter Remote</div>
                <div style="font-size:12px;color:#5b6472;margin-top:2px">Enter the 6-digit code from your phone remote.</div>
              </div>
              <button data-sr-m="close" class="sr-btn" style="background:#f1f5f9;color:#14213d">Esc</button>
            </div>
            <form data-sr-m="pinForm" style="display:flex;flex-direction:column;gap:11px">
              ${claimRelay ? '' : `
                <div>
                  <div style="font-size:11px;font-weight:700;color:#5b6472;margin-bottom:4px">Cloudflare Worker URL</div>
                  <input data-sr-m="claimUrl" type="url" value="" placeholder="https://slides-remote.you.workers.dev" />
                </div>
              `}
              <div>
                <input data-sr-m="pin" type="text" inputmode="numeric" maxlength="2048" autocomplete="one-time-code" placeholder="000 000" aria-label="6-digit podium code" style="text-align:center;font-size:28px;font-weight:800;letter-spacing:.22em;padding:12px 10px;background:#f8fafc;border:1.5px solid #cbd5e1;border-radius:12px;color:#14213d" />
              </div>
              <button type="submit" data-sr-m="claimBtn" class="sr-btn" style="background:#1d5ca8;color:#fff;padding:11px 14px;font-size:14px;border-radius:10px">Connect</button>
              <div data-sr-m="status" style="font-size:12px;text-align:center;min-height:18px;color:#5b6472"></div>
            </form>
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;border-top:1px solid #ece8e1;padding-top:10px;margin-top:6px">
              <button type="button" data-sr-m="sim" class="sr-btn" style="background:#f1f5f9;color:#475569;font-size:11.5px">📱 Test Phone Simulator</button>
              <details style="font-size:11.5px;color:#5b6472;text-align:right">
                <summary style="cursor:pointer;font-weight:600">Advanced</summary>
                <div style="display:flex;gap:6px;margin-top:8px;text-align:left">
                  <input data-sr-m="advLink" placeholder="Paste #live=... bookmark" style="font-size:11px;padding:6px 8px" />
                  <button type="button" data-sr-m="advApply" class="sr-btn" style="background:#14213d;color:#fff;white-space:nowrap;font-size:11px">Use</button>
                </div>
              </details>
            </div>
          </div>`;
        modalEl.addEventListener('click', e => { if (e.target === modalEl) closeModal(); });
        modalEl.querySelector('[data-sr-m="close"]').onclick = closeModal;
        modalEl.querySelector('[data-sr-m="sim"]').onclick = () => { closeModal(); openSimulator(); };

        const pinInput = modalEl.querySelector('[data-sr-m="pin"]');
        const statusEl = modalEl.querySelector('[data-sr-m="status"]');
        const submitBtn = modalEl.querySelector('[data-sr-m="claimBtn"]');

        const claimModal = modalEl;
        pinInput?.addEventListener('input', () => {
          const raw = pinInput.value.trim();
          if (raw.includes('#live=') && applyLiveLink(raw)) { closeModal(); openPublicModal(); return; }
          const link = /^(?:https?:\/\/[^/\s]+)?\/p\/(\d{6})\/?$/i.exec(raw);
          const digits = link ? link[1] : raw.replace(/\s/g, '');
          if (!/^\d{0,6}$/.test(digits)) return;
          if (link && !claimRelay && /^https?:/.test(raw)) {
            const relayInput = claimModal.querySelector('[data-sr-m="claimUrl"]');
            if (relayInput && !relayInput.value.trim()) relayInput.value = new URL(raw).origin;
          }
          pinInput.value = digits.length > 3 ? digits.slice(0, 3) + ' ' + digits.slice(3) : digits;
          if (digits.length === 6) claimPin();
        });

        async function claimPin() {
          if (submitBtn.disabled) return;
          const digits = (pinInput?.value || '').replace(/\D+/g, '');
          const targetRelay = claimRelay || normalizeRelayUrl(modalEl.querySelector('[data-sr-m="claimUrl"]')?.value || '');
          if (!targetRelay) {
            if (statusEl) statusEl.innerHTML = '<span style="color:#b34712">Enter your Cloudflare Worker URL first.</span>';
            return;
          }
          if (!/^\d{6}$/.test(digits)) {
            if (statusEl) statusEl.innerHTML = '<span style="color:#b34712">Enter all 6 digits from your phone remote.</span>';
            pinInput?.focus();
            return;
          }
          submitBtn.disabled = true;
          if (statusEl) statusEl.innerHTML = '<span style="color:#5b6472">Connecting…</span>';
          try {
            const res = await fetch(targetRelay + '/api/podium/claim', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ code: digits }),
              cache: 'no-store'
            });
            let data = {};
            try { data = await res.json(); } catch {}
            if (!res.ok || !data.ok || !data.payload) {
              throw new Error(data.error || 'Invalid or expired code');
            }
            if (modalEl !== claimModal) return;
            if (applyLiveLink(data.payload)) {
              if (statusEl) statusEl.innerHTML = '<span style="color:#15803d;font-weight:700">✓ Connected!</span>';
              closeModal();
              openPublicModal();
              return;
            }
            throw new Error('Could not apply podium session');
          } catch (err) {
            submitBtn.disabled = false;
            if (statusEl) statusEl.innerHTML = `<span style="color:#b34712">${esc(err.message || 'Invalid or expired code')}</span>`;
            pinInput?.select?.();
          }
        }
        modalEl.querySelector('[data-sr-m="pinForm"]').addEventListener('submit', e => {
          e.preventDefault();
          claimPin();
        });

        modalEl.querySelector('[data-sr-m="advApply"]')?.addEventListener('click', () => {
          const raw = modalEl.querySelector('[data-sr-m="advLink"]')?.value.trim() || '';
          if (applyLiveLink(raw)) {
            closeModal();
            openModal();
          } else if (statusEl) {
            statusEl.innerHTML = '<span style="color:#b34712">Invalid bookmark link.</span>';
          }
        });
      }

      document.body.appendChild(modalEl);
      if (!connected) {
        setTimeout(() => modalEl?.querySelector('[data-sr-m="pin"]')?.focus?.(), 20);
      } else {
        const initStatus = ws && ws.readyState === WebSocket.OPEN
          ? 'connected'
          : (ws && ws.readyState === WebSocket.CONNECTING ? 'connecting' : 'offline');
        updateModalStatus(initStatus);
      }
    }

    function openModal() {
      if (modalEl) { closeModal(); return; }
      if (isPublicMode) { openPublicModal(); return; }
      const link = getPairingUrl();
      const isWorkersOnly = (u1, u2) => {
        const urls = [u1, u2].filter(isHttpUrl);
        return urls.length > 0 && urls.every(u => /\.workers\.dev(?:\/|$)/i.test(u));
      };
      const protectedWorkerOnly = Boolean(persistentCreds && isWorkersOnly(relayBase, backupRelay));
      modalEl = document.createElement('div');
      modalEl.className = 'sr-modal-bg';
      modalEl.innerHTML = `
        <div class="sr-modal">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;border-bottom:1px solid #e2ddd3;padding-bottom:10px;margin-bottom:14px">
            <div>
              <div style="font-size:16px;font-weight:800">Phone Controller &amp; Laser Pointer</div>
              <div data-sr-m="sub" style="font-size:12px;color:#5b6472;margin-top:2px">${podId ? '1-time podium session active — controlled by your phone remote.' : (isPersistent ? 'Persistent key active — open your saved Slides Remote app, or enter a 6-digit podium code.' : (protectedWorkerOnly ? 'Cloudflare Worker requires your saved Phone App or a 6-digit podium code (guest QR rooms are blocked).' : 'Scan with your phone camera — no Tailscale needed on the projector PC.'))}</div>
            </div>
            <button data-sr-m="close" class="sr-btn" style="background:#f1f5f9;color:#14213d">Esc</button>
          </div>
          <div style="display:grid;grid-template-columns:168px 1fr;gap:16px;align-items:center">
            <div style="display:flex;flex-direction:column;align-items:center;gap:8px">
              <div data-sr-m="qr" style="width:160px;height:160px;padding:8px;background:#fff;border:1px solid #d9d2c7;border-radius:12px">${renderModalLeftBox(link)}</div>
              <div data-sr-m="status" style="font-size:11px;text-align:center;color:#5b6472"></div>
            </div>
            <div style="display:flex;flex-direction:column;gap:9px;font-size:12px">
              ${podId ? '' : `
                <div>
                  <div style="font-size:11px;font-weight:700;color:#5b6472;margin-bottom:3px">6-Digit Podium Code (from phone remote)</div>
                  <form data-sr-m="pinForm" style="display:flex;gap:6px">
                    <input data-sr-m="pin" type="text" inputmode="numeric" maxlength="2048" autocomplete="one-time-code" placeholder="000 000" aria-label="6-digit podium code" style="font-weight:700;letter-spacing:.14em;font-size:14px" />
                    <button type="submit" data-sr-m="claimBtn" class="sr-btn" style="background:#14213d;color:#fff;white-space:nowrap">Use Code</button>
                  </form>
                </div>
              `}
              <div>
                <div style="font-size:11px;font-weight:700;color:#5b6472;margin-bottom:3px">${isPublicMode ? 'Podium Link / Primary Relay' : 'Primary Relay (Tailscale Funnel)'}</div>
                <input data-sr-m="relay" value="${esc(relayBase)}" placeholder="${isPublicMode ? 'Paste #live=... podium link or relay URL' : 'https://machine.tailnet.ts.net:10000'}" />
              </div>
              <div>
                <div style="font-size:11px;font-weight:700;color:#5b6472;margin-bottom:3px">Backup Relay (Cloudflare Worker · auto-failover)</div>
                <div style="display:flex;gap:6px">
                  <input data-sr-m="backup" value="${esc(backupRelay)}" placeholder="https://slides-remote.you.workers.dev" />
                  <button data-sr-m="connect" class="sr-btn" style="background:#1d5ca8;color:#fff;white-space:nowrap">Connect</button>
                </div>
              </div>
              <div>
                <div data-sr-m="linkLabel" style="font-size:11px;font-weight:700;color:#5b6472;margin-bottom:3px">${isPersistent ? 'Saved Remote App URL (key kept private)' : 'Phone Remote Link'}</div>
                <div style="display:flex;gap:6px">
                  <input data-sr-m="link" readonly value="${esc((isPublicMode && !getActiveBase()) ? '' : link)}" placeholder="(offline public reader mode)" />
                  <button data-sr-m="copy" class="sr-btn" style="background:#ece8e1;color:#14213d">Copy</button>
                </div>
              </div>
              <div style="display:flex;gap:8px;flex-wrap:wrap;padding-top:2px">
                <button data-sr-m="sim" class="sr-btn" style="background:#b34712;color:#fff">📱 Test Phone Simulator</button>
                ${protectedWorkerOnly && isPersistent ? '' : `<button data-sr-m="regen" class="sr-btn" style="background:#f1f5f9;color:#475569">${isPersistent ? 'Temporary Guest QR' : 'New PIN'}</button>`}
                ${podId ? `<button data-sr-m="disconnectPod" class="sr-btn" style="background:#fee2e2;color:#991b1b">End Podium</button>` : ''}
                ${((!isPersistent || podId) && persistentCreds) ? `<button data-sr-m="backPersist" class="sr-btn" style="background:#e0f2fe;color:#0369a1">Use Persistent Key</button>` : ''}
              </div>
            </div>
          </div>
        </div>`;
      modalEl.addEventListener('click', e => { if (e.target === modalEl) closeModal(); });
      modalEl.querySelector('[data-sr-m="close"]').onclick = closeModal;

      function pickClaimOrigin(rawA, rawB) {
        if (claimRelay) return claimRelay;
        const candidates = [rawB, rawA, backupRelay, relayBase, getActiveBase()]
          .map(u => normalizeRelayUrl(u))
          .filter(isHttpUrl);
        return candidates.find(u => /\.workers\.dev(?:\/|$)/i.test(u)) || candidates[0] || '';
      }

      async function claimPodiumCode(originUrl, digits, btnEl) {
        const currentModal = modalEl;
        const statusEl = currentModal?.querySelector('[data-sr-m="status"]');
        if (!originUrl) {
          if (statusEl) statusEl.innerHTML = '<span style="color:#b34712">Enter a Relay URL first.</span>';
          return false;
        }
        if (!/^\d{6}$/.test(digits)) {
          if (statusEl) statusEl.innerHTML = '<span style="color:#b34712">Enter all 6 digits from your phone remote.</span>';
          return false;
        }
        if (btnEl) btnEl.disabled = true;
        if (statusEl) statusEl.innerHTML = '<span style="color:#5b6472">Claiming 6-digit code…</span>';
        try {
          const res = await fetch(originUrl + '/api/podium/claim', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: digits }),
            cache: 'no-store'
          });
          let data = {};
          try { data = await res.json(); } catch {}
          if (!res.ok || !data.ok || !data.payload) throw new Error(data.error || 'Invalid or expired code');
          if (modalEl !== currentModal) return false;
          if (applyLiveLink(data.payload)) {
            closeModal();
            openModal();
            return true;
          }
          throw new Error('Could not apply podium session');
        } catch (err) {
          if (btnEl) btnEl.disabled = false;
          if (statusEl) statusEl.innerHTML = `<span style="color:#b34712">${esc(err.message || 'Could not claim code')}</span>`;
          return false;
        }
      }

      const pinInput = modalEl.querySelector('[data-sr-m="pin"]');
      const pinForm = modalEl.querySelector('[data-sr-m="pinForm"]');
      const claimBtn = modalEl.querySelector('[data-sr-m="claimBtn"]');
      if (pinInput && pinForm) {
        const submitPin = () => {
          const raw = pinInput.value.trim();
          if (raw.includes('#live=') && applyLiveLink(raw)) { closeModal(); openModal(); return; }
          const withProto = /^[a-z0-9.-]+\.[a-z]{2,}\/p\/\d{6}\/?$/i.test(raw) ? ('https://' + raw) : raw;
          const linkMatch = /^(?:(https?:\/\/[^/\s]+))?\/p\/(\d{6})\/?$/i.exec(withProto);
          const digits = linkMatch ? linkMatch[2] : raw.replace(/\D+/g, '');
          const rawRelay = modalEl?.querySelector('[data-sr-m="relay"]')?.value.trim() || '';
          const rawBackup = modalEl?.querySelector('[data-sr-m="backup"]')?.value.trim() || '';
          const targetOrigin = (linkMatch && linkMatch[1]) ? linkMatch[1].replace(/\/+$/, '') : pickClaimOrigin(rawRelay, rawBackup);
          claimPodiumCode(targetOrigin, digits, claimBtn);
        };
        pinInput.addEventListener('input', () => {
          const raw = pinInput.value.trim();
          if (raw.includes('#live=') && applyLiveLink(raw)) { closeModal(); openModal(); return; }
          const withProto = /^[a-z0-9.-]+\.[a-z]{2,}\/p\/\d{6}\/?$/i.test(raw) ? ('https://' + raw) : raw;
          const linkMatch = /^(?:(https?:\/\/[^/\s]+))?\/p\/(\d{6})\/?$/i.exec(withProto);
          const digits = linkMatch ? linkMatch[2] : raw.replace(/\s/g, '');
          if (!/^\d{0,6}$/.test(digits)) return;
          pinInput.value = digits.length > 3 ? digits.slice(0, 3) + ' ' + digits.slice(3) : digits;
          if (digits.length === 6) {
            const rawRelay = modalEl?.querySelector('[data-sr-m="relay"]')?.value.trim() || '';
            const rawBackup = modalEl?.querySelector('[data-sr-m="backup"]')?.value.trim() || '';
            const targetOrigin = (linkMatch && linkMatch[1]) ? linkMatch[1].replace(/\/+$/, '') : pickClaimOrigin(rawRelay, rawBackup);
            claimPodiumCode(targetOrigin, digits, claimBtn);
          }
        });
        pinForm.addEventListener('submit', (e) => {
          e.preventDefault();
          submitPin();
        });
      }

      modalEl.querySelector('[data-sr-m="connect"]').onclick = async () => {
        const rawRelay = modalEl.querySelector('[data-sr-m="relay"]').value.trim();
        const rawBackup = modalEl.querySelector('[data-sr-m="backup"]').value.trim();
        if (applyLiveLink(rawRelay) || applyLiveLink(rawBackup)) {
          closeModal();
          openModal();
          return;
        }
        // Support 6-digit podium short URL (https://.../p/123456) or relay URL + 6-digit code
        let claimOrigin = '', claimCode = '';
        for (const candidate of [rawRelay, rawBackup]) {
          const withProto = /^[a-z0-9.-]+\.[a-z]{2,}\/p\/\d{6}$/i.test(candidate) ? ('https://' + candidate) : candidate;
          const m = /^(https?:\/\/[^/\s]+)\/p\/(\d{6})$/i.exec(withProto);
          if (m) { claimOrigin = m[1]; claimCode = m[2]; break; }
        }
        if (!claimCode) {
          const digitsA = rawRelay.replace(/\s+/g, '');
          const digitsB = rawBackup.replace(/\s+/g, '');
          if (/^\d{6}$/.test(digitsA) && isHttpUrl(rawBackup)) { claimCode = digitsA; claimOrigin = rawBackup.replace(/\/+$/, ''); }
          else if (/^\d{6}$/.test(digitsB) && isHttpUrl(rawRelay)) { claimCode = digitsB; claimOrigin = rawRelay.replace(/\/+$/, ''); }
        }
        if (claimOrigin && claimCode) {
          await claimPodiumCode(claimOrigin, claimCode, null);
          return;
        }
        liveSession = null;
        safeRemove('sessionStorage', 'sr_live_session');
        resolveCredentials();
        relayBase = rawRelay.replace(/\/+$/, '');
        backupRelay = rawBackup.replace(/\/+$/, '');
        if (!isPublicMode) {
          if (relayBase) safeSet('localStorage', 'sr_relay_base', relayBase);
          else safeRemove('localStorage', 'sr_relay_base');
          if (backupRelay) safeSet('localStorage', 'sr_backup_relay', backupRelay);
          else safeRemove('localStorage', 'sr_backup_relay');
        }
        connect(false);
        refreshModal();
      };
      modalEl.querySelector('[data-sr-m="copy"]').onclick = (e) => {
        const inp = modalEl.querySelector('[data-sr-m="link"]');
        navigator.clipboard?.writeText(inp.value).catch(() => { inp.select(); document.execCommand('copy'); });
        e.target.textContent = 'Copied!';
        setTimeout(() => { e.target.textContent = 'Copy'; }, 1200);
      };
      modalEl.querySelector('[data-sr-m="sim"]').onclick = () => { closeModal(); openSimulator(); };
      modalEl.querySelector('[data-sr-m="regen"]')?.addEventListener('click', () => {
        useTempSession = true;
        safeSet('sessionStorage', 'sr_temp_mode', '1');
        room = randId(6);
        token = randId(10);
        isPersistent = false;
        safeSet('sessionStorage', 'sr_room', room);
        safeSet('sessionStorage', 'sr_token', token);
        connect(false);
        closeModal();
        openModal();
      });
      modalEl.querySelector('[data-sr-m="disconnectPod"]')?.addEventListener('click', () => {
        disconnectLiveSession();
        closeModal();
        openModal();
      });
      modalEl.querySelector('[data-sr-m="backPersist"]')?.addEventListener('click', () => {
        liveSession = null;
        safeRemove('sessionStorage', 'sr_live_session');
        useTempSession = false;
        safeRemove('sessionStorage', 'sr_temp_mode');
        if (!relayBase) relayBase = params.get('relay') || safeGet('localStorage', 'sr_relay_base') || opts.relayBase || defaults.relayBase || '';
        if (!backupRelay) backupRelay = params.get('backup') || safeGet('localStorage', 'sr_backup_relay') || opts.backupRelay || defaults.backupRelay || '';
        resolveCredentials();
        connect(false);
        closeModal();
        openModal();
      });
      document.body.appendChild(modalEl);
      if (pinInput && !remoteCount) {
        setTimeout(() => pinInput.focus?.(), 20);
      }
      const initStatus = !getActiveBase()
        ? 'local'
        : (ws && ws.readyState === WebSocket.OPEN
          ? 'connected'
          : (ws && ws.readyState === WebSocket.CONNECTING ? 'connecting' : 'offline'));
      updateModalStatus(initStatus);
    }

    function refreshModal() {
      if (!modalEl) return;
      const link = getPairingUrl();
      const linkEl = modalEl.querySelector('[data-sr-m="link"]');
      if (linkEl) linkEl.value = link;
      const qrEl = modalEl.querySelector('[data-sr-m="qr"]');
      if (qrEl) qrEl.innerHTML = renderModalLeftBox(link);
    }

    function closeModal() {
      if (modalEl) { modalEl.remove(); modalEl = null; }
    }

    if (bindKeyR) {
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && modalEl) {
          closeModal();
          return;
        }
        if (['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
        if (e.key === 'r' || e.key === 'R') openModal();
        else if (e.key === 'Escape') {
          const hadGrid = isDeckGridOpen();
          const hadStageFs = stageFsActive;
          deactivateGesture();
          closeModal();
          if (builtinGridEl) closeBuiltinGrid();
          else if (!hadGrid && hadStageFs) exitStageFullscreen();
          if (hadGrid || hadStageFs) sync();
        }
      });
    }

    const onFullscreenChange = () => {
      if (isNativeFullscreen() && stageFsActive) exitStageFullscreen();
      sync();
    };
    document.addEventListener?.('fullscreenchange', onFullscreenChange);
    document.addEventListener?.('webkitfullscreenchange', onFullscreenChange);

    function wakeDeck() {
      if (!getActiveBase() || suspended) return;
      deckRetry.backoffMs = 250;
      dialTimeout = 4500;
      if (ws?.readyState === WebSocket.OPEN) {
        deckMonitor?.probe();
        sync();
      } else connect(usingBackup);
    }
    global.addEventListener?.('resize', invalidateGeometry);
    global.addEventListener?.('scroll', invalidateGeometry, true);
    for (const name of ['focus', 'pageshow', 'online']) global.addEventListener?.(name, wakeDeck);
    document.addEventListener?.('visibilitychange', () => {
      if (document.visibilityState === 'visible') wakeDeck();
    });

    connect(backupRelay && safeGet('sessionStorage', 'sr_last_relay') === backupRelay);
    return {
      sync,
      openModal,
      closeModal,
      openSimulator,
      hideLaser,
      toggleGrid: toggleGridRemote,
      toggleFullscreen: toggleFullscreenRemote,
      registerGesture,
      deactivateGesture,
      getActiveGesture: () => activeGesture ? { el: activeGesture.el, type: activeGesture.type, config: activeGesture.config } : null,
      getAudienceSession: () => audienceSession,
      reportAudiencePhones,
      applyLiveLink
    };
  }

  global.SlideRemote = {
    init,
    mountMobileController,
    mountSlidePicker,
    renderQRSvg,
    registerGestureType,
    gestureTypes,
    deriveKeyCredentials,
    sha256Hex,
    parseSetupInput,
    encodeLivePayload,
    decodeLivePayload,
    parseLiveLink
  };
})(window);
