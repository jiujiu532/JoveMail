import { ArrowLeft, Compass, Home, ShieldAlert, SlidersHorizontal } from 'lucide-react';
import { EmptyState } from '../shared';
import { Button, Panel } from '../ui';
import { navigateViaRouter } from '../../lib/routerBridge';
import { useAppStore } from '../../store';

export function RouteNotFoundView({
  pathname,
  signedIn = false,
  reason,
}: {
  pathname?: string;
  signedIn?: boolean;
  reason?: 'not-found' | 'invalid-share';
}) {
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const isInvalidShare = reason === 'invalid-share';

  const title = isInvalidShare
    ? (isZh ? '分享链接无效' : 'Invalid share link')
    : (isZh ? '404 · 页面不存在' : '404 · Page not found');
  const description = isInvalidShare
    ? (isZh
        ? '该分享链接格式异常或存在冲突令牌，请向分享者重新获取完整链接。'
        : 'This share link is malformed or contains conflicting tokens. Please request a fresh link.')
    : (isZh
        ? `未找到地址${pathname ? ` ${pathname}` : ''}对应的页面，请检查链接或返回首页。`
        : `No page matches${pathname ? ` ${pathname}` : ''}. Check the URL or return home.`);

  return (
    <main
      className="flex min-h-[60vh] items-center justify-center px-4 py-12"
      data-route-status="404"
      data-route-reason={reason ?? 'not-found'}
    >
      <Panel className="w-full max-w-lg p-6">
        <EmptyState
          variant="box"
          tone="neutral"
          icon={<Compass size={20} strokeWidth={1.7} />}
          label={title}
          description={description}
          action={(
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                leadingIcon={<ArrowLeft size={14} />}
                onClick={() => window.history.back()}
              >
                {isZh ? '返回上一页' : 'Go back'}
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                leadingIcon={<Home size={14} />}
                onClick={() => navigateViaRouter(signedIn ? '/app/dashboard' : '/')}
              >
                {signedIn ? (isZh ? '返回工作台' : 'Open workspace') : (isZh ? '返回首页' : 'Back to home')}
              </Button>
            </div>
          )}
        />
      </Panel>
    </main>
  );
}

export function AdminForbiddenView({
  pathname,
  fallbackAdminPath,
  supplyOnlyInventory = false,
}: {
  pathname: string;
  fallbackAdminPath: string | null;
  supplyOnlyInventory?: boolean;
}) {
  const isZh = useAppStore((state) => state.language) === 'zh-CN';

  const title = isZh ? '403 · 无权访问该管理页面' : '403 · Access denied';
  const description = supplyOnlyInventory
    ? (isZh
        ? '供给策略（开售与租期）已迁至渠道配置；当前账号仅有渠道供给权限，未获号池库存访问授权。'
        : 'Mail supply policies (sales and lease settings) have moved to Channels. Your account does not have inventory access.')
    : (isZh
        ? `当前管理员账号未被授予访问 ${pathname} 的权限，请联系站长调整授权范围。`
        : `Your admin account does not have permission to access ${pathname}. Contact the site owner to update your grants.`);

  return (
    <section
      className="grid min-w-0 content-start gap-4 py-6"
      data-route-status="403"
      data-supply-only-inventory={supplyOnlyInventory ? 'true' : 'false'}
    >
      <Panel className="mx-auto w-full max-w-xl p-6">
        <EmptyState
          variant="box"
          tone="error"
          icon={<ShieldAlert size={20} strokeWidth={1.7} />}
          label={title}
          description={description}
          action={(
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                leadingIcon={<ArrowLeft size={14} />}
                onClick={() => window.history.back()}
              >
                {isZh ? '返回上一页' : 'Go back'}
              </Button>
              {supplyOnlyInventory ? (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  leadingIcon={<SlidersHorizontal size={14} />}
                  onClick={() => navigateViaRouter('/admin/mail/channels')}
                >
                  {isZh ? '前往渠道配置' : 'Open Channels'}
                </Button>
              ) : null}
              {fallbackAdminPath && (!supplyOnlyInventory || fallbackAdminPath !== '/admin/mail/channels') ? (
                <Button
                  type="button"
                  variant={supplyOnlyInventory ? 'secondary' : 'primary'}
                  size="sm"
                  onClick={() => navigateViaRouter(fallbackAdminPath)}
                >
                  {isZh ? '进入可用后台入口' : 'Open available admin page'}
                </Button>
              ) : null}
            </div>
          )}
        />
      </Panel>
    </section>
  );
}

export function TransitionalRouteView({
  titleZh,
  titleEn,
  descriptionZh,
  descriptionEn,
  fallbackPath,
  fallbackLabelZh,
  fallbackLabelEn,
}: {
  titleZh: string;
  titleEn: string;
  descriptionZh: string;
  descriptionEn: string;
  fallbackPath: string;
  fallbackLabelZh: string;
  fallbackLabelEn: string;
}) {
  const isZh = useAppStore((state) => state.language) === 'zh-CN';

  return (
    <section className="grid min-w-0 content-start gap-4 py-6" data-transitional-route="true">
      <Panel className="mx-auto w-full max-w-xl p-6">
        <EmptyState
          variant="box"
          tone="neutral"
          label={isZh ? titleZh : titleEn}
          description={isZh ? descriptionZh : descriptionEn}
          action={(
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => navigateViaRouter(fallbackPath)}
            >
              {isZh ? fallbackLabelZh : fallbackLabelEn}
            </Button>
          )}
        />
      </Panel>
    </section>
  );
}
