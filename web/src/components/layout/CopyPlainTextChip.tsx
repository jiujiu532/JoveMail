import { useText } from '../../locales';
import { useCopyState } from '../../hooks/useCopyState';
import { copy } from '../../lib/clipboard';

type CopyPlainTextChipProps = {
  value: string;
};

export function CopyPlainTextChip({ value }: CopyPlainTextChipProps) {
  const text = useText();
  const [copied, markCopied] = useCopyState();

  return (
    <button
      type="button"
      className="public-page-chip"
      disabled={!value}
      onClick={() => {
        if (!value) return;
        void copy(value, { toastMessage: text.docsPublic.plainCopied }).then((ok) => {
          if (ok) markCopied();
        });
      }}
    >
      {copied ? text.common.copied : text.docsPublic.copyPlainText}
    </button>
  );
}
