import { renderDetail, renderQueue as renderQueueView } from './view.js';
import { filterItems, hasTerms, parseSearchTerms } from './search.js';
import { notifyApproval, playSound, stopSound, stopTitleBlink } from './notify.js';

const queueEl = document.getElementById('queue');
const detailEl = document.getElementById('detail');
const detailBodyEl = document.getElementById('detail-body');
const detailFindEl = document.getElementById('detail-find');
const detailFindInput = document.getElementById('detail-find-input');
const detailFindCount = document.getElementById('detail-find-count');
const detailFindPrev = document.getElementById('detail-find-prev');
const detailFindNext = document.getElementById('detail-find-next');
const detailFindClose = document.getElementById('detail-find-close');
const connEl = document.getElementById('conn');
const searchInput = document.getElementById('search');
const searchClearBtn = document.getElementById('search-clear');
const searchSummaryEl = document.getElementById('search-summary');

const state = {
  pending: [],
  history: [],
  historyTotal: 0,
  historyLimit: 50,
  search: '',
  matchIds: null,
  snippets: null,
};
let searchSeq = 0;
let searchTimer = null;
let selectedId = null;
let selectedItem = null;
let extendUsed = 0;
let extendMax = 3;
let settings = null;
let source = null;
let retryTimer = null;
let refreshing = false;
let refreshQueued = false;
let detailSeq = 0;
let detailFindQuery = '';
let detailFindFromGlobal = false;
let detailHits = [];
let detailHitIndex = 0;

function setConnection(text, ok) {
  connEl.textContent = text;
  connEl.classList.toggle('ok', ok);
  connEl.classList.toggle('no', !ok);
}

async function readJson(response) {
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error ?? `HTTP ${response.status}`);
  }
  return data;
}

