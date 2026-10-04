import { ArrowLeft } from 'lucide-react';
import { simpleMarkdownToHTML } from '../lib/markdown';
import { useText } from '../locales';
import '../styles/auth.css';

type LegalPageProps = {
  type: 'terms' | 'privacy';
};

export function LegalPage({ type }: LegalPageProps) {
  const text = useText();
  const content = type === 'terms' ? text.legal.termsBody : text.legal.privacyBody;
  const title = type === 'terms' ? text.legal.termsTitle : text.legal.privacyTitle;

  const handleBack = () => {
    window.history.back();
  };

  return (
    <div className="legal-page">
      <div className="legal-page-header">
        <button className="legal-back-button" onClick={handleBack} type="button">
          <ArrowLeft size={18} />
          <span>{text.legal.back}</span>
        </button>
        <h1>{title}</h1>
      </div>
      <div className="legal-page-content">
        <div dangerouslySetInnerHTML={{ __html: simpleMarkdownToHTML(content) }} />
      </div>
    </div>
  );
}
