// Run with: node tests/v2-editor.test.cjs
// Verifies v2 binary codecs, SQLite in-place editing, undo/redo, unknown-column preservation,
// and round-trip compatibility with BOTH v2 Pur2Document AND original v1 index.html's parser.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const initSqlJs = require('../v2/vendor/sql-wasm.js');
const C = require('../v2/js/pur-codecs.js');

// Minimal valid 1x1 red PNG
function makeTestPng(r = 255, g = 0, b = 0) {
  // 1x1 RGB PNG (synthetic valid PNG header + IHDR + minimal IDAT + IEND)
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(16, 0); // width 16
  ihdr.writeUInt32BE(12, 4); // height 12
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const idat = Buffer.from([0x78, 0x9c, 0x63, r, g, b, 0x00, 0x00, 0x00, 0x04, 0x00, 0x01]);
  return new Uint8Array(Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]));
}

// Extract v1 shapeTools + v1 PureRef 2.x raw SQLite parser D() from untouched index.html
function loadV1Parser() {
  const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  const shapeStart = html.indexOf('const shapeTools = (() => {');
  const scriptEnd = html.indexOf('let O={maxSide:8192', shapeStart);
  assert.ok(shapeStart > 0 && scriptEnd > shapeStart, 'Could not locate v1 parser in index.html');
  const snippet = html.slice(shapeStart, scriptEnd);
  const ctx = {
    TextEncoder,
    TextDecoder,
    Uint8Array,
    Uint32Array,
    DataView,
    Map,
    Set,
    Array,
    Math,
    Number,
    String,
    RegExp,
    Error,
    Promise,
    e: { i: () => ({}) }
  };
  vm.createContext(ctx);
  vm.runInContext(snippet + '; globalThis.__v1 = { shapeTools, parsePur2: D };', ctx);
  return ctx.__v1;
}

