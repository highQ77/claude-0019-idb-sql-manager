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
 *   - 子查詢不可參照外層查詢的欄位。沒有外來鍵、檢視表、觸發程序、使用者權限。
 *   - 虛擬欄位 `_key` 是該列的 IndexedDB 主鍵，比較時嚴格區分型別。
 */
(function (global) {
'use strict';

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
      if (e < 0) fail('ER_PARSE_ERROR', '註解沒有結尾 */');
      i = e + 2; continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      let v = ''; i++;
      for (;;) {
        if (i >= src.length) fail('ER_PARSE_ERROR', `引號 ${c} 沒有結尾`);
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
    if (!op) fail('ER_PARSE_ERROR', `無法辨識的字元 '${c}'（位置 ${i + 1}）`);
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
    fail('ER_PARSE_ERROR', t.t === 'eof' ? 'SQL 語法錯誤：敘述不完整' : `SQL 語法錯誤，靠近 '${this.src.slice(t.s, t.s + 40)}'`);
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
    if (this.isOp('.')) unsupported('不支援 資料庫.資料表 的寫法，請先執行 USE 資料庫');
    return n;
  }
  list(fn) { const r = [fn()]; while (this.op(',')) r.push(fn()); return r; }
  parens(fn) { this.needOp('('); const r = fn(); this.needOp(')'); return r; }
  param() {
    if (this.pi >= this.params.length) fail('ER_WRONG_ARGUMENTS', `參數不足：第 ${this.pi + 1} 個 ? 沒有對應的值`);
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
    if (this.pi < this.params.length) fail('ER_WRONG_ARGUMENTS', `參數過多：給了 ${this.params.length} 個，只用到 ${this.pi} 個`);
    return out;
  }

  statement() {
    if (this.isKw('SELECT')) return this.select();
    if (this.isOp('(')) unsupported('不支援以括號開頭的查詢');
    if (this.kw('EXPLAIN')) {
      if (!this.isKw('SELECT', 'UPDATE', 'DELETE')) return { t: 'describe', table: this.tableName() };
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
      unsupported('不支援跨敘述交易：IndexedDB 的交易閒置時會自動提交。每個 SQL 敘述本身就是不可分割的，多列寫入請合併成一個 INSERT');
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
    if (!Number.isInteger(v) || v < 0) fail('ER_PARSE_ERROR', 'LIMIT / OFFSET 必須是非負整數');
    return v;
  }
  tableRef() {
    if (this.isOp('(')) unsupported('不支援 FROM 裡的子查詢');
    const name = this.tableName();
    let alias = name;
    if (this.kw('AS')) alias = this.ident();
    else if (this.tok.t === 'qid' || (this.tok.t === 'id' && !RESERVED.has(this.tok.u))) alias = this.ident();
    return { name, alias };
  }

  select() {
    this.needKw('SELECT');
    const q = { t: 'select', distinct: this.kw('DISTINCT'), items: [], from: null, joins: [], where: null, group: [], having: null, order: [], limit: null, offset: 0 };
    q.items = this.list(() => {
      if (this.op('*')) return { star: true };
      const a = this.tok, b = this.peek(1), c = this.peek(2);
      if ((a.t === 'id' || a.t === 'qid') && b.t === 'op' && b.v === '.' && c.t === 'op' && c.v === '*') { this.p += 3; return { star: true, q: a.v }; }
      const s = a.s, e = this.expr();
      let name = e.t === 'col' ? e.n : this.src.slice(s, this.toks[this.p - 1].e), alias = null;
      if (this.kw('AS')) alias = this.tok.t === 'str' ? (this.p++, this.toks[this.p - 1].v) : this.ident();
      else if (this.tok.t === 'qid' || this.tok.t === 'str' || (this.tok.t === 'id' && !RESERVED.has(this.tok.u))) { alias = this.tok.v; this.p++; }
      return { e, name: alias ?? name, alias };
    });
    if (this.kw('FROM')) {
      q.from = this.tableRef();
      for (;;) {
        let type = 'inner';
        if (this.op(',')) { q.joins.push({ type, table: this.tableRef(), on: null }); continue; }
        if (this.isKw('LEFT', 'RIGHT')) { type = this.tok.u.toLowerCase(); this.p++; this.kw('OUTER'); this.needKw('JOIN'); }
        else if (this.kw('INNER') || this.kw('CROSS')) this.needKw('JOIN');
        else if (!this.kw('JOIN')) break;
        const j = { type, table: this.tableRef(), on: null };
        if (this.kw('ON')) j.on = this.expr();
        else if (this.isKw('USING')) unsupported('不支援 USING，請改用 ON a.x = b.x');
        else if (type !== 'inner') this.err();
        q.joins.push(j);
      }
    }
    if (this.kw('WHERE')) q.where = this.expr();
    if (this.kw('GROUP', 'BY')) q.group = this.list(() => this.expr());
    if (this.kw('HAVING')) q.having = this.expr();
    if (this.kw('ORDER', 'BY')) q.order = this.orderList();
    if (this.kw('LIMIT')) {
      q.limit = this.limitNum();
      if (this.op(',')) { q.offset = q.limit; q.limit = this.limitNum(); }
      else if (this.kw('OFFSET')) q.offset = this.limitNum();
    }
    if (this.isKw('UNION')) unsupported('不支援 UNION');
    return q;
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
        if (!q.obj || typeof q.obj !== 'object') fail('ER_WRONG_ARGUMENTS', 'INSERT ... SET ? 的參數必須是物件');
      } else {
        const a = this.assignments();
        q.cols = a.map(x => x.path.join('.')); q.rows = [a.map(x => x.e)];
      }
    } else {
      if (this.isOp('(')) q.cols = this.parens(() => this.isOp(')') ? [] : this.list(() => this.ident()));
      if (this.isKw('SELECT')) q.sel = this.select();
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
    if (this.isKw('FULLTEXT', 'SPATIAL')) unsupported('不支援 FULLTEXT / SPATIAL 索引');
    if (this.kw('UNIQUE')) { unique = true; if (!this.kw('KEY')) this.kw('INDEX'); }
    else if (!this.kw('INDEX') && !this.kw('KEY')) return null;
    const name = this.isOp('(') ? null : this.ident(), cols = this.idxCols();
    return { name: name ?? cols.join('_'), cols, unique };
  }
  columnDef() {
    const c = { name: this.ident(), type: '', args: null, nullable: true, default: null, auto: false };
    if (c.name === '_key' || c.name === '_value') fail('ER_WRONG_COLUMN_NAME', `${c.name} 是保留的虛擬欄位名稱`);
    if (this.tok.t !== 'id') this.err();
    c.type = this.tok.u; this.p++;
    if (!knownType(c.type)) fail('ER_PARSE_ERROR', `不認得的欄位型別 ${c.type}`);
    if (this.isOp('(')) c.args = this.parens(() => this.list(() => {
      if (this.tok.t !== 'num' && this.tok.t !== 'str') this.err();
      this.p++; return this.toks[this.p - 1].v;
    }));
    let pk = false, unique = false;
    for (;;) {
      if (this.kw('NOT', 'NULL')) c.nullable = false;
      else if (this.kw('NULL')) c.nullable = true;
      else if (this.kw('AUTO_INCREMENT')) c.auto = true;
      else if (this.kw('PRIMARY', 'KEY')) pk = true;
      else if (this.kw('UNIQUE')) { this.kw('KEY'); unique = true; }
      else if (this.kw('UNSIGNED') || this.kw('ZEROFILL') || this.kw('SIGNED'));
      else if (this.kw('COMMENT')) { if (this.tok.t !== 'str') this.err(); c.comment = this.tok.v; this.p++; }
      else if (this.kw('CHARACTER', 'SET') || this.kw('CHARSET') || this.kw('COLLATE')) this.ident();
      else if (this.kw('ON', 'UPDATE')) { this.now(); c.onUpdate = true; }
      else if (this.kw('DEFAULT')) {
        if (this.isKw('CURRENT_TIMESTAMP', 'NOW')) { this.now(); c.default = { now: true }; }
        else c.default = evalConst(this.unary());
      } else break;
    }
    if (c.default !== null && !c.default.now) c.default = coerce(c, c.default);
    return { col: c, pk, unique };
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
    const q = { t: 'create', ine: this.kw('IF', 'NOT', 'EXISTS'), table: this.tableName(), cols: [], pk: null, idx: [] };
    this.parens(() => this.list(() => {
      if (this.isKw('FOREIGN', 'CONSTRAINT', 'CHECK')) unsupported('不支援 FOREIGN KEY / CONSTRAINT / CHECK');
      if (this.kw('PRIMARY', 'KEY')) { if (q.pk) fail('ER_MULTIPLE_PRI_KEY', '定義了多個主鍵'); q.pk = this.idxCols(); return; }
      const ix = this.indexDef();
      if (ix) { q.idx.push(ix); return; }
      const d = this.columnDef();
      if (q.cols.some(c => c.name.toLowerCase() === d.col.name.toLowerCase())) fail('ER_DUP_FIELDNAME', `欄位名稱重複 '${d.col.name}'`);
      q.cols.push(d.col);
      if (d.pk) { if (q.pk) fail('ER_MULTIPLE_PRI_KEY', '定義了多個主鍵'); q.pk = [d.col.name]; }
      if (d.unique) q.idx.push({ name: d.col.name, cols: [d.col.name], unique: true });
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
        const idx = this.indexDef();
        if (idx) return { a: 'addindex', idx };
        if (this.isKw('PRIMARY', 'FOREIGN', 'CONSTRAINT')) unsupported('IndexedDB 建立後不能變更主鍵，也沒有外來鍵');
        this.kw('COLUMN');
        const d = this.columnDef();
        if (d.pk || d.col.auto) unsupported('IndexedDB 建立後不能新增主鍵或 AUTO_INCREMENT 欄位');
        return { a: 'addcol', col: d.col, unique: d.unique };
      }
      if (this.kw('DROP')) {
        if (this.kw('INDEX') || this.kw('KEY')) return { a: 'dropindex', name: this.ident() };
        if (this.isKw('PRIMARY')) unsupported('IndexedDB 建立後不能移除主鍵');
        this.kw('COLUMN');
        return { a: 'dropcol', name: this.ident() };
      }
      if (this.kw('RENAME')) { if (!this.kw('TO')) this.kw('AS'); return { a: 'rename', to: this.tableName() }; }
      if (this.isKw('MODIFY', 'CHANGE')) unsupported('不支援 MODIFY / CHANGE COLUMN');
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
        if (this.isKw('SELECT')) a = { t: 'in', a, list: null, sub: this.select(), not };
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
      if (this.isKw('SELECT')) { const sel = this.select(); this.needOp(')'); return { t: 'sub', kind: 'scalar', sel }; }
      const e = this.expr(); this.needOp(')'); return e;
    }
    if (t.t === 'id') {
      if (this.kw('NULL')) return { t: 'lit', v: null };
      if (this.kw('TRUE')) return { t: 'lit', v: true };
      if (this.kw('FALSE')) return { t: 'lit', v: false };
      if (this.kw('EXISTS')) return { t: 'sub', kind: 'exists', sel: this.parens(() => this.select()) };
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
      if (name !== 'GROUP_CONCAT' && f.args.length > 1) unsupported(`${name} 只接受一個參數`);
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
    if (!Object.hasOwn(FN, name) && name !== 'DATABASE') fail('ER_SP_DOES_NOT_EXIST', `函式 ${name} 不存在`);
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
function likeRe(p, re) {
  const k = (re ? 'r' : 'l') + p;
  let r = likeCache.get(k);
  if (!r) {
    if (re) { try { r = new RegExp(p, 'i'); } catch { fail('ER_REGEXP_ERROR', `無效的正規表示式 '${p}'`); } }
    else {
      let s = '';
      for (let i = 0; i < p.length; i++) {
        const c = p[i];
        if (c === '\\' && i + 1 < p.length) s += p[++i].replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
        else s += c === '%' ? '.*' : c === '_' ? '.' : c.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
      }
      r = new RegExp('^' + s + '$', 'is');
    }
    if (likeCache.size > 200) likeCache.clear();
    likeCache.set(k, r);
  }
  return r;
}

function jsonPath(v, path) {
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return null; } }
  if (path[0] !== '$') fail('ER_INVALID_JSON_PATH', `無效的 JSON 路徑 '${path}'`);
  const re = /\.(?:"([^"]+)"|([^.[\]]+))|\[(\d+)\]/y;
  re.lastIndex = 1;
  while (re.lastIndex < path.length) {
    const m = re.exec(path);
    if (!m) fail('ER_INVALID_JSON_PATH', `無效的 JSON 路徑 '${path}'`);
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
    } else unsupported(`不支援的 INTERVAL 單位 ${unit}`);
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
    if (t === 'JSON') { try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { fail('ER_INVALID_JSON_TEXT', '無效的 JSON 文字'); } }
    return toStr(v);
  },
  UUID: () => global.crypto?.randomUUID?.() ?? 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => (Math.random() * 16 | 0).toString(16)),
  VERSION: () => 'idb-sql 1.0',
};

