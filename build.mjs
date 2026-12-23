/**
 * 由 idb-sql.js 產生壓縮版：
 *   idb-sql.min.js   以 <script> 載入，提供全域物件 IDBSQL
 *   idb-sql.min.mjs  ES module
 *
 * 用法：node build.mjs（需要 Node.js；首次執行會由 npx 下載 terser）
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';

const VERSION = '1.0';
const TERSER = 'terser@5.51.4';

const file = name => new URL(name, import.meta.url);
const read = name => readFileSync(file(name), 'utf8').replace(/\r\n/g, '\n');

/** 取代恰好出現一次的字串；原始碼改動導致對不上時直接報錯，避免產生壞檔 */
function replaceOnce(s, from, to) {
  if (s.split(from).length !== 2) throw new Error(`idb-sql.js 中應恰好出現一次：${from}`);
  return s.replace(from, () => to);
}

const minify = (code, flags = '') => execSync(
  `npx --yes ${TERSER} --compress passes=2 --mangle --format ecma=2015,comments=false ${flags}`,
  { input: code, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'], maxBuffer: 1 << 26 }).trim();

const license = read('LICENSE').trim().split('\n').map(l => ` * ${l}`.trimEnd()).join('\n');
const banner = note => `/*!\n * idb-sql ${VERSION} | IndexedDB with MySQL syntax | ${note}\n * @license\n${license}\n */\n`;

/** 拆掉 IIFE 外層，把 global.IDBSQL 改為匯出 */
function toModule(src) {
  let s = replaceOnce(src, "(function (global) {\n'use strict';\n", '');
  s = replaceOnce(s, 'global.IDBSQL = {', 'const IDBSQL = {');
  s = replaceOnce(s, "})(typeof window !== 'undefined' ? window : globalThis);", `
const escapeValue = IDBSQL.escape, parseSQL = IDBSQL.parse;
export { createConnection, setLanguage, escapeId, escapeValue as escape, SQLError, parseSQL as parse };
export default IDBSQL;`);
  return s.replace(/\bglobal\./g, 'globalThis.');
}

const src = read('idb-sql.js');
const outputs = {
  'idb-sql.min.js': banner('built from idb-sql.js') + minify(src) + '\n',
  'idb-sql.min.mjs': banner('ES module, built from idb-sql.js') + minify(toModule(src), '--module') + '\n',
};
for (const [name, code] of Object.entries(outputs)) {
  writeFileSync(file(name), code);
  console.log(`${name}  ${Buffer.byteLength(code)} bytes`);
}
