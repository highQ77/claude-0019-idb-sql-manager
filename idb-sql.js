/*!
 * idb-sql.js — 用 MySQL 語法操作瀏覽器的 IndexedDB（零相依）
 *
 * @license MIT
 * Copyright (c) 2026 MyIdxDB Admin contributors
 * 授權條文全文見檔案結尾。
 *
 *   <script src="idb-sql.js"></script>
 *
 *   const conn = await IDBSQL.createConnection({ database: 'shop', createDatabaseIfNotExist: true });
 *   await conn.query(`CREATE TABLE IF NOT EXISTS users (
 *     id INT PRIMARY KEY AUTO_INCREMENT, email VARCHAR(100) UNIQUE, name VARCHAR(50) NOT NULL)`);
 *   const [result] = await conn.query('INSERT INTO users (email, name) VALUES (?, ?)', ['a@b.c', 'Amy']);
 *   result.insertId;
 *   const [rows, fields] = await conn.query('SELECT * FROM users WHERE id = ?', [1]);
 *
 * 對應關係：database = IndexedDB database，table = object store，row = 一筆紀錄。
 * 由 CREATE TABLE 建立的表會把欄位定義存在 `__idbsql_schema__`，寫入時檢查型別；
 * 其他程式建立的 object store 沒有定義，視為「無結構描述」的表，欄位由資料推斷。
 *
 * 與 MySQL 不同之處：
 *   - 每個敘述各自是一個不可分割的交易；不支援跨敘述的 BEGIN / COMMIT。
 *   - `=` 比較字串時區分大小寫，LIKE 不區分。非數字字串不會等於 0。
 *   - 外來鍵由本函式庫在寫入時檢查；用原生 API 寫入不受保護。沒有檢視表、觸發程序、使用者權限。
 *   - 虛擬欄位 `_key` 是該列的 IndexedDB 主鍵，比較時嚴格區分型別。
 */
(function (global) {
'use strict';

/* ───────────── 錯誤訊息的語言 ─────────────
 * 以中文原文為鍵；EN 沒有的項目會顯示中文 */

const EN = {
  '註解沒有結尾 */': 'Comment is missing its closing */',
  '引號 {0} 沒有結尾': 'Unterminated quote {0}',
  '無法辨識的字元 \'{0}\'（位置 {1}）': 'Unrecognized character \'{0}\' (position {1})',
  'SQL 語法錯誤：敘述不完整': 'SQL syntax error: the statement is incomplete',
  'SQL 語法錯誤，靠近 \'{0}\'': 'SQL syntax error near \'{0}\'',
  '不支援 資料庫.資料表 的寫法，請先執行 USE 資料庫': 'The database.table form is not supported; run USE database first',
  '參數不足：第 {0} 個 ? 沒有對應的值': 'Not enough parameters: no value for ? number {0}',
  '參數過多：給了 {0} 個，只用到 {1} 個': 'Too many parameters: {0} given, only {1} used',
  '不支援跨敘述交易：IndexedDB 的交易閒置時會自動提交。每個 SQL 敘述本身就是不可分割的，多列寫入請合併成一個 INSERT': 'Multi-statement transactions are not supported because idle IndexedDB transactions commit automatically. Each SQL statement is already atomic; combine multi-row writes into one INSERT',
  'LIMIT / OFFSET 必須是非負整數': 'LIMIT / OFFSET must be a non-negative integer',
  '不支援用括號包住 JOIN': 'Parenthesized JOINs are not supported',
  '此處不可使用子查詢': 'A subquery is not allowed here',
  'FROM 裡的子查詢必須取別名': 'A subquery in FROM must have an alias',
  '不支援設定 {0}，SET 只能用於 FOREIGN_KEY_CHECKS': 'Setting {0} is not supported; SET only accepts FOREIGN_KEY_CHECKS',
  'FOREIGN_KEY_CHECKS 只能是 0 或 1': 'FOREIGN_KEY_CHECKS must be 0 or 1',
  '不支援 FULL JOIN（MySQL 也沒有），請改用 LEFT JOIN 與 RIGHT JOIN 的 UNION': 'FULL JOIN is not supported (nor in MySQL); use a UNION of LEFT JOIN and RIGHT JOIN',
  '不支援 GROUPS 視窗範圍': 'GROUPS window frames are not supported',
  'RANGE 只支援 UNBOUNDED 與 CURRENT ROW，請改用 ROWS': 'RANGE only supports UNBOUNDED and CURRENT ROW; use ROWS instead',
  '視窗範圍的起點不可晚於終點': 'The window frame cannot start after it ends',
  'INSERT ... SET ? 的參數必須是物件': 'The parameter of INSERT ... SET ? must be an object',
  '不支援 FULLTEXT / SPATIAL 索引': 'FULLTEXT / SPATIAL indexes are not supported',
  'CHECK 不可使用 ? 參數': 'CHECK cannot use ? parameters',
  '外來鍵與參照欄位的數量不同': 'The foreign key and the referenced columns differ in number',
  '不支援 SET DEFAULT（InnoDB 也不支援）': 'SET DEFAULT is not supported (nor in InnoDB)',
  '{0} 是保留的虛擬欄位名稱': '{0} is a reserved virtual column name',
  '不認得的欄位型別 {0}': 'Unknown column type {0}',
  '定義了多個主鍵': 'Multiple primary keys defined',
  '欄位名稱重複 \'{0}\'': 'Duplicate column name \'{0}\'',
  '建表後不能新增主鍵': 'A primary key cannot be added after the table is created',
  'IndexedDB 建立後不能新增主鍵或 AUTO_INCREMENT 欄位': 'IndexedDB cannot add a primary key or AUTO_INCREMENT column after the table is created',
  '建表後不能移除主鍵': 'The primary key cannot be removed after the table is created',
  '{0}() 之後必須有 OVER (...)': '{0}() must be followed by OVER (...)',
  '{0} 不能當作視窗函式': '{0} cannot be used as a window function',
  '視窗函式不支援 DISTINCT 與 GROUP_CONCAT': 'Window functions do not support DISTINCT or GROUP_CONCAT',
  '{0} 只接受一個參數': '{0} takes only one argument',
  '函式 {0} 不存在': 'Function {0} does not exist',
  '無效的正規表示式 \'{0}\'': 'Invalid regular expression \'{0}\'',
  '無效的 JSON 路徑 \'{0}\'': 'Invalid JSON path \'{0}\'',
  '不支援的 INTERVAL 單位 {0}': 'Unsupported INTERVAL unit {0}',
  '無效的 JSON 文字': 'Invalid JSON text',
  '欄位 \'{0}\'（{1}）的值不正確：\'{2}\'': 'Incorrect value for column \'{0}\' ({1}): \'{2}\'',
  '欄位 \'{0}\' 是 UNSIGNED，不可為負數': 'Column \'{0}\' is UNSIGNED and cannot be negative',
  '欄位 \'{0}\' 的資料過長（上限 {1} 字元）': 'Data too long for column \'{0}\' (limit {1} characters)',
  '欄位 \'{0}\' 的 JSON 文字無效': 'Invalid JSON text for column \'{0}\'',
  '未知的欄位 \'{0}\'': 'Unknown column \'{0}\'',
  '欄位 \'{0}\' 不明確，請加上資料表名稱': 'Column \'{0}\' is ambiguous; add the table name',
  'VALUES() 只能用在 ON DUPLICATE KEY UPDATE': 'VALUES() can only be used in ON DUPLICATE KEY UPDATE',
  'DEFAULT 只能直接作為欄位的值': 'DEFAULT can only be used directly as a column value',
  '此處不支援子查詢': 'A subquery is not supported here',
  '視窗函式 {0} 只能用在 SELECT 清單與 ORDER BY': 'Window function {0} can only be used in the SELECT list and ORDER BY',
  '函式 {0} 的參數數量不正確': 'Incorrect number of arguments for function {0}',
  '無法處理的運算式': 'Unable to process the expression',
  '子查詢只能回傳一個欄位': 'The subquery must return exactly one column',
  '子查詢回傳了多於一列': 'The subquery returned more than one row',
  '此處不可使用彙總函式 {0}': 'Aggregate function {0} cannot be used here',
  '視窗 \'{0}\' 未定義': 'Window \'{0}\' is not defined',
  '不可重新定義視窗 \'{0}\' 的分割或排序': 'Cannot redefine the partitioning or ordering of window \'{0}\'',
  '{0} 的次數參數必須是不小於 {1} 的整數': 'The count argument of {0} must be an integer of at least {1}',
  '違反唯一性限制：資料重複': 'Unique constraint violated: duplicate data',
  '超出瀏覽器的儲存空間上限': 'The browser\'s storage limit has been exceeded',
  '主鍵的值無效（只能是數字、字串、日期、二進位資料或其陣列）': 'Invalid primary key value (only numbers, strings, dates, binary data, or arrays of these)',
  '值無法存入 IndexedDB（例如函式或 DOM 節點）': 'The value cannot be stored in IndexedDB (for example, a function or DOM node)',
  '已逾時': 'Timed out',
  '未知的資料庫 \'{0}\'': 'Unknown database \'{0}\'',
  '資料庫 \'{0}\' 正被其他分頁或程式使用，無法變更結構。請關閉它們後重試': 'Database \'{0}\' is in use by another tab or program, so its structure cannot be changed. Close them and try again',
  '此瀏覽器不支援 indexedDB.databases()，無法列出資料庫': 'This browser does not support indexedDB.databases(), so databases cannot be listed',
  'query() 一次只能執行一個敘述，多個敘述請用 run()': 'query() runs one statement at a time; use run() for several',
  '查詢是空的': 'The query is empty',
  '尚未選擇資料庫，請先執行 USE 資料庫': 'No database selected; run USE database first',
  '資料表 \'{0}.{1}\' 不存在': 'Table \'{0}.{1}\' does not exist',
  '交易已中止': 'The transaction was aborted',
  'WITH 的名稱重複 \'{0}\'': 'Duplicate WITH name \'{0}\'',
  '遞迴 CTE 內不可再使用 WITH': 'WITH cannot be used inside a recursive CTE',
  '遞迴 CTE 不可使用 ORDER BY，請寫在外層查詢': 'A recursive CTE cannot use ORDER BY; put it in the outer query',
  '遞迴 CTE \'{0}\' 必須是「起始查詢 UNION [ALL] 遞迴查詢」': 'Recursive CTE \'{0}\' must have the form "initial query UNION [ALL] recursive query"',
  '遞迴 CTE \'{0}\' 的起始查詢必須寫在遞迴查詢之前': 'In recursive CTE \'{0}\', the initial query must come before the recursive query',
  'UNION 兩邊的欄位數不同': 'The two sides of UNION have different numbers of columns',
  '遞迴 CTE \'{0}\' 超過 1000 層，請檢查結束條件': 'Recursive CTE \'{0}\' exceeded 1000 levels; check its stop condition',
  '{0} 兩邊的欄位數不同（{1} 與 {2}）': 'The two sides of {0} have different numbers of columns ({1} and {2})',
  '未知的欄位位置 \'{0}\'': 'Unknown column position \'{0}\'',
  '資料表名稱或別名重複，請用 AS 取不同別名': 'Duplicate table name or alias; use AS to assign different aliases',
  '使用彙總函式或 GROUP BY 時不可 SELECT *': 'SELECT * cannot be used with aggregate functions or GROUP BY',
  '未知的資料表 \'{0}\'': 'Unknown table \'{0}\'',
  'SELECT * 需要 FROM': 'SELECT * requires FROM',
  '_value 不可與其他欄位同時寫入': '_value cannot be written together with other columns',
  '欄位 \'{0}\' 沒有預設值，必須提供': 'Column \'{0}\' has no default value and must be provided',
  '此資料表沒有欄位定義，INSERT 必須列出欄位名稱': 'This table has no column definitions, so INSERT must list the column names',
  '第 {0} 列的值數量（{1}）與欄位數量（{2}）不符': 'Row {0} has {1} values but there are {2} columns',
  '無法清空 \'{0}\'：被 \'{1}\' 的外來鍵 \'{2}\' 參照，請改用 DELETE': 'Cannot truncate \'{0}\': it is referenced by foreign key \'{2}\' of \'{1}\'; use DELETE instead',
  '無法建立資料庫 \'{0}\'：已經存在': 'Cannot create database \'{0}\': it already exists',
  '無法刪除資料庫 \'{0}\'：不存在': 'Cannot drop database \'{0}\': it does not exist',
  '資料庫 \'{0}\' 正被其他分頁使用。刪除要求已送出，待那些分頁關閉後就會完成': 'Database \'{0}\' is in use by another tab. The delete request was sent and will finish once those tabs are closed',
  '這是保留的資料表名稱': 'This table name is reserved',
  '資料表 \'{0}\' 已經存在': 'Table \'{0}\' already exists',
  '資料表至少需要一個欄位': 'A table needs at least one column',
  '索引欄位 \'{0}\' 不存在': 'Index column \'{0}\' does not exist',
  'AUTO_INCREMENT 只能用在單一欄位的主鍵': 'AUTO_INCREMENT can only be used on a single-column primary key',
  'AUTO_INCREMENT 欄位必須是整數': 'An AUTO_INCREMENT column must be an integer',
  '索引名稱重複': 'Duplicate index name',
  'CHECK 條件 \'{0}\'：{1}': 'CHECK constraint \'{0}\': {1}',
  '外來鍵欄位 \'{0}\' 不存在': 'Foreign key column \'{0}\' does not exist',
  '欄位 \'{0}\' 是外來鍵 \'{1}\' 的一部分，請先移除外來鍵': 'Column \'{0}\' is part of foreign key \'{1}\'; drop the foreign key first',
  '外來鍵 \'{0}\' 的欄位重複': 'Foreign key \'{0}\' has duplicate columns',
  '欄位 \'{0}\' 是 NOT NULL，外來鍵 \'{1}\' 不能使用 SET NULL': 'Column \'{0}\' is NOT NULL, so foreign key \'{1}\' cannot use SET NULL',
  '外來鍵 \'{0}\' 參照的資料表 \'{1}\' 不存在': 'Foreign key \'{0}\' references table \'{1}\', which does not exist',
  '外來鍵 \'{0}\' 需要這個索引，不能移除': 'Foreign key \'{0}\' needs this index, so it cannot be dropped',
  '無法刪除 \'{0}\'：被 \'{1}\' 的外來鍵 \'{2}\' 參照': 'Cannot drop \'{0}\': it is referenced by foreign key \'{2}\' of \'{1}\'',
  '此資料表沒有欄位定義，直接 INSERT 或 UPDATE 新欄位即可': 'This table has no column definitions; just INSERT or UPDATE the new column directly',
  'NOT NULL 欄位 \'{0}\' 需要 DEFAULT': 'NOT NULL column \'{0}\' needs a DEFAULT',
  '此資料表沒有欄位定義，無法修改欄位': 'This table has no column definitions, so columns cannot be modified',
  '欄位 \'{0}\' 含有 NULL，不能改為 NOT NULL': 'Column \'{0}\' contains NULL and cannot be changed to NOT NULL',
  '此資料表沒有欄位定義，無法 DROP COLUMN': 'This table has no column definitions, so DROP COLUMN is not possible',
  '欄位 \'{0}\' 不存在': 'Column \'{0}\' does not exist',
  '不能移除主鍵欄位': 'A primary key column cannot be dropped',
  '不能移除最後一個欄位，請改用 DROP TABLE': 'The last column cannot be dropped; use DROP TABLE instead',
  '索引名稱重複 \'{0}\'': 'Duplicate index name \'{0}\'',
  '索引 \'{0}\' 不存在': 'Index \'{0}\' does not exist',
  '此資料表沒有欄位定義，不能新增外來鍵或 CHECK': 'This table has no column definitions, so foreign keys and CHECK cannot be added',
  '條件約束 \'{0}\' 不存在': 'Constraint \'{0}\' does not exist',
  '條件約束名稱重複 \'{0}\'': 'Duplicate constraint name \'{0}\'',
  'CHECK 不可使用子查詢、彙總函式或視窗函式': 'CHECK cannot use subqueries, aggregate functions, or window functions',
  '不可參照 AUTO_INCREMENT 欄位': 'An AUTO_INCREMENT column cannot be referenced',
  '違反 CHECK 條件 \'{0}\'': 'CHECK constraint \'{0}\' is violated',
  '資料表 \'{0}\' 沒有欄位定義，不能被外來鍵參照': 'Table \'{0}\' has no column definitions and cannot be referenced by a foreign key',
  '資料表 \'{0}\' 沒有欄位 \'{1}\'': 'Table \'{0}\' has no column \'{1}\'',
  '欄位 \'{0}\' 被 \'{1}\' 的外來鍵 \'{2}\' 參照': 'Column \'{0}\' is referenced by foreign key \'{2}\' of \'{1}\'',
  '外來鍵 \'{0}\' 參照的 \'{1}\' ({2}) 必須是主鍵或 UNIQUE 索引': 'Foreign key \'{0}\' references \'{1}\' ({2}), which must be a primary key or UNIQUE index',
  '外來鍵 \'{0}\' 的欄位 \'{1}\'（{2}）與 \'{3}\'（{4}）型別不相容': 'Foreign key \'{0}\': column \'{1}\' ({2}) is incompatible with \'{3}\' ({4})',
  '\'{0}\' 的外來鍵 \'{1}\' 在 \'{2}\' ({3}) 找不到對應的資料': 'Foreign key \'{1}\' of \'{0}\' found no matching row in \'{2}\' ({3})',
  '無法刪除或更新 \'{0}\'：仍被 \'{1}\' 的外來鍵 \'{2}\' 參照': 'Cannot delete or update \'{0}\': it is still referenced by foreign key \'{2}\' of \'{1}\'',
  '主鍵不可為 NULL 或無效的值': 'The primary key cannot be NULL or an invalid value',
  '欄位 \'{0}\' 不可為 NULL': 'Column \'{0}\' cannot be NULL',
  '{0} 欄位 \'{1}\' 不能當作索引或主鍵': '{0} column \'{1}\' cannot be used as an index or primary key',
  '沒有欄位定義的資料表不能使用 NATURAL JOIN，請改用 USING 或 ON': 'NATURAL JOIN needs tables with column definitions; use USING or ON instead',
  '未知的欄位 \'{0}.{1}\'': 'Unknown column \'{0}.{1}\'',
  '\'{0}\' 的欄位清單有 {1} 個，查詢結果有 {2} 個': '\'{0}\' lists {1} columns, but the query returns {2}',
  '\'{0}\' 的欄位名稱重複 \'{1}\'，請取別名': 'Duplicate column name \'{1}\' in \'{0}\'; assign an alias',
  '_key 不能直接修改': '_key cannot be modified directly',
  '這筆紀錄不是物件，只能修改 _value': 'This record is not an object; only _value can be modified',
  '索引 \'{0}\' 的值 \'{1}\' 重複': 'Duplicate value \'{1}\' for index \'{0}\'',
};
let lang = 'zh';
function setLanguage(l) { lang = l === 'en' ? 'en' : 'zh'; }
const $t = (s, ...a) => { const k = s.reduce((x, y, i) => `${x}{${i - 1}}${y}`); return (lang === 'en' && EN[k] || k).replace(/\{(\d+)\}/g, (_, i) => a[i]); };

const SCHEMA = '__idbsql_schema__';
const BLOCK_MS = 3000;

class SQLError extends Error {
  constructor(code, message) { super(message); this.name = 'SQLError'; this.code = code; }
}
const fail = (code, msg) => { throw new SQLError(code, msg); };
const unsupported = msg => fail('ER_NOT_SUPPORTED_YET', msg);
const escapeId = s => '`' + String(s).replace(/`/g, '``') + '`';

/* ───────────── 詞法分析 ───────────── */

const OPS = ['->>', '<=>', '->', '<=', '>=', '<>', '!=', '||', '&&', '=', '<', '>', '+', '-', '*', '/', '%', '(', ')', ',', '.', ';', '!'];
const ESC = { n: '\n', t: '\t', r: '\r', 0: '\0', b: '\b', Z: '\x1a' };

function tokenize(src) {
  const out = [];
  let i = 0;
  const idStart = /[A-Za-z_$\u0080-\uffff]/, idPart = /[\w$\u0080-\uffff]/;
  while (i < src.length) {
    const c = src[i], s = i;
    if (/\s/.test(c)) { i++; continue; }
    if (c === '#' || (c === '-' && src[i + 1] === '-' && (i + 2 >= src.length || /\s/.test(src[i + 2])))) {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const e = src.indexOf('*/', i + 2);
      if (e < 0) fail('ER_PARSE_ERROR', $t`註解沒有結尾 */`);
      i = e + 2; continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      let v = ''; i++;
      for (;;) {
        if (i >= src.length) fail('ER_PARSE_ERROR', $t`引號 ${c} 沒有結尾`);
        if (src[i] === c) { if (src[i + 1] === c) { v += c; i += 2; continue; } i++; break; }
        if (src[i] === '\\' && c !== '`' && i + 1 < src.length) {
          const n = src[i + 1];
          v += n === '%' || n === '_' ? '\\' + n : (n in ESC ? ESC[n] : n);
          i += 2; continue;
        }
        v += src[i++];
      }
      out.push({ t: c === '`' ? 'qid' : 'str', v, s, e: i }); continue;
    }
    const num = /^(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i, i + 64));
    if (num) {
      i += num[0].length;
      out.push({ t: 'num', v: Number(num[0]), s, e: i }); continue;
    }
    if (idStart.test(c)) {
      while (i < src.length && idPart.test(src[i])) i++;
      const v = src.slice(s, i);
      out.push({ t: 'id', v, u: v.toUpperCase(), s, e: i }); continue;
    }
    if (c === '?') { i++; out.push({ t: 'param', v: '?', s, e: i }); continue; }
    const op = OPS.find(o => src.startsWith(o, i));
    if (!op) fail('ER_PARSE_ERROR', $t`無法辨識的字元 '${c}'（位置 ${i + 1}）`);
    i += op.length;
    out.push({ t: 'op', v: op, s, e: i });
  }
  out.push({ t: 'eof', v: '', s: src.length, e: src.length });
  return out;
}

/* ───────────── 語法分析 ───────────── */

const RESERVED = new Set(('SELECT FROM WHERE GROUP BY HAVING ORDER LIMIT OFFSET JOIN INNER LEFT RIGHT OUTER CROSS ON USING AS AND OR XOR NOT IN IS ' +
  'NULL LIKE REGEXP RLIKE BETWEEN CASE WHEN THEN ELSE END DISTINCT INSERT INTO VALUES UPDATE SET DELETE CREATE DROP ALTER TABLE ' +
  'UNION ASC DESC DIV MOD EXISTS TRUE FALSE').split(' '));
/** 不可直接當別名（仍可當欄位名稱，或寫成 AS 別名） */
const NOALIAS = new Set([...RESERVED, 'NATURAL', 'WITH', 'INTERSECT', 'EXCEPT', 'WINDOW', 'OVER']);
const WINFN = new Set(['ROW_NUMBER', 'RANK', 'DENSE_RANK', 'PERCENT_RANK', 'CUME_DIST', 'NTILE', 'LAG', 'LEAD', 'FIRST_VALUE', 'LAST_VALUE', 'NTH_VALUE']);
const AGGS = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'GROUP_CONCAT']);
const INT = new Set(['TINYINT', 'SMALLINT', 'MEDIUMINT', 'INT', 'INTEGER', 'BIGINT', 'BOOL', 'BOOLEAN', 'YEAR', 'BIT']);
const REAL = new Set(['FLOAT', 'DOUBLE', 'REAL', 'DECIMAL', 'NUMERIC', 'DEC']);
const TEXT = new Set(['CHAR', 'VARCHAR', 'TINYTEXT', 'TEXT', 'MEDIUMTEXT', 'LONGTEXT', 'ENUM', 'SET']);
const TIME = new Set(['DATE', 'DATETIME', 'TIMESTAMP', 'TIME']);
const BIN = new Set(['BLOB', 'TINYBLOB', 'MEDIUMBLOB', 'LONGBLOB', 'BINARY', 'VARBINARY']);
const knownType = t => INT.has(t) || REAL.has(t) || TEXT.has(t) || TIME.has(t) || BIN.has(t) || t === 'JSON';

