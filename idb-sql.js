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
 *   - 每個敘述本身不可分割。BEGIN … COMMIT 以「復原紀錄＋資料表鎖定」實作：其他分頁讀得到尚未提交的內容，
 *     交易進行中關閉分頁時，已執行的變更會留下。變更結構的敘述會隱含提交。
 *   - `=` 比較字串時區分大小寫（可用 COLLATE …_ci 改變），LIKE 不區分。非數字字串不會等於 0。
 *   - 整數存成 JavaScript 數字，超過 2^53 − 1 時拒絕寫入。
 *   - 外來鍵、CHECK、觸發程序由本函式庫在寫入時處理；用原生 API 寫入時不會執行。
 *   - 檢視表唯讀；FUNCTION 只能使用運算式與流程控制；FULLTEXT 會掃描整張表。
 *   - 沒有使用者權限、EVENT、LOAD DATA、INTO OUTFILE。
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
  '參數不足：第 {0} 個 ? 沒有對應的值': 'Not enough parameters: no value for ? number {0}',
  '參數過多：給了 {0} 個，只用到 {1} 個': 'Too many parameters: {0} given, only {1} used',
  'LIMIT / OFFSET 必須是非負整數': 'LIMIT / OFFSET must be a non-negative integer',
  '不支援用括號包住 JOIN': 'Parenthesized JOINs are not supported',
  '此處不可使用子查詢': 'A subquery is not allowed here',
  'FROM 裡的子查詢必須取別名': 'A subquery in FROM must have an alias',
  '不支援 FULL JOIN（MySQL 也沒有），請改用 LEFT JOIN 與 RIGHT JOIN 的 UNION': 'FULL JOIN is not supported (nor in MySQL); use a UNION of LEFT JOIN and RIGHT JOIN',
  '不支援 GROUPS 視窗範圍': 'GROUPS window frames are not supported',
  '視窗範圍的起點不可晚於終點': 'The window frame cannot start after it ends',
  'INSERT ... SET ? 的參數必須是物件': 'The parameter of INSERT ... SET ? must be an object',
  'CHECK 不可使用 ? 參數': 'CHECK cannot use ? parameters',
  '外來鍵與參照欄位的數量不同': 'The foreign key and the referenced columns differ in number',
  '不支援 SET DEFAULT（InnoDB 也不支援）': 'SET DEFAULT is not supported (nor in InnoDB)',
  '{0} 是保留的虛擬欄位名稱': '{0} is a reserved virtual column name',
  '不認得的欄位型別 {0}': 'Unknown column type {0}',
  '定義了多個主鍵': 'Multiple primary keys defined',
  '欄位名稱重複 \'{0}\'': 'Duplicate column name \'{0}\'',
  '{0}() 之後必須有 OVER (...)': '{0}() must be followed by OVER (...)',
  '{0} 不能當作視窗函式': '{0} cannot be used as a window function',
  '視窗函式不支援 DISTINCT 與 GROUP_CONCAT': 'Window functions do not support DISTINCT or GROUP_CONCAT',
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
  '一個敘述只能修改同一個資料庫的資料表': 'One statement can only modify tables of a single database',
  '不支援 {0}': '{0} is not supported',
  '多表的 UPDATE、DELETE 不可使用 ORDER BY 或 LIMIT': 'Multi-table UPDATE and DELETE cannot use ORDER BY or LIMIT',
  '不支援使用者與權限：瀏覽器裡沒有伺服器可以把關，能開啟網頁的人就能讀取全部資料': 'Users and privileges are not supported: a browser has no server to enforce them, and anyone who can open the page can read all the data',
  '不支援 LOAD DATA：網頁不能直接讀取檔案，請使用匯入功能': 'LOAD DATA is not supported: a web page cannot read files directly; use the import feature',
  '不支援 INTO OUTFILE：網頁不能直接寫入檔案，請使用匯出功能': 'INTO OUTFILE is not supported: a web page cannot write files directly; use the export feature',
  '不支援設定 {0}': 'Setting {0} is not supported',
  '欄位定義的運算式不可使用 ? 參數': 'Expressions in column definitions cannot use ? parameters',
  '不支援 SPATIAL 索引': 'SPATIAL indexes are not supported',
  '未知的定序 \'{0}\'': 'Unknown collation \'{0}\'',
  '產生欄位 \'{0}\' 不可使用 DEFAULT 或 AUTO_INCREMENT': 'Generated column \'{0}\' cannot use DEFAULT or AUTO_INCREMENT',
  '檢視表不可使用 ? 參數': 'A view cannot use ? parameters',
  '預存程序不可使用 ? 參數': 'A stored program cannot use ? parameters',
  '不支援 EVENT：關閉網頁後沒有程式可以執行排程': 'EVENT is not supported: nothing can run a schedule once the page is closed',
  '{0} 的參數數量不正確': 'Incorrect number of arguments for {0}',
  '不支援 WITH QUERY EXPANSION': 'WITH QUERY EXPANSION is not supported',
  '整列比較兩邊的欄位數不同': 'Both sides of a row comparison must have the same number of columns',
  'JSON_TABLE 的欄位 \'{0}\' 沒有符合的值': 'No matching value for JSON_TABLE column \'{0}\'',
  '無效的座標 \'{0}\'，格式為 POINT(x y)': 'Invalid point \'{0}\'; the format is POINT(x y)',
  'SHA2 只支援 256 位元': 'SHA2 only supports 256 bits',
  'JSON 的鍵不可為 NULL': 'A JSON key cannot be NULL',
  '欄位 \'{0}\'（{1}）的值超出範圍：\'{2}\'': 'Out of range value for column \'{0}\' ({1}): \'{2}\'',
  '欄位 \'{0}\' 的整數超過 ±(2^53 − 1)，JavaScript 無法精確保存；請改用 VARCHAR': 'The integer for column \'{0}\' exceeds ±(2^53 − 1), which JavaScript cannot store exactly; use VARCHAR instead',
  'GROUPING() 只能搭配 WITH ROLLUP 使用': 'GROUPING() can only be used with WITH ROLLUP',
  'RANGE 加上數值範圍時，視窗必須恰好有一個 ORDER BY 欄位': 'RANGE with a value offset requires exactly one ORDER BY expression in the window',
  '等待鎖定逾時：資料表 \'{0}\' 正被其他連線或分頁的交易使用': 'Lock wait timeout: table \'{0}\' is in use by a transaction in another connection or tab',
  '未知的系統變數 \'{0}\'': 'Unknown system variable \'{0}\'',
  '多表修改與觸發程序不可使用其他資料庫的資料表': 'Multi-table changes and triggers cannot use tables of another database',
  '\'{0}\' 是檢視表，不能修改資料或結構': '\'{0}\' is a view; its data and structure cannot be changed',
  '觸發程序不可修改正在被敘述使用的資料表 \'{0}\'': 'A trigger cannot modify table \'{0}\' because the statement that invoked it is already using it',
  '觸發程序裡不可使用交易或變更結構的敘述': 'A trigger cannot use transaction or schema-changing statements',
  'SAVEPOINT {0} 不存在': 'SAVEPOINT {0} does not exist',
  'INTO 的變數數量與欄位數不同': 'The number of INTO variables differs from the number of columns',
  'SELECT … INTO 的結果多於一列': 'SELECT … INTO returned more than one row',
  '未宣告的變數 \'{0}\'': 'Undeclared variable \'{0}\'',
  'LATERAL 與 JSON_TABLE 不能用在 RIGHT JOIN 的右邊': 'LATERAL and JSON_TABLE cannot be on the right side of a RIGHT JOIN',
  'GROUPING() 的參數必須是 GROUP BY 的欄位': 'The argument of GROUPING() must be a GROUP BY expression',
  'EXPLAIN ANALYZE 只能用於 SELECT': 'EXPLAIN ANALYZE only works with SELECT',
  '\'{0}\' 是產生欄位，不能指定值': '\'{0}\' is a generated column and cannot be given a value',
  '{0} 只能是 0 或 1': '{0} must be 0 or 1',
  '預存程序 {0} 不存在': 'Procedure {0} does not exist',
  '{0} 需要 {1} 個參數，但給了 {2} 個': '{0} expects {1} arguments but got {2}',
  '預存程序的呼叫超過 100 層': 'Stored program calls are nested more than 100 levels deep',
  '{0} 參數 \'{1}\' 必須傳入變數，例如 @x': 'The {0} parameter \'{1}\' must be given a variable, such as @x',
  'PREPARE 的內容必須是字串': 'The PREPARE source must be a string',
  '沒有名為 {0} 的 PREPARE 敘述': 'There is no prepared statement named {0}',
  'PREPARE 一次只能準備一個敘述': 'PREPARE accepts only one statement at a time',
  '未處理的使用者自訂錯誤 {0}': 'Unhandled user-defined error {0}',
  '檢視表 \'{0}\' 互相參照': 'View \'{0}\' refers to itself',
  '檢視表 \'{0}\' 已經存在': 'View \'{0}\' already exists',
  '檢視表 \'{0}\' 不存在': 'View \'{0}\' does not exist',
  '{0} {1} 已經存在': '{0} {1} already exists',
  '此資料表沒有欄位定義，不能使用觸發程序': 'This table has no column definitions, so it cannot have triggers',
  '{0} 是內建函式的名稱': '{0} is the name of a built-in function',
  '{0} {1} 不存在': '{0} {1} does not exist',
  '儲存空間由瀏覽器管理，不需要最佳化': 'The browser manages storage; no optimization is needed',
  '未知的資料表 \'{0}.{1}\'': 'Unknown table \'{0}.{1}\'',
  '產生欄位不能當主鍵': 'A generated column cannot be a primary key',
  '此資料表沒有欄位定義，不能用 LIKE 複製': 'This table has no column definitions, so it cannot be copied with LIKE',
  '{0} 的運算式 \'{1}\'：{2}': 'Expression \'{1}\' of {0}: {2}',
  '此資料表沒有欄位定義，不能建立運算式索引': 'This table has no column definitions, so it cannot have expression indexes',
  '請先用 MODIFY 移除 AUTO_INCREMENT，再移除主鍵': 'Remove AUTO_INCREMENT with MODIFY before dropping the primary key',
  '欄位 \'{0}\' 不能設定預設值': 'Column \'{0}\' cannot have a default value',
  '產生欄位與索引的運算式必須由同一列的欄位算出，不可使用子查詢、變數或 NOW()、RAND() 這類函式': 'Generated columns and index expressions must be computed from columns of the same row; subqueries, variables, and functions such as NOW() and RAND() are not allowed',
  '欄位 \'{0}\' 不是文字，不能使用 FULLTEXT': 'Column \'{0}\' is not text and cannot use FULLTEXT',
  '找不到標籤 \'{0}\'': 'Label \'{0}\' not found',
  'RETURN 只能用在 FUNCTION': 'RETURN is only allowed in a FUNCTION',
  'FUNCTION 只能使用運算式與流程控制，不能讀寫資料表；請改用 PROCEDURE': 'A FUNCTION can only use expressions and flow control, not read or write tables; use a PROCEDURE instead',
  '這個觸發程序沒有 {0} 資料列': 'This trigger has no {0} row',
  '只有 BEFORE 觸發程序可以修改 NEW': 'Only a BEFORE trigger can modify NEW',
  '沒有資料': 'No data',
  '連線已經關閉': 'The connection is closed',
  'RESIGNAL 只能用在 HANDLER 裡': 'RESIGNAL is only allowed inside a HANDLER',
  '未宣告的游標 \'{0}\'': 'Undeclared cursor \'{0}\'',
  '游標 \'{0}\' 已經開啟': 'Cursor \'{0}\' is already open',
  '游標 \'{0}\' 尚未開啟': 'Cursor \'{0}\' is not open',
  'CASE 沒有符合的條件，也沒有 ELSE': 'No CASE condition matched and there is no ELSE',
  '迴圈超過一百萬次，已停止': 'The loop ran more than one million times and was stopped',
  '函式 {0} 沒有執行到 RETURN': 'Function {0} ended without RETURN',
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

const OPS = ['->>', '<=>', '->', '<=', '>=', '<>', '!=', '<<', '>>', '||', '&&', ':=', '=', '<', '>', '+', '-', '*', '/', '%', '(', ')', ',', '.', ';', '!', '&', '|', '^', '~', ':'];
const ESC = { n: '\n', t: '\t', r: '\r', 0: '\0', b: '\b', Z: '\x1a' };

const hexBuf = d => { if (d.length % 2) d = '0' + d; const a = new Uint8Array(d.length / 2); for (let i = 0; i < a.length; i++) a[i] = parseInt(d.substr(i * 2, 2), 16); return a.buffer; };

