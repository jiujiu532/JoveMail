import type { ReactNode } from 'react';
import { CircleUserRound, Github } from 'lucide-react';
import { useText } from '../../locales';
import { PUBLIC_NAV_ITEMS, type PublicNavId } from '../../lib/publicNav';
import { AppLogo } from '../shared/AppLogo';
import { BackToTopButton } from '../shared/BackToTopButton';
import { PublicHeaderTools } from './PublicHeaderTools';
import '../../styles/auth.css';
import '../../styles/layout.css';
import '../../styles/landing.css';
import '../../styles/public.css';

export type { PublicNavId };

export type PublicChromeProps = {
  children: ReactNode;
  signedIn?: boolean;
  active?: PublicNavId | null;
};

export function PublicChrome({ children, signedIn, active }: PublicChromeProps) {
  const text = useText();

  return (
    <div className="landing-page public-chrome">
      <header className="landing-header">
        <a className="landing-brand" href={signedIn ? '/home' : '/'} aria-label={text.publicNav.home}>
          <span className="app-header-brand-mark">
            <AppLogo />
          </span>
          <span>JoveMail</span>
        </a>
        <nav className="landing-nav-sections public-nav-sections" aria-label={text.publicNav.home}>
          {PUBLIC_NAV_ITEMS.map((item) => (
            <a
              key={item.id}
              href={signedIn && item.id === 'home' ? '/home' : item.href}
              className={active === item.id ? 'landing-nav-active' : undefined}
              aria-current={active === item.id ? 'page' : undefined}
            >
              {text.publicNav[item.id]}
            </a>
          ))}
        </nav>
        <div className="landing-header-actions">
          <nav className="landing-nav">
            {signedIn ? (
              <a className="landing-nav-link" href="/#/dashboard">
                {text.publicNav.openConsole}
              </a>
            ) : (
              <a className="landing-nav-link landing-nav-icon" href="/login" aria-label={text.publicNav.signIn}>
                <CircleUserRound size={18} />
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
          <PublicHeaderTools />
        </div>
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
            {PUBLIC_NAV_ITEMS.map((item) => (
              <a key={item.id} href={item.href}>
                {text.publicNav[item.id]}
              </a>
            ))}
            <a href="/terms">{text.publicNav.terms}</a>
            <a href="/privacy">{text.publicNav.privacy}</a>
          </nav>
          <div className="landing-footer-actions">
            <a
              className="landing-footer-repo"
              href="https://github.com/jovemail/JoveMail"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="GitHub"
            >
              <Github size={16} />
            </a>
          </div>
        </div>
        <div className="landing-footer-bottom">
          <p className="landing-footer-tagline">{text.login.footerCopy}</p>
          <span>&copy; {new Date().getFullYear()} JoveMail</span>
        </div>
      </footer>
      <BackToTopButton />
    </div>
  );
}