class Parser {
  constructor(src, params) {
    this.src = src; this.toks = tokenize(src); this.p = 0;
    this.params = params || []; this.pi = 0;
  }
  get tok() { return this.toks[this.p]; }
  peek(n = 1) { return this.toks[Math.min(this.p + n, this.toks.length - 1)]; }
  isKw(...w) { return this.tok.t === 'id' && w.includes(this.tok.u); }
  isOp(v) { return this.tok.t === 'op' && this.tok.v === v; }
  kw(...ws) { // 依序吃掉整組關鍵字
    for (let i = 0; i < ws.length; i++) { const t = this.peek(i); if (t.t !== 'id' || t.u !== ws[i]) return false; }
    this.p += ws.length; return true;
  }
  op(v) { if (this.isOp(v)) { this.p++; return true; } return false; }
  err() {
    const t = this.tok;
    fail('ER_PARSE_ERROR', t.t === 'eof' ? $t`SQL 語法錯誤：敘述不完整` : $t`SQL 語法錯誤，靠近 '${this.src.slice(t.s, t.s + 40)}'`);
  }
  needKw(...w) { if (!this.kw(...w)) this.err(); }
  needOp(v) { if (!this.op(v)) this.err(); }
  ident() {
    const t = this.tok;
    if (t.t === 'qid' || (t.t === 'id' && !RESERVED.has(t.u))) { this.p++; return t.v; }
    this.err();
  }
  tableName() {
    const n = this.ident();
    if (this.isOp('.')) unsupported($t`不支援 資料庫.資料表 的寫法，請先執行 USE 資料庫`);
    return n;
  }
  list(fn) { const r = [fn()]; while (this.op(',')) r.push(fn()); return r; }
  parens(fn) { this.needOp('('); const r = fn(); this.needOp(')'); return r; }
  param() {
    if (this.pi >= this.params.length) fail('ER_WRONG_ARGUMENTS', $t`參數不足：第 ${this.pi + 1} 個 ? 沒有對應的值`);
    this.p++;
    const v = this.params[this.pi++];
    return v === undefined ? null : v;
  }

  all() {
    const out = [];
    for (;;) {
      while (this.op(';'));
      if (this.tok.t === 'eof') break;
      const s = this.tok.s, ast = this.statement();
      if (this.tok.t !== 'eof' && !this.isOp(';')) this.err();
      ast.sql = this.src.slice(s, this.toks[this.p - 1].e);
      out.push(ast);
    }
    if (this.pi < this.params.length) fail('ER_WRONG_ARGUMENTS', $t`參數過多：給了 ${this.params.length} 個，只用到 ${this.pi} 個`);
    return out;
  }

  statement() {
    if (this.isKw('WITH')) {
      const w = this.withClause();
      if (!this.isKw('UPDATE', 'DELETE')) return this.query(w);
      return { ...this.statement(), with: w };
    }
    if (this.isQuery()) return this.query();
    if (this.kw('SET')) return this.setVar();
    if (this.kw('EXPLAIN')) {
      if (!this.isKw('SELECT', 'UPDATE', 'DELETE', 'WITH') && !this.isOp('(')) return { t: 'describe', table: this.tableName() };
      return { t: 'explain', q: this.statement() };
    }
    if (this.kw('INSERT')) return this.insert(false);
    if (this.kw('REPLACE')) return this.insert(true);
    if (this.kw('UPDATE')) {
      const table = this.tableRef(); this.needKw('SET');
      return { t: 'update', table, set: this.assignments(), ...this.tail() };
    }
    if (this.kw('DELETE')) { this.needKw('FROM'); return { t: 'delete', table: this.tableRef(), ...this.tail() }; }
    if (this.kw('SHOW')) return this.show();
    if (this.kw('DESCRIBE') || this.kw('DESC')) return { t: 'describe', table: this.tableName() };
    if (this.kw('USE')) return { t: 'use', db: this.ident() };
    if (this.kw('TRUNCATE')) { this.kw('TABLE'); return { t: 'truncate', table: this.tableName() }; }
    if (this.kw('CREATE')) return this.create();
    if (this.kw('DROP')) return this.drop();
    if (this.kw('ALTER')) return this.alter();
    if (this.isKw('BEGIN', 'START', 'COMMIT', 'ROLLBACK', 'SAVEPOINT'))
      unsupported($t`不支援跨敘述交易：IndexedDB 的交易閒置時會自動提交。每個 SQL 敘述本身就是不可分割的，多列寫入請合併成一個 INSERT`);
    this.err();
  }

  tail() { // WHERE / ORDER BY / LIMIT（UPDATE、DELETE）
    const r = { where: null, order: [], limit: null };
    if (this.kw('WHERE')) r.where = this.expr();
    if (this.kw('ORDER', 'BY')) r.order = this.orderList();
    if (this.kw('LIMIT')) r.limit = this.limitNum();
    return r;
  }
  orderList() {
    return this.list(() => { const e = this.expr(); const desc = this.kw('DESC'); if (!desc) this.kw('ASC'); return { e, desc }; });
  }
  limitNum() {
    const v = this.tok.t === 'param' ? Number(this.param()) : this.tok.t === 'num' ? (this.p++, this.toks[this.p - 1].v) : this.err();
    if (!Number.isInteger(v) || v < 0) fail('ER_PARSE_ERROR', $t`LIMIT / OFFSET 必須是非負整數`);
    return v;
  }
  tableRef(from = false) {
    let sub = null, name = null;
    if (this.isOp('(')) {
      if (!from || !this.isQuery()) unsupported(from ? $t`不支援用括號包住 JOIN` : $t`此處不可使用子查詢`);
      sub = this.parens(() => this.query());
    } else name = this.tableName();
    let alias = name;
    const full = this.isKw('FULL') && ['JOIN', 'OUTER'].includes(this.peek().u); // FULL JOIN 的 FULL 不是別名
    if (this.kw('AS')) alias = this.ident();
    else if (this.tok.t === 'qid' || (this.tok.t === 'id' && !NOALIAS.has(this.tok.u) && !full)) alias = this.ident();
    if (!sub) return { ref: true, name, alias };
    if (!alias) fail('ER_DERIVED_MUST_HAVE_ALIAS', $t`FROM 裡的子查詢必須取別名`);
    return { sub, alias, cols: this.isOp('(') ? this.parens(() => this.list(() => this.ident())) : null };
  }

  /** 目前位置是否為查詢的開頭，例如 SELECT、WITH、((SELECT */
  isQuery() {
    let i = 0;
    while (this.peek(i).t === 'op' && this.peek(i).v === '(') i++;
    const t = this.peek(i);
    return t.t === 'id' && (t.u === 'SELECT' || (t.u === 'WITH' && i > 0));
  }
  /** 括號內若是查詢則解析它；((SELECT 1) + 1) 這種運算式會退回並回傳 null */
  subquery() {
    if (this.isKw('SELECT', 'WITH')) return this.query();
    if (!this.isQuery()) return null;
    const { p, pi } = this;
    try { const q = this.query(); if (this.isOp(')')) return q; } catch { /* 改以運算式解析 */ }
    this.p = p; this.pi = pi; return null;
  }
  withClause() {
    this.needKw('WITH');
    const recursive = this.kw('RECURSIVE');
    return this.list(() => {
      const name = this.ident(), cols = this.isOp('(') ? this.parens(() => this.list(() => this.ident())) : null;
      this.needKw('AS');
      return { name, cols, recursive, q: this.parens(() => this.query()) };
    });
  }
  /** [WITH ...] 查詢 [UNION | INTERSECT | EXCEPT 查詢]... [ORDER BY] [LIMIT] */
  query(w = this.isKw('WITH') ? this.withClause() : null) {
    const set = (op, a, b, all) => ({ t: 'select', setop: { op, a, b, all }, order: [], limit: null, offset: 0 });
    const term = () => this.isOp('(') ? { ...this.parens(() => this.query()), paren: true } : this.select();
    const all = () => { if (this.kw('ALL')) return true; this.kw('DISTINCT'); return false; };
    const inter = () => { let a = term(); while (this.kw('INTERSECT')) { const f = all(); a = set('INTERSECT', a, term(), f); } return a; };
    let q = inter();
    while (this.isKw('UNION', 'EXCEPT')) { const op = this.tok.u; this.p++; const f = all(); q = set(op, q, inter(), f); }
    if (q.paren && (w || this.isKw('ORDER', 'LIMIT'))) q = set('UNION', q, null, true);
    if (this.kw('ORDER', 'BY')) q.order = this.orderList();
    if (this.kw('LIMIT')) {
      q.limit = this.limitNum();
      if (this.op(',')) { q.offset = q.limit; q.limit = this.limitNum(); }
      else if (this.kw('OFFSET')) q.offset = this.limitNum();
    }
    if (w) q.with = w;
    return q;
  }
  setVar() {
    this.kw('SESSION');
    const name = this.ident().toUpperCase();
    if (name !== 'FOREIGN_KEY_CHECKS') unsupported($t`不支援設定 ${name}，SET 只能用於 FOREIGN_KEY_CHECKS`);
    this.needOp('=');
    if (this.kw('ON') || this.kw('DEFAULT')) return { t: 'set', on: true };
    if (this.kw('OFF')) return { t: 'set', on: false };
    const v = evalConst(this.expr());
    if (![0, 1, true, false, '0', '1'].includes(v)) fail('ER_WRONG_VALUE_FOR_VAR', $t`FOREIGN_KEY_CHECKS 只能是 0 或 1`);
    return { t: 'set', on: truth(v) };
  }

  select() {
    this.needKw('SELECT');
    const q = { t: 'select', windows: new Map(), distinct: this.kw('DISTINCT'), items: [], from: null, joins: [], where: null, group: [], having: null, order: [], limit: null, offset: 0 };
    q.items = this.list(() => {
      if (this.op('*')) return { star: true };
      const a = this.tok, b = this.peek(1), c = this.peek(2);
      if ((a.t === 'id' || a.t === 'qid') && b.t === 'op' && b.v === '.' && c.t === 'op' && c.v === '*') { this.p += 3; return { star: true, q: a.v }; }
      const s = a.s, e = this.expr();
      let name = e.t === 'col' ? e.n : this.src.slice(s, this.toks[this.p - 1].e), alias = null;
      if (this.kw('AS')) alias = this.tok.t === 'str' ? (this.p++, this.toks[this.p - 1].v) : this.ident();
      else if (this.tok.t === 'qid' || this.tok.t === 'str' || (this.tok.t === 'id' && !NOALIAS.has(this.tok.u))) { alias = this.tok.v; this.p++; }
      return { e, name: alias ?? name, alias };
    });
    if (this.kw('FROM')) {
      q.from = this.tableRef(true);
      for (;;) {
        let type = 'inner';
        if (this.op(',')) { q.joins.push({ type, table: this.tableRef(true), on: null }); continue; }
        if (this.isKw('FULL') && ['JOIN', 'OUTER'].includes(this.peek().u)) unsupported($t`不支援 FULL JOIN（MySQL 也沒有），請改用 LEFT JOIN 與 RIGHT JOIN 的 UNION`);
        const natural = this.kw('NATURAL');
        if (this.isKw('LEFT', 'RIGHT')) { type = this.tok.u.toLowerCase(); this.p++; this.kw('OUTER'); this.needKw('JOIN'); }
        else if (this.kw('INNER') || this.kw('CROSS')) this.needKw('JOIN');
        else if (!this.kw('JOIN')) { if (natural) this.err(); break; }
        const j = { type, table: this.tableRef(true), on: null, natural };
        if (natural) { q.joins.push(j); continue; }
        if (this.kw('ON')) j.on = this.expr();
        else if (this.kw('USING')) j.using = this.parens(() => this.list(() => this.ident()));
        else if (type !== 'inner') this.err();
        q.joins.push(j);
      }
    }
    if (this.kw('WHERE')) q.where = this.expr();
    if (this.kw('GROUP', 'BY')) q.group = this.list(() => this.expr());
    if (this.kw('HAVING')) q.having = this.expr();
    if (this.kw('WINDOW')) this.list(() => { const n = this.ident(); this.needKw('AS'); q.windows.set(n, this.windowSpec()); });
    return q;
  }
  windowSpec() { // ([基底視窗] [PARTITION BY ...] [ORDER BY ...] [ROWS | RANGE ...])
    return this.parens(() => {
      const w = { base: null, part: [], order: [], frame: null };
      if (this.tok.t === 'qid' || (this.tok.t === 'id' && !['PARTITION', 'ORDER', 'ROWS', 'RANGE', 'GROUPS'].includes(this.tok.u))) w.base = this.ident();
      if (this.kw('PARTITION', 'BY')) w.part = this.list(() => this.expr());
      if (this.kw('ORDER', 'BY')) w.order = this.orderList();
      if (this.isKw('GROUPS')) unsupported($t`不支援 GROUPS 視窗範圍`);
      if (this.isKw('ROWS', 'RANGE')) {
        const rows = this.tok.u === 'ROWS'; this.p++;
        const bound = () => {
          if (this.kw('CURRENT', 'ROW')) return 0;
          if (!rows && !this.isKw('UNBOUNDED')) unsupported($t`RANGE 只支援 UNBOUNDED 與 CURRENT ROW，請改用 ROWS`);
          const n = this.kw('UNBOUNDED') ? Infinity : this.limitNum();
          if (this.kw('PRECEDING')) return -n;
          this.needKw('FOLLOWING'); return n;
        };
        const between = this.kw('BETWEEN'), lo = bound();
        let hi = 0;
        if (between) { this.needKw('AND'); hi = bound(); }
        if (lo === Infinity || hi === -Infinity || lo > hi) fail('ER_WINDOW_FRAME_ILLEGAL', $t`視窗範圍的起點不可晚於終點`);
        w.frame = { rows, lo, hi };
      }
      return w;
    });
  }

  assignments() {
    return this.list(() => {
      const path = [this.ident()];
      while (this.op('.')) path.push(this.ident());
      this.needOp('=');
      return { path, e: this.isKw('DEFAULT') && this.kw('DEFAULT') ? { t: 'default' } : this.expr() };
    });
  }
  insert(replace) {
    const ignore = this.kw('IGNORE'); this.kw('INTO');
    const q = { t: 'insert', replace, ignore, table: this.tableName(), cols: null, rows: null, sel: null, obj: null, dup: null };
    if (this.kw('SET')) {
      if (this.tok.t === 'param') {
        q.obj = this.param();
        if (!q.obj || typeof q.obj !== 'object') fail('ER_WRONG_ARGUMENTS', $t`INSERT ... SET ? 的參數必須是物件`);
      } else {
        const a = this.assignments();
        q.cols = a.map(x => x.path.join('.')); q.rows = [a.map(x => x.e)];
      }
    } else {
      if (this.isOp('(') && !this.isQuery()) q.cols = this.parens(() => this.isOp(')') ? [] : this.list(() => this.ident()));
      if (this.isKw('WITH') || this.isQuery()) q.sel = this.query();
      else {
        if (!this.kw('VALUES')) this.needKw('VALUE');
        q.rows = this.list(() => this.parens(() => this.isOp(')') ? [] : this.list(() => this.kw('DEFAULT') ? { t: 'default' } : this.expr())));
      }
    }
    if (this.kw('ON', 'DUPLICATE', 'KEY', 'UPDATE')) q.dup = this.assignments();
    return q;
  }

  show() {
    this.kw('FULL');
    const like = () => {
      if (!this.kw('LIKE')) return null;
      if (this.tok.t !== 'str') this.err();
      this.p++; return this.toks[this.p - 1].v;
    };
    if (this.kw('DATABASES') || this.kw('SCHEMAS')) return { t: 'showdb', like: like() };
    if (this.kw('TABLES')) return { t: 'showtables', like: like() };
    if (this.kw('CREATE', 'TABLE')) return { t: 'showcreate', table: this.tableName() };
    const cols = this.kw('COLUMNS') || this.kw('FIELDS');
    if (cols || this.kw('INDEX') || this.kw('INDEXES') || this.kw('KEYS')) {
      if (!this.kw('FROM')) this.needKw('IN');
      return { t: cols ? 'describe' : 'showindex', table: this.tableName() };
    }
    this.err();
  }

  idxCols() {
    return this.parens(() => this.list(() => {
      let n = this.ident();
      while (this.op('.')) n += '.' + this.ident();
      if (this.op('(')) { this.p++; this.needOp(')'); } // 前綴長度沒有意義，略過
      if (!this.kw('ASC')) this.kw('DESC');
      return n;
    }));
  }
  indexDef() { // INDEX / KEY / UNIQUE [KEY]，不是索引定義則回傳 null
    let unique = false;
    if (this.isKw('FULLTEXT', 'SPATIAL')) unsupported($t`不支援 FULLTEXT / SPATIAL 索引`);
    if (this.kw('UNIQUE')) { unique = true; if (!this.kw('KEY')) this.kw('INDEX'); }
    else if (!this.kw('INDEX') && !this.kw('KEY')) return null;
    const name = this.isOp('(') ? null : this.ident(), cols = this.idxCols();
    return { name: name ?? cols.join('_'), cols, unique };
  }
  /** CHECK 之後的部分；運算式以原始文字保存 */
  checkDef(name) {
    this.needOp('(');
    const s = this.tok.s, pi = this.pi; this.expr();
    if (this.pi !== pi) fail('ER_WRONG_ARGUMENTS', $t`CHECK 不可使用 ? 參數`);
    const expr = this.src.slice(s, this.toks[this.p - 1].e);
    this.needOp(')');
    const off = this.kw('NOT', 'ENFORCED'); if (!off) this.kw('ENFORCED');
    return { name, expr, enforced: !off };
  }
  /** REFERENCES 父表 (欄位) [ON DELETE ...] [ON UPDATE ...] */
  refDef(name, cols) {
    this.needKw('REFERENCES');
    const f = { name, cols, ref: this.tableName(), refCols: this.idxCols(), onDelete: 'NO ACTION', onUpdate: 'NO ACTION' };
    if (f.refCols.length !== cols.length) fail('ER_WRONG_FK_DEF', $t`外來鍵與參照欄位的數量不同`);
    if (this.kw('MATCH')) this.ident();
    while (this.kw('ON')) {
      const k = this.kw('DELETE') ? 'onDelete' : (this.needKw('UPDATE'), 'onUpdate');
      if (this.kw('SET', 'DEFAULT')) unsupported($t`不支援 SET DEFAULT（InnoDB 也不支援）`);
      f[k] = this.kw('CASCADE') ? 'CASCADE' : this.kw('SET', 'NULL') ? 'SET NULL' : this.kw('RESTRICT') ? 'RESTRICT' : (this.needKw('NO', 'ACTION'), 'NO ACTION');
    }
    return f;
  }
  /** [CONSTRAINT [名稱]] FOREIGN KEY | CHECK | PRIMARY KEY | UNIQUE；都不是則回傳 null */
  constraintDef() {
    const named = this.kw('CONSTRAINT');
    const name = named && !this.isKw('FOREIGN', 'CHECK', 'PRIMARY', 'UNIQUE') ? this.ident() : null;
    if (this.kw('FOREIGN', 'KEY')) { const n = this.isOp('(') ? null : this.ident(); return { fk: this.refDef(name ?? n, this.idxCols()) }; }
    if (this.kw('CHECK')) return { check: this.checkDef(name) };
    if (this.kw('PRIMARY', 'KEY')) return { pk: this.idxCols() };
    if (!named) return null;
    if (!this.isKw('UNIQUE')) this.err();
    const idx = this.indexDef();
    return { idx: { ...idx, name: name ?? idx.name } };
  }
  colPos() { // ALTER TABLE 的 FIRST / AFTER 欄位
    return this.kw('FIRST') ? { first: true } : this.kw('AFTER') ? { after: this.ident() } : null;
  }
  columnDef() {
    const c = { name: this.ident(), type: '', args: null, nullable: true, default: null, auto: false };
    if (c.name === '_key' || c.name === '_value') fail('ER_WRONG_COLUMN_NAME', $t`${c.name} 是保留的虛擬欄位名稱`);
    if (this.tok.t !== 'id') this.err();
    c.type = this.tok.u; this.p++;
    if (!knownType(c.type)) fail('ER_PARSE_ERROR', $t`不認得的欄位型別 ${c.type}`);
    if (this.isOp('(')) c.args = this.parens(() => this.list(() => {
      if (this.tok.t !== 'num' && this.tok.t !== 'str') this.err();
      this.p++; return this.toks[this.p - 1].v;
    }));
    let pk = false, unique = false, fk = null; const checks = [];
    for (;;) {
      if (this.kw('NOT', 'NULL')) c.nullable = false;
      else if (this.kw('NULL')) c.nullable = true;
      else if (this.kw('AUTO_INCREMENT')) c.auto = true;
      else if (this.kw('PRIMARY', 'KEY')) pk = true;
      else if (this.kw('UNIQUE')) { this.kw('KEY'); unique = true; }
      else if (this.kw('UNSIGNED') || this.kw('ZEROFILL')) c.unsigned = true;
      else if (this.kw('SIGNED'));
      else if (this.kw('CONSTRAINT')) { const n = this.isKw('CHECK') ? null : this.ident(); this.needKw('CHECK'); checks.push(this.checkDef(n)); }
      else if (this.kw('CHECK')) checks.push(this.checkDef(null));
      else if (this.isKw('REFERENCES')) fk = this.refDef(null, [c.name]);
      else if (this.kw('COMMENT')) { if (this.tok.t !== 'str') this.err(); c.comment = this.tok.v; this.p++; }
      else if (this.kw('CHARACTER', 'SET') || this.kw('CHARSET') || this.kw('COLLATE')) this.ident();
      else if (this.kw('ON', 'UPDATE')) { this.now(); c.onUpdate = true; }
      else if (this.kw('DEFAULT')) {
        if (this.isKw('CURRENT_TIMESTAMP', 'NOW')) { this.now(); c.default = { now: true }; }
        else c.default = evalConst(this.unary());
      } else break;
    }
    if (c.default !== null && !c.default.now) c.default = coerce(c, c.default);
    return { col: c, pk, unique, fk, checks };
  }
  now() {
    if (!this.kw('CURRENT_TIMESTAMP')) this.needKw('NOW');
    if (this.op('(')) { if (this.tok.t === 'num') this.p++; this.needOp(')'); }
  }

