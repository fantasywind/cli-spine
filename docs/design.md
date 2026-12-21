# cli-spine 設計

本文描述 `cli-spine` 目前的規格與設計理由：目標範圍、套件結構、各模組 API、鎖與 refresh 協定、安全不變條件、測試與版本政策。與程式碼不一致時以程式碼為準。

## 1. 目標與非目標

**目標**：讓多支 TypeScript CLI 共用一套核心，涵蓋：

1. 私有檔案的原子寫入、跨程序目錄鎖、憑證 refresh 鎖。
2. `CliError` 與可注入的錯誤碼 → exit code 對應表（ErrorMap）。
3. 表格（CJK 寬度）與 JSON 輸出、錯誤信封。
4. `CommandDefinition` → CLI 解析、`--help`、MCP stdio server。
5. 登入流程的通用部分：loopback 監聽、state 比對、確認碼、PKCE。
6. 可調整點：`Namespace`、`StorageBackend`、`AuthProvider`、`ErrorMap` ＋ i18n 字串表、`CommandSource`、可選的 `RetryPolicy`。

**非目標**（留在各工具）：

- 授權分級、需要使用者確認的握手協定（含專屬 exit code）、身分查詢指令。
- 從環境或設定自動補齊指令參數（改以 middleware 實作）、長效 personal token 路徑。
- MCP SDK 的 HTTP client transport、遠端指令目錄的抓取、名稱 → 指令路徑的推導。
- `--input`、stdin、檔案等輸入映射（以 `parseInput` 在工具端實作）。
- GraphQL／REST client、領域資料解析、金額等領域格式。

core 不主動發網路請求，唯一例外是 `AuthProvider` 實作（含內建標準 OAuth2 provider）。

**不支援**：網路檔案系統上的設定目錄（NFS／SMB 的 rename 原子性與時鐘偏差沒有保證）。Windows 為 best-effort。

## 2. 技術基線

| 項目       | 決定                                                                                                       |
| ---------- | ---------------------------------------------------------------------------------------------------------- |
| Node       | `>=22`                                                                                                     |
| 模組格式   | ESM ＋ CJS 雙發                                                                                            |
| 型別解析   | `exports` 條件匯出（`import`／`require` 各自巢狀 `types`＋`default`）＋ `typesVersions` 後備               |
| 建置       | `tsc` 兩次（`dist/esm`：`nodenext`；`dist/cjs`：`commonjs`＋`node10`），各目錄放 `{"type": …}`，不用打包器 |
| 測試       | vitest，`pool: 'forks'`，`maxWorkers: 2`（鎖測試需要真實子程序）                                           |
| 執行期相依 | 零。`zod`（`^4`）與 `@modelcontextprotocol/sdk`（`>=1.29 <2`）為可選 peer                                  |
| 風格       | strict TS、`exactOptionalPropertyTypes`、無 `any`、函式宣告回傳型別、readonly                              |
| 授權       | MIT                                                                                                        |

**Dual-package hazard**：ESM 與 CJS 兩份可能同時被載入。因此：

- 鎖的重入狀態（`AsyncLocalStorage`）與持有中登錄表放在 `globalThis[Symbol.for('cli-spine.state.v1')]`，兩份共用。結構屬 ABI：只能向後相容地新增欄位，破壞性變更改用 `v2` 鍵。
- `CliError` 帶 brand `Symbol.for('cli-spine.CliError')`，錯誤判斷一律用 `isCliError(e)`，不用 `instanceof`。

## 3. 套件結構與子路徑

| 目錄           | 內容                                                                         |
| -------------- | ---------------------------------------------------------------------------- |
| `errors/`      | `CliError`、`isCliError`、`ErrorMap`、`redact`、`redactText`、核心錯誤碼     |
| `i18n/`        | `Messages`、`en`／`zh-TW` 字串表、`format`、`Translator`                     |
| `namespace/`   | `defineNamespace`、路徑與環境變數解析                                        |
| `fs/`          | `writePrivateFile`（原子）、`readJsonFile`（損毀偵測）                       |
| `lock/`        | `withDirLock`（跨程序、可重入、心跳、接管殘留、`mkdir` 相容模式）            |
| `storage/`     | `StorageBackend`、`createFileStorage`                                        |
| `credentials/` | `CredentialStore<C>`、codec、`freshCredential`                               |
| `config/`      | `ConfigStore<T>`                                                             |
| `output/`      | `displayWidth`、`renderTable`、`formatDecimal`、`createOutput`               |
| `retry/`       | `withRetry`、`RetryPolicy`、`isNetworkFailure`                               |
| `command/`     | `ArgSpec`、`defineCommand`、`CommandSource`、registry、解析、help、`runCli`  |
| `zod/`         | `fromZod`（peer：zod）                                                       |
| `auth/`        | PKCE、確認碼、`listenLoopback`、`runLoopbackLogin`、`logout`、`AuthProvider` |
| `auth/oauth2/` | 標準 OAuth 2.x provider                                                      |
| `mcp/`         | `createMcpServer`、`startMcpStdio`（peer：`@modelcontextprotocol/sdk` v1）   |
| `update/`      | `createUpdateNotifier`（版本過舊提醒）、semver 比較                          |
| `testing/`     | 暫存環境、假時鐘、記錄用 fetch（unstable）                                   |

`exports`：`.`（errors、i18n、namespace、fs、output、retry）、`./lock`、`./storage`、`./credentials`、`./config`、`./command`、`./zod`、`./auth`、`./auth/oauth2`、`./mcp`、`./update`、`./testing`，各有 `import`／`require`／`types`。主入口不得 import 任何 peer。

元件可分別取用：工具可以只用 lock、credentials、output，不用 `runCli`。

## 4. 可調整點

| 可調整點     | 型別或選項             | 預設與用途                                                              |
| ------------ | ---------------------- | ----------------------------------------------------------------------- |
| namespace    | `defineNamespace`      | 指令名、環境變數前綴、目錄名、顯示名；§5.1                              |
| 儲存         | `StorageBackend`       | 預設檔案；可換 Keychain 等，鎖與儲存分離；§5.4                          |
| 憑證版型     | `CredentialCodec<C>`   | 扁平版型、包裝版型，或自訂；§5.5                                        |
| 登入         | `AuthProvider<C>`      | 內建標準 OAuth2 provider，或自行實作；§5.11、§5.12                      |
| 錯誤碼與訊息 | `ErrorMap`、`Messages` | exit code、對外錯誤碼（`publicCode`）、`en`／`zh-TW` 與覆寫；§5.2、§5.3 |
| 指令來源     | `CommandSource`        | 本地定義、離線快取目錄、組合；§5.8                                      |
| 輸出         | `OutputSpec`           | 預設格式、JSON 縮排、help 輸出串流、錯誤格式；§5.7                      |
| 重試         | `RetryPolicy`          | 選用工具函式，core 內部不使用；§5.13                                    |

## 5. 模組 API

### 5.1 Namespace

```ts
interface NamespaceSpec {
  readonly name: string;          // 'demo'：指令名、MCP tool 前綴、訊息中的 {cli}
  readonly envPrefix: string;     // 'DEMO'
  readonly dirName?: string;      // 預設 = name；必須是單一資料夾名
  readonly clientName?: string;   // OAuth client_name、MCP server name、loopback 頁標題；預設 = name
  readonly displayName?: string;  // help 標頭；預設 = name
}
interface Namespace extends Readonly<Required<NamespaceSpec>> {
  env(suffix: string, processEnv: ProcessEnv): string | undefined;   // `${envPrefix}_${suffix}`，trim 後空字串視為未設
  paths(processEnv: ProcessEnv): { readonly configDir: string; readonly cacheDir: string; readonly stateDir: string };
}
defineNamespace(spec: NamespaceSpec): Namespace
```

路徑優先序：

| 目錄   | 優先序                                                                          |
| ------ | ------------------------------------------------------------------------------- |
| config | `<PREFIX>_CONFIG_DIR` > `$XDG_CONFIG_HOME/<dirName>` > `~/.config/<dirName>`    |
| cache  | `<PREFIX>_CACHE_DIR` > `$XDG_CACHE_HOME/<dirName>` > `~/.cache/<dirName>`       |
| state  | `<PREFIX>_STATE_DIR` > `$XDG_STATE_HOME/<dirName>` > `~/.local/state/<dirName>` |

家目錄取 `processEnv.HOME`，缺少時取作業系統家目錄。`name` 須符合 `^[a-z][a-z0-9-]*$`、`envPrefix` 須符合 `^[A-Z][A-Z0-9_]*$`，`dirName` 不得含路徑分隔字元或為 `.`、`..`，否則 define 時丟出 `TypeError`。

### 5.2 錯誤與 ErrorMap

