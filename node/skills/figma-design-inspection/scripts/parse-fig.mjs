#!/usr/bin/env node
// Read-only, single-page extractor for a local Figma .fig file.
//
// Pipeline: ZIP member `canvas.fig` (fixed unzip argv, never extracted to disk) -> fig-kiwi container
// -> schema (raw deflate / zstd) -> kiwi data (zstd / raw deflate) -> node tree -> ONE selected page
// -> bounded, paginated JSON on stdout.
//
// It never evaluates parsed content, never opens images, never touches the network, never lists
// directories and never writes files. Other pages' names and texts are decoded in memory only to
// resolve the tree and are never printed.
//
// Self-contained ES module (only node:* built-ins plus /usr/bin/unzip), so it runs both as a file
// (`node parse-fig.mjs --fig ...`) and from stdin (`node --input-type=module - --fig=...`), which is how
// Satellite's `satellite_skill_script_run` entry `builtin:inspect-local-fig` executes the approved bytes.
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { isAbsolute, normalize } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import * as zlib from 'node:zlib';

export const LIMITS = Object.freeze({
  maxFigFileBytes: 2 * 1024 ** 3, // .fig (ZIP) file on disk
  maxMemberBytes: 256 * 1024 ** 2, // canvas.fig bytes taken from the ZIP
  maxSchemaBytes: 16 * 1024 ** 2,
  maxDataBytes: 512 * 1024 ** 2,
  maxChunks: 16,
  maxSchemaDefs: 20000,
  maxNodes: 3_000_000, // checked on the array length BEFORE the node array is allocated
  maxDepth: 64, // decoder struct nesting
  maxTextChars: 8000,
  maxNameChars: 200,
  maxTypeChars: 64,
  maxFigPathChars: 4096,
  maxOverridesPerInstance: 200,
  maxTopLevel: 100,
  maxAmbiguousCandidates: 20, // GUIDs listed in a page-ambiguous error; the rest is only counted
  outputBudgetBytes: 160_000, // hard UTF-8 byte cap of the WHOLE stdout, success or error (envelope, topLevel, warnings, nodes, ancestors, newline); the tool cap is 256 KiB
  defaultLimit: 200,
  maxLimit: 1000,
  unzipTimeoutMs: 30_000, // per unzip call, further capped by the remaining total budget
  totalBudgetMs: 45_000, // checked between stages and in the decode loop; NOT a hard bound (see references/local-fig-reader.md)
});

const MEMBER = 'canvas.fig';
const SCREEN_LIKE = new Set(['FRAME', 'COMPONENT', 'COMPONENT_SET', 'SECTION', 'INSTANCE', 'SYMBOL']);

export class FigError extends Error {
  constructor(code, message, exitCode = 1) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
  }
}
const fail = (code, message, exitCode) => {
  throw new FigError(code, message, exitCode);
};

// ---------------------------------------------------------------- kiwi primitives
const utf8 = new TextDecoder('utf-8', { fatal: true });
const floatView = new DataView(new ArrayBuffer(4));

export class Reader {
  constructor(buf) {
    this.b = buf;
    this.i = 0;
  }
  get remaining() {
    return this.b.length - this.i;
  }
  byte() {
    if (this.i >= this.b.length) fail('truncated', 'data ended inside a value');
    return this.b[this.i++];
  }
  varuint() {
    let v = 0;
    for (let s = 0; s < 35; s += 7) {
      const c = this.byte();
      v |= (c & 127) << s;
      if (!(c & 128)) return v >>> 0;
    }
    return fail('bad-varint', 'varuint longer than 5 bytes');
  }
  varint() {
    const v = this.varuint();
    return v & 1 ? ~(v >>> 1) : v >>> 1;
  }
  varuint64() {
    let v = 0n;
    for (let n = 0, s = 0n; n < 10; n++, s += 7n) {
      const c = this.byte();
      v |= BigInt(c & 127) << s;
      if (!(c & 128)) return v & 0xffffffffffffffffn;
    }
    return fail('bad-varint', 'varuint64 longer than 10 bytes');
  }
  varint64() {
    const v = this.varuint64();
    return v & 1n ? ~(v >> 1n) : v >> 1n;
  }
  float() {
    const first = this.byte();
    if (first === 0) return 0;
    if (this.i + 3 > this.b.length) fail('truncated', 'data ended inside a float');
    let bits = first | (this.b[this.i] << 8) | (this.b[this.i + 1] << 16) | (this.b[this.i + 2] << 24);
    this.i += 3;
    bits = (bits << 23) | (bits >>> 9);
    floatView.setInt32(0, bits);
    return floatView.getFloat32(0);
  }
  string(keep = true) {
    const end = this.b.indexOf(0, this.i);
    if (end < 0) fail('truncated', 'unterminated string');
    let s;
    if (keep) {
      try {
        s = utf8.decode(this.b.subarray(this.i, end));
      } catch {
        fail('bad-utf8', 'string is not valid UTF-8');
      }
    }
    this.i = end + 1;
    return s;
  }
}