/** 處理 mysql 用戶端的 DELIMITER 指令：清掉該行，並把自訂的分隔符號換成分號（長度不變，錯誤位置才會正確） */
function undelimit(src) {
  if (!/^[ \t]*DELIMITER[ \t]/im.test(src)) return src;
  let out = '', d = ';', i = 0, bol = true;
  while (i < src.length) {
    const m = bol && /^[ \t]*DELIMITER[ \t]+(\S+)[^\n]*/i.exec(src.slice(i, i + 200));
    if (m) { d = m[1]; out += ' '.repeat(m[0].length); i += m[0].length; continue; }
    if (d !== ';' && src.startsWith(d, i)) { out += ';' + ' '.repeat(d.length - 1); i += d.length; bol = false; continue; }
    const q = /^(?:'(?:[^'\\]|\\[^]|'')*'|"(?:[^"\\]|\\[^]|"")*"|`[^`]*`|--[ \t][^\n]*|#[^\n]*|\/\*[^]*?\*\/)/.exec(src.slice(i));
    if (q) { out += q[0]; i += q[0].length; bol = false; continue; }
    bol = src[i] === '\n' || (bol && /\s/.test(src[i])); out += src[i++];
  }
  return out;
}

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
    const hex = /^(?:0x([0-9a-f]+)(?![\w$])|x'([0-9a-f]*)'|0b([01]+)(?![\w$])|b'([01]*)')/i.exec(src.slice(i, i + 65536));
    if (hex) {
      i += hex[0].length;
      let d = hex[1] ?? hex[2]; const b = hex[3] ?? hex[4];
      if (d === undefined) d = b ? BigInt('0b' + b).toString(16) : '';
      out.push({ t: 'bin', v: hexBuf(d), s, e: i }); continue;
    }
    const at = /^(?:@@(?:(session|global|local)\.)?([\w$]+)|@(?:([\w$.\u0080-\uffff]+)|`([^`]+)`|'([^']+)'|"([^"]+)"))/i.exec(src.slice(i, i + 300));
    if (at) {
      i += at[0].length;
      out.push(at[2] ? { t: 'sysvar', v: at[2], s, e: i } : { t: 'uvar', v: (at[3] ?? at[4] ?? at[5] ?? at[6]).toLowerCase(), s, e: i }); continue;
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
const NOALIAS = new Set([...RESERVED, 'NATURAL', 'WITH', 'INTERSECT', 'EXCEPT', 'WINDOW', 'OVER', 'FOR', 'USE', 'FORCE', 'IGNORE', 'STRAIGHT_JOIN', 'LATERAL', 'RETURNING', 'LOCK']);
const WINFN = new Set(['ROW_NUMBER', 'RANK', 'DENSE_RANK', 'PERCENT_RANK', 'CUME_DIST', 'NTILE', 'LAG', 'LEAD', 'FIRST_VALUE', 'LAST_VALUE', 'NTH_VALUE']);
const AGGS = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'GROUP_CONCAT', 'STD', 'STDDEV', 'STDDEV_POP', 'STDDEV_SAMP', 'VARIANCE', 'VAR_POP', 'VAR_SAMP', 'BIT_AND', 'BIT_OR', 'BIT_XOR', 'JSON_ARRAYAGG', 'JSON_OBJECTAGG']);
const INT = new Set(['TINYINT', 'SMALLINT', 'MEDIUMINT', 'INT', 'INTEGER', 'BIGINT', 'BOOL', 'BOOLEAN', 'YEAR', 'BIT']);
const REAL = new Set(['FLOAT', 'DOUBLE', 'REAL', 'DECIMAL', 'NUMERIC', 'DEC']);
const TEXT = new Set(['CHAR', 'VARCHAR', 'TINYTEXT', 'TEXT', 'MEDIUMTEXT', 'LONGTEXT', 'ENUM', 'SET']);
const TIME = new Set(['DATE', 'DATETIME', 'TIMESTAMP', 'TIME']);
const BIN = new Set(['BLOB', 'TINYBLOB', 'MEDIUMBLOB', 'LONGBLOB', 'BINARY', 'VARBINARY']);
const knownType = t => INT.has(t) || REAL.has(t) || TEXT.has(t) || TIME.has(t) || BIN.has(t) || t === 'JSON' || t === 'POINT';
/** 可用 SET 或 @@ 讀寫的工作階段變數與預設值；沒有列在這裡的不接受 */
const SYSVARS = { foreign_key_checks: 1, autocommit: 1, collation_connection: 'utf8mb4_bin', character_set_client: 'utf8mb4', character_set_connection: 'utf8mb4', character_set_results: 'utf8mb4', sql_mode: 'STRICT_TRANS_TABLES', time_zone: 'SYSTEM', unique_checks: 1, sql_notes: 1, lower_case_table_names: 0 };

class Parser {
  constructor(src, params) {
    this.src = src = undelimit(src); this.toks = tokenize(src); this.p = 0; this.at = null; this.udf = false;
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
    if (!this.op('.')) return n;
    if (this.at !== null && this.at !== n) unsupported($t`一個敘述只能修改同一個資料庫的資料表`);
    this.at = n; return this.ident();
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

  /** 字串常數 */
  text() { if (this.tok.t !== 'str') this.err(); this.p++; return this.toks[this.p - 1].v; }
  /** 解析敘述；at 是目標資料庫（寫成 資料庫.資料表 時），udf 代表用到內建以外的函式 */
  statement() {
    const { at, udf } = this; this.at = null; this.udf = false;
    const ast = this.stmt();
    if (this.at !== null) ast.at ??= this.at;
    if (this.udf) ast.udf = true;
    this.at = at; this.udf ||= udf; return ast;
  }
  stmt() {
    if (this.isKw('WITH')) {
      const w = this.withClause();
      if (!this.isKw('UPDATE', 'DELETE')) return this.query(w);
      return { ...this.statement(), with: w };
    }
    if (this.isQuery()) return this.query();
    if (this.kw('SET')) return this.setVar();
    if (this.kw('EXPLAIN')) {
      const analyze = this.kw('ANALYZE');
      if (this.kw('FORMAT')) { this.needOp('='); this.ident(); }
      if (!analyze && !this.isKw('SELECT', 'UPDATE', 'DELETE', 'WITH', 'TABLE') && !this.isOp('(')) return { t: 'describe', table: this.tableName() };
      return { t: 'explain', analyze, q: this.statement() };
    }
    if (this.kw('INSERT')) return this.insert(false);
    if (this.kw('REPLACE')) return this.insert(true);
    if (this.kw('UPDATE')) {
      if (this.kw('IGNORE')) unsupported($t`不支援 ${'UPDATE IGNORE'}`);
      const f = this.fromClause(); this.needKw('SET');
      const q = { t: 'update', table: f.from, set: this.assignments(), ...this.tail() };
      if (!f.joins.length && f.from.ref) return q;
      if (q.order.length || q.limit !== null) fail('ER_WRONG_USAGE', $t`多表的 UPDATE、DELETE 不可使用 ORDER BY 或 LIMIT`);
      return { ...q, multi: f };
    }
    if (this.kw('DELETE')) return this.delete();
    if (this.kw('SHOW')) return this.show();
    if (this.kw('DESCRIBE') || this.kw('DESC')) return { t: 'describe', table: this.tableName() };
    if (this.kw('USE')) return { t: 'use', db: this.ident() };
    if (this.kw('TRUNCATE')) { this.kw('TABLE'); return { t: 'truncate', table: this.tableName() }; }
    if (this.kw('CREATE')) return this.create();
    if (this.kw('DROP')) return this.drop();
    if (this.kw('ALTER')) return this.alter();
    if (this.kw('BEGIN')) { this.kw('WORK'); return { t: 'begin' }; }
    if (this.kw('START', 'TRANSACTION')) {
      while (this.kw('WITH', 'CONSISTENT', 'SNAPSHOT') || this.kw('READ', 'WRITE') || this.op(','));
      if (this.kw('READ', 'ONLY')) return { t: 'begin', ro: true };
      return { t: 'begin' };
    }
    if (this.kw('COMMIT')) { this.kw('WORK'); return { t: 'commit' }; }
    if (this.kw('ROLLBACK')) {
      this.kw('WORK');
      if (this.kw('TO')) { this.kw('SAVEPOINT'); return { t: 'rollback', to: this.ident() }; }
      return { t: 'rollback', to: null };
    }
    if (this.kw('SAVEPOINT')) return { t: 'savepoint', name: this.ident() };
    if (this.kw('RELEASE', 'SAVEPOINT')) return { t: 'savepoint', name: this.ident(), release: true };
    if (this.kw('LOCK')) {
      if (!this.kw('TABLES')) this.needKw('TABLE');
      return { t: 'lock', list: this.list(() => { const name = this.tableName(); if (!this.isKw('READ', 'WRITE')) { this.kw('AS'); this.ident(); } const share = this.kw('READ'); if (share) this.kw('LOCAL'); else this.needKw('WRITE'); return { name, share }; }) };
    }
    if (this.kw('UNLOCK')) { if (!this.kw('TABLES')) this.needKw('TABLE'); return { t: 'unlock' }; }
    if (this.kw('RENAME')) { this.needKw('TABLE'); return { t: 'renametable', list: this.list(() => { const from = this.tableName(); this.needKw('TO'); return { from, to: this.tableName() }; }) }; }
    if (this.isKw('OPTIMIZE', 'ANALYZE', 'CHECK')) { const op = this.tok.u.toLowerCase(); this.p++; this.needKw('TABLE'); return { t: 'maintain', op, tables: this.list(() => this.tableName()) }; }
    if (this.kw('CALL')) {
      const name = this.tableName(), args = [];
      if (this.op('(') && !this.op(')')) { args.push(...this.list(() => this.expr())); this.needOp(')'); }
      return { t: 'call', name, args };
    }
    if (this.kw('PREPARE')) { const name = this.ident(); this.needKw('FROM'); return { t: 'prepare', name, from: this.tok.t === 'uvar' ? this.primary() : { t: 'lit', v: this.text() } }; }
    if (this.kw('EXECUTE')) { const name = this.ident(); return { t: 'execute', name, args: this.kw('USING') ? this.list(() => this.tok.t === 'uvar' ? this.primary() : this.err()) : [] }; }
    if (this.kw('DEALLOCATE', 'PREPARE')) return { t: 'deallocate', name: this.ident() };
    if (this.kw('DO')) return { t: 'do', list: this.list(() => this.expr()) };
    if (this.isKw('RESIGNAL')) {
      this.p++; let state = null, msg = null;
      if (this.kw('SQLSTATE')) { this.kw('VALUE'); state = this.text(); }
      if (this.kw('SET')) this.list(() => { const k = this.ident().toUpperCase(); this.needOp('='); const e = this.expr(); if (k === 'MESSAGE_TEXT') msg = e; });
      return { t: 'resignal', state, msg };
    }
    if (this.kw('SIGNAL')) {
      this.needKw('SQLSTATE'); this.kw('VALUE');
      const state = this.text(); let msg = null;
      if (this.kw('SET')) this.list(() => { const k = this.ident().toUpperCase(); this.needOp('='); const e = this.expr(); if (k === 'MESSAGE_TEXT') msg = e; });
      return { t: 'signal', state, msg };
    }
    if (this.isKw('GRANT', 'REVOKE')) unsupported($t`不支援使用者與權限：瀏覽器裡沒有伺服器可以把關，能開啟網頁的人就能讀取全部資料`);
    if (this.isKw('LOAD')) unsupported($t`不支援 LOAD DATA：網頁不能直接讀取檔案，請使用匯入功能`);
    this.err();
  }
  /** DELETE FROM t …、DELETE a, b FROM …、DELETE FROM a, b USING … */
  delete() {
    if (this.kw('IGNORE')) unsupported($t`不支援 ${'DELETE IGNORE'}`);
    const names = () => this.list(() => { const n = this.tableName(); if (this.op('.')) this.needOp('*'); return n; });
    const done = (targets, multi) => { const q = { t: 'delete', table: multi.from, targets, multi, ...this.tail() }; if (q.order.length || q.limit !== null) fail('ER_WRONG_USAGE', $t`多表的 UPDATE、DELETE 不可使用 ORDER BY 或 LIMIT`); return q; };
    if (!this.kw('FROM')) { const n = names(); this.needKw('FROM'); return done(n, this.fromClause()); }
    const { p } = this; this.ident();
    if (this.isOp(',') || this.isKw('USING') || (this.isOp('.') && this.peek(2).u === 'USING')) { this.p = p; const n = names(); this.needKw('USING'); return done(n, this.fromClause()); }
    this.p = p;
    return { t: 'delete', table: this.tableRef(), ...this.tail() };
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
    if (this.body && this.tok.t === 'id' && !this.isKw('CURRENT', 'UNBOUNDED')) return { t: 'col', q: [], n: this.ident() }; // 預存程序的變數
    const v = this.tok.t === 'param' ? Number(this.param()) : this.tok.t === 'num' ? (this.p++, this.toks[this.p - 1].v) : this.err();
    if (!Number.isInteger(v) || v < 0) fail('ER_PARSE_ERROR', $t`LIMIT / OFFSET 必須是非負整數`);
    return v;
  }
  tableRef(from = false) {
    let sub = null, name = null, db = null;
    const lateral = from && this.kw('LATERAL');
    if (from && this.isKw('JSON_TABLE') && this.peek().v === '(') { const jt = this.jsonTable(); this.kw('AS'); return { jt, alias: this.ident() }; }
    if (lateral && !this.isOp('(')) this.err();
    if (this.isOp('(')) {
      if (!from || !this.isQuery()) unsupported(from ? $t`不支援用括號包住 JOIN` : $t`此處不可使用子查詢`);
      sub = this.parens(() => this.query());
    } else { name = this.ident(); if (this.op('.')) { db = name; name = this.ident(); } }
    let alias = name;
    const full = this.isKw('FULL') && ['JOIN', 'OUTER'].includes(this.peek().u); // FULL JOIN 的 FULL 不是別名
    if (this.kw('AS')) alias = this.ident();
    else if (this.tok.t === 'qid' || (this.tok.t === 'id' && !NOALIAS.has(this.tok.u) && !full)) alias = this.ident();
    if (!sub) {
      const r = { ref: true, db, name, alias };
      while (this.isKw('USE', 'FORCE', 'IGNORE') && ['INDEX', 'KEY'].includes(this.peek().u)) {
        const ignore = this.isKw('IGNORE'); this.p += 2;
        if (this.kw('FOR')) { if (!this.kw('JOIN') && !this.kw('ORDER', 'BY')) this.needKw('GROUP', 'BY'); }
        const names = this.parens(() => this.isOp(')') ? [] : this.list(() => this.kw('PRIMARY') ? 'PRIMARY' : this.ident()));
        r.hint = { ...r.hint, [ignore ? 'not' : 'only']: names };
      }
      return r;
    }
    if (!alias) fail('ER_DERIVED_MUST_HAVE_ALIAS', $t`FROM 裡的子查詢必須取別名`);
    return { sub, lateral, alias, cols: this.isOp('(') ? this.parens(() => this.list(() => this.ident())) : null };
  }

  /** 目前位置是否為查詢的開頭，例如 SELECT、WITH、((SELECT */
  isQuery() {
    let i = 0;
    while (this.peek(i).t === 'op' && this.peek(i).v === '(') i++;
    const t = this.peek(i);
    const n = this.peek(i + 1);
    return t.t === 'id' && (t.u === 'SELECT' || (t.u === 'WITH' && i > 0) || (t.u === 'TABLE' && ['id', 'qid'].includes(n.t)) || (t.u === 'VALUES' && n.u === 'ROW'));
  }
  /** JSON_TABLE(資料, 路徑 COLUMNS (...)) */
  jsonTable() {
    this.p += 2;
    const e = this.expr(); this.needOp(',');
    const cols = () => { this.needKw('COLUMNS'); return this.parens(() => this.list(() => {
      if (this.kw('NESTED')) { this.kw('PATH'); const path = this.text(); return { nested: true, path, cols: cols() }; }
      const name = this.ident();
      if (this.kw('FOR', 'ORDINALITY')) return { name, ord: true };
      const c = { ...this.typeSpec(), name, nullable: true }, exists = this.kw('EXISTS'); this.needKw('PATH');
      const o = { name, col: c, exists, path: this.text(), empty: null, error: null };
      for (;;) {
        const v = this.kw('NULL') ? null : this.kw('ERROR') ? undefined : this.kw('DEFAULT') ? this.text() : false;
        if (v === false) break;
        this.needKw('ON'); if (this.kw('EMPTY')) o.empty = { v }; else { this.needKw('ERROR'); o.error = { v }; }
      }
      return o;
    })); };
    const path = this.text(), c = cols(); this.needOp(')');
    return { e, path, cols: c };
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
    const lit = r => ({ t: 'select', windows: new Map(), distinct: false, items: r.map((e, i) => ({ e, name: 'column_' + i, alias: null })), from: null, joins: [], where: null, group: [], having: null, order: [], limit: null, offset: 0 });
    const term = () => {
      if (this.isOp('(')) return { ...this.parens(() => this.query()), paren: true };
      if (this.kw('TABLE')) return { ...lit([]), items: [{ star: true }], from: this.tableRef() };
      if (this.kw('VALUES')) return this.list(() => { this.needKw('ROW'); return lit(this.parens(() => this.list(() => this.expr()))); }).reduce((a, b) => set('UNION', a, b, true));
      return this.select();
    };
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
    this.into(q);
    for (;;) { // FOR UPDATE / FOR SHARE：在交易內鎖住用到的資料表
      if (this.kw('LOCK', 'IN', 'SHARE', 'MODE')) { q.lock = 'shared'; continue; }
      if (!this.isKw('FOR') || !['UPDATE', 'SHARE'].includes(this.peek().u)) break;
      q.lock = this.peek().u === 'SHARE' ? 'shared' : 'exclusive'; this.p += 2;
      if (this.kw('OF')) this.list(() => this.ident());
      if (!this.kw('NOWAIT')) this.kw('SKIP', 'LOCKED');
    }
    this.into(q);
    if (w) q.with = w;
    return q;
  }
  into(q) { // SELECT … INTO @變數
    if (!this.isKw('INTO') || !q) return;
    if (['OUTFILE', 'DUMPFILE'].includes(this.peek().u)) unsupported($t`不支援 INTO OUTFILE：網頁不能直接寫入檔案，請使用匯出功能`);
    this.p++; q.into = this.list(() => this.tok.t === 'uvar' ? { uvar: (this.p++, this.toks[this.p - 1].v) } : { name: this.ident() });
  }
  setVar() {
    if (this.isKw('TRANSACTION') || this.isKw('PASSWORD', 'ROLE')) unsupported($t`不支援設定 ${this.tok.u}`);
    return { t: 'set', acts: this.list(() => {
      const eq = () => { if (!this.op('=')) this.needOp(':='); };
      if (this.tok.t === 'uvar') { const uvar = this.tok.v; this.p++; eq(); return { uvar, e: this.expr() }; }
      if (this.kw('NAMES') || this.kw('CHARACTER', 'SET') || this.kw('CHARSET')) {
        const word = () => this.tok.t === 'str' ? this.text() : this.kw('DEFAULT') ? 'utf8mb4' : this.ident();
        word(); return { sys: 'collation_connection', e: { t: 'lit', v: this.kw('COLLATE') ? word() : null } };
      }
      if (this.isKw('GLOBAL', 'PERSIST')) unsupported($t`不支援設定 ${this.tok.u}`);
      if (!this.kw('SESSION')) this.kw('LOCAL');
      const sys = this.tok.t === 'sysvar', path = sys ? [this.tok.v] : [this.ident()]; if (sys) this.p++;
      while (this.op('.')) path.push(this.ident());
      const n = path[0].toLowerCase(); eq();
      if (path.length > 1 || (!Object.hasOwn(SYSVARS, n) && this.body && !sys)) return { path, e: this.expr() }; // 預存程序的變數或 NEW.欄位
      if (!Object.hasOwn(SYSVARS, n)) unsupported($t`不支援設定 ${path[0]}`);
      const word = this.kw('DEFAULT') ? null : this.kw('ON') ? 1 : this.tok.t === 'id' && this.peek().v !== '(' && !RESERVED.has(this.tok.u) ? this.ident() : this.expr();
      return { sys: n, e: word !== null && typeof word === 'object' ? word : { t: 'lit', v: word } };
    }) };
  }

  select() {
    this.needKw('SELECT');
    let distinct = false;
    while (this.isKw('ALL', 'DISTINCT', 'DISTINCTROW', 'HIGH_PRIORITY', 'STRAIGHT_JOIN', 'SQL_NO_CACHE', 'SQL_CACHE', 'SQL_CALC_FOUND_ROWS', 'SQL_SMALL_RESULT', 'SQL_BIG_RESULT', 'SQL_BUFFER_RESULT') && this.peek().v !== ',' && this.peek().v !== '.') { distinct ||= this.tok.u.startsWith('DISTINCT'); this.p++; }
    const q = { t: 'select', windows: new Map(), distinct, items: [], from: null, joins: [], where: null, group: [], having: null, order: [], limit: null, offset: 0 };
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
    this.into(q);
    if (this.isKw('FROM') && this.peek().u === 'DUAL' && this.peek().t === 'id') this.p += 2;
    else if (this.kw('FROM')) Object.assign(q, this.fromClause());
    if (this.kw('WHERE')) q.where = this.expr();
    if (this.kw('GROUP', 'BY')) { q.group = this.list(() => { const e = this.expr(); if (!this.kw('ASC')) this.kw('DESC'); return e; }); q.rollup = this.kw('WITH', 'ROLLUP'); }
    if (this.kw('HAVING')) q.having = this.expr();
    if (this.kw('WINDOW')) this.list(() => { const n = this.ident(); this.needKw('AS'); q.windows.set(n, this.windowSpec()); });
    return q;
  }
  /** 資料表與 JOIN：{ from, joins } */
  fromClause() {
      const q = { from: this.tableRef(true), joins: [] };
      for (;;) {
        let type = 'inner';
        if (this.op(',')) { q.joins.push({ type, table: this.tableRef(true), on: null }); continue; }
        if (this.isKw('FULL') && ['JOIN', 'OUTER'].includes(this.peek().u)) unsupported($t`不支援 FULL JOIN（MySQL 也沒有），請改用 LEFT JOIN 與 RIGHT JOIN 的 UNION`);
        const natural = this.kw('NATURAL');
        if (this.isKw('LEFT', 'RIGHT')) { type = this.tok.u.toLowerCase(); this.p++; this.kw('OUTER'); this.needKw('JOIN'); }
        else if (this.kw('INNER') || this.kw('CROSS')) this.needKw('JOIN');
        else if (!this.kw('JOIN') && !this.kw('STRAIGHT_JOIN')) { if (natural) this.err(); break; }
        const j = { type, table: this.tableRef(true), on: null, natural };
        if (natural) { q.joins.push(j); continue; }
        if (this.kw('ON')) j.on = this.expr();
        else if (this.kw('USING')) j.using = this.parens(() => this.list(() => this.ident()));
        else if (type !== 'inner') this.err();
        q.joins.push(j);
      }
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
          let unit = null, n = Infinity;
          if (!this.kw('UNBOUNDED')) {
            if (rows) n = this.limitNum();
            else { if (this.kw('INTERVAL')) unit = true; n = toNum(evalConst(this.bitE())); if (unit) unit = this.unit(); if (!(n >= 0)) fail('ER_WINDOW_FRAME_ILLEGAL', $t`視窗範圍的起點不可晚於終點`); }
          }
          const neg = this.kw('PRECEDING'); if (!neg) this.needKw('FOLLOWING');
          return rows || n === Infinity ? (neg ? -n : n) : { n: neg ? -n : n, unit };
        };
        const between = this.kw('BETWEEN'), lo = bound();
        let hi = 0;
        if (between) { this.needKw('AND'); hi = bound(); }
        const num = b => typeof b === 'object' ? b.n : b;
        if (lo === Infinity || hi === -Infinity || num(lo) > num(hi)) fail('ER_WINDOW_FRAME_ILLEGAL', $t`視窗範圍的起點不可晚於終點`);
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
    let as = null;
    if (q.rows && this.kw('AS')) { as = this.ident(); as = { as, cols: this.isOp('(') ? this.parens(() => this.list(() => this.ident())) : null }; }
    if (this.kw('ON', 'DUPLICATE', 'KEY', 'UPDATE')) q.dup = this.assignments();
    if (as && q.dup) q.dup = mapAst(q.dup, x => { // VALUES (…) AS new：new.欄位 等於 VALUES(欄位)
      if (x.t !== 'col') return undefined;
      const i = as.cols ? as.cols.findIndex(c => c.toLowerCase() === x.n.toLowerCase()) : -1;
      if (x.q.length === 1 && x.q[0] === as.as) return { t: 'newval', n: x.n, at: as.cols ? (i < 0 ? fail('ER_BAD_FIELD_ERROR', $t`未知的欄位 '${x.q[0]}.${x.n}'`) : i) : null };
      return !x.q.length && i >= 0 ? { t: 'newval', n: x.n, at: i } : undefined;
    });
    return q;
  }

  show() {
    const full = this.kw('FULL'); if (!this.kw('GLOBAL')) this.kw('SESSION');
    const from = () => { if (this.kw('FROM') || this.kw('IN')) this.at = this.ident(); };
    const like = () => {
      if (!this.kw('LIKE')) return null;
      if (this.tok.t !== 'str') this.err();
      this.p++; return this.toks[this.p - 1].v;
    };
    if (this.kw('DATABASES') || this.kw('SCHEMAS')) return { t: 'showdb', like: like() };
    if (this.kw('TABLES')) { from(); return { t: 'showtables', full, like: like() }; }
    if (this.kw('CREATE')) {
      if (this.kw('DATABASE') || this.kw('SCHEMA')) return { t: 'showcreatedb', db: this.ident() };
      const kind = ['VIEW', 'TRIGGER', 'PROCEDURE', 'FUNCTION'].find(k => this.kw(k));
      if (kind) return { t: 'showroutine', kind, name: this.tableName() };
      this.needKw('TABLE'); return { t: 'showcreate', table: this.tableName() };
    }
    if (this.kw('TABLE', 'STATUS')) { from(); return { t: 'showstatus', like: like() }; }
    if (this.kw('VARIABLES')) return { t: 'showvars', like: like() };
    if (this.kw('WARNINGS') || this.kw('ERRORS')) return { t: 'showwarnings' };
    if (this.kw('PROCESSLIST')) return { t: 'showprocess' };
    if (this.kw('TRIGGERS')) { from(); return { t: 'showtriggers', like: like() }; }
    for (const k of ['PROCEDURE', 'FUNCTION']) if (this.kw(k, 'STATUS')) return { t: 'showroutines', kind: k, like: like() };
    const cols = this.kw('COLUMNS') || this.kw('FIELDS');
    if (cols || this.kw('INDEX') || this.kw('INDEXES') || this.kw('KEYS')) {
      if (!this.kw('FROM')) this.needKw('IN');
      const table = this.tableName(); from();
      return { t: cols ? 'describe' : 'showindex', table };
    }
    this.err();
  }

  /** 索引的欄位清單；spec 為 true 時保留運算式 { expr } 與前綴長度 { col, len } */
  idxCols(spec = false) {
    return this.parens(() => this.list(() => {
      let n;
      if (spec && this.isOp('(')) n = { expr: this.rawExpr() };
      else {
        n = this.ident();
        while (this.op('.')) n += '.' + this.ident();
        if (this.op('(')) { const len = this.limitNum(); this.needOp(')'); if (spec) n = { col: n, len }; }
      }
      if (!this.kw('ASC')) this.kw('DESC');
      return n;
    }));
  }
  /** (運算式)，回傳原始文字 */
  rawExpr() {
    this.needOp('(');
    const s = this.tok.s, pi = this.pi; this.expr();
    if (this.pi !== pi) fail('ER_WRONG_ARGUMENTS', $t`欄位定義的運算式不可使用 ? 參數`);
    const e = this.src.slice(s, this.toks[this.p - 1].e); this.needOp(')'); return e;
  }
  indexDef() { // INDEX / KEY / UNIQUE [KEY]，不是索引定義則回傳 null
    let unique = false;
    if (this.isKw('SPATIAL')) unsupported($t`不支援 SPATIAL 索引`);
    if (this.kw('FULLTEXT')) {
      if (!this.kw('KEY')) this.kw('INDEX');
      const name = this.isOp('(') ? null : this.ident(), cols = this.idxCols();
      if (this.kw('WITH', 'PARSER')) this.ident();
      return { name: name ?? cols[0], cols, ft: true };
    }
    if (this.kw('UNIQUE')) { unique = true; if (!this.kw('KEY')) this.kw('INDEX'); }
    else if (!this.kw('INDEX') && !this.kw('KEY')) return null;
    const name = this.isOp('(') || this.isKw('USING') ? null : this.ident(), using = () => { if (this.kw('USING')) this.ident(); };
    using(); const cols = this.idxCols(true); using();
    if (this.kw('COMMENT')) this.text();
    return { name: name ?? cols.map(c => c.expr ? 'functional_index' : c.col ?? c).join('_'), cols, unique };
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
  /** 型別與其參數 */
  typeSpec() {
    const c = { type: '', args: null, nullable: true, default: null, auto: false };
    if (this.tok.t !== 'id') this.err();
    c.type = this.tok.u; this.p++;
    if (c.type === 'DOUBLE') this.kw('PRECISION');
    if (!knownType(c.type)) fail('ER_PARSE_ERROR', $t`不認得的欄位型別 ${c.type}`);
    if (this.isOp('(')) c.args = this.parens(() => this.list(() => {
      if (this.tok.t !== 'num' && this.tok.t !== 'str') this.err();
      this.p++; return this.toks[this.p - 1].v;
    }));
    for (;;) {
      if (this.kw('UNSIGNED') || this.kw('ZEROFILL')) c.unsigned = true;
      else if (this.kw('CHARACTER', 'SET') || this.kw('CHARSET')) this.ident();
      else if (this.kw('COLLATE')) c.coll = this.collation();
      else if (!this.kw('SIGNED')) return c;
    }
  }
  collation() {
    const n = this.tok.t === 'str' ? this.text() : this.kw('BINARY') ? 'binary' : this.ident();
    if (!/(_ci|_bin|_cs)$|^binary$/i.test(n)) fail('ER_UNKNOWN_COLLATION', $t`未知的定序 '${n}'`);
    return n.toLowerCase();
  }
  columnDef() {
    const c = { name: this.ident() };
    if (c.name === '_key' || c.name === '_value') fail('ER_WRONG_COLUMN_NAME', $t`${c.name} 是保留的虛擬欄位名稱`);
    Object.assign(c, this.typeSpec());
    let pk = false, unique = false, fk = null; const checks = [];
    for (;;) {
      if (this.kw('NOT', 'NULL')) c.nullable = false;
      else if (this.kw('NULL')) c.nullable = true;
      else if (this.kw('AUTO_INCREMENT')) c.auto = true;
      else if (this.kw('PRIMARY', 'KEY')) pk = true;
      else if (this.kw('UNIQUE')) { this.kw('KEY'); unique = true; }
      else if (this.kw('CONSTRAINT')) { const n = this.isKw('CHECK') ? null : this.ident(); this.needKw('CHECK'); checks.push(this.checkDef(n)); }
      else if (this.kw('CHECK')) checks.push(this.checkDef(null));
      else if (this.isKw('REFERENCES')) fk = this.refDef(null, [c.name]);
      else if (this.kw('COMMENT')) { if (this.tok.t !== 'str') this.err(); c.comment = this.tok.v; this.p++; }
      else if (this.kw('CHARACTER', 'SET') || this.kw('CHARSET')) this.ident();
      else if (this.kw('COLLATE')) c.coll = this.collation();
      else if (this.kw('GENERATED', 'ALWAYS', 'AS') || this.kw('AS')) { c.gen = this.rawExpr(); c.stored = this.kw('STORED'); if (!c.stored) this.kw('VIRTUAL'); }
      else if (this.kw('ON', 'UPDATE')) { this.now(); c.onUpdate = true; }
      else if (this.kw('DEFAULT')) {
        if (this.isKw('CURRENT_TIMESTAMP', 'NOW')) { this.now(); c.default = { now: true }; }
        else c.default = evalConst(this.unary());
      } else break;
    }
    if (c.gen !== undefined && (c.default !== null || c.auto || c.onUpdate)) fail('ER_WRONG_USAGE', $t`產生欄位 '${c.name}' 不可使用 DEFAULT 或 AUTO_INCREMENT`);
    if (c.default !== null && !c.default.now) c.default = coerce(c, c.default);
    return { col: c, pk, unique, fk, checks };
  }
  now() {
    if (!this.kw('CURRENT_TIMESTAMP')) this.needKw('NOW');
    if (this.op('(')) { if (this.tok.t === 'num') this.p++; this.needOp(')'); }
  }

  /** 一個資料表選項；不是選項則回傳 null。ENGINE、CHARSET 等接受但忽略 */
  tableOpt() {
    this.kw('DEFAULT');
    if (this.tok.t !== 'id') return null;
    if (this.kw('PARTITION', 'BY') || this.kw('REMOVE', 'PARTITIONING')) { while (this.tok.t !== 'eof' && !this.isOp(';')) this.p++; return { k: 'PARTITION' }; }
    const set = this.kw('CHARACTER', 'SET'), k = set ? 'CHARSET' : this.tok.u;
    if (!set) { if (!/^(ENGINE|AUTO_INCREMENT|COMMENT|CHARSET|COLLATE|ROW_FORMAT|KEY_BLOCK_SIZE|AVG_ROW_LENGTH|MAX_ROWS|MIN_ROWS|CHECKSUM|PACK_KEYS|DELAY_KEY_WRITE|STATS_\w+|TABLESPACE|COMPRESSION|ENCRYPTION|INSERT_METHOD|UNION)$/.test(k)) return null; this.p++; }
    this.op('=');
    if (k === 'COLLATE') return { k, v: this.collation() };
    if (this.isOp('(')) { this.parens(() => this.list(() => this.ident())); return { k }; }
    const { t, v } = this.tok; if (t === 'eof' || t === 'op') this.err(); this.p++;
    if (k === 'AUTO_INCREMENT' && !Number.isInteger(v)) this.err();
    return { k, v };
  }
  /** CREATE [OR REPLACE] VIEW / TRIGGER / PROCEDURE / FUNCTION；都不是則回傳 null */
  createProgram() {
    const replace = this.kw('OR', 'REPLACE');
    for (;;) {
      if (this.kw('DEFINER')) { this.needOp('='); this.p++; if (this.tok.t === 'uvar') this.p++; if (this.op('(')) this.needOp(')'); }
      else if (this.kw('ALGORITHM')) { this.needOp('='); this.ident(); }
      else if (this.kw('SQL', 'SECURITY')) this.ident();
      else break;
    }
    if (this.kw('VIEW')) {
      const name = this.tableName(), cols = this.isOp('(') ? this.parens(() => this.list(() => this.ident())) : null; this.needKw('AS');
      const s = this.tok.s, pi = this.pi, q = this.query();
      if (this.pi !== pi) fail('ER_VIEW_SELECT_VARIABLE', $t`檢視表不可使用 ? 參數`);
      const src = this.src.slice(s, this.toks[this.p - 1].e);
      if (this.kw('WITH')) { if (!this.kw('CASCADED')) this.kw('LOCAL'); this.needKw('CHECK', 'OPTION'); }
      return { t: 'createview', replace, name, cols, q, src };
    }
    const kind = ['TRIGGER', 'PROCEDURE', 'FUNCTION'].find(k => this.isKw(k));
    if (!kind) { if (replace) this.err(); return null; }
    this.p++;
    const ine = this.kw('IF', 'NOT', 'EXISTS'), pi = this.pi, q = { t: 'createroutine', kind, ine, name: this.tableName() };
    if (kind === 'TRIGGER') {
      q.time = this.kw('BEFORE') ? 'BEFORE' : (this.needKw('AFTER'), 'AFTER');
      q.event = ['INSERT', 'UPDATE', 'DELETE'].find(k => this.kw(k)) || this.err();
      this.needKw('ON'); q.table = this.tableName(); this.needKw('FOR', 'EACH', 'ROW');
      if (this.kw('FOLLOWS') || this.kw('PRECEDES')) this.ident();
    } else {
      const fn = kind === 'FUNCTION';
      q.params = this.parens(() => this.isOp(')') ? [] : this.list(() => { const mode = fn ? 'IN' : ['IN', 'OUT', 'INOUT'].find(k => this.kw(k)) || 'IN', name = this.ident(); return { mode, col: { ...this.typeSpec(), name } }; }));
      if (fn) { this.needKw('RETURNS'); q.returns = { ...this.typeSpec(), name: q.name }; }
      while (this.kw('DETERMINISTIC') || this.kw('NOT', 'DETERMINISTIC') || this.kw('NO', 'SQL') || this.kw('CONTAINS', 'SQL') || this.kw('READS', 'SQL', 'DATA') || this.kw('MODIFIES', 'SQL', 'DATA') || this.kw('LANGUAGE', 'SQL') || (this.kw('COMMENT') && (this.text(), true)) || (this.kw('SQL', 'SECURITY') && (this.ident(), true)));
    }
    const { body } = this, s = this.tok.s; this.body = true; q.body = this.bodyStmt(); this.body = body;
    q.src = this.src.slice(s, this.toks[this.p - 1].e);
    if (this.pi !== pi) fail('ER_WRONG_ARGUMENTS', $t`預存程序不可使用 ? 參數`);
    return q;
  }
  stmts(...end) { const l = []; while (!this.isKw(...end)) { l.push(this.bodyStmt()); this.needOp(';'); } return l; }
  /** 預存程序裡的一個敘述，包含流程控制 */
  bodyStmt() {
    let label = null;
    if ((this.tok.t === 'id' || this.tok.t === 'qid') && this.peek().t === 'op' && this.peek().v === ':') { label = this.ident().toLowerCase(); this.p++; }
    const end = (...w) => { this.needKw('END', ...w); if (label && !this.isOp(';') && this.tok.t !== 'eof') this.ident(); };
    if (this.kw('BEGIN')) { const list = this.stmts('END'); end(); return { t: 'block', label, list }; }
    if (this.kw('LOOP')) { const list = this.stmts('END'); end('LOOP'); return { t: 'loop', label, list }; }
    if (this.kw('WHILE')) { const e = this.expr(); this.needKw('DO'); const list = this.stmts('END'); end('WHILE'); return { t: 'loop', label, pre: e, list }; }
    if (this.kw('REPEAT')) { const list = this.stmts('UNTIL'); this.p++; const e = this.expr(); end('REPEAT'); return { t: 'loop', label, post: e, list }; }
    if (label) this.err();
    if (this.kw('IF')) {
      const whens = [];
      do { const e = this.expr(); this.needKw('THEN'); whens.push([e, this.stmts('ELSEIF', 'ELSE', 'END')]); } while (this.kw('ELSEIF'));
      const els = this.kw('ELSE') ? this.stmts('END') : []; end('IF');
      return { t: 'if', whens, els };
    }
    if (this.kw('CASE')) {
      const base = this.isKw('WHEN') ? null : this.expr(), whens = [];
      while (this.kw('WHEN')) { const e = this.expr(); this.needKw('THEN'); whens.push([base ? { t: 'bin', op: '=', a: base, b: e } : e, this.stmts('WHEN', 'ELSE', 'END')]); }
      const els = this.kw('ELSE') ? this.stmts('END') : null; end('CASE');
      return { t: 'if', whens, els };
    }
    if (this.isKw('LEAVE', 'ITERATE')) { const t = this.tok.u.toLowerCase(); this.p++; return { t, label: this.ident().toLowerCase() }; }
    if (this.kw('RETURN')) return { t: 'return', e: this.expr() };
    if (this.kw('OPEN')) return { t: 'open', name: this.ident().toLowerCase() };
    if (this.kw('CLOSE')) return { t: 'close', name: this.ident().toLowerCase() };
    if (this.kw('FETCH')) { if (this.kw('NEXT')) this.needKw('FROM'); else this.kw('FROM'); const name = this.ident().toLowerCase(); this.needKw('INTO'); return { t: 'fetch', name, into: this.list(() => ({ name: this.ident() })) }; }
    if (this.kw('DECLARE')) {
      const h = this.isKw('CONTINUE', 'EXIT') && this.peek().u === 'HANDLER' ? this.tok.u : null;
      if (h) {
        this.p += 2; this.needKw('FOR');
        const on = this.list(() => this.kw('NOT', 'FOUND') ? '02000' : this.kw('SQLEXCEPTION') ? 'SQLEXCEPTION' : this.kw('SQLWARNING') ? 'SQLWARNING' : this.kw('SQLSTATE') ? (this.kw('VALUE'), this.text()) : this.limitNum());
        return { t: 'handler', exit: h === 'EXIT', on, body: this.bodyStmt() };
      }
      if (this.peek().u === 'CURSOR') { const name = this.ident().toLowerCase(); this.p++; this.needKw('FOR'); return { t: 'cursor', name, q: this.query() }; }
      const names = this.list(() => this.ident()), col = this.typeSpec();
      return { t: 'declare', names, col, e: this.kw('DEFAULT') ? this.expr() : null };
    }
    return this.statement();
  }

  create() {
    if (this.isKw('EVENT')) unsupported($t`不支援 EVENT：關閉網頁後沒有程式可以執行排程`);
    if (this.isKw('USER', 'ROLE')) unsupported($t`不支援使用者與權限：瀏覽器裡沒有伺服器可以把關，能開啟網頁的人就能讀取全部資料`);
    const prog = this.createProgram(); if (prog) return prog;
    if (this.kw('DATABASE') || this.kw('SCHEMA')) {
      const ine = this.kw('IF', 'NOT', 'EXISTS');
      const q = { t: 'createdb', ine, db: this.ident() };
      while (this.isKw('DEFAULT', 'CHARACTER', 'CHARSET', 'COLLATE')) { this.p++; this.kw('SET'); this.op('='); if (!this.isKw('CHARACTER', 'CHARSET', 'COLLATE')) this.ident(); }
      return q;
    }
    if (this.isKw('SPATIAL')) unsupported($t`不支援 SPATIAL 索引`);
    if (this.isKw('UNIQUE', 'INDEX', 'FULLTEXT')) {
      const unique = this.kw('UNIQUE'), ft = !unique && this.kw('FULLTEXT'); this.needKw('INDEX');
      const name = this.ident(), using = () => { if (this.kw('USING')) this.ident(); }; using(); this.needKw('ON');
      const table = this.tableName(), idx = { name, cols: this.idxCols(!ft), unique, ft }; using();
      return { t: 'alter', table, acts: [{ a: 'addindex', idx }] };
    }
    const temp = this.kw('TEMPORARY');
    this.needKw('TABLE');
    const q = { t: 'create', temp, opts: {}, ine: this.kw('IF', 'NOT', 'EXISTS'), table: this.tableName(), cols: [], pk: null, idx: [], fks: [], checks: [] };
    const like = this.kw('LIKE') || (this.isOp('(') && this.peek().u === 'LIKE' && (this.p += 2));
    if (like) {
      const { at } = this; this.at = null; const name = this.tableName();
      q.like = { ref: true, db: this.at, name, alias: name }; this.at = at; this.op(')'); return q;
    }
    if (this.isOp('(') && !this.isQuery()) this.parens(() => this.list(() => {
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
    for (let o; (o = this.tableOpt()); this.op(',')) q.opts[o.k] = o.v;
    if (!this.kw('IGNORE')) this.kw('REPLACE');
    this.kw('AS');
    if (this.isKw('WITH') || this.isQuery()) q.sel = this.query();
    else if (!q.cols.length) this.err();
    return q;
  }
  drop() {
    if (this.kw('DATABASE') || this.kw('SCHEMA')) return { t: 'dropdb', ie: this.kw('IF', 'EXISTS'), db: this.ident() };
    if (this.kw('INDEX')) { const name = this.ident(); this.needKw('ON'); return { t: 'alter', table: this.tableName(), acts: [{ a: 'dropindex', name }] }; }
    if (this.kw('PREPARE')) return { t: 'deallocate', name: this.ident() };
    const kind = ['VIEW', 'TRIGGER', 'PROCEDURE', 'FUNCTION'].find(k => this.kw(k));
    if (kind) { const ie = this.kw('IF', 'EXISTS'); return { t: 'droproutine', kind, ie, names: kind === 'VIEW' ? this.list(() => this.tableName()) : [this.tableName()] }; }
    this.kw('TEMPORARY'); this.needKw('TABLE');
    return { t: 'drop', ie: this.kw('IF', 'EXISTS'), tables: this.list(() => this.tableName()) };
  }
  alter() {
    if (this.kw('DATABASE') || this.kw('SCHEMA')) { const db = this.ident(); while (this.tableOpt()); return { t: 'alterdb', db }; }
    if (this.kw('VIEW')) { this.p--; return { ...this.createProgram(), replace: true, exists: true }; }
    this.needKw('TABLE');
    const table = this.tableName(), acts = [];
    this.list(() => { const a = this.alterAct(); Array.isArray(a) ? acts.push(...a) : acts.push(a); });
    return { t: 'alter', table, acts };
  }
  alterAct() {
      if (this.kw('ADD')) {
        const k = this.constraintDef(), idx = k?.idx || (k ? null : this.indexDef());
        if (idx) return { a: 'addindex', idx };
        if (k?.pk) return { a: 'addpk', cols: k.pk };
        if (k) return { a: 'addcons', ...k };
        this.kw('COLUMN');
        if (this.isOp('(')) return this.parens(() => this.list(() => ({ a: 'addcol', ...this.columnDef() })));
        const d = this.columnDef();
        return { a: 'addcol', ...d, pos: this.colPos() };
      }
      if (this.kw('DROP')) {
        if (this.kw('INDEX') || this.kw('KEY')) return { a: 'dropindex', name: this.ident() };
        if (this.kw('PRIMARY', 'KEY')) return { a: 'droppk' };
        if (this.kw('FOREIGN', 'KEY')) return { a: 'dropcons', kind: 'fk', name: this.ident() };
        if (this.kw('CHECK')) return { a: 'dropcons', kind: 'check', name: this.ident() };
        if (this.kw('CONSTRAINT')) return { a: 'dropcons', kind: null, name: this.ident() };
        this.kw('COLUMN');
        return { a: 'dropcol', name: this.ident() };
      }
      if (this.kw('ALTER')) {
        const off = () => { const n = this.kw('NOT'); this.needKw('ENFORCED'); return !n; };
        if (this.kw('CHECK') || this.kw('CONSTRAINT')) { const name = this.ident(); return { a: 'enforce', name, on: off() }; }
        this.kw('COLUMN'); const name = this.ident();
        if (this.kw('DROP', 'DEFAULT')) return { a: 'setdef', name, v: null };
        this.needKw('SET', 'DEFAULT');
        if (this.isKw('CURRENT_TIMESTAMP', 'NOW')) { this.now(); return { a: 'setdef', name, v: { now: true } }; }
        return { a: 'setdef', name, v: evalConst(this.unary()) };
      }
      if (this.kw('RENAME', 'INDEX') || this.kw('RENAME', 'KEY')) { const name = this.ident(); this.needKw('TO'); return { a: 'renindex', name, to: this.ident() }; }
      if (this.kw('CONVERT', 'TO')) { if (!this.kw('CHARACTER', 'SET')) this.needKw('CHARSET'); this.ident(); return { a: 'convert', coll: this.kw('COLLATE') ? this.collation() : null }; }
      if (this.kw('ENABLE', 'KEYS') || this.kw('DISABLE', 'KEYS')) return { a: 'none' };
      if (this.kw('RENAME', 'COLUMN')) { const name = this.ident(); this.needKw('TO'); return { a: 'modcol', name, to: this.ident() }; }
      if (this.kw('RENAME')) { if (!this.kw('TO')) this.kw('AS'); return { a: 'rename', to: this.tableName() }; }
      if (this.isKw('MODIFY', 'CHANGE')) {
        const change = this.kw('CHANGE'); if (!change) this.kw('MODIFY');
        this.kw('COLUMN');
        const name = change ? this.ident() : this.tok.v, d = this.columnDef();
        const m = { a: 'modcol', name, to: change ? d.col.name : null, ...d, pos: this.colPos() };
        return d.pk ? [{ ...m, col: { ...d.col, auto: false } }, { a: 'addpk', cols: [d.col.name] }, ...(d.col.auto ? [{ ...m, name: d.col.name, fk: null, checks: [], unique: false }] : [])] : m;
      }
      const o = this.tableOpt(); if (o) return { a: 'opt', ...o };
      this.err();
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
  /** 比較運算的右邊：一般運算式，或 ANY / ALL (子查詢) */
  cmpRight(op, a) {
    if (!this.isKw('ANY', 'SOME', 'ALL') || this.peek().v !== '(') return { t: 'bin', op, a, b: this.bitE() };
    const all = this.isKw('ALL'); this.p++;
    const sub = this.parens(() => this.query());
    if ((op === '=' && !all) || (op === '!=' && all)) return { t: 'in', a, list: null, sub, not: all };
    return { t: 'in', a, list: null, sub, not: false, rel: { op, all } };
  }
  cmpE() {
    let a = this.bitE();
    for (;;) {
      if (this.tok.t === 'op' && ['=', '<=>', '!=', '<>', '<', '>', '<=', '>='].includes(this.tok.v)) {
        const op = this.tok.v === '<>' ? '!=' : this.tok.v; this.p++;
        a = rowOp(this.cmpRight(op, a)); continue;
      }
      if (this.kw('IS')) {
        const not = this.kw('NOT');
        const what = this.kw('NULL') || this.kw('UNKNOWN') ? null : this.kw('TRUE') ? true : this.kw('FALSE') ? false : this.err();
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
          a = a.t !== 'row' ? { t: 'in', a, list, not } : list.map(b => rowOp({ t: 'bin', op: '=', a, b })).reduce((x, y) => ({ t: 'bin', op: 'OR', a: x, b: y }));
          if (not && a.t !== 'in') a = { t: 'un', op: 'NOT', a };
        }
        this.needOp(')'); continue;
      }
      if (this.kw('LIKE')) {
        a = { t: 'like', a, b: this.bitE(), not };
        if (this.kw('ESCAPE')) { const x = this.text(); if (x.length !== 1) this.err(); a.esc = x; }
        continue;
      }
      if (this.kw('SOUNDS', 'LIKE')) { const s = x => ({ t: 'fn', name: 'SOUNDEX', args: [x] }); a = { t: 'bin', op: '=', a: s(a), b: s(this.bitE()) }; continue; }
      if (this.kw('MEMBER')) { this.kw('OF'); a = { t: 'fn', name: 'JSON_CONTAINS', args: [this.parens(() => this.expr()), { t: 'fn', name: 'JSON_ARRAY', args: [a] }] }; continue; }
      if (this.kw('REGEXP') || this.kw('RLIKE')) { a = { t: 'like', re: true, a, b: this.bitE(), not }; continue; }
      if (this.kw('BETWEEN')) {
        const lo = this.bitE(); this.needKw('AND'); const hi = this.bitE();
        a = { t: 'bin', op: 'AND', a: { t: 'bin', op: '>=', a, b: lo }, b: { t: 'bin', op: '<=', a, b: hi } };
        if (not) a = { t: 'un', op: 'NOT', a };
        continue;
      }
      return a;
    }
  }
  /** 位元運算，優先序：| 最低，其次 &，再來是 << >> */
  bitE() {
    const level = (ops, next) => { let a = next(); while (this.tok.t === 'op' && ops.includes(this.tok.v)) { const op = this.tok.v; this.p++; a = { t: 'bin', op, a, b: next() }; } return a; };
    return level(['|'], () => level(['&'], () => level(['<<', '>>'], () => this.addE())));
  }
  /** INTERVAL 之後的單位 */
  unit() {
    const u = this.tok.u;
    if (!u || (!UNITS[u] && !['DAY', 'WEEK', 'MONTH', 'QUARTER', 'YEAR'].includes(u) && !PAIRS[u])) unsupported($t`不支援的 INTERVAL 單位 ${this.tok.v}`);
    this.p++; return u;
  }
  addE() {
    let a = this.mulE();
    if (a.t === 'interval') { this.needOp('+'); a = { t: 'fn', name: 'DATE_ADD', args: [this.mulE(), a.n, a.unit] }; }
    while (this.isOp('+') || this.isOp('-')) {
      const op = this.tok.v; this.p++;
      if (this.isKw('INTERVAL')) {
        this.p++;
        const n = this.addE();
        a = { t: 'fn', name: op === '-' ? 'DATE_SUB' : 'DATE_ADD', args: [a, n, { t: 'lit', v: this.unit() }] };
      } else a = { t: 'bin', op, a, b: this.mulE() };
    }
    return a;
  }
  mulE() {
    const xor = () => { let a = this.unary(); while (this.op('^')) a = { t: 'bin', op: '^', a, b: this.unary() }; return a; };
    let a = xor();
    for (;;) {
      let op = null;
      if (this.isOp('*') || this.isOp('/') || this.isOp('%')) op = this.tok.v;
      else if (this.isKw('DIV')) op = 'DIV';
      else if (this.isKw('MOD')) op = '%';
      if (!op) return a;
      this.p++; a = { t: 'bin', op, a, b: xor() };
    }
  }
  unary() {
    if (this.op('-')) return { t: 'un', op: '-', a: this.unary() };
    if (this.op('+')) return this.unary();
    if (this.op('!')) return { t: 'un', op: 'NOT', a: this.unary() };
    if (this.op('~')) return { t: 'un', op: '~', a: this.unary() };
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
    while (this.kw('COLLATE')) a = { t: 'collate', coll: this.collation(), a };
    return a;
  }
  primary() {
    const t = this.tok;
    if (t.t === 'num' || t.t === 'bin') { this.p++; return { t: 'lit', v: t.v }; }
    if (t.t === 'str') { let v = ''; while (this.tok.t === 'str') v += this.text(); return { t: 'lit', v }; } // 相鄰的字串會接在一起
    if (t.t === 'uvar') { this.p++; return this.op(':=') ? { t: 'assign', n: t.v, e: this.expr() } : { t: 'uvar', n: t.v }; }
    if (t.t === 'sysvar') { this.p++; return { t: 'sysvar', n: t.v.toLowerCase() }; }
    if (t.t === 'param') return { t: 'lit', v: this.param() };
    if (this.op('(')) {
      const sel = this.subquery();
      if (sel) { this.needOp(')'); return { t: 'sub', kind: 'scalar', sel }; }
      const e = this.expr();
      if (this.op(',')) { const list = [e, ...this.list(() => this.expr())]; this.needOp(')'); return { t: 'row', list }; }
      this.needOp(')'); return e;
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
      if (n.t === 'str' && this.isKw('DATE', 'TIME', 'TIMESTAMP')) { this.p++; const c = { name: t.u, type: t.u }; return { t: 'lit', v: coerce(c, this.text()) }; }
      if (this.isKw('INTERVAL') && !(n.t === 'op' && ['.', ',', ')', '='].includes(n.v)) && n.t !== 'eof') { this.p++; const x = this.expr(); return { t: 'interval', n: x, unit: { t: 'lit', v: this.unit() } }; }
      if (n.t === 'op' && n.v === '(') return this.call();
      if (this.isKw('CURRENT_TIME', 'LOCALTIME', 'LOCALTIMESTAMP', 'UTC_DATE', 'UTC_TIME', 'UTC_TIMESTAMP', 'CURRENT_USER')) { this.p++; return { t: 'fn', name: { CURRENT_TIME: 'CURTIME', LOCALTIME: 'NOW', LOCALTIMESTAMP: 'NOW' }[t.u] || t.u, args: [] }; }
      if (this.isKw('CURRENT_TIMESTAMP', 'CURRENT_DATE')) { this.p++; return { t: 'fn', name: t.u === 'CURRENT_DATE' ? 'CURDATE' : 'NOW', args: [] }; }
    }
    if (t.t === 'qid' && this.peek().t === 'op' && this.peek().v === '(') { // `名稱`(…) 一律是自訂函式
      this.p += 2; this.udf = true;
      const args = this.isOp(')') ? [] : this.list(() => this.expr()); this.needOp(')');
      return { t: 'udf', name: t.v.toUpperCase(), args, distinct: false };
    }
    const path = [this.ident()];
    while (this.op('.')) path.push(this.tok.t === 'id' ? (this.p++, this.toks[this.p - 1].v) : this.ident());
    return { t: 'col', q: path.slice(0, -1), n: path[path.length - 1] };
  }
  call() {
    const f = this.callBase(), over = this.isKw('OVER') && (this.peek().t === 'qid' || this.peek().t === 'id' || this.peek().v === '(');
    if (!over) { if (WINFN.has(f.name)) fail('ER_PARSE_ERROR', $t`${f.name}() 之後必須有 OVER (...)`); return f; }
    if (f.t !== 'agg' && !WINFN.has(f.name)) fail('ER_PARSE_ERROR', $t`${f.name} 不能當作視窗函式`);
    if (f.distinct || /^(GROUP_CONCAT|JSON_OBJECTAGG)$/.test(f.name)) unsupported($t`視窗函式不支援 DISTINCT 與 GROUP_CONCAT`);
    this.p++;
    return { t: 'win', name: f.name, args: f.args, over: this.isOp('(') ? this.windowSpec() : { base: this.ident(), part: [], order: [], frame: null } };
  }
  callBase() {
    const name = this.tok.u; this.p += 2;
    const f = { t: 'fn', name, args: [], distinct: false };
    if (name === 'CAST' || name === 'CONVERT') {
      f.name = 'CAST'; f.args = [this.expr()];
      if (name === 'CONVERT' && this.kw('USING')) { this.ident(); this.needOp(')'); return f.args[0]; }
      if (name === 'CAST') this.needKw('AS'); else this.needOp(',');
      if (name === 'CONVERT' && this.tok.t !== 'id') this.err();
      f.args.push({ t: 'lit', v: this.tok.u || this.err() }); this.p++;
      if (this.op('(')) { f.args.push({ t: 'lit', v: this.list(() => this.limitNum()) }); this.needOp(')'); }
      if (this.kw('CHARACTER', 'SET') || this.kw('CHARSET')) this.ident();
      if (!this.kw('INTEGER')) this.kw('INT');
      this.needOp(')'); return f;
    }
    if (name === 'VALUES') { f.t = 'newval'; f.n = this.ident(); this.needOp(')'); return f; }
    if (AGGS.has(name)) {
      f.t = 'agg';
      if (name === 'COUNT' && this.op('*')) { this.needOp(')'); return f; }
      f.distinct = this.kw('DISTINCT'); f.args = this.list(() => this.expr());
      if (name === 'JSON_OBJECTAGG' ? f.args.length !== 2 : name !== 'GROUP_CONCAT' && f.args.length > 1 && !(name === 'COUNT' && f.distinct)) unsupported($t`${name} 的參數數量不正確`);
      if (name === 'GROUP_CONCAT') {
        if (this.kw('ORDER', 'BY')) f.order = this.orderList();
        if (this.kw('SEPARATOR')) { if (this.tok.t !== 'str') this.err(); f.sep = this.tok.v; this.p++; }
      }
      this.needOp(')'); return f;
    }
    if (/^(DATE_ADD|DATE_SUB|ADDDATE|SUBDATE)$/.test(name)) {
      const d = this.expr(); this.needOp(',');
      const iv = this.kw('INTERVAL'); if (!iv && name.startsWith('DATE_')) this.err();
      const n = this.expr(), v = iv ? this.unit() : 'DAY'; this.needOp(')');
      return { t: 'fn', name: /SUB/.test(name) ? 'DATE_SUB' : 'DATE_ADD', args: [d, n, { t: 'lit', v }] };
    }
    if (name === 'TIMESTAMPDIFF' || name === 'TIMESTAMPADD') { f.args = [{ t: 'lit', v: this.unit() }]; this.needOp(','); f.args.push(...this.list(() => this.expr())); this.needOp(')'); return f; }
    if (name === 'EXTRACT') { f.args = [{ t: 'lit', v: this.unit() }]; this.needKw('FROM'); f.args.push(this.expr()); this.needOp(')'); return f; }
    if (name === 'POSITION') { const x = this.bitE(); this.needKw('IN'); f.name = 'LOCATE'; f.args = [x, this.expr()]; this.needOp(')'); return f; }
    if (name === 'TRIM') {
      const side = ['BOTH', 'LEADING', 'TRAILING'].find(k => this.kw(k)), one = this.isKw('FROM') ? null : this.expr();
      f.args = this.kw('FROM') ? [this.expr(), one || { t: 'lit', v: ' ' }, { t: 'lit', v: side || 'BOTH' }] : [one || this.err()];
      this.needOp(')'); return f;
    }
    if (/^(SUBSTRING|SUBSTR|MID)$/.test(name)) {
      f.args = [this.expr()];
      if (this.kw('FROM')) { f.args.push(this.expr()); if (this.kw('FOR')) f.args.push(this.expr()); } else { this.needOp(','); f.args.push(...this.list(() => this.expr())); }
      this.needOp(')'); return f;
    }
    if (name === 'MATCH') {
      const cols = this.list(() => this.primary()); this.needOp(')'); this.needKw('AGAINST'); this.needOp('(');
      const q = this.bitE(); let bool = false;
      if (this.kw('IN', 'BOOLEAN', 'MODE')) bool = true; else { this.kw('IN', 'NATURAL', 'LANGUAGE', 'MODE'); if (this.isKw('WITH')) unsupported($t`不支援 WITH QUERY EXPANSION`); }
      this.needOp(')'); return { t: 'match', cols, q, bool };
    }
    if (name === 'ROW') { const list = this.list(() => this.expr()); this.needOp(')'); return { t: 'row', list }; }
    if (name === 'CHAR') { f.args = this.list(() => this.expr()); if (this.kw('USING')) this.ident(); this.needOp(')'); return f; }
    if (!Object.hasOwn(FN, name) && !Object.hasOwn(INFO, name) && !WINFN.has(name) && name !== 'GROUPING') { f.t = 'udf'; this.udf = true; }
    if (!this.isOp(')')) f.args = this.list(() => this.expr());
    this.needOp(')'); return f;
  }
}

/** 整列比較 (a, b) = (1, 2) 拆成 AND / OR；與子查詢比較時保留 */
function rowOp(n) {
  const { a, b, op } = n;
  if (n.t !== 'bin' || (a.t !== 'row' && b.t !== 'row')) return n;
  if (a.t === 'row' && b.t === 'sub' && (op === '=' || op === '!=')) return { t: 'in', a, list: null, sub: { ...b.sel, one: true }, not: op === '!=' };
  if (a.t !== 'row' || b.t !== 'row' || a.list.length !== b.list.length) fail('ER_OPERAND_COLUMNS', $t`整列比較兩邊的欄位數不同`);
  const bin = (o, x, y) => ({ t: 'bin', op: o, a: x, b: y }), pair = o => a.list.map((x, i) => rowOp(bin(o, x, b.list[i])));
  if (op === '=' || op === '<=>') return pair(op).reduce((x, y) => bin('AND', x, y));
  if (op === '!=') return pair('!=').reduce((x, y) => bin('OR', x, y));
  const last = a.list.length - 1; // (a, b) < (c, d) 等於 a < c OR (a = c AND b < d)
  return a.list.reduceRight((acc, x, i) => i === last ? bin(op, x, b.list[i]) : bin('OR', bin(op[0], x, b.list[i]), bin('AND', bin('=', x, b.list[i]), acc)), null);
}

/* ───────────── 值、比較、函式 ───────────── */

const p2 = n => String(n).padStart(2, '0');
const fmtDate = d => `${String(d.getFullYear()).padStart(4, '0')}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const fmtTime = d => `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
const fmtDT = d => `${fmtDate(d)} ${fmtTime(d)}`;
const isDate = v => v instanceof Date;
const isBuf = v => v instanceof ArrayBuffer || ArrayBuffer.isView(v);
const bytes = v => isBuf(v) ? (ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : new Uint8Array(v)) : new TextEncoder().encode(toStr(v));
const hexOf = b => [...b].map(x => x.toString(16).padStart(2, '0')).join('').toUpperCase();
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
const toStr = v => typeof v === 'string' ? v : typeof v === 'boolean' ? (v ? '1' : '0') : isDate(v) ? (isNaN(v) ? '' : fmtDT(v)) : isBuf(v) ? new TextDecoder().decode(v) : typeof v === 'object' ? JSON.stringify(v) : String(v);
const toNum = v => typeof v === 'number' ? v : typeof v === 'boolean' ? +v : isDate(v) ? v.getTime() : typeof v === 'bigint' ? Number(v) : isBuf(v) ? bytes(v).reduce((n, b) => n * 256 + b, 0) : parseFloat(v) || 0;
/** 位元運算以 64 位元無號整數計算；超過 2^53 的結果以字串表示，避免失去精度 */
const big = v => { const s = typeof v === 'string' ? v.trim() : ''; return BigInt.asUintN(64, /^[+-]?\d+$/.test(s) ? BigInt(s) : BigInt(roundTo(toNum(v)))); };
const unbig = b => b <= 9007199254740991n ? Number(b) : String(b);
const decs = x => { if (Number.isInteger(x)) return 0; const s = String(x), i = s.indexOf('.'); return s.includes('e') || i < 0 ? 99 : s.length - i - 1; };
/** 小數以十進位的位數修正，0.1 + 0.2 得到 0.3；位數太多時維持浮點數 */
const exact = (v, d) => d > 0 && d <= 15 && Math.abs(v) * 10 ** d < 2 ** 53 ? Number(v.toFixed(d)) : v;
const add = (x, y) => { const s = x + y; return Number.isInteger(x) && Number.isInteger(y) ? s : exact(s, Math.max(decs(x), decs(y))); };
const mul = (x, y) => { const s = x * y; return Number.isInteger(x) && Number.isInteger(y) ? s : exact(s, decs(x) + decs(y)); };
/** 不分大小寫的比較用 */
const fold = v => typeof v === 'string' ? v.toLowerCase() : v;
const truth = v => v === null || v === undefined ? null : typeof v === 'object' ? true : toNum(v) !== 0;

/** 回傳 <0、0、>0；任一為 NULL 或無法比較則回傳 NaN。ci 為 true 時字串不分大小寫 */
function cmp(a, b, ci) {
  if (ci) { a = fold(a); b = fold(b); }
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

const badPath = path => fail('ER_INVALID_JSON_PATH', $t`無效的 JSON 路徑 '${path}'`);
/** 路徑拆成步驟：字串為屬性、數字為陣列位置，另有萬用字元 '.*'、'[*]'、'**' 與 'last' */
function jsonSteps(path) {
  path = toStr(path).trim();
  if (path[0] !== '$') badPath(path);
  const re = /\s*(?:\.\s*(?:"([^"]+)"|([^.[\]\s]+))|\[\s*(\d+|\*|last)\s*\]|(\*\*))/y, out = [];
  re.lastIndex = 1;
  while (re.lastIndex < path.length) {
    const m = re.exec(path) || badPath(path);
    out.push(m[4] ? { w: '**' } : m[2] === '*' ? { w: '.*' } : m[3] === '*' ? { w: '[*]' } : m[3] === 'last' ? { last: true } : { k: m[1] ?? m[2] ?? +m[3] });
  }
  return out;
}
function jsonFind(v, steps) {
  let at = [v];
  const deep = x => x && typeof x === 'object' ? [x, ...Object.values(x).flatMap(deep)] : [x];
  for (const s of steps) at = at.flatMap(x => {
    if (s.w === '**') return deep(x);
    if (typeof s.k === 'number' && s.k === 0 && !Array.isArray(x)) return [x]; // 非陣列的 [0] 就是它自己
    if (x === null || typeof x !== 'object') return [];
    if (s.w) return s.w === '[*]' ? (Array.isArray(x) ? x : []) : Array.isArray(x) ? [] : Object.values(x);
    const k = s.last ? x.length - 1 : s.k;
    return Object.hasOwn(x, k) && (typeof s.k !== 'string' || !Array.isArray(x)) ? [x[k]] : [];
  });
  return at;
}
/** JSON 文字或已解析的值 */
function jdoc(v) { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return fail('ER_INVALID_JSON_TEXT', $t`無效的 JSON 文字`); } }
function jsonPath(v, path) {
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return null; } }
  const steps = jsonSteps(path), m = jsonFind(v, steps);
  return !m.length ? null : steps.some(s => s.w) ? m : m[0] ?? null;
}
/** 修改 JSON：mode 為 SET、INSERT（只新增）、REPLACE（只取代）、REMOVE、APPEND */
function jsonEdit(doc, mode, args) {
  doc = structuredClone(jdoc(doc));
  const step = mode === 'REMOVE' ? 1 : 2;
  for (let i = 0; i < args.length; i += step) {
    const steps = jsonSteps(args[i]), val = args[i + 1] ?? null; if (steps.some(s => s.w)) badPath(args[i]);
    if (!steps.length) { if (mode === 'APPEND') doc = [].concat(doc, [val]); else if (mode === 'REMOVE') badPath(args[i]); else if (mode !== 'INSERT') doc = val; continue; }
    const last = steps.pop(), [o] = jsonFind(doc, steps); if (o === null || typeof o !== 'object') continue;
    const k = last.last ? o.length - 1 : last.k; if (typeof k === 'string' ? Array.isArray(o) : !Array.isArray(o)) continue;
    const had = Object.hasOwn(o, k);
    if (mode === 'REMOVE') { if (had) Array.isArray(o) ? o.splice(k, 1) : delete o[k]; }
    else if (mode === 'APPEND') { if (had) o[k] = Array.isArray(o[k]) ? [...o[k], val] : [o[k], val]; }
    else if (had ? mode !== 'INSERT' : mode !== 'REPLACE') { if (had || !Array.isArray(o)) o[k] = val; else o.push(val); }
  }
  return doc;
}
function jsonHas(t, c) {
  if (Array.isArray(t)) return Array.isArray(c) ? c.every(x => jsonHas(t, x)) : t.some(x => jsonHas(x, c));
  if (t && c && typeof t === 'object' && typeof c === 'object') return !Array.isArray(c) && Object.keys(c).every(k => Object.hasOwn(t, k) && jsonHas(t[k], c[k]));
  return t === c;
}
const jsonPatch = (a, b) => { if (!isPlain(b)) return b; const o = isPlain(a) ? { ...a } : {}; for (const k in b) if (b[k] === null) delete o[k]; else o[k] = jsonPatch(o[k], b[k]); return o; };
const jsonMerge = (a, b) => { if (!isPlain(a) || !isPlain(b)) return [].concat(a, b); const o = { ...a }; for (const k in b) o[k] = Object.hasOwn(o, k) ? jsonMerge(o[k], b[k]) : b[k]; return o; };
const jsonType = v => v === null ? 'NULL' : Array.isArray(v) ? 'ARRAY' : typeof v === 'object' ? 'OBJECT' : typeof v === 'string' ? 'STRING' : typeof v === 'boolean' ? 'BOOLEAN' : Number.isInteger(v) ? 'INTEGER' : 'DOUBLE';
const jsonDepth = v => v && typeof v === 'object' ? 1 + Math.max(0, ...Object.values(v).map(jsonDepth)) : 1;
/** JSON_TABLE：依路徑展開成多列 */
function jsonRows(v, { path, cols }) {
  let n = 0;
  const blank = cs => Object.assign({}, ...cs.map(c => c.nested ? blank(c.cols) : { [c.name]: null }));
  const row = (x, cs, ord) => {
    const o = {}, nest = [];
    for (const c of cs) {
      if (c.nested) { nest.push(c); continue; }
      if (c.ord) { o[c.name] = ord; continue; }
      const m = jsonFind(x, jsonSteps(c.path)), miss = (r, code) => r ? (r.v === undefined ? fail(code, $t`JSON_TABLE 的欄位 '${c.name}' 沒有符合的值`) : r.v === null ? null : coerce(c.col, jdoc(r.v))) : null;
      if (c.exists) { o[c.name] = coerce(c.col, +(m.length > 0)); continue; }
      if (!m.length) { o[c.name] = miss(c.empty, 'ER_MISSING_JSON_TABLE_VALUE'); continue; }
      try { if (m[0] && typeof m[0] === 'object' && c.col.type !== 'JSON') throw new SQLError('ER_WRONG_JSON_TABLE_VALUE', $t`JSON_TABLE 的欄位 '${c.name}' 沒有符合的值`); o[c.name] = coerce(c.col, m[0]); } catch (e) { if (c.error?.v === undefined && c.error) throw e; o[c.name] = miss(c.error); }
    }
    if (!nest.length) return [o];
    const out = nest.flatMap(c => jsonFind(x, jsonSteps(c.path)).flatMap((y, i) => row(y, c.cols, i + 1)).map(r => ({ ...o, ...blank(nest), ...r })));
    return out.length ? out : [{ ...o, ...blank(nest) }];
  };
  return isNil(v) ? [] : jsonFind(jdoc(v), jsonSteps(path)).flatMap(x => row(x, cols, ++n));
}
const jsonNames = cs => cs.flatMap(c => c.nested ? jsonNames(c.cols) : [{ name: c.name, type: c.ord ? 'INT' : c.col.type, args: c.ord ? null : c.col.args }]);

/** MATCH … AGAINST 的相關度：命中的詞越多分數越高。中日韓文字沒有空白，改以子字串比對 */
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
function ftScore(text, query, bool) {
  text = text.toLowerCase(); query = query.toLowerCase();
  const words = text.match(/[\p{L}\p{N}_]+/gu) || [];
  const count = (t, pre) => CJK.test(t) ? text.split(t).length - 1 : words.filter(w => pre ? w.startsWith(t) : w === t).length;
  if (!bool) return [...new Set(query.match(/[\p{L}\p{N}_]+/gu) || [])].reduce((s, t) => s + count(t), 0);
  let score = 0;
  for (const m of query.matchAll(/([+\-<>~]?)(?:"([^"]*)"|([\p{L}\p{N}_]+)(\*?))/gu)) {
    const n = m[2] !== undefined ? text.split(m[2]).length - 1 : count(m[3], !!m[4]);
    if ((m[1] === '+' && !n) || (m[1] === '-' && n)) return 0;
    if (m[1] !== '-') score += n * ({ '>': 1.5, '<': 0.5, '~': -0.5 }[m[1]] ?? 1);
  }
  return Math.max(0, score);
}

/* 雜湊函式 */
const rol = (x, n) => x << n | x >>> 32 - n;
function mdBlocks(b, le) { // 補齊長度，切成 32 位元的字組
  const n = b.length, len = (n + 8 >> 6) + 1 << 4, w = new Array(len).fill(0);
  for (let i = 0; i <= n; i++) w[i >> 2] |= (i < n ? b[i] : 0x80) << 8 * (le ? i % 4 : 3 - i % 4);
  w[len - (le ? 2 : 1)] = n * 8 | 0; w[len - (le ? 1 : 2)] = Math.floor(n / 2 ** 29);
  return w;
}
const words8 = (h, le) => h.map(x => { x >>>= 0; const s = x.toString(16).padStart(8, '0'); return le ? s.match(/../g).reverse().join('') : s; }).join('');
function md5(b) {
  const w = mdBlocks(b, true), S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21]; let h = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476];
  for (let o = 0; o < w.length; o += 16) {
    let [a, B, c, d] = h;
    for (let i = 0; i < 64; i++) {
      const r = i >> 4, f = [B & c | ~B & d, d & B | ~d & c, B ^ c ^ d, c ^ (B | ~d)][r], g = [i, 5 * i + 1, 3 * i + 5, 7 * i][r] % 16;
      const t = a + f + (Math.abs(Math.sin(i + 1)) * 2 ** 32 | 0) + w[o + g] | 0; a = d; d = c; c = B; B = B + rol(t, S[r * 4 + i % 4]) | 0;
    }
    h = [h[0] + a | 0, h[1] + B | 0, h[2] + c | 0, h[3] + d | 0];
  }
  return words8(h, true);
}
function sha1(b) {
  const w = mdBlocks(b); let h = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476, 0xc3d2e1f0 | 0];
  for (let o = 0; o < w.length; o += 16) {
    let [a, B, c, d, e] = h; const x = w.slice(o, o + 16);
    for (let i = 0; i < 80; i++) {
      if (i > 15) x[i] = rol(x[i - 3] ^ x[i - 8] ^ x[i - 14] ^ x[i - 16], 1);
      const [f, k] = i < 20 ? [B & c | ~B & d, 0x5a827999] : i < 40 ? [B ^ c ^ d, 0x6ed9eba1] : i < 60 ? [B & c | B & d | c & d, 0x8f1bbcdc] : [B ^ c ^ d, 0xca62c1d6];
      const t = rol(a, 5) + f + e + k + x[i] | 0; e = d; d = c; c = rol(B, 30); B = a; a = t;
    }
    h = [a, B, c, d, e].map((v, i) => v + h[i] | 0);
  }
  return words8(h);
}
let K256 = null;
function sha256(b) {
  if (!K256) { const pr = []; for (let n = 2; pr.length < 64; n++) if (pr.every(q => n % q)) pr.push(n); const fr = x => (x - Math.floor(x)) * 2 ** 32 | 0; K256 = { k: pr.map(q => fr(Math.cbrt(q))), h: pr.slice(0, 8).map(q => fr(Math.sqrt(q))) }; }
  const w = mdBlocks(b), ror = (x, n) => rol(x, 32 - n); let { h } = K256;
  for (let o = 0; o < w.length; o += 16) {
    const x = w.slice(o, o + 16); let s = h;
    for (let i = 0; i < 64; i++) {
      if (i > 15) { const p = x[i - 15], q = x[i - 2]; x[i] = x[i - 16] + (ror(p, 7) ^ ror(p, 18) ^ p >>> 3) + x[i - 7] + (ror(q, 17) ^ ror(q, 19) ^ q >>> 10) | 0; }
      const [a, B, c, d, e, f, g, H] = s, t = H + (ror(e, 6) ^ ror(e, 11) ^ ror(e, 25)) + (e & f ^ ~e & g) + K256.k[i] + x[i] | 0;
      s = [t + (ror(a, 2) ^ ror(a, 13) ^ ror(a, 22)) + (a & B ^ a & c ^ B & c) | 0, a, B, c, d + t | 0, e, f, g];
    }
    h = h.map((v, i) => v + s[i] | 0);
  }
  return words8(h);
}
function crc32(b) { let c = -1; for (const x of b) { c ^= x; for (let i = 0; i < 8; i++) c = c >>> 1 ^ (c & 1 ? 0xedb88320 : 0); } return ~c >>> 0; }

/* 日期輔助 */
const dayNo = d => Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 864e5) + 719528; // 同 MySQL 的 TO_DAYS
const yearDays = y => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 366 : 365;
/** 週數，規則與 MySQL 的 WEEK(date, mode) 相同；回傳 [年, 週] */
function weekOf(d, mode, full) {
  mode = mode & 7; if (!(mode & 1)) mode ^= 4;
  const mon = mode & 1, fw = mode & 4; let wy = full || mode & 2, y = d.getFullYear(), first = dayNo(new Date(y, 0, 1));
  const now = dayNo(d); let wd = (first + (mon ? 5 : 6)) % 7, days;
  if (d.getMonth() === 0 && d.getDate() <= 7 - wd) {
    if (!wy && (fw ? wd !== 0 : wd >= 4)) return [y, 0];
    wy = 1; y--; days = yearDays(y); first -= days; wd = (wd + 53 * 7 - days) % 7;
  }
  days = (fw ? wd !== 0 : wd >= 4) ? now - (first + 7 - wd) : now - (first - wd);
  if (wy && days >= 364) { wd = (wd + yearDays(y)) % 7; if (fw ? wd === 0 : wd < 4) return [y + 1, 1]; }
  return [y, Math.floor(days / 7) + 1];
}
const secs = v => { const m = /^(-?)(\d+):(\d\d)(?::(\d\d))?/.exec(toStr(v).trim()); if (m) return (m[1] ? -1 : 1) * (m[2] * 3600 + m[3] * 60 + +(m[4] || 0)); const d = toDate(v); return d ? d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds() : null; };
const hms = s => { s = Math.trunc(s); const a = Math.abs(s); return `${s < 0 ? '-' : ''}${p2(Math.floor(a / 3600))}:${p2(Math.floor(a / 60) % 60)}:${p2(a % 60)}`; };
function parseDate(s, f) { // STR_TO_DATE
  s = toStr(s); const o = {}; let i = 0, time = false, date = false;
  const num = n => { const m = new RegExp(`^\\d{1,${n}}`).exec(s.slice(i)); if (!m) return NaN; i += m[0].length; return +m[0]; };
  const name = (list, n) => { const k = list.findIndex(x => s.slice(i, i + (n || x.length)).toLowerCase() === x.slice(0, n || x.length).toLowerCase()); if (k < 0) return NaN; i += n || list[k].length; return k + 1; };
  f = toStr(f).replace(/%T/g, '%H:%i:%s').replace(/%r/g, '%h:%i:%s %p');
  for (let j = 0; j < f.length; j++) {
    if (f[j] !== '%') { if (/\s/.test(f[j])) { while (/\s/.test(s[i] || '')) i++; continue; } if (s[i++] !== f[j]) return null; continue; }
    const c = f[++j]; let v = 0;
    if (c === 'Y') v = o.y = num(4); else if (c === 'y') { v = num(2); o.y = v + (v < 70 ? 2000 : 1900); } else if (c === 'm' || c === 'c') v = o.m = num(2); else if (c === 'd' || c === 'e') v = o.d = num(2);
    else if ('HkhIl'.includes(c)) v = o.h = num(2); else if (c === 'i') v = o.i = num(2); else if (c === 's' || c === 'S') v = o.s = num(2); else if (c === 'f') v = num(6);
    else if (c === 'M') v = o.m = name(MONTHS); else if (c === 'b') v = o.m = name(MONTHS, 3); else if (c === 'W') v = name(DAYS); else if (c === 'a') v = name(DAYS, 3); else if (c === 'p') { v = name(['AM', 'PM']); o.p = v; } else if (s[i++] !== c) return null;
    if (Number.isNaN(v)) return null;
    if ('HkhIlisSpf'.includes(c)) time = true; else if ('YymcdeMb'.includes(c)) date = true;
  }
  if (o.p) o.h = (o.h || 0) % 12 + (o.p === 2 ? 12 : 0);
  const t = `${p2(o.h || 0)}:${p2(o.i || 0)}:${p2(o.s || 0)}`;
  if (!date) return t;
  const d = toDate(`${String(o.y || 0).padStart(4, '0')}-${p2(o.m || 0)}-${p2(o.d || 0)} ${t}`);
  return d ? (time ? fmtDT(d) : fmtDate(d)) : null;
}
const toPoint = v => { // POINT 存成 { x, y }
  if (isPlain(v) && Number.isFinite(v.x) && Number.isFinite(v.y)) return { x: v.x, y: v.y };
  const m = typeof v === 'string' && /^\s*POINT\s*\(\s*(\S+)\s+(\S+?)\s*\)\s*$/i.exec(v), p = m && { x: strictNum(m[1]), y: strictNum(m[2]) };
  return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? p : null;
};
const point = v => toPoint(v) || fail('ER_GIS_INVALID_DATA', $t`無效的座標 '${toStr(v).slice(0, 60)}'，格式為 POINT(x y)`);
const conv = (s, from, to) => { from = Math.abs(toNum(from)); to = Math.abs(toNum(to)); if (!(from > 1 && from < 37 && to > 1 && to < 37)) return null; let n = 0n; for (const c of toStr(s).trim().toLowerCase()) { const d = parseInt(c, 36); if (!(d < from)) break; n = n * BigInt(from) + BigInt(d); } return BigInt.asUintN(64, n).toString(to).toUpperCase(); };
const reAll = (s, p, flags = '') => new RegExp(likeRe(toStr(p), true, /c/.test(flags) && !/i/.test(flags)).source, 'g' + (/c/.test(flags) && !/i/.test(flags) ? '' : 'i') + (/m/.test(flags) ? 'm' : '') + (/n/.test(flags) ? 's' : ''));
const datePart = f => v => { const d = toDate(v); return d ? f(d) : null; };
const roundTo = (x, n = 0) => { const s = Math.sign(x), r = Number(Math.round(Number(Math.abs(x) + 'e' + n)) + 'e' + -n); return Number.isNaN(r) ? x : s * r; };
const MONTHS = 'January February March April May June July August September October November December'.split(' ');
const DAYS = 'Sunday Monday Tuesday Wednesday Thursday Friday Saturday'.split(' ');
const UNITS = { SECOND: 1e3, MINUTE: 6e4, HOUR: 36e5 };
/** 複合單位，例如 INTERVAL '1:30' HOUR_MINUTE */
const PAIRS = { MINUTE_SECOND: ['MINUTE', 'SECOND'], HOUR_SECOND: ['HOUR', 'MINUTE', 'SECOND'], HOUR_MINUTE: ['HOUR', 'MINUTE'], DAY_SECOND: ['DAY', 'HOUR', 'MINUTE', 'SECOND'], DAY_MINUTE: ['DAY', 'HOUR', 'MINUTE'], DAY_HOUR: ['DAY', 'HOUR'], YEAR_MONTH: ['YEAR', 'MONTH'] };
const substr = (s, p, n) => { s = toStr(s); p = Math.trunc(toNum(p)); if (!p) return ''; const i = p > 0 ? p - 1 : s.length + p; return i < 0 ? '' : s.substr(i, n === undefined ? undefined : Math.max(0, toNum(n))); };

// 任一參數為 NULL 時回傳 NULL；NULL_OK 內的函式自行處理
const NULL_OK = new Set(['IFNULL', 'COALESCE', 'NULLIF', 'IF', 'CONCAT_WS', 'ISNULL', 'ELT', 'FIELD', 'QUOTE', 'CHAR', 'ANY_VALUE', 'JSON_OBJECT', 'JSON_ARRAY', 'JSON_SET', 'JSON_INSERT', 'JSON_REPLACE', 'JSON_ARRAY_APPEND', 'JSON_TYPE']);
const FN = {
  CONCAT: (...a) => a.map(toStr).join(''),
  CONCAT_WS: (s, ...a) => isNil(s) ? null : a.filter(x => !isNil(x)).map(toStr).join(toStr(s)),
  LOWER: s => toStr(s).toLowerCase(), LCASE: s => toStr(s).toLowerCase(),
  UPPER: s => toStr(s).toUpperCase(), UCASE: s => toStr(s).toUpperCase(),
  LENGTH: s => bytes(s).length, OCTET_LENGTH: s => bytes(s).length, BIT_LENGTH: s => bytes(s).length * 8, CHARACTER_LENGTH: s => [...toStr(s)].length,
  CHAR_LENGTH: s => [...toStr(s)].length,
  SUBSTRING: substr, SUBSTR: substr, MID: substr,
  LEFT: (s, n) => toStr(s).slice(0, Math.max(0, toNum(n))),
  RIGHT: (s, n) => { n = toNum(n); return n > 0 ? toStr(s).slice(-n) : ''; },
  TRIM: (s, x = ' ', side = 'BOTH') => {
    s = toStr(s); x = toStr(x); if (!x) return s;
    if (side !== 'TRAILING') while (s.startsWith(x)) s = s.slice(x.length);
    if (side !== 'LEADING') while (s.endsWith(x)) s = s.slice(0, -x.length);
    return s;
  }, LTRIM: s => toStr(s).replace(/^ +/, ''), RTRIM: s => toStr(s).replace(/ +$/, ''),
  REPLACE: (s, a, b) => toStr(a) === '' ? toStr(s) : toStr(s).split(toStr(a)).join(toStr(b)),
  REVERSE: s => [...toStr(s)].reverse().join(''),
  REPEAT: (s, n) => toStr(s).repeat(Math.max(0, toNum(n))),
  INSTR: (s, x) => toStr(s).toLowerCase().indexOf(toStr(x).toLowerCase()) + 1,
  LOCATE: (x, s, p = 1) => toNum(p) < 1 ? 0 : toStr(s).toLowerCase().indexOf(toStr(x).toLowerCase(), toNum(p) - 1) + 1,
  SUBSTRING_INDEX: (s, d, n) => { const a = toStr(s).split(toStr(d)); n = toNum(n); return toStr(d) === '' || !n ? '' : (n > 0 ? a.slice(0, n) : a.slice(n)).join(toStr(d)); },
  FIND_IN_SET: (x, s) => toStr(s) === '' ? 0 : toStr(s).split(',').indexOf(toStr(x)) + 1,
  FIELD: (x, ...a) => isNil(x) ? 0 : a.findIndex(y => cmp(x, y) === 0) + 1, ELT: (n, ...a) => isNil(n) ? null : a[toNum(n) - 1] ?? null,
  FORMAT: (x, n) => { n = Math.min(20, Math.max(0, toNum(n))); return roundTo(toNum(x), n).toLocaleString('en-US', { minimumFractionDigits: n, maximumFractionDigits: n }); },
  SPACE: n => ' '.repeat(Math.max(0, toNum(n))), STRCMP: (a, b) => Math.sign(cmp(toStr(a), toStr(b))), QUOTE: s => isNil(s) ? 'NULL' : "'" + toStr(s).replace(/[\\']/g, '\\$&') + "'",
  INSERT: (s, p, n, x) => { s = toStr(s); p = toNum(p); n = toNum(n); return p < 1 || p > s.length ? s : s.slice(0, p - 1) + toStr(x) + (n < 0 ? '' : s.slice(p - 1 + n)); },
  ASCII: s => bytes(s)[0] ?? 0, ORD: s => bytes([...toStr(s)][0] ?? '').reduce((n, b) => n * 256 + b, 0), CHAR: (...a) => new TextDecoder().decode(new Uint8Array(a.filter(x => !isNil(x)).flatMap(x => [...bytes(hexBuf(Math.trunc(toNum(x)).toString(16)))]))),
  HEX: x => typeof x === 'number' ? big(x).toString(16).toUpperCase() : hexOf(bytes(x)), UNHEX: s => /^([0-9a-f]*)$/i.test(toStr(s)) ? hexBuf(toStr(s)) : null,
  BIN: x => big(x).toString(2), OCT: x => big(x).toString(8), CONV: (s, a, b) => conv(s, a, b), BIT_COUNT: x => big(x).toString(2).replace(/0/g, '').length,
  TO_BASE64: s => btoa(String.fromCharCode(...bytes(s))), FROM_BASE64: s => { try { return Uint8Array.from(atob(toStr(s).replace(/\s/g, '')), c => c.charCodeAt(0)).buffer; } catch { return null; } },
  MD5: s => md5(bytes(s)), SHA1: s => sha1(bytes(s)), SHA: s => sha1(bytes(s)), SHA2: (s, n) => [0, 256].includes(toNum(n)) ? sha256(bytes(s)) : unsupported($t`SHA2 只支援 256 位元`), CRC32: s => crc32(bytes(s)),
  SOUNDEX: s => { const l = toStr(s).toUpperCase().replace(/[^A-Z]/g, ''); if (!l) return ''; const code = c => '01230120022455012623010202'[c.charCodeAt(0) - 65]; let out = l[0], last = code(l[0]); for (const c of l.slice(1)) { const d = code(c); if (d !== '0') { if (d !== last) out += d; last = d; } else if (!'HW'.includes(c)) last = d; } return out.padEnd(4, '0'); },
  REGEXP_LIKE: (s, p, f = '') => +reAll(s, p, toStr(f)).test(toStr(s)),
  REGEXP_REPLACE: (s, p, x, at = 1, nth = 0, f = '') => { s = toStr(s); let n = 0; const i = toNum(at) - 1; return s.slice(0, i) + s.slice(i).replace(reAll(s, p, toStr(f)), (m, ...a) => { n++; const g = a.slice(0, a.findIndex(v => typeof v === 'number')); return !toNum(nth) || n === toNum(nth) ? toStr(x).replace(/\\(.)|\$(\d)/g, (_, e, k) => e ?? (k === '0' ? m : g[k - 1] ?? '')) : m; }); },
  REGEXP_SUBSTR: (s, p, at = 1, nth = 1, f = '') => [...toStr(s).slice(toNum(at) - 1).matchAll(reAll(s, p, toStr(f)))][toNum(nth) - 1]?.[0] ?? null,
  REGEXP_INSTR: (s, p, at = 1, nth = 1, end = 0, f = '') => { const m = [...toStr(s).slice(toNum(at) - 1).matchAll(reAll(s, p, toStr(f)))][toNum(nth) - 1]; return m ? m.index + toNum(at) + (toNum(end) ? m[0].length : 0) : 0; },
  ANY_VALUE: v => v,
  LPAD: (s, n, p) => toStr(s).slice(0, n).padStart(n, toStr(p)), RPAD: (s, n, p) => toStr(s).slice(0, n).padEnd(n, toStr(p)),
  ABS: x => Math.abs(toNum(x)), SIGN: x => Math.sign(toNum(x)), ROUND: (x, n) => roundTo(toNum(x), n === undefined ? 0 : toNum(n)),
  FLOOR: x => Math.floor(toNum(x)), CEIL: x => Math.ceil(toNum(x)), CEILING: x => Math.ceil(toNum(x)),
  TRUNCATE: (x, n) => Math.trunc(toNum(x) * 10 ** n) / 10 ** n,
  MOD: (a, b) => toNum(b) === 0 ? null : toNum(a) % toNum(b),
  POW: (a, b) => toNum(a) ** toNum(b), POWER: (a, b) => toNum(a) ** toNum(b),
  SQRT: x => toNum(x) < 0 ? null : Math.sqrt(toNum(x)), RAND: (...s) => { if (!s.length) return Math.random(); const x = Math.sin(toNum(s[0]) + 1) * 10000; return x - Math.floor(x); },
  EXP: x => Math.exp(toNum(x)), PI: () => Math.PI, LN: x => toNum(x) > 0 ? Math.log(toNum(x)) : null, LOG2: x => toNum(x) > 0 ? Math.log2(toNum(x)) : null, LOG10: x => toNum(x) > 0 ? Math.log10(toNum(x)) : null,
  LOG: (b, ...x) => { b = toNum(b); if (!x.length) return b > 0 ? Math.log(b) : null; const y = toNum(x[0]); return b > 0 && b !== 1 && y > 0 ? Math.log(y) / Math.log(b) : null; },
  SIN: x => Math.sin(toNum(x)), COS: x => Math.cos(toNum(x)), TAN: x => Math.tan(toNum(x)), COT: x => 1 / Math.tan(toNum(x)), ASIN: x => { const v = Math.asin(toNum(x)); return Number.isNaN(v) ? null : v; }, ACOS: x => { const v = Math.acos(toNum(x)); return Number.isNaN(v) ? null : v; },
  ATAN: (y, x = 1) => x === 1 ? Math.atan(toNum(y)) : Math.atan2(toNum(y), toNum(x)), ATAN2: (y, x) => Math.atan2(toNum(y), toNum(x)), RADIANS: x => toNum(x) * Math.PI / 180, DEGREES: x => toNum(x) * 180 / Math.PI,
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
    if (PAIRS[unit]) { // '1:30' 由右邊對齊單位
      const neg = /^\s*-/.test(toStr(n)), a = toStr(n).match(/\d+/g) || [], u = PAIRS[unit]; let x = v;
      a.reverse().forEach((k, i) => { if (u[u.length - 1 - i]) x = FN.DATE_ADD(x, neg ? -k : +k, u[u.length - 1 - i]); }); return x;
    }
    d = new Date(d); n = toNum(n);
    if (UNITS[unit]) d = new Date(d.getTime() + n * UNITS[unit]);
    else if (unit === 'DAY' || unit === 'WEEK') d.setDate(d.getDate() + n * (unit === 'WEEK' ? 7 : 1));
    else if (unit === 'MONTH' || unit === 'QUARTER' || unit === 'YEAR') {
      const day = d.getDate();
      d.setDate(1); d.setMonth(d.getMonth() + roundTo(n) * { YEAR: 12, QUARTER: 3, MONTH: 1 }[unit]);
      d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate())); // 1/31 + 1 個月 = 2 月底
    } else unsupported($t`不支援的 INTERVAL 單位 ${unit}`);
    return typeof v === 'string' && D10.test(v) && !UNITS[unit] ? fmtDate(d) : fmtDT(d);
  },
  DATE_FORMAT: (v, f) => {
    const d = toDate(v); if (!d) return null;
    const h12 = d.getHours() % 12 || 12;
    const m = { Y: d.getFullYear(), y: p2(d.getFullYear() % 100), m: p2(d.getMonth() + 1), c: d.getMonth() + 1, d: p2(d.getDate()), e: d.getDate(), H: p2(d.getHours()), k: d.getHours(), h: p2(h12), l: h12, i: p2(d.getMinutes()), s: p2(d.getSeconds()), S: p2(d.getSeconds()), p: d.getHours() < 12 ? 'AM' : 'PM', M: MONTHS[d.getMonth()], b: MONTHS[d.getMonth()].slice(0, 3), W: DAYS[d.getDay()], a: DAYS[d.getDay()].slice(0, 3), T: fmtTime(d), r: `${p2(h12)}:${p2(d.getMinutes())}:${p2(d.getSeconds())} ${d.getHours() < 12 ? 'AM' : 'PM'}`, I: p2(h12), f: '000000', j: String(FN.DAYOFYEAR(d)).padStart(3, '0'), w: d.getDay(), U: p2(weekOf(d, 0)[1]), u: p2(weekOf(d, 1)[1]), V: p2(weekOf(d, 2)[1]), v: p2(weekOf(d, 3)[1]), X: weekOf(d, 2)[0], x: weekOf(d, 3)[0], D: d.getDate() + (Math.floor(d.getDate() / 10) === 1 ? 'th' : { 1: 'st', 2: 'nd', 3: 'rd' }[d.getDate() % 10] || 'th') };
    return toStr(f).replace(/%(.)/g, (_, c) => m[c] ?? c);
  },
  SYSDATE: () => fmtDT(new Date()), LOCALTIME: () => fmtDT(new Date()), LOCALTIMESTAMP: () => fmtDT(new Date()), CURRENT_TIMESTAMP: () => fmtDT(new Date()), CURRENT_DATE: () => fmtDate(new Date()), CURRENT_TIME: () => fmtTime(new Date()),
  UTC_TIMESTAMP: () => new Date().toISOString().slice(0, 19).replace('T', ' '), UTC_DATE: () => new Date().toISOString().slice(0, 10), UTC_TIME: () => new Date().toISOString().slice(11, 19),
  DATE_SUB: (v, n, unit) => FN.DATE_ADD(v, PAIRS[unit] ? (/^\s*-/.test(toStr(n)) ? toStr(n).replace('-', '') : '-' + toStr(n).trim()) : -toNum(n), unit),
  TIMESTAMPADD: (unit, n, v) => FN.DATE_ADD(v, n, unit),
  TIMESTAMPDIFF: (unit, a, b) => {
    a = toDate(a); b = toDate(b); if (!a || !b) return null;
    const ms = { ...UNITS, DAY: 864e5, WEEK: 6048e5 }[unit], wall = d => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds());
    if (ms) return Math.trunc((wall(b) - wall(a)) / ms) + 0;
    const sign = b < a ? -1 : 1, [x, y] = b < a ? [b, a] : [a, b], rest = d => d.getDate() * 864e5 + d.getHours() * 36e5 + d.getMinutes() * 6e4 + d.getSeconds() * 1e3;
    const m = (y.getFullYear() - x.getFullYear()) * 12 + y.getMonth() - x.getMonth() - (rest(y) < rest(x) ? 1 : 0);
    return sign * Math.floor(m / { MONTH: 1, QUARTER: 3, YEAR: 12 }[unit]) + 0;
  },
  TIMESTAMP: (v, t) => { const d = toDate(v); return !d ? null : t === undefined ? fmtDT(d) : FN.DATE_ADD(fmtDT(d), secs(t), 'SECOND'); },
  EXTRACT: (unit, v) => { const d = toDate(v) || toDate('2000-01-01 ' + toStr(v)); if (!d) return null; const one = u => ({ YEAR: d.getFullYear(), QUARTER: Math.floor(d.getMonth() / 3) + 1, MONTH: d.getMonth() + 1, WEEK: weekOf(d, 0)[1], DAY: d.getDate(), HOUR: d.getHours(), MINUTE: d.getMinutes(), SECOND: d.getSeconds() })[u]; return PAIRS[unit] ? PAIRS[unit].reduce((n, u) => n * 100 + one(u), 0) : one(unit); },
  STR_TO_DATE: (s, f) => parseDate(s, f), LAST_DAY: datePart(d => fmtDate(new Date(d.getFullYear(), d.getMonth() + 1, 0))),
  WEEK: (v, m = 0) => { const d = toDate(v); return d ? weekOf(d, toNum(m))[1] : null; }, WEEKOFYEAR: datePart(d => weekOf(d, 3)[1]), YEARWEEK: (v, m = 0) => { const d = toDate(v); if (!d) return null; const [y, w] = weekOf(d, toNum(m), true); return y * 100 + w; },
  WEEKDAY: datePart(d => (d.getDay() + 6) % 7), QUARTER: datePart(d => Math.floor(d.getMonth() / 3) + 1), DAYOFYEAR: datePart(d => dayNo(d) - dayNo(new Date(d.getFullYear(), 0, 1)) + 1),
  DAYNAME: datePart(d => DAYS[d.getDay()]), MONTHNAME: datePart(d => MONTHS[d.getMonth()]), TO_DAYS: datePart(dayNo), FROM_DAYS: n => new Date((toNum(n) - 719528) * 864e5).toISOString().slice(0, 10),
  MAKEDATE: (y, n) => toNum(n) < 1 ? null : fmtDate(new Date(toNum(y), 0, toNum(n))), MAKETIME: (h, m, s) => toNum(m) > 59 || toNum(s) > 59 ? null : hms((toNum(h) < 0 ? -1 : 1) * (Math.abs(toNum(h)) * 3600 + toNum(m) * 60 + toNum(s))),
  SEC_TO_TIME: s => hms(toNum(s)), TIME_TO_SEC: v => secs(v), TIMEDIFF: (a, b) => { const x = toDate(a), y = toDate(b); if (x && y) return hms((x - y) / 1000); const s = secs(a), t = secs(b); return s === null || t === null ? null : hms(s - t); },
  ADDTIME: (v, t) => { const n = secs(t); if (n === null) return null; return toDate(v) ? FN.DATE_ADD(fmtDT(toDate(v)), n, 'SECOND') : secs(v) === null ? null : hms(secs(v) + n); }, SUBTIME: (v, t) => { const n = secs(t); if (n === null) return null; return toDate(v) ? FN.DATE_ADD(fmtDT(toDate(v)), -n, 'SECOND') : secs(v) === null ? null : hms(secs(v) - n); },
  TIME_FORMAT: (v, f) => { const n = secs(v); return n === null ? null : FN.DATE_FORMAT(`2000-01-01 ${hms(n % 86400)}`, f); },
  UNIX_TIMESTAMP: v => { const d = v === undefined ? new Date() : toDate(v); return d ? Math.floor(d / 1000) : null; },
  FROM_UNIXTIME: n => fmtDT(new Date(toNum(n) * 1000)),
  JSON_EXTRACT: (v, p, ...more) => { if (!more.length) return jsonPath(v, p); const m = [p, ...more].flatMap(x => jsonFind(jdoc(v), jsonSteps(x))); return m.length ? m : null; }, JSON_UNQUOTE: v => typeof v === 'boolean' ? String(v) : toStr(v),
  JSON_LENGTH: (v, p = '$') => { v = jsonPath(v, p); if (v === null) return null; return Array.isArray(v) ? v.length : typeof v === 'object' ? Object.keys(v).length : 1; },
  JSON_OBJECT: (...a) => { if (a.length % 2) fail('ER_WRONG_PARAMCOUNT_TO_NATIVE_FCT', $t`函式 ${'JSON_OBJECT'} 的參數數量不正確`); const o = {}; for (let i = 0; i < a.length; i += 2) o[isNil(a[i]) ? fail('ER_JSON_DOCUMENT_NULL_KEY', $t`JSON 的鍵不可為 NULL`) : toStr(a[i])] = a[i + 1] ?? null; return o; },
  JSON_ARRAY: (...a) => a.map(x => x ?? null),
  JSON_SET: (d, ...a) => isNil(d) ? null : jsonEdit(d, 'SET', a), JSON_INSERT: (d, ...a) => isNil(d) ? null : jsonEdit(d, 'INSERT', a), JSON_REPLACE: (d, ...a) => isNil(d) ? null : jsonEdit(d, 'REPLACE', a), JSON_REMOVE: (d, ...a) => jsonEdit(d, 'REMOVE', a), JSON_ARRAY_APPEND: (d, ...a) => isNil(d) ? null : jsonEdit(d, 'APPEND', a),
  JSON_CONTAINS: (t, c, p = '$') => { const m = jsonFind(jdoc(t), jsonSteps(p)); return m.length ? +jsonHas(m[0], jdoc(c)) : null; },
  JSON_CONTAINS_PATH: (d, one, ...p) => { d = jdoc(d); const f = x => jsonFind(d, jsonSteps(x)).length > 0; return +(toStr(one).toLowerCase() === 'all' ? p.every(f) : p.some(f)); },
  JSON_OVERLAPS: (a, b) => { a = jdoc(a); b = jdoc(b); return +(isPlain(a) && isPlain(b) ? Object.keys(a).some(k => Object.hasOwn(b, k) && jsonHas(a[k], b[k]) && jsonHas(b[k], a[k])) : [].concat(a).some(x => [].concat(b).some(y => jsonHas(x, y) && jsonHas(y, x)))); },
  JSON_KEYS: (v, p = '$') => { const o = jsonPath(v, p); return isPlain(o) ? Object.keys(o) : null; }, JSON_TYPE: v => isNil(v) ? null : jsonType(jdoc(v)), JSON_VALID: v => { if (typeof v !== 'string') return +(typeof v === 'object'); try { JSON.parse(v); return 1; } catch { return 0; } },
  JSON_VALUE: (v, p) => { const x = jsonPath(v, p); return isNil(x) ? null : typeof x === 'boolean' ? String(x) : toStr(x); }, JSON_QUOTE: v => JSON.stringify(toStr(v)), JSON_DEPTH: v => jsonDepth(jdoc(v)), JSON_PRETTY: v => JSON.stringify(jdoc(v), null, 2),
  JSON_MERGE_PATCH: (a, ...b) => b.reduce((x, y) => jsonPatch(x, jdoc(y)), jdoc(a)), JSON_MERGE_PRESERVE: (a, ...b) => b.reduce((x, y) => jsonMerge(x, jdoc(y)), jdoc(a)),
  JSON_SEARCH: (d, one, s) => { const re = likeRe(toStr(s), false, true), out = []; const go = (v, p) => { if (typeof v === 'string') { if (re.test(v)) out.push(p); } else if (Array.isArray(v)) v.forEach((x, i) => go(x, `${p}[${i}]`)); else if (isPlain(v)) for (const k in v) go(v[k], `${p}.${/^\w+$/.test(k) ? k : JSON.stringify(k)}`); }; go(jdoc(d), '$'); return !out.length ? null : toStr(one).toLowerCase() === 'one' || out.length === 1 ? out[0] : out; },
  POINT: (x, y) => ({ x: toNum(x), y: toNum(y) }), ST_X: v => point(v).x, ST_Y: v => point(v).y, ST_LONGITUDE: v => point(v).x, ST_LATITUDE: v => point(v).y, ST_ASTEXT: v => { const q = point(v); return `POINT(${q.x} ${q.y})`; }, ST_GEOMFROMTEXT: v => point(v), ST_POINTFROMTEXT: v => point(v),
  ST_DISTANCE: (a, b) => { a = point(a); b = point(b); return Math.hypot(a.x - b.x, a.y - b.y); },
  ST_DISTANCE_SPHERE: (a, b, R = 6370986) => { a = point(a); b = point(b); const k = Math.PI / 180, s = Math.sin((b.y - a.y) * k / 2) ** 2 + Math.cos(a.y * k) * Math.cos(b.y * k) * Math.sin((b.x - a.x) * k / 2) ** 2; return 2 * toNum(R) * Math.asin(Math.sqrt(s)); },
  CAST: (v, t, a = null) => {
    if (t === 'UNSIGNED') return unbig(big(Math.trunc(toNum(v)) > 2 ** 53 ? v : Math.trunc(toNum(v))));
    if (t === 'SIGNED' || INT.has(t)) return Math.trunc(toNum(v));
    if (/^(DEC|NUM)/.test(t)) return roundTo(toNum(v), a?.[1] || 0);
    if (REAL.has(t)) return toNum(v);
    if (t === 'TIME') { const s = secs(v); return s === null ? null : hms(s); }
    if (t === 'CHAR' && a) return toStr(v).slice(0, a[0]);
    if (t === 'BINARY') return toStr(v);
    if (t === 'DATE') return FN.DATE(v);
    if (t === 'DATETIME') { const d = toDate(v); return d ? fmtDT(d) : null; }
    if (t === 'JSON') { try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { fail('ER_INVALID_JSON_TEXT', $t`無效的 JSON 文字`); } }
    return toStr(v);
  },
  UUID: () => global.crypto?.randomUUID?.() ?? 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => (Math.random() * 16 | 0).toString(16)),
  BINARY: v => toStr(v),
  VERSION: () => 'idb-sql 1.0',
};

/** 需要連線資訊的函式：以 (連線, 資料庫) 呼叫 */
const INFO = {
  DATABASE: (c, db) => db ?? null, SCHEMA: (c, db) => db ?? null, LAST_INSERT_ID: c => c?.s.lastId ?? 0, ROW_COUNT: c => c?.s.rowCount ?? -1, FOUND_ROWS: c => c?.s.found ?? 0,
  CONNECTION_ID: c => c?.s.id ?? 0, USER: () => 'local@browser', CURRENT_USER: () => 'local@browser', SESSION_USER: () => 'local@browser',
};
/** 各整數型別的位元數 */
const BITS = { TINYINT: 8, BOOL: 8, BOOLEAN: 8, SMALLINT: 16, MEDIUMINT: 24, INT: 32, INTEGER: 32 };

/** 依欄位型別轉換寫入值；不合法就拋錯（等同 MySQL strict mode） */
function coerce(c, v) {
  if (isNil(v)) return null;
  const bad = () => fail('ER_TRUNCATED_WRONG_VALUE_FOR_FIELD', $t`欄位 '${c.name}'（${c.type}）的值不正確：'${toStr(v).slice(0, 60)}'`);
  if (INT.has(c.type) || REAL.has(c.type)) {
    let n = typeof v === 'boolean' ? +v : typeof v === 'string' ? strictNum(v) : typeof v === 'number' || typeof v === 'bigint' ? Number(v) : isBuf(v) ? toNum(v) : NaN;
    if (!Number.isFinite(n)) bad();
    if (c.unsigned && n < 0) fail('ER_WARN_DATA_OUT_OF_RANGE', $t`欄位 '${c.name}' 是 UNSIGNED，不可為負數`);
    const range = () => fail('ER_WARN_DATA_OUT_OF_RANGE', $t`欄位 '${c.name}'（${typeText(c)}）的值超出範圍：'${toStr(v).slice(0, 60)}'`);
    if (INT.has(c.type)) {
      n = roundTo(n); const b = BITS[c.type];
      if (b && (n < (c.unsigned ? 0 : -(2 ** (b - 1))) || n >= 2 ** (c.unsigned ? b : b - 1))) range();
      if (c.type === 'BIT' && (n < 0 || n >= 2 ** (c.args?.[0] || 1))) range();
      if (c.type === 'YEAR') { if (n > 0 && n < 100) n += n < 70 ? 2000 : 1900; if (n && (n < 1901 || n > 2155)) range(); }
      if (!Number.isSafeInteger(n)) fail('ER_WARN_DATA_OUT_OF_RANGE', $t`欄位 '${c.name}' 的整數超過 ±(2^53 − 1)，JavaScript 無法精確保存；請改用 VARCHAR`);
      return n;
    }
    if (!/^(DEC|NUM)/.test(c.type) || !c.args) return n;
    n = roundTo(n, c.args[1] || 0); if (Math.abs(n) >= 10 ** (c.args[0] - (c.args[1] || 0))) range();
    return n;
  }
  if (TEXT.has(c.type)) {
    const s = toStr(v);
    if (c.type === 'ENUM') { if (c.args && !c.args.includes(s)) bad(); }
    else if (c.type === 'SET') { const a = s === '' ? [] : s.split(','); if (!c.args) return s; if (a.some(x => !c.args.includes(x))) bad(); return c.args.filter(x => a.includes(x)).join(','); }
    else if (c.args && /CHAR$/.test(c.type) && [...s].length > c.args[0]) fail('ER_DATA_TOO_LONG', $t`欄位 '${c.name}' 的資料過長（上限 ${c.args[0]} 字元）`);
    return s;
  }
  if (c.type === 'TIME') {
    if (isDate(v)) return fmtTime(v);
    const m = /^(-?\d{1,3}):([0-5]\d)(?::([0-5]\d))?$/.exec(toStr(v).trim());
    return m ? `${m[1].padStart(2, '0')}:${m[2]}:${m[3] || '00'}` : bad();
  }
  if (TIME.has(c.type)) { const d = toDate(v); return d ? (c.type === 'DATE' ? fmtDate(d) : fmtDT(d)) : bad(); }
  if (c.type === 'POINT') return toPoint(v) || bad();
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

/** 運算式的定序：true 不分大小寫、false 區分大小寫、undefined 未指定 */
function collOf(n, scope) {
  if (n.t === 'collate') return n.coll.endsWith('_ci');
  if (n.t === 'fn' && n.name === 'BINARY') return false;
  if (n.t !== 'col') return undefined;
  const { i, path, depth = 0 } = resolve(n, scope); let s = scope; for (let d = depth; d; d--) s = s.parent;
  const coll = path?.length === 1 && s.tables[i].cols?.find(c => c.name === path[0])?.coll;
  return coll ? coll.endsWith('_ci') : undefined;
}
const isCi = (n, scope) => collOf(n, scope) ?? !!scope.conn?.ci;
/** 比較兩個運算式時是否不分大小寫 */
function pairCi(a, b, scope) { const x = collOf(a, scope), y = collOf(b, scope); return x === false || y === false ? false : x || y || !!scope.conn?.ci; }
/** 排序、分組用的值：不分大小寫時先轉成小寫 */
const keyed = (n, f, scope) => isCi(n, scope) ? c => fold(f(c)) : f;
/** 與欄位寫法無關的比較鍵；at 將欄位節點轉成文字 */
const exprKey = (n, at) => JSON.stringify(mapAst(n, x => x.t === 'col' ? { c: at(x) } : undefined));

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
  if (q.length > 1) { const i = ts.findIndex(t => t.db === q[0] && t.name === q[1] && t.alias === q[1]); if (i >= 0) return colIn(ts[i], i, path.slice(2)) || fail('ER_BAD_FIELD_ERROR', $t`未知的欄位 '${full}'`); }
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
      if (typeof node.at === 'number') return c => { const n = scope.newval[node.at]; return n === undefined ? null : c.nv[n] ?? null; };
      const { path } = resolve({ q: [], n: node.n }, scope);
      return c => c.nv[path?.[0] ?? node.n] ?? null;
    }
    case 'default': fail('ER_NOT_SUPPORTED_YET', $t`DEFAULT 只能直接作為欄位的值`);
    case 'un': {
      const a = C(node.a);
      if (node.op === '-') return c => { const v = a(c); return isNil(v) ? null : 0 - toNum(v); };
      if (node.op === '~') return c => { const v = a(c); return isNil(v) ? null : unbig(BigInt.asUintN(64, ~big(v))); };
      return c => { const v = truth(a(c)); return v === null ? null : +!v; };
    }
    case 'is': {
      const a = C(node.a), { what, not } = node;
      return c => { const v = a(c); return +((what === null ? isNil(v) : truth(v) === what) !== not); };
    }
    case 'bin': return compileBin(node, scope);
    case 'in': {
      if (!node.list) unsupported($t`此處不支援子查詢`);
      const a = C(node.a), test = tester(node, scope), list = node.list.map(C);
      if (node.a.t === 'row' || node.rel) return c => test(a(c), list, c);
      return c => { const v = a(c); return isNil(v) ? null : test(v, list, c); };
    }
    case 'subq': { // 相關子查詢：每一列各執行一次
      const { kind, run } = node, vals = c => oneCol(run(c));
      if (kind === 'exists') return c => +(run(c).matrix.length > 0);
      if (kind === 'scalar') return c => oneRow(vals(c));
      const a = C(node.a), test = tester(node, scope);
      if (node.a.t === 'row' || node.rel) return c => test(a(c), (node.a.t === 'row' ? rowsOf(run(c), node.a.list.length) : vals(c)).map(y => () => y), c);
      return c => { const x = vals(c), v = a(c); return !x.length ? +node.not : isNil(v) ? null : test(v, x.map(y => () => y), c); };
    }
    case 'row': { const list = node.list.map(C); return c => list.map(f => f(c)); }
    case 'collate': return C(node.a);
    case 'uvar': return () => scope.conn?.s.vars.get(node.n) ?? null;
    case 'assign': { const e = C(node.e); return c => { const v = e(c) ?? null; scope.conn?.s.vars.set(node.n, v); return v; }; }
    case 'sysvar': return () => scope.conn ? scope.conn.sysvar(node.n) : null;
    case 'gcol': { const f = C(node.x); return c => c.roll !== undefined && node.i >= c.roll ? null : f(c); }
    case 'grouping': return c => node.list.reduce((n, i) => n * 2 + +(c.roll !== undefined && i >= c.roll), 0);
    case 'match': { const cols = node.cols.map(C), q = C(node.q); return c => { const x = q(c); return isNil(x) ? 0 : ftScore(cols.map(f => f(c)).filter(v => !isNil(v)).map(toStr).join('\n'), toStr(x), node.bool); }; }
    case 'udf': return compileUdf(node, scope);
    case 'win': {
      if (!scope.wins) fail('ER_WINDOW_INVALID_WINDOW_FUNC_USE', $t`視窗函式 ${node.name} 只能用在 SELECT 清單與 ORDER BY`);
      let i = scope.wins.findIndex(w => w.node === node);
      if (i < 0) { i = scope.wins.push({ node }) - 1; scope.wins[i].f = compileWin(node, scope); }
      return c => c.w[i];
    }
    case 'like': {
      const a = C(node.a), b = C(node.b), { re, not, esc } = node, cs = [node.a, node.b].some(x => collOf(x, scope) === false);
      if (esc) return c => { const x = a(c), y = b(c); return isNil(x) || isNil(y) ? null : +(likeRe(esc === '\\' ? toStr(y) : toStr(y).replace(/\\/g, '\\\\').replaceAll(esc, '\\'), false, cs).test(toStr(x)) !== not); };
      return c => { const x = a(c), y = b(c); return isNil(x) || isNil(y) ? null : +(likeRe(toStr(y), re, cs).test(toStr(x)) !== not); };
    }
    case 'case': {
      const w = node.whens.map(([x, y]) => [C(x), C(y)]), e = C(node.els);
      return c => { for (const [x, y] of w) if (truth(x(c))) return y(c); return e(c); };
    }
    case 'fn': {
      if (Object.hasOwn(INFO, node.name)) {
        if (node.name === 'LAST_INSERT_ID' && node.args.length) { const e = C(node.args[0]); return c => { const v = toNum(e(c)); if (scope.conn) scope.conn.s.lastId = v; return v; }; }
        return () => INFO[node.name](scope.conn, scope.db);
      }
      if (node.name === 'GROUPING') fail('ER_WRONG_USAGE', $t`GROUPING() 只能搭配 WITH ROLLUP 使用`);
      if (WINFN.has(node.name)) fail('ER_PARSE_ERROR', $t`${node.name}() 之後必須有 OVER (...)`);
      const f = FN[node.name], args = node.args.map(C), nullOk = NULL_OK.has(node.name);
      if (f.length > args.length && !['SUBSTRING', 'SUBSTR', 'MID', 'ROUND', 'UNIX_TIMESTAMP', 'TIMESTAMP'].includes(node.name)) fail('ER_WRONG_PARAMCOUNT_TO_NATIVE_FCT', $t`函式 ${node.name} 的參數數量不正確`);
      return c => { const v = args.map(g => g(c)); return !nullOk && v.some(isNil) ? null : f(...v) ?? null; };
    }
    case 'agg': return compileAgg(node, scope);
    case 'sub': fail('ER_NOT_SUPPORTED_YET', $t`此處不支援子查詢`);
  }
  fail('ER_PARSE_ERROR', $t`無法處理的運算式`);
}
/** IN、ANY、ALL 的比較方式 */
function tester(node, scope) {
  const { a, not, rel } = node;
  if (a.t === 'row') return (v, list, c) => { // 三值邏輯：有 NULL 又沒有找到相符的列時為 NULL
    let sawNull = false;
    for (const f of list) {
      const y = f(c), r = v.map((x, i) => isNil(x) || isNil(y[i]) ? null : cmp(x, y[i]) === 0);
      if (r.every(Boolean)) return +!not;
      if (!r.includes(false)) sawNull = true;
    }
    return sawNull ? null : +not;
  };
  const ci = isCi(a, scope);
  if (rel) return (v, list, c) => {
    if (!list.length) return +rel.all;
    let sawNull = false;
    for (const f of list) { const x = f(c); if (isNil(x) || isNil(v)) sawNull = true; else if (REL[rel.op](cmp(v, x, ci)) !== rel.all) return +!rel.all; }
    return sawNull ? null : +rel.all;
  };
  return inTest(isKeyCol(a, scope), not, ci);
}
const REL = { '=': r => r === 0, '!=': r => r !== 0, '<': r => r < 0, '>': r => r > 0, '<=': r => r <= 0, '>=': r => r >= 0 };
const rowsOf = (r, n) => r.names.length === n ? r.matrix : fail('ER_OPERAND_COLUMNS', $t`整列比較兩邊的欄位數不同`);
const inTest = (strict, not, ci) => (v, list, c) => {
  let sawNull = false;
  for (const f of list) {
    const x = f(c);
    if (isNil(x)) sawNull = true;
    else if (strict ? keyEq(v, x) : cmp(v, x, ci) === 0) return +!not;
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
  const rel = REL[op], ci = (rel || op === '<=>') && pairCi(node.a, node.b, scope);
  if (rel) return c => { const x = a(c), y = b(c); return isNil(x) || isNil(y) ? null : +rel(cmp(x, y, ci)); };
  if (op === '<=>') return c => { const x = a(c), y = b(c); return +(isNil(x) || isNil(y) ? isNil(x) && isNil(y) : cmp(x, y, ci) === 0); };
  const bit = { '&': (x, y) => x & y, '|': (x, y) => x | y, '^': (x, y) => x ^ y, '<<': (x, y) => y > 63n ? 0n : BigInt.asUintN(64, x << y), '>>': (x, y) => x >> y }[op];
  if (bit) return c => { const x = a(c), y = b(c); return isNil(x) || isNil(y) ? null : unbig(bit(big(x), big(y))); };
  const ar = { '+': add, '-': (x, y) => add(x, -y), '*': mul, '/': (x, y) => y === 0 ? null : x / y, '%': (x, y) => y === 0 ? null : exact(x % y, Math.max(decs(x), decs(y))), DIV: (x, y) => y === 0 ? null : Math.trunc(x / y) }[op];
  return c => { const x = a(c), y = b(c); return isNil(x) || isNil(y) ? null : ar(toNum(x), toNum(y)); };
}

function compileAgg(node, scope) {
  if (!scope.agg) fail('ER_INVALID_GROUP_FUNC_USE', $t`此處不可使用彙總函式 ${node.name}`);
  const inner = { ...scope, agg: false, wins: null }, args = node.args.map(n => compile(n, inner));
  const ord = (node.order || []).map(o => ({ f: keyed(o.e, compile(o.e, inner), inner), desc: o.desc }));
  const vals = c => {
    let g = c.g;
    if (ord.length) g = sortBy(g.map(x => ({ x, s: ord.map(o => o.f(x)) })), ord).map(o => o.x);
    if (node.name.startsWith('JSON')) return g;
    let v = g.map(x => args.length === 1 ? args[0](x) : (t => t.some(isNil) ? null : node.name === 'COUNT' ? groupKey(t) : t.map(toStr).join(''))(args.map(f => f(x)))).filter(x => !isNil(x));
    if (node.distinct) { const s = new Set(), ci = args.length === 1 && isCi(node.args[0], inner); v = v.filter(x => { const k = groupKey([ci ? fold(x) : x]); return !s.has(k) && s.add(k); }); }
    return v;
  };
  if (node.name === 'JSON_ARRAYAGG') return c => { const g = vals(c); return g.length ? g.map(x => args[0](x) ?? null) : null; };
  if (node.name === 'JSON_OBJECTAGG') return c => { const g = vals(c); return g.length ? Object.fromEntries(g.map(x => [toStr(args[0](x) ?? fail('ER_JSON_DOCUMENT_NULL_KEY', $t`JSON 的鍵不可為 NULL`)), args[1](x) ?? null])) : null; };
  if (!args.length) return c => c.g.length;
  return c => aggOf(node.name, vals(c), node.sep);
}
const sortBy = (arr, ord) => arr.sort((p, q) => { for (let i = 0; i < ord.length; i++) { const r = sortCmp(p.s[i], q.s[i]); if (r) return ord[i].desc ? -r : r; } return 0; });

/** 對去掉 NULL 的值計算彙總結果 */
function aggOf(name, v, sep) {
  if (name === 'COUNT') return v.length;
  if (name.startsWith('BIT_')) return unbig(v.reduce((x, y) => name === 'BIT_AND' ? x & big(y) : name === 'BIT_OR' ? x | big(y) : x ^ big(y), name === 'BIT_AND' ? 2n ** 64n - 1n : 0n));
  if (!v.length) return null;
  const sum = () => v.reduce((s, x) => add(s, toNum(x)), 0);
  switch (name) {
    case 'SUM': return sum();
    case 'AVG': return sum() / v.length;
    case 'MIN': return v.reduce((x, y) => sortCmp(y, x) < 0 ? y : x);
    case 'MAX': return v.reduce((x, y) => sortCmp(y, x) > 0 ? y : x);
    case 'GROUP_CONCAT': return v.map(toStr).join(sep ?? ',');
  }
  const avg = v.reduce((s, x) => s + toNum(x), 0) / v.length, sq = v.reduce((s, x) => s + (toNum(x) - avg) ** 2, 0), samp = name.endsWith('_SAMP');
  if (samp && v.length < 2) return null;
  const r = sq / (v.length - samp); return name.startsWith('STD') ? Math.sqrt(r) : r;
}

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
  const part = w.part.map(e => keyed(e, C(e), inner)), ord = w.order.map(o => ({ f: keyed(o.e, C(o.e), inner), desc: o.desc }));
  const [min, max] = { NTILE: [1, 1], LAG: [1, 3], LEAD: [1, 3], FIRST_VALUE: [1, 1], LAST_VALUE: [1, 1], NTH_VALUE: [2, 2] }[name] || (AGGS.has(name) ? [name === 'COUNT' ? 0 : 1, 1] : [0, 0]);
  if (args.length < min || args.length > max) fail('ER_WRONG_PARAMCOUNT_TO_NATIVE_FCT', $t`函式 ${name} 的參數數量不正確`);
  const count = (n, least) => { const v = evalConst(n); return Number.isInteger(v) && v >= least ? v : fail('ER_WRONG_ARGUMENTS', $t`${name} 的次數參數必須是不小於 ${least} 的整數`); };
  const num = name === 'NTILE' ? count(node.args[0], 1) : name === 'NTH_VALUE' ? count(node.args[1], 1) : /^(LAG|LEAD)$/.test(name) && node.args[1] ? count(node.args[1], 0) : 1;
  const fr = w.frame || { rows: false, lo: -Infinity, hi: 0 }, off = [fr.lo, fr.hi].some(b => typeof b === 'object');
  if (off && ord.length !== 1) fail('ER_WINDOW_RANGE_FRAME_ORDER_TYPE', $t`RANGE 加上數值範圍時，視窗必須恰好有一個 ORDER BY 欄位`);
  const quick = /^(COUNT|SUM|AVG|MIN|MAX)$/.test(name);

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
      /** RANGE n PRECEDING / FOLLOWING：二分搜尋第一個不在範圍內（after）或已在範圍內的列 */
      const edge = (i, b, after) => {
        const k = xs[i].s[0], sign = ord[0].desc ? -1 : 1; if (isNil(k)) return after ? to[i] : from[i];
        const t = b.unit ? FN.DATE_ADD(k, b.n * sign, b.unit) : add(toNum(k), b.n * sign); let a = 0, z = n;
        while (a < z) { const m = a + z >> 1, v = xs[m].s[0], r = isNil(v) ? -1 : cmp(v, t) * sign; if (isNil(v) ? sign > 0 : after ? r <= 0 : r < 0) a = m + 1; else z = m; }
        return a;
      };
      const lo = i => typeof fr.lo === 'object' ? edge(i, fr.lo, false) : Math.min(n, Math.max(0, fr.lo === -Infinity ? 0 : fr.rows ? i + fr.lo : from[i]));
      const hi = i => typeof fr.hi === 'object' ? edge(i, fr.hi, true) : Math.max(0, Math.min(n, fr.hi === Infinity ? n : fr.rows ? i + fr.hi + 1 : to[i]));
      if (AGGS.has(name) && !quick) {
        const vals = xs.map(x => arg(x.c) ?? null);
        for (let i = 0; i < n; i++) { const v = vals.slice(lo(i), hi(i)); put(i, name === 'JSON_ARRAYAGG' ? (v.length ? v : null) : aggOf(name, v.filter(x => x !== null))); }
        continue;
      }
      if (AGGS.has(name)) {
        const vals = xs.map(x => arg ? arg(x.c) : 1);
        let a = -1, b = 0, cnt = 0, sum = 0, best = null; // 起點不變時往後累加，否則重算
        for (let i = 0; i < n; i++) {
          const l = lo(i), h = hi(i);
          if (l !== a || h < b) { a = b = l; cnt = sum = 0; best = null; }
          for (; b < h; b++) {
            const v = vals[b]; if (isNil(v)) continue;
            cnt++;
            if (name === 'SUM' || name === 'AVG') sum = add(sum, toNum(v));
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

/** 走訪整個 AST（包含子查詢），f 回傳非 undefined 時取代該節點 */
function mapDeep(n, f) {
  if (Array.isArray(n)) return n.map(x => mapDeep(x, f));
  if (n instanceof Map) return new Map([...n].map(([k, v]) => [k, mapDeep(v, f)]));
  if (!isPlain(n)) return n;
  const r = f(n);
  if (r !== undefined) return r;
  if (n.t === 'lit') return n;
  const o = {};
  for (const k in n) o[k] = mapDeep(n[k], f);
  return o;
}

/* ───────────── 索引選擇 ───────────── */

/** 把常數轉成索引鍵；回傳 undefined 代表用索引會漏資料，必須全表掃描 */
function toKey(tbl, col, v, ci) {
  if (!tbl.cols) return typeof v === 'string' || (typeof v === 'number' && !Number.isNaN(v)) ? v : undefined;
  const c = tbl.cols.find(c => c.name === col);
  if (!c || c.type === 'ANY' || (TEXT.has(c.type) && (c.coll ? c.coll.endsWith('_ci') : ci))) return undefined;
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
  const isConst = n => !has(n, x => x.t === 'col' || x.t === 'agg' || x.t === 'newval' || x.t === 'sub' || x.t === 'subq' || x.t === 'win' || (x.t === 'fn' && (x.name === 'RAND' || x.name === 'UUID')) || x.t === 'udf' || x.t === 'assign' || (x.t === 'uvar' && scope.conn?.s.assigning) || x.t === 'match');
  const evalConst = n => compile(n, { ...EMPTY_SCOPE, conn: scope.conn, db: scope.db })({ r: [], k: [] });
  const fx = (tbl.cols || []).filter(c => c.hidden).map(c => [c.name, exprKey(new Parser(c.gen).expr(), x => x.n.toLowerCase())]); // 運算式索引
  const colOf = n => {
    if (n.t !== 'col') {
      if (!fx.length || isConst(n)) return null;
      const k = exprKey(n, x => { const r = resolve(x, scope); return !r.depth && r.i === ti && r.path ? r.path.join('.').toLowerCase() : null; });
      return fx.find(f => f[1] === k)?.[0] ?? null;
    } const r = resolve(n, scope); return r.depth || r.i !== ti ? null : r.path ? r.path.join('.') : '_key'; };
  const flip = { '<': '>', '>': '<', '<=': '>=', '>=': '<=', '=': '=' };
  for (const n of conjuncts(where)) {
    let col, op, vals;
    if (n.t === 'bin' && [n.a, n.b].some(x => x.t === 'collate' || x.t === 'row')) continue;
    if (n.t === 'bin' && flip[n.op]) {
      if ((col = colOf(n.a)) && isConst(n.b)) { op = n.op; vals = [evalConst(n.b)]; }
      else if ((col = colOf(n.b)) && isConst(n.a)) { op = flip[n.op]; vals = [evalConst(n.a)]; }
      else continue;
    } else if (n.t === 'in' && !n.not && !n.rel && n.a.t !== 'row' && n.list && (col = colOf(n.a)) && n.list.every(isConst)) { op = '='; vals = n.list.map(evalConst).filter(v => !isNil(v)); }
    else continue;
    if (col === '_key') {
      if (op !== '=') continue;
      try { at('_key').eq ??= dedupe(vals.map(v => (indexedDB.cmp(v, v), v))); } catch { /* 不是合法的鍵 */ }
      continue;
    }
    const keys = vals.map(v => isNil(v) ? undefined : toKey(tbl, col, v, scope.conn?.ci));
    if (keys.includes(undefined)) continue;
    const c = at(col);
    if (op === '=') c.eq ??= dedupe(keys);
    else if (op[0] === '>') { if (c.lo === undefined) { c.lo = keys[0]; c.loOpen = op === '>'; } }
    else if (c.hi === undefined) { c.hi = keys[0]; c.hiOpen = op === '<'; }
  }
  const only = ks => ks.map(k => IDBKeyRange.only(k));
  if (cond.get('_key')?.eq) return { type: 'const', key: 'PRIMARY', ranges: only(cond.get('_key').eq) };
  const srcs = [];
  const { hint } = tbl, may = k => !(hint?.only && !hint.only.includes(k)) && !hint?.not?.includes(k);
  if (tbl.keyPath !== null && may('PRIMARY')) srcs.push({ key: 'PRIMARY', kp: tbl.keyPath, unique: true });
  for (const x of tbl.indexes) if (!x.multiEntry && may(x.name)) srcs.push({ key: x.name, kp: x.keyPath, unique: x.unique });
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
  // Safari 中止建立後會留下版本 0 的空殼，不算存在
  return (await indexedDB.databases()).filter(d => d.version !== 0).map(d => d.name).filter(n => !n.startsWith(TMP)).sort();
}

const cleanCols = cols => cols.map(c => ({ ...c }));

/* ───────────── 鎖定 ─────────────
 * 以 Web Locks 協調同一來源的所有分頁；無法使用時（例如 file://）退回只在本頁有效的鎖。 */

const RETRY = { retry: true }; // 等待鎖定期間結構已改變，整個敘述重做
const LOCK_MS = 10000;
let webLocks = true;
const pageLocks = new Map();
function pageLock(key, mode) {
  if (!pageLocks.has(key)) pageLocks.set(key, { n: 0, ex: false, wait: [] });
  const L = pageLocks.get(key), ex = mode === 'exclusive', free = () => !L.ex && !(ex && L.n);
  const take = () => { L.n++; L.ex = ex; let on = true; return () => { if (!on) return; on = false; L.n--; L.ex = false; while (L.wait.length && L.wait[0].free()) L.wait.shift().go(); if (!L.n && !L.wait.length) pageLocks.delete(key); }; };
  if (!L.wait.length && free()) return Promise.resolve(take());
  return new Promise((ok, no) => {
    const w = { free, go: () => { clearTimeout(t); ok(take()); } }, t = setTimeout(() => { L.wait.splice(L.wait.indexOf(w), 1); no(lockTimeout(key)); }, LOCK_MS);
    L.wait.push(w);
  });
}
const lockTimeout = key => new SQLError('ER_LOCK_WAIT_TIMEOUT', $t`等待鎖定逾時：資料表 '${key.split('/').pop()}' 正被其他連線或分頁的交易使用`);
/** 取得鎖定，回傳釋放函式 */
function acquire(key, mode) {
  const L = webLocks && global.navigator?.locks;
  if (!L) return pageLock(key, mode);
  return new Promise((ok, no) => {
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), LOCK_MS);
    const other = e => { clearTimeout(t); if (e?.name === 'AbortError') return no(lockTimeout(key)); webLocks = false; pageLock(key, mode).then(ok, no); };
    try { L.request(key, { mode, signal: ac.signal }, () => { clearTimeout(t); return new Promise(done => ok(done)); }).catch(other); } catch (e) { other(e); }
  });
}

const TMP = '__idbsql_tmp_';
const INFO_DB = 'information_schema';
const progKey = (kind, name) => `\0${kind}:${name.toLowerCase()}`;
/** 會隱含提交交易的敘述 */
const DDL = new Set(['create', 'drop', 'alter', 'truncate', 'renametable', 'createdb', 'dropdb', 'alterdb', 'createview', 'createroutine', 'droproutine']);
let connId = 0;
const isDupErr = e => e?.name === 'ConstraintError';

/* ───────────── 連線 ───────────── */

class Connection {
  constructor(database) {
    this.database = database || null; this._hs = new Map(); this._q = Promise.resolve();
    this._cur = null; // 觸發程序執行期間：{ h, tx, undo, busy }，所有讀寫都在同一個 IndexedDB 交易內
    const sys = { ...SYSVARS }; for (const k of ['foreign_key_checks', 'autocommit']) delete sys[k];
    this.s = { id: ++connId, vars: new Map(), sys, lastId: 0, rowCount: -1, found: 0, warnings: [], fk: true, auto: true, trx: null, held: new Map(), prep: new Map(), temps: new Set(), tmpdb: null, assigning: false, depth: 0, live: new Set(), locks: new Set(), dead: false };
  }
  get fkChecks() { return this.s.fk; }
  /** 是否有尚未 COMMIT 的交易 */
  get inTransaction() { return !!this.s.trx; }
  get ci() { return this.s.sys.collation_connection.endsWith('_ci'); }
  sysvar(n) {
    const x = { foreign_key_checks: +this.s.fk, autocommit: +this.s.auto, version: FN.VERSION(), last_insert_id: this.s.lastId, ...this.s.sys };
    return Object.hasOwn(x, n) ? x[n] : fail('ER_UNKNOWN_SYSTEM_VARIABLE', $t`未知的系統變數 '${n}'`);
  }
  /** 目標是其他資料庫時使用的連線；共用工作階段狀態 */
  _at(db) { if (db === this.database) return this; const c = Object.create(this); c.database = db; return c; }

  /** 仿 mysql2/promise：SELECT 類回傳 [rows, fields]，寫入類回傳 [ResultSetHeader, undefined] */
  async query(sql, params) {
    const out = await this.run(sql, params);
    if (out.length !== 1 && out[0]?.type !== 'call') fail(out.length ? 'ER_PARSE_ERROR' : 'ER_EMPTY_QUERY', out.length ? $t`query() 一次只能執行一個敘述，多個敘述請用 run()` : $t`查詢是空的`);
    return out[0].fields ? [out[0].rows, out[0].fields] : [out[0].result, undefined];
  }
  execute(sql, params) { return this.query(sql, params); }

  /** 依序執行多個敘述。每項為 { sql, ms, fields, rows, matrix } 或 { sql, ms, result }。出錯時 error.done 為已完成的結果 */
  run(sql, params) {
    const job = this._q.then(async () => {
      const list = new Parser(sql, params).all(), done = [];
      for (const ast of list) {
        this._alive();
        const t = performance.now();
        this.s.assigning = /:=|^\s*(CALL|EXECUTE)\b/i.test(ast.sql);
        try {
          const { many, ...r } = await this._exec(ast), ms = () => performance.now() - t;
          for (const x of many?.length ? many : [r]) done.push({ sql: ast.sql, type: ast.t, ...x, ms: ms() });
        }
        catch (e) { const x = translate(e); x.sql = ast.sql; x.done = done; throw x; }
      }
      return done;
    });
    this._q = job.catch(() => {});
    return job;
  }
  /** 結束連線：復原未提交的交易，並移除暫存表 */
  async end() {
    await this._q;
    try { if (this.s.trx) await this.x_rollback({ to: null }); } finally {
      this._release(); this._close();
      if (this.s.tmpdb) { indexedDB.deleteDatabase(this.s.tmpdb); this.s.tmpLock?.(); this.s.tmpdb = null; this.s.temps.clear(); }
    }
  }
  /** 立即中止執行中的敘述並關閉連線，不等待（仿 mysql2 的 destroy）。已完成的敘述不會復原，包含尚未 COMMIT 的交易 */
  destroy() {
    const { s } = this; if (s.dead) return;
    s.dead = true; s.trx = null;
    for (const tx of [...s.live]) try { tx.abort(); } catch { /* 已結束 */ }
    for (const f of [...s.locks]) f();
    s.held.clear(); this._close();
    if (s.tmpdb) { indexedDB.deleteDatabase(s.tmpdb); s.tmpLock?.(); s.tmpdb = null; s.temps.clear(); }
  }
  _alive() { if (this.s.dead) fail('ER_CLIENT_DESTROYED', $t`連線已經關閉`); }
  /** 登記進行中的 IndexedDB 交易，讓 destroy() 可以中止 */
  _live(tx) { const { live } = this.s, off = () => live.delete(tx); live.add(tx); tx.addEventListener('complete', off); tx.addEventListener('abort', off); return tx; }
  _close(db) { for (const [n, h] of this._hs) if (db === undefined || n === db) { h.db.close(); this._hs.delete(n); } }

  async _open() {
    const name = this.database;
    if (!name) fail('ER_NO_DB_ERROR', $t`尚未選擇資料庫，請先執行 USE 資料庫`);
    if (this._cur) return this._cur.h.name === name ? this._cur.h : unsupported($t`多表修改與觸發程序不可使用其他資料庫的資料表`);
    this._alive();
    if (this._hs.has(name)) return this._hs.get(name);
    const db = await openDB(name); if (this.s.dead) { db.close(); this._alive(); }
    const h = { db, name, schema: new Map(), version: db.version };
    const drop = () => { db.close(); if (this._hs.get(name) === h) this._hs.delete(name); };
    db.onversionchange = drop; db.onclose = drop;
    if (db.objectStoreNames.contains(SCHEMA))
      for (const r of await req(this._live(db.transaction(SCHEMA)).objectStore(SCHEMA).getAll())) h.schema.set(r.table, r);
    this._alive(); this._hs.set(name, h); return h;
  }
  _stale(h) { return !this._cur && this._hs.get(h.name) !== h; }
  _tables(h) { return [...h.db.objectStoreNames].filter(n => n !== SCHEMA); }
  _views(h) { return [...h.schema.values()].filter(r => r.view !== undefined).map(r => r.table); }
  _meta(h, names) {
    const all = this._tables(h);
    for (const n of names) if (!all.includes(n)) {
      if (h.schema.get(n)?.view !== undefined) fail('ER_NON_UPDATABLE_TABLE', $t`'${n}' 是檢視表，不能修改資料或結構`);
      fail('ER_NO_SUCH_TABLE', $t`資料表 '${h.name}.${n}' 不存在`);
    }
    if (!names.length) return [];
    const tx = this._cur?.tx || this._live(h.db.transaction([...new Set(names)]));
    return names.map(n => Object.assign(describeStore(tx.objectStore(n), h.schema.get(n)), { db: h.name, h }));
  }
  /** 鎖住資料表，回傳釋放函式。交易中（kind 為 trx）會保留到交易結束 */
  async _lock(h, names, mode = 'exclusive', kind = this.s.trx ? 'trx' : null) {
    const mine = [], free = () => { for (const f of mine.splice(0)) f(); }, { held } = this.s;
    if (this._cur || h.name === this.s.tmpdb) return free;
    try {
      for (const n of [...new Set(names)].sort()) {
        const key = `idbsql/${h.name}/${n}`, old = held.get(key);
        if (old && (old.mode === 'exclusive' || mode === 'shared')) continue;
        if (old) { old.release(); held.delete(key); }
        const give = await acquire(key, mode), release = () => { this.s.locks.delete(release); give(); }; this.s.locks.add(release);
        if (this.s.dead) { release(); this._alive(); }
        if (kind) held.set(key, { mode, release, kind: old?.kind ?? kind }); else mine.push(release);
      }
    } catch (e) { free(); throw e; }
    if (this._stale(h)) { free(); throw RETRY; }
    return free;
  }
  _release(kind) { for (const [k, x] of this.s.held) if (!kind || x.kind === kind) { x.release(); this.s.held.delete(k); } }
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
    if (this._cur) return fn(this._cur.tx);
    const tx = this._live(h.db.transaction([...new Set(names)], mode));
    const done = new Promise((ok, no) => { tx.oncomplete = ok; tx.onabort = () => no(tx.error || new SQLError('ER_ABORTED', $t`交易已中止`)); });
    done.catch(() => {});
    let r;
    try { r = await fn(tx); } catch (e) { try { tx.abort(); } catch { /* 已結束 */ } throw e; }
    await done;
    return r;
  }
  /** 變更結構；names 是會受影響的資料表 */
  async _upgrade(fn, names = []) {
    const h = await this._open(), v = h.db.version + 1, free = await this._lock(h, names, 'exclusive', null);
    try { this._close(this.database); (await openDB(this.database, v, (db, tx) => { this._live(tx); return fn(db, tx); })).close(); } finally { free(); }
  }
  /** 寫入資料：處理鎖定、觸發程序需要的範圍與交易的復原紀錄。names[0] 是目標表，all 代表涵蓋所有資料表 */
  async _write0(h, names, fn, all = false) {
    const cur = this._cur;
    if (cur?.busy.includes(names[0]) && !all) fail('ER_CANT_UPDATE_USED_TABLE_IN_SF_OR_TRG', $t`觸發程序不可修改正在被敘述使用的資料表 '${names[0]}'`);
    if (all || [...h.schema.values()].some(r => r.trigger && r.on === names[0])) names = [names[0], ...this._tables(h).filter(n => n !== names[0])];
    const free = await this._lock(h, names), undo = cur ? cur.undo : [];
    try {
      const metas = this._meta(h, names);
      const r = await this._tx(h, names, 'readwrite', async tx => { const w = new Writer(this, h, tx, metas, undo), r = await fn(w, tx); await w.flush(); return r; });
      if (!cur && this.s.trx) this.s.trx.log.push({ db: h.name, undo });
      return r;
    } finally { free(); }
  }
  /** 在既有的 IndexedDB 交易內執行敘述的連線 */
  _in(h, tx, undo, busy) { const c = Object.create(this); c.database = h.name; c._cur = { h, tx, undo, busy }; return c; }

  /** 決定敘述在哪個資料庫執行：寫明的資料庫、暫存表，或目前的資料庫 */
  async _for(ast) {
    const t = ast.t === 'explain' ? ast.q.table : ast.table ?? ast.tables?.[0], name = typeof t === 'string' ? t : t?.name;
    let at = ast.at ?? t?.db ?? null;
    if (ast.t === 'create' && ast.temp) at = await this._tmp(name);
    else if (at === null && this.s.temps.has(name)) at = this.s.tmpdb;
    if (at === null || at === this.database) return [this, ast];
    const def = this.database;
    return [this._at(at), mapDeep(ast, x => x.ref && isNil(x.db) && x !== t && !x.def ? { ...x, def } : undefined)]; // 沒有寫明資料庫的表仍屬於原本的資料庫
  }
  /** 暫存表放在這個連線專用的資料庫 */
  async _tmp(name) {
    const { s } = this;
    if (!s.tmpdb) {
      const L = global.navigator?.locks, id = `${TMP}${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      s.tmpLock = await acquire('idbsql-tmp/' + id, 'exclusive');
      let live = null; try { live = webLocks && L ? (await L.query()).held.map(x => x.name) : null; } catch { /* 無法查詢 */ }
      for (const { name: n } of await indexedDB.databases?.() || []) // 清掉沒有正常結束的連線留下的暫存表
        if (n.startsWith(TMP) && (live ? !live.includes('idbsql-tmp/' + n) : Date.now() - n.slice(TMP.length).split('_')[0] > 864e5)) indexedDB.deleteDatabase(n);
      (await openDB(id, 1, () => {})).close(); s.tmpdb = id;
    }
    s.temps.add(name); return s.tmpdb;
  }

  async _exec(ast0) {
    const { s } = this, [c, ast] = await this._for(ast0), { t } = ast, temp = !!s.tmpdb && c.database === s.tmpdb;
    if (this._cur) { if (DDL.has(t) || ['begin', 'commit', 'rollback', 'savepoint', 'lock', 'unlock', 'use'].includes(t)) fail('ER_COMMIT_NOT_ALLOWED_IN_SF_OR_TRG', $t`觸發程序裡不可使用交易或變更結構的敘述`); }
    else if (DDL.has(t) && !temp) { if (s.trx) await this.x_commit(); }
    else if (!s.auto && !s.trx && ['select', 'insert', 'update', 'delete'].includes(t)) s.trx = { log: [], saves: [] };
    if (['insert', 'update', 'delete', 'create', 'alter'].includes(t) && !this._cur) s.warnings = [];
    for (let n = 0; ; n++) {
      try {
        if (ast.udf && c.database) await c._open(); // 載入自訂函式的定義
        const r = await c['x_' + t](ast);
        if (r.result) { s.rowCount = r.result.affectedRows; if (r.result.insertId && !this._cur) s.lastId = r.result.insertId; }
        else if (r.matrix) { s.rowCount = -1; if (t === 'select') s.found = r.matrix.length; }
        return r;
      } catch (e) {
        if (t === 'create' && ast.temp && !(await c._open()).db.objectStoreNames.contains(ast.table)) s.temps.delete(ast.table);
        if (e !== RETRY || n > 20) throw e === RETRY ? new SQLError('ER_LOCK_WAIT_TIMEOUT', $t`已逾時`) : e;
      }
    }
  }
  /** 計算單一運算式 */
  async _eval(e) {
    const scope = { ...EMPTY_SCOPE, conn: this, db: this.database };
    return compile(await this._subs(e, scope), scope)({ r: [], k: [] }) ?? null;
  }

  /* 交易：每個敘述立即寫入，並記下復原方式；ROLLBACK 時反向套用 */

  async x_begin() { await this.x_commit(); this.s.trx = { log: [], saves: [] }; return OK(); }
  async x_commit() { this.s.trx = null; this._release('trx'); return OK(); }
  async x_savepoint({ name, release }) {
    const { trx } = this.s; if (!trx) return OK();
    const i = trx.saves.findIndex(x => x.name.toLowerCase() === name.toLowerCase());
    if (release) { if (i < 0) fail('ER_SP_DOES_NOT_EXIST', $t`SAVEPOINT ${name} 不存在`); trx.saves.splice(i); return OK(); }
    if (i >= 0) trx.saves.splice(i, 1);
    trx.saves.push({ name, at: trx.log.length }); return OK();
  }
  async x_rollback({ to }) {
    const { trx } = this.s;
    if (to === null) { if (trx) await this._undo(trx.log); this.s.trx = null; this._release('trx'); return OK(); }
    const i = trx ? trx.saves.findIndex(x => x.name.toLowerCase() === to.toLowerCase()) : -1;
    if (i < 0) fail('ER_SP_DOES_NOT_EXIST', $t`SAVEPOINT ${to} 不存在`);
    const cut = trx.saves[i].at; await this._undo(trx.log.slice(cut)); trx.log.length = cut; trx.saves.length = i + 1;
    return OK();
  }
  async _undo(log) {
    for (const db of new Set(log.map(x => x.db))) {
      const list = log.filter(x => x.db === db).flatMap(x => x.undo).reverse(); if (!list.length) continue;
      const c = this._at(db), h = await c._open(), have = c._tables(h), names = [...new Set(list.map(x => x.t))].filter(n => have.includes(n));
      if (names.length) await c._tx(h, names, 'readwrite', async tx => {
        for (const { t, k, v } of list) if (have.includes(t)) { const st = tx.objectStore(t); await req(v === undefined ? st.delete(k) : st.keyPath === null ? st.put(v, k) : st.put(v)); }
      });
    }
  }
  async x_lock({ list }) {
    await this.x_commit(); this._release('table');
    const h = await this._open(); this._meta(h, list.map(x => x.name));
    for (const { name, share } of [...list].sort((a, b) => a.name < b.name ? -1 : 1)) await this._lock(h, [name], share ? 'shared' : 'exclusive', 'table');
    return OK();
  }
  async x_unlock() { this._release('table'); return OK(); }

  /* 查詢 */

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
      done.set(n, kind === 'exists' ? lit(r.matrix.length ? 1 : 0) : kind === 'in' ? (n.a.t === 'row' ? rowsOf(r, n.a.list.length) : oneCol(r)).map(lit) : lit(oneRow(oneCol(r))));
    }
    const swap = n => {
      if (!done.has(n)) return undefined;
      const d = done.get(n);
      return n.t !== 'in' ? d : d.t === 'subq' ? { ...d, a: mapAst(n.a, swap), not: n.not, rel: n.rel } : { t: 'in', a: mapAst(n.a, swap), list: d, not: n.not, rel: n.rel };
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
  async x_select(q) {
    const r = await this._run(q);
    if (!q.into) return table(r.names, r.matrix);
    if (q.into.length !== r.names.length) fail('ER_WRONG_NUMBER_OF_COLUMNS_IN_SELECT', $t`INTO 的變數數量與欄位數不同`);
    if (r.matrix.length > 1) fail('ER_TOO_MANY_ROWS', $t`SELECT … INTO 的結果多於一列`);
    q.into.forEach((x, i) => { if (!x.uvar) fail('ER_SP_UNDECLARED_VAR', $t`未宣告的變數 '${x.name}'`); if (r.matrix.length) this.s.vars.set(x.uvar, r.matrix[0][i]); });
    return OK(r.matrix.length);
  }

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
        const scope = { ...EMPTY_SCOPE, tables: [{ alias: null, rows: [], cols: x.names.map(name => ({ name })) }], conn: this, db: this.database };
        const ord = q.order.map(({ e, desc }) => {
          if (e.t !== 'lit' || typeof e.v !== 'number') return { f: keyed(e, compile(e, scope), scope), desc };
          if (!(e.v >= 1 && e.v <= x.names.length)) fail('ER_BAD_FIELD_ERROR', $t`未知的欄位位置 '${e.v}'`);
          return { f: c => c.m[e.v - 1], desc };
        });
        m = sortBy(m.map(r => { const c = { r: [Object.fromEntries(x.names.map((n, i) => [n, r[i]]))], k: [null], m: r }; return { m: r, s: ord.map(o => o.f(c)) }; }), ord).map(o => o.m);
      }
      if (q.offset || q.limit !== null) m = m.slice(q.offset, q.limit === null ? undefined : q.offset + q.limit);
      return { names: x.names, matrix: m };
    };
    return { corr: A.corr || !!B?.corr, run, names: A.names, defs: null };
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
    const tables = [], base = { tables, agg: false, parent, q: { corr: false }, ctes, conn: this, db: this.database }, onMark = { corr: false };
    for (const [i, r] of refs.entries()) {
      if (r.jt || r.lateral) { // 每一列左表各展開一次
        const scope = { ...base, q: onMark, tables: tables.slice(0, i) };
        if (r.jt) {
          const f = compile(await this._subs(r.jt.e, scope), scope), cols = jsonNames(r.jt.cols);
          tables[i] = { ...derived({ names: cols.map(c => c.name), matrix: [] }, r.alias), lat: c => jsonRows(f(c), r.jt).map(v => ({ v, k: null })) };
          tables[i].cols = cols; continue;
        }
        const p = await this._prep(r.sub, scope, ctes);
        tables[i] = { ...derived({ names: p.names, matrix: [] }, r.alias, r.cols), lat: c => derived(p.run(c), r.alias, r.cols).rows }; continue;
      }
      if (r.sub) tables[i] = derived(await this._run(r.sub, ctes), r.alias, r.cols);
      else if (isNil(r.db) && ctes?.has(r.name)) tables[i] = { ...ctes.get(r.name) };
      else {
        const db = r.db ?? (this.s.temps.has(r.name) ? this.s.tmpdb : r.def ?? this.database);
        if (db?.toLowerCase() === INFO_DB) tables[i] = derived(await this._info(r.name), r.alias);
        else {
          const c = this._at(db), h = await c._open(), view = h.schema.get(r.name);
          if (view?.view !== undefined) tables[i] = derived(await c._view(view), r.alias, view.cols);
          else [tables[i]] = c._meta(h, [r.name]);
          tables[i].hint = r.hint;
        }
      }
      tables[i].alias = r.alias;
    }
    const handles = [...new Set(tables.map(t => t.h).filter(Boolean))];
    if (q.lock && this.s.trx) for (const h of handles) await this._lock(h, tables.filter(t => t.h === h).map(t => t.name), q.lock);

    // JOIN 條件：每個 ON 只看得到到目前為止的表
    const joins = [];
    let left = { ...base, q: onMark, tables: tables.slice(0, 1) };
    for (const j of q.joins) {
      const { on, using, names } = mergeCols(j, tables, left), scope = { ...left, tables: tables.slice(0, left.tables.length + 1), using };
      joins.push({ type: j.type, ti: left.tables.length, lat: tables[left.tables.length].lat, names, scope, on: await this._subs(on, scope) });
      left = scope;
    }
    base.using = left.using;
    if (joins.some(j => j.lat && j.type === 'right')) fail('ER_PARSE_ERROR', $t`LATERAL 與 JSON_TABLE 不能用在 RIGHT JOIN 的右邊`);
    for (const k of ['where', 'items', 'group', 'having', 'order']) q[k] = await this._subs(q[k], base);
    if (handles.some(h => this._stale(h))) return this._prep({ ...q0, with: null }, parent, ctes, explain); // 期間被其他分頁的升級關閉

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
    // WITH ROLLUP：小計列裡，被彙總掉的分組欄位為 NULL
    const same = e => exprKey(e, x => { const r = resolve(x, base); return [r.depth || 0, r.i, r.path]; }), gkeys = q.rollup ? group.map(same) : [];
    const rolled = n => !q.rollup ? n : mapAst(n, x => {
      if (x.t === 'agg') return x;
      const at = y => { const i = gkeys.indexOf(same(y)); return i; };
      if (x.t === 'fn' && x.name === 'GROUPING') return { t: 'grouping', list: x.args.map(a => { const i = at(expand(a, true)); return i < 0 ? fail('ER_WRONG_USAGE', $t`GROUPING() 的參數必須是 GROUP BY 的欄位`) : i; }) };
      if (!x.t || x.t === 'lit' || x.t === 'subq') return undefined;
      const i = at(x); return i < 0 ? undefined : { t: 'gcol', i, x };
    });
    const having = q.having && rolled(expand(q.having));
    const order = q.order.map(o => ({ e: rolled(expand(byPos(o.e))), desc: o.desc }));
    const grouped = group.length > 0 || hasAgg(q.items.map(i => i.e || null)) || (having && hasAgg(having)) || hasAgg(order.map(o => o.e));
    if (grouped && q.items.some(i => i.star)) fail('ER_WRONG_FIELD_WITH_GROUP', $t`使用彙總函式或 GROUP BY 時不可 SELECT *`);

    // 全部先編譯，讓欄位錯誤在讀資料前就出現
    const wins = [], outScope = { ...base, agg: grouped }, listScope = { ...outScope, wins, windows: q.windows };
    for (const j of joins) { j.f = j.on && compile(j.on, j.scope); j.hash = hashPair(j.on, j.ti, j.scope); }
    if (onMark.corr) base.q.corr = true;
    const where = q.where && compile(q.where, base);
    const gf = group.map(e => keyed(e, compile(e, base), base));
    const hf = having && compile(having, outScope);
    const items = q.items.map(it => {
      if (!it.star) { const p = it.e.t === 'col' && resolve(it.e, base); return { name: it.name, f: compile(rolled(it.e), listScope), ci: isCi(it.e, base), def: p && !p.depth && p.path?.length === 1 ? tables[p.i].cols?.find(c => c.name === p.path[0]) : null }; }
      if (it.q && !tables.some(t => t.alias === it.q)) fail('ER_BAD_TABLE_ERROR', $t`未知的資料表 '${it.q}'`);
      if (!tables.length) fail('ER_NO_TABLES_USED', $t`SELECT * 需要 FROM`);
      return it;
    });
    const of = order.map(o => { const n = o.e.t === 'gcol' ? o.e.x : o.e; return { f: keyed(n, compile(o.e, listScope), listScope), desc: o.desc }; });
    /** 展開 *；vals(i) 是第 i 張表已讀到的值，用來推斷沒有定義的欄位 */
    const columns = vals => {
      const cols = [], starOf = i => starCols(tables[i], vals(i)).map(n => ({ i, n }));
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
        for (const { i, n } of list) { const def = tables[i].cols?.find(c => c.name === n); cols.push({ name: n, def, ci: def?.coll ? def.coll.endsWith('_ci') : this.ci, f: getter({ i, path: n === '_key' && !tables[i].rows ? null : [n] }) }); }
      }
      return cols;
    };
    const fixed = columns(() => []), info = { names: fixed.map(c => c.name), defs: fixed.map(c => c.def), base };

    // 讀取資料
    const t0 = tables[0], solo = tables.length === 1 && !t0.rows && !t0.lat && !where && !explain;
    const pkOrder = () => order.length === 0 || (order.length === 1 && !order[0].desc && order[0].e.t === 'col' && (p => !p.depth && (p.path === null || (typeof t0.keyPath === 'string' && p.path.join('.') === t0.keyPath)))(resolve(order[0].e, base)));
    const cap = solo && !grouped && !q.distinct && !wins.length && q.limit !== null && pkOrder() ? q.offset + q.limit : null;
    const page = a => q.offset || q.limit !== null ? a.slice(q.offset, q.limit === null ? undefined : q.offset + q.limit) : a;
    const load = h => async tx => {
      const out = [];
      for (const [i, t] of tables.entries()) {
        const j = joins[i - 1];
        if (t.lat && explain) explain.push([t.alias, 'ALL', null, null, 'lateral']);
        if (t.lat || (t.h && t.h !== h)) { out.push([]); continue; }
        out.push(await fetchRows(tx, t, !j || j.type === 'inner' ? plan(t, i, base, q.where) : { type: 'ALL', key: null, ranges: null }, explain, cap, j?.hash ? 'hash join' : ''));
      }
      return out;
    };
    if (solo && grouped && !group.length && !having && !order.length && q.items.every(i => i.e?.t === 'agg' && i.e.name === 'COUNT' && !i.e.args.length)) { // 不需讀出資料的快速路徑
      const n = await this._tx(t0.h, [t0.name], 'readonly', tx => req(tx.objectStore(t0.name).count()));
      return { ...info, corr: false, run: () => ({ names: items.map(i => i.name), matrix: page([q.items.map(() => n)]) }) };
    }
    let src = handles.length ? [] : await load(null)(null);
    for (const [n, h] of handles.entries()) { // 每個資料庫各開一個交易
      const got = await this._tx(h, tables.filter(t => t.h === h).map(t => t.name), 'readonly', load(h));
      tables.forEach((t, i) => { if (t.h ? t.h === h : !n) src[i] = got[i]; });
    }
    if (explain) { if (!tables.length) explain.push([null, null, null, null, 'No tables used']); return { ...info, corr: false, run: null }; }

    const { corr } = base.q, joined = up => {
      if (!tables.length) return [{ r: [], k: [], up }];
      return joins.reduce((l, j) => joinRows(l, src[j.ti], j, up), (tables[0].lat ? tables[0].lat({ r: [], k: [], up }) : src[0]).map(x => ({ r: [x.v], k: [x.k], up })));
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
        if (q.rollup) ctxs = rollup(ctxs, gf);
        else if (group.length) {
          const m = new Map();
          for (const c of ctxs) { const k = groupKey(gf.map(f => f(c))); const g = m.get(k); g ? g.push(c) : m.set(k, [c]); }
          ctxs = [...m.values()].map(g => ({ ...g[0], g }));
        } else ctxs = [{ ...(ctxs[0] || { r: tables.map(() => null), k: tables.map(() => null), up }), g: ctxs }];
      }
      if (hf) ctxs = ctxs.filter(c => truth(hf(c)));
      if (wins.length) { for (const c of ctxs) c.w = []; wins.forEach((w, i) => w.f(ctxs, i)); }
      if (of.length && cap === null) ctxs = sortBy(ctxs.map(c => ({ c, s: of.map(o => o.f(c)) })), of).map(x => x.c);
      if (!q.distinct) ctxs = page(ctxs);

      const cols = columns(i => ctxs.map(c => c.r[i]));
      let matrix = ctxs.map(c => cols.map(x => x.f(c) ?? null));
      if (q.distinct) { const s = new Set(); matrix = page(matrix.filter(r => { const k = groupKey(r.map((v, i) => cols[i].ci ? fold(v) : v)); return !s.has(k) && s.add(k); })); }
      return { names: cols.map(c => c.name), matrix };
    };
    return { corr, run, ...info, ctxs: () => start(null).filter(c => !where || truth(where(c))) };
  }

  async x_explain({ q, analyze }) {
    const rows = [];
    if (q.t !== 'select' && analyze) unsupported($t`EXPLAIN ANALYZE 只能用於 SELECT`);
    if (q.t === 'select') {
      await this._prep(q, null, null, rows);
      if (analyze) { const t = performance.now(), r = await this._run(q); rows.push(['<result>', null, null, r.matrix.length, `actual time: ${(performance.now() - t).toFixed(2)} ms`]); }
    } else if (q.multi) await this._prep(multiQuery(q), null, null, rows);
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
      if (c.gen !== undefined) { if (v[c.name] !== undefined) fail('ER_NON_DEFAULT_VALUE_FOR_GENERATED_COLUMN', $t`'${c.name}' 是產生欄位，不能指定值`); delete v[c.name]; continue; }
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
    const top = { ...EMPTY_SCOPE, conn: this, db: this.database }, q = { ...q0, rows: await this._subs(q0.rows, top) };
    const sel = q.res || (q.sel && await this._run(q.sel));
    const h = await this._open(), [tbl] = this._meta(h, [q.table]);
    tbl.alias = q.table;
    const scope = { tables: [tbl], agg: false, q: {}, newval: [], conn: this, db: this.database };
    q.dup = await this._subs(q.dup, scope);
    let cols = q.cols, rows;
    if (q.obj) { const objs = Array.isArray(q.obj) ? q.obj : [q.obj]; rows = objs.map(o => this._row(tbl, Object.keys(o), Object.values(o))); }
    else {
      let vals;
      if (sel) { vals = sel.matrix; cols = cols || (tbl.cols ? null : sel.names); }
      else vals = q.rows.map(r => r.map(e => e.t === 'default' ? DEFAULT : compile(e, top)({ r: [], k: [] })));
      if (!cols) { if (!tbl.cols) fail('ER_WRONG_VALUE_COUNT', $t`此資料表沒有欄位定義，INSERT 必須列出欄位名稱`); cols = tbl.cols.filter(c => !c.hidden).map(c => c.name); }
      vals.forEach((v, i) => { if (v.length !== cols.length) fail('ER_WRONG_VALUE_COUNT_ON_ROW', $t`第 ${i + 1} 列的值數量（${v.length}）與欄位數量（${cols.length}）不符`); });
      rows = vals.map(v => this._row(tbl, cols, v));
    }
    scope.newval = (cols || []).map(n => tbl.cols ? findCol(tbl.cols, n)?.name ?? n : n);
    const dup = q.dup && compileSet(q.dup, scope);
    if (this._stale(h)) return this.x_insert(q0); // 期間被其他分頁的升級關閉
    const names = this._fkTables(h, tbl.name, q.replace || (dup && this._touchesRef(h, tbl.name, dup.cols)));
    return this._write0(h, names, async (w, tx) => {
      const st = tx.objectStore(tbl.name), skip = e => { warn++; this.s.warnings.push(['Warning', e.code, e.message]); };
      let affected = 0, insertId = 0, warn = 0;
      for (const { v, key } of rows) {
        const add = () => new Promise((ok, no) => {
          const r = key === undefined ? st.add(v) : st.add(v, key);
          r.onsuccess = () => ok({ k: r.result });
          r.onerror = ev => { if (isDupErr(r.error)) { ev.preventDefault(); ev.stopPropagation(); ok({ dup: true }); } else no(r.error); };
        });
        const update = async c => { affected += await writeBack(w, tbl, [{ k: c.k, v: c.v }], dup, { nv: v }) * 2; };
        try { await w.before('INSERT', tbl, v); w.check(tbl, v); await w.needParents(tbl, v); } catch (e) {
          if (!(e instanceof SQLError)) throw e;
          const c = dup && e.code === 'ER_NO_REFERENCED_ROW_2' && await conflict(st, tbl, v, key); // 會走 UPDATE 的列不需要父列
          if (c) { await update(c); continue; }
          if (q.ignore) { skip(e); continue; }
          throw e;
        }
        let r = await add();
        if (r.dup && q.replace) {
          for (let c; r.dup && (c = await conflict(st, tbl, v, key)); r = await add()) { await w.remove(tbl, [c]); affected++; }
        } else if (r.dup && q.dup) {
          const c = await conflict(st, tbl, v, key);
          if (c) { await update(c); continue; }
        } else if (r.dup && q.ignore) { skip(dupError(await conflict(st, tbl, v, key))); continue; }
        if (r.dup) throw dupError(await conflict(st, tbl, v, key));
        affected++; w.undo.push({ t: tbl.name, k: r.k });
        if (q.replace) w.deferParents(tbl, v);
        if (tbl.auto && !insertId) insertId = r.k;
        await w.after('INSERT', tbl, tbl.auto && typeof tbl.keyPath === 'string' ? { ...v, [tbl.keyPath]: r.k } : v);
      }
      return { result: { affectedRows: affected, insertId, warningStatus: warn, changedRows: 0 } };
    });
  }
  _touchesRef(h, name, cols) { return [...h.schema.values()].some(r => r.fks?.some(f => f.ref === name && f.refCols.some(c => cols.includes(c)))); }

  /** UPDATE、DELETE 的目標表與編譯好的條件 */
  async _target0(q) {
    const ctes = q.with ? await this._with(q.with, null) : null;
    const h = await this._open(), [tbl] = this._meta(h, [q.table.name]);
    tbl.alias = q.table.alias;
    const scope = { tables: [tbl], agg: false, q: {}, ctes, conn: this, db: this.database };
    const where = await this._subs(q.where, scope), order = await this._subs(q.order, scope), set = await this._subs(q.set, scope);
    if (this._stale(h)) return this._target0(q); // 期間被其他分頁的升級關閉
    scope.w = { where, f: where && compile(where, scope), order: order.map(o => ({ f: keyed(o.e, compile(o.e, scope), scope), desc: o.desc })), set: set && compileSet(set, scope) };
    return { h, tbl, scope };
  }
  async _write(q, kids, fn) {
    const { h, tbl, scope } = await this._target0(q), { where, f, order, set } = scope.w;
    const names = !set || set.cols.some(c => tbl.fks.some(k => k.cols.includes(c))) || this._touchesRef(h, tbl.name, set.cols) ? this._fkTables(h, tbl.name, kids(h, tbl, set)) : [tbl.name];
    return this._write0(h, names, async (w, tx) => {
      let rows = (await fetchRows(tx, tbl, plan(tbl, 0, scope, where))).map(x => ({ r: [x.v], k: [x.k] }));
      if (f) rows = rows.filter(c => truth(f(c)));
      if (order.length) rows = sortBy(rows.map(c => ({ c, s: order.map(o => o.f(c)) })), order).map(x => x.c);
      if (q.limit !== null) rows = rows.slice(0, q.limit);
      return fn(w, tbl, rows.map(c => ({ k: c.k[0], v: c.r[0] })), set);
    });
  }
  /** UPDATE a JOIN b …、DELETE a FROM a JOIN b …：讀取與寫入在同一個交易內 */
  async _multi(q) {
    const h = await this._open();
    return this._write0(h, [q.table.name ?? ''].filter(n => this._tables(h).includes(n)).concat(this._tables(h)), async (w, tx) => {
      const c = this._in(h, tx, w.undo, []), p = await c._prep(multiQuery(q)), { tables } = p.base, ctxs = p.ctxs();
      const rowsOf = ti => { // 每一列只處理一次
        const t = tables[ti]; if (t.rows || !t.h) fail('ER_NON_UPDATABLE_TABLE', $t`'${t.alias}' 是檢視表，不能修改資料或結構`);
        const seen = new Set(), out = [];
        for (const ctx of ctxs) { const v = ctx.r[ti], k = ctx.k[ti]; if (isNil(v)) continue; const id = groupKey([typeof k, k]); if (!seen.has(id)) { seen.add(id); out.push({ k, v, ctx }); } }
        return out;
      };
      let affected = 0, changed = 0;
      if (q.set) {
        const set = await c._subs(q.set, p.base), by = new Map();
        for (const a of set) { const { i } = resolve({ q: a.path.slice(0, -1), n: a.path[a.path.length - 1] }, p.base); by.has(i) ? by.get(i).push(a) : by.set(i, [a]); }
        const plans = [...by].map(([ti, list]) => { const f = compileSet(list, p.base, ti); return { t: tables[ti], f, rows: rowsOf(ti).map(x => ({ ...x, n: f(x.v, x.k, x.ctx) })) }; }); // 先算出所有新值再寫入
        for (const { t, rows } of plans) { affected += rows.length; changed += await writeBack(w, t, rows, null, {}); }
      } else for (const [t, rows] of q.targets.map(n => { const ti = tables.findIndex(t => t.alias === n); if (ti < 0) fail('ER_UNKNOWN_TABLE', $t`未知的資料表 '${n}'`); return [tables[ti], rowsOf(ti)]; })) { affected += rows.length; await w.remove(t, rows); }
      return { result: { affectedRows: affected, changedRows: changed, insertId: 0, warningStatus: 0 } };
    }, true);
  }
  x_update(q) {
    if (q.multi) return this._multi(q);
    return this._write(q, (h, tbl, set) => this._touchesRef(h, tbl.name, set.cols), async (w, tbl, rows, set) => {
      const changed = await writeBack(w, tbl, rows, set, {});
      return { result: { affectedRows: rows.length, changedRows: changed, insertId: 0, warningStatus: 0 } };
    });
  }
  x_delete(q) {
    if (q.multi) return this._multi(q);
    return this._write(q, () => true, async (w, tbl, rows) => {
      await w.remove(tbl, rows);
      return { result: { affectedRows: rows.length, changedRows: 0, insertId: 0, warningStatus: 0 } };
    });
  }
  async x_truncate(q) {
    const h = await this._open(); this._meta(h, [q.table]);
    const [r] = this.fkChecks ? this._refsTo(h, q.table) : [];
    if (r) fail('ER_TRUNCATE_ILLEGAL_FK', $t`無法清空 '${q.table}'：被 '${r.table}' 的外來鍵 '${r.fk.name}' 參照，請改用 DELETE`);
    const free = await this._lock(h, [q.table]);
    try { await this._tx(h, [q.table], 'readwrite', tx => req(tx.objectStore(q.table).clear())); } finally { free(); }
    return OK();
  }
  async x_set({ acts }) {
    const { s } = this;
    for (const a of acts) {
      if (a.path) fail('ER_SP_UNDECLARED_VAR', $t`未宣告的變數 '${a.path.join('.')}'`);
      const v = await this._eval(a.e);
      if (a.uvar) { s.vars.set(a.uvar, v); continue; }
      if (a.sys === 'foreign_key_checks' || a.sys === 'autocommit') {
        const on = v === null ? true : typeof v === 'string' && /^(on|off)$/i.test(v) ? /^on$/i.test(v) : [0, 1, true, false, '0', '1'].includes(v) ? truth(v) : fail('ER_WRONG_VALUE_FOR_VAR', $t`${a.sys.toUpperCase()} 只能是 0 或 1`);
        if (a.sys === 'autocommit') { if (on && s.trx) await this.x_commit(); s.auto = on; } else s.fk = on;
      } else if (a.sys === 'collation_connection') {
        if (v !== null && !/(_ci|_bin|_cs)$|^binary$/i.test(v)) fail('ER_UNKNOWN_COLLATION', $t`未知的定序 '${v}'`);
        s.sys[a.sys] = v === null ? SYSVARS[a.sys] : toStr(v).toLowerCase();
      } else s.sys[a.sys] = v ?? SYSVARS[a.sys];
    }
    return OK();
  }

  /* 預存程序、檢視表與 PREPARE */

  routine(kind, name) { return (this._cur?.h ?? this._hs.get(this.database))?.schema.get(progKey(kind, name)); }
  /** 執行直譯器：把敘述與運算式交給連線處理，結果或錯誤送回程序 */
  async _drive(gen, out) {
    let r = gen.next();
    while (!r.done) {
      const { e, sql, quiet } = r.value; let v;
      try {
        if (e) v = await this._eval(e);
        else {
          v = await this._exec(sql);
          if (!quiet) { if (v.many) out.push(...v.many); else if (v.fields) out.push({ type: sql.t, ...v }); else out.last = v; }
        }
      } catch (x) { r = gen.throw(translate(x)); continue; }
      r = gen.next(v);
    }
    return r.value;
  }
  async x_call(q) {
    const { s } = this; await this._open();
    const rec = this.routine('PROCEDURE', q.name) || fail('ER_SP_DOES_NOT_EXIST', $t`預存程序 ${q.name} 不存在`), ast = programOf(rec), out = [];
    if (ast.params.length !== q.args.length) fail('ER_SP_WRONG_NO_OF_ARGS', $t`${rec.name} 需要 ${ast.params.length} 個參數，但給了 ${q.args.length} 個`);
    if (s.depth >= 100) fail('ER_SP_RECURSION_LIMIT', $t`預存程序的呼叫超過 100 層`);
    const env = new Env(null);
    for (const [i, p] of ast.params.entries()) {
      if (p.mode !== 'IN' && q.args[i].t !== 'uvar' && !q.nested) fail('ER_SP_NOT_VAR_ARG', $t`${p.mode} 參數 '${p.col.name}' 必須傳入變數，例如 @x`);
      env.declare(p.col, p.mode === 'OUT' ? null : await this._eval(q.args[i]));
    }
    s.depth++;
    try { await this._drive(execStmt(ast.body, env), out); } finally { s.depth--; }
    const outs = [];
    ast.params.forEach((p, i) => { if (p.mode === 'IN') return; const v = env.vars.get(p.col.name.toLowerCase()).v; if (q.args[i].t === 'uvar') s.vars.set(q.args[i].n, v); else outs.push([i, v]); });
    return { many: out, outs, result: { ...OK().result, affectedRows: out.last?.result?.affectedRows ?? 0 } };
  }
  async x_prepare({ name, from }) { const v = await this._eval(from); if (typeof v !== 'string') fail('ER_PARSE_ERROR', $t`PREPARE 的內容必須是字串`); this.s.prep.set(name.toLowerCase(), v); return OK(); }
  async x_execute({ name, args }) {
    const sql = this.s.prep.get(name.toLowerCase()) ?? fail('ER_UNKNOWN_STMT_HANDLER', $t`沒有名為 ${name} 的 PREPARE 敘述`), vals = [];
    for (const a of args) vals.push(await this._eval(a));
    const list = new Parser(sql, vals).all(); if (list.length !== 1) fail('ER_PARSE_ERROR', $t`PREPARE 一次只能準備一個敘述`);
    return { type: list[0].t, ...await this._exec(list[0]) };
  }
  async x_deallocate({ name }) { if (!this.s.prep.delete(name.toLowerCase())) fail('ER_UNKNOWN_STMT_HANDLER', $t`沒有名為 ${name} 的 PREPARE 敘述`); return OK(); }
  async x_do({ list }) { for (const e of list) await this._eval(e); return OK(); }
  x_resignal() { fail('ER_RESIGNAL_WITHOUT_ACTIVE_HANDLER', $t`RESIGNAL 只能用在 HANDLER 裡`); }
  async x_signal({ state, msg }) { const e = new SQLError('ER_SIGNAL_EXCEPTION', msg ? toStr(await this._eval(msg)) : $t`未處理的使用者自訂錯誤 ${state}`); e.state = state; throw e; }

  async _view(rec) {
    if (this.s.depth >= 50) fail('ER_VIEW_RECURSIVE', $t`檢視表 '${rec.table}' 互相參照`);
    this.s.depth++;
    try { return await this._run(new Parser(rec.view).query()); } finally { this.s.depth--; }
  }
  /** 查詢結果的欄位定義；沒有定義的由資料推斷 */
  async _shape(q) {
    const p = await this._prep(q), r = p.run(null);
    const cols = r.names.map((name, i) => {
      const d = p.defs?.length === r.names.length ? p.defs[i] : null;
      if (d?.type && d.type !== 'ANY') return { name, type: d.type, args: d.args ?? null, nullable: d.nullable ?? true, default: d.default ?? null, auto: false, ...(d.unsigned && { unsigned: true }), ...(d.coll && { coll: d.coll }) };
      return { name, type: typeOfValues(r.matrix.map(m => m[i])), args: null, nullable: true, default: null, auto: false };
    });
    return { ...r, cols };
  }
  async x_createview(q) {
    const h = await this._open(), old = h.schema.get(q.name);
    if (h.db.objectStoreNames.contains(q.name)) fail('ER_TABLE_EXISTS_ERROR', $t`資料表 '${q.name}' 已經存在`);
    if (old && !q.replace) fail('ER_TABLE_EXISTS_ERROR', $t`檢視表 '${q.name}' 已經存在`);
    if (!old && q.exists) fail('ER_NO_SUCH_TABLE', $t`檢視表 '${q.name}' 不存在`);
    if (usesTable(q.q, q.name)) fail('ER_VIEW_RECURSIVE', $t`檢視表 '${q.name}' 互相參照`);
    const { names } = await this._prep(q.q); derived({ names, matrix: [] }, q.name, q.cols); // 先檢查查詢是否有效
    await this._upgrade((db, tx) => { schemaStore(db, tx).put({ table: q.name, view: q.src, cols: q.cols }); });
    return OK();
  }
  async x_createroutine(q) {
    const h = await this._open(), key = progKey(q.kind, q.name);
    if (h.schema.has(key)) { if (q.ine) return OK(); fail('ER_SP_ALREADY_EXISTS', $t`${q.kind} ${q.name} 已經存在`); }
    const row = { table: key, kind: q.kind, name: q.name, seq: 1 + Math.max(0, ...[...h.schema.values()].map(r => r.seq ?? 0)) };
    if (q.kind === 'TRIGGER') {
      const [t] = this._meta(h, [q.table]); if (!t.cols) unsupported($t`此資料表沒有欄位定義，不能使用觸發程序`);
      Object.assign(row, { trigger: true, on: q.table, time: q.time, event: q.event, body: q.src });
    } else row.src = q.sql;
    if (q.kind === 'FUNCTION' && Object.hasOwn(FN, q.name.toUpperCase())) fail('ER_NATIVE_FCT_NAME_COLLISION', $t`${q.name} 是內建函式的名稱`);
    checkProgram(q);
    await this._upgrade((db, tx) => { schemaStore(db, tx).put(row); });
    return OK();
  }
  async x_droproutine({ kind, ie, names }) {
    const h = await this._open(), keys = [];
    for (const n of names) {
      const k = kind === 'VIEW' ? n : progKey(kind, n), r = h.schema.get(k);
      if (r && (kind !== 'VIEW' || r.view !== undefined)) keys.push(k); else if (!ie) fail(kind === 'VIEW' ? 'ER_BAD_TABLE_ERROR' : 'ER_SP_DOES_NOT_EXIST', $t`${kind} ${n} 不存在`);
    }
    if (keys.length) await this._upgrade((db, tx) => { for (const k of keys) tx.objectStore(SCHEMA).delete(k); });
    return OK();
  }
  async x_showroutine({ kind, name }) {
    const h = await this._open(), r = h.schema.get(kind === 'VIEW' ? name : progKey(kind, name));
    if (!r || (kind === 'VIEW' && r.view === undefined)) fail('ER_SP_DOES_NOT_EXIST', $t`${kind} ${name} 不存在`);
    const k = kind[0] + kind.slice(1).toLowerCase(); return table([k, `Create ${k}`], [[r.name ?? name, programText(r)]]);
  }
  /** 資料庫裡的檢視表、程序與觸發程序（給匯出用）：[{ kind, name, on, sql }]，依建立時需要的順序排列 */
  programs() {
    const job = this._q.then(async () => {
      const list = [...(await this._open()).schema.values()].filter(r => r.view !== undefined || r.kind);
      const rank = r => r.kind === 'FUNCTION' ? 0 : r.view !== undefined ? 1 : r.kind === 'PROCEDURE' ? 2 : 3;
      const views = list.filter(r => r.view !== undefined), deps = new Map(views.map(r => [r, views.filter(o => o !== r && usesTable(new Parser(r.view).query(), o.table))])), done = new Set();
      const visit = r => { if (done.has(r)) return; done.add(r); deps.get(r).forEach(visit); order.push(r); }, order = [];
      views.forEach(visit);
      return list.sort((a, b) => rank(a) - rank(b) || (a.view !== undefined ? order.indexOf(a) - order.indexOf(b) : a.seq - b.seq)).map(r => ({ kind: r.kind ?? 'VIEW', name: r.name ?? r.table, on: r.on, sql: programText(r) }));
    });
    this._q = job.catch(() => {}); return job;
  }
  async x_showroutines({ kind, like }) { return table(['Db', 'Name', 'Type'], [...(await this._open()).schema.values()].filter(r => r.kind === kind && likeF(like)(r.name)).map(r => [this.database, r.name, kind])); }
  async x_showtriggers({ like }) { return table(['Trigger', 'Event', 'Table', 'Statement', 'Timing'], [...(await this._open()).schema.values()].filter(r => r.trigger && likeF(like)(r.on)).map(r => [r.name, r.event, r.on, r.body, r.time])); }
  async x_showvars({ like }) { const n = ['autocommit', 'foreign_key_checks', 'last_insert_id', 'version', ...Object.keys(this.s.sys)].sort(); return table(['Variable_name', 'Value'], n.filter(likeF(like)).map(k => { const v = this.sysvar(k); return [k, ['autocommit', 'foreign_key_checks', 'unique_checks', 'sql_notes'].includes(k) ? (truth(v) ? 'ON' : 'OFF') : toStr(v)]; })); }
  async x_showwarnings() { return table(['Level', 'Code', 'Message'], this.s.warnings.map(w => [...w])); }
  async x_showprocess() { return table(['Id', 'User', 'Host', 'db', 'Command', 'State'], [[this.s.id, 'local', 'browser', this.database, 'Query', this.s.trx ? 'in transaction' : '']]); }
  async x_showcreatedb({ db }) { if (!(await listDatabases()).includes(db)) fail('ER_BAD_DB_ERROR', $t`未知的資料庫 '${db}'`); return table(['Database', 'Create Database'], [[db, `CREATE DATABASE ${escapeId(db)}`]]); }
  async x_alterdb({ db }) { if (!(await listDatabases()).includes(db)) fail('ER_BAD_DB_ERROR', $t`未知的資料庫 '${db}'`); return OK(); }
  async x_renametable({ list }) { for (const { from, to } of list) await this._exec({ t: 'alter', table: from, acts: [{ a: 'rename', to }] }); return OK(); }
  async x_showstatus({ like }) {
    const { names, matrix } = await this._info('TABLES', this.database), at = n => names.indexOf(n);
    return table(['Name', 'Engine', 'Rows', 'Collation', 'Comment'], matrix.filter(m => likeF(like)(m[at('TABLE_NAME')])).map(m => ['TABLE_NAME', 'ENGINE', 'TABLE_ROWS', 'TABLE_COLLATION', 'TABLE_COMMENT'].map(n => m[at(n)])));
  }
  /** CHECK TABLE 會重新檢查型別、CHECK 與外來鍵；OPTIMIZE、ANALYZE 沒有需要做的事 */
  async x_maintain({ op, tables }) {
    const h = await this._open(), out = [];
    for (const [i, t] of this._meta(h, tables).entries()) {
      const name = `${this.database}.${tables[i]}`, bad = [];
      if (op === 'check' && t.cols) {
        const parents = t.fks.filter(f => this._tables(h).includes(f.ref)), names = [t.name, ...parents.map(f => f.ref)];
        await this._tx(h, names, 'readonly', async tx => {
          const chk = rowCheck(t), test = async f => { try { await f(); } catch (e) { if (!(e instanceof SQLError)) throw e; if (bad.length < 20) bad.push(e.message); } };
          for (const v of await req(tx.objectStore(t.name).getAll())) await test(() => { for (const c of t.cols) if (!c.hidden) checked(c, v[c.name]); chk(v); });
          for (const f of parents) await test(() => verifyFk(tx, t, f, this._metaIn(tx, h, f.ref)));
        });
      }
      if (op === 'optimize') out.push([name, op, 'note', $t`儲存空間由瀏覽器管理，不需要最佳化`]);
      for (const m of bad) out.push([name, op, 'error', m]);
      out.push([name, op, 'status', bad.length ? 'Corrupt' : 'OK']);
    }
    return table(['Table', 'Op', 'Msg_type', 'Msg_text'], out);
  }
  /** information_schema 的資料表 */
  async _info(name, only) {
    const N = name.toUpperCase(), rows = [], names = INFO_COLS[N]?.split(' ') || fail('ER_UNKNOWN_TABLE', $t`未知的資料表 '${INFO_DB}.${name}'`), put = o => rows.push(names.map(n => o[n] ?? null));
    for (const db of only ? [only] : await listDatabases()) {
      if (N === 'SCHEMATA') { put({ CATALOG_NAME: 'def', SCHEMA_NAME: db, DEFAULT_CHARACTER_SET_NAME: 'utf8mb4', DEFAULT_COLLATION_NAME: 'utf8mb4_bin' }); continue; }
      const c = this._at(db), had = this._hs.has(db), h = await c._open(), S = { TABLE_CATALOG: 'def', TABLE_SCHEMA: db, CONSTRAINT_SCHEMA: db };
      for (const r of h.schema.values()) {
        if (N === 'VIEWS' && r.view !== undefined) put({ ...S, TABLE_NAME: r.table, VIEW_DEFINITION: r.view, IS_UPDATABLE: 'NO' });
        if (N === 'ROUTINES' && r.kind && !r.trigger) put({ ROUTINE_SCHEMA: db, ROUTINE_NAME: r.name, ROUTINE_TYPE: r.kind, ROUTINE_DEFINITION: r.src });
        if (N === 'TRIGGERS' && r.trigger) put({ TRIGGER_SCHEMA: db, TRIGGER_NAME: r.name, EVENT_MANIPULATION: r.event, EVENT_OBJECT_TABLE: r.on, ACTION_STATEMENT: r.body, ACTION_TIMING: r.time });
      }
      if (['VIEWS', 'ROUTINES', 'TRIGGERS'].includes(N)) { if (!had) this._close(db); continue; }
      for (const t of [...c._tables(h), ...(['TABLES', 'COLUMNS'].includes(N) ? c._views(h) : [])].sort()) {
        const d = await c._describe(t), T = { ...S, TABLE_NAME: t };
        if (N === 'TABLES') put({ ...T, TABLE_TYPE: d.view !== undefined ? 'VIEW' : 'BASE TABLE', ENGINE: d.view !== undefined ? null : 'IndexedDB', TABLE_ROWS: d.view !== undefined ? null : await c._tx(h, [t], 'readonly', tx => req(tx.objectStore(t).count())), TABLE_COLLATION: 'utf8mb4_bin', TABLE_COMMENT: d.view !== undefined ? 'VIEW' : d.comment ?? '' });
        if (N === 'COLUMNS') d.columns.forEach((x, i) => put({ ...T, COLUMN_NAME: x.name, ORDINAL_POSITION: i + 1, COLUMN_DEFAULT: x.default?.now ? 'CURRENT_TIMESTAMP' : x.default, IS_NULLABLE: x.nullable ? 'YES' : 'NO', DATA_TYPE: x.type.toLowerCase(), CHARACTER_MAXIMUM_LENGTH: /CHAR$/.test(x.type) ? x.args?.[0] : null, NUMERIC_PRECISION: REAL.has(x.type) ? x.args?.[0] : null, NUMERIC_SCALE: REAL.has(x.type) ? x.args?.[1] : null, COLLATION_NAME: TEXT.has(x.type) ? x.coll ?? 'utf8mb4_bin' : null, COLUMN_TYPE: typeText(x), COLUMN_KEY: x.key, EXTRA: extraText(x), COLUMN_COMMENT: x.comment ?? '', GENERATION_EXPRESSION: x.gen ?? '' }));
        const keys = [...(d.keyPath === null ? [] : [{ name: 'PRIMARY', keyPath: d.keyPath, unique: true }]), ...d.indexes];
        for (const k of keys) {
          if (N === 'STATISTICS') [].concat(k.keyPath).forEach((n, i) => put({ ...T, NON_UNIQUE: +!k.unique, INDEX_NAME: k.name, SEQ_IN_INDEX: i + 1, COLUMN_NAME: k.parts?.[i][0] === '(' ? null : n, EXPRESSION: k.parts?.[i][0] === '(' ? n : null, INDEX_TYPE: 'BTREE' }));
          if (N === 'KEY_COLUMN_USAGE' && k.unique) [].concat(k.keyPath).forEach((n, i) => put({ ...T, CONSTRAINT_NAME: k.name, COLUMN_NAME: n, ORDINAL_POSITION: i + 1 }));
          if (N === 'TABLE_CONSTRAINTS' && k.unique) put({ ...T, CONSTRAINT_NAME: k.name, CONSTRAINT_TYPE: k.name === 'PRIMARY' ? 'PRIMARY KEY' : 'UNIQUE' });
        }
        for (const f of d.foreignKeys || []) {
          if (N === 'KEY_COLUMN_USAGE') f.cols.forEach((n, i) => put({ ...T, CONSTRAINT_NAME: f.name, COLUMN_NAME: n, ORDINAL_POSITION: i + 1, REFERENCED_TABLE_SCHEMA: db, REFERENCED_TABLE_NAME: f.ref, REFERENCED_COLUMN_NAME: f.refCols[i] }));
          if (N === 'TABLE_CONSTRAINTS') put({ ...T, CONSTRAINT_NAME: f.name, CONSTRAINT_TYPE: 'FOREIGN KEY' });
          if (N === 'REFERENTIAL_CONSTRAINTS') put({ ...T, CONSTRAINT_NAME: f.name, UPDATE_RULE: f.onUpdate, DELETE_RULE: f.onDelete, REFERENCED_TABLE_NAME: f.ref });
        }
        for (const k of d.checks || []) { if (N === 'TABLE_CONSTRAINTS') put({ ...T, CONSTRAINT_NAME: k.name, CONSTRAINT_TYPE: 'CHECK' }); if (N === 'CHECK_CONSTRAINTS') put({ ...T, CONSTRAINT_NAME: k.name, CHECK_CLAUSE: k.expr }); }
      }
      if (!had) this._close(db);
    }
    return { names, matrix: rows };
  }

  /* 結構 */

  async x_showdb(q) { return table(['Database'], (await listDatabases()).filter(likeF(q.like)).map(n => [n])); }
  async x_showtables(q) {
    const h = await this._open(), views = this._views(h), names = [...this._tables(h), ...views].sort().filter(likeF(q.like));
    return table(['Tables_in_' + this.database, ...(q.full ? ['Table_type'] : [])], names.map(n => q.full ? [n, views.includes(n) ? 'VIEW' : 'BASE TABLE'] : [n]));
  }
  async x_use(q) {
    if (!(await listDatabases()).includes(q.db)) fail('ER_BAD_DB_ERROR', $t`未知的資料庫 '${q.db}'`);
    this._close(this.database ?? undefined); this.database = q.db; return OK();
  }
  async x_createdb(q) {
    if ((await listDatabases()).includes(q.db)) { if (q.ine) return OK(); fail('ER_DB_CREATE_EXISTS', $t`無法建立資料庫 '${q.db}'：已經存在`); }
    (await openDB(q.db, 1, () => {})).close(); return OK(1);
  }
  async x_dropdb(q) {
    if (!(await listDatabases()).includes(q.db)) { if (q.ie) return OK(); fail('ER_DB_DROP_EXISTS', $t`無法刪除資料庫 '${q.db}'：不存在`); }
    this._close(q.db);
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
    const h = await this._open(), view = h.schema.get(name);
    if (view?.view !== undefined) {
      const { cols } = await this._shape(new Parser(view.view).query());
      return { name, view: view.view, managed: true, keyPath: null, auto: false, columns: cols.map((c, i) => ({ ...c, name: view.cols?.[i] ?? c.name, key: '' })), indexes: [], fulltext: [], foreignKeys: [], checks: [], triggers: [] };
    }
    const [t] = this._meta(h, [name]);
    const columns = t.cols ? cleanCols(t.cols) : await this._tx(h, [name], 'readonly', async tx => inferCols(t, await req(tx.objectStore(name).getAll(null, 200))));
    const pk = [].concat(t.keyPath ?? []), hidden = new Map(columns.filter(c => c.hidden).map(c => [c.name, `(${c.gen})`]));
    for (const c of columns) {
      const ix = t.indexes.filter(x => [].concat(x.keyPath)[0] === c.name);
      c.key = pk.includes(c.name) ? 'PRI' : ix.some(x => x.unique && !Array.isArray(x.keyPath)) ? 'UNI' : ix.length ? 'MUL' : '';
      if (t.auto && pk[0] === c.name) c.auto = true;
    }
    const show = n => hidden.get(n) ?? n; // 運算式索引顯示運算式，而不是內部的隱藏欄位
    const indexes = t.indexes.map(x => ({ ...x, keyPath: Array.isArray(x.keyPath) ? x.keyPath.map(show) : show(x.keyPath), parts: [].concat(x.keyPath).map(n => hidden.get(n) ?? escapeId(n)) }));
    const triggers = [...h.schema.values()].filter(r => r.trigger && r.on === name).map(r => ({ name: r.name, time: r.time, event: r.event, body: r.body }));
    return { name, managed: !!t.cols, keyPath: t.keyPath, auto: t.auto, columns: columns.filter(c => !c.hidden), indexes, fulltext: structuredClone(t.ft), foreignKeys: structuredClone(t.fks), checks: structuredClone(t.checks), comment: t.comment, triggers };
  }
  async x_describe(q) {
    const d = await this._describe(q.table);
    return table(['Field', 'Type', 'Null', 'Key', 'Default', 'Extra'], d.columns.map(c => [c.name, typeText(c), c.nullable ? 'YES' : 'NO', c.key, c.default?.now ? 'CURRENT_TIMESTAMP' : c.default ?? null, extraText(c)]));
  }
  async x_showindex(q) {
    const d = await this._describe(q.table), rows = [];
    const put = (n, kp, u, m) => [].concat(kp).forEach((c, i) => rows.push([q.table, u ? 0 : 1, n, i + 1, c, m]));
    if (d.keyPath !== null) put('PRIMARY', d.keyPath, true, 'BTREE');
    for (const x of d.indexes) put(x.name, x.keyPath, x.unique, x.multiEntry ? 'MULTIENTRY' : 'BTREE');
    for (const x of d.fulltext) put(x.name, x.cols, false, 'FULLTEXT');
    return table(['Table', 'Non_unique', 'Key_name', 'Seq_in_index', 'Column_name', 'Index_type'], rows);
  }
  async x_showcreate(q) {
    const h = await this._open(); if (h.schema.get(q.table)?.view !== undefined) return this.x_showroutine({ kind: 'VIEW', name: q.table });
    const d = await this._describe(q.table), id = escapeId, L = [];
    for (const c of d.columns) L.push('  ' + colText(c));
    if (d.keyPath !== null) L.push(`  PRIMARY KEY (${[].concat(d.keyPath).map(id).join(', ')})`);
    for (const x of d.indexes) L.push(`  ${x.unique ? 'UNIQUE ' : ''}KEY ${id(x.name)} (${x.parts.join(', ')})`);
    for (const x of d.fulltext) L.push(`  FULLTEXT KEY ${id(x.name)} (${x.cols.map(id).join(', ')})`);
    for (const f of d.foreignKeys) L.push(`  CONSTRAINT ${id(f.name)} FOREIGN KEY (${f.cols.map(id).join(', ')}) REFERENCES ${id(f.ref)} (${f.refCols.map(id).join(', ')})` + [['DELETE', f.onDelete], ['UPDATE', f.onUpdate]].map(([k, a]) => a === 'NO ACTION' ? '' : ` ON ${k} ${a}`).join(''));
    for (const c of d.checks) L.push(`  CONSTRAINT ${id(c.name)} CHECK (${c.expr})${c.enforced ? '' : ' NOT ENFORCED'}`);
    return table(['Table', 'Create Table'], [[q.table, `CREATE TABLE ${id(q.table)} (\n${L.join(',\n')}\n)${d.comment ? ' COMMENT=' + quote(d.comment) : ''}`]]);
  }

  async x_create(q) {
    const h = await this._open();
    if (q.table === SCHEMA) fail('ER_WRONG_TABLE_NAME', $t`這是保留的資料表名稱`);
    if (h.db.objectStoreNames.contains(q.table)) { if (q.ine) return OK(); fail('ER_TABLE_EXISTS_ERROR', $t`資料表 '${q.table}' 已經存在`); }
    if (h.schema.get(q.table)?.view !== undefined) fail('ER_TABLE_EXISTS_ERROR', $t`檢視表 '${q.table}' 已經存在`);
    if (q.like) return this._like(h, q);
    let res = null;
    if (q.sel) { // CREATE TABLE … AS SELECT
      res = await this._shape(q.sel); q = { ...q, cols: [...q.cols] };
      for (const c of res.cols) if (!findCol(q.cols, c.name)) q.cols.push(c);
      derived({ names: res.names, matrix: [] }, q.table);
    }
    if (q.opts.COLLATE) for (const c of q.cols) if (TEXT.has(c.type)) c.coll ??= q.opts.COLLATE;
    if (!q.cols.length) fail('ER_TABLE_MUST_HAVE_COLUMNS', $t`資料表至少需要一個欄位`);
    const find = n => q.cols.find(c => c.name.toLowerCase() === n.toLowerCase()) || fail('ER_KEY_COLUMN_DOES_NOT_EXIST', $t`索引欄位 '${n}' 不存在`);
    const pk = q.pk && q.pk.map(n => { const c = find(n); c.nullable = false; return c; });
    const auto = q.cols.filter(c => c.auto);
    if (auto.length && (auto.length > 1 || !pk || pk.length > 1 || pk[0] !== auto[0])) fail('ER_WRONG_AUTO_KEY', $t`AUTO_INCREMENT 只能用在單一欄位的主鍵`);
    if (auto.length && !INT.has(auto[0].type)) fail('ER_WRONG_FIELD_SPEC', $t`AUTO_INCREMENT 欄位必須是整數`);
    if (pk?.some(c => c.gen !== undefined)) unsupported($t`產生欄位不能當主鍵`);
    const ft = q.idx.filter(x => x.ft).map(x => ftIndex(x, q.cols)), idx = q.idx.filter(x => !x.ft).map(x => ({ ...x, cols: indexCols(x, q.cols) }));
    checkKeyable(q.cols, [...(pk || []).map(c => c.name), ...idx.flatMap(x => x.cols)]);
    if (new Set([...idx, ...ft].map(x => x.name)).size < idx.length + ft.length) fail('ER_DUP_KEYNAME', $t`索引名稱重複`);
    const cols = cleanCols(q.cols), keyPath = pk ? (pk.length > 1 ? pk.map(c => c.name) : pk[0].name) : null;
    const self = { name: q.table, cols, keyPath, auto: auto.length > 0, indexes: idx.map(x => ({ name: x.name, keyPath: x.cols.length > 1 ? x.cols : x.cols[0], unique: x.unique })), fks: [], checks: [], ft, comment: q.opts.COMMENT };
    for (const fk of q.fks) addConstraint(self, 'fk', fk);
    for (const c of q.checks) addConstraint(self, 'check', c);
    const refs = this._refsTo(h, q.table); // 關閉外來鍵檢查時，子表可能比父表先建立
    this._validate(h, self, new Set(self.fks), refs);
    await this._make(h, self, q.opts.AUTO_INCREMENT, refs);
    if (res) try { return await this.x_insert({ table: q.table, cols: res.names, rows: null, sel: null, obj: null, dup: null, res }); } catch (e) { await this.x_drop({ tables: [q.table], ie: true }); throw e; }
    return OK();
  }
  async _like(h, q) {
    const c = this._at(q.like.db ?? (this.s.temps.has(q.like.name) && q.like.name !== q.table ? this.s.tmpdb : q.like.def ?? this.database)), [t] = c._meta(await c._open(), [q.like.name]);
    if (!t.cols) unsupported($t`此資料表沒有欄位定義，不能用 LIKE 複製`);
    const self = { ...t, name: q.table, cols: cleanCols(t.cols), fks: [], checks: [] };
    for (const k of t.checks) addConstraint(self, 'check', { ...k, name: null });
    await this._make(h, self, 0, []); return OK();
  }
  async _make(h, self, next, refs) {
    const { keyPath } = self;
    await this._upgrade((db, tx) => {
      // 沒有主鍵時由 IndexedDB 自動編號，可用 _key 讀取
      const st = db.createObjectStore(self.name, keyPath !== null ? { keyPath, autoIncrement: self.auto } : { autoIncrement: true });
      if (next > 1 && self.auto) bump(st, keyPath, next);
      for (const x of self.indexes) makeIndex(st, x);
      const s = schemaStore(db, tx);
      s.put(schemaRow(self));
      for (const r of refs) s.put(h.schema.get(r.table));
    });
  }
  /**
   * 檢查表定義裡的 CHECK 與外來鍵（含其他表對它的參照），必要時補上外來鍵欄位的索引。
   * self 是變更後的定義，fresh 是這次新增的外來鍵，refs 是其他表參照它的外來鍵
   */
  _validate(h, self, fresh, refs) {
    for (const c of self.checks) {
      try { compileCheck(c, self); } catch (e) { fail(e.code === 'ER_BAD_FIELD_ERROR' ? 'ER_DEPENDENT_BY_CHECK_CONSTRAINT' : e.code, $t`CHECK 條件 '${c.name}'：${e.message}`); }
    }
    for (const c of self.cols) if (c.gen !== undefined) {
      try { compileGen(c, self); } catch (e) { fail(e.code === 'ER_BAD_FIELD_ERROR' ? 'ER_DEPENDENT_BY_GENERATED_COLUMN' : e.code, $t`${c.hidden ? 'INDEX' : c.name} 的運算式 '${c.gen}'：${e.message}`); }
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
      const s = db.objectStoreNames.contains(SCHEMA) ? tx.objectStore(SCHEMA) : null;
      for (const n of new Set(names)) { db.deleteObjectStore(n); s?.delete(n); for (const r of h.schema.values()) if (r.trigger && r.on === n) s.delete(r.table); }
    }, names);
    if (this.database === this.s.tmpdb) for (const n of names) this.s.temps.delete(n);
    return OK();
  }
  async x_alter(q) {
    const h = await this._open(), [t] = this._meta(h, [q.table]);
    let cols = t.cols && cleanCols(t.cols), name = q.table, pk = [].concat(t.keyPath ?? []), auto = t.auto, recheck = false, multi = Array.isArray(t.keyPath);
    const idx = new Map(t.indexes.map(x => [x.name, x])), steps = []; // 每個 step 收到 { db, tx, st }
    const self = { fks: structuredClone(t.fks), checks: structuredClone(t.checks), ft: structuredClone(t.ft), comment: t.comment }, fresh = new Set(), verify = new Set();
    const kin = structuredClone(this._refsTo(h, q.table)); // 其他表參照這張表的外來鍵，改名時一併更新
    const col = n => findCol(cols, n) || fail('ER_BAD_FIELD_ERROR', $t`未知的欄位 '${n}'`);
    const place = (c, pos) => {
      if (!pos) return;
      cols = cols.filter(x => x !== c);
      cols.splice(pos.first ? 0 : cols.indexOf(col(pos.after)) + 1, 0, c);
    };
    const need = () => { if (!cols) unsupported($t`此資料表沒有欄位定義，無法修改欄位`); };
    const kp = () => !pk.length ? null : multi ? [...pk] : pk[0];
    const refill = () => { const f = filler({ name, cols: cleanCols(cols) }); steps.push(x => eachRow(x.st, f)); };
    const addPk = names => {
      need(); if (pk.length) fail('ER_MULTIPLE_PRI_KEY', $t`定義了多個主鍵`);
      const list = names.map(n => findCol(cols, n) || fail('ER_KEY_COLUMN_DOES_NOT_EXIST', $t`索引欄位 '${n}' 不存在`)); checkKeyable(cols, list.map(c => c.name));
      if (list.some(c => c.gen !== undefined)) unsupported($t`產生欄位不能當主鍵`);
      for (const c of list) c.nullable = false;
      pk = list.map(c => c.name); multi = pk.length > 1; auto = list.length === 1 && !!list[0].auto;
      const key = kp(), gen = auto, had = [...idx.values()];
      steps.push(x => rebuild(x, key, gen, had, v => { if (!gen) for (const n of [].concat(key)) if (isNil(v[n])) fail('ER_INVALID_USE_OF_NULL', $t`欄位 '${n}' 含有 NULL，不能改為 NOT NULL`); }));
    };
    const addCons = (kind, d) => { const x = addConstraint({ ...self, name }, kind, d); if (kind === 'fk') { fresh.add(x); verify.add(x); } else recheck = true; };
    for (const a0 of q.acts) {
      const a = { ...a0, col: a0.col && { ...a0.col } };
      if ((a.a === 'addcol' || a.a === 'modcol') && a.unique) a.idx = { name: a.col.name, cols: [a.col.name], unique: true };
      if (a.a === 'addcol') {
        if (!cols) unsupported($t`此資料表沒有欄位定義，直接 INSERT 或 UPDATE 新欄位即可`);
        if (findCol(cols, a.col.name)) fail('ER_DUP_FIELDNAME', $t`欄位名稱重複 '${a.col.name}'`);
        const c = a.col;
        if (c.auto && !a.pk) fail('ER_WRONG_AUTO_KEY', $t`AUTO_INCREMENT 只能用在單一欄位的主鍵`);
        if (c.auto && !INT.has(c.type)) fail('ER_WRONG_FIELD_SPEC', $t`AUTO_INCREMENT 欄位必須是整數`);
        if (c.gen !== undefined || c.auto) { cols.push(c); place(c, a.pos); if (c.auto) addPk([c.name]); else refill(); }
        let dv = c.gen !== undefined || c.auto ? null : c.default?.now ? coerce(c, new Date()) : c.default;
        if (dv === null && !c.nullable && c.gen === undefined && !c.auto) dv = INT.has(c.type) || REAL.has(c.type) ? 0 : TEXT.has(c.type) ? (c.type === 'ENUM' ? c.args[0] : '') : fail('ER_NO_DEFAULT_FOR_FIELD', $t`NOT NULL 欄位 '${c.name}' 需要 DEFAULT`);
        if (!cols.includes(c)) { cols.push(c); place(c, a.pos); }
        if (dv !== null) steps.push(x => eachRow(x.st, v => { v[c.name] = dv; }));
        if (a.pk && !c.auto) addPk([c.name]);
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
          if (c.gen !== undefined) { delete v[was]; return; }
          const x = v[was] ?? null, y = retyped ? coerce(c, x) : x;
          if (y === null && !c.nullable) fail('ER_INVALID_USE_OF_NULL', $t`欄位 '${now}' 含有 NULL，不能改為 NOT NULL`);
          delete v[was]; if (y !== null) v[now] = y;
        };
        const hit = [...idx.values()].filter(x => [].concat(x.keyPath).includes(was));
        checkKeyable(cols, inPk || hit.length ? [now] : []);
        if (renamed) {
          for (const x of hit) idx.set(x.name, { ...x, keyPath: Array.isArray(x.keyPath) ? x.keyPath.map(swap) : now });
          for (const k of self.checks) k.expr = rewriteExpr(k.expr, name, was, now);
          for (const k of cols) if (k.gen !== undefined && k !== c) k.gen = rewriteExpr(k.gen, name, was, now);
          for (const k of self.ft) k.cols = k.cols.map(swap);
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
          auto = c.auto; const key = kp(), list = [...idx.values()], gen = auto;
          steps.push(x => rebuild(x, key, gen, list, conv));
        } else if (renamed || retyped || (old.nullable && !c.nullable) || c.gen !== old.gen) {
          const list = renamed ? hit.map(x => idx.get(x.name)) : [];
          steps.push(async x => {
            for (const i of list) x.st.deleteIndex(i.name);
            await eachRow(x.st, conv);
            for (const i of list) makeIndex(x.st, i);
          });
        }
        if (cols.some(c => c.gen !== undefined)) refill();
      }
      if (a.a === 'dropcol') {
        if (!cols) unsupported($t`此資料表沒有欄位定義，無法 DROP COLUMN`);
        const c = findCol(cols, a.name) || fail('ER_CANT_DROP_FIELD_OR_KEY', $t`欄位 '${a.name}' 不存在`);
        if (pk.includes(c.name)) unsupported($t`不能移除主鍵欄位`);
        if (cols.length === 1) fail('ER_CANT_REMOVE_ALL_FIELDS', $t`不能移除最後一個欄位，請改用 DROP TABLE`);
        cols = cols.filter(x => x !== c);
        self.ft = self.ft.map(x => ({ ...x, cols: x.cols.filter(n => n !== c.name) })).filter(x => x.cols.length);
        const gone = [...idx.values()].filter(x => [].concat(x.keyPath).includes(c.name)).map(x => x.name);
        gone.forEach(n => idx.delete(n));
        steps.push(x => { gone.forEach(n => x.st.deleteIndex(n)); return eachRow(x.st, v => { delete v[c.name]; }); });
      }
      if (a.idx) {
        const x = { ...a.idx };
        if (idx.has(x.name) || self.ft.some(f => f.name === x.name)) fail('ER_DUP_KEYNAME', $t`索引名稱重複 '${x.name}'`);
        if (x.ft) { need(); self.ft.push(ftIndex(x, cols)); continue; }
        if (cols) { const n = cols.length; x.cols = indexCols(x, cols); checkKeyable(cols, x.cols); if (cols.length > n) refill(); }
        else x.cols = x.cols.map(s => s.expr ? unsupported($t`此資料表沒有欄位定義，不能建立運算式索引`) : s.col ?? s);
        const def = { name: x.name, keyPath: x.cols.length > 1 ? x.cols : x.cols[0], unique: x.unique };
        idx.set(x.name, def);
        steps.push(x => { makeIndex(x.st, def); });
      }
      if (a.a === 'dropindex') {
        const f = self.ft.findIndex(x => x.name === a.name); if (f >= 0) { self.ft.splice(f, 1); continue; }
        const own = [].concat(idx.get(a.name)?.keyPath ?? []).filter(n => cols?.some(c => c.hidden && c.name === n));
        if (own.length) { cols = cols.filter(c => !own.includes(c.name)); steps.push(x => { x.st.deleteIndex(a.name); return eachRow(x.st, v => { for (const n of own) delete v[n]; }); }); idx.delete(a.name); continue; }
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
      if (a.a === 'addpk') addPk(a.cols);
      if (a.a === 'droppk') {
        need(); if (!pk.length) fail('ER_CANT_DROP_FIELD_OR_KEY', $t`索引 '${'PRIMARY'}' 不存在`);
        if (col(pk[0]).auto) fail('ER_WRONG_AUTO_KEY', $t`請先用 MODIFY 移除 AUTO_INCREMENT，再移除主鍵`);
        pk = []; multi = auto = false; const had = [...idx.values()];
        steps.push(x => rebuild(x, null, false, had, () => {}));
      }
      if (a.a === 'renindex') {
        const x = idx.get(a.name), f = self.ft.find(x => x.name === a.name);
        if (idx.has(a.to) || self.ft.some(x => x.name === a.to)) fail('ER_DUP_KEYNAME', $t`索引名稱重複 '${a.to}'`);
        if (f) f.name = a.to; else if (!x) fail('ER_CANT_DROP_FIELD_OR_KEY', $t`索引 '${a.name}' 不存在`);
        else { idx.delete(a.name); idx.set(a.to, { ...x, name: a.to }); steps.push(c => { c.st.index(a.name).name = a.to; }); }
      }
      if (a.a === 'setdef') { need(); const c = col(a.name); if (c.gen !== undefined || c.auto) fail('ER_INVALID_DEFAULT', $t`欄位 '${c.name}' 不能設定預設值`); c.default = a.v === null || a.v.now ? a.v : coerce(c, a.v); }
      if (a.a === 'enforce') { const c = self.checks.find(x => x.name.toLowerCase() === a.name.toLowerCase()) || fail('ER_CANT_DROP_FIELD_OR_KEY', $t`條件約束 '${a.name}' 不存在`); c.enforced = a.on; if (a.on) recheck = true; }
      if (a.a === 'convert') { need(); for (const c of cols) if (TEXT.has(c.type)) { if (a.coll) c.coll = a.coll; else delete c.coll; } }
      if (a.a === 'opt') {
        if (a.k === 'COMMENT') { need(); self.comment = a.v; }
        if (a.k === 'AUTO_INCREMENT') { if (!auto) fail('ER_WRONG_AUTO_KEY', $t`AUTO_INCREMENT 只能用在單一欄位的主鍵`); const key = pk[0]; steps.push(async x => { const top = (await req(x.st.openKeyCursor(null, 'prev')))?.key ?? 0; if (a.v - 1 > top) await bump(x.st, key, a.v); }); }
      }
      if (a.a === 'rename') {
        if (a.to === SCHEMA || (a.to !== name && (h.db.objectStoreNames.contains(a.to) || h.schema.has(a.to)))) fail('ER_TABLE_EXISTS_ERROR', $t`資料表 '${a.to}' 已經存在`);
        for (const k of self.fks) if (k.ref === name) k.ref = a.to;
        for (const k of kin) k.fk.ref = a.to;
        name = a.to; steps.push(x => { x.st.name = a.to; });
      }
    }
    if (cols) {
      Object.assign(self, { name, cols, auto, keyPath: kp(), indexes: [...idx.values()] });
      const before = self.indexes.length;
      this._validate(h, self, fresh, name === q.table ? kin : [...kin, ...this._refsTo(h, name)]);
      for (const x of self.indexes.slice(before)) steps.push(c => { makeIndex(c.st, x); });
    }
    await this._upgrade(async (db, tx) => {
      const x = { db, tx, st: tx.objectStore(q.table) };
      for (const f of steps) await f(x);
      if (!cols) return;
      const s = schemaStore(db, tx);
      if (name !== q.table) { s.delete(q.table); for (const r of h.schema.values()) if (r.trigger && r.on === q.table) s.put({ ...r, on: name }); }
      s.put(schemaRow(self));
      for (const n of new Set(kin.map(k => k.table))) s.put({ ...h.schema.get(n), fks: h.schema.get(n).fks.map(f => kin.find(k => k.table === n && k.fk.name === f.name)?.fk || f) });
      if (recheck && self.checks.length) { const check = rowCheck(self); for (const v of await req(x.st.getAll())) check(v); }
      if (this.fkChecks) for (const v of verify) {
        const fk = v.fk || v, child = v.fk ? this._metaIn(tx, h, v.table) : self, parent = fk.ref === name ? self : db.objectStoreNames.contains(fk.ref) ? this._metaIn(tx, h, fk.ref) : null;
        if (parent) await verifyFk(tx, child, fk, parent);
      }
    }, [q.table]);
    if (name !== q.table && this.database === this.s.tmpdb) { this.s.temps.delete(q.table); this.s.temps.add(name); }
    return OK();
  }
  _metaIn(tx, h, name) { return describeStore(tx.objectStore(name), h.schema.get(name)); }
}

