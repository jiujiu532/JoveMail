/**
 * 将上传的 .txt / .json / .csv 文件内容转换为标准按行导入文本（email----credentials…），
 * 供 parseImportLines 与 analyzeImportText 消费。
 */
export const REMOTE_IMPORT_MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const REMOTE_IMPORT_MAX_ITEMS = 10000;

const INVISIBLE_CHARS_RE = /[\u200B-\u200D\u2060\uFEFF\u00AD]/g;

const CSV_HEADER_EMAIL = new Set([
  'email',
  'e_mail',
  'address',
  'mail',
  'mailbox',
  'account',
  'user',
  'username',
  'email_address',
  '邮箱',
  '邮箱地址',
  '账号'
]);

const CSV_HEADER_PASSWORD = new Set([
  'app_password',
  'apppassword',
  'password',
  'secret',
  'pass',
  'pwd',
  'imap_password',
  '应用密码',
  '应用专用密码',
  '密码',
  '凭据'
]);

const CSV_HEADER_CLIENT_ID = new Set([
  'client_id',
  'clientid',
  'cid',
  'app_id',
  'appid',
  'application_id',
  '应用id',
  '应用编号',
  '客户端id'
]);

const CSV_HEADER_REFRESH_TOKEN = new Set([
  'refresh_token',
  'refreshtoken',
  'token',
  'oauth_refresh',
  'oauth_refresh_token',
  'rt',
  '刷新令牌',
  '令牌'
]);

type CsvColumnMap = {
  email: number;
  password: number;
  clientId: number;
  refreshToken: number;
};

export function fileContentToImportText(raw: string, fileName: string): string {
  const trimmed = raw.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return '';

  const lower = fileName.toLowerCase();
  if (lower.endsWith('.csv')) {
    return csvContentToImportText(trimmed);
  }

  const looksJson =
    lower.endsWith('.json') ||
    ((trimmed.startsWith('{') || trimmed.startsWith('[')) && !trimmed.includes('----'));

  if (!looksJson) {
    return trimmed;
  }

  let data: unknown;
  try {
    data = JSON.parse(trimmed);
  } catch {
    // JSON 解析失败时回退为纯文本（兼容误命名为 .json 的按行文本）
    return trimmed;
  }

  const lines = collectImportLines(data);
  if (lines.length > 0) return lines.join('\n');

  if (typeof data === 'string') return data.trim();
  return trimmed;
}

/**
 * 解析标准 RFC 4180 CSV 文本（支持双引号字段、转义 ""、字段内逗号/换行及欧洲分号导出），
 * 自动识别并跳过表头行，按列名或列顺序映射为标准 ---- 导入行。
 */
export function csvContentToImportText(raw: string): string {
  const cleaned = raw.replace(/^\uFEFF/, '').trim();
  if (!cleaned) return '';

  const delimiter = detectCsvDelimiter(cleaned);
  const rows = parseCsvRows(cleaned, delimiter);
  if (rows.length === 0) return '';

  const headerMap = detectCsvHeader(rows[0]);
  const startIndex = headerMap ? 1 : 0;
  const output: string[] = [];

  for (let i = startIndex; i < rows.length; i += 1) {
    const cells = rows[i].map((cell) => cell.replace(INVISIBLE_CHARS_RE, '').trim());
    if (cells.every((cell) => cell === '')) continue;

    // 兼容用户将标准 ---- 文本误保存为 .csv 的情况
    if (cells.length === 1 && cells[0].includes('----')) {
      output.push(cells[0]);
      continue;
    }

    if (headerMap) {
      const mapped = mapCsvRowByHeader(cells, headerMap);
      if (mapped) output.push(mapped);
      continue;
    }

    const mapped = mapCsvRowByOrder(cells);
    if (mapped) output.push(mapped);
  }

  return output.join('\n');
}

/** 检测 CSV 分隔符：优先逗号；若首行引号外无逗号但含分号且非 ---- 格式，则采用分号。 */
function detectCsvDelimiter(text: string): ',' | ';' {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  let inQuotes = false;
  let hasComma = false;
  let hasSemicolon = false;

  for (let i = 0; i < firstLine.length; i += 1) {
    const ch = firstLine[i];
    if (ch === '"') {
      if (inQuotes && firstLine[i + 1] === '"') {
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (!inQuotes) {
      if (ch === ',') hasComma = true;
      else if (ch === ';') hasSemicolon = true;
    }
  }

  if (hasComma) return ',';
  if (hasSemicolon && !firstLine.includes('----')) return ';';
  return ',';
}

/** RFC 4180 CSV 解析器，完整支持引号字段、双引号转义与字段内换行。 */
export function parseCsvRows(input: string, delimiter: ',' | ';' = ','): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let fieldStartedWithQuote = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];

    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0 && !fieldStartedWithQuote) {
      inQuotes = true;
      fieldStartedWithQuote = true;
      continue;
    }

    if (ch === delimiter) {
      row.push(field);
      field = '';
      fieldStartedWithQuote = false;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') {
        i += 1;
      }
      row.push(field);
      if (row.some((cell) => cell.trim() !== '')) {
        rows.push(row);
      }
      row = [];
      field = '';
      fieldStartedWithQuote = false;
      continue;
    }

    field += ch;
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.trim() !== '')) {
      rows.push(row);
    }
  }

  return rows;
}

