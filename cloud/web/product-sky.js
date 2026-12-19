'use strict';

// Deep ink, high sky, diffuse light, warm edge, lower mist and foreground.
const skyPalettes = {
    dawn:   ['282e59', '606696', 'dba0b3', 'ffe9ba', 'ab879e', '39445f'],
    day:    ['0b3442', '176078', '6fbcbf', 'e9f0cf', '529f8e', '0a3a3b'],
    sunset: ['362646', '784561', 'e58067', 'ffdf9d', 'c65d58', '392844'],
    night:  ['080e25', '17274b', '435a9b', '83e3d5', '166877', '071126'],
};

function skyColors(scene) {
    return skyPalettes[scene].flatMap(hex => hex.match(/../gu).map(pair => parseInt(pair, 16)));
}

// One clock for the whole origin. Local time chooses the palette, while the
// animation uses a shared epoch so changing pages never restarts its phase.
const daylight = [
    { hour: 5, from: 'night', to: 'dawn' },
    { hour: 8, from: 'dawn', to: 'day' },
    { hour: 17, from: 'day', to: 'sunset' },
    { hour: 19, from: 'sunset', to: 'night' },
];
const palettes = Object.fromEntries(Object.keys(skyPalettes).map(name => [name, skyColors(name)]));

function skyAt(date) {
    const hour = date.getHours() + (date.getMinutes() + (date.getSeconds() + date.getMilliseconds() / 1000) / 60) / 60;
    let scene = 'night';
    for (const { hour: start, from, to } of daylight) {
        if (hour < start - .5) break;
        if (hour < start + .5) {
            const amount = smoothStep(start - .5, start + .5, hour);
            const colors = palettes[from].map((color, index) => mixLight(color, palettes[to][index], amount));
            return { scene: hour < start ? from : to, colors };
        }
        scene = to;
    }
    return { scene, colors: palettes[scene] };
}

function readMotionPreference() {
    try {
        return sessionStorage.getItem('eremite.motion') === 'paused';
    } catch {
        return false;
    }
}

function smoothStep(start, end, value) {
    const amount = Math.min(1, Math.max(0, (value - start) / (end - start)));
    return amount * amount * (3 - 2 * amount);
}

function mixLight(from, to, amount) {
    return from + (to - from) * amount;
}

// Advect a repeatable field at three scales so each haze layer has its own
// direction and speed. A small backing store bounds the work at high DPI.
const noiseMap = new Float32Array(256 * 256);
for (let i = 0; i < noiseMap.length; i++) {
    const sample = Math.sin((i + 1) * 12.9898) * 43758.5453;
    noiseMap[i] = sample - Math.floor(sample);
}

function noiseAt(x, y) {
    const left = Math.floor(x);
    const top = Math.floor(y);
    const horizontal = smoothStep(0, 1, x - left);
    const vertical = smoothStep(0, 1, y - top);
    const first = (top & 255) * 256;
    const next = ((top + 1) & 255) * 256;
    const a = left & 255;
    const b = (left + 1) & 255;
    return mixLight(mixLight(noiseMap[first + a], noiseMap[first + b], horizontal),
        mixLight(noiseMap[next + a], noiseMap[next + b], horizontal), vertical);
}

