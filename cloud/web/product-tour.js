'use strict';

const motionPreference = window.matchMedia('(prefers-reduced-motion: no-preference)');
const scrollTourPreference = window.matchMedia('(min-width: 900px) and (prefers-reduced-motion: no-preference)');
const motionEase = [0.2, 0.84, 0.23, 1];

// One underline follows the current link. CSS transitions retarget the
// in-flight transform without restarting it from the previous link.
function followNavigation(navigation) {
    const links = Array.from(navigation.querySelectorAll('a'));
    const current = navigation.querySelector('[aria-current="page"]');
    const line = document.createElement('span');
    line.className = 'product-nav-line';
    line.setAttribute('aria-hidden', 'true');
    navigation.append(line);
    let hovered;
    let focused;

    function position() {
        const target = focused || hovered || current;
        if (!target) {
            line.removeAttribute('data-active');
            return;
        }
        line.style.width = target.offsetWidth + 'px';
        line.style.transform = `translateX(${target.offsetLeft}px)`;
        line.dataset.active = '';
    }

    for (const link of links) {
        link.addEventListener('pointerenter', event => {
            if (event.pointerType === 'touch') return;
            hovered = link;
            position();
        });
        link.addEventListener('focus', () => {
            focused = link.matches(':focus-visible') ? link : undefined;
            position();
        });
        link.addEventListener('blur', () => { focused = undefined; position(); });
    }
    navigation.addEventListener('pointerleave', () => { hovered = undefined; position(); });
    if ('ResizeObserver' in window) new ResizeObserver(position).observe(navigation);
    position();
}

function mountNavigation() {
    const toggle = document.querySelector('.product-nav-toggle');
    if (!toggle) return;
    const header = toggle.closest('header');
    const navigation = document.getElementById(toggle.getAttribute('aria-controls'));
    const narrow = matchMedia('(width < 1100px)');
    const syncHeader = () => {
        const active = window.scrollY > 32;
        if (active !== header.hasAttribute('data-scrolled')) header.toggleAttribute('data-scrolled', active);
    };
    syncHeader();
    window.addEventListener('scroll', syncHeader, { passive: true });
    window.addEventListener('pageshow', syncHeader);

    function setOpen(open) {
        toggle.setAttribute('aria-expanded', String(open));
        toggle.textContent = open ? '关闭' : '菜单';
        navigation.hidden = narrow.matches && !open;
    }

    function syncLayout() {
        toggle.hidden = !narrow.matches;
        setOpen(false);
    }

    toggle.addEventListener('click', () => setOpen(navigation.hidden));
    navigation.addEventListener('click', () => setOpen(false));
    header.addEventListener('keydown', event => {
        if (event.key === 'Escape' && narrow.matches && !navigation.hidden) {
            setOpen(false);
            toggle.focus();
        }
    });
    document.addEventListener('pointerdown', event => {
        if (!header.contains(event.target)) setOpen(false);
    });
    header.addEventListener('focusout', event => {
        if (!header.contains(event.relatedTarget)) setOpen(false);
    });
    narrow.addEventListener('change', syncLayout);
    syncLayout();
    followNavigation(navigation);
}

