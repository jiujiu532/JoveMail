import { useEffect, useRef } from 'react';
import { ArrowUpRight, Github, Home } from 'lucide-react';
import { PUBLIC_NAV_ITEMS, type PublicNavId } from '../../lib/publicNav';
import { useText } from '../../locales';
import { AppLogo } from '../shared/AppLogo';
import { PublicHeaderTools } from './PublicHeaderTools';

export type PublicSiteHeaderProps = {
  active?: PublicNavId | null;
  signedIn?: boolean;
  isAuthPage?: boolean;
};

/**
 * 官网门面独立顶栏：摒弃后台凹槽胶囊容器，采用开放式编辑导航与陶土色底部雕琢指示条，
 * 服务于首页与定价 / 文档 / 常见问题 / 博客 / 数据统计公开子页。
 */
export function PublicSiteHeader({ active = null, signedIn = false, isAuthPage = false }: PublicSiteHeaderProps) {
  const text = useText();
  const headerRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const header = headerRef.current;
    if (!header) return;

    let ticking = false;
    const onScroll = () => {
      if (ticking) return;
      ticking = true;
      window.requestAnimationFrame(() => {
        header.classList.toggle('landing-header-scrolled', window.scrollY > 18);
        ticking = false;
      });
    };

    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  const brandHref = signedIn ? '/home' : '/';

  return (
    <header ref={headerRef} className={`landing-header${isAuthPage ? ' landing-header-auth' : ''}`}>
      <div className="landing-header-inner">
        <a className="landing-brand" href={brandHref} aria-label={text.publicNav.home}>
          <span className="app-header-brand-mark">
            <AppLogo />
          </span>
          <span className="landing-brand-name">JoveMail</span>
        </a>

        {!isAuthPage && (
          <nav className="landing-nav-sections public-nav-sections" aria-label={text.publicNav.home}>
            {PUBLIC_NAV_ITEMS.map((item) => {
              const isActive = active === item.id;
              return (
                <a
                  key={item.id}
                  href={signedIn && item.id === 'home' ? '/home' : item.href}
                  className={`landing-nav-tab${isActive ? ' landing-nav-active' : ''}`}
                  aria-current={isActive ? 'page' : undefined}
                >
                  <span className="landing-nav-tab-label">{text.publicNav[item.id]}</span>
                  <span className="landing-nav-tab-bar" aria-hidden="true" />
                </a>
              );
            })}
          </nav>
        )}

        <div className="landing-header-actions">
          <div className="landing-header-util">
            <a
              className="landing-nav-link landing-nav-icon"
              href="https://github.com/jovemail/JoveMail"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="GitHub"
              title="GitHub"
            >
              <Github size={16} aria-hidden="true" />
            </a>
            <PublicHeaderTools />
          </div>

          <span className="landing-header-divider" aria-hidden="true" />

          <nav className="landing-nav" aria-label={text.publicNav.openConsole}>
            {isAuthPage ? (
              <a className="landing-header-cta landing-header-cta-ghost" href="/">
                <Home size={14} aria-hidden="true" />
                <span>{text.publicNav.home}</span>
              </a>
            ) : signedIn ? (
              <a className="landing-header-cta" href="/#/dashboard">
                <span>{text.publicNav.openConsole}</span>
                <ArrowUpRight size={14} aria-hidden="true" />
              </a>
            ) : (
              <a className="landing-header-cta" href="/login">
                <span>{text.publicNav.signIn}</span>
                <ArrowUpRight size={14} aria-hidden="true" />
              </a>
            )}
          </nav>
        </div>
      </div>
    </header>
  );
}