function paintSky(frame, colors, seconds, portrait) {
    const { width, height, data } = frame;
    // Independent phases: the distant veil travels against the nearer fold.
    // Neither one is reset by a page load, a palette change or a loop point.
    const tide = seconds * .31;
    const drift = seconds * .165;
    const shimmer = seconds * .47;
    const spread = portrait ? 2.8 : 5.2;
    for (let column = 0; column < width; column++) {
        const x = column / (width - 1);
        const edge = (2 * x - 1) ** 2;
        const crest = .742 + .102 * Math.sin(4.8 * x + tide) + .041 * Math.cos(8.3 * x - drift);
        const fold = .716 + .108 * Math.sin(4.15 * x - tide * .83) + .065 * Math.cos(6 * x + shimmer);
        const radiance = .5 + .5 * Math.cos(6.3 * x - shimmer);
        const breeze = .064 * Math.cos(tide + 4.6 * x);
        const high = .38 + .19 * Math.sin(4 * x - drift * 1.3);
        const halo = (.14 + .6 * edge) * (.64 + .36 * Math.sin(7 * x + tide * 1.15));
        const airX = x * spread + drift;
        const mistX = x * spread * 1.7 - tide * .53;
        const detailX = x * 13 + 7 + drift * .68;
        for (let row = 0; row < height; row++) {
            const y = row / (height - 1);
            const air = noiseAt(airX, 2.45 * y + 5.38 - drift * .28);
            const mist = noiseAt(mistX, y * 6.2 + 2.15 * air + breeze);
            const detail = noiseAt(detailX, y * 14 + mist * 2.1 - drift * .25);
            const heightInMist = y - crest + .135 * (air - .5) + .074 * (mist - .5) + .018 * (detail - .5);
            const upper = smoothStep(-.24, .47, y + air * .28 - .12);
            const veil = halo * (1 - smoothStep(0, .4, Math.abs(y - high + .18 * (air - .5))));
            const haze = smoothStep(-.4, .075, heightInMist + edge * .17);
            const diffuse = haze + (1 - haze) * veil;
            const distance = Math.abs(y - fold + .088 * (mist - .5) + .045 * (air - .5));
            const silk = (1 - smoothStep(0, .085 + .082 * air, distance)) * (.28 + .46 * radiance);
            const core = (heightInMist + .016) / (.058 + .107 * mist);
            const glow = (.50 + air * .35 + detail * .06) * Math.exp(-core * core);
            const light = glow + (1 - glow) * silk;
            const bank = smoothStep(.07, .26, heightInMist + (mist - .5) * .1) * (1 - silk * .85);
            const shade = smoothStep(.83, 1.15, y + .12 * (air - .5));
            // Keep the headline and controls legible even when a bright crest moves behind them.
            const readingBand = 1 - smoothStep(.64, .81, y + (portrait ? 0 : .22 * edge));
            const protection = readingBand * (portrait ? .71 : .71 - .28 * edge);
            const grain = (noiseMap[(row * width + column) % noiseMap.length] - 0.5) * 3;
            const offset = (row * width + column) * 4;
            for (let channel = 0; channel < 3; channel++) {
                let value = mixLight(colors[channel], colors[3 + channel], upper);
                value = mixLight(value, colors[6 + channel], diffuse);
                value = mixLight(value, colors[9 + channel], light);
                value = mixLight(value, colors[12 + channel], bank);
                value = mixLight(value, colors[15 + channel], shade);
                data[offset + channel] = mixLight(value, colors[channel], protection) + grain;
            }
            data[offset + 3] = 255;
        }
    }
}