// On the homepage this runs in the head. The browser can paint the final
// composition immediately if scripting, storage or animation is unavailable.
function prepareOpening() {
    const navigation = performance.getEntriesByType('navigation')[0];
    if (!motionPreference.matches || document.hidden || typeof Element.prototype.getAnimations !== 'function' ||
        location.hash || window.scrollY || (navigation && navigation.type !== 'navigate')) return;
    try {
        if (sessionStorage.getItem('eremite.introduced')) return;
        sessionStorage.setItem('eremite.introduced', '1');
    } catch {
        return;
    }

    const scope = new AbortController();
    const readyBy = performance.now() + 1200;
    let request;
    document.documentElement.dataset.opening = '';
    function finish() {
        cancelAnimationFrame(request);
        scope.abort();
        delete document.documentElement.dataset.opening;
    }
    for (const event of ['pointerdown', 'keydown', 'focusin', 'wheel', 'scroll', 'pagehide']) {
        window.addEventListener(event, finish, { passive: true, signal: scope.signal });
    }
    document.addEventListener('visibilitychange', finish, { signal: scope.signal });
    motionPreference.addEventListener('change', finish, { signal: scope.signal });

    // The browser can spend several frames preparing the first SVG and
    // compositing the canvas. Keep the short signature sequence on one clock
    // so a missed paint cannot skip the weave or separate the mark and name.
    function start() {
        const intro = document.querySelector('[data-motion-intro]');
        const mark = intro?.querySelector('.signature-mark g use');
        if (!intro?.querySelector('.product-actions') || !mark?.getBBox().width) {
            // A slow or failed image must not hold the controls offscreen.
            if (document.readyState === 'complete' || performance.now() >= readyBy) finish();
            else request = requestAnimationFrame(start);
            return;
        }
        const parts = intro.getAnimations({ subtree: true }).filter(animation =>
            animation.animationName?.startsWith('signature-') || animation.animationName === 'product-arrive');
        if (!parts.length) return finish();
        const duration = Math.max(...parts.map(part => part.effect.getComputedTiming().endTime));
        const maxStep = 1000 / 30;
        let previous;
        let elapsed = 0;
        function advance(now) {
            elapsed += Math.min(now - (previous ?? now), maxStep);
            previous = now;
            if (elapsed >= duration) return finish();
            for (const part of parts) part.currentTime = elapsed;
            request = requestAnimationFrame(advance);
        }
        request = requestAnimationFrame(advance);
    }
    request = requestAnimationFrame(start);
}

function mountImageViewer(tour, activeImage) {
    const dialog = tour.querySelector('[data-tour-dialog]');
    if (!dialog?.showModal) return;
    const expand = tour.querySelector('[data-tour-expand]');
    const full = dialog.querySelector('img');
    const frame = dialog.querySelector('.product-image-scroll');
    let flight;
    let closing = false;
    function travel(back) {
        flight?.cancel();
        if (!motionPreference.matches || !dialog.animate) {
            if (back) dialog.close();
            return;
        }
        const origin = activeImage().getBoundingClientRect();
        const target = dialog.getBoundingClientRect();
        const dx = origin.left + origin.width / 2 - target.left - target.width / 2;
        const dy = origin.top + origin.height / 2 - target.top - target.height / 2;
        const scale = Math.min(origin.width / target.width, origin.height / target.height);
        const small = { transform: `translate(${dx}px, ${dy}px) scale(${scale})`, borderRadius: '30px' };
        const large = { transform: 'none', borderRadius: '16px' };
        flight = dialog.animate(back ? [large, small] : [small, large], {
            duration: back ? 285 : 440, easing: back ? 'cubic-bezier(.45,0,.24,1)' : 'cubic-bezier(.18,.86,.21,1)',
        });
        flight.onfinish = () => {
            flight = undefined;
            if (back) dialog.close();
        };
    }
    function dismiss(event) {
        event.preventDefault();
        if (closing) return;
        closing = true;
        dialog.dataset.closing = '';
        if (flight?.playState === 'running') {
            flight.onfinish = () => dialog.close();
            flight.reverse();
        } else travel(true);
    }
    expand.hidden = false;
    const devices = dialog.querySelectorAll('[data-device]');
    function displayDevice(device) {
        const picture = activeImage().querySelector('picture');
        const image = picture.querySelector('img');
        const phone = device === 'mobile';
        const source = phone ? picture.querySelector('source') : image;
        dialog.dataset.device = device;
        devices.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.device === device)));
        full.width = Number(source.getAttribute('width'));
        full.height = Number(source.getAttribute('height'));
        full.alt = image.alt;
        full.src = phone ? source.srcset : image.src;
        frame.scrollTo({ left: 0, top: 0, behavior: 'instant' });
    }
    devices.forEach(button => button.addEventListener('click', () => displayDevice(button.dataset.device)));
    function open() {
        if (dialog.open) return;
        const current = activeImage();
        displayDevice(matchMedia(current.querySelector('picture source').media).matches ? 'mobile' : 'desktop');
        dialog.querySelector('h2').textContent = document.getElementById(current.getAttribute('aria-labelledby')).textContent;
        dialog.showModal();
        travel(false);
    }
    expand.addEventListener('click', open);
    dialog.addEventListener('cancel', dismiss);
    dialog.querySelector('form').addEventListener('submit', dismiss);
    dialog.addEventListener('close', () => {
        flight?.cancel();
        flight = undefined;
        closing = false;
        delete dialog.dataset.closing;
    });
    dialog.addEventListener('click', event => {
        if (event.target === dialog) dismiss(event);
    });
    motionPreference.addEventListener('change', event => {
        if (!event.matches) {
            flight?.cancel();
            flight = undefined;
            if (closing) dialog.close();
        }
    });
    return open;
}