function normalizeHeaderName(cell: string): string {
  return cell
    .replace(INVISIBLE_CHARS_RE, '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

function looksLikeEmailCell(cell: string): boolean {
  const cleaned = cell.replace(INVISIBLE_CHARS_RE, '').trim();
  const at = cleaned.indexOf('@');
  return at > 0 && at < cleaned.length - 1 && cleaned.slice(at + 1).includes('.');
}

function detectCsvHeader(firstRow: string[]): CsvColumnMap | null {
  if (firstRow.length < 2) return null;
  if (firstRow.some((cell) => looksLikeEmailCell(cell))) return null;

  const map: CsvColumnMap = {
    email: -1,
    password: -1,
    clientId: -1,
    refreshToken: -1
  };
  let matchedCount = 0;

  firstRow.forEach((rawCell, index) => {
    const key = normalizeHeaderName(rawCell);
    if (!key) return;
    if (map.email === -1 && CSV_HEADER_EMAIL.has(key)) {
      map.email = index;
      matchedCount += 1;
    } else if (map.clientId === -1 && CSV_HEADER_CLIENT_ID.has(key)) {
      map.clientId = index;
      matchedCount += 1;
    } else if (map.refreshToken === -1 && CSV_HEADER_REFRESH_TOKEN.has(key)) {
      map.refreshToken = index;
      matchedCount += 1;
    } else if (map.password === -1 && CSV_HEADER_PASSWORD.has(key)) {
      map.password = index;
      matchedCount += 1;
    }
  });

  // 需至少命中 email 列，或命中至少两个已知凭据列名，避免误判普通坏行
  if (map.email !== -1 && matchedCount >= 1) return map;
  if (matchedCount >= 2) return map;
  return null;
}

function readCell(cells: string[], index: number): string {
  return index >= 0 && index < cells.length ? cells[index] : '';
}

function mapCsvRowByHeader(cells: string[], map: CsvColumnMap): string {
  const email = readCell(cells, map.email);
  const password = readCell(cells, map.password);
  const clientId = readCell(cells, map.clientId);
  const refreshToken = readCell(cells, map.refreshToken);

  if (clientId && refreshToken) {
    if (password && password !== refreshToken) {
      return `${email}----${password}----${clientId}----${refreshToken}`;
    }
    return `${email}----${clientId}----${refreshToken}`;
  }

  if (password) {
    return `${email}----${password}`;
  }

  if (refreshToken) {
    if (clientId) {
      return `${email}----${clientId}----${refreshToken}`;
    }
    return `${email}----${refreshToken}`;
  }

  if (clientId) {
    return `${email}----${clientId}----`;
  }

  // 缺凭据但有邮箱时仍输出带分隔符的坏行，交由下游显式报告，不静默吞掉
  if (email) {
    return `${email}----`;
  }

  return cells.join('----');
}

function mapCsvRowByOrder(cells: string[]): string {
  const trimmed = [...cells];
  // 清理表格软件导出时追加在行尾的多余空白列，至少保留前两列以免吞掉缺凭据错误
  while (trimmed.length > 2 && trimmed[trimmed.length - 1] === '') {
    trimmed.pop();
  }
  return trimmed.join('----');
}

function collectImportLines(data: unknown): string[] {
  if (data == null) return [];

  if (typeof data === 'string') {
    const text = data.trim();
    if (!text) return [];
    // 已是按行导入格式的字符串
    if (text.includes('\n') || text.includes('----')) {
      return text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    }
    return [text];
  }

  if (Array.isArray(data)) {
    return data.flatMap((item) => collectImportLines(item));
  }

  if (typeof data === 'object') {
    const record = data as Record<string, unknown>;

    // 常见包装字段：{ accounts: [...] }, { items: [...] }, { data: [...] }
    for (const key of ['accounts', 'items', 'data', 'list', 'rows', 'connections']) {
      if (Array.isArray(record[key])) {
        return collectImportLines(record[key]);
      }
    }

    const line = objectToImportLine(record);
    if (line) return [line];

    // 嵌套对象集合：展开遍历值
    return Object.values(record).flatMap((value) => collectImportLines(value));
  }

  return [];
}

function pickString(record: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

/** 将松散 JSON 对象映射为单条标准导入行。 */
function objectToImportLine(record: Record<string, unknown>): string | null {
  const email = pickString(record, [
    'email',
    'address',
    'mail',
    'mailbox',
    'account',
    'user',
    'username'
  ]).toLowerCase();
  if (!email || !email.includes('@')) return null;

  const appPassword = pickString(record, [
    'app_password',
    'appPassword',
    'password',
    'secret',
    'pass',
    'imap_password'
  ]);
  const clientId = pickString(record, ['client_id', 'clientId', 'clientID', 'cid']);
  const refreshToken = pickString(record, [
    'refresh_token',
    'refreshToken',
    'token',
    'oauth_refresh',
    'rt'
  ]);

  // 存在 client_id + refresh_token 时优先按 Outlook 结构输出
  if (clientId && refreshToken) {
    if (appPassword && appPassword !== refreshToken) {
      return `${email}----${appPassword}----${clientId}----${refreshToken}`;
    }
    return `${email}----${clientId}----${refreshToken}`;
  }

  // Gmail / 通用应用密码
  if (appPassword) {
    return `${email}----${appPassword}`;
  }

  // 已格式化行字段
  const rawLine = pickString(record, ['line', 'raw', 'text', 'value']);
  if (rawLine.includes('----')) return rawLine;

  return null;
}

export function isSupportedImportFile(file: File): boolean {
  const name = file.name.toLowerCase();
  if (name.endsWith('.txt') || name.endsWith('.json') || name.endsWith('.csv')) return true;
  const type = (file.type || '').toLowerCase();
  return (
    type === 'text/plain' ||
    type === 'application/json' ||
    type === 'text/json' ||
    type === 'application/csv' ||
    type === 'text/csv' ||
    type === ''
  );
}
