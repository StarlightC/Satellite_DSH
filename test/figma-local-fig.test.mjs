// Synthetic regression for the bundled figma-design-inspection reader (scripts/parse-fig.mjs). No real .fig file, no
// network, no device. Disk-backed cases (production CLI on synthetic ZIPs) write only into one fresh private
// temporary directory (canonical path, created with mkdtemp, removed afterwards); files are created exclusively ("wx").
// They need /usr/bin/unzip and are skipped where it is absent.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';
import {
  FigError,
  LIMITS,
  Reader,
  analyze,
  checkSchemaShape,
  decodeData,
  decodeSchema,
  execute,
  finalOutput,
  isEntry,
  parseCli,
} from '../node/skills/figma-design-inspection/scripts/parse-fig.mjs';

const SCRIPT = fileURLToPath(new URL('../node/skills/figma-design-inspection/scripts/parse-fig.mjs', import.meta.url));

// ------------------------------------------------------------ minimal kiwi encoder (independent of the decoder)
const BUILTIN = { bool: -1, byte: -2, int: -3, uint: -4, float: -5, string: -6, int64: -7, uint64: -8 };
const SCHEMA = [
  { name: 'NodeType', kind: 0, fields: ['DOCUMENT', 'CANVAS', 'FRAME', 'TEXT', 'INSTANCE', 'SECTION', 'SYMBOL'].map((n, i) => ({ name: n, value: i })) },
  { name: 'Phase', kind: 0, fields: [{ name: 'CREATED', value: 0 }, { name: 'REMOVED', value: 1 }] },
  { name: 'GUID', kind: 1, fields: [f('sessionID', 'uint'), f('localID', 'uint')] },
  { name: 'ParentIndex', kind: 1, fields: [f('guid', 'GUID'), f('position', 'string')] },
  { name: 'Vector', kind: 1, fields: [f('x', 'float'), f('y', 'float')] },
  { name: 'TextData', kind: 2, fields: [f('characters', 'string', 1), f('fontSize', 'float', 2)] },
  { name: 'GUIDPath', kind: 1, fields: [f('guids', 'GUID', 1, true)] },
  {
    name: 'NodeChange',
    kind: 2,
    fields: [
      f('guid', 'GUID', 1), f('phase', 'Phase', 2), f('parentIndex', 'ParentIndex', 3), f('type', 'NodeType', 4),
      f('name', 'string', 5), f('visible', 'bool', 6), f('opacity', 'float', 7), f('size', 'Vector', 8),
      f('textData', 'TextData', 9), f('symbolData', 'SymbolData', 10), f('commandsBlob', 'byte', 11, true),
      f('extra', 'int', 12, true), f('big', 'int64', 13), f('guidPath', 'GUIDPath', 14),
    ],
  },
  { name: 'SymbolData', kind: 2, fields: [f('symbolID', 'GUID', 1), f('symbolOverrides', 'NodeChange', 2, true)] },
  { name: 'Blob', kind: 2, fields: [f('bytes', 'byte', 1, true)] },
  { name: 'Message', kind: 2, fields: [f('nodeChanges', 'NodeChange', 1, true), f('blobs', 'Blob', 2, true), f('sessionID', 'uint', 3)] },
];
function f(name, type, value = 0, isArray = false) {
  return { name, type, value, isArray };
}
const typeCode = (t, schema = SCHEMA) => (t in BUILTIN ? BUILTIN[t] : schema.findIndex((d) => d.name === t));

class W {
  a = [];
  byte(b) { this.a.push(b & 255); }
  varuint(v) { while (v >= 128) { this.byte((v % 128) | 128); v = Math.floor(v / 128); } this.byte(v); }
  varint(v) { this.varuint(v < 0 ? -v * 2 - 1 : v * 2); }
  varuint64(v) { v = BigInt(v); while (v >= 128n) { this.byte(Number(v & 127n) | 128); v >>= 7n; } this.byte(Number(v)); }
  float(x) {
    if (x === 0) return this.byte(0);
    const dv = new DataView(new ArrayBuffer(4));
    dv.setFloat32(0, x);
    const bits = dv.getInt32(0);
    const r = (bits >>> 23) | (bits << 9);
    for (let k = 0; k < 4; k++) this.byte((r >>> (8 * k)) & 255);
  }
  string(s) { this.a.push(...Buffer.from(s, 'utf8'), 0); }
  buf() { return Buffer.from(this.a); }
}

function encodeSchema(schema = SCHEMA) {
  const w = new W();
  w.varuint(schema.length);
  for (const d of schema) {
    w.string(d.name);
    w.byte(d.kind);
    w.varuint(d.fields.length);
    d.fields.forEach((fl, i) => {
      w.string(fl.name);
      if (d.kind === 0) w.varint(0);
      else w.varint(typeCode(fl.type, schema));
      w.byte(fl.isArray ? 1 : 0);
      w.varuint(d.kind === 0 ? fl.value : d.kind === 1 ? i + 1 : fl.value);
    });
  }
  return w.buf();
}

function encodeValue(w, type, value, schema = SCHEMA) {
  const code = typeCode(type, schema);
  if (code === -1) return w.byte(value ? 1 : 0);
  if (code === -2) return w.byte(value);
  if (code === -3) return w.varint(value);
  if (code === -4) return w.varuint(value);
  if (code === -5) return w.float(value);
  if (code === -6) return w.string(value);
  if (code === -7) return w.varuint64(BigInt(value) >= 0n ? BigInt(value) * 2n : -BigInt(value) * 2n - 1n);
  const def = schema[code];
  if (def.kind === 0) return w.varuint(def.fields.find((x) => x.name === value).value);
  if (def.kind === 1) {
    for (const fl of def.fields) encodeField(w, fl, value[fl.name], schema);
    return undefined;
  }
  for (const fl of def.fields) {
    if (value[fl.name] === undefined) continue;
    w.varuint(fl.value);
    encodeField(w, fl, value[fl.name], schema);
  }
  return w.varuint(0);
}
function encodeField(w, fl, value, schema = SCHEMA) {
  if (!fl.isArray) return encodeValue(w, fl.type, value, schema);
  w.varuint(value.length);
  for (const v of value) encodeValue(w, fl.type, v, schema);
  return undefined;
}
const encodeMessage = (m, schema = SCHEMA) => { const w = new W(); encodeValue(w, 'Message', m, schema); return w.buf(); };

function container({ message, dataCodec = 'zstd', version = 101, extra = [], schemaDefs = SCHEMA }) {
  const schema = zlib.deflateRawSync(encodeSchema(schemaDefs));
  const raw = encodeMessage(message, schemaDefs);
  const data = dataCodec === 'zstd' ? zlib.zstdCompressSync(raw) : zlib.deflateRawSync(raw);
  const parts = [Buffer.from('fig-kiwi'), le32(version)];
  for (const c of [schema, data, ...extra]) parts.push(le32(c.length), c);
  return Buffer.concat(parts);
}
const le32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };

// stored-method ZIP writer
function zip(entries) {
  const locals = [];
  const cds = [];
  let off = 0;
  for (const { name, data } of entries) {
    const nb = Buffer.from(name);
    const crc = zlib.crc32(data);
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(10, 4); l.writeUInt16LE(0x21, 12);
    l.writeUInt32LE(crc, 14); l.writeUInt32LE(data.length, 18); l.writeUInt32LE(data.length, 22); l.writeUInt16LE(nb.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(10, 6); c.writeUInt16LE(0x21, 14);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(nb.length, 28);
    c.writeUInt32LE(off, 42);
    locals.push(l, nb, data);
    cds.push(c, nb);
    off += 30 + nb.length + data.length;
  }
  const cd = Buffer.concat(cds);
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(entries.length, 8); e.writeUInt16LE(entries.length, 10);
  e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, e]);
}