// Map a single scroll position to the layers of the story. No interception
// of browser scrolling, and no background work once the page comes to rest.
function mountStoryMotion(story, tour) {
    const hero = story.querySelector('.product-hero');
    const features = story.querySelector('#features');
    const rail = story.querySelector('.product-chapters');
    const devices = document.querySelector('.product-cross-device');
    const clamp = value => Math.max(0, Math.min(1, value));
    let frame;
    function update() {
        frame = undefined;
        if (!motionPreference.matches) return;
        const first = hero.getBoundingClientRect();
        const section = features.getBoundingClientRect();
        const stage = tour.getBoundingClientRect();
        const column = rail.getBoundingClientRect();
        const last = devices.getBoundingClientRect();
        const height = innerHeight;
        const progress = clamp(-first.top / first.height);
        const entrance = clamp((height - section.top) / (height * .55));
        const reveal = clamp((height - stage.top) / Math.min(390, height * .47));
        const end = clamp((height - last.top) / Math.min(height * .6, last.height));
        const position = clamp((height / 2 - column.top) / column.height);
        const center = Math.min(column.height - 120, Math.max(120, stage.top + stage.height * .54 - column.top));

        hero.style.setProperty('--departure', progress.toFixed(4));
        features.style.setProperty('--arrival', entrance.toFixed(4));
        tour.style.setProperty('--exposure', reveal.toFixed(4));
        rail.style.setProperty('--chapter-center', center + 'px');
        rail.style.setProperty('--reading', position.toFixed(4));
        devices.style.setProperty('--distance', end.toFixed(4));
    }
    function schedule() {
        if (frame === undefined && motionPreference.matches) frame = requestAnimationFrame(update);
    }
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    window.addEventListener('pageshow', schedule);
    motionPreference.addEventListener('change', schedule);
    if ('ResizeObserver' in window) {
        const resize = new ResizeObserver(schedule);
        for (const node of [hero, features, tour, rail, devices]) resize.observe(node);
    }
    update();
}

