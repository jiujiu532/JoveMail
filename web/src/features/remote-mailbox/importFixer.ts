import { defaultScopesFor, isProviderAllowed, secretKindFor } from './familyConfig';
import { parseCsvRows } from './importFile';
import { REMOTE_IMPORT_JOB_MAX, type ImportErrorKey } from './parseImport';
import type { CreateConnectionInput, ProviderKind, RemoteFamily } from './types';

const INVISIBLE_CHARS_RE = /[\u200B-\u200D\u2060\uFEFF\u00AD]/g;
const NBSP_RE = /\u00A0/g;
const DASH_VARIANT_RE = /(?:—{2,}|–{2,}|-{3,})/;
const EMAIL_RE = /^[^\s@]+@[^\s@.]+\.[^\s@]+$/;

/**
 * 仅在精确连续 4 个半角连字符 `----` 处切分；
 * 1~3 个连字符（如 UUID 内 `-`、密码内 `---`）或 5+ 个连字符（如凭据内 `-----`、整行错隔符 `-----`）均不在此切分。
 */
function splitExactFourHyphens(line: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let i = 0;
  while (i < line.length) {
    if (line[i] === '-') {
      let j = i;
      while (j < line.length && line[j] === '-') j += 1;
      if (j - i === 4) {
        parts.push(line.slice(start, i));
        start = j;
      }
      i = j;
    } else {
      i += 1;
    }
  }
  parts.push(line.slice(start));
  return parts;
}

export type ImportFixReason =
  | 'invisible_chars'
  | 'whitespace'
  | 'separator'
  | 'email_normalized';

export type ValidImportItem = {
  /** 原文本中的 1-based 行号 */
  line: number;
  input: CreateConnectionInput;
  /** 清洗后的规范单行文本（email----...） */
  canonicalLine: string;
  /** 该行是否触发了格式/空白/邮箱自动修正 */
  wasFixed: boolean;
  /** 触发的修正类型清单 */
  fixReasons: ImportFixReason[];
};

export type UnfixableImportRow = {
  /** 原文本中的 1-based 行号 */
  line: number;
  /** 原始行文本（仅用于用户手动复制排查，界面渲染必须使用 masked） */
  raw: string;
  /** 脱敏后的展示文本（绝不含明文密码/令牌/Client ID） */
  masked: string;
  errorKey: ImportErrorKey;
};

export type DuplicateImportRow = {
  /** 重复出现的 1-based 行号 */
  line: number;
  /** 首次出现的 1-based 行号 */
  firstLine: number;
  /** 规范化后的邮箱地址 */
  address: string;
  /** 脱敏后的展示文本 */
  masked: string;
};

export type ImportFixSummary = {
  /** 可自动修正的总处数（格式清洗行 + 去重行 + 移除多余空行） */
  fixableCount: number;
  /** 保留的有效行中发生格式/符号/空白/邮箱清洗的行数 */
  formatFixedCount: number;
  /** 清理的多余空行数 */
  blankLinesRemoved: number;
  /** 错隔符修正的行数 */
  separatorFixedCount: number;
  /** 邮箱大小写或内部空格规范化的行数 */
  emailNormalizedCount: number;
  /** 清理 BOM / 零宽字符 / 首尾空白的行数 */
  whitespaceCleanedCount: number;
  /** 批内重复邮箱数（与 duplicateRemovedCount 等价） */
  duplicateCount: number;
  /** 去重移除的重复行数 */
  duplicateRemovedCount: number;
  /** 采用 fixedText 后可直接导入的干净有效行数 */
  fixedValidCount: number;
  /** 无法自动修正的坏行数 */
  unfixableCount: number;
  /** 是否存在任意可自动修正问题 */
  hasFixes: boolean;
};