```ts
class CliError extends Error {
  constructor(code: string, message: string, options?: { details?: Readonly<Record<string, unknown>>; cause?: unknown; exitCode?: number });
  readonly code: string; readonly details: Readonly<Record<string, unknown>>; readonly exitCode: number | undefined;
}
isCliError(value: unknown): value is CliError
usageError(message: string, details?): CliError                  // code USAGE
interface ErrorMapEntry { readonly exitCode: number; readonly publicCode?: string }
type ErrorMap = Readonly<Record<string, ErrorMapEntry>>;
createErrorMap(base: 'standard' | 'minimal', overrides?: ErrorMap): ResolvedErrorMap
resolveError(error: unknown, map: ResolvedErrorMap): { code: string; message: string; exitCode: number; details: Readonly<Record<string, unknown>> }
redact(value: unknown): unknown
redactText(text: string): string
```

- exit code 解析順序：`error.exitCode`（明確指定）> `map[code]` > 1。輸出的 `code` 套 `publicCode`，多個核心碼可對到同一個 `publicCode`。查表只看自有屬性。
- `standard`：`USAGE`、`UNKNOWN_COMMAND` → 2；`NOT_LOGGED_IN` → 4；`NETWORK`、`REFRESH_FAILED`、`OAUTH_DISCOVERY_FAILED` → 5；其餘 1。`minimal`：只有 `USAGE`、`UNKNOWN_COMMAND` → 2，其餘 1。core 不內建 3 以上的專屬碼，由工具以 override 加入。
- 非 `CliError` 的例外：code `ERROR`（可用 map 的 `ERROR` 項目覆寫）、exit 1、訊息取 `message`、`details` 為空。`<PREFIX>_DEBUG=1` 時，`runCli` 把這類例外的 stack（經 `redactText`）輸出到 stderr。
- 核心錯誤碼（公開 API，`CORE_ERROR_CODES`）：`USAGE`、`UNKNOWN_COMMAND`、`CANCELLED`、`NOT_LOGGED_IN`、`CREDENTIALS_CORRUPT`、`CONFIG_CORRUPT`、`LOCK_TIMEOUT`、`LOCK_LOST`、`LOCK_NESTED`、`AUTH_DENIED`、`AUTH_TIMEOUT`、`LOGIN_PORT_BUSY`、`NETWORK`、`REFRESH_FAILED`、`OAUTH_DISCOVERY_FAILED`、`OAUTH_ISSUER_MISMATCH`、`OAUTH_FOREIGN_ENDPOINT`、`OAUTH_INSECURE_ENDPOINT`、`OAUTH_REGISTRATION_FAILED`、`OAUTH_INVALID_RESPONSE`、`OAUTH_TOKEN_FAILED`、`OAUTH_STALE_CLIENT`、`MCP_UNAVAILABLE`。core 內部拋出的錯誤不寫死 `exitCode`，交給 map 決定。

**遮罩**：`resolveError` 輸出的 `message` 經 `redactText`、`details` 經 `redact`。

| 對象     | 規則                                                                                                                                                                                     |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 鍵名     | 符合 `/token\|secret\|password\|passwd\|authorization\|cookie\|verifier\|auth(orization)?[-_]?code\|credential\|api[-_]?key\|private[-_]?key/i` 的值換成 `[redacted]`                    |
| 字串     | `Bearer`／`Basic` 認證（含引號包夾）、URL userinfo（到 authority 內最後一個 `@`，含空使用者名稱，不跨過 `?`、`#`）、敏感參數：`code`、`state` 只在 `?`／`&`／`#` 之後；`*token`、`*secret`、`client-secret`、`code-verifier`、`auth(orization)_code`、`(x-)api-key`、`password` 也涵蓋 form-encoded 文字開頭與 `&amp;` |
| 深度     | 上限 8，超過回 `[truncated]`                                                                                                                                                             |
| 循環     | 以祖先集合偵測，回 `[circular]`；共享但非循環的物件不誤判                                                                                                                                |
| 其他型別 | `BigInt` 轉字串、`Date` 轉 ISO 字串（無效日期為 `null`）、函式與 symbol 省略；無法轉成字串的拋出值回 `[unprintable error]`                                                               |

鍵名規則不含單獨的 `code`、`state`，避免誤遮系統錯誤碼。物件的鍵本身也經 `redactText`。

### 5.3 i18n 字串表

```ts
type MessageKey = 'error.prefix' | 'usage.unknownCommand' | 'auth.notLoggedIn' | 'lock.timeout' | ...;  // 封閉聯集
type Messages = Readonly<Record<MessageKey, string>>;
type Locale = 'en' | 'zh-TW';
createMessages(locale: Locale, overrides?: Partial<Messages>): Messages
format(template: string, params?: Readonly<Record<string, string | number>>): string   // `{name}`；未知佔位符原樣保留
interface Translator { readonly cli: string; readonly messages: Messages; t(key: MessageKey, params?): string }
createTranslator(cli: string, messages: Messages): Translator                          // `{cli}` 自動帶入
```

core 內所有給人看的字串都走字串表；`en`、`zh-TW` 兩套，型別保證 key 齊全。接受 `translator` 選項的元件（stores、lock、loopback、login、oauth2）預設用英文、`cli` 為 `'cli'`。loopback 頁面參數一律 HTML escape。新增 key 屬 minor（覆寫是 `Partial`）。

### 5.4 私有檔案、鎖與 StorageBackend

```ts
writePrivateFile(path: string, data: string, options?: { enforceDirMode?: boolean }): void
readJsonFile(path: string, options: { onCorrupt: 'throw' | 'empty'; code: string; message: string }): unknown | undefined
isLooserThanPrivate(path: string): boolean                  // 資料夾權限是否放行 owner 以外的人
withDirLock<T>(lock: LockRef, work: () => Promise<T>, options?: LockOptions): Promise<T>
holdsLock(dir: string): boolean                             // 目前非同步流程是否持有（無副作用）
isLockStillOwned(dir: string): boolean                      // 持有，且磁碟上的 owner token 仍是自己
type LockMode = 'staged' | 'mkdir'
interface LockRef { readonly dir: string; readonly mode: LockMode }   // 由 StorageBackend.lock(key) 產生
interface LockOptions {
  readonly staleMs?: number;      // 預設 60_000
  readonly waitMs?: number;       // 預設 staleMs + 15_000；必須 > staleMs
  readonly pollMs?: number;       // 預設 50
  readonly heartbeatMs?: number;  // 預設 floor(staleMs / 4)；必須 < staleMs / 2
  readonly maxHoldMs?: number;    // 預設 5 × staleMs：超過就停止心跳
  readonly allowNested?: boolean; // 預設 false
  readonly hooks?: LockTestHooks; // @internal：afterJudged、afterMkdir；不在 SemVer 保證內
  readonly translator?: Translator;
}
```

所有時間選項必須是有限數值（`NaN`、`Infinity` 一律 `RangeError`）；違反上列關係同樣 `RangeError`。

`writePrivateFile`：

1. 目錄 `mkdir -p`，新建目錄 0700；`enforceDirMode` 時把既有目錄 chmod 成 0700，否則不動既有目錄權限。
2. 暫存檔 `${path}.${pid}.${random}.tmp` 以 `open('wx', 0o600)` 建立（先有權限再寫內容，且不重用既有檔）。
3. `writeFileSync(fd, data)` 寫完所有位元組 → fsync → close → rename。
4. 任一步失敗刪暫存檔（清理失敗不蓋掉原錯誤），目標維持原狀；rename 後盡力 fsync 父目錄。

`readJsonFile`：只有 `ENOENT` 視為不存在（回 `undefined`）；`EACCES`、`EISDIR` 等 I/O 錯誤以 `options.code` 丟出，不當成空檔；JSON 無法解析時依 `onCorrupt` 丟出或視為不存在。錯誤的 `details.location` 帶檔案路徑。

```ts
interface StorageBackend {
  readonly kind: string;                                  // 'file' | 'keychain' | …
  read(key: string): Promise<string | null>;
  write(key: string, value: string): Promise<void>;       // 必須原子
  remove(key: string): Promise<void>;
  lock(key: string): LockRef;                             // 讀改寫用的跨程序鎖
  describe(key: string): string;                          // 錯誤訊息用的位置描述
}
createFileStorage(dir: string, options?: {
  fileName?: (key: string) => string;     // 預設 `${key}.json`
  lockName?: (key: string) => string;     // 預設 `${key}.lock`
  lockMode?: LockMode;                    // 預設 'staged'
  enforceDirMode?: boolean;               // 每次寫入把既有目錄 chmod 成 0700；預設 false
}): StorageBackend
```

- 檔案以 0600 寫入、目錄 0700；鎖目錄在同一資料夾。
- storage key 限 `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` 且不得含 `..`，否則 `TypeError`。
- 同一把鎖的所有使用者必須拿到同一種 `lockMode`（見 §6）。
- 介面非同步、以 key 為單位、鎖與儲存分離，因此日後的 Keychain 實作只需實作 `read`／`write`／`remove`（整份憑證存成一個 item），鎖仍用檔案鎖。目前未提供。

