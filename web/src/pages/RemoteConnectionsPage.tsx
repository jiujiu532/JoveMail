import { Mail, Mails } from 'lucide-react';
import { TitleWithHelp } from '../components/shared';
import { Button, PageHeader, Panel } from '../components/ui';
import { useAppStore } from '../store';
import '../styles/automation.css';

/**
 * Legacy hash handoff for `#/remote-connections`.
 * Never silently falls back to dashboard — users must pick a provider module.
 */
export function RemoteConnectionsPage() {
  const setPage = useAppStore((state) => state.setPage);

  return (
    <div className="automation-page">
      <Panel className="automation-panel">
        <PageHeader
          title={<TitleWithHelp title="选择邮箱管理模块" help="此兼容入口已拆分为 Gmail 与 Outlook 两个独立管理模块。" />}
          description="请选择要进入的管理页面。旧链接 #/remote-connections 仅作兼容跳转引导，不会自动进入任一模块。"
        />

        <div className="remote-handoff-grid">
          <div className="remote-handoff-card">
            <span className="remote-handoff-icon" aria-hidden>
              <Mail size={22} />
            </span>
            <span className="remote-handoff-title">Gmail 邮箱管理</span>
            <span className="remote-handoff-desc">Gmail IMAP 与高级通用 IMAP、同步状态、导入邮件与本地查询别名。</span>
            <Button variant="primary" size="sm" onClick={() => setPage('advanced-mailboxes')}>
              进入 Gmail
            </Button>
          </div>

          <div className="remote-handoff-card">
            <span className="remote-handoff-icon" aria-hidden>
              <Mails size={22} />
            </span>
            <span className="remote-handoff-title">Outlook 邮箱管理</span>
            <span className="remote-handoff-desc">Microsoft Graph / IMAP、client_id 凭证更新、同步状态与导入邮件。</span>
            <Button variant="primary" size="sm" onClick={() => setPage('advanced-mailboxes')}>
              进入 Outlook
            </Button>
          </div>
        </div>
      </Panel>
    </div>
  );
}
