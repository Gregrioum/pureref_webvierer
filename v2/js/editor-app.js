/* PureRef Web Editor v2 — Interactive Canvas Editor & File Saver */
(function () {
  'use strict';

  const C = window.PurCodecs;
  if (!C) {
    throw new Error('PurCodecs failed to load.');
  }

  // ---------------------------------------------------------------------------
  // SQLite WASM Bootstrap (works on both HTTP/GitHub Pages and offline file://)
  // ---------------------------------------------------------------------------
  let sqlPromise = null;
  function decodeBase64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function loadScriptOnce(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error(`Failed to load ${src}`));
      document.head.appendChild(s);
    });
  }

  async function getSqlJs() {
    if (!sqlPromise) {
      sqlPromise = (async () => {
        if (typeof window.initSqlJs !== 'function') {
          throw new Error('sql-wasm.js is not loaded.');
        }
        let wasmBinary = null;
        try {
          const resp = await fetch('./vendor/sql-wasm.wasm');
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          wasmBinary = new Uint8Array(await resp.arrayBuffer());
        } catch {
          if (!window.__SQL_WASM_B64__) {
            await loadScriptOnce('./vendor/sql-wasm-b64.js');
          }
          if (!window.__SQL_WASM_B64__) {
            throw new Error('Could not load SQLite WASM binary.');
          }
          wasmBinary = decodeBase64ToBytes(window.__SQL_WASM_B64__);
        }
        return window.initSqlJs({ wasmBinary });
      })();
    }
    return sqlPromise;
  }

  // ---------------------------------------------------------------------------
  // Formatting & Download Helpers
  // ---------------------------------------------------------------------------
  function formatBytes(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${Math.round(n / 1024)} KB`;
    if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
    return `${(n / 1073741824).toFixed(2)} GB`;
  }

  function sanitizeFileName(name) {
    return String(name || 'pureref-board').replace(/[\u0000-\u001f<>:"/\\|?*]+/g, '_').trim() || 'pureref-board';
  }

  function triggerDownload(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  function cssColorToHex6(css) {
    const { r, g, b } = C.parseCssColor(css || '#ffffff');
    return (
      '#' +
      Math.round(r).toString(16).padStart(2, '0') +
      Math.round(g).toString(16).padStart(2, '0') +
      Math.round(b).toString(16).padStart(2, '0')
    );
  }

  function cssColorAlpha(css) {
    if (!css) return 0;
    return C.parseCssColor(css).a;
  }

  function hexAlphaToCss(hex6, alpha) {
    const clean = hex6.replace(/^#/, '').slice(0, 6);
    const aa = Math.round(Math.min(1, Math.max(0, alpha)) * 255)
      .toString(16)
      .padStart(2, '0');
    return `#${clean}${aa}`;
  }

  // ---------------------------------------------------------------------------
  // Application State
  // ---------------------------------------------------------------------------
  const state = {
    doc: null, // Pur2Document (editable) or null
    board: null, // BoardView (from Pur2Document or parsePur1)
    fileName: '',
    fileHandle: null, // FileSystemFileHandle when opened/saved via File System Access API
    viewMode: 'board', // 'board' | 'images'
    tool: 'select', // 'select' | 'pan' | 'note' | 'draw'
    spaceHeld: false,
    drawColor: '#ff4d4f',
    drawWidth: 5,
    view: { x: 0, y: 0, s: 1 },
    selectedIds: new Set(),
    imageUrlCache: new Map(), // imageId -> objectURL
    liveOverrides: new Map(), // itemId -> temporary world matrix during drag/scale/rotate
    activeStroke: null, // { points: [[x,y], ...], color, width } while drawing
    marquee: null, // { x0, y0, x1, y1 } in screen coords
    inlineNoteId: null,
    previewImageId: null,
    toastTimer: null,
    busy: false
  };

  // ---------------------------------------------------------------------------
  // DOM References
  // ---------------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);
  const el = {
    workspace: $('workspace'),
    emptyStage: $('empty-stage'),
    emptyError: $('empty-error'),
    emptyLoading: $('empty-loading'),
    emptyMain: $('empty-main'),
    filePill: $('file-pill'),
    fileName: $('file-name'),
    fileFormatBadge: $('file-format-badge'),
    dirtyBadge: $('dirty-badge'),
    btnOpen: $('btn-open'),
    btnOpenEmpty: $('btn-open-empty'),
    btnSave: $('btn-save'),
    btnSaveAs: $('btn-save-as'),
    btnUndo: $('btn-undo'),
    btnRedo: $('btn-redo'),
    btnTheme: $('btn-theme'),
    btnFullscreen: $('btn-fullscreen'),
    fileInputPur: $('file-input-pur'),
    fileInputImg: $('file-input-img'),
    boardViewport: $('board-viewport'),
    boardWorld: $('board-world'),
    selectionLayer: $('selection-layer'),
    selectionSvg: $('selection-svg'),
    selectionHandles: $('selection-handles'),
    marqueeRect: $('marquee-rect'),
    drawPreviewSvg: $('draw-preview-svg'),
    galleryStage: $('gallery-stage'),
    galleryGrid: $('gallery-grid'),
    toolDock: $('tool-dock'),
    drawOptionsBar: $('draw-options-bar'),
    drawColorInput: $('draw-color-input'),
    drawWidthInput: $('draw-width-input'),
    drawWidthLabel: $('draw-width-label'),
    boardControls: $('board-controls'),
    panelStats: $('panel-stats'),
    btnViewBoard: $('btn-view-board'),
    btnViewImages: $('btn-view-images'),
    btnExportZip: $('btn-export-zip'),
    btnExportPng: $('btn-export-png'),
    btnExportPdf: $('btn-export-pdf'),
    readonlyBanner: $('readonly-banner'),
    zoomDock: $('zoom-dock'),
    zoomLabel: $('zoom-label'),
    btnZoomOut: $('btn-zoom-out'),
    btnZoomIn: $('btn-zoom-in'),
    btnZoomFit: $('btn-zoom-fit'),
    inspector: $('inspector'),
    inspectorTitle: $('inspector-title'),
    inspectorBody: $('inspector-body'),
    btnInspectorClose: $('btn-inspector-close'),
    inlineNoteOverlay: $('inline-note-overlay'),
    inlineNoteText: $('inline-note-text'),
    inlineNoteDone: $('inline-note-done'),
    inlineNoteCancel: $('inline-note-cancel'),
    toast: $('toast'),
    previewDialog: $('preview-dialog'),
    previewTitle: $('preview-title'),
    previewSub: $('preview-sub'),
    previewImg: $('preview-img'),
    previewDownload: $('preview-download'),
    previewClose: $('preview-close')
  };

  // ---------------------------------------------------------------------------
  // Toast & Theme
  // ---------------------------------------------------------------------------
  function showToast(msg, kind = 'ok', ms = 3200) {
    el.toast.textContent = msg;
    el.toast.className = `toast ${kind}`;
    el.toast.hidden = false;
    clearTimeout(state.toastTimer);
    if (ms > 0) {
      state.toastTimer = setTimeout(() => {
        el.toast.hidden = true;
      }, ms);
    }
  }

  function applyTheme(theme) {
    const dark = theme === 'dark';
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    el.btnTheme.textContent = dark ? '☀ Light' : '☾ Dark';
    try {
      localStorage.setItem('pureref-v2-theme', theme);
    } catch {}
  }

  // ---------------------------------------------------------------------------
  // Coordinate Helpers
  // ---------------------------------------------------------------------------
  function viewportRect() {
    return el.boardViewport.getBoundingClientRect();
  }

  function screenToWorld(sx, sy) {
    return [(sx - state.view.x) / state.view.s, (sy - state.view.y) / state.view.s];
  }

  function worldToScreen(wx, wy) {
    return [wx * state.view.s + state.view.x, wy * state.view.s + state.view.y];
  }

  function applyViewTransform() {
    el.boardWorld.style.transform = `translate(${state.view.x}px, ${state.view.y}px) scale(${state.view.s})`;
    el.zoomLabel.textContent = `${Math.round(state.view.s * 100)}%`;
    renderSelectionOverlay();
  }

  function fitBoard() {
    const items = state.board?.layout?.items || [];
    const rect = viewportRect();
    if (!rect.width || !rect.height) return;
    if (!items.length) {
      state.view = { x: rect.width / 2, y: rect.height / 2, s: 1 };
      applyViewTransform();
      return;
    }
    const b = C.emptyBounds();
    for (const it of items) {
      const ib = C.itemWorldBounds(it);
      C.addPoint(b, ib.minX, ib.minY);
      C.addPoint(b, ib.maxX, ib.maxY);
    }
    if (!C.validBounds(b)) {
      state.view = { x: rect.width / 2, y: rect.height / 2, s: 1 };
      applyViewTransform();
      return;
    }
    const pad = 72;
    const w = Math.max(1, b.maxX - b.minX);
    const h = Math.max(1, b.maxY - b.minY);
    const s = Math.min((rect.width - pad * 2) / w, (rect.height - pad * 2) / h, 4);
    const clampedS = Math.max(0.02, s);
    state.view = {
      s: clampedS,
      x: rect.width / 2 - ((b.minX + b.maxX) / 2) * clampedS,
      y: rect.height / 2 - ((b.minY + b.maxY) / 2) * clampedS
    };
    applyViewTransform();
  }

  function zoomAt(factor, sx, sy) {
    const nextS = Math.min(40, Math.max(0.015, state.view.s * factor));
    const ratio = nextS / state.view.s;
    state.view = {
      s: nextS,
      x: sx - (sx - state.view.x) * ratio,
      y: sy - (sy - state.view.y) * ratio
    };
    applyViewTransform();
  }

  // ---------------------------------------------------------------------------
  // Image URL Cache
  // ---------------------------------------------------------------------------
  function clearImageUrls() {
    for (const url of state.imageUrlCache.values()) URL.revokeObjectURL(url);
    state.imageUrlCache.clear();
  }

  async function getImageUrl(imageId) {
    if (state.imageUrlCache.has(imageId)) return state.imageUrlCache.get(imageId);
    const img = state.board?.images.find((im) => im.id === imageId);
    if (!img) return null;
    try {
      const bytes = await state.board.readImage(img);
      const url = URL.createObjectURL(new Blob([bytes], { type: img.mime }));
      state.imageUrlCache.set(imageId, url);
      return url;
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // File Open & Save (File System Access API + Download Fallback)
  // ---------------------------------------------------------------------------
  function confirmDiscardIfDirty() {
    if (!state.doc || !state.doc.dirty) return true;
    return window.confirm('You have unsaved changes. Discard them and open another board?');
  }

  async function pickAndOpenPur() {
    if (!confirmDiscardIfDirty()) return;
    if (typeof window.showOpenFilePicker === 'function') {
      try {
        const [handle] = await window.showOpenFilePicker({
          multiple: false,
          types: [
            {
              description: 'PureRef Board (*.pur)',
              accept: { 'application/octet-stream': ['.pur'] }
            }
          ]
        });
        if (!handle) return;
        const file = await handle.getFile();
        await openPurFile(file, handle);
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        // Fallback to classic file input
      }
    }
    el.fileInputPur.click();
  }

  async function openPurFile(file, fileHandle = null) {
    if (!file) return;
    el.emptyStage.hidden = false;
    el.emptyMain.hidden = true;
    el.emptyLoading.hidden = false;
    el.emptyError.hidden = true;

    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let doc = null;
      let board = null;

      if (C.isPur1Header(bytes)) {
        board = C.parsePur1(bytes);
      } else {
        const SQL = await getSqlJs();
        doc = C.Pur2Document.open(SQL, bytes, { inPlace: true });
        board = doc.getBoardView();
      }

      if (state.doc) state.doc.close();
      clearImageUrls();

      state.doc = doc;
      state.board = board;
      state.fileName = file.name || 'board.pur';
      state.fileHandle = fileHandle;
      state.selectedIds.clear();
      state.liveOverrides.clear();
      state.inlineNoteId = null;
      state.viewMode = board.layout ? 'board' : 'images';
      state.tool = 'select';

      el.emptyStage.hidden = true;
      el.emptyLoading.hidden = true;
      el.emptyMain.hidden = false;

      syncChrome();
      renderBoard();
      requestAnimationFrame(() => fitBoard());

      if (doc) {
        showToast(
          fileHandle
            ? `Opened ${state.fileName} — Ctrl+S will save directly to this file.`
            : `Opened ${state.fileName} (PureRef 2.x editable).`,
          'ok',
          4000
        );
      } else {
        showToast(
          `Opened ${state.fileName} (PureRef 1.x — view & export only; save edits require PureRef 2.x).`,
          'warn',
          5000
        );
      }
    } catch (err) {
      el.emptyLoading.hidden = true;
      el.emptyMain.hidden = false;
      el.emptyError.hidden = false;
      el.emptyError.textContent = `Could not open "${file.name}": ${err?.message || err}`;
      if (state.board) {
        el.emptyStage.hidden = true;
        showToast(`Failed to open ${file.name}: ${err?.message || err}`, 'err', 5000);
      }
    }
  }

  async function savePur({ saveAs = false } = {}) {
    if (!state.doc) {
      showToast('Saving edits is only supported for PureRef 2.x boards.', 'warn');
      return;
    }
    try {
      const outBytes = state.doc.exportBytes();
      const suggestedName = state.fileName.toLowerCase().endsWith('.pur')
        ? state.fileName
        : `${state.fileName}.pur`;

      let handle = saveAs ? null : state.fileHandle;

      if (!handle && typeof window.showSaveFilePicker === 'function') {
        try {
          handle = await window.showSaveFilePicker({
            suggestedName,
            types: [
              {
                description: 'PureRef 2.x Board (*.pur)',
                accept: { 'application/octet-stream': ['.pur'] }
              }
            ]
          });
        } catch (err) {
          if (err && err.name === 'AbortError') return;
          handle = null;
        }
      }

      if (handle) {
        if (typeof handle.queryPermission === 'function') {
          let perm = await handle.queryPermission({ mode: 'readwrite' });
          if (perm !== 'granted') {
            perm = await handle.requestPermission({ mode: 'readwrite' });
          }
          if (perm !== 'granted') {
            throw new Error('Write permission was denied for the file.');
          }
        }
        const writable = await handle.createWritable();
        await writable.write(outBytes);
        await writable.close();
        state.fileHandle = handle;
        if (handle.name) state.fileName = handle.name;
        state.doc.dirty = false;
        syncChrome();
        showToast(`Saved changes directly to ${state.fileName} (${formatBytes(outBytes.length)}).`, 'ok');
      } else {
        triggerDownload(new Blob([outBytes], { type: 'application/octet-stream' }), suggestedName);
        state.doc.dirty = false;
        syncChrome();
        showToast(`Downloaded updated ${suggestedName} (${formatBytes(outBytes.length)}).`, 'ok');
      }
    } catch (err) {
      showToast(`Save failed: ${err?.message || err}`, 'err', 5000);
    }
  }

  // ---------------------------------------------------------------------------
  // UI Chrome & Toolbar Sync
  // ---------------------------------------------------------------------------
  function refreshBoardFromDoc() {
    if (state.doc) {
      state.board = state.doc.getBoardView();
    }
    syncChrome();
    renderBoard();
    renderInspector();
    if (state.viewMode === 'images') renderGallery();
  }

  function syncChrome() {
    const hasBoard = !!state.board;
    const editable = !!state.doc;

    el.filePill.hidden = !hasBoard;
    el.toolDock.hidden = !hasBoard || state.viewMode !== 'board';
    el.boardControls.hidden = !hasBoard;
    el.zoomDock.hidden = !hasBoard || state.viewMode !== 'board';
    el.drawOptionsBar.hidden = !hasBoard || !editable || state.viewMode !== 'board' || state.tool !== 'draw';

    if (hasBoard) {
      el.fileName.textContent = state.fileName;
      el.fileFormatBadge.textContent = editable ? 'PureRef 2.x · Editable' : 'PureRef 1.x · Read-only';
      el.fileFormatBadge.className = `badge ${editable ? '' : 'readonly'}`;
      el.dirtyBadge.hidden = !(editable && state.doc.dirty);
      el.readonlyBanner.hidden = editable;

      const items = state.board.layout?.items || [];
      const imgs = state.board.images.length;
      const notes = items.filter((i) => i.kind === 'note').length;
      const groups = items.filter((i) => i.kind === 'group').length;
      const drawings = items.filter((i) => i.kind === 'drawing').length;
      el.panelStats.textContent = `${imgs} img · ${notes} notes · ${groups} groups · ${drawings} drawings (${formatBytes(state.board.totalBytes)})`;

      el.btnViewBoard.classList.toggle('active', state.viewMode === 'board');
      el.btnViewImages.classList.toggle('active', state.viewMode === 'images');
      el.boardViewport.hidden = state.viewMode !== 'board';
      el.galleryStage.hidden = state.viewMode !== 'images';
    }

    el.btnSave.disabled = !editable;
    el.btnSaveAs.disabled = !editable;
    el.btnUndo.disabled = !(editable && state.doc.canUndo());
    el.btnRedo.disabled = !(editable && state.doc.canRedo());

    // Update tool buttons
    document.querySelectorAll('[data-tool]').forEach((btn) => {
      const t = btn.dataset.tool;
      btn.classList.toggle('active', state.tool === t);
      if (t !== 'select' && t !== 'pan') btn.disabled = !editable;
    });

    const addImgBtn = $('btn-add-image');
    const groupBtn = $('btn-group');
    const ungroupBtn = $('btn-ungroup');
    const delBtn = $('btn-delete');
    if (addImgBtn) addImgBtn.disabled = !editable;
    if (groupBtn) groupBtn.disabled = !editable || state.selectedIds.size < 1;
    if (ungroupBtn) {
      const hasGroup = [...state.selectedIds].some((id) => state.doc?.getItem(id)?.kind === 'group');
      ungroupBtn.disabled = !editable || !hasGroup;
    }
    if (delBtn) delBtn.disabled = !editable || state.selectedIds.size === 0;

    // Cursor class
    const effTool = state.spaceHeld ? 'pan' : state.tool;
    el.boardViewport.classList.toggle('tool-pan', effTool === 'pan');
    el.boardViewport.classList.toggle('tool-note', effTool === 'note');
    el.boardViewport.classList.toggle('tool-draw', effTool === 'draw');
  }

  function setTool(tool) {
    if (!state.doc && tool !== 'select' && tool !== 'pan') return;
    state.tool = tool;
    closeInlineNote();
    syncChrome();
  }

  // ---------------------------------------------------------------------------
  // Board Rendering
  // ---------------------------------------------------------------------------
  function getEffectiveMatrix(item) {
    if (state.liveOverrides.has(item.id)) return state.liveOverrides.get(item.id);
    // If an ancestor group is being live-dragged, apply the same delta to descendants!
    if (state.liveOverrides.size > 0 && state.doc) {
      let cur = item.parent;
      const seen = new Set([item.id]);
      while (cur != null && cur >= 0 && !seen.has(cur)) {
        seen.add(cur);
        if (state.liveOverrides.has(cur)) {
          const origGroup = state.doc.getItem(cur);
          if (origGroup) {
            const invOrig = C.invertMatrix(origGroup.matrix);
            if (invOrig) {
              const delta = C.mulMatrix(invOrig, state.liveOverrides.get(cur));
              return C.mulMatrix(item.matrix, delta);
            }
          }
        }
        cur = state.doc.itemRecords.get(cur)?.parent;
      }
    }
    return item.matrix;
  }

  function renderBoard() {
    el.boardWorld.innerHTML = '';
    const items = state.board?.layout?.items || [];

    for (const item of items) {
      const m = getEffectiveMatrix(item);

      if (item.kind === 'group') {
        const b = C.localBounds(item);
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.classList.add('board-item', 'board-item-group');
        svg.dataset.itemId = String(item.id);
        svg.setAttribute('width', String(Math.max(1, b.width)));
        svg.setAttribute('height', String(Math.max(1, b.height)));
        svg.setAttribute('viewBox', `${b.x} ${b.y} ${Math.max(1, b.width)} ${Math.max(1, b.height)}`);
        svg.style.overflow = 'visible';
        svg.style.opacity = String(item.opacity);
        svg.style.transform = `matrix(${m.join(',')}) translate(${b.x}px, ${b.y}px)`;

        const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        rect.setAttribute('x', String(b.x));
        rect.setAttribute('y', String(b.y));
        rect.setAttribute('width', String(Math.max(1, b.width)));
        rect.setAttribute('height', String(Math.max(1, b.height)));
        rect.setAttribute('rx', String(item.radius || 8));
        rect.setAttribute('fill', item.background || 'rgba(255,255,255,0.06)');
        if (!item.background) {
          rect.setAttribute('stroke', 'rgba(255,255,255,0.22)');
          rect.setAttribute('stroke-width', '1.5');
          rect.setAttribute('stroke-dasharray', '6 4');
        }
        svg.appendChild(rect);
        el.boardWorld.appendChild(svg);
        continue;
      }

      if (item.kind === 'drawing') {
        const b = C.localBounds(item);
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.classList.add('board-item', 'board-item-drawing');
        svg.dataset.itemId = String(item.id);
        svg.setAttribute('width', String(Math.max(1, b.width)));
        svg.setAttribute('height', String(Math.max(1, b.height)));
        svg.setAttribute('viewBox', `${b.x} ${b.y} ${Math.max(1, b.width)} ${Math.max(1, b.height)}`);
        svg.style.overflow = 'visible';
        svg.style.opacity = String(item.opacity);
        svg.style.transform = `matrix(${m.join(',')}) translate(${b.x}px, ${b.y}px)`;

        for (const stroke of item.strokes) {
          const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
          path.setAttribute('d', stroke.d);
          path.setAttribute('fill', 'none');
          path.setAttribute('stroke', stroke.color);
          path.setAttribute('stroke-width', String(stroke.width));
          path.setAttribute('stroke-linecap', 'round');
          path.setAttribute('stroke-linejoin', 'round');
          svg.appendChild(path);
        }
        el.boardWorld.appendChild(svg);
        continue;
      }

      if (item.kind === 'image') {
        const { clip } = item;
        const box = document.createElement('div');
        box.className = 'board-item board-item-image';
        box.dataset.itemId = String(item.id);
        box.style.width = `${clip.width}px`;
        box.style.height = `${clip.height}px`;
        box.style.opacity = String(item.opacity);
        box.style.transform = `matrix(${m.join(',')}) translate(${clip.x}px, ${clip.y}px)`;

        const imgEl = document.createElement('img');
        imgEl.draggable = false;
        imgEl.decoding = 'async';
        imgEl.style.width = `${item.width}px`;
        imgEl.style.height = `${item.height}px`;
        imgEl.style.transform = `translate(${-clip.x}px, ${-clip.y}px) matrix(${item.imageMatrix.join(',')})`;

        const cached = state.imageUrlCache.get(item.imageId);
        if (cached) {
          imgEl.src = cached;
        } else {
          getImageUrl(item.imageId).then((url) => {
            if (url && imgEl.isConnected) imgEl.src = url;
          });
        }
        box.appendChild(imgEl);
        el.boardWorld.appendChild(box);
        continue;
      }

      if (item.kind === 'note') {
        const wrap = document.createElement('div');
        wrap.className = 'board-item board-item-note';
        wrap.dataset.itemId = String(item.id);
        wrap.style.opacity = String(item.opacity);
        wrap.style.transform = `matrix(${m.join(',')})`;

        const inner = document.createElement('div');
        inner.className = 'board-item-note-inner';
        inner.style.width = item.width ? `${item.width}px` : 'max-content';
        inner.style.padding = `${(item.fontSize || 22) * 0.25}px`;
        inner.style.fontSize = `${item.fontSize || 22}px`;
        inner.style.lineHeight = '1.3';
        inner.style.color = item.color || '#ffffff';
        if (item.background) inner.style.background = item.background;
        inner.style.fontWeight = item.bold ? '700' : '400';
        if (item.italic) inner.style.fontStyle = 'italic';
        inner.style.textAlign = item.align || 'left';
        inner.style.whiteSpace = item.width ? 'pre-wrap' : 'pre';
        inner.textContent = item.text || ' ';

        wrap.appendChild(inner);
        el.boardWorld.appendChild(wrap);
      }
    }

    renderSelectionOverlay();
  }

  // Lightweight live DOM transform update during drag/scale/rotate (60 FPS)
  function syncLiveItemDomTransforms() {
    const items = state.board?.layout?.items || [];
    for (const item of items) {
      const node = el.boardWorld.querySelector(`[data-item-id="${item.id}"]`);
      if (!node) continue;
      const m = getEffectiveMatrix(item);
      if (item.kind === 'image') {
        node.style.transform = `matrix(${m.join(',')}) translate(${item.clip.x}px, ${item.clip.y}px)`;
      } else if (item.kind === 'group' || item.kind === 'drawing') {
        const b = C.localBounds(item);
        node.style.transform = `matrix(${m.join(',')}) translate(${b.x}px, ${b.y}px)`;
      } else {
        node.style.transform = `matrix(${m.join(',')})`;
      }
    }
    renderSelectionOverlay();
  }

  // ---------------------------------------------------------------------------
  // Selection Overlay & Transform Handles
  // ---------------------------------------------------------------------------
  function renderSelectionOverlay() {
    el.selectionSvg.innerHTML = '';
    el.selectionHandles.innerHTML = '';

    if (!state.board || state.viewMode !== 'board' || state.selectedIds.size === 0) return;
    const items = state.board.layout?.items || [];
    const selected = items.filter((it) => state.selectedIds.has(it.id));
    if (!selected.length) return;

    const editable = !!state.doc;

    if (selected.length === 1) {
      const item = selected[0];
      const m = getEffectiveMatrix(item);
      const lb = C.localBounds(item);
      const localCorners = [
        [lb.x, lb.y],
        [lb.x + lb.width, lb.y],
        [lb.x + lb.width, lb.y + lb.height],
        [lb.x, lb.y + lb.height]
      ];
      const screenCorners = localCorners.map(([lx, ly]) => {
        const [wx, wy] = C.applyMatrix(m, lx, ly);
        return worldToScreen(wx, wy);
      });

      const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
      poly.setAttribute('class', 'sel-box-outline');
      poly.setAttribute('points', screenCorners.map((p) => p.join(',')).join(' '));
      el.selectionSvg.appendChild(poly);

      if (editable) {
        // Top-center rotation stem & handle
        const topMid = [
          (screenCorners[0][0] + screenCorners[1][0]) / 2,
          (screenCorners[0][1] + screenCorners[1][1]) / 2
        ];
        const center = [
          (screenCorners[0][0] + screenCorners[2][0]) / 2,
          (screenCorners[0][1] + screenCorners[2][1]) / 2
        ];
        let nx = topMid[0] - center[0];
        let ny = topMid[1] - center[1];
        const nLen = Math.hypot(nx, ny) || 1;
        nx /= nLen;
        ny /= nLen;
        const rotPos = [topMid[0] + nx * 26, topMid[1] + ny * 26];

        const stem = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        stem.setAttribute('class', 'sel-box-outline');
        stem.setAttribute('x1', String(topMid[0]));
        stem.setAttribute('y1', String(topMid[1]));
        stem.setAttribute('x2', String(rotPos[0]));
        stem.setAttribute('y2', String(rotPos[1]));
        el.selectionSvg.appendChild(stem);

        const cornerNames = ['nw', 'ne', 'se', 'sw'];
        screenCorners.forEach(([sx, sy], idx) => {
          const h = document.createElement('div');
          h.className = `sel-handle ${cornerNames[idx]}`;
          h.dataset.handle = cornerNames[idx];
          h.style.left = `${sx}px`;
          h.style.top = `${sy}px`;
          h.title = 'Drag to scale (hold Shift for free scale)';
          el.selectionHandles.appendChild(h);
        });

        const rotH = document.createElement('div');
        rotH.className = 'sel-handle rotate';
        rotH.dataset.handle = 'rotate';
        rotH.style.left = `${rotPos[0]}px`;
        rotH.style.top = `${rotPos[1]}px`;
        rotH.title = 'Drag to rotate (hold Shift to snap 15°)';
        el.selectionHandles.appendChild(rotH);
      }
    } else {
      // Multi-selection outlines + combined box
      const union = C.emptyBounds();
      for (const item of selected) {
        const m = getEffectiveMatrix(item);
        const lb = C.localBounds(item);
        const corners = [
          [lb.x, lb.y],
          [lb.x + lb.width, lb.y],
          [lb.x + lb.width, lb.y + lb.height],
          [lb.x, lb.y + lb.height]
        ].map(([lx, ly]) => {
          const [wx, wy] = C.applyMatrix(m, lx, ly);
          C.addPoint(union, wx, wy);
          return worldToScreen(wx, wy);
        });
        const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
        poly.setAttribute('class', 'sel-box-outline');
        poly.setAttribute('points', corners.map((p) => p.join(',')).join(' '));
        el.selectionSvg.appendChild(poly);
      }
      if (C.validBounds(union)) {
        const [sx1, sy1] = worldToScreen(union.minX, union.minY);
        const [sx2, sy2] = worldToScreen(union.maxX, union.maxY);
        const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        rect.setAttribute('class', 'sel-box-multi');
        rect.setAttribute('x', String(sx1));
        rect.setAttribute('y', String(sy1));
        rect.setAttribute('width', String(Math.max(1, sx2 - sx1)));
        rect.setAttribute('height', String(Math.max(1, sy2 - sy1)));
        el.selectionSvg.appendChild(rect);
      }
    }
  }

  function renderDrawPreview() {
    el.drawPreviewSvg.innerHTML = '';
    if (!state.activeStroke || state.activeStroke.points.length < 2) return;
    const d = state.activeStroke.points
      .map((p, idx) => {
        const [sx, sy] = worldToScreen(p[0], p[1]);
        return `${idx === 0 ? 'M' : 'L'} ${sx} ${sy}`;
      })
      .join(' ');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', state.activeStroke.color);
    path.setAttribute('stroke-width', String(state.activeStroke.width * state.view.s));
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    el.drawPreviewSvg.appendChild(path);
  }

  // ---------------------------------------------------------------------------
  // Inspector Panel
  // ---------------------------------------------------------------------------
  function renderInspector() {
    if (!state.board || state.viewMode !== 'board' || state.selectedIds.size === 0) {
      el.inspector.hidden = true;
      return;
    }
    const items = state.board.layout?.items || [];
    const selected = items.filter((it) => state.selectedIds.has(it.id));
    if (!selected.length) {
      el.inspector.hidden = true;
      return;
    }

    el.inspector.hidden = false;
    el.inspectorBody.innerHTML = '';
    const editable = !!state.doc;

    if (selected.length > 1) {
      el.inspectorTitle.textContent = `${selected.length} Items Selected`;
      const g = document.createElement('div');
      g.className = 'prop-group';
      g.innerHTML = `
        <div class="prop-group-title">Selection Actions</div>
        <div class="btn-row">
          <button type="button" class="btn btn-sm" id="insp-group" ${editable ? '' : 'disabled'}>Group</button>
          <button type="button" class="btn btn-sm danger" id="insp-delete-multi" ${editable ? '' : 'disabled'}>Delete All</button>
        </div>
        <div class="btn-row">
          <button type="button" class="btn btn-sm" id="insp-front" ${editable ? '' : 'disabled'}>Bring Front</button>
          <button type="button" class="btn btn-sm" id="insp-back" ${editable ? '' : 'disabled'}>Send Back</button>
        </div>
      `;
      el.inspectorBody.appendChild(g);
      g.querySelector('#insp-group')?.addEventListener('click', groupSelected);
      g.querySelector('#insp-delete-multi')?.addEventListener('click', deleteSelected);
      g.querySelector('#insp-front')?.addEventListener('click', () => {
        state.doc.reorderItems([...state.selectedIds], 'front');
        refreshBoardFromDoc();
      });
      g.querySelector('#insp-back')?.addEventListener('click', () => {
        state.doc.reorderItems([...state.selectedIds], 'back');
        refreshBoardFromDoc();
      });
      return;
    }

    const item = selected[0];
    const kindLabel = item.kind.charAt(0).toUpperCase() + item.kind.slice(1);
    el.inspectorTitle.innerHTML = `${kindLabel} <span class="badge">#${item.id}</span>`;

    const dec = C.decomposeMatrix(item.matrix);

    // 1. Transform Section
    const transGroup = document.createElement('div');
    transGroup.className = 'prop-group';
    transGroup.innerHTML = `
      <div class="prop-group-title">Transform</div>
      <div class="prop-grid-2">
        <label class="field">X<input type="number" step="1" id="insp-x" value="${Math.round(dec.tx)}" ${editable ? '' : 'disabled'}></label>
        <label class="field">Y<input type="number" step="1" id="insp-y" value="${Math.round(dec.ty)}" ${editable ? '' : 'disabled'}></label>
        <label class="field">Scale %<input type="number" step="1" min="1" id="insp-scale" value="${Math.round(Math.abs(dec.sx) * 100)}" ${editable ? '' : 'disabled'}></label>
        <label class="field">Rotation °<input type="number" step="1" id="insp-rot" value="${Math.round(dec.rotDeg)}" ${editable ? '' : 'disabled'}></label>
      </div>
      <div class="btn-row">
        <button type="button" class="btn btn-sm" id="insp-fliph" ${editable ? '' : 'disabled'}>Flip H</button>
        <button type="button" class="btn btn-sm" id="insp-flipv" ${editable ? '' : 'disabled'}>Flip V</button>
      </div>
    `;
    el.inspectorBody.appendChild(transGroup);

    if (editable) {
      const commitTransformInputs = () => {
        const tx = Number(transGroup.querySelector('#insp-x').value);
        const ty = Number(transGroup.querySelector('#insp-y').value);
        const sc = Math.max(0.01, Number(transGroup.querySelector('#insp-scale').value) / 100);
        const rotDeg = Number(transGroup.querySelector('#insp-rot').value);
        const ratio = Math.abs(dec.sy) / (Math.abs(dec.sx) || 1);
        const sx = (dec.sx < 0 ? -1 : 1) * sc;
        const sy = (dec.sy < 0 ? -1 : 1) * sc * ratio;
        const nextM = C.composeMatrix({ tx, ty, sx, sy, rotRad: (rotDeg * Math.PI) / 180 });
        state.doc.setItemsWorldMatrices([{ id: item.id, matrix: nextM }]);
        refreshBoardFromDoc();
      };
      ['#insp-x', '#insp-y', '#insp-scale', '#insp-rot'].forEach((sel) => {
        transGroup.querySelector(sel).addEventListener('change', commitTransformInputs);
      });
      transGroup.querySelector('#insp-fliph').addEventListener('click', () => {
        const nextM = C.mulMatrix([-1, 0, 0, 1, 0, 0], item.matrix);
        state.doc.setItemsWorldMatrices([{ id: item.id, matrix: nextM }]);
        refreshBoardFromDoc();
      });
      transGroup.querySelector('#insp-flipv').addEventListener('click', () => {
        const nextM = C.mulMatrix([1, 0, 0, -1, 0, 0], item.matrix);
        state.doc.setItemsWorldMatrices([{ id: item.id, matrix: nextM }]);
        refreshBoardFromDoc();
      });
    }

    // 2. Appearance & Z-Order
    const appGroup = document.createElement('div');
    appGroup.className = 'prop-group';
    appGroup.innerHTML = `
      <div class="prop-group-title">Opacity & Order</div>
      <div class="range-row">
        <span>Opacity</span>
        <input type="range" min="5" max="100" step="1" id="insp-opacity" value="${Math.round((item.ownOpacity ?? 1) * 100)}" ${editable ? '' : 'disabled'}>
        <span id="insp-opacity-val">${Math.round((item.ownOpacity ?? 1) * 100)}%</span>
      </div>
      <div class="btn-row">
        <button type="button" class="btn btn-sm" id="insp-front" ${editable ? '' : 'disabled'}>Bring Front</button>
        <button type="button" class="btn btn-sm" id="insp-back" ${editable ? '' : 'disabled'}>Send Back</button>
        <button type="button" class="btn btn-sm" id="insp-fwd" ${editable ? '' : 'disabled'}>Step Fwd</button>
        <button type="button" class="btn btn-sm" id="insp-bwd" ${editable ? '' : 'disabled'}>Step Back</button>
      </div>
    `;
    el.inspectorBody.appendChild(appGroup);
    if (editable) {
      const opSlider = appGroup.querySelector('#insp-opacity');
      const opVal = appGroup.querySelector('#insp-opacity-val');
      opSlider.addEventListener('input', () => {
        opVal.textContent = `${opSlider.value}%`;
        const node = el.boardWorld.querySelector(`[data-item-id="${item.id}"]`);
        if (node) node.style.opacity = String(Number(opSlider.value) / 100);
      });
      opSlider.addEventListener('change', () => {
        state.doc.setItemProps(item.id, { opacity: Number(opSlider.value) / 100 });
        refreshBoardFromDoc();
      });
      appGroup.querySelector('#insp-front').addEventListener('click', () => {
        state.doc.reorderItems([item.id], 'front');
        refreshBoardFromDoc();
      });
      appGroup.querySelector('#insp-back').addEventListener('click', () => {
        state.doc.reorderItems([item.id], 'back');
        refreshBoardFromDoc();
      });
      appGroup.querySelector('#insp-fwd').addEventListener('click', () => {
        state.doc.reorderItems([item.id], 'forward');
        refreshBoardFromDoc();
      });
      appGroup.querySelector('#insp-bwd').addEventListener('click', () => {
        state.doc.reorderItems([item.id], 'backward');
        refreshBoardFromDoc();
      });
    }

    // 3. Kind-Specific Sections
    if (item.kind === 'note') {
      const noteGroup = document.createElement('div');
      noteGroup.className = 'prop-group';
      const bgHex = item.background ? cssColorToHex6(item.background) : '#333333';
      const bgAlpha = item.background ? Math.round(cssColorAlpha(item.background) * 100) : 0;
      noteGroup.innerHTML = `
        <div class="prop-group-title">Note Content</div>
        <label class="field">Text<textarea id="insp-note-text" ${editable ? '' : 'disabled'}></textarea></label>
        <div class="prop-grid-2">
          <label class="field">Font Size<input type="number" min="8" max="200" id="insp-note-size" value="${Math.round(item.fontSize || 22)}" ${editable ? '' : 'disabled'}></label>
          <label class="field">Align
            <select id="insp-note-align" ${editable ? '' : 'disabled'}>
              <option value="left" ${item.align === 'left' ? 'selected' : ''}>Left</option>
              <option value="center" ${item.align === 'center' ? 'selected' : ''}>Center</option>
              <option value="right" ${item.align === 'right' ? 'selected' : ''}>Right</option>
            </select>
          </label>
        </div>
        <div class="btn-row">
          <button type="button" class="btn btn-sm ${item.bold ? 'active' : ''}" id="insp-note-bold" ${editable ? '' : 'disabled'}><strong>B</strong> Bold</button>
          <button type="button" class="btn btn-sm ${item.italic ? 'active' : ''}" id="insp-note-italic" ${editable ? '' : 'disabled'}><em>I</em> Italic</button>
        </div>
        <div class="prop-grid-2">
          <label class="field">Text Color
            <div class="color-row"><input type="color" id="insp-note-color" value="${cssColorToHex6(item.color)}" ${editable ? '' : 'disabled'}><span>${cssColorToHex6(item.color)}</span></div>
          </label>
          <label class="field">Bg Color
            <div class="color-row"><input type="color" id="insp-note-bg" value="${bgHex}" ${editable ? '' : 'disabled'}><span>${bgAlpha}%</span></div>
          </label>
        </div>
        <div class="range-row">
          <span>Bg Alpha</span>
          <input type="range" min="0" max="100" id="insp-note-bga" value="${bgAlpha}" ${editable ? '' : 'disabled'}>
        </div>
      `;
      noteGroup.querySelector('#insp-note-text').value = item.text || '';
      el.inspectorBody.appendChild(noteGroup);

      if (editable) {
        const applyNote = (patch) => {
          state.doc.updateNote(item.id, patch);
          refreshBoardFromDoc();
        };
        noteGroup.querySelector('#insp-note-text').addEventListener('change', (e) => applyNote({ text: e.target.value }));
        noteGroup.querySelector('#insp-note-size').addEventListener('change', (e) => applyNote({ fontSize: Number(e.target.value) }));
        noteGroup.querySelector('#insp-note-align').addEventListener('change', (e) => applyNote({ align: e.target.value }));
        noteGroup.querySelector('#insp-note-bold').addEventListener('click', () => applyNote({ bold: !item.bold }));
        noteGroup.querySelector('#insp-note-italic').addEventListener('click', () => applyNote({ italic: !item.italic }));
        noteGroup.querySelector('#insp-note-color').addEventListener('change', (e) => applyNote({ color: e.target.value }));
        const updateBg = () => {
          const hex = noteGroup.querySelector('#insp-note-bg').value;
          const a = Number(noteGroup.querySelector('#insp-note-bga').value) / 100;
          applyNote({ background: a > 0 ? hexAlphaToCss(hex, a) : null });
        };
        noteGroup.querySelector('#insp-note-bg').addEventListener('change', updateBg);
        noteGroup.querySelector('#insp-note-bga').addEventListener('change', updateBg);
      }
    } else if (item.kind === 'group') {
      const grp = document.createElement('div');
      grp.className = 'prop-group';
      const bgHex = item.background ? cssColorToHex6(item.background) : '#4a90e2';
      const bgAlpha = item.background ? Math.round(cssColorAlpha(item.background) * 100) : 25;
      grp.innerHTML = `
        <div class="prop-group-title">Group Background</div>
        <div class="color-row">
          <input type="color" id="insp-grp-bg" value="${bgHex}" ${editable ? '' : 'disabled'}>
          <input type="range" min="0" max="100" id="insp-grp-bga" value="${bgAlpha}" style="flex:1" ${editable ? '' : 'disabled'}>
          <span>${bgAlpha}%</span>
        </div>
        <button type="button" class="btn btn-sm" id="insp-ungroup" ${editable ? '' : 'disabled'}>Ungroup Items</button>
      `;
      el.inspectorBody.appendChild(grp);
      if (editable) {
        const updateGrpBg = () => {
          const hex = grp.querySelector('#insp-grp-bg').value;
          const a = Number(grp.querySelector('#insp-grp-bga').value) / 100;
          state.doc.updateGroup(item.id, { background: a > 0 ? hexAlphaToCss(hex, a) : null });
          refreshBoardFromDoc();
        };
        grp.querySelector('#insp-grp-bg').addEventListener('change', updateGrpBg);
        grp.querySelector('#insp-grp-bga').addEventListener('change', updateGrpBg);
        grp.querySelector('#insp-ungroup').addEventListener('click', () => {
          state.doc.ungroup(item.id);
          state.selectedIds.delete(item.id);
          refreshBoardFromDoc();
        });
      }
    } else if (item.kind === 'image') {
      const meta = state.board.images.find((im) => im.id === item.imageId);
      const imgGrp = document.createElement('div');
      imgGrp.className = 'prop-group';
      imgGrp.innerHTML = `
        <div class="prop-group-title">Image Asset</div>
        <div class="panel-stats">${meta ? `${meta.fileName}<br>${meta.width || '?'} × ${meta.height || '?'} px · ${formatBytes(meta.size)}` : 'Embedded image'}</div>
        <div class="btn-row">
          <button type="button" class="btn btn-sm" id="insp-preview">Preview / Save</button>
          <button type="button" class="btn btn-sm" id="insp-reset-crop" ${editable ? '' : 'disabled'}>Reset Crop</button>
        </div>
      `;
      el.inspectorBody.appendChild(imgGrp);
      imgGrp.querySelector('#insp-preview').addEventListener('click', () => openImagePreview(item.imageId));
      if (editable) {
        imgGrp.querySelector('#insp-reset-crop').addEventListener('click', () => {
          const fullW = meta?.width || item.width;
          const fullH = meta?.height || item.height;
          state.doc.updateImageCrop(item.id, {
            clipRect: { x: -fullW / 2, y: -fullH / 2, width: fullW, height: fullH }
          });
          refreshBoardFromDoc();
        });
      }
    } else if (item.kind === 'drawing') {
      const drGrp = document.createElement('div');
      drGrp.className = 'prop-group';
      drGrp.innerHTML = `
        <div class="prop-group-title">Drawing</div>
        <div class="panel-stats">${item.strokes.length} stroke${item.strokes.length === 1 ? '' : 's'} (PureRef 2.1 v100 format)</div>
      `;
      el.inspectorBody.appendChild(drGrp);
    }

    // 4. Delete button
    if (editable) {
      const delGrp = document.createElement('div');
      delGrp.className = 'prop-group';
      delGrp.innerHTML = `<button type="button" class="btn btn-sm danger" id="insp-delete">Delete ${kindLabel}</button>`;
      el.inspectorBody.appendChild(delGrp);
      delGrp.querySelector('#insp-delete').addEventListener('click', deleteSelected);
    }
  }

  // ---------------------------------------------------------------------------
  // Inline Note Quick Editor
  // ---------------------------------------------------------------------------
  function openInlineNote(itemId) {
    if (!state.doc) return;
    const item = state.doc.getItem(itemId);
    if (!item || item.kind !== 'note') return;
    state.inlineNoteId = itemId;
    const [wx, wy] = C.applyMatrix(item.matrix, 0, 0);
    const [sx, sy] = worldToScreen(wx, wy);
    const rect = viewportRect();
    const left = Math.min(Math.max(14, sx - 130), Math.max(14, rect.width - 290));
    const top = Math.min(Math.max(14, sy - 60), Math.max(14, rect.height - 170));
    el.inlineNoteOverlay.style.left = `${left}px`;
    el.inlineNoteOverlay.style.top = `${top}px`;
    el.inlineNoteText.value = item.text || '';
    el.inlineNoteOverlay.hidden = false;
    el.inlineNoteText.focus();
    el.inlineNoteText.select();
  }

  function closeInlineNote(commit = false) {
    if (state.inlineNoteId != null && commit && state.doc) {
      state.doc.updateNote(state.inlineNoteId, { text: el.inlineNoteText.value });
      refreshBoardFromDoc();
    }
    state.inlineNoteId = null;
    el.inlineNoteOverlay.hidden = true;
  }

  // ---------------------------------------------------------------------------
  // Gallery & Image Preview Modal
  // ---------------------------------------------------------------------------
  function renderGallery() {
    el.galleryGrid.innerHTML = '';
    const images = state.board?.images || [];
    for (const img of images) {
      const li = document.createElement('li');
      li.className = 'gallery-card';
      li.innerHTML = `
        <div class="gallery-thumb"><span class="panel-stats">Loading…</span></div>
        <div class="gallery-meta">
          <div class="gallery-meta-name">${img.fileName}</div>
          <div class="gallery-meta-sub">${img.width && img.height ? `${img.width}×${img.height} · ` : ''}${formatBytes(img.size)}</div>
        </div>
      `;
      li.addEventListener('click', () => openImagePreview(img.id));
      el.galleryGrid.appendChild(li);
      getImageUrl(img.id).then((url) => {
        const thumb = li.querySelector('.gallery-thumb');
        if (!thumb || !thumb.isConnected) return;
        if (url) {
          thumb.innerHTML = '';
          const im = document.createElement('img');
          im.src = url;
          im.alt = img.fileName;
          im.decoding = 'async';
          thumb.appendChild(im);
        } else {
          thumb.innerHTML = `<span class="panel-stats">.${img.ext}</span>`;
        }
      });
    }
  }

  async function openImagePreview(imageId) {
    const img = state.board?.images.find((im) => im.id === imageId);
    if (!img) return;
    state.previewImageId = imageId;
    el.previewTitle.textContent = img.fileName;
    el.previewSub.textContent = `${img.width && img.height ? `${img.width} × ${img.height} px · ` : ''}${formatBytes(img.size)}`;
    el.previewImg.src = '';
    el.previewDialog.showModal();
    const url = await getImageUrl(imageId);
    if (state.previewImageId === imageId && url) el.previewImg.src = url;
  }

  // ---------------------------------------------------------------------------
  // Editing Actions (Group / Ungroup / Delete / Add Image)
  // ---------------------------------------------------------------------------
  function groupSelected() {
    if (!state.doc || state.selectedIds.size === 0) return;
    const gid = state.doc.createGroup([...state.selectedIds]);
    if (gid != null) {
      state.selectedIds = new Set([gid]);
      refreshBoardFromDoc();
      showToast('Created group.', 'ok', 2000);
    }
  }

  function ungroupSelected() {
    if (!state.doc) return;
    const groups = [...state.selectedIds].filter((id) => state.doc.getItem(id)?.kind === 'group');
    if (!groups.length) return;
    for (const gid of groups) {
      state.doc.ungroup(gid);
      state.selectedIds.delete(gid);
    }
    refreshBoardFromDoc();
    showToast('Ungrouped items.', 'ok', 2000);
  }

  function deleteSelected() {
    if (!state.doc || state.selectedIds.size === 0) return;
    const count = state.selectedIds.size;
    state.doc.deleteItems([...state.selectedIds]);
    state.selectedIds.clear();
    closeInlineNote(false);
    refreshBoardFromDoc();
    showToast(`Deleted ${count} item${count === 1 ? '' : 's'}.`, 'ok', 2000);
  }

  async function embedImageFiles(fileList, worldPos = null) {
    if (!state.doc) {
      showToast('Adding images is only available on editable PureRef 2.x boards.', 'warn');
      return;
    }
    const rect = viewportRect();
    let [baseX, baseY] = worldPos || screenToWorld(rect.width / 2, rect.height / 2);
    const addedIds = [];
    for (const file of fileList) {
      if (!file.type.startsWith('image/') && !/\.(png|jpe?g|gif|webp|bmp)$/i.test(file.name)) continue;
      const bytes = new Uint8Array(await file.arrayBuffer());
      let { width, height } = C.probeImageDimensions(bytes);
      if ((!width || !height) && typeof createImageBitmap === 'function') {
        try {
          const bmp = await createImageBitmap(new Blob([bytes], { type: file.type || 'image/png' }));
          width = bmp.width;
          height = bmp.height;
          bmp.close();
        } catch {}
      }
      const id = state.doc.addImage({
        bytes,
        fileName: file.name,
        width: width || 512,
        height: height || 512,
        x: baseX,
        y: baseY
      });
      addedIds.push(id);
      baseX += 48;
      baseY += 48;
    }
    if (addedIds.length) {
      state.selectedIds = new Set(addedIds);
      refreshBoardFromDoc();
      showToast(`Embedded ${addedIds.length} image${addedIds.length === 1 ? '' : 's'} into board.`, 'ok');
    }
  }

  // ---------------------------------------------------------------------------
  // Pointer Interaction State Machine (Pan, Select, Move, Scale, Rotate, Draw, Note)
  // ---------------------------------------------------------------------------
  let interaction = null;

  function findItemIdFromTarget(target) {
    const node = target?.closest?.('[data-item-id]');
    return node ? Number(node.dataset.itemId) : null;
  }

  function onViewportPointerDown(e) {
    if (!state.board || state.viewMode !== 'board') return;
    if (state.inlineNoteId != null && !el.inlineNoteOverlay.contains(e.target)) {
      closeInlineNote(true);
    }

    const rect = viewportRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const [wx, wy] = screenToWorld(sx, sy);

    // 1. Check transform handles first
    const handleEl = e.target.closest?.('.sel-handle');
    if (handleEl && state.doc && state.selectedIds.size === 1) {
      e.preventDefault();
      e.stopPropagation();
      const id = [...state.selectedIds][0];
      const item = state.doc.getItem(id);
      if (!item) return;
      const lb = C.localBounds(item);
      const localCenter = [lb.x + lb.width / 2, lb.y + lb.height / 2];
      const worldCenter = C.applyMatrix(item.matrix, localCenter[0], localCenter[1]);
      const startVec = [wx - worldCenter[0], wy - worldCenter[1]];
      const startDist = Math.hypot(startVec[0], startVec[1]) || 1;
      const startAngle = Math.atan2(startVec[1], startVec[0]);

      interaction = {
        mode: handleEl.dataset.handle === 'rotate' ? 'rotate' : 'scale',
        pointerId: e.pointerId,
        itemId: id,
        origMatrix: item.matrix.slice(),
        worldCenter,
        startDist,
        startAngle,
        moved: false
      };
      el.boardViewport.setPointerCapture(e.pointerId);
      return;
    }

    const effTool = e.button === 1 || state.spaceHeld ? 'pan' : state.tool;

    // 2. Pan mode
    if (effTool === 'pan' || e.button === 1) {
      e.preventDefault();
      interaction = {
        mode: 'pan',
        pointerId: e.pointerId,
        startX: sx,
        startY: sy,
        origView: { ...state.view }
      };
      el.boardViewport.classList.add('panning');
      el.boardViewport.setPointerCapture(e.pointerId);
      return;
    }

    if (e.button !== 0) return;

    // 3. Note placement mode
    if (effTool === 'note' && state.doc) {
      e.preventDefault();
      const id = state.doc.addNote({ text: 'New note', x: wx, y: wy });
      state.selectedIds = new Set([id]);
      setTool('select');
      refreshBoardFromDoc();
      openInlineNote(id);
      return;
    }

    // 4. Freehand Draw mode
    if (effTool === 'draw' && state.doc) {
      e.preventDefault();
      state.activeStroke = {
        color: state.drawColor,
        width: state.drawWidth,
        points: [[wx, wy]]
      };
      interaction = { mode: 'draw', pointerId: e.pointerId };
      el.boardViewport.setPointerCapture(e.pointerId);
      renderDrawPreview();
      return;
    }

    // 5. Select / Move / Marquee mode
    const hitId = findItemIdFromTarget(e.target);
    if (hitId != null) {
      if (e.shiftKey) {
        if (state.selectedIds.has(hitId)) state.selectedIds.delete(hitId);
        else state.selectedIds.add(hitId);
      } else if (!state.selectedIds.has(hitId)) {
        state.selectedIds = new Set([hitId]);
      }
      syncChrome();
      renderSelectionOverlay();
      renderInspector();

      if (state.doc && state.selectedIds.size > 0) {
        // Avoid double-moving children if their ancestor group is also selected
        const topSelected = [...state.selectedIds].filter((id) => {
          let p = state.doc.itemRecords.get(id)?.parent;
          const seen = new Set([id]);
          while (p != null && p >= 0 && !seen.has(p)) {
            if (state.selectedIds.has(p)) return false;
            seen.add(p);
            p = state.doc.itemRecords.get(p)?.parent;
          }
          return true;
        });
        const originals = topSelected
          .map((id) => ({ id, matrix: state.doc.getItem(id)?.matrix.slice() }))
          .filter((x) => x.matrix);
        interaction = {
          mode: 'move',
          pointerId: e.pointerId,
          startWx: wx,
          startWy: wy,
          originals,
          moved: false
        };
        el.boardViewport.setPointerCapture(e.pointerId);
      }
    } else {
      // Clicked empty canvas: start marquee (or pan if read-only)
      if (!e.shiftKey) {
        state.selectedIds.clear();
        syncChrome();
        renderSelectionOverlay();
        renderInspector();
      }
      if (!state.doc) {
        interaction = {
          mode: 'pan',
          pointerId: e.pointerId,
          startX: sx,
          startY: sy,
          origView: { ...state.view }
        };
        el.boardViewport.classList.add('panning');
      } else {
        interaction = {
          mode: 'marquee',
          pointerId: e.pointerId,
          x0: sx,
          y0: sy,
          additive: e.shiftKey
        };
        state.marquee = { x0: sx, y0: sy, x1: sx, y1: sy };
      }
      el.boardViewport.setPointerCapture(e.pointerId);
    }
  }

  function onViewportPointerMove(e) {
    if (!interaction || interaction.pointerId !== e.pointerId) return;
    const rect = viewportRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const [wx, wy] = screenToWorld(sx, sy);

    if (interaction.mode === 'pan') {
      state.view.x = interaction.origView.x + (sx - interaction.startX);
      state.view.y = interaction.origView.y + (sy - interaction.startY);
      applyViewTransform();
      return;
    }

    if (interaction.mode === 'move') {
      const dx = wx - interaction.startWx;
      const dy = wy - interaction.startWy;
      if (!interaction.moved && Math.hypot(dx * state.view.s, dy * state.view.s) < 3) return;
      interaction.moved = true;
      for (const { id, matrix } of interaction.originals) {
        const next = matrix.slice();
        next[4] += dx;
        next[5] += dy;
        state.liveOverrides.set(id, next);
      }
      syncLiveItemDomTransforms();
      return;
    }

    if (interaction.mode === 'scale') {
      const [cx, cy] = interaction.worldCenter;
      const dist = Math.hypot(wx - cx, wy - cy);
      const factor = Math.max(0.05, dist / interaction.startDist);
      interaction.moved = true;
      const toOrigin = [1, 0, 0, 1, -cx, -cy];
      const scaleM = [factor, 0, 0, factor, 0, 0];
      const back = [1, 0, 0, 1, cx, cy];
      const next = C.mulMatrix(C.mulMatrix(C.mulMatrix(interaction.origMatrix, toOrigin), scaleM), back);
      state.liveOverrides.set(interaction.itemId, next);
      syncLiveItemDomTransforms();
      return;
    }

    if (interaction.mode === 'rotate') {
      const [cx, cy] = interaction.worldCenter;
      let delta = Math.atan2(wy - cy, wx - cx) - interaction.startAngle;
      if (e.shiftKey) {
        const snap = (15 * Math.PI) / 180;
        delta = Math.round(delta / snap) * snap;
      }
      interaction.moved = true;
      const cos = Math.cos(delta);
      const sin = Math.sin(delta);
      const toOrigin = [1, 0, 0, 1, -cx, -cy];
      const rotM = [cos, sin, -sin, cos, 0, 0];
      const back = [1, 0, 0, 1, cx, cy];
      const next = C.mulMatrix(C.mulMatrix(C.mulMatrix(interaction.origMatrix, toOrigin), rotM), back);
      state.liveOverrides.set(interaction.itemId, next);
      syncLiveItemDomTransforms();
      return;
    }

    if (interaction.mode === 'draw' && state.activeStroke) {
      const pts = state.activeStroke.points;
      const last = pts[pts.length - 1];
      if (Math.hypot((wx - last[0]) * state.view.s, (wy - last[1]) * state.view.s) >= 2.5) {
        pts.push([wx, wy]);
        renderDrawPreview();
      }
      return;
    }

    if (interaction.mode === 'marquee' && state.marquee) {
      state.marquee.x1 = sx;
      state.marquee.y1 = sy;
      const x = Math.min(state.marquee.x0, state.marquee.x1);
      const y = Math.min(state.marquee.y0, state.marquee.y1);
      const w = Math.abs(state.marquee.x1 - state.marquee.x0);
      const h = Math.abs(state.marquee.y1 - state.marquee.y0);
      el.marqueeRect.hidden = false;
      el.marqueeRect.style.left = `${x}px`;
      el.marqueeRect.style.top = `${y}px`;
      el.marqueeRect.style.width = `${w}px`;
      el.marqueeRect.style.height = `${h}px`;
    }
  }

  function onViewportPointerUp(e) {
    if (!interaction || interaction.pointerId !== e.pointerId) return;
    const cur = interaction;
    interaction = null;
    try {
      el.boardViewport.releasePointerCapture(e.pointerId);
    } catch {}
    el.boardViewport.classList.remove('panning');

    if (cur.mode === 'move' || cur.mode === 'scale' || cur.mode === 'rotate') {
      if (cur.moved && state.liveOverrides.size > 0 && state.doc) {
        const updates = [...state.liveOverrides.entries()].map(([id, matrix]) => ({ id, matrix }));
        state.liveOverrides.clear();
        state.doc.setItemsWorldMatrices(updates);
        refreshBoardFromDoc();
      } else {
        state.liveOverrides.clear();
      }
      return;
    }

    if (cur.mode === 'draw' && state.activeStroke && state.doc) {
      const pts = state.activeStroke.points;
      const color = state.activeStroke.color;
      const width = state.activeStroke.width;
      state.activeStroke = null;
      el.drawPreviewSvg.innerHTML = '';

      if (pts.length >= 2) {
        const b = C.emptyBounds();
        for (const [x, y] of pts) C.addPoint(b, x, y);
        const cx = (b.minX + b.maxX) / 2;
        const cy = (b.minY + b.maxY) / 2;
        const commands = pts.map(([x, y], idx) => [idx === 0 ? 'M' : 'L', x - cx, y - cy]);
        const id = state.doc.addDrawing({
          strokes: [{ commands, width, color }],
          x: cx,
          y: cy
        });
        state.selectedIds = new Set([id]);
        refreshBoardFromDoc();
      }
      return;
    }

    if (cur.mode === 'marquee' && state.marquee) {
      const x1 = Math.min(state.marquee.x0, state.marquee.x1);
      const y1 = Math.min(state.marquee.y0, state.marquee.y1);
      const x2 = Math.max(state.marquee.x0, state.marquee.x1);
      const y2 = Math.max(state.marquee.y0, state.marquee.y1);
      state.marquee = null;
      el.marqueeRect.hidden = true;

      if (x2 - x1 > 4 || y2 - y1 > 4) {
        const [wx1, wy1] = screenToWorld(x1, y1);
        const [wx2, wy2] = screenToWorld(x2, y2);
        const nextSel = cur.additive ? new Set(state.selectedIds) : new Set();
        for (const item of state.board.layout?.items || []) {
          const ib = C.itemWorldBounds(item);
          if (ib.maxX >= wx1 && ib.minX <= wx2 && ib.maxY >= wy1 && ib.minY <= wy2) {
            nextSel.add(item.id);
          }
        }
        state.selectedIds = nextSel;
        syncChrome();
        renderSelectionOverlay();
        renderInspector();
      }
    }
  }

  function onViewportDblClick(e) {
    if (!state.board || state.viewMode !== 'board') return;
    const hitId = findItemIdFromTarget(e.target);
    if (hitId == null) return;
    const item = state.board.layout?.items.find((it) => it.id === hitId);
    if (!item) return;
    if (item.kind === 'note' && state.doc) {
      openInlineNote(item.id);
    } else if (item.kind === 'image') {
      openImagePreview(item.imageId);
    }
  }

  // ---------------------------------------------------------------------------
  // Board Exports (ZIP, PNG, PDF)
  // ---------------------------------------------------------------------------
  async function exportZip() {
    if (!state.board || !state.board.images.length) return;
    showToast('Building ZIP archive…', 'ok', 0);
    try {
      const zip = new C.ZipBuilder();
      for (const img of state.board.images) {
        const bytes = await state.board.readImage(img);
        zip.add(img.fileName, bytes);
      }
      const blob = new Blob(zip.finish(), { type: 'application/zip' });
      const base = sanitizeFileName(state.fileName.replace(/\.pur$/i, ''));
      triggerDownload(blob, `${base}-images.zip`);
      showToast(`Saved ${base}-images.zip (${state.board.images.length} images).`, 'ok');
    } catch (err) {
      showToast(`ZIP export failed: ${err?.message || err}`, 'err', 5000);
    }
  }

  async function exportBoardAs(format) {
    if (!state.board?.layout?.items.length) return;
    const label = format.toUpperCase();
    showToast(`Rendering ${label}…`, 'ok', 0);
    try {
      const items = state.board.layout.items;
      const b = C.emptyBounds();
      for (const it of items) {
        const ib = C.itemWorldBounds(it);
        C.addPoint(b, ib.minX, ib.minY);
        C.addPoint(b, ib.maxX, ib.maxY);
      }
      if (!C.validBounds(b)) throw new Error('Empty board.');
      const w = Math.max(1, b.maxX - b.minX);
      const h = Math.max(1, b.maxY - b.minY);
      const pad = Math.max(w, h) * 0.02;
      const totalW = w + pad * 2;
      const totalH = h + pad * 2;
      const maxSide = 8192;
      const maxPixels = 28e6;
      const scale = Math.min(1, maxSide / Math.max(totalW, totalH), Math.sqrt(maxPixels / (totalW * totalH)));
      const cw = Math.max(1, Math.floor(totalW * scale));
      const ch = Math.max(1, Math.floor(totalH * scale));

      const canvas = document.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#262626';
      ctx.fillRect(0, 0, cw, ch);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';

      const viewM = [scale, 0, 0, scale, (pad - b.minX) * scale, (pad - b.minY) * scale];
      const imgById = new Map(state.board.images.map((im) => [im.id, im]));
      const fontFamily = getComputedStyle(document.body).fontFamily || 'sans-serif';

      for (const item of items) {
        ctx.save();
        ctx.setTransform(...viewM);
        ctx.transform(...item.matrix);
        ctx.globalAlpha = item.opacity;

        if (item.kind === 'group') {
          if (item.background) {
            const r = item.bounds;
            ctx.fillStyle = item.background;
            ctx.beginPath();
            ctx.roundRect(r.x, r.y, r.width, r.height, Math.min(item.radius || 8, r.width / 2, r.height / 2));
            ctx.fill();
          }
        } else if (item.kind === 'drawing') {
          ctx.lineCap = 'round';
          ctx.lineJoin = 'round';
          for (const st of item.strokes) {
            ctx.beginPath();
            ctx.strokeStyle = st.color;
            ctx.lineWidth = st.width;
            for (const [k, ...pts] of st.commands) {
              if (k === 'M') ctx.moveTo(...pts);
              else if (k === 'L') ctx.lineTo(...pts);
              else if (k === 'C') ctx.bezierCurveTo(...pts);
            }
            ctx.stroke();
          }
        } else if (item.kind === 'note') {
          const lb = C.localBounds(item);
          const fontSize = item.fontSize || 22;
          const p = fontSize * 0.25;
          if (item.background) {
            ctx.fillStyle = item.background;
            ctx.fillRect(lb.x, lb.y, lb.width, lb.height);
          }
          ctx.font = `${item.italic ? 'italic ' : ''}${item.bold ? 700 : 400} ${fontSize}px ${fontFamily}`;
          ctx.fillStyle = item.color || '#ffffff';
          ctx.textBaseline = 'middle';
          ctx.textAlign = item.align || 'left';
          const tx = item.align === 'center' ? 0 : item.align === 'right' ? lb.x + lb.width - p : lb.x + p;
          const lh = fontSize * 1.3;
          (item.text || '').split('\n').forEach((line, idx) => {
            ctx.fillText(line, tx, lb.y + p + lh * (idx + 0.5));
          });
        } else if (item.kind === 'image') {
          const meta = imgById.get(item.imageId);
          ctx.beginPath();
          ctx.rect(item.clip.x, item.clip.y, item.clip.width, item.clip.height);
          ctx.clip();
          if (meta) {
            try {
              const bytes = await state.board.readImage(meta);
              const bmp = await createImageBitmap(new Blob([bytes], { type: meta.mime }));
              ctx.transform(...item.imageMatrix);
              ctx.drawImage(bmp, 0, 0, item.width, item.height);
              bmp.close();
            } catch {
              ctx.fillStyle = '#3a3a3a';
              ctx.fillRect(item.clip.x, item.clip.y, item.clip.width, item.clip.height);
            }
          }
        }
        ctx.restore();
      }

      const base = sanitizeFileName(state.fileName.replace(/\.pur$/i, ''));
      if (format === 'png') {
        const blob = await new Promise((res, rej) =>
          canvas.toBlob((bl) => (bl ? res(bl) : rej(new Error('PNG encoding failed.'))), 'image/png')
        );
        triggerDownload(blob, `${base}.png`);
      } else {
        const jpgBlob = await new Promise((res, rej) =>
          canvas.toBlob((bl) => (bl ? res(bl) : rej(new Error('JPEG encoding failed.'))), 'image/jpeg', 0.92)
        );
        const pdfBytes = C.wrapJpegAsPdf(new Uint8Array(await jpgBlob.arrayBuffer()), base);
        triggerDownload(new Blob([pdfBytes], { type: 'application/pdf' }), `${base}.pdf`);
      }
      canvas.width = 0;
      canvas.height = 0;
      showToast(`Exported ${base}.${format} (${cw}×${ch} px).`, 'ok');
    } catch (err) {
      showToast(`${label} export failed: ${err?.message || err}`, 'err', 5000);
    }
  }

  // ---------------------------------------------------------------------------
  // Event Wiring
  // ---------------------------------------------------------------------------
  function init() {
    let savedTheme = 'dark';
    try {
      savedTheme = localStorage.getItem('pureref-v2-theme') || 'dark';
    } catch {}
    applyTheme(savedTheme);

    el.btnTheme.addEventListener('click', () => {
      applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
    });

    el.btnFullscreen.addEventListener('click', async () => {
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else await document.documentElement.requestFullscreen();
      } catch {}
    });

    el.btnOpen.addEventListener('click', pickAndOpenPur);
    el.btnOpenEmpty.addEventListener('click', pickAndOpenPur);
    el.btnSave.addEventListener('click', () => savePur({ saveAs: false }));
    el.btnSaveAs.addEventListener('click', () => savePur({ saveAs: true }));

    el.btnUndo.addEventListener('click', () => {
      if (state.doc?.undo()) refreshBoardFromDoc();
    });
    el.btnRedo.addEventListener('click', () => {
      if (state.doc?.redo()) refreshBoardFromDoc();
    });

    el.fileInputPur.addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (f) openPurFile(f, null);
    });

    el.fileInputImg.addEventListener('change', (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      if (files.length) embedImageFiles(files);
    });

    // Tools
    document.querySelectorAll('[data-tool]').forEach((btn) => {
      btn.addEventListener('click', () => setTool(btn.dataset.tool));
    });
    $('btn-add-image').addEventListener('click', () => el.fileInputImg.click());
    $('btn-group').addEventListener('click', groupSelected);
    $('btn-ungroup').addEventListener('click', ungroupSelected);
    $('btn-delete').addEventListener('click', deleteSelected);

    el.drawColorInput.addEventListener('input', (e) => {
      state.drawColor = e.target.value;
    });
    el.drawWidthInput.addEventListener('input', (e) => {
      state.drawWidth = Number(e.target.value);
      el.drawWidthLabel.textContent = `${state.drawWidth}px`;
    });

    // Board controls & zoom
    el.btnViewBoard.addEventListener('click', () => {
      state.viewMode = 'board';
      syncChrome();
      renderSelectionOverlay();
      renderInspector();
    });
    el.btnViewImages.addEventListener('click', () => {
      state.viewMode = 'images';
      syncChrome();
      renderGallery();
      el.inspector.hidden = true;
    });
    el.btnExportZip.addEventListener('click', exportZip);
    el.btnExportPng.addEventListener('click', () => exportBoardAs('png'));
    el.btnExportPdf.addEventListener('click', () => exportBoardAs('pdf'));

    el.btnZoomOut.addEventListener('click', () => {
      const r = viewportRect();
      zoomAt(1 / 1.35, r.width / 2, r.height / 2);
    });
    el.btnZoomIn.addEventListener('click', () => {
      const r = viewportRect();
      zoomAt(1.35, r.width / 2, r.height / 2);
    });
    el.btnZoomFit.addEventListener('click', fitBoard);
    el.btnInspectorClose.addEventListener('click', () => {
      state.selectedIds.clear();
      syncChrome();
      renderSelectionOverlay();
      renderInspector();
    });

    // Inline note overlay
    el.inlineNoteDone.addEventListener('click', () => closeInlineNote(true));
    el.inlineNoteCancel.addEventListener('click', () => closeInlineNote(false));
    el.inlineNoteText.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        closeInlineNote(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeInlineNote(false);
      }
    });

    // Preview modal
    el.previewClose.addEventListener('click', () => el.previewDialog.close());
    el.previewDialog.addEventListener('click', (e) => {
      if (e.target === el.previewDialog) el.previewDialog.close();
    });
    el.previewDownload.addEventListener('click', async () => {
      const img = state.board?.images.find((im) => im.id === state.previewImageId);
      if (!img) return;
      const bytes = await state.board.readImage(img);
      triggerDownload(new Blob([bytes], { type: img.mime }), img.fileName);
    });

    // Canvas pointer & wheel
    el.boardViewport.addEventListener('pointerdown', onViewportPointerDown);
    el.boardViewport.addEventListener('pointermove', onViewportPointerMove);
    el.boardViewport.addEventListener('pointerup', onViewportPointerUp);
    el.boardViewport.addEventListener('pointercancel', onViewportPointerUp);
    el.boardViewport.addEventListener('dblclick', onViewportDblClick);
    el.boardViewport.addEventListener(
      'wheel',
      (e) => {
        if (!state.board || state.viewMode !== 'board') return;
        e.preventDefault();
        const r = viewportRect();
        const mult = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? r.height : 1;
        const dy = Math.max(-200, Math.min(200, e.deltaY * mult));
        const factor = Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0015));
        zoomAt(factor, e.clientX - r.left, e.clientY - r.top);
      },
      { passive: false }
    );

    // Drag & Drop (.pur opens board; images embed onto open editable board)
    el.workspace.addEventListener('dragover', (e) => {
      if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      el.workspace.dataset.dropHint = state.doc
        ? 'Drop a .pur file to open, or drop images to add to this board'
        : 'Drop a PureRef (.pur) board to open';
      el.workspace.classList.add('is-dragging');
    });
    el.workspace.addEventListener('dragleave', (e) => {
      if (!el.workspace.contains(e.relatedTarget)) {
        el.workspace.classList.remove('is-dragging');
      }
    });
    el.workspace.addEventListener('drop', async (e) => {
      e.preventDefault();
      el.workspace.classList.remove('is-dragging');
      const files = Array.from(e.dataTransfer?.files || []);
      if (!files.length) return;
      const purFile = files.find((f) => /\.pur$/i.test(f.name));
      if (purFile) {
        if (!confirmDiscardIfDirty()) return;
        await openPurFile(purFile, null);
        return;
      }
      if (state.doc) {
        const r = viewportRect();
        const pos = screenToWorld(e.clientX - r.left, e.clientY - r.top);
        await embedImageFiles(files, pos);
      } else {
        await openPurFile(files[0], null);
      }
    });

    // Keyboard Shortcuts
    window.addEventListener('keydown', (e) => {
      const mod = e.ctrlKey || e.metaKey;
      const tag = document.activeElement?.tagName;
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

      if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        savePur({ saveAs: e.shiftKey });
        return;
      }
      if (typing) return;

      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) {
          if (state.doc?.redo()) refreshBoardFromDoc();
        } else {
          if (state.doc?.undo()) refreshBoardFromDoc();
        }
        return;
      }
      if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        if (state.doc?.redo()) refreshBoardFromDoc();
        return;
      }
      if (mod && e.key.toLowerCase() === 'g') {
        e.preventDefault();
        if (e.shiftKey) ungroupSelected();
        else groupSelected();
        return;
      }
      if (e.code === 'Space' && !e.repeat) {
        state.spaceHeld = true;
        syncChrome();
        return;
      }
      if (e.key === 'v' || e.key === 'V') setTool('select');
      else if (e.key === 'h' || e.key === 'H') setTool('pan');
      else if (e.key === 't' || e.key === 'T') setTool('note');
      else if (e.key === 'd' || e.key === 'D') setTool('draw');
      else if (e.key === '0') fitBoard();
      else if (e.key === '=' || e.key === '+') {
        const r = viewportRect();
        zoomAt(1.25, r.width / 2, r.height / 2);
      } else if (e.key === '-') {
        const r = viewportRect();
        zoomAt(1 / 1.25, r.width / 2, r.height / 2);
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (state.selectedIds.size > 0 && state.doc) {
          e.preventDefault();
          deleteSelected();
        }
      } else if (e.key === 'Escape') {
        closeInlineNote(false);
        setTool('select');
        state.selectedIds.clear();
        syncChrome();
        renderSelectionOverlay();
        renderInspector();
      }
    });

    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space') {
        state.spaceHeld = false;
        syncChrome();
      }
    });

    window.addEventListener('beforeunload', (e) => {
      if (state.doc && state.doc.dirty) {
        e.preventDefault();
        e.returnValue = '';
      }
    });

    syncChrome();
  }

  init();
})();