async function run() {
  // 1. MD5 RFC 1321 vectors
  assert.equal(C.md5Hex(new Uint8Array(0)), 'd41d8cd98f00b204e9800998ecf8427e');
  assert.equal(C.md5Hex(new TextEncoder().encode('abc')), '900150983cd24fb0d6963f7d28e17f72');

  // 2. QTransform template preservation
  const customTemplate = new Uint8Array(9 + 72 + 4);
  customTemplate.set([0xde, 0xad, 0xbe, 0xef, 0x00, 0x11, 0x22, 0x33, 0x44], 0);
  const idBlob = C.encodeQTransform([1, 0, 0, 1, 10, 20]);
  customTemplate.set(idBlob.subarray(5), 9);
  customTemplate.set([0xaa, 0xbb, 0xcc, 0xdd], 9 + 72);
  const foundT = C.findQTransform(customTemplate);
  assert.equal(foundT.offset, 9);
  assert.deepEqual(foundT.matrix, [1, 0, 0, 1, 10, 20]);
  const patchedT = C.encodeQTransform([2, 0, 0, 2, 50, -30], customTemplate, foundT.offset);
  assert.deepEqual(Array.from(patchedT.subarray(0, 9)), [0xde, 0xad, 0xbe, 0xef, 0x00, 0x11, 0x22, 0x33, 0x44]);
  assert.deepEqual(Array.from(patchedT.subarray(9 + 72)), [0xaa, 0xbb, 0xcc, 0xdd]);
  assert.deepEqual(C.findQTransform(patchedT).matrix, [2, 0, 0, 2, 50, -30]);

  // 3. Stroke encoder/decoder round-trip AND cross-check with v1 shapeTools.decodeStrokes
  const v1 = loadV1Parser();
  const sampleStrokes = [
    {
      commands: [
        ['M', -20, -10],
        ['L', 0, 15],
        ['C', 10, 20, 25, 30, 40, 10]
      ],
      width: 6,
      color: 'rgba(255,64,32,0.75)'
    }
  ];
  const encodedStrokes = C.encodeStrokes(sampleStrokes);
  const decodedV2 = C.decodeStrokes(encodedStrokes);
  const decodedV1 = v1.shapeTools.decodeStrokes(encodedStrokes);
  assert.equal(decodedV2.strokes.length, 1);
  assert.equal(decodedV1.strokes.length, 1);
  const plain = (v) => JSON.parse(JSON.stringify(v));
  assert.deepEqual(decodedV2.strokes[0].commands, sampleStrokes[0].commands);
  assert.deepEqual(plain(decodedV1.strokes[0].commands), sampleStrokes[0].commands);
  assert.equal(decodedV1.strokes[0].width, 6);

  // 4. Build realistic synthetic PureRef 2.x SQLite .pur board with extra undocumented columns
  const wasmBinary = fs.readFileSync(path.join(__dirname, '../v2/vendor/sql-wasm.wasm'));
  const SQL = await initSqlJs({ wasmBinary });
  const seedDb = new SQL.Database();

  const png1 = makeTestPng(255, 0, 0);
  const png1Md5 = C.md5Hex(png1);
  const png2 = makeTestPng(0, 128, 255);

  seedDb.run(`
    CREATE TABLE metadata (
      id INTEGER PRIMARY KEY,
      application_version TEXT,
      scene_rect BLOB,
      custom_meta TEXT DEFAULT 'keep-me'
    );
    CREATE TABLE images (
      id INTEGER PRIMARY KEY,
      source_type INTEGER NOT NULL DEFAULT 0,
      source TEXT,
      format TEXT,
      checksum TEXT NOT NULL,
      data BLOB,
      width INTEGER,
      height INTEGER,
      extra_flag INTEGER NOT NULL DEFAULT 7
    );
    CREATE TABLE items (
      id INTEGER PRIMARY KEY,
      parent INTEGER NOT NULL DEFAULT -1,
      z REAL NOT NULL DEFAULT 0,
      opacity REAL NOT NULL DEFAULT 1.0,
      transform BLOB NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      locked INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE items_images (
      id INTEGER PRIMARY KEY,
      image INTEGER NOT NULL,
      image_transform BLOB,
      image_bounds BLOB,
      color_filter TEXT DEFAULT 'none'
    );
    CREATE TABLE items_notes (
      id INTEGER PRIMARY KEY,
      text TEXT,
      fixed_size BLOB,
      background_color TEXT
    );
    CREATE TABLE items_groups (
      id INTEGER PRIMARY KEY,
      background_color TEXT,
      title TEXT DEFAULT 'Group'
    );
    CREATE TABLE items_drawings (
      id INTEGER PRIMARY KEY,
      strokes BLOB
    );
  `);

  // Seed metadata
  const rectBlob = new Uint8Array(5 + 32);
  const rv = new DataView(rectBlob.buffer);
  rv.setUint32(0, 20, false); // QRectF
  rv.setFloat64(5, -200, false);
  rv.setFloat64(13, -200, false);
  rv.setFloat64(21, 400, false);
  rv.setFloat64(29, 400, false);
  seedDb.run(
    'INSERT INTO metadata (id, application_version, scene_rect, custom_meta) VALUES (?, ?, ?, ?)',
    [1, '2.1.3', rectBlob, 'keep-me']
  );

  // Seed 1 image, 1 image item, 1 note item, 1 group item, 1 drawing item
  seedDb.run(
    'INSERT INTO images (id, source_type, source, format, checksum, data, width, height, extra_flag) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [1, 0, 'C:/refs/hero.png', 'png', png1Md5, png1, 16, 12, 7]
  );

  // Group id=1
  seedDb.run(
    'INSERT INTO items (id, parent, z, opacity, transform, sort_order, locked) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [1, -1, 0, 1.0, C.encodeQTransform([1, 0, 0, 1, 100, 50]), 10, 0]
  );
  seedDb.run('INSERT INTO items_groups (id, background_color, title) VALUES (?, ?, ?)', [
    1,
    '#52faff9d',
    'MyGroup'
  ]);

  // Image item id=2 inside group id=1
  seedDb.run(
    'INSERT INTO items (id, parent, z, opacity, transform, sort_order, locked) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [2, 1, 1, 0.9, C.encodeQTransform([1, 0, 0, 1, 20, 30]), 20, 0]
  );
  seedDb.run(
    'INSERT INTO items_images (id, image, image_transform, image_bounds, color_filter) VALUES (?, ?, ?, ?, ?)',
    [
      2,
      1,
      C.encodeQTransform([1, 0, 0, 1, -8, -6]),
      C.encodePainterPathBlob(C.rectToClipPoints({ x: -8, y: -6, width: 16, height: 12 })),
      'sepia'
    ]
  );

  // Note item id=3
  seedDb.run(
    'INSERT INTO items (id, parent, z, opacity, transform, sort_order, locked) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [3, -1, 2, 1.0, C.encodeQTransform([1, 0, 0, 1, -120, 40]), 3, 0]
  );
  seedDb.run(
    'INSERT INTO items_notes (id, text, fixed_size, background_color) VALUES (?, ?, ?, ?)',
    [
      3,
      C.buildNoteHtml({ text: 'Original note', fontSize: 24, color: '#ffffff' }),
      C.encodeQSizeF(null, null),
      '#cc222222'
    ]
  );

  // Drawing item id=4
  seedDb.run(
    'INSERT INTO items (id, parent, z, opacity, transform, sort_order, locked) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [4, -1, 3, 1.0, C.encodeQTransform([1, 0, 0, 1, 0, -80]), 4, 0]
  );
  seedDb.run('INSERT INTO items_drawings (id, strokes) VALUES (?, ?)', [4, encodedStrokes]);

  const initialPurBytes = seedDb.export();
  seedDb.close();

  // 5. Open with v2 Pur2Document and perform full suite of edits
  const doc = C.Pur2Document.open(SQL, initialPurBytes);
  assert.equal(doc.images.length, 1);
  assert.equal(doc.items.length, 4);

  // Verify child world matrix (group at 100,50 + local 20,30 => world 120,80)
  const imgItem = doc.getItem(2);
  assert.deepEqual(imgItem.matrix, [1, 0, 0, 1, 120, 80]);

  // Move child image to world (250, 140) and scale 2x
  doc.setItemsWorldMatrices([{ id: 2, matrix: [2, 0, 0, 2, 250, 140] }]);
  assert.deepEqual(doc.getItem(2).matrix, [2, 0, 0, 2, 250, 140]);
  // Local matrix inside group(100, 50) should be (150, 90)
  assert.deepEqual(doc.getItem(2).localMatrix, [2, 0, 0, 2, 150, 90]);

  // Edit existing note
  doc.updateNote(3, {
    text: 'Edited in v2!',
    fontSize: 32,
    color: '#ffee00',
    bold: true,
    background: '#112233cc'
  });
  assert.equal(doc.getItem(3).text, 'Edited in v2!');
  assert.equal(doc.getItem(3).bold, true);
  assert.equal(doc.getItem(3).fontSize, 32);

  // Edit group color
  doc.updateGroup(1, { background: '#3366ff80' });
  assert.equal(doc.getItem(1).background, '#3366ff80');

  // Add new image (png2) + verify MD5 deduplication on second add of png1
  const newImgItemId = doc.addImage({
    bytes: png2,
    fileName: 'added-ref.png',
    width: 16,
    height: 12,
    x: 300,
    y: -50
  });
  assert.equal(doc.images.length, 2);
  const dupImgItemId = doc.addImage({
    bytes: png1,
    fileName: 'hero-copy.png',
    width: 16,
    height: 12,
    x: -300,
    y: -50
  });
  assert.equal(doc.images.length, 2, 'Duplicate MD5 image should reuse existing images row');

  // Add new note and new drawing
  const newNoteId = doc.addNote({ text: 'Brand new note', x: 50, y: 200, color: '#00ff88' });
  const newDrawId = doc.addDrawing({
    strokes: [{ commands: [['M', -10, 0], ['L', 10, 0]], width: 8, color: '#ff00ff' }],
    x: -50,
    y: 200
  });

  // Group newNoteId + newDrawId, then verify world positions didn't jump!
  const beforeNoteWorld = doc.getItem(newNoteId).matrix.slice();
  const newGroupId = doc.createGroup([newNoteId, newDrawId], { background: '#ffaa0044' });
  assert.deepEqual(doc.getItem(newNoteId).matrix, beforeNoteWorld);

  // Ungroup newGroupId and verify world position still preserved!
  doc.ungroup(newGroupId);
  assert.equal(doc.getItem(newGroupId), null);
  assert.deepEqual(doc.getItem(newNoteId).matrix, beforeNoteWorld);

  // Delete duplicate image item, then Undo, then Redo
  doc.deleteItems([dupImgItemId]);
  assert.equal(doc.getItem(dupImgItemId), null);
  assert.equal(doc.undo(), true);
  assert.notEqual(doc.getItem(dupImgItemId), null, 'Undo should restore deleted item');
  assert.equal(doc.redo(), true);
  assert.equal(doc.getItem(dupImgItemId), null, 'Redo should delete item again');

  // 6. Export saved .pur bytes
  const savedBytes = doc.exportBytes();
  doc.close();

  // 7. Re-open saved .pur bytes with a fresh Pur2Document and verify EVERYTHING + preserved unknown columns!
  const reopened = C.Pur2Document.open(SQL, savedBytes);
  assert.deepEqual(reopened.getItem(2).matrix, [2, 0, 0, 2, 250, 140]);
  assert.equal(reopened.getItem(3).text, 'Edited in v2!');
  assert.equal(reopened.getItem(1).background, '#3366ff80');
  assert.notEqual(reopened.getItem(newImgItemId), null);
  assert.equal(reopened.getItem(newNoteId).text, 'Brand new note');
  assert.equal(reopened.getItem(newDrawId).strokes.length, 1);
  assert.equal(reopened.getItem(dupImgItemId), null);

  // Verify unknown columns survived completely intact!
  const metaCheck = reopened._queryOne('SELECT custom_meta FROM metadata WHERE id = 1');
  const imgExtraCheck = reopened._queryOne('SELECT extra_flag FROM images WHERE id = 1');
  const itemImgCheck = reopened._queryOne('SELECT color_filter FROM items_images WHERE id = 2');
  const grpTitleCheck = reopened._queryOne('SELECT title FROM items_groups WHERE id = 1');
  assert.equal(metaCheck.custom_meta, 'keep-me');
  assert.equal(imgExtraCheck.extra_flag, 7);
  assert.equal(itemImgCheck.color_filter, 'sepia');
  assert.equal(grpTitleCheck.title, 'MyGroup');
  reopened.close();

  // 8. Cross-verify saved .pur bytes with ORIGINAL v1 index.html parser!
  const v1Board = await v1.parsePur2({
    size: savedBytes.length,
    read: async (off, len) => savedBytes.slice(off, off + len)
  });
  assert.equal(v1Board.formatVersion, 2);
  assert.equal(v1Board.images.length, 2, 'v1 viewer should see both original and newly added image');
  assert.equal(v1Board.unsupportedDrawings, 0, 'v1 viewer should decode all v2 drawings cleanly');
  const v1Note3 = v1Board.layout.items.find((it) => it.kind === 'note' && it.id === 3);
  assert.equal(v1Note3.text, 'Edited in v2!');
  const v1NewNote = v1Board.layout.items.find((it) => it.kind === 'note' && it.id === newNoteId);
  assert.equal(v1NewNote.text, 'Brand new note');
  const v1Img2 = v1Board.layout.items.find((it) => it.kind === 'image' && it.id === 2);
  assert.deepEqual(plain(v1Img2.matrix), [2, 0, 0, 2, 250, 140]);
  const v1Grp1 = v1Board.layout.items.find((it) => it.kind === 'group' && it.id === 1);
  assert.equal(v1Grp1.background, '#3366ff80');

  // 9. Verify PureRef 2.1 displaced-header container + Latin-1 TEXT QVariant round-trip
  // Build a synthetic PureRef 2.1 outer header (QString "2.1" + u32(0) + u64(dbSize) + thumbnail > 1 SQLite page)
  const dbForWrap = savedBytes;
  const fakeHeaderLen = 4500;
  const fakeHeader = new Uint8Array(fakeHeaderLen);
  const hdv = new DataView(fakeHeader.buffer);
  hdv.setUint32(0, 6, false); // "2.1" UTF-16BE len = 6
  hdv.setUint16(4, 0x32, false);
  hdv.setUint16(6, 0x2e, false);
  hdv.setUint16(8, 0x31, false);
  hdv.setUint32(10, 0, false);
  hdv.setUint32(14, Math.floor(dbForWrap.length / 0x100000000), false);
  hdv.setUint32(18, dbForWrap.length >>> 0, false);
  const wrappedPur = C.rewrapPur2Container(dbForWrap, {
    kind: 'pur2-displaced',
    headerBytes: fakeHeader,
    dbSizeOffset: 14
  });
  assert.equal(wrappedPur.length, dbForWrap.length + fakeHeaderLen);
  assert.equal(wrappedPur[0], 0); // starts with PureRef header, NOT "SQLite format 3"

  const wrappedDoc = C.Pur2Document.open(SQL, wrappedPur);
  assert.equal(wrappedDoc.container.kind, 'pur2-displaced');
  assert.equal(wrappedDoc.container.dbSizeOffset, 14);
  wrappedDoc.addNote({ text: 'Added inside displaced container', x: 10, y: 20 });
  const reExported = wrappedDoc.exportBytes();
  wrappedDoc.close();

  // Re-open reExported in both v2 and v1!
  const reOpenedWrapped = C.Pur2Document.open(SQL, reExported);
  assert.equal(reOpenedWrapped.db.exec('PRAGMA integrity_check;')[0].values[0][0], 'ok');
  assert.ok(reOpenedWrapped.items.some((it) => it.kind === 'note' && it.text === 'Added inside displaced container'));
  reOpenedWrapped.close();

  const v1WrappedBoard = await v1.parsePur2({
    size: reExported.length,
    read: async (off, len) => reExported.slice(off, off + len)
  });
  assert.equal(v1WrappedBoard.formatVersion, 2);
  assert.ok(v1WrappedBoard.layout.items.some((it) => it.kind === 'note' && it.text === 'Added inside displaced container'));

  console.log(
    'PASS: v2 codecs, SQLite in-place edits, displaced PureRef 2.1 container, unknown-column preservation, undo/redo, and v1 index.html round-trip verified.'
  );
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