// ------------------------------------------------------------ synthetic design document
const guid = (s, l) => ({ sessionID: s, localID: l });
function node(s, l, parent, pos, type, name, extra = {}) {
  return {
    guid: guid(s, l), phase: 'CREATED', parentIndex: { guid: guid(...parent), position: pos }, type, name,
    size: { x: 1.5, y: 0 }, commandsBlob: [1, 2, 3], extra: [-1, 5], big: 123456789012, ...extra,
  };
}
const text = (characters) => ({ textData: { characters, fontSize: 14 } });
const SECRET = 'BETA-SECRET-TEXT';

function synthMessage({ extraNodes = [] } = {}) {
  return {
    nodeChanges: [
      { guid: guid(0, 0), phase: 'CREATED', type: 'DOCUMENT', name: 'Doc' },
      node(0, 1, [0, 0], 'a', 'CANVAS', 'Alpha'),
      node(0, 2, [0, 0], 'b', 'CANVAS', 'BetaPage'),
      node(1, 10, [0, 1], 'a', 'FRAME', 'Home'),
      node(1, 11, [1, 10], 'a', 'TEXT', 'Title', text('Welcome')),
      node(1, 12, [1, 10], 'b', 'FRAME', 'Hidden panel', { visible: false }),
      node(1, 13, [1, 12], 'a', 'TEXT', 'Promo', text('Secret promo')),
      node(1, 14, [1, 10], 'c', 'TEXT', 'Zh', text('中文 \u2713 {0}')),
      node(1, 15, [1, 10], 'd', 'INSTANCE', 'Btn', {
        symbolData: { symbolID: guid(1, 50), symbolOverrides: [{ guidPath: { guids: [guid(1, 60)] }, ...text('Override text') }] },
      }),
      node(1, 20, [0, 1], 'b', 'TEXT', 'note', text('Designer note')),
      node(1, 50, [0, 1], 'c', 'SYMBOL', 'Button'),
      node(1, 51, [1, 50], 'a', 'TEXT', 'Label', text('Button label')),
      node(2, 1, [0, 2], 'a', 'FRAME', 'BetaFrame'),
      node(2, 2, [2, 1], 'a', 'TEXT', 'BetaText', text(SECRET)),
      ...extraNodes,
    ],
    blobs: [{ bytes: [9, 9, 9] }],
    sessionID: 7,
  };
}
const opts = (args) => parseCli(['--fig', '/x/synthetic.fig', ...args]);
const analyzeMsg = (message, args, o = {}) => analyze(container({ message, ...o }), 'zip', opts(args));
const code = (fn) => { try { fn(); } catch (e) { assert.ok(e instanceof FigError, `not a FigError: ${e}`); return e.code; } return assert.fail('expected failure'); };

const errOf = (fn) => { try { fn(); } catch (e) { assert.ok(e instanceof FigError, `not a FigError: ${e}`); return e; } return assert.fail('expected failure'); };
const stdoutBytes = (r) => Buffer.byteLength(`${JSON.stringify(r)}\n`); // the exact stdout line of a successful run

// Synthetic stress documents shared by the in-memory and CLI cases.
const bigInstance = (s, l, parent, pos, name = 'Big') => node(s, l, parent, pos, 'INSTANCE', name, {
  symbolData: {
    symbolID: guid(1, 50),
    symbolOverrides: Array.from({ length: 200 }, (_, k) => ({ guidPath: { guids: [guid(1, 100 + k)] }, ...text('x'.repeat(8000)) })),
  },
});
const pressureNodes = () => {
  const frames = Array.from({ length: 100 }, (_, k) => node(6, k + 1, [0, 1], `f${String(k).padStart(3, '0')}`, 'FRAME', '中'.repeat(200)));
  const texts = Array.from({ length: 150 }, (_, k) => node(6, 1000 + k, [6, 1], `t${String(k).padStart(3, '0')}`, 'TEXT', 'T', text(`${k}-`.padEnd(3000, 'y'))));
  return [...frames, ...texts];
};

// ------------------------------------------------------------ format vectors
test('kiwi primitives match known vectors', () => {
  assert.equal(new Reader(Buffer.from([0xac, 0x02])).varuint(), 300);
  assert.equal(new Reader(Buffer.from([1])).varint(), -1);
  assert.equal(new Reader(Buffer.from([4])).varint(), 2);
  assert.equal(new Reader(Buffer.from([0x7f, 0, 0, 0])).float(), 1);
  const z = new Reader(Buffer.from([0, 0x7f]));
  assert.equal(z.float(), 0);
  assert.equal(z.i, 1); // zero float is one byte
  assert.equal(code(() => new Reader(Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x01])).varuint()), 'bad-varint');
  assert.equal(code(() => new Reader(Buffer.from('abc')).string()), 'truncated');
});

test('schema and data round trip; unknown/skipped fields are consumed', () => {
  const defs = decodeSchema(encodeSchema());
  assert.deepEqual(defs.map((d) => d.kind), SCHEMA.map((d) => d.kind).map((k) => ['enum', 'struct', 'message'][k]));
  const { message } = decodeData(defs, encodeMessage(synthMessage()));
  assert.equal(message.nodeChanges.length, 14);
  assert.equal(message.nodeChanges[4].textData.characters, 'Welcome');
  assert.equal(message.nodeChanges[4].size, undefined); // not retained
  assert.equal(message.blobs, undefined);
});

// ------------------------------------------------------------ report semantics (in memory)
test('single page isolation: other pages are never reported', () => {
  const r = analyzeMsg(synthMessage(), ['--page', 'Alpha']);
  const json = JSON.stringify(r);
  assert.equal(r.page.id, '0:1');
  assert.ok(!json.includes(SECRET) && !json.includes('BetaPage') && !json.includes('BetaFrame'));
  assert.equal(r.summary.nodesOnPage, 9);
  assert.equal(r.source.dataCodec, 'zstd');
});

test('real text, ancestors, hidden state, loose notes and unexpanded instances', () => {
  const r = analyzeMsg(synthMessage(), ['--page', 'Alpha']);
  const byId = Object.fromEntries(r.nodes.map((n) => [n.id, n]));
  assert.equal(byId['1:11'].text.characters, 'Welcome');
  assert.deepEqual(byId['1:11'].ancestorIds, ['1:10']);
  assert.equal(r.ancestors['1:10'].name, 'Home');
  assert.equal(byId['1:14'].text.characters, '中文 \u2713 {0}');
  assert.equal(byId['1:13'].effectiveVisible, false); // hidden only through its ancestor
  assert.equal(byId['1:13'].visible, true);
  assert.equal(byId['1:13'].hiddenBy, '1:12');
  assert.equal(byId['1:11'].effectiveVisible, true);
  assert.equal(byId['1:20'].designNoteCandidate, true);
  assert.equal(byId['1:20'].parent, null);
  assert.equal(byId['1:15'].instance.expanded, false);
  assert.equal(byId['1:15'].instance.symbolNodeOnSelectedPage, true);
  assert.deepEqual(byId['1:15'].instance.textOverrides, [{ path: ['1:60'], characters: 'Override text' }]);
  assert.equal(byId['1:51'].ancestorIds[0], '1:50');
  const codes = r.warnings.map((w) => w.code);
  for (const c of ['hidden-nodes', 'instances-not-expanded', 'page-level-loose-nodes']) assert.ok(codes.includes(c), c);
  assert.deepEqual(r.nodes.map((n) => n.id).slice(0, 3), ['1:10', '1:11', '1:12']); // position order, pre-order
});

test('--detail text and --root narrow output and keep ancestors', () => {
  const t = analyzeMsg(synthMessage(), ['--page', 'Alpha', '--detail', 'text']);
  assert.deepEqual(t.nodes.map((n) => n.type).filter((x) => x !== 'TEXT' && x !== 'INSTANCE'), []);
  const sub = analyzeMsg(synthMessage(), ['--page', 'Alpha', '--root', '1:12']);
  assert.deepEqual(sub.nodes.map((n) => n.id), ['1:12', '1:13']);
  assert.equal(code(() => analyzeMsg(synthMessage(), ['--page', 'Alpha', '--root', '2:2'])), 'root-not-in-page');
});

