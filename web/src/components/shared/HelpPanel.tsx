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