  create() {
    if (this.kw('DATABASE') || this.kw('SCHEMA')) {
      const ine = this.kw('IF', 'NOT', 'EXISTS');
      const q = { t: 'createdb', ine, db: this.ident() };
      while (this.isKw('DEFAULT', 'CHARACTER', 'CHARSET', 'COLLATE')) { this.p++; this.kw('SET'); this.op('='); if (!this.isKw('CHARACTER', 'CHARSET', 'COLLATE')) this.ident(); }
      return q;
    }
    if (this.isKw('UNIQUE', 'INDEX')) {
      const unique = this.kw('UNIQUE'); this.needKw('INDEX');
      const name = this.ident(); this.needKw('ON');
      const table = this.tableName();
      return { t: 'alter', table, acts: [{ a: 'addindex', idx: { name, cols: this.idxCols(), unique } }] };
    }
    this.needKw('TABLE');
    const q = { t: 'create', ine: this.kw('IF', 'NOT', 'EXISTS'), table: this.tableName(), cols: [], pk: null, idx: [], fks: [], checks: [] };
    this.parens(() => this.list(() => {
      const k = this.constraintDef();
      if (k?.pk) { if (q.pk) fail('ER_MULTIPLE_PRI_KEY', $t`定義了多個主鍵`); q.pk = k.pk; return; }
      if (k?.fk) { q.fks.push(k.fk); return; }
      if (k?.check) { q.checks.push(k.check); return; }
      const ix = k?.idx || this.indexDef();
      if (ix) { q.idx.push(ix); return; }
      const d = this.columnDef();
      if (q.cols.some(c => c.name.toLowerCase() === d.col.name.toLowerCase())) fail('ER_DUP_FIELDNAME', $t`欄位名稱重複 '${d.col.name}'`);
      q.cols.push(d.col);
      if (d.pk) { if (q.pk) fail('ER_MULTIPLE_PRI_KEY', $t`定義了多個主鍵`); q.pk = [d.col.name]; }
      if (d.unique) q.idx.push({ name: d.col.name, cols: [d.col.name], unique: true });
      if (d.fk) q.fks.push(d.fk);
      q.checks.push(...d.checks);
    }));
    while (this.tok.t === 'id') { // ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 …：接受但忽略
      this.p++;
      if (this.op('=')) this.p++;
    }
    return q;
  }
  drop() {
    if (this.kw('DATABASE') || this.kw('SCHEMA')) return { t: 'dropdb', ie: this.kw('IF', 'EXISTS'), db: this.ident() };
    if (this.kw('INDEX')) { const name = this.ident(); this.needKw('ON'); return { t: 'alter', table: this.tableName(), acts: [{ a: 'dropindex', name }] }; }
    this.needKw('TABLE');
    return { t: 'drop', ie: this.kw('IF', 'EXISTS'), tables: this.list(() => this.tableName()) };
  }
  alter() {
    this.needKw('TABLE');
    const table = this.tableName();
    const acts = this.list(() => {
      if (this.kw('ADD')) {
        const k = this.constraintDef(), idx = k?.idx || (k ? null : this.indexDef());
        if (idx) return { a: 'addindex', idx };
        if (k?.pk) unsupported($t`建表後不能新增主鍵`);
        if (k) return { a: 'addcons', ...k };
        this.kw('COLUMN');
        const d = this.columnDef();
        if (d.pk || d.col.auto) unsupported($t`IndexedDB 建立後不能新增主鍵或 AUTO_INCREMENT 欄位`);
        return { a: 'addcol', ...d, pos: this.colPos() };
      }
      if (this.kw('DROP')) {
        if (this.kw('INDEX') || this.kw('KEY')) return { a: 'dropindex', name: this.ident() };
        if (this.isKw('PRIMARY')) unsupported($t`建表後不能移除主鍵`);
        if (this.kw('FOREIGN', 'KEY')) return { a: 'dropcons', kind: 'fk', name: this.ident() };
        if (this.kw('CHECK')) return { a: 'dropcons', kind: 'check', name: this.ident() };
        if (this.kw('CONSTRAINT')) return { a: 'dropcons', kind: null, name: this.ident() };
        this.kw('COLUMN');
        return { a: 'dropcol', name: this.ident() };
      }
      if (this.kw('RENAME', 'COLUMN')) { const name = this.ident(); this.needKw('TO'); return { a: 'modcol', name, to: this.ident() }; }
      if (this.kw('RENAME')) { if (!this.kw('TO')) this.kw('AS'); return { a: 'rename', to: this.tableName() }; }
      if (this.isKw('MODIFY', 'CHANGE')) {
        const change = this.kw('CHANGE'); if (!change) this.kw('MODIFY');
        this.kw('COLUMN');
        const name = change ? this.ident() : this.tok.v, d = this.columnDef();
        if (d.pk) unsupported($t`建表後不能新增主鍵`);
        return { a: 'modcol', name, to: change ? d.col.name : null, ...d, pos: this.colPos() };
      }
      this.err();
    });
    return { t: 'alter', table, acts };
  }

  /* 運算式，優先序由低到高 */
  expr() {
    let a = this.xorE();
    while (this.kw('OR') || this.op('||')) a = { t: 'bin', op: 'OR', a, b: this.xorE() };
    return a;
  }
  xorE() { let a = this.andE(); while (this.kw('XOR')) a = { t: 'bin', op: 'XOR', a, b: this.andE() }; return a; }
  andE() {
    let a = this.notE();
    while (this.kw('AND') || this.op('&&')) a = { t: 'bin', op: 'AND', a, b: this.notE() };
    return a;
  }
  notE() { return this.kw('NOT') ? { t: 'un', op: 'NOT', a: this.notE() } : this.cmpE(); }
  cmpE() {
    let a = this.addE();
    for (;;) {
      if (this.tok.t === 'op' && ['=', '<=>', '!=', '<>', '<', '>', '<=', '>='].includes(this.tok.v)) {
        const op = this.tok.v === '<>' ? '!=' : this.tok.v; this.p++;
        a = { t: 'bin', op, a, b: this.addE() }; continue;
      }
      if (this.kw('IS')) {
        const not = this.kw('NOT');
        const what = this.kw('NULL') ? null : this.kw('TRUE') ? true : this.kw('FALSE') ? false : this.err();
        a = { t: 'is', a, what, not }; continue;
      }
      const not = this.isKw('NOT') && ['IN', 'LIKE', 'BETWEEN', 'REGEXP', 'RLIKE'].includes(this.peek().u) && this.kw('NOT');
      if (this.kw('IN')) {
        this.needOp('(');
        const sub = this.subquery();
        if (sub) a = { t: 'in', a, list: null, sub, not };
        else {
          const list = [].concat(...this.list(() => {
            if (this.tok.t === 'param' && Array.isArray(this.params[this.pi])) return this.param().map(v => ({ t: 'lit', v }));
            return [this.expr()];
          }));
          a = { t: 'in', a, list, not };
        }
        this.needOp(')'); continue;
      }
      if (this.kw('LIKE')) { a = { t: 'like', a, b: this.addE(), not }; continue; }
      if (this.kw('REGEXP') || this.kw('RLIKE')) { a = { t: 'like', re: true, a, b: this.addE(), not }; continue; }
      if (this.kw('BETWEEN')) {
        const lo = this.addE(); this.needKw('AND'); const hi = this.addE();
        a = { t: 'bin', op: 'AND', a: { t: 'bin', op: '>=', a, b: lo }, b: { t: 'bin', op: '<=', a, b: hi } };
        if (not) a = { t: 'un', op: 'NOT', a };
        continue;
      }
      return a;
    }
  }
  addE() {
    let a = this.mulE();
    while (this.isOp('+') || this.isOp('-')) {
      const op = this.tok.v; this.p++;
      if (this.isKw('INTERVAL')) {
        this.p++;
        const n = this.addE();
        if (this.tok.t !== 'id') this.err();
        a = { t: 'fn', name: 'DATE_ADD', args: [a, op === '-' ? { t: 'un', op: '-', a: n } : n, { t: 'lit', v: this.tok.u }] };
        this.p++;
      } else a = { t: 'bin', op, a, b: this.mulE() };
    }
    return a;
  }
  mulE() {
    let a = this.unary();
    for (;;) {
      let op = null;
      if (this.isOp('*') || this.isOp('/') || this.isOp('%')) op = this.tok.v;
      else if (this.isKw('DIV')) op = 'DIV';
      else if (this.isKw('MOD')) op = '%';
      if (!op) return a;
      this.p++; a = { t: 'bin', op, a, b: this.unary() };
    }
  }
  unary() {
    if (this.op('-')) return { t: 'un', op: '-', a: this.unary() };
    if (this.op('+')) return this.unary();
    if (this.op('!')) return { t: 'un', op: 'NOT', a: this.unary() };
    if (this.isKw('BINARY')) { // 後面接運算元才是運算子，否則是欄位名稱
      const n = this.peek();
      if (['str', 'num', 'qid', 'param'].includes(n.t) || (n.t === 'id' && !NOALIAS.has(n.u))) { this.p++; return { t: 'fn', name: 'BINARY', args: [this.unary()] }; }
    }
    let a = this.primary();
    while (this.isOp('->') || this.isOp('->>')) {
      const un = this.tok.v === '->>'; this.p++;
      if (this.tok.t !== 'str') this.err();
      a = { t: 'fn', name: 'JSON_EXTRACT', args: [a, { t: 'lit', v: this.tok.v }] };
      if (un) a = { t: 'fn', name: 'JSON_UNQUOTE', args: [a] };
      this.p++;
    }
    return a;
  }
  primary() {
    const t = this.tok;
    if (t.t === 'num' || t.t === 'str') { this.p++; return { t: 'lit', v: t.v }; }
    if (t.t === 'param') return { t: 'lit', v: this.param() };
    if (this.op('(')) {
      const sel = this.subquery();
      if (sel) { this.needOp(')'); return { t: 'sub', kind: 'scalar', sel }; }
      const e = this.expr(); this.needOp(')'); return e;
    }
    if (t.t === 'id') {
      if (this.kw('NULL')) return { t: 'lit', v: null };
      if (this.kw('TRUE')) return { t: 'lit', v: true };
      if (this.kw('FALSE')) return { t: 'lit', v: false };
      if (this.kw('EXISTS')) return { t: 'sub', kind: 'exists', sel: this.parens(() => this.query()) };
      if (this.kw('CASE')) {
        const base = this.isKw('WHEN') ? null : this.expr(), whens = [];
        while (this.kw('WHEN')) { const w = this.expr(); this.needKw('THEN'); whens.push([base ? { t: 'bin', op: '=', a: base, b: w } : w, this.expr()]); }
        if (!whens.length) this.err();
        const els = this.kw('ELSE') ? this.expr() : { t: 'lit', v: null };
        this.needKw('END'); return { t: 'case', whens, els };
      }
      const n = this.peek();
      if (n.t === 'op' && n.v === '(') return this.call();
      if (this.isKw('CURRENT_TIMESTAMP', 'CURRENT_DATE')) { this.p++; return { t: 'fn', name: t.u === 'CURRENT_DATE' ? 'CURDATE' : 'NOW', args: [] }; }
    }
    const path = [this.ident()];
    while (this.op('.')) path.push(this.tok.t === 'id' ? (this.p++, this.toks[this.p - 1].v) : this.ident());
    return { t: 'col', q: path.slice(0, -1), n: path[path.length - 1] };
  }
  call() {
    const f = this.callBase(), over = this.isKw('OVER') && (this.peek().t === 'qid' || this.peek().t === 'id' || this.peek().v === '(');
    if (!over) { if (WINFN.has(f.name)) fail('ER_PARSE_ERROR', $t`${f.name}() 之後必須有 OVER (...)`); return f; }
    if (f.t !== 'agg' && !WINFN.has(f.name)) fail('ER_PARSE_ERROR', $t`${f.name} 不能當作視窗函式`);
    if (f.distinct || f.name === 'GROUP_CONCAT') unsupported($t`視窗函式不支援 DISTINCT 與 GROUP_CONCAT`);
    this.p++;
    return { t: 'win', name: f.name, args: f.args, over: this.isOp('(') ? this.windowSpec() : { base: this.ident(), part: [], order: [], frame: null } };
  }
  callBase() {
    const name = this.tok.u; this.p += 2;
    const f = { t: 'fn', name, args: [], distinct: false };
    if (name === 'CAST' || name === 'CONVERT') {
      f.name = 'CAST'; f.args = [this.expr()];
      if (name === 'CAST') this.needKw('AS'); else this.needOp(',');
      f.args.push({ t: 'lit', v: this.tok.u || this.err() }); this.p++;
      if (this.op('(')) { while (!this.op(')')) { if (this.tok.t === 'eof') this.err(); this.p++; } }
      if (!this.kw('INTEGER')) this.kw('INT');
      this.needOp(')'); return f;
    }
    if (name === 'VALUES') { f.t = 'newval'; f.n = this.ident(); this.needOp(')'); return f; }
    if (AGGS.has(name)) {
      f.t = 'agg';
      if (name === 'COUNT' && this.op('*')) { this.needOp(')'); return f; }
      f.distinct = this.kw('DISTINCT'); f.args = this.list(() => this.expr());
      if (name !== 'GROUP_CONCAT' && f.args.length > 1) unsupported($t`${name} 只接受一個參數`);
      if (name === 'GROUP_CONCAT') {
        if (this.kw('ORDER', 'BY')) f.order = this.orderList();
        if (this.kw('SEPARATOR')) { if (this.tok.t !== 'str') this.err(); f.sep = this.tok.v; this.p++; }
      }
      this.needOp(')'); return f;
    }
    if ((name === 'DATE_ADD' || name === 'DATE_SUB')) {
      const d = this.expr(); this.needOp(','); this.needKw('INTERVAL');
      let n = this.expr(); if (name === 'DATE_SUB') n = { t: 'un', op: '-', a: n };
      if (this.tok.t !== 'id') this.err();
      const unit = this.tok.u; this.p++; this.needOp(')');
      return { t: 'fn', name: 'DATE_ADD', args: [d, n, { t: 'lit', v: unit }] };
    }
    if (!Object.hasOwn(FN, name) && name !== 'DATABASE' && !WINFN.has(name)) fail('ER_SP_DOES_NOT_EXIST', $t`函式 ${name} 不存在`);
    if (!this.isOp(')')) f.args = this.list(() => this.expr());
    this.needOp(')'); return f;
  }
}

/* ───────────── 值、比較、函式 ───────────── */

const p2 = n => String(n).padStart(2, '0');
const fmtDate = d => `${String(d.getFullYear()).padStart(4, '0')}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const fmtTime = d => `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
const fmtDT = d => `${fmtDate(d)} ${fmtTime(d)}`;
const isDate = v => v instanceof Date;
const isPlain = v => v !== null && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const D10 = /^\d{4}-\d\d-\d\d$/, D19 = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d(:\d\d)?/;

function toDate(v) {
  if (isDate(v)) return isNaN(v) ? null : v;
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.\d+)?)?(Z|[+-]\d\d:?\d\d)?)?$/.exec(String(v).trim());
  if (!m) return null;
  if (m[7]) { const z = new Date(String(v).trim().replace(' ', 'T')); return isNaN(z) ? null : z; }
  const d = new Date(+m[1], m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
  if (+m[1] < 100) d.setFullYear(+m[1]);
  return d.getMonth() === m[2] - 1 && d.getDate() === +m[3] && +(m[4] || 0) < 24 && +(m[5] || 0) < 60 && +(m[6] || 0) < 60 ? d : null;
}
const strictNum = s => /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/.test(s) ? Number(s) : NaN;
const toStr = v => typeof v === 'string' ? v : typeof v === 'boolean' ? (v ? '1' : '0') : isDate(v) ? (isNaN(v) ? '' : fmtDT(v)) : typeof v === 'object' ? JSON.stringify(v) : String(v);
const toNum = v => typeof v === 'number' ? v : typeof v === 'boolean' ? +v : isDate(v) ? v.getTime() : typeof v === 'bigint' ? Number(v) : parseFloat(v) || 0;
const truth = v => v === null || v === undefined ? null : typeof v === 'object' ? true : toNum(v) !== 0;

/** 回傳 <0、0、>0；任一為 NULL 或無法比較則回傳 NaN */
function cmp(a, b) {
  if (a === null || b === null || a === undefined || b === undefined) return NaN;
  if (typeof a === 'boolean') a = +a;
  if (typeof b === 'boolean') b = +b;
  if (isDate(a) && isDate(b)) return a - b;
  if (isDate(a)) a = typeof b === 'number' ? a.getTime() : toStr(a);
  if (isDate(b)) b = typeof a === 'number' ? b.getTime() : toStr(b);
  if (typeof a === 'object' || typeof b === 'object') {
    try { return indexedDB.cmp(a, b); } catch { a = toStr(a); b = toStr(b); }
  }
  if (typeof a === 'string' && typeof b === 'string') {
    if (D10.test(a) && D19.test(b)) a += ' 00:00:00';
    else if (D10.test(b) && D19.test(a)) b += ' 00:00:00';
  } else {
    if (typeof a === 'string') a = strictNum(a);
    if (typeof b === 'string') b = strictNum(b);
  }
  return a < b ? -1 : a > b ? 1 : a == b ? 0 : NaN;
}
const isNil = v => v === null || v === undefined;
function sortCmp(a, b) {
  if (isNil(a) || isNil(b)) return isNil(a) ? (isNil(b) ? 0 : -1) : 1;
  const c = cmp(a, b);
  if (!Number.isNaN(c)) return c;
  const x = toStr(a), y = toStr(b);
  return x < y ? -1 : x > y ? 1 : 0;
}
const keyEq = (a, b) => { try { return indexedDB.cmp(a, b) === 0; } catch { return false; } };
/** 雜湊分桶用：cmp 相等的值必定同桶 */
const bucket = v => {
  const s = toStr(v), n = strictNum(s);
  return Number.isNaN(n) ? 's' + (D10.test(s) ? s + ' 00:00:00' : s.replace('T', ' ')) : 'n' + n;
};
const groupKey = vs => JSON.stringify(vs.map(v => isNil(v) ? null : typeof v === 'object' && !isDate(v) ? ['o', JSON.stringify(v)] : bucket(v)));

const likeCache = new Map();
function likeRe(p, re, cs) {
  const k = (re ? 'r' : 'l') + (cs ? 'c' : 'i') + p;
  let r = likeCache.get(k);
  if (!r) {
    if (re) { try { r = new RegExp(p, cs ? '' : 'i'); } catch { fail('ER_REGEXP_ERROR', $t`無效的正規表示式 '${p}'`); } }
    else {
      let s = '';
      for (let i = 0; i < p.length; i++) {
        const c = p[i];
        if (c === '\\' && i + 1 < p.length) s += p[++i].replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
        else s += c === '%' ? '.*' : c === '_' ? '.' : c.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
      }
      r = new RegExp('^' + s + '$', cs ? 's' : 'is');
    }
    if (likeCache.size > 200) likeCache.clear();
    likeCache.set(k, r);
  }
  return r;
}

function jsonPath(v, path) {
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return null; } }
  if (path[0] !== '$') fail('ER_INVALID_JSON_PATH', $t`無效的 JSON 路徑 '${path}'`);
  const re = /\.(?:"([^"]+)"|([^.[\]]+))|\[(\d+)\]/y;
  re.lastIndex = 1;
  while (re.lastIndex < path.length) {
    const m = re.exec(path);
    if (!m) fail('ER_INVALID_JSON_PATH', $t`無效的 JSON 路徑 '${path}'`);
    v = v?.[m[1] ?? m[2] ?? +m[3]];
    if (isNil(v)) return null;
  }
  return v;
}
const datePart = f => v => { const d = toDate(v); return d ? f(d) : null; };
const roundTo = (x, n = 0) => { const s = Math.sign(x), r = Number(Math.round(Number(Math.abs(x) + 'e' + n)) + 'e' + -n); return Number.isNaN(r) ? x : s * r; };
const MONTHS = 'January February March April May June July August September October November December'.split(' ');
const DAYS = 'Sunday Monday Tuesday Wednesday Thursday Friday Saturday'.split(' ');
const UNITS = { SECOND: 1e3, MINUTE: 6e4, HOUR: 36e5 };
const substr = (s, p, n) => { s = toStr(s); p = Math.trunc(toNum(p)); if (!p) return ''; const i = p > 0 ? p - 1 : s.length + p; return i < 0 ? '' : s.substr(i, n === undefined ? undefined : Math.max(0, toNum(n))); };