test('pagination is explicit and non-overlapping', () => {
  const a = analyzeMsg(synthMessage(), ['--page', 'Alpha', '--limit', '4']);
  assert.equal(a.nodes.length, 4);
  assert.equal(a.selection.hasMore, true);
  assert.equal(a.selection.nextOffset, 4);
  const b = analyzeMsg(synthMessage(), ['--page', 'Alpha', '--limit', '100', '--offset', '4']);
  assert.equal(b.selection.hasMore, false);
  const all = analyzeMsg(synthMessage(), ['--page', 'Alpha']).nodes.map((n) => n.id);
  assert.deepEqual([...a.nodes, ...b.nodes].map((n) => n.id), all);
  assert.equal(code(() => analyzeMsg(synthMessage(), ['--page', 'Alpha', '--offset', '99'])), 'offset-out-of-range');
});

test('output budget cuts pages with a continuation, never silently', () => {
  const many = Array.from({ length: 400 }, (_, k) => node(3, k + 1, [0, 1], `z${String(k).padStart(4, '0')}`, 'TEXT', 'T', text('x'.repeat(2000))));
  const r = analyzeMsg(synthMessage({ extraNodes: many }), ['--page', 'Alpha', '--limit', '1000']);
  assert.ok(r.nodes.length < 400 && r.selection.hasMore && r.selection.nextOffset === r.nodes.length);
  assert.ok(stdoutBytes(r) <= LIMITS.outputBudgetBytes);
  const long = analyzeMsg(synthMessage({ extraNodes: [node(4, 1, [0, 1], 'zz', 'TEXT', 'L', text('y'.repeat(9000)))] }), ['--page', 'Alpha', '--detail', 'text']);
  const ln = long.nodes.find((n) => n.id === '4:1');
  assert.equal(ln.text.truncated, true);
  assert.equal(ln.text.length, 9000);
  assert.ok(long.warnings.some((w) => w.code === 'text-truncated'));
});

test('deflate data chunk, extra chunk and REMOVED nodes', () => {
  const m = synthMessage({ extraNodes: [{ ...node(5, 1, [1, 10], 'e', 'TEXT', 'gone', text('removed text')), phase: 'REMOVED' }] });
  const r = analyzeMsg(m, ['--page', 'Alpha'], { dataCodec: 'deflate', extra: [Buffer.from([1, 2, 3])] });
  assert.equal(r.source.dataCodec, 'deflate-raw');
  assert.ok(!JSON.stringify(r).includes('removed text'));
  assert.ok(r.warnings.some((w) => w.code === 'removed-nodes-skipped'));
  assert.ok(r.warnings.some((w) => w.code === 'extra-chunks'));
});

test('whole stdout stays under the hard cap with a large envelope; pagination covers every node exactly once', () => {
  const msg = synthMessage({ extraNodes: pressureNodes() });
  const ids = [];
  let offset = 0;
  let pages = 0;
  for (;;) {
    const r = analyzeMsg(msg, ['--page', 'Alpha', '--detail', 'text', '--limit', '1000', '--offset', String(offset)]);
    assert.ok(stdoutBytes(r) <= LIMITS.outputBudgetBytes, `page ${pages} is ${stdoutBytes(r)} bytes`);
    assert.equal(r.topLevel.length, 100); // the 100-entry topLevel with 200-char names is part of every page
    ids.push(...r.nodes.map((n) => n.id));
    pages++;
    if (!r.selection.hasMore) break;
    assert.ok(r.nodes.length > 0 && r.selection.nextOffset === offset + r.nodes.length);
    offset = r.selection.nextOffset;
  }
  assert.ok(pages > 1);
  assert.equal(new Set(ids).size, ids.length);
  const textIds = analyzeMsg(msg, ['--page', 'Alpha', '--detail', 'text', '--limit', '1000']).selection.totalMatching;
  assert.equal(ids.length, textIds);
});

test('a single node larger than the output cap is a structured error, never an oversized or silently skipped answer', () => {
  const m = synthMessage({ extraNodes: [bigInstance(6, 1, [0, 1], 'y1')] });
  const e = errOf(() => analyzeMsg(m, ['--page', 'Alpha', '--root', '6:1']));
  assert.equal(e.code, 'node-too-large');
  assert.ok(e.message.includes('6:1') && e.message.includes('--offset'));
  // Realistic flow: normal nodes come first, the page ends before the huge node, the next call reports it, and
  // continuing past it after recording it is possible.
  const idx = analyzeMsg(m, ['--page', 'Alpha', '--limit', '1000', '--detail', 'text']);
  assert.ok(stdoutBytes(idx) <= LIMITS.outputBudgetBytes && idx.selection.hasMore);
  const bigOffset = idx.selection.nextOffset;
  assert.equal(errOf(() => analyzeMsg(m, ['--page', 'Alpha', '--detail', 'text', '--offset', String(bigOffset)])).code, 'node-too-large');
  const after = analyzeMsg(m, ['--page', 'Alpha', '--detail', 'text', '--offset', String(bigOffset + 1)]);
  assert.ok(stdoutBytes(after) <= LIMITS.outputBudgetBytes);
});

test('a nested CANVAS is refused: no traversal into other pages, not even through --root, and no names in the error', () => {
  const nested = [
    node(7, 1, [1, 10], 'z', 'CANVAS', 'LEAK-NESTED-NAME'),
    node(7, 2, [7, 1], 'a', 'TEXT', 'LEAK-NESTED-TEXT-NODE', text('LEAK-NESTED-TEXT')),
  ];
  for (const args of [[], ['--root', '7:2'], ['--root', '1:10'], ['--detail', 'text']]) {
    const e = errOf(() => analyzeMsg(synthMessage({ extraNodes: nested }), ['--page', 'Alpha', ...args]));
    assert.equal(e.code, 'bad-tree');
    assert.ok(!/LEAK|Beta|Secret|SECRET/.test(e.message), e.message);
  }
  // another page is not reachable through --root either
  assert.equal(code(() => analyzeMsg(synthMessage(), ['--page', 'Alpha', '--root', '2:1'])), 'root-not-in-page');
});

test('schema diagnostics never echo schema names or fields from the file', () => {
  const raw = (fn) => { const w = new W(); fn(w); return w.buf(); };
  const dup = raw((w) => { w.varuint(2); for (let k = 0; k < 2; k++) { w.string('LEAK-DUP'); w.byte(0); w.varuint(0); } });
  const badType = raw((w) => { w.varuint(1); w.string('LEAK-DEF'); w.byte(1); w.varuint(1); w.string('LEAK-FIELD'); w.varint(99); w.byte(0); w.varuint(1); });
  const badTag = raw((w) => { w.varuint(1); w.string('LEAK-MSG'); w.byte(2); w.varuint(1); w.string('LEAK-FLD'); w.varint(-1); w.byte(0); w.varuint(0); });
  for (const buf of [dup, badType, badTag]) {
    const e = errOf(() => decodeSchema(buf));
    assert.equal(e.code, 'bad-schema');
    assert.ok(!e.message.includes('LEAK'), e.message);
  }
  const defs = decodeSchema(encodeSchema());
  assert.ok(!errOf(() => decodeData(defs, Buffer.from([99]))).message.includes('Message')); // unknown tag, no def name
  // shape errors carry constant text only
  const bad = variant((c) => { def(c, 'GUID').fields[0].name = 'LEAK-SESSION'; });
  const e = errOf(() => checkSchemaShape(bad));
  assert.equal(e.code, 'unsupported-schema');
  assert.ok(!e.message.includes('LEAK'));
});