// ---------------------------------------------------------------- container
export function parseContainer(buf) {
  if (buf.length < 12 || buf.toString('latin1', 0, 8) !== 'fig-kiwi') {
    fail('bad-magic', 'canvas data does not start with the fig-kiwi magic');
  }
  const version = buf.readUInt32LE(8);
  const chunks = [];
  let off = 12;
  while (off < buf.length) {
    if (off + 4 > buf.length) fail('bad-container', 'truncated chunk length');
    const size = buf.readUInt32LE(off);
    off += 4;
    if (size > buf.length - off) fail('bad-container', 'chunk length exceeds the container');
    chunks.push(buf.subarray(off, off + size));
    off += size;
    if (chunks.length > LIMITS.maxChunks) fail('bad-container', 'too many chunks');
  }
  if (chunks.length < 2) fail('bad-container', 'expected a schema chunk and a data chunk');
  return { version, chunks };
}

export function decompressChunk(chunk, maxBytes, label) {
  const isZstd = chunk.length >= 4 && chunk.readUInt32LE(0) === 0xfd2fb528;
  try {
    if (isZstd) {
      if (typeof zlib.zstdDecompressSync !== 'function') {
        fail('zstd-unsupported', `this Node (${process.version}) has no zlib zstd support; need Node 22.15+/24`);
      }
      return { buf: zlib.zstdDecompressSync(chunk, { maxOutputLength: maxBytes }), codec: 'zstd' };
    }
    return { buf: zlib.inflateRawSync(chunk, { maxOutputLength: maxBytes }), codec: 'deflate-raw' };
  } catch (e) {
    if (e instanceof FigError) throw e;
    if (e && e.code === 'ERR_BUFFER_TOO_LARGE') fail('too-large', `${label} chunk inflates beyond ${maxBytes} bytes`);
    return fail('bad-compression', `${label} chunk is not valid ${isZstd ? 'zstd' : 'raw deflate'} data`);
  }
}

// ---------------------------------------------------------------- schema
export function decodeSchema(buf) {
  const r = new Reader(buf);
  const count = r.varuint();
  if (count < 1 || count > LIMITS.maxSchemaDefs) fail('bad-schema', 'implausible definition count');
  const defs = [];
  for (let d = 0; d < count; d++) {
    const name = r.string();
    const kindByte = r.byte();
    if (kindByte > 2) fail('bad-schema', `unknown definition kind ${kindByte}`);
    const kind = ['enum', 'struct', 'message'][kindByte];
    const nFields = r.varuint();
    if (nFields > r.remaining) fail('bad-schema', 'field count exceeds schema size');
    const fields = [];
    for (let k = 0; k < nFields; k++) {
      const fname = r.string();
      const type = r.varint();
      const arrayByte = r.byte();
      if (arrayByte > 1) fail('bad-schema', 'array flag is not 0/1');
      const value = r.varuint();
      fields.push({ name: fname, type, isArray: arrayByte === 1, value });
    }
    defs.push({ name, kind, fields });
  }
  if (r.remaining !== 0) fail('bad-schema', 'trailing bytes after schema');
  const names = new Set();
  // Diagnostics name definitions by index only: schema names/fields come from the file and are never echoed.
  for (const [di, def] of defs.entries()) {
    if (names.has(def.name)) fail('bad-schema', `definition #${di} repeats an earlier definition name`);
    names.add(def.name);
    if (def.kind === 'enum') {
      def.valueToName = new Map(def.fields.map((f) => [f.value, f.name]));
      continue;
    }
    for (const [fi, f] of def.fields.entries()) {
      if (f.type < -8 || f.type >= defs.length) fail('bad-schema', `definition #${di} field #${fi} has an invalid type`);
      if (f.type >= 0 && !f.isArray && defs[f.type] === undefined) fail('bad-schema', 'dangling type');
    }
    if (def.kind === 'message') {
      def.byTag = new Map();
      for (const f of def.fields) {
        if (f.value === 0 || def.byTag.has(f.value)) fail('bad-schema', `definition #${di} has a bad or duplicate tag`);
        def.byTag.set(f.value, f);
      }
    }
  }
  return defs;
}

// ---------------------------------------------------------------- data decoding with retention spec
// spec: undefined/false = consume and drop; true = keep all; object = keep the named fields only.
const GUID_SPEC = true;
// The optional instance parts (symbolData.symbolID / symbolData.symbolOverrides) are retained ONLY when the schema
// shape check validated them (`instance` flags from checkSchemaShape); an unvalidated part is consumed and dropped,
// so nothing downstream ever sees a value of an unexpected shape.
export const NO_INSTANCE = Object.freeze({ symbolId: false, overrides: false });
export function nodeSpec(instance) {
  const symbolData = {};
  if (instance.symbolId) symbolData.symbolID = true;
  if (instance.overrides) symbolData.symbolOverrides = { guidPath: true, textData: { characters: true } };
  return {
    guid: GUID_SPEC,
    phase: true,
    parentIndex: true,
    type: true,
    name: true,
    visible: true,
    opacity: true,
    textData: { characters: true },
    ...(Object.keys(symbolData).length > 0 ? { symbolData } : {}),
  };
}
const REQUIRED_NODE_FIELDS = ['guid', 'parentIndex', 'type', 'name', 'textData'];
const OPTIONAL_NODE_FIELDS = ['phase', 'visible', 'opacity', 'symbolData'];