// Same-tab navigation keeps the live wordmark. Only its three geometry
// values and an expiry cross the navigation, never an image or form value.
function connectWordmark() {
    const name = document.querySelector('.product-signature h1, .identity-wordmark');
    const key = 'eremite.wordmark';
    let from;
    try {
        const stored = sessionStorage.getItem(key);
        sessionStorage.removeItem(key);
        if (stored) from = JSON.parse(stored);
    } catch { return; }
    if (!name || !name.animate) return;
    const motion = matchMedia('(prefers-reduced-motion: no-preference)');
    function geometry() {
        const range = document.createRange();
        range.selectNodeContents(name);
        const { x, y, width, height } = range.getBoundingClientRect();
        return [x + width / 2, y + height / 2, height];
    }
    document.addEventListener('click', event => {
        const link = event.target.closest('a[href]');
        if (!link || event.defaultPrevented || event.button || event.metaKey || event.ctrlKey ||
            event.shiftKey || event.altKey || link.target || link.origin !== location.origin ||
            link.hash || !motion.matches || !['/', '/product', '/login', '/register', '/recover', '/resume', '/reactivate'].includes(link.pathname)) return;
        const [x, y, height] = geometry();
        if (!height || y < 0 || y > innerHeight) return;
        try { sessionStorage.setItem(key, JSON.stringify([x, y, height, Date.now() + 1800])); } catch { /* Navigation still works. */ }
    });
    if (!Array.isArray(from) || from.length !== 4 || !from.every(Number.isFinite) ||
        from[0] < 0 || from[0] > innerWidth || from[1] < 0 || from[1] > innerHeight ||
        from[2] <= 0 || from[2] > 400 || !motion.matches || document.documentElement.hasAttribute('data-opening')) return;
    const scope = new AbortController();
    let flight;
    let observer;
    function stop() {
        scope.abort();
        observer?.disconnect();
        flight?.cancel();
    }
    function land() {
        const remaining = from[3] - Date.now();
        if (remaining <= 0 || remaining > 1800) return stop();
        const [x, y, height] = geometry();
        if (!height) return;
        observer?.disconnect();
        const available = document.documentElement.clientWidth;
        const width = Math.max(1, name.offsetWidth);
        const scale = Math.min(2.2, Math.max(.45, from[2] / height), (available - 24) / width);
        const edge = width * scale / 2 + 12;
        const startX = Math.min(available - edge, Math.max(edge, from[0]));
        flight = name.animate([
            { transform: `translate(${startX - x}px, ${from[1] - y}px) scale(${scale})` },
            { transform: 'none' },
        ], { duration: 465, easing: 'cubic-bezier(.24,.78,.21,1)' });
        flight.onfinish = stop;
    }
    for (const event of ['pointerdown', 'keydown', 'pagehide', 'wheel']) {
        window.addEventListener(event, stop, { passive: true, signal: scope.signal });
    }
    motion.addEventListener('change', stop, { signal: scope.signal });
    if ('ResizeObserver' in window) {
        observer = new ResizeObserver(land);
        observer.observe(name);
    } else land();
}

