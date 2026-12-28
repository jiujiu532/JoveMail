import {
  DEFAULT_TARGET_FIELDS,
  FIELDS,
  FLAGS_ORDER,
  RULE_PRESETS,
  type ExtractorRule,
  type Field,
  type FlagChar,
  type Match,
  type RuleDraft,
  type Sample
} from './types';

const FIELD_SET = new Set<string>(FIELDS);
const MAX_HIGHLIGHT_SNIPPET = 480;

/**
 * 防御性清洗 target_fields：
 * 兼容正常数组以及旧后端可能返回的碎片化 JSON 字符串数组（如 ['["subject"', '"text"', '"html"]']），
 * 去重并保序；若清洗后为空则回退到默认字段，避免界面出现空分隔符 `··`。
 */
export function normalizeTargetFields(raw: unknown): Field[] {
  let candidates: unknown[] = [];
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        candidates = Array.isArray(parsed) ? parsed : [trimmed];
      } catch {
        candidates = trimmed.split(',');
      }
    } else if (trimmed) {
      candidates = trimmed.split(',');
    }
  } else if (Array.isArray(raw)) {
    candidates = raw;
  }

  const seen = new Set<Field>();
  const normalized: Field[] = [];
  for (const item of candidates) {
    if (typeof item !== 'string') continue;
    const parts = item.split(',');
    for (const part of parts) {
      const cleaned = part.replace(/[[\]"'\s]/g, '').toLowerCase();
      if (FIELD_SET.has(cleaned)) {
        const field = cleaned as Field;
        if (!seen.has(field)) {
          seen.add(field);
          normalized.push(field);
        }
      }
    }
  }

  return normalized.length > 0 ? normalized : [...DEFAULT_TARGET_FIELDS];
}

/** 规范化并按固定顺序 ims 排列修饰符。 */
export function normalizeFlags(flags: string): string {
  if (!flags) return '';
  const lower = flags.toLowerCase();
  return FLAGS_ORDER.filter((ch) => lower.includes(ch)).join('');
}

/** 切换单个正则修饰符并始终返回规范顺序（ims）的字符串。 */
export function toggleFlag(currentFlags: string, flag: FlagChar): string {
  const active = new Set<FlagChar>(FLAGS_ORDER.filter((ch) => currentFlags.includes(ch)));
  if (active.has(flag)) {
    active.delete(flag);
  } else {
    active.add(flag);
  }
  return FLAGS_ORDER.filter((ch) => active.has(ch)).join('');
}

export function exampleSample(isZh: boolean): Sample {
  return {
    from: 'shop@example.test',
    subject: isZh ? '发货通知' : 'Dispatch notice',
    text: isZh
      ? '订单 A-17 已发货。取件号 482910，柜号 7391。\nhttps://example.test/orders/A-17'
      : 'Order A-17 shipped. Pickup number 482910, locker 7391.\nhttps://example.test/orders/A-17',
    html: ''
  };
}

export function draftFor(name: string, rule?: ExtractorRule | null): RuleDraft {
  return {
    name,
    pattern: rule?.pattern ?? RULE_PRESETS[0].pattern,
    flags: rule?.flags ?? '',
    result_mode: rule?.result_mode || 'first_match',
    capture_group_index: rule?.capture_group_index ?? 0,
    target_fields: normalizeTargetFields(rule?.target_fields),
    sender_contains: rule?.sender_contains ?? '',
    subject_contains: rule?.subject_contains ?? ''
  };
}

export function fieldLabels(isZh: boolean): Record<Field, string> {
  return isZh
    ? { subject: '主题', text: '纯文本', html: 'HTML', from: '发件人' }
    : { subject: 'Subject', text: 'Plain text', html: 'HTML', from: 'Sender' };
}

export function formatResultModeLabel(mode: string, captureGroupIndex: number, isZh: boolean): string {
  switch (mode) {
    case 'first_match':
      return isZh ? '首条命中' : 'First match';
    case 'all_matches':
      return isZh ? '全部命中' : 'All matches';
    case 'capture_group':
      return isZh ? `捕获组 #${captureGroupIndex}` : `Group #${captureGroupIndex}`;
    default:
      return mode || (isZh ? '首条命中' : 'First match');
  }
}

export function formatCharSize(content: string, isZh: boolean): string {
  const len = content.length;
  if (len >= 1024) {
    const kb = (len / 1024).toFixed(1).replace(/\.0$/, '');
    return `${kb} KB`;
  }
  return isZh ? `${len} 字符` : `${len} chars`;
}

export function ruleProblem(message: string, isZh: boolean): string {
  switch (message) {
    case 'extractor: invalid pattern':
      return isZh
        ? '请使用 Go 正则，最长 512 字节。前瞻、后顾和反向引用不受支持。'
        : 'Use Go regex up to 512 bytes. Lookaround and backreferences are unsupported.';
    case 'extractor: invalid capture group':
      return isZh
        ? '请核对捕获组编号，0 表示整个匹配。'
        : 'Check the capture group number. Group 0 is the whole match.';
    case 'extractor: invalid flags':
      return isZh
        ? '修饰符只支持 i、m、s，每个最多一次。'
        : 'Use only i, m and s, at most once each.';
    case 'extractor: invalid result mode':
      return isZh ? '请选择有效的结果模式。' : 'Select a valid result mode.';
    case 'extractor: invalid target fields':
      return isZh ? '请选择不重复的提取字段。' : 'Select distinct target fields.';
    case 'extractor: invalid rule':
      return isZh
        ? '名称最多 120 个字符，每个筛选条件最多 255 个字符。'
        : 'Use up to 120 characters for the name and 255 for each filter.';
    case 'invalid extractor sample':
      return isZh
        ? '请缩短样例，试匹配请求最多 1 MiB。'
        : 'Shorten the sample. The preview request is limited to 1 MiB.';
    case 'extractor rule changed':
    case 'rule not found':
      return isZh
        ? '规则已变化，请刷新列表后核对。'
        : 'This rule has changed. Refresh the list and check it again.';
    default:
      return '';
  }
}

export type HighlightSegment = {
  text: string;
  matched: boolean;
  isFirst: boolean;
};

export type HighlightGroup = {
  field: Field;
  segments: HighlightSegment[];
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 纯 React 安全高亮分段：绝不使用 dangerouslySetInnerHTML。
 * 针对每个命中的字段截取包含首个命中的片段并高亮所有匹配值。
 */
export function buildHighlightGroups(matches: Match[], sample: Sample): HighlightGroup[] {
  if (matches.length === 0) return [];

  const fieldOrder: Field[] = [];
  const valuesByField = new Map<Field, string[]>();
  const primaryMatch = matches[0];

  for (const item of matches) {
    if (!item.value) continue;
    let bucket = valuesByField.get(item.source_field);
    if (!bucket) {
      bucket = [];
      valuesByField.set(item.source_field, bucket);
      fieldOrder.push(item.source_field);
    }
    if (!bucket.includes(item.value)) {
      bucket.push(item.value);
    }
  }

  const groups: HighlightGroup[] = [];
  let markedPrimary = false;

  for (const field of fieldOrder) {
    const source = sample[field] || '';
    const values = valuesByField.get(field) ?? [];
    if (!source || values.length === 0) continue;

    // 优先定位第一个命中值，对超长正文做安全窗口裁剪
    let firstHitIndex = -1;
    for (const val of values) {
      const idx = source.indexOf(val);
      if (idx >= 0 && (firstHitIndex === -1 || idx < firstHitIndex)) {
        firstHitIndex = idx;
      }
    }
    if (firstHitIndex === -1) continue;

    let snippet = source;
    if (source.length > MAX_HIGHLIGHT_SNIPPET) {
      const start = Math.max(0, firstHitIndex - 120);
      const end = Math.min(source.length, start + MAX_HIGHLIGHT_SNIPPET);
      snippet = `${start > 0 ? '…' : ''}${source.slice(start, end)}${end < source.length ? '…' : ''}`;
    }

    const sortedValues = [...values].sort((a, b) => b.length - a.length);
    const matcher = new RegExp(sortedValues.map(escapeRegExp).join('|'), 'g');
    const segments: HighlightSegment[] = [];
    let cursor = 0;

    for (const hit of snippet.matchAll(matcher)) {
      const hitIndex = hit.index ?? 0;
      const hitText = hit[0];
      if (!hitText) continue;
      if (hitIndex > cursor) {
        segments.push({ text: snippet.slice(cursor, hitIndex), matched: false, isFirst: false });
      }
      const isFirst = !markedPrimary && field === primaryMatch.source_field && hitText === primaryMatch.value;
      if (isFirst) markedPrimary = true;
      segments.push({ text: hitText, matched: true, isFirst });
      cursor = hitIndex + hitText.length;
    }

    if (cursor < snippet.length) {
      segments.push({ text: snippet.slice(cursor), matched: false, isFirst: false });
    }

    if (segments.some((seg) => seg.matched)) {
      groups.push({ field, segments });
    }
  }

  return groups;
}