// Structural check of the schema pieces the report depends on. Messages are constants: the schema's own names are
// never echoed. Only the layouts the script reads are checked (GUID, parentIndex, textData, type, name); the
// instance layout (symbolData) is checked for presence/shape only and was NOT verified against a real Figma file.
const INT_TYPES = [-3, -4]; // int, uint
export function checkSchemaShape(defs) {
  const byName = new Map(defs.map((d) => [d.name, d]));
  const root = byName.get('Message');
  if (!root || root.kind !== 'message') fail('unsupported-schema', 'schema has no Message root');
  const field = (def, name) => (def && def.kind !== 'enum' ? def.fields.find((f) => f.name === name) : undefined);
  const objDef = (f) => (f && !f.isArray && f.type >= 0 && defs[f.type].kind !== 'enum' ? defs[f.type] : undefined);
  const scalar = (f, types) => f !== undefined && !f.isArray && types.includes(f.type);
  const isGuid = (def) => def !== undefined && scalar(field(def, 'sessionID'), INT_TYPES) && scalar(field(def, 'localID'), INT_TYPES);

  const nc = field(root, 'nodeChanges');
  if (!nc || !nc.isArray || nc.type < 0) fail('unsupported-schema', 'Message.nodeChanges is missing or not an object array');
  const nodeDef = defs[nc.type];
  if (nodeDef.kind === 'enum') fail('unsupported-schema', 'NodeChange is not a struct/message');
  const have = new Set(nodeDef.fields.map((f) => f.name));
  for (const n of REQUIRED_NODE_FIELDS) {
    if (!have.has(n)) fail('unsupported-schema', `NodeChange.${n} is missing`);
  }
  const typeField = field(nodeDef, 'type');
  if (typeField.isArray || typeField.type < 0 || defs[typeField.type].kind !== 'enum') fail('unsupported-schema', 'NodeChange.type is not an enum');
  if (!scalar(field(nodeDef, 'name'), [-6])) fail('unsupported-schema', 'NodeChange.name is not a string');
  if (!isGuid(objDef(field(nodeDef, 'guid')))) fail('unsupported-schema', 'NodeChange.guid is not a {sessionID, localID} integer object');
  const parent = objDef(field(nodeDef, 'parentIndex'));
  if (!parent || !isGuid(objDef(field(parent, 'guid'))) || !scalar(field(parent, 'position'), [-6])) {
    fail('unsupported-schema', 'NodeChange.parentIndex is not a {guid, position:string} object');
  }
  const textData = objDef(field(nodeDef, 'textData'));
  if (!textData || !scalar(field(textData, 'characters'), [-6])) fail('unsupported-schema', 'NodeChange.textData has no string characters field');

  const degraded = OPTIONAL_NODE_FIELDS.filter((n) => !have.has(n));
  const instance = { symbolId: false, overrides: false }; // parts of symbolData whose shape was validated
  if (have.has('symbolData')) {
    const sd = objDef(field(nodeDef, 'symbolData'));
    if (!sd) degraded.push('symbolData(shape)');
    else {
      if (isGuid(objDef(field(sd, 'symbolID')))) instance.symbolId = true;
      else degraded.push('symbolData.symbolID');
      const so = field(sd, 'symbolOverrides');
      const ov = so && so.isArray && so.type >= 0 && defs[so.type].kind !== 'enum' ? defs[so.type] : undefined;
      const path = ov && objDef(field(ov, 'guidPath'));
      const pg = path && field(path, 'guids');
      const pgOk = pg && pg.isArray && pg.type >= 0 && isGuid(defs[pg.type].kind !== 'enum' ? defs[pg.type] : undefined);
      const od = ov && objDef(field(ov, 'textData'));
      if (pgOk && od && scalar(field(od, 'characters'), [-6])) instance.overrides = true;
      else degraded.push('symbolData.symbolOverrides');
    }
  }
  return { missingOptional: degraded, instance };
}

export function decodeData(defs, buf, deadline = Date.now() + LIMITS.totalBudgetMs, instance = NO_INSTANCE) {
  const rootSpec = { nodeChanges: nodeSpec(instance) };
  const root = defs.find((d) => d.name === 'Message');
  const stats = { unknownEnum: 0 };
  let tick = 0;

  const one = (r, type, spec, depth) => {
    const keep = spec !== undefined && spec !== false;
    switch (type) {
      case -1:
        return keep ? r.byte() !== 0 : (r.byte(), undefined);
      case -2:
        return keep ? r.byte() : (r.byte(), undefined);
      case -3:
        return keep ? r.varint() : (r.varint(), undefined);
      case -4:
        return keep ? r.varuint() : (r.varuint(), undefined);
      case -5:
        return keep ? r.float() : (r.float(), undefined);
      case -6:
        return r.string(keep);
      case -7:
        return keep ? r.varint64().toString() : (r.varint64(), undefined);
      case -8:
        return keep ? r.varuint64().toString() : (r.varuint64(), undefined);
      default:
    }
    const def = defs[type];
    if (def.kind === 'enum') {
      const v = r.varuint();
      const name = def.valueToName.get(v);
      if (name === undefined) stats.unknownEnum++;
      return keep ? (name ?? `UNKNOWN_${v}`) : undefined;
    }
    if (depth > LIMITS.maxDepth) fail('too-deep', 'value nesting exceeds the decoder limit');
    const obj = keep ? {} : undefined;
    const child = (f) => (spec === true ? true : keep ? spec[f.name] : undefined);
    if (def.kind === 'struct') {
      for (const f of def.fields) {
        const cs = child(f);
        const v = field(r, f, cs, depth + 1);
        if (cs !== undefined && cs !== false) obj[f.name] = v;
      }
      return obj;
    }
    for (;;) {
      const tag = r.varuint();
      if (tag === 0) return obj;
      const f = def.byTag.get(tag);
      if (!f) fail('bad-data', `unknown field tag ${tag} in definition #${type}`);
      const cs = child(f);
      const v = field(r, f, cs, depth + 1);
      if (cs !== undefined && cs !== false) obj[f.name] = v;
    }
  };

  const field = (r, f, spec, depth) => {
    const keep = spec !== undefined && spec !== false;
    if (!f.isArray) return one(r, f.type, spec, depth);
    const n = r.varuint();
    if (n > r.remaining) fail('bad-data', 'array length exceeds the remaining data');
    if (keep && f.type !== -2 && n > LIMITS.maxNodes) fail('too-large', 'too many array items'); // before allocating
    if (f.type === -2) {
      const out = keep ? Buffer.from(r.b.subarray(r.i, r.i + n)) : undefined;
      r.i += n;
      return out;
    }
    const out = keep ? new Array(n) : undefined;
    for (let k = 0; k < n; k++) {
      if ((++tick & 1023) === 0 && Date.now() > deadline) fail('timeout', 'time budget exceeded while decoding');
      const v = one(r, f.type, spec, depth);
      if (keep) out[k] = v;
    }
    return out;
  };

  const r = new Reader(buf);
  const message = one(r, defs.indexOf(root), rootSpec, 0);
  if (r.remaining !== 0) fail('bad-data', 'trailing bytes after the root message');
  return { message, stats };
}

