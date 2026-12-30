import { describe, expect, it } from 'vitest';
import { decodeDnsZoneRef, encodeDnsZoneRef, resolveDnsZoneRef } from './dnsZoneRef';

describe('dnsZoneRef reversible single-segment codec', () => {
  it('prefers id:<zone.id> when distinct id exists and falls back to name:<lower-name>', () => {
    expect(encodeDnsZoneRef({ id: 'cf-zone-1', name: 'Mail.Example.COM' })).toBe('id:cf-zone-1');
    expect(encodeDnsZoneRef({ id: '', name: 'Spaceship.Example.COM' })).toBe('name:spaceship.example.com');
    expect(encodeDnsZoneRef({ id: 'example.com', name: 'Example.COM' })).toBe('name:example.com');
  });

  it('decodes id:, name:, raw, and empty refs unambiguously', () => {
    expect(decodeDnsZoneRef('id:cf-zone-1')).toEqual({ kind: 'id', value: 'cf-zone-1' });
    expect(decodeDnsZoneRef('name:Example.COM')).toEqual({ kind: 'name', value: 'example.com' });
    expect(decodeDnsZoneRef('legacy-zone')).toEqual({ kind: 'raw', value: 'legacy-zone' });
    expect(decodeDnsZoneRef('   ')).toEqual({ kind: 'empty', value: '' });
  });

  it('matches exact unique zone and rejects 0-match or ambiguous >1-match without guessing first', () => {
    const zones = [
      { id: 'z1', name: 'dup.example.com' },
      { id: 'z2', name: 'dup.example.com' },
      { id: 'z3', name: 'unique.example.com' },
    ];

    // 按唯一 ID 命中同名区域中的一个
    expect(resolveDnsZoneRef('id:z2', zones)).toEqual({ status: 'matched', zone: zones[1] });
    // 按名称命中唯一区域
    expect(resolveDnsZoneRef('name:unique.example.com', zones)).toEqual({
      status: 'matched',
      zone: zones[2],
    });
    // 同名 >1 命中必须报 ambiguous，绝不猜第一个
    expect(resolveDnsZoneRef('name:dup.example.com', zones)).toEqual({
      status: 'ambiguous',
      decoded: { kind: 'name', value: 'dup.example.com' },
      matches: [zones[0], zones[1]],
    });
    // 0 命中必须报 not_found
    expect(resolveDnsZoneRef('id:missing', zones)).toEqual({
      status: 'not_found',
      decoded: { kind: 'id', value: 'missing' },
    });
  });
});
