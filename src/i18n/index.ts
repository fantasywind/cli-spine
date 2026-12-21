/**
 * Every string cli-spine shows a person. Tools pick a locale and override
 * any entry; `{name}` placeholders are filled by {@link format}, and `{cli}`
 * is always the namespace's command name.
 */
const EN = {
  'error.prefix': 'Error',
  'usage.unknownCommand': 'Unknown command "{command}". Run {cli} --help to list commands.',
  'usage.didYouMean': 'Did you mean: {suggestions}?',
  'usage.unknownFlag': 'Unknown option --{flag}. Run {cli} {command} --help for its options.',
  'usage.missingValue': '--{flag} needs a value.',
  'usage.invalidNumber': '--{flag} needs a number, got "{value}".',
  'usage.invalidInteger': '--{flag} needs a whole number, got "{value}".',
  'usage.invalidBoolean': '--{flag} takes true or false, got "{value}".',
  'usage.invalidJson': '--{flag} needs JSON: {reason}',
  'usage.invalidChoice': '--{flag} takes one of {choices}, got "{value}".',
  'usage.extraArguments': 'Unexpected arguments: {args}',
  'usage.invalidInput': 'Invalid {field}: {issue}',
  'usage.missingRequired': 'Missing required {field}.',
  'usage.invalidOutput': '--output takes table or json, got "{value}".',
  'usage.invalidOutputModes': '--output takes one of {choices}, got "{value}".',
  'validate.expectedType': 'expected {type}, got {actual}',
  'usage.confirmNonInteractive': '{command} cannot be undone. Add --yes to run it without a prompt.',
  'confirm.question': '{command}: {summary}. This cannot be undone. Continue?',
  cancelled: 'Cancelled; nothing was changed.',
  'help.commands': 'Commands',
  'help.options': 'Options',
  'help.arguments': 'Arguments',
  'help.globalOptions': 'Global options',
  'help.examples': 'Examples',
  'help.aliasesLine': 'Aliases: {aliases}',
  'help.required': 'required',
  'help.default': 'default {value}',
  'help.choices': 'choices {values}',
  'help.listSeparator': ', ',
  'help.type.string': 'string',
  'help.type.number': 'number',
  'help.type.integer': 'integer',
  'help.type.boolean': 'boolean',
  'help.type.array': 'array',
  'help.type.json': 'json',
  'help.more': 'Run {cli} <command> --help for its options.',
  'help.optionsPlaceholder': '[options]',
  'help.commandPlaceholder': '<command>',
  'help.flag.output': 'Output format: table, json',
  'help.flag.help': 'Show help',
  'help.flag.version': 'Show the version',
  'help.flag.yes': 'Run an irreversible command without asking',
  'auth.notLoggedIn': 'Not signed in. Run: {cli} auth login',
  'auth.signedOutMeanwhile': 'You were signed out while this command ran. Run: {cli} auth login',
  'auth.expired': 'Your sign-in has expired or was revoked. Run: {cli} auth login',
  'auth.openUrl': 'Sign in with the browser on this machine (it opens by itself if it can):\n{url}',
  'auth.confirmationCode':
    'Confirmation code {code}: approve only if the authorization page shows the same code and port {port}.',
  'auth.timeout': 'Timed out waiting for sign-in after {minutes} minutes.',
  'auth.timeoutStaleClientHint': 'If the sign-in page rejected this app, register it again and retry.',
  'auth.denied': 'Sign-in was declined.',
  'auth.failed': 'Sign-in failed: {error}',
  'auth.cancelled': 'Sign-in was cancelled',
  'auth.staleClientRetry':
    'This app is no longer registered with the server; registering again. Approve the sign-in once more.',
  'auth.portBusy': 'None of the login ports {ports} is free on 127.0.0.1.',
  'page.title': '{client}',
  'page.signedIn': '{client} is signed in. You can close this tab.',
  'page.declined': 'Sign-in was declined. You can close this tab.',
  'page.failed': 'Sign-in failed: {error}',
  'page.invalid': 'This sign-in request could not be verified. Return to the terminal and try again.',
  'page.badRequest': 'Bad request.',
  'page.notFound': 'Not found.',
  'credentials.corrupt':
    '{location} cannot be read as a credentials file. Fix or delete it, then run: {cli} auth login',
  'config.corrupt': '{location} is not a valid settings file. Fix or delete it.',
  'lock.timeout': 'Timed out waiting for the lock {location}. Try again.',
  'lock.lost': 'The lock {location} was taken over while in use; the change may be incomplete. Try again.',
  'lock.nested': 'Tried to take the lock {location} while holding {held}.',
  'refresh.timeout': 'Token refresh timed out ({endpoint}). Check your network and try again.',
  'refresh.network': 'Token refresh could not reach {endpoint}: {reason}',
  'refresh.failed': 'Token refresh failed (HTTP {status}).',
  'oauth.discoveryFailed': 'Could not read the sign-in settings from {url} ({reason}).',
  'oauth.issuerMismatch': 'The sign-in server at {origin} identifies itself as {issuer}; refusing to sign in.',
  'oauth.foreignEndpoint':
    'The sign-in settings for {origin} name endpoints on another origin ({keys}); refusing to sign in.',
  'oauth.insecureEndpoint': 'The sign-in endpoint {url} does not use https; refusing to sign in.',
  'oauth.registrationFailed': 'Registering this app with the server failed ({reason}).',
  'oauth.invalidResponse': 'The sign-in server response is missing "{field}".',
  'oauth.tokenFailed': 'Exchanging the authorization code failed ({reason}).',
  'oauth.staleClient': 'The server no longer recognises this app even after registering again ({reason}).',
  'mcp.unavailable': 'The MCP server needs the optional package @modelcontextprotocol/sdk. Install it and try again.',
  'network.unreachable': 'Could not reach {url}: {reason}',
  'update.available': '{cli} {latest} is available (you have {current}). Run {command} to update.',
  'update.required': '{cli} {current} is no longer supported (minimum {minimum}). Run {command} to update.',
} as const;