// ---------------------------------------------------------------- ZIP member (fixed argv, no extraction)
function findUnzip() {
  for (const p of ['/usr/bin/unzip', '/bin/unzip']) if (existsSync(p)) return p;
  return fail('no-unzip', 'no unzip binary at /usr/bin/unzip or /bin/unzip');
}

const checkDeadline = (deadline, stage) => {
  if (Date.now() > deadline) fail('timeout', `time budget exceeded before ${stage}`);
};

// The .fig path must be an exact, normalized absolute path with NO symlink component: a symlink (or an alias such as
// macOS /var, /tmp, /etc -> /private/...) could otherwise turn an approved path into a read of another location.
// Every component is lstat'ed (metadata only, no directory listing) and nothing is followed.
function plainFigStat(figPath) {
  if (!isAbsolute(figPath)) fail('bad-argument', '--fig must be an absolute path', 2);
  if (figPath.length > LIMITS.maxFigPathChars) fail('bad-argument', '--fig path is too long', 2);
  if (/[*?[\]\0\n]/.test(figPath)) fail('bad-argument', '--fig must not contain wildcard, NUL or newline characters', 2);
  if (normalize(figPath) !== figPath || figPath.endsWith('/')) {
    fail('bad-argument', '--fig must be a normalized exact path (no ".", "..", repeated or trailing separators)', 2);
  }
  let cur = '';
  let st;
  for (const part of figPath.split('/').slice(1)) {
    cur += `/${part}`;
    try {
      st = lstatSync(cur);
    } catch {
      return fail('fig-unreadable', 'the .fig file does not exist or cannot be read');
    }
    if (st.isSymbolicLink()) {
      fail('fig-symlink', 'a component of the --fig path is a symlink or system alias (e.g. macOS /var, /tmp, /etc point into /private); pass the exact real path without symlinks', 2);
    }
  }
  if (!st.isFile()) fail('fig-unreadable', 'the .fig path is not a regular file');
  return st;
}