### 5.5 CredentialStore

```ts
interface CredentialCodec<C> {
  decode(raw: unknown): Readonly<Record<string, C>>;                                          // 整體形狀不對就 throw
  encode(entries: Readonly<Record<string, C>>, previousRaw: unknown, removed?: ReadonlySet<string>): unknown;
}
flatCodec<C>(isCredential: (v: unknown) => v is C): CredentialCodec<C>                  // 扁平版型：{ [profile]: cred }
wrappedCodec<C>(wrapperKey: string, isCredential): CredentialCodec<C>                   // 包裝版型：{ [wrapperKey]: { [profile]: cred } }

interface CredentialTx<C> {
  read(profile: string): C | null; readAll(): Readonly<Record<string, C>>;
  save(profile: string, credential: C): void; remove(profile: string): void;              // 同步，在記憶體中累積
}
class CredentialStore<C> {
  constructor(options: { storage: StorageBackend; key?: string; codec: CredentialCodec<C>; lock?: LockOptions; translator?: Translator });   // key 預設 'credentials'
  readonly location: string;
  readAll(): Promise<Readonly<Record<string, C>>>;
  read(profile: string): Promise<C | null>;
  save(profile: string, credential: C): Promise<void>;
  remove(profile: string): Promise<void>;
  transact<T>(work: (tx: CredentialTx<C>) => Promise<T>): Promise<T>;
  assertReadable(): Promise<void>;
}
```

- 檔案不存在 → 空集合。整份檔案無法解析、或頂層形狀不對 → `CREDENTIALS_CORRUPT`，絕不當成空檔（否則下一次 `save` 會丟掉其他 profile）。非 `ENOENT` 的讀取錯誤原樣拋出。
- 單筆不符 `isCredential` 的項目（舊版寫入、欄位缺漏）讀成不存在，寫回時原樣保留，除非被明確 `save` 或 `remove`。codec 的 `encode` 保留不認得的頂層欄位。
- `transact`：鎖內讀一次、`work` 內累積變更、結束時只在有變更且 `work` 沒拋錯時寫一次；寫入前檢查 `isLockStillOwned`，失鎖丟 `LOCK_LOST`。`work` 內禁止網路呼叫。同一把鎖已被目前流程持有時再呼叫 `transact` 丟 `LOCK_NESTED`（內層寫入會被外層覆寫）。
- `assertReadable`：在消耗一次性資源（授權碼）之前先檢查檔案可讀。
- 建構時驗證 `lock` 選項。

### 5.6 ConfigStore

```ts
class ConfigStore<T extends object> {
  constructor(options: { storage: StorageBackend; key?: string; validate: (raw: unknown) => T; defaults: T; onCorrupt?: 'throw' | 'empty'; lock?: LockOptions; translator?: Translator });   // key 預設 'config'
  readonly location: string;
  read(): Promise<T>;
  update(change: (current: T) => T): Promise<T>;   // 鎖內讀改寫；change 為純函式
}
```

檔案不存在回 `defaults`。`validate` 丟出或 JSON 無法解析 → `CONFIG_CORRUPT`；`onCorrupt: 'empty'` 時回 `defaults`。`update` 寫入前檢查 `isLockStillOwned`，輸出為縮排 JSON ＋ 換行。

### 5.7 輸出

```ts
displayWidth(text: string): number    // Intl.Segmenter 依 grapheme 計算
sanitizeCell(text: string): string    // 移除 ANSI／OSC escape 與控制字元；tab、換行換成空白
renderTable<Row>(columns: readonly Column<Row>[], rows: readonly Row[], options?: { gap?: number; rule?: string | null; empty?: string }): string
interface Column<Row> { readonly title: string; readonly value: (row: Row) => string; readonly align?: 'left' | 'right' }
formatDecimal(value: string | null | undefined): string   // 千分位，不經 float；非數字原樣回傳

interface OutputSpec {
  readonly defaultFormat: 'table' | 'json';
  readonly jsonIndent: 'tty' | 'always' | 'never';   // 'tty'：stdout 是 TTY 才縮排
  readonly helpStream: 'stdout' | 'stderr';
  readonly errorFormat: 'auto' | 'json' | 'text';    // auto：輸出格式為 json 時用 JSON 信封
}
createOutput(streams: { stdout; stderr }, spec: OutputSpec, format: 'table' | 'json', translator: Translator): Output
interface Output {
  readonly format: OutputFormat;
  result(outcome: { data: unknown; text?: string; notes?: readonly string[] }): void;
  note(text: string): void; help(text: string): void;
  error(error: unknown, map: ResolvedErrorMap): number;   // 回傳 exit code
}
```

- `displayWidth`：East Asian Wide／Fullwidth 與 emoji presentation ＝ 2；組合字元、零寬字元、變體選擇符 ＝ 0；含 VS16 或 ZWJ 的 grapheme ＝ 2。
- `renderTable`：每欄寬度取最寬的儲存格（寬字元算 2），表頭下預設畫 `-` 分隔線（`rule: null` 取消），行尾空白去除；所有儲存格先 `sanitizeCell`。`rows` 為空且有 `empty` 時只輸出 `empty`。
- `result`：`notes` 先寫到 stderr；`format` 為 `json` 或沒有 `text` 時，`data` 輸出為 JSON（`undefined` 轉 `null`），否則輸出 `text`。結果一律 stdout；提示、進度一律 stderr；help 依 `helpStream`。
- `error`：錯誤寫到 stderr。JSON 信封為單行 `{"error":{"code","message","exitCode","details?"}}`（`details` 為空時省略）；text 為 `{error.prefix} [code] message`。內容皆經遮罩（§5.2）。
- `DEFAULT_OUTPUT_SPEC`：`table`、`always`、`stdout`、`auto`。

### 5.8 Command 模型

```ts
type FieldType = 'string' | 'number' | 'integer' | 'boolean' | 'string[]' | 'json';
interface FieldInfo { key; flag; type: FieldType; required; description; enumValues: readonly string[] | null; defaultValue: unknown; short?: string }
interface ArgSpec {
  readonly fields: readonly FieldInfo[];
  validate(input: Readonly<Record<string, unknown>>, translator?: IssueTranslator): { ok: true; value: Record<string, unknown> } | { ok: false; issues: readonly string[] };
  jsonSchema(): JsonObjectSchema;
}
fromJsonSchema(schema: JsonObjectSchema, options?: { shorts?: Readonly<Record<string, string>> }): ArgSpec   // 必填、型別、enum 的最小驗證
fromZod(schema: z.ZodObject, options?: { shorts?: Readonly<Record<string, string>> }): ArgSpec               // './zod'

interface CommandAnnotations { readonly readOnly: boolean; readonly destructive: boolean; readonly idempotent: boolean; readonly openWorld: boolean }
interface CommandDefinition<Ctx> {
  readonly path: readonly string[];
  readonly aliases?: readonly (readonly string[])[];
  readonly summary: string;
  readonly description?: string;                       // help 與 MCP description 的長說明
  readonly args: ArgSpec;
  readonly positionals: readonly string[];             // 對應 fields 的 key
  readonly parseInput?: (tokens: readonly string[], io: ParseIo) => Promise<Record<string, unknown>>;   // 覆寫預設解析
  readonly annotations: CommandAnnotations;
  readonly confirm?: 'none' | 'destructive';
  readonly preview?: (input, ctx: Ctx) => Promise<string>;
  readonly mcp: boolean;
  readonly auth?: boolean;                             // 純 metadata：core 不據此檢查憑證
  readonly hidden?: boolean;
  readonly shadowGlobals?: readonly string[];
  readonly meta?: Readonly<Record<string, unknown>>;
  execute(input: Readonly<Record<string, unknown>>, ctx: Ctx): Promise<CommandOutcome>;
}
interface CommandOutcome {
  readonly data: unknown;
  readonly text?: string;                // 輸出格式為 table 時取代 JSON
  readonly summary?: string;             // MCP 的一行摘要
  readonly notes?: readonly string[];    // CLI：stderr；MCP：附加為 text content
  readonly exitCode?: number;            // 非 0 但屬於「結果」而非錯誤（例如確認握手）
}
defineCommand<Ctx>(spec: CommandSpec<Ctx>): CommandDefinition<Ctx>   // 補預設值並檢查；錯誤丟 CommandDefinitionError
```

- `defineCommand` 預設：`positionals: []`、`confirm: 'none'`、`annotations` 各 hint 預設 `false`，`destructive` 在 `confirm: 'destructive'` 時預設 `true`。`path` 與 alias 的每個詞須符合 `^[A-Za-z0-9][A-Za-z0-9_-]*$`；`positionals` 必須是 `fields` 的 key；`confirm: 'destructive'` 的指令不得有名為 `yes` 的欄位（由 core 提供確認旗標）。
- `fromJsonSchema`／`fromZod` 的欄位取自 input 端 JSON Schema：`anyOf`／`oneOf` 扣掉 `null` 後只剩單一型別就取該型別，全為 string 為 `string`，其餘為 `json`；`flag` 為 key 的 kebab-case。`fromJsonSchema` 的 `validate` 把 `null` 視為未給、填入預設值、未知 key 原樣通過；`fromZod` 的 `validate` 為 `safeParse`，預設值與 transform 生效，`execute` 收到的是解析後的值。`validate` 可直接 throw `CliError`（保留 `details`）；issue 訊息走 i18n。