async function post(path, body) {
  return readJson(
    await fetch(path, {
      method: 'POST',
      headers: { 'X-AMC': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

async function loadSettings() {
  try {
    const data = await readJson(await fetch('/api/settings'));
    settings = data.settings;
    extendMax = settings?.agent?.extendMax ?? 3;
  } catch {
    settings = null;
  }
}

function markSelected() {
  for (const item of queueEl.querySelectorAll('.item')) {
    item.classList.toggle('selected', item.dataset.id === selectedId);
  }
}

function refreshDetailHits(scroll = false) {
  detailHits = Array.from(detailBodyEl.querySelectorAll('mark.hit'));
  const total = detailHits.length;
  if (detailHitIndex >= total) {
    detailHitIndex = 0;
  }
  detailHits.forEach((mark, index) => {
    mark.classList.toggle('current', index === detailHitIndex);
  });
  const hasQuery = hasTerms(parseSearchTerms(detailFindQuery));
  detailFindCount.textContent = hasQuery
    ? total === 0
      ? '无匹配'
      : `${detailHitIndex + 1} / ${total}`
    : '';
  detailFindPrev.disabled = total === 0;
  detailFindNext.disabled = total === 0;
  if (scroll && total > 0) {
    detailHits[detailHitIndex].scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
}

function moveDetailHit(step) {
  const total = detailHits.length;
  if (total === 0) {
    return;
  }
  detailHitIndex = (detailHitIndex + step + total) % total;
  refreshDetailHits(true);
}

function setDetailFind(query, fromGlobal = false, show = true, render = true) {
  detailFindQuery = query;
  detailFindFromGlobal = fromGlobal;
  detailFindInput.value = query;
  detailFindEl.hidden = !show && !query;
  detailHitIndex = 0;
  if (render) {
    renderSelected();
  }
}

function renderSelected() {
  if (!selectedItem) {
    detailBodyEl.innerHTML = '<p class="empty">选择左侧条目查看详情</p>';
    refreshDetailHits();
    return;
  }
  const terms = parseSearchTerms(detailFindQuery);
  detailBodyEl.innerHTML = renderDetail(selectedItem, {
    extendMax,
    extendUsed,
    highlight: terms.include,
  });
  refreshDetailHits(hasTerms(terms));
}

async function loadDetail() {
  const seq = ++detailSeq;
  if (!selectedId) {
    selectedItem = null;
    renderSelected();
    return;
  }
  const requestedId = selectedId;
  const pending = state.pending.find((item) => item.id === requestedId);
  if (pending) {
    selectedItem = pending;
    renderSelected();
  }
  try {
    const item = await readJson(
      await fetch(`/api/history/${encodeURIComponent(requestedId)}`),
    );
    if (seq !== detailSeq || selectedId !== requestedId) {
      return;
    }
    selectedItem = item;
    const idx = state.pending.findIndex((x) => x.id === requestedId);
    if (idx >= 0) state.pending[idx] = item;
  } catch {
    if (seq !== detailSeq || selectedId !== requestedId) {
      return;
    }
    if (!pending) {
      selectedItem = null;
      detailBodyEl.innerHTML = '<p class="empty">条目已不可用（可能已被历史裁剪）</p>';
      refreshDetailHits();
      return;
    }
  }
  renderSelected();
}

function renderQueue() {
  queueEl.innerHTML = renderQueueView(state, {
    query: state.search,
    matchIds: state.matchIds,
    snippets: state.snippets,
    historyTotal: state.historyTotal,
  });
  markSelected();
  const terms = parseSearchTerms(state.search);
  if (hasTerms(terms)) {
    const count =
      filterItems(state.pending, terms, state.matchIds).length +
      filterItems(state.history, terms, state.matchIds).length;
    searchSummaryEl.textContent = `匹配 ${count} 条`;
  } else {
    searchSummaryEl.textContent = '';
  }
}

async function runServerSearch() {
  const query = state.search;
  if (!hasTerms(parseSearchTerms(query))) {
    state.matchIds = null;
    state.snippets = null;
    renderQueue();
    return;
  }
  const seq = ++searchSeq;
  try {
    const data = await readJson(await fetch(`/api/search?q=${encodeURIComponent(query)}`));
    if (seq !== searchSeq || state.search !== query) {
      return;
    }
    state.matchIds = new Set(Array.isArray(data.ids) ? data.ids : []);
    state.snippets = data.snippets && typeof data.snippets === 'object' ? data.snippets : null;
  } catch {
    if (seq !== searchSeq || state.search !== query) {
      return;
    }
    state.matchIds = null;
    state.snippets = null;
  }
  renderQueue();
}

function onSearchInput(immediate = false) {
  state.search = searchInput.value;
  state.matchIds = null;
  state.snippets = null;
  ++searchSeq;
  renderQueue();
  if (detailFindFromGlobal) {
    setDetailFind(state.search, true, hasTerms(parseSearchTerms(state.search)));
  }
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => {
    void runServerSearch();
  }, immediate ? 0 : 180);
}

function clearSearch() {
  searchInput.value = '';
  onSearchInput(true);
}

async function refresh() {
  if (refreshing) {
    refreshQueued = true;
    return;
  }
  refreshing = true;
  try {
    const data = await readJson(await fetch(`/api/state?historyLimit=${state.historyLimit}`));
    state.pending = Array.isArray(data.pending) ? data.pending : [];
    state.history = Array.isArray(data.history) ? data.history : [];
    state.historyTotal = Number.isFinite(data.historyTotal) ? data.historyTotal : state.history.length;
    renderQueue();
    if (hasTerms(parseSearchTerms(state.search))) {
      void runServerSearch();
    }
    await loadDetail();
  } catch {
    setConnection('无法连接 daemon', false);
  } finally {
    refreshing = false;
    if (refreshQueued) {
      refreshQueued = false;
      refresh();
    }
  }
}

function notifyIfNeeded(item) {
  if (!settings) {
    return;
  }
  try {
    notifyApproval(item, settings, {
      onCustomMissing: () => console.warn('自定义音频已丢失，已回退内置音'),
    });
  } catch {
  }
}

async function connectEvents() {
  window.clearTimeout(retryTimer);
  if (source) {
    source.close();
    source = null;
  }
  try {
    const { token } = await post('/api/sse-token', {});
    const next = new EventSource(`/events?token=${encodeURIComponent(token)}`);
    source = next;
    next.onopen = () => setConnection('已连接', true);
    next.onmessage = () => {
      refresh();
    };
    next.addEventListener('approval-created', (event) => {
      setConnection('已连接', true);
      let item = null;
      try {
        item = JSON.parse(event.data);
        // 开启 AI 审核时，创建阶段先不打扰用户；只有 AI 标记有问题或审核失败才提醒。
        const ai = item?.aiReview;
        const waitForAi = Boolean(ai) && (ai.status === 'reviewing' || ai.status === 'allowed');
        if (!waitForAi) {
          notifyIfNeeded(item);
        }
      } catch {
      }
      if (item && typeof item.id === 'string') {
        state.pending = [item, ...state.pending.filter((x) => x.id !== item.id)];
        state.history = state.history.filter((x) => x.id !== item.id);
        renderQueue();
        if (selectedId === item.id) {
          loadDetail();
        }
      }
      refresh();
    });
    next.addEventListener('approval-attention', (event) => {
      setConnection('已连接', true);
      try {
        notifyIfNeeded(JSON.parse(event.data));
      } catch {
      }
      refresh();
    });
    for (const name of [
      'approval-warn',
      'approval-resolved',
      'settings-changed',
      'heartbeat',
    ]) {
      next.addEventListener(name, async (event) => {
        setConnection('已连接', true);
        if (name === 'heartbeat') {
          return;
        }
        if (name === 'settings-changed') {
          await loadSettings();
        }
        if (name === 'approval-warn' && settings?.sound?.enabled) {
          const timeoutSeconds = settings.timeout?.timeoutSeconds;
          playSound(settings.sound, {
            timeoutSeconds: timeoutSeconds > 0 ? timeoutSeconds : 60,
          });
        }
        if (name === 'approval-resolved') {
          stopSound();
          stopTitleBlink();
          try {
            const item = JSON.parse(event.data);
            if (item && typeof item.id === 'string') {
              state.pending = state.pending.filter((x) => x.id !== item.id);
              state.history = [item, ...state.history.filter((x) => x.id !== item.id)];
              renderQueue();
              if (selectedId === item.id) {
                loadDetail();
              }
            }
          } catch {
          }
        }
        refresh();
      });
    }
    next.onerror = () => {
      setConnection('连接断开，重试中…', false);
      next.close();
      if (source === next) {
        source = null;
      }
      retryTimer = window.setTimeout(connectEvents, 3000);
    };
  } catch {
    setConnection('连接断开，重试中…', false);
    retryTimer = window.setTimeout(connectEvents, 3000);
  }
}

queueEl.addEventListener('click', (event) => {
  if (event.target.closest('#load-more-history')) {
    state.historyLimit = Math.min(2000, state.historyLimit + 300);
    refresh();
    return;
  }
  const item = event.target.closest('.item');
  if (!item) {
    return;
  }
  selectedId = item.dataset.id ?? null;
  extendUsed = 0;
  // 从全局搜索结果点进来时，把关键词带进详情查找条，直接高亮并定位命中处。
  const globalTerms = parseSearchTerms(state.search);
  setDetailFind(hasTerms(globalTerms) ? state.search : '', true, hasTerms(globalTerms), false);
  markSelected();
  loadDetail();
});

queueEl.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') {
    return;
  }
  const item = event.target.closest('.item');
  if (!item) {
    return;
  }
  event.preventDefault();
  item.click();
});

detailEl.addEventListener('click', async (event) => {
  const button = event.target.closest('[data-action]');
  if (!button || !selectedId) {
    return;
  }
  const action = button.dataset.action;
  button.disabled = true;
  try {
    if (action === 'extend') {
      const result = await post('/api/extend', { id: selectedId });
      if (result.ok) {
        extendUsed += 1;
      } else {
        extendUsed = extendMax;
        window.alert('无法再延长（已达上限或条目已处理）');
      }
      await refresh();
      return;
    }
    let reason = null;
    if (action === 'deny') {
      reason = window.prompt('拒绝原因（可留空）', '');
      if (reason === null) {
        button.disabled = false;
        return;
      }
    }
    const result = await post('/api/decide', {
      id: selectedId,
      decision: action === 'allow' ? 'allow' : 'deny',
      reason,
    });
    if (!result.ok) {
      window.alert('该条目已处理，决策未生效');
    }
    await refresh();
  } catch (error) {
    button.disabled = false;
    window.alert(error instanceof Error ? error.message : String(error));
  }
});

detailFindInput.addEventListener('input', () => {
  detailFindQuery = detailFindInput.value;
  detailFindFromGlobal = false;
  detailHitIndex = 0;
  detailFindEl.hidden = false;
  if (!detailFindQuery) {
    detailFindCount.textContent = '';
  }
  renderSelected();
});
detailFindInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    moveDetailHit(event.shiftKey ? -1 : 1);
  } else if (event.key === 'Escape') {
    event.preventDefault();
    setDetailFind('', false, false);
  }
});
detailFindPrev.addEventListener('click', () => moveDetailHit(-1));
detailFindNext.addEventListener('click', () => moveDetailHit(1));
detailFindClose.addEventListener('click', () => {
  setDetailFind('', false, false);
  searchInput.focus();
});

searchInput.addEventListener('input', () => onSearchInput());
searchClearBtn.addEventListener('click', () => {
  clearSearch();
  searchInput.focus();
});
window.addEventListener('keydown', (event) => {
  const target = event.target;
  const typing =
    target instanceof HTMLElement &&
    (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));
  if (event.key === '/' && !typing && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault();
    searchInput.focus();
    searchInput.select();
  } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    searchInput.focus();
    searchInput.select();
  } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
    if (selectedItem) {
      event.preventDefault();
      detailFindEl.hidden = false;
      detailFindInput.focus();
      detailFindInput.select();
    }
  } else if (event.key === 'Escape' && target === searchInput) {
    if (searchInput.value) {
      clearSearch();
    } else {
      searchInput.blur();
    }
  }
});

loadSettings().then(refresh).then(connectEvents);
