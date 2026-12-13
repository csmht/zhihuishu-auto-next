(function () {
  'use strict';

  if (window.__zhsAutoNextPageHookInstalled) return;
  window.__zhsAutoNextPageHookInstalled = true;

  const CHANNEL = 'zhs-auto-next-bridge-v1';

  const ENDPOINT_PATTERNS = {
    listResource: '/resources/list-knowledge-resource',
    nodeResourceDetail: 'get-node-resources-detail',
    videoTime: '/studyRecord/get-knowledge-video-time',
    courseDic: '/knowledge-study/get-course-knowledge-dic',
    completedReport: '/studyRecord/completed',
  };

  const FORBIDDEN_REPLAY_HEADERS = new Set([
    'content-length',
    'host',
    'origin',
    'referer',
    'cookie',
    'user-agent',
    'accept-encoding',
    'connection',
  ]);

  const captured = {
    listResource: null, // { url, method, headers, body, lastData, updatedAt }
    nodeResourceDetail: null, // 被动捕获当前资源详情（含 videoEndTime 等）
    videoTime: null,
    courseDic: null,
    lastCompletedEventAt: 0,
  };

  const origFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;

  function resolveUrl(url) {
    try {
      return new URL(String(url), window.location.href).href;
    } catch {
      return String(url || '');
    }
  }

  function matchEndpoint(url) {
    if (!url) return null;
    for (const [key, pattern] of Object.entries(ENDPOINT_PATTERNS)) {
      if (url.includes(pattern)) return key;
    }
    return null;
  }

  function normalizeHeaders(headersInput) {
    const out = {};
    if (!headersInput) return out;
    try {
      if (typeof Headers !== 'undefined' && headersInput instanceof Headers) {
        headersInput.forEach((value, key) => {
          out[key] = value;
        });
      } else if (Array.isArray(headersInput)) {
        for (const pair of headersInput) {
          if (pair && pair.length >= 2) out[String(pair[0])] = String(pair[1]);
        }
      } else if (typeof headersInput === 'object') {
        for (const [key, value] of Object.entries(headersInput)) {
          if (value !== undefined && value !== null) out[key] = String(value);
        }
      }
    } catch {
      // ignore malformed headers
    }
    return out;
  }

  function sanitizeReplayHeaders(headers) {
    const out = {};
    for (const [k, v] of Object.entries(headers || {})) {
      if (!FORBIDDEN_REPLAY_HEADERS.has(k.toLowerCase())) {
        out[k] = v;
      }
    }
    return out;
  }

  function parseTimeToSec(value) {
    if (value === null || value === undefined || value === '') return 0;
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || value <= 0 || value >= 86400) return 0;
      return value;
    }
    const str = String(value).trim();
    if (!str) return 0;
    if (/^\d+(\.\d+)?$/.test(str)) {
      const n = Number(str);
      return Number.isFinite(n) && n > 0 && n < 86400 ? n : 0;
    }
    const parts = str.split(':').map((p) => Number(p));
    if (parts.length === 2 && parts.every((n) => Number.isFinite(n) && n >= 0)) {
      return parts[0] * 60 + parts[1];
    }
    if (parts.length === 3 && parts.every((n) => Number.isFinite(n) && n >= 0)) {
      return parts[0] * 3600 + parts[1] * 60 + parts[2];
    }
    return 0;
  }

  function findKeyTimeSec(obj, keyNames, maxDepth = 4) {
    if (!obj || typeof obj !== 'object' || maxDepth < 0) return 0;
    for (const k of keyNames) {
      if (Object.prototype.hasOwnProperty.call(obj, k)) {
        const sec = parseTimeToSec(obj[k]);
        if (sec > 0) return sec;
      }
    }
    if (maxDepth === 0) return 0;
    for (const val of Object.values(obj)) {
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        const sec = findKeyTimeSec(val, keyNames, maxDepth - 1);
        if (sec > 0) return sec;
      }
    }
    return 0;
  }

  function recordCapture(kind, reqMeta, json) {
    if (kind === 'completedReport') {
      if (json && (json.code === 200 || json.code === '200' || json.success === true)) {
        captured.lastCompletedEventAt = Date.now();
      }
      return;
    }
    captured[kind] = {
      url: reqMeta.url,
      method: reqMeta.method || 'POST',
      headers: sanitizeReplayHeaders(reqMeta.headers),
      body: reqMeta.body ?? null,
      lastData: json,
      updatedAt: Date.now(),
    };
  }

  // 1. 被动捕获 window.fetch
  if (origFetch) {
    window.fetch = function (...args) {
      const [input, init] = args;
      let url = '';
      let method = 'GET';
      let headers = {};
      let body = null;

      try {
        if (typeof input === 'string' || input instanceof URL) {
          url = resolveUrl(input);
        } else if (input && typeof input === 'object') {
          url = resolveUrl(input.url);
          if (input.method) method = String(input.method).toUpperCase();
          headers = normalizeHeaders(input.headers);
        }
        if (init && typeof init === 'object') {
          if (init.method) method = String(init.method).toUpperCase();
          if (init.headers) headers = { ...headers, ...normalizeHeaders(init.headers) };
          if (init.body !== undefined) body = init.body;
        }
      } catch {
        // ignore
      }

      const kind = matchEndpoint(url);
      const promise = origFetch(...args);
      if (kind) {
        promise
          .then((resp) => {
            if (!resp || !resp.ok) return null;
            return resp
              .clone()
              .json()
              .then((json) => recordCapture(kind, { url, method, headers, body }, json))
              .catch(() => null);
          })
          .catch(() => null);
      }
      return promise;
    };
  }

  // 2. 被动捕获 XMLHttpRequest（Axios 默认通道）
  if (typeof XMLHttpRequest !== 'undefined') {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;
    const origSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this.__zhsAutoNextMeta = {
        method: String(method || 'GET').toUpperCase(),
        url: resolveUrl(url),
        headers: {},
        body: null,
      };
      return origOpen.call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
      if (this.__zhsAutoNextMeta && name) {
        this.__zhsAutoNextMeta.headers[String(name)] = String(value);
      }
      return origSetRequestHeader.call(this, name, value);
    };

    XMLHttpRequest.prototype.send = function (body) {
      const meta = this.__zhsAutoNextMeta;
      if (meta) {
        const kind = matchEndpoint(meta.url);
        if (kind) {
          meta.body = body ?? null;
          this.addEventListener('load', function () {
            try {
              if (this.status < 200 || this.status >= 300) return;
              let json = null;
              if (this.responseType === 'json' && this.response && typeof this.response === 'object') {
                json = this.response;
              } else if (
                (!this.responseType || this.responseType === 'text') &&
                typeof this.responseText === 'string' &&
                this.responseText.trim().startsWith('{')
              ) {
                json = JSON.parse(this.responseText);
              }
              if (json) {
                recordCapture(kind, meta, json);
              }
            } catch {
              // ignore non-JSON responses
            }
          });
        }
      }
      return origSend.call(this, body);
    };
  }

  async function replayJsonRequest(cap) {
    if (!cap || !origFetch) return null;
    const init = {
      method: cap.method || 'POST',
      headers: { ...cap.headers },
      credentials: 'include',
    };
    if (cap.method !== 'GET' && cap.method !== 'HEAD' && cap.body !== null && cap.body !== undefined) {
      init.body = cap.body;
    }
    const resp = await origFetch(cap.url, init);
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return resp.json();
  }

  function extractResourceList(json) {
    if (!json || typeof json !== 'object') return [];
    const data = json.data;
    if (Array.isArray(data?.resourceList)) return data.resourceList;
    if (Array.isArray(data?.resourcesList)) return data.resourcesList;
    if (Array.isArray(data?.list)) return data.list;
    if (Array.isArray(data)) return data;
    return [];
  }

  function getItemTitle(item) {
    return String(
      item?.resourcesDetail?.resourcesName ??
        item?.resourcesDetail?.resourceName ??
        item?.resourcesDetail?.name ??
        item?.resourcesName ??
        item?.resourceName ??
        item?.name ??
        item?.title ??
        ''
    ).trim();
  }

  function getItemUid(item) {
    const uid =
      item?.resourcesDetail?.resourcesUid ??
      item?.resourcesDetail?.resourceUid ??
      item?.resourcesUid ??
      item?.resourceUid ??
      item?.id;
    return uid !== undefined && uid !== null ? String(uid) : '';
  }

  function getItemDurationSec(item) {
    return findKeyTimeSec(item, ['resourcesTime', 'duration', 'videoTime', 'totalTime'], 3);
  }

  function getItemVideoEndTimeSec(item) {
    const exact = findKeyTimeSec(item, ['videoEndTime'], 4);
    if (exact > 0) return exact;
    return findKeyTimeSec(item, ['endTime'], 4);
  }

  function getItemVideoStartTimeSec(item) {
    const exact = findKeyTimeSec(item, ['videoStartTime'], 4);
    if (exact > 0) return exact;
    return findKeyTimeSec(item, ['startTime'], 4);
  }

  function getMatchedListItem(listJson, activeTitle, activeIndex) {
    const resourceList = extractResourceList(listJson);
    if (resourceList.length === 0) return { resourceList, matchedItem: null };
    const matchedItem =
      resourceList.find((r) => getItemTitle(r) === activeTitle) ||
      (activeIndex >= 0 && activeIndex < resourceList.length ? resourceList[activeIndex] : null);
    return { resourceList, matchedItem };
  }

  function getActiveVideoMeta(activeTitle, activeIndex) {
    const { matchedItem } = getMatchedListItem(
      captured.listResource?.lastData,
      activeTitle,
      activeIndex
    );

    const endCandidates = [];
    const listEnd = matchedItem ? getItemVideoEndTimeSec(matchedItem) : 0;
    if (listEnd > 0) endCandidates.push({ sec: listEnd, source: 'list.videoEndTime' });

    let videoStartTime = matchedItem ? getItemVideoStartTimeSec(matchedItem) : 0;
    const durCandidates = [];
    const listDur = matchedItem ? getItemDurationSec(matchedItem) : 0;
    if (listDur > 0) durCandidates.push(listDur);
    let resourcesUid = matchedItem ? getItemUid(matchedItem) : '';

    // 同步读取当前选中资源的 get-node-resources-detail 响应中的 videoEndTime
    const detailData = captured.nodeResourceDetail?.lastData?.data;
    if (detailData && typeof detailData === 'object') {
      const detailTitle = getItemTitle(detailData);
      const detailUid = getItemUid(detailData);
      const matchesActive =
        !activeTitle ||
        !detailTitle ||
        detailTitle === activeTitle ||
        (resourcesUid && detailUid && detailUid === resourcesUid);

      if (matchesActive) {
        const detailEnd = getItemVideoEndTimeSec(detailData);
        const detailStart = getItemVideoStartTimeSec(detailData);
        const detailDur = getItemDurationSec(detailData);
        if (detailEnd > 0) {
          endCandidates.push({ sec: detailEnd, source: 'detail.videoEndTime' });
        }
        if (detailStart > 0 && videoStartTime === 0) {
          videoStartTime = detailStart;
        }
        if (detailDur > 0) {
          durCandidates.push(detailDur);
        }
        if (detailUid && !resourcesUid) {
          resourcesUid = detailUid;
        }
      }
    }

    // 多个候选时间存在时，取最小的那个正值
    let videoEndTime = 0;
    let source = '';
    if (endCandidates.length > 0) {
      const best = endCandidates.reduce((min, cur) => (cur.sec < min.sec ? cur : min));
      videoEndTime = best.sec;
      source = best.source;
    }

    const resourcesTime = durCandidates.length > 0 ? Math.min(...durCandidates) : 0;

    return {
      resourcesUid,
      videoStartTime,
      videoEndTime,
      resourcesTime,
      source,
    };
  }

  function flattenPrimitiveFields(item) {
    const map = {};
    if (!item || typeof item !== 'object') return map;
    const collect = (obj, prefix) => {
      if (!obj || typeof obj !== 'object') return;
      for (const [k, v] of Object.entries(obj)) {
        if (v === null || v === undefined) continue;
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          map[prefix ? `${prefix}.${k}` : k] = v;
        }
      }
    };
    collect(item, '');
    if (item.resourcesDetail && typeof item.resourcesDetail === 'object') {
      collect(item.resourcesDetail, 'resourcesDetail');
    }
    return map;
  }

  function checkExplicitItemCompletion(item) {
    const fields = flattenPrimitiveFields(item);
    const boolFlagKeyRe =
      /(^|\.)(isFinish|isFinished|finishFlag|isComplete|isCompleted|completed|studyFinished|isStudyFinish|hasFinished)$/i;
    const percentKeyRe =
      /(^|\.)(progress|studyProgress|watchProgress|finishRate|learnProgress|completeRate|percent)$/i;

    for (const [key, val] of Object.entries(fields)) {
      if (typeof val === 'string' && val.replace(/\s+/g, '') === '已完成') {
        return { completed: true, matchedField: `${key}=${val}` };
      }
      if (boolFlagKeyRe.test(key)) {
        if (val === true || val === 1 || val === '1' || val === 'true') {
          return { completed: true, matchedField: `${key}=${val}` };
        }
      }
      if (percentKeyRe.test(key)) {
        const cleaned = typeof val === 'string' ? val.replace('%', '').trim() : val;
        const num = Number(cleaned);
        if (Number.isFinite(num) && num >= 100) {
          return { completed: true, matchedField: `${key}=${val}` };
        }
      }
    }
    return { completed: false, matchedField: null };
  }

  function checkCalibratedItemCompletion(resourceList, activeItem, activeTitle, domCardsMeta) {
    if (!Array.isArray(domCardsMeta) || domCardsMeta.length === 0) {
      return { completed: false, matchedField: null };
    }
    const statusKeyHintRe = /finish|complete|study|learn|status|state|progress|rate/i;
    const completedSamples = [];
    const uncompletedSamples = [];

    for (const meta of domCardsMeta) {
      if (!meta || meta.title === activeTitle) continue;
      const item =
        resourceList.find((r) => getItemTitle(r) === meta.title) || resourceList[meta.index];
      if (!item) continue;
      const flat = flattenPrimitiveFields(item);
      if (meta.domCompleted) completedSamples.push(flat);
      else uncompletedSamples.push(flat);
    }

    if (completedSamples.length === 0 || uncompletedSamples.length === 0) {
      return { completed: false, matchedField: null };
    }

    const activeFlat = flattenPrimitiveFields(activeItem);
    const candidateKeys = Object.keys(completedSamples[0]).filter((k) => statusKeyHintRe.test(k));

    for (const key of candidateKeys) {
      const doneVal = completedSamples[0][key];
      if (doneVal === undefined) continue;
      const allDoneMatch = completedSamples.every((s) => s[key] === doneVal);
      const noneUndoneMatch = uncompletedSamples.every((s) => s[key] !== doneVal);
      if (allDoneMatch && noneUndoneMatch && activeFlat[key] === doneVal) {
        return { completed: true, matchedField: `calibrated:${key}=${doneVal}` };
      }
    }
    return { completed: false, matchedField: null };
  }

  function findKnowledgeStatsInDic(dicJson, knowledgeName) {
    if (!dicJson || !knowledgeName) return null;
    const themeList = dicJson?.data?.themeList;
    if (!Array.isArray(themeList)) return null;
    for (const theme of themeList) {
      const subThemes = Array.isArray(theme?.subThemeList) ? theme.subThemeList : [];
      for (const sub of subThemes) {
        const kps = Array.isArray(sub?.knowledgeList) ? sub.knowledgeList : [];
        for (const kp of kps) {
          if (String(kp?.knowledgeName || '').trim() === knowledgeName) {
            return {
              knowledgeId: kp.knowledgeId,
              knowledgeName: kp.knowledgeName,
              finishedResourceCount: Number(kp.finishedResourceCount),
              resourceCount: Number(kp.resourceCount),
            };
          }
        }
      }
    }
    return null;
  }

  function getCaptureSummary(knowledgeName, activeTitle, activeIndex) {
    const dicStats = captured.courseDic
      ? findKnowledgeStatsInDic(captured.courseDic.lastData, knowledgeName)
      : null;
    return {
      hasListResource: Boolean(captured.listResource),
      hasNodeDetail: Boolean(captured.nodeResourceDetail),
      hasVideoTime: Boolean(captured.videoTime),
      hasCourseDic: Boolean(captured.courseDic),
      lastCompletedEventAt: captured.lastCompletedEventAt,
      cachedBackendFinishedCount:
        dicStats && Number.isFinite(dicStats.finishedResourceCount)
          ? dicStats.finishedResourceCount
          : null,
      videoMeta: getActiveVideoMeta(activeTitle, activeIndex),
    };
  }

  async function handleBackendQuery(payload) {
    const {
      activeTitle = '',
      activeIndex = -1,
      activeKnowledgeName = '',
      baselineFinishedCount = null,
      domCardsMeta = [],
      enteredAt = 0,
    } = payload || {};

    const hasAnyCapture = Boolean(
      captured.listResource || captured.videoTime || captured.courseDic
    );
    const completedEventSeen =
      captured.lastCompletedEventAt > 0 && captured.lastCompletedEventAt > enteredAt + 3000;

    if (!hasAnyCapture && !completedEventSeen) {
      return {
        ok: false,
        completed: false,
        reason: 'no_captured_api',
        capture: getCaptureSummary(activeKnowledgeName, activeTitle, activeIndex),
      };
    }

    const errors = [];
    const [listJson, videoTimeJson, dicJson] = await Promise.all([
      captured.listResource
        ? replayJsonRequest(captured.listResource).catch((e) => {
            errors.push(`listResource:${e.message}`);
            return null;
          })
        : Promise.resolve(null),
      captured.videoTime
        ? replayJsonRequest(captured.videoTime).catch((e) => {
            errors.push(`videoTime:${e.message}`);
            return null;
          })
        : Promise.resolve(null),
      captured.courseDic
        ? replayJsonRequest(captured.courseDic).catch((e) => {
            errors.push(`courseDic:${e.message}`);
            return null;
          })
        : Promise.resolve(null),
    ]);

    if (listJson) captured.listResource.lastData = listJson;
    if (videoTimeJson) captured.videoTime.lastData = videoTimeJson;
    if (dicJson) captured.courseDic.lastData = dicJson;

    let listCompleted = false;
    let matchedField = null;

    const { resourceList, matchedItem } = getMatchedListItem(
      listJson || captured.listResource?.lastData,
      activeTitle,
      activeIndex
    );

    const videoMeta = getActiveVideoMeta(activeTitle, activeIndex);
    const resourcesUid = videoMeta.resourcesUid;
    const positiveTotals = [videoMeta.videoEndTime, videoMeta.resourcesTime].filter((v) => v > 0);
    const totalSec = positiveTotals.length > 0 ? Math.min(...positiveTotals) : 0;
    let watchedSec = null;

    if (matchedItem) {
      const explicitRes = checkExplicitItemCompletion(matchedItem);
      if (explicitRes.completed) {
        listCompleted = true;
        matchedField = explicitRes.matchedField;
      } else {
        const calibratedRes = checkCalibratedItemCompletion(
          resourceList,
          matchedItem,
          activeTitle,
          domCardsMeta
        );
        if (calibratedRes.completed) {
          listCompleted = true;
          matchedField = calibratedRes.matchedField;
        }
      }
    }

    if (
      videoTimeJson &&
      videoTimeJson.data &&
      resourcesUid &&
      videoTimeJson.data[resourcesUid] !== undefined
    ) {
      const sec = Number(videoTimeJson.data[resourcesUid]);
      if (Number.isFinite(sec)) watchedSec = sec;
    }

    let dicCompleted = false;
    let backendFinishedCount = null;
    let backendResourceCount = null;
    const dicStats = findKnowledgeStatsInDic(dicJson, activeKnowledgeName);
    if (dicStats && Number.isFinite(dicStats.finishedResourceCount)) {
      backendFinishedCount = dicStats.finishedResourceCount;
      backendResourceCount = dicStats.resourceCount;
      if (
        typeof baselineFinishedCount === 'number' &&
        Number.isFinite(baselineFinishedCount) &&
        backendFinishedCount > baselineFinishedCount
      ) {
        dicCompleted = true;
      }
    }

    const completed = Boolean(listCompleted || dicCompleted || completedEventSeen);
    const reasons = [];
    if (listCompleted) reasons.push(`资源列表字段(${matchedField})`);
    if (dicCompleted) reasons.push(`目录完成数增长(${baselineFinishedCount}→${backendFinishedCount})`);
    if (completedEventSeen) reasons.push('页面已上报完成(studyRecord/completed)');

    return {
      ok: errors.length === 0 || Boolean(listJson || videoTimeJson || dicJson || completedEventSeen),
      completed,
      reason: completed
        ? reasons.join(' + ')
        : errors.length > 0 && !listJson && !videoTimeJson && !dicJson
          ? `请求失败(${errors.join(', ')})`
          : '后端尚未标记完成',
      details: {
        listCompleted,
        dicCompleted,
        completedEventSeen,
        matchedField,
        resourcesUid,
        watchedSec,
        totalSec,
        videoEndTime: videoMeta.videoEndTime,
        backendFinishedCount,
        backendResourceCount,
        errors,
      },
      capture: getCaptureSummary(activeKnowledgeName, activeTitle, activeIndex),
    };
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.channel !== CHANNEL || msg.direction !== 'to-page') return;

    if (msg.type === 'GET_CAPTURE_STATUS') {
      window.postMessage(
        {
          channel: CHANNEL,
          direction: 'to-content',
          requestId: msg.requestId,
          result: {
            ok: true,
            capture: getCaptureSummary(
              msg.payload?.activeKnowledgeName || '',
              msg.payload?.activeTitle || '',
              msg.payload?.activeIndex ?? -1
            ),
          },
        },
        '*'
      );
      return;
    }

    if (msg.type === 'QUERY_BACKEND') {
      handleBackendQuery(msg.payload)
        .then((result) => {
          window.postMessage(
            {
              channel: CHANNEL,
              direction: 'to-content',
              requestId: msg.requestId,
              result,
            },
            '*'
          );
        })
        .catch((err) => {
          window.postMessage(
            {
              channel: CHANNEL,
              direction: 'to-content',
              requestId: msg.requestId,
              result: {
                ok: false,
                completed: false,
                reason: `异常: ${err?.message || String(err)}`,
                capture: getCaptureSummary(
                  msg.payload?.activeKnowledgeName || '',
                  msg.payload?.activeTitle || '',
                  msg.payload?.activeIndex ?? -1
                ),
              },
            },
            '*'
          );
        });
    }
  });
})();