/** 依欄位型別轉換寫入值；不合法就拋錯（等同 MySQL strict mode） */
function coerce(c, v) {
  if (isNil(v)) return null;
  const bad = () => fail('ER_TRUNCATED_WRONG_VALUE_FOR_FIELD', `欄位 '${c.name}'（${c.type}）的值不正確：'${toStr(v).slice(0, 60)}'`);
  if (INT.has(c.type) || REAL.has(c.type)) {
    let n = typeof v === 'boolean' ? +v : typeof v === 'string' ? strictNum(v) : typeof v === 'number' || typeof v === 'bigint' ? Number(v) : NaN;
    if (!Number.isFinite(n)) bad();
    if (INT.has(c.type)) return roundTo(n);
    return c.args && /^(DEC|NUM)/.test(c.type) ? roundTo(n, c.args[1] || 0) : n;
  }
  if (TEXT.has(c.type)) {
    const s = toStr(v);
    if (c.type === 'ENUM') { if (c.args && !c.args.includes(s)) bad(); }
    else if (c.args && /CHAR$/.test(c.type) && [...s].length > c.args[0]) fail('ER_DATA_TOO_LONG', `欄位 '${c.name}' 的資料過長（上限 ${c.args[0]} 字元）`);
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
    try { return JSON.parse(v); } catch { fail('ER_INVALID_JSON_TEXT', `欄位 '${c.name}' 的 JSON 文字無效`); }
  }
  return v;
}

