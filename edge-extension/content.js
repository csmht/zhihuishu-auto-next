(function () {
  'use strict';

  const CHANNEL = 'zhs-auto-next-bridge-v1';

  const DEFAULT_SETTINGS = {
    enabled: true, // 打开学习页面时是否自动开始检测
    intervalSec: 5, // DOM 与播放器状态检测周期（秒）
    endConfirmDelaySec: 5, // 视频播满 videoEndTime 后缓冲等待几秒再查后端（让最终心跳落库）
    maxReplayAttempts: 3, // 播满但后端仍未完成时，最多自动重播兜底次数（0 表示关闭重播）
    autoNextKnowledgePoint: true, // 当前知识点全部完成后，自动进入下一个知识点
    skipCompletedResources: false, // false: 按顺序进入下一个；true: 直接跳到下一个未完成
    onlyRequiredResources: true, // 仅学习必学资源，跳过选学资源
    skipOtherTagResources: true, // 跳过带有「其它/其他」标签或会新开页面的外链资源
    showPanel: true, // 是否显示页面左下角状态浮窗
  };

  if (window.__zhsAutoNext && typeof window.__zhsAutoNext.destroy === 'function') {
    window.__zhsAutoNext.destroy();
  }

  let settings = { ...DEFAULT_SETTINGS };

  const state = {
    running: false,
    timerId: null,
    tickCount: 0,
    backendQuerying: false,
    backendQueryCount: 0,
    lastBackendResult: '待播满后确认',
    lastCheckTime: '',
    currentTitle: '-',
    currentStatus: '-',
    currentProgress: '-',
    videoHint: '',
    videoEndTimeSec: 0,
    videoEndTimeSource: '',
    resourcesTimeSec: 0,
    videoProgressPct: null,
    videoFullSince: 0,
    replayCount: 0,
    lastAction: '初始化就绪',
    collapsed: false,
    switchingKp: false,
    emptyCardsStreak: 0,
    activeCardKey: '',
    activeCardEnteredAt: 0,
    baselineFinishedCount: null,
    history: [],
  };

  const hasChromeStorage =
    typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;
  const hasChromeRuntime =
    typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage;

  let bridgeSeq = 0;
  const pendingBridgeRequests = new Map();

  function handleBridgeMessage(event) {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.channel !== CHANNEL || msg.direction !== 'to-content') return;
    const pending = pendingBridgeRequests.get(msg.requestId);
    if (!pending) return;
    pendingBridgeRequests.delete(msg.requestId);
    clearTimeout(pending.timeoutId);
    pending.resolve(msg.result);
  }

  window.addEventListener('message', handleBridgeMessage);

  function sendToPageHook(type, payload, timeoutMs = 8000) {
    return new Promise((resolve) => {
      bridgeSeq += 1;
      const requestId = `req_${Date.now()}_${bridgeSeq}`;
      const timeoutId = setTimeout(() => {
        pendingBridgeRequests.delete(requestId);
        resolve({ ok: false, completed: false, reason: '页面桥接超时（请刷新页面后重试）' });
      }, timeoutMs);

      pendingBridgeRequests.set(requestId, { resolve, timeoutId });
      window.postMessage(
        {
          channel: CHANNEL,
          direction: 'to-page',
          requestId,
          type,
          payload,
        },
        '*'
      );
    });
  }

  function nowTimeStr() {
    return new Date().toTimeString().slice(0, 8);
  }

  function clampNumber(val, min, max, fallback) {
    const num = Number(val);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.round(num)));
  }

  function formatSec(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '00:00';
    const s = Math.floor(sec);
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function parseTimeStrToSec(str) {
    if (!str) return 0;
    const parts = String(str)
      .trim()
      .split(':')
      .map((p) => Number(p));
    if (parts.length === 2 && parts.every((n) => Number.isFinite(n) && n >= 0)) {
      return parts[0] * 60 + parts[1];
    }
    if (parts.length === 3 && parts.every((n) => Number.isFinite(n) && n >= 0)) {
      return parts[0] * 3600 + parts[1] * 60 + parts[2];
    }
    return 0;
  }

  function log(msg) {
    const ts = nowTimeStr();
    const line = `[${ts}] ${msg}`;
    state.lastAction = msg;
    state.history.push(line);
    if (state.history.length > 30) state.history.shift();
    console.log(`[ZHS-AutoNext] ${line}`);
    renderPanel();
  }

  function isElementVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function hasBlockingDialog() {
    const dialogs = document.querySelectorAll('.el-dialog, .el-message-box');
    for (const dlg of dialogs) {
      if (isElementVisible(dlg)) return true;
    }
    return false;
  }

  const SKIP_TAG_EXACT_SET = new Set([
    '其它',
    '其他',
    '外链',
    '网页',
    '链接',
    '外部链接',
    '网页链接',
    '网站',
  ]);

  const OPTIONAL_TAG_EXACT_SET = new Set(['选学', '选修', '选学资源', '选修资源', '拓展资源']);

  function getAllResourceCards() {
    return Array.from(
      document.querySelectorAll('.resources-list .basic-info-video-card-container')
    );
  }

  function isOptionalHeadingText(text) {
    const t = String(text || '').replace(/\s+/g, '');
    if (!t || t.length > 16) return false;
    return /^(选学资源|选修资源|拓展资源|选学|选修)/.test(t);
  }

  function isRequiredHeadingText(text) {
    const t = String(text || '').replace(/\s+/g, '');
    if (!t || t.length > 16) return false;
    return /^(必学资源|必修资源|必学|必修)/.test(t);
  }

  function isCardInOptionalSection(card) {
    if (!card) return false;

    // 1. 精准匹配智慧树真实结构：.resources-section > .resources-detail-title（「必学资源」/「选学资源」）
    const section = card.closest?.('.resources-section');
    if (section) {
      const titleEl = section.querySelector('.resources-detail-title');
      if (titleEl) {
        const titleText = (titleEl.textContent || '').replace(/\s+/g, '').trim();
        if (isOptionalHeadingText(titleText)) return true;
        if (isRequiredHeadingText(titleText)) return false;
      }
    }

    // 2. 检查卡片自身（标题和完成角标之外）是否带有「选学/选修」标签
    const innerEls = card.querySelectorAll('span, div, p, em, i, a, label');
    for (const el of innerEls) {
      if (
        el.closest?.('.video-title') ||
        el.closest?.('.finished-icon') ||
        el.closest?.('.page-num')
      ) {
        continue;
      }
      if (el.children && el.children.length > 0) continue;
      const txt = (el.textContent || '').replace(/\s+/g, '').trim();
      if (OPTIONAL_TAG_EXACT_SET.has(txt)) return true;
    }

    // 3. 兜底：在 .resources-detail-container（而非 .resources-list-box）内找卡片之前的最近分组标题
    const scope =
      card.closest?.('.resources-detail-container') ||
      document.querySelector('.resources-detail-container') ||
      document.body;
    if (!scope || typeof scope.querySelectorAll !== 'function') return false;

    const headingCandidates = scope.querySelectorAll(
      '.resources-detail-title, h1, h2, h3, h4, h5, h6, p, div, span'
    );
    let nearestHeadingType = '';

    for (const el of headingCandidates) {
      if (el === card || (typeof el.contains === 'function' && el.contains(card))) continue;
      if (typeof card.contains === 'function' && card.contains(el)) continue;
      if (el.children && el.children.length > 1) continue;
      const txt = (el.textContent || '').replace(/\s+/g, '').trim();
      if (!txt || txt.length > 16) continue;

      const isOpt = isOptionalHeadingText(txt);
      const isReq = isRequiredHeadingText(txt);
      if (!isOpt && !isReq) continue;

      if (typeof el.compareDocumentPosition === 'function') {
        const rel = el.compareDocumentPosition(card);
        if (rel & Node.DOCUMENT_POSITION_FOLLOWING) {
          nearestHeadingType = isOpt ? 'optional' : 'required';
        }
      }
    }

    return nearestHeadingType === 'optional';
  }

  function getOtherOrExternalTagReason(card) {
    if (!card) return '';
    if (card.querySelector('a[target="_blank"]')) {
      return '外链(新开页面)';
    }
    const innerEls = card.querySelectorAll('span, div, p, em, i, a, label, img');
    for (const el of innerEls) {
      if (
        el.closest?.('.video-title') ||
        el.closest?.('.finished-icon') ||
        el.closest?.('.page-num')
      ) {
        continue;
      }
      if (el.tagName === 'IMG') {
        const alt = (el.getAttribute?.('alt') || '').replace(/\s+/g, '').trim();
        const titleAttr = (el.getAttribute?.('title') || '').replace(/\s+/g, '').trim();
        if (SKIP_TAG_EXACT_SET.has(alt)) return `「${alt}」标签`;
        if (SKIP_TAG_EXACT_SET.has(titleAttr)) return `「${titleAttr}」标签`;
        continue;
      }
      if (el.children && el.children.length > 0) continue;
      const txt = (el.textContent || '').replace(/\s+/g, '').trim();
      if (SKIP_TAG_EXACT_SET.has(txt)) {
        return `「${txt}」标签`;
      }
    }
    return '';
  }

  function getCardSkipReason(card) {
    if (settings.onlyRequiredResources && isCardInOptionalSection(card)) {
      return '选学资源';
    }
    if (settings.skipOtherTagResources) {
      const otherReason = getOtherOrExternalTagReason(card);
      if (otherReason) return otherReason;
    }
    return '';
  }

  function getResourceCards() {
    return getAllResourceCards().filter((card) => !getCardSkipReason(card));
  }

  function getCardTitle(card) {
    return card?.querySelector('.video-title')?.textContent?.trim() || '未知资源';
  }

  function getCardStatus(card) {
    const badge = card?.querySelector('.finished-icon');
    const text = badge ? badge.textContent.replace(/\s+/g, '').trim() : '';
    const completed = text.includes('已完成') || text === '100%';
    return {
      completed,
      label: text || '未开始',
    };
  }

  function getActiveKnowledgeInfo() {
    const activeKp = document.querySelector(
      '.section-item-collapse .section-item-collapse-info.active'
    );
    const name = activeKp?.querySelector('.title-text')?.textContent?.trim() || '';
    const progressText = activeKp?.querySelector('.progress-text')?.textContent?.trim() || '';
    const match = progressText.match(/(\d+)\s*\/\s*(\d+)/);
    return {
      name,
      domSidebarFinished: match ? Number(match[1]) : null,
      domSidebarTotal: match ? Number(match[2]) : null,
    };
  }

  // 从页面「相关知识点讲解片段：00:00:19 - 00:12:01」文本中兜底提取结束时间
  function parseDomSegmentEndSec() {
    const text = document.body?.innerText || '';
    const m = text.match(
      /相关知识点讲解片段[：:]\s*\d{1,2}:\d{2}(?::\d{2})?\s*[-~—]\s*(\d{1,2}:\d{2}(?::\d{2})?)/
    );
    return m ? parseTimeStrToSec(m[1]) : 0;
  }

  function getCardDurationSec(card) {
    const text = card?.querySelector('.video-info .page-num')?.textContent?.trim() || '';
    if (!text.includes(':')) return 0;
    return parseTimeStrToSec(text);
  }

  function findVisibleVideo() {
    const videos = Array.from(document.querySelectorAll('video'));
    for (const v of videos) {
      if (isElementVisible(v)) return v;
    }
    return videos[0] || null;
  }

  function evaluateVideoProgress(video, activeCard) {
    if (!video) {
      return {
        hasVideo: false,
        isFull: false,
        currentTime: 0,
        targetEndSec: 0,
        progressPct: null,
        hint: '',
      };
    }

    const cur = Number(video.currentTime);
    const dur = Number(video.duration);
    const validCur = Number.isFinite(cur) && cur >= 0 ? cur : 0;
    const validDur = Number.isFinite(dur) && dur > 0 ? dur : 0;

    // 收集所有可用的正数时间候选，取最小的那个作为播满标准时间
    const candidates = [];
    if (state.videoEndTimeSec > 0) {
      candidates.push({
        sec: state.videoEndTimeSec,
        source: state.videoEndTimeSource || 'videoEndTime',
      });
    }
    const domSegEnd = parseDomSegmentEndSec();
    if (domSegEnd > 0) {
      candidates.push({ sec: domSegEnd, source: '讲解片段结束时间' });
    }
    if (state.resourcesTimeSec > 0) {
      candidates.push({ sec: state.resourcesTimeSec, source: 'resourcesTime' });
    }
    const cardDur = getCardDurationSec(activeCard);
    if (cardDur > 0) {
      candidates.push({ sec: cardDur, source: '卡片时长' });
    }
    if (validDur > 0) {
      candidates.push({ sec: validDur, source: 'video.duration' });
    }

    let targetEndSec = 0;
    let source = '';
    if (candidates.length > 0) {
      const minCandidate = candidates.reduce((min, item) => (item.sec < min.sec ? item : min));
      targetEndSec = minCandidate.sec;
      source = minCandidate.source;
    }

    const progressPct =
      targetEndSec > 0 ? Math.min(100, Math.round((validCur / targetEndSec) * 100)) : null;

    const isFull = Boolean(
      video.ended ||
        (targetEndSec > 0 && validCur >= Math.max(0, targetEndSec - 1.5))
    );

    const statusWord = isFull ? '已播满' : video.paused ? '已暂停' : '播放中';
    const timePart =
      targetEndSec > 0
        ? ` ${formatSec(validCur)}/${formatSec(targetEndSec)} (${progressPct}%)`
        : '';
    const sourceTag = source ? ` [${source}]` : '';

    return {
      hasVideo: true,
      isFull,
      paused: Boolean(video.paused),
      ended: Boolean(video.ended),
      currentTime: validCur,
      targetEndSec,
      progressPct,
      source,
      hint: `视频${statusWord}${timePart}${sourceTag}`,
    };
  }

  async function replayCurrentVideo(video) {
    if (!video) return false;
    try {
      video.currentTime = 0;
    } catch {
      // ignore seek error
    }

    const tryPlayDirect = async () => {
      if (typeof video.play !== 'function') return false;
      try {
        const p = video.play();
        if (p && typeof p.then === 'function') await p;
        return !video.paused;
      } catch {
        return false;
      }
    };

    if (await tryPlayDirect()) return true;

    // 尝试点击 Video.js 重播/播放按钮
    const btnSelectors = [
      '.video-js .vjs-play-control.vjs-ended',
      '.video-js .vjs-play-control.vjs-paused',
      '.video-js .vjs-big-play-button',
      '.video-js .vjs-play-control',
    ];
    for (const sel of btnSelectors) {
      const btn = document.querySelector(sel);
      if (btn && isElementVisible(btn)) {
        btn.click();
        if (!video.paused) return true;
      }
    }

    // 若浏览器自动播放策略拦截有声播放，尝试静音后重播兜底
    try {
      video.muted = true;
      if (await tryPlayDirect()) return true;
    } catch {
      // ignore
    }

    return !video.paused;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function findCollapseHeaderButton(collapseItem) {
    if (!collapseItem) return null;
    // 兼容 Element Plus 2.7+ 将 button.el-collapse-item__header 包裹在 div[role="heading"] 内的结构
    const candidates = collapseItem.querySelectorAll(
      'button.el-collapse-item__header, .el-collapse-item__header'
    );
    for (const el of candidates) {
      if (typeof el.closest === 'function') {
        if (el.closest('.el-collapse-item') === collapseItem) {
          return el;
        }
      } else {
        return el;
      }
    }
    return null;
  }

  function isCollapseItemExpanded(collapseItem, btn) {
    if (!collapseItem) return false;
    if (collapseItem.classList.contains('is-active')) return true;
    if (btn && btn.classList.contains('is-active')) return true;
    if (btn && btn.getAttribute('aria-expanded') === 'true') return true;
    const parentRoleTab = btn?.parentElement;
    if (parentRoleTab && parentRoleTab.getAttribute?.('aria-expanded') === 'true') return true;
    return false;
  }

  // 自外向内逐层展开祖先折叠容器（大篇章 -> 知识单元），兼容手风琴/动画与懒加载
  async function expandAncestorsTopDown(el) {
    const ancestors = [];
    let node = el?.parentElement;
    while (node) {
      if (node.classList && node.classList.contains('el-collapse-item')) {
        ancestors.unshift(node);
      }
      node = node.parentElement;
    }

    let expandedAny = false;
    for (const item of ancestors) {
      const btn = findCollapseHeaderButton(item);
      if (btn && !isCollapseItemExpanded(item, btn)) {
        btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
        btn.click();
        expandedAny = true;
        await sleep(350);
      }
    }
    return expandedAny;
  }

  function clickKnowledgePointElement(kpEl) {
    if (!kpEl) return;
    kpEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    // 直接点击 .section-item-collapse-info（单次触发，避免 Vue 异步更新导致的重复点击）
    kpEl.click();
  }

  function isFollowingElement(refEl, targetEl) {
    if (!refEl || !targetEl || refEl === targetEl) return false;
    if (typeof targetEl.contains === 'function' && targetEl.contains(refEl)) return false;
    if (typeof refEl.compareDocumentPosition === 'function') {
      return Boolean(refEl.compareDocumentPosition(targetEl) & Node.DOCUMENT_POSITION_FOLLOWING);
    }
    return false;
  }

  async function tryEnterNextKnowledgePoint() {
    if (!settings.autoNextKnowledgePoint) {
      log('当前知识点最后一个资源已完成（未开启跨知识点切换），已暂停');
      stop();
      return 'stopped';
    }
    if (state.switchingKp) {
      return 'switching_kp';
    }

    state.switchingKp = true;
    try {
      const getKpItems = () =>
        Array.from(
          document.querySelectorAll('.section-item-collapse .section-item-collapse-info')
        );

      let kpItems = getKpItems();
      let activeKpIdx = kpItems.findIndex((el) => el.classList.contains('active'));
      const activeKp = activeKpIdx >= 0 ? kpItems[activeKpIdx] : null;

      // 情况 1：下一个知识点已在 DOM 中（可能位于已展开或未展开的下一个知识单元/大篇章内）
      if (activeKpIdx >= 0 && activeKpIdx + 1 < kpItems.length) {
        const nextKp = kpItems[activeKpIdx + 1];
        const nextKpTitle =
          nextKp.querySelector('.title-text')?.textContent?.trim() || `知识点 #${activeKpIdx + 2}`;
        await expandAncestorsTopDown(nextKp);
        clickKnowledgePointElement(nextKp);
        state.emptyCardsStreak = 0;
        log(`本知识点已完成 → 切换知识点：${nextKpTitle}`);
        await sleep(1000);
        return 'advanced_kp';
      }

      // 情况 2：后续知识单元/大篇章采用懒加载，需先展开后面的折叠目录再查找新渲染出的知识点
      if (activeKp) {
        for (let depth = 0; depth < 3; depth++) {
          const allCollapseItems = Array.from(
            document.querySelectorAll('.section-item-collapse .el-collapse-item')
          );
          let expandedOne = false;
          for (const item of allCollapseItems) {
            if (!isFollowingElement(activeKp, item)) continue;
            const btn = findCollapseHeaderButton(item);
            if (btn && !isCollapseItemExpanded(item, btn)) {
              btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
              btn.click();
              expandedOne = true;
              log('展开下一个折叠知识单元/篇章...');
              await sleep(450);
              break;
            }
          }

          if (!expandedOne) break;

          // 展开后重新检查是否出现了新的知识点
          kpItems = getKpItems();
          activeKpIdx = kpItems.findIndex((el) => el === activeKp || el.classList.contains('active'));
          if (activeKpIdx >= 0 && activeKpIdx + 1 < kpItems.length) {
            const nextKp = kpItems[activeKpIdx + 1];
            const nextKpTitle =
              nextKp.querySelector('.title-text')?.textContent?.trim() ||
              `知识点 #${activeKpIdx + 2}`;
            await expandAncestorsTopDown(nextKp);
            clickKnowledgePointElement(nextKp);
            state.emptyCardsStreak = 0;
            log(`展开目录并进入下一个知识点：${nextKpTitle}`);
            return 'advanced_kp';
          }
        }
      }

      log('已是当前目录最后一个知识点的最后一个资源，已自动暂停');
      stop();
      return 'finished_all';
    } finally {
      state.switchingKp = false;
    }
  }

  async function advanceFromActiveCard(cards, activeIdx, title, sourceLabel) {
    state.videoFullSince = 0;
    state.replayCount = 0;

    let nextIdx = -1;
    if (settings.skipCompletedResources) {
      nextIdx = cards.findIndex((c, idx) => idx > activeIdx && !getCardStatus(c).completed);
    } else if (activeIdx + 1 < cards.length) {
      nextIdx = activeIdx + 1;
    }

    if (nextIdx !== -1) {
      const nextCard = cards[nextIdx];
      const nextTitle = getCardTitle(nextCard);
      const nextStatus = getCardStatus(nextCard);
      nextCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
      nextCard.click();
      log(
        `${sourceLabel}「${title}」→ 进入下一项 (${nextIdx + 1}/${cards.length})：${nextTitle} [${nextStatus.label}]`
      );
      return {
        action: 'advanced',
        source: sourceLabel,
        fromIndex: activeIdx,
        fromTitle: title,
        toIndex: nextIdx,
        toTitle: nextTitle,
        toStatus: nextStatus.label,
      };
    }

    const kpAction = await tryEnterNextKnowledgePoint();
    return {
      action: kpAction,
      source: sourceLabel,
      fromIndex: activeIdx,
      fromTitle: title,
    };
  }

  async function syncCardMetadata(cardKey, cards, activeIdx, title, kpInfo) {
    const isNewCard = state.activeCardKey !== cardKey;
    if (isNewCard) {
      state.activeCardKey = cardKey;
      state.activeCardEnteredAt = Date.now();
      state.videoEndTimeSec = 0;
      state.videoEndTimeSource = '';
      state.resourcesTimeSec = 0;
      state.videoFullSince = 0;
      state.replayCount = 0;
      state.lastBackendResult = '待播满后确认';

      const domDoneCount = cards.filter((c) => getCardStatus(c).completed).length;
      let baseline = domDoneCount;
      if (typeof kpInfo.domSidebarFinished === 'number') {
        baseline = Math.max(baseline, kpInfo.domSidebarFinished);
      }
      state.baselineFinishedCount = baseline;
    }

    // 纯本地内存通信（0 网络请求）：每次检测都刷新一次，确保异步到达的较小 videoEndTime 能立刻生效
    const capRes = await sendToPageHook(
      'GET_CAPTURE_STATUS',
      {
        activeKnowledgeName: kpInfo.name,
        activeTitle: title,
        activeIndex: activeIdx,
      },
      1500
    );
    if (state.activeCardKey !== cardKey) return;

    const cap = capRes?.capture;
    if (isNewCard && typeof cap?.cachedBackendFinishedCount === 'number') {
      state.baselineFinishedCount = Math.max(
        state.baselineFinishedCount ?? 0,
        cap.cachedBackendFinishedCount
      );
    }
    const vm = cap?.videoMeta;
    if (vm) {
      if (vm.videoEndTime > 0) {
        state.videoEndTimeSec = vm.videoEndTime;
        state.videoEndTimeSource = vm.source || 'videoEndTime';
      }
      if (vm.resourcesTime > 0) {
        state.resourcesTimeSec = vm.resourcesTime;
      }
    }
  }

  async function runBackendConfirm({
    cards,
    activeIdx,
    title,
    kpInfo,
    cardKey,
    video,
    allowReplayOnIncomplete,
  }) {
    if (state.backendQuerying) return { action: 'backend_busy' };
    state.backendQuerying = true;
    state.backendQueryCount += 1;
    renderPanel();

    try {
      const domCardsMeta = cards.map((c, idx) => ({
        index: idx,
        title: getCardTitle(c),
        domCompleted: getCardStatus(c).completed,
      }));

      const resp = await sendToPageHook('QUERY_BACKEND', {
        activeTitle: title,
        activeIndex: activeIdx,
        activeKnowledgeName: kpInfo.name,
        baselineFinishedCount: state.baselineFinishedCount,
        domCardsMeta,
        enteredAt: state.activeCardEnteredAt,
      });

      if (state.activeCardKey !== cardKey) {
        return { action: 'stale_after_backend' };
      }

      if (resp && resp.completed) {
        state.lastBackendResult = `已完成 (${resp.reason || '后端确认'})`;
        const freshCards = getResourceCards();
        const freshActiveIdx = freshCards.findIndex((c) => c.classList.contains('active'));
        const useCards = freshActiveIdx !== -1 ? freshCards : cards;
        const useIdx = freshActiveIdx !== -1 ? freshActiveIdx : activeIdx;
        return advanceFromActiveCard(
          useCards,
          useIdx,
          title,
          `后端确认已完成（${resp.reason || '接口确认'}）`
        );
      }

      if (resp && resp.reason === 'no_captured_api') {
        state.lastBackendResult = '尚未捕获接口（请刷新或切一次知识点）';
        state.videoFullSince = 0;
        log('触发后端确认，但尚未捕获接口参数（请刷新或切换一次知识点以初始化）');
        return { action: 'backend_not_captured' };
      }

      if (!resp || !resp.ok) {
        const errMsg = resp?.reason || '后端请求失败';
        state.lastBackendResult = errMsg;
        state.videoFullSince = 0;
        log(`后端进度确认失败：${errMsg}`);
        return { action: 'backend_error', reason: errMsg };
      }

      const d = resp?.details || {};
      const watchPct =
        typeof d.watchedSec === 'number' && d.totalSec > 0
          ? ` (${Math.min(100, Math.round((d.watchedSec / d.totalSec) * 100))}%)`
          : '';
      const watchInfo =
        typeof d.watchedSec === 'number' && d.totalSec > 0
          ? `，已看 ${formatSec(d.watchedSec)}/${formatSec(d.totalSec)}${watchPct}`
          : '';
      state.lastBackendResult = `未完成${watchInfo}`;

      // 播满 videoEndTime 但后端仍显示未学习完成 → 触发重新播放兜底
      if (allowReplayOnIncomplete && video) {
        const maxReplays = clampNumber(settings.maxReplayAttempts, 0, 20, 3);
        if (maxReplays > 0 && state.replayCount < maxReplays) {
          state.replayCount += 1;
          state.videoFullSince = 0;
          const started = await replayCurrentVideo(video);
          log(
            `播放已满但后端仍未完成${watchInfo} → ${
              started ? '已自动重播兜底' : '已尝试重播（请检查播放器是否被暂停）'
            }（第 ${state.replayCount}/${maxReplays} 次）`
          );
          return {
            action: 'replayed_fallback',
            replayCount: state.replayCount,
            maxReplays,
            started,
            details: d,
          };
        }

        if (maxReplays === 0) {
          log(`播放已满但后端仍未完成${watchInfo}（未开启自动重播兜底），已暂停等待处理`);
        } else {
          log(`已重播兜底 ${state.replayCount} 次，后端仍未完成${watchInfo}，已暂停等待人工检查`);
        }
        stop();
        return {
          action: 'replay_limit_reached',
          replayCount: state.replayCount,
          details: d,
        };
      }

      log(`后端确认尚未完成「${title}」${watchInfo}`);
      return {
        action: 'backend_not_completed',
        reason: resp?.reason || '未完成',
        details: d,
      };
    } finally {
      state.backendQuerying = false;
      renderPanel();
    }
  }

  async function checkOnce({ forceBackend = false } = {}) {
    state.tickCount += 1;
    state.lastCheckTime = nowTimeStr();

    if (hasBlockingDialog()) {
      log('检测到弹窗/验证提示，暂停点击并等待人工处理');
      return { action: 'blocked_by_dialog' };
    }

    const allCards = getAllResourceCards();
    const cards = allCards.filter((card) => !getCardSkipReason(card));

    if (allCards.length === 0) {
      state.currentTitle = '-';
      state.currentStatus = '等待加载';
      state.currentProgress = '0/0';
      state.videoHint = '';
      const kpInfoEmpty = getActiveKnowledgeInfo();
      state.emptyCardsStreak += 1;
      if (
        settings.autoNextKnowledgePoint &&
        ((kpInfoEmpty.domSidebarTotal === 0 && state.emptyCardsStreak >= 2) ||
          state.emptyCardsStreak >= 6)
      ) {
        log(`当前知识点「${kpInfoEmpty.name || '未知'}」无学习资源，自动跳过进入下一个知识点`);
        state.emptyCardsStreak = 0;
        const kpAction = await tryEnterNextKnowledgePoint();
        return { action: kpAction, reason: 'empty_kp_skipped' };
      }
      log('暂未检测到资源列表，等待页面加载');
      return { action: 'no_cards' };
    }
    state.emptyCardsStreak = 0;

    // 若页面有资源卡片，但全部属于「选学资源」或「其它标签」被过滤掉，直接切下一知识点
    if (cards.length === 0) {
      const kpInfoSkip = getActiveKnowledgeInfo();
      log(`当前知识点「${kpInfoSkip.name || '未知'}」无可学习的必学资源（已跳过选学/其它资源），进入下一知识点`);
      const kpAction = await tryEnterNextKnowledgePoint();
      return { action: kpAction, reason: 'all_cards_filtered' };
    }

    const activeIdx = cards.findIndex((c) => c.classList.contains('active'));
    if (activeIdx === -1) {
      // 检查当前激活的卡片是否正好落在被跳过的选学/其它资源上
      const rawActiveIdx = allCards.findIndex((c) => c.classList.contains('active'));
      if (rawActiveIdx !== -1) {
        const rawActiveCard = allCards[rawActiveIdx];
        const skipReason = getCardSkipReason(rawActiveCard);
        const rawTitle = getCardTitle(rawActiveCard);
        const nextLearnableAfter = allCards
          .slice(rawActiveIdx + 1)
          .find((c) => !getCardSkipReason(c) && (!settings.skipCompletedResources || !getCardStatus(c).completed));
        if (nextLearnableAfter) {
          const nextTitle = getCardTitle(nextLearnableAfter);
          nextLearnableAfter.scrollIntoView({ behavior: 'smooth', block: 'center' });
          nextLearnableAfter.click();
          log(`跳过${skipReason}「${rawTitle}」→ 进入下一必学资源：${nextTitle}`);
          return { action: 'skipped_excluded_card', skippedTitle: rawTitle, skipReason, toTitle: nextTitle };
        }
        // 后面没有更多可学习的必学资源了：若前面的必学资源已全部完成，直接进入下一个知识点；否则选中第 1 个未完成必学资源
        const firstUnfinished = cards.find((c) => !getCardStatus(c).completed);
        if (firstUnfinished) {
          const t = getCardTitle(firstUnfinished);
          firstUnfinished.scrollIntoView({ behavior: 'smooth', block: 'center' });
          firstUnfinished.click();
          log(`跳过${skipReason}「${rawTitle}」→ 切回未完成必学资源：${t}`);
          return { action: 'selected_unfinished_required', skippedTitle: rawTitle, skipReason, toTitle: t };
        }
        log(`跳过${skipReason}「${rawTitle}」，当前知识点必学资源已完成 → 切换下一知识点`);
        const kpAction = await tryEnterNextKnowledgePoint();
        return { action: kpAction, reason: 'skipped_trailing_excluded' };
      }

      const firstCard = cards[0];
      const firstTitle = getCardTitle(firstCard);
      firstCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
      firstCard.click();
      log(`当前知识点尚未选中必学资源，自动选中第 1 项：${firstTitle}`);
      return { action: 'selected_first_card', title: firstTitle };
    }

    const activeCard = cards[activeIdx];
    const title = getCardTitle(activeCard);
    const status = getCardStatus(activeCard);
    const kpInfo = getActiveKnowledgeInfo();
    const cardKey = `${kpInfo.name}::${activeIdx}::${title}`;

    await syncCardMetadata(cardKey, cards, activeIdx, title, kpInfo);

    state.currentTitle = title;
    state.currentStatus = status.label;
    state.currentProgress = `${activeIdx + 1}/${cards.length}`;

    const video = findVisibleVideo();
    const vp = evaluateVideoProgress(video, activeCard);
    state.videoHint = vp.hint;
    state.videoProgressPct = vp.progressPct;

    // 1. 页面 DOM 已直接标记完成 → 立即切换
    if (status.completed) {
      return advanceFromActiveCard(cards, activeIdx, title, '已完成');
    }

    // 2. 用户手动点击「查后端」→ 立即查询（仅在视频确实已播满时才触发重播兜底）
    if (forceBackend) {
      log(`手动触发后端进度确认：${title}`);
      return runBackendConfirm({
        cards,
        activeIdx,
        title,
        kpInfo,
        cardKey,
        video,
        allowReplayOnIncomplete: Boolean(vp.hasVideo && vp.isFull),
      });
    }

    // 3. 视频播放进度已满（按 videoEndTime 计算）→ 缓冲后请求 1 次后端确认
    if (vp.hasVideo && vp.isFull) {
      const delayMs = clampNumber(settings.endConfirmDelaySec, 0, 60, 5) * 1000;
      const now = Date.now();
      if (state.videoFullSince === 0) {
        state.videoFullSince = now;
        if (delayMs > 0) {
          log(
            `视频已播满 (${formatSec(vp.targetEndSec)})，等待 ${Math.round(
              delayMs / 1000
            )} 秒同步后请求后端确认`
          );
          return {
            action: 'waiting_end_sync',
            title,
            targetEndSec: vp.targetEndSec,
          };
        }
      }

      if (now - state.videoFullSince >= delayMs) {
        log(`视频已播满 (${formatSec(vp.targetEndSec)}) 且页面仍显示未完成，请求后端确认进度`);
        return runBackendConfirm({
          cards,
          activeIdx,
          title,
          kpInfo,
          cardKey,
          video,
          allowReplayOnIncomplete: true,
        });
      }

      const remainSec = Math.ceil((delayMs - (now - state.videoFullSince)) / 1000);
      log(`视频已播满，${remainSec} 秒后请求后端确认进度`);
      return { action: 'waiting_end_sync', title, remainSec };
    }

    // 4. 视频未播满（或非视频资源未完成）→ 不发后端请求，安静等待
    state.videoFullSince = 0;
    const videoText = vp.hint ? ` | ${vp.hint}` : '';
    log(`等待完成 (${state.currentProgress})：${title} [${status.label}]${videoText}`);
    return {
      action: 'waiting',
      index: activeIdx,
      total: cards.length,
      title,
      status: status.label,
      videoProgressPct: vp.progressPct,
      targetEndSec: vp.targetEndSec,
    };
  }

  function scheduleTimer() {
    if (state.timerId !== null) {
      window.clearInterval(state.timerId);
      state.timerId = null;
    }
    const ms = clampNumber(settings.intervalSec, 2, 300, 5) * 1000;
    state.timerId = window.setInterval(() => {
      if (state.running && !state.backendQuerying && !state.switchingKp) {
        checkOnce();
      }
    }, ms);
  }

  function start(runImmediately = true) {
    const alreadyRunning = state.running;
    state.running = true;
    scheduleTimer();
    if (!alreadyRunning) {
      log(
        `已启动（每 ${clampNumber(
          settings.intervalSec,
          2,
          300,
          5
        )} 秒检测，播满 videoEndTime 后查后端）`
      );
    }
    if (runImmediately) {
      checkOnce();
    } else {
      renderPanel();
    }
  }

  function stop() {
    if (state.timerId !== null) {
      window.clearInterval(state.timerId);
      state.timerId = null;
    }
    if (state.running) {
      state.running = false;
      log('已暂停自动检测');
    } else {
      renderPanel();
    }
  }

  function applySettings(partial, { restartIfNeeded = true } = {}) {
    const prevInterval = settings.intervalSec;
    const prevEnabled = settings.enabled;
    settings = {
      ...settings,
      ...partial,
    };
    settings.intervalSec = clampNumber(settings.intervalSec, 2, 300, 5);
    settings.endConfirmDelaySec = clampNumber(settings.endConfirmDelaySec, 0, 60, 5);
    settings.maxReplayAttempts = clampNumber(settings.maxReplayAttempts, 0, 20, 3);

    if (restartIfNeeded) {
      if (typeof partial.enabled === 'boolean' && partial.enabled !== prevEnabled) {
        if (settings.enabled) start(true);
        else stop();
      } else if (state.running && settings.intervalSec !== prevInterval) {
        scheduleTimer();
        log(`检测周期已更新为 ${settings.intervalSec} 秒`);
      }
    }
    renderPanel();
  }

  function saveSettings(partial) {
    applySettings(partial);
    if (hasChromeStorage) {
      chrome.storage.local.set(partial);
    }
  }

  // 页面左下角轻量状态浮窗
  const PANEL_ID = 'zhs-auto-next-panel';
  function ensurePanel() {
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel;

    panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.style.cssText = [
      'position: fixed',
      'left: 14px',
      'bottom: 14px',
      'z-index: 99999',
      'width: 294px',
      'background: rgba(24, 24, 27, 0.93)',
      'color: #f4f4f5',
      'border: 1px solid rgba(255, 255, 255, 0.12)',
      'border-radius: 10px',
      'padding: 10px 12px',
      'font-size: 12px',
      'line-height: 1.5',
      'box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28)',
      'font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      'backdrop-filter: blur(6px)',
    ].join(';');

    panel.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
        <strong style="font-size:13px;color:#fff;">自动切换助手</strong>
        <div style="display:flex;align-items:center;gap:6px;">
          <span data-role="badge" style="padding:1px 7px;border-radius:999px;font-size:11px;font-weight:600;">运行中</span>
          <button data-role="collapse" title="折叠/展开" style="border:none;background:transparent;color:#a1a1aa;cursor:pointer;font-size:13px;padding:0 4px;">—</button>
        </div>
      </div>
      <div data-role="body" style="margin-top:6px;">
        <div style="color:#e4e4e7;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
          当前：<span data-role="title">-</span>
        </div>
        <div style="color:#d4d4d8;">
          页面角标：<span data-role="status">-</span> ｜ 序号：<span data-role="progress">-</span>
        </div>
        <div data-role="videoHint" style="color:#93c5fd;font-size:11.5px;display:none;"></div>
        <div style="color:#a1a1aa;font-size:11px;">
          重播兜底：<span data-role="replayInfo">0/3</span> ｜ 后端查询：<span data-role="backendCount">0</span> 次
        </div>
        <div style="color:#a1a1aa;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
          后端：<span data-role="backendResult">待播满后确认</span>
        </div>
        <div data-role="action" style="margin-top:4px;color:#a1a1aa;font-size:11px;word-break:break-all;">-</div>
        <div style="display:flex;gap:6px;margin-top:8px;">
          <button data-role="toggle" style="flex:1;padding:5px 6px;border:none;border-radius:6px;cursor:pointer;background:#3b82f6;color:#fff;font-size:12px;">暂停</button>
          <button data-role="backendNow" style="padding:5px 7px;border:none;border-radius:6px;cursor:pointer;background:#3f3f46;color:#fff;font-size:12px;">查后端</button>
          <button data-role="hide" style="padding:5px 7px;border:none;border-radius:6px;cursor:pointer;background:#27272a;color:#a1a1aa;font-size:12px;">隐藏</button>
        </div>
      </div>
    `;

    panel.querySelector('[data-role="toggle"]').addEventListener('click', () => {
      saveSettings({ enabled: !state.running });
    });
    panel.querySelector('[data-role="backendNow"]').addEventListener('click', () => {
      checkOnce({ forceBackend: true });
    });
    panel.querySelector('[data-role="collapse"]').addEventListener('click', () => {
      state.collapsed = !state.collapsed;
      renderPanel();
    });
    panel.querySelector('[data-role="hide"]').addEventListener('click', () => {
      saveSettings({ showPanel: false });
    });

    document.body.appendChild(panel);
    return panel;
  }

  function renderPanel() {
    if (!document.body) return;
    const existing = document.getElementById(PANEL_ID);
    if (!settings.showPanel) {
      if (existing) existing.style.display = 'none';
      return;
    }

    const panel = ensurePanel();
    panel.style.display = 'block';
    panel.style.width = state.collapsed ? 'auto' : '294px';

    const badge = panel.querySelector('[data-role="badge"]');
    const bodyEl = panel.querySelector('[data-role="body"]');
    const collapseBtn = panel.querySelector('[data-role="collapse"]');
    const toggleBtn = panel.querySelector('[data-role="toggle"]');
    const videoHintEl = panel.querySelector('[data-role="videoHint"]');

    if (state.backendQuerying) {
      badge.textContent = '查询后端中...';
      badge.style.background = '#f59e0b';
      badge.style.color = '#451a03';
    } else {
      badge.textContent = state.running
        ? `运行中 ${clampNumber(settings.intervalSec, 2, 300, 5)}s`
        : '已暂停';
      badge.style.background = state.running ? '#22c55e' : '#71717a';
      badge.style.color = state.running ? '#052e16' : '#fff';
    }

    bodyEl.style.display = state.collapsed ? 'none' : 'block';
    collapseBtn.textContent = state.collapsed ? '+' : '—';
    toggleBtn.textContent = state.running ? '暂停' : '继续';

    const maxReplays = clampNumber(settings.maxReplayAttempts, 0, 20, 3);
    panel.querySelector('[data-role="title"]').textContent = state.currentTitle;
    panel.querySelector('[data-role="status"]').textContent = state.currentStatus;
    panel.querySelector('[data-role="progress"]').textContent = state.currentProgress;
    panel.querySelector('[data-role="replayInfo"]').textContent =
      maxReplays > 0 ? `${state.replayCount}/${maxReplays}` : '已关闭';
    panel.querySelector('[data-role="backendCount"]').textContent = String(state.backendQueryCount);
    panel.querySelector('[data-role="backendResult"]').textContent = state.lastBackendResult;
    panel.querySelector('[data-role="action"]').textContent = state.lastAction;

    if (state.videoHint) {
      videoHintEl.style.display = 'block';
      videoHintEl.textContent = state.videoHint;
    } else {
      videoHintEl.style.display = 'none';
    }
  }

  function getPublicState() {
    return {
      running: state.running,
      tickCount: state.tickCount,
      backendQueryCount: state.backendQueryCount,
      lastBackendResult: state.lastBackendResult,
      lastCheckTime: state.lastCheckTime,
      currentTitle: state.currentTitle,
      currentStatus: state.currentStatus,
      currentProgress: state.currentProgress,
      videoHint: state.videoHint,
      videoEndTimeSec: state.videoEndTimeSec,
      videoProgressPct: state.videoProgressPct,
      replayCount: state.replayCount,
      lastAction: state.lastAction,
      history: [...state.history],
      settings: { ...settings },
    };
  }

  function destroy() {
    stop();
    window.removeEventListener('message', handleBridgeMessage);
    for (const pending of pendingBridgeRequests.values()) {
      clearTimeout(pending.timeoutId);
    }
    pendingBridgeRequests.clear();
    const panel = document.getElementById(PANEL_ID);
    if (panel) panel.remove();
    delete window.__zhsAutoNext;
  }

  window.__zhsAutoNext = {
    start,
    stop,
    checkOnce,
    applySettings,
    destroy,
    getState: getPublicState,
  };

  if (hasChromeRuntime) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || typeof msg !== 'object') return false;
      if (msg.type === 'GET_STATE') {
        sendResponse({ ok: true, data: getPublicState() });
        return false;
      }
      if (msg.type === 'CHECK_ONCE') {
        checkOnce({ forceBackend: Boolean(msg.forceBackend) }).then((res) => {
          sendResponse({ ok: true, result: res, data: getPublicState() });
        });
        return true;
      }
      if (msg.type === 'UPDATE_SETTINGS' && msg.settings) {
        applySettings(msg.settings);
        sendResponse({ ok: true, data: getPublicState() });
        return false;
      }
      return false;
    });
  }

  if (hasChromeStorage) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      const patch = {};
      for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (changes[key]) patch[key] = changes[key].newValue;
      }
      if (Object.keys(patch).length > 0) {
        applySettings(patch);
      }
    });

    chrome.storage.local.get(DEFAULT_SETTINGS, (stored) => {
      applySettings(stored || DEFAULT_SETTINGS, { restartIfNeeded: false });
      if (settings.enabled) {
        start(true);
      } else {
        renderPanel();
      }
    });
  } else {
    if (settings.enabled) {
      start(true);
    } else {
      renderPanel();
    }
  }
})();