export function readFigBytes(figPath, deadline = Date.now() + LIMITS.totalBudgetMs) {
  const st = plainFigStat(figPath);
  const real = figPath;
  if (st.size > LIMITS.maxFigFileBytes) fail('too-large', 'the .fig file exceeds the size limit');
  const head = Buffer.alloc(8);
  const fd = openSync(real, 'r');
  try {
    readSync(fd, head, 0, 8, 0);
  } finally {
    closeSync(fd);
  }
  if (head.toString('latin1') === 'fig-kiwi') {
    if (st.size > LIMITS.maxMemberBytes) fail('too-large', 'raw fig-kiwi file exceeds the size limit');
    return { bytes: readFileSync(real), container: 'raw' };
  }
  if (head.readUInt32LE(0) !== 0x04034b50) fail('bad-container', 'file is neither a ZIP archive nor raw fig-kiwi');
  const unzip = findUnzip();
  const env = { PATH: '/usr/bin:/bin', LC_ALL: 'C' }; // no UNZIP/UNZIPOPT injection
  const run = (args, maxBuffer) => {
    const left = deadline - Date.now();
    if (left <= 0) fail('timeout', 'time budget exhausted before unzip');
    try {
      return execFileSync(unzip, args, {
        env,
        maxBuffer,
        timeout: Math.min(LIMITS.unzipTimeoutMs, left),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      if (e && e.code === 'ENOBUFS') fail('too-large', `${MEMBER} exceeds the member size limit`);
      if (e && (e.code === 'ETIMEDOUT' || e.signal === 'SIGTERM')) fail('timeout', 'unzip timed out');
      if (e && e.status === 11) fail('zip-member', `ZIP has no ${MEMBER} member`);
      return fail('zip-error', `unzip failed (exit ${e && e.status}) reading ${MEMBER}`);
    }
  };
  const names = run(['-Z1', real, MEMBER], 1024 * 1024)
    .toString('utf8')
    .split('\n')
    .filter(Boolean);
  if (names.length !== 1 || names[0] !== MEMBER) fail('zip-member', `ZIP must contain exactly one ${MEMBER} member`);
  return { bytes: run(['-p', real, MEMBER], LIMITS.maxMemberBytes), container: 'zip' };
}

// ---------------------------------------------------------------- tree + report
const guidOf = (g) =>
  g && Number.isSafeInteger(g.sessionID) && Number.isSafeInteger(g.localID) ? `${g.sessionID}:${g.localID}` : null;
const GUID_RE = /^\d+:\d+$/;
const clip = (s, max) => (s.length > max ? [...s].slice(0, max).join('') : s);

function normalizeNodes(message, instance) {
  const list = message.nodeChanges ?? [];
  const nodes = new Map();
  let removed = 0;
  let index = 0;
  for (const nc of list) {
    const id = guidOf(nc.guid);
    if (!id) fail('bad-tree', 'a node has no valid GUID');
    if (nodes.has(id)) fail('bad-tree', `duplicate node GUID ${id}; refusing to guess`);
    if (nc.phase === 'REMOVED') {
      removed++;
      nodes.set(id, { id, removed: true });
      continue;
    }
    const overrides = [];
    // Only parts whose schema shape was validated (and therefore retained by the decoder) are read.
    const so = instance.overrides ? nc.symbolData?.symbolOverrides : undefined;
    if (Array.isArray(so)) {
      for (const o of so) {
        const ch = o?.textData?.characters;
        const path = o?.guidPath?.guids?.map(guidOf);
        if (typeof ch === 'string' && path && path.every(Boolean)) overrides.push({ path, characters: ch });
      }
    }
    nodes.set(id, {
      id,
      index: index++,
      parent: guidOf(nc.parentIndex?.guid),
      position: typeof nc.parentIndex?.position === 'string' ? nc.parentIndex.position : '',
      type: typeof nc.type === 'string' ? clip(nc.type, LIMITS.maxTypeChars) : 'UNKNOWN',
      name: typeof nc.name === 'string' ? nc.name : '',
      visible: nc.visible !== false,
      opacity: nc.opacity,
      characters: typeof nc.textData?.characters === 'string' ? nc.textData.characters : undefined,
      symbolId: instance.symbolId ? guidOf(nc.symbolData?.symbolID) : null,
      overrides,
    });
  }
  return { nodes, removed };
}

function selectPage(nodes, { page, pageGuid }) {
  const pages = [...nodes.values()].filter((n) => !n.removed && n.type === 'CANVAS');
  if (pageGuid !== undefined) {
    const hit = pages.find((n) => n.id === pageGuid);
    if (!hit) fail('page-not-found', `no page with GUID ${pageGuid} (file has ${pages.length} pages)`);
    return { node: hit, matchedBy: 'guid' };
  }
  const hits = pages.filter((n) => n.name === page);
  if (hits.length === 0) fail('page-not-found', `no page named exactly the requested name (file has ${pages.length} pages)`);
  if (hits.length > 1) {
    const listed = hits.slice(0, LIMITS.maxAmbiguousCandidates).map((h) => h.id);
    const omitted = hits.length - listed.length;
    fail(
      'page-ambiguous',
      `${hits.length} pages share the requested name; rerun with --page-guid, one of: ${listed.join(', ')}${omitted > 0 ? ` (${omitted} more candidate GUIDs not listed)` : ''}`,
    );
  }
  return { node: hits[0], matchedBy: 'name' };
}

export function buildReport(message, stats, opts, meta) {
  const { nodes, removed } = normalizeNodes(message, meta.instance ?? NO_INSTANCE);
  const { node: pageNode, matchedBy } = selectPage(nodes, opts);
  const warnings = new Map();
  const warn = (code, count, text) => {
    if (count > 0) warnings.set(code, { code, count, message: text });
  };

  const children = new Map();
  for (const n of nodes.values()) {
    if (n.removed || n.parent === null) continue;
    if (!children.has(n.parent)) children.set(n.parent, []);
    children.get(n.parent).push(n);
  }
  for (const list of children.values()) {
    list.sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : a.index - b.index));
  }

  // Pre-order walk of the selected page only.
  const info = new Map();
  const order = [];
  const top = [];
  const stack = [];
  const push = (n, parentId, depth, parentHiddenBy, topIdx) => {
    const hiddenBy = parentHiddenBy ?? (n.visible === false ? n.id : null);
    info.set(n.id, { node: n, parentId, depth, hiddenBy, topIdx });
    order.push(n.id);
  };
  const kids = [...(children.get(pageNode.id) ?? [])];
  for (let k = kids.length - 1; k >= 0; k--) stack.push({ n: kids[k], parentId: pageNode.id, depth: 1, hb: null, top: -1 });
  while (stack.length) {
    const { n, parentId, depth, hb, top: t } = stack.pop();
    if (info.has(n.id)) fail('bad-tree', `node ${n.id} reached twice`);
    // A page must not contain pages: refusing here keeps --root, ancestors and counts from crossing into another page.
    if (n.type === 'CANVAS' || n.type === 'DOCUMENT') fail('bad-tree', 'the selected page contains a nested page/document node; refusing to traverse it');
    let topIdx = t;
    if (depth === 1) {
      topIdx = top.length;
      top.push({ node: n, count: 0 });
    }
    push(n, parentId, depth, hb, topIdx);
    top[topIdx].count++;
    const hiddenBy = info.get(n.id).hiddenBy;
    const sub = children.get(n.id) ?? [];
    for (let k = sub.length - 1; k >= 0; k--) {
      stack.push({ n: sub[k], parentId: n.id, depth: depth + 1, hb: hiddenBy, top: topIdx });
    }
  }

  // Summary over the whole selected page (independent of pagination).
  const byType = {};
  let textTotal = 0;
  let hiddenOwn = 0;
  let hiddenEffective = 0;
  let instances = 0;
  let instancesWithoutOverrides = 0;
  let looseTotal = 0;
  let looseText = 0;
  let emptyText = 0;
  for (const id of order) {
    const { node, depth, hiddenBy } = info.get(id);
    byType[node.type] = (byType[node.type] ?? 0) + 1;
    if (node.type === 'TEXT') {
      textTotal++;
      if (!node.characters) emptyText++;
    }
    if (!node.visible) hiddenOwn++;
    if (hiddenBy) hiddenEffective++;
    if (node.type === 'INSTANCE') {
      instances++;
      if (node.overrides.length === 0) instancesWithoutOverrides++;
    }
    if (depth === 1 && !SCREEN_LIKE.has(node.type)) {
      looseTotal++;
      if (node.type === 'TEXT') looseText++;
    }
  }
  warn('hidden-nodes', hiddenEffective, 'nodes are hidden themselves or through a hidden ancestor (see visible/effectiveVisible/hiddenBy); do not treat their text as shown');
  warn('instances-not-expanded', instances, 'INSTANCE nodes are reported as instances only: component-inherited text, variants and nested overrides are NOT expanded; only explicit text overrides stored on the instance are listed');
  warn('page-level-loose-nodes', looseTotal, 'direct children of the page that are not frame/section/component/instance (e.g. TEXT notes) may be design annotations, not product copy (designNoteCandidate)');
  warn('removed-nodes-skipped', removed, 'nodes with phase REMOVED are ignored');
  warn('empty-text-nodes', emptyText, 'TEXT nodes without characters');
  warn('unknown-enum-values', stats.unknownEnum, 'enum values missing from the file schema were reported as UNKNOWN_<n>');
  warn('schema-optional-field-missing', meta.missingOptional.length, `schema lacks or reshapes optional NodeChange fields (their data is not read): ${meta.missingOptional.join(', ')}`);
  warn('extra-chunks', meta.extraChunks, 'container holds chunks beyond schema+data; they were ignored');
  warn('figma-version-unverified', 1, `fig-kiwi container version ${meta.version}; the format is parsed by structure, other Figma versions are not guaranteed`);

  // Emission window.
  let rootId = null;
  if (opts.root !== undefined) {
    if (!info.has(opts.root)) fail('root-not-in-page', `node ${opts.root} is not a descendant of the selected page`);
    rootId = opts.root;
  }
  const inRoot = new Map();
  const candidates = [];
  for (const id of order) {
    const i = info.get(id);
    const inside = rootId === null || id === rootId || (i.parentId !== null && inRoot.get(i.parentId) === true);
    inRoot.set(id, inside);
    if (!inside) continue;
    if (opts.detail === 'text' && i.node.type !== 'TEXT' && i.node.type !== 'INSTANCE') continue;
    candidates.push(id);
  }
  if (opts.offset > candidates.length) fail('offset-out-of-range', `offset ${opts.offset} is beyond the ${candidates.length} matching nodes`, 2);

  const ancestorChain = (id) => {
    const chain = [];
    for (let p = info.get(id).parentId; p !== pageNode.id && p !== null; p = info.get(p).parentId) chain.push(p);
    return chain.reverse();
  };
  const ancestorEntry = (id) => {
    const n = info.get(id).node;
    const e = { type: n.type, name: clip(n.name, LIMITS.maxNameChars), visible: n.visible };
    if (n.name.length > LIMITS.maxNameChars) e.nameTruncated = true;
    return e;
  };

  const topLevel = top.slice(0, LIMITS.maxTopLevel).map((t) => {
    const n = t.node;
    return {
      id: n.id,
      type: n.type,
      name: clip(n.name, LIMITS.maxNameChars),
      visible: n.visible,
      nodeCount: t.count,
      ...(SCREEN_LIKE.has(n.type) ? {} : { pageLevelLoose: true }),
    };
  });
  const TEXT_TRUNC_MSG = `texts longer than ${LIMITS.maxTextChars} characters are clipped in this response (text.truncated, text.length give the real size)`;
  const assemble = (out, ancestors, returned, next) => ({
    ok: true,
    tool: 'parse-fig',
    schemaVersion: 1,
    source: {
      fig: opts.fig,
      container: meta.container,
      member: meta.container === 'zip' ? MEMBER : null,
      figKiwiVersion: meta.version,
      schemaCodec: meta.schemaCodec,
      dataCodec: meta.dataCodec,
    },
    page: { id: pageNode.id, name: clip(pageNode.name, LIMITS.maxNameChars), matchedBy, visible: pageNode.visible },
    selection: {
      detail: opts.detail,
      root: rootId,
      offset: opts.offset,
      limit: opts.limit,
      returned,
      totalMatching: candidates.length,
      hasMore: next !== null,
      nextOffset: next,
      outputBudgetBytes: LIMITS.outputBudgetBytes,
    },
    summary: {
      nodesOnPage: order.length,
      byType,
      textNodes: textTotal,
      hiddenOwn,
      hiddenEffective,
      instances,
      instancesWithoutTextOverrides: instancesWithoutOverrides,
      pageLevelLooseNodes: looseTotal,
      pageLevelLooseText: looseText,
      topLevelCount: top.length,
    },
    topLevel,
    topLevelTruncated: top.length > topLevel.length,
    ancestors,
    nodes: out,
    warnings: [...warnings.values()],
  });

  // Byte budget for nodes + ancestors = hard cap of the whole stdout minus the worst-case size of everything else
  // (envelope, topLevel, summary, warnings incl. a possible text-truncated entry, trailing newline).
  const WORST = 999_999_999;
  warnings.set('text-truncated', { code: 'text-truncated', count: WORST, message: TEXT_TRUNC_MSG });
  const fixedBytes = Buffer.byteLength(JSON.stringify(assemble([], {}, WORST, WORST))) + 1;
  warnings.delete('text-truncated');
  const available = LIMITS.outputBudgetBytes - fixedBytes;
  if (available <= 0) fail('output-too-large', `the fixed part of the report (${fixedBytes} bytes) leaves no room under the ${LIMITS.outputBudgetBytes}-byte output cap`);
  const jsonBytes = (v) => Buffer.byteLength(JSON.stringify(v));

  const ancestors = {};
  const out = [];
  let used = 0;
  let truncatedTexts = 0;
  let next = opts.offset;
  const end = Math.min(candidates.length, opts.offset + opts.limit);
  for (; next < end; next++) {
    const id = candidates[next];
    const i = info.get(id);
    const n = i.node;
    const rec = {
      id,
      parent: i.parentId === pageNode.id ? null : i.parentId,
      depth: i.depth,
      type: n.type,
      name: clip(n.name, LIMITS.maxNameChars),
      visible: n.visible,
      effectiveVisible: i.hiddenBy === null,
    };
    if (n.name.length > LIMITS.maxNameChars) rec.nameTruncated = true;
    if (i.hiddenBy !== null) rec.hiddenBy = i.hiddenBy;
    if (n.opacity === 0) rec.opacityZero = true;
    if (i.depth === 1 && !SCREEN_LIKE.has(n.type)) {
      rec.pageLevelLoose = true;
      if (n.type === 'TEXT') rec.designNoteCandidate = true;
    }
    let textClipped = false;
    if (n.type === 'TEXT') {
      const ch = n.characters ?? '';
      rec.text = { characters: clip(ch, LIMITS.maxTextChars), length: ch.length };
      if (ch.length > LIMITS.maxTextChars) {
        rec.text.truncated = true;
        textClipped = true;
      }
    }
    if (n.type === 'INSTANCE') {
      const ov = n.overrides.slice(0, LIMITS.maxOverridesPerInstance).map((o) => ({
        path: o.path,
        characters: clip(o.characters, LIMITS.maxTextChars),
        ...(o.characters.length > LIMITS.maxTextChars ? { truncated: true } : {}),
      }));
      rec.instance = {
        expanded: false,
        symbolId: n.symbolId,
        symbolNodeOnSelectedPage: n.symbolId ? info.has(n.symbolId) : null,
        textOverrides: ov,
        ...(n.overrides.length > ov.length ? { textOverridesTruncated: n.overrides.length - ov.length } : {}),
      };
    }
    const chain = ancestorChain(id);
    rec.ancestorIds = chain;
    const added = {};
    for (const a of chain) if (!(a in ancestors) && !(a in added)) added[a] = ancestorEntry(a);
    let cost = jsonBytes(rec) + 1; // + array comma
    for (const [k, v] of Object.entries(added)) cost += jsonBytes(k) + 1 + jsonBytes(v) + 1; // "k":v,
    if (used + cost > available) {
      if (out.length === 0) {
        fail(
          'node-too-large',
          `node ${id} (offset ${next}) needs ${cost} bytes but at most ${available} bytes fit in one response, so it cannot be returned whole; it is not truncated or skipped silently. Record it as unread/unverified; to continue past it only after that, rerun with --offset ${next + 1}`,
        );
      }
      break;
    }
    used += cost;
    if (textClipped) truncatedTexts++;
    Object.assign(ancestors, added);
    out.push(rec);
  }
  next = opts.offset + out.length;
  warn('text-truncated', truncatedTexts, TEXT_TRUNC_MSG);

  return assemble(out, ancestors, out.length, next < candidates.length ? next : null);
}