/* ───────────── 編譯運算式為函式 ─────────────
 * ctx = { r: [各表的值], k: [各表的主鍵], g: 群組內的 ctx 陣列, nv: ON DUPLICATE 的新值 } */

const EMPTY_SCOPE = { tables: [], agg: false, outer: [] };
const evalConst = node => compile(node, EMPTY_SCOPE)({ r: [], k: [] });
const isObjRow = v => isPlain(v);

/** 找出欄位屬於哪個表：回傳 { i, path }，path 為 null 代表 _key */
function resolve(node, scope) {
  const { q, n } = node, full = [...q, n].join('.');
  const unknown = () => fail('ER_BAD_FIELD_ERROR', `未知的欄位 '${full}'`);
  const inTable = (t, i, path) => {
    if (path.length === 1 && path[0] === '_key') return { i, path: null };
    if (!t.cols) return { i, path };
    const c = t.cols.find(c => c.name === path[0]) || t.cols.find(c => c.name.toLowerCase() === path[0].toLowerCase());
    return c ? { i, path: [c.name, ...path.slice(1)] } : null;
  };
  if (q.length) {
    const i = scope.tables.findIndex(t => t.alias === q[0]);
    if (i >= 0) return inTable(scope.tables[i], i, [...q.slice(1), n]) || unknown();
    if (scope.outer.includes(q[0])) unsupported(`子查詢參照了外層的 '${full}'；不支援相關子查詢，請改用 JOIN`);
  }
  const path = [...q, n], ts = scope.tables;
  if (path[0] === '_key' && ts.length === 1) return { i: 0, path: null };
  const managed = ts.map((t, i) => t.cols && path[0] !== '_key' ? inTable(t, i, path) : null).filter(Boolean);
  const loose = ts.map((t, i) => t.cols ? null : { i, path }).filter(Boolean);
  if (managed.length === 1) return managed[0];
  if (managed.length > 1 || loose.length > 1 || (path[0] === '_key' && ts.length > 1)) fail('ER_NON_UNIQ_ERROR', `欄位 '${full}' 不明確，請加上資料表名稱`);
  return loose[0] || unknown();
}
function getter({ i, path }) {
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
      if (!scope.newval) fail('ER_PARSE_ERROR', 'VALUES() 只能用在 ON DUPLICATE KEY UPDATE');
      resolve({ q: [], n: node.n }, scope);
      return c => c.nv[node.n] ?? null;
    }
    case 'default': fail('ER_NOT_SUPPORTED_YET', 'DEFAULT 只能直接作為欄位的值');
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
      const a = C(node.a), strict = isKeyCol(node.a, scope), list = node.list.map(C), not = node.not;
      return c => {
        const v = a(c); if (isNil(v)) return null;
        let sawNull = false;
        for (const f of list) {
          const x = f(c);
          if (isNil(x)) sawNull = true;
          else if (strict ? keyEq(v, x) : cmp(v, x) === 0) return +!not;
        }
        return sawNull ? null : +not;
      };
    }
    case 'like': {
      const a = C(node.a), b = C(node.b), { re, not } = node;
      return c => { const x = a(c), y = b(c); return isNil(x) || isNil(y) ? null : +(likeRe(toStr(y), re).test(toStr(x)) !== not); };
    }
    case 'case': {
      const w = node.whens.map(([x, y]) => [C(x), C(y)]), e = C(node.els);
      return c => { for (const [x, y] of w) if (truth(x(c))) return y(c); return e(c); };
    }
    case 'fn': {
      if (node.name === 'DATABASE') return () => scope.db ?? null;
      const f = FN[node.name], args = node.args.map(C), nullOk = NULL_OK.has(node.name);
      if (f.length > args.length && !['SUBSTRING', 'SUBSTR', 'MID', 'ROUND', 'UNIX_TIMESTAMP'].includes(node.name)) fail('ER_WRONG_PARAMCOUNT_TO_NATIVE_FCT', `函式 ${node.name} 的參數數量不正確`);
      return c => { const v = args.map(g => g(c)); return !nullOk && v.some(isNil) ? null : f(...v) ?? null; };
    }
    case 'agg': return compileAgg(node, scope);
    case 'sub': fail('ER_NOT_SUPPORTED_YET', '此處不支援子查詢');
  }
  fail('ER_PARSE_ERROR', '無法處理的運算式');
}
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
  if (!scope.agg) fail('ER_INVALID_GROUP_FUNC_USE', `此處不可使用彙總函式 ${node.name}`);
  const inner = { ...scope, agg: false }, args = node.args.map(n => compile(n, inner));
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

/** 走訪 AST，f 回傳非 undefined 時取代該節點 */
function mapAst(n, f) {
  if (Array.isArray(n)) return n.map(x => mapAst(x, f));
  if (!isPlain(n)) return n;
  const r = f(n);
  if (r !== undefined) return r;
  if (n.t === 'lit' || n.t === 'select') return n;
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
  const isConst = n => !has(n, x => x.t === 'col' || x.t === 'agg' || x.t === 'newval' || x.t === 'sub' || (x.t === 'fn' && (x.name === 'RAND' || x.name === 'UUID')));
  const colOf = n => { if (n.t !== 'col') return null; const r = resolve(n, scope); return r.i !== ti ? null : r.path ? r.path.join('.') : '_key'; };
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
  if (e.name === 'ConstraintError') return new SQLError('ER_DUP_ENTRY', '違反唯一性限制：資料重複');
  if (e.name === 'QuotaExceededError') return new SQLError('ER_DISK_FULL', '超出瀏覽器的儲存空間上限');
  if (e.name === 'DataError') return new SQLError('ER_WRONG_VALUE', '主鍵的值無效（只能是數字、字串、日期、二進位資料或其陣列）');
  if (e.name === 'DataCloneError') return new SQLError('ER_WRONG_VALUE', '值無法存入 IndexedDB（例如函式或 DOM 節點）');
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
      if (dead) return abort(new SQLError('ER_LOCK_WAIT_TIMEOUT', '已逾時'));
      if (!upgrade) return ev.oldVersion === 0 ? abort(new SQLError('ER_BAD_DB_ERROR', `未知的資料庫 '${name}'`)) : undefined;
      try { Promise.resolve(upgrade(r.result, tx)).catch(abort); } catch (e) { abort(e); }
    };
    r.onblocked = () => {
      timer = setTimeout(() => { dead = true; no(new SQLError('ER_LOCK_WAIT_TIMEOUT', `資料庫 '${name}' 正被其他分頁或程式使用，無法變更結構。請關閉它們後重試`)); }, BLOCK_MS);
    };
    r.onsuccess = () => { clearTimeout(timer); if (dead) r.result.close(); else ok(r.result); };
    r.onerror = () => { clearTimeout(timer); no(translate(saved || r.error)); };
  });
}

