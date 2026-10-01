import { EmptyState } from '../../../components/shared';
import { useText } from '../../../locales';
import { AdminPageFrame } from '../components/AdminPageFrame';

const SOURCE_MODES = ['credentialModeNone', 'credentialModeKey'] as const;

export function AdminTempMailSourcesPage() {
  const text = useText();
  return (
    <AdminPageFrame
      title={text.page['admin-temp-mail-sources']}
      description={text.adminPlaceholders.comingSoon}
    >
      <section className="panel grid gap-3 p-4">
        <h2 className="text-sm font-medium">{text.adminPlaceholders.credentialMode}</h2>
        {SOURCE_MODES.map((mode) => (
          <div key={mode} className="flex items-center justify-between gap-3 border-b border-[var(--border)] pb-3 last:border-b-0 last:pb-0">
            <span>{text.adminPlaceholders[mode]}</span>
            <span className="text-sm text-[var(--muted)]">{text.adminPlaceholders.comingSoon}</span>
          </div>
        ))}
      </section>
      <EmptyState label={text.adminPlaceholders.empty} />
    </AdminPageFrame>
  );
}