**執行順序**（CLI 與 MCP 相同，由 `invokeCommand` 實作）：

1. 解析：`parseInput` 或預設解析，只做型別轉換，不驗必填。
2. middleware 鏈（可補欄位、可直接回傳 outcome）。
3. 鏈末端 `args.validate`（必填、型別、enum；失敗 → `USAGE`，`details.issues`）。
4. `beforeExecute`（CLI 的 destructive 確認）。
5. `execute`，收到 `validate` 回傳的值。

middleware 補上的必填欄位因此能通過驗證。

```ts
type Middleware<Ctx> = (call: { command: CommandDefinition<Ctx>; input: CommandInput; ctx: Ctx; channel: 'cli' | 'mcp' }, next: (input?: CommandInput) => Promise<CommandOutcome>) => Promise<CommandOutcome>;
```

`exitCode` 非 0 的 outcome：CLI 照常把 data／text 寫到 stdout、notes 寫到 stderr，回傳該 exit code；MCP 不設 `isError`，照常回傳 `structuredContent`，狀態由工具在 data 內表達。

**CommandSource**（只負責離線載入，不連網）：

```ts
interface LoadContext<Env> { readonly globals: Readonly<Record<string, unknown>>; readonly processEnv: ProcessEnv; readonly purpose: 'help' | 'dispatch' | 'mcp'; readonly env: Env }
interface CommandSource<Ctx, Env = undefined> { readonly id: string; readonly kind: 'local' | 'remote'; load(ctx: LoadContext<Env>): Promise<readonly CommandDefinition<Ctx>[]> }
localSource<Ctx, Env>(commands, id?: string): CommandSource<Ctx, Env>            // kind: 'local'
cachedListSource<Ctx, Item, Meta, Env>(options: {
  id: string;
  storage: StorageBackend;
  cacheKey: (env: Env) => string | Promise<string>;                                  // 檔案安全的 storage key，例如依 profile
  decodeItem: (raw: unknown) => Item | null;                                         // 形狀不符 → null
  decodeMeta: (raw: unknown) => Meta | null;
  isValid: (cache: CachedList<Item, Meta>, env: Env) => boolean | Promise<boolean>;  // 例如 baseUrl 相符
  fallback: (env: Env) => { items: readonly Item[]; meta: Meta };                    // 內建清單
  toCommands: (snapshot: { items; meta; savedAt: string | null; fromCache: boolean }, env: Env) => readonly CommandDefinition<Ctx>[];
  now?: () => Date;
}): CommandSource<Ctx, Env> & { save(cacheKey: string, items: readonly Item[], meta: Meta): Promise<void> }   // kind: 'remote'
composeSources(sources, { onConflict: 'first-wins' | 'error' }): CommandSource
```

- 載入只讀本機儲存。快取不存在、讀不到、格式不符、`isValid` 為否或拋錯，一律是 cache miss（改用 `fallback`），不是錯誤；help、群組 help、未知指令建議都載入同一份離線來源，不呼叫任何 fetch。
- `save` 只在工具的明確同步指令中呼叫；core 從不自動抓取。快取格式 `{ "format": 1, "savedAt", "meta", "items" }`，原子寫入；快取檔不在磁碟相容承諾內。
- `LoadContext.env` 是 `runCli` 的 `loadContext(globals)` 結果：輕量、不得讀憑證。
- `composeSources` 依序合併；撞名時 `first-wins` 保留先到的，`error` 丟 `CommandDefinitionError`。全為 local 才算 local。

### 5.9 runCli

```ts
runCli<Ctx, Env = undefined>(argv: readonly string[], options: {
  namespace: Namespace; version: string;
  sources: CommandSource<Ctx, Env> | readonly CommandSource<Ctx, Env>[];
  globalFlags?: readonly GlobalFlagSpec[];          // { name, short?, type: 'string' | 'boolean', description, env?: string（完整變數名） }
  loadContext?: (globals) => Env | Promise<Env>;    // 只供 sources 載入：輕量，不讀憑證
  createContext: (globals, input, command) => Ctx | Promise<Ctx>;   // 執行期 context
  io: { stdout; stderr; confirm?: (question: string) => Promise<boolean>; readStdin?: () => Promise<string> };
  output: OutputSpec | ((globals) => OutputSpec);
  errorMap: ResolvedErrorMap; messages: Messages;
  processEnv?: ProcessEnv;                          // 預設 process.env
  middleware?: readonly Middleware<Ctx>[];
  help?: { header?: string; commandLines?: (cmd) => readonly string[]; footer?: string };
  versionOutput?: 'text' | 'json' | ((info: { name: string; version: string }) => string);
  reservedWords?: readonly string[];                // 指令不得以這些詞開頭；交給 fallback
  fallback?: (rawArgv: readonly string[]) => Promise<number | null>;
  suggest?: boolean;                                // 未知指令給「你是不是要」建議（預設 true）
  onSourceWarning?: (message: string) => void;      // 預設寫到 stderr
}): Promise<number>                                 // exit code
```

**旗標與解析**：

- 內建全域旗標：`--output/-o <table|json>`（`--format` 永遠是同義詞）、`--help/-h`、`--version/-v`、`--yes`（僅 destructive 指令）。其他值的 `--output` → `USAGE`。
- 工具的 `globalFlags` 可帶 `env`：旗標缺席時取該環境變數（空白視為未設；boolean 認 `1`／`true`／`yes`／`on`）；旗標優先。`globalFlags` 的名稱不得與內建或彼此重複，也不得為 `format`。
- 兩階段解析：第一輪只在 `--` 之前收集工具的 `globalFlags`（並越過 `--output`／`-o`／`--format`），足以載入 sources 與比對指令路徑；匹配到指令後，才依該指令的 `shadowGlobals` 解析內建旗標。
- 指令的 flag 或 short 與有效全域旗標同名時，除非 `shadowGlobals` 明示遮蔽，否則定義錯誤。`shadowGlobals: ['output']` 同時遮蔽 `-o`，該指令的輸出格式改用 `--format`；指令有名為 `format` 的欄位時，欄位優先於同義詞。
- 預設解析：`--flag value`、`--flag=value`、`-s value`、布林 `--flag`／`--no-flag`／`--flag=false`、`--` 之後全為位置參數、`string[]` 可重複、`json` 型別以 `JSON.parse`；`-` 加數字的 token 是值，不是旗標。哪些旗標是布林由 `fields` 決定，因此 `--flag value` 不會誤吞布林旗標之後的詞。位置參數依 `positionals` 順序綁定，最後一個若為 `string[]` 吞掉其餘；多餘的位置參數、未知旗標、缺值、數字格式錯誤 → `USAGE`。
- `parseInput` 收到的是去掉全域旗標後剩下的 token（含位置參數）。

**路由與 help**：

- 比對：最長路徑優先、別名路徑等價。`<cli> help [path]` 與 `<cli> <cmd> --help` 直接輸出 help，不呼叫任何解析器；`<cli> <group>` 輸出群組 help；沒有指令詞時輸出 root help。help 輸出到 `OutputSpec.helpStream`。
- 明示 `--help` 時刻意寬容，不檢查其餘 token（方便在打到一半的指令後補 `--help`）。
- 其餘不執行指令的路徑（root help、群組 help、`help <path>`、`--version`）嚴格檢查其餘 token：未知旗標、無效的 `--output`、多餘參數、孤立的 `--` 一律 `USAGE`；這些路徑不接受 `--yes`，印 help 時不接受 `--version`。`--help` 優先於 `--version`。
- `<cli> <cmd> --version`：先以該指令的規則嚴格檢查剩餘 token（不呼叫 `parseInput`），再印版本；不接受 `--yes` 與孤立的 `--`。有 `parseInput` 的指令，未宣告的旗標無法驗證（解析器不執行）而放行；已宣告旗標照常驗證，多餘的位置參數與 `--` 之後的 token 一律 `USAGE`。`<cli> <group> --version` → `USAGE`。
- `<cli> help <cmd> …` 不算明示 `--help`：多餘參數、`--`、`--yes`、`--version`、未知旗標一律 `USAGE`，規則同 `help <group>`。
- help 與 version 的偵測使用指令自己的欄位掃描，所以 `--query -h` 的 `-h` 是 `--query` 的值。有 `parseInput` 的指令，其欄位旗標連同值原樣交給 `parseInput`，不被全域旗標截走。
- 指令前的內建開關可寫成 `--help=true`、`--no-yes` 等形式。
- 已知限制：第一輪掃描不知道指令會遮蔽哪些全域旗標，所以夾在指令詞之間的旗標一律依全域旗標的型別跳過。指令以 `shadowGlobals` 改變某旗標的型別時，把該旗標放在完整指令路徑之後。
- help 輸出前一律去除終端跳脫序列與控制字元（保留換行），遠端指令清單的文字不能注入終端控制碼。
- 未知指令 → `UNKNOWN_COMMAND`，`details` 帶 `command` 與 `didYouMean`（編輯距離不超過 `max(2, ⌊長度/3⌋)` 或前綴相符，最多 3 筆）。
- `reservedWords`：第一個指令詞在清單內時，原始 argv（未經全域解析）直接交給 `fallback`。沒有匹配到指令（含空 argv、根層 `--help`）且有 `fallback` 時也先交給它；`fallback` 回 `null` 才由 core 處理。`--version` 在沒有指令詞時直接處理，不載入 sources。`fallback` 每次執行最多呼叫一次。
- help 版面：標頭預設 `<displayName> <version>`（`help.header` 覆寫）；列出指令、全域選項；`commandLines` 在指令下附加行；`footer` 附於 root help 末。布林欄位預設為 `true` 時顯示 `--no-<flag>`；必填與預設值以 `[required]`、`[default …]` 標示；被遮蔽的全域旗標與非 destructive 指令的 `--yes` 不列出。