// 任一參數為 NULL 時回傳 NULL；NULL_OK 內的函式自行處理
const NULL_OK = new Set(['IFNULL', 'COALESCE', 'NULLIF', 'IF', 'CONCAT_WS', 'ISNULL']);
const FN = {
  CONCAT: (...a) => a.map(toStr).join(''),
  CONCAT_WS: (s, ...a) => isNil(s) ? null : a.filter(x => !isNil(x)).map(toStr).join(toStr(s)),
  LOWER: s => toStr(s).toLowerCase(), LCASE: s => toStr(s).toLowerCase(),
  UPPER: s => toStr(s).toUpperCase(), UCASE: s => toStr(s).toUpperCase(),
  LENGTH: s => new TextEncoder().encode(toStr(s)).length,
  CHAR_LENGTH: s => [...toStr(s)].length,
  SUBSTRING: substr, SUBSTR: substr, MID: substr,
  LEFT: (s, n) => toStr(s).slice(0, Math.max(0, toNum(n))),
  RIGHT: (s, n) => { n = toNum(n); return n > 0 ? toStr(s).slice(-n) : ''; },
  TRIM: s => toStr(s).replace(/^ +| +$/g, ''), LTRIM: s => toStr(s).replace(/^ +/, ''), RTRIM: s => toStr(s).replace(/ +$/, ''),
  REPLACE: (s, a, b) => toStr(a) === '' ? toStr(s) : toStr(s).split(toStr(a)).join(toStr(b)),
  REVERSE: s => [...toStr(s)].reverse().join(''),
  REPEAT: (s, n) => toStr(s).repeat(Math.max(0, toNum(n))),
  INSTR: (s, x) => toStr(s).toLowerCase().indexOf(toStr(x).toLowerCase()) + 1,
  LOCATE: (x, s) => toStr(s).toLowerCase().indexOf(toStr(x).toLowerCase()) + 1,
  LPAD: (s, n, p) => toStr(s).slice(0, n).padStart(n, toStr(p)), RPAD: (s, n, p) => toStr(s).slice(0, n).padEnd(n, toStr(p)),
  ABS: x => Math.abs(toNum(x)), SIGN: x => Math.sign(toNum(x)), ROUND: (x, n) => roundTo(toNum(x), n === undefined ? 0 : toNum(n)),
  FLOOR: x => Math.floor(toNum(x)), CEIL: x => Math.ceil(toNum(x)), CEILING: x => Math.ceil(toNum(x)),
  TRUNCATE: (x, n) => Math.trunc(toNum(x) * 10 ** n) / 10 ** n,
  MOD: (a, b) => toNum(b) === 0 ? null : toNum(a) % toNum(b),
  POW: (a, b) => toNum(a) ** toNum(b), POWER: (a, b) => toNum(a) ** toNum(b),
  SQRT: x => toNum(x) < 0 ? null : Math.sqrt(toNum(x)), RAND: () => Math.random(),
  GREATEST: (...a) => a.reduce((x, y) => sortCmp(x, y) >= 0 ? x : y), LEAST: (...a) => a.reduce((x, y) => sortCmp(x, y) <= 0 ? x : y),
  IFNULL: (a, b) => isNil(a) ? b : a, COALESCE: (...a) => a.find(x => !isNil(x)) ?? null,
  NULLIF: (a, b) => cmp(a, b) === 0 ? null : a, IF: (c, a, b) => truth(c) ? a : b, ISNULL: a => +isNil(a),
  NOW: () => fmtDT(new Date()), CURDATE: () => fmtDate(new Date()), CURTIME: () => fmtTime(new Date()),
  DATE: datePart(fmtDate), TIME: datePart(fmtTime), YEAR: datePart(d => d.getFullYear()), MONTH: datePart(d => d.getMonth() + 1),
  DAY: datePart(d => d.getDate()), DAYOFMONTH: datePart(d => d.getDate()), DAYOFWEEK: datePart(d => d.getDay() + 1),
  HOUR: datePart(d => d.getHours()), MINUTE: datePart(d => d.getMinutes()), SECOND: datePart(d => d.getSeconds()),
  DATEDIFF: (a, b) => { a = toDate(a); b = toDate(b); return a && b ? Math.round((Date.UTC(a.getFullYear(), a.getMonth(), a.getDate()) - Date.UTC(b.getFullYear(), b.getMonth(), b.getDate())) / 864e5) : null; },
  DATE_ADD: (v, n, unit) => {
    let d = toDate(v); if (!d) return null;
    d = new Date(d); n = toNum(n);
    if (UNITS[unit]) d = new Date(d.getTime() + n * UNITS[unit]);
    else if (unit === 'DAY' || unit === 'WEEK') d.setDate(d.getDate() + n * (unit === 'WEEK' ? 7 : 1));
    else if (unit === 'MONTH' || unit === 'YEAR') {
      const day = d.getDate();
      d.setDate(1); d.setMonth(d.getMonth() + n * (unit === 'YEAR' ? 12 : 1));
      d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate())); // 1/31 + 1 個月 = 2 月底
    } else unsupported($t`不支援的 INTERVAL 單位 ${unit}`);
    return typeof v === 'string' && D10.test(v) && !UNITS[unit] ? fmtDate(d) : fmtDT(d);
  },
  DATE_FORMAT: (v, f) => {
    const d = toDate(v); if (!d) return null;
    const h12 = d.getHours() % 12 || 12;
    const m = { Y: d.getFullYear(), y: p2(d.getFullYear() % 100), m: p2(d.getMonth() + 1), c: d.getMonth() + 1, d: p2(d.getDate()), e: d.getDate(), H: p2(d.getHours()), k: d.getHours(), h: p2(h12), l: h12, i: p2(d.getMinutes()), s: p2(d.getSeconds()), S: p2(d.getSeconds()), p: d.getHours() < 12 ? 'AM' : 'PM', M: MONTHS[d.getMonth()], b: MONTHS[d.getMonth()].slice(0, 3), W: DAYS[d.getDay()], a: DAYS[d.getDay()].slice(0, 3), T: fmtTime(d) };
    return toStr(f).replace(/%(.)/g, (_, c) => m[c] ?? c);
  },
  UNIX_TIMESTAMP: v => { const d = v === undefined ? new Date() : toDate(v); return d ? Math.floor(d / 1000) : null; },
  FROM_UNIXTIME: n => fmtDT(new Date(toNum(n) * 1000)),
  JSON_EXTRACT: (v, p) => jsonPath(v, p), JSON_UNQUOTE: v => typeof v === 'boolean' ? String(v) : toStr(v),
  JSON_LENGTH: v => { if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return null; } } return Array.isArray(v) ? v.length : typeof v === 'object' ? Object.keys(v).length : 1; },
  CAST: (v, t) => {
    if (t === 'SIGNED' || t === 'UNSIGNED' || INT.has(t)) return Math.trunc(toNum(v));
    if (REAL.has(t)) return toNum(v);
    if (t === 'DATE') return FN.DATE(v);
    if (t === 'DATETIME') { const d = toDate(v); return d ? fmtDT(d) : null; }
    if (t === 'JSON') { try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { fail('ER_INVALID_JSON_TEXT', $t`無效的 JSON 文字`); } }
    return toStr(v);
  },
  UUID: () => global.crypto?.randomUUID?.() ?? 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => (Math.random() * 16 | 0).toString(16)),
  BINARY: v => toStr(v),
  VERSION: () => 'idb-sql 1.0',
};

/** 依欄位型別轉換寫入值；不合法就拋錯（等同 MySQL strict mode） */
function coerce(c, v) {
  if (isNil(v)) return null;
  const bad = () => fail('ER_TRUNCATED_WRONG_VALUE_FOR_FIELD', $t`欄位 '${c.name}'（${c.type}）的值不正確：'${toStr(v).slice(0, 60)}'`);
  if (INT.has(c.type) || REAL.has(c.type)) {
    let n = typeof v === 'boolean' ? +v : typeof v === 'string' ? strictNum(v) : typeof v === 'number' || typeof v === 'bigint' ? Number(v) : NaN;
    if (!Number.isFinite(n)) bad();
    if (c.unsigned && n < 0) fail('ER_WARN_DATA_OUT_OF_RANGE', $t`欄位 '${c.name}' 是 UNSIGNED，不可為負數`);
    if (INT.has(c.type)) return roundTo(n);
    return c.args && /^(DEC|NUM)/.test(c.type) ? roundTo(n, c.args[1] || 0) : n;
  }
  if (TEXT.has(c.type)) {
    const s = toStr(v);
    if (c.type === 'ENUM') { if (c.args && !c.args.includes(s)) bad(); }
    else if (c.args && /CHAR$/.test(c.type) && [...s].length > c.args[0]) fail('ER_DATA_TOO_LONG', $t`欄位 '${c.name}' 的資料過長（上限 ${c.args[0]} 字元）`);
    return s;
  }
  if (c.type === 'TIME') {
    if (isDate(v)) return fmtTime(v);
    const m = /^(-?\d{1,3}):([0-5]\d)(?::([0-5]\d))?$/.exec(toStr(v).trim());
    return m ? `${m[1].padStart(2, '0')}:${m[2]}:${m[3] || '00'}` : bad();
  }
  if (TIME.has(c.type)) { const d = toDate(v); return d ? (c.type === 'DATE' ? fmtDate(d) : fmtDT(d)) : bad(); }
  if (c.type === 'JSON') {
    if (typeof v !== 'string') return v;
    try { return JSON.parse(v); } catch { fail('ER_INVALID_JSON_TEXT', $t`欄位 '${c.name}' 的 JSON 文字無效`); }
  }
  return v;
}

/* ───────────── 編譯運算式為函式 ─────────────
 * ctx = { r: [各表的值], k: [各表的主鍵], g: 群組內的 ctx 陣列, nv: ON DUPLICATE 的新值 } */

const EMPTY_SCOPE = { tables: [], agg: false };
const evalConst = node => compile(node, EMPTY_SCOPE)({ r: [], k: [] });
const isObjRow = v => isPlain(v);

/** scope = { tables, agg, parent: 外層查詢的 scope, q: { corr: 是否參照外層 }, using: USING 合併的欄位, ctes, wins, windows, db } */

/** 找出欄位屬於哪個表：回傳 { i, path, depth }，path 為 null 代表 _key，depth 是往外幾層查詢 */
function resolve(node, scope) {
  if (node.at) return node.at;
  const { q, n } = node, path = [...q, n];
  for (let s = scope, depth = 0; s; s = s.parent, depth++) {
    const r = lookup(s, q, path);
    if (!r) continue;
    for (let x = scope; x !== s; x = x.parent) x.q.corr = true;
    return depth ? { ...r, depth } : r;
  }
  fail('ER_BAD_FIELD_ERROR', $t`未知的欄位 '${path.join('.')}'`);
}
function colIn(t, i, path) {
  if (path.length === 1 && path[0] === '_key' && !t.rows) return { i, path: null };
  if (!t.cols) return { i, path };
  const c = t.cols.find(c => c.name === path[0]) || t.cols.find(c => c.name.toLowerCase() === path[0].toLowerCase());
  return c ? { i, path: [c.name, ...path.slice(1)] } : null;
}
/** 在單一層查詢裡找欄位，找不到回傳 null */
function lookup(scope, q, path) {
  const ts = scope.tables, full = path.join('.');
  const ambiguous = () => fail('ER_NON_UNIQ_ERROR', $t`欄位 '${full}' 不明確，請加上資料表名稱`);
  if (q.length) {
    const i = ts.findIndex(t => t.alias === q[0]);
    if (i >= 0) return colIn(ts[i], i, path.slice(1)) || fail('ER_BAD_FIELD_ERROR', $t`未知的欄位 '${full}'`);
    for (let p = scope.parent; p; p = p.parent) if (p.tables.some(t => t.alias === q[0])) return null;
  }
  if (path[0] === '_key') {
    const c = ts.map((t, i) => t.rows ? colIn(t, i, path) : { i, path: null }).filter(Boolean);
    return c.length > 1 ? ambiguous() : c[0] || null;
  }
  const managed = ts.map((t, i) => t.cols ? colIn(t, i, path) : null).filter(Boolean);
  const loose = ts.map((t, i) => t.cols ? null : { i, path }).filter(Boolean);
  const m = scope.using?.get(path[0].toLowerCase());
  if (m && managed.every(x => m.set.has(x.i))) return managed.find(x => x.i === m.i) || { i: m.i, path };
  if (managed.length === 1) return managed[0];
  if (managed.length > 1 || loose.length > 1) ambiguous();
  return loose[0] || null;
}
function getter({ i, path, depth }) {
  if (depth) { const g = getter({ i, path }); return c => { for (let d = depth; d; d--) c = c.up; return g(c); }; }
  if (!path) return c => c.k[i] ?? null;
  if (path.length === 1) {
    const n = path[0];
    if (n === '_value') return c => { const v = c.r[i]; return isObjRow(v) ? v._value ?? null : v ?? null; };
    return c => { const v = c.r[i]; return isObjRow(v) ? v[n] ?? null : null; };
  }
  return c => { let v = c.r[i]; for (const p of path) { if (isNil(v)) return null; v = v[p]; } return v ?? null; };
}

function compile(node, scope) {
  const C = n => compile(n, scope);
  switch (node.t) {
    case 'lit': { const v = node.v; return () => v; }
    case 'col': return getter(resolve(node, scope));
    case 'newval': {
      if (!scope.newval) fail('ER_PARSE_ERROR', $t`VALUES() 只能用在 ON DUPLICATE KEY UPDATE`);
      resolve({ q: [], n: node.n }, scope);
      return c => c.nv[node.n] ?? null;
    }
    case 'default': fail('ER_NOT_SUPPORTED_YET', $t`DEFAULT 只能直接作為欄位的值`);
    case 'un': {
      const a = C(node.a);
      if (node.op === '-') return c => { const v = a(c); return isNil(v) ? null : -toNum(v); };
      return c => { const v = truth(a(c)); return v === null ? null : +!v; };
    }
    case 'is': {
      const a = C(node.a), { what, not } = node;
      return c => { const v = a(c); return +((what === null ? isNil(v) : truth(v) === what) !== not); };
    }
    case 'bin': return compileBin(node, scope);
    case 'in': {
      if (!node.list) unsupported($t`此處不支援子查詢`);
      const a = C(node.a), test = inTest(isKeyCol(node.a, scope), node.not), list = node.list.map(C);
      return c => { const v = a(c); return isNil(v) ? null : test(v, list, c); };
    }
    case 'subq': { // 相關子查詢：每一列各執行一次
      const { kind, run } = node, vals = c => oneCol(run(c));
      if (kind === 'exists') return c => +(run(c).matrix.length > 0);
      if (kind === 'scalar') return c => oneRow(vals(c));
      const a = C(node.a), test = inTest(isKeyCol(node.a, scope), node.not);
      return c => { const x = vals(c), v = a(c); return !x.length ? +node.not : isNil(v) ? null : test(v, x.map(y => () => y), c); };
    }
    case 'win': {
      if (!scope.wins) fail('ER_WINDOW_INVALID_WINDOW_FUNC_USE', $t`視窗函式 ${node.name} 只能用在 SELECT 清單與 ORDER BY`);
      let i = scope.wins.findIndex(w => w.node === node);
      if (i < 0) { i = scope.wins.push({ node }) - 1; scope.wins[i].f = compileWin(node, scope); }
      return c => c.w[i];
    }
    case 'like': {
      const a = C(node.a), b = C(node.b), { re, not } = node, cs = [node.a, node.b].some(x => x.t === 'fn' && x.name === 'BINARY');
      return c => { const x = a(c), y = b(c); return isNil(x) || isNil(y) ? null : +(likeRe(toStr(y), re, cs).test(toStr(x)) !== not); };
    }
    case 'case': {
      const w = node.whens.map(([x, y]) => [C(x), C(y)]), e = C(node.els);
      return c => { for (const [x, y] of w) if (truth(x(c))) return y(c); return e(c); };
    }
    case 'fn': {
      if (node.name === 'DATABASE') return () => scope.db ?? null;
      const f = FN[node.name], args = node.args.map(C), nullOk = NULL_OK.has(node.name);
      if (f.length > args.length && !['SUBSTRING', 'SUBSTR', 'MID', 'ROUND', 'UNIX_TIMESTAMP'].includes(node.name)) fail('ER_WRONG_PARAMCOUNT_TO_NATIVE_FCT', $t`函式 ${node.name} 的參數數量不正確`);
      return c => { const v = args.map(g => g(c)); return !nullOk && v.some(isNil) ? null : f(...v) ?? null; };
    }
    case 'agg': return compileAgg(node, scope);
    case 'sub': fail('ER_NOT_SUPPORTED_YET', $t`此處不支援子查詢`);
  }
  fail('ER_PARSE_ERROR', $t`無法處理的運算式`);
}
const inTest = (strict, not) => (v, list, c) => {
  let sawNull = false;
  for (const f of list) {
    const x = f(c);
    if (isNil(x)) sawNull = true;
    else if (strict ? keyEq(v, x) : cmp(v, x) === 0) return +!not;
  }
  return sawNull ? null : +not;
};
const oneCol = r => r.names.length === 1 ? r.matrix.map(m => m[0]) : fail('ER_OPERAND_COLUMNS', $t`子查詢只能回傳一個欄位`);
const oneRow = v => v.length > 1 ? fail('ER_SUBQUERY_NO_1_ROW', $t`子查詢回傳了多於一列`) : v[0] ?? null;
const isKeyCol = (n, scope) => n.t === 'col' && n.n === '_key' && resolve(n, scope).path === null;

function compileBin(node, scope) {
  const a = compile(node.a, scope), b = compile(node.b, scope), op = node.op;
  if (op === 'AND') return c => { const x = truth(a(c)); if (x === false) return 0; const y = truth(b(c)); return y === false ? 0 : x === null || y === null ? null : 1; };
  if (op === 'OR') return c => { const x = truth(a(c)); if (x) return 1; const y = truth(b(c)); return y ? 1 : x === null || y === null ? null : 0; };
  if (op === 'XOR') return c => { const x = truth(a(c)), y = truth(b(c)); return x === null || y === null ? null : +(x !== y); };
  if (op === '=' && (isKeyCol(node.a, scope) || isKeyCol(node.b, scope)) && (node.a.t === 'lit' || node.b.t === 'lit'))
    return c => { const x = a(c), y = b(c); return isNil(x) || isNil(y) ? null : +keyEq(x, y); };
  const rel = { '=': r => r === 0, '!=': r => r !== 0, '<': r => r < 0, '>': r => r > 0, '<=': r => r <= 0, '>=': r => r >= 0 }[op];
  if (rel) return c => { const x = a(c), y = b(c); return isNil(x) || isNil(y) ? null : +rel(cmp(x, y)); };
  if (op === '<=>') return c => { const x = a(c), y = b(c); return +(isNil(x) || isNil(y) ? isNil(x) && isNil(y) : cmp(x, y) === 0); };
  const ar = { '+': (x, y) => x + y, '-': (x, y) => x - y, '*': (x, y) => x * y, '/': (x, y) => y === 0 ? null : x / y, '%': (x, y) => y === 0 ? null : x % y, DIV: (x, y) => y === 0 ? null : Math.trunc(x / y) }[op];
  return c => { const x = a(c), y = b(c); return isNil(x) || isNil(y) ? null : ar(toNum(x), toNum(y)); };
}

function compileAgg(node, scope) {
  if (!scope.agg) fail('ER_INVALID_GROUP_FUNC_USE', $t`此處不可使用彙總函式 ${node.name}`);
  const inner = { ...scope, agg: false, wins: null }, args = node.args.map(n => compile(n, inner));
  const ord = (node.order || []).map(o => ({ f: compile(o.e, inner), desc: o.desc }));
  const vals = c => {
    let g = c.g;
    if (ord.length) g = sortBy(g.map(x => ({ x, s: ord.map(o => o.f(x)) })), ord).map(o => o.x);
    let v = g.map(x => args.length === 1 ? args[0](x) : (t => t.some(isNil) ? null : t.map(toStr).join(''))(args.map(f => f(x)))).filter(x => !isNil(x));
    if (node.distinct) { const s = new Set(); v = v.filter(x => { const k = groupKey([x]); return !s.has(k) && s.add(k); }); }
    return v;
  };
  const sum = v => v.reduce((s, x) => s + toNum(x), 0);
  switch (node.name) {
    case 'COUNT': return args.length ? c => vals(c).length : c => c.g.length;
    case 'SUM': return c => { const v = vals(c); return v.length ? sum(v) : null; };
    case 'AVG': return c => { const v = vals(c); return v.length ? sum(v) / v.length : null; };
    case 'MIN': return c => vals(c).reduce((x, y) => x === null || sortCmp(y, x) < 0 ? y : x, null);
    case 'MAX': return c => vals(c).reduce((x, y) => x === null || sortCmp(y, x) > 0 ? y : x, null);
    case 'GROUP_CONCAT': return c => { const v = vals(c); return v.length ? v.map(toStr).join(node.sep ?? ',') : null; };
  }
}
const sortBy = (arr, ord) => arr.sort((p, q) => { for (let i = 0; i < ord.length; i++) { const r = sortCmp(p.s[i], q.s[i]); if (r) return ord[i].desc ? -r : r; } return 0; });

/* ───────────── 視窗函式 ───────────── */

/** 合併 OVER w、OVER (w ORDER BY ...) 引用的具名視窗 */
function windowOf(o, windows, depth = 0) {
  if (!o.base) return o;
  const b = windows?.get(o.base);
  if (!b || depth > 20) fail('ER_WINDOW_NO_SUCH_WINDOW', $t`視窗 '${o.base}' 未定義`);
  const p = windowOf(b, windows, depth + 1);
  if (o.part.length || (o.order.length && p.order.length)) fail('ER_WINDOW_NO_REDEFINE_ORDER_BY', $t`不可重新定義視窗 '${o.base}' 的分割或排序`);
  return { base: null, part: p.part, order: o.order.length ? o.order : p.order, frame: o.frame || p.frame };
}
/** 回傳 f(ctxs, i)：對每個 ctx 計算結果並存入 c.w[i] */
function compileWin(node, scope) {
  const inner = { ...scope, wins: null }, C = n => compile(n, inner), { name } = node;
  const w = windowOf(node.over, scope.windows), args = node.args.map(C), [arg] = args;
  const part = w.part.map(C), ord = w.order.map(o => ({ f: C(o.e), desc: o.desc }));
  const [min, max] = { NTILE: [1, 1], LAG: [1, 3], LEAD: [1, 3], FIRST_VALUE: [1, 1], LAST_VALUE: [1, 1], NTH_VALUE: [2, 2] }[name] || (AGGS.has(name) ? [name === 'COUNT' ? 0 : 1, 1] : [0, 0]);
  if (args.length < min || args.length > max) fail('ER_WRONG_PARAMCOUNT_TO_NATIVE_FCT', $t`函式 ${name} 的參數數量不正確`);
  const count = (n, least) => { const v = evalConst(n); return Number.isInteger(v) && v >= least ? v : fail('ER_WRONG_ARGUMENTS', $t`${name} 的次數參數必須是不小於 ${least} 的整數`); };
  const num = name === 'NTILE' ? count(node.args[0], 1) : name === 'NTH_VALUE' ? count(node.args[1], 1) : /^(LAG|LEAD)$/.test(name) && node.args[1] ? count(node.args[1], 0) : 1;
  const fr = w.frame || { rows: false, lo: -Infinity, hi: 0 };

  return (ctxs, slot) => {
    const parts = new Map();
    for (const c of ctxs) { const k = groupKey(part.map(f => f(c))), p = parts.get(k); p ? p.push(c) : parts.set(k, [c]); }
    for (const p of parts.values()) {
      const xs = sortBy(p.map(c => ({ c, s: ord.map(o => o.f(c)) })), ord), n = xs.length, put = (i, v) => { xs[i].c.w[slot] = v ?? null; };
      const from = [], to = [], dense = []; // 同順位的範圍 [from, to)
      for (let i = 0, d = 0; i < n;) {
        let j = i + 1; while (j < n && xs[j].s.every((v, k) => sortCmp(v, xs[i].s[k]) === 0)) j++;
        d++;
        for (const f = i; i < j; i++) { from[i] = f; to[i] = j; dense[i] = d; }
      }
      const lo = i => Math.min(n, Math.max(0, fr.lo === -Infinity ? 0 : fr.rows ? i + fr.lo : from[i]));
      const hi = i => Math.max(0, Math.min(n, fr.hi === Infinity ? n : fr.rows ? i + fr.hi + 1 : to[i]));
      if (AGGS.has(name)) {
        const vals = xs.map(x => arg ? arg(x.c) : 1);
        let a = -1, b = 0, cnt = 0, sum = 0, best = null; // 起點不變時往後累加，否則重算
        for (let i = 0; i < n; i++) {
          const l = lo(i), h = hi(i);
          if (l !== a || h < b) { a = b = l; cnt = sum = 0; best = null; }
          for (; b < h; b++) {
            const v = vals[b]; if (isNil(v)) continue;
            cnt++;
            if (name === 'SUM' || name === 'AVG') sum += toNum(v);
            else if (name !== 'COUNT' && (best === null || (name === 'MIN' ? sortCmp(v, best) < 0 : sortCmp(v, best) > 0))) best = v;
          }
          put(i, name === 'COUNT' ? cnt : !cnt ? null : name === 'SUM' ? sum : name === 'AVG' ? sum / cnt : best);
        }
        continue;
      }
      const q = Math.floor(n / num), r = n % num, at = i => arg(xs[i].c);
      for (let i = 0; i < n; i++) {
        const l = lo(i), h = hi(i), j = name === 'LAG' ? i - num : i + num;
        switch (name) {
          case 'ROW_NUMBER': put(i, i + 1); break;
          case 'RANK': put(i, from[i] + 1); break;
          case 'DENSE_RANK': put(i, dense[i]); break;
          case 'PERCENT_RANK': put(i, n < 2 ? 0 : from[i] / (n - 1)); break;
          case 'CUME_DIST': put(i, to[i] / n); break;
          case 'NTILE': put(i, i < r * (q + 1) ? Math.floor(i / (q + 1)) + 1 : r + Math.floor((i - r * (q + 1)) / q) + 1); break;
          case 'LAG': case 'LEAD': put(i, j >= 0 && j < n ? at(j) : args[2]?.(xs[i].c)); break;
          case 'FIRST_VALUE': put(i, l < h ? at(l) : null); break;
          case 'LAST_VALUE': put(i, l < h ? at(h - 1) : null); break;
          case 'NTH_VALUE': put(i, l + num - 1 < h ? at(l + num - 1) : null); break;
        }
      }
    }
  };
}

