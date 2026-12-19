// The landing page and account flows share one light field and its controls.
export const skyCanvas = '<canvas class="product-hero-art" data-sky width="224" height="128" aria-hidden="true"></canvas>';

export const identityBackdrop = `<div class="identity-sky" data-scene="day">${skyCanvas}</div>`;
export const wordmark = '<div class="identity-wordmark" lang="en" aria-hidden="true">Eremite</div>';

export function accessHeader(release, links) {
    return `<header class="access-header"><a href="/product" class="brand">${brandIcon(release)}<span>Eremite</span></a>
      <div class="access-header-links">${links}</div></header>`;
}

export function brandIcon(release) {
    return `<img src="/assets/release/${release}/mark.svg" width="32" height="32" alt="">`;
}

// Expose the same geometry at every size. Only the reveal mask is animated.
export function signatureMark(release, traceId = 'signature-trace') {
    const source = `/assets/release/${release}/mark.svg`;
    return `<svg class="signature-mark" viewBox="0 0 384 384" fill="currentColor" aria-hidden="true" focusable="false">
        <defs>
          <mask id="${traceId}" maskUnits="userSpaceOnUse" x="0" y="0" width="384" height="384">
            <path d="M117 176V120a75 75 0 0 1 150 0V314" fill="none" stroke="white"
              stroke-linecap="round" stroke-width="68" pathLength="1"/>
          </mask>
        </defs>
        ${[0, 120, 240].map(angle => `<g transform="rotate(${angle} 192 214)">
          <use href="${source}#link" mask="url(#${traceId})"/>
        </g>`).join('')}
        <use class="signature-core" href="${source}#core"/>
      </svg>`;
}

export function brandAssets(release, { identity = false, motion = false } = {}) {
    const base = '/assets/release/' + release + '/';
    return [
        `<link rel="icon" type="image/svg+xml" href="${base}icon.svg">`,
        `<link rel="apple-touch-icon" sizes="180x180" href="${base}apple-touch-icon.png">`,
        motion ? `<link rel="preload" href="${base}brand-mark.woff2" as="font" type="font/woff2" crossorigin>` : '',
        `<link rel="stylesheet" href="${base}brand.css">`,
        identity ? `<link rel="stylesheet" href="${base}identity.css">` : '',
        motion ? `<script src="${base}product-sky.js"></script>` : '',
    ].join('');
}