export type ImportAnalysis = {
  /** 原文中的非空行总数 */
  totalNonEmptyLines: number;
  /** 清洗并去重后的有效条目列表（可直接提交导入，或跳过坏行导入） */
  validItems: ValidImportItem[];
  /** 无法自动修正的坏行列表 */
  unfixableRows: UnfixableImportRow[];
  /** 批内重复邮箱列表（保留首次出现，后续重复记于此） */
  duplicateRows: DuplicateImportRow[];
  /** 仅保留清洗后合法且去重的有效行的规范清单文本 */
  fixedText: string;
  /** 结构化修正汇总 */
  fixSummary: ImportFixSummary;
  /** 顶层便捷统计字段（与 fixSummary 保持一致） */
  fixedValidCount: number;
  formatFixedCount: number;
  duplicateCount: number;
  duplicateRemovedCount: number;
  unfixableCount: number;
  fixableCount: number;
  /** 是否超出后台导入任务上限（10,000 条） */
  overLimit: boolean;
  /** 单次导入最大允许条数 */
  maxItems: number;
};

export type MaskImportLineOptions =
  | number
  | {
      line?: number;
      isZh?: boolean;
    };

/**
 * 校验规范化后的邮箱地址格式，过滤明显非法地址（缺本地部、缺域名、缺顶级域、多 @、连续点号）。
 */
export function isValidImportEmail(address: string): boolean {
  if (!address || !EMAIL_RE.test(address)) return false;
  const parts = address.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (!local || !domain) return false;
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return false;
  return true;
}

function normalizeEmailToken(raw: string): { address: string; changed: boolean } {
  const trimmed = raw.trim();
  const normalized = trimmed.replace(/\s+/g, '').toLowerCase();
  return { address: normalized, changed: normalized !== trimmed };
}

/**
 * 将导入原文单行脱敏为安全展示文案，绝不回显密码、Refresh Token 或 Client ID 明文。
 * 示例：`user@outlook.com · 第 12 行` / `user@outlook.com · ****` / `ba**** · 第 5 行`
 */
export function maskImportLine(raw: string, options?: MaskImportLineOptions): string {
  const line = typeof options === 'number' ? options : options?.line;
  const isZh = typeof options === 'object' && options !== null && options.isZh !== undefined ? options.isZh : true;
  const lineSuffix =
    line != null && line > 0 ? (isZh ? `第 ${line} 行` : `Line ${line}`) : '';

  const cleaned = raw.replace(INVISIBLE_CHARS_RE, '').replace(NBSP_RE, ' ').trim();
  if (!cleaned) {
    return lineSuffix || '****';
  }

  // 仅截取首个分隔符前的片段作为潜在邮箱候选，任何后续凭据段一律丢弃
  const firstSegment = cleaned
    .split(/(?:----+|—{2,}|–{2,}|-{3,}|\t|[|｜;；：:,，])/, 1)[0]
    .replace(/^"+|"+$/g, '')
    .trim();

  const candidateEmail = firstSegment.replace(/\s+/g, '').toLowerCase();
  if (candidateEmail.length <= 160 && isValidImportEmail(candidateEmail)) {
    return lineSuffix ? `${candidateEmail} · ${lineSuffix}` : `${candidateEmail} · ****`;
  }

  // 非邮箱起始行可能本身就是误贴的凭据，仅保留至多前 2 位非空白字符
  const safeToken = firstSegment.replace(/\s+/g, '');
  const prefix = safeToken.length > 4 ? `${safeToken.slice(0, 2)}****` : '****';
  return lineSuffix ? `${prefix} · ${lineSuffix}` : prefix;
}

function isValidSegmentCount(family: RemoteFamily, count: number): boolean {
  if (family === 'gmail') return count === 2;
  return count === 3 || count === 4 || count === 6;
}

type BuildResult =
  | {
      ok: true;
      address: string;
      input: CreateConnectionInput;
      canonicalLine: string;
      emailNormalized: boolean;
      innerWhitespaceTrimmed: boolean;
    }
  | {
      ok: false;
      errorKey: ImportErrorKey;
    };

