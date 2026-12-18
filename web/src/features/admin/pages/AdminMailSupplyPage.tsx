import { useAppStore } from '../../../store';
import { AdminMailPlanesPage } from './AdminMailPlanesPage';
import { AdminRemotePoolsPage } from './AdminRemotePoolsPage';

/** 统一「邮件供给」双页签工作台（由全局 ConsoleHubHeader 承载页签：渠道配置 / 号池库存）。 */
export function AdminMailSupplyPage() {
  const currentPage = useAppStore((state) => state.page);
  const showPoolsTab = currentPage === 'admin-remote-pools';

  return (
    <div className="admin-page supply-unified-stack">
      {showPoolsTab ? <AdminRemotePoolsPage embedded /> : <AdminMailPlanesPage embedded />}
    </div>
  );
}