// ---------------------------------------------------------------- CLI
// parseArgs refuses `--page -Alpha` (value starting with a dash), which a `--name value` style caller produces for
// such a value (the built-in runner itself always passes `--name=value`). Known flags take the next token as their
// value when it starts with a single dash (and is not itself a known flag), by rewriting it to `--flag=value`;
// everything else is untouched, so a forgotten value still fails closed (`--page --limit 5`, `--page -x 5`, ...).
const FLAGS = ['fig', 'page', 'page-guid', 'detail', 'root', 'offset', 'limit'];
function joinDashValues(argv) {
  const known = new Set(FLAGS.map((n) => `--${n}`));
  const out = [];
  for (let k = 0; k < argv.length; k++) {
    const t = argv[k];
    const v = argv[k + 1];
    if (known.has(t) && typeof v === 'string' && v.startsWith('-') && !v.startsWith('--') && !known.has(v.split('=')[0])) {
      out.push(`${t}=${v}`);
      k++;
    } else out.push(t);
  }
  return out;
}

export function parseCli(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: joinDashValues(argv),
      allowPositionals: false,
      strict: true,
      options: {
        fig: { type: 'string' },
        page: { type: 'string' },
        'page-guid': { type: 'string' },
        detail: { type: 'string' },
        root: { type: 'string' },
        offset: { type: 'string' },
        limit: { type: 'string' },
      },
    }));
  } catch (e) {
    return fail('bad-argument', `invalid arguments: ${e.message.split('\n')[0]}`, 2);
  }
  if (!values.fig) fail('bad-argument', '--fig <absolute .fig path> is required', 2);
  if ((values.page === undefined) === (values['page-guid'] === undefined)) {
    fail('bad-argument', 'give exactly one of --page <exact name> or --page-guid <sessionID:localID>', 2);
  }
  if (values.page !== undefined && values.page === '') fail('bad-argument', '--page must not be empty', 2);
  const pageGuid = values['page-guid'];
  if (pageGuid !== undefined && !GUID_RE.test(pageGuid)) fail('bad-argument', '--page-guid must look like 1:2', 2);
  const detail = values.detail ?? 'all';
  if (detail !== 'all' && detail !== 'text') fail('bad-argument', '--detail must be all or text', 2);
  if (values.root !== undefined && !GUID_RE.test(values.root)) fail('bad-argument', '--root must look like 1:2', 2);
  const int = (name, v, dflt, min, max) => {
    if (v === undefined) return dflt;
    if (!/^\d{1,9}$/.test(v) || Number(v) < min || Number(v) > max) fail('bad-argument', `--${name} must be an integer in ${min}..${max}`, 2);
    return Number(v);
  };
  return {
    fig: values.fig,
    page: values.page,
    pageGuid,
    detail,
    root: values.root,
    offset: int('offset', values.offset, 0, 0, 1_000_000_000),
    limit: int('limit', values.limit, LIMITS.defaultLimit, 1, LIMITS.maxLimit),
  };
}

