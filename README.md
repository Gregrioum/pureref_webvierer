# PureRef Web Viewer & Editor (v1 + v2)

A lightweight, standalone web app for opening, editing, and saving PureRef `.pur` boards in your browser without installing PureRef.

* **[Open Main Page (v1 Viewer + v1/v2 Switcher)](https://gregrioum.github.io/pureref_webvierer/)** — [`index.html`](./index.html)
* **[Open Version 2 Editor (Edit & Save `.pur`)](https://gregrioum.github.io/pureref_webvierer/v2/)** — [`v2/index.html`](./v2/index.html)
* **[Open Untouched Original Viewer (v1 Archive)](https://gregrioum.github.io/pureref_webvierer/v1/)** — [`v1/index.html`](./v1/index.html)

## Version 2 — PureRef Web Editor (`v2/index.html`)

Version 2 preserves the untouched original viewer in [`v1/index.html`](./v1/index.html), adds a v1/v2 version switcher to [`index.html`](./index.html), and provides a dedicated browser editor in [`v2/`](./v2/) for editing and saving existing PureRef 2.x `.pur` boards:

- **In-place `.pur` editing & saving:** Opens PureRef 2.x SQLite boards directly in the browser (using bundled `sql.js` WASM — 100% local, nothing uploaded) and mutates only edited rows, preserving untouched columns, settings, and unknown metadata.
- **Direct overwrite (`Ctrl+S`):** In Chrome/Edge over HTTPS or `localhost`, opening via **Open a .pur file** retains a File System Access handle so `Ctrl+S` saves directly back to the original `.pur` file (with **Save As…** / download fallback everywhere else, including offline `file://`).
- **Canvas editing tools:**
  - Select, multi-select (Shift+click or marquee), drag to move, corner handles to scale, top handle to rotate (Shift snaps 15°), flip H/V, opacity, and z-order controls.
  - Edit existing notes inline (double-click) or via the Inspector (text, font size, bold/italic, alignment, colors), and add new notes (`T`).
  - Freehand drawing (`D`) saved as native PureRef 2.1 version-100 stroke records.
  - Embed new images by clicking **+ Image** or dragging image files onto an open board (with automatic MD5 checksum deduplication).
  - Create groups (`Ctrl+G`), edit group background colors, ungroup (`Ctrl+Shift+G`), reset image crops, and delete items (`Del`).
  - Multi-step **Undo / Redo** (`Ctrl+Z` / `Ctrl+Y`).
- **Full v1 compatibility:** PureRef 1.x files can still be opened for viewing and ZIP/PNG/PDF export (read-only), and all v1 exports (ZIP, PNG, PDF, image gallery, light/dark themes, fullscreen) are included.

### Running Version 2 tests

Run both the original v1 regression test and the v2 SQLite round-trip editor test (Node.js required):

```bash
node tests/shapes.test.cjs
node tests/v2-editor.test.cjs
```

---

## Original Viewer (v1 — `index.html`)

**[Open the original viewer](https://gregrioum.github.io/pureref_webvierer/)**

## Features

- Full-page board viewing with drag-to-pan and scroll or pinch-to-zoom.
- Light and dark interface themes. Switching themes never inverts the board, images, or notes.
- Floating **Board controls** in the bottom-left and **Zoom out**, **Zoom in**, and **Fit** in the bottom-right.
- Board and image-gallery views, plus individual image previews.
- PureRef 2.x group backgrounds and supported freehand drawings, including their colors, transparency, and placement.
- Download individual images, all embedded images as a ZIP, or the board as PNG or PDF when its layout is available.
- Local file processing: your `.pur` file is not uploaded to a server.
- A single HTML file with the viewer's JavaScript bundled inside, suitable for offline use.

## Quick start

1. [Open the viewer](https://gregrioum.github.io/pureref_webvierer/) and select **Open a .pur file**, or drag a `.pur` file onto the page.
2. **Drag** the board to move around. **Scroll** with a mouse or **pinch** on a touch screen to zoom. Use **Fit** to bring the whole board back into view.
3. Select an image to open a larger preview. Use **Download image** to save it, then **Close** to return to your board.
4. Open **Board controls** in the bottom-left. The panel expands upward and contains:
   - **Open another file** to switch boards.
   - **Board / Images** to switch views when a board layout is available.
   - **Download all as .zip** to save the embedded images together.
   - **Save PNG / Save PDF** to export the board when its layout is available.
5. Use the theme button at the top-right to switch between light and dark controls. Your choice is remembered when browser storage is available. The adjacent **Fullscreen** button is available in browsers that support it.

Select **Board controls** again to collapse the panel and make more room for your references.

## Offline use

Download [`index.html`](https://github.com/Gregrioum/pureref_webvierer/blob/main/index.html) using GitHub's **Download raw file** option, then open the saved HTML file in your browser. The viewer processes local boards without a server. Download the page itself first; visiting the hosted URL still requires an internet connection.

## Compatibility and limitations

- Supports PureRef 2.x boards. Support for PureRef 1.x is newer and may be less complete.
- This is a viewer and exporter; it does not edit or save changes to `.pur` boards.
- Group backgrounds and standard solid-line drawing records are supported in the viewer and PNG/PDF exports. This support was checked with a PureRef 2.1.3 board. Other stroke formats or styles may still be unsupported; the viewer reports drawings it cannot decode.
- Notes are shown when their board layout can be read; some files may offer an images-only view. Group bounds are reconstructed from their contents, so text wrapping and frame spacing may differ slightly from the desktop app.
- Images that are not embedded in the `.pur` file cannot be displayed or exported.
- Large boards can use substantial memory. Board exports may reduce image resolution to stay within device limits. ZIP exports are limited to 4 GB and 65,535 files.
- If a file cannot be opened, make sure it is fully downloaded to your device. If it opens in PureRef, try saving a fresh copy there and reopening it here.

## Project details

The app is served through GitHub Pages from `index.html` on the `main` branch. No build step or backend is required. The repository currently contains the standalone bundled app, rather than a separate source/build project.

Run the drawing and group regression checks with `node tests/shapes.test.cjs` (Node.js required).

Found a problem? [Open an issue](https://github.com/Gregrioum/pureref_webvierer/issues) with your browser, device, PureRef version, and the steps to reproduce it. Only share a sample board if you are comfortable making its contents public.