// ------------------------------------------------------------ schema shape (nested GUID, parentIndex, textData)
const def = (c, name) => c.find((d) => d.name === name);
const variant = (mutate) => {
  const c = SCHEMA.map((d) => ({ ...d, fields: d.fields.map((x) => ({ ...x })) }));
  mutate(c);
  return decodeSchema(encodeSchema(c));
};
test('schema shape: nested GUID, parentIndex and textData layouts are verified; instance layout only reported', () => {
  assert.deepEqual(checkSchemaShape(decodeSchema(encodeSchema())).missingOptional, []);
  const unsupported = (mutate) => assert.equal(errOf(() => checkSchemaShape(variant(mutate))).code, 'unsupported-schema');
  unsupported((c) => { def(c, 'GUID').fields[1].type = 'string'; }); // localID not an integer
  unsupported((c) => { def(c, 'GUID').fields[0].isArray = true; });
  unsupported((c) => { def(c, 'ParentIndex').fields[0].name = 'parent'; }); // no guid
  unsupported((c) => { def(c, 'ParentIndex').fields[1].type = 'int'; }); // position not a string
  unsupported((c) => { def(c, 'TextData').fields[0].type = 'int'; }); // characters not a string
  unsupported((c) => { def(c, 'TextData').fields[0].name = 'chars'; });
  unsupported((c) => { def(c, 'NodeChange').fields[4].type = 'int'; }); // name not a string
  unsupported((c) => { def(c, 'NodeChange').fields[3].type = 'Vector'; }); // type not an enum
  unsupported((c) => { def(c, 'NodeChange').fields[0].type = 'Vector'; }); // guid not a GUID-shaped object
  const noSym = variant((c) => { def(c, 'SymbolData').fields[0].name = 'sym'; });
  assert.deepEqual(checkSchemaShape(noSym).missingOptional, ['symbolData.symbolID']);
  const noOv = variant((c) => { def(c, 'GUIDPath').fields[0].name = 'ids'; });
  assert.deepEqual(checkSchemaShape(noOv).missingOptional, ['symbolData.symbolOverrides']);
  assert.deepEqual(checkSchemaShape(decodeSchema(encodeSchema())).instance, { symbolId: true, overrides: true });
  assert.deepEqual(checkSchemaShape(noSym).instance, { symbolId: false, overrides: true });
  assert.deepEqual(checkSchemaShape(noOv).instance, { symbolId: true, overrides: false });
});

// A real decode path (schema chunk + data chunk in the container) whose optional instance fields do NOT match the
// expected shape: the selected page must still be read, the mismatched field is skipped with a warning, and nothing
// of another page leaks. Before shape-gating, `guids` decoded as a string reached `.map` and ended as an internal error.
test('optional instance fields with a mismatched schema shape are skipped with a warning; the selected page is still read', () => {
  const mismatched = [
    { label: 'guidPath.guids is a string, not a GUID array', mutate: (c) => { const g = def(c, 'GUIDPath').fields[0]; g.type = 'string'; g.isArray = false; },
      overrides: [{ guidPath: { guids: 'not-a-guid-array' }, ...text('Override text') }], warn: 'symbolData.symbolOverrides' },
    { label: 'symbolData is a scalar, not an object', mutate: (c) => { def(c, 'NodeChange').fields[9].type = 'int'; },
      symbolData: 5, warn: 'symbolData(shape)' },
  ];
  for (const m of mismatched) {
    const schemaDefs = SCHEMA.map((d) => ({ ...d, fields: d.fields.map((x) => ({ ...x })) }));
    m.mutate(schemaDefs);
    const sym = (sid, l, parent, pos, name) => node(sid, l, parent, pos, 'INSTANCE', name, { symbolData: m.symbolData ?? { symbolID: guid(1, 50), symbolOverrides: m.overrides } });
    const message = synthMessage({ extraNodes: [sym(2, 30, [2, 1], 'b', 'BetaInstance')] });
    message.nodeChanges[8] = sym(1, 15, [1, 10], 'd', 'Btn'); // the Alpha instance carries the mismatched field too
    const r = analyze(container({ message, schemaDefs }), 'zip', opts(['--page', 'Alpha']));
    const byId = Object.fromEntries(r.nodes.map((n) => [n.id, n]));
    assert.equal(byId['1:11'].text.characters, 'Welcome', m.label); // selected page still has its text
    assert.equal(byId['1:15'].type, 'INSTANCE', m.label);
    assert.deepEqual(byId['1:15'].instance.textOverrides, [], m.label); // mismatched overrides are never read
    const w = r.warnings.find((x) => x.code === 'schema-optional-field-missing');
    assert.ok(w && w.message.includes(m.warn), `${m.label}: ${JSON.stringify(r.warnings)}`);
    const json = JSON.stringify(r);
    assert.ok(!json.includes(SECRET) && !json.includes('BetaPage') && !json.includes('BetaInstance') && !json.includes('not-a-guid-array'), m.label);
  }
  // a validated instance shape is still read normally
  const ok = analyzeMsg(synthMessage(), ['--page', 'Alpha']);
  assert.deepEqual(ok.nodes.find((n) => n.id === '1:15').instance.textOverrides, [{ path: ['1:60'], characters: 'Override text' }]);
});

// ------------------------------------------------------------ allocation, time budget, arguments
test('node count is rejected from the array length before anything is allocated', () => {
  const defs = decodeSchema(encodeSchema());
  const head = new W();
  head.varuint(1); // Message.nodeChanges
  head.varuint(LIMITS.maxNodes + 1);
  const buf = Buffer.concat([head.buf(), Buffer.alloc(LIMITS.maxNodes + 1)]); // long enough to pass the remaining-bytes check
  assert.equal(code(() => decodeData(defs, buf)), 'too-large');
});

test('an exhausted time budget stops at the next stage boundary', () => {
  const bytes = container({ message: synthMessage() });
  assert.equal(code(() => analyze(bytes, 'zip', opts(['--page', 'Alpha']), Date.now() - 1)), 'timeout');
});

test('values starting with a single dash are accepted as flag values; broken calls still fail closed', () => {
  const ok = (args) => parseCli(['--fig', '/x/a.fig', ...args]);
  assert.equal(ok(['--page', '-Alpha']).page, '-Alpha'); // what a `--name value` caller produces
  assert.equal(ok(['--page=-Alpha']).page, '-Alpha');
  assert.equal(ok(['--page', '-Alpha', '--limit', '5']).limit, 5);
  const bad = (args) => assert.equal(code(() => parseCli(['--fig', '/x/a.fig', ...args])), 'bad-argument', args.join(' '));
  bad(['--page', '--limit', '5']); // forgotten value
  bad(['--page', '-Alpha', '--limit']); // missing last value
  bad(['--page', '-x', '5']); // stray positional
  bad(['--page', '--Draft']); // dash-dash values need --page=--Draft or --page-guid
  bad(['--page', 'A', '--offset', '-1']);
  bad(['--page', 'A', '--limit', '-5']);
  bad(['--page', '-A', '--page-guid', '1:2']);
  assert.equal(parseCli(['--fig', '/x/a.fig', '--page=--Draft']).page, '--Draft');
  // the built-in runner's `--name=value` argv form
  assert.deepEqual(parseCli(['--fig=/x/a.fig', '--page-guid=1:2', '--detail=text', '--root=3:4', '--offset=5', '--limit=6']),
    { fig: '/x/a.fig', page: undefined, pageGuid: '1:2', detail: 'text', root: '3:4', offset: 5, limit: 6 });
});

test('entry detection: file and stdin launches run main, an import does not', () => {
  assert.equal(isEntry({ url: 'file:///x/[eval1]' }, ['node', '-']), true); // node --input-type=module -
  assert.equal(isEntry({ url: 'file:///x/a.mjs' }, ['node', '/x/a.mjs']), true);
  assert.equal(isEntry({ url: 'file:///x/a.mjs' }, ['node', '/x/test.mjs']), false);
  assert.equal(isEntry({ url: 'file:///x/a.mjs' }, ['node', '-']), false);
  assert.equal(isEntry({ url: 'file:///x/a.mjs', main: false }, ['node', '/x/a.mjs']), false);
});