function buildConnectionFromParts(
  rawParts: string[],
  family: RemoteFamily,
  defaultProvider: ProviderKind,
  preserveOriginalCleanShape: boolean
): BuildResult {
  if (rawParts.length < 2) {
    return { ok: false, errorKey: 'tooFewSegments' };
  }

  const trimmedParts = rawParts.map((part) => part.trim());
  const innerWhitespaceTrimmed = rawParts.some((part, idx) => part !== trimmedParts[idx]);
  const { address, changed: emailNormalized } = normalizeEmailToken(trimmedParts[0]);

  if (!isValidImportEmail(address)) {
    return { ok: false, errorKey: 'invalidAddress' };
  }

  if (family === 'gmail') {
    if (!isProviderAllowed(family, defaultProvider)) {
      return { ok: false, errorKey: 'providerNotAllowed' };
    }
    const secret = trimmedParts[1];
    if (!secret) {
      return { ok: false, errorKey: 'gmailMissingSecret' };
    }
    return {
      ok: true,
      address,
      input: {
        provider_kind: defaultProvider,
        address,
        secret,
        secret_kind: secretKindFor(defaultProvider)
      },
      canonicalLine: `${address}----${secret}`,
      emailNormalized,
      innerWhitespaceTrimmed
    };
  }

  // Outlook：3 段邮箱----应用编号----令牌；4 段中间含密码；6 段附带辅助信息，固定取第 3、4 段
  let clientId: string;
  let refreshToken: string;
  if (trimmedParts.length === 3) {
    clientId = trimmedParts[1];
    refreshToken = trimmedParts[2];
  } else if (trimmedParts.length === 4 || trimmedParts.length === 6) {
    clientId = trimmedParts[2];
    refreshToken = trimmedParts[3];
  } else {
    return { ok: false, errorKey: 'outlookNeedThreeParts' };
  }

  if (!clientId || !refreshToken) {
    return { ok: false, errorKey: 'outlookMissingSecrets' };
  }

  const provider: ProviderKind = isProviderAllowed(family, defaultProvider)
    ? defaultProvider
    : 'microsoft_graph';
  if (!isProviderAllowed(family, provider)) {
    return { ok: false, errorKey: 'providerNotAllowed' };
  }

  const canonicalLine =
    preserveOriginalCleanShape && !emailNormalized && !innerWhitespaceTrimmed
      ? trimmedParts.join('----')
      : `${address}----${clientId}----${refreshToken}`;

  return {
    ok: true,
    address,
    input: {
      provider_kind: provider,
      address,
      secret: refreshToken,
      secret_kind: 'oauth_refresh',
      client_id: clientId,
      scopes: defaultScopesFor(provider)
    },
    canonicalLine,
    emailNormalized,
    innerWhitespaceTrimmed
  };
}

/**
 * 尝试将单行常见错隔符拆分为匹配当前服务商合法段数的字段数组。
 * 仅在严格 `----` 解析未通过（或存在 5+ 连字符误粘连）时调用，且要求首段为合法邮箱且凭据完整。
 */
function tryCandidateSeparators(
  line: string,
  family: RemoteFamily,
  defaultProvider: ProviderKind
): { parts: string[]; built: Extract<BuildResult, { ok: true }> } | null {
  const candidates: Array<() => string[] | null> = [
    // 1. 全角破折号（———— / ——）、en-dash、3 个或 5 个及以上连字符
    () => (DASH_VARIANT_RE.test(line) ? line.split(/(?:—{2,}|–{2,}|-{3,})/) : null),
    // 2. 制表符（Excel / 表格复制）
    () => (line.includes('\t') ? line.split('\t') : null),
    // 3. 管道符（半角 / 全角）
    () => (/[|｜]/.test(line) ? line.split(/[|｜]/) : null),
    // 4. 分号（半角 / 全角）
    () => (/[;；]/.test(line) ? line.split(/[;；]/) : null),
    // 5. 中文冒号
    () => (line.includes('：') ? line.split('：') : null),
    // 6. 中文逗号（允许与半角逗号混用）
    () => (line.includes('，') ? line.split(/[,，]/) : null),
    // 7. 单行 CSV 逗号分隔（支持 RFC 4180 引号字段）
    () => {
      if (!line.includes(',')) return null;
      const parsed = parseCsvRows(line, ',');
      return parsed.length === 1 ? parsed[0] : null;
    },
    // 8. 半角冒号（仅当严格匹配服务商合法段数且首段为邮箱时才采纳）
    () => (line.includes(':') ? line.split(':') : null)
  ];

  for (const splitFn of candidates) {
    const parts = splitFn();
    if (!parts || !isValidSegmentCount(family, parts.length)) continue;
    const built = buildConnectionFromParts(parts, family, defaultProvider, false);
    if (built.ok) {
      return { parts, built };
    }
  }

  return null;
}

