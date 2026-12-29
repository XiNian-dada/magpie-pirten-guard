(() => {
  const $ = (id) => document.getElementById(id);
  const Form = globalThis.PirtenGuardOptionsForm || globalThis.PirtenOptionsForm;
  const KNOWN_SERVICES = new Set(['magpie-pirten-guard', 'magpie-pirten-continuation']);
  const SAVE_COOLDOWN_MS = 1100;
  let visible = true;
  let timer = null;
  let loadedOptions = null;
  let optionsBridgeReady = false;
  let savingOptions = false;
  let dirtyOptions = false;
  let lastSaveAt = 0;

  function readSnapshotGlobal() {
    const snap = globalThis.__PIRTEN_GUARD_DATA__ || globalThis.__PIRTEN_CONT_DATA__ || null;
    return snap && KNOWN_SERVICES.has(snap.service) ? snap : null;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).slice(5, 19);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function fmtMs(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
    return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
  }

  function fmtBytes(n) {
    if (!n) return '0';
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    if (n >= 1024) return `${Math.round(n / 1024)} KB`;
    return `${n} B`;
  }

  function categoryTag(cat, status) {
    if (cat === 'ok') return el('span', 'tag ok', `${status} 正常`);
    if (cat === 'session_100') return el('span', 'tag err', '400 100轮上限');
    if (cat === 'context_250k') return el('span', 'tag err', '400 250K上限');
    if (cat === 'invalid_history_ref') return el('span', 'tag err', '400 上下文引用无效');
    if (cat === 'sensitive_blocked') return el('span', 'tag err', '400 敏感拦截');
    if (cat === 'image_blocked') return el('span', 'tag err', '400 非文本拦截');
    if (cat === 'no_subscription') return el('span', 'tag warn', '403 无订阅');
    if (cat === 'cancelled') return el('span', 'tag warn', '499 已取消');
    return el('span', 'tag err', `${status || 'err'} 异常`);
  }

  function sessionStateTag(state, warnAt) {
    if (state === 'limit') return el('span', 'tag limit', '已达 100 轮上限');
    if (state === 'warn') return el('span', 'tag warn', `≥${warnAt} 轮 · 建议收尾`);
    if (state === 'rotate') return el('span', 'tag ok', '达到轮换阈值');
    if (state === 'near') return el('span', 'tag near', '接近轮换阈值');
    return null;
  }

  function render(data) {
    const cfg = data.config || {};
    const relay = data.relay || {};
    const routing = data.routing || {};
    const sessions = data.sessions || { total: 0, maxCount: 0, warnCount: 0, limitCount: 0, items: [] };
    const media = data.mediaCache || { count: 0, totalKB: 0 };
    const usage = data.usage || { counts: {}, recent: [] };
    const uc = usage.counts || {};
    const warnTurns = cfg.warnTurns ?? 80;
    const rotateEvery = cfg.rotateEvery ?? 0;
    const turnCap = rotateEvery > 0 ? rotateEvery : 100;
    const guardEnabled = loadedOptions
      ? (loadedOptions.enabled !== false && loadedOptions.redactSecrets !== false)
      : (cfg.enabled !== false && cfg.redactSecrets !== false);

    const relayPill = $('relayPill');
    relayPill.textContent = relay.ready ? `中继运行中 :${relay.port}` : '中继未就绪';
    relayPill.className = `pill ${relay.ready ? 'on' : 'off'}`;

    const routePill = $('routePill');
    if (routing.routedToRelay === true) {
      routePill.textContent = 'pirten 已接入中继';
      routePill.className = 'pill on';
    } else if (routing.routedToRelay === false) {
      routePill.textContent = 'pirten 未指向中继';
      routePill.className = 'pill warn';
    } else {
      routePill.textContent = '路由状态未知';
      routePill.className = 'pill';
    }

    const guardPill = $('guardPill');
    guardPill.textContent = guardEnabled ? '出站脱敏已启用' : '出站脱敏未启用';
    guardPill.className = `pill ${guardEnabled ? 'on' : 'warn'}`;

    $('subtitle').textContent =
      `出站脱敏 · 媒体策略 ${cfg.visionMode || 'cache'} · ${warnTurns} 轮收尾提醒 · 支持 /v1/models 透传 · 更新于 ${fmtTime(data.generatedAt)}`;

    const warnCount = sessions.warnCount ?? 0;
    const limitCount = sessions.limitCount ?? 0;
    const notice = $('noticeBanner');
    notice.className = 'notice';
    if (routing.routedToRelay === false) {
      notice.hidden = false;
      notice.textContent = `当前 pirten 供应商指向 ${routing.endpointLabel || '非本地地址'}，尚未切到 http://127.0.0.1:${relay.port || 18886}/v1。`;
    } else if (!relay.ready) {
      notice.hidden = false;
      notice.className = 'notice err';
      notice.textContent = '本地中继尚未处于就绪状态；可在 Magpie 插件列表重启本插件或查看日志。';
    } else if (warnCount > 0) {
      notice.hidden = false;
      notice.textContent = `有 ${warnCount} 个追踪会话已达 ≥${warnTurns} 轮，建议尽快收尾并新开会话，避免触发 Pirten 100 轮硬上限。`;
    } else {
      notice.hidden = true;
      notice.textContent = '';
    }

    $('kpiSession').textContent = `${sessions.maxCount ?? 0} / ${turnCap}`;
    $('kpiSessionMeta').textContent =
      `追踪会话 ${sessions.total ?? 0} · ≥${warnTurns}轮待收尾 ${warnCount} · 达上限 ${limitCount} · 并发 ${relay.active ?? 0}`;

    $('kpiRelay').textContent = `${relay.requests ?? 0} 次`;
    $('kpiRelayMeta').textContent =
      `尝试 ${relay.attempts ?? 0} · 取消 ${relay.cancelled ?? 0} · 失败 ${relay.failed ?? 0} · /v1/models 透传已开启`;

    $('kpiMedia').textContent = `${media.count ?? 0} 项 · ${media.totalKB ?? 0} KB`;
    $('kpiMediaMeta').textContent =
      `策略 ${cfg.visionMode || 'cache'} · 转换 ${relay.imagesConverted ?? 0} · 命中 ${relay.imagesCacheHits ?? 0} · 跳过 ${relay.imagesSkipped ?? 0} · 失败 ${relay.imagesFailed ?? 0}`;

    $('kpiUsage').textContent = `${uc.ok ?? 0} / ${uc.total ?? 0}`;
    $('kpiUsageMeta').textContent =
      `敏感 ${uc.sensitiveBlocked ?? 0} · 非文本 ${uc.imageBlocked ?? 0} · 100轮 ${uc.session100 ?? 0} · 250K ${uc.context250k ?? 0} · 403 ${uc.noSub403 ?? 0} · 取消 ${uc.cancelled ?? 0}`;

    const sessionList = $('sessionList');
    sessionList.textContent = '';
    const sItems = Array.isArray(sessions.items) ? sessions.items : [];
    $('sessionEmpty').hidden = sItems.length > 0;
    for (const s of sItems) {
      const row = el('div', 'session-row');
      const top = el('div', 'session-top');
      top.appendChild(el('span', 'mono', `#${s.idShort}`));
      const right = el('div', 'session-right');
      const badge = sessionStateTag(s.state, s.warnAt ?? warnTurns);
      if (badge) right.appendChild(badge);
      const itemLimit = s.limit ?? (s.rotateEvery > 0 ? s.rotateEvery : 100);
      right.appendChild(el('span', 'mono', `${s.count} / ${itemLimit}（余 ${s.remaining}）`));
      top.appendChild(right);
      const track = el('div', 'bar-track');
      const fillClass = s.state && s.state !== 'ok' ? `bar-fill ${s.state}` : 'bar-fill';
      const fill = el('div', fillClass);
      fill.style.width = `${Math.min(100, Math.round((s.ratio || 0) * 100))}%`;
      track.appendChild(fill);
      row.appendChild(top);
      row.appendChild(track);
      sessionList.appendChild(row);
    }

    const rBody = $('relayEventBody');
    rBody.textContent = '';
    const rEvents = Array.isArray(data.recentRelayEvents) ? data.recentRelayEvents : [];
    $('relayEventEmpty').hidden = rEvents.length > 0;
    for (const ev of rEvents) {
      const tr = el('tr');
      tr.appendChild(el('td', 'mono', fmtTime(ev.time)));
      const stTd = el('td');
      stTd.appendChild(categoryTag(ev.category || (ev.status < 300 ? 'ok' : 'other_err'), ev.status));
      tr.appendChild(stTd);
      tr.appendChild(el('td', 'mono', ev.imagesConverted ? `+${ev.imagesConverted}` : ev.imagesFailed ? `失${ev.imagesFailed}` : '0'));
      tr.appendChild(el('td', 'mono', fmtMs(ev.ms)));
      rBody.appendChild(tr);
    }

    const uBody = $('usageBody');
    uBody.textContent = '';
    const uEvents = Array.isArray(usage.recent) ? usage.recent : [];
    $('usageEmpty').hidden = uEvents.length > 0;
    for (const ev of uEvents) {
      const tr = el('tr');
      tr.appendChild(el('td', 'mono', fmtTime(ev.time)));
      const stTd = el('td');
      stTd.appendChild(categoryTag(ev.category, ev.status));
      tr.appendChild(stTd);
      tr.appendChild(el('td', 'mono', fmtBytes(ev.imageBytes)));
      tr.appendChild(el('td', 'mono', fmtMs(ev.ms)));
      uBody.appendChild(tr);
    }

    $('cfgMeta').textContent = data.relayReused ? '已复用现有中继进程' : '由 Magpie 插件宿主托管';
    const grid = $('cfgGrid');
    grid.textContent = '';
    const redactSummary = loadedOptions
      ? `内置=${loadedOptions.redactSecrets !== false ? '开' : '关'} · 词条 ${Array.isArray(loadedOptions.redactTerms) ? loadedOptions.redactTerms.length : 0} · 正则 ${Array.isArray(loadedOptions.redactPatterns) ? loadedOptions.redactPatterns.length : 0}`
      : `内置=${cfg.redactSecrets !== false ? '开' : '关'}（完整规则见下方本机配置）`;
    const providerLabel = loadedOptions && Array.isArray(loadedOptions.providerIds) && loadedOptions.providerIds.length
      ? loadedOptions.providerIds.join(', ')
      : (Array.isArray(cfg.providerIds) && cfg.providerIds.length ? cfg.providerIds.join(', ') : 'pirten, pirten-2');
    const foldEnabled = loadedOptions ? loadedOptions.foldEnabled === true : cfg.foldEnabled === true;
    const legacyState = (!foldEnabled && rotateEvery === 0)
      ? '已关闭（推荐）'
      : `fold=${foldEnabled} · rotateEvery=${rotateEvery}`;
    const pairs = [
      ['上游基准地址', cfg.upstreamLabel || 'https://free.pirten.com/v1'],
      ['本地监听地址', `http://127.0.0.1:${relay.port || cfg.port || 18886}/v1`],
      ['开放路径', 'POST /v1/responses · GET /v1/models · GET /health'],
      ['当前 pirten 地址', routing.endpointLabel || '—'],
      ['生效供应商', providerLabel],
      ['出站脱敏', redactSummary],
      ['媒体预处理策略', cfg.visionMode || 'cache'],
      ['收尾提醒 / 兼容折叠', `${warnTurns} 轮提醒 · ${legacyState}`],
    ];
    for (const [k, v] of pairs) {
      const item = el('div', 'kv-item');
      item.appendChild(el('span', 'kv-k', k));
      item.appendChild(el('span', 'mono', v));
      grid.appendChild(item);
    }
  }

  function setFormMsg(text, kind) {
    const node = $('cfgFormMsg');
    if (!node) return;
    node.textContent = text || '';
    node.className = kind ? `form-msg ${kind}` : 'form-msg';
  }

  function updateEditorButtons() {
    const saveBtn = $('cfgSaveBtn');
    const reloadBtn = $('cfgReloadBtn');
    if (saveBtn) saveBtn.disabled = !optionsBridgeReady || savingOptions;
    if (reloadBtn) reloadBtn.disabled = !optionsBridgeReady || savingOptions;
  }

  function fillOptionsForm(opts) {
    if (!Form) return;
    const values = Form.formatFormValues(opts);
    $('optEnabled').checked = values.enabled;
    $('optFoldEnabled').checked = values.foldEnabled;
    $('optRedactSecrets').checked = values.redactSecrets;
    $('optStripCont').checked = values.stripContinuationFields;
    $('optRotateCacheKey').checked = values.rotatePromptCacheKey;
    $('optProviderIds').value = values.providerIdsText;
    $('optWarnTurns').value = values.warnTurns;
    $('optTriggerTurns').value = values.triggerTurns;
    $('optMaxRetainedTurns').value = values.maxRetainedTurns;
    $('optRotateEvery').value = values.rotateEvery;
    $('optVisionMode').value = values.visionMode;
    $('optRedactTerms').value = values.redactTermsText;
    $('optRedactPatterns').value = values.redactPatternsText;
    dirtyOptions = false;
  }

  function readOptionsForm() {
    return {
      enabled: $('optEnabled').checked,
      foldEnabled: $('optFoldEnabled').checked,
      redactSecrets: $('optRedactSecrets').checked,
      stripContinuationFields: $('optStripCont').checked,
      rotatePromptCacheKey: $('optRotateCacheKey').checked,
      providerIdsText: $('optProviderIds').value,
      warnTurns: $('optWarnTurns').value,
      triggerTurns: $('optTriggerTurns').value,
      maxRetainedTurns: $('optMaxRetainedTurns').value,
      rotateEvery: $('optRotateEvery').value,
      visionMode: $('optVisionMode').value,
      redactTermsText: $('optRedactTerms').value,
      redactPatternsText: $('optRedactPatterns').value,
    };
  }

  async function loadPluginOptions(showFeedback = false) {
    const getter = globalThis.magpie?.options?.get;
    const setter = globalThis.magpie?.options?.set;
    if (typeof getter !== 'function' || typeof setter !== 'function') {
      optionsBridgeReady = false;
      $('cfgEditorStatus').textContent = '当前环境未接入 Magpie 配置桥接（只读）';
      setFormMsg('请在 Magpie 窗口侧边页打开以直接修改配置。', 'warn');
      updateEditorButtons();
      return;
    }
    optionsBridgeReady = true;
    try {
      const opts = await getter();
      loadedOptions = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
      fillOptionsForm(loadedOptions);
      $('cfgEditorStatus').textContent = '已读取本机选项';
      if (showFeedback) setFormMsg('已重新读取最新配置。', 'ok');
      const snap = readSnapshotGlobal();
      if (snap) render(snap);
    } catch (err) {
      $('cfgEditorStatus').textContent = '读取失败';
      setFormMsg(`读取插件选项失败：${err?.message || err}`, 'err');
    }
    updateEditorButtons();
  }

  async function savePluginOptions(event) {
    event.preventDefault();
    if (!optionsBridgeReady || savingOptions || !Form) return;
    const setter = globalThis.magpie?.options?.set;
    if (typeof setter !== 'function') return;
    const validation = Form.parseAndValidateForm(readOptionsForm());
    if (!validation.ok) {
      setFormMsg(validation.error, 'err');
      return;
    }
    const elapsed = Date.now() - lastSaveAt;
    if (elapsed < SAVE_COOLDOWN_MS) {
      setFormMsg(`保存过快，请 ${((SAVE_COOLDOWN_MS - elapsed) / 1000).toFixed(1)}s 后重试。`, 'warn');
      return;
    }
    savingOptions = true;
    updateEditorButtons();
    $('cfgEditorStatus').textContent = '保存中…';
    setFormMsg('正在写入本机插件选项…', '');
    try {
      const merged = Form.mergeOptions(loadedOptions, validation.patch);
      lastSaveAt = Date.now();
      const saved = await setter(merged);
      loadedOptions = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : merged;
      fillOptionsForm(loadedOptions);
      $('cfgEditorStatus').textContent = `已保存（${fmtTime(new Date().toISOString())}）`;
      setFormMsg('配置已保存；如变更了中继/脱敏设置，Magpie 可能会短暂重载托管中继。', 'ok');
      const snap = readSnapshotGlobal();
      if (snap) render(snap);
      setTimeout(refresh, 1500);
    } catch (err) {
      $('cfgEditorStatus').textContent = '保存失败';
      setFormMsg(`保存失败：${err?.message || err}`, 'err');
    } finally {
      savingOptions = false;
      updateEditorButtons();
    }
  }

  function reloadDataScript() {
    return new Promise((resolve) => {
      try {
        const old = document.getElementById('pc-data-reload');
        if (old) old.remove();
        const s = document.createElement('script');
        s.id = 'pc-data-reload';
        s.src = `data.js?t=${Date.now()}`;
        s.onload = () => resolve(readSnapshotGlobal());
        s.onerror = () => resolve(readSnapshotGlobal());
        document.head.appendChild(s);
      } catch {
        resolve(readSnapshotGlobal());
      }
    });
  }

  async function refresh() {
    const snap = await reloadDataScript();
    if (snap) render(snap);
  }

  $('refreshBtn').addEventListener('click', refresh);
  $('cfgForm').addEventListener('submit', savePluginOptions);
  $('cfgReloadBtn').addEventListener('click', () => loadPluginOptions(true));
  $('cfgForm').addEventListener('input', () => {
    if (!optionsBridgeReady || dirtyOptions) return;
    dirtyOptions = true;
    $('cfgEditorStatus').textContent = '有未保存修改';
  });
  $('cfgForm').addEventListener('change', () => {
    if (!optionsBridgeReady || dirtyOptions) return;
    dirtyOptions = true;
    $('cfgEditorStatus').textContent = '有未保存修改';
  });

  const boot = async () => {
    const initial = readSnapshotGlobal();
    if (initial) render(initial);
    if (globalThis.magpie) {
      if (globalThis.magpie.ready) {
        try { await globalThis.magpie.ready; } catch {}
      }
      if (typeof globalThis.magpie.onVisibility === 'function') {
        globalThis.magpie.onVisibility((vis) => {
          visible = Boolean(vis);
          if (visible) refresh();
        });
      }
    }
    await loadPluginOptions(false);
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      if (visible) refresh();
    }, 3000);
  };

  boot();
})();