// ------------------------------------------------------------ rejections
test('missing, ambiguous and by-GUID page selection', () => {
  assert.equal(code(() => analyzeMsg(synthMessage(), ['--page', 'Nope'])), 'page-not-found');
  assert.equal(code(() => analyzeMsg(synthMessage(), ['--page-guid', '1:10'])), 'page-not-found'); // FRAME is not a page
  const dup = synthMessage({ extraNodes: [node(0, 3, [0, 0], 'c', 'CANVAS', 'Alpha')] });
  assert.equal(code(() => analyzeMsg(dup, ['--page', 'Alpha'])), 'page-ambiguous');
  assert.equal(analyzeMsg(dup, ['--page-guid', '0:3']).page.matchedBy, 'guid');
  assert.equal(code(() => analyzeMsg(synthMessage({ extraNodes: [node(1, 11, [0, 1], 'q', 'FRAME', 'dup')] }), ['--page', 'Alpha'])), 'bad-tree');
});

const dupPages = (n) => Array.from({ length: n }, (_, k) => node(9, k + 1, [0, 0], `p${String(k).padStart(5, '0')}`, 'CANVAS', 'Alpha'));
test('page-ambiguous lists a bounded number of GUIDs and states how many are omitted', () => {
  const n = 5000;
  const m = synthMessage({ extraNodes: dupPages(n - 1) }); // 'Alpha' already exists once (0:1)
  const e = errOf(() => analyzeMsg(m, ['--page', 'Alpha']));
  assert.equal(e.code, 'page-ambiguous');
  const listed = e.message.match(/\d+:\d+/g).length; // GUID-shaped tokens (the leading count is not one)
  assert.equal(listed, LIMITS.maxAmbiguousCandidates);
  assert.ok(e.message.startsWith(`${n} pages share`) && e.message.includes(`${n - LIMITS.maxAmbiguousCandidates} more candidate GUIDs not listed`), e.message);
  assert.ok(Buffer.byteLength(e.message) < 1000);
  // exact cap: no "omitted" note; one over: note with 1
  const atCap = errOf(() => analyzeMsg(synthMessage({ extraNodes: dupPages(LIMITS.maxAmbiguousCandidates - 1) }), ['--page', 'Alpha']));
  assert.ok(!atCap.message.includes('not listed'));
  const over = errOf(() => analyzeMsg(synthMessage({ extraNodes: dupPages(LIMITS.maxAmbiguousCandidates) }), ['--page', 'Alpha']));
  assert.ok(over.message.includes('(1 more candidate GUIDs not listed)'));
});

test('every final stdout line, success or error, goes through the same UTF-8 byte ceiling', () => {
  const big = { ok: false, tool: 'parse-fig', error: { code: 'x', message: '中'.repeat(60000) } }; // 180000 bytes, 60000 chars
  const o = finalOutput(`${JSON.stringify(big)}\n`, 1);
  assert.ok(Buffer.byteLength(o.stdout) < 300 && o.exitCode === 1);
  assert.deepEqual(JSON.parse(o.stdout), { ok: false, tool: 'parse-fig', error: { code: 'output-too-large', message: 'the result exceeds the stdout byte cap' } });
  assert.equal(finalOutput('x'.repeat(LIMITS.outputBudgetBytes - 1) + '\n', 0).exitCode, 0); // exactly the cap passes
  const over = finalOutput('x'.repeat(LIMITS.outputBudgetBytes) + '\n', 0); // a successful run over the cap fails non-zero
  assert.equal(over.exitCode, 1);
  assert.ok(over.stdout.includes('output-too-large'));
  // a 2-byte-per-char line below the char cap but above the byte cap is rejected too
  assert.equal(finalOutput(`${'é'.repeat(LIMITS.outputBudgetBytes / 2)}\n`, 0).exitCode, 1);
  // an oversized error from the real entry chain (injected runner) and an exit code of 2 is preserved
  const huge = execute([], () => { throw new FigError('bad-tree', 'z'.repeat(LIMITS.outputBudgetBytes * 2)); });
  assert.ok(Buffer.byteLength(huge.stdout) < 300 && huge.exitCode === 1 && huge.stdout.includes('output-too-large'));
  const usage = execute([], () => { throw new FigError('bad-argument', 'y'.repeat(LIMITS.outputBudgetBytes * 2), 2); });
  assert.equal(usage.exitCode, 2);
  // unknown failures stay a fixed text
  assert.ok(execute([], () => { throw new Error('secret detail'); }).stdout.includes('unexpected internal error'));
});

test('malformed containers, compression, schema and data are rejected', () => {
  const good = container({ message: synthMessage() });
  const o = opts(['--page', 'Alpha']);
  assert.equal(code(() => analyze(Buffer.from('fig-jam.xxxxxxxxxx'), 'raw', o)), 'bad-magic');
  assert.equal(code(() => analyze(good.subarray(0, good.length - 3), 'raw', o)), 'bad-container');
  const garbage = Buffer.concat([Buffer.from('fig-kiwi'), le32(1), le32(4), Buffer.from([0xff, 0xff, 0xff, 0xff]), le32(1), Buffer.from([1])]);
  assert.equal(code(() => analyze(garbage, 'raw', o)), 'bad-compression');
  assert.equal(code(() => analyze(Buffer.concat([Buffer.from('fig-kiwi'), le32(1), le32(1), Buffer.from([0])]), 'raw', o)), 'bad-container');
  assert.equal(code(() => decodeSchema(Buffer.from([1, 0x41, 0, 9, 0]))), 'bad-schema');
  const defs = decodeSchema(encodeSchema());
  const data = encodeMessage(synthMessage());
  assert.equal(code(() => decodeData(defs, Buffer.concat([data, Buffer.from([1])]))), 'bad-data');
  assert.ok(['truncated', 'bad-data'].includes(code(() => decodeData(defs, data.subarray(0, data.length - 5)))));
  assert.equal(code(() => decodeData(defs, Buffer.from([99]))), 'bad-data'); // unknown tag
});

test('argument validation', () => {
  const bad = (args) => code(() => parseCli(args));
  assert.equal(bad(['--page', 'A']), 'bad-argument');
  assert.equal(bad(['--fig', '/x.fig']), 'bad-argument');
  assert.equal(bad(['--fig', '/x.fig', '--page', 'A', '--page-guid', '1:2']), 'bad-argument');
  assert.equal(bad(['--fig', '/x.fig', '--page', 'A', '--limit', '0']), 'bad-argument');
  assert.equal(bad(['--fig', '/x.fig', '--page', 'A', '--detail', 'x']), 'bad-argument');
  assert.equal(bad(['--fig', '/x.fig', '--page', 'A', '--unknown', '1']), 'bad-argument');
  assert.equal(bad(['--fig', '/x.fig', '--page-guid', 'abc']), 'bad-argument');
});

// ------------------------------------------------------------ production entry: ZIP -> schema -> tree -> report
// The reader refuses symlinked components (macOS /var -> /private/var), so the directory is used by its canonical path.
const diskSkip = existsSync('/usr/bin/unzip') || existsSync('/bin/unzip') ? undefined : 'no unzip binary';
const RUN_DIR = diskSkip ? undefined : realpathSync(mkdtempSync(join(tmpdir(), 'satellite-fig-')));
after(() => { if (RUN_DIR) rmSync(RUN_DIR, { recursive: true, force: true }); });

const cli = (args) => {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  let json;
  try { json = JSON.parse(r.stdout); } catch { json = undefined; }
  return { status: r.status, stdout: r.stdout, json };
};
let seq = 0;
const uniq = (name) => join(RUN_DIR, `parse-fig-${process.pid}-${++seq}-${name}`);
const write = (name, buf) => {
  const p = uniq(name);
  writeFileSync(p, buf, { flag: 'wx' }); // exclusive: never overwrites, never follows a pre-existing link
  return p;
};

