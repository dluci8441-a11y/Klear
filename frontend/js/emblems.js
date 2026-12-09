/* VisionOS-grade frosted glass medallion SVGs + optional 3D PNG drop-in loader (100% offline, zero external URLs). */
(function () {
  const MEDALLIONS = {
    overview: `
      <svg class="emblem-3d-svg" width="176" height="176" viewBox="0 0 176 176" fill="none" aria-hidden="true">
        <defs>
          <radialGradient id="gem-ov-glow" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color="#a78bfa" stop-opacity="0.46"/>
            <stop offset="60%" stop-color="#6366f1" stop-opacity="0.16"/>
            <stop offset="100%" stop-color="#6366f1" stop-opacity="0"/>
          </radialGradient>
          <linearGradient id="gem-ov-disc" x1="36" y1="28" x2="140" y2="148" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="#ffffff" stop-opacity="0.24"/>
            <stop offset="48%" stop-color="#a78bfa" stop-opacity="0.14"/>
            <stop offset="100%" stop-color="#312e81" stop-opacity="0.42"/>
          </linearGradient>
          <linearGradient id="gem-ov-rim" x1="38" y1="26" x2="138" y2="148" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="#ffffff" stop-opacity="0.72"/>
            <stop offset="50%" stop-color="#c4b5fd" stop-opacity="0.28"/>
            <stop offset="100%" stop-color="#ffffff" stop-opacity="0.10"/>
          </linearGradient>
        </defs>
        <circle cx="88" cy="88" r="82" fill="url(#gem-ov-glow)"/>
        <circle cx="88" cy="88" r="56" fill="url(#gem-ov-disc)" stroke="url(#gem-ov-rim)" stroke-width="1.35"/>
        <circle cx="88" cy="88" r="46" stroke="#ffffff" stroke-opacity="0.14" stroke-width="0.9"/>
        <path d="M51 55C61 42 75 36 91 36" stroke="#ffffff" stroke-opacity="0.58" stroke-width="1.8" stroke-linecap="round"/>
        <path d="M88 61L111 69.5V88.5C111 103.5 101 114.5 88 120C75 114.5 65 103.5 65 88.5V69.5L88 61Z"
              stroke="#ffffff" stroke-opacity="0.92" stroke-width="2.1" stroke-linejoin="round" fill="#ffffff" fill-opacity="0.06"/>
        <path d="M88 76L91.4 85.1L100.5 88.5L91.4 91.9L88 101L84.6 91.9L75.5 88.5L84.6 85.1L88 76Z"
              fill="#ffffff" fill-opacity="0.95"/>
      </svg>
    `,

    cleanup: `
      <svg class="emblem-3d-svg" width="176" height="176" viewBox="0 0 176 176" fill="none" aria-hidden="true">
        <defs>
          <radialGradient id="gem-cl-glow" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color="#34d399" stop-opacity="0.44"/>
            <stop offset="60%" stop-color="#0d9488" stop-opacity="0.16"/>
            <stop offset="100%" stop-color="#0d9488" stop-opacity="0"/>
          </radialGradient>
          <linearGradient id="gem-cl-disc" x1="36" y1="28" x2="140" y2="148" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="#ffffff" stop-opacity="0.24"/>
            <stop offset="48%" stop-color="#34d399" stop-opacity="0.14"/>
            <stop offset="100%" stop-color="#064e3b" stop-opacity="0.44"/>
          </linearGradient>
          <linearGradient id="gem-cl-rim" x1="38" y1="26" x2="138" y2="148" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="#ffffff" stop-opacity="0.72"/>
            <stop offset="50%" stop-color="#6ee7b7" stop-opacity="0.30"/>
            <stop offset="100%" stop-color="#ffffff" stop-opacity="0.10"/>
          </linearGradient>
        </defs>
        <circle cx="88" cy="88" r="82" fill="url(#gem-cl-glow)"/>
        <circle cx="88" cy="88" r="56" fill="url(#gem-cl-disc)" stroke="url(#gem-cl-rim)" stroke-width="1.35"/>
        <circle cx="88" cy="88" r="46" stroke="#ffffff" stroke-opacity="0.14" stroke-width="0.9"/>
        <path d="M51 55C61 42 75 36 91 36" stroke="#ffffff" stroke-opacity="0.58" stroke-width="1.8" stroke-linecap="round"/>
        <path d="M56 101C69 113 89 116 107 107" stroke="#ffffff" stroke-opacity="0.55" stroke-width="1.8" stroke-linecap="round"/>
        <path d="M84 62L89.6 77.4L105 83L89.6 88.6L84 104L78.4 88.6L63 83L78.4 77.4L84 62Z"
              stroke="#ffffff" stroke-opacity="0.95" stroke-width="1.8" stroke-linejoin="round" fill="#ffffff" fill-opacity="0.14"/>
        <path d="M108 61L110.4 67.6L117 70L110.4 72.4L108 79L105.6 72.4L99 70L105.6 67.6L108 61Z"
              fill="#ffffff" fill-opacity="0.92"/>
      </svg>
    `,

    space: `
      <svg class="emblem-3d-svg" width="176" height="176" viewBox="0 0 176 176" fill="none" aria-hidden="true">
        <defs>
          <radialGradient id="gem-sp-glow" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color="#60a5fa" stop-opacity="0.46"/>
            <stop offset="60%" stop-color="#4f46e5" stop-opacity="0.16"/>
            <stop offset="100%" stop-color="#312e81" stop-opacity="0"/>
          </radialGradient>
          <linearGradient id="gem-sp-disc" x1="36" y1="28" x2="140" y2="148" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="#ffffff" stop-opacity="0.24"/>
            <stop offset="48%" stop-color="#60a5fa" stop-opacity="0.15"/>
            <stop offset="100%" stop-color="#1e1b4b" stop-opacity="0.46"/>
          </linearGradient>
          <linearGradient id="gem-sp-rim" x1="38" y1="26" x2="138" y2="148" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="#ffffff" stop-opacity="0.72"/>
            <stop offset="50%" stop-color="#93c5fd" stop-opacity="0.30"/>
            <stop offset="100%" stop-color="#ffffff" stop-opacity="0.10"/>
          </linearGradient>
        </defs>
        <circle cx="88" cy="88" r="82" fill="url(#gem-sp-glow)"/>
        <circle cx="88" cy="88" r="56" fill="url(#gem-sp-disc)" stroke="url(#gem-sp-rim)" stroke-width="1.35"/>
        <circle cx="88" cy="88" r="46" stroke="#ffffff" stroke-opacity="0.14" stroke-width="0.9"/>
        <path d="M51 55C61 42 75 36 91 36" stroke="#ffffff" stroke-opacity="0.58" stroke-width="1.8" stroke-linecap="round"/>
        <circle cx="88" cy="88" r="29" stroke="#ffffff" stroke-opacity="0.90" stroke-width="2.2" stroke-dasharray="106 78" stroke-linecap="round" transform="rotate(-118 88 88)"/>
        <circle cx="88" cy="88" r="21" stroke="#ffffff" stroke-opacity="0.58" stroke-width="2" stroke-dasharray="68 64" stroke-linecap="round" transform="rotate(52 88 88)"/>
        <circle cx="88" cy="88" r="10.5" stroke="#ffffff" stroke-opacity="0.94" stroke-width="1.9" fill="#ffffff" fill-opacity="0.10"/>
        <circle cx="88" cy="88" r="3.4" fill="#ffffff" fill-opacity="0.95"/>
      </svg>
    `,

    apps: `
      <svg class="emblem-3d-svg" width="176" height="176" viewBox="0 0 176 176" fill="none" aria-hidden="true">
        <defs>
          <radialGradient id="gem-ap-glow" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color="#c084fc" stop-opacity="0.40"/>
            <stop offset="58%" stop-color="#fbbf24" stop-opacity="0.16"/>
            <stop offset="100%" stop-color="#6366f1" stop-opacity="0"/>
          </radialGradient>
          <linearGradient id="gem-ap-disc" x1="36" y1="28" x2="140" y2="148" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="#ffffff" stop-opacity="0.24"/>
            <stop offset="50%" stop-color="#c4b5fd" stop-opacity="0.14"/>
            <stop offset="100%" stop-color="#312e81" stop-opacity="0.44"/>
          </linearGradient>
          <linearGradient id="gem-ap-rim" x1="38" y1="26" x2="138" y2="148" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="#ffffff" stop-opacity="0.72"/>
            <stop offset="50%" stop-color="#fde68a" stop-opacity="0.26"/>
            <stop offset="100%" stop-color="#ffffff" stop-opacity="0.10"/>
          </linearGradient>
        </defs>
        <circle cx="88" cy="88" r="82" fill="url(#gem-ap-glow)"/>
        <circle cx="88" cy="88" r="56" fill="url(#gem-ap-disc)" stroke="url(#gem-ap-rim)" stroke-width="1.35"/>
        <circle cx="88" cy="88" r="46" stroke="#ffffff" stroke-opacity="0.14" stroke-width="0.9"/>
        <path d="M51 55C61 42 75 36 91 36" stroke="#ffffff" stroke-opacity="0.58" stroke-width="1.8" stroke-linecap="round"/>
        <rect x="64" y="64" width="21" height="21" rx="6.5" stroke="#ffffff" stroke-opacity="0.94" stroke-width="1.9" fill="#ffffff" fill-opacity="0.12"/>
        <rect x="91" y="64" width="21" height="21" rx="6.5" stroke="#ffffff" stroke-opacity="0.78" stroke-width="1.9" fill="#ffffff" fill-opacity="0.06"/>
        <rect x="64" y="91" width="21" height="21" rx="6.5" stroke="#ffffff" stroke-opacity="0.78" stroke-width="1.9" fill="#ffffff" fill-opacity="0.06"/>
        <rect x="91" y="91" width="21" height="21" rx="6.5" stroke="#ffffff" stroke-opacity="0.94" stroke-width="1.9" fill="#ffffff" fill-opacity="0.14"/>
      </svg>
    `,

    network: `
      <svg class="emblem-3d-svg" width="176" height="176" viewBox="0 0 176 176" fill="none" aria-hidden="true">
        <defs>
          <radialGradient id="gem-nw-glow" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color="#22d3ee" stop-opacity="0.44"/>
            <stop offset="60%" stop-color="#0284c7" stop-opacity="0.16"/>
            <stop offset="100%" stop-color="#082f49" stop-opacity="0"/>
          </radialGradient>
          <linearGradient id="gem-nw-disc" x1="36" y1="28" x2="140" y2="148" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="#ffffff" stop-opacity="0.24"/>
            <stop offset="48%" stop-color="#38bdf8" stop-opacity="0.14"/>
            <stop offset="100%" stop-color="#0c4a6e" stop-opacity="0.44"/>
          </linearGradient>
          <linearGradient id="gem-nw-rim" x1="38" y1="26" x2="138" y2="148" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="#ffffff" stop-opacity="0.72"/>
            <stop offset="50%" stop-color="#a5f3fc" stop-opacity="0.30"/>
            <stop offset="100%" stop-color="#ffffff" stop-opacity="0.10"/>
          </linearGradient>
        </defs>
        <circle cx="88" cy="88" r="82" fill="url(#gem-nw-glow)"/>
        <circle cx="88" cy="88" r="56" fill="url(#gem-nw-disc)" stroke="url(#gem-nw-rim)" stroke-width="1.35"/>
        <circle cx="88" cy="88" r="46" stroke="#ffffff" stroke-opacity="0.14" stroke-width="0.9"/>
        <path d="M51 55C61 42 75 36 91 36" stroke="#ffffff" stroke-opacity="0.58" stroke-width="1.8" stroke-linecap="round"/>
        <path d="M62 79C76 66 100 66 114 79" stroke="#ffffff" stroke-opacity="0.94" stroke-width="2.4" stroke-linecap="round"/>
        <path d="M71 90C80 82 96 82 105 90" stroke="#ffffff" stroke-opacity="0.80" stroke-width="2.4" stroke-linecap="round"/>
        <circle cx="88" cy="103" r="4.6" fill="#ffffff" fill-opacity="0.96"/>
      </svg>
    `,
  };

  function hasKey(availablePngs, key) {
    if (!availablePngs || !key) return false;
    if (typeof availablePngs.has === "function") return availablePngs.has(key);
    if (Array.isArray(availablePngs)) return availablePngs.includes(key);
    return false;
  }

  window.KlearEmblems = {
    ...MEDALLIONS,
    render(key, availablePngs) {
      const k = MEDALLIONS[key] ? key : "overview";
      if (hasKey(availablePngs, k)) {
        return `
          <div class="emblem-png-wrap" data-emblem-key="${k}">
            <div class="emblem-png-aura" aria-hidden="true"></div>
            <img class="emblem-png-img" src="/static/assets/emblems/${k}.png" alt="" draggable="false" />
          </div>
        `;
      }
      return MEDALLIONS[k] || "";
    },
  };
})();
