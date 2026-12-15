/* ==========================================================================
   医学复习助手 —— 前端主逻辑（含全局 AI 问答侧栏、划词提问、逐字稿梳理、记忆级联管理）
   ========================================================================== */

(() => {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); }
      catch { return fallback; }
    },
    set(key, val) { localStorage.setItem(key, JSON.stringify(val)); },
    del(key) { localStorage.removeItem(key); },
  };

  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove('show'), 2600);
  }

  function renderMarkdown(el, text) {
    el.classList.add('md');
    el.innerHTML = marked.parse(text || '');
  }

  // ------------------ 服务商预设 ------------------
  const PROVIDERS = {
    deepseek:   { label: 'DeepSeek',        baseUrl: 'https://api.deepseek.com',                model: 'deepseek-v4-flash' },
    modelscope: { label: 'ModelScope 魔搭', baseUrl: 'https://api-inference.modelscope.cn/v1',  model: 'deepseek-ai/DeepSeek-V4.1-Flash' },
    openai:     { label: 'OpenAI',          baseUrl: 'https://api.openai.com/v1',               model: 'gpt-4o-mini' },
    moonshot:   { label: 'Kimi / Moonshot', baseUrl: 'https://api.moonshot.cn/v1',              model: 'moonshot-v1-8k' },
    zhipu:      { label: '智谱 GLM',        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',    model: 'glm-4-flash' },
    custom:     { label: '自定义',          baseUrl: '',                                        model: '' },
  };

  function getConfig() {
    return store.get('cfg', {
      provider: 'deepseek',
      baseUrl: PROVIDERS.deepseek.baseUrl,
      apiKey: '',
      model: PROVIDERS.deepseek.model,
    });
  }
  function setConfig(cfg) { store.set('cfg', cfg); refreshModelChip(); }

  function refreshModelChip() {
    const cfg = getConfig();
    const chip = $('#modelChip');
    if (cfg.apiKey && cfg.model) {
      chip.textContent = `${PROVIDERS[cfg.provider]?.label || cfg.provider} · ${cfg.model}`;
    } else {
      chip.textContent = '未配置';
    }
  }

  // ------------------ 与模型通信（流式） ------------------
  async function chat(messages, { onToken, temperature } = {}) {
    const cfg = getConfig();
    if (!cfg.apiKey) throw new Error('尚未配置 API Key，请到「设置」填写。');
    if (!cfg.model) throw new Error('尚未选择模型，请到「设置」填写模型名。');

    const resp = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        model: cfg.model,
        messages,
        temperature,
      }),
    });

    if (!resp.ok) {
      let detail = '';
      try { const j = await resp.json(); detail = j.detail?.error?.message || JSON.stringify(j.detail || j.error || j); }
      catch { detail = await resp.text(); }
      throw new Error(`请求失败（${resp.status}）：${detail}`);
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let full = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const data = trimmed.slice(5).trim();
        if (data === '[DONE]') continue;
        try {
          const json = JSON.parse(data);
          const delta = json.choices?.[0]?.delta?.content || '';
          if (delta) { full += delta; onToken && onToken(delta, full); }
        } catch { /* 忽略心跳等非 JSON 行 */ }
      }
    }
    return full;
  }

  async function chatToElement(el, messages, opts = {}) {
    el.classList.remove('md');
    el.innerHTML = '';
    el.classList.add('typing-cursor');
    let text = '';
    try {
      text = await chat(messages, {
        ...opts,
        onToken: (_, full) => { el.textContent = full; },
      });
    } finally {
      el.classList.remove('typing-cursor');
    }
    renderMarkdown(el, text);
    return text;
  }

  function extractJson(text) {
    if (!text) return null;
    let t = text.replace(/```json/gi, '```').replace(/```/g, '').trim();
    const start = t.search(/[\[{]/);
    const endArr = t.lastIndexOf(']');
    const endObj = t.lastIndexOf('}');
    const end = Math.max(endArr, endObj);
    if (start === -1 || end === -1) return null;
    try { return JSON.parse(t.slice(start, end + 1)); } catch { return null; }
  }

  function switchToTab(tabName) {
    $$('.tab').forEach((b) => b.classList.remove('active'));
    $$('.panel').forEach((p) => p.classList.remove('active'));
    $(`.tab[data-tab="${tabName}"]`)?.classList.add('active');
    $(`#tab-${tabName}`)?.classList.add('active');
  }

  /* ======================================================================
     存储容量估算 & 记忆备份导出
     ====================================================================== */
  function estimateLocalStorageBytes() {
    let chars = 0;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i) || '';
      const v = localStorage.getItem(k) || '';
      chars += k.length + v.length;
    }
    return chars * 2;
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function refreshStorageHint() {
    const el = $('#storageQuotaHint');
    if (!el) return;
    const used = estimateLocalStorageBytes();
    const limit = 5 * 1024 * 1024;
    const pct = Math.min(100, ((used / limit) * 100).toFixed(1));
    el.textContent = `本机浏览器已用 ${formatBytes(used)}（常见上限约 5 MB，占 ${pct}%；约可保留上百万字，建议定期导出备份 JSON 防丢）`;
  }

  /* ======================================================================
     章节教材记忆（串联教材梳理、闪卡、术语表、AI 侧栏）
     ====================================================================== */
  function getMaterials() { return store.get('materials', []); }
  function saveMaterials(list) {
    try {
      store.set('materials', list);
      refreshStorageHint();
      return true;
    } catch {
      toast('浏览器存储空间已满！请先导出备份或删除部分旧记忆');
      return false;
    }
  }

  function getActiveMaterialId() { return store.get('activeMaterialId', ''); }
  function setActiveMaterialId(id) { store.set('activeMaterialId', id || ''); }
  function getActiveMaterial() {
    const list = getMaterials();
    const id = getActiveMaterialId();
    return list.find((m) => m.id === id) || list[0] || null;
  }

  function deriveCleanChapterTitle(customTitle, organizedMd, rawInput) {
    const manual = String(customTitle || '').trim();
    if (manual) return manual.slice(0, 40);

    // 从整理后的笔记中找第一个有意义的 Markdown 标题或首行
    const lines = String(organizedMd || '').split('\n').map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      const cleaned = line
        .replace(/^#+\s*/, '')
        .replace(/^【|】$/g, '')
        .replace(/[*`]/g, '')
        .trim();
      if (cleaned && cleaned.length >= 2 && !/^(重点提炼|易混|记忆方法|课程事项)/.test(cleaned)) {
        return cleaned.slice(0, 36);
      }
    }

    const fallback = String(rawInput || '').replace(/\s+/g, ' ').trim().slice(0, 28);
    return fallback ? `${fallback}…` : `复习记录_${new Date().toLocaleDateString('zh-CN')}`;
  }

  function upsertCurrentMaterial({ customTitle, sourceType, rawInput, organizedMd, createNew = false }) {
    const list = getMaterials();
    let cur = createNew ? null : list.find((m) => m.id === getActiveMaterialId());
    const now = Date.now();
    const finalTitle = deriveCleanChapterTitle(customTitle, organizedMd, rawInput);

    if (!cur) {
      cur = {
        id: 'mat_' + now + '_' + Math.random().toString(36).slice(2, 6),
        title: finalTitle,
        sourceType: sourceType || 'textbook',
        rawInput: rawInput || '',
        organizedMd: organizedMd || '',
        createdAt: now,
      };
      list.unshift(cur);
    } else {
      cur.title = finalTitle;
      if (sourceType) cur.sourceType = sourceType;
      if (typeof rawInput === 'string') cur.rawInput = rawInput;
      if (typeof organizedMd === 'string') cur.organizedMd = organizedMd;
      cur.updatedAt = now;
    }

    setActiveMaterialId(cur.id);
    saveMaterials(list);
    renderMaterialSelect();
    updateAIContextBadge();
    renderCardList();
    renderGlossary($('#glossarySearch')?.value.trim() || '');
    return cur;
  }

  function renderMaterialSelect() {
    const sel = $('#activeMaterialSelect');
    if (!sel) return;
    const list = getMaterials();
    const cur = getActiveMaterial();
    sel.innerHTML = '';
    if (!list.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '（尚未保存章节记忆）';
      sel.appendChild(opt);
      return;
    }
    list.forEach((m) => {
      const opt = document.createElement('option');
      opt.value = m.id;
      const tag = m.sourceType === 'transcript' ? '[逐字稿] ' : '';
      opt.textContent = tag + m.title;
      if (cur && cur.id === m.id) opt.selected = true;
      sel.appendChild(opt);
    });
  }

  function switchToMaterial(id) {
    const list = getMaterials();
    const target = list.find((m) => m.id === id);
    if (!target) return;
    setActiveMaterialId(target.id);
    $('#notesChapterTitle').value = target.title || '';
    $('#notesSourceType').value = target.sourceType || 'textbook';
    $('#notesInput').value = target.rawInput || '';
    if (target.organizedMd) {
      renderMarkdown($('#notesOutput'), target.organizedMd);
      $('#notesExport').disabled = false;
      $('#notesActions').style.display = 'flex';
    } else {
      $('#notesOutput').innerHTML = '<p class="placeholder">生成的笔记会显示在这里。</p>';
      $('#notesExport').disabled = true;
      $('#notesActions').style.display = 'none';
    }
    renderMaterialSelect();
    updateAIContextBadge();
    renderCardList();
    renderGlossary($('#glossarySearch')?.value.trim() || '');
    toast(`已切换到：${target.title}`);
  }

  window.selectMaterialFromModal = function(id) {
    switchToMaterial(id);
    closeModal();
  };

  // 回看记忆里删除某一条时，级联删除整页所有部分的对应记忆
  window.deleteMaterialCascade = function(materialId) {
    const list = getMaterials();
    const target = list.find((m) => m.id === materialId);
    if (!target) return;

    if (!confirm(`确定删除「${target.title}」吗？\n该章节下的梳理笔记、关联闪卡、关联术语及关联对话将被全部删除，不可撤销。`)) {
      return;
    }

    saveMaterials(list.filter((m) => m.id !== materialId));
    saveCards(getCards().filter((c) => c.materialId !== materialId));
    saveGlossary(getGlossary().filter((g) => g.materialId !== materialId));
    saveChatSessions(getChatSessions().filter((s) => s.materialId !== materialId));

    if (getActiveMaterialId() === materialId) {
      const fallback = getMaterials()[0] || null;
      setActiveMaterialId(fallback ? fallback.id : '');
      if (fallback) {
        switchToMaterial(fallback.id);
      } else {
        $('#notesChapterTitle').value = '';
        $('#notesInput').value = '';
        $('#notesOutput').innerHTML = '<p class="placeholder">生成的笔记会显示在这里。</p>';
        $('#notesExport').disabled = true;
        $('#notesActions').style.display = 'none';
      }
    }

    ensureActiveChatSession();
    renderChatSessionSelect();
    renderChatMessages();
    renderMaterialSelect();
    updateAIContextBadge();
    renderCardList();
    renderGlossary($('#glossarySearch')?.value.trim() || '');
    refreshStorageHint();
    closeModal();
    toast(`已彻底删除「${target.title}」及所有关联记忆`);
  };

  function initMemoryBar() {
    $('#activeMaterialSelect').addEventListener('change', (e) => {
      if (e.target.value) switchToMaterial(e.target.value);
    });

    $('#openMemoryModal').addEventListener('click', () => {
      const list = getMaterials();
      const cards = getCards();
      const glossary = getGlossary();
      if (!list.length) {
        openModal('回看记忆', '<p class="placeholder">还没有已保存的章节记忆。</p>', null);
        return;
      }
      const html = list.map((m) => {
        const cCnt = cards.filter((c) => c.materialId === m.id).length;
        const gCnt = glossary.filter((g) => g.materialId === m.id).length;
        const typeLabel = m.sourceType === 'transcript' ? '逐字稿整理' : '教材梳理';
        return `
          <div style="border:1px solid #dde6ef;border-radius:10px;padding:10px 12px;margin-bottom:8px;display:flex;justify-content:space-between;align-items:center;gap:10px;">
            <div style="min-width:0;">
              <div style="font-weight:600;color:#135a91;word-break:break-all;">${escapeHtml(m.title)}</div>
              <div style="font-size:12px;color:#6b7a8d;">${typeLabel} · 闪卡 ${cCnt} 张 · 术语 ${gCnt} 条</div>
            </div>
            <div style="display:flex;gap:6px;flex-shrink:0;">
              <button class="btn ghost small-btn" onclick="selectMaterialFromModal('${m.id}')">调用</button>
              <button class="btn ghost small-btn danger-text" onclick="deleteMaterialCascade('${m.id}')">删除</button>
            </div>
          </div>
        `;
      }).join('');
      openModal('回看记忆（删除会同步清空关联闪卡与术语）', html, null);
    });

    $('#exportAllMemoryBtn').addEventListener('click', () => {
      const payload = {
        exportedAt: new Date().toISOString(),
        materials: getMaterials(),
        activeMaterialId: getActiveMaterialId(),
        cards: getCards(),
        glossary: getGlossary(),
        chatSessions: getChatSessions(),
        reviewCfg: getReviewCfg(),
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `医学复习助手_记忆备份_${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      toast('已导出记忆备份 JSON');
    });
  }

  /* ======================================================================
     标签切换
     ====================================================================== */
  $$('.tab').forEach((btn) => {
    btn.addEventListener('click', () => switchToTab(btn.dataset.tab));
  });

  /* ======================================================================
     设置页
     ====================================================================== */
  function initSettings() {
    const cfg = getConfig();
    $('#provider').value = cfg.provider;
    $('#baseUrl').value = cfg.baseUrl;
    $('#apiKey').value = cfg.apiKey;
    $('#model').value = cfg.model || '';

    $('#provider').addEventListener('change', (e) => {
      const p = PROVIDERS[e.target.value];
      $('#baseUrl').value = p.baseUrl;
      $('#baseUrl').readOnly = e.target.value !== 'custom';
      if (p.model) $('#model').value = p.model;
    });
    $('#baseUrl').readOnly = cfg.provider !== 'custom';

    $('#saveSettings').addEventListener('click', saveSettings);
    $('#testSettings').addEventListener('click', testConnection);
    $('#clearAll').addEventListener('click', () => {
      if (confirm('确定清空本机保存的所有数据？包括 Key、记忆、闪卡、术语表、对话记录。此操作不可撤销。')) {
        localStorage.clear();
        location.reload();
      }
    });
  }

  function readSettingsForm() {
    return {
      provider: $('#provider').value,
      baseUrl: $('#baseUrl').value.trim(),
      apiKey: $('#apiKey').value.trim(),
      model: $('#model').value.trim(),
    };
  }

  function saveSettings() {
    const form = readSettingsForm();
    if (!form.apiKey) return setSettingsStatus('请填写 API Key', false);
    if (!form.model) return setSettingsStatus('请填写模型名', false);
    setConfig(form);
    setSettingsStatus('已保存 ✓', true);
    toast('设置已保存');
  }

  async function testConnection() {
    const form = readSettingsForm();
    if (!form.apiKey || !form.model) return setSettingsStatus('请先填 Key 并选模型', false);
    setConfig(form);
    setSettingsStatus('测试中…', true);
    try {
      const r = await chat([{ role: 'user', content: '请只回复两个字：正常' }], { temperature: 0 });
      setSettingsStatus('连接正常 ✓ 模型回复：' + r.slice(0, 20), true);
    } catch (err) {
      setSettingsStatus('连接失败：' + err.message, false);
    }
  }

  function setSettingsStatus(msg, ok) {
    const el = $('#settingsStatus');
    el.textContent = msg;
    el.className = 'settings-status ' + (ok ? 'ok' : 'err');
  }

  function ensureConfigured() {
    const cfg = getConfig();
    if (!cfg.apiKey || !cfg.model) {
      toast('请先到「设置」配置服务商与模型');
      switchToTab('settings');
      return false;
    }
    return true;
  }

  /* ======================================================================
     教材 / 逐字稿梳理
     ====================================================================== */
  function stripGlossarySectionFromMarkdown(md) {
    if (!md) return '';
    // 移除「## 英文名词」或「### 英文名词」及之后的表格段落
    return md.replace(/\n{1,2}#{2,3}\s*(?:英文名词|专业术语表|术语归纳)[\s\S]*$/i, '').trim();
  }

  function initNotes() {
    $('#notesRun').addEventListener('click', async () => {
      if (!ensureConfigured()) return;
      const src = $('#notesInput').value.trim();
      if (!src) return toast('请先粘贴教材内容或录音逐字稿');

      const withEn = $('#notesEnglish').checked;
      const sourceType = $('#notesSourceType').value;
      const customTitle = $('#notesChapterTitle').value.trim();

      let sys =
        '你是一位资深医学教师与学科助教。请用简体中文、规范 Markdown 输出结构化复习笔记。\n' +
        '【核心要求】\n' +
        '1. 直接输出笔记正文，不要输出“好的”“没问题”等客套前缀。\n' +
        '2. 若输入是课堂录音逐字稿，务必先清洗口语废话（嗯、啊、那个、重复口头禅）并结合医学语境修复同音识别错字，将零散口语整合成逻辑通顺、段落完整的严谨讲义，保留具体机理、数值、案例与考点细节，不可过度干瘪概括。\n' +
        '3. 合理使用分级标题（###、####）、加粗与对比表格，涉及公式使用规范 LaTeX（$...$）。';

      let prompt =
        (sourceType === 'transcript'
          ? '下面是一段课堂录音转写逐字稿，请帮我清洗噪音并整理成高质量医学复习笔记：\n'
          : '请阅读下面的医学教材内容，帮我做高质量复习笔记：\n') +
        '1. 【核心章节标题】第一行用 `### 章节主题名` 给出精准章节名。\n' +
        '2. 【重点精讲】按知识逻辑分层级梳理核心概念、病因/机制、临床表现、诊断与治疗原则。\n' +
        '3. 【易混与考点陷阱】指出常考细节、鉴别要点与容易混淆之处。\n' +
        '4. 【记忆口诀与联想】给出实用的记忆方法或对比表。\n';

      if (withEn) {
        prompt +=
          '5. 【英文名词归纳】在笔记最后单独一节，标题严格写作 `## 英文名词`，' +
          '用 Markdown 表格列出，表头为 `|英文|中文|说明/记忆点|`。\n';
      }
      prompt += '\n待整理文本如下：\n"""\n' + src + '\n"""';

      const btn = $('#notesRun');
      btn.disabled = true;
      btn.textContent = '整理中…';
      try {
        const md = await chatToElement($('#notesOutput'), [
          { role: 'system', content: sys },
          { role: 'user', content: prompt },
        ]);
        $('#notesExport').disabled = false;
        $('#notesActions').style.display = 'flex';
        $('#notesToGlossary').style.display = withEn ? 'inline-block' : 'none';

        // 保存为一条新的章节记忆（若当前输入框内容与当前记忆不同则新建一条，避免覆盖旧章节）
        const curMat = getActiveMaterial();
        const isDifferentDoc = !curMat || (curMat.rawInput || '').trim() !== src;
        const savedMat = upsertCurrentMaterial({
          customTitle,
          sourceType,
          rawInput: src,
          organizedMd: md,
          createNew: isDifferentDoc,
        });
        if (!customTitle) {
          $('#notesChapterTitle').value = savedMat.title;
        }
        toast('笔记已生成并同步至 AI 助教');
      } catch (err) {
        $('#notesOutput').innerHTML = `<p style="color:#d05a55">出错：${err.message}</p>`;
      } finally {
        btn.disabled = false;
        btn.textContent = '生成笔记';
      }
    });

    $('#notesExport').addEventListener('click', () => {
      const title = $('#notesChapterTitle').value.trim() || '教材复习笔记';
      exportPDF($('#notesOutput'), title);
    });

    $('#notesToCards').addEventListener('click', () => {
      const cur = getActiveMaterial();
      generateCardsFrom(cur?.organizedMd || $('#notesInput').value.trim());
    });

    $('#notesToGlossary').addEventListener('click', () => {
      const cur = getActiveMaterial();
      extractGlossaryFrom(cur?.organizedMd || $('#notesInput').value.trim());
    });

    $('#notesRemoveGlossarySection').addEventListener('click', () => {
      const cur = getActiveMaterial();
      if (!cur || !cur.organizedMd) return toast('当前没有已整理的笔记');
      const cleaned = stripGlossarySectionFromMarkdown(cur.organizedMd);
      cur.organizedMd = cleaned;
      saveMaterials(getMaterials());
      renderMarkdown($('#notesOutput'), cleaned);
      toast('已从笔记正文中移除术语表段落');
    });

    $('#notesClearAll').addEventListener('click', () => {
      if (!confirm('确定清空当前教材梳理输入与输出区吗？')) return;
      $('#notesChapterTitle').value = '';
      $('#notesInput').value = '';
      $('#notesOutput').innerHTML = '<p class="placeholder">生成的笔记会显示在这里。</p>';
      $('#notesExport').disabled = true;
      $('#notesActions').style.display = 'none';
    });
  }

  /* ======================================================================
     真题模拟
     ====================================================================== */
  function initExam() {
    $('#examRun').addEventListener('click', async () => {
      if (!ensureConfigured()) return;
      const src = $('#examInput').value.trim();
      if (!src) return toast('请先粘贴历年真题');
      const count = $('#examCount').value;
      const level = $('#examLevel').value;
      const type = $('#examType').value;

      const prompt =
        `你是一位命题专家。下面是历年真题，请：\n` +
        `1. 【出题规律分析】总结高频考点、题型分布、常见陷阱与命题趋势。\n` +
        `2. 【预测模拟题】据此出 ${count} 道${type === '综合' ? '题型综合搭配' : '「' + type + '」'}的预测模拟题，难度「${level}」。\n` +
        `   每题给出题干；选择题给出选项。所有题目的【参考答案】与【解析】统一放到最后，避免边看题边看到答案。\n` +
        `请用简体中文、Markdown 输出。\n\n历年真题：\n"""\n${src}\n"""`;

      const btn = $('#examRun'); btn.disabled = true; btn.textContent = '生成中…';
      try {
        await chatToElement($('#examOutput'), [
          { role: 'system', content: '你是经验丰富的医学考试命题与辅导专家。' },
          { role: 'user', content: prompt },
        ]);
        $('#examExport').disabled = false;
      } catch (err) {
        $('#examOutput').innerHTML = `<p style="color:#d05a55">出错：${err.message}</p>`;
      } finally {
        btn.disabled = false; btn.textContent = '分析并生成模拟题';
      }
    });

    $('#examExport').addEventListener('click', () =>
      exportPDF($('#examOutput'), '真题分析与模拟题'));

    $('#examClearAll').addEventListener('click', () => {
      if (!confirm('确定清空真题模拟的输入与输出吗？')) return;
      $('#examInput').value = '';
      $('#examOutput').innerHTML = '<p class="placeholder">出题规律分析与模拟题会显示在这里。</p>';
      $('#examExport').disabled = true;
    });
  }

  /* ======================================================================
     全局右侧 AI 问答侧栏（可折叠、多会话记忆、自动带入当前教材、全站划词提问）
     ====================================================================== */
  const QA_ENGINE_SYSTEM_PROMPT =
    '你是一个严谨、清晰、高效率的医学学习与研究助手。\n' +
    '1. 直接回答：不要输出“好的”“没问题”“以下是回答”等客套前缀，直接切入核心内容。\n' +
    '2. 忠于材料：优先依据用户提供的参考材料与引用片段作答；材料中未提及的事实不要捏造，如需补充医学常识或推理，请明确说明。\n' +
    '3. 表达清晰：使用完整的段落组织论证，适度搭配加粗、列表或表格；涉及数学或科学符号时使用规范的 LaTeX（行内 `$...$`，行间 `$$...$$`）。\n' +
    '4. 过滤噪音：忽略参考文本中明显的识别错字、无关页眉或杂乱符号，按真实语境理解。';

  let pendingSelectionQuote = '';

  function getChatSessions() { return store.get('aiChatSessions', []); }
  function saveChatSessions(list) {
    try {
      store.set('aiChatSessions', list);
      refreshStorageHint();
    } catch {
      toast('存储已满，请先清理部分旧对话或导出备份');
    }
  }
  function getActiveChatSessionId() { return store.get('activeChatSessionId', ''); }
  function setActiveChatSessionId(id) { store.set('activeChatSessionId', id || ''); }

  function createNewChatSession(title = '') {
    const list = getChatSessions();
    const curMat = getActiveMaterial();
    const now = Date.now();
    const session = {
      id: 'chat_' + now + '_' + Math.random().toString(36).slice(2, 6),
      title: title || (curMat ? `${curMat.title} · 对话` : `新对话 ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`),
      materialId: curMat ? curMat.id : '',
      messages: [],
      createdAt: now,
    };
    list.unshift(session);
    saveChatSessions(list);
    setActiveChatSessionId(session.id);
    renderChatSessionSelect();
    renderChatMessages();
    return session;
  }

  function ensureActiveChatSession() {
    let list = getChatSessions();
    if (!list.length) {
      return createNewChatSession();
    }
    const id = getActiveChatSessionId();
    const found = list.find((s) => s.id === id);
    if (!found) {
      setActiveChatSessionId(list[0].id);
      return list[0];
    }
    return found;
  }

  function updateAIContextBadge() {
    const badge = $('#aiContextBadge');
    if (!badge) return;
    const mat = getActiveMaterial();
    badge.textContent = mat ? `参考教材：${mat.title.slice(0, 18)}` : '未关联教材（通用问答）';
  }

  function renderChatSessionSelect() {
    const sel = $('#aiSessionSelect');
    if (!sel) return;
    const list = getChatSessions();
    const activeId = getActiveChatSessionId();
    sel.innerHTML = '';
    list.forEach((s) => {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = s.title;
      if (s.id === activeId) opt.selected = true;
      sel.appendChild(opt);
    });
  }

  function renderChatMessages() {
    const box = $('#aiChatMessages');
    if (!box) return;
    const session = ensureActiveChatSession();
    box.innerHTML = '';
    if (!session.messages.length) {
      box.innerHTML = '<p class="placeholder" style="font-size:13px;">在页面任意位置划选文字，或直接在下方输入问题开始交流。</p>';
      return;
    }
    session.messages.forEach((m) => {
      const div = document.createElement('div');
      div.className = `ai-msg ${m.role}`;
      if (m.role === 'user') {
        div.innerHTML =
          (m.quote ? `<div class="ai-msg-quote">引用：${escapeHtml(m.quote.slice(0, 90))}${m.quote.length > 90 ? '…' : ''}</div>` : '') +
          `<div>${escapeHtml(m.content)}</div>`;
      } else {
        renderMarkdown(div, m.content);
      }
      box.appendChild(div);
    });
    box.scrollTop = box.scrollHeight;
  }

  function setSidebarQuote(text) {
    pendingSelectionQuote = (text || '').trim();
    const box = $('#aiSelectedQuote');
    if (!pendingSelectionQuote) {
      box.style.display = 'none';
      $('#aiQuoteText').textContent = '';
      return;
    }
    $('#aiQuoteText').textContent = pendingSelectionQuote.slice(0, 160) + (pendingSelectionQuote.length > 160 ? '…' : '');
    box.style.display = 'block';
  }

  function expandAISidebar() {
    const sidebar = $('#aiSidebar');
    if (sidebar.classList.contains('collapsed')) {
      sidebar.classList.remove('collapsed');
      store.set('aiSidebarCollapsed', false);
    }
  }

  async function sendSidebarMessage(customQuestion) {
    const inputEl = $('#aiSidebarInput');
    const question = (typeof customQuestion === 'string' ? customQuestion : inputEl.value).trim();
    if (!question && !pendingSelectionQuote) return toast('请输入问题');
    if (!ensureConfigured()) return;

    expandAISidebar();
    const finalQuestion = question || '请详细解释这段选中的内容，并指出复习重点。';
    const quote = pendingSelectionQuote;

    inputEl.value = '';
    setSidebarQuote('');

    const session = ensureActiveChatSession();
    if (!session.messages.length) {
      session.title = finalQuestion.slice(0, 22);
    }
    session.messages.push({ role: 'user', content: finalQuestion, quote });
    saveChatSessions(getChatSessions());
    renderChatSessionSelect();
    renderChatMessages();

    // 渲染流式回复气泡
    const box = $('#aiChatMessages');
    const aiBubble = document.createElement('div');
    aiBubble.className = 'ai-msg assistant typing-cursor';
    box.appendChild(aiBubble);
    box.scrollTop = box.scrollHeight;

    const apiMessages = [{ role: 'system', content: QA_ENGINE_SYSTEM_PROMPT }];
    const useCtx = $('#aiUseMaterialCtx')?.checked;
    const mat = getActiveMaterial();
    if (useCtx && mat && (mat.organizedMd || mat.rawInput)) {
      const refText = (mat.organizedMd || mat.rawInput).slice(0, 28000);
      apiMessages.push({
        role: 'user',
        content: `【当前章节参考材料：${mat.title}】\n${refText}`,
      });
      apiMessages.push({
        role: 'assistant',
        content: '已阅读上述参考材料，请直接提问。',
      });
    }

    // 带入最近 8 条对话记忆
    const recent = session.messages.slice(-9, -1);
    recent.forEach((m) => {
      const contentWithQuote = m.quote ? `【引用片段】\n${m.quote}\n\n【问题】\n${m.content}` : m.content;
      apiMessages.push({ role: m.role, content: contentWithQuote });
    });

    const currentUserPayload = quote
      ? `【选中片段】\n${quote}\n\n【问题】\n${finalQuestion}`
      : finalQuestion;
    apiMessages.push({ role: 'user', content: currentUserPayload });

    const sendBtn = $('#aiSidebarSend');
    sendBtn.disabled = true;
    try {
      const reply = await chat(apiMessages, {
        temperature: 0.3,
        onToken: (_, full) => {
          aiBubble.textContent = full;
          box.scrollTop = box.scrollHeight;
        },
      });
      aiBubble.classList.remove('typing-cursor');
      renderMarkdown(aiBubble, reply);
      session.messages.push({ role: 'assistant', content: reply });
      saveChatSessions(getChatSessions());
      box.scrollTop = box.scrollHeight;
    } catch (err) {
      aiBubble.classList.remove('typing-cursor');
      aiBubble.innerHTML = `<span style="color:#d05a55">出错：${escapeHtml(err.message)}</span>`;
    } finally {
      sendBtn.disabled = false;
    }
  }

  function initGlobalAISidebar() {
    const collapsed = store.get('aiSidebarCollapsed', false);
    if (collapsed) $('#aiSidebar').classList.add('collapsed');

    $('#toggleAiDrawerBtn').addEventListener('click', () => {
      const sidebar = $('#aiSidebar');
      const next = !sidebar.classList.contains('collapsed');
      sidebar.classList.toggle('collapsed', next);
      store.set('aiSidebarCollapsed', next);
    });

    $('#aiCollapseBtn').addEventListener('click', () => {
      $('#aiSidebar').classList.add('collapsed');
      store.set('aiSidebarCollapsed', true);
    });

    $('#aiNewChatBtn').addEventListener('click', () => {
      createNewChatSession();
      toast('已开启新对话');
    });

    $('#aiSessionSelect').addEventListener('change', (e) => {
      setActiveChatSessionId(e.target.value);
      renderChatMessages();
    });

    $('#aiDeleteSessionBtn').addEventListener('click', () => {
      const list = getChatSessions();
      const curId = getActiveChatSessionId();
      if (!list.length) return;
      const next = list.filter((s) => s.id !== curId);
      saveChatSessions(next);
      ensureActiveChatSession();
      renderChatSessionSelect();
      renderChatMessages();
      toast('已删除该条对话');
    });

    $('#aiClearQuoteBtn').addEventListener('click', () => setSidebarQuote(''));
    $('#aiSidebarSend').addEventListener('click', () => sendSidebarMessage());
    $('#aiSidebarInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendSidebarMessage();
      }
    });

    ensureActiveChatSession();
    renderChatSessionSelect();
    renderChatMessages();
    updateAIContextBadge();
    initGlobalSelectionAsk();
  }

  // 全站全局划词提问（任何位置选中文字均可直接向右侧 AI 助教提问）
  function initGlobalSelectionAsk() {
    const askBtn = $('#selectionAskBtn');
    let lastSelected = '';

    document.addEventListener('mouseup', (e) => {
      if (e.target === askBtn) return;
      const activeTag = document.activeElement?.tagName;
      if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') {
        askBtn.style.display = 'none';
        return;
      }
      const sel = window.getSelection();
      const text = sel ? sel.toString().trim() : '';
      if (text && text.length >= 2 && sel.rangeCount) {
        lastSelected = text;
        const rect = sel.getRangeAt(0).getBoundingClientRect();
        askBtn.style.display = 'block';
        askBtn.style.top = Math.max(10, window.scrollY + rect.top - 40) + 'px';
        askBtn.style.left = Math.min(window.innerWidth - 140, Math.max(12, window.scrollX + rect.left)) + 'px';
      } else {
        askBtn.style.display = 'none';
      }
    });

    askBtn.addEventListener('click', () => {
      askBtn.style.display = 'none';
      if (!lastSelected) return;
      expandAISidebar();
      setSidebarQuote(lastSelected);
      $('#aiSidebarInput').focus();
      toast('已引用选中内容，输入问题或直接按回车提问');
    });
  }

  /* ======================================================================
     闪卡（艾宾浩斯比例 / 强制固定时间 + 独立复习聚焦 + 终止复习）
     ====================================================================== */
  const EBBINGHAUS_RATIOS = [1, 3, 72, 144, 288, 576, 1008, 2160];

  const DEFAULT_REVIEW_CFG = {
    mode: 'ebbinghaus',
    baseMinutes: 10,
    ebbinghausFuzzyRatio: 0.6,
    fixedForgetMin: 10,
    fixedFuzzyMin: 30,
    fixedKnowMin: 1440,
  };

  function getReviewCfg() {
    return { ...DEFAULT_REVIEW_CFG, ...store.get('reviewCfg', {}) };
  }
  function saveReviewCfg(cfg) {
    store.set('reviewCfg', cfg);
    updateReviewModeBadge();
  }
  function updateReviewModeBadge() {
    const cfg = getReviewCfg();
    const el = $('#reviewModeTag');
    if (!el) return;
    el.textContent = cfg.mode === 'fixed'
      ? `强制固定时间（忘 ${cfg.fixedForgetMin}m / 模 ${cfg.fixedFuzzyMin}m / 识 ${cfg.fixedKnowMin}m）`
      : `艾宾浩斯比例模式（基准 ${cfg.baseMinutes} 分钟）`;
  }

  function formatMinutesHuman(mins) {
    if (mins < 60) return `${Math.max(1, Math.round(mins))} 分钟后`;
    const hours = mins / 60;
    if (hours < 24) return `${Number(hours.toFixed(1))} 小时后`;
    const days = hours / 24;
    return `${Number(days.toFixed(1))} 天后`;
  }

  function computeNextIntervalMinutes(card, q) {
    const cfg = getReviewCfg();
    const step = Math.max(0, Number(card.step || 0));

    if (cfg.mode === 'fixed') {
      if (q === 0) return Math.max(1, Number(cfg.fixedForgetMin) || 10);
      if (q === 3) return Math.max(1, Number(cfg.fixedFuzzyMin) || 30);
      return Math.max(1, Number(cfg.fixedKnowMin) || 1440);
    }

    const base = Math.max(1, Number(cfg.baseMinutes) || 10);
    if (q === 0) return base;
    const ratio = EBBINGHAUS_RATIOS[Math.min(step, EBBINGHAUS_RATIOS.length - 1)];
    if (q === 3) return Math.max(base, Math.round(base * ratio * (Number(cfg.ebbinghausFuzzyRatio) || 0.6)));
    return Math.max(base, Math.round(base * ratio));
  }

  function getCards() { return store.get('cards', []); }
  function saveCards(c) { store.set('cards', c); refreshStorageHint(); }

  function getVisibleCards() {
    const all = getCards();
    const showAll = $('#cardsShowAllMaterials')?.checked;
    const mat = getActiveMaterial();
    if (showAll || !mat) return all;
    return all.filter((c) => c.materialId === mat.id);
  }

  let reviewQueue = [];
  let currentCard = null;
  let sessionTotalCount = 0;
  let sessionReviewedCount = 0;
  let isReviewing = false;

  function initCards() {
    updateReviewModeBadge();
    renderCardList();
    $('#cardsShowAllMaterials').addEventListener('change', renderCardList);
    $('#cardsStart').addEventListener('click', startReview);
    $('#cardsStop').addEventListener('click', () => stopReview('已终止复习，当前进度已保存'));
    $('#cardsIntervalCfg').addEventListener('click', openReviewConfigModal);
    $('#cardsAdd').addEventListener('click', () => {
      openModal('添加闪卡', `<textarea id="mFront" rows="2" placeholder="正面（问题 / 英文）"></textarea>
        <textarea id="mBack" rows="2" placeholder="背面（答案 / 中文）"></textarea>`,
        () => {
          const front = $('#mFront').value.trim(), back = $('#mBack').value.trim();
          if (!front || !back) return toast('正反面都要填');
          addCards([{ front, back }]);
        });
    });
    $('#cardsExport').addEventListener('click', exportCardsPDF);
    $('#cardsClearAll').addEventListener('click', () => {
      const showAll = $('#cardsShowAllMaterials').checked;
      const mat = getActiveMaterial();
      const tip = showAll || !mat ? '确定清空全部闪卡吗？' : `确定清空章节「${mat.title}」下的闪卡吗？`;
      if (!confirm(tip)) return;
      if (showAll || !mat) saveCards([]);
      else saveCards(getCards().filter((c) => c.materialId !== mat.id));
      renderCardList();
      toast('已清空闪卡');
    });
    $('#cardFlip').addEventListener('click', flipCard);
    $('#flashcard').addEventListener('click', flipCard);
    $$('#gradeControls .btn').forEach((b) =>
      b.addEventListener('click', () => gradeCard(parseInt(b.dataset.grade, 10))));
  }

  function openReviewConfigModal() {
    const cfg = getReviewCfg();
    openModal('闪卡复习时间设置', `
      <div class="modal-form-row">
        <label>复习规律模式</label>
        <select id="cfgReviewMode">
          <option value="ebbinghaus" ${cfg.mode === 'ebbinghaus' ? 'selected' : ''}>艾宾浩斯遗忘曲线比例（推荐）</option>
          <option value="fixed" ${cfg.mode === 'fixed' ? 'selected' : ''}>强制固定时间（不按艾宾浩斯规律）</option>
        </select>
      </div>
      <div id="cfgEbbinghausBox" style="display:${cfg.mode === 'ebbinghaus' ? 'block' : 'none'}">
        <div class="modal-form-row">
          <label>初始/“忘记”基准间隔（分钟）</label>
          <input type="number" id="cfgBaseMinutes" min="1" value="${cfg.baseMinutes}" />
          <small>例如填 10，则后续阶段按艾宾浩斯比例等比换算（10m → 30m → 12h → 1d → 2d → 4d → 7d → 15d）。</small>
        </div>
        <div class="modal-form-row">
          <label>“模糊”相对倍率</label>
          <input type="number" id="cfgFuzzyRatio" min="0.1" max="2" step="0.1" value="${cfg.ebbinghausFuzzyRatio}" />
        </div>
      </div>
      <div id="cfgFixedBox" style="display:${cfg.mode === 'fixed' ? 'block' : 'none'}">
        <div class="modal-form-row">
          <label>“忘记”固定间隔（分钟）</label>
          <input type="number" id="cfgFixedForget" min="1" value="${cfg.fixedForgetMin}" />
        </div>
        <div class="modal-form-row">
          <label>“模糊”固定间隔（分钟）</label>
          <input type="number" id="cfgFixedFuzzy" min="1" value="${cfg.fixedFuzzyMin}" />
        </div>
        <div class="modal-form-row">
          <label>“认识”固定间隔（分钟，1440 = 1天）</label>
          <input type="number" id="cfgFixedKnow" min="1" value="${cfg.fixedKnowMin}" />
        </div>
      </div>
    `, () => {
      saveReviewCfg({
        mode: $('#cfgReviewMode').value,
        baseMinutes: Math.max(1, parseInt($('#cfgBaseMinutes').value, 10) || 10),
        ebbinghausFuzzyRatio: Math.max(0.1, parseFloat($('#cfgFuzzyRatio').value) || 0.6),
        fixedForgetMin: Math.max(1, parseInt($('#cfgFixedForget').value, 10) || 10),
        fixedFuzzyMin: Math.max(1, parseInt($('#cfgFixedFuzzy').value, 10) || 30),
        fixedKnowMin: Math.max(1, parseInt($('#cfgFixedKnow').value, 10) || 1440),
      });
      toast('复习时间设置已保存');
    });

    setTimeout(() => {
      $('#cfgReviewMode')?.addEventListener('change', (e) => {
        const isFixed = e.target.value === 'fixed';
        $('#cfgEbbinghausBox').style.display = isFixed ? 'none' : 'block';
        $('#cfgFixedBox').style.display = isFixed ? 'block' : 'none';
      });
    }, 30);
  }

  function addCards(arr) {
    const cards = getCards();
    const now = Date.now();
    const mid = getActiveMaterial()?.id || '';
    arr.forEach((c) => cards.push({
      id: 'c' + now + Math.random().toString(36).slice(2, 7),
      materialId: c.materialId || mid,
      front: c.front,
      back: c.back,
      step: 0,
      reps: 0,
      due: now,
    }));
    saveCards(cards);
    renderCardList();
    toast(`已添加 ${arr.length} 张闪卡`);
  }

  function renderCardList() {
    const visible = getVisibleCards();
    const now = Date.now();
    const dueCount = visible.filter((c) => (c.due || 0) <= now).length;
    $('#cardsTotal').textContent = visible.length;
    $('#cardsDue').textContent = '待复习 ' + dueCount;
    $('#cardsExport').disabled = visible.length === 0;

    const wrap = $('#cardList');
    if (isReviewing) {
      wrap.style.display = 'none';
      return;
    }
    wrap.style.display = 'block';

    if (!visible.length) {
      wrap.innerHTML = '<p class="placeholder">当前章节还没有闪卡。可在「教材梳理」里一键生成，或手动添加。</p>';
      return;
    }
    wrap.innerHTML = '';
    visible.forEach((c) => {
      const dueDiffMin = Math.round(((c.due || now) - now) / 60000);
      const dueTag = dueDiffMin <= 0 ? '现在到期' : `${formatMinutesHuman(dueDiffMin)}到期`;
      const row = document.createElement('div');
      row.className = 'card-row';
      row.innerHTML = `<span class="front">${escapeHtml(c.front)}</span>
        <span class="back">${escapeHtml(c.back)}</span>
        <span style="font-size:12px;color:#6b7a8d;white-space:nowrap">${dueTag}</span>
        <button class="del" data-id="${c.id}">删除</button>`;
      wrap.appendChild(row);
    });
    $$('#cardList .del').forEach((b) => b.addEventListener('click', () => {
      saveCards(getCards().filter((c) => c.id !== b.dataset.id));
      renderCardList();
    }));
  }

  function startReview() {
    const visible = getVisibleCards();
    if (!visible.length) return toast('当前章节还没有闪卡');
    const now = Date.now();
    reviewQueue = visible.filter((c) => (c.due || 0) <= now);
    if (!reviewQueue.length) {
      reviewQueue = visible.slice();
    }
    sessionTotalCount = reviewQueue.length;
    sessionReviewedCount = 0;
    isReviewing = true;

    $('#cardsTopBar').style.display = 'none';
    $('#cardList').style.display = 'none';
    $('#reviewArea').style.display = 'block';
    updateReviewModeBadge();
    nextCard();
  }

  function stopReview(msg = '已终止复习') {
    isReviewing = false;
    currentCard = null;
    reviewQueue = [];
    $('#reviewArea').style.display = 'none';
    $('#cardsTopBar').style.display = 'flex';
    renderCardList();
    toast(msg);
  }

  function nextCard() {
    if (!reviewQueue.length) {
      stopReview('本轮复习完成 🎉 进度已更新');
      return;
    }
    currentCard = reviewQueue.shift();
    const curIdx = Math.min(sessionTotalCount, sessionReviewedCount + 1);
    $('#reviewProgress').textContent = `进度 ${curIdx} / ${sessionTotalCount}`;
    $('#cardFront').textContent = currentCard.front;
    $('#cardBack').textContent = currentCard.back;
    $('#flashcard').classList.remove('flipped');
    $('#reviewControls').style.display = 'flex';
    $('#gradeControls').style.display = 'none';
  }

  function flipCard() {
    $('#flashcard').classList.toggle('flipped');
    if ($('#flashcard').classList.contains('flipped')) {
      $('#reviewControls').style.display = 'none';
      $('#gradeControls').style.display = 'flex';
    }
  }

  function gradeCard(q) {
    if (!currentCard) return;
    const cards = getCards();
    const card = cards.find((c) => c.id === currentCard.id);
    const intervalMin = computeNextIntervalMinutes(card || currentCard, q);
    const labelMap = { 0: '忘记', 3: '模糊', 5: '认识' };

    if (card) {
      const prevStep = Number(card.step || 0);
      if (q === 0) {
        card.step = 0;
        card.reps = 0;
      } else if (q === 3) {
        card.step = Math.max(0, prevStep);
        card.reps = (card.reps || 0) + 1;
      } else {
        card.step = Math.min(EBBINGHAUS_RATIOS.length - 1, prevStep + 1);
        card.reps = (card.reps || 0) + 1;
      }
      card.due = Date.now() + intervalMin * 60 * 1000;
      saveCards(cards);
    }

    sessionReviewedCount += 1;
    const visibleNow = getVisibleCards();
    const now = Date.now();
    $('#cardsDue').textContent = '待复习 ' + visibleNow.filter((c) => (c.due || 0) <= now).length;
    $('#cardsTotal').textContent = visibleNow.length;

    toast(`已标记「${labelMap[q] || '已评'}」· ${formatMinutesHuman(intervalMin)}复习`);
    nextCard();
  }

  async function generateCardsFrom(src) {
    if (!src) return toast('没有可用内容');
    if (!ensureConfigured()) return;
    toast('正在生成闪卡…');
    try {
      const txt = await chat([
        { role: 'system', content: '你输出严格的 JSON，不要多余文字。' },
        { role: 'user', content: '从下面医学内容里提炼 8-15 个关键知识点，做成问答式闪卡。只输出 JSON 数组，每项形如 {"front":"问题","back":"答案"}。\n\n"""\n' + src + '\n"""' },
      ], { temperature: 0.3 });
      const arr = extractJson(txt);
      if (Array.isArray(arr) && arr.length) {
        addCards(arr.filter((x) => x.front && x.back));
      } else {
        toast('未能解析闪卡，请重试');
      }
    } catch (err) { toast('生成失败：' + err.message); }
  }

  function exportCardsPDF() {
    const cards = getVisibleCards();
    const wrap = document.createElement('div');
    wrap.className = 'md';
    let html = '<h1>闪卡列表</h1><table><thead><tr><th>正面</th><th>背面</th></tr></thead><tbody>';
    cards.forEach((c) => { html += `<tr><td>${escapeHtml(c.front)}</td><td>${escapeHtml(c.back)}</td></tr>`; });
    html += '</tbody></table>';
    wrap.innerHTML = html;
    exportPDF(wrap, '闪卡列表');
  }

  /* ======================================================================
     术语表（按当前章节匹配 + 导入后可选清除笔记中的术语段）
     ====================================================================== */
  function getGlossary() { return store.get('glossary', []); }
  function saveGlossary(g) { store.set('glossary', g); refreshStorageHint(); }

  function getVisibleGlossary() {
    const all = getGlossary();
    const showAll = $('#glossaryShowAllMaterials')?.checked;
    const mat = getActiveMaterial();
    if (showAll || !mat) return all;
    return all.filter((x) => x.materialId === mat.id);
  }

  function initGlossary() {
    renderGlossary();
    $('#glossarySearch').addEventListener('input', () => renderGlossary($('#glossarySearch').value.trim()));
    $('#glossaryShowAllMaterials').addEventListener('change', () => renderGlossary($('#glossarySearch').value.trim()));
    $('#glossaryAdd').addEventListener('click', () => {
      openModal('添加术语', `<input id="mEn" placeholder="英文" />
        <input id="mZh" placeholder="中文" />
        <input id="mNote" placeholder="说明 / 记忆点（可选）" />`,
        () => {
          const en = $('#mEn').value.trim(), zh = $('#mZh').value.trim();
          if (!en || !zh) return toast('英文和中文必填');
          addGlossary([{ en, zh, note: $('#mNote').value.trim() }]);
        });
    });
    $('#glossaryExport').addEventListener('click', () => {
      const wrap = document.createElement('div');
      wrap.className = 'md';
      wrap.innerHTML = '<h1>术语表</h1>' + $('#glossaryTableWrap').innerHTML.replace(/<button[^>]*>.*?<\/button>/g, '');
      exportPDF(wrap, '术语表');
    });
    $('#glossaryClearAll').addEventListener('click', () => {
      const showAll = $('#glossaryShowAllMaterials').checked;
      const mat = getActiveMaterial();
      const tip = showAll || !mat ? '确定清空全部术语吗？' : `确定清空章节「${mat.title}」下的术语吗？`;
      if (!confirm(tip)) return;
      if (showAll || !mat) saveGlossary([]);
      else saveGlossary(getGlossary().filter((x) => x.materialId !== mat.id));
      renderGlossary($('#glossarySearch').value.trim());
      toast('已清空术语表');
    });
  }

  function addGlossary(arr) {
    const g = getGlossary();
    const mid = getActiveMaterial()?.id || '';
    const existing = new Set(
      g.filter((x) => (x.materialId || '') === mid).map((x) => x.en.toLowerCase())
    );
    let added = 0;
    arr.forEach((x) => {
      if (x.en && !existing.has(x.en.toLowerCase())) {
        g.push({
          materialId: x.materialId || mid,
          en: x.en,
          zh: x.zh || '',
          note: x.note || '',
        });
        existing.add(x.en.toLowerCase());
        added++;
      }
    });
    saveGlossary(g);
    renderGlossary($('#glossarySearch')?.value.trim() || '');
    toast(`术语表新增 ${added} 条`);
  }

  function renderGlossary(filter = '') {
    const visible = getVisibleGlossary();
    $('#glossaryExport').disabled = visible.length === 0;
    const wrap = $('#glossaryTableWrap');
    const f = filter.toLowerCase();
    const rows = visible.filter((x) =>
      !f || x.en.toLowerCase().includes(f) || x.zh.toLowerCase().includes(f));
    if (!visible.length) {
      wrap.innerHTML = '<p class="placeholder">当前章节还没有术语。可在「教材梳理」提取后一键导入。</p>';
      return;
    }
    let html = '<table class="glossary-table"><thead><tr><th>英文</th><th>中文</th><th>说明 / 记忆点</th><th></th></tr></thead><tbody>';
    rows.forEach((x) => {
      html += `<tr><td>${escapeHtml(x.en)}</td><td>${escapeHtml(x.zh)}</td><td>${escapeHtml(x.note)}</td>
        <td><button class="del" data-en="${escapeAttr(x.en)}" data-mid="${escapeAttr(x.materialId || '')}">删</button></td></tr>`;
    });
    html += '</tbody></table>';
    wrap.innerHTML = html;
    $$('#glossaryTableWrap .del').forEach((b) => b.addEventListener('click', () => {
      saveGlossary(getGlossary().filter((x) => !(x.en === b.dataset.en && (x.materialId || '') === b.dataset.mid)));
      renderGlossary($('#glossarySearch').value.trim());
    }));
  }

  async function extractGlossaryFrom(src) {
    if (!src) return toast('请先粘贴并整理教材内容');
    if (!ensureConfigured()) return;
    const btn = $('#notesToGlossary');
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = '提取中…';
    try {
      const txt = await chat([
        { role: 'system', content: '你输出严格的 JSON，不要任何多余文字、不要代码块标记。' },
        { role: 'user', content:
          '从下面医学内容里提炼所有重要的英文 / 拉丁术语与缩写，做成术语对照。' +
          '只输出一个 JSON 数组，每个元素形如 {"en":"英文或缩写","zh":"中文含义","note":"简短说明或记忆点"}。' +
          '若确实没有任何英文术语，就输出 []。\n\n"""\n' + src + '\n"""' },
      ], { temperature: 0.2 });
      const arr = extractJson(txt);
      if (Array.isArray(arr) && arr.length) {
        addGlossary(arr.filter((x) => x && x.en));
        if ($('#notesStripGlossaryAfterImport')?.checked) {
          const cur = getActiveMaterial();
          if (cur && cur.organizedMd) {
            cur.organizedMd = stripGlossarySectionFromMarkdown(cur.organizedMd);
            saveMaterials(getMaterials());
            renderMarkdown($('#notesOutput'), cur.organizedMd);
          }
        }
        switchToTab('glossary');
      } else {
        toast('这段内容里没找到英文名词');
      }
    } catch (err) {
      toast('提取失败：' + err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  }

  /* ======================================================================
     PDF 导出（html2pdf）
     ====================================================================== */
  function exportPDF(sourceEl, filename) {
    const clone = sourceEl.cloneNode(true);
    clone.querySelectorAll('button').forEach((b) => b.remove());
    const container = document.createElement('div');
    container.style.padding = '24px';
    container.style.fontFamily = 'PingFang SC, Microsoft YaHei, sans-serif';
    container.style.color = '#1f2a37';
    const title = document.createElement('h1');
    title.textContent = filename;
    title.style.color = '#135a91';
    container.appendChild(title);
    const date = document.createElement('p');
    date.textContent = '导出时间：' + new Date().toLocaleString('zh-CN');
    date.style.color = '#6b7a8d'; date.style.fontSize = '12px';
    container.appendChild(date);
    container.appendChild(clone);

    const style = document.createElement('style');
    style.textContent = 'table{border-collapse:collapse;width:100%}th,td{border:1px solid #ccc;padding:6px 10px}th{background:#e8f2fb}h1,h2,h3{color:#135a91}';
    container.appendChild(style);

    html2pdf().set({
      margin: 12,
      filename: filename + '.pdf',
      image: { type: 'jpeg', quality: 0.95 },
      html2canvas: { scale: 2, useCORS: true },
      jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' },
      pagebreak: { mode: ['avoid-all', 'css', 'legacy'] },
    }).from(container).save();
    toast('正在生成 PDF…');
  }

  /* ======================================================================
     弹窗 / 转义
     ====================================================================== */
  let modalOnOk = null;
  function openModal(title, bodyHtml, onOk) {
    $('#modalTitle').textContent = title;
    $('#modalBody').innerHTML = bodyHtml;
    modalOnOk = onOk;
    $('#modalMask').style.display = 'flex';
  }
  function closeModal() { $('#modalMask').style.display = 'none'; modalOnOk = null; }
  $('#modalCancel').addEventListener('click', closeModal);
  $('#modalOk').addEventListener('click', () => { const f = modalOnOk; closeModal(); f && f(); });
  $('#modalMask').addEventListener('click', (e) => { if (e.target === $('#modalMask')) closeModal(); });

  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function escapeAttr(s) { return escapeHtml(s).replace(/"/g, '&quot;'); }

  /* ======================================================================
     启动
     ====================================================================== */
  marked.setOptions({ breaks: true, gfm: true });
  initSettings();
  initMemoryBar();
  initNotes();
  initExam();
  initCards();
  initGlossary();
  initGlobalAISidebar();
  renderMaterialSelect();
  const initialMat = getActiveMaterial();
  if (initialMat) {
    $('#notesChapterTitle').value = initialMat.title || '';
    $('#notesSourceType').value = initialMat.sourceType || 'textbook';
    $('#notesInput').value = initialMat.rawInput || '';
    if (initialMat.organizedMd) {
      renderMarkdown($('#notesOutput'), initialMat.organizedMd);
      $('#notesExport').disabled = false;
      $('#notesActions').style.display = 'flex';
    }
  }
  refreshStorageHint();
  refreshModelChip();
})();