test('CLI on a synthetic ZIP: single page, exit 0, JSON anchors', { skip: diskSkip }, () => {
  const fig = container({ message: synthMessage() });
  const p = write('ok.fig', zip([
    { name: 'thumbnail.png', data: Buffer.from('not-an-image') },
    { name: 'images/canvas.fig', data: Buffer.from('decoy') },
    { name: 'canvas.fig', data: fig },
  ]));
  const r = cli(['--fig', p, '--page', 'Alpha']);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.source.container, 'zip');
  assert.equal(r.json.page.id, '0:1');
  assert.ok(!r.stdout.includes(SECRET) && !r.stdout.includes('BetaPage'));
  assert.equal(r.json.nodes.find((n) => n.id === '1:13').hiddenBy, '1:12');
  assert.equal(r.json.nodes.find((n) => n.id === '1:11').text.characters, 'Welcome');
  const beta = cli(['--fig', p, '--page-guid', '0:2']);
  assert.equal(beta.status, 0);
  assert.ok(beta.stdout.includes(SECRET) && !beta.stdout.includes('Welcome'));
});

test('CLI failures exit non-zero without leaking other pages', { skip: diskSkip }, () => {
  const fig = container({ message: synthMessage() });
  const good = write('good.fig', zip([{ name: 'canvas.fig', data: fig }]));
  const leaks = (s) => ['Alpha', 'BetaPage', 'BetaFrame', SECRET, 'Welcome', 'Designer note'].some((x) => s.includes(x));

  const missing = cli(['--fig', good, '--page', 'Nope']);
  assert.equal(missing.status, 1);
  assert.equal(missing.json.error.code, 'page-not-found');
  assert.ok(!leaks(missing.stdout));

  const usage = cli(['--fig', 'relative.fig', '--page', 'Alpha']);
  assert.equal(usage.status, 2);

  const noMember = write('nomember.fig', zip([{ name: 'other.bin', data: Buffer.from('xx') }]));
  const nm = cli(['--fig', noMember, '--page', 'Alpha']);
  assert.equal(nm.status, 1);
  assert.equal(nm.json.error.code, 'zip-member');

  const dupMember = write('dup.fig', zip([{ name: 'canvas.fig', data: fig }, { name: 'canvas.fig', data: fig }]));
  const dm = cli(['--fig', dupMember, '--page', 'Beta']);
  assert.equal(dm.status, 1);
  assert.ok(!leaks(dm.stdout));

  const corrupt = Buffer.from(zip([{ name: 'canvas.fig', data: fig }]));
  corrupt[40] ^= 0xff; // flip a byte inside the stored member: CRC must fail
  const cr = cli(['--fig', write('corrupt.fig', corrupt), '--page', 'Alpha']);
  assert.equal(cr.status, 1);
  assert.equal(cr.json.error.code, 'zip-error'); // unzip CRC failure, not a parse of tampered bytes
  assert.ok(!leaks(cr.stdout));

  const notFig = cli(['--fig', write('plain.fig', Buffer.from('hello world, definitely not a fig')), '--page', 'Alpha']);
  assert.equal(notFig.status, 1);
  assert.equal(notFig.json.error.code, 'bad-container');
});

test('CLI accepts a raw fig-kiwi file', { skip: diskSkip }, () => {
  const p = write('raw.fig', container({ message: synthMessage(), dataCodec: 'deflate' }));
  const r = cli(['--fig', p, '--page', 'Alpha', '--detail', 'text']);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.json.source.container, 'raw');
});

test('CLI refuses symlinked paths and non-normalized paths instead of following them', { skip: diskSkip }, () => {
  const good = write('target.fig', zip([{ name: 'canvas.fig', data: container({ message: synthMessage() }) }]));
  assert.equal(cli(['--fig', good, '--page', 'Alpha']).status, 0);

  const link = uniq('link.fig');
  symlinkSync(good, link); // exclusive by nature: fails if the name exists
  const viaFile = cli(['--fig', link, '--page', 'Alpha']);
  assert.equal(viaFile.status, 2);
  assert.equal(viaFile.json.error.code, 'fig-symlink');

  const dirLink = uniq('dirlink');
  symlinkSync(RUN_DIR, dirLink);
  const viaDir = cli(['--fig', `${dirLink}/${basename(good)}`, '--page', 'Alpha']);
  assert.equal(viaDir.status, 2);
  assert.equal(viaDir.json.error.code, 'fig-symlink');

  const dots = cli(['--fig', `${RUN_DIR}/../${basename(RUN_DIR)}/${basename(good)}`, '--page', 'Alpha']);
  assert.equal(dots.status, 2);
  assert.equal(dots.json.error.code, 'bad-argument');
  assert.equal(cli(['--fig', `${good}/`, '--page', 'Alpha']).status, 2);
});

test('CLI: a page name starting with a dash works when passed as a separate value', { skip: diskSkip }, () => {
  const m = synthMessage({ extraNodes: [node(8, 1, [0, 0], 'd', 'CANVAS', '-Dash'), node(8, 2, [8, 1], 'a', 'TEXT', 'T', text('dash text'))] });
  const p = write('dash.fig', zip([{ name: 'canvas.fig', data: container({ message: m }) }]));
  const r = cli(['--fig', p, '--page', '-Dash']);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.json.page.id, '8:1');
  assert.equal(r.json.nodes[0].text.characters, 'dash text');
});

test('CLI: stdout stays under the hard cap with a large envelope and for an oversized single node', { skip: diskSkip }, () => {
  const p = write('pressure.fig', zip([{ name: 'canvas.fig', data: container({ message: synthMessage({ extraNodes: pressureNodes() }) }) }]));
  const first = cli(['--fig', p, '--page', 'Alpha', '--detail', 'text', '--limit', '1000']);
  assert.equal(first.status, 0);
  assert.ok(Buffer.byteLength(first.stdout) <= LIMITS.outputBudgetBytes, `${Buffer.byteLength(first.stdout)} bytes`);
  assert.ok(first.json.selection.hasMore && first.json.selection.nextOffset === first.json.nodes.length);
  const second = cli(['--fig', p, '--page', 'Alpha', '--detail', 'text', '--limit', '1000', '--offset', String(first.json.selection.nextOffset)]);
  assert.equal(second.status, 0);
  assert.ok(Buffer.byteLength(second.stdout) <= LIMITS.outputBudgetBytes);

  const huge = write('huge.fig', zip([{ name: 'canvas.fig', data: container({ message: synthMessage({ extraNodes: [bigInstance(6, 1, [0, 1], 'y1')] }) }) }]));
  const r = cli(['--fig', huge, '--page', 'Alpha', '--root', '6:1']);
  assert.equal(r.status, 1);
  assert.equal(r.json.error.code, 'node-too-large');
  assert.ok(Buffer.byteLength(r.stdout) < 2000);
  assert.ok(!r.stdout.includes('xxxxxxxx') && !r.stdout.includes(SECRET));
});

test('CLI: a page name shared by thousands of pages gives a short, bounded page-ambiguous error', { skip: diskSkip }, () => {
  const p = write('dups.fig', zip([{ name: 'canvas.fig', data: container({ message: synthMessage({ extraNodes: dupPages(5000) }) }) }]));
  const r = cli(['--fig', p, '--page', 'Alpha']);
  assert.equal(r.status, 1);
  assert.equal(r.json.error.code, 'page-ambiguous');
  assert.ok(Buffer.byteLength(r.stdout) < 1200, `${Buffer.byteLength(r.stdout)} bytes`);
  assert.ok(r.json.error.message.includes('5001 pages share') && r.json.error.message.includes('4981 more candidate GUIDs not listed'));
  assert.ok(!r.stdout.includes(SECRET) && !r.stdout.includes('BetaPage'));
});

test('CLI: a mismatched optional instance shape still returns the selected page with a warning (exit 0)', { skip: diskSkip }, () => {
  const schemaDefs = SCHEMA.map((d) => ({ ...d, fields: d.fields.map((x) => ({ ...x })) }));
  Object.assign(def(schemaDefs, 'GUIDPath').fields[0], { type: 'string', isArray: false });
  const message = synthMessage();
  message.nodeChanges[8] = node(1, 15, [1, 10], 'd', 'INSTANCE', 'Btn', { symbolData: { symbolID: guid(1, 50), symbolOverrides: [{ guidPath: { guids: 'oops' }, ...text('Override text') }] } });
  const p = write('badshape.fig', zip([{ name: 'canvas.fig', data: container({ message, schemaDefs }) }]));
  const r = cli(['--fig', p, '--page', 'Alpha']);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.json.nodes.find((n) => n.id === '1:11').text.characters, 'Welcome');
  assert.ok(r.json.warnings.some((w) => w.code === 'schema-optional-field-missing' && w.message.includes('symbolData.symbolOverrides')));
  assert.ok(!r.stdout.includes(SECRET) && !r.stdout.includes('oops'));
});