async function listDatabases() {
  if (!indexedDB.databases) unsupported('此瀏覽器不支援 indexedDB.databases()，無法列出資料庫');
  return (await indexedDB.databases()).map(d => d.name).sort();
}

const cleanCols = cols => cols.map(c => ({ ...c }));
const isDupErr = e => e?.name === 'ConstraintError';

/* ───────────── 連線 ───────────── */

class Connection {
  constructor(database) { this.database = database || null; this._h = null; this._q = Promise.resolve(); }

  /** 仿 mysql2/promise：SELECT 類回傳 [rows, fields]，寫入類回傳 [ResultSetHeader, undefined] */
  async query(sql, params) {
    const out = await this.run(sql, params);
    if (out.length !== 1) fail(out.length ? 'ER_PARSE_ERROR' : 'ER_EMPTY_QUERY', out.length ? 'query() 一次只能執行一個敘述，多個敘述請用 run()' : '查詢是空的');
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
    if (!this.database) fail('ER_NO_DB_ERROR', '尚未選擇資料庫，請先執行 USE 資料庫');
    if (this._h) return this._h;
    const db = await openDB(this.database), h = { db, schema: new Map(), version: db.version };
    const drop = () => { db.close(); if (this._h === h) this._h = null; };
    db.onversionchange = drop; db.onclose = drop;
    if (db.objectStoreNames.contains(SCHEMA))
      for (const r of await req(db.transaction(SCHEMA).objectStore(SCHEMA).getAll())) h.schema.set(r.table, r.columns);
    return this._h = h;
  }
  _tables(h) { return [...h.db.objectStoreNames].filter(n => n !== SCHEMA); }
  _meta(h, names) {
    const all = this._tables(h);
    for (const n of names) if (!all.includes(n)) fail('ER_NO_SUCH_TABLE', `資料表 '${this.database}.${n}' 不存在`);
    if (!names.length) return [];
    const tx = h.db.transaction([...new Set(names)]);
    return names.map(n => describeStore(tx.objectStore(n), h.schema.get(n)));
  }
  async _tx(h, names, mode, fn) {
    const tx = h.db.transaction([...new Set(names)], mode);
    const done = new Promise((ok, no) => { tx.oncomplete = ok; tx.onabort = () => no(tx.error || new SQLError('ER_ABORTED', '交易已中止')); });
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

  /** 先執行不相關子查詢，再把結果代回 AST */
  async _subs(ast, outer) {
    const jobs = [];
    const mark = n => {
      if (n.t === 'sub' || (n.t === 'in' && n.sub)) { jobs.push(n); return n.t === 'in' ? { ...n, a: mapAst(n.a, mark) } : n; }
    };
    mapAst({ ...ast, t: 'root' }, mark);
    if (!jobs.length) return ast;
    const done = new Map();
    for (const n of jobs) {
      const sel = n.sub || (n.kind === 'exists' ? { ...n.sel, limit: Math.min(n.sel.limit ?? 1, 1) } : n.sel), r = await this.x_select(sel, outer);
      if (n.kind === 'exists') { done.set(n, { t: 'lit', v: r.matrix.length ? 1 : 0 }); continue; }
      if (r.fields.length !== 1) fail('ER_OPERAND_COLUMNS', '子查詢只能回傳一個欄位');
      const vals = r.matrix.map(m => m[0]);
      if (n.sub) done.set(n, vals.map(v => ({ t: 'lit', v })));
      else {
        if (vals.length > 1) fail('ER_SUBQUERY_NO_1_ROW', '子查詢回傳了多於一列');
        done.set(n, { t: 'lit', v: vals[0] ?? null });
      }
    }
    const swap = n => {
      if (!done.has(n)) return undefined;
      return n.t === 'in' ? { t: 'in', a: mapAst(n.a, swap), list: done.get(n), not: n.not } : done.get(n);
    };
    return { ...mapAst({ ...ast, t: 'root' }, swap), t: ast.t };
  }

  async x_explain({ q }) {
    const rows = [];
    if (q.t === 'select') await this.x_select(q, [], rows);
    else {
      q = await this._subs(q, []);
      const h = await this._open(), [tbl] = this._meta(h, [q.table.name]);
      tbl.alias = q.table.alias;
      const scope = { tables: [tbl], agg: false, outer: [], db: this.database };
      if (q.where) compile(q.where, scope);
      await this._tx(h, [tbl.name], 'readonly', async tx => { await fetchRows(tx, tbl, plan(tbl, 0, scope, q.where), rows); });
    }
    return table(['table', 'type', 'key', 'rows', 'Extra'], rows);
  }

  async x_select(q, outer = [], explain = null) {
    const refs = q.from ? [q.from, ...q.joins.map(j => j.table)] : [];
    q = await this._subs(q, [...outer, ...refs.map(r => r.alias)]);
    const h = refs.length ? await this._open() : null;
    const tables = h ? this._meta(h, refs.map(r => r.name)) : [];
    tables.forEach((t, i) => { t.alias = refs[i].alias; });
    if (new Set(refs.map(r => r.alias)).size < refs.length) fail('ER_NONUNIQ_TABLE', '資料表名稱或別名重複，請用 AS 取不同別名');
    const base = { tables, agg: false, outer, db: this.database };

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
      if (!it || it.star) fail('ER_BAD_FIELD_ERROR', `未知的欄位位置 '${e.v}'`);
      return it.e;
    };
    const group = q.group.map(e => expand(byPos(e), true));
    const having = q.having && expand(q.having);
    const order = q.order.map(o => ({ e: expand(byPos(o.e)), desc: o.desc }));
    const grouped = group.length > 0 || hasAgg(q.items.map(i => i.e || null)) || (having && hasAgg(having)) || hasAgg(order.map(o => o.e));
    if (grouped && q.items.some(i => i.star)) fail('ER_WRONG_FIELD_WITH_GROUP', '使用彙總函式或 GROUP BY 時不可 SELECT *');

    // 全部先編譯，讓欄位錯誤在讀資料前就出現
    const outScope = { ...base, agg: grouped };
    const where = q.where && compile(q.where, base);
    const gf = group.map(e => compile(e, base));
    const hf = having && compile(having, outScope);
    const of = order.map(o => ({ f: compile(o.e, outScope), desc: o.desc }));
    const joins = q.joins.map((j, i) => {
      const scope = { ...base, tables: tables.slice(0, i + 2) };
      return { ...j, ti: i + 1, f: j.on && compile(j.on, scope), hash: hashPair(j.on, i + 1, scope) };
    });
    const items = q.items.map(it => {
      if (!it.star) return { name: it.name, f: compile(it.e, outScope) };
      if (it.q && !tables.some(t => t.alias === it.q)) fail('ER_BAD_TABLE_ERROR', `未知的資料表 '${it.q}'`);
      if (!tables.length) fail('ER_NO_TABLES_USED', 'SELECT * 需要 FROM');
      return { star: tables.map((t, i) => i).filter(i => !it.q || tables[i].alias === it.q) };
    });

    let ctxs = [{ r: [], k: [] }], sorted = false;
    if (tables.length) {
      const t0 = tables[0], solo = tables.length === 1 && !where && !explain;
      // 不需讀出資料的快速路徑
      if (solo && grouped && !group.length && !having && !order.length && q.items.every(i => i.e?.t === 'agg' && i.e.name === 'COUNT' && !i.e.args.length)) {
        const n = await this._tx(h, [t0.name], 'readonly', tx => req(tx.objectStore(t0.name).count()));
        const rows = [q.items.map(() => n)].slice(q.offset, q.limit === null ? undefined : q.offset + q.limit);
        return table(items.map(i => i.name), rows);
      }
      const pkOrder = order.length === 0 || (order.length === 1 && !order[0].desc && order[0].e.t === 'col' && (p => p.path === null || (typeof t0.keyPath === 'string' && p.path.join('.') === t0.keyPath))(resolve(order[0].e, base)));
      const cap = solo && !grouped && !q.distinct && pkOrder && q.limit !== null ? q.offset + q.limit : null;
      sorted = cap !== null;
      ctxs = await this._tx(h, tables.map(t => t.name), 'readonly', async tx => {
        let left = (await fetchRows(tx, t0, plan(t0, 0, base, q.where), explain, cap)).map(x => ({ r: [x.v], k: [x.k] }));
        for (const j of joins) {
          const t = tables[j.ti];
          const right = await fetchRows(tx, t, j.type === 'inner' ? plan(t, j.ti, base, q.where) : { type: 'ALL', key: null, ranges: null }, explain, null, j.hash ? 'hash join' : '');
          left = joinRows(left, right, j);
        }
        return left;
      });
      if (explain) return null;
    } else if (explain) { explain.push([null, null, null, null, 'No tables used']); return null; }

    if (where) ctxs = ctxs.filter(c => truth(where(c)));
    if (grouped) {
      if (group.length) {
        const m = new Map();
        for (const c of ctxs) { const k = groupKey(gf.map(f => f(c))); const g = m.get(k); g ? g.push(c) : m.set(k, [c]); }
        ctxs = [...m.values()].map(g => ({ ...g[0], g }));
      } else ctxs = [{ ...(ctxs[0] || { r: tables.map(() => null), k: tables.map(() => null) }), g: ctxs }];
    }
    if (hf) ctxs = ctxs.filter(c => truth(hf(c)));
    if (of.length && !sorted) ctxs = sortBy(ctxs.map(c => ({ c, s: of.map(o => o.f(c)) })), of).map(x => x.c);
    const page = a => q.offset || q.limit !== null ? a.slice(q.offset, q.limit === null ? undefined : q.offset + q.limit) : a;
    if (!q.distinct) ctxs = page(ctxs);

    const cols = [];
    for (const it of items) {
      if (!it.star) { cols.push(it); continue; }
      for (const i of it.star) for (const n of starCols(tables[i], ctxs.map(c => c.r[i]))) cols.push({ name: n, f: getter({ i, path: n === '_key' ? null : [n] }) });
    }
    let matrix = ctxs.map(c => cols.map(x => x.f(c) ?? null));
    if (q.distinct) { const s = new Set(); matrix = page(matrix.filter(r => { const k = groupKey(r); return !s.has(k) && s.add(k); })); }
    return table(cols.map(c => c.name), matrix);
  }