**載入時檢查**：

- 每個指令檢查：`reservedWords` 開頭、欄位 flag／short 重複、與有效全域旗標撞名、`yes` 欄位、`positionals` 不在 `fields`。
- 路徑（含別名）撞名：local 指令之間丟 `CommandDefinitionError`（`runCli` 原樣拋出，不經錯誤格式化，開發期就失敗）；remote 指令撞名或違規則跳過並經 `onSourceWarning` 回報；local 與 remote 撞名時 local 取代 remote 並回報。

**其他**：

- destructive 指令未帶 `--yes`：沒有 `io.confirm` → `USAGE`（不呼叫 `preview`）；有則顯示 `preview`（若有）與確認問題，拒絕 → `CANCELLED`。確認發生在 `validate` 之後。
- 輸出格式：`--output` > `OutputSpec.defaultFormat`；`text` 省略時 table 模式輸出 JSON。

### 5.10 MCP stdio（`./mcp`，綁 SDK v1）

```ts
createMcpServer<Ctx>(options: {
  namespace; version: string; commands: readonly CommandDefinition<Ctx>[];
  createContext: (input, command) => Ctx | Promise<Ctx>;
  middleware?; errorMap; messages;
  toolName?: (cmd) => string; toolDescription?: (cmd) => string;
}): Promise<Server>                                         // SDK 低階 Server
startMcpStdio(server: Server, options?: { stdin?; stdout?; messages? }): Promise<void>
```

- 不用 `McpServer.registerTool`（它要求 Zod schema，並且在 callback 之前先驗證）。改用低階 `Server` ＋ `setRequestHandler(ListTools／CallTool)`：`tools/list` 回 `args.jsonSchema()`，`tools/call` 走與 CLI 相同的「middleware → validate → execute」。SDK 以動態 import 載入，缺少時 `MCP_UNAVAILABLE`。
- 只開放 `mcp: true`。tool 名稱預設 `<namespace.name>_<path 各詞>`（`-` → `_`），重名在建立時丟 `TypeError`；description 預設為 `summary`，有 `description` 時接在其後；`annotations` 直接映射四個 hint，`title` 為 `<name> <path>`。
- 結果：`content` ＝ `summary`（若有）＋ `notes` ＋ JSON 文字；`structuredContent` ＝物件化的 data（非物件包成 `{ result }`）。錯誤：`isError: true`，`content` 為 `<code>: <message>`，`structuredContent.error = { code, message, details }`（套 `publicCode`、已遮罩）。未知 tool 為協定層 `InvalidParams`。
- MCP 通道不做 destructive 確認（由 client 依 `destructiveHint` 決定）；`exitCode` 不影響結果形狀。
- `startMcpStdio` 在 SDK 載入成功後，把 `console.log`／`info`／`debug` 導到 stderr，stdout 專屬協定。
- SDK v2 支援列為後續 major。

### 5.11 登入（`./auth`）

```ts
newPkce(): { readonly verifier: string; readonly challenge: string; readonly method: 'S256' }   // 32 隨機位元組，base64url
challengeOf(verifier: string): string
confirmationCodeOf(challenge: string): string        // SHA-256(challenge) hex 前 6 碼大寫
openInBrowser(url: string, options?): Promise<boolean>
listenLoopback(options: {
  ports: 'random' | readonly number[]; state: string; messages: Translator; clientName: string;
  timeoutMs?: number; callbackPath?: string; timeoutHint?: string;
}): Promise<LoopbackListener>
interface LoopbackListener { readonly port: number; readonly redirectUri: string; readonly result: Promise<{ readonly code: string }>; close(): void }

interface AuthProvider<C> {
  prepare?(signal: AbortSignal): Promise<void>;         // discovery ＋（需要時）註冊
  authorizeUrl(input: { redirectUri: string; state: string; pkce: Pkce; port: number }): string;
  exchange(input: { code: string; verifier: string; redirectUri: string }, signal: AbortSignal): Promise<C>;
  isStaleClient?(error: unknown): boolean;              // 失敗是否因 client 已失效
  invalidateClient?(): Promise<void>;                   // 下次 prepare 重新註冊
  commit?(): Promise<void>;                             // 憑證存好後，持久化 prepare 學到的東西（新 client id）
  readonly loopbackPorts: 'random' | readonly number[];
  readonly showConfirmationCode?: boolean;
  readonly timeoutHint?: string;                        // 附加在 AUTH_TIMEOUT 訊息後
  readonly refresh: RefreshSpec<C>;
  revoke?(credential: C, signal: AbortSignal): Promise<void>;
}
runLoopbackLogin<C>(options: {
  provider: AuthProvider<C>; store: CredentialStore<C>; profile: string; messages: Translator;
  announce: (text: string) => void;
  clientName?: string; openBrowser?: (url: string) => Promise<boolean>;
  timeoutMs?: number;                                   // 等瀏覽器，預設 5 分鐘
  requestTimeoutMs?: number;                            // prepare／exchange／revoke 各自，預設 30 秒
  afterExchange?: (credential: C) => Promise<C>;
  revokePrevious?: boolean;
}): Promise<C>
logout<C>(options: { provider; store; profile; revoke?: boolean; requestTimeoutMs?: number }): Promise<{ readonly removed: boolean }>
```

**loopback 規則**：

- 只綁 `127.0.0.1`；`ports: 'random'` 讓系統指定，清單則依序嘗試，全被占用 → `LOGIN_PORT_BUSY`。`state` 不得為空（`RangeError`）。
- 只考慮 `GET <callbackPath>`（預設 `/callback`）且 `Host` 等於 `127.0.0.1:<port>`；方法或 Host 不符回 400，路徑不符回 404。
- 任何回呼（含 `error=`）都必須帶 state，以雜湊後 `timingSafeEqual` 比對；缺少或不符只回 400，不結束等待。缺少 `code` 同樣回 400 並繼續等待。
- 第一個 state 相符的回呼結束等待並關閉 server；之後的請求一律回 400。callback 帶 `error=` 時一律轉成 `AUTH_DENIED`（`details.oauthError`；`error` 與 `error_description` 先 `sanitizeCell` 並截至 200 字元）。
- 所有回應帶 `cache-control: no-store`、`referrer-policy: no-referrer`、`connection: close`、CSP（`default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'`）；頁面內容 HTML escape（`& < > " '`）；handler 全面 try/catch，例外一律回 400。
- 關閉時 `close()` ＋ `closeIdleConnections()`，1 秒後（`unref`）`closeAllConnections()`。逾時（預設 5 分鐘）→ `AUTH_TIMEOUT`，附 `timeoutHint`；提早 `close()` → `CANCELLED`。
- `openInBrowser` 只接受 http(s) URL，先正規化為 `new URL(url).href`，再依平台呼叫 `open`、`xdg-open` 或 `rundll32 url.dll,FileProtocolHandler`（Windows 不經 `cmd.exe`：授權網址來自伺服器 metadata，`cmd` 會解析其中的 `&`、`|`、`^`），網址一律是單一參數；失敗回 `false`。

**`runLoopbackLogin` 流程**：