/** 走訪 AST，f 回傳非 undefined 時取代該節點 */
function mapAst(n, f) {
  if (Array.isArray(n)) return n.map(x => mapAst(x, f));
  if (!isPlain(n)) return n;
  const r = f(n);
  if (r !== undefined) return r;
  if (n.t === 'lit' || n.t === 'select' || n.t === 'subq') return n;
  const o = {};
  for (const k in n) o[k] = mapAst(n[k], f);
  return o;
}
const has = (n, pred) => { let hit = false; mapAst(n, x => { if (hit) return x; if (pred(x)) { hit = true; return x; } }); return hit; };
const hasAgg = n => has(n, x => x.t === 'agg');
const conjuncts = n => !n ? [] : n.t === 'bin' && n.op === 'AND' ? [...conjuncts(n.a), ...conjuncts(n.b)] : [n];

/* ───────────── 索引選擇 ───────────── */

/** 把常數轉成索引鍵；回傳 undefined 代表用索引會漏資料，必須全表掃描 */
function toKey(tbl, col, v) {
  if (!tbl.cols) return typeof v === 'string' || (typeof v === 'number' && !Number.isNaN(v)) ? v : undefined;
  const c = tbl.cols.find(c => c.name === col);
  if (!c) return undefined;
  if (INT.has(c.type) || REAL.has(c.type)) {
    const n = typeof v === 'string' ? strictNum(v) : typeof v === 'boolean' ? +v : v;
    return typeof n === 'number' && !Number.isNaN(n) ? n : undefined;
  }
  if (TEXT.has(c.type)) return typeof v === 'string' && !D10.test(v) && !D19.test(v) ? v : undefined;
  if (c.type === 'DATE') return typeof v === 'string' && D10.test(v) && toDate(v) ? v : undefined;
  if (c.type === 'DATETIME' || c.type === 'TIMESTAMP') { const d = typeof v === 'string' && /^\d{4}-\d\d-\d\d( \d\d:\d\d:\d\d)?$/.test(v) && toDate(v); return d ? fmtDT(d) : undefined; }
  return undefined;
}

/** 挑選存取路徑：{ type, key: 'PRIMARY'|索引名|null, ranges: IDBKeyRange[]|null, check } */
function plan(tbl, ti, scope, where) {
  const ALL = { type: 'ALL', key: null, ranges: null };
  const cond = new Map(); // 欄位 → { eq: [鍵], lo, loOpen, hi, hiOpen }
  const at = k => { if (!cond.has(k)) cond.set(k, {}); return cond.get(k); };
  const isConst = n => !has(n, x => x.t === 'col' || x.t === 'agg' || x.t === 'newval' || x.t === 'sub' || x.t === 'subq' || x.t === 'win' || (x.t === 'fn' && (x.name === 'RAND' || x.name === 'UUID')));
  const colOf = n => { if (n.t !== 'col') return null; const r = resolve(n, scope); return r.depth || r.i !== ti ? null : r.path ? r.path.join('.') : '_key'; };
  const flip = { '<': '>', '>': '<', '<=': '>=', '>=': '<=', '=': '=' };
  for (const n of conjuncts(where)) {
    let col, op, vals;
    if (n.t === 'bin' && flip[n.op]) {
      if ((col = colOf(n.a)) && isConst(n.b)) { op = n.op; vals = [evalConst(n.b)]; }
      else if ((col = colOf(n.b)) && isConst(n.a)) { op = flip[n.op]; vals = [evalConst(n.a)]; }
      else continue;
    } else if (n.t === 'in' && !n.not && n.list && (col = colOf(n.a)) && n.list.every(isConst)) { op = '='; vals = n.list.map(evalConst).filter(v => !isNil(v)); }
    else continue;
    if (col === '_key') {
      if (op !== '=') continue;
      try { at('_key').eq ??= dedupe(vals.map(v => (indexedDB.cmp(v, v), v))); } catch { /* 不是合法的鍵 */ }
      continue;
    }
    const keys = vals.map(v => isNil(v) ? undefined : toKey(tbl, col, v));
    if (keys.includes(undefined)) continue;
    const c = at(col);
    if (op === '=') c.eq ??= dedupe(keys);
    else if (op[0] === '>') { if (c.lo === undefined) { c.lo = keys[0]; c.loOpen = op === '>'; } }
    else if (c.hi === undefined) { c.hi = keys[0]; c.hiOpen = op === '<'; }
  }
  const only = ks => ks.map(k => IDBKeyRange.only(k));
  if (cond.get('_key')?.eq) return { type: 'const', key: 'PRIMARY', ranges: only(cond.get('_key').eq) };
  const srcs = [];
  if (tbl.keyPath !== null) srcs.push({ key: 'PRIMARY', kp: tbl.keyPath, unique: true });
  for (const x of tbl.indexes) if (!x.multiEntry) srcs.push({ key: x.name, kp: x.keyPath, unique: x.unique });
  srcs.sort((a, b) => b.unique - a.unique);
  const chk = ks => tbl.cols ? null : ks.every(k => typeof k === 'number') ? 'number' : ks.every(k => typeof k === 'string') ? 'string' : 'mixed';
  let best = null;
  const offer = (score, p) => { if (p.check !== 'mixed' && (!best || score > best.score)) best = { score, p }; };
  for (const s of srcs) {
    if (Array.isArray(s.kp)) {
      const eqs = s.kp.map(k => cond.get(k)?.eq);
      if (!tbl.cols) continue;
      if (eqs.every(e => e?.length === 1)) offer(s.unique ? 4 : 3, { type: s.unique ? 'const' : 'ref', key: s.key, ranges: only([eqs.map(e => e[0])]) });
      else if (s.key === 'PRIMARY' && eqs[0]?.length === 1) { // 複合主鍵的前綴；次要索引不能這樣用，含 NULL 的列不在索引裡
        const pre = []; for (const e of eqs) { if (e?.length !== 1) break; pre.push(e[0]); }
        offer(2, { type: 'ref', key: s.key, ranges: [IDBKeyRange.bound(pre, [...pre, []])] });
      }
      continue;
    }
    const c = cond.get(s.kp);
    if (!c) continue;
    if (c.eq) offer(s.unique ? 4 : 3, { type: c.eq.length > 1 ? 'range' : s.unique ? 'const' : 'ref', key: s.key, ranges: only(c.eq), check: chk(c.eq) });
    else {
      const ks = [c.lo, c.hi].filter(k => k !== undefined);
      let ranges;
      try {
        ranges = [c.lo === undefined ? IDBKeyRange.upperBound(c.hi, c.hiOpen) : c.hi === undefined ? IDBKeyRange.lowerBound(c.lo, c.loOpen) : IDBKeyRange.bound(c.lo, c.hi, c.loOpen, c.hiOpen)];
      } catch { ranges = []; } // 下限大於上限：不可能有結果
      offer(ks.length === 2 ? 1.5 : 1, { type: 'range', key: s.key, ranges, check: chk(ks) });
    }
  }
  return best ? best.p : ALL;
}
const dedupe = ks => ks.filter((k, i) => ks.findIndex(x => indexedDB.cmp(x, k) === 0) === i);

/* ───────────── IndexedDB 包裝 ───────────── */

const req = r => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });

function translate(e) {
  if (e instanceof SQLError || !(e instanceof DOMException)) return e;
  if (e.name === 'ConstraintError') return new SQLError('ER_DUP_ENTRY', $t`違反唯一性限制：資料重複`);
  if (e.name === 'QuotaExceededError') return new SQLError('ER_DISK_FULL', $t`超出瀏覽器的儲存空間上限`);
  if (e.name === 'DataError') return new SQLError('ER_WRONG_VALUE', $t`主鍵的值無效（只能是數字、字串、日期、二進位資料或其陣列）`);
  if (e.name === 'DataCloneError') return new SQLError('ER_WRONG_VALUE', $t`值無法存入 IndexedDB（例如函式或 DOM 節點）`);
  return new SQLError('ER_INDEXEDDB_' + e.name, e.message);
}

function openDB(name, version, upgrade) {
  return new Promise((ok, no) => {
    const r = version ? indexedDB.open(name, version) : indexedDB.open(name);
    let saved = null, dead = false, timer = 0;
    r.onupgradeneeded = ev => {
      clearTimeout(timer);
      const tx = r.transaction;
      tx.addEventListener('abort', () => { saved = saved || tx.error; });
      const abort = e => { saved = saved || e; try { tx.abort(); } catch { /* 已中止 */ } };
      if (dead) return abort(new SQLError('ER_LOCK_WAIT_TIMEOUT', $t`已逾時`));
      if (!upgrade) return ev.oldVersion === 0 ? abort(new SQLError('ER_BAD_DB_ERROR', $t`未知的資料庫 '${name}'`)) : undefined;
      try { Promise.resolve(upgrade(r.result, tx)).catch(abort); } catch (e) { abort(e); }
    };
    r.onblocked = () => {
      timer = setTimeout(() => { dead = true; no(new SQLError('ER_LOCK_WAIT_TIMEOUT', $t`資料庫 '${name}' 正被其他分頁或程式使用，無法變更結構。請關閉它們後重試`)); }, BLOCK_MS);
    };
    r.onsuccess = () => { clearTimeout(timer); if (dead) r.result.close(); else ok(r.result); };
    r.onerror = () => { clearTimeout(timer); no(translate(saved || r.error)); };
  });
}

async function listDatabases() {
  if (!indexedDB.databases) unsupported($t`此瀏覽器不支援 indexedDB.databases()，無法列出資料庫`);
  return (await indexedDB.databases()).map(d => d.name).sort();
}

const cleanCols = cols => cols.map(c => ({ ...c }));
const isDupErr = e => e?.name === 'ConstraintError';

/* ───────────── 連線 ───────────── */

class Connection {
  constructor(database) { this.database = database || null; this._h = null; this._q = Promise.resolve(); this.fkChecks = true; }

  /** 仿 mysql2/promise：SELECT 類回傳 [rows, fields]，寫入類回傳 [ResultSetHeader, undefined] */
  async query(sql, params) {
    const out = await this.run(sql, params);
    if (out.length !== 1) fail(out.length ? 'ER_PARSE_ERROR' : 'ER_EMPTY_QUERY', out.length ? $t`query() 一次只能執行一個敘述，多個敘述請用 run()` : $t`查詢是空的`);
    return out[0].fields ? [out[0].rows, out[0].fields] : [out[0].result, undefined];
  }
  execute(sql, params) { return this.query(sql, params); }

  /** 依序執行多個敘述。每項為 { sql, ms, fields, rows, matrix } 或 { sql, ms, result }。出錯時 error.done 為已完成的結果 */
  run(sql, params) {
    const job = this._q.then(async () => {
      const list = new Parser(sql, params).all(), done = [];
      for (const ast of list) {
        const t = performance.now();
        try { done.push({ sql: ast.sql, type: ast.t, ...await this._exec(ast), ms: performance.now() - t }); }
        catch (e) { const x = translate(e); x.sql = ast.sql; x.done = done; throw x; }
      }
      return done;
    });
    this._q = job.catch(() => {});
    return job;
  }
  async end() { await this._q; this._close(); }
  _close() { if (this._h) { this._h.db.close(); this._h = null; } }

  async _open() {
    if (!this.database) fail('ER_NO_DB_ERROR', $t`尚未選擇資料庫，請先執行 USE 資料庫`);
    if (this._h) return this._h;
    const db = await openDB(this.database), h = { db, schema: new Map(), version: db.version };
    const drop = () => { db.close(); if (this._h === h) this._h = null; };
    db.onversionchange = drop; db.onclose = drop;
    if (db.objectStoreNames.contains(SCHEMA))
      for (const r of await req(db.transaction(SCHEMA).objectStore(SCHEMA).getAll())) h.schema.set(r.table, r);
    return this._h = h;
  }
  _tables(h) { return [...h.db.objectStoreNames].filter(n => n !== SCHEMA); }
  _meta(h, names) {
    const all = this._tables(h);
    for (const n of names) if (!all.includes(n)) fail('ER_NO_SUCH_TABLE', $t`資料表 '${this.database}.${n}' 不存在`);
    if (!names.length) return [];
    const tx = h.db.transaction([...new Set(names)]);
    return names.map(n => describeStore(tx.objectStore(n), h.schema.get(n)));
  }
  /** 寫入 name 時，交易必須涵蓋的表：會被連鎖動作改到的子表，以及要檢查的父表 */
  _fkTables(h, name, kids) {
    const out = new Set([name]);
    if (this.fkChecks) {
      if (kids) for (const n of out) for (const [t, r] of h.schema) if (r.fks?.some(f => f.ref === n)) out.add(t); // 迴圈中加入的表也會走訪到
      for (const n of [...out]) for (const f of h.schema.get(n)?.fks || []) out.add(f.ref);
    }
    const all = this._tables(h);
    return [...out].filter(n => all.includes(n));
  }
  /** 其他表參照 name 的外來鍵 */
  _refsTo(h, name) { return [...h.schema.values()].filter(r => r.table !== name).flatMap(r => (r.fks || []).filter(f => f.ref === name).map(fk => ({ table: r.table, fk }))); }
  async _tx(h, names, mode, fn) {
    const tx = h.db.transaction([...new Set(names)], mode);
    const done = new Promise((ok, no) => { tx.oncomplete = ok; tx.onabort = () => no(tx.error || new SQLError('ER_ABORTED', $t`交易已中止`)); });
    done.catch(() => {});
    let r;
    try { r = await fn(tx); } catch (e) { try { tx.abort(); } catch { /* 已結束 */ } throw e; }
    await done;
    return r;
  }
  async _upgrade(fn) {
    const h = await this._open(), v = h.db.version + 1;
    this._close();
    (await openDB(this.database, v, fn)).close();
  }

  _exec(ast) {
    const f = this['x_' + ast.t];
    return f.call(this, ast);
  }

  /* 查詢 */

  /** 準備運算式裡的子查詢：不相關的先執行並代入結果，相關的換成 subq 節點 */
  async _subs(ast, scope) {
    const jobs = [];
    const mark = n => {
      if (n.t === 'sub' || (n.t === 'in' && n.sub)) { jobs.push(n); return n.t === 'in' ? { ...n, a: mapAst(n.a, mark) } : n; }
    };
    mapAst(ast, mark);
    if (!jobs.length) return ast;
    const done = new Map();
    for (const n of jobs) {
      const kind = n.sub ? 'in' : n.kind, sel = n.sub || (kind === 'exists' ? { ...n.sel, limit: Math.min(n.sel.limit ?? 1, 1) } : n.sel);
      const p = await this._prep(sel, scope, scope.ctes);
      if (p.corr) { done.set(n, { t: 'subq', kind, run: p.run }); continue; }
      const r = p.run(null), lit = v => ({ t: 'lit', v });
      done.set(n, kind === 'exists' ? lit(r.matrix.length ? 1 : 0) : kind === 'in' ? oneCol(r).map(lit) : lit(oneRow(oneCol(r))));
    }
    const swap = n => {
      if (!done.has(n)) return undefined;
      const d = done.get(n);
      return n.t !== 'in' ? d : d.t === 'subq' ? { ...d, a: mapAst(n.a, swap), not: n.not } : { t: 'in', a: mapAst(n.a, swap), list: d, not: n.not };
    };
    return mapAst(ast, swap);
  }

  /** 執行 WITH，回傳 名稱 → 衍生表 */
  async _with(list, outer) {
    const m = new Map(outer), seen = new Set();
    for (const { name, cols, recursive, q } of list) {
      if (seen.has(name)) fail('ER_NONUNIQ_TABLE', $t`WITH 的名稱重複 '${name}'`);
      seen.add(name);
      m.set(name, derived(recursive && usesTable(q, name) ? await this._recursive(name, cols, q, m) : await this._run(q, m), name, cols));
    }
    return m;
  }
  async _recursive(name, cols, q, ctes) {
    if (q.with) unsupported($t`遞迴 CTE 內不可再使用 WITH`);
    if (q.order.length) unsupported($t`遞迴 CTE 不可使用 ORDER BY，請寫在外層查詢`);
    const parts = []; let distinct = false;
    const flat = n => {
      if (n.setop?.op !== 'UNION' || !n.setop.b || n.paren) return parts.push(n);
      flat(n.setop.a); parts.push(n.setop.b); if (!n.setop.all) distinct = true;
    };
    flat(q);
    const at = parts.findIndex(p => usesTable(p, name)), seeds = parts.slice(0, at), steps = parts.slice(at);
    if (!at || parts.length < 2) fail('ER_CTE_RECURSIVE_REQUIRES_UNION', $t`遞迴 CTE '${name}' 必須是「起始查詢 UNION [ALL] 遞迴查詢」`);
    if (steps.some(p => !usesTable(p, name))) fail('ER_CTE_RECURSIVE_REQUIRES_NONRECURSIVE_FIRST', $t`遞迴 CTE '${name}' 的起始查詢必須寫在遞迴查詢之前`);
    const seen = new Set(), all = [], want = q.limit === null ? Infinity : q.offset + q.limit;
    let names = null;
    const take = r => {
      names ??= r.names;
      if (r.names.length !== names.length) fail('ER_WRONG_NUMBER_OF_COLUMNS_IN_SELECT', $t`UNION 兩邊的欄位數不同`);
      const rows = distinct ? r.matrix.filter(x => { const k = groupKey(x); return !seen.has(k) && seen.add(k); }) : r.matrix;
      for (const x of rows) all.push(x);
      return rows;
    };
    let delta = [];
    for (const p of seeds) delta.push(...take(await this._run(p, ctes)));
    for (let n = 0; delta.length && all.length < want; n++) {
      if (n >= 1000) fail('ER_CTE_MAX_RECURSION_DEPTH', $t`遞迴 CTE '${name}' 超過 1000 層，請檢查結束條件`);
      const cur = new Map(ctes).set(name, derived({ names, matrix: delta }, name, cols)), next = [];
      for (const p of steps) for (const x of take(await this._run(p, cur))) next.push(x);
      delta = next;
    }
    return { names, matrix: all.slice(q.offset, want) };
  }

  async _run(q, ctes) { return (await this._prep(q, null, ctes)).run(null); }
  async x_select(q) { const r = await this._run(q); return table(r.names, r.matrix); }

  /** 集合運算：UNION、INTERSECT、EXCEPT */
  async _prepSet(q, parent, ctes, explain) {
    const { op, a, b, all } = q.setop;
    const A = await this._prep(a, parent, ctes, explain), B = b && await this._prep(b, parent, ctes, explain);
    const run = up => {
      const x = A.run(up); let m = x.matrix;
      if (B) {
        const y = B.run(up);
        if (x.names.length !== y.names.length) fail('ER_WRONG_NUMBER_OF_COLUMNS_IN_SELECT', $t`${op} 兩邊的欄位數不同（${x.names.length} 與 ${y.names.length}）`);
        if (op === 'UNION') m = m.concat(y.matrix);
        else {
          const left = new Map(), inter = op === 'INTERSECT';
          for (const r of y.matrix) { const k = groupKey(r); left.set(k, (left.get(k) || 0) + 1); }
          m = m.filter(r => { const k = groupKey(r), n = left.get(k) || 0; if (all && n) left.set(k, n - 1); return n > 0 === inter; });
        }
        if (!all) { const s = new Set(); m = m.filter(r => { const k = groupKey(r); return !s.has(k) && s.add(k); }); }
      }
      if (q.order.length) {
        const scope = { ...EMPTY_SCOPE, tables: [{ alias: null, rows: [], cols: x.names.map(name => ({ name })) }], db: this.database };
        const ord = q.order.map(({ e, desc }) => {
          if (e.t !== 'lit' || typeof e.v !== 'number') return { f: compile(e, scope), desc };
          if (!(e.v >= 1 && e.v <= x.names.length)) fail('ER_BAD_FIELD_ERROR', $t`未知的欄位位置 '${e.v}'`);
          return { f: c => c.m[e.v - 1], desc };
        });
        m = sortBy(m.map(r => { const c = { r: [Object.fromEntries(x.names.map((n, i) => [n, r[i]]))], k: [null], m: r }; return { m: r, s: ord.map(o => o.f(c)) }; }), ord).map(o => o.m);
      }
      if (q.offset || q.limit !== null) m = m.slice(q.offset, q.limit === null ? undefined : q.offset + q.limit);
      return { names: x.names, matrix: m };
    };
    return { corr: A.corr || !!B?.corr, run };
  }

