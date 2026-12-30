// ==UserScript==
// @name         Pixiv - Popularity Filter
// @namespace    https://github.com/juanjesusmcsalad/pixiv-auto-popularity
// @version      2.3
// @description  Rank Pixiv illustrations and manga strictly by Likes or Bookmarks across all pages + auto-scans 10000users/5000users/1000users Hall-of-Fame tiers for all-time masterpieces!
// @author       lageeg58
// @license      MIT
// @icon         https://www.pixiv.net/favicon.ico
// @homepageURL  https://github.com/juanjesusmcsalad/pixiv-auto-popularity
// @supportURL   https://github.com/juanjesusmcsalad/pixiv-auto-popularity/issues
// @match        *://www.pixiv.net/*
// @grant        none
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
    'use strict';

    // Safe localStorage helpers
    function storageGet(key, fallback) {
        try {
            const val = localStorage.getItem(key);
            return val !== null ? val : fallback;
        } catch {
            return fallback;
        }
    }
    function storageSet(key, value) {
        try { localStorage.setItem(key, value); } catch {}
    }

    // HTML & URL sanitization helpers (prevents DOM XSS from API fields)
    const HTML_ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    function escapeHtml(value) {
        return String(value ?? '').replace(/[&<>"']/g, ch => HTML_ESC_MAP[ch]);
    }
    function safeImageUrl(url) {
        return typeof url === 'string' && /^https?:\/\//i.test(url) ? escapeHtml(url) : '';
    }

    // State & Storage
    let abortController = null;
    let activeScanId = 0;
    let currentRankedArtworks = [];
    let minMetricFilter = 0;
    let activeSortMetric = storageGet('pixiv_rank_metric', 'likes'); // 'likes' or 'bookmarks'
    let targetPagesSetting = storageGet('pixiv_target_pages', '3');
    let targetCategorySetting = storageGet('pixiv_target_category', 'artworks'); // 'artworks', 'illustrations', or 'manga'
    let enableHallOfFameBoost = storageGet('pixiv_hof_boost', 'true') !== 'false'; // Default TRUE

    let hiddenNavs = [];
    let activeNativeSection = null;
    let renderObserver = null;
    let rateLimitUntil = 0;

    const SEARCH_CONCURRENCY = 5;
    const COUNT_CONCURRENCY = 12;
    const RENDER_BATCH_SIZE = 120;
    const WALL_CONTAINER_ID = 'pixiv-ranked-popularity-wall';
    const FLOAT_WIDGET_ID = 'pixiv-rank-float-widget';

    // Bounded in-memory LRU cache + single-key debounced sessionStorage snapshot
    const CACHE_STORAGE_KEY = 'pixiv_rank_cache_v1';
    const MAX_MEM_CACHE = 5000;
    const MAX_STORAGE_CACHE = 1500;
    const CACHE_TTL_MS = 15 * 60 * 1000;
    const metricCache = new Map();
    let cacheFlushTimer = null;

    (function hydrateCache() {
        try {
            const raw = sessionStorage.getItem(CACHE_STORAGE_KEY);
            if (!raw) return;
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object') return;
            const now = Date.now();
            for (const [id, entry] of Object.entries(parsed)) {
                if (Array.isArray(entry) && entry.length >= 3 && (now - entry[2]) < CACHE_TTL_MS) {
                    metricCache.set(id, {
                        likes: Number(entry[0]) || 0,
                        bookmarks: Number(entry[1]) || 0,
                        ts: entry[2]
                    });
                }
            }
        } catch {}
    })();

    function flushCacheToStorage(immediate) {
        const write = () => {
            cacheFlushTimer = null;
            try {
                const entries = Array.from(metricCache.entries());
                const slice = entries.length > MAX_STORAGE_CACHE
                    ? entries.slice(entries.length - MAX_STORAGE_CACHE)
                    : entries;
                const compact = {};
                for (const [id, val] of slice) {
                    compact[id] = [val.likes, val.bookmarks, val.ts];
                }
                sessionStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify(compact));
            } catch {}
        };
        if (immediate) {
            if (cacheFlushTimer) clearTimeout(cacheFlushTimer);
            write();
        } else if (!cacheFlushTimer) {
            cacheFlushTimer = setTimeout(write, 2000);
        }
    }

    function getCachedMetric(id) {
        const key = String(id);
        const entry = metricCache.get(key);
        if (!entry) return null;
        if (Date.now() - entry.ts >= CACHE_TTL_MS) {
            metricCache.delete(key);
            return null;
        }
        // Maintain LRU order
        metricCache.delete(key);
        metricCache.set(key, entry);
        return entry;
    }

    function setCachedMetric(id, counts) {
        const key = String(id);
        if (metricCache.has(key)) {
            metricCache.delete(key);
        } else if (metricCache.size >= MAX_MEM_CACHE) {
            metricCache.delete(metricCache.keys().next().value);
        }
        metricCache.set(key, { likes: counts.likes, bookmarks: counts.bookmarks, ts: Date.now() });
        flushCacheToStorage(false);
    }

    // Scoped premium teaser hiding + fast, CSP-safe card styling (with content-visibility)
    const style = document.createElement('style');
    style.textContent = `
        div:has(> a[href*="premium/lead"]),
        section:has(> a[href*="premium/lead"]),
        aside:has(> a[href*="premium"]),
        div:has(> a[href*="/premium"]:only-child) {
            display: none !important;
        }
        .pxr-card {
            background: #1c1c1c;
            border-radius: 8px;
            overflow: hidden;
            border: 1px solid #333;
            display: flex;
            flex-direction: column;
            transition: transform 0.15s, border-color 0.15s;
            content-visibility: auto;
            contain-intrinsic-size: 200px 260px;
        }
        .pxr-card:hover {
            transform: translateY(-2px);
            border-color: #0096fa;
        }
        .pxr-link {
            text-decoration: none;
            color: inherit;
            display: flex;
            flex-direction: column;
            height: 100%;
        }
        .pxr-thumb {
            position: relative;
            width: 100%;
            aspect-ratio: 1;
            background: #121212;
            overflow: hidden;
        }
        .pxr-img {
            width: 100%;
            height: 100%;
            object-fit: cover;
            display: block;
        }
        .pxr-rank {
            position: absolute;
            top: 6px;
            left: 6px;
            color: #fff;
            font-size: 11px;
            font-weight: 800;
            padding: 2px 7px;
            border-radius: 4px;
            box-shadow: 0 2px 6px rgba(0,0,0,0.6);
        }
        .pxr-top-right {
            position: absolute;
            top: 6px;
            right: 6px;
            display: flex;
            gap: 4px;
            align-items: center;
        }
        .pxr-hof-badge {
            background: linear-gradient(135deg, #e74c3c, #f39c12);
            color: #fff;
            font-size: 10px;
            padding: 2px 5px;
            border-radius: 4px;
            font-weight: 800;
        }
        .pxr-page-badge {
            background: rgba(0,0,0,0.75);
            color: #fff;
            font-size: 10px;
            padding: 2px 5px;
            border-radius: 4px;
            font-weight: 600;
        }
        .pxr-metrics {
            position: absolute;
            bottom: 6px;
            right: 6px;
            display: flex;
            gap: 4px;
            align-items: center;
        }
        .pxr-like {
            background: rgba(0,0,0,0.85);
            color: #ff5252;
            font-size: 11px;
            font-weight: 700;
            padding: 2px 6px;
            border-radius: 4px;
            border: 1px solid rgba(255,82,82,0.4);
        }
        .pxr-bm {
            background: rgba(0,0,0,0.85);
            color: #f1c40f;
            font-size: 11px;
            font-weight: 700;
            padding: 2px 6px;
            border-radius: 4px;
            border: 1px solid rgba(241,196,15,0.4);
        }
        .pxr-info {
            padding: 10px;
            font-size: 12px;
            display: flex;
            flex-direction: column;
            justify-content: space-between;
            flex: 1;
        }
        .pxr-title {
            font-weight: 600;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            color: #eee;
        }
        .pxr-user {
            color: #888;
            font-size: 11px;
            margin-top: 5px;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
    `;
    (document.head || document.documentElement).appendChild(style);

    // Extract current search query & URL filters
    function getSearchState() {
        let path = location.pathname;
        try { path = decodeURIComponent(path); } catch {}

        const urlParams = new URLSearchParams(location.search);
        let word = '';

        const tagMatch = path.match(/\/tags\/([^/]+)/);
        if (tagMatch) {
            word = tagMatch[1];
        } else {
            word = urlParams.get('word') || urlParams.get('q') || '';
        }

        // Clean out any existing users入り suffix from base search term (fallback to raw if standalone)
        const rawWord = word.trim();
        const stripped = rawWord.replace(/\s*\d+users入り/gi, '').trim();
        const cleanWord = stripped || rawWord;

        return {
            word: cleanWord,
            rawWord,
            isStandaloneMilestone: !stripped && rawWord.length > 0,
            mode: urlParams.get('mode') || 'all',
            s_mode: urlParams.get('s_mode') || 's_tag',
            ai_type: urlParams.get('ai_type') || '0',
            csw: urlParams.get('csw') || '0'
        };
    }

    // Locate Pixiv's main search results parent container (picks largest artwork grid on fallback)
    function findNativeSearchSection() {
        const ga4 = document.querySelector('div[data-ga4-label="works_content"]');
        if (ga4) return ga4;

        const counts = new Map();
        const artLinks = document.querySelectorAll('a[href*="/artworks/"]');
        for (const a of artLinks) {
            if (a.closest(`#${WALL_CONTAINER_ID}`)) continue;
            const list = a.closest('ul') || a.closest('section');
            if (list) counts.set(list, (counts.get(list) || 0) + 1);
        }

        let best = null;
        let bestCount = 0;
        for (const [el, count] of counts.entries()) {
            if (count > bestCount) {
                best = el;
                bestCount = count;
            }
        }
        return best;
    }

    // Abort-aware delay helper & shared 429 rate-limit gate
    function sleep(ms, signal) {
        if (ms <= 0 || signal?.aborted) return Promise.resolve();
        return new Promise(resolve => {
            const onAbort = () => {
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(() => {
                signal?.removeEventListener('abort', onAbort);
                resolve();
            }, ms);
            signal?.addEventListener('abort', onAbort, { once: true });
        });
    }

    async function waitForRateLimit(signal) {
        while (!signal.aborted) {
            const remaining = rateLimitUntil - Date.now();
            if (remaining <= 0) return;
            await sleep(remaining, signal);
        }
    }

    function applyRateLimitBackoff(res, baseMs, attempt) {
        let delay = baseMs * (attempt + 1);
        const retryAfter = res?.headers?.get('Retry-After');
        if (retryAfter) {
            const sec = Number(retryAfter);
            if (!Number.isNaN(sec) && sec > 0) delay = Math.max(delay, sec * 1000);
        }
        const jitter = Math.floor(Math.random() * 250);
        rateLimitUntil = Math.max(rateLimitUntil, Date.now() + delay + jitter);
        return delay + jitter;
    }

    function isValidArtwork(it) {
        return Boolean(it && it.id && !it.isAdContainer);
    }

    // Restore native Pixiv UI & tear down observers cleanly
    function restoreNativeView() {
        if (renderObserver) {
            renderObserver.disconnect();
            renderObserver = null;
        }
        const wall = document.getElementById(WALL_CONTAINER_ID);
        if (wall) wall.remove();

        const targetNative = (activeNativeSection && activeNativeSection.isConnected)
            ? activeNativeSection
            : findNativeSearchSection();
        if (targetNative) targetNative.style.display = '';
        activeNativeSection = null;

        for (const nav of hiddenNavs) {
            if (nav && nav.isConnected) nav.style.display = '';
        }
        hiddenNavs = [];
        currentRankedArtworks = [];
    }

    function hideNativePagination() {
        for (const nav of hiddenNavs) {
            if (nav && nav.isConnected) nav.style.display = '';
        }
        hiddenNavs = Array.from(document.querySelectorAll('nav[aria-label*="page" i], nav:has(> a[href*="p="])'));
        for (const el of hiddenNavs) {
            el.style.display = 'none';
        }
    }

    // Fetch Pixiv search page via internal ajax endpoint with shared 429 backoff
    async function fetchSearchPage(searchWord, searchState, category, pageNum, signal, sModeOverride) {
        const cat = category === 'manga'
            ? 'manga'
            : category === 'illustrations'
                ? 'illustrations'
                : 'artworks';
        const typeParam = cat === 'illustrations' ? 'illust_and_ugoira' : 'all';

        const params = new URLSearchParams({
            word: searchWord,
            order: 'date_d',
            mode: searchState.mode,
            p: String(pageNum),
            s_mode: sModeOverride || searchState.s_mode || 's_tag',
            type: typeParam,
            ai_type: searchState.ai_type,
            csw: searchState.csw
        });

        const url = `/ajax/search/${cat}/${encodeURIComponent(searchWord)}?${params.toString()}`;

        for (let attempt = 0; attempt < 3; attempt++) {
            if (signal.aborted) return { items: [], total: 0 };
            await waitForRateLimit(signal);
            if (signal.aborted) return { items: [], total: 0 };

            try {
                const res = await fetch(url, { credentials: 'include', signal });
                if (res.status === 429) {
                    applyRateLimitBackoff(res, 1500, attempt);
                    await waitForRateLimit(signal);
                    continue;
                }
                if (!res.ok) return { items: [], total: 0 };

                const json = await res.json();
                if (json?.error || !json?.body) return { items: [], total: 0 };
                const body = json.body;

                const rawItems = [];
                // Harvest official top popularity teasers on first page
                if (pageNum === 1 && body.popular) {
                    if (Array.isArray(body.popular.permanent)) rawItems.push(...body.popular.permanent);
                    if (Array.isArray(body.popular.recent)) rawItems.push(...body.popular.recent);
                }

                if (cat === 'manga' && Array.isArray(body.manga?.data)) {
                    rawItems.push(...body.manga.data);
                } else if (cat === 'illustrations' && Array.isArray(body.illust?.data)) {
                    rawItems.push(...body.illust.data);
                } else {
                    if (Array.isArray(body.illust?.data)) rawItems.push(...body.illust.data);
                    if (Array.isArray(body.illustManga?.data)) rawItems.push(...body.illustManga.data);
                }

                const items = rawItems.filter(isValidArtwork);
                const total = body.manga?.total || body.illust?.total || body.illustManga?.total || 0;
                return { items, total };
            } catch {
                if (signal.aborted) return { items: [], total: 0 };
                await sleep(500, signal);
            }
        }
        return { items: [], total: 0 };
    }

    // Fetch likeCount & bookmarkCount with session auth (supports R-18) and shared 429 backoff
    async function fetchCountsForId(id, signal) {
        const cached = getCachedMetric(id);
        if (cached) return cached;

        const url = `/ajax/illust/${encodeURIComponent(id)}`;

        for (let attempt = 0; attempt < 3; attempt++) {
            if (signal.aborted) return { likes: 0, bookmarks: 0 };
            await waitForRateLimit(signal);
            if (signal.aborted) return { likes: 0, bookmarks: 0 };

            try {
                const res = await fetch(url, {
                    credentials: 'include',
                    signal,
                    headers: { 'Accept': 'application/json' }
                });
                if (res.status === 429) {
                    applyRateLimitBackoff(res, 1200, attempt);
                    await waitForRateLimit(signal);
                    continue;
                }
                if (!res.ok) return { likes: 0, bookmarks: 0 };

                const json = await res.json();
                if (json?.error || !json?.body || typeof json.body.likeCount !== 'number') {
                    return { likes: 0, bookmarks: 0 };
                }

                const counts = {
                    likes: Number(json.body.likeCount) || 0,
                    bookmarks: Number(json.body.bookmarkCount) || 0
                };
                setCachedMetric(id, counts);
                return counts;
            } catch {
                if (signal.aborted) return { likes: 0, bookmarks: 0 };
                await sleep(400, signal);
            }
        }
        return { likes: 0, bookmarks: 0 };
    }

    // Build safe HTML for a single artwork card
    function buildCardHtml(art, rank) {
        const rankBadgeColor = rank === 1 ? 'linear-gradient(135deg, #f1c40f, #d35400)'
            : rank === 2 ? 'linear-gradient(135deg, #bdc3c7, #7f8c8d)'
                : rank === 3 ? 'linear-gradient(135deg, #e67e22, #b9770e)'
                    : 'rgba(0,0,0,0.8)';

        const likes = Number(art.likeCount) || 0;
        const bookmarks = Number(art.bookmarkCount) || 0;
        const pageCount = Number(art.pageCount) || 1;
        const isHof = bookmarks >= 10000 || likes >= 10000;
        const safeTitle = escapeHtml(art.title || 'Untitled');
        const safeUser = escapeHtml(art.userName || 'Unknown');
        const safeHref = `/artworks/${encodeURIComponent(art.id)}`;
        const safeSrc = safeImageUrl(art.url);

        return `
            <div class="pxr-card">
                <a class="pxr-link" href="${safeHref}" target="_blank" rel="noopener noreferrer">
                    <div class="pxr-thumb">
                        <img class="pxr-img" src="${safeSrc}" loading="lazy" decoding="async" />
                        <span class="pxr-rank" style="background: ${rankBadgeColor};">#${rank}</span>
                        <div class="pxr-top-right">
                            ${isHof ? '<span class="pxr-hof-badge" title="10,000+ Hall of Fame">👑 10k+</span>' : ''}
                            ${pageCount > 1 ? `<span class="pxr-page-badge">📄 ${pageCount}</span>` : ''}
                        </div>
                        <div class="pxr-metrics">
                            <span class="pxr-like">❤️ ${likes.toLocaleString()}</span>
                            <span class="pxr-bm">⭐ ${bookmarks.toLocaleString()}</span>
                        </div>
                    </div>
                    <div class="pxr-info">
                        <div class="pxr-title" title="${safeTitle}">${safeTitle}</div>
                        <div class="pxr-user">👤 ${safeUser}</div>
                    </div>
                </a>
            </div>
        `;
    }

    // Incremental / Chunked Wall Renderer (keeps main thread instant even with 10,000+ works)
    function renderWallCards() {
        const wallContainer = document.getElementById(WALL_CONTAINER_ID);
        if (!wallContainer) return;

        const grid = wallContainer.querySelector('#pixiv-ranked-grid');
        if (!grid) return;

        if (renderObserver) {
            renderObserver.disconnect();
            renderObserver = null;
        }
        const existingMore = wallContainer.querySelector('#pixiv-load-more-wrap');
        if (existingMore) existingMore.remove();

        const metricKey = activeSortMetric === 'bookmarks' ? 'bookmarkCount' : 'likeCount';
        const filtered = currentRankedArtworks.filter(art => (art[metricKey] || 0) >= minMetricFilter);

        const countEl = document.getElementById('pixiv-filter-count-label');
        if (countEl) {
            countEl.textContent = `Showing ${filtered.length.toLocaleString()} of ${currentRankedArtworks.length.toLocaleString()}`;
        }

        grid.innerHTML = '';
        if (!filtered.length) {
            const empty = document.createElement('div');
            empty.style.cssText = 'grid-column: 1 / -1; text-align: center; padding: 36px; color: #999; font-size: 13px;';
            empty.textContent = 'No artworks match the current filter.';
            grid.appendChild(empty);
            return;
        }

        let renderedCount = 0;

        const appendBatch = () => {
            const end = Math.min(renderedCount + RENDER_BATCH_SIZE, filtered.length);
            if (renderedCount >= end) return;

            let html = '';
            for (let idx = renderedCount; idx < end; idx++) {
                html += buildCardHtml(filtered[idx], idx + 1);
            }
            grid.insertAdjacentHTML('beforeend', html);
            renderedCount = end;

            const moreBtn = wallContainer.querySelector('#pixiv-load-more-btn');
            const moreWrap = wallContainer.querySelector('#pixiv-load-more-wrap');
            if (renderedCount >= filtered.length) {
                if (renderObserver) {
                    renderObserver.disconnect();
                    renderObserver = null;
                }
                if (moreWrap) moreWrap.remove();
            } else if (moreBtn) {
                moreBtn.textContent = `Load More (${(filtered.length - renderedCount).toLocaleString()} remaining)`;
            }
        };

        appendBatch();

        if (renderedCount < filtered.length) {
            const moreWrap = document.createElement('div');
            moreWrap.id = 'pixiv-load-more-wrap';
            moreWrap.style.cssText = 'display: flex; justify-content: center; margin-top: 20px;';

            const moreBtn = document.createElement('button');
            moreBtn.id = 'pixiv-load-more-btn';
            moreBtn.style.cssText = `
                background: #2b2b2b; color: #fff; border: 1px solid #555; padding: 8px 20px;
                border-radius: 8px; cursor: pointer; font-size: 12px; font-weight: 600;
            `;
            moreBtn.textContent = `Load More (${(filtered.length - renderedCount).toLocaleString()} remaining)`;
            moreBtn.onclick = appendBatch;

            moreWrap.appendChild(moreBtn);
            wallContainer.appendChild(moreWrap);

            if (typeof IntersectionObserver === 'function') {
                renderObserver = new IntersectionObserver(entries => {
                    if (entries.some(e => e.isIntersecting)) appendBatch();
                }, { rootMargin: '600px 0px' });
                renderObserver.observe(moreWrap);
            }
        }
    }

    // Core Execution: Pipelined Search + Hall of Fame Harvester + Concurrent Count Fetcher
    async function startPopularityScan() {
        const searchState = getSearchState();
        if (!searchState.word) {
            alert('Please enter a tag or search term first.');
            return;
        }

        const nativeSection = findNativeSearchSection();
        if (!nativeSection || !nativeSection.parentElement) {
            alert('Could not find artworks grid on this page.');
            return;
        }

        // Cancel previous scan cleanly so superseded scans never touch DOM/state
        const scanId = ++activeScanId;
        if (abortController) abortController.abort();
        const controller = new AbortController();
        abortController = controller;
        const signal = controller.signal;

        // Hide native section to avoid React Virtual DOM clashes
        activeNativeSection = nativeSection;
        nativeSection.style.display = 'none';

        // Prepare our dedicated wall container right before the active native section
        let wallContainer = document.getElementById(WALL_CONTAINER_ID);
        if (!wallContainer) {
            wallContainer = document.createElement('div');
            wallContainer.id = WALL_CONTAINER_ID;
            wallContainer.style.cssText = `
                width: 100%;
                margin: 20px 0 40px 0;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
            `;
            nativeSection.parentElement.insertBefore(wallContainer, nativeSection);
        } else if (wallContainer.parentElement !== nativeSection.parentElement) {
            nativeSection.parentElement.insertBefore(wallContainer, nativeSection);
        }

        // Header bar with status
        wallContainer.innerHTML = `
            <div id="pixiv-wall-header" style="
                background: #252525; border: 1px solid #444; border-radius: 8px;
                padding: 12px 18px; margin-bottom: 20px; color: #fff; display: flex;
                flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px;
                box-shadow: 0 4px 12px rgba(0,0,0,0.3);
            ">
                <div id="pixiv-status-text" style="font-weight: 600; font-size: 13px;">
                    ⏳ Connecting to search index...
                </div>
                <button id="pixiv-abort-btn" style="
                    background: #e74c3c; color: #fff; border: none; padding: 6px 14px;
                    border-radius: 6px; cursor: pointer; font-size: 12px; font-weight: bold;
                ">
                    ⏹️ Stop & Show Now
                </button>
            </div>
            <div id="pixiv-ranked-grid" style="
                display: grid !important;
                grid-template-columns: repeat(auto-fill, minmax(185px, 1fr)) !important;
                gap: 16px !important;
                width: 100% !important;
            "></div>
        `;

        const statusText = wallContainer.querySelector('#pixiv-status-text');
        const abortBtn = wallContainer.querySelector('#pixiv-abort-btn');
        abortBtn.onclick = () => { controller.abort(); };

        // 1. Gather First Page of base tag to discover total pages
        const firstPageData = await fetchSearchPage(searchState.word, searchState, targetCategorySetting, 1, signal);
        if (scanId !== activeScanId || !wallContainer.isConnected) return;

        const totalItemsInTag = firstPageData.total || 60;
        const totalAvailablePages = Math.max(1, Math.ceil(totalItemsInTag / 60));

        let pagesToScan = 1;
        if (targetPagesSetting === 'all') {
            pagesToScan = totalAvailablePages;
        } else if (targetPagesSetting.startsWith('custom:')) {
            const customVal = parseInt(targetPagesSetting.split(':')[1], 10);
            pagesToScan = isNaN(customVal) ? 1 : Math.max(1, Math.min(customVal, totalAvailablePages));
        } else {
            const parsed = parseInt(targetPagesSetting, 10);
            pagesToScan = isNaN(parsed) ? 1 : Math.max(1, Math.min(parsed, totalAvailablePages));
        }

        // Confirmation for huge scans (> 200 pages) when Hall of Fame is OFF
        if (!signal.aborted && pagesToScan > 200 && targetPagesSetting === 'all' && !enableHallOfFameBoost) {
            const ok = confirm(`This tag contains ${totalAvailablePages.toLocaleString()} pages (~${totalItemsInTag.toLocaleString()} works)!\n\nScanning all pages chronologically will take time. Would you like to proceed?`);
            if (scanId !== activeScanId) return;
            if (!ok) {
                restoreNativeView();
                return;
            }
        }

        // 2. Build unified search task queue (HoF tiers + remaining base pages in parallel)
        const searchTasks = [];
        const runHof = enableHallOfFameBoost && !searchState.isStandaloneMilestone;
        if (runHof) {
            const hofTiers = ['10000users入り', '5000users入り', '1000users入り'];
            for (const tier of hofTiers) {
                const query = `${searchState.word} ${tier}`;
                searchTasks.push({ word: query, page: 1, sMode: 's_tag', isHof: true });
                if (pagesToScan >= 3) {
                    searchTasks.push({ word: query, page: 2, sMode: 's_tag', isHof: true });
                }
            }
        }
        for (let p = 2; p <= pagesToScan; p++) {
            searchTasks.push({ word: searchState.word, page: p, sMode: null, isHof: false });
        }

        // 3. Pipelined Producer/Consumer: fetch counts as soon as page 1 & subsequent pages arrive
        const seenMap = new Map();
        const countQueue = [];
        let queueIdx = 0;
        let counted = 0;
        let producersDone = false;
        let pagesFetched = 1;
        let hofFetched = 0;
        const totalSearchTasks = searchTasks.length;
        const startTime = Date.now();
        let lastUiUpdate = 0;

        let waiters = [];
        const wakeConsumers = () => {
            if (!waiters.length) return;
            const list = waiters;
            waiters = [];
            for (const resolve of list) resolve();
        };
        const waitForWork = () => new Promise(resolve => {
            if (producersDone || queueIdx < countQueue.length || signal.aborted) return resolve();
            waiters.push(resolve);
        });
        signal.addEventListener('abort', wakeConsumers, { once: true });

        const enqueueItems = (items) => {
            let added = 0;
            for (const it of items) {
                if (!isValidArtwork(it)) continue;
                const key = String(it.id);
                if (!seenMap.has(key)) {
                    seenMap.set(key, it);
                    countQueue.push(it);
                    added++;
                }
            }
            if (added > 0) wakeConsumers();
        };

        const updateProgress = (force) => {
            if (!statusText || !statusText.isConnected) return;
            const now = Date.now();
            if (!force && now - lastUiUpdate < 120) return;
            lastUiUpdate = now;

            const totalKnown = countQueue.length;
            const pct = totalKnown > 0 ? Math.round((counted / totalKnown) * 100) : 0;
            const elapsed = (now - startTime) / 1000;
            const rate = counted / (elapsed || 0.1);
            const remainingSec = totalKnown > counted ? Math.max(0, Math.round((totalKnown - counted) / (rate || 1))) : 0;
            const timeText = remainingSec > 60 ? `~${Math.round(remainingSec / 60)} min remaining` : `~${remainingSec}s remaining`;

            const phaseText = !producersDone && totalSearchTasks > 0
                ? `Pages ${pagesFetched}/${pagesToScan}${runHof ? ` • 👑 HoF ${hofFetched}` : ''} • `
                : '';

            statusText.textContent = `📊 ${phaseText}Metrics: ${counted.toLocaleString()} / ${totalKnown.toLocaleString()} (${pct}%) • ${timeText}`;
        };

        // Seed pipeline with Page 1 immediately
        enqueueItems(firstPageData.items);
        updateProgress(true);

        // Producer pool (sliding window — no chunk head-of-line blocking)
        let searchTaskIdx = 0;
        async function searchWorker() {
            while (searchTaskIdx < searchTasks.length && !signal.aborted) {
                const task = searchTasks[searchTaskIdx++];
                const res = await fetchSearchPage(task.word, searchState, targetCategorySetting, task.page, signal, task.sMode);
                if (signal.aborted) break;
                if (task.isHof) {
                    hofFetched += res.items.length;
                } else {
                    pagesFetched++;
                }
                enqueueItems(res.items);
                updateProgress(false);
            }
        }

        // Consumer pool (populates likeCount & bookmarkCount concurrently while pages stream in)
        async function countWorker() {
            while (!signal.aborted) {
                if (queueIdx >= countQueue.length) {
                    if (producersDone) break;
                    await waitForWork();
                    continue;
                }
                const art = countQueue[queueIdx++];
                if (typeof art.likeCount === 'number' && typeof art.bookmarkCount === 'number') {
                    counted++;
                    updateProgress(false);
                    continue;
                }
                const counts = await fetchCountsForId(art.id, signal);
                art.likeCount = counts.likes;
                art.bookmarkCount = counts.bookmarks;
                counted++;
                updateProgress(false);
            }
        }

        const runProducers = async () => {
            if (totalSearchTasks > 0 && !signal.aborted) {
                const workers = Array.from(
                    { length: Math.min(SEARCH_CONCURRENCY, totalSearchTasks) },
                    () => searchWorker()
                );
                await Promise.all(workers);
            }
            producersDone = true;
            wakeConsumers();
        };

        const runConsumers = async () => {
            const workers = Array.from({ length: COUNT_CONCURRENCY }, () => countWorker());
            await Promise.all(workers);
        };

        await Promise.all([runProducers(), runConsumers()]);

        // Exit cleanly if superseded by a newer scan or SPA navigation
        if (scanId !== activeScanId || !wallContainer.isConnected) return;

        // Flush bounded cache snapshot once at end of scan
        flushCacheToStorage(true);

        // 4. STRICT SORT: Guaranteed descending order
        const unique = Array.from(seenMap.values());
        const sortKey = activeSortMetric === 'bookmarks' ? 'bookmarkCount' : 'likeCount';
        unique.sort((a, b) => (b[sortKey] || 0) - (a[sortKey] || 0));
        currentRankedArtworks = unique;

        // 5. Update Header with Interactive Filter Controls
        const headerEl = wallContainer.querySelector('#pixiv-wall-header');
        if (!headerEl) return;

        headerEl.innerHTML = `
            <div style="display: flex; align-items: center; gap: 14px; flex-wrap: wrap;">
                <div>
                    🏆 <b>Ranked:</b> <span id="pixiv-filter-count-label">${unique.length.toLocaleString()} works</span>${runHof ? ' <span style="color:#f39c12;font-size:11px;">(+Hall of Fame)</span>' : ''}
                </div>

                <!-- Metric Toggle (Likes vs Bookmarks) -->
                <div style="display: inline-flex; background: #1a1a1a; border: 1px solid #444; border-radius: 6px; padding: 2px;">
                    <button id="pixiv-toggle-likes" style="
                        background: ${activeSortMetric === 'likes' ? '#e74c3c' : 'transparent'};
                        color: #fff; border: none; padding: 4px 10px; border-radius: 4px;
                        cursor: pointer; font-size: 11px; font-weight: bold;
                    ">❤️ Likes</button>
                    <button id="pixiv-toggle-bookmarks" style="
                        background: ${activeSortMetric === 'bookmarks' ? '#f39c12' : 'transparent'};
                        color: #fff; border: none; padding: 4px 10px; border-radius: 4px;
                        cursor: pointer; font-size: 11px; font-weight: bold;
                    ">⭐ Bookmarks</button>
                </div>

                <!-- Threshold Filter Chips -->
                <div style="display: inline-flex; align-items: center; gap: 5px; font-size: 11px;">
                    <span style="color: #888;">Min:</span>
                    ${[0, 50, 100, 500, 1000, 5000].map(min => `
                        <button class="pixiv-min-chip" data-min="${min}" style="
                            background: ${minMetricFilter === min ? '#0096fa' : '#333'};
                            color: #fff; border: 1px solid #555; padding: 3px 8px;
                            border-radius: 4px; cursor: pointer; font-size: 11px; font-weight: 600;
                        ">
                            ${min === 0 ? 'All' : min.toLocaleString() + '+'}
                        </button>
                    `).join('')}
                </div>
            </div>

            <!-- Reset Button -->
            <button id="pixiv-restore-native-btn" style="
                background: #3a3a3a; color: #fff; border: 1px solid #555; padding: 5px 12px;
                border-radius: 6px; cursor: pointer; font-size: 12px; font-weight: 600;
            ">
                ↩️ Reset to Native
            </button>
        `;

        // Bind interactive events
        headerEl.querySelector('#pixiv-toggle-likes').onclick = () => {
            activeSortMetric = 'likes';
            storageSet('pixiv_rank_metric', 'likes');
            currentRankedArtworks.sort((a, b) => (b.likeCount || 0) - (a.likeCount || 0));
            headerEl.querySelector('#pixiv-toggle-likes').style.background = '#e74c3c';
            headerEl.querySelector('#pixiv-toggle-bookmarks').style.background = 'transparent';
            renderWallCards();
        };

        headerEl.querySelector('#pixiv-toggle-bookmarks').onclick = () => {
            activeSortMetric = 'bookmarks';
            storageSet('pixiv_rank_metric', 'bookmarks');
            currentRankedArtworks.sort((a, b) => (b.bookmarkCount || 0) - (a.bookmarkCount || 0));
            headerEl.querySelector('#pixiv-toggle-bookmarks').style.background = '#f39c12';
            headerEl.querySelector('#pixiv-toggle-likes').style.background = 'transparent';
            renderWallCards();
        };

        headerEl.querySelectorAll('.pixiv-min-chip').forEach(btn => {
            btn.onclick = function () {
                minMetricFilter = parseInt(this.dataset.min, 10) || 0;
                headerEl.querySelectorAll('.pixiv-min-chip').forEach(b => { b.style.background = '#333'; });
                this.style.background = '#0096fa';
                renderWallCards();
            };
        });

        headerEl.querySelector('#pixiv-restore-native-btn').onclick = () => {
            activeScanId++;
            if (abortController) {
                abortController.abort();
                abortController = null;
            }
            restoreNativeView();
        };

        renderWallCards();
        hideNativePagination();
    }

    // Inject Floating Quick-Control Pill
    function injectFloatingPill() {
        const searchState = getSearchState();
        const existingPill = document.getElementById(FLOAT_WIDGET_ID);
        if (!searchState.word) {
            if (existingPill) existingPill.remove();
            return;
        }
        if (existingPill) return;

        const pill = document.createElement('div');
        pill.id = FLOAT_WIDGET_ID;
        pill.style.cssText = `
            position: fixed; right: 20px; top: 160px; z-index: 999999;
            background: #1c1c1c; border: 1px solid #444; padding: 6px 12px;
            border-radius: 28px; box-shadow: 0 8px 24px rgba(0,0,0,0.5);
            display: flex; align-items: center; gap: 8px; font-family: sans-serif;
        `;

        // 1. Category Dropdown
        const catSelect = document.createElement('select');
        catSelect.style.cssText = `
            background: #2b2b2b; color: #fff; border: 1px solid #555;
            padding: 5px 8px; border-radius: 14px; font-size: 12px;
            font-weight: 600; cursor: pointer; outline: none;
        `;
        [
            { label: '🖼️ All', value: 'artworks' },
            { label: '🎨 Illust', value: 'illustrations' },
            { label: '📖 Manga', value: 'manga' }
        ].forEach(opt => {
            const o = document.createElement('option');
            o.value = opt.value;
            o.textContent = opt.label;
            if (opt.value === targetCategorySetting) o.selected = true;
            catSelect.appendChild(o);
        });
        catSelect.onchange = (e) => {
            e.stopPropagation();
            targetCategorySetting = catSelect.value;
            storageSet('pixiv_target_category', targetCategorySetting);
        };
        pill.appendChild(catSelect);

        // 2. Page Count Dropdown (supports updating saved custom page count cleanly)
        const pageSelect = document.createElement('select');
        pageSelect.style.cssText = `
            background: #2b2b2b; color: #fff; border: 1px solid #555;
            padding: 5px 8px; border-radius: 14px; font-size: 12px;
            font-weight: 600; cursor: pointer; outline: none;
        `;

        const syncPageOptions = () => {
            pageSelect.innerHTML = '';
            const baseOptions = [
                { label: '1 Page (60)', value: '1' },
                { label: '3 Pages (180)', value: '3' },
                { label: '5 Pages (300)', value: '5' },
                { label: '10 Pages (600)', value: '10' },
                { label: '25 Pages (1,500)', value: '25' },
                { label: '50 Pages (3,000)', value: '50' },
                { label: '100 Pages (6,000)', value: '100' }
            ];
            if (targetPagesSetting.startsWith('custom:')) {
                const n = parseInt(targetPagesSetting.split(':')[1], 10);
                if (!isNaN(n) && n > 0) {
                    baseOptions.push({ label: `Custom (${n} p)`, value: `custom:${n}` });
                }
            }
            baseOptions.push(
                { label: 'Custom Pages...', value: 'custom' },
                { label: 'All Pages (Full Tag)', value: 'all' }
            );

            for (const opt of baseOptions) {
                const o = document.createElement('option');
                o.value = opt.value;
                o.textContent = opt.label;
                if (String(opt.value) === String(targetPagesSetting)) o.selected = true;
                pageSelect.appendChild(o);
            }
        };
        syncPageOptions();

        pageSelect.onchange = (e) => {
            e.stopPropagation();
            if (pageSelect.value === 'custom') {
                const prevDefault = targetPagesSetting.startsWith('custom:')
                    ? targetPagesSetting.split(':')[1]
                    : '50';
                const userNum = prompt('Enter the number of pages you want to scan (each page is 60 works):', prevDefault);
                const parsed = parseInt(userNum, 10);
                if (userNum && !isNaN(parsed) && parsed > 0) {
                    targetPagesSetting = `custom:${parsed}`;
                    storageSet('pixiv_target_pages', targetPagesSetting);
                }
                syncPageOptions();
            } else {
                targetPagesSetting = pageSelect.value;
                storageSet('pixiv_target_pages', targetPagesSetting);
            }
        };
        pill.appendChild(pageSelect);

        // 3. Hall-of-Fame (users入り) Booster Toggle Button
        const hofToggle = document.createElement('button');
        hofToggle.id = 'pixiv-hof-toggle-btn';
        hofToggle.title = 'When active, also scans 10000users/5000users/1000users tiers to pull all-time greatest masterpieces into your results!';
        const updateHofButtonState = () => {
            hofToggle.innerHTML = enableHallOfFameBoost ? '👑 <b>+users入り: ON</b>' : '👑 <b>+users入り: OFF</b>';
            hofToggle.style.background = enableHallOfFameBoost ? 'linear-gradient(135deg, #e67e22, #d35400)' : '#333';
            hofToggle.style.color = enableHallOfFameBoost ? '#fff' : '#888';
            hofToggle.style.border = enableHallOfFameBoost ? '1px solid #e67e22' : '1px solid #555';
        };
        hofToggle.style.cssText = `
            border-radius: 14px; font-size: 11px; padding: 5px 9px; cursor: pointer; outline: none; transition: all 0.2s;
        `;
        updateHofButtonState();
        hofToggle.onclick = (e) => {
            e.stopPropagation();
            enableHallOfFameBoost = !enableHallOfFameBoost;
            storageSet('pixiv_hof_boost', String(enableHallOfFameBoost));
            updateHofButtonState();
        };
        pill.appendChild(hofToggle);

        // 4. Action Trigger Button
        const rankBtn = document.createElement('button');
        rankBtn.innerHTML = '🔥 <b>Rank</b>';
        rankBtn.style.cssText = `
            background: #0096fa; color: #fff; border: none; padding: 6px 14px;
            border-radius: 18px; font-size: 12px; font-weight: bold; cursor: pointer;
            display: flex; align-items: center; gap: 6px; transition: background 0.2s;
        `;
        rankBtn.onmouseover = () => { rankBtn.style.background = '#007cd6'; };
        rankBtn.onmouseout = () => { rankBtn.style.background = '#0096fa'; };
        rankBtn.onclick = startPopularityScan;
        pill.appendChild(rankBtn);

        document.body.appendChild(pill);
    }

    // Event-driven SPA Navigation Watcher (zero idle polling overhead)
    let lastUrl = location.href;
    function handleNavigation() {
        if (location.href !== lastUrl) {
            lastUrl = location.href;
            activeScanId++;
            if (abortController) {
                abortController.abort();
                abortController = null;
            }
            restoreNativeView();
            const pill = document.getElementById(FLOAT_WIDGET_ID);
            if (pill) pill.remove();
            injectFloatingPill();
            setTimeout(injectFloatingPill, 350);
        }
    }

    const origPushState = history.pushState;
    const origReplaceState = history.replaceState;
    history.pushState = function () {
        const res = origPushState.apply(this, arguments);
        handleNavigation();
        return res;
    };
    history.replaceState = function () {
        const res = origReplaceState.apply(this, arguments);
        handleNavigation();
        return res;
    };
    window.addEventListener('popstate', handleNavigation);

    injectFloatingPill();
    setTimeout(injectFloatingPill, 600);
})();