function mountSky(hero) {
    connectWordmark();
    const sky = hero.querySelector('[data-sky]');
    const context = sky.getContext('2d', { alpha: false });
    if (!context) return;
    const frame = context.createImageData(sky.width, sky.height);
    const reduced = matchMedia('(prefers-reduced-motion: reduce), (forced-colors: active)');
    const portrait = matchMedia('(width < 720px)');
    const pause = document.createElement('button');
    pause.type = 'button';
    pause.dataset.skyPause = '';
    pause.className = 'sky-access';
    const inWorkspace = hero.classList.contains('identity-sky');
    (inWorkspace ? document.body : hero).append(pause);
    const preference = document.querySelector('[data-reduce-background]');
    let paused = readMotionPreference();
    let visible = true;
    let request;
    let previous = -Infinity;
    let paletteMinute;
    const pointer = { x: 0, y: 0, targetX: 0, targetY: 0 };

    // Only decorative light moves. The focus ring, text and hit areas stay put.
    function aim(event) {
        if (event.pointerType !== 'mouse' || paused || reduced.matches) return;
        if (sky.dataset.running !== 'true') return;
        pointer.targetX = event.clientX / innerWidth - .5;
        pointer.targetY = event.clientY / innerHeight - .5;
    }
    function recenter() {
        pointer.targetX = pointer.targetY = 0;
    }
    function drift(delta) {
        const amount = 1 - Math.exp(-delta / 180);
        pointer.x = mixLight(pointer.x, pointer.targetX, amount);
        pointer.y = mixLight(pointer.y, pointer.targetY, amount);
        hero.style.setProperty('--sky-x', pointer.x.toFixed(4));
        hero.style.setProperty('--sky-y', pointer.y.toFixed(4));
    }

    function localize() {
        const english = document.documentElement.lang === 'en';
        pause.textContent = english
            ? (paused ? 'Resume background motion' : 'Pause background motion')
            : (paused ? '继续播放背景动画' : '暂停背景动画');
    }

    function render() {
        const now = new Date();
        const { scene, colors } = skyAt(now);
        if (hero.dataset.scene !== scene) hero.dataset.scene = scene;
        const minute = Math.floor(now.getTime() / 60000);
        if (paletteMinute !== minute) {
            paletteMinute = minute;
            const color = offset => colors.slice(offset, offset + 3).map(Math.round).join(' ');
            const style = document.documentElement.style;
            style.setProperty('--sky-ink', color(0));
            style.setProperty('--sky-high', color(3));
            style.setProperty('--sky-mist', color(6));
            style.setProperty('--sky-light', color(9));
            style.setProperty('--sky-low', color(12));
        }
        const seconds = (performance.timeOrigin + performance.now()) / 1000;
        paintSky(frame, colors, seconds, portrait.matches);
        context.putImageData(frame, 0, 0);
    }

    function tick(now) {
        request = requestAnimationFrame(tick);
        if (now - previous < 1000 / 30 - 1) return;
        if (Math.abs(pointer.x - pointer.targetX) + Math.abs(pointer.y - pointer.targetY) > .0005) {
            drift(Math.min(now - previous, 64));
        }
        previous = now;
        render();
    }

    function updatePlayback() {
        cancelAnimationFrame(request);
        const running = visible && !document.hidden && !paused && !reduced.matches;
        sky.dataset.running = String(running);
        if (!running) recenter();
        if (reduced.matches) {
            pointer.x = pointer.y = 0;
            hero.style.removeProperty('--sky-x');
            hero.style.removeProperty('--sky-y');
        }
        pause.hidden = reduced.matches;
        pause.setAttribute('aria-pressed', String(paused));
        if (preference) {
            preference.checked = paused || reduced.matches;
            preference.disabled = reduced.matches;
        }
        localize();
        if (running) {
            render();
            request = requestAnimationFrame(tick);
        }
    }

    function setPaused(value) {
        paused = value;
        try {
            if (paused) sessionStorage.setItem('eremite.motion', 'paused');
            else sessionStorage.removeItem('eremite.motion');
        } catch {
            // The current page still respects the control if storage is blocked.
        }
        updatePlayback();
    }

    pause.addEventListener('click', () => setPaused(!paused));
    document.addEventListener('pointermove', aim, { passive: true });
    document.documentElement.addEventListener('pointerleave', recenter);
    preference?.addEventListener('change', () => setPaused(preference.checked));
    portrait.addEventListener('change', render);
    reduced.addEventListener('change', updatePlayback);
    document.addEventListener('visibilitychange', updatePlayback);
    window.addEventListener('pageshow', event => {
        if (!event.persisted) return;
        paused = readMotionPreference();
        updatePlayback();
    });
    new MutationObserver(localize).observe(document.documentElement, {
        attributes: true, attributeFilter: ['lang'],
    });
    if ('IntersectionObserver' in window) {
        const observer = new IntersectionObserver(([entry]) => {
            if (visible === entry.isIntersecting) return;
            visible = entry.isIntersecting;
            updatePlayback();
        });
        observer.observe(sky);
    }
    if (reduced.matches || paused) render();
    updatePlayback();
}