// Time budget: checked between stages (and in the decode loop / per unzip call). A single native inflate/zstd call
// and the report build cannot be interrupted, so this is a best-effort bound below the tool's 60 s kill, not a guarantee.
export function analyze(bytes, container, opts, deadline = Date.now() + LIMITS.totalBudgetMs) {
  checkDeadline(deadline, 'parsing');
  const { version, chunks } = parseContainer(bytes);
  const schema = decompressChunk(chunks[0], LIMITS.maxSchemaBytes, 'schema');
  const defs = decodeSchema(schema.buf);
  const shape = checkSchemaShape(defs);
  checkDeadline(deadline, 'data decompression');
  const data = decompressChunk(chunks[1], LIMITS.maxDataBytes, 'data');
  checkDeadline(deadline, 'data decoding');
  const { message, stats } = decodeData(defs, data.buf, deadline, shape.instance);
  checkDeadline(deadline, 'report building');
  return buildReport(message, stats, opts, {
    container,
    version,
    schemaCodec: schema.codec,
    dataCodec: data.codec,
    missingOptional: shape.missingOptional,
    instance: shape.instance,
    extraChunks: chunks.length - 2,
  });
}

export function run(argv) {
  const opts = parseCli(argv);
  const deadline = Date.now() + LIMITS.totalBudgetMs;
  const { bytes, container } = readFigBytes(opts.fig, deadline);
  return analyze(bytes, container, opts, deadline);
}