function mountTourGestures(tour, change, open) {
    const stage = tour.querySelector('.product-tour-window');
    let drag;
    let skipClick = false;
    function reset() {
        drag = undefined;
        stage.removeAttribute('data-drag');
        stage.style.removeProperty('--scrub');
    }
    stage.addEventListener('pointerdown', event => {
        if (!event.isPrimary || event.button !== 0) return;
        skipClick = false;
        if (event.pointerType !== 'mouse') drag = { x: event.clientX, id: event.pointerId };
    });
    stage.addEventListener('pointermove', event => {
        if (!event.isPrimary) return;
        if (drag?.id === event.pointerId) {
            const offset = event.clientX - drag.x;
            if (Math.abs(offset) < 7 && !skipClick) return;
            if (!skipClick) stage.setPointerCapture(event.pointerId);
            skipClick = true;
            stage.dataset.drag = '';
            stage.style.setProperty('--scrub', (Math.tanh(offset / 160) * 42).toFixed(1) + 'px');
        } else if (event.pointerType === 'mouse' && motionPreference.matches) {
            const rect = stage.getBoundingClientRect();
            stage.style.setProperty('--spot-x', ((event.clientX - rect.left) / rect.width).toFixed(3));
            stage.style.setProperty('--spot-y', ((event.clientY - rect.top) / rect.height).toFixed(3));
        }
    });
    stage.addEventListener('pointerup', event => {
        if (drag?.id !== event.pointerId) return;
        const distance = event.clientX - drag.x;
        reset();
        if (Math.abs(distance) > 42) change(distance > 0 ? -1 : 1);
    });
    stage.addEventListener('lostpointercapture', event => {
        if (event.target === stage) reset();
    });
    stage.addEventListener('pointercancel', reset);
    stage.addEventListener('pointerleave', () => {
        stage.style.removeProperty('--spot-x');
        stage.style.removeProperty('--spot-y');
    });
    stage.addEventListener('click', event => {
        if (!skipClick && event.target.closest('picture')) open?.();
        skipClick = false;
    });
    stage.addEventListener('keydown', event => {
        if (event.key === 'Enter') { event.preventDefault(); open?.(); }
    });
}

function observeChapters(chapters, onChapter) {
    if (!chapters.length || !('IntersectionObserver' in window)) return;

    let observer;
    function configure() {
        observer?.disconnect();
        observer = null;
        if (!scrollTourPreference.matches) return;

        const height = document.documentElement.clientHeight;
        const readingLine = Math.max(1, Math.floor(height * 0.5));
        const watch = new IntersectionObserver(entries => {
            if (observer !== watch || !entries.length) return;

            // The last chapter above the reading line remains active within a gap.
            let current;
            for (const chapter of chapters) {
                if (chapter.element.getBoundingClientRect().top > readingLine) break;
                current = chapter;
            }
            const last = chapters[chapters.length - 1];
            if (current && last.element.getBoundingClientRect().bottom >= readingLine) onChapter(current.index);
        }, { rootMargin: `-${readingLine - 1}px 0px -${Math.max(0, height - readingLine)}px 0px` });

        observer = watch;
        chapters.forEach(({ element }) => watch.observe(element));
    }

    scrollTourPreference.addEventListener('change', configure);
    window.addEventListener('resize', configure);
    configure();
}

