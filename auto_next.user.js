// ==UserScript==
// @name         智慧树新形态课程 - 自动进入下一个资源
// @namespace    https://ai-smart-course-student-pro.zhihuishu.com/
// @version      1.0.0
// @description  每 5 秒检测当前学习资源是否已完成；已完成则自动进入下一个资源，未完成则继续等待。
// @match        https://ai-smart-course-student-pro.zhihuishu.com/learnPage/*
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const CONFIG = {
    intervalMs: 5000, // 检测周期（毫秒）
    autoNextKnowledgePoint: true, // 当前知识点全部完成后，是否自动进入左侧下一个知识点
    skipCompletedResources: false, // false: 严格按顺序进入下一个资源；true: 直接跳到下一个未完成资源
  };

  // 若已存在旧实例，先清理，方便在控制台重复粘贴调试
  if (window.__zhsAutoNext && typeof window.__zhsAutoNext.destroy === 'function') {
    window.__zhsAutoNext.destroy();
  }

  const state = {
    running: false,
    timerId: null,
    tickCount: 0,
    lastCheckTime: '',
    currentTitle: '-',
    currentStatus: '-',
    lastAction: '初始化就绪',
    history: [],
  };

  function nowTimeStr() {
    const d = new Date();
    return d.toTimeString().slice(0, 8);
  }

  function log(msg, extra) {
    const ts = nowTimeStr();
    const line = `[${ts}] ${msg}`;
    state.lastAction = msg;
    state.history.push(line);
    if (state.history.length > 50) state.history.shift();
    if (extra !== undefined) {
      console.log(`[ZHS-AutoNext] ${line}`, extra);
    } else {
      console.log(`[ZHS-AutoNext] ${line}`);
    }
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
      if (isElementVisible(dlg)) {
        return true;
      }
    }
    return false;
  }

  function getResourceCards() {
    return Array.from(
      document.querySelectorAll('.resources-list .basic-info-video-card-container')
    );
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

  function expandAncestorsIfNeeded(el) {
    let clickedHeader = false;
    let node = el.parentElement;
    while (node) {
      if (node.classList && node.classList.contains('el-collapse-item')) {
        const header = Array.from(node.children).find(
          (child) =>
            child.matches &&
            child.matches('[role="tab"], .el-collapse-item__header, button.el-collapse-item__header')
        );
        const btn = header
          ? header.matches('button.el-collapse-item__header')
            ? header
            : header.querySelector('button.el-collapse-item__header')
          : null;
        if (btn && btn.getAttribute('aria-expanded') === 'false') {
          btn.click();
          clickedHeader = true;
        }
      }
      node = node.parentElement;
    }
    return clickedHeader;
  }

  function tryEnterNextKnowledgePoint() {
    if (!CONFIG.autoNextKnowledgePoint) {
      log('当前知识点最后一个资源已完成（未开启自动切换知识点），已暂停');
      stop();
      return false;
    }

    const kpItems = Array.from(
      document.querySelectorAll('.section-item-collapse .section-item-collapse-info')
    );
    const activeKpIdx = kpItems.findIndex((el) => el.classList.contains('active'));

    if (activeKpIdx >= 0 && activeKpIdx + 1 < kpItems.length) {
      const nextKp = kpItems[activeKpIdx + 1];
      const nextKpTitle =
        nextKp.querySelector('.title-text')?.textContent?.trim() || `知识点 #${activeKpIdx + 2}`;
      const expanded = expandAncestorsIfNeeded(nextKp);
      const doClick = () => {
        nextKp.scrollIntoView({ behavior: 'smooth', block: 'center' });
        nextKp.click();
        log(`当前知识点已完成，进入下一个知识点：${nextKpTitle}`);
      };
      if (expanded) {
        setTimeout(doClick, 300);
      } else {
        doClick();
      }
      return true;
    }

    log('已是当前目录中最后一个知识点的最后一个资源，自动暂停');
    stop();
    return false;
  }

  function checkOnce() {
    state.tickCount += 1;
    state.lastCheckTime = nowTimeStr();

    if (hasBlockingDialog()) {
      log('检测到弹窗或验证提示，暂停操作并等待人工处理');
      return { action: 'blocked_by_dialog' };
    }

    const cards = getResourceCards();
    if (cards.length === 0) {
      state.currentTitle = '-';
      state.currentStatus = '未检测到资源列表';
      log('暂未检测到资源列表，等待页面加载');
      return { action: 'no_cards' };
    }

    const activeIdx = cards.findIndex((c) => c.classList.contains('active'));
    if (activeIdx === -1) {
      state.currentTitle = '-';
      state.currentStatus = '未选中资源';
      log('未检测到当前选中资源，等待中');
      return { action: 'no_active_card' };
    }

    const activeCard = cards[activeIdx];
    const title = getCardTitle(activeCard);
    const status = getCardStatus(activeCard);

    state.currentTitle = title;
    state.currentStatus = status.label;

    if (!status.completed) {
      log(`等待完成 (${activeIdx + 1}/${cards.length})：${title} [${status.label}]`);
      return {
        action: 'waiting',
        index: activeIdx,
        total: cards.length,
        title,
        status: status.label,
      };
    }

    // 当前资源已完成，寻找下一个资源
    let nextIdx = -1;
    if (CONFIG.skipCompletedResources) {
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
      log(`已完成「${title}」→ 进入下一个资源 (${nextIdx + 1}/${cards.length})：${nextTitle} [${nextStatus.label}]`);
      return {
        action: 'advanced',
        fromIndex: activeIdx,
        fromTitle: title,
        toIndex: nextIdx,
        toTitle: nextTitle,
        toStatus: nextStatus.label,
      };
    }

    // 当前知识点的资源已全部走完
    const movedKp = tryEnterNextKnowledgePoint();
    return {
      action: movedKp ? 'advanced_kp' : 'finished_all',
      fromIndex: activeIdx,
      fromTitle: title,
    };
  }

  function start(runImmediately = true) {
    if (state.running) return;
    state.running = true;
    log(`已启动自动检测（每 ${CONFIG.intervalMs / 1000} 秒检测一次）`);
    if (runImmediately) {
      checkOnce();
    }
    state.timerId = window.setInterval(() => {
      if (state.running) {
        checkOnce();
      }
    }, CONFIG.intervalMs);
    renderPanel();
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

  // 创建简洁的状态浮窗，方便在页面上查看状态和启停
  const PANEL_ID = 'zhs-auto-next-panel';
  function ensurePanel() {
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel;

    panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.style.cssText = [
      'position: fixed',
      'left: 16px',
      'bottom: 16px',
      'z-index: 99999',
      'width: 270px',
      'background: rgba(24, 24, 27, 0.92)',
      'color: #f4f4f5',
      'border-radius: 10px',
      'padding: 10px 12px',
      'font-size: 12px',
      'line-height: 1.5',
      'box-shadow: 0 6px 20px rgba(0, 0, 0, 0.28)',
      'font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      'backdrop-filter: blur(6px)',
    ].join(';');

    panel.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
        <strong style="font-size:13px;color:#fff;">自动切换助手</strong>
        <span data-role="badge" style="padding:1px 6px;border-radius:999px;font-size:11px;background:#22c55e;color:#052e16;font-weight:600;">运行中</span>
      </div>
      <div style="color:#d4d4d8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
        当前：<span data-role="title">-</span>
      </div>
      <div style="color:#d4d4d8;">
        状态：<span data-role="status">-</span> ｜ 检测：<span data-role="ticks">0</span> 次 (<span data-role="time">--:--:--</span>)
      </div>
      <div data-role="action" style="margin-top:4px;color:#a1a1aa;font-size:11px;word-break:break-all;">-</div>
      <div style="display:flex;gap:6px;margin-top:8px;">
        <button data-role="toggle" style="flex:1;padding:4px 8px;border:none;border-radius:6px;cursor:pointer;background:#3b82f6;color:#fff;font-size:12px;">暂停</button>
        <button data-role="step" style="padding:4px 8px;border:none;border-radius:6px;cursor:pointer;background:#3f3f46;color:#fff;font-size:12px;">立即检测</button>
        <button data-role="close" style="padding:4px 8px;border:none;border-radius:6px;cursor:pointer;background:#27272a;color:#a1a1aa;font-size:12px;">关闭</button>
      </div>
    `;

    panel.querySelector('[data-role="toggle"]').addEventListener('click', () => {
      if (state.running) stop();
      else start(true);
    });
    panel.querySelector('[data-role="step"]').addEventListener('click', () => {
      checkOnce();
    });
    panel.querySelector('[data-role="close"]').addEventListener('click', () => {
      destroy();
    });

    document.body.appendChild(panel);
    return panel;
  }

  function renderPanel() {
    const panel = ensurePanel();
    const badge = panel.querySelector('[data-role="badge"]');
    const toggleBtn = panel.querySelector('[data-role="toggle"]');
    badge.textContent = state.running ? '运行中 (5s)' : '已暂停';
    badge.style.background = state.running ? '#22c55e' : '#71717a';
    badge.style.color = state.running ? '#052e16' : '#fff';
    toggleBtn.textContent = state.running ? '暂停' : '继续';

    panel.querySelector('[data-role="title"]').textContent = state.currentTitle;
    panel.querySelector('[data-role="status"]').textContent = state.currentStatus;
    panel.querySelector('[data-role="ticks"]').textContent = String(state.tickCount);
    panel.querySelector('[data-role="time"]').textContent = state.lastCheckTime || '--:--:--';
    panel.querySelector('[data-role="action"]').textContent = state.lastAction;
  }

  function destroy() {
    stop();
    const panel = document.getElementById(PANEL_ID);
    if (panel) panel.remove();
    delete window.__zhsAutoNext;
  }

  window.__zhsAutoNext = {
    config: CONFIG,
    start,
    stop,
    checkOnce,
    destroy,
    getState: () => ({
      ...state,
      history: [...state.history],
    }),
  };

  start(true);
})();