// Success and error output share ONE final gate: the UTF-8 byte length of the exact stdout line must be within the cap,
// otherwise a fixed short JSON (no variable content) is written instead and the exit code is non-zero.
const TOO_LARGE_LINE = `${JSON.stringify({ ok: false, tool: 'parse-fig', error: { code: 'output-too-large', message: 'the result exceeds the stdout byte cap' } })}\n`;
export function finalOutput(line, exitCode) {
  if (Buffer.byteLength(line, 'utf8') <= LIMITS.outputBudgetBytes) return { stdout: line, exitCode };
  return { stdout: TOO_LARGE_LINE, exitCode: exitCode === 0 ? 1 : exitCode };
}

export function execute(argv, runFn = run) {
  try {
    return finalOutput(`${JSON.stringify(runFn(argv))}\n`, 0);
  } catch (e) {
    const known = e instanceof FigError;
    const line = `${JSON.stringify({ ok: false, tool: 'parse-fig', error: { code: known ? e.code : 'internal', message: known ? e.message : 'unexpected internal error' } })}\n`;
    return finalOutput(line, known ? e.exitCode : 1);
  }
}

function main() {
  const { stdout, exitCode } = execute(process.argv.slice(2));
  process.stdout.write(stdout);
  process.exitCode = exitCode;
}

// Entry detection for both launch forms; importing the module (tests) never runs main().
// `import.meta.main` exists on current Node; the fallback covers older runtimes: a file launch compares the module URL
// with argv[1], and a stdin module (`node --input-type=module -`) has argv[1] === '-' and an `[eval…]` module URL.
// In both forms the CLI flags start at process.argv[2].
export function isEntry(meta = import.meta, argv = process.argv) {
  if (typeof meta.main === 'boolean') return meta.main;
  const first = argv[1];
  if (!first) return false;
  if (first === '-') return /\/\[eval\d*\]$/.test(meta.url);
  return meta.url === pathToFileURL(first).href;
}

if (isEntry()) main();