1. `store.assertReadable()`：授權碼只能兌換一次，損毀檔要先擋。
2. `provider.prepare()` → 監聽 → 先 `announce` 網址（`showConfirmationCode` 時再附確認碼與埠）→ 嘗試開瀏覽器（5 秒逾時，失敗只算沒開成）→ 等 code → `exchange`。
3. client 失效重跑：只在 provider 有 `invalidateClient` 且 `isStaleClient(error)` 為真時，`announce` 原因、`invalidateClient()` 後**整個流程重跑一次**（授權碼已用掉，需要新的瀏覽器授權）；第二次仍失敗丟 `OAUTH_STALE_CLIENT`。callback 的 `error=` 已轉成 `AUTH_DENIED`，同樣交給 `isStaleClient` 判斷。
4. `afterExchange`（例如用新 token 查帳號；新 token 由參數傳入，不經 store）。失敗則不寫入新憑證。
5. `store.transact`：讀舊憑證、寫新憑證。
6. 鎖外：`provider.commit()`（保存這次登入新註冊的 client），失敗（含同步例外）吞掉。排在撤銷之前，撤銷中斷也不會漏存。
7. 鎖外：`revokePrevious` 且 provider 有 `revoke`、且舊憑證與新憑證不是同一個 grant（`sameGrant`）時，盡力撤銷舊憑證，失敗吞掉。

`logout`：`transact` 內移除 profile；`revoke: true` 且 provider 有 `revoke` 時，本機移除後在鎖外盡力撤銷，失敗不影響本機登出。

### 5.12 內建 OAuth2 provider（`./auth/oauth2`）

```ts
oauth2Provider(options: {
  baseUrl: string; clientName: string; scopes: readonly string[]; ports: readonly number[];
  loadClientId: () => Promise<string | undefined>;
  saveClientId: (id: string | undefined) => Promise<void>;   // undefined 表示清除
  forceNewClient?: boolean;
  fetch?: typeof fetch;
  refreshMarginMs?: number;               // 預設 60_000
  deadGrantStatuses?: readonly number[];  // 預設 [400, 401]
  onDeadGrant?: 'remove' | 'keep';        // 傳給 freshCredential
  refreshTimeoutMs?: number;              // 傳給 freshCredential
  translator?: Translator; now?: () => number;
}): AuthProvider<OAuth2Credential>
interface OAuth2Credential { clientId; resource; tokenEndpoint; accessToken; refreshToken; expiresAt: number; scope }
```

- **Discovery**：RFC 8414（`oauth-authorization-server`）與 RFC 9728（`oauth-protected-resource`）；well-known 依 RFC 8414 §3 插在 host 與 path 之間。請求前先驗證 `baseUrl`：https 或 loopback 的 http、不含 userinfo、可解析，否則 `OAUTH_INSECURE_ENDPOINT`。
- `issuer` 必須與正規化後的 `baseUrl`（去尾斜線）完全相等，否則 `OAUTH_ISSUER_MISMATCH`；缺少 `issuer`、`authorization_endpoint`、`token_endpoint`、`resource`、`client_id` 等必要欄位 → `OAUTH_INVALID_RESPONSE`。
- 所有 endpoint 與 `resource` 必須與 `baseUrl` 同源（`OAUTH_FOREIGN_ENDPOINT`），且為 https（loopback 主機可為 http）、不含 userinfo（`OAUTH_INSECURE_ENDPOINT`）。
- 所有請求（discovery、註冊、token、refresh）設 `redirect: 'error'`，避免 307／308 把授權碼或 refresh token 轉送到他處。discovery、註冊、交換遇連線層失敗 → `NETWORK`；其他失敗依階段轉成 `OAUTH_DISCOVERY_FAILED`、`OAUTH_REGISTRATION_FAILED`、`OAUTH_TOKEN_FAILED`。
- **註冊**：RFC 7591 public client（`token_endpoint_auth_method: none`，`redirect_uris` 為固定埠清單 `http://127.0.0.1:<port>/callback`，`grant_types` 含 `authorization_code`、`refresh_token`）。`registration_endpoint` 選用；沒有已存 client 又沒有註冊端點 → `OAUTH_REGISTRATION_FAILED`。沒有註冊端點時（預先註冊的 client），`invalid_client` 不視為 client 失效，原錯誤直接回報、不清除已存的 client id。
- **client id 生命週期**：先 `loadClientId`；新註冊的 id 先暫存，登入成功並存好憑證後由 `commit()` 才 `saveClientId`（`commit` 失敗吞掉，下次登入會重新註冊）；`invalidateClient()` 清除儲存並強制下次註冊；`forceNewClient` 同理。`isStaleClient` 承認 `OAUTH_TOKEN_FAILED` 與帶 `invalid_client`／`unauthorized_client` 的 `AUTH_DENIED`。`timeoutHint` 固定提示重新註冊。
- **授權與交換**：RFC 7636 PKCE（S256）、RFC 8707 `resource`；授權網址保留 endpoint 原有 query。`expires_in` 須為有限且 ≥ 0 的數，否則用 3600 秒；交換回應缺 `refresh_token` → `OAUTH_INVALID_RESPONSE`；沒帶 `scope` 時用請求的 scopes。
- **Refresh**：`needsRefresh` ＝距到期不到 `refreshMarginMs`；`sameGrant` 比對 access 與 refresh token 都相同。送出前重驗 `baseUrl`，並要求儲存的 `tokenEndpoint` 與 `resource` 都與**目前**的 `baseUrl` 同源，避免把 refresh token 送到被竄改或過時的端點（違反 → `OAUTH_FOREIGN_ENDPOINT`）。
- 失敗分類：abort／逾時與連線失敗 → `REFRESH_FAILED`；非 2xx → `REFRESH_FAILED`，`details` 帶 `status`、`deadGrant`、`oauthError`；`deadGrant` 為狀態碼在 `deadGrantStatuses` 內，或 OAuth error 為 `invalid_grant`／`invalid_client`／`unauthorized_client`；5xx 預設不是 dead grant。回應不是 JSON 物件 → `OAUTH_INVALID_RESPONSE`。refresh 回應沒帶 `refresh_token` 時沿用舊的。
- 不實作 `revoke`：RFC 7009 撤銷可能連帶撤銷同一 grant，需要時由工具自行提供。

### 5.13 重試（`withRetry`，可選）

```ts
interface RetryPolicy {
  readonly attempts: number;        // 總次數，含第一次；1 表示不重試
  readonly baseMs: number; readonly maxMs: number; readonly jitter: 'full' | 'none';
  readonly retryOn: (error: unknown, attempt: number) => boolean | { readonly afterMs: number };
}
withRetry<T>(fn: (attempt: number, signal: AbortSignal | undefined) => Promise<T>, policy: RetryPolicy, options?: { signal?; sleep?; random? }): Promise<T>
defaultRetryOn(error: unknown): boolean | { afterMs: number }
isNetworkFailure(error: unknown): boolean
parseRetryAfter(value: string | null | undefined, now?: number): number | null
```

指數退避 `min(maxMs, baseMs × 2^(attempt-1))`，`full` jitter 取 `random() × 退避`；`retryOn` 回傳 `afterMs` 時等該時間（上限 `maxMs`）。`signal` 中止即停止重試。`defaultRetryOn` 認得網路失敗（看穿 `cause` 與 `AggregateError`）與 HTTP 408／429／502／503／504，並尊重 `Retry-After`（秒或日期）；呼叫端以帶 `status`（與 `retryAfter`）的錯誤回報 HTTP 狀態。`DEFAULT_RETRY_POLICY` 為不重試。

core 內部不使用 `withRetry`：refresh、exchange、register 非冪等，一律不重試；工具自己的 API client 有需要時才接。

### 5.14 測試輔助（`./testing`，unstable）

`createTempEnv(namespace, extra?)`：把 config、cache、state 目錄與 `HOME` 指到全新暫存資料夾，附 `cleanup()`。`createFakeClock(start?)`：`now`、`advance`、`set`。`createRecordingFetch(handler)`：回應由 handler 決定並記錄每個請求。此子路徑不在穩定保證內。

## 6. 鎖協定

鎖是一個目錄，內含 `owner.json`（`pid`、隨機 `token`、`host`、`createdAt`）。兩種取鎖模式：

| 模式     | 取鎖方式                                                                                                       | 用途                                                                          |
| -------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `staged` | `mkdtemp(lockDir + '.new.')` 建暫存目錄，先寫好 `owner.json`，再 `rename` 到 `lockDir`                         | 預設。鎖目錄永遠非空，目標存在時 rename 失敗（`EEXIST`／`ENOTEMPTY`）＝未取得 |
| `mkdir`  | `mkdir(lockDir)` 後，先以 `wx` 建 `pid`、再以 `wx` 建 `owner.json`；兩檔皆成功後重讀確認 token 與 pid 都是自己 | 與以 `mkdir` ＋ `pid` 檔上鎖的既有程序互斥                                    |

`mkdir` 模式任一步 `EEXIST` 視為未取得並重試，絕不刪除 `lockDir`：舊版只寫 `pid`、或被放回的 tombstone，都會在第一步被擋下。**同一把鎖的所有使用者必須用同一種模式**，因為 staged 的 rename 會覆蓋 `mkdir` 剛建、尚未寫入 owner 的空目錄；模式因此綁在 `LockRef`，由 `createFileStorage({ lockMode })` 決定。