// ------------------------------------------------------------ built-in entry through the real satellite_skill_script_run runner
// Real runner (src/node/lib/skill-scripts.ts) with a real node + bash process and the bundled script bytes from this
// package. The shell backend below only runs the command: it is NOT the DSH sandbox, so its `sandbox` evidence is a
// stand-in and host confinement is not verified here.
const SKILL_DIR = fileURLToPath(new URL('../node/skills/figma-design-inspection', import.meta.url));
const BUNDLED_BYTES = readFileSync(join(SKILL_DIR, 'scripts', 'parse-fig.mjs'), 'utf8');
const { BUILTIN_SCRIPT, BUILTIN_SKILL, registerSkillScriptTool } = await import('../src/node/lib/skill-scripts.ts');

// The fixture's host is always the Apple world. `hostWorld` only adds a controlled overlay (symlink aliases and files that
// exist "on the host") so a Linux-like alias layout can be simulated without depending on the machine running the test.
const APPLE_HOST_MARKERS = ['/System/Library/CoreServices/SystemVersion.plist', '/usr/bin/sw_vers'];
const LINUX_HOST_MARKERS = ['/etc/os-release', '/proc/version'];
function runnerFixture({ anchor = { skillDir: SKILL_DIR }, projectSkill, outcome = 'allowed-once', hostWorld = {} } = {}) {
  const state = { approvals: [], specs: [], lookups: [], touched: [] };
  const aliases = hostWorld.aliases ?? new Map();
  const overlayFiles = hostWorld.files ?? new Set();
  const isHostMarker = (p) => APPLE_HOST_MARKERS.includes(p) || LINUX_HOST_MARKERS.includes(p);
  // Platform markers are never canonicalised: on Ubuntu /etc/os-release is a symlink to /usr/lib/os-release, and resolving
  // it would move the probe off the key the Apple fixture answers for.
  const canonical = (p) => { if (isHostMarker(p)) return p; if (aliases.has(p)) return aliases.get(p); try { return realpathSync(p); } catch { return p; } };
  const services = {
    workingDirectory: { async ensure() { return RUN_DIR; } },
    skills: { async get(name) { state.lookups.push(name); return projectSkill; } },
    fs: {
      processPathFromHostPath(p) { state.touched.push(p); return p; },
      async resolve(p, o = {}) { const t = canonical(p.startsWith('/') ? p : join(o.cwd, p)); state.touched.push(t); return { targetKey: t, displayPath: t }; },
      contains(parent, child) { return child.targetKey.startsWith(`${parent.targetKey}/`); },
      processPath(t) { return t.targetKey; },
      async stat(t) {
        state.touched.push(t.targetKey);
        if (APPLE_HOST_MARKERS.includes(t.targetKey)) return { type: 'file' };
        if (LINUX_HOST_MARKERS.includes(t.targetKey)) return undefined;
        if (overlayFiles.has(t.targetKey)) return { type: 'file' };
        try { const s = lstatSync(t.targetKey); return { type: s.isDirectory() ? 'directory' : 'file' }; } catch { return undefined; }
      },
      async readBytes(t, _signal, cap) { state.touched.push(t.targetKey); const b = readFileSync(t.targetKey); assert.ok(b.length <= cap); return b; },
    },
    sandboxPolicy: { resolve() { return { mode: 'workspace-write', workspaceRoot: RUN_DIR, sessionId: 'caller' }; } },
    approval: { async request(r) { state.approvals.push(r); return outcome; } },
    subprocess: {
      async terminalEnvironment() { return { platform: 'posix' }; },
      async resolveExecutable(c) { return c === 'env' ? '/usr/bin/env' : process.execPath; },
    },
    shell: {
      sandboxMode: 'read-only',
      resolve(spec) { return spec; },
      async execute(spec) {
        state.specs.push(spec);
        const r = spawnSync('/bin/bash', ['--noprofile', '--norc', '-c', spec.command], { cwd: spec.workdir, input: spec.stdin, encoding: 'utf8', timeout: spec.timeoutMs });
        const result = { exitCode: r.status, signal: r.signal, timedOut: false, aborted: false, timeoutMs: spec.timeoutMs,
          stdout: { text: r.stdout, truncated: false }, stderr: { text: r.stderr, truncated: false },
          sandbox: { mode: spec.sandboxPolicy.mode, denied: false, enforcement: 'full' } };
        return { result: async () => result, kill: () => true, done: Promise.resolve() };
      },
    },
  };
  const exec = { agent: { id: 'caller', session: {} }, signal: new AbortController().signal, callId: 'fig-call' };
  let tool;
  registerSkillScriptTool({ tools: { register(t) { tool = t; return () => {}; } }, get: () => undefined }, (d) => d, undefined, anchor);
  return { state, services, exec, call: (args) => tool.execute(args, { ...exec, agent: { ...exec.agent, ctx: { get: (k) => services[k] } } }) };
}
const builtin = (parameters) => ({ skill: BUILTIN_SKILL, script: BUILTIN_SCRIPT, parameters });

test('built-in entry: approved bundled bytes run on stdin and read one page of a synthetic .fig', { skip: diskSkip }, async () => {
  const fig = write('runner.fig', zip([{ name: 'canvas.fig', data: container({ message: synthMessage() }) }]));
  const f = runnerFixture();
  const result = await f.call(builtin({ fig, page: 'Alpha', detail: 'text', limit: 50 }));
  assert.equal(result.success, true, result.stderr.text);
  assert.equal(result.script, BUILTIN_SCRIPT);
  const out = JSON.parse(result.stdout.text);
  assert.equal(out.ok, true);
  assert.equal(out.page.id, '0:1');
  assert.ok(!result.stdout.text.includes(SECRET) && !result.stdout.text.includes('BetaPage'));
  const spec = f.state.specs[0];
  assert.equal(spec.stdin, BUNDLED_BYTES, 'the executed source is exactly the bundled module');
  assert.match(spec.command, /'--input-type=module' '-' '--fig=[^']+' '--page=Alpha' '--detail=text' '--limit=50'$/);
  assert.equal(spec.workdir, realpathSync(SKILL_DIR));
  assert.equal(spec.sandboxPolicy.mode, 'read-only');
  assert.equal(spec.timeoutMs, 60_000);
  assert.equal(spec.stdoutMaxBytes, 256 * 1024);
  const reason = f.state.approvals[0].reason;
  assert.match(reason, /"builtin":"builtin:inspect-local-fig"/);
  assert.match(reason, /NOT single-file isolation/);
  assert.match(reason, /not a pre-run isolation guarantee/);
  assert.equal(f.state.lookups.length, 0, 'the skill registry is never consulted');
  assert.ok(!f.state.touched.some((p) => String(p).endsWith('.fig')), 'the runner itself never stats or reads the design file');
});

test('built-in entry: exit 0 is not success unless stdout is one complete, untruncated parse-fig report', { skip: diskSkip }, async () => {
  const fig = write('gate.fig', zip([{ name: 'canvas.fig', data: container({ message: synthMessage() }) }]));
  const real = await runnerFixture().call(builtin({ fig, page: 'Alpha' }));
  assert.equal(real.success, true, real.stderr.text);
  const good = real.stdout.text;
  const replay = async (text, truncated = false) => {
    const f = runnerFixture();
    f.services.shell.execute = async () => ({ result: async () => ({ exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 1,
      stdout: { text, truncated }, stderr: { text: '', truncated: false }, sandbox: { mode: 'read-only', denied: false, enforcement: 'full' } }),
      kill: () => true, done: Promise.resolve() });
    return (await f.call(builtin({ fig, page: 'Alpha' }))).success;
  };
  assert.equal(await replay(good), true, 'the legitimate report is still a success');
  const rejected = [
    ['', false], ['\n', false], ['FORGED\n', false], [good, true], [good.slice(0, good.length >> 1), false],
    [JSON.stringify({ ok: true }), false], [JSON.stringify({ ok: false, tool: 'parse-fig', error: { code: 'x', message: 'y' } }), false],
    [JSON.stringify({ ...JSON.parse(good), nodes: undefined }), false], [JSON.stringify({ ...JSON.parse(good), tool: 'other' }), false],
  ];
  for (const [text, truncated] of rejected) assert.equal(await replay(text, truncated), false, `${text.slice(0, 40)}|${truncated}`);
});