  /**
   * 準備查詢：讀取資料並編譯運算式，回傳 { corr, run }。
   * run(up) 同步執行並回傳 { names, matrix }；相關子查詢以外層的 ctx 為 up 反覆呼叫。
   */
  async _prep(q0, parent = null, ctes = null, explain = null) {
    if (q0.with) ctes = await this._with(q0.with, ctes);
    if (q0.setop) return this._prepSet(q0, parent, ctes, explain);
    const q = { ...q0 }, refs = q.from ? [q.from, ...q.joins.map(j => j.table)] : [];
    if (new Set(refs.map(r => r.alias)).size < refs.length) fail('ER_NONUNIQ_TABLE', $t`資料表名稱或別名重複，請用 AS 取不同別名`);
    const tables = [];
    for (const r of refs) tables.push(r.sub ? derived(await this._run(r.sub, ctes), r.alias, r.cols) : ctes?.has(r.name) ? { ...ctes.get(r.name) } : null);
    const names = refs.filter((r, i) => !tables[i]).map(r => r.name), h = names.length ? await this._open() : null, metas = h ? this._meta(h, names) : [];
    refs.forEach((r, i) => { tables[i] ||= metas.shift(); tables[i].alias = r.alias; });
    const base = { tables, agg: false, parent, q: { corr: false }, ctes, db: this.database };

    // JOIN 條件：每個 ON 只看得到到目前為止的表
    const onMark = { corr: false }, joins = [];
    let left = { ...base, q: onMark, tables: tables.slice(0, 1) };
    for (const j of q.joins) {
      const { on, using, names } = mergeCols(j, tables, left), scope = { ...left, tables: tables.slice(0, left.tables.length + 1), using };
      joins.push({ type: j.type, ti: left.tables.length, names, scope, on: await this._subs(on, scope) });
      left = scope;
    }
    base.using = left.using;
    for (const k of ['where', 'items', 'group', 'having', 'order']) q[k] = await this._subs(q[k], base);
    if (h && this._h !== h) return this._prep({ ...q0, with: null }, parent, ctes, explain); // 期間被其他分頁的升級關閉

    // 展開別名：ORDER BY / HAVING 別名優先，GROUP BY 欄位優先
    const alias = new Map(q.items.filter(i => i.alias).map(i => [i.alias, i.e]));
    const expand = (n, colFirst) => mapAst(n, x => {
      if (x.t !== 'col' || x.q.length || !alias.has(x.n)) return undefined;
      if (colFirst && tables.some(t => t.cols?.some(c => c.name === x.n))) return undefined;
      return alias.get(x.n);
    });
    const byPos = e => {
      if (e.t !== 'lit' || typeof e.v !== 'number') return e;
      const it = q.items[e.v - 1];
      if (!it || it.star) fail('ER_BAD_FIELD_ERROR', $t`未知的欄位位置 '${e.v}'`);
      return it.e;
    };
    const group = q.group.map(e => expand(byPos(e), true));
    const having = q.having && expand(q.having);
    const order = q.order.map(o => ({ e: expand(byPos(o.e)), desc: o.desc }));
    const grouped = group.length > 0 || hasAgg(q.items.map(i => i.e || null)) || (having && hasAgg(having)) || hasAgg(order.map(o => o.e));
    if (grouped && q.items.some(i => i.star)) fail('ER_WRONG_FIELD_WITH_GROUP', $t`使用彙總函式或 GROUP BY 時不可 SELECT *`);

    // 全部先編譯，讓欄位錯誤在讀資料前就出現
    const wins = [], outScope = { ...base, agg: grouped }, listScope = { ...outScope, wins, windows: q.windows };
    for (const j of joins) { j.f = j.on && compile(j.on, j.scope); j.hash = hashPair(j.on, j.ti, j.scope); }
    if (onMark.corr) base.q.corr = true;
    const where = q.where && compile(q.where, base);
    const gf = group.map(e => compile(e, base));
    const hf = having && compile(having, outScope);
    const items = q.items.map(it => {
      if (!it.star) return { name: it.name, f: compile(it.e, listScope) };
      if (it.q && !tables.some(t => t.alias === it.q)) fail('ER_BAD_TABLE_ERROR', $t`未知的資料表 '${it.q}'`);
      if (!tables.length) fail('ER_NO_TABLES_USED', $t`SELECT * 需要 FROM`);
      return it;
    });
    const of = order.map(o => ({ f: compile(o.e, listScope), desc: o.desc }));

    // 讀取資料
    const t0 = tables[0], solo = tables.length === 1 && !t0.rows && !where && !explain;
    const pkOrder = () => order.length === 0 || (order.length === 1 && !order[0].desc && order[0].e.t === 'col' && (p => !p.depth && (p.path === null || (typeof t0.keyPath === 'string' && p.path.join('.') === t0.keyPath)))(resolve(order[0].e, base)));
    const cap = solo && !grouped && !q.distinct && !wins.length && q.limit !== null && pkOrder() ? q.offset + q.limit : null;
    const page = a => q.offset || q.limit !== null ? a.slice(q.offset, q.limit === null ? undefined : q.offset + q.limit) : a;
    const load = async tx => {
      const out = [];
      for (const [i, t] of tables.entries()) {
        const j = joins[i - 1];
        out.push(await fetchRows(tx, t, !j || j.type === 'inner' ? plan(t, i, base, q.where) : { type: 'ALL', key: null, ranges: null }, explain, cap, j?.hash ? 'hash join' : ''));
      }
      return out;
    };
    if (solo && grouped && !group.length && !having && !order.length && q.items.every(i => i.e?.t === 'agg' && i.e.name === 'COUNT' && !i.e.args.length)) { // 不需讀出資料的快速路徑
      const n = await this._tx(h, [t0.name], 'readonly', tx => req(tx.objectStore(t0.name).count()));
      return { corr: false, run: () => ({ names: items.map(i => i.name), matrix: page([q.items.map(() => n)]) }) };
    }
    const src = h ? await this._tx(h, names, 'readonly', load) : await load(null);
    if (explain) { if (!tables.length) explain.push([null, null, null, null, 'No tables used']); return { corr: false, run: null }; }

    const { corr } = base.q, joined = up => {
      if (!tables.length) return [{ r: [], k: [], up }];
      return joins.reduce((l, j) => joinRows(l, src[j.ti], j, up), src[0].map(x => ({ r: [x.v], k: [x.k], up })));
    };
    let rows = null, hash = null;
    const probe = corr && !onMark.corr && tables.length ? corrProbe(q.where, base) : null;
    const start = up => {
      if (!corr || onMark.corr) return joined(up);
      rows ??= joined(null);
      let c = rows;
      if (probe) {
        if (!hash) { hash = new Map(); for (const x of rows) { const v = probe.l(x); if (isNil(v)) continue; const b = bucket(v), a = hash.get(b); a ? a.push(x) : hash.set(b, [x]); } }
        const v = probe.o({ r: [], k: [], up }); c = isNil(v) ? [] : hash.get(bucket(v)) || [];
      }
      return c.map(x => ({ ...x, up }));
    };

    const run = up => {
      let ctxs = start(up);
      if (where) ctxs = ctxs.filter(c => truth(where(c)));
      if (grouped) {
        if (group.length) {
          const m = new Map();
          for (const c of ctxs) { const k = groupKey(gf.map(f => f(c))); const g = m.get(k); g ? g.push(c) : m.set(k, [c]); }
          ctxs = [...m.values()].map(g => ({ ...g[0], g }));
        } else ctxs = [{ ...(ctxs[0] || { r: tables.map(() => null), k: tables.map(() => null), up }), g: ctxs }];
      }
      if (hf) ctxs = ctxs.filter(c => truth(hf(c)));
      if (wins.length) { for (const c of ctxs) c.w = []; wins.forEach((w, i) => w.f(ctxs, i)); }
      if (of.length && cap === null) ctxs = sortBy(ctxs.map(c => ({ c, s: of.map(o => o.f(c)) })), of).map(x => x.c);
      if (!q.distinct) ctxs = page(ctxs);

      const cols = [], starOf = i => starCols(tables[i], ctxs.map(c => c.r[i])).map(n => ({ i, n }));
      for (const it of items) {
        if (!it.star) { cols.push(it); continue; }
        let list = [];
        if (it.q) list = starOf(tables.findIndex(t => t.alias === it.q));
        else tables.forEach((t, i) => { // USING / NATURAL 合併的欄位只列一次，並排在最前面
          const own = starOf(i), names = joins[i - 1]?.names || [];
          if (!names.length) { list.push(...own); return; }
          const merged = x => names.includes(x.n.toLowerCase()), { using } = joins[i - 1].scope;
          const l = list.filter(merged), first = l.length ? l : own.filter(merged);
          list = [...first.map(x => ({ ...x, i: using.get(x.n.toLowerCase()).i })), ...list.filter(x => !merged(x)), ...own.filter(x => !merged(x))];
        });
        for (const { i, n } of list) cols.push({ name: n, f: getter({ i, path: n === '_key' && !tables[i].rows ? null : [n] }) });
      }
      let matrix = ctxs.map(c => cols.map(x => x.f(c) ?? null));
      if (q.distinct) { const s = new Set(); matrix = page(matrix.filter(r => { const k = groupKey(r); return !s.has(k) && s.add(k); })); }
      return { names: cols.map(c => c.name), matrix };
    };
    return { corr, run };
  }

  async x_explain({ q }) {
    const rows = [];
    if (q.t === 'select') await this._prep(q, null, null, rows);
    else {
      const { h, tbl, scope } = await this._target0(q);
      await this._tx(h, [tbl.name], 'readonly', async tx => { await fetchRows(tx, tbl, plan(tbl, 0, scope, scope.w.where), rows); });
    }
    return table(['table', 'type', 'key', 'rows', 'Extra'], rows);
  }

  /* 寫入 */

  _row(tbl, cols, vals) { // 建立一筆新紀錄（尚未處理自動編號）
    const v = {}; let key;
    if (tbl.cols) for (const c of tbl.cols) v[c.name] = undefined;
    cols.forEach((n, i) => {
      if (n === '_key') { if (!isNil(vals[i]) && vals[i] !== DEFAULT) key = vals[i]; return; }
      if (tbl.cols) {
        const c = tbl.cols.find(c => c.name.toLowerCase() === n.toLowerCase()) || fail('ER_BAD_FIELD_ERROR', $t`未知的欄位 '${n}'`);
        n = c.name;
      }
      v[n] = vals[i] === DEFAULT ? undefined : vals[i];
    });
    if (!tbl.cols) {
      if ('_value' in v) { if (Object.keys(v).length > 1) fail('ER_WRONG_VALUE', $t`_value 不可與其他欄位同時寫入`); return { v: v._value, key }; }
      for (const n of Object.keys(v)) if (v[n] === undefined) delete v[n]; else if (n.includes('.')) { const x = v[n]; delete v[n]; setPath(v, n.split('.'), x); }
      if (tbl.auto && typeof tbl.keyPath === 'string' && v[tbl.keyPath] === null) delete v[tbl.keyPath];
      return { v, key };
    }
    for (const c of tbl.cols) {
      if (v[c.name] === undefined) {
        if (c.auto) { delete v[c.name]; continue; }
        if (c.default === null && !c.nullable) fail('ER_NO_DEFAULT_FOR_FIELD', $t`欄位 '${c.name}' 沒有預設值，必須提供`);
        v[c.name] = c.default?.now ? coerce(c, new Date()) : c.default;
      } else if (v[c.name] === null && c.auto) delete v[c.name];
      else v[c.name] = checked(c, v[c.name]);
    }
    dropNulls(v);
    return { v, key };
  }

  async x_insert(q0) {
    const top = { ...EMPTY_SCOPE, db: this.database }, q = { ...q0, rows: await this._subs(q0.rows, top) };
    const sel = q.sel && await this._run(q.sel);
    const h = await this._open(), [tbl] = this._meta(h, [q.table]);
    tbl.alias = q.table;
    const scope = { tables: [tbl], agg: false, q: {}, newval: true, db: this.database };
    q.dup = await this._subs(q.dup, scope);
    let cols = q.cols, rows;
    if (q.obj) { const objs = Array.isArray(q.obj) ? q.obj : [q.obj]; rows = objs.map(o => this._row(tbl, Object.keys(o), Object.values(o))); }
    else {
      let vals;
      if (sel) { vals = sel.matrix; cols = cols || (tbl.cols ? null : sel.names); }
      else vals = q.rows.map(r => r.map(e => e.t === 'default' ? DEFAULT : compile(e, top)({ r: [], k: [] })));
      if (!cols) { if (!tbl.cols) fail('ER_WRONG_VALUE_COUNT', $t`此資料表沒有欄位定義，INSERT 必須列出欄位名稱`); cols = tbl.cols.map(c => c.name); }
      vals.forEach((v, i) => { if (v.length !== cols.length) fail('ER_WRONG_VALUE_COUNT_ON_ROW', $t`第 ${i + 1} 列的值數量（${v.length}）與欄位數量（${cols.length}）不符`); });
      rows = vals.map(v => this._row(tbl, cols, v));
    }
    const dup = q.dup && compileSet(q.dup, scope);
    if (this._h !== h) return this.x_insert(q0); // 期間被其他分頁的升級關閉
    const names = this._fkTables(h, tbl.name, q.replace || (dup && this._touchesRef(h, tbl.name, dup.cols))), metas = this._meta(h, names);
    return this._tx(h, names, 'readwrite', async tx => {
      const w = new Writer(this, tx, metas), st = tx.objectStore(tbl.name);
      let affected = 0, insertId = 0, warn = 0;
      for (const { v, key } of rows) {
        const add = () => new Promise((ok, no) => {
          const r = key === undefined ? st.add(v) : st.add(v, key);
          r.onsuccess = () => ok({ k: r.result });
          r.onerror = ev => { if (isDupErr(r.error)) { ev.preventDefault(); ev.stopPropagation(); ok({ dup: true }); } else no(r.error); };
        });
        const update = async c => { affected += await writeBack(w, tbl, [{ k: c.k, v: c.v }], dup, { nv: v }) * 2; };
        try { w.check(tbl, v); await w.needParents(tbl, v); } catch (e) {
          if (!(e instanceof SQLError)) throw e;
          const c = dup && e.code === 'ER_NO_REFERENCED_ROW_2' && await conflict(st, tbl, v, key); // 會走 UPDATE 的列不需要父列
          if (c) { await update(c); continue; }
          if (q.ignore) { warn++; continue; }
          throw e;
        }
        let r = await add();
        if (r.dup && q.replace) {
          for (let c; r.dup && (c = await conflict(st, tbl, v, key)); r = await add()) { await w.del(tbl, [c]); affected++; }
        } else if (r.dup && q.dup) {
          const c = await conflict(st, tbl, v, key);
          if (c) { await update(c); continue; }
        } else if (r.dup && q.ignore) { warn++; continue; }
        if (r.dup) throw dupError(await conflict(st, tbl, v, key));
        affected++;
        if (q.replace) w.deferParents(tbl, v);
        if (tbl.auto && !insertId) insertId = r.k;
      }
      await w.flush();
      return { result: { affectedRows: affected, insertId, warningStatus: warn, changedRows: 0 } };
    });
  }
  _touchesRef(h, name, cols) { return [...h.schema.values()].some(r => r.fks?.some(f => f.ref === name && f.refCols.some(c => cols.includes(c)))); }

  /** UPDATE、DELETE 的目標表與編譯好的條件 */
  async _target0(q) {
    const ctes = q.with ? await this._with(q.with, null) : null;
    const h = await this._open(), [tbl] = this._meta(h, [q.table.name]);
    tbl.alias = q.table.alias;
    const scope = { tables: [tbl], agg: false, q: {}, ctes, db: this.database };
    const where = await this._subs(q.where, scope), order = await this._subs(q.order, scope), set = await this._subs(q.set, scope);
    if (this._h !== h) return this._target0(q); // 期間被其他分頁的升級關閉
    scope.w = { where, f: where && compile(where, scope), order: order.map(o => ({ f: compile(o.e, scope), desc: o.desc })), set: set && compileSet(set, scope) };
    return { h, tbl, scope };
  }
  async _write(q, kids, fn) {
    const { h, tbl, scope } = await this._target0(q), { where, f, order, set } = scope.w;
    const names = !set || set.cols.some(c => tbl.fks.some(k => k.cols.includes(c))) || this._touchesRef(h, tbl.name, set.cols) ? this._fkTables(h, tbl.name, kids(h, tbl, set)) : [tbl.name];
    const metas = this._meta(h, names);
    return this._tx(h, names, 'readwrite', async tx => {
      let rows = (await fetchRows(tx, tbl, plan(tbl, 0, scope, where))).map(x => ({ r: [x.v], k: [x.k] }));
      if (f) rows = rows.filter(c => truth(f(c)));
      if (order.length) rows = sortBy(rows.map(c => ({ c, s: order.map(o => o.f(c)) })), order).map(x => x.c);
      if (q.limit !== null) rows = rows.slice(0, q.limit);
      const w = new Writer(this, tx, metas), r = await fn(w, tbl, rows.map(c => ({ k: c.k[0], v: c.r[0] })), set);
      await w.flush();
      return r;
    });
  }
  x_update(q) {
    return this._write(q, (h, tbl, set) => this._touchesRef(h, tbl.name, set.cols), async (w, tbl, rows, set) => {
      const changed = await writeBack(w, tbl, rows, set, {});
      return { result: { affectedRows: rows.length, changedRows: changed, insertId: 0, warningStatus: 0 } };
    });
  }
  x_delete(q) {
    return this._write(q, () => true, async (w, tbl, rows) => {
      await w.del(tbl, rows);
      return { result: { affectedRows: rows.length, changedRows: 0, insertId: 0, warningStatus: 0 } };
    });
  }
  async x_truncate(q) {
    const h = await this._open(); this._meta(h, [q.table]);
    const [r] = this.fkChecks ? this._refsTo(h, q.table) : [];
    if (r) fail('ER_TRUNCATE_ILLEGAL_FK', $t`無法清空 '${q.table}'：被 '${r.table}' 的外來鍵 '${r.fk.name}' 參照，請改用 DELETE`);
    await this._tx(h, [q.table], 'readwrite', tx => req(tx.objectStore(q.table).clear()));
    return OK();
  }
  async x_set(q) { this.fkChecks = q.on; return OK(); }

  /* 結構 */

  async x_showdb(q) { return table(['Database'], (await listDatabases()).filter(likeF(q.like)).map(n => [n])); }
  async x_showtables(q) { const h = await this._open(); return table(['Tables_in_' + this.database], this._tables(h).filter(likeF(q.like)).map(n => [n])); }
  async x_use(q) {
    if (!(await listDatabases()).includes(q.db)) fail('ER_BAD_DB_ERROR', $t`未知的資料庫 '${q.db}'`);
    this._close(); this.database = q.db; return OK();
  }
  async x_createdb(q) {
    if ((await listDatabases()).includes(q.db)) { if (q.ine) return OK(); fail('ER_DB_CREATE_EXISTS', $t`無法建立資料庫 '${q.db}'：已經存在`); }
    (await openDB(q.db, 1, () => {})).close(); return OK(1);
  }
  async x_dropdb(q) {
    if (!(await listDatabases()).includes(q.db)) { if (q.ie) return OK(); fail('ER_DB_DROP_EXISTS', $t`無法刪除資料庫 '${q.db}'：不存在`); }
    if (this.database === q.db) this._close();
    await new Promise((ok, no) => {
      const r = indexedDB.deleteDatabase(q.db); let t = 0;
      r.onsuccess = () => { clearTimeout(t); ok(); };
      r.onerror = () => { clearTimeout(t); no(r.error); };
      r.onblocked = () => { t = setTimeout(() => no(new SQLError('ER_LOCK_WAIT_TIMEOUT', $t`資料庫 '${q.db}' 正被其他分頁使用。刪除要求已送出，待那些分頁關閉後就會完成`)), BLOCK_MS); };
    });
    if (this.database === q.db) this.database = null;
    return OK();
  }

  /** 結構資訊（給 viewer 用）：{ name, managed, keyPath, auto, columns, indexes } */
  describe(name) {
    const job = this._q.then(() => this._describe(name)).catch(e => { throw translate(e); });
    this._q = job.catch(() => {});
    return job;
  }
  async _describe(name) {
    const h = await this._open(), [t] = this._meta(h, [name]);
    const columns = t.cols ? cleanCols(t.cols) : await this._tx(h, [name], 'readonly', async tx => inferCols(t, await req(tx.objectStore(name).getAll(null, 200))));
    const pk = [].concat(t.keyPath ?? []);
    for (const c of columns) {
      const ix = t.indexes.filter(x => [].concat(x.keyPath)[0] === c.name);
      c.key = pk.includes(c.name) ? 'PRI' : ix.some(x => x.unique && !Array.isArray(x.keyPath)) ? 'UNI' : ix.length ? 'MUL' : '';
      if (t.auto && pk[0] === c.name) c.auto = true;
    }
    return { name, managed: !!t.cols, keyPath: t.keyPath, auto: t.auto, columns, indexes: t.indexes, foreignKeys: structuredClone(t.fks), checks: structuredClone(t.checks) };
  }
  async x_describe(q) {
    const d = await this._describe(q.table);
    return table(['Field', 'Type', 'Null', 'Key', 'Default', 'Extra'], d.columns.map(c => [c.name, typeText(c), c.nullable ? 'YES' : 'NO', c.key, c.default?.now ? 'CURRENT_TIMESTAMP' : c.default ?? null,
      [c.auto && 'auto_increment', c.onUpdate && 'on update CURRENT_TIMESTAMP'].filter(Boolean).join(' ')]));
  }
  async x_showindex(q) {
    const d = await this._describe(q.table), rows = [];
    const put = (n, kp, u, m) => [].concat(kp).forEach((c, i) => rows.push([q.table, u ? 0 : 1, n, i + 1, c, m ? 'MULTIENTRY' : 'BTREE']));
    if (d.keyPath !== null) put('PRIMARY', d.keyPath, true);
    for (const x of d.indexes) put(x.name, x.keyPath, x.unique, x.multiEntry);
    return table(['Table', 'Non_unique', 'Key_name', 'Seq_in_index', 'Column_name', 'Index_type'], rows);
  }
  async x_showcreate(q) {
    const d = await this._describe(q.table), id = escapeId, L = [];
    for (const c of d.columns) L.push('  ' + colText(c));
    if (d.keyPath !== null) L.push(`  PRIMARY KEY (${[].concat(d.keyPath).map(id).join(', ')})`);
    for (const x of d.indexes) L.push(`  ${x.unique ? 'UNIQUE ' : ''}KEY ${id(x.name)} (${[].concat(x.keyPath).map(id).join(', ')})`);
    for (const f of d.foreignKeys) L.push(`  CONSTRAINT ${id(f.name)} FOREIGN KEY (${f.cols.map(id).join(', ')}) REFERENCES ${id(f.ref)} (${f.refCols.map(id).join(', ')})` + [['DELETE', f.onDelete], ['UPDATE', f.onUpdate]].map(([k, a]) => a === 'NO ACTION' ? '' : ` ON ${k} ${a}`).join(''));
    for (const c of d.checks) L.push(`  CONSTRAINT ${id(c.name)} CHECK (${c.expr})${c.enforced ? '' : ' NOT ENFORCED'}`);
    return table(['Table', 'Create Table'], [[q.table, `CREATE TABLE ${id(q.table)} (\n${L.join(',\n')}\n)`]]);
  }