演算法：

1. **取鎖**：依模式嘗試；未取得時先判定殘留（第 3 點），再等待 `pollMs`。接管成功（`removed`／`missing`）時立即重試，但重試前讓出事件迴圈一次。每輪檢查 `waitMs` 期限，逾時 → `LOCK_TIMEOUT`（無法搬移的殘留鎖也一樣，不忙等）。
2. **身分**：`t:<token>` ＋ dev ＋ ino（以 bigint 讀取）；沒有 token（舊格式）為 `no-token:<pid>:dev:ino`，pid 用來區分被重用的 inode。讀 owner 時 `owner.json` 不存在就改讀 `pid` 檔，讓舊版持有者死亡時能立刻接管；`owner.json` 與 `pid` 檔指向不同程序時（owner 可能寫進了別人的鎖），兩者都不採信，只依年齡判殘留。`mkdir` 模式寫 `owner.json` 前重新確認目錄 inode 與 `pid` 檔仍是自己的。
3. **殘留判定**：(a) owner 的 `host` 與本機相同（沒有 `host` 的舊格式視為本機）、pid 不是自己且不存在（`kill(pid, 0)` 回 `ESRCH`）；或 (b) 目錄 mtime 超過 `staleMs`。不同 host 的鎖不看 pid。
   - **接管守衛**：「判定 → 搬移 → 刪除」在旁邊的短鎖 `<lockDir>.reclaim`（`mkdir`）之下進行，同一時間只有一個本函式庫的程序在移除鎖；守衛被占用時這輪不接管、照常等待。守衛只持有幾個 system call 的時間，守衛內有自己的 token，釋放時只刪自己的守衛；當機留下的守衛超過 `clamp(staleMs/4, 50 ms, 5 s)` 後，先搬開再確認仍舊才刪。釋放自己的鎖也先取守衛（取不到就在上述時限後照常釋放）。
   - 在守衛下重新判定，再 `rename` 到 tombstone；tombstone 身分與判定時一致**且仍屬殘留**才刪。否則就是別人的鎖：對帶 token 的鎖寫入 `disturbed` 標記後放回（放不回就留著），絕不刪除；舊格式的鎖不寫標記，以免它的 `rmdir` 釋放失敗。
   - **殘餘限制**：目錄 rename 無法做原子的「比對後交換」。未使用守衛的舊版程序、或守衛持有者停頓超過守衛時限，仍可能在一個 system call 的空窗內移動到別人的鎖；`disturbed` 標記讓受影響的持有者改判失鎖，不再寫入。要完全消除需改用 `flock`／`fcntl`，這需要原生相依，目前不採用。
4. **心跳**：持有期間每 `heartbeatMs` 對鎖目錄 `utimes`，活著的持有者不會被判殘留。心跳前先確認身分仍是自己且沒有 `disturbed` 標記，不是就停止心跳並記為遺失。持有超過 `maxHoldMs` 停止心跳，讓卡住的持有者最終被接管。計時器 `unref`。
5. **釋放**：只刪自己身分的鎖；自己的鎖帶有 `disturbed` 標記時照樣刪除（不留下擋住後續呼叫），但回報 `LOCK_LOST`。釋放時鎖已不是自己的（身分不符、有 `disturbed` 標記、目錄已消失）→ `work` 結束後丟 `LOCK_LOST`（寫入可能已與他人交錯）；`work` 本身拋錯時保留原錯誤，釋放失敗不蓋掉它。
6. **寫入守門**：`isLockStillOwned(dir)` ＝目前流程持有、登錄表中的 token 相符、磁碟上 owner token 仍是自己、沒有 `disturbed` 標記。`CredentialStore`、`ConfigStore` 的鎖內寫入在寫之前檢查，不符丟 `LOCK_LOST`。
7. **重入**：同一非同步流程對同一把鎖可重入。判斷依據是「`AsyncLocalStorage` 記錄的持有 token」**且**該 token 仍在全域「目前持有中」登錄表（釋放時移除）；鎖釋放後仍在跑的遺留 promise 再進鎖視為新取鎖，不會越過互斥。
8. **巢狀**：持有一把鎖時再取另一把不同的鎖 → `LOCK_NESTED`（除非 `allowNested`）。core 自身從不巢狀取鎖；需要巢狀的呼叫端自行保證固定順序。
9. **路徑正規化**：`LockRef.dir` 一律 `resolve` 後對父目錄 `realpath`，重入與巢狀以正規化路徑比對。`withDirLock` 在取鎖前建立父目錄；`holdsLock`、`isLockStillOwned` 不建任何東西。

## 7. Refresh 協定

```ts
interface RefreshSpec<C> {
  needsRefresh(credential: C, nowMs: number): boolean;
  sameGrant(a: C, b: C): boolean;                     // 檔案裡的是否仍是呼叫者手上那組（比對 access 與 refresh token，伺服器不輪替 refresh token 時才分得出新舊）
  refresh(credential: C, signal: AbortSignal): Promise<C>;
  isDeadGrant(error: unknown): boolean;
  readonly onDeadGrant?: 'remove' | 'keep';           // 預設 'remove'
  readonly timeoutMs?: number;                         // 預設 30_000
  endpointOf?(credential: C): string;                  // 訊息用
}
freshCredential<C>(store: CredentialStore<C>, profile: string, spec: RefreshSpec<C>, options?: { now?: () => number; rejected?: C }): Promise<C>
lockMarginOf(staleMs: number): number                  // min(5_000, floor(staleMs / 4))
```

1. **熱路徑**：鎖外讀一次。沒有憑證 → `NOT_LOGGED_IN`，不建鎖目錄；沒有 `rejected` 且 `needsRefresh` 為假 → 直接回傳，不取鎖。
2. **取鎖重讀**（`transact`）：不存在 → `NOT_LOGGED_IN`。「已由他人換好」＝`!needsRefresh(current) && (rejected === undefined || !sameGrant(current, rejected))`，成立就回傳 current。`rejected` 是呼叫端剛被 API 以 401 拒絕的憑證。
3. **呼叫** `spec.refresh(current, signal)`，並強制逾時：`timeoutMs` 到就 abort signal，立刻以 `REFRESH_FAILED` 回覆呼叫者；但**鎖不釋放**，由背景繼續持有（心跳照跑），直到原請求結束或達到絕對期限 `holdDeadline = 開始時間 + (staleMs - lockMarginOf(staleMs))`。
   - 原請求晚到的成功結果仍寫回（伺服器已輪替，丟掉會造成必然登出）；晚到的 dead grant 依第 4 點處理；其他晚到錯誤忽略。
   - 期限到時仍未結束的請求被放棄，其結果不寫入（provider 不理 signal 又超過上限屬 provider 缺陷）；晚到結果的寫入同樣經過 `isLockStillOwned`，失鎖則不寫。背景錯誤被吞掉，不產生 unhandled rejection。
4. **dead grant**（`isDeadGrant`）：`onDeadGrant: 'remove'` 時在鎖內刪除該 profile；兩種設定都丟 `NOT_LOGGED_IN`。其他錯誤原樣拋出，不動檔案。
5. **成功**：鎖內寫回。**回應呼叫端發生在寫入完成並放鎖之後**，所以回應當下磁碟已是新憑證；寫入失敗或 `LOCK_LOST` 會傳到呼叫端，不會回傳一組沒存下來的 token。只有逾時分支提前回覆。

**不變條件**：每次呼叫都會驗證 `0 < timeoutMs < staleMs - lockMarginOf(staleMs)`，違反丟 `RangeError`。加上心跳與第 3 點的背景持有，持有者還在等 token endpoint 時鎖不會被接管。**只要 provider 在 `staleMs - lockMarginOf(staleMs)` 內結束請求，同一 refresh token 不會被並行送出。**

**已知限制**：refresh 逾時後伺服器可能其實已處理並輪替，下一次呼叫會再送同一個舊 token，此時伺服器回 dead grant、使用者需重新登入；這是 refresh token 輪替的協定本質，core 無法消除。程序在 refresh 成功、寫入前被 `SIGKILL` 的可觀測行為相同。

## 8. 安全不變條件

測試必須守住：

1. 憑證檔 0600、新建目錄 0700；寫入不會留下部分內容。
2. 損毀的憑證檔永遠報 `CREDENTIALS_CORRUPT`，絕不覆寫成只剩當前 profile。
3. 同一 refresh token 不會被並行送出（N 個程序同時 `freshCredential` → 伺服器只收到 1 次 refresh）；provider 不理 abort 時，只要請求在期限內結束也成立，且晚到的成功結果會被寫回。
4. 鎖只會在判殘留後被接管；活著且有心跳的持有者不會被接管；接管不會刪掉別人的新鎖；釋放不會刪掉接手者的鎖；失鎖後不寫入。
5. refresh 逾時小於鎖殘留時限（每次呼叫檢查）。
6. loopback 不接受錯 Host、錯 method、錯 path、錯 state（含 `error=`）；錯 state 不終止流程。
7. OAuth endpoint 必須同源、https、不含 userinfo、不跟隨重導；issuer 相符；refresh 只送往與目前 `baseUrl` 同源的端點。
8. 錯誤輸出（訊息、details、debug stack）經遮罩，不含 token、verifier、授權碼。