// Leave the document as the scrolling element. A floating grip on desktop
// never reserves a gutter or intercepts wheels, touch panning or deep links.
function mountPageGrip() {
    const page = document.documentElement;
    const grip = document.createElement('div');
    const track = document.createElement('div');
    track.className = 'page-scroll';
    track.append(grip);
    document.body.append(track);
    document.body.id ||= 'scroll-page';
    track.setAttribute('role', 'scrollbar');
    track.setAttribute('aria-controls', document.body.id);
    track.setAttribute('aria-orientation', 'vertical');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    track.tabIndex = 0;
    let range = 0;
    let travel = 0;
    let grab;
    let hide;

    function position() {
        if (!range) return;
        const fraction = Math.max(0, Math.min(1, scrollY / range));
        grip.style.transform = `translateY(${fraction * travel}px)`;
        track.setAttribute('aria-valuenow', String(Math.round(fraction * 100)));
    }
    function measure() {
        range = Math.max(0, page.scrollHeight - page.clientHeight);
        track.hidden = !range;
        if (!range) return;
        const height = track.clientHeight;
        const length = Math.min(height, Math.max(48, height * page.clientHeight / page.scrollHeight));
        grip.style.height = length + 'px';
        travel = height - length;
        position();
    }
    function scroll(top) {
        window.scrollTo({ top, behavior: 'instant' });
    }
    function reveal() {
        position();
        track.dataset.visible = '';
        clearTimeout(hide);
        hide = setTimeout(() => delete track.dataset.visible, 900);
    }
    function release(event) {
        if (!grab || (event.pointerId !== undefined && event.pointerId !== grab.id)) return;
        const { id, scope } = grab;
        grab = undefined;
        scope.abort();
        delete track.dataset.dragging;
        if (track.hasPointerCapture(id)) track.releasePointerCapture(id);
    }
    track.addEventListener('pointerdown', event => {
        if (grab || !event.isPrimary || event.button !== 0 || !travel) return;
        event.preventDefault();
        const rect = grip.getBoundingClientRect();
        if (event.clientY < rect.top || event.clientY > rect.bottom) {
            scroll(scrollY + (event.clientY < rect.top ? -1 : 1) * page.clientHeight * .9);
            return;
        }
        const scope = new AbortController();
        const options = { capture: true, signal: scope.signal };
        grab = { id: event.pointerId, y: event.clientY, top: scrollY, scope };
        track.dataset.dragging = '';
        // Capture may be lost while the primary button is still down. Track only
        // this pointer until it ends, even if it has moved beyond the narrow rail.
        window.addEventListener('pointermove', drag, options);
        window.addEventListener('pointerup', release, options);
        window.addEventListener('pointercancel', release, options);
        window.addEventListener('blur', release, { signal: scope.signal });
        window.addEventListener('pagehide', release, { signal: scope.signal });
        track.addEventListener('lostpointercapture', lost => {
            if (!(lost.buttons & 1)) release(lost);
        }, options);
        track.setPointerCapture(event.pointerId);
    });
    function drag(event) {
        if (event.pointerId !== grab?.id) return;
        if (!(event.buttons & 1) || !travel) return release(event);
        scroll(grab.top + (event.clientY - grab.y) * range / travel);
    }
    track.addEventListener('keydown', event => {
        const step = page.clientHeight * .9;
        const offsets = { ArrowUp: -40, ArrowDown: 40, PageUp: -step, PageDown: step, Home: -range, End: range };
        if (!Object.hasOwn(offsets, event.key)) return;
        event.preventDefault();
        scroll(scrollY + offsets[event.key]);
    });
    const label = () => track.setAttribute('aria-label', page.lang === 'en' ? 'Page scroll' : '页面滚动');
    label();
    new MutationObserver(label).observe(page, { attributes: true, attributeFilter: ['lang'] });
    const resize = new ResizeObserver(measure);
    resize.observe(document.body);
    resize.observe(page);
    window.addEventListener('resize', measure);
    window.addEventListener('pageshow', measure);
    window.addEventListener('scroll', reveal, { passive: true });
    measure();
}

if (document.currentScript) {
    if (window.ResizeObserver && window.PointerEvent && CSS.supports('scrollbar-width', 'none')) {
        document.documentElement.dataset.edgeScroll = '';
        document.addEventListener('DOMContentLoaded', mountPageGrip, { once: true });
    }
    document.addEventListener('DOMContentLoaded', () => {
        document.querySelectorAll('[data-scene]').forEach(mountSky);
    }, { once: true });
}
