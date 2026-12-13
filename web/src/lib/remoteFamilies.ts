import type zhCN from '../locales/zh-CN';

export const REMOTE_FAMILY_ORDER = [
  'gmail',
  'outlook',
  'icloud',
  'qq',
  'linuxdo',
  'naver',
  'yandex',
  '163',
  '126',
  'yahoo',
  'aliyun'
] as const;

export type RemoteFamilyId = (typeof REMOTE_FAMILY_ORDER)[number];

export const HOSTED_REMOTE_FAMILIES = ['gmail', 'outlook'] as const;
export type HostedRemoteFamily = (typeof HOSTED_REMOTE_FAMILIES)[number];

// 支持自绑的类型不一定能从本站号池抽取。
export const PURCHASABLE_FAMILY = 'outlook' as const;

export function isHostedRemoteFamily(family: string): family is HostedRemoteFamily {
  return family === 'gmail' || family === 'outlook';
}

export function isSelfBoundConnection(accessMode?: string) {
  return accessMode !== 'pool';
}

export function remoteFamilyLabel(family: string, text: typeof zhCN): string {
  switch (family) {
    case 'gmail':
      return text.placeholders.familyGmail;
    case 'outlook':
      return text.placeholders.familyOutlook;
    case 'icloud':
      return text.placeholders.familyIcloud;
    case 'qq':
      return text.placeholders.familyQq;
    case 'linuxdo':
      return text.placeholders.familyLinuxdo;
    case 'naver':
      return text.placeholders.familyNaver;
    case 'yandex':
      return text.placeholders.familyYandex;
    case '163':
      return text.placeholders.family163;
    case '126':
      return text.placeholders.family126;
    case 'yahoo':
      return text.placeholders.familyYahoo;
    case 'aliyun':
      return text.placeholders.familyAliyun;
    default:
      return family;
  }
}
