/* ==========================================================================
   医学复习助手 —— 前端主逻辑
   - 保留原版高质量教材梳理风格 + 仅在文末附带全篇思维导图总结（mermaid mindmap）
   - AI 助教完整保留“一问一答”历史记录，支持可调宽/收起与全站划词提问
   - 支持多种导出形式（手写栏比例/方向/底纹 + 原生文字层 PDF + MD + Anki）
   - 支持导入 .md / .txt / .docx / .pdf，并检测无文字层的图片型 PDF
   ========================================================================== */

(() => {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  if (window.mermaid) {
    mermaid.initialize({ startOnLoad: false, theme: 'neutral', securityLevel: 'loose' });
  }
  if (window.pdfjsLib && window.pdfjsLib.GlobalWorkerOptions) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc =
      'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  }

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
    if (!t) return;
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove('show'), 2500);
  }

  async function renderMarkdown(el, text) {
    el.classList.add('md');
    const raw = text || '';
    const mermaidBlocks = [];
    const protectedMd = raw.replace(/```mermaid\s*([\s\S]*?)```/gi, (_, code) => {
      const idx = mermaidBlocks.length;
      mermaidBlocks.push(code.trim());
      return `\n<div class="mermaid" data-mermaid-idx="${idx}"></div>\n`;
    });

    el.innerHTML = marked.parse(protectedMd);

    if (window.mermaid && mermaidBlocks.length) {
      const nodes = Array.from(el.querySelectorAll('.mermaid'));
      for (const node of nodes) {
        const idx = Number(node.dataset.mermaidIdx);
        const code = mermaidBlocks[idx] || '';
        try {
          const { svg } = await mermaid.render(
            `mmd_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
            code
          );
          node.innerHTML = svg;
        } catch {
          node.innerHTML = `<pre><code>${escapeHtml(code)}</code></pre>`;
        }
      }
    }

    if (el.id === 'notesOutput') {
      rebuildFloatingToc(el);
    }
  }

  // ------------------ 服务商预设 ------------------
  const PROVIDERS = {
    deepseek:   { label: 'DeepSeek',        baseUrl: 'https://api.deepseek.com',               model: 'deepseek-v4-flash' },
    modelscope: { label: 'ModelScope 魔搭', baseUrl: 'https://api-inference.modelscope.cn/v1', model: 'deepseek-ai/DeepSeek-V4.1-Flash' },
    openai:     { label: 'OpenAI',          baseUrl: 'https://api.openai.com/v1',              model: 'gpt-4o-mini' },
    moonshot:   { label: 'Kimi / Moonshot', baseUrl: 'https://api.moonshot.cn/v1',             model: 'moonshot-v1-8k' },
    zhipu:      { label: '智谱 GLM',        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',   model: 'glm-4-flash' },
    custom:     { label: '自定义',          baseUrl: '',                                       model: '' },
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
    if (!chip) return;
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
    await renderMarkdown(el, text);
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

  /* ======================================================================
     存储容量告知 & 记忆备份导出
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
    el.textContent = `浏览器 localStorage 已用 ${formatBytes(used)}（常见上限约 5 MB，占 ${pct}%；建议定期点「导出备份 JSON」防丢）`;
  }

  /* ======================================================================
     章节记忆（与闪卡、术语表、AI 对话强绑定）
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
    if (manual) return manual.slice(0, 42);

    const lines = String(organizedMd || '').split('\n').map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      const cleaned = line
        .replace(/^#+\s*/, '')
        .replace(/^【|】$/g, '')
        .replace(/[*`]/g, '')
        .trim();
      if (cleaned && cleaned.length >= 2 && !/^(英文名词|全篇思维导图)/.test(cleaned)) {
        return cleaned.slice(0, 36);
      }
    }

    const fallback = String(rawInput || '').replace(/\s+/g, ' ').trim().slice(0, 28);
    return fallback ? `${fallback}…` : `章节记录_${new Date().toLocaleDateString('zh-CN')}`;
  }

  function upsertCurrentMaterial({ customTitle, rawInput, organizedMd, createNew = false }) {
    const list = getMaterials();
    let cur = createNew ? null : list.find((m) => m.id === getActiveMaterialId());
    const now = Date.now();
    const finalTitle = deriveCleanChapterTitle(customTitle, organizedMd, rawInput);

    if (!cur) {
      cur = {
        id: 'mat_' + now + '_' + Math.random().toString(36).slice(2, 6),
        title: finalTitle,
        rawInput: rawInput || '',
        organizedMd: organizedMd || '',
        createdAt: now,
      };
      list.unshift(cur);
    } else {
      cur.title = finalTitle;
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
      opt.textContent = m.title;
      if (cur && cur.id === m.id) opt.selected = true;
      sel.appendChild(opt);
    });
  }

  async function switchToMaterial(id) {
    const list = getMaterials();
    const target = list.find((m) => m.id === id);
    if (!target) return;
    setActiveMaterialId(target.id);
    if ($('#notesChapterTitle')) $('#notesChapterTitle').value = target.title || '';
    $('#notesInput').value = target.rawInput || '';
    if (target.organizedMd) {
      await renderMarkdown($('#notesOutput'), target.organizedMd);
      if ($('#notesExportMd')) $('#notesExportMd').disabled = false;
      if ($('#notesExportPdf')) $('#notesExportPdf').disabled = false;
      if ($('#notesExport')) $('#notesExport').disabled = false;
      $('#notesActions').style.display = 'flex';
    } else {
      $('#notesOutput').innerHTML = '<p class="placeholder">生成的笔记会显示在这里。</p>';
      if ($('#notesExportMd')) $('#notesExportMd').disabled = true;
      if ($('#notesExportPdf')) $('#notesExportPdf').disabled = true;
      if ($('#notesExport')) $('#notesExport').disabled = true;
      $('#notesActions').style.display = 'none';
      rebuildFloatingToc($('#notesOutput'));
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

  window.deleteMaterialCascade = async function(materialId) {
    const list = getMaterials();
    const target = list.find((m) => m.id === materialId);
    if (!target) return;

    if (!confirm(`确定删除章节记忆「${target.title}」吗？\n该章节关联的梳理笔记、闪卡、术语表及 AI 对话将被一并删除，不可恢复。`)) {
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
        await switchToMaterial(fallback.id);
      } else {
        if ($('#notesChapterTitle')) $('#notesChapterTitle').value = '';
        $('#notesInput').value = '';
        $('#notesOutput').innerHTML = '<p class="placeholder">生成的笔记会显示在这里。</p>';
        if ($('#notesExportMd')) $('#notesExportMd').disabled = true;
        if ($('#notesExportPdf')) $('#notesExportPdf').disabled = true;
        if ($('#notesExport')) $('#notesExport').disabled = true;
        $('#notesActions').style.display = 'none';
        rebuildFloatingToc($('#notesOutput'));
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
    toast(`已删除「${target.title}」及其全部关联闪卡、术语与对话`);
  };

  function initMemoryBar() {
    $('#activeMaterialSelect')?.addEventListener('change', (e) => {
      if (e.target.value) switchToMaterial(e.target.value);
    });

    $('#openMemoryModal')?.addEventListener('click', () => {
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
        return `
          <div style="border:1px solid #dde6ef;border-radius:10px;padding:10px 12px;margin-bottom:8px;display:flex;justify-content:space-between;align-items:center;gap:10px;">
            <div style="min-width:0;">
              <div style="font-weight:600;color:#135a91;word-break:break-all;">${escapeHtml(m.title)}</div>
              <div style="font-size:12px;color:#6b7a8d;">关联闪卡 ${cCnt} 张 · 关联术语 ${gCnt} 条</div>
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

    $('#exportAllMemoryBtn')?.addEventListener('click', () => {
      const payload = {
        exportedAt: new Date().toISOString(),
        materials: getMaterials(),
        activeMaterialId: getActiveMaterialId(),
        cards: getCards(),
        glossary: getGlossary(),
        chatSessions: getChatSessions(),
        reviewCfg: getReviewCfg(),
      };
      downloadTextFile(
        `医学复习助手_记忆备份_${new Date().toISOString().slice(0, 10)}.json`,
        JSON.stringify(payload, null, 2),
        'application/json;charset=utf-8'
      );
      toast('已导出记忆备份 JSON');
    });
  }

  /* ======================================================================
     标签切换
     ====================================================================== */
  function switchToTab(tabName) {
    $$('.tab').forEach((b) => b.classList.remove('active'));
    $$('.panel').forEach((p) => p.classList.remove('active'));
    $(`.tab[data-tab="${tabName}"]`)?.classList.add('active');
    $(`#tab-${tabName}`)?.classList.add('active');
    if (tabName === 'notes') {
      const out = $('#notesOutput');
      if (out && out.querySelector('h1, h2, h3, h4')) rebuildFloatingToc(out);
    }
  }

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
     教材梳理（恢复最初风格 + 仅在结尾附带全篇思维导图总结 + .md/.txt/.docx/.pdf 导入）
     ====================================================================== */
  function stripGlossarySectionFromMarkdown(md) {
    if (!md) return '';
    return md.replace(/\n{1,2}#{2,4}\s*(?:英文名词|专业术语表|术语归纳)[\s\S]*$/i, '').trim();
  }

  async function extractTextFromUploadedFile(file) {
    const name = (file.name || '').toLowerCase();

    if (name.endsWith('.docx') && window.mammoth) {
      const buf = await file.arrayBuffer();
      const res = await window.mammoth.extractRawText({ arrayBuffer: buf });
      const text = (res.value || '').trim();
      if (!text) throw new Error('Word 文档中未提取到文本内容');
      return text;
    }

    if (name.endsWith('.pdf') && window.pdfjsLib) {
      const buf = await file.arrayBuffer();
      const pdf = await window.pdfjsLib.getDocument({ data: buf }).promise;
      const pages = [];
      let totalChars = 0;
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        const pageText = content.items.map((it) => it.str).join(' ').trim();
        totalChars += pageText.length;
        pages.push(pageText);
      }
      const joined = pages.join('\n\n').trim();
      if (!joined || totalChars < 15) {
        throw new Error('识别不到文字层：该 PDF 可能是扫描版或图片层 PDF。请先复制文本粘贴，或使用 OCR 工具识别后再导入。');
      }
      return joined;
    }

    return await file.text();
  }

  function initNotes() {
    $('#importHelpBtn')?.addEventListener('click', () => {
      openModal(
        '文件导入与 PDF 文字层说明',
        `<p style="font-size:13.5px;line-height:1.7;margin:0 0 8px;">
          支持导入 <strong>.md</strong>、<strong>.txt</strong>、<strong>.docx（Word）</strong> 与含文字层的 <strong>.pdf</strong>。
        </p>
        <p style="font-size:13px;color:#6b7a8d;line-height:1.65;margin:0;">
          ⚠️ <strong>请尽量提供纯文本或可复制文字层的文档</strong>：若上传的是扫描版 / 图片层 PDF，浏览器纯前端无法直接识别图像内文字，会提示“识别不到文字层（图片层 PDF）”，建议先复制文本或用 OCR 转为可检索文本后再导入。
        </p>`,
        null
      );
    });

    $('#notesFileInput')?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      if ($('#notesFileName')) $('#notesFileName').textContent = file.name;
      toast('正在读取文件…');
      try {
        const text = await extractTextFromUploadedFile(file);
        $('#notesInput').value = text.trim();
        if ($('#notesChapterTitle') && !$('#notesChapterTitle').value.trim()) {
          $('#notesChapterTitle').value = file.name.replace(/\.(pdf|docx|md|markdown|txt)$/i, '');
        }
        toast('文件内容已载入');
      } catch (err) {
        if ($('#notesFileName')) $('#notesFileName').textContent = '导入失败';
        openModal('文件导入提示', `<p style="color:#d05a55;font-size:13.5px;line-height:1.65;">${escapeHtml(err.message)}</p>`, null);
      } finally {
        e.target.value = '';
      }
    });

    $('#notesRun').addEventListener('click', async () => {
      if (!ensureConfigured()) return;
      const src = $('#notesInput').value.trim();
      if (!src) return toast('请先粘贴教材内容');
      const withEn = $('#notesEnglish').checked;
      const customTitle = $('#notesChapterTitle')?.value.trim() || '';

      const sys = '你是一位资深医学教师，擅长帮学生梳理重点、辅助记忆。请用简体中文、Markdown 格式输出，结构清晰。';
      let prompt =
        '请阅读下面的医学教材内容，帮我做复习笔记，包含：\n' +
        '1. 【重点提炼】分层级列出核心知识点；如整段都重要就如实说明并保留全部要点。\n' +
        '2. 【易混/易错点】提醒容易混淆或考点陷阱。\n' +
        '3. 【记忆方法】针对难记的点，给出口诀、联想、对比表格等具体记忆技巧。\n';
      if (withEn) {
        prompt +=
          '4. 【英文名词归纳与分析】在笔记最后单独一节，标题写作「## 英文名词」，' +
          '用 Markdown 表格列出，表头为 |英文|中文|说明/记忆点|，覆盖文中出现的重要英文/拉丁术语、缩写。\n';
      }
      prompt +=
        '最后，在整篇笔记结尾附上一节「### 全篇思维导图总结」，使用 ```mermaid mindmap 代码块对整篇笔记做结构总览（仅基于笔记内容，不虚构）。\n' +
        '\n教材内容如下：\n"""\n' + src + '\n"""';

      const btn = $('#notesRun');
      btn.disabled = true;
      btn.textContent = '生成中…';
      try {
        const md = await chatToElement($('#notesOutput'), [
          { role: 'system', content: sys },
          { role: 'user', content: prompt },
        ]);
        if ($('#notesExportMd')) $('#notesExportMd').disabled = false;
        if ($('#notesExportPdf')) $('#notesExportPdf').disabled = false;
        if ($('#notesExport')) $('#notesExport').disabled = false;
        $('#notesActions').style.display = 'flex';
        $('#notesToGlossary').style.display = withEn ? 'inline-block' : 'none';

        const curMat = getActiveMaterial();
        const isDifferentDoc = !curMat || (curMat.rawInput || '').trim() !== src;
        const savedMat = upsertCurrentMaterial({
          customTitle,
          rawInput: src,
          organizedMd: md,
          createNew: isDifferentDoc,
        });
        if ($('#notesChapterTitle') && !customTitle) {
          $('#notesChapterTitle').value = savedMat.title;
        }
      } catch (err) {
        $('#notesOutput').innerHTML = `<p style="color:#d05a55">出错：${escapeHtml(err.message)}</p>`;
      } finally {
        btn.disabled = false;
        btn.textContent = '生成笔记';
      }
    });

    $('#notesExportMd')?.addEventListener('click', () => {
      const cur = getActiveMaterial();
      const md = cur?.organizedMd || $('#notesOutput').innerText.trim();
      if (!md) return toast('没有可导出的内容');
      const title = $('#notesChapterTitle')?.value.trim() || cur?.title || '教材复习笔记';
      downloadTextFile(`${title}.md`, md, 'text/markdown;charset=utf-8');
      toast('已导出 Markdown (.md)');
    });

    const openNotesPdfModal = () => {
      const title = $('#notesChapterTitle')?.value.trim() || getActiveMaterial()?.title || '教材复习笔记';
      openExportStyleModal($('#notesOutput'), title);
    };
    $('#notesExportPdf')?.addEventListener('click', openNotesPdfModal);
    $('#notesExport')?.addEventListener('click', openNotesPdfModal);

    $('#notesToCards').addEventListener('click', () => {
      const cur = getActiveMaterial();
      generateCardsFrom(cur?.organizedMd || $('#notesInput').value.trim());
    });

    $('#notesToGlossary').addEventListener('click', () => {
      const cur = getActiveMaterial();
      extractGlossaryFrom(cur?.organizedMd || $('#notesInput').value.trim());
    });

    $('#notesRemoveGlossarySection')?.addEventListener('click', async () => {
      const cur = getActiveMaterial();
      if (!cur || !cur.organizedMd) return toast('当前没有已整理的笔记');
      const cleaned = stripGlossarySectionFromMarkdown(cur.organizedMd);
      cur.organizedMd = cleaned;
      saveMaterials(getMaterials());
      await renderMarkdown($('#notesOutput'), cleaned);
      toast('已从笔记正文中移除术语表段落');
    });

    $('#notesClearAll')?.addEventListener('click', () => {
      if (!confirm('确定清空当前教材梳理输入与输出区吗？')) return;
      if ($('#notesChapterTitle')) $('#notesChapterTitle').value = '';
      if ($('#notesFileName')) $('#notesFileName').textContent = '未导入文件';
      if ($('#notesFileInput')) $('#notesFileInput').value = '';
      $('#notesInput').value = '';
      $('#notesOutput').innerHTML = '<p class="placeholder">生成的笔记会显示在这里；全站任意位置选中文字均可直接向右侧 AI 助教提问。</p>';
      if ($('#notesExportMd')) $('#notesExportMd').disabled = true;
      if ($('#notesExportPdf')) $('#notesExportPdf').disabled = true;
      if ($('#notesExport')) $('#notesExport').disabled = true;
      $('#notesActions').style.display = 'none';
      rebuildFloatingToc($('#notesOutput'));
    });
  }

  /* ======================================================================
     顶层可拖拽 + 可缩放 + 可收起悬浮目录
     ====================================================================== */
  function rebuildFloatingToc(containerEl) {
    const body = $('#floatingTocBody');
    if (!body) return;
    const headings = Array.from(containerEl.querySelectorAll('h1, h2, h3, h4'));
    if (!headings.length) {
      body.innerHTML = '<div class="toc-empty">暂无标题目录</div>';
      return;
    }
    body.innerHTML = '';
    headings.forEach((h, i) => {
      if (!h.id) h.id = `sec_hd_${i}`;
      const a = document.createElement('a');
      a.href = `#${h.id}`;
      a.className = `toc-link ${h.tagName === 'H3' || h.tagName === 'H4' ? 'lvl-3' : ''}`;
      a.textContent = h.textContent.trim();
      a.title = h.textContent.trim();
      a.addEventListener('click', (e) => {
        e.preventDefault();
        h.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      body.appendChild(a);
    });
  }

  function initFloatingToc() {
    const toc = $('#floatingToc');
    const dragHandle = $('#floatingTocDragHandle');
    const resizeHandle = $('#floatingTocResizeHandle');
    if (!toc || !dragHandle || !resizeHandle) return;

    const savedState = store.get('floatingTocState', null);
    if (savedState) {
      if (typeof savedState.left === 'number') toc.style.left = savedState.left + 'px';
      if (typeof savedState.top === 'number') toc.style.top = savedState.top + 'px';
      if (typeof savedState.width === 'number') toc.style.width = savedState.width + 'px';
      if (typeof savedState.height === 'number') toc.style.height = savedState.height + 'px';
      if (savedState.collapsed) toc.classList.add('collapsed');
    }

    const persistTocState = () => {
      const rect = toc.getBoundingClientRect();
      store.set('floatingTocState', {
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        collapsed: toc.classList.contains('collapsed'),
      });
    };

    $('#toggleTocBtn')?.addEventListener('click', () => {
      const next = !toc.classList.contains('collapsed');
      toc.classList.toggle('collapsed', next);
      persistTocState();
    });

    $('#collapseTocBtn')?.addEventListener('click', () => {
      toc.classList.add('collapsed');
      persistTocState();
    });

    let dragging = false;
    let offsetX = 0;
    let offsetY = 0;

    dragHandle.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      dragging = true;
      const rect = toc.getBoundingClientRect();
      offsetX = e.clientX - rect.left;
      offsetY = e.clientY - rect.top;
      document.body.style.userSelect = 'none';
      e.preventDefault();
    });

    let resizing = false;
    let startX = 0;
    let startY = 0;
    let startW = 0;
    let startH = 0;

    resizeHandle.addEventListener('mousedown', (e) => {
      resizing = true;
      const rect = toc.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      startW = rect.width;
      startH = rect.height;
      document.body.style.userSelect = 'none';
      e.preventDefault();
      e.stopPropagation();
    });

    document.addEventListener('mousemove', (e) => {
      if (dragging) {
        const nextLeft = Math.min(window.innerWidth - 90, Math.max(8, e.clientX - offsetX));
        const nextTop = Math.min(window.innerHeight - 60, Math.max(8, e.clientY - offsetY));
        toc.style.left = nextLeft + 'px';
        toc.style.top = nextTop + 'px';
      } else if (resizing) {
        const nextW = Math.min(520, Math.max(170, startW + (e.clientX - startX)));
        const nextH = Math.min(window.innerHeight * 0.85, Math.max(140, startH + (e.clientY - startY)));
        toc.style.width = nextW + 'px';
        toc.style.height = nextH + 'px';
      }
    });

    document.addEventListener('mouseup', () => {
      if (dragging || resizing) {
        dragging = false;
        resizing = false;
        document.body.style.userSelect = '';
        persistTocState();
      }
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
        if ($('#examExportMd')) $('#examExportMd').disabled = false;
        if ($('#examExportPdf')) $('#examExportPdf').disabled = false;
        if ($('#examExport')) $('#examExport').disabled = false;
      } catch (err) {
        $('#examOutput').innerHTML = `<p style="color:#d05a55">出错：${escapeHtml(err.message)}</p>`;
      } finally {
        btn.disabled = false; btn.textContent = '分析并生成模拟题';
      }
    });

    $('#examExportMd')?.addEventListener('click', () => {
      const txt = $('#examOutput').innerText.trim();
      if (!txt) return toast('没有可导出的内容');
      downloadTextFile('真题分析与模拟题.md', txt, 'text/markdown;charset=utf-8');
      toast('已导出 Markdown (.md)');
    });

    const openExamPdfModal = () => openExportStyleModal($('#examOutput'), '真题分析与模拟题');
    $('#examExportPdf')?.addEventListener('click', openExamPdfModal);
    $('#examExport')?.addEventListener('click', openExamPdfModal);

    $('#examClearAll')?.addEventListener('click', () => {
      if (!confirm('确定清空真题模拟的输入与输出吗？')) return;
      $('#examInput').value = '';
      $('#examOutput').innerHTML = '<p class="placeholder">出题规律分析与模拟题会显示在这里。</p>';
      if ($('#examExportMd')) $('#examExportMd').disabled = true;
      if ($('#examExportPdf')) $('#examExportPdf').disabled = true;
      if ($('#examExport')) $('#examExport').disabled = true;
    });
  }

  /* ======================================================================
     右侧全局 AI 助教侧栏（完整保留“一问一答”记录 + 可调宽/收起 + 划词提问）
     ====================================================================== */
  const QA_ENGINE_SYSTEM_PROMPT = `你是一位兼具深厚学科功底与高效学习方法论的 AI 助教。
你的高效体现在：
1. 专业的整理与背诵方法：擅长帮用户拆解复杂概念、建立对比框架、提炼记忆锚点与背诵线索。
2. 专业的认知与边界感：严格依据当前参考材料与引用片段作答，明确区分“材料明确依据”与“补充学科常识/推理”；材料未提及的不编造，用户前提有误时直接指出并给出正确认知。
3. 直接明了、不拖泥带水：去掉“太棒了、这个问题问得很好、没问题我来帮你”等客套附和，直接给出清晰、准确、条理分明的知识阐释。`;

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
      title: title || (curMat ? `${curMat.title.slice(0, 12)} · 对话` : `对话 ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`),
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
    const list = getChatSessions();
    if (!list.length) return createNewChatSession();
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
    badge.textContent = mat ? `参考章节：${mat.title.slice(0, 18)}` : '未关联章节（通用问答）';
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

  // 完整渲染“一问一答”对话历史：
  // - 有引用时：“里面是我引用的内容”---这里是我的提问
  // - 无引用时：直接显示提问
  async function renderChatMessages() {
    const box = $('#aiChatMessages');
    if (!box) return;
    const session = ensureActiveChatSession();
    box.innerHTML = '';
    if (!session.messages.length) {
      box.innerHTML = '<p class="placeholder" style="font-size:13px;">在页面任意位置划选文字，或直接在下方输入问题开始一问一答。</p>';
      return;
    }

    for (const m of session.messages) {
      const div = document.createElement('div');
      div.className = `ai-msg ${m.role}`;
      if (m.role === 'user') {
        const qText = String(m.content || '').trim();
        const quoteText = String(m.quote || '').trim();
        const formattedUser = quoteText
          ? `“${quoteText}”---${qText}`
          : qText;

        const qLabel = document.createElement('div');
        qLabel.style.cssText = 'font-size:11px;opacity:.75;margin-bottom:3px;';
        qLabel.textContent = '提问：';

        const qBody = document.createElement('div');
        qBody.style.whiteSpace = 'pre-wrap';
        qBody.textContent = formattedUser;

        div.appendChild(qLabel);
        div.appendChild(qBody);
      } else {
        const header = document.createElement('div');
        header.style.cssText = 'font-size:11px;color:#6b7a8d;margin-bottom:4px;';
        header.textContent = 'AI 回答：';
        const body = document.createElement('div');
        await renderMarkdown(body, m.content);
        div.appendChild(header);
        div.appendChild(body);
      }
      box.appendChild(div);
    }
    box.scrollTop = box.scrollHeight;
  }

  async function sendSidebarMessage(customQuestion) {
    const inputEl = $('#aiSidebarInput');
    const question = (typeof customQuestion === 'string' ? customQuestion : inputEl.value).trim();
    if (!question && !pendingSelectionQuote) return toast('请输入问题');
    if (!ensureConfigured()) return;

    expandAISidebar();
    const finalQuestion = question || '请直接阐释这段选中的内容，并给出记忆/背诵抓手。';
    const quote = pendingSelectionQuote;

    inputEl.value = '';
    setSidebarQuote('');

    // 1. 保存并渲染你的提问（保留完整引用与问题）
    const session = ensureActiveChatSession();
    if (!session.messages.length) {
      session.title = finalQuestion.slice(0, 22);
    }
    session.messages.push({ role: 'user', content: finalQuestion, quote });
    saveChatSessions(getChatSessions());
    renderChatSessionSelect();
    await renderChatMessages();

    // 2. 在提问气泡下方流式渲染 AI 回答
    const box = $('#aiChatMessages');
    const aiBubble = document.createElement('div');
    aiBubble.className = 'ai-msg assistant';
    const aiHeader = document.createElement('div');
    aiHeader.style.cssText = 'font-size:11px;color:#6b7a8d;margin-bottom:4px;';
    aiHeader.textContent = 'AI 回答：';
    const aiBody = document.createElement('div');
    aiBody.className = 'typing-cursor';
    aiBubble.appendChild(aiHeader);
    aiBubble.appendChild(aiBody);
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
        content: '已载入当前章节参考材料，请直接提问。',
      });
    }

    const recent = session.messages.slice(-9, -1);
    recent.forEach((m) => {
      const contentWithQuote = m.quote ? `“${m.quote}”---${m.content}` : m.content;
      apiMessages.push({ role: m.role, content: contentWithQuote });
    });

    const currentUserPayload = quote
      ? `“${quote}”---${finalQuestion}`
      : finalQuestion;
    apiMessages.push({ role: 'user', content: currentUserPayload });

    const sendBtn = $('#aiSidebarSend');
    sendBtn.disabled = true;
    try {
      const reply = await chat(apiMessages, {
        temperature: 0.25,
        onToken: (_, full) => {
          aiBody.textContent = full;
          box.scrollTop = box.scrollHeight;
        },
      });
      aiBody.classList.remove('typing-cursor');
      await renderMarkdown(aiBody, reply);

      const latestSessions = getChatSessions();
      const targetSession = latestSessions.find((s) => s.id === session.id) || session;
      targetSession.messages.push({ role: 'assistant', content: reply });
      saveChatSessions(latestSessions);
      box.scrollTop = box.scrollHeight;
    } catch (err) {
      aiBody.classList.remove('typing-cursor');
      aiBody.innerHTML = `<span style="color:#d05a55">出错：${escapeHtml(err.message)}</span>`;
    } finally {
      sendBtn.disabled = false;
    }
  }

  function expandAISidebar() {
    const sidebar = $('#aiSidebar');
    if (sidebar && sidebar.classList.contains('collapsed')) {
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
    const finalQuestion = question || '请直接阐释这段选中的内容，并给出记忆/背诵抓手。';
    const quote = pendingSelectionQuote;

    inputEl.value = '';
    setSidebarQuote('');

    // 1. 先保存并渲染“你的提问”（一问一答中的“问”永久保留）
    const session = ensureActiveChatSession();
    if (!session.messages.length) {
      session.title = finalQuestion.slice(0, 22);
    }
    session.messages.push({ role: 'user', content: finalQuestion, quote });
    saveChatSessions(getChatSessions());
    renderChatSessionSelect();
    await renderChatMessages();

    // 2. 在提问气泡正下方创建“AI 回答”气泡并流式写入
    const box = $('#aiChatMessages');
    const aiBubble = document.createElement('div');
    aiBubble.className = 'ai-msg assistant';
    const aiHeader = document.createElement('div');
    aiHeader.style.cssText = 'font-size:11px;color:#6b7a8d;margin-bottom:4px;';
    aiHeader.textContent = 'AI 回答：';
    const aiBody = document.createElement('div');
    aiBody.className = 'typing-cursor';
    aiBubble.appendChild(aiHeader);
    aiBubble.appendChild(aiBody);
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
        content: '已载入当前章节参考材料，请直接提问。',
      });
    }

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
        temperature: 0.25,
        onToken: (_, full) => {
          aiBody.textContent = full;
          box.scrollTop = box.scrollHeight;
        },
      });
      aiBody.classList.remove('typing-cursor');
      await renderMarkdown(aiBody, reply);

      // 3. 将完整的“答”存入同一会话，形成成对的“问 + 答”
      const latestSessions = getChatSessions();
      const targetSession = latestSessions.find((s) => s.id === session.id) || session;
      targetSession.messages.push({ role: 'assistant', content: reply });
      saveChatSessions(latestSessions);
      box.scrollTop = box.scrollHeight;
    } catch (err) {
      aiBody.classList.remove('typing-cursor');
      aiBody.innerHTML = `<span style="color:#d05a55">出错：${escapeHtml(err.message)}</span>`;
    } finally {
      sendBtn.disabled = false;
    }
  }

  function initAIResizeHandle() {
    const handle = $('#aiResizeHandle');
    if (!handle) return;
    const savedW = parseInt(store.get('aiSidebarWidth', 390), 10) || 390;
    document.documentElement.style.setProperty('--ai-width', `${savedW}px`);

    let dragging = false;
    handle.addEventListener('mousedown', (e) => {
      dragging = true;
      handle.classList.add('dragging');
      document.body.style.userSelect = 'none';
      e.preventDefault();
    });

    document.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const nextW = Math.min(680, Math.max(280, window.innerWidth - e.clientX));
      document.documentElement.style.setProperty('--ai-width', `${nextW}px`);
    });

    document.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      handle.classList.remove('dragging');
      document.body.style.userSelect = '';
      const curW = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--ai-width'), 10) || 390;
      store.set('aiSidebarWidth', curW);
    });
  }

  function initGlobalAISidebar() {
    if (!$('#aiSidebar')) return;
    const collapsed = store.get('aiSidebarCollapsed', false);
    if (collapsed) $('#aiSidebar').classList.add('collapsed');

    initAIResizeHandle();

    $('#toggleAiDrawerBtn')?.addEventListener('click', () => {
      const sidebar = $('#aiSidebar');
      const next = !sidebar.classList.contains('collapsed');
      sidebar.classList.toggle('collapsed', next);
      store.set('aiSidebarCollapsed', next);
    });

    $('#aiCollapseBtn')?.addEventListener('click', () => {
      $('#aiSidebar').classList.add('collapsed');
      store.set('aiSidebarCollapsed', true);
    });

    $('#aiNewChatBtn')?.addEventListener('click', () => {
      createNewChatSession();
      toast('已开启新对话');
    });

    $('#aiSessionSelect')?.addEventListener('change', (e) => {
      setActiveChatSessionId(e.target.value);
      renderChatMessages();
    });

    $('#aiDeleteSessionBtn')?.addEventListener('click', () => {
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

    $('#aiClearQuoteBtn')?.addEventListener('click', () => setSidebarQuote(''));
    $('#aiSidebarSend')?.addEventListener('click', () => sendSidebarMessage());
    $('#aiSidebarInput')?.addEventListener('keydown', (e) => {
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

  function initGlobalSelectionAsk() {
    const askBtn = $('#selectionAskBtn');
    if (!askBtn) return;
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
      $('#aiSidebarInput')?.focus();
      toast('已引用选中内容，输入问题或直接按回车提问');
    });
  }

  /* ======================================================================
     闪卡（问答 + 考试名词解释 + 艾宾浩斯比例/固定时间 + 独立复习 + 导出 Anki）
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

  function getReviewCfg() { return { ...DEFAULT_REVIEW_CFG, ...store.get('reviewCfg', {}) }; }
  function saveReviewCfg(cfg) { store.set('reviewCfg', cfg); updateReviewModeBadge(); }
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
    $('#cardsShowAllMaterials')?.addEventListener('change', renderCardList);
    $('#cardsStart').addEventListener('click', startReview);
    $('#cardsStop')?.addEventListener('click', () => stopReview('已终止复习，当前进度已保存'));
    $('#cardsIntervalCfg')?.addEventListener('click', openReviewConfigModal);
    $('#cardsAdd').addEventListener('click', () => {
      openModal('添加闪卡', `<textarea id="mFront" rows="2" placeholder="正面（问题 / 【名词解释】XX）"></textarea>
        <textarea id="mBack" rows="2" placeholder="背面（答案 / 名词解释要点）"></textarea>`,
        () => {
          const front = $('#mFront').value.trim(), back = $('#mBack').value.trim();
          if (!front || !back) return toast('正反面都要填');
          addCards([{ front, back }]);
        });
    });
    $('#cardsExportAnki')?.addEventListener('click', exportCardsAnkiTxt);
    const openCardsPdfModal = () => openExportStyleModal($('#cardList'), '闪卡列表');
    $('#cardsExportPdf')?.addEventListener('click', openCardsPdfModal);
    $('#cardsExport')?.addEventListener('click', openCardsPdfModal);

    $('#cardsClearAll')?.addEventListener('click', () => {
      const showAll = $('#cardsShowAllMaterials')?.checked;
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

  function exportCardsAnkiTxt() {
    const cards = getVisibleCards();
    if (!cards.length) return toast('没有可导出的闪卡');
    const materials = getMaterials();
    const matMap = new Map(materials.map((m) => [m.id, m.title]));
    const cleanField = (s) => String(s || '').replace(/\t/g, ' ').replace(/\r?\n/g, '<br>').trim();

    const lines = cards.map((c) => {
      const rawTag = matMap.get(c.materialId) || '医学复习';
      const safeTag = rawTag.replace(/\s+/g, '_').replace(/[^\w\u4e00-\u9fa5_-]/g, '');
      return `${cleanField(c.front)}\t${cleanField(c.back)}\t${safeTag || '医学复习'}`;
    });

    const header = '#separator:tab\n#html:true\n#tags column:3\n';
    downloadTextFile(`Anki闪卡导出_${new Date().toISOString().slice(0, 10)}.txt`, header + lines.join('\n'));
    toast('已导出 Anki 兼容文件（导入 Anki 时选 Tab 分隔）');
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
          <small>例如填 10，则后续阶段按艾宾浩斯比例自动换算（10m → 30m → 12h → 1d → 2d → 4d → 7d → 15d）。</small>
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
    if ($('#cardsExportAnki')) $('#cardsExportAnki').disabled = visible.length === 0;
    if ($('#cardsExportPdf')) $('#cardsExportPdf').disabled = visible.length === 0;
    if ($('#cardsExport')) $('#cardsExport').disabled = visible.length === 0;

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
    if (!reviewQueue.length) reviewQueue = visible.slice();
    sessionTotalCount = reviewQueue.length;
    sessionReviewedCount = 0;
    isReviewing = true;

    if ($('#cardsTopBar')) $('#cardsTopBar').style.display = 'none';
    $('#cardList').style.display = 'none';
    if ($('#reviewArea')) $('#reviewArea').style.display = 'block';
    updateReviewModeBadge();
    nextCard();
  }

  function stopReview(msg = '已终止复习') {
    isReviewing = false;
    currentCard = null;
    reviewQueue = [];
    if ($('#reviewArea')) $('#reviewArea').style.display = 'none';
    if ($('#cardsTopBar')) $('#cardsTopBar').style.display = 'flex';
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
    if ($('#reviewProgress')) $('#reviewProgress').textContent = `进度 ${curIdx} / ${sessionTotalCount}`;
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
    toast('正在生成闪卡（含问答与名词解释）…');
    try {
      const txt = await chat([
        { role: 'system', content: '你输出严格的 JSON，不要多余文字。严禁编造原文未提及的事实。' },
        {
          role: 'user',
          content:
            '从下面医学内容里提炼 10-16 张闪卡，包含：\n' +
            '1) 关键知识点问答卡（正面为问题，背面为准确答案）；\n' +
            '2) 考试常考「名词解释」闪卡（正面写明「【名词解释】XX」，背面给出规范定义/要点）。\n' +
            '只输出 JSON 数组，每项形如 {"front":"正面","back":"背面"}。\n\n"""\n' + src + '\n"""',
        },
      ], { temperature: 0.25 });
      const arr = extractJson(txt);
      if (Array.isArray(arr) && arr.length) {
        addCards(arr.filter((x) => x.front && x.back));
      } else {
        toast('未能解析闪卡，请重试');
      }
    } catch (err) { toast('生成失败：' + err.message); }
  }

  /* ======================================================================
     术语表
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
    $('#glossaryShowAllMaterials')?.addEventListener('change', () => renderGlossary($('#glossarySearch').value.trim()));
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
    $('#glossaryExportMd')?.addEventListener('click', () => {
      const rows = getVisibleGlossary();
      if (!rows.length) return toast('没有可导出的术语');
      let md = '# 术语表\n\n| 英文 | 中文 | 说明 / 记忆点 |\n| :--- | :--- | :--- |\n';
      rows.forEach((x) => {
        md += `| ${String(x.en).replace(/\|/g, '\\|')} | ${String(x.zh).replace(/\|/g, '\\|')} | ${String(x.note || '').replace(/\|/g, '\\|')} |\n`;
      });
      downloadTextFile('术语表.md', md, 'text/markdown;charset=utf-8');
      toast('已导出 Markdown (.md)');
    });
    const openGlossaryPdfModal = () => openExportStyleModal($('#glossaryTableWrap'), '术语表');
    $('#glossaryExportPdf')?.addEventListener('click', openGlossaryPdfModal);
    $('#glossaryExport')?.addEventListener('click', openGlossaryPdfModal);

    $('#glossaryClearAll')?.addEventListener('click', () => {
      const showAll = $('#glossaryShowAllMaterials')?.checked;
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
    if ($('#glossaryExportMd')) $('#glossaryExportMd').disabled = visible.length === 0;
    if ($('#glossaryExportPdf')) $('#glossaryExportPdf').disabled = visible.length === 0;
    if ($('#glossaryExport')) $('#glossaryExport').disabled = visible.length === 0;
    const wrap = $('#glossaryTableWrap');
    const f = filter.toLowerCase();
    const rows = visible.filter((x) =>
      !f || x.en.toLowerCase().includes(f) || x.zh.toLowerCase().includes(f) || (x.note || '').toLowerCase().includes(f));
    if (!visible.length) {
      wrap.innerHTML = '<p class="placeholder">当前章节还没有术语。可在「教材梳理」勾选英文分析后一键导入。</p>';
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
    if (!src) return toast('请先在上方粘贴教材内容');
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
            await renderMarkdown($('#notesOutput'), cur.organizedMd);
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
     多形式真文字层导出（手写栏比例/方向/底纹 + 原生打印文字层 PDF）
     ====================================================================== */
  function openExportStyleModal(sourceEl, docTitle) {
    if (!sourceEl || !sourceEl.innerText.trim()) return toast('没有可导出的内容');
    openModal(
      '选择导出排版形式（真文字层 PDF）',
      `
      <div class="modal-form-row">
        <label>纸张方向与右侧手写栏形式</label>
        <select id="expLayoutMode">
          <option value="none">纯正文排版（无手写栏，适合电脑阅读/检索）</option>
          <option value="portrait-73">竖版 7:3 康奈尔手写栏（适合边看边写笔记）</option>
          <option value="landscape-6535">横版 6.5:3.5 手写栏（适合平板横屏记笔记）</option>
        </select>
      </div>
      <div class="modal-form-row">
        <label>手写栏底纹形式</label>
        <select id="expPatternMode">
          <option value="dots">浅色点阵</option>
          <option value="lines">浅色横线</option>
          <option value="blank">纯白留白</option>
        </select>
      </div>
      <small style="color:#6b7a8d;display:block;">点击确定后将唤起浏览器打印，选择「另存为 PDF」即可生成可搜索、可复制的文字层 PDF。</small>
      `,
      () => {
        const layout = $('#expLayoutMode')?.value || 'none';
        const pattern = $('#expPatternMode')?.value || 'dots';
        runTextLayerPrint(sourceEl, docTitle, layout, pattern);
      }
    );
  }

  function runTextLayerPrint(sourceEl, docTitle, layout, pattern) {
    const prevTitle = document.title;
    document.title = docTitle || '医学复习导出';

    let styleTag = document.getElementById('dynamic-export-print-style');
    if (!styleTag) {
      styleTag = document.createElement('style');
      styleTag.id = 'dynamic-export-print-style';
      document.head.appendChild(styleTag);
    }

    const isLandscape = layout === 'landscape-6535';
    const hasMargin = layout !== 'none';
    const marginWidth = layout === 'landscape-6535' ? '78mm' : '48mm';
    const bgCss =
      pattern === 'dots'
        ? 'background-image: radial-gradient(#cbd5e1 0.8px, transparent 0.8px); background-size: 5mm 5mm;'
        : pattern === 'lines'
          ? 'background-image: repeating-linear-gradient(to bottom, transparent 0, transparent 6.5mm, #e2e8f0 6.5mm, #e2e8f0 6.7mm);'
          : 'background: #ffffff;';

    styleTag.textContent = `
      @media print {
        @page {
          size: A4 ${isLandscape ? 'landscape' : 'portrait'};
          margin: 14mm;
        }
        .content {
          padding-right: ${hasMargin ? `calc(${marginWidth} + 6mm)` : '0'} !important;
        }
        .export-handwrite-col {
          display: ${hasMargin ? 'block' : 'none'} !important;
          position: fixed;
          top: 14mm;
          right: 14mm;
          bottom: 14mm;
          width: ${marginWidth};
          border-left: 1px dashed #cbd5e1;
          padding-left: 3mm;
          ${bgCss}
        }
      }
    `;

    let handwriteCol = document.getElementById('exportHandwriteCol');
    if (!handwriteCol) {
      handwriteCol = document.createElement('div');
      handwriteCol.id = 'exportHandwriteCol';
      handwriteCol.className = 'export-handwrite-col';
      handwriteCol.innerHTML = '<div style="font-size:8pt;color:#94a3b8;">笔记 / 补充记录</div>';
      document.body.appendChild(handwriteCol);
    }

    toast('正在准备真文字层 PDF 导出…');
    setTimeout(() => {
      window.print();
      document.title = prevTitle;
    }, 120);
  }

  function downloadTextFile(filename, content, mime = 'text/plain;charset=utf-8') {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  /* ======================================================================
     弹窗 / 转义
     ====================================================================== */
  let modalOnOk = null;
  function openModal(title, bodyHtml, onOk) {
    $('#modalTitle').textContent = title;
    $('#modalBody').innerHTML = bodyHtml;
    modalOnOk = onOk;
    if ($('#modalOk')) $('#modalOk').style.display = onOk ? 'inline-block' : 'none';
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
  initFloatingToc();
  initGlobalAISidebar();
  renderMaterialSelect();

  const initialMat = getActiveMaterial();
  if (initialMat) {
    if ($('#notesChapterTitle')) $('#notesChapterTitle').value = initialMat.title || '';
    $('#notesInput').value = initialMat.rawInput || '';
    if (initialMat.organizedMd) {
      renderMarkdown($('#notesOutput'), initialMat.organizedMd);
      if ($('#notesExportMd')) $('#notesExportMd').disabled = false;
      if ($('#notesExportPdf')) $('#notesExportPdf').disabled = false;
      if ($('#notesExport')) $('#notesExport').disabled = false;
      $('#notesActions').style.display = 'flex';
    }
  }
  refreshStorageHint();
  refreshModelChip();
})();