  /* 寫入 */

  _row(tbl, cols, vals) { // 建立一筆新紀錄（尚未處理自動編號）
    const v = {}; let key;
    if (tbl.cols) for (const c of tbl.cols) v[c.name] = undefined;
    cols.forEach((n, i) => {
      if (n === '_key') { if (!isNil(vals[i]) && vals[i] !== DEFAULT) key = vals[i]; return; }
      if (tbl.cols) {
        const c = tbl.cols.find(c => c.name.toLowerCase() === n.toLowerCase()) || fail('ER_BAD_FIELD_ERROR', `未知的欄位 '${n}'`);
        n = c.name;
      }
      v[n] = vals[i] === DEFAULT ? undefined : vals[i];
    });
    if (!tbl.cols) {
      if ('_value' in v) { if (Object.keys(v).length > 1) fail('ER_WRONG_VALUE', '_value 不可與其他欄位同時寫入'); return { v: v._value, key }; }
      for (const n of Object.keys(v)) if (v[n] === undefined) delete v[n]; else if (n.includes('.')) { const x = v[n]; delete v[n]; setPath(v, n.split('.'), x); }
      if (tbl.auto && typeof tbl.keyPath === 'string' && v[tbl.keyPath] === null) delete v[tbl.keyPath];
      return { v, key };
    }
    for (const c of tbl.cols) {
      if (v[c.name] === undefined) {
        if (c.auto) { delete v[c.name]; continue; }
        if (c.default === null && !c.nullable) fail('ER_NO_DEFAULT_FOR_FIELD', `欄位 '${c.name}' 沒有預設值，必須提供`);
        v[c.name] = c.default?.now ? coerce(c, new Date()) : c.default;
      } else if (v[c.name] === null && c.auto) delete v[c.name];
      else v[c.name] = checked(c, v[c.name]);
    }
    dropNulls(v);
    return { v, key };
  }

