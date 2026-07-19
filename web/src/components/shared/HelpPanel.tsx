import { useState } from 'react';
import { ChevronDown, ChevronUp, CircleHelp, ListOrdered, Lightbulb } from 'lucide-react';
import type { HelpBlock } from '../../lib/automationHelp';
import { formatHelpBlock } from '../../lib/automationHelp';
import { InfoTip } from './InfoTip';

export function TitleWithHelp({ title, help }: { title: string; help: string | HelpBlock }) {
  const tipText = typeof help === 'string' ? help : formatHelpBlock(help);
  const wide = typeof help !== 'string';
  return (
    <span className="title-with-help">
      <span>{title}</span>
      <InfoTip text={tipText} label={`${title}使用说明`} wide={wide} />
    </span>
  );
}

/** @deprecated Prefer TitleWithHelp with hover tip. Kept for rare full-page embeds. */
export function HelpPanel({ block, defaultOpen = false }: { block: HelpBlock; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <section className={`help-panel ${open ? 'is-open' : ''}`}>
      <button type="button" className="help-panel-toggle" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className="help-panel-toggle-left">
          <CircleHelp size={16} />
          <span>使用说明：{block.title}</span>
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
                怎么用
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
                注意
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
