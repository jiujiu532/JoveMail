import { useText } from '../../locales';

/**
 * 官网首屏宽幅三段式编辑插画剧场：
 * 左 DNS 域名邮票卡 ──→ 中招牌火漆信封雕塑 ──→ 右 API / 验证码纸签，
 * 全部色彩走主题 Token，亮/暗模式均呈现温润细腻的现代版画质感。
 */
export function LandingMailStage() {
  const text = useText();

  return (
    <div className="landing-illustration-stage" role="img" aria-label={text.login.previewTitle}>
      <svg
        className="landing-illustration-svg"
        viewBox="0 0 860 300"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
      >
        {/* 底层温润几何色盘 */}
        <circle cx="430" cy="152" r="130" className="ill-disc-oat" />
        <circle cx="150" cy="158" r="66" className="ill-disc-sage" />
        <circle cx="712" cy="148" r="72" className="ill-disc-peach" />

        {/* 贯穿三端的虚线邮路航迹 */}
        <path
          d="M178 160 C 258 92, 314 218, 430 152 C 546 86, 602 214, 684 148"
          className="ill-orbit"
          strokeWidth="1.5"
          strokeDasharray="5 6"
        />
        <circle cx="256" cy="140" r="4.5" className="ill-fill-focus" />
        <circle cx="606" cy="160" r="4.5" className="ill-fill-good" />

        {/* 左端：DNS 域名邮票卡 */}
        <g transform="translate(86 108) rotate(-5.5)">
          <rect x="6" y="7" width="128" height="86" rx="13" className="ill-shadow-sage" />
          <rect x="0" y="0" width="128" height="86" rx="13" className="ill-paper" strokeWidth="1.75" />
          <circle cx="24" cy="24" r="6.5" className="ill-fill-good" />
          <line x1="40" y1="24" x2="104" y2="24" className="ill-ink-stroke" strokeWidth="2.4" strokeLinecap="round" />
          <line x1="18" y1="48" x2="90" y2="48" className="ill-muted-stroke" strokeWidth="2" strokeLinecap="round" />
          <rect x="18" y="60" width="44" height="14" rx="7" className="ill-disc-sage" />
          <line x1="27" y1="67" x2="53" y2="67" className="ill-good-stroke" strokeWidth="2" strokeLinecap="round" />
        </g>

        {/* 中央：招牌火漆信封雕塑 */}
        <path d="M472 30 A84 84 0 0 1 556 114 L472 114 Z" className="ill-disc-sage" />
        <circle cx="332" cy="230" r="35" className="ill-fill-focus" />
        <circle
          cx="332"
          cy="230"
          r="27"
          className="ill-stamp-ring"
          strokeWidth="1.2"
          strokeDasharray="3 4"
        />
        <g transform="translate(324 78) rotate(-4)">
          <rect x="10" y="12" width="212" height="144" rx="15" className="ill-shadow-oat" />
          <rect x="0" y="0" width="212" height="144" rx="15" className="ill-paper" strokeWidth="2" />
          <path d="M8 12 L106 84 L204 12" className="ill-ink-stroke" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M10 134 L76 80" className="ill-ink-stroke-soft" strokeWidth="1.4" strokeLinecap="round" />
          <path d="M202 134 L136 80" className="ill-ink-stroke-soft" strokeWidth="1.4" strokeLinecap="round" />
          <circle cx="106" cy="84" r="18" className="ill-fill-focus" />
          <circle cx="106" cy="84" r="11.5" className="ill-seal-inner" strokeWidth="1.4" />
          <path d="M101 84 L104.5 87.5 L112 80" className="ill-seal-check" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </g>
        <g transform="translate(492 50) rotate(7)">
          <rect x="0" y="0" width="84" height="44" rx="10" className="ill-chip-dark" />
          <line x1="14" y1="17" x2="52" y2="17" className="ill-focus-stroke" strokeWidth="2.6" strokeLinecap="round" />
          <line x1="14" y1="28" x2="68" y2="28" className="ill-chip-line" strokeWidth="2" strokeLinecap="round" />
        </g>

        {/* 右端：API 与验证码输出卡 */}
        <g transform="translate(646 98) rotate(5)">
          <rect x="6" y="7" width="136" height="92" rx="13" className="ill-shadow-peach" />
          <rect x="0" y="0" width="136" height="92" rx="13" className="ill-paper" strokeWidth="1.75" />
          <rect x="16" y="16" width="104" height="28" rx="8" className="ill-disc-peach" />
          <line x1="28" y1="30" x2="88" y2="30" className="ill-focus-stroke" strokeWidth="3.2" strokeLinecap="round" />
          <line x1="18" y1="60" x2="108" y2="60" className="ill-ink-stroke-soft" strokeWidth="2" strokeLinecap="round" />
          <line x1="18" y1="74" x2="76" y2="74" className="ill-muted-stroke" strokeWidth="2" strokeLinecap="round" />
        </g>
      </svg>
    </div>
  );
}

/**
 * 登录 / 注册左栏专用的精致单枚火漆信封雕塑，与首页插画 100% 同源。
 */
export function LandingEnvelopeEmblem() {
  return (
    <div className="auth-envelope-emblem" aria-hidden="true">
      <svg viewBox="0 0 360 260" fill="none" xmlns="http://www.w3.org/2000/svg">
        <circle cx="182" cy="134" r="108" className="ill-disc-oat" />
        <path d="M214 38 A68 68 0 0 1 282 106 L214 106 Z" className="ill-disc-sage" />
        <ellipse
          cx="180"
          cy="138"
          rx="144"
          ry="54"
          transform="rotate(-16 180 138)"
          className="ill-orbit"
          strokeWidth="1.25"
          strokeDasharray="4 5"
        />
        <circle cx="302" cy="96" r="4.5" className="ill-fill-focus" />
        <circle cx="102" cy="192" r="28" className="ill-fill-focus" />
        <circle cx="102" cy="192" r="21.5" className="ill-stamp-ring" strokeWidth="1.1" strokeDasharray="3 3" />

        <g transform="translate(94 74) rotate(-4)">
          <rect x="8" y="10" width="172" height="118" rx="13" className="ill-shadow-oat" />
          <rect x="0" y="0" width="172" height="118" rx="13" className="ill-paper" strokeWidth="1.8" />
          <path d="M7 10 L86 68 L165 10" className="ill-ink-stroke" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M8 110 L62 65" className="ill-ink-stroke-soft" strokeWidth="1.3" strokeLinecap="round" />
          <path d="M164 110 L110 65" className="ill-ink-stroke-soft" strokeWidth="1.3" strokeLinecap="round" />
          <circle cx="86" cy="68" r="15" className="ill-fill-focus" />
          <circle cx="86" cy="68" r="9.5" className="ill-seal-inner" strokeWidth="1.3" />
          <path d="M81.5 68 L84.5 71 L91 64.5" className="ill-seal-check" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </g>

        <g transform="translate(226 48) rotate(7)">
          <rect x="0" y="0" width="70" height="36" rx="8" className="ill-chip-dark" />
          <line x1="12" y1="14" x2="43" y2="14" className="ill-focus-stroke" strokeWidth="2.4" strokeLinecap="round" />
          <line x1="12" y1="23" x2="56" y2="23" className="ill-chip-line" strokeWidth="1.8" strokeLinecap="round" />
        </g>
      </svg>
    </div>
  );
}