function mountProductTour(tour) {
    const animate = typeof Element.prototype.animate === 'function' && window.EremiteMotion?.animate;
    const list = tour.querySelector('[data-tour-tabs]');
    const tabs = Array.from(tour.querySelectorAll('[data-tour-tab]'));
    const panels = tabs.map(tab => document.getElementById(tab.getAttribute('aria-controls')));
    if (!list || tabs.length < 2 || panels.some(panel => !panel || !tour.contains(panel))) return;

    const story = tour.closest('[data-product-story]');
    const tabIds = tabs.map((tab, index) => tab.dataset.tourTab || panels[index].id.replace(/^tour-panel-/u, ''));
    const chapters = Array.from(story?.querySelectorAll('[data-tour-chapter]') ?? [], element => ({
        element,
        index: tabIds.indexOf(element.dataset.tourChapter),
    })).filter(chapter => chapter.index !== -1);
    let activeIndex = -1;
    let manualScrollPosition;
    let panelAnimation;
    let outgoing;

    function stopPanelMotion() {
        panelAnimation?.cancel();
        outgoing?.remove();
        outgoing = undefined;
    }

    function reveal(previous, index) {
        const source = panels[previous].querySelector('picture img');
        const distance = index > previous ? 18 : -18;
        // A transient copy of the outgoing public illustration avoids flashing
        // the white frame. Only the current panel is exposed to navigation.
        if (source.complete && source.naturalWidth && source.currentSrc) {
            const layer = document.createElement('img');
            layer.className = 'product-tour-previous';
            layer.src = source.currentSrc;
            layer.alt = '';
            layer.setAttribute('aria-hidden', 'true');
            outgoing = layer;
            panels[index].append(layer);
            const fade = layer.animate({ opacity: [1, 0] }, { duration: 190, easing: 'ease-out', fill: 'forwards' });
            fade.onfinish = () => layer.remove();
        }
        panelAnimation = animate(panels[index].querySelector('picture img'), {
            transform: [`translateX(${distance}px) scale(1.018)`, 'translateX(0) scale(1)'],
        }, { duration: 0.32, ease: motionEase });
    }

    function setTabStop(index) {
        tabs.forEach((tab, current) => { tab.tabIndex = current === index ? 0 : -1; });
    }

    function select(index, manual = false) {
        if (manual) manualScrollPosition = window.scrollY;
        if (index === activeIndex) return;

        stopPanelMotion();
        const previous = activeIndex;
        activeIndex = index;
        tour.style.setProperty('--chapter', index);
        story.dataset.direction = previous > index ? 'back' : 'forward';
        const focusedTab = tabs.indexOf(document.activeElement);
        tabs.forEach((tab, current) => {
            const selected = current === index;
            tab.setAttribute('aria-selected', String(selected));
            panels[current].hidden = !selected;
        });
        setTabStop(focusedTab === -1 ? index : focusedTab);
        chapters.forEach(({ element, index: chapter }) => {
            if (chapter === index) element.setAttribute('aria-current', 'step');
            else element.removeAttribute('aria-current');
        });

        if (previous !== -1 && typeof animate === 'function' && motionPreference.matches) {
            reveal(previous, index);
        }
    }

    list.setAttribute('role', 'tablist');
    list.setAttribute('aria-label', '浏览工作区的主要功能');
    list.addEventListener('focusout', event => {
        if (!list.contains(event.relatedTarget)) setTabStop(activeIndex);
    });
    tabs.forEach((tab, index) => {
        tab.setAttribute('role', 'tab');
        panels[index].setAttribute('role', 'tabpanel');
        panels[index].setAttribute('aria-labelledby', tab.id);
        panels[index].tabIndex = 0;
        tab.addEventListener('click', () => select(index, true));
        tab.addEventListener('keydown', event => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                select(index, true);
                return;
            }
            const last = tabs.length - 1;
            const destination = {
                ArrowLeft: index === 0 ? last : index - 1,
                ArrowRight: index === last ? 0 : index + 1,
                Home: 0,
                End: last,
            }[event.key];
            if (!Number.isInteger(destination)) return;
            event.preventDefault();
            setTabStop(destination);
            tabs[destination].focus({ preventScroll: true });
        });
    });
    select(0);
    story.querySelectorAll('a[data-feature]').forEach(link => link.addEventListener('click', event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        const index = tabIds.indexOf(link.dataset.feature);
        if (index < 0) return;
        select(index, true);
        if (scrollTourPreference.matches && typeof animate === 'function') {
            event.preventDefault();
            chapters[index].element.scrollIntoView({ block: 'center' });
        }
    }));
    const open = mountImageViewer(tour, () => panels[activeIndex]);
    mountTourGestures(tour, step => select((activeIndex + step + tabs.length) % tabs.length, true), open);
    tour.classList.add('product-tour-ready');
    list.hidden = false;

    if (story && typeof animate === 'function') {
        story.dataset.motionReady = '1';
        mountStoryMotion(story, tour);
        motionPreference.addEventListener('change', event => {
            if (!event.matches) stopPanelMotion();
        });

        observeChapters(chapters, index => {
            if (window.scrollY === manualScrollPosition) return;
            manualScrollPosition = undefined;

            if (tour.querySelector('dialog[open]')) return;
            const focused = document.activeElement;
            if (panels[activeIndex].contains(focused)) return;
            if (list.contains(focused) && focused.matches(':focus-visible')) return;
            select(index);
        });
    }
}

