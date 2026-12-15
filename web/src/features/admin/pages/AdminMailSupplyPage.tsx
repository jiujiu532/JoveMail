import { useEffect } from 'react';
import { useAppStore } from '../../../store';
import { AdminMailPlanesPage } from './AdminMailPlanesPage';
import { AdminRemotePoolsPage } from './AdminRemotePoolsPage';
import { AdminTempMailSourcesPage } from './AdminTempMailSourcesPage';

/** 统一「邮件供给」双页签工作台（由全局 ConsoleHubHeader 承载页签：渠道配置 / 号池库存）。 */
export function AdminMailSupplyPage() {
  const currentPage = useAppStore((state) => state.page);
  const showPoolsTab = currentPage === 'admin-remote-pools';

  // 深链接直达公共邮箱源时平滑滚动定位至对应区块
  useEffect(() => {
    if (currentPage !== 'admin-temp-mail-sources') return;
    const frame = requestAnimationFrame(() => {
      document.getElementById('supply-section-sources')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    });
    return () => cancelAnimationFrame(frame);
  }, [currentPage]);

  return (
    <div className="admin-page supply-unified-stack">
      {showPoolsTab ? (
        <AdminRemotePoolsPage embedded />
      ) : (
        <>
          <AdminMailPlanesPage embedded />
          <AdminTempMailSourcesPage embedded />
        </>
      )}
    </div>
  );
}
