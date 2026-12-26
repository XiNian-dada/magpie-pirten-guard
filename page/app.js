(() => {
  const $ = (id) => document.getElementById(id);
  const Form = globalThis.PirtenOptionsForm;
  const SAVE_COOLDOWN_MS = 1100;
  let visible = true;
  let timer = null;
  let loadedOptions = null;
  let optionsBridgeReady = false;
  let savingOptions = false;
  let dirtyOptions = false;
  let lastSaveAt = 0;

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
    if (cat === 'session_100') return el('span', 'tag err', '400 100次/轮上限');
    if (cat === 'context_250k') return el('span', 'tag err', '400 250K上限');
    if (cat === 'sensitive_blocked') return el('span', 'tag err', '400 敏感内容拦截');
    if (cat === 'image_blocked') return el('span', 'tag err', '400 图片拦截');
    if (cat === 'no_subscription') return el('span', 'tag warn', '403 无订阅');
    if (cat === 'cancelled') return el('span', 'tag warn', '499 已取消');
    return el('span', 'tag err', `${status || 'err'} 异常`);
  }

  function render(data) {
    const cfg = data.config || {};
    const relay = data.relay || {};
    const routing = data.routing || {};
    const sessions = data.sessions || { total: 0, maxCount: 0, items: [] };
    const media = data.mediaCache || { count: 0, totalKB: 0 };
    const usage = data.usage || { counts: {}, recent: [] };
    const uc = usage.counts || {};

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

    $('subtitle').textContent =
      `折叠阈值 ${cfg.triggerTurns ?? 90}→${cfg.maxRetainedTurns ?? 14} · 轮换阈值 ${cfg.rotateEvery ?? 90} · 图片策略 ${cfg.visionMode || 'cache'} · 更新于 ${fmtTime(data.generatedAt)}`;

    const notice = $('noticeBanner');
    if (routing.routedToRelay === false) {
      notice.hidden = false;
      notice.textContent = `当前 pirten 供应商指向 ${routing.endpointLabel || '非本地地址'}，尚未切到 http://127.0.0.1:${relay.port || 18886}/v1。`;
    } else if (!relay.ready) {
      notice.hidden = false;
      notice.textContent = '本地中继尚未处于就绪状态；可在 Magpie 插件列表重启本插件或查看日志。';
    } else {
      notice.hidden = true;
      notice.textContent = '';
    }

    $('kpiSession').textContent = `${sessions.maxCount ?? 0} / ${cfg.rotateEvery ?? 90}`;
    $('kpiSessionMeta').textContent = `持久化会话 ${sessions.total ?? 0} 个 · 当前并发 ${relay.active ?? 0}`;

    $('kpiRelay').textContent = `${relay.requests ?? 0} / ${relay.rotations ?? 0}`;
    $('kpiRelayMeta').textContent = `上限重试 ${relay.retries ?? 0} · 取消 ${relay.cancelled ?? 0} · 失败 ${relay.failed ?? 0} · 尝试 ${relay.attempts ?? 0}`;

    $('kpiMedia').textContent = `${media.count ?? 0} 项 · ${media.totalKB ?? 0} KB`;
    $('kpiMediaMeta').textContent =
      `转换 ${relay.imagesConverted ?? 0} · 命中 ${relay.imagesCacheHits ?? 0} · 跳过 ${relay.imagesSkipped ?? 0} · 失败 ${relay.imagesFailed ?? 0}`;

    $('kpiUsage').textContent = `${uc.ok ?? 0} / ${uc.total ?? 0}`;
    $('kpiUsageMeta').textContent =
      `100次/轮 ${uc.session100 ?? 0} · 250K ${uc.context250k ?? 0} · 敏感 ${uc.sensitiveBlocked ?? 0} · 图片 ${uc.imageBlocked ?? 0} · 403 ${uc.noSub403 ?? 0} · 取消 ${uc.cancelled ?? 0}`;

    const sessionList = $('sessionList');
    sessionList.textContent = '';
    const sItems = Array.isArray(sessions.items) ? sessions.items : [];
    $('sessionEmpty').hidden = sItems.length > 0;
    for (const s of sItems) {
      const row = el('div', 'session-row');
      const top = el('div', 'session-top');
      top.appendChild(el('span', 'mono', `#${s.idShort}`));
      top.appendChild(el('span', 'mono', `${s.count} / ${s.rotateEvery}（余 ${s.remaining}）`));
      const track = el('div', 'bar-track');
      const fill = el('div', `bar-fill ${s.state === 'rotate' ? 'rotate' : s.state === 'near' ? 'near' : ''}`);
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
      tr.appendChild(el('td', 'mono', `${ev.rotated ? '轮换' : '保持'} / ${ev.retried ? '重试1' : '0'}`));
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
      ? `secrets=${loadedOptions.redactSecrets !== false} · 词条 ${Array.isArray(loadedOptions.redactTerms) ? loadedOptions.redactTerms.length : 0} · 正则 ${Array.isArray(loadedOptions.redactPatterns) ? loadedOptions.redactPatterns.length : 0}`
      : '通过下方本机选项桥接查看';
    const providerLabel = loadedOptions && Array.isArray(loadedOptions.providerIds) && loadedOptions.providerIds.length
      ? loadedOptions.providerIds.join(', ')
      : 'pirten, pirten-2';
    const pairs = [
      ['上游地址', cfg.upstreamLabel || '—'],
      ['监听地址', `http://127.0.0.1:${relay.port || cfg.port || 18886}/v1`],
      ['当前 pirten 地址', routing.endpointLabel || '—'],
      ['生效供应商', providerLabel],
      ['图片预处理模式', cfg.visionMode || 'cache'],
      ['出站脱敏', redactSummary],
      ['stripContinuationFields', String(Boolean(cfg.stripContinuationFields))],
      ['rotatePromptCacheKey', String(Boolean(cfg.rotatePromptCacheKey))],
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
    $('optRedactSecrets').checked = values.redactSecrets;
    $('optStripCont').checked = values.stripContinuationFields;
    $('optRotateCacheKey').checked = values.rotatePromptCacheKey;
    $('optProviderIds').value = values.providerIdsText;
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
      redactSecrets: $('optRedactSecrets').checked,
      stripContinuationFields: $('optStripCont').checked,
      rotatePromptCacheKey: $('optRotateCacheKey').checked,
      providerIdsText: $('optProviderIds').value,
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
      if (globalThis.__PIRTEN_CONT_DATA__?.service === 'magpie-pirten-continuation') {
        render(globalThis.__PIRTEN_CONT_DATA__);
      }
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
      if (globalThis.__PIRTEN_CONT_DATA__?.service === 'magpie-pirten-continuation') {
        render(globalThis.__PIRTEN_CONT_DATA__);
      }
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
        s.onload = () => resolve(globalThis.__PIRTEN_CONT_DATA__ || null);
        s.onerror = () => resolve(globalThis.__PIRTEN_CONT_DATA__ || null);
        document.head.appendChild(s);
      } catch {
        resolve(globalThis.__PIRTEN_CONT_DATA__ || null);
      }
    });
  }

  async function refresh() {
    const snap = await reloadDataScript();
    if (snap && snap.service === 'magpie-pirten-continuation') {
      render(snap);
    }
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
    if (globalThis.__PIRTEN_CONT_DATA__?.service === 'magpie-pirten-continuation') {
      render(globalThis.__PIRTEN_CONT_DATA__);
    }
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