  async x_insert(q) {
    q = await this._subs(q, []);
    const h = await this._open(), [tbl] = this._meta(h, [q.table]);
    tbl.alias = q.table;
    let cols = q.cols, rows;
    if (q.obj) { const objs = Array.isArray(q.obj) ? q.obj : [q.obj]; rows = objs.map(o => this._row(tbl, Object.keys(o), Object.values(o))); }
    else {
      let vals;
      if (q.sel) {
        const r = await this.x_select(q.sel);
        vals = r.matrix; cols = cols || (tbl.cols ? null : r.fields.map(f => f.name));
      } else vals = q.rows.map(r => r.map(e => e.t === 'default' ? DEFAULT : compile(e, { ...EMPTY_SCOPE, db: this.database })({ r: [], k: [] })));
      if (!cols) { if (!tbl.cols) fail('ER_WRONG_VALUE_COUNT', '此資料表沒有欄位定義，INSERT 必須列出欄位名稱'); cols = tbl.cols.map(c => c.name); }
      vals.forEach((v, i) => { if (v.length !== cols.length) fail('ER_WRONG_VALUE_COUNT_ON_ROW', `第 ${i + 1} 列的值數量（${v.length}）與欄位數量（${cols.length}）不符`); });
      rows = vals.map(v => this._row(tbl, cols, v));
    }
    const dup = q.dup && compileSet(q.dup, { tables: [tbl], agg: false, outer: [], newval: true, db: this.database });
    if (this._h !== h) return this.x_insert(q); // 期間被其他分頁的升級關閉
    return this._tx(h, [tbl.name], 'readwrite', async tx => {
      const st = tx.objectStore(tbl.name);
      let affected = 0, insertId = 0, warn = 0;
      for (const { v, key } of rows) {
        const add = () => new Promise((ok, no) => {
          const r = key === undefined ? st.add(v) : st.add(v, key);
          r.onsuccess = () => ok({ k: r.result });
          r.onerror = ev => { if (isDupErr(r.error)) { ev.preventDefault(); ev.stopPropagation(); ok({ dup: true }); } else no(r.error); };
        });
        let r = await add();
        if (r.dup && q.replace) {
          for (let c; r.dup && (c = await conflict(st, tbl, v, key)); r = await add()) { await req(st.delete(c.k)); affected++; }
        } else if (r.dup && q.dup) {
          const c = await conflict(st, tbl, v, key);
          if (c) { affected += await writeBack(st, tbl, [{ k: c.k, v: c.v }], dup, { nv: v }) * 2; continue; }
        } else if (r.dup && q.ignore) { warn++; continue; }
        if (r.dup) throw dupError(await conflict(st, tbl, v, key));
        affected++;
        if (tbl.auto && !insertId) insertId = r.k;
      }
      return { result: { affectedRows: affected, insertId, warningStatus: warn, changedRows: 0 } };
    });
  }

  async _target(q, tx, tbl, scope, where, order) {
    let rows = (await fetchRows(tx, tbl, plan(tbl, 0, scope, q.where))).map(x => ({ r: [x.v], k: [x.k] }));
    if (where) rows = rows.filter(c => truth(where(c)));
    if (order.length) rows = sortBy(rows.map(c => ({ c, s: order.map(o => o.f(c)) })), order).map(x => x.c);
    if (q.limit !== null) rows = rows.slice(0, q.limit);
    return rows.map(c => ({ k: c.k[0], v: c.r[0] }));
  }
  async _write(q, fn) {
    q = await this._subs(q, [q.table.alias]);
    const h = await this._open(), [tbl] = this._meta(h, [q.table.name]);
    tbl.alias = q.table.alias;
    const scope = { tables: [tbl], agg: false, outer: [], db: this.database };
    const where = q.where && compile(q.where, scope), order = q.order.map(o => ({ f: compile(o.e, scope), desc: o.desc }));
    const set = q.set && compileSet(q.set, scope);
    return this._tx(h, [tbl.name], 'readwrite', async tx => fn(tx.objectStore(tbl.name), tbl, await this._target(q, tx, tbl, scope, where, order), set));
  }
  x_update(q) {
    return this._write(q, async (st, tbl, rows, set) => {
      const changed = await writeBack(st, tbl, rows, set, {});
      return { result: { affectedRows: rows.length, changedRows: changed, insertId: 0, warningStatus: 0 } };
    });
  }
  x_delete(q) {
    return this._write(q, async (st, tbl, rows) => {
      await Promise.all(rows.map(x => req(st.delete(x.k))));
      return { result: { affectedRows: rows.length, changedRows: 0, insertId: 0, warningStatus: 0 } };
    });
  }
  async x_truncate(q) {
    const h = await this._open(); this._meta(h, [q.table]);
    await this._tx(h, [q.table], 'readwrite', tx => req(tx.objectStore(q.table).clear()));
    return OK();
  }

  /* 結構 */

