type AppLogoProps = {
  className?: string;
  variant?: 'tile' | 'glyph';
  onClick?: () => void;
};

export function AppLogo({ className = '', variant = 'tile', onClick }: AppLogoProps) {
  if (variant === 'glyph') {
    return (
      <svg
        className={`app-logo app-logo-glyph ${className}`.trim()}
        viewBox="220 250 584 540"
        fill="none"
        aria-hidden="true"
        onClick={onClick}
      >
        <path
          d="M280 690V342c0-18 13-31 31-31 13 0 24 5 34 14l167 154 167-154c10-9 21-14 34-14 18 0 31 13 31 31v348c0 22-18 40-40 40H590V613c0-16-13-29-29-29h-98c-16 0-29 13-29 29v117H320c-22 0-40-18-40-40Z"
          stroke="currentColor"
          strokeWidth="64"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <img
      className={`app-logo ${className}`.trim()}
      src="/brand-logo.svg"
      alt=""
      aria-hidden="true"
      draggable={false}
      onClick={onClick}
    />
  );
}
