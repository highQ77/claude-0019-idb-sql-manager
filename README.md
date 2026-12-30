# MyIdxDB Admin

## 畫面截圖
![MyIdxDB Admin 截圖 1](./demo/1.png)
![MyIdxDB Admin 截圖 2](./demo/2.png)
![MyIdxDB Admin 截圖 3](./demo/3.png)
![MyIdxDB Admin 截圖 4](./demo/4.png)

用 MySQL 語法操作瀏覽器的 IndexedDB。包含兩個部分：

- **`idb-sql.js`**：JavaScript 函式庫，用法比照 Node.js 的 `mysql2/promise`。
- **MyIdxDB Admin**（`index.html`）：以它為基礎的網頁管理介面，可瀏覽、編輯、查詢、匯出與匯入資料。提供中文與英文介面、SQL 語法高亮與程式碼提示，以及可存放多個 `.sql` 檔的 SQL Playground。

零相依，不需要伺服器程式，也不需要安裝或建置。

## 使用管理介面

1. 把 `index.html`、`idb-sql.min.js`、`help.html`、`help.en.html` 放在同一個資料夾。
2. 用瀏覽器開啟 `index.html`。
3. 按「建立範例資料庫 demo_shop」取得試玩資料，或自行建立資料庫。

瀏覽器只允許網頁存取**同一個來源**（通訊協定、網域、連接埠都相同）的 IndexedDB。要檢視 `http://localhost:3000` 的資料，就必須把這些檔案放進該專案的靜態檔案資料夾，從 `http://localhost:3000` 開啟。直接雙擊開啟時，看不到任何網站的資料。

> [!WARNING]
> 管理介面沒有登入機制，能讀寫並刪除該來源的所有資料。請勿部署到正式網站的公開路徑。

## 使用函式庫

以 `<script>` 載入 `idb-sql.min.js` 後，會提供全域物件 `IDBSQL`：

```html
<script src="idb-sql.min.js"></script>
<script type="module">
  const conn = await IDBSQL.createConnection({
    database: 'shop',
    createDatabaseIfNotExist: true,
  });

  await conn.query(`
    CREATE TABLE IF NOT EXISTS users (
      id    INT PRIMARY KEY AUTO_INCREMENT,
      email VARCHAR(100) UNIQUE,
      name  VARCHAR(50) NOT NULL,
      age   INT,
      INDEX (age)
    )`);

  const [result] = await conn.query(
    'INSERT INTO users (name, age) VALUES (?, ?)', ['Amy', 30]);
  console.log(result.insertId);

  const [rows] = await conn.query('SELECT * FROM users WHERE age >= ?', [18]);
  console.log(rows);

  await conn.end();
</script>
```

也可以用 ES module 載入 `idb-sql.min.mjs`，這種方式不會建立全域物件：

```html
<script type="module">
  import { createConnection } from './idb-sql.min.mjs';
  // 或：import IDBSQL from './idb-sql.min.mjs';

  const conn = await createConnection({ database: 'shop', createDatabaseIfNotExist: true });
</script>
```

具名匯出有 `createConnection`、`setLanguage`、`escape`、`escapeId`、`parse`、`SQLError`，預設匯出為包含這些項目的 `IDBSQL` 物件。瀏覽器通常不允許從 `file://` 載入 ES module，請透過 HTTP 伺服器開啟網頁。

值請一律以 `?` 綁定，不要自行拼接字串。大量新增時傳入物件陣列，會在同一個交易內完成：

```js
await conn.query('INSERT INTO users SET ?', [[
  { name: 'Bob', age: 25 },
  { name: 'Cat', age: 40 },
]]);
```

### API 摘要

| API                                             | 說明                                                       |
| ----------------------------------------------- | ---------------------------------------------------------- |
| `IDBSQL.createConnection(options)`              | 建立連線；`options` 為資料庫名稱或選項物件                 |
| `IDBSQL.escape(value)`、`IDBSQL.escapeId(name)` | 跳脫值、跳脫資料表或欄位名稱                               |
| `IDBSQL.parse(sql, params?)`                    | 只解析不執行，可用來檢查語法                               |
| `IDBSQL.setLanguage(lang)`                      | 錯誤訊息的語言：`'zh'`（預設）或 `'en'`                    |
| `IDBSQL.SQLError`                               | SQL 錯誤的類別，以 `code` 區分種類                         |
| `conn.query(sql, params?)`                      | 執行一個敘述，回傳 `[rows, fields]`；`conn.execute()` 相同 |
| `conn.run(sql, params?)`                        | 依序執行以分號隔開的多個敘述                               |
| `conn.describe(table)`                          | 取得欄位與索引資訊                                         |
| `conn.inTransaction`                            | 是否有尚未提交的交易                                       |
| `conn.programs()`                               | 取得檢視表、程序、函式與觸發程序的建立語法                 |
| `conn.destroy()`                                | 立即中止執行中的敘述並關閉連線，不等待                     |
| `conn.end()`                                    | 等待執行中的敘述完成後關閉連線，未提交的交易會復原         |