## 9. 測試策略

- **單元**：vitest，每個模組一個 `*.test.ts`，注入 fake clock、`fetch`、`sleep`、`random`。涵蓋率門檻（整體）：statements 90%、branches 85%、functions 90%、lines 90%。
- **鎖**：
  - 接管：死 pid（有 host、無 host、只有 `pid` 檔）立即接管；活 pid 但 mtime 逾 `staleMs`（關掉心跳）被接管；不同 host 的鎖不看 pid；判定後、搬移前被換成新鎖（`hooks.afterJudged`），新鎖保留；無法搬移的殘留鎖逾時而非忙等。
  - 行為：可重入；巢狀不同鎖 → `LOCK_NESTED`；等待逾時；選項驗證；釋放後遺留 promise 再進鎖不被當成重入；鎖已被接手時釋放不刪、丟 `LOCK_LOST` 且與繼任者並存。
  - 心跳：持有數倍 `staleMs` 的工作不被其他程序接管；超過 `maxHoldMs` 停止心跳後可被接管。
  - `mkdir` 模式：空鎖目錄（剛建、尚未寫 owner）不會被搶；owner 檔後出現的目錄不被認領。
  - 混版本：以只含鎖演算法的最小舊實作（`mkdir` ＋ `pid` 檔）在子程序中與新版搶同一把鎖，共享計數器檔案的讀改寫不丟失更新；staged 模式多程序同理。
- **refresh 競態**：
  - 8 個 `child_process.fork` 子程序同時對同一憑證檔 `freshCredential`，對本機 HTTP token server 計數：refresh 恰好 1 次，所有程序拿到同一組新 token，檔案為合法 JSON；同程序並發也只 refresh 一次。
  - refresh 逾時不動檔案；provider 不理 signal 時呼叫者準時拿到 `REFRESH_FAILED`、鎖仍被背景持有，逾時後第二個程序會等待而不並行送出，晚到的成功結果被寫回；超過期限的晚到結果不寫入。
  - dead grant 依 `onDeadGrant` 刪或留；`rejected` 模式下別人已換好則不再換；回應當下磁碟已是新憑證，寫入失敗時呼叫端收到錯誤；refresh 途中程序被 kill，其他程序立即接管，且花掉的 token 讀成已登出。
- **損毀檔**：空檔、空白、截斷、BOM、陣列、字串、`null`、包裝版型內部形狀錯誤、目錄、`EACCES`、殘留 `.tmp` 檔、rename 失敗；一律不覆寫原檔，錯誤碼正確，訊息含檔案位置。
- **原子寫入**：寫入中丟例外不留暫存檔、原檔不變；既有 0644 檔寫入後為 0600；多程序並發寫入，最後檔案必為其中一份完整內容。
- **輸出**：CJK、emoji（含 ZWJ）、組合字元、控制字元清除的快照；JSON 信封；遮罩（巢狀、陣列、循環、共享物件、`BigInt`、`Date`、無法轉字串的值）。
- **Command**：解析矩陣、別名、最長路徑、help 快照（`en`／`zh-TW`、stdout／stderr）、destructive 確認（非互動要 `--yes`、此時不呼叫 `preview`）、middleware 兩通道都被呼叫且能改 input、`exitCode` outcome 的 stdout／exit 行為、`parseInput` 覆寫、middleware 補上必填欄位後通過驗證、全域旗標撞名在載入時丟錯而 `shadowGlobals` 可遮蔽、`fallback` 收到原始 argv、`cachedListSource` 的 `isValid`／`fallback`／`save` 原子性、help 載入離線來源而不呼叫任何 fetch。
- **Exit code 契約快照**：`standard`、`minimal` 兩組，所有核心錯誤碼的 exit code 與 `publicCode`。
- **MCP**：SDK `InMemoryTransport` 實測 `tools/list`、`tools/call`、錯誤形狀、`exitCode` outcome 形狀；stdio 子程序 stdout 純淨測試。
- **登入**：loopback 真實 HTTP 請求（錯 Host、POST、錯 path、錯 state、錯 state 的 `error=`、正確 state 的 `error=access_denied`、正確 state 的 `error=invalid_client` 觸發重跑、逾時、固定埠全占、HTML escape）；`runLoopbackLogin` 以 fake provider 跑完整流程與 stale client 重跑；oauth2 provider 對本機假授權伺服器跑 discovery、註冊、交換、refresh，含跨源 endpoint、http endpoint、issuer 不符、307 重導被拒。
- **套件形狀**（`check:package`）：打包後在乾淨目錄安裝 tarball（不裝 peer），以 ESM `import` 與 CJS `require` 逐一載入非 peer 子路徑；同一程序同時載入 ESM 與 CJS 版本，鎖重入與 `isCliError` 仍正確；兩套 tsconfig 的 consumer typecheck：(1) `commonjs`、`node10`、`exactOptionalPropertyTypes: true`、`lib: es2020`、`skipLibCheck: false`；(2) `nodenext`、`exactOptionalPropertyTypes: false`；裝了 peer 後 ESM 與 CJS 都能載入 `./mcp`、`./zod` 並建立 server；`publint`、`@arethetypeswrong/cli`。
- **CI**：GitHub Actions，Node 22 與 24，ubuntu ＋ macos；依序 typecheck、lint、format check、coverage、build、package check。

## 10. 相容與版本政策

- SemVer。`0.x` 期間 minor 可含破壞性變更，但必須寫在 CHANGELOG 的 `BREAKING` 段。
- **公開 API**：`exports` 子路徑的匯出符號與型別、核心錯誤碼清單、`MessageKey` 清單（新增屬 minor）、`standard`／`minimal` 的 exit code 對應、磁碟格式（codec 讀寫格式、`owner.json`）。`./command` 同時匯出較低階的零件（`parseArgs`、`createRegistry`、`resolveGlobals`、help renderer、`invokeCommand`），屬公開匯出，但多數工具只需要 `runCli`。
- 磁碟格式變更必須能讀舊格式至少一個 major；鎖格式變更必須與前一版互斥正確，並有混版本測試。`cachedListSource` 的快取檔、`testing` 子路徑、`LockTestHooks` 不在穩定保證內。
- Node：跟隨官方 active ＋ maintenance LTS；放棄某版 Node 屬 major（1.0 後）。
- peer：`zod ^4`、`@modelcontextprotocol/sdk >=1.29 <2`；peer major 升級屬本套件 major。
- 發版：手動 tag `v<版本>` ＋ CHANGELOG；`npm pack --dry-run` 檢查檔案清單；GitHub Release 附 `npm pack` 產出的 `cli-spine-<版本>.tgz`，下游以 tarball URL 相依（v0.x 不發 npm）。不用 `github:` git 相依：pnpm 10+ 預設不跑相依套件的 `prepare`，會裝到未建置的原始碼。已發佈的 tarball 不可覆寫重傳（下游 lockfile 鎖 integrity），修正一律發新版本。

## 11. 既有工具導入要點

- `instanceof CliError` 全部改為 `isCliError`：ESM 與 CJS 兩份並存時，`instanceof` 會失效。
- 同步的 store 改成非同步會連鎖影響呼叫端，所有讀寫憑證與設定的路徑都要改為 `await`。
- 共用同一把鎖的所有程序必須用同一種鎖模式與相同的 `staleMs`：等待方以自己的 `staleMs` 判年齡，持有方以自己的 `heartbeatMs` 刷新，等待方的 `staleMs` 短於持有方的心跳間隔就會接管活著的鎖。部分既有工具以 `mkdir` ＋ `pid` 檔上鎖，導入時用 `lockMode: 'mkdir'` 與之互斥；該模式的 `staleMs` 要與舊實作的殘留時限一致，並避免舊版長駐程序與新版混跑時彼此判殘留。
- 從 `mkdir` 模式改成 `staged` 模式時，要同時換鎖目錄名稱（例如 `credentials.v2.lock`）：兩種模式不能共用同一路徑，屬一次性切換（flag day）。
- `exactOptionalPropertyTypes` 下，公開介面的選用屬性不接受明確的 `undefined`，沒有值就省略該鍵；刻意讓「未給」與「給了 `undefined`」不出現兩種語意。可用條件展開：`...(x === undefined ? {} : { x })`。
- Node 22 以上。
- 等待鎖逾時前的進度提示由工具在外層自行設 timer，core 不提供等待中回呼。
- 工具若要保留自己的指令分派，可用 `reservedWords` 與 `fallback` 漸進導入，也可以只取用 lock、credentials、output 等元件而不使用 `runCli`。