/** 为无法自动修复的坏行推导最准确的错误原因码。 */
function classifyUnfixableError(
  line: string,
  family: RemoteFamily,
  defaultProvider: ProviderKind
): ImportErrorKey {
  const exactParts = splitExactFourHyphens(line);
  if (exactParts.length >= 2) {
    const built = buildConnectionFromParts(exactParts, family, defaultProvider, false);
    if (!built.ok) return built.errorKey;
  }

  const fallbackSplitters: RegExp[] = [
    /(?:—{2,}|–{2,}|-{3,})/,
    /\t/,
    /[|｜]/,
    /[;；]/,
    /：/,
    /[,，]/,
    /:/
  ];
  for (const re of fallbackSplitters) {
    if (!re.test(line)) continue;
    const parts = re.source === '[,，]' && !line.includes('，')
      ? (parseCsvRows(line, ',')[0] ?? line.split(re))
      : line.split(re);
    if (parts.length >= 2) {
      const built = buildConnectionFromParts(parts, family, defaultProvider, false);
      if (!built.ok) return built.errorKey;
    }
  }

  return 'tooFewSegments';
}

/**
 * 智能分析外部邮箱导入文本，检测可自动修正的问题（空行、不可见字符、错隔符、邮箱规范化、批内去重）
 * 与无法自动修正的坏行。
 *
 * 注意：绝不直接修改用户原文，仅返回结构化分析结果及干净规范的 `fixedText` 供用户确认采用。
 */
