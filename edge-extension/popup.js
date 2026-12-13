const DEFAULT_SETTINGS = {
  enabled: true,
  intervalSec: 5,
  endConfirmDelaySec: 5,
  maxReplayAttempts: 3,
  autoNextKnowledgePoint: true,
  skipCompletedResources: false,
  onlyRequiredResources: true,
  skipOtherTagResources: true,
  showPanel: true,
};

const els = {
  statusBadge: document.getElementById('statusBadge'),
  currentTitle: document.getElementById('currentTitle'),
  currentStatus: document.getElementById('currentStatus'),
  currentProgress: document.getElementById('currentProgress'),
  videoHint: document.getElementById('videoHint'),
  backendCount: document.getElementById('backendCount'),
  replayText: document.getElementById('replayText'),
  backendResult: document.getElementById('backendResult'),
  lastAction: document.getElementById('lastAction'),
  toggleBtn: document.getElementById('toggleBtn'),
  stepBtn: document.getElementById('stepBtn'),
  backendBtn: document.getElementById('backendBtn'),
  intervalSec: document.getElementById('intervalSec'),
  endConfirmDelaySec: document.getElementById('endConfirmDelaySec'),
  maxReplayAttempts: document.getElementById('maxReplayAttempts'),
  autoNextKp: document.getElementById('autoNextKp'),
  skipCompleted: document.getElementById('skipCompleted'),
  onlyRequired: document.getElementById('onlyRequired'),
  skipOtherTag: document.getElementById('skipOtherTag'),
  showPanel: document.getElementById('showPanel'),
};

let currentSettings = { ...DEFAULT_SETTINGS };
let activeTabId = null;
let connectedToLearnPage = false;

function renderSettings(s) {
  currentSettings = { ...DEFAULT_SETTINGS, ...s };
  els.intervalSec.value = String(currentSettings.intervalSec);
  els.endConfirmDelaySec.value = String(currentSettings.endConfirmDelaySec);
  els.maxReplayAttempts.value = String(currentSettings.maxReplayAttempts);
  els.autoNextKp.checked = Boolean(currentSettings.autoNextKnowledgePoint);
  els.skipCompleted.checked = Boolean(currentSettings.skipCompletedResources);
  els.onlyRequired.checked = Boolean(currentSettings.onlyRequiredResources);
  els.skipOtherTag.checked = Boolean(currentSettings.skipOtherTagResources);
  els.showPanel.checked = Boolean(currentSettings.showPanel);

  if (currentSettings.enabled) {
    els.toggleBtn.textContent = '暂停检测';
    els.toggleBtn.classList.remove('paused');
  } else {
    els.toggleBtn.textContent = '启动检测';
    els.toggleBtn.classList.add('paused');
  }
}

function renderLiveState(data) {
  connectedToLearnPage = true;
  els.stepBtn.disabled = false;
  els.backendBtn.disabled = false;
  els.statusBadge.textContent = data.running
    ? `运行中 (${data.settings.intervalSec}s)`
    : '已暂停';
  els.statusBadge.classList.toggle('running', Boolean(data.running));
  els.currentTitle.textContent = data.currentTitle || '-';
  els.currentStatus.textContent = data.currentStatus || '-';
  els.currentProgress.textContent = data.currentProgress || '-';
  els.videoHint.textContent = data.videoHint || '非视频资源';
  els.backendCount.textContent = String(data.backendQueryCount ?? 0);
  const maxReplays = Number(data.settings.maxReplayAttempts ?? 3);
  els.replayText.textContent =
    maxReplays > 0 ? `${data.replayCount ?? 0}/${maxReplays}` : '已关闭';
  els.backendResult.textContent = data.lastBackendResult || '-';
  els.lastAction.textContent = data.lastAction || '-';
  renderSettings(data.settings);
}

function renderDisconnected(reason) {
  connectedToLearnPage = false;
  els.stepBtn.disabled = true;
  els.backendBtn.disabled = true;
  els.statusBadge.textContent = '未在课程页';
  els.statusBadge.classList.remove('running');
  els.currentTitle.textContent = '-';
  els.currentStatus.textContent = '-';
  els.currentProgress.textContent = '-';
  els.videoHint.textContent = '-';
  els.backendCount.textContent = '0';
  els.replayText.textContent = '-';
  els.backendResult.textContent = '-';
  els.lastAction.textContent = reason || '请切换到智慧树新形态课程学习页面（或刷新页面）';
}