/* ───────────── 條件約束 ───────────── */

const findCol = (cols, n) => cols.find(c => c.name.toLowerCase() === n.toLowerCase());
const makeIndex = (st, x) => st.createIndex(x.name, x.keyPath, { unique: x.unique, multiEntry: !!x.multiEntry });
const schemaRow = t => ({ table: t.name, columns: cleanCols(t.cols), fks: t.fks, checks: t.checks, ...(t.ft?.length && { ft: t.ft }), ...(t.comment && { comment: t.comment }) });
/** 讓下一個自動編號從 next 開始：IndexedDB 會跳過曾經寫入過的編號 */
const bump = async (st, key, next) => { await req(st.put({ [key]: next - 1 })); await req(st.delete(next - 1)); };

/** 產生欄位與運算式索引的運算式 */
function compileGen(c, tbl) {
  const p = new Parser(c.gen), e = p.expr();
  if (p.tok.t !== 'eof') p.err();
  if (has(e, x => x.t === 'sub' || x.sub || ['agg', 'win', 'uvar', 'assign', 'udf'].includes(x.t) || (x.t === 'fn' && (['RAND', 'UUID', 'NOW', 'CURDATE', 'CURTIME', 'SYSDATE'].includes(x.name) || Object.hasOwn(INFO, x.name))))) unsupported($t`產生欄位與索引的運算式必須由同一列的欄位算出，不可使用子查詢、變數或 NOW()、RAND() 這類函式`);
  return compile(e, { ...EMPTY_SCOPE, tables: [{ ...tbl, rows: undefined, alias: tbl.name }] });
}
/** 計算一列的產生欄位，直接寫入 v */
function filler(tbl) {
  const list = (tbl.cols || []).filter(c => c.gen !== undefined).map(c => ({ c, f: compileGen(c, tbl) }));
  return v => { for (const { c, f } of list) { const x = f({ r: [v], k: [] }), y = c.type === 'ANY' ? (typeof x === 'boolean' ? +x : x && typeof x === 'object' && !isDate(x) ? JSON.stringify(x) : x) : coerce(c, x); if (isNil(y)) delete v[c.name]; else v[c.name] = y; } };
}
/** 運算式結果的型別；無法確定時為 ANY，索引只用來檢查唯一性而不用來查詢 */
function exprType(e, cols) {
  if (e.t === 'col') { const c = !e.q.length && findCol(cols, e.n); return c && c.type !== 'JSON' && !BIN.has(c.type) ? c.type : 'ANY'; }
  if (e.t === 'bin') return ['+', '-', '*', '/', '%', 'DIV'].includes(e.op) ? 'DOUBLE' : 'ANY';
  if (e.t !== 'fn') return 'ANY';
  if (e.name === 'CAST') { const { v } = e.args[1]; return v === 'SIGNED' ? 'BIGINT' : v === 'CHAR' ? 'TEXT' : v === 'DATE' || v === 'DATETIME' ? v : /^DEC/.test(v) ? 'DOUBLE' : 'ANY'; }
  if (/^(LOWER|UPPER|LCASE|UCASE|CONCAT|CONCAT_WS|LEFT|RIGHT|SUBSTRING|SUBSTR|MID|TRIM|LTRIM|RTRIM|REPLACE|REVERSE|JSON_UNQUOTE|JSON_VALUE|MD5|SHA1|SHA2|HEX|DATE_FORMAT|SUBSTRING_INDEX|SOUNDEX)$/.test(e.name)) return 'TEXT';
  if (/^(YEAR|MONTH|DAY|DAYOFMONTH|DAYOFWEEK|WEEKDAY|QUARTER|HOUR|MINUTE|SECOND|LENGTH|CHAR_LENGTH|FLOOR|CEIL|ROUND|ABS|MOD|DATEDIFF|TO_DAYS|JSON_LENGTH|ST_X|ST_Y)$/.test(e.name)) return 'DOUBLE';
  return e.name === 'DATE' || e.name === 'LAST_DAY' ? 'DATE' : 'ANY';
}
/** 索引欄位的實際名稱。運算式、UNIQUE 的前綴長度與不分大小寫的 UNIQUE 會加上隱藏的產生欄位 */
function indexCols(x, cols) {
  return x.cols.map((s, i) => {
    let { expr } = s; const c = expr ? null : findCol(cols, s.col ?? s) || fail('ER_KEY_COLUMN_DOES_NOT_EXIST', $t`索引欄位 '${s.col ?? s}' 不存在`);
    if (c && x.unique && TEXT.has(c.type)) {
      if (s.len) expr = `LEFT(${escapeId(c.name)}, ${s.len})`;
      if (c.coll?.endsWith('_ci')) expr = `LOWER(${expr || escapeId(c.name)})`;
    }
    if (!expr) return c.name;
    let name = `__fx_${x.name}_${i + 1}`; while (findCol(cols, name)) name += '_';
    cols.push({ name, type: exprType(new Parser(expr).expr(), cols), args: null, nullable: true, default: null, auto: false, gen: expr, hidden: true });
    return name;
  });
}
const ftIndex = (x, cols) => ({ name: x.name, cols: x.cols.map(n => { const c = findCol(cols, n) || fail('ER_KEY_COLUMN_DOES_NOT_EXIST', $t`索引欄位 '${n}' 不存在`); return TEXT.has(c.type) ? c.name : fail('ER_BAD_FT_COLUMN', $t`欄位 '${n}' 不是文字，不能使用 FULLTEXT`); }) });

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
  constructor(conn, h, tx, metas, undo) {
    this.conn = conn; this.h = h; this.undo = undo; this.fills = new Map(); this.trigs = new Map();
    this.tx = tx; this.on = conn.fkChecks; this.t = new Map(metas.map(t => [t.name, t]));
    this.pend = new Map(); this.seen = new Set(); this.checks = new Map();
  }
  /** 計算產生欄位 */
  fill(t, v) { if (!this.fills.has(t.name)) this.fills.set(t.name, filler(t)); this.fills.get(t.name)(v); }
  triggers(t, time, event) {
    const k = `${time} ${event} ${t.name}`;
    if (!this.trigs.has(k)) this.trigs.set(k, [...this.h.schema.values()].filter(r => r.trigger && r.on === t.name && r.time === time && r.event === event).sort((a, b) => a.seq - b.seq).map(programOf));
    return this.trigs.get(k);
  }
  async fire(time, event, t, now, old) {
    for (const ast of this.triggers(t, time, event)) {
      const { conn } = this; if (conn.s.depth >= 32) fail('ER_SP_RECURSION_LIMIT', $t`預存程序的呼叫超過 100 層`);
      const c = conn._in(this.h, this.tx, this.undo, [...(conn._cur?.busy || []), t.name]); conn.s.depth++;
      try { await c._drive(execStmt(ast.body, new Env(null, { new: now, old, tbl: t, time })), []); } finally { conn.s.depth--; }
    }
  }
  async before(event, t, now, old = null) {
    this.fill(t, now);
    if (!this.triggers(t, 'BEFORE', event).length) return;
    await this.fire('BEFORE', event, t, now, old);
    dropNulls(now); this.fill(t, now);
    for (const c of t.cols) if (!c.nullable && !c.auto && c.gen === undefined && isNil(now[c.name])) fail('ER_BAD_NULL_ERROR', $t`欄位 '${c.name}' 不可為 NULL`);
  }
  after(event, t, now, old = null) { return this.fire('AFTER', event, t, now, old); }
  /** 由敘述直接刪除的列：會觸發 DELETE 觸發程序（外來鍵連鎖刪除則不會，與 MySQL 相同） */
  async remove(t, rows) {
    for (const x of rows) await this.fire('BEFORE', 'DELETE', t, null, x.v);
    await this.del(t, rows);
    for (const x of rows) await this.fire('AFTER', 'DELETE', t, null, x.v);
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
    for (const { k, v } of rows) this.undo.push({ t: t.name, k, v });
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
      this.fill(t, n); this.check(t, n);
      if (t.keyPath === null) { puts.push({ n, k }); continue; }
      const nk = keyOf(n, t.keyPath);
      try { indexedDB.cmp(nk, nk); } catch { fail('ER_BAD_NULL_ERROR', $t`主鍵不可為 NULL 或無效的值`); }
      if (keyEq(nk, k)) puts.push({ n }); else moves.push({ n, k });
    }
    for (const m of moves) await req(st.delete(m.k));
    for (const { k, v } of list) this.undo.push({ t: t.name, k, v });
    const go = async (r, n, k) => {
      const err = await new Promise((ok, no) => {
        r.onsuccess = () => ok(null);
        r.onerror = ev => { if (isDupErr(r.error)) { ev.preventDefault(); ev.stopPropagation(); ok(r.error); } else no(r.error); };
      });
      if (err) throw dupError(await conflict(st, t, n, undefined, k));
    };
    for (const { n, k } of puts) await go(k === undefined ? st.put(n) : st.put(n, k), n, k ?? (t.keyPath !== null ? keyOf(n, t.keyPath) : undefined));
    for (const m of moves) { await go(st.add(m.n), m.n); this.undo.push({ t: t.name, k: keyOf(m.n, t.keyPath) }); }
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
  const st = db.createObjectStore(tmp, keyPath === null ? { autoIncrement: true } : { keyPath, autoIncrement: !!auto });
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
  if (auto && old.autoIncrement && old.keyPath !== null) {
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
    name: st.name, alias: st.name, keyPath: st.keyPath && typeof st.keyPath === 'object' ? [...st.keyPath] : st.keyPath, auto: st.autoIncrement, cols: rec?.columns || null, fks: rec?.fks || [], checks: rec?.checks || [], ft: rec?.ft || [], comment: rec?.comment,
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

/** GROUP BY … WITH ROLLUP：依分組欄位排序，每一層後面加上小計，最後是總計 */
function rollup(rows, gf) {
  const rec = (rs, d) => {
    if (d === gf.length) return [{ ...rs[0], g: rs, roll: d }];
    const m = new Map();
    for (const c of rs) { const v = gf[d](c), k = groupKey([v]), g = m.get(k); g ? g.rs.push(c) : m.set(k, { v, rs: [c] }); }
    return [...[...m.values()].sort((a, b) => sortCmp(a.v, b.v)).flatMap(g => rec(g.rs, d + 1)), { ...rs[0], g: rs, roll: d }];
  };
  return rows.length ? rec(rows, 0) : [];
}
const multiQuery = q => ({ t: 'select', windows: new Map(), distinct: false, items: [], from: q.multi.from, joins: q.multi.joins, where: q.where, group: [], having: null, order: [], limit: null, offset: 0, with: q.with });

/** ON 裡的等值條件（左表欄位 = 右表欄位），用來做 hash join */
function hashPair(on, ti, scope) {
  for (const n of conjuncts(on)) {
    if (n.t !== 'bin' || n.op !== '=' || n.a.t !== 'col' || n.b.t !== 'col') continue;
    const a = resolve(n.a, scope), b = resolve(n.b, scope);
    if (a.depth || b.depth) continue;
    const g = pairCi(n.a, n.b, scope) ? x => { const f = getter(x); return c => fold(f(c)); } : getter;
    if (a.i < ti && b.i === ti) return { l: g(a), r: g(b) };
    if (b.i < ti && a.i === ti) return { l: g(b), r: g(a) };
  }
  return null;
}
/** WHERE 裡「本層欄位 = 只用到外層的運算式」的條件，讓相關子查詢用雜湊找列而不必每次全掃 */
function corrProbe(where, scope) {
  const local = n => has(n, x => ['agg', 'win', 'subq', 'newval'].includes(x.t) || (x.t === 'fn' && (x.name === 'RAND' || x.name === 'UUID')) || (x.t === 'col' && !resolve(x, scope).depth));
  const outer = n => has(n, x => x.t === 'col') && !local(n);
  for (const n of conjuncts(where)) {
    if (n.t !== 'bin' || n.op !== '=') continue;
    for (const [a, b] of [[n.a, n.b], [n.b, n.a]]) if (a.t === 'col' && !resolve(a, scope).depth && outer(b)) { const w = pairCi(a, b, scope) ? f => c => fold(f(c)) : f => f; return { l: w(compile(a, scope)), o: w(compile(b, scope)) }; }
  }
  return null;
}
/** 將 USING / NATURAL 轉成 ON 條件，並回傳合併後的欄位對照 */
function mergeCols(j, tables, scope) {
  const ti = scope.tables.length, right = tables[ti], using = new Map(scope.using);
  let names = j.using;
  if (j.natural) {
    if (tables.slice(0, ti + 1).some(t => !t.cols)) unsupported($t`沒有欄位定義的資料表不能使用 NATURAL JOIN，請改用 USING 或 ON`);
    names = right.cols.filter(c => !c.hidden).map(c => c.name).filter(n => scope.tables.some((t, i) => colIn(t, i, [n])));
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
  if (j.hash && !j.lat) {
    map = new Map();
    for (const x of right) {
      const r = [], k = []; r[n] = x.v; k[n] = x.k;
      const v = j.hash.r({ r, k }); if (isNil(v)) continue;
      const b = bucket(v), a = map.get(b); a ? a.push(x) : map.set(b, [x]);
    }
  }
  for (const l of left) {
    let any = false, cand = j.lat ? j.lat(l) : right;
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
  if (t.cols) return t.cols.filter(c => !c.hidden).map(c => c.name);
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
/** 一組值的共同型別 */
function typeOfValues(vals) {
  const types = new Set(vals.map(jsType)); types.delete(null); if (types.has('DOUBLE')) types.delete('INT');
  if (types.has('INT') && vals.some(v => Math.abs(v) > 2147483647)) return 'BIGINT';
  return types.size === 1 ? [...types][0] : 'TEXT';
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
const extraText = c => [c.auto && 'auto_increment', c.onUpdate && 'on update CURRENT_TIMESTAMP', c.gen !== undefined && (c.stored ? 'STORED GENERATED' : 'VIRTUAL GENERATED')].filter(Boolean).join(' ');
const colText = c => [escapeId(c.name), typeText(c), c.coll ? 'COLLATE ' + c.coll : '', c.gen !== undefined ? `GENERATED ALWAYS AS (${c.gen}) ${c.stored ? 'STORED' : 'VIRTUAL'}` : '', c.nullable ? '' : 'NOT NULL', c.auto ? 'AUTO_INCREMENT' : '',
  isNil(c.default) ? '' : 'DEFAULT ' + (c.default.now ? 'CURRENT_TIMESTAMP' : typeof c.default === 'number' ? c.default : quote(toStr(c.default))),
  c.onUpdate ? 'ON UPDATE CURRENT_TIMESTAMP' : '', c.comment ? 'COMMENT ' + quote(c.comment) : ''].filter(Boolean).join(' ');

const checked = (c, v) => { const x = coerce(c, v); if (x === null && !c.nullable) fail('ER_BAD_NULL_ERROR', $t`欄位 '${c.name}' 不可為 NULL`); return x; };
function setPath(o, path, v) {
  path.slice(0, -1).forEach(p => { if (o[p] === null || typeof o[p] !== 'object') o[p] = {}; o = o[p]; });
  o[path[path.length - 1]] = v;
}
function compileSet(set, scope, ti = 0) {
  const t = scope.tables[ti];
  const list = set.map(({ path, e }) => {
    if (path.length > 1 && path[0] === t.alias) path = path.slice(1);
    const r = resolve({ q: path.slice(0, -1), n: path[path.length - 1] }, scope);
    if (!r.path) unsupported($t`_key 不能直接修改`);
    if (r.i !== ti) fail('ER_BAD_FIELD_ERROR', $t`未知的欄位 '${path.join('.')}'`);
    const col = t.cols && t.cols.find(c => c.name === r.path[0]);
    if (col?.gen !== undefined) { if (e.t !== 'default') fail('ER_NON_DEFAULT_VALUE_FOR_GENERATED_COLUMN', $t`'${col.name}' 是產生欄位，不能指定值`); return null; }
    if (e.t === 'default') { const d = col?.default ?? null; e = d?.now ? { t: 'fn', name: 'NOW', args: [] } : { t: 'lit', v: d }; }
    return { path: r.path, col, f: compile(e, scope) };
  }).filter(Boolean);
  const touch = (t.cols || []).filter(c => c.onUpdate && !list.some(s => s.col === c));
  const apply = (v, k, extra) => { // 回傳新值；沒有變動則回傳 undefined
    let n = structuredClone(v), changed = false;
    const ctx = { ...extra, r: [...(extra?.r || [])], k: [...(extra?.k || [])] }; ctx.r[ti] = n; ctx.k[ti] = k;
    for (const s of list) { // 依序套用，後面的運算式看得到前面的結果（與 MySQL 相同）
      let x = s.f(ctx);
      if (s.col && s.path.length === 1) x = checked(s.col, x);
      if (s.path.length === 1 && s.path[0] === '_value' && !isObjRow(n)) { changed ||= !same(n, x); ctx.r[ti] = n = x; continue; }
      if (!isObjRow(n)) fail('ER_WRONG_VALUE', $t`這筆紀錄不是物件，只能修改 _value`);
      const old = getter({ i: ti, path: s.path })(ctx);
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

/** 套用 set 並寫回，回傳實際變動的列數。set 為 null 時，rows 已經帶有新值 n */
async function writeBack(w, tbl, rows, set, extra) {
  const list = [], trig = ['BEFORE', 'AFTER'].some(x => w.triggers(tbl, x, 'UPDATE').length); let changed = 0;
  for (const x of rows) {
    let n = set ? set(x.v, x.k, extra) : x.n;
    if (n !== undefined) changed++; else if (trig) n = structuredClone(x.v); else continue; // 值沒有改變的列也會觸發
    if (trig) await w.before('UPDATE', tbl, n, x.v);
    list.push({ k: x.k, v: x.v, n });
  }
  await w.change(tbl, list);
  if (trig) for (const x of list) await w.after('UPDATE', tbl, x.n, x.v);
  return changed;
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

/* ───────────── 預存程序 ───────────── */

const INFO_COLS = {
  SCHEMATA: 'CATALOG_NAME SCHEMA_NAME DEFAULT_CHARACTER_SET_NAME DEFAULT_COLLATION_NAME',
  TABLES: 'TABLE_CATALOG TABLE_SCHEMA TABLE_NAME TABLE_TYPE ENGINE TABLE_ROWS TABLE_COLLATION TABLE_COMMENT',
  COLUMNS: 'TABLE_CATALOG TABLE_SCHEMA TABLE_NAME COLUMN_NAME ORDINAL_POSITION COLUMN_DEFAULT IS_NULLABLE DATA_TYPE CHARACTER_MAXIMUM_LENGTH NUMERIC_PRECISION NUMERIC_SCALE COLLATION_NAME COLUMN_TYPE COLUMN_KEY EXTRA COLUMN_COMMENT GENERATION_EXPRESSION',
  STATISTICS: 'TABLE_CATALOG TABLE_SCHEMA TABLE_NAME NON_UNIQUE INDEX_NAME SEQ_IN_INDEX COLUMN_NAME INDEX_TYPE EXPRESSION',
  KEY_COLUMN_USAGE: 'CONSTRAINT_SCHEMA CONSTRAINT_NAME TABLE_SCHEMA TABLE_NAME COLUMN_NAME ORDINAL_POSITION REFERENCED_TABLE_SCHEMA REFERENCED_TABLE_NAME REFERENCED_COLUMN_NAME',
  TABLE_CONSTRAINTS: 'CONSTRAINT_SCHEMA CONSTRAINT_NAME TABLE_SCHEMA TABLE_NAME CONSTRAINT_TYPE',
  REFERENTIAL_CONSTRAINTS: 'CONSTRAINT_SCHEMA CONSTRAINT_NAME UPDATE_RULE DELETE_RULE TABLE_NAME REFERENCED_TABLE_NAME',
  CHECK_CONSTRAINTS: 'CONSTRAINT_SCHEMA CONSTRAINT_NAME CHECK_CLAUSE',
  VIEWS: 'TABLE_CATALOG TABLE_SCHEMA TABLE_NAME VIEW_DEFINITION IS_UPDATABLE',
  TRIGGERS: 'TRIGGER_SCHEMA TRIGGER_NAME EVENT_MANIPULATION EVENT_OBJECT_TABLE ACTION_STATEMENT ACTION_TIMING',
  ROUTINES: 'ROUTINE_SCHEMA ROUTINE_NAME ROUTINE_TYPE ROUTINE_DEFINITION',
};
const programText = r => r.view !== undefined ? `CREATE VIEW ${escapeId(r.table)}${r.cols ? ` (${r.cols.map(escapeId).join(', ')})` : ''} AS ${r.view}` : r.trigger ? `CREATE TRIGGER ${escapeId(r.name)} ${r.time} ${r.event} ON ${escapeId(r.on)} FOR EACH ROW ${r.body}` : r.src;
const parsedPrograms = new WeakMap();
function programOf(rec) {
  if (!parsedPrograms.has(rec)) parsedPrograms.set(rec, new Parser(programText(rec)).statement());
  return parsedPrograms.get(rec);
}
/** 建立時先檢查：標籤、變數與游標必須存在 */
function checkProgram(q) {
  const walk = (s, labels, loops) => {
    if (!s) return;
    const inner = s.label ? [...labels, s.label] : labels, L = s.t === 'loop' && s.label ? [...loops, s.label] : loops;
    if (s.t === 'leave' && !labels.includes(s.label)) fail('ER_SP_LILABEL_MISMATCH', $t`找不到標籤 '${s.label}'`);
    if (s.t === 'iterate' && !loops.includes(s.label)) fail('ER_SP_LILABEL_MISMATCH', $t`找不到標籤 '${s.label}'`);
    if (s.t === 'return' && q.kind !== 'FUNCTION') fail('ER_SP_BADRETURN', $t`RETURN 只能用在 FUNCTION`);
    if (q.kind === 'FUNCTION' && !['block', 'loop', 'if', 'leave', 'iterate', 'return', 'declare', 'handler', 'set', 'signal', 'resignal'].includes(s.t)) unsupported($t`FUNCTION 只能使用運算式與流程控制，不能讀寫資料表；請改用 PROCEDURE`);
    for (const x of s.list || []) walk(x, inner, L);
    for (const [, l] of s.whens || []) for (const x of l) walk(x, labels, loops);
    if (Array.isArray(s.els)) for (const x of s.els) walk(x, labels, loops);
    if (s.t === 'handler') walk(s.body, labels, loops);
  };
  walk(q.body, [], []);
  if (q.kind === 'FUNCTION') { let sub = false; mapDeep(q.body, x => { if (x.t === 'sub' || x.sub || x.t === 'select') sub = true; }); if (sub) unsupported($t`FUNCTION 只能使用運算式與流程控制，不能讀寫資料表；請改用 PROCEDURE`); }
}

/** 變數的範圍；row 是觸發程序的 { new, old, tbl, time } */
class Env {
  constructor(up, row) { this.up = up; this.row = row ?? up?.row; this.vars = new Map(); this.handlers = []; this.cursors = new Map(); }
  declare(col, v) { this.vars.set(col.name.toLowerCase(), { col, v: coerce(col, v) }); }
  inside(o) { for (let e = this; o && e; e = e.up) if (e === o) return true; return false; }
  find(kind, n) { for (let e = this; e; e = e.up) if (e[kind].has(n)) return e[kind].get(n); return null; }
  /** NEW.欄位、OLD.欄位 */
  cell(q, n) {
    const k = q.length === 1 && this.row ? q[0].toLowerCase() : ''; if (k !== 'new' && k !== 'old') return null;
    if (!this.row[k]) fail('ER_TRG_NO_SUCH_ROW_IN_TRG', $t`這個觸發程序沒有 ${k.toUpperCase()} 資料列`);
    return { k, col: findCol(this.row.tbl.cols, n) || fail('ER_BAD_FIELD_ERROR', $t`未知的欄位 '${q[0]}.${n}'`) };
  }
  /** 把變數換成目前的值 */
  bind(ast) {
    return mapDeep(ast, x => {
      if (x.limit?.t || x.offset?.t) { const f = l => l?.t ? new Parser('?', [this.bind(l).v]).limitNum() : l; return this.bind({ ...x, limit: f(x.limit), offset: f(x.offset) ?? 0 }); }
      if (x.t !== 'col') return undefined;
      const c = this.cell(x.q, x.n); if (c) return { t: 'lit', v: this.row[c.k][c.col.name] ?? null };
      const v = !x.q.length && this.find('vars', x.n.toLowerCase()); return v ? { t: 'lit', v: v.v } : undefined;
    });
  }
  set(path, v) {
    const n = path[path.length - 1], c = this.cell(path.slice(0, -1), n);
    if (c) {
      if (c.k !== 'new' || this.row.time !== 'BEFORE') fail('ER_TRG_CANT_CHANGE_ROW', $t`只有 BEFORE 觸發程序可以修改 NEW`);
      if (c.col.gen !== undefined) fail('ER_NON_DEFAULT_VALUE_FOR_GENERATED_COLUMN', $t`'${c.col.name}' 是產生欄位，不能指定值`);
      this.row.new[c.col.name] = coerce(c.col, v); return;
    }
    const x = path.length === 1 && this.find('vars', n.toLowerCase()); if (!x) fail('ER_SP_UNDECLARED_VAR', $t`未宣告的變數 '${path.join('.')}'`);
    x.v = coerce(x.col, v);
  }
  /** 最符合這個錯誤的處理程序：錯誤碼優先，其次 SQLSTATE，最後是類別。處理程序本身的錯誤（err）要先拋到外面 */
  handler(e) {
    const [no, st] = ERRNO[e.code] || [0, 'HY000'], state = e.state ?? st;
    const rank = c => c === no && no ? 3 : c === state ? 2 : c === 'SQLEXCEPTION' && !/^0[012]/.test(state) ? 1 : 0;
    for (let x = this; x && !x.err; x = x.up) { let best = null, top = 0; for (const h of x.handlers) { const r = Math.max(...h.on.map(rank)); if (r > top) { top = r; best = h; } } if (best) return best; }
    return null;
  }
}
/** 錯誤代碼對應的 MySQL 錯誤碼與 SQLSTATE，供 DECLARE … HANDLER 使用 */
const ERRNO = {
  ER_DUP_ENTRY: [1062, '23000'], ER_BAD_NULL_ERROR: [1048, '23000'], ER_NO_REFERENCED_ROW_2: [1452, '23000'], ER_ROW_IS_REFERENCED_2: [1451, '23000'], ER_CHECK_CONSTRAINT_VIOLATED: [3819, 'HY000'],
  ER_NO_SUCH_TABLE: [1146, '42S02'], ER_BAD_FIELD_ERROR: [1054, '42S22'], ER_DATA_TOO_LONG: [1406, '22001'], ER_WARN_DATA_OUT_OF_RANGE: [1264, '22003'], ER_TRUNCATED_WRONG_VALUE_FOR_FIELD: [1366, 'HY000'],
  ER_SP_FETCH_NO_DATA: [1329, '02000'], ER_TOO_MANY_ROWS: [1172, '42000'], ER_LOCK_WAIT_TIMEOUT: [1205, 'HY000'], ER_TABLE_EXISTS_ERROR: [1050, '42S01'], ER_SIGNAL_EXCEPTION: [1644, '45000'], ER_NO_DEFAULT_FOR_FIELD: [1364, 'HY000'],
};

/**
 * 直譯器。以 yield { e: 運算式 } 或 { sql: 敘述, quiet } 要求外部執行，因此同一份程式可以同步（自訂函式）或非同步（預存程序）執行。
 * 回傳 { leave }、{ iterate }、{ ret }、{ exit: Env } 代表要往外層跳離。
 */
/** 處理程序裡再拋出的錯誤 → 該處理程序所屬的範圍。要離開那個範圍後，外層的處理程序才能接手 */
const PAST = new WeakMap();
function* execList(list, env) {
  for (const s of list) {
    let r;
    try { r = yield* execStmt(s, env); } catch (x) {
      const e = translate(x), h = e instanceof SQLError && !env.inside(PAST.get(e)) ? env.handler(e) : null; if (!h) throw e;
      const scope = new Env(h.env); scope.err = e;
      try { r = yield* execStmt(h.body, scope); } catch (y) { const n = translate(y); PAST.set(n, h.env); throw n; }
      if (h.exit && !r) r = { exit: h.env };
    }
    if (r) return r;
  }
}
function* execStmt(s, env) {
  const val = function* (e) { return yield { e: env.bind(e) }; };
  const store = (into, row) => {
    if (into.length !== row.length) fail('ER_WRONG_NUMBER_OF_COLUMNS_IN_SELECT', $t`INTO 的變數數量與欄位數不同`);
    return into.map((x, i) => [x, row[i]]);
  };
  const noData = () => new SQLError('ER_SP_FETCH_NO_DATA', $t`沒有資料`);
  switch (s.t) {
    case 'block': {
      const inner = new Env(env), r = yield* execList(s.list, inner);
      return r && (r.exit === inner || (s.label && r.leave === s.label)) ? undefined : r;
    }
    case 'declare': { const v = s.e ? yield* val(s.e) : null; for (const name of s.names) env.declare({ ...s.col, name }, v); return; }
    case 'handler': env.handlers.push({ ...s, env }); return;
    case 'cursor': env.cursors.set(s.name, { q: s.q, rows: null, i: 0 }); return;
    case 'open': case 'close': case 'fetch': {
      const c = env.find('cursors', s.name) || fail('ER_SP_CURSOR_MISMATCH', $t`未宣告的游標 '${s.name}'`);
      if (s.t === 'open') { if (c.rows) fail('ER_SP_CURSOR_ALREADY_OPEN', $t`游標 '${s.name}' 已經開啟`); c.rows = (yield { sql: env.bind(c.q), quiet: true }).matrix; c.i = 0; return; }
      if (!c.rows) fail('ER_SP_CURSOR_NOT_OPEN', $t`游標 '${s.name}' 尚未開啟`);
      if (s.t === 'close') { c.rows = null; return; }
      if (c.i >= c.rows.length) throw noData();
      for (const [x, v] of store(s.into, c.rows[c.i++])) env.set([x.name], v);
      return;
    }
    case 'if':
      for (const [e, list] of s.whens) if (truth(yield* val(e))) return yield* execList(list, env);
      if (s.els === null) fail('ER_SP_CASE_NOT_FOUND', $t`CASE 沒有符合的條件，也沒有 ELSE`);
      return yield* execList(s.els, env);
    case 'loop':
      for (let n = 0; ; n++) {
        if (n > 1e6) fail('ER_QUERY_INTERRUPTED', $t`迴圈超過一百萬次，已停止`);
        if (s.pre && !truth(yield* val(s.pre))) return;
        const r = yield* execList(s.list, env);
        if (r) { if (s.label && r.leave === s.label) return; if (!(s.label && r.iterate === s.label)) return r; }
        if (s.post && truth(yield* val(s.post))) return;
      }
    case 'leave': return { leave: s.label };
    case 'iterate': return { iterate: s.label };
    case 'return': return { ret: yield* val(s.e) };
    case 'set':
      for (const a of s.acts) if (a.path) env.set(a.path, yield* val(a.e)); else yield { sql: { t: 'set', acts: [{ ...a, e: env.bind(a.e) }] }, quiet: true };
      return;
    case 'signal': if (/^(00|01|02)/.test(s.state) && !env.handler(Object.assign(noData(), { state: s.state }))) return; break;
    case 'resignal': {
      let x = env; while (x && !x.err) x = x.up;
      if (!x) fail('ER_RESIGNAL_WITHOUT_ACTIVE_HANDLER', $t`RESIGNAL 只能用在 HANDLER 裡`);
      if (s.state === null && !s.msg) throw x.err;
      throw Object.assign(new SQLError(s.state === null ? x.err.code : 'ER_SIGNAL_EXCEPTION', s.msg ? toStr(yield* val(s.msg)) : x.err.message), { state: s.state ?? x.err.state });
    }
    case 'call': {
      const r = yield { sql: { ...env.bind(s), nested: true } };
      for (const [i, v] of r.outs) { const a = s.args[i]; if (a.t !== 'col') fail('ER_SP_NOT_VAR_ARG', $t`${'OUT'} 參數 '${i + 1}' 必須傳入變數，例如 @x`); env.set([...a.q, a.n], v); }
      return;
    }
    case 'select':
      if (s.into) {
        const { matrix } = yield { sql: env.bind({ ...s, into: null }), quiet: true };
        if (matrix.length > 1) fail('ER_TOO_MANY_ROWS', $t`SELECT … INTO 的結果多於一列`);
        if (!matrix.length) { const e = noData(); if (env.handler(e)) throw e; return; }
        for (const [x, v] of store(s.into, matrix[0])) if (x.uvar) yield { sql: { t: 'set', acts: [{ uvar: x.uvar, e: { t: 'lit', v } }] }, quiet: true }; else env.set([x.name], v);
        return;
      }
  }
  yield { sql: env.bind(s) };
}
/** 自訂函式：同步執行，因此只能使用運算式 */
function compileUdf(node, scope) {
  const { conn } = scope, rec = conn?.routine('FUNCTION', node.name) || fail('ER_SP_DOES_NOT_EXIST', $t`函式 ${node.name} 不存在`), ast = programOf(rec), args = node.args.map(n => compile(n, scope));
  if (args.length !== ast.params.length) fail('ER_SP_WRONG_NO_OF_ARGS', $t`${rec.name} 需要 ${ast.params.length} 個參數，但給了 ${args.length} 個`);
  const top = { ...EMPTY_SCOPE, conn, db: scope.db };
  return c => {
    if (conn.s.depth >= 100) fail('ER_SP_RECURSION_LIMIT', $t`預存程序的呼叫超過 100 層`);
    const env = new Env(null); ast.params.forEach((p, i) => env.declare(p.col, args[i](c)));
    const gen = execStmt(ast.body, env); conn.s.depth++;
    try {
      let r = gen.next();
      while (!r.done) {
        const { e, sql } = r.value; let v = null;
        try {
          if (e) v = compile(e, top)({ r: [], k: [] }) ?? null;
          else if (sql.t === 'signal') { const x = new SQLError('ER_SIGNAL_EXCEPTION', sql.msg ? toStr(compile(sql.msg, top)({ r: [], k: [] })) : $t`未處理的使用者自訂錯誤 ${sql.state}`); x.state = sql.state; throw x; }
          else if (sql.t === 'set' && sql.acts[0].uvar) conn.s.vars.set(sql.acts[0].uvar, compile(sql.acts[0].e, top)({ r: [], k: [] }) ?? null);
          else unsupported($t`FUNCTION 只能使用運算式與流程控制，不能讀寫資料表；請改用 PROCEDURE`);
        } catch (x) { r = gen.throw(x); continue; }
        r = gen.next(v);
      }
      if (!r.value || !('ret' in r.value)) fail('ER_SP_NORETURNEND', $t`函式 ${rec.name} 沒有執行到 RETURN`);
      return coerce(ast.returns, r.value.ret);
    } finally { conn.s.depth--; }
  };
}

async function createConnection(opt = {}) {
  if (typeof opt === 'string') opt = { database: opt };
  if (opt.database && !(await listDatabases()).includes(opt.database)) {
    if (!opt.createDatabaseIfNotExist) fail('ER_BAD_DB_ERROR', $t`未知的資料庫 '${opt.database}'`);
    (await openDB(opt.database, 1, () => {})).close();
  }
  return new Connection(opt.database);
}

global.IDBSQL = { createConnection, setLanguage, functions: [...new Set([...AGGS, ...WINFN, ...Object.keys(FN), ...Object.keys(INFO), 'CONVERT', 'ADDDATE', 'SUBDATE', 'POSITION', 'GROUPING', 'JSON_TABLE'])], types: [...INT, ...REAL, ...TEXT, ...TIME, ...BIN, 'JSON', 'POINT'], undelimit, escapeId, escape: v => isNil(v) ? 'NULL' : typeof v === 'number' ? String(v) : typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : quote(toStr(v)), SQLError, parse: (s, p) => new Parser(s, p).all() };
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