  async x_showdb(q) { return table(['Database'], (await listDatabases()).filter(likeF(q.like)).map(n => [n])); }
  async x_showtables(q) { const h = await this._open(); return table(['Tables_in_' + this.database], this._tables(h).filter(likeF(q.like)).map(n => [n])); }
  async x_use(q) {
    if (!(await listDatabases()).includes(q.db)) fail('ER_BAD_DB_ERROR', `未知的資料庫 '${q.db}'`);
    this._close(); this.database = q.db; return OK();
  }
  async x_createdb(q) {
    if ((await listDatabases()).includes(q.db)) { if (q.ine) return OK(); fail('ER_DB_CREATE_EXISTS', `無法建立資料庫 '${q.db}'：已經存在`); }
    (await openDB(q.db, 1, () => {})).close(); return OK(1);
  }
  async x_dropdb(q) {
    if (!(await listDatabases()).includes(q.db)) { if (q.ie) return OK(); fail('ER_DB_DROP_EXISTS', `無法刪除資料庫 '${q.db}'：不存在`); }
    if (this.database === q.db) this._close();
    await new Promise((ok, no) => {
      const r = indexedDB.deleteDatabase(q.db); let t = 0;
      r.onsuccess = () => { clearTimeout(t); ok(); };
      r.onerror = () => { clearTimeout(t); no(r.error); };
      r.onblocked = () => { t = setTimeout(() => no(new SQLError('ER_LOCK_WAIT_TIMEOUT', `資料庫 '${q.db}' 正被其他分頁使用。刪除要求已送出，待那些分頁關閉後就會完成`)), BLOCK_MS); };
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
    return { name, managed: !!t.cols, keyPath: t.keyPath, auto: t.auto, columns, indexes: t.indexes };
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
    return table(['Table', 'Create Table'], [[q.table, `CREATE TABLE ${id(q.table)} (\n${L.join(',\n')}\n)`]]);
  }

  async x_create(q) {
    const h = await this._open();
    if (q.table === SCHEMA) fail('ER_WRONG_TABLE_NAME', '這是保留的資料表名稱');
    if (h.db.objectStoreNames.contains(q.table)) { if (q.ine) return OK(); fail('ER_TABLE_EXISTS_ERROR', `資料表 '${q.table}' 已經存在`); }
    if (!q.cols.length) fail('ER_TABLE_MUST_HAVE_COLUMNS', '資料表至少需要一個欄位');
    const find = n => q.cols.find(c => c.name.toLowerCase() === n.toLowerCase()) || fail('ER_KEY_COLUMN_DOES_NOT_EXIST', `索引欄位 '${n}' 不存在`);
    const pk = q.pk && q.pk.map(n => { const c = find(n); c.nullable = false; return c; });
    const auto = q.cols.filter(c => c.auto);
    if (auto.length && (auto.length > 1 || !pk || pk.length > 1 || pk[0] !== auto[0])) fail('ER_WRONG_AUTO_KEY', 'AUTO_INCREMENT 只能用在單一欄位的主鍵');
    if (auto.length && !INT.has(auto[0].type)) fail('ER_WRONG_FIELD_SPEC', 'AUTO_INCREMENT 欄位必須是整數');
    const idx = q.idx.map(x => ({ ...x, cols: x.cols.map(n => find(n).name) }));
    checkKeyable(q.cols, [...(pk || []).map(c => c.name), ...idx.flatMap(x => x.cols)]);
    if (new Set(idx.map(x => x.name)).size < idx.length) fail('ER_DUP_KEYNAME', '索引名稱重複');
    await this._upgrade((db, tx) => {
      // 沒有主鍵時由 IndexedDB 自動編號，可用 _key 讀取
      const st = db.createObjectStore(q.table, pk ? { keyPath: pk.length > 1 ? pk.map(c => c.name) : pk[0].name, autoIncrement: auto.length > 0 } : { autoIncrement: true });
      for (const x of idx) st.createIndex(x.name, x.cols.length > 1 ? x.cols : x.cols[0], { unique: x.unique });
      schemaStore(db, tx).put({ table: q.table, columns: cleanCols(q.cols) });
    });
    return OK();
  }
  async x_drop(q) {
    const h = await this._open(), all = this._tables(h), names = q.tables.filter(n => all.includes(n));
    if (names.length < q.tables.length && !q.ie) fail('ER_BAD_TABLE_ERROR', `未知的資料表 '${q.tables.find(n => !all.includes(n))}'`);
    if (names.length) await this._upgrade((db, tx) => {
      for (const n of new Set(names)) { db.deleteObjectStore(n); if (db.objectStoreNames.contains(SCHEMA)) tx.objectStore(SCHEMA).delete(n); }
    });
    return OK();
  }
  async x_alter(q) {
    const h = await this._open(), [t] = this._meta(h, [q.table]);
    let cols = t.cols && cleanCols(t.cols), name = q.table;
    const pk = [].concat(t.keyPath ?? []), idx = new Map(t.indexes.map(x => [x.name, x])), steps = [];
    for (const a of q.acts) {
      if (a.a === 'addindex' || (a.a === 'addcol' && a.unique)) a.idx ??= { name: a.col.name, cols: [a.col.name], unique: true };
      if (a.a === 'addcol') {
        if (!cols) unsupported('此資料表沒有欄位定義，直接 INSERT 或 UPDATE 新欄位即可');
        if (cols.some(c => c.name.toLowerCase() === a.col.name.toLowerCase())) fail('ER_DUP_FIELDNAME', `欄位名稱重複 '${a.col.name}'`);
        const c = a.col;
        let dv = c.default?.now ? coerce(c, new Date()) : c.default;
        if (dv === null && !c.nullable) dv = INT.has(c.type) || REAL.has(c.type) ? 0 : TEXT.has(c.type) ? (c.type === 'ENUM' ? c.args[0] : '') : fail('ER_NO_DEFAULT_FOR_FIELD', `NOT NULL 欄位 '${c.name}' 需要 DEFAULT`);
        cols.push(c); if (dv !== null) steps.push(st => eachRow(st, v => { v[c.name] = dv; }));
      }
      if (a.a === 'dropcol') {
        if (!cols) unsupported('此資料表沒有欄位定義，無法 DROP COLUMN');
        const c = cols.find(c => c.name.toLowerCase() === a.name.toLowerCase()) || fail('ER_CANT_DROP_FIELD_OR_KEY', `欄位 '${a.name}' 不存在`);
        if (pk.includes(c.name)) unsupported('IndexedDB 建立後不能移除主鍵欄位');
        if (cols.length === 1) fail('ER_CANT_REMOVE_ALL_FIELDS', '不能移除最後一個欄位，請改用 DROP TABLE');
        cols = cols.filter(x => x !== c);
        const gone = [...idx.values()].filter(x => [].concat(x.keyPath).includes(c.name)).map(x => x.name);
        gone.forEach(n => idx.delete(n));
        steps.push(st => { gone.forEach(n => st.deleteIndex(n)); return eachRow(st, v => { delete v[c.name]; }); });
      }
      if (a.idx) {
        const x = a.idx;
        if (idx.has(x.name)) fail('ER_DUP_KEYNAME', `索引名稱重複 '${x.name}'`);
        if (cols) { x.cols = x.cols.map(n => (cols.find(c => c.name.toLowerCase() === n.toLowerCase()) || fail('ER_KEY_COLUMN_DOES_NOT_EXIST', `索引欄位 '${n}' 不存在`)).name); checkKeyable(cols, x.cols); }
        const kp = x.cols.length > 1 ? x.cols : x.cols[0];
        idx.set(x.name, { name: x.name, keyPath: kp, unique: x.unique });
        steps.push(st => { st.createIndex(x.name, kp, { unique: x.unique }); });
      }
      if (a.a === 'dropindex') {
        if (!idx.delete(a.name)) fail('ER_CANT_DROP_FIELD_OR_KEY', `索引 '${a.name}' 不存在`);
        steps.push(st => { st.deleteIndex(a.name); });
      }
      if (a.a === 'rename') {
        if (a.to === SCHEMA || (a.to !== name && h.db.objectStoreNames.contains(a.to))) fail('ER_TABLE_EXISTS_ERROR', `資料表 '${a.to}' 已經存在`);
        name = a.to; steps.push(st => { st.name = a.to; });
      }
    }
    await this._upgrade(async (db, tx) => {
      const st = tx.objectStore(q.table);
      if (cols) { const s = schemaStore(db, tx); if (name !== q.table) s.delete(q.table); s.put({ table: name, columns: cols }); }
      for (const f of steps) await f(st);
    });
    return OK();
  }
}

/* ───────────── 執行期輔助 ───────────── */

const DEFAULT = Symbol('DEFAULT');
const OK = (n = 0) => ({ result: { affectedRows: n, changedRows: 0, insertId: 0, warningStatus: 0 } });
const likeF = p => p === null ? () => true : n => likeRe(p).test(n);
function table(names, matrix) {
  return { fields: names.map(name => ({ name })), matrix, rows: matrix.map(m => { const o = {}; names.forEach((n, i) => { o[n] = m[i]; }); return o; }) };
}
const schemaStore = (db, tx) => db.objectStoreNames.contains(SCHEMA) ? tx.objectStore(SCHEMA) : db.createObjectStore(SCHEMA, { keyPath: 'table' });

function describeStore(st, cols) {
  return {
    name: st.name, alias: st.name, keyPath: st.keyPath && typeof st.keyPath === 'object' ? [...st.keyPath] : st.keyPath, auto: st.autoIncrement, cols: cols || null,
    indexes: [...st.indexNames].map(n => { const x = st.index(n); return { name: n, keyPath: x.keyPath && typeof x.keyPath === 'object' ? [...x.keyPath] : x.keyPath, unique: x.unique, multiEntry: x.multiEntry }; }),
  };
}
function checkKeyable(cols, names) {
  for (const n of names) { const c = cols.find(c => c.name === n); if (c.type === 'JSON' || BIN.has(c.type)) fail('ER_JSON_USED_AS_KEY', `${c.type} 欄位 '${n}' 不能當作索引或主鍵`); }
}
function eachRow(st, fn) {
  return new Promise((ok, no) => {
    const r = st.openCursor();
    r.onerror = () => no(r.error);
    r.onsuccess = () => {
      const c = r.result; if (!c) return ok();
      const v = c.value; fn(v);
      const u = c.update(v); u.onerror = () => no(u.error);
      c.continue();
    };
  });
}

/** 讀取一個表符合計畫的列。explain 有給時只記錄計畫與列數 */
async function fetchRows(tx, tbl, pl, explain, cap = null, extra = '') {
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
    if (a.i < ti && b.i === ti) return { l: getter(a), r: getter(b) };
    if (b.i < ti && a.i === ti) return { l: getter(b), r: getter(a) };
  }
  return null;
}
function joinRows(left, right, j) {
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
      const c = { r: [...l.r, x.v], k: [...l.k, x.k] };
      if (j.f && !truth(j.f(c))) continue;
      any = true; if (j.type === 'right') hit.add(x);
      out.push(c);
    }
    if (!any && j.type === 'left') out.push({ r: [...l.r, null], k: [...l.k, null] });
  }
  if (j.type === 'right') for (const x of right) if (!hit.has(x)) out.push({ r: [...Array(n).fill(null), x.v], k: [...Array(n).fill(null), x.k] });
  return out;
}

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
const typeText = c => c.type.toLowerCase() + (c.args ? `(${c.args.map(a => typeof a === 'string' ? quote(a) : a).join(',')})` : '');
const colText = c => [escapeId(c.name), typeText(c), c.nullable ? '' : 'NOT NULL', c.auto ? 'AUTO_INCREMENT' : '',
  isNil(c.default) ? '' : 'DEFAULT ' + (c.default.now ? 'CURRENT_TIMESTAMP' : typeof c.default === 'number' ? c.default : quote(toStr(c.default))),
  c.onUpdate ? 'ON UPDATE CURRENT_TIMESTAMP' : '', c.comment ? 'COMMENT ' + quote(c.comment) : ''].filter(Boolean).join(' ');

