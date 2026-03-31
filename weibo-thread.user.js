// ==UserScript==
// @name         Weibo Thread
// @namespace    https://github.com/jimall/weibo-thread
// @version      0.3.0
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

  // Cache: mid -> author replies (avoid duplicate API calls)
  const commentCache = new Map();
  // Cache: all fetched weibos by mid
  const weiboCache = new Map();
  // Track which API pages we've fetched
  let fetchedPages = 0;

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

  async function fetchWeibos(uid, page = 1) {
    const resp = await fetch(
      `/ajax/statuses/mymblog?uid=${uid}&page=${page}&feature=0`,
      { credentials: 'include' }
    );
    if (!resp.ok) return [];
    const data = await resp.json();
    return data?.data?.list || [];
  }

  async function fetchComments(mid) {
    if (commentCache.has(mid)) return commentCache.get(mid);
    const resp = await fetch(
      `/ajax/statuses/buildComments?is_reload=1&id=${mid}&is_show_bulletin=2&is_mix=0&count=20&flow=1`,
      { credentials: 'include' }
    );
    if (!resp.ok) {
      commentCache.set(mid, []);
      return [];
    }
    const data = await resp.json();
    const comments = data?.data || [];
    commentCache.set(mid, comments);
    return comments;
  }

  function formatTime(dateStr) {
    const d = new Date(dateStr);
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const hours = String(d.getHours()).padStart(2, '0');
    const minutes = String(d.getMinutes()).padStart(2, '0');
    return `${month}-${day} ${hours}:${minutes}`;
  }

  // Match DOM articles with API data by time title
  function tagUnprocessedArticles() {
    const articles = document.querySelectorAll(
      `article[class*="_wrap_m3n8j"]:not([data-mid])`
    );
    if (!articles.length) return;

    // Build a lookup from time title -> weibo (only unmatched ones)
    const matchedMids = new Set();
    document.querySelectorAll('article[data-mid]').forEach(el => {
      matchedMids.add(el.getAttribute('data-mid'));
    });

    const weiboByTime = new Map();
    for (const [mid, w] of weiboCache) {
      if (matchedMids.has(mid)) continue;
      const d = new Date(w.created_at);
      const titleTime = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      weiboByTime.set(titleTime, w);
    }

    for (const article of articles) {
      const timeLink = article.querySelector('a[class*="_time_1tpft"], a[class*="_time_1t79r"]');
      if (!timeLink) continue;
      const title = timeLink.getAttribute('title');
      if (title && weiboByTime.has(title)) {
        article.setAttribute('data-mid', weiboByTime.get(title).mid);
        weiboByTime.delete(title);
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
    article.setAttribute(PROCESSED_ATTR, 'true');

    const mid = article.getAttribute('data-mid');
    if (!mid) return;

    const weibo = weiboCache.get(mid);
    if (!weibo || weibo.comments_count === 0) return;

    const loadingEl = showLoading(article);

    const comments = await fetchComments(mid);
    const authorReplies = comments.filter(c => c.is_mblog_author === true);

    loadingEl.remove();
    if (authorReplies.length === 0) return;

    authorReplies.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

    const authorAvatar = weibo.user.avatar_large || weibo.user.profile_image_url || '';

    const nickEl = article.querySelector('[class*="_nick_ygi5b"]');
    if (nickEl && !nickEl.querySelector('.wt-thread-badge')) {
      const badge = document.createElement('span');
      badge.className = 'wt-thread-badge';
      badge.textContent = `Thread +${authorReplies.length}`;
      nickEl.appendChild(badge);
    }

    const repliesEl = buildThreadReplies(authorReplies, authorAvatar);
    const feedContent = article.querySelector('.wbpro-feed-content');
    if (feedContent) {
      feedContent.after(repliesEl);
    } else {
      article.appendChild(repliesEl);
    }
  }

  // Ensure we have enough API pages fetched to cover visible articles
  async function ensureWeibosFetched(uid) {
    const untagged = document.querySelectorAll(
      `article[class*="_wrap_m3n8j"]:not([data-mid])`
    );
    if (untagged.length === 0) return;

    // Fetch more pages if there are untagged articles
    let newData = true;
    while (newData && fetchedPages < 20) {
      fetchedPages++;
      const weibos = await fetchWeibos(uid, fetchedPages);
      if (!weibos.length) break;

      newData = false;
      for (const w of weibos) {
        if (!weiboCache.has(w.mid)) {
          weiboCache.set(w.mid, w);
          newData = true;
        }
      }

      tagUnprocessedArticles();

      // Check if all articles are now tagged
      const stillUntagged = document.querySelectorAll(
        `article[class*="_wrap_m3n8j"]:not([data-mid])`
      );
      if (stillUntagged.length === 0) break;
    }
  }

  async function processNewArticles() {
    const uid = getUidFromURL();
    if (!uid) return;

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
    const BATCH_SIZE = 3;
    const list = Array.from(articles);
    for (let i = 0; i < list.length; i += BATCH_SIZE) {
      const batch = list.slice(i, i + BATCH_SIZE);
      await Promise.all(batch.map(a => processArticle(a)));
      if (i + BATCH_SIZE < list.length) {
        await new Promise(r => setTimeout(r, 500));
      }
    }
  }

  let processing = false;
  async function scheduleProcess() {
    if (processing) return;
    processing = true;
    try {
      await processNewArticles();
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

    const observer = new MutationObserver((mutations, obs) => {
      const articles = document.querySelectorAll('article[class*="_wrap_m3n8j"]');
      if (articles.length >= 1) {
        obs.disconnect();
        setTimeout(scheduleProcess, 1000);

        // Watch for new articles from infinite scroll
        let scrollTimer = null;
        const scrollObserver = new MutationObserver(() => {
          clearTimeout(scrollTimer);
          scrollTimer = setTimeout(scheduleProcess, 1500);
        });
        scrollObserver.observe(document.body, { childList: true, subtree: true });
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });

    watchThemeChange();
  }

  waitForFeed();
})();
