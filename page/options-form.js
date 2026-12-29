(() => {
  const VALID_VISION_MODES = ['cache', 'off', 'ocr', 'magpie', 'auto'];
  const MAX_PROVIDERS = 16;
  const MAX_PROVIDER_LEN = 64;
  const MAX_REDACT_TERMS = 64;
  const MAX_REDACT_PATTERNS = 32;
  const MAX_PATTERN_LEN = 256;

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function sanitizeFlags(raw) {
    if (typeof raw !== 'string') return 'g';
    let out = '';
    for (let i = 0; i < raw.length; i++) {
      const ch = raw.charAt(i);
      if ((ch === 'g' || ch === 'i' || ch === 'm' || ch === 's' || ch === 'u') && out.indexOf(ch) === -1) {
        out += ch;
      }
    }
    return out.indexOf('g') === -1 ? `g${out}` : out;
  }

  function formatFormValues(opts) {
    const source = isPlainObject(opts) ? opts : {};
    const providers = Array.isArray(source.providerIds) && source.providerIds.length > 0
      ? source.providerIds.filter((s) => typeof s === 'string' && s.trim())
      : ['pirten', 'pirten-2'];
    const terms = Array.isArray(source.redactTerms)
      ? source.redactTerms.filter((s) => typeof s === 'string' && s.length > 0)
      : [];
    const patterns = Array.isArray(source.redactPatterns) ? source.redactPatterns : [];
    return {
      enabled: source.enabled !== false,
      foldEnabled: source.foldEnabled === true,
      redactSecrets: source.redactSecrets !== false,
      stripContinuationFields: source.stripContinuationFields === true,
      rotatePromptCacheKey: source.rotatePromptCacheKey === true,
      providerIdsText: providers.join(', '),
      warnTurns: String(Number.isSafeInteger(source.warnTurns) ? source.warnTurns : 80),
      triggerTurns: String(Number.isSafeInteger(source.triggerTurns) ? source.triggerTurns : 90),
      maxRetainedTurns: String(Number.isSafeInteger(source.maxRetainedTurns) ? source.maxRetainedTurns : 14),
      rotateEvery: String(Number.isSafeInteger(source.rotateEvery) ? source.rotateEvery : 0),
      visionMode: VALID_VISION_MODES.includes(source.visionMode) ? source.visionMode : 'cache',
      redactTermsText: terms.join('\n'),
      redactPatternsText: patterns.length > 0 ? JSON.stringify(patterns, null, 2) : '[]',
    };
  }

  function parseBoundedInt(label, raw, min, max) {
    const text = String(raw ?? '').trim();
    if (!/^\d+$/.test(text)) return { error: `${label} 必须是 ${min}..${max} 之间的整数` };
    const n = Number(text);
    if (!Number.isSafeInteger(n) || n < min || n > max) {
      return { error: `${label} 必须是 ${min}..${max} 之间的整数` };
    }
    return { value: n };
  }

  function parseAndValidateForm(form) {
    const rawProviders = String(form?.providerIdsText ?? '')
      .split(/[\s,，]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const providerIds = [];
    for (const id of rawProviders) {
      if (id.length > MAX_PROVIDER_LEN) {
        return { ok: false, error: `供应商 ID 过长（最长 ${MAX_PROVIDER_LEN} 字符）: ${id.slice(0, 20)}…` };
      }
      if (!providerIds.includes(id)) providerIds.push(id);
    }
    if (providerIds.length === 0) {
      return { ok: false, error: '至少填写一个供应商 ID（如 pirten, pirten-2）' };
    }
    if (providerIds.length > MAX_PROVIDERS) {
      return { ok: false, error: `供应商 ID 最多 ${MAX_PROVIDERS} 个` };
    }

    const warnTurns = parseBoundedInt('收尾提醒阈值 warnTurns', form?.warnTurns ?? 80, 1, 99);
    if (warnTurns.error) return { ok: false, error: warnTurns.error };
    const trigger = parseBoundedInt('折叠阈值 triggerTurns', form?.triggerTurns ?? 90, 2, 99);
    if (trigger.error) return { ok: false, error: trigger.error };
    const retained = parseBoundedInt('保留段数 maxRetainedTurns', form?.maxRetainedTurns ?? 14, 1, trigger.value - 1);
    if (retained.error) return { ok: false, error: retained.error };
    const rotateEvery = parseBoundedInt('轮换阈值 rotateEvery', form?.rotateEvery ?? 0, 0, 99);
    if (rotateEvery.error) return { ok: false, error: rotateEvery.error };

    const visionMode = String(form?.visionMode ?? 'cache');
    if (!VALID_VISION_MODES.includes(visionMode)) {
      return { ok: false, error: `不支持的媒体策略: ${visionMode}` };
    }

    const rawTerms = String(form?.redactTermsText ?? '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const redactTerms = [];
    for (const term of rawTerms) {
      if (term.length > MAX_PATTERN_LEN) {
        return { ok: false, error: `敏感词条过长（最长 ${MAX_PATTERN_LEN} 字符）` };
      }
      if (!redactTerms.includes(term)) redactTerms.push(term);
    }
    if (redactTerms.length > MAX_REDACT_TERMS) {
      return { ok: false, error: `敏感词条最多 ${MAX_REDACT_TERMS} 项` };
    }

    const patternsRaw = String(form?.redactPatternsText ?? '').trim();
    let parsedPatterns = [];
    if (patternsRaw) {
      try {
        parsedPatterns = JSON.parse(patternsRaw);
      } catch (err) {
        return { ok: false, error: `自定义正则 JSON 格式无效: ${err?.message || err}` };
      }
      if (!Array.isArray(parsedPatterns)) {
        return { ok: false, error: '自定义正则 redactPatterns 必须是 JSON 数组' };
      }
    }
    if (parsedPatterns.length > MAX_REDACT_PATTERNS) {
      return { ok: false, error: `自定义正则最多 ${MAX_REDACT_PATTERNS} 项` };
    }
    const redactPatterns = [];
    for (let i = 0; i < parsedPatterns.length; i++) {
      const entry = parsedPatterns[i];
      if (typeof entry === 'string') {
        if (!entry || entry.length > MAX_PATTERN_LEN) {
          return { ok: false, error: `第 ${i + 1} 条正则长度须在 1..${MAX_PATTERN_LEN} 之间` };
        }
        try {
          new RegExp(entry, 'g');
        } catch (err) {
          return { ok: false, error: `第 ${i + 1} 条正则无效: ${err?.message || err}` };
        }
        redactPatterns.push(entry);
      } else if (isPlainObject(entry) && typeof entry.pattern === 'string') {
        if (!entry.pattern || entry.pattern.length > MAX_PATTERN_LEN) {
          return { ok: false, error: `第 ${i + 1} 条正则长度须在 1..${MAX_PATTERN_LEN} 之间` };
        }
        if (entry.flags !== undefined && typeof entry.flags !== 'string') {
          return { ok: false, error: `第 ${i + 1} 条正则 flags 必须是字符串` };
        }
        if (entry.replacement !== undefined && typeof entry.replacement !== 'string') {
          return { ok: false, error: `第 ${i + 1} 条正则 replacement 必须是字符串` };
        }
        const flags = sanitizeFlags(entry.flags);
        try {
          new RegExp(entry.pattern, flags);
        } catch (err) {
          return { ok: false, error: `第 ${i + 1} 条正则无效: ${err?.message || err}` };
        }
        redactPatterns.push({
          pattern: entry.pattern,
          flags,
          replacement: entry.replacement !== undefined ? entry.replacement : '[REDACTED_PATTERN]',
        });
      } else {
        return { ok: false, error: `第 ${i + 1} 条正则必须是字符串或 { pattern, flags?, replacement? } 对象` };
      }
    }

    return {
      ok: true,
      patch: {
        enabled: Boolean(form?.enabled),
        foldEnabled: Boolean(form?.foldEnabled),
        providerIds,
        warnTurns: warnTurns.value,
        triggerTurns: trigger.value,
        maxRetainedTurns: retained.value,
        rotateEvery: rotateEvery.value,
        visionMode,
        stripContinuationFields: Boolean(form?.stripContinuationFields),
        rotatePromptCacheKey: Boolean(form?.rotatePromptCacheKey),
        redactSecrets: Boolean(form?.redactSecrets),
        redactTerms,
        redactPatterns,
      },
    };
  }

  function mergeOptions(existing, patch) {
    const base = isPlainObject(existing) ? existing : {};
    return { ...base, ...patch };
  }

  const api = {
    VALID_VISION_MODES,
    formatFormValues,
    parseAndValidateForm,
    mergeOptions,
  };
  globalThis.PirtenGuardOptionsForm = api;
  globalThis.PirtenOptionsForm = api;
})();
