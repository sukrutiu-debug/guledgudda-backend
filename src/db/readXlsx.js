/**
 * Minimal .xlsx reader for scripts/import-alarm-rules.js — no dependency
 * needed. An .xlsx file is a zip archive of XML parts; this reads one sheet's
 * cell values (shared strings, inline strings, numbers, booleans). Formatting,
 * formulas (their cached value is returned) and dates as dates are not
 * supported — the alarm master list needs none of them.
 */
import fs from "node:fs";
import zlib from "node:zlib";

/** name -> Buffer of every file in a (non-zip64) zip archive. */
function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip/xlsx file (no end of central directory)");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("corrupt zip central directory");
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    if (size === 0xffffffff || local === 0xffffffff) throw new Error("zip64 archives are not supported");
    const dataStart = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(dataStart, dataStart + size);
    if (method === 0) files.set(name, raw);
    else if (method === 8) files.set(name, zlib.inflateRawSync(raw));
    else throw new Error(`unsupported zip compression method ${method} for ${name}`);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

function decode(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function attrs(s) {
  const out = {};
  for (const m of s.matchAll(/([\w:]+)="([^"]*)"/g)) out[m[1]] = decode(m[2]);
  return out;
}

/** Text of every <t> run, ignoring phonetic (<rPh>) runs. */
function runText(xml) {
  const clean = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "");
  return [...clean.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => decode(m[1])).join("");
}

function columnIndex(ref) {
  let n = 0;
  for (const ch of /^[A-Z]+/.exec(ref)[0]) n = n * 26 + ch.charCodeAt(0) - 64;
  return n - 1;
}

/** Sheet names in workbook order. */
export function listSheets(filePath) {
  const files = unzip(fs.readFileSync(filePath));
  return [...files.get("xl/workbook.xml").toString("utf8").matchAll(/<sheet\b([^>]*)\/?>/g)].map((m) => attrs(m[1]).name);
}

/**
 * One sheet as rows of cell values: `[{ rowNumber, cells: [...] }]`, cells
 * indexed by column (A = 0); missing cells are null. Empty rows are kept.
 */
export function readXlsxSheet(filePath, sheetName) {
  const files = unzip(fs.readFileSync(filePath));
  const part = (name) => {
    const b = files.get(name);
    if (!b) throw new Error(`xlsx part missing: ${name}`);
    return b.toString("utf8");
  };

  const shared = files.has("xl/sharedStrings.xml")
    ? [...part("xl/sharedStrings.xml").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => runText(m[1]))
    : [];

  const sheets = [...part("xl/workbook.xml").matchAll(/<sheet\b([^>]*)\/?>/g)].map((m) => attrs(m[1]));
  const sheet = sheets.find((s) => s.name === sheetName);
  if (!sheet) throw new Error(`sheet "${sheetName}" not found (sheets: ${sheets.map((s) => s.name).join(", ")})`);
  const rels = [...part("xl/_rels/workbook.xml.rels").matchAll(/<Relationship\b([^>]*)\/?>/g)].map((m) => attrs(m[1]));
  const target = rels.find((r) => r.Id === sheet["r:id"])?.Target;
  if (!target) throw new Error(`no relationship for sheet "${sheetName}"`);
  const sheetPath = target.startsWith("/") ? target.slice(1) : `xl/${target}`;

  const rows = [];
  for (const rm of part(sheetPath).matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const cells = [];
    for (const cm of (rm[2] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const a = attrs(cm[1]);
      const body = cm[2] ?? "";
      const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      let value = null;
      if (a.t === "s") value = v === undefined ? null : shared[Number(v)];
      else if (a.t === "inlineStr") value = runText(body);
      else if (a.t === "str" || a.t === "e") value = v === undefined ? null : decode(v);
      else if (a.t === "b") value = v === undefined ? null : v === "1";
      else if (v !== undefined) value = Number(v);
      cells[columnIndex(a.r)] = value;
    }
    rows.push({ rowNumber: Number(attrs(rm[1]).r), cells: Array.from(cells, (c) => c ?? null) });
  }
  return rows;
}