const checked = (c, v) => { const x = coerce(c, v); if (x === null && !c.nullable) fail('ER_BAD_NULL_ERROR', `欄位 '${c.name}' 不可為 NULL`); return x; };
function setPath(o, path, v) {
  path.slice(0, -1).forEach(p => { if (o[p] === null || typeof o[p] !== 'object') o[p] = {}; o = o[p]; });
  o[path[path.length - 1]] = v;
}
function compileSet(set, scope) {
  const [t] = scope.tables;
  const list = set.map(({ path, e }) => {
    if (path.length > 1 && path[0] === t.alias) path = path.slice(1);
    const r = resolve({ q: path.slice(0, -1), n: path[path.length - 1] }, scope);
    if (!r.path) unsupported('_key 不能直接修改');
    const col = t.cols && t.cols.find(c => c.name === r.path[0]);
    if (e.t === 'default') { const d = col?.default ?? null; e = d?.now ? { t: 'fn', name: 'NOW', args: [] } : { t: 'lit', v: d }; }
    return { path: r.path, col, f: compile(e, scope) };
  });
  const touch = (t.cols || []).filter(c => c.onUpdate && !list.some(s => s.col === c));
  return (v, k, extra) => { // 回傳新值；沒有變動則回傳 undefined
    let n = structuredClone(v), changed = false;
    const ctx = { r: [n], k: [k], ...extra };
    for (const s of list) { // 依序套用，後面的運算式看得到前面的結果（與 MySQL 相同）
      let x = s.f(ctx);
      if (s.col && s.path.length === 1) x = checked(s.col, x);
      if (s.path.length === 1 && s.path[0] === '_value' && !isObjRow(n)) { changed ||= !same(n, x); ctx.r[0] = n = x; continue; }
      if (!isObjRow(n)) fail('ER_WRONG_VALUE', '這筆紀錄不是物件，只能修改 _value');
      const old = getter({ i: 0, path: s.path })(ctx);
      if (!same(old, x)) { changed = true; setPath(n, s.path, structuredClone(x)); }
    }
    if (!changed) return undefined;
    for (const c of touch) n[c.name] = coerce(c, new Date());
    if (t.cols) dropNulls(n);
    return n;
  };
}
/** NULL 以「沒有該屬性」儲存：WebKit 會把 null 放進唯一索引，使多個 NULL 互相衝突 */
function dropNulls(v) { for (const k in v) if (isNil(v[k])) delete v[k]; }
const same = (a, b) => a === b || (isNil(a) && isNil(b)) || (typeof a === typeof b && typeof a === 'object' && a !== null && b !== null && !(jsType(a) === 'BLOB' || jsType(b) === 'BLOB') && isDate(a) === isDate(b) && JSON.stringify(a) === JSON.stringify(b));

const pathGet = (v, p) => p.split('.').reduce((o, k) => o?.[k], v);
const keyOf = (v, kp) => Array.isArray(kp) ? kp.map(p => pathGet(v, p)) : pathGet(v, kp);

/** 套用 set 並寫回；主鍵改變時先刪舊列再新增。回傳實際變動的列數 */
async function writeBack(st, tbl, rows, set, extra) {
  const puts = [], moves = [];
  for (const { k, v } of rows) {
    const n = set(v, k, extra);
    if (n === undefined) continue;
    if (tbl.keyPath === null) puts.push({ n, k });
    else {
      const nk = keyOf(n, tbl.keyPath);
      try { indexedDB.cmp(nk, nk); } catch { fail('ER_BAD_NULL_ERROR', '主鍵不可為 NULL 或無效的值'); }
      if (keyEq(nk, k)) puts.push({ n }); else moves.push({ n, k });
    }
  }
  for (const m of moves) await req(st.delete(m.k));
  const go = async (r, n, k) => {
    const err = await new Promise((ok, no) => {
      r.onsuccess = () => ok(null);
      r.onerror = ev => { if (isDupErr(r.error)) { ev.preventDefault(); ev.stopPropagation(); ok(r.error); } else no(r.error); };
    });
    if (err) throw dupError(await conflict(st, tbl, n, undefined, k));
  };
  for (const { n, k } of puts) await go(k === undefined ? st.put(n) : st.put(n, k), n, k ?? (tbl.keyPath !== null ? keyOf(n, tbl.keyPath) : undefined));
  for (const m of moves) await go(st.add(m.n), m.n);
  return puts.length + moves.length;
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
const dupError = c => new SQLError('ER_DUP_ENTRY', c ? `索引 '${c.name}' 的值 '${[].concat(c.val).map(toStr).join('-')}' 重複` : '違反唯一性限制：資料重複');

async function createConnection(opt = {}) {
  if (typeof opt === 'string') opt = { database: opt };
  if (opt.database && !(await listDatabases()).includes(opt.database)) {
    if (!opt.createDatabaseIfNotExist) fail('ER_BAD_DB_ERROR', `未知的資料庫 '${opt.database}'`);
    (await openDB(opt.database, 1, () => {})).close();
  }
  return new Connection(opt.database);
}

global.IDBSQL = { createConnection, escapeId, escape: v => isNil(v) ? 'NULL' : typeof v === 'number' ? String(v) : typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : quote(toStr(v)), SQLError, parse: (s, p) => new Parser(s, p).all() };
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