  async x_create(q) {
    const h = await this._open();
    if (q.table === SCHEMA) fail('ER_WRONG_TABLE_NAME', $t`這是保留的資料表名稱`);
    if (h.db.objectStoreNames.contains(q.table)) { if (q.ine) return OK(); fail('ER_TABLE_EXISTS_ERROR', $t`資料表 '${q.table}' 已經存在`); }
    if (!q.cols.length) fail('ER_TABLE_MUST_HAVE_COLUMNS', $t`資料表至少需要一個欄位`);
    const find = n => q.cols.find(c => c.name.toLowerCase() === n.toLowerCase()) || fail('ER_KEY_COLUMN_DOES_NOT_EXIST', $t`索引欄位 '${n}' 不存在`);
    const pk = q.pk && q.pk.map(n => { const c = find(n); c.nullable = false; return c; });
    const auto = q.cols.filter(c => c.auto);
    if (auto.length && (auto.length > 1 || !pk || pk.length > 1 || pk[0] !== auto[0])) fail('ER_WRONG_AUTO_KEY', $t`AUTO_INCREMENT 只能用在單一欄位的主鍵`);
    if (auto.length && !INT.has(auto[0].type)) fail('ER_WRONG_FIELD_SPEC', $t`AUTO_INCREMENT 欄位必須是整數`);
    const idx = q.idx.map(x => ({ ...x, cols: x.cols.map(n => find(n).name) }));
    checkKeyable(q.cols, [...(pk || []).map(c => c.name), ...idx.flatMap(x => x.cols)]);
    if (new Set(idx.map(x => x.name)).size < idx.length) fail('ER_DUP_KEYNAME', $t`索引名稱重複`);
    const cols = cleanCols(q.cols), keyPath = pk ? (pk.length > 1 ? pk.map(c => c.name) : pk[0].name) : null;
    const self = { name: q.table, cols, keyPath, auto: auto.length > 0, indexes: idx.map(x => ({ name: x.name, keyPath: x.cols.length > 1 ? x.cols : x.cols[0], unique: x.unique })), fks: [], checks: [] };
    for (const fk of q.fks) addConstraint(self, 'fk', fk);
    for (const c of q.checks) addConstraint(self, 'check', c);
    const refs = this._refsTo(h, q.table); // 關閉外來鍵檢查時，子表可能比父表先建立
    this._validate(h, self, new Set(self.fks), refs);
    await this._upgrade((db, tx) => {
      // 沒有主鍵時由 IndexedDB 自動編號，可用 _key 讀取
      const st = db.createObjectStore(q.table, pk ? { keyPath, autoIncrement: self.auto } : { autoIncrement: true });
      for (const x of self.indexes) makeIndex(st, x);
      const s = schemaStore(db, tx);
      s.put(schemaRow(self));
      for (const r of refs) s.put(h.schema.get(r.table));
    });
    return OK();
  }
  /**
   * 檢查表定義裡的 CHECK 與外來鍵（含其他表對它的參照），必要時補上外來鍵欄位的索引。
   * self 是變更後的定義，fresh 是這次新增的外來鍵，refs 是其他表參照它的外來鍵
   */
  _validate(h, self, fresh, refs) {
    for (const c of self.checks) {
      try { compileCheck(c, self); } catch (e) { fail(e.code === 'ER_BAD_FIELD_ERROR' ? 'ER_DEPENDENT_BY_CHECK_CONSTRAINT' : e.code, $t`CHECK 條件 '${c.name}'：${e.message}`); }
    }
    const all = this._tables(h);
    for (const fk of self.fks) {
      const isNew = fresh.has(fk);
      fk.cols = fk.cols.map(n => findCol(self.cols, n)?.name || fail(isNew ? 'ER_KEY_COLUMN_DOES_NOT_EXIST' : 'ER_FK_COLUMN_CANNOT_DROP', isNew ? $t`外來鍵欄位 '${n}' 不存在` : $t`欄位 '${n}' 是外來鍵 '${fk.name}' 的一部分，請先移除外來鍵`));
      if (new Set(fk.cols).size < fk.cols.length) fail('ER_WRONG_FK_DEF', $t`外來鍵 '${fk.name}' 的欄位重複`);
      checkKeyable(self.cols, fk.cols);
      if ([fk.onDelete, fk.onUpdate].includes('SET NULL')) for (const n of fk.cols) if (!findCol(self.cols, n).nullable) fail('ER_FK_COLUMN_NOT_NULL', $t`欄位 '${n}' 是 NOT NULL，外來鍵 '${fk.name}' 不能使用 SET NULL`);
      const parent = fk.ref === self.name ? self : all.includes(fk.ref) ? this._meta(h, [fk.ref])[0] : null;
      if (parent) pairKeys(self, fk, parent, isNew);
      else if (isNew && this.fkChecks) fail('ER_FK_CANNOT_OPEN_PARENT', $t`外來鍵 '${fk.name}' 參照的資料表 '${fk.ref}' 不存在`);
      if (keySource(self, fk.cols)) continue;
      if (!isNew) fail('ER_DROP_INDEX_FK', $t`外來鍵 '${fk.name}' 需要這個索引，不能移除`);
      let name = fk.name; while (self.indexes.some(x => x.name === name)) name += '_fk';
      self.indexes.push({ name, keyPath: fk.cols.length > 1 ? [...fk.cols] : fk.cols[0], unique: false });
    }
    for (const { table, fk } of refs) { const [t] = this._meta(h, [table]); pairKeys(t, fk, self, false); }
  }
  async x_drop(q) {
    const h = await this._open(), all = this._tables(h), names = q.tables.filter(n => all.includes(n));
    if (names.length < q.tables.length && !q.ie) fail('ER_BAD_TABLE_ERROR', $t`未知的資料表 '${q.tables.find(n => !all.includes(n))}'`);
    if (this.fkChecks) for (const n of names) {
      const r = this._refsTo(h, n).find(r => !names.includes(r.table));
      if (r) fail('ER_FK_CANNOT_DROP_PARENT', $t`無法刪除 '${n}'：被 '${r.table}' 的外來鍵 '${r.fk.name}' 參照`);
    }
    if (names.length) await this._upgrade((db, tx) => {
      for (const n of new Set(names)) { db.deleteObjectStore(n); if (db.objectStoreNames.contains(SCHEMA)) tx.objectStore(SCHEMA).delete(n); }
    });
    return OK();
  }
  async x_alter(q) {
    const h = await this._open(), [t] = this._meta(h, [q.table]);
    let cols = t.cols && cleanCols(t.cols), name = q.table, pk = [].concat(t.keyPath ?? []), auto = t.auto, recheck = false;
    const idx = new Map(t.indexes.map(x => [x.name, x])), steps = []; // 每個 step 收到 { db, tx, st }
    const self = { fks: structuredClone(t.fks), checks: structuredClone(t.checks) }, fresh = new Set(), verify = new Set();
    const kin = structuredClone(this._refsTo(h, q.table)); // 其他表參照這張表的外來鍵，改名時一併更新
    const col = n => findCol(cols, n) || fail('ER_BAD_FIELD_ERROR', $t`未知的欄位 '${n}'`);
    const place = (c, pos) => {
      if (!pos) return;
      cols = cols.filter(x => x !== c);
      cols.splice(pos.first ? 0 : cols.indexOf(col(pos.after)) + 1, 0, c);
    };
    const addCons = (kind, d) => { const x = addConstraint({ ...self, name }, kind, d); if (kind === 'fk') { fresh.add(x); verify.add(x); } else recheck = true; };
    for (const a0 of q.acts) {
      const a = { ...a0, col: a0.col && { ...a0.col } };
      if ((a.a === 'addcol' || a.a === 'modcol') && a.unique) a.idx = { name: a.col.name, cols: [a.col.name], unique: true };
      if (a.a === 'addcol') {
        if (!cols) unsupported($t`此資料表沒有欄位定義，直接 INSERT 或 UPDATE 新欄位即可`);
        if (findCol(cols, a.col.name)) fail('ER_DUP_FIELDNAME', $t`欄位名稱重複 '${a.col.name}'`);
        const c = a.col;
        let dv = c.default?.now ? coerce(c, new Date()) : c.default;
        if (dv === null && !c.nullable) dv = INT.has(c.type) || REAL.has(c.type) ? 0 : TEXT.has(c.type) ? (c.type === 'ENUM' ? c.args[0] : '') : fail('ER_NO_DEFAULT_FOR_FIELD', $t`NOT NULL 欄位 '${c.name}' 需要 DEFAULT`);
        cols.push(c); place(c, a.pos);
        if (dv !== null) steps.push(x => eachRow(x.st, v => { v[c.name] = dv; }));
      }
      if (a.a === 'modcol') { // MODIFY、CHANGE、RENAME COLUMN
        if (!cols) unsupported($t`此資料表沒有欄位定義，無法修改欄位`);
        const old = col(a.name), c = a.col || { ...old }, inPk = pk.includes(old.name), was = old.name, now = c.name = a.to ?? was;
        const clash = findCol(cols, now);
        if (clash && clash !== old) fail('ER_DUP_FIELDNAME', $t`欄位名稱重複 '${now}'`);
        if (now === '_key' || now === '_value') fail('ER_WRONG_COLUMN_NAME', $t`${now} 是保留的虛擬欄位名稱`);
        if (a.idx) a.idx = { ...a.idx, name: now, cols: [now] };
        if (inPk) c.nullable = false;
        if (c.auto && (!inPk || pk.length > 1)) fail('ER_WRONG_AUTO_KEY', $t`AUTO_INCREMENT 只能用在單一欄位的主鍵`);
        if (c.auto && !INT.has(c.type)) fail('ER_WRONG_FIELD_SPEC', $t`AUTO_INCREMENT 欄位必須是整數`);
        cols[cols.indexOf(old)] = c; place(c, a.pos);
        const renamed = now !== was, retyped = typeText(c) !== typeText(old), swap = n => n === was ? now : n;
        const conv = v => {
          const x = v[was] ?? null, y = retyped ? coerce(c, x) : x;
          if (y === null && !c.nullable) fail('ER_INVALID_USE_OF_NULL', $t`欄位 '${now}' 含有 NULL，不能改為 NOT NULL`);
          delete v[was]; if (y !== null) v[now] = y;
        };
        const hit = [...idx.values()].filter(x => [].concat(x.keyPath).includes(was));
        checkKeyable(cols, inPk || hit.length ? [now] : []);
        if (renamed) {
          for (const x of hit) idx.set(x.name, { ...x, keyPath: Array.isArray(x.keyPath) ? x.keyPath.map(swap) : now });
          for (const k of self.checks) k.expr = rewriteExpr(k.expr, name, was, now);
          for (const k of self.fks) { k.cols = k.cols.map(swap); if (k.ref === name) k.refCols = k.refCols.map(swap); }
          for (const k of kin) k.fk.refCols = k.fk.refCols.map(swap);
          pk = pk.map(swap);
        }
        if (retyped) {
          recheck = true;
          for (const k of self.fks) if (k.cols.includes(now) || (k.ref === name && k.refCols.includes(now))) verify.add(k);
          for (const k of kin) if (k.fk.refCols.includes(now)) verify.add(k);
        }
        if (inPk && (renamed || retyped || !!c.auto !== !!(old.auto || (auto && pk.length === 1)))) { // 主鍵不能就地修改，重建 object store
          auto = c.auto; const kp = Array.isArray(t.keyPath) ? [...pk] : pk[0], list = [...idx.values()], gen = auto;
          steps.push(x => rebuild(x, kp, gen, list, conv));
        } else if (renamed || retyped || (old.nullable && !c.nullable)) {
          const list = renamed ? hit.map(x => idx.get(x.name)) : [];
          steps.push(async x => {
            for (const i of list) x.st.deleteIndex(i.name);
            await eachRow(x.st, conv);
            for (const i of list) makeIndex(x.st, i);
          });
        }
      }
      if (a.a === 'dropcol') {
        if (!cols) unsupported($t`此資料表沒有欄位定義，無法 DROP COLUMN`);
        const c = findCol(cols, a.name) || fail('ER_CANT_DROP_FIELD_OR_KEY', $t`欄位 '${a.name}' 不存在`);
        if (pk.includes(c.name)) unsupported($t`不能移除主鍵欄位`);
        if (cols.length === 1) fail('ER_CANT_REMOVE_ALL_FIELDS', $t`不能移除最後一個欄位，請改用 DROP TABLE`);
        cols = cols.filter(x => x !== c);
        const gone = [...idx.values()].filter(x => [].concat(x.keyPath).includes(c.name)).map(x => x.name);
        gone.forEach(n => idx.delete(n));
        steps.push(x => { gone.forEach(n => x.st.deleteIndex(n)); return eachRow(x.st, v => { delete v[c.name]; }); });
      }
      if (a.idx) {
        const x = { ...a.idx };
        if (idx.has(x.name)) fail('ER_DUP_KEYNAME', $t`索引名稱重複 '${x.name}'`);
        if (cols) { x.cols = x.cols.map(n => (findCol(cols, n) || fail('ER_KEY_COLUMN_DOES_NOT_EXIST', $t`索引欄位 '${n}' 不存在`)).name); checkKeyable(cols, x.cols); }
        const def = { name: x.name, keyPath: x.cols.length > 1 ? x.cols : x.cols[0], unique: x.unique };
        idx.set(x.name, def);
        steps.push(x => { makeIndex(x.st, def); });
      }
      if (a.a === 'dropindex') {
        if (!idx.delete(a.name)) fail('ER_CANT_DROP_FIELD_OR_KEY', $t`索引 '${a.name}' 不存在`);
        steps.push(x => { x.st.deleteIndex(a.name); });
      }
      if (a.fk || a.check || a.checks?.length) {
        if (!cols) unsupported($t`此資料表沒有欄位定義，不能新增外來鍵或 CHECK`);
        if (a.fk) addCons('fk', a.a === 'modcol' ? { ...a.fk, cols: [a.col.name] } : a.fk);
        for (const c of [a.check, ...(a.checks || [])]) if (c) addCons('check', c);
      }
      if (a.a === 'dropcons') {
        const drop = k => { const i = self[k].findIndex(x => x.name.toLowerCase() === a.name.toLowerCase()); if (i >= 0) { const [x] = self[k].splice(i, 1); fresh.delete(x); verify.delete(x); } return i >= 0; };
        if (!(a.kind !== 'check' && drop('fks')) && !(a.kind !== 'fk' && drop('checks'))) fail('ER_CANT_DROP_FIELD_OR_KEY', $t`條件約束 '${a.name}' 不存在`);
      }
      if (a.a === 'rename') {
        if (a.to === SCHEMA || (a.to !== name && h.db.objectStoreNames.contains(a.to))) fail('ER_TABLE_EXISTS_ERROR', $t`資料表 '${a.to}' 已經存在`);
        for (const k of self.fks) if (k.ref === name) k.ref = a.to;
        for (const k of kin) k.fk.ref = a.to;
        name = a.to; steps.push(x => { x.st.name = a.to; });
      }
    }
    if (cols) {
      Object.assign(self, { name, cols, auto, keyPath: t.keyPath === null ? null : Array.isArray(t.keyPath) ? pk : pk[0], indexes: [...idx.values()] });
      const before = self.indexes.length;
      this._validate(h, self, fresh, name === q.table ? kin : [...kin, ...this._refsTo(h, name)]);
      for (const x of self.indexes.slice(before)) steps.push(c => { makeIndex(c.st, x); });
    }
    await this._upgrade(async (db, tx) => {
      const x = { db, tx, st: tx.objectStore(q.table) };
      for (const f of steps) await f(x);
      if (!cols) return;
      const s = schemaStore(db, tx);
      if (name !== q.table) s.delete(q.table);
      s.put(schemaRow(self));
      for (const n of new Set(kin.map(k => k.table))) s.put({ ...h.schema.get(n), fks: h.schema.get(n).fks.map(f => kin.find(k => k.table === n && k.fk.name === f.name)?.fk || f) });
      if (recheck && self.checks.length) { const check = rowCheck(self); for (const v of await req(x.st.getAll())) check(v); }
      if (this.fkChecks) for (const v of verify) {
        const fk = v.fk || v, child = v.fk ? this._metaIn(tx, h, v.table) : self, parent = fk.ref === name ? self : db.objectStoreNames.contains(fk.ref) ? this._metaIn(tx, h, fk.ref) : null;
        if (parent) await verifyFk(tx, child, fk, parent);
      }
    });
    return OK();
  }
  _metaIn(tx, h, name) { return describeStore(tx.objectStore(name), h.schema.get(name)); }
}

/* ───────────── 條件約束 ───────────── */

const findCol = (cols, n) => cols.find(c => c.name.toLowerCase() === n.toLowerCase());
const makeIndex = (st, x) => st.createIndex(x.name, x.keyPath, { unique: x.unique, multiEntry: !!x.multiEntry });
const schemaRow = t => ({ table: t.name, columns: cleanCols(t.cols), fks: t.fks, checks: t.checks });

/** 加入外來鍵或 CHECK，沒有名稱時自動命名 */
function addConstraint(t, kind, def) {
  const list = kind === 'fk' ? t.fks : t.checks, d = { ...def }, taken = n => list.some(x => x.name.toLowerCase() === n.toLowerCase());
  if (d.name) { if (taken(d.name)) fail(kind === 'fk' ? 'ER_FK_DUP_NAME' : 'ER_CHECK_CONSTRAINT_DUP_NAME', $t`條件約束名稱重複 '${d.name}'`); }
  else for (let i = 1; !d.name || taken(d.name); i++) d.name = `${t.name}_${kind === 'fk' ? 'ibfk' : 'chk'}_${i}`;
  if (kind === 'check') d.expr = rewriteExpr(d.expr, t.name);
  list.push(d);
  return d;
}
/** 去掉運算式裡的「本表.」前綴；給 from 與 to 時將欄位改名 */
function rewriteExpr(src, table, from, to) {
  const ts = tokenize(src); let out = '', at = 0;
  const id = t => t.t === 'id' || t.t === 'qid', dot = t => t?.t === 'op' && t.v === '.';
  ts.forEach((t, i) => {
    if (!id(t) || dot(ts[i - 1])) { if (!(id(t) && ts[i - 2]?.cut)) return; }
    if (dot(ts[i + 1]) && t.v === table && id(ts[i + 2])) { out += src.slice(at, t.s); at = ts[i + 1].e; t.cut = true; return; }
    if (from && t.v.toLowerCase() === from.toLowerCase() && !(ts[i + 1].t === 'op' && ts[i + 1].v === '(')) { out += src.slice(at, t.s) + escapeId(to); at = t.e; }
  });
  return out + src.slice(at);
}
function compileCheck(c, tbl) {
  const p = new Parser(c.expr), e = p.expr();
  if (p.tok.t !== 'eof') p.err();
  if (has(e, x => x.t === 'sub' || x.sub || x.t === 'agg' || x.t === 'win')) unsupported($t`CHECK 不可使用子查詢、彙總函式或視窗函式`);
  const scope = { ...EMPTY_SCOPE, tables: [{ ...tbl, alias: tbl.name }] };
  mapAst(e, x => { if (x.t === 'col' && tbl.auto && resolve(x, scope).path?.[0] === tbl.keyPath) fail('ER_CHECK_CONSTRAINT_REFERS_AUTO_INCREMENT_COLUMN', $t`不可參照 AUTO_INCREMENT 欄位`); });
  return compile(e, scope);
}
function rowCheck(tbl) {
  const list = tbl.checks.filter(c => c.enforced).map(c => ({ name: c.name, f: compileCheck(c, tbl) }));
  return v => { for (const c of list) if (truth(c.f({ r: [v], k: [] })) === false) fail('ER_CHECK_CONSTRAINT_VIOLATED', $t`違反 CHECK 條件 '${c.name}'`); };
}

/** 鍵恰好由 cols 組成的主鍵或索引；key() 把依 cols 排列的值轉成它的鍵 */
function keySource(t, cols, unique) {
  const srcs = [{ name: null, keyPath: t.keyPath, unique: true }, ...t.indexes.filter(x => !x.multiEntry)];
  for (const s of srcs) {
    const kp = [].concat(s.keyPath ?? []);
    if ((unique && !s.unique) || kp.length !== cols.length || !kp.every(k => cols.includes(k))) continue;
    return { open: st => s.name === null ? st : st.index(s.name), key: vals => { const a = kp.map(k => vals[cols.indexOf(k)]); return Array.isArray(s.keyPath) ? a : a[0]; } };
  }
  return null;
}
const keyKind = c => INT.has(c.type) ? 'INT' : REAL.has(c.type) ? 'REAL' : TEXT.has(c.type) ? 'TEXT' : c.type;
function pairKeys(child, fk, parent, isNew) {
  if (!parent.cols) unsupported($t`資料表 '${parent.name}' 沒有欄位定義，不能被外來鍵參照`);
  fk.refCols = fk.refCols.map(n => findCol(parent.cols, n)?.name || fail(isNew ? 'ER_FK_NO_COLUMN_PARENT' : 'ER_FK_COLUMN_CANNOT_DROP_CHILD', isNew ? $t`資料表 '${parent.name}' 沒有欄位 '${n}'` : $t`欄位 '${n}' 被 '${child.name}' 的外來鍵 '${fk.name}' 參照`));
  if (!keySource(parent, fk.refCols, true)) fail(isNew ? 'ER_FK_NO_INDEX_PARENT' : 'ER_DROP_INDEX_FK', $t`外來鍵 '${fk.name}' 參照的 '${parent.name}' (${fk.refCols.join(', ')}) 必須是主鍵或 UNIQUE 索引`);
  fk.cols.forEach((n, i) => {
    const a = findCol(child.cols, n), b = findCol(parent.cols, fk.refCols[i]);
    if (keyKind(a) !== keyKind(b)) fail('ER_FK_INCOMPATIBLE_COLUMNS', $t`外來鍵 '${fk.name}' 的欄位 '${n}'（${a.type}）與 '${fk.refCols[i]}'（${b.type}）型別不相容`);
  });
}
/** 依序取值；任一為 NULL 時回傳 null，代表沒有參照（MATCH SIMPLE） */
const valsOf = (v, cols) => { const a = cols.map(c => v[c]); return a.some(isNil) ? null : a; };
const noParent = (t, fk) => new SQLError('ER_NO_REFERENCED_ROW_2', $t`'${t.name}' 的外來鍵 '${fk.name}' 在 '${fk.ref}' (${fk.refCols.join(', ')}) 找不到對應的資料`);
async function verifyFk(tx, child, fk, parent) {
  const src = keySource(parent, fk.refCols, true), at = src.open(tx.objectStore(parent.name)), seen = new Set();
  for (const v of await req(tx.objectStore(child.name).getAll())) {
    const a = valsOf(v, fk.cols), k = a && groupKey(a);
    if (!a || seen.has(k)) continue;
    seen.add(k);
    if (await req(at.getKey(src.key(a))) === undefined) throw noParent(child, fk);
  }
}