function saveAndPush(patch) {
  const next = { ...currentSettings, ...patch };
  renderSettings(next);
  chrome.storage.local.set(patch);
  if (connectedToLearnPage && activeTabId !== null) {
    chrome.tabs.sendMessage(
      activeTabId,
      { type: 'UPDATE_SETTINGS', settings: patch },
      (resp) => {
        if (!chrome.runtime.lastError && resp && resp.ok && resp.data) {
          renderLiveState(resp.data);
        }
      }
    );
  }
}

function init() {
  chrome.storage.local.get(DEFAULT_SETTINGS, (stored) => {
    renderSettings(stored || DEFAULT_SETTINGS);
  });

  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs && tabs[0];
    if (!tab || tab.id === undefined) {
      renderDisconnected();
      return;
    }
    activeTabId = tab.id;
    chrome.tabs.sendMessage(activeTabId, { type: 'GET_STATE' }, (resp) => {
      if (chrome.runtime.lastError || !resp || !resp.ok || !resp.data) {
        renderDisconnected('当前标签页不是智慧树学习页；若刚安装/更新扩展，请先刷新一次课程页面。');
        return;
      }
      renderLiveState(resp.data);
    });
  });

  els.toggleBtn.addEventListener('click', () => {
    saveAndPush({ enabled: !currentSettings.enabled });
  });

  els.stepBtn.addEventListener('click', () => {
    if (!connectedToLearnPage || activeTabId === null) return;
    chrome.tabs.sendMessage(activeTabId, { type: 'CHECK_ONCE', forceBackend: false }, (resp) => {
      if (!chrome.runtime.lastError && resp && resp.ok && resp.data) {
        renderLiveState(resp.data);
      }
    });
  });

  els.backendBtn.addEventListener('click', () => {
    if (!connectedToLearnPage || activeTabId === null) return;
    chrome.tabs.sendMessage(activeTabId, { type: 'CHECK_ONCE', forceBackend: true }, (resp) => {
      if (!chrome.runtime.lastError && resp && resp.ok && resp.data) {
        renderLiveState(resp.data);
      }
    });
  });

  els.intervalSec.addEventListener('change', () => {
    const val = Math.min(300, Math.max(2, Math.round(Number(els.intervalSec.value) || 5)));
    els.intervalSec.value = String(val);
    saveAndPush({ intervalSec: val });
  });

  els.endConfirmDelaySec.addEventListener('change', () => {
    const raw = Number(els.endConfirmDelaySec.value);
    const val = Number.isFinite(raw) ? Math.min(60, Math.max(0, Math.round(raw))) : 5;
    els.endConfirmDelaySec.value = String(val);
    saveAndPush({ endConfirmDelaySec: val });
  });

  els.maxReplayAttempts.addEventListener('change', () => {
    const raw = Number(els.maxReplayAttempts.value);
    const val = Number.isFinite(raw) ? Math.min(20, Math.max(0, Math.round(raw))) : 3;
    els.maxReplayAttempts.value = String(val);
    saveAndPush({ maxReplayAttempts: val });
  });

  els.autoNextKp.addEventListener('change', () => {
    saveAndPush({ autoNextKnowledgePoint: els.autoNextKp.checked });
  });

  els.skipCompleted.addEventListener('change', () => {
    saveAndPush({ skipCompletedResources: els.skipCompleted.checked });
  });

  els.onlyRequired.addEventListener('change', () => {
    saveAndPush({ onlyRequiredResources: els.onlyRequired.checked });
  });

  els.skipOtherTag.addEventListener('change', () => {
    saveAndPush({ skipOtherTagResources: els.skipOtherTag.checked });
  });

  els.showPanel.addEventListener('change', () => {
    saveAndPush({ showPanel: els.showPanel.checked });
  });
}

document.addEventListener('DOMContentLoaded', init);
