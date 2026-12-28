import { AdminMailPlanesPage } from './AdminMailPlanesPage';
import { AdminRemotePoolsPage } from './AdminRemotePoolsPage';

export type AdminMailSupplyTab = 'channels' | 'inventory';

export type AdminMailSupplyPageProps = {
  tab?: AdminMailSupplyTab;
  /** 兼容测试与容器渲染函数类型，内部子页始终以嵌入态挂载。 */
  embedded?: boolean;
};

/** 统一「邮件供给」双页签工作台（由路由经 sectionRegistry 显式传入 tab：渠道配置 / 号池库存）。 */
export function AdminMailSupplyPage({ tab = 'channels' }: AdminMailSupplyPageProps) {
  return (
    <div className="admin-page supply-unified-stack">
      {tab === 'inventory' ? <AdminRemotePoolsPage embedded /> : <AdminMailPlanesPage embedded />}
    </div>
  );
}