// Search only this page's public feature descriptions. Never persist the query.
function mountFeatureIndex(root) {
    const field = root.querySelector('input');
    const title = root.querySelector('[role="status"]');
    const empty = root.querySelector('.index-empty');
    const matches = root.querySelector('.index-matches');
    const showResults = () => { matches.hidden = false; };
    const hideResults = () => { matches.hidden = true; };
    field.addEventListener('focus', showResults);
    field.addEventListener('click', showResults);
    root.addEventListener('focusout', event => {
        if (!root.contains(event.relatedTarget) || event.relatedTarget?.closest('.index-preview')) hideResults();
    });
    matches.addEventListener('click', event => {
        if (event.target.closest('a')) hideResults();
    });
    matches.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        field.focus({ preventScroll: true });
        hideResults();
    });
    const normalize = value => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
    const entries = Array.from(root.querySelectorAll('nav a'), link => ({
        link, initial: !link.hidden, key: normalize(link.textContent + link.dataset.keywords),
    }));
    const update = () => {
        const query = field.value.trim().split(/\s+/u).filter(Boolean).map(normalize);
        let count = 0;
        for (const { link, initial, key } of entries) {
            link.hidden = !(query.length ? query.every(term => key.includes(term)) : initial);
            if (!link.hidden) count++;
        }
        title.textContent = !query.length ? '主要功能' : count ? '找到 ' + count + ' 项功能' : '未找到相关功能';
        empty.hidden = count !== 0;
    };
    field.addEventListener('input', () => { update(); showResults(); });
    field.addEventListener('keydown', event => {
        if (event.isComposing) return;
        if (event.key === 'Enter') {
            event.preventDefault();
            if (matches.hidden) showResults();
            else entries.find(({ link }) => !link.hidden)?.link.click();
        }
        if (event.key === 'Escape') {
            event.preventDefault();
            field.value = '';
            update();
            hideResults();
        }
    });
    hideResults();
    field.closest('label').hidden = false;
    update();
}

function observeProductSections() {
    if (!motionPreference.matches || !('IntersectionObserver' in window)) return;
    const observer = new IntersectionObserver(entries => {
        for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            observer.unobserve(entry.target);
            if (entry.boundingClientRect.top > 0 && motionPreference.matches) entry.target.dataset.arrived = '';
        }
    });
    document.querySelectorAll('.product-essay, .assurance-list, .product-end').forEach(node => observer.observe(node));
}

if (document.currentScript?.hasAttribute('data-home')) prepareOpening();
document.addEventListener('DOMContentLoaded', () => {
    mountNavigation();
    document.querySelectorAll('[data-product-tour]').forEach(mountProductTour);
    document.querySelectorAll('[data-feature-index]').forEach(mountFeatureIndex);
    function openLinkedDetails() {
        const anchor = document.getElementById(location.hash.slice(1));
        if (!anchor?.matches('details')) return;
        // A named accordion also closes its sibling. Resolve both heights
        // together before scrolling, without animating a moving destination.
        const group = anchor.closest('.product-faq');
        group?.setAttribute('data-positioning', '');
        anchor.open = true;
        requestAnimationFrame(() => {
            if (location.hash === '#' + anchor.id && anchor.open) {
                const header = document.querySelector('.product-header').getBoundingClientRect();
                const space = window.innerHeight - header.height;
                const section = anchor.closest('.product-uses')?.getBoundingClientRect();
                const target = section && section.height + 32 <= space ? section : anchor.getBoundingClientRect();
                const inset = Math.max(16, (space - target.height) / 2);
                window.scrollTo({ top: window.scrollY + target.top - header.height - inset });
            }
            group?.removeAttribute('data-positioning');
        });
    }
    openLinkedDetails();
    window.addEventListener('hashchange', openLinkedDetails);
    document.querySelectorAll('a[href="#file-tools"]').forEach(link => link.addEventListener('click', event => {
        if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        if (location.hash !== link.hash) history.pushState(null, '', link.hash);
        openLinkedDetails();
        document.getElementById('file-tools').querySelector('summary').focus({ preventScroll: true });
    }));
    observeProductSections();
}, { once: true });
