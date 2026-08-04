// ==UserScript==
// @name         Weibo Thread
// @namespace    https://github.com/jimall/weibo-thread
// @version      0.4.0
// @description  Display author self-replies as Twitter-like threads on Weibo profile pages
// @author       You
// @match        https://weibo.com/u/*
// @match        https://www.weibo.com/u/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const STYLE_ID = 'weibo-thread-style';
  const PROCESSED_ATTR = 'data-thread-processed';
  const REQUEST_TIMEOUT = 8000;
  const MAX_RETRIES = 2;
  const MAX_WEIBO_PAGES_PER_PASS = 2;

  // Cache: mid -> author replies (avoid duplicate API calls)
  const commentCache = new Map();
  // Avoid retry loops caused by our own loading DOM mutations.
  const commentRetryAfter = new Map();
  // Cache: all fetched weibos by mid
  const weiboCache = new Map();
  // Track which API pages we've fetched
  let fetchedPages = 0;
  let lastFetchedArticleCount = 0;
  let activeUid = null;

  function isDarkMode() {
    const bg = getComputedStyle(document.body).backgroundColor;
    const match = bg.match(/\d+/g);
    if (!match) return false;
    const [r, g, b] = match.map(Number);
    return (r + g + b) / 3 < 128;
  }

  function injectStyles() {
    const existing = document.getElementById(STYLE_ID);
    if (existing) existing.remove();
    const dark = isDarkMode();
    const textColor = dark ? 'rgb(191, 191, 191)' : 'rgb(51, 51, 51)';
    const textSecondary = dark ? 'rgb(130, 130, 130)' : 'rgb(153, 153, 153)';
    const borderColor = dark ? 'rgb(60, 60, 60)' : 'rgb(207, 217, 222)';
    const borderSubtle = dark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.05)';
    const bgToggle = dark ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.02)';
    const bgToggleHover = dark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.05)';

    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      .wt-thread-replies {
        border-left: 2px solid ${borderColor};
        margin-left: 1.625rem;
        padding-left: 12px;
        padding-bottom: 4px;
        background: transparent;
      }
      .wt-thread-reply {
        display: flex;
        gap: 10px;
        padding: 10px 12px;
        position: relative;
      }
      .wt-thread-reply:not(:last-child) {
        border-bottom: 1px dashed ${borderSubtle};
      }
      .wt-thread-reply-avatar {
        width: 24px;
        height: 24px;
        border-radius: 50%;
        flex-shrink: 0;
      }
      .wt-thread-reply-body {
        flex: 1;
        min-width: 0;
      }
      .wt-thread-reply-text {
        font-size: 14px;
        line-height: 1.6;
        color: ${textColor};
        word-break: break-word;
      }
      .wt-thread-reply-time {
        font-size: 12px;
        color: ${textSecondary};
        margin-top: 4px;
      }
      .wt-thread-badge {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 2px 8px;
        margin-left: 8px;
        background: linear-gradient(135deg, #ff8c00, #ff6200);
        color: #fff;
        font-size: 11px;
        font-weight: 600;
        border-radius: 10px;
        line-height: 1.4;
        vertical-align: middle;
      }
      .wt-thread-toggle {
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 8px 16px;
        margin: 0;
        background: ${bgToggle};
        border: none;
        border-top: 1px dashed ${borderSubtle};
        color: #ff6200;
        font-size: 13px;
        cursor: pointer;
        width: 100%;
        box-sizing: border-box;
        transition: background 0.15s;
      }
      .wt-thread-toggle:hover {
        background: ${bgToggleHover};
      }
      .wt-thread-replies.wt-collapsed .wt-thread-reply:not(:first-child) {
        display: none;
      }
      /* Loading spinner */
      .wt-thread-loading {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 10px 16px;
        margin-left: 1.625rem;
        border-left: 2px solid ${borderColor};
        color: ${textSecondary};
        font-size: 13px;
      }
      .wt-thread-loading .wt-spinner {
        width: 14px;
        height: 14px;
        border: 2px solid rgba(255, 98, 0, 0.2);
        border-top-color: #ff6200;
        border-radius: 50%;
        animation: wt-spin 0.6s linear infinite;
      }
      @keyframes wt-spin {
        to { transform: rotate(360deg); }
      }
    `;
    document.head.appendChild(style);
  }

  function getUidFromURL() {
    const match = location.pathname.match(/\/u\/(\d+)/);
    return match ? match[1] : null;
  }

  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

  async function fetchJson(url) {
    let lastError;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
      try {
        const resp = await fetch(url, {
          credentials: 'include',
          signal: controller.signal
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return await resp.json();
      } catch (error) {
        lastError = error;
        if (attempt < MAX_RETRIES) await delay(300 * (2 ** attempt));
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError;
  }

  async function fetchWeibos(uid, page = 1) {
    const data = await fetchJson(
      `/ajax/statuses/mymblog?uid=${encodeURIComponent(uid)}&page=${page}&feature=0`
    );
    return data?.data?.list || [];
  }

  async function fetchComments(mid) {
    if (commentCache.has(mid)) return commentCache.get(mid);
    const comments = [];
    let maxId = null;
    let maxIdType = null;

    // Return after the first page in the common case. Only look deeper when the
    // first 20 comments contain no author reply (which previously looked broken).
    for (let page = 0; page < 3; page++) {
      const params = new URLSearchParams({
        is_reload: '1',
        id: mid,
        is_show_bulletin: '2',
        is_mix: '0',
        count: '20',
        flow: '1'
      });
      if (maxId !== null) params.set('max_id', maxId);
      if (maxIdType !== null) params.set('max_id_type', maxIdType);

      const data = await fetchJson(`/ajax/statuses/buildComments?${params}`);
      comments.push(...(data?.data || []));
      if (comments.some(isAuthorComment)) break;

      const nextMaxId = data?.max_id;
      if (nextMaxId === undefined || nextMaxId === null || Number(nextMaxId) === 0) break;
      maxId = String(nextMaxId);
      maxIdType = data?.max_id_type === undefined ? null : String(data.max_id_type);
    }
    commentCache.set(mid, comments);
    return comments;
  }

  function isAuthorComment(comment) {
    return comment?.is_mblog_author === true ||
      comment?.is_mblog_author === 1 ||
      comment?.is_mblog_author === '1';
  }

  function formatTime(dateStr) {
    const d = new Date(dateStr);
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const hours = String(d.getHours()).padStart(2, '0');
    const minutes = String(d.getMinutes()).padStart(2, '0');
    return `${month}-${day} ${hours}:${minutes}`;
  }

  function findTimeLink(article) {
    const classMatched = article.querySelector('a[class*="_time_"][title]');
    if (classMatched) return classMatched;
    return Array.from(article.querySelectorAll('a[title][href]')).find(link =>
      /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(link.getAttribute('title') || '')
    ) || null;
  }

  function getFeedArticles() {
    return Array.from(document.querySelectorAll('article')).filter(findTimeLink);
  }

  function getWeiboAliases(weibo) {
    return [weibo.mid, weibo.idstr, weibo.id, weibo.mblogid]
      .filter(value => value !== undefined && value !== null)
      .map(String);
  }

  function getCachedWeibo(identifier) {
    const key = String(identifier);
    return weiboCache.get(key) ||
      Array.from(weiboCache.values()).find(weibo => getWeiboAliases(weibo).includes(key));
  }

  // Prefer the status id in the link; fall back to the displayed minute.
  function tagUnprocessedArticles() {
    const articles = getFeedArticles().filter(article => !article.hasAttribute('data-mid'));
    if (!articles.length) return;

    // Build a lookup from time title -> weibo (only unmatched ones)
    const matchedMids = new Set();
    document.querySelectorAll('article[data-mid]').forEach(el => {
      matchedMids.add(el.getAttribute('data-mid'));
    });
    const usedMids = new Set(matchedMids);

    const weiboByAlias = new Map();
    const weibosByTime = new Map();
    for (const [mid, w] of weiboCache) {
      if (matchedMids.has(mid)) continue;
      for (const alias of getWeiboAliases(w)) weiboByAlias.set(alias, w);
      const d = new Date(w.created_at);
      const titleTime = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      if (!weibosByTime.has(titleTime)) weibosByTime.set(titleTime, []);
      weibosByTime.get(titleTime).push(w);
    }

    for (const article of articles) {
      const timeLink = findTimeLink(article);
      if (!timeLink) continue;
      const pathParts = new URL(timeLink.href, location.href).pathname.split('/').filter(Boolean);
      const statusId = pathParts.at(-1);
      const title = timeLink.getAttribute('title');
      const timeMatches = title ? weibosByTime.get(title) : null;
      let weibo = weiboByAlias.get(statusId);
      while (!weibo && timeMatches?.length) {
        const candidate = timeMatches.shift();
        const candidateMid = String(candidate.mid ?? candidate.idstr ?? candidate.id);
        if (!usedMids.has(candidateMid)) weibo = candidate;
      }
      if (weibo) {
        const mid = String(weibo.mid ?? weibo.idstr ?? weibo.id);
        article.setAttribute('data-mid', mid);
        usedMids.add(mid);
        for (const alias of getWeiboAliases(weibo)) weiboByAlias.delete(alias);
      }
    }
  }

  function buildThreadReplies(authorReplies, authorAvatar) {
    const container = document.createElement('div');
    container.className = 'wt-thread-replies';

    for (const comment of authorReplies) {
      const reply = document.createElement('div');
      reply.className = 'wt-thread-reply';

      const avatar = document.createElement('img');
      avatar.className = 'wt-thread-reply-avatar';
      avatar.src = authorAvatar;

      const body = document.createElement('div');
      body.className = 'wt-thread-reply-body';

      const text = document.createElement('div');
      text.className = 'wt-thread-reply-text';
      text.innerHTML = comment.text;

      const time = document.createElement('div');
      time.className = 'wt-thread-reply-time';
      time.textContent = formatTime(comment.created_at);

      body.appendChild(text);
      body.appendChild(time);
      reply.appendChild(avatar);
      reply.appendChild(body);
      container.appendChild(reply);
    }

    if (authorReplies.length > 2) {
      container.classList.add('wt-collapsed');
      const toggle = document.createElement('button');
      toggle.className = 'wt-thread-toggle';
      toggle.textContent = `Show ${authorReplies.length - 1} more replies in thread`;
      toggle.addEventListener('click', () => {
        const isCollapsed = container.classList.toggle('wt-collapsed');
        toggle.textContent = isCollapsed
          ? `Show ${authorReplies.length - 1} more replies in thread`
          : 'Hide thread replies';
      });
      container.appendChild(toggle);
    }

    return container;
  }

  function showLoading(article) {
    const loading = document.createElement('div');
    loading.className = 'wt-thread-loading';
    loading.innerHTML = '<div class="wt-spinner"></div><span>Loading thread...</span>';
    const feedContent = article.querySelector('.wbpro-feed-content');
    if (feedContent) {
      feedContent.after(loading);
    } else {
      article.appendChild(loading);
    }
    return loading;
  }

  async function processArticle(article) {
    if (article.getAttribute(PROCESSED_ATTR)) return;

    const articleId = article.getAttribute('data-mid');
    if (!articleId) return;

    const weibo = getCachedWeibo(articleId);
    if (!weibo) return;
    if (Number(weibo.comments_count) === 0) {
      article.setAttribute(PROCESSED_ATTR, 'true');
      return;
    }
    const mid = String(weibo.mid ?? weibo.idstr ?? weibo.id);
    if ((commentRetryAfter.get(mid) || 0) > Date.now()) return;

    article.setAttribute(PROCESSED_ATTR, 'loading');
    const loadingEl = showLoading(article);
    try {
      const comments = await fetchComments(mid);
      commentRetryAfter.delete(mid);
      const authorReplies = comments.filter(isAuthorComment);
      article.setAttribute(PROCESSED_ATTR, 'true');
      if (authorReplies.length === 0) return;

      authorReplies.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

      const authorAvatar = weibo.user?.avatar_large || weibo.user?.profile_image_url || '';
      const nickEl = article.querySelector('[class*="_nick_"]');
      if (nickEl && !nickEl.querySelector('.wt-thread-badge')) {
        const badge = document.createElement('span');
        badge.className = 'wt-thread-badge';
        badge.textContent = `Thread +${authorReplies.length}`;
        nickEl.appendChild(badge);
      }

      article.querySelector('.wt-thread-replies')?.remove();
      const repliesEl = buildThreadReplies(authorReplies, authorAvatar);
      const feedContent = article.querySelector('.wbpro-feed-content');
      if (feedContent) {
        feedContent.after(repliesEl);
      } else {
        article.appendChild(repliesEl);
      }
    } catch (error) {
      // A transient timeout must not permanently mark the article as processed.
      article.removeAttribute(PROCESSED_ATTR);
      commentRetryAfter.set(mid, Date.now() + 30000);
      console.warn('[Weibo Thread] Failed to load comments', mid, error);
    } finally {
      loadingEl.remove();
    }
  }

  // Ensure we have enough API pages fetched to cover visible articles
  async function ensureWeibosFetched(uid) {
    const articles = getFeedArticles();
    const untagged = articles.filter(article => !article.hasAttribute('data-mid'));
    if (untagged.length === 0 && weiboCache.size > 0) return;
    if (fetchedPages > 0 && articles.length <= lastFetchedArticleCount) return;

    // A permanently unmatched item (for example an ad) must not block comments
    // behind 20 serial profile requests. Fetch only enough data for this render.
    let pagesThisPass = 0;
    while (pagesThisPass < MAX_WEIBO_PAGES_PER_PASS) {
      const nextPage = fetchedPages + 1;
      const weibos = await fetchWeibos(uid, nextPage);
      if (!weibos.length) break;

      fetchedPages = nextPage;
      pagesThisPass++;
      for (const w of weibos) {
        const mid = String(w.mid ?? w.idstr ?? w.id);
        weiboCache.set(mid, w);
      }

      tagUnprocessedArticles();
      const stillUntagged = getFeedArticles().some(article => !article.hasAttribute('data-mid'));
      if (!stillUntagged || weiboCache.size >= articles.length) break;
    }
    lastFetchedArticleCount = articles.length;
  }

  async function processNewArticles() {
    const uid = getUidFromURL();
    if (!uid) return;
    if (uid !== activeUid) {
      const isProfileNavigation = activeUid !== null;
      activeUid = uid;
      fetchedPages = 0;
      lastFetchedArticleCount = 0;
      weiboCache.clear();
      if (isProfileNavigation) {
        document.querySelectorAll(`article[${PROCESSED_ATTR}]`).forEach(article => {
          article.removeAttribute('data-mid');
          article.removeAttribute(PROCESSED_ATTR);
          article.querySelector('.wt-thread-replies')?.remove();
          article.querySelector('.wt-thread-badge')?.remove();
        });
      }
    }

    // Fetch more API data if needed
    await ensureWeibosFetched(uid);

    // Tag any untagged articles
    tagUnprocessedArticles();

    // Find unprocessed articles that have data-mid
    const articles = document.querySelectorAll(
      `article[data-mid]:not([${PROCESSED_ATTR}])`
    );
    if (!articles.length) return;

    // Process in batches
    const BATCH_SIZE = 5;
    const list = Array.from(articles);
    for (let i = 0; i < list.length; i += BATCH_SIZE) {
      const batch = list.slice(i, i + BATCH_SIZE);
      await Promise.allSettled(batch.map(a => processArticle(a)));
    }
  }

  let processing = false;
  let processQueued = false;
  async function scheduleProcess() {
    if (processing) {
      processQueued = true;
      return;
    }
    processing = true;
    try {
      do {
        processQueued = false;
        await processNewArticles();
      } while (processQueued);
    } catch (error) {
      console.warn('[Weibo Thread] Processing failed', error);
    } finally {
      processing = false;
    }
  }

  function watchThemeChange() {
    let lastDark = isDarkMode();
    setInterval(() => {
      const nowDark = isDarkMode();
      if (nowDark !== lastDark) {
        lastDark = nowDark;
        injectStyles();
      }
    }, 1000);
  }

  function waitForFeed() {
    injectStyles();

    let started = false;
    const startProcessing = () => {
      if (started || getFeedArticles().length === 0) return;
      started = true;
      observer.disconnect();
      setTimeout(scheduleProcess, 100);

      // Watch for new articles from infinite scroll and SPA navigation.
      let scrollTimer = null;
      const scrollObserver = new MutationObserver(() => {
        clearTimeout(scrollTimer);
        scrollTimer = setTimeout(scheduleProcess, 300);
      });
      scrollObserver.observe(document.body, { childList: true, subtree: true });
    };
    const observer = new MutationObserver(startProcessing);
    observer.observe(document.body, { childList: true, subtree: true });
    startProcessing();

    watchThemeChange();
  }

  waitForFeed();
})();
