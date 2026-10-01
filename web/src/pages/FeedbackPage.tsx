import { EmptyState } from '../components/shared';
import { Button, Input, PageHeader, Panel } from '../components/ui';
import { useText } from '../locales';
import '../styles/automation.css';

export function FeedbackPage() {
  const text = useText();
  return (
    <div className="automation-page">
      <Panel className="automation-panel">
        <PageHeader title={text.page.feedback} description={text.placeholders.feedbackDesc} />
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
          }}
        >
          <label className="grid gap-1 text-sm">
            <span>{text.placeholders.feedbackSubject}</span>
            <Input disabled placeholder={text.placeholders.feedbackSubject} />
          </label>
          <label className="grid gap-1 text-sm">
            <span>{text.placeholders.feedbackBody}</span>
            <textarea className="ui-input ui-input-md min-h-24" disabled placeholder={text.placeholders.feedbackBody} />
          </label>
          <Button type="submit" disabled title={text.placeholders.feedbackSubmitDisabled}>
            {text.placeholders.feedbackSubmit}
          </Button>
        </form>
        <EmptyState label={text.placeholders.empty} />
      </Panel>
    </div>
  );
}
