import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Inbox, Mail, SlidersHorizontal } from 'lucide-react';
import { useAdvancedCatalog, useMailPlanes } from '../../../hooks/useMailPlanes';
import { queryKeys } from '../../../lib/queryKeys';
import { PURCHASABLE_FAMILY } from '../../../lib/remoteFamilies';
import { useText } from '../../../locales';
import { useAppStore } from '../../../store';
import { listPublicSources } from '../../public-mailbox/publicMailboxApi';
import { PUBLIC_SOURCE_IDS } from '../../public-mailbox/types';
import { AdminPageFrame } from '../components/AdminPageFrame';
import { AdminMailPlanesPage } from './AdminMailPlanesPage';
import { AdminRemotePoolsPage } from './AdminRemotePoolsPage';
import { AdminTempMailSourcesPage } from './AdminTempMailSourcesPage';

/** 统一「邮件供给」单页工作台（整合功能开放、高级号池与公共邮箱源，告别 3 个割裂页签）。 */
export function AdminMailSupplyPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const currentPage = useAppStore((state) => state.page);
  const planes = useMailPlanes();
  const catalog = useAdvancedCatalog();
  const sources = useQuery({
    queryKey: queryKeys.publicSources,
    queryFn: listPublicSources
  });

  // 兼容深链接或引导跳到 admin-remote-pools / admin-temp-mail-sources：平滑滚动至对应区块。
  useEffect(() => {
    const targetId =
      currentPage === 'admin-remote-pools'
        ? 'supply-section-pools'
        : currentPage === 'admin-temp-mail-sources'
          ? 'supply-section-sources'
          : null;
    if (!targetId) return;
    const frame = requestAnimationFrame(() => {
      document.getElementById(targetId)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    return () => cancelAnimationFrame(frame);
  }, [currentPage]);

  const openPlanesCount = [
    planes.data?.domain_enabled,
    planes.data?.advanced_enabled,
    planes.data?.public_enabled
  ].filter(Boolean).length;

  const outlookStock = catalog.data?.items?.find((item) => item.family === PURCHASABLE_FAMILY)?.available;
  const enabledSourcesCount = (sources.data?.items ?? []).filter((item) => item.enabled).length;

  const scrollToSection = (id: string) => {
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <AdminPageFrame
      title={text.navHubs.adminSupply}
      description={text.adminPlaceholders.planeHint}
      actions={(
        <div className="supply-quick-nav" role="navigation" aria-label={text.navHubs.adminSupply}>
          <button
            type="button"
            className="supply-quick-chip"
            onClick={() => scrollToSection('supply-section-planes')}
          >
            <SlidersHorizontal size={13} aria-hidden="true" />
            <span>{text.page['admin-mail-planes']}</span>
            <span className="supply-quick-count">{openPlanesCount}/3</span>
          </button>
          <button
            type="button"
            className="supply-quick-chip"
            onClick={() => scrollToSection('supply-section-pools')}
          >
            <Inbox size={13} aria-hidden="true" />
            <span>{isZh ? '高级号池' : 'Pools'}</span>
            {typeof outlookStock === 'number' ? (
              <span className="supply-quick-count">{outlookStock}</span>
            ) : null}
          </button>
          <button
            type="button"
            className="supply-quick-chip"
            onClick={() => scrollToSection('supply-section-sources')}
          >
            <Mail size={13} aria-hidden="true" />
            <span>{text.page['admin-temp-mail-sources']}</span>
            <span className="supply-quick-count">
              {enabledSourcesCount}/{PUBLIC_SOURCE_IDS.length}
            </span>
          </button>
        </div>
      )}
    >
      <div className="supply-unified-stack">
        <AdminMailPlanesPage embedded />
        <AdminRemotePoolsPage embedded />
        <AdminTempMailSourcesPage embedded />
      </div>
    </AdminPageFrame>
  );
}
