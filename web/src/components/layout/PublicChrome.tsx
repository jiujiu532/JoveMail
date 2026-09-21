import type { ReactNode } from 'react';
import { Github } from 'lucide-react';
import { useText } from '../../locales';
import { AppLogo } from '../shared/AppLogo';
import { HeaderSettings } from './HeaderSettings';
import '../../styles/auth.css';
import '../../styles/layout.css';
import '../../styles/landing.css';
import '../../styles/settings.css';
import '../../styles/public.css';

export type PublicNavId = 'pricing' | 'docs' | 'faq' | 'blog' | 'stats';

export type PublicChromeProps = {
  children: ReactNode;
  signedIn?: boolean;
  active?: PublicNavId | null;
};

const PUBLIC_NAV: Array<{ id: PublicNavId; href: string }> = [
  { id: 'pricing', href: '/pricing' },
  { id: 'docs', href: '/docs' },
  { id: 'faq', href: '/faq' },
  { id: 'blog', href: '/blog' },
  { id: 'stats', href: '/stats' }
];

export function PublicChrome({ children, signedIn, active }: PublicChromeProps) {
  const text = useText();

  return (
    <div className="landing-page public-chrome">
      <header className="landing-header">
        <a className="landing-brand" href="/" aria-label={text.publicNav.home}>
          <span className="app-header-brand-mark">
            <AppLogo />
          </span>
          <span>JoveMail</span>
        </a>
        <nav className="landing-nav">
          <div className="landing-nav-sections public-nav-sections" aria-label={text.publicNav.home}>
            {PUBLIC_NAV.map((item) => (
              <a
                key={item.id}
                href={item.href}
                className={active === item.id ? 'landing-nav-active' : undefined}
                aria-current={active === item.id ? 'page' : undefined}
              >
                {text.publicNav[item.id]}
              </a>
            ))}
          </div>
          {signedIn ? (
            <a className="landing-nav-link" href="#/dashboard">
              {text.publicNav.openConsole}
            </a>
          ) : (
            <a className="landing-nav-link" href="#/login">
              {text.publicNav.signIn}
            </a>
          )}
          <a
            className="landing-nav-link landing-nav-icon"
            href="https://github.com/jovemail/JoveMail"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="GitHub"
          >
            <Github size={17} />
          </a>
        </nav>
        <HeaderSettings />
      </header>

      <main className="public-main">{children}</main>

      <footer className="landing-footer">
        <div className="landing-footer-inner">
          <div className="landing-footer-brandcol">
            <a className="landing-footer-brand" href="/" aria-label={text.publicNav.home}>
              <span className="app-header-brand-mark">
                <AppLogo />
              </span>
              <span>JoveMail</span>
            </a>
          </div>
          <nav className="landing-footer-links" aria-label={text.publicNav.home}>
            {PUBLIC_NAV.map((item) => (
              <a key={item.id} href={item.href}>
                {text.publicNav[item.id]}
              </a>
            ))}
            <a href="/terms">{text.publicNav.terms}</a>
            <a href="/privacy">{text.publicNav.privacy}</a>
            <a
              className="landing-footer-repo"
              href="https://github.com/jovemail/JoveMail"
              target="_blank"
              rel="noopener noreferrer"
            >
              <Github size={16} />
              <span>jovemail/JoveMail</span>
            </a>
          </nav>
        </div>
        <div className="landing-footer-bottom">
          <span>&copy; {new Date().getFullYear()} JoveMail</span>
        </div>
      </footer>
    </div>
  );
}