## 支援的 SQL

- **查詢**：`SELECT`、`JOIN`（含 `USING`、`NATURAL`、`LATERAL`）、`GROUP BY`（含 `WITH ROLLUP`）、`HAVING`、`ORDER BY`、`LIMIT`、`UNION`／`INTERSECT`／`EXCEPT`、`WITH`（含 `RECURSIVE`）、視窗函式、子查詢（含相關子查詢、`FROM` 子查詢與 `ANY`／`ALL`）、`JSON_TABLE`、`資料庫.資料表`、`EXPLAIN`
- **寫入**：`INSERT`（含 `IGNORE`、`ON DUPLICATE KEY UPDATE`、`INSERT ... SELECT`）、`REPLACE`、`UPDATE`、`DELETE`（含多表）、`TRUNCATE`
- **結構**：`CREATE`／`ALTER`／`DROP TABLE`、`CREATE`／`DROP INDEX`、`CREATE`／`DROP DATABASE`、`USE`、`SHOW`、`DESCRIBE`、`information_schema`、產生欄位、運算式索引、`FULLTEXT`、暫存表
- **交易與程式**：`BEGIN`／`COMMIT`／`ROLLBACK`／`SAVEPOINT`、`LOCK TABLES`、檢視表、觸發程序、預存程序、函式、`PREPARE`、`@變數`
- **條件約束**：`PRIMARY KEY`、`UNIQUE`、`NOT NULL`、`CHECK`、`FOREIGN KEY`（含 `CASCADE`、`SET NULL`）

型別、函式與錯誤代碼的完整清單見 [help.html](help.html)（[English](help.en.html)）。

## 使用前須知

- **交易**：每個敘述本身不可分割。`BEGIN`／`COMMIT` 以復原紀錄與資料表鎖定實作：其他連線讀得到尚未提交的內容，交易進行中關閉分頁時，已執行的變更會留下。
- **字串比較**：`=` 區分大小寫，`LIKE` 不區分。可用 `COLLATE` 改變。
- **整數**：BIGINT 只能到 ±(2^53 − 1)，超過時拒絕寫入。
- **外來鍵、CHECK 與觸發程序**：由函式庫在寫入時處理。其他程式以原生 IndexedDB API 寫入時不會執行。
- **系統資料庫**：設定、操作紀錄與 Playground 檔案存在 `sys`。操作紀錄包含執行過的 SQL，可在 `sys` 的「結構」分頁停止或清空。
- **檢視表與函式**：檢視表只能讀取；`CREATE FUNCTION` 只能使用運算式與流程控制，不能讀寫資料表。
- **不支援**：使用者與權限、`EVENT`、`LOAD DATA`／`INTO OUTFILE`、`SPATIAL` 索引。
- **版本號**：變更資料表結構會讓 IndexedDB 版本號加 1。若你的程式以固定版本號開啟同一個資料庫，可能因此出現 `VersionError`。
- **既有的 object store**：可以直接查詢，但沒有欄位定義，欄位由資料推斷，寫入時也不檢查型別。
- **備份**：二進位值（Blob、ArrayBuffer）只能以 SQL 格式匯出，在 JSON 與 CSV 會變成 NULL。

## 瀏覽器需求

需支援 `indexedDB.databases()` 與 `structuredClone()`，大約是 Chrome／Edge 98、Firefox 126、Safari 15.4 以上。

## 檔案

| 檔案              | 說明                                        |
| ----------------- | ------------------------------------------- |
| `index.html`      | 管理介面，載入 `idb-sql.min.js`             |
| `help.html`       | 完整手冊、API 與 SQL 參考                   |
| `help.en.html`    | 英文版手冊，內容與 `help.html` 相同         |
| `idb-sql.js`      | 函式庫原始碼                                |
| `idb-sql.min.js`  | 由 `idb-sql.js` 產生的壓縮版                |
| `idb-sql.min.mjs` | 由 `idb-sql.js` 產生的壓縮版（ES module）   |
| `build.mjs`       | 建置腳本，產生上述兩個壓縮版                |

修改 `idb-sql.js` 後需重新產生壓縮版，管理介面才會套用變更：

```sh
node build.mjs
```

需要 Node.js，首次執行時會透過 `npx` 下載 terser。只使用函式庫或管理介面則不需要建置。

## 授權

本專案採用 [MIT 授權](LICENSE)。