export type MessageKey = keyof typeof EN;
export type Messages = Readonly<Record<MessageKey, string>>;

const ZH_TW: Messages = {
  'error.prefix': '錯誤',
  'usage.unknownCommand': '未知的指令「{command}」，{cli} --help 可查看全部指令',
  'usage.didYouMean': '是不是要：{suggestions}？',
  'usage.unknownFlag': '未知的參數 --{flag}（{cli} {command} --help 可查看可用參數）',
  'usage.missingValue': '--{flag} 需要一個值',
  'usage.invalidNumber': '--{flag} 需要數字，收到「{value}」',
  'usage.invalidInteger': '--{flag} 需要整數，收到「{value}」',
  'usage.invalidBoolean': '--{flag} 只接受 true 或 false，收到「{value}」',
  'usage.invalidJson': '--{flag} 需要 JSON：{reason}',
  'usage.invalidChoice': '--{flag} 只接受 {choices}，收到「{value}」',
  'usage.extraArguments': '多餘的參數：{args}',
  'usage.invalidInput': '參數 {field} 不正確：{issue}',
  'usage.missingRequired': '缺少必填參數 {field}',
  'usage.invalidOutput': '--output 只接受 table 或 json，收到「{value}」',
  'usage.invalidOutputModes': '--output 只接受 {choices}，收到「{value}」',
  'validate.expectedType': '需要 {type}，收到 {actual}',
  'usage.confirmNonInteractive': '{command} 為不可逆操作，非互動環境請加 --yes 確認',
  'confirm.question': '{command}：{summary}。此操作不可逆，確定執行？',
  cancelled: '已取消，未執行任何變更',
  'help.commands': '指令',
  'help.options': '選項',
  'help.arguments': '位置參數',
  'help.globalOptions': '全域選項',
  'help.examples': '範例',
  'help.aliasesLine': '別名：{aliases}',
  'help.required': '必填',
  'help.default': '預設 {value}',
  'help.choices': '可選值 {values}',
  'help.listSeparator': '、',
  'help.type.string': '字串',
  'help.type.number': '數字',
  'help.type.integer': '整數',
  'help.type.boolean': '布林',
  'help.type.array': '陣列',
  'help.type.json': 'json',
  'help.more': '各指令的選項：{cli} <指令> --help',
  'help.optionsPlaceholder': '[選項]',
  'help.commandPlaceholder': '<指令>',
  'help.flag.output': '輸出格式：table、json',
  'help.flag.help': '顯示說明',
  'help.flag.version': '顯示版本',
  'help.flag.yes': '不詢問，直接執行不可逆操作',
  'auth.notLoggedIn': '尚未登入，請在終端機執行 {cli} auth login',
  'auth.signedOutMeanwhile': '執行期間已被登出，請在終端機執行 {cli} auth login',
  'auth.expired': '登入已過期或已被撤銷，請在終端機執行 {cli} auth login',
  'auth.openUrl': '請在本機瀏覽器開啟以下網址完成授權（能自動開啟時會直接開啟）：\n{url}',
  'auth.confirmationCode': '確認碼 {code}（授權頁顯示的確認碼與連接埠 {port} 必須一致才按授權）',
  'auth.timeout': '等待授權逾時（{minutes} 分鐘）',
  'auth.timeoutStaleClientHint': '若授權頁顯示無法辨識此應用程式，請重新註冊後再試',
  'auth.denied': '已取消授權',
  'auth.failed': '授權失敗：{error}',
  'auth.cancelled': '已取消登入',
  'auth.staleClientRetry': '伺服器已不認得此應用程式的註冊，正在重新註冊，請再授權一次',
  'auth.portBusy': '127.0.0.1 上的登入連接埠 {ports} 都被占用',
  'page.title': '{client}',
  'page.signedIn': '已授權 {client}，可以關閉此頁並回到終端機',
  'page.declined': '已取消授權，可以關閉此頁',
  'page.failed': '授權失敗：{error}',
  'page.invalid': '授權請求無法驗證，請回到終端機重新登入',
  'page.badRequest': '請求不正確',
  'page.notFound': '找不到頁面',
  'credentials.corrupt': '憑證檔 {location} 無法解析，請修正或刪除後重新執行 {cli} auth login',
  'config.corrupt': '設定檔 {location} 格式不正確，請修正或刪除',
  'lock.timeout': '等待鎖 {location} 逾時，請稍後再試',
  'lock.lost': '鎖 {location} 在使用中被接管，變更可能不完整，請再試一次',
  'lock.nested': '持有鎖 {held} 時又嘗試取得鎖 {location}',
  'refresh.timeout': '換發 token 逾時（{endpoint}），請檢查網路後再試',
  'refresh.network': '換發 token 時無法連線到 {endpoint}：{reason}',
  'refresh.failed': '換發 token 失敗（HTTP {status}）',
  'oauth.discoveryFailed': '無法從 {url} 取得登入設定（{reason}）',
  'oauth.issuerMismatch': '{origin} 的登入伺服器自稱 {issuer}，拒絕登入',
  'oauth.foreignEndpoint': '{origin} 的登入設定指向其他來源的端點（{keys}），拒絕登入',
  'oauth.insecureEndpoint': '登入端點 {url} 未使用 https，拒絕登入',
  'oauth.registrationFailed': '向伺服器註冊此應用程式失敗（{reason}）',
  'oauth.invalidResponse': '登入伺服器的回應缺少「{field}」',
  'oauth.tokenFailed': '兌換授權碼失敗（{reason}）',
  'oauth.staleClient': '重新註冊後伺服器仍不認得此應用程式（{reason}）',
  'mcp.unavailable': 'MCP server 需要選用套件 @modelcontextprotocol/sdk，請安裝後再試',
  'network.unreachable': '無法連線到 {url}：{reason}',
  'update.available': '{cli} {latest} 已推出（目前 {current}），執行 {command} 更新',
  'update.required': '{cli} {current} 已低於最低支援版本 {minimum}，請執行 {command} 更新',
};

export type Locale = 'en' | 'zh-TW';

export interface MessageCatalog {
  readonly cli: string;
  readonly messages: Messages;
}

/** The built-in strings for `locale`, with `overrides` applied. */
export const createMessages = (locale: Locale, overrides: Partial<Messages> = {}): Messages => ({
  ...(locale === 'zh-TW' ? ZH_TW : EN),
  // An override left undefined keeps the built-in string.
  ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => typeof value === 'string')),
});

/** Fill `{name}` placeholders; unknown placeholders are left as written. */
export const format = (template: string, params: Readonly<Record<string, string | number>> = {}): string =>
  template.replace(/\{([A-Za-z][A-Za-z0-9]*)\}/g, (whole, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : whole,
  );

/** Bind messages to a command name, so `{cli}` is always filled. */
export interface Translator {
  readonly cli: string;
  readonly messages: Messages;
  t(key: MessageKey, params?: Readonly<Record<string, string | number>>): string;
}

export const createTranslator = (cli: string, messages: Messages): Translator => ({
  cli,
  messages,
  t: (key, params = {}) => format(messages[key], { cli, ...params }),
});
