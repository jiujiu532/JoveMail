import { isValidZoneRefParam } from './routeCatalog';

export type DnsZoneLike = {
  id: string;
  name: string;
  status?: string;
};

export type DecodedDnsZoneRef =
  | { kind: 'empty'; value: '' }
  | { kind: 'id'; value: string }
  | { kind: 'name'; value: string }
  | { kind: 'raw'; value: string };

export type ResolvedDnsZoneRef<T extends DnsZoneLike = DnsZoneLike> =
  | { status: 'empty' }
  | { status: 'matched'; zone: T }
  | { status: 'not_found'; decoded: DecodedDnsZoneRef }
  | { status: 'ambiguous'; decoded: DecodedDnsZoneRef; matches: T[] };

/**
 * 编码 D04 单段可逆 zoneRef：
 * - 服务商提供独立区域 ID（且与域名不同）时优先编码为 `id:<zone.id>`；
 * - 无独立区域 ID（如 Spaceship 以域名作为键）时编码为 `name:<lower-name>`。
 */
export function encodeDnsZoneRef(zone: Pick<DnsZoneLike, 'id' | 'name'>): string {
  const id = (zone.id ?? '').trim();
  const name = (zone.name ?? '').trim().toLowerCase();
  if (id && id.toLowerCase() !== name) {
    const candidate = `id:${id}`;
    if (isValidZoneRefParam(candidate, { alreadyDecoded: true })) {
      return candidate;
    }
  }
  if (name) {
    return `name:${name}`;
  }
  return id ? `id:${id}` : '';
}

/** 解码 D04 路由参数 zoneRef，区分显式 id:/name: 前缀与历史裸参数。 */
export function decodeDnsZoneRef(ref?: string): DecodedDnsZoneRef {
  const trimmed = (ref ?? '').trim();
  if (!trimmed) return { kind: 'empty', value: '' };
  if (trimmed.startsWith('id:')) {
    const value = trimmed.slice(3).trim();
    return value ? { kind: 'id', value } : { kind: 'empty', value: '' };
  }
  if (trimmed.startsWith('name:')) {
    const value = trimmed.slice(5).trim().toLowerCase();
    return value ? { kind: 'name', value } : { kind: 'empty', value: '' };
  }
  return { kind: 'raw', value: trimmed };
}

/**
 * 在当前账号的托管区域列表中严格解析 zoneRef：
 * - 0 匹配返回 not_found；
 * - 同名或多条命中（>1）返回 ambiguous，绝不猜测第一个区域。
 */
export function resolveDnsZoneRef<T extends DnsZoneLike>(
  ref: string | undefined,
  zones: readonly T[]
): ResolvedDnsZoneRef<T> {
  const decoded = decodeDnsZoneRef(ref);
  if (decoded.kind === 'empty') {
    return { status: 'empty' };
  }

  let matches: T[];
  if (decoded.kind === 'id') {
    matches = zones.filter((zone) => zone.id.trim() === decoded.value);
  } else if (decoded.kind === 'name') {
    const target = decoded.value.toLowerCase();
    matches = zones.filter((zone) => zone.name.trim().toLowerCase() === target);
  } else {
    const byId = zones.filter((zone) => zone.id.trim() === decoded.value);
    if (byId.length > 0) {
      matches = byId;
    } else {
      const target = decoded.value.toLowerCase();
      matches = zones.filter((zone) => zone.name.trim().toLowerCase() === target);
    }
  }

  if (matches.length === 0) {
    return { status: 'not_found', decoded };
  }
  if (matches.length > 1) {
    return { status: 'ambiguous', decoded, matches };
  }
  return { status: 'matched', zone: matches[0] };
}