/** 一個敘述的寫入：CHECK、外來鍵檢查與連鎖動作，全部在同一個交易內 */
class Writer {
  constructor(conn, tx, metas) {
    this.tx = tx; this.on = conn.fkChecks; this.t = new Map(metas.map(t => [t.name, t]));
    this.pend = new Map(); this.seen = new Set(); this.checks = new Map();
  }
  check(t, v) {
    if (!t.checks.length) return;
    if (!this.checks.has(t.name)) this.checks.set(t.name, rowCheck(t));
    this.checks.get(t.name)(v);
  }
  kids(t) { return this.on && t.cols ? [...this.t.values()].flatMap(c => c.fks.filter(f => f.ref === t.name).map(fk => ({ c, fk }))) : []; }
  async hasParent(fk, vals) {
    const p = this.t.get(fk.ref), src = p && keySource(p, fk.refCols, true);
    return !!src && await req(src.open(this.tx.objectStore(p.name)).getKey(src.key(vals))) !== undefined;
  }
  async rows(c, cols, vals) {
    const src = keySource(c, cols), st = this.tx.objectStore(c.name), at = src ? src.open(st) : st, r = src ? IDBKeyRange.only(src.key(vals)) : null;
    const [v, k] = await Promise.all([req(at.getAll(r)), req(at.getAllKeys(r))]), want = groupKey(vals);
    return v.map((v, i) => ({ v, k: k[i] })).filter(x => src || (a => a && groupKey(a) === want)(valsOf(x.v, cols)));
  }
  /** 新增前檢查父列存在；參照自己這一列也算 */
  async needParents(t, v) {
    if (this.on) for (const fk of t.fks) {
      const a = valsOf(v, fk.cols); if (!a) continue;
      const k = groupKey([t.name, fk.name, ...a]);
      if (this.seen.has(k)) continue;
      const own = fk.ref === t.name && valsOf(v, fk.refCols);
      if (own && groupKey(own) === groupKey(a)) continue;
      if (!await this.hasParent(fk, a)) throw noParent(t, fk);
      this.seen.add(k);
    }
  }
  deferParents(t, v) { if (this.on) for (const fk of t.fks) this.defer(t, fk, valsOf(v, fk.cols), false); }
  /** 敘述結束時再確認：仍有子列使用這組值，父列卻不存在，就是違規 */
  defer(c, fk, vals, fromParent) { if (vals) this.pend.set(groupKey([c.name, fk.name, ...vals]), { c, fk, vals, fromParent }); }
  async flush() {
    await Promise.all([...this.pend.values()].map(async ({ c, fk, vals, fromParent }) => {
      if (await this.hasParent(fk, vals) || !(await this.rows(c, fk.cols, vals)).length) return;
      throw fromParent ? new SQLError('ER_ROW_IS_REFERENCED_2', $t`無法刪除或更新 '${fk.ref}'：仍被 '${c.name}' 的外來鍵 '${fk.name}' 參照`) : noParent(c, fk);
    }));
  }
  async del(t, rows) {
    if (!rows.length) return;
    const st = this.tx.objectStore(t.name);
    await Promise.all(rows.map(x => req(st.delete(x.k))));
    for (const { c, fk } of this.kids(t)) {
      const keys = rows.map(x => valsOf(x.v, fk.refCols)).filter(Boolean);
      if (fk.onDelete !== 'CASCADE' && fk.onDelete !== 'SET NULL') { for (const a of keys) this.defer(c, fk, a, true); continue; }
      const hit = [].concat(...await Promise.all(keys.map(a => this.rows(c, fk.cols, a))));
      if (fk.onDelete === 'CASCADE') await this.del(c, hit);
      else await this.change(c, hit.map(x => { const n = structuredClone(x.v); for (const k of fk.cols) delete n[k]; return { ...x, n }; }));
    }
  }
  /** 寫回 [{ k, v: 舊值, n: 新值 }]；主鍵改變時先刪舊列再新增 */
  async change(t, list) {
    if (!list.length) return;
    const st = this.tx.objectStore(t.name), puts = [], moves = [];
    for (const { k, n } of list) {
      this.check(t, n);
      if (t.keyPath === null) { puts.push({ n, k }); continue; }
      const nk = keyOf(n, t.keyPath);
      try { indexedDB.cmp(nk, nk); } catch { fail('ER_BAD_NULL_ERROR', $t`主鍵不可為 NULL 或無效的值`); }
      if (keyEq(nk, k)) puts.push({ n }); else moves.push({ n, k });
    }
    for (const m of moves) await req(st.delete(m.k));
    const go = async (r, n, k) => {
      const err = await new Promise((ok, no) => {
        r.onsuccess = () => ok(null);
        r.onerror = ev => { if (isDupErr(r.error)) { ev.preventDefault(); ev.stopPropagation(); ok(r.error); } else no(r.error); };
      });
      if (err) throw dupError(await conflict(st, t, n, undefined, k));
    };
    for (const { n, k } of puts) await go(k === undefined ? st.put(n) : st.put(n, k), n, k ?? (t.keyPath !== null ? keyOf(n, t.keyPath) : undefined));
    for (const m of moves) await go(st.add(m.n), m.n);
    if (!this.on) return;
    const moved = (x, cols) => { const a = valsOf(x.v, cols), b = valsOf(x.n, cols); return a && b && groupKey(a) === groupKey(b) ? null : { a, b }; };
    for (const fk of t.fks) for (const x of list) { const m = moved(x, fk.cols); if (m) this.defer(t, fk, m.b, false); }
    for (const { c, fk } of this.kids(t)) {
      const hit = [];
      for (const x of list) {
        const m = moved(x, fk.refCols); if (!m?.a) continue;
        if (fk.onUpdate !== 'CASCADE' && fk.onUpdate !== 'SET NULL') { this.defer(c, fk, m.a, true); continue; }
        for (const kid of await this.rows(c, fk.cols, m.a)) {
          const n = structuredClone(kid.v);
          fk.cols.forEach((k, i) => {
            const y = fk.onUpdate === 'CASCADE' ? x.n[fk.refCols[i]] : null;
            if (isNil(y) && !findCol(c.cols, k).nullable) fail('ER_BAD_NULL_ERROR', $t`欄位 '${k}' 不可為 NULL`);
            if (isNil(y)) delete n[k]; else n[k] = y;
          });
          hit.push({ ...kid, n });
        }
      }
      await this.change(c, hit);
    }
  }
}

/** 以新的主鍵定義重建 object store，並保留自動編號的進度 */
async function rebuild(x, keyPath, auto, indexes, conv) {
  const { db, st: old } = x, { name } = old;
  let tmp = name + '__rebuild'; while (db.objectStoreNames.contains(tmp)) tmp += '_';
  const st = db.createObjectStore(tmp, { keyPath, autoIncrement: !!auto });
  await new Promise((ok, no) => {
    const r = old.openCursor();
    r.onerror = () => no(r.error);
    r.onsuccess = () => {
      const c = r.result; if (!c) return ok();
      const v = c.value;
      try { conv(v); const a = st.add(v); a.onerror = () => no(a.error); } catch (e) { return no(e); }
      c.continue();
    };
  });
  if (auto && old.autoIncrement) {
    const last = await req(old.add({})) - 1;
    if (last > 0 && await req(st.getKey(last)) === undefined) { await req(st.put({ [keyPath]: last })); await req(st.delete(last)); }
  }
  db.deleteObjectStore(name);
  st.name = name;
  for (const i of indexes) makeIndex(st, i);
  x.st = st;
}

/* ───────────── 執行期輔助 ───────────── */

const DEFAULT = Symbol('DEFAULT');
const OK = (n = 0) => ({ result: { affectedRows: n, changedRows: 0, insertId: 0, warningStatus: 0 } });
const likeF = p => p === null ? () => true : n => likeRe(p).test(n);
function table(names, matrix) {
  return { fields: names.map(name => ({ name })), matrix, rows: matrix.map(m => { const o = {}; names.forEach((n, i) => { o[n] = m[i]; }); return o; }) };
}
const schemaStore = (db, tx) => db.objectStoreNames.contains(SCHEMA) ? tx.objectStore(SCHEMA) : db.createObjectStore(SCHEMA, { keyPath: 'table' });

function describeStore(st, rec) {
  return {
    name: st.name, alias: st.name, keyPath: st.keyPath && typeof st.keyPath === 'object' ? [...st.keyPath] : st.keyPath, auto: st.autoIncrement, cols: rec?.columns || null, fks: rec?.fks || [], checks: rec?.checks || [],
    indexes: [...st.indexNames].map(n => { const x = st.index(n); return { name: n, keyPath: x.keyPath && typeof x.keyPath === 'object' ? [...x.keyPath] : x.keyPath, unique: x.unique, multiEntry: x.multiEntry }; }),
  };
}
function checkKeyable(cols, names) {
  for (const n of names) { const c = cols.find(c => c.name === n); if (c.type === 'JSON' || BIN.has(c.type)) fail('ER_JSON_USED_AS_KEY', $t`${c.type} 欄位 '${n}' 不能當作索引或主鍵`); }
}
function eachRow(st, fn) {
  return new Promise((ok, no) => {
    const r = st.openCursor();
    r.onerror = () => no(r.error);
    r.onsuccess = () => {
      const c = r.result; if (!c) return ok();
      const v = c.value;
      try { fn(v); } catch (e) { return no(e); }
      const u = c.update(v); u.onerror = () => no(u.error);
      c.continue();
    };
  });
}

/** 讀取一個表符合計畫的列。explain 有給時只記錄計畫與列數 */
async function fetchRows(tx, tbl, pl, explain, cap = null, extra = '') {
  if (tbl.rows) { // 衍生表或 CTE：資料已在記憶體
    if (explain) { explain.push([tbl.alias, 'ALL', null, tbl.rows.length, ['derived', extra].filter(Boolean).join('; ')]); return []; }
    return tbl.rows;
  }
  const st = tx.objectStore(tbl.name);
  let src = pl.key && pl.key !== 'PRIMARY' ? st.index(pl.key) : st;
  if (pl.check && pl.ranges.length) { // 無結構描述的表：索引裡有其他型別的鍵時，索引查詢會漏掉 '1' = 1 這類相等
    const others = pl.check === 'number' ? [IDBKeyRange.lowerBound(new Date(-864e13))] : [IDBKeyRange.upperBound('', true), IDBKeyRange.lowerBound(new ArrayBuffer(0))];
    for (const o of others) if (await req(src.getKey(o)) !== undefined) { pl = { type: 'ALL', key: null, ranges: null }; src = st; break; }
  }
  if (explain) {
    const n = pl.ranges ? (await Promise.all(pl.ranges.map(r => req(src.count(r))))).reduce((a, b) => a + b, 0) : await req(st.count());
    explain.push([tbl.alias, pl.type, pl.key, n, extra]); return [];
  }
  if (cap === 0) return [];
  const get = async r => {
    const [v, k] = await Promise.all([req(src.getAll(r, cap ?? undefined)), req(src.getAllKeys(r, cap ?? undefined))]);
    return v.map((x, i) => ({ v: x, k: k[i] }));
  };
  return pl.ranges ? [].concat(...await Promise.all(pl.ranges.map(get))) : get(null);
}

/** ON 裡的等值條件（左表欄位 = 右表欄位），用來做 hash join */
function hashPair(on, ti, scope) {
  for (const n of conjuncts(on)) {
    if (n.t !== 'bin' || n.op !== '=' || n.a.t !== 'col' || n.b.t !== 'col') continue;
    const a = resolve(n.a, scope), b = resolve(n.b, scope);
    if (a.depth || b.depth) continue;
    if (a.i < ti && b.i === ti) return { l: getter(a), r: getter(b) };
    if (b.i < ti && a.i === ti) return { l: getter(b), r: getter(a) };
  }
  return null;
}
/** WHERE 裡「本層欄位 = 只用到外層的運算式」的條件，讓相關子查詢用雜湊找列而不必每次全掃 */
function corrProbe(where, scope) {
  const local = n => has(n, x => ['agg', 'win', 'subq', 'newval'].includes(x.t) || (x.t === 'fn' && (x.name === 'RAND' || x.name === 'UUID')) || (x.t === 'col' && !resolve(x, scope).depth));
  const outer = n => has(n, x => x.t === 'col') && !local(n);
  for (const n of conjuncts(where)) {
    if (n.t !== 'bin' || n.op !== '=') continue;
    for (const [a, b] of [[n.a, n.b], [n.b, n.a]]) if (a.t === 'col' && !resolve(a, scope).depth && outer(b)) return { l: compile(a, scope), o: compile(b, scope) };
  }
  return null;
}
/** 將 USING / NATURAL 轉成 ON 條件，並回傳合併後的欄位對照 */
function mergeCols(j, tables, scope) {
  const ti = scope.tables.length, right = tables[ti], using = new Map(scope.using);
  let names = j.using;
  if (j.natural) {
    if (tables.slice(0, ti + 1).some(t => !t.cols)) unsupported($t`沒有欄位定義的資料表不能使用 NATURAL JOIN，請改用 USING 或 ON`);
    names = right.cols.map(c => c.name).filter(n => scope.tables.some((t, i) => colIn(t, i, [n])));
  }
  if (!names) return { on: j.on, using, names: [] };
  let on = null;
  names = names.map(n => {
    const a = resolve({ q: [], n }, { ...scope, parent: null }), b = colIn(right, ti, [n]) || fail('ER_BAD_FIELD_ERROR', $t`未知的欄位 '${right.alias}.${n}'`);
    const e = { t: 'bin', op: '=', a: { t: 'col', q: [], n, at: a }, b: { t: 'col', q: [], n, at: b } }, k = n.toLowerCase(), old = using.get(k);
    on = on ? { t: 'bin', op: 'AND', a: on, b: e } : e;
    using.set(k, { i: j.type === 'right' ? ti : a.i, set: new Set([...(old ? old.set : [a.i]), ti]) });
    return k;
  });
  return { on, using, names };
}
function joinRows(left, right, j, up) {
  const out = [], hit = new Set(), n = j.ti;
  let map = null;
  if (j.hash) {
    map = new Map();
    for (const x of right) {
      const r = [], k = []; r[n] = x.v; k[n] = x.k;
      const v = j.hash.r({ r, k }); if (isNil(v)) continue;
      const b = bucket(v), a = map.get(b); a ? a.push(x) : map.set(b, [x]);
    }
  }
  for (const l of left) {
    let any = false, cand = right;
    if (map) { const v = j.hash.l(l); cand = isNil(v) ? [] : map.get(bucket(v)) || []; }
    for (const x of cand) {
      const c = { r: [...l.r, x.v], k: [...l.k, x.k], up };
      if (j.f && !truth(j.f(c))) continue;
      any = true; if (j.type === 'right') hit.add(x);
      out.push(c);
    }
    if (!any && j.type === 'left') out.push({ r: [...l.r, null], k: [...l.k, null], up });
  }
  if (j.type === 'right') for (const x of right) if (!hit.has(x)) out.push({ r: [...Array(n).fill(null), x.v], k: [...Array(n).fill(null), x.k], up });
  return out;
}

/** 把查詢結果包裝成可放在 FROM 的表 */
function derived({ names, matrix }, alias, cols) {
  if (cols && cols.length !== names.length) fail('ER_VIEW_WRONG_LIST', $t`'${alias}' 的欄位清單有 ${cols.length} 個，查詢結果有 ${names.length} 個`);
  names = cols || names;
  const seen = new Set();
  for (const n of names) { const k = n.toLowerCase(); if (seen.has(k)) fail('ER_DUP_FIELDNAME', $t`'${alias}' 的欄位名稱重複 '${n}'，請取別名`); seen.add(k); }
  return { name: alias, alias, keyPath: null, auto: false, indexes: [], fks: [], checks: [], cols: names.map(name => ({ name })), rows: matrix.map(m => ({ v: Object.fromEntries(names.map((n, i) => [n, m[i]])), k: null })) };
}
/** 查詢的 FROM（含巢狀）是否用到某個名稱 */
const usesTable = (n, name) => Array.isArray(n) ? n.some(x => usesTable(x, name)) : isPlain(n) && n.t !== 'lit' && ((n.ref && n.name === name) || Object.values(n).some(x => usesTable(x, name)));

function starCols(t, vals) {
  if (t.cols) return t.cols.map(c => c.name);
  const s = new Set();
  if (t.keyPath === null) s.add('_key');
  else for (const p of [].concat(t.keyPath)) if (!p.includes('.')) s.add(p);
  for (const v of vals) { if (isObjRow(v)) for (const k in v) s.add(k); else if (!isNil(v)) s.add('_value'); }
  return [...s];
}
function jsType(v) {
  return isNil(v) ? null : typeof v === 'number' ? (Number.isInteger(v) ? 'INT' : 'DOUBLE') : typeof v === 'boolean' ? 'BOOLEAN' : typeof v === 'string' ? 'TEXT' : isDate(v) ? 'DATETIME'
    : v instanceof ArrayBuffer || ArrayBuffer.isView(v) || (typeof Blob !== 'undefined' && v instanceof Blob) ? 'BLOB' : 'JSON';
}
function inferCols(t, vals) {
  return starCols(t, vals).filter(n => n !== '_key').map(n => {
    const f = getter({ i: 0, path: [n] }), types = new Set(); let nullable = false;
    for (const v of vals) { const y = jsType(f({ r: [v] })); if (y) types.add(y); else nullable = true; }
    if (types.has('DOUBLE')) types.delete('INT');
    return { name: n, type: types.size === 1 ? [...types][0] : types.size ? 'JSON' : 'TEXT', args: null, nullable, default: null, auto: false, mixed: types.size > 1 };
  });
}
const quote = s => "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "''").replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\0/g, '\\0') + "'";
const typeText = c => c.type.toLowerCase() + (c.args ? `(${c.args.map(a => typeof a === 'string' ? quote(a) : a).join(',')})` : '') + (c.unsigned ? ' unsigned' : '');
const colText = c => [escapeId(c.name), typeText(c), c.nullable ? '' : 'NOT NULL', c.auto ? 'AUTO_INCREMENT' : '',
  isNil(c.default) ? '' : 'DEFAULT ' + (c.default.now ? 'CURRENT_TIMESTAMP' : typeof c.default === 'number' ? c.default : quote(toStr(c.default))),
  c.onUpdate ? 'ON UPDATE CURRENT_TIMESTAMP' : '', c.comment ? 'COMMENT ' + quote(c.comment) : ''].filter(Boolean).join(' ');

const checked = (c, v) => { const x = coerce(c, v); if (x === null && !c.nullable) fail('ER_BAD_NULL_ERROR', $t`欄位 '${c.name}' 不可為 NULL`); return x; };
function setPath(o, path, v) {
  path.slice(0, -1).forEach(p => { if (o[p] === null || typeof o[p] !== 'object') o[p] = {}; o = o[p]; });
  o[path[path.length - 1]] = v;
}
function compileSet(set, scope) {
  const [t] = scope.tables;
  const list = set.map(({ path, e }) => {
    if (path.length > 1 && path[0] === t.alias) path = path.slice(1);
    const r = resolve({ q: path.slice(0, -1), n: path[path.length - 1] }, scope);
    if (!r.path) unsupported($t`_key 不能直接修改`);
    const col = t.cols && t.cols.find(c => c.name === r.path[0]);
    if (e.t === 'default') { const d = col?.default ?? null; e = d?.now ? { t: 'fn', name: 'NOW', args: [] } : { t: 'lit', v: d }; }
    return { path: r.path, col, f: compile(e, scope) };
  });
  const touch = (t.cols || []).filter(c => c.onUpdate && !list.some(s => s.col === c));
  const apply = (v, k, extra) => { // 回傳新值；沒有變動則回傳 undefined
    let n = structuredClone(v), changed = false;
    const ctx = { r: [n], k: [k], ...extra };
    for (const s of list) { // 依序套用，後面的運算式看得到前面的結果（與 MySQL 相同）
      let x = s.f(ctx);
      if (s.col && s.path.length === 1) x = checked(s.col, x);
      if (s.path.length === 1 && s.path[0] === '_value' && !isObjRow(n)) { changed ||= !same(n, x); ctx.r[0] = n = x; continue; }
      if (!isObjRow(n)) fail('ER_WRONG_VALUE', $t`這筆紀錄不是物件，只能修改 _value`);
      const old = getter({ i: 0, path: s.path })(ctx);
      if (!same(old, x)) { changed = true; setPath(n, s.path, structuredClone(x)); }
    }
    if (!changed) return undefined;
    for (const c of touch) n[c.name] = coerce(c, new Date());
    if (t.cols) dropNulls(n);
    return n;
  };
  apply.cols = [...list.map(s => s.path[0]), ...touch.map(c => c.name)];
  return apply;
}
/** NULL 以「沒有該屬性」儲存：WebKit 會把 null 放進唯一索引，使多個 NULL 互相衝突 */
function dropNulls(v) { for (const k in v) if (isNil(v[k])) delete v[k]; }
const same = (a, b) => a === b || (isNil(a) && isNil(b)) || (typeof a === typeof b && typeof a === 'object' && a !== null && b !== null && !(jsType(a) === 'BLOB' || jsType(b) === 'BLOB') && isDate(a) === isDate(b) && JSON.stringify(a) === JSON.stringify(b));

const pathGet = (v, p) => p.split('.').reduce((o, k) => o?.[k], v);
const keyOf = (v, kp) => Array.isArray(kp) ? kp.map(p => pathGet(v, p)) : pathGet(v, kp);

/** 套用 set 並寫回，回傳實際變動的列數 */
async function writeBack(w, tbl, rows, set, extra) {
  const list = [];
  for (const { k, v } of rows) { const n = set(v, k, extra); if (n !== undefined) list.push({ k, v, n }); }
  await w.change(tbl, list);
  return list.length;
}

/** 找出與 v 衝突的既有列；selfKey 是正在更新的列，略過不算 */
async function conflict(st, tbl, v, key, selfKey) {
  const valid = k => { try { indexedDB.cmp(k, k); return true; } catch { return false; } };
  const pk = tbl.keyPath !== null ? keyOf(v, tbl.keyPath) : key;
  if (selfKey === undefined && valid(pk)) { const old = await req(st.get(pk)); if (old !== undefined) return { k: pk, v: old, name: 'PRIMARY', val: pk }; }
  for (const x of tbl.indexes) {
    if (!x.unique) continue;
    const val = keyOf(v, x.keyPath);
    for (const one of x.multiEntry && Array.isArray(val) ? val : [val]) {
      if (!valid(one)) continue;
      const k = await req(st.index(x.name).getKey(one));
      if (k !== undefined && !(selfKey !== undefined && keyEq(k, selfKey))) return { k, v: await req(st.get(k)), name: x.name, val: one };
    }
  }
  return null;
}
const dupError = c => new SQLError('ER_DUP_ENTRY', c ? $t`索引 '${c.name}' 的值 '${[].concat(c.val).map(toStr).join('-')}' 重複` : $t`違反唯一性限制：資料重複`);

async function createConnection(opt = {}) {
  if (typeof opt === 'string') opt = { database: opt };
  if (opt.database && !(await listDatabases()).includes(opt.database)) {
    if (!opt.createDatabaseIfNotExist) fail('ER_BAD_DB_ERROR', $t`未知的資料庫 '${opt.database}'`);
    (await openDB(opt.database, 1, () => {})).close();
  }
  return new Connection(opt.database);
}

global.IDBSQL = { createConnection, setLanguage, functions: [...new Set([...AGGS, ...WINFN, ...Object.keys(FN), 'DATABASE', 'CONVERT', 'DATE_SUB'])], types: [...INT, ...REAL, ...TEXT, ...TIME, ...BIN, 'JSON'], escapeId, escape: v => isNil(v) ? 'NULL' : typeof v === 'number' ? String(v) : typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : quote(toStr(v)), SQLError, parse: (s, p) => new Parser(s, p).all() };
})(typeof window !== 'undefined' ? window : globalThis);

/*!
 * MIT License
 *
 * Copyright (c) 2026 MyIdxDB Admin contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