export function analyzeImportText(
  text: string,
  family: RemoteFamily,
  defaultProvider: ProviderKind
): ImportAnalysis {
  const rawLines = text.split(/\r?\n/);
  // 文件末尾单个换行符属于常规换行终止，不计入多余空行
  const effectiveLines =
    rawLines.length > 1 && rawLines[rawLines.length - 1] === ''
      ? rawLines.slice(0, -1)
      : rawLines;

  let blankLinesRemoved = 0;
  let totalNonEmptyLines = 0;
  let formatFixedCount = 0;
  let separatorFixedCount = 0;
  let emailNormalizedCount = 0;
  let whitespaceCleanedCount = 0;

  const validItems: ValidImportItem[] = [];
  const unfixableRows: UnfixableImportRow[] = [];
  const duplicateRows: DuplicateImportRow[] = [];
  const seenAddresses = new Map<string, number>();

  effectiveLines.forEach((originalLine, index) => {
    const lineNumber = index + 1;
    const withoutInvisible = originalLine.replace(INVISIBLE_CHARS_RE, '');
    const hadInvisible = withoutInvisible !== originalLine;
    const normalizedSpaces = withoutInvisible.replace(NBSP_RE, ' ');
    const hadNbsp = normalizedSpaces !== withoutInvisible;
    const trimmed = normalizedSpaces.trim();
    const hadOuterWhitespace = trimmed !== normalizedSpaces;

    if (!trimmed) {
      if (text.length > 0) {
        blankLinesRemoved += 1;
      }
      return;
    }

    totalNonEmptyLines += 1;

    let built: Extract<BuildResult, { ok: true }> | null = null;
    let separatorFixed = false;

    // 1. 优先尝试严格精确 4 连字符 ---- 拆分，避免凭据内部含 --- / ----- 时误降级为模糊分隔符拆分篡改字段
    const exactParts = splitExactFourHyphens(trimmed);
    let strictFallback: Extract<BuildResult, { ok: true }> | null = null;
    if (exactParts.length >= 2) {
      const strictResult = buildConnectionFromParts(exactParts, family, defaultProvider, true);
      if (strictResult.ok) {
        // 合法的 Outlook client_id 不含 --- / ----- / 全角破折号；若 3 段拆分时 client_id 夹杂此类符号
        // （例如 4 段行在密码与 client_id 间漏打一个 `-` 导致误粘连），优先交由错隔符修复，修复失败再保真回退。
        const clientIdHasDashVariant =
          family === 'outlook' && DASH_VARIANT_RE.test(strictResult.input.client_id ?? '');
        if (clientIdHasDashVariant) {
          strictFallback = strictResult;
        } else {
          built = strictResult;
        }
      }
    }

    // 2. 严格 ---- 未成功（或 Outlook client_id 疑似粘连错隔符）时，尝试常见错隔符智能识别与修复
    if (!built) {
      const repaired = tryCandidateSeparators(trimmed, family, defaultProvider);
      if (repaired) {
        built = repaired.built;
        separatorFixed = true;
      } else if (strictFallback) {
        built = strictFallback;
      }
    }

    // 3. 仍无法解析则归入不可自动修复坏行
    if (!built) {
      const errorKey = classifyUnfixableError(trimmed, family, defaultProvider);
      unfixableRows.push({
        line: lineNumber,
        raw: originalLine,
        masked: maskImportLine(originalLine, lineNumber),
        errorKey
      });
      return;
    }

    // 4. 批内重复邮箱检测（保留首次出现，后续重复记录至 duplicateRows）
    const firstLine = seenAddresses.get(built.address);
    if (firstLine !== undefined) {
      duplicateRows.push({
        line: lineNumber,
        firstLine,
        address: built.address,
        masked: maskImportLine(originalLine, lineNumber)
      });
      return;
    }
    seenAddresses.set(built.address, lineNumber);

    const fixReasons: ImportFixReason[] = [];
    if (hadInvisible) fixReasons.push('invisible_chars');
    if (hadNbsp || hadOuterWhitespace || built.innerWhitespaceTrimmed) {
      fixReasons.push('whitespace');
    }
    if (separatorFixed) fixReasons.push('separator');
    if (built.emailNormalized) fixReasons.push('email_normalized');

    const wasFixed = fixReasons.length > 0;
    if (wasFixed) {
      formatFixedCount += 1;
      if (separatorFixed) separatorFixedCount += 1;
      if (built.emailNormalized) emailNormalizedCount += 1;
      if (hadInvisible || hadNbsp || hadOuterWhitespace || built.innerWhitespaceTrimmed) {
        whitespaceCleanedCount += 1;
      }
    }

    validItems.push({
      line: lineNumber,
      input: built.input,
      canonicalLine: built.canonicalLine,
      wasFixed,
      fixReasons
    });
  });

  // 全文仅空白时没有任何待导入内容，不触发「发现可自动修正」提示
  if (totalNonEmptyLines === 0) {
    blankLinesRemoved = 0;
  }
  const duplicateRemovedCount = duplicateRows.length;
  const fixedValidCount = validItems.length;
  const unfixableCount = unfixableRows.length;
  const fixableCount = formatFixedCount + duplicateRemovedCount + blankLinesRemoved;
  const fixedText = validItems.map((item) => item.canonicalLine).join('\n');

  const fixSummary: ImportFixSummary = {
    fixableCount,
    formatFixedCount,
    blankLinesRemoved,
    separatorFixedCount,
    emailNormalizedCount,
    whitespaceCleanedCount,
    duplicateCount: duplicateRemovedCount,
    duplicateRemovedCount,
    fixedValidCount,
    unfixableCount,
    hasFixes: fixableCount > 0
  };

  return {
    totalNonEmptyLines,
    validItems,
    unfixableRows,
    duplicateRows,
    fixedText,
    fixSummary,
    fixedValidCount,
    formatFixedCount,
    duplicateCount: duplicateRemovedCount,
    duplicateRemovedCount,
    unfixableCount,
    fixableCount,
    overLimit: validItems.length > REMOTE_IMPORT_JOB_MAX,
    maxItems: REMOTE_IMPORT_JOB_MAX
  };
}
