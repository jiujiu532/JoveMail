import { useState } from 'react';
import { ChevronDown, ChevronUp, CircleHelp, ListOrdered, Lightbulb } from 'lucide-react';
import type { HelpBlock } from '../../lib/automationHelp';
import { formatHelpBlock } from '../../lib/automationHelp';
import { useText } from '../../locales';
import { InfoTip } from './InfoTip';

export function TitleWithHelp({ title, help }: { title: string; help: string | HelpBlock }) {
  const text = useText();
  const tipText =
    typeof help === 'string'
      ? help
      : formatHelpBlock(help, { howTo: text.common.helpHowTo, notes: text.common.helpNotes });
  const wide = typeof help !== 'string';
  return (
    <span className="title-with-help">
      <span>{title}</span>
      <InfoTip text={tipText} label={text.common.helpFor.replace('{title}', title)} wide={wide} />
    </span>
  );
}

/** @deprecated Prefer TitleWithHelp with hover tip. Kept for rare full-page embeds. */
export function HelpPanel({ block, defaultOpen = false }: { block: HelpBlock; defaultOpen?: boolean }) {
  const text = useText();
  const [open, setOpen] = useState(defaultOpen);

  return (
    <section className={`help-panel ${open ? 'is-open' : ''}`}>
      <button type="button" className="help-panel-toggle" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className="help-panel-toggle-left">
          <CircleHelp size={16} />
          <span>{text.common.helpFor.replace('{title}', block.title)}</span>
        </span>
        {open ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
      </button>
      {open ? (
        <div className="help-panel-body">
          <p className="help-panel-summary">{block.summary}</p>
          <div className="help-panel-columns">
            <div>
              <div className="help-panel-label">
                <ListOrdered size={14} />
                {text.common.helpHowTo}
              </div>
              <ol className="help-panel-list">
                {block.steps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
            </div>
            <div>
              <div className="help-panel-label">
                <Lightbulb size={14} />
                {text.common.helpNotes}
              </div>
              <ul className="help-panel-list help-panel-list-bullets">
                {block.tips.map((tip) => (
                  <li key={tip}>{tip}</li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