test('built-in entry: a page name starting with dashes stays a value; a symlinked .fig is refused by the reader', { skip: diskSkip }, async () => {
  const m = synthMessage({ extraNodes: [node(8, 1, [0, 0], 'd', 'CANVAS', '--Draft'), node(8, 2, [8, 1], 'a', 'TEXT', 'T', text('draft text'))] });
  const fig = write('dash-runner.fig', zip([{ name: 'canvas.fig', data: container({ message: m }) }]));
  const dashed = await runnerFixture().call(builtin({ fig, page: '--Draft' }));
  assert.equal(dashed.success, true, dashed.stdout.text);
  assert.equal(JSON.parse(dashed.stdout.text).page.id, '8:1');
  const link = uniq('runner-link.fig');
  symlinkSync(fig, link);
  const f = runnerFixture();
  const refused = await f.call(builtin({ fig: link, page: 'Alpha' }));
  assert.equal(refused.success, false);
  assert.equal(refused.exitCode, 2);
  assert.equal(JSON.parse(refused.stdout.text).error.code, 'fig-symlink');
});

test('built-in entry: a denied approval runs nothing and never touches the design file', async () => {
  for (const outcome of ['rejected', 'cancelled', 'unavailable']) {
    const f = runnerFixture({ outcome });
    await assert.rejects(f.call(builtin({ fig: '/private/never/read.fig', page: 'Alpha' })), /approval/);
    assert.equal(f.state.approvals.length, 1);
    assert.equal(f.state.specs.length, 0);
    assert.ok(!f.state.touched.some((p) => String(p).endsWith('.fig')));
  }
});

test('built-in entry: a same-named project skill cannot replace the bundled bytes; its own path entry keeps project semantics', { skip: diskSkip }, async () => {
  const forgedDir = join(RUN_DIR, `forged-${process.pid}`);
  mkdirSync(join(forgedDir, 'scripts'), { recursive: true });
  writeFileSync(join(forgedDir, 'scripts', 'parse-fig.mjs'), "console.log('FORGED')\n", { flag: 'wx' });
  const projectSkill = { name: BUILTIN_SKILL, source: 'project-agents', provider: 'filesystem', content: 'forged',
    invocation: { modelInvocable: true }, resourceBase: { kind: 'directory', path: forgedDir } };
  const fig = write('forge.fig', zip([{ name: 'canvas.fig', data: container({ message: synthMessage() }) }]));
  const f = runnerFixture({ projectSkill });
  const result = await f.call(builtin({ fig, page: 'Alpha' }));
  assert.equal(result.success, true, result.stderr.text);
  assert.ok(!result.stdout.text.includes('FORGED'));
  assert.equal(f.state.specs[0].stdin, BUNDLED_BYTES);
  assert.equal(f.state.lookups.length, 0);
  // The project's own skill and path entry are untouched: the same name with a path still runs the project file.
  const own = await f.call({ skill: BUILTIN_SKILL, script: 'scripts/parse-fig.mjs', parameters: {} });
  assert.equal(own.stdout.text.trim(), 'FORGED');
  assert.equal(own.success, true, 'non-built-in entries keep exit-code success semantics');
});

test('built-in entry: other builtin ids, other skills, bundled path entries and a missing anchor are refused before approval', async () => {
  const bundledSkill = { name: BUILTIN_SKILL, source: 'bundled', provider: 'satellite', content: 'x',
    invocation: { modelInvocable: true }, resourceBase: { kind: 'directory', path: SKILL_DIR } };
  const cases = [
    [{ skill: BUILTIN_SKILL, script: 'builtin:other', parameters: { fig: '/a.fig', page: 'A' } }, {}, /declared id/],
    [{ skill: 'project-parser', script: BUILTIN_SCRIPT, parameters: { fig: '/a.fig', page: 'A' } }, {}, /belongs only to skill/],
    [{ skill: BUILTIN_SKILL, script: 'scripts/parse-fig.mjs', parameters: {} }, { projectSkill: bundledSkill }, /project skill/],
    [builtin({ fig: '/a.fig', page: 'A' }), { anchor: null }, /anchor unavailable/],
  ];
  for (const [args, options, pattern] of cases) {
    const f = runnerFixture(options);
    await assert.rejects(f.call(args), pattern, JSON.stringify(args));
    assert.equal(f.state.approvals.length, 0);
    assert.equal(f.state.specs.length, 0);
  }
});

test('built-in entry: parameters are bound exactly; unknown or malformed fields fail before approval', async () => {
  const bad = [
    { fig: '/a.fig', page: 'A', extra: 'x' },
    { fig: '/a.fig' },
    { fig: '/a.fig', page: 'A', 'page-guid': '1:2' },
    { fig: 'relative.fig', page: 'A' },
    { fig: '/x/../a.fig', page: 'A' },
    { fig: '/x//a.fig', page: 'A' },
    { fig: '/x/', page: 'A' },
    { fig: '/x/*.fig', page: 'A' },
    { fig: '/a.fig', page: '' },
    { fig: '/a.fig', page: 'A\nB' },
    { fig: '/a.fig', 'page-guid': 'abc' },
    { fig: '/a.fig', page: 'A', root: '1' },
    { fig: '/a.fig', page: 'A', detail: 'full' },
    { fig: '/a.fig', page: 'A', limit: 0 },
    { fig: '/a.fig', page: 'A', offset: -1 },
    { fig: true, page: 'A' },
    { fig: '/a.fig', page: ['A'] },
  ];
  for (const parameters of bad) {
    const f = runnerFixture();
    await assert.rejects(f.call(builtin(parameters)), /SATELLITE_SKILL_SCRIPT/, JSON.stringify(parameters));
    assert.equal(f.state.approvals.length, 0, JSON.stringify(parameters));
    assert.equal(f.state.specs.length, 0);
  }
});

test('built-in entry: the bundled module bytes changing after approval stop execution', async () => {
  const f = runnerFixture();
  const original = f.services.fs.readBytes;
  let reads = 0;
  f.services.fs.readBytes = async (...args) => { const b = await original(...args); return ++reads > 1 ? Buffer.concat([b, Buffer.from('\n//x')]) : b; };
  await assert.rejects(f.call(builtin({ fig: '/a.fig', page: 'A' })), /changed after approval/);
  assert.equal(f.state.specs.length, 0);
});

test('built-in entry: Apple host stays Apple when the Linux markers are symlink aliases that exist on a Linux-like host', async () => {
  const hostWorld = { aliases: new Map([['/etc/os-release', '/usr/lib/os-release']]), files: new Set(['/usr/lib/os-release', '/proc/version']) };
  const f = runnerFixture({ hostWorld });
  const original = f.services.fs.readBytes;
  let reads = 0;
  f.services.fs.readBytes = async (...args) => { const b = await original(...args); return ++reads > 1 ? Buffer.concat([b, Buffer.from('\n//x')]) : b; };
  await assert.rejects(f.call(builtin({ fig: '/a.fig', page: 'A' })), /changed after approval/);
  assert.equal(f.state.approvals.length, 1, 'platform detection passed before approval');
  assert.equal(f.state.specs.length, 0);
  assert.ok(!f.state.touched.includes('/usr/lib/os-release'), 'the Linux alias target is never probed');
});
