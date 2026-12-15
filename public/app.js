/* ==========================================================================
   医学复习助手 —— 前端主逻辑
   - 专业度为先 + 控制篇幅 + 自动判别输入类型（已整理笔记/MD vs 原始逐字稿/教材）
   - 善用 Mermaid 思维导图 / 块状图 / 鱼骨图 / 表格辅助记忆，严禁脱离原文与虚构
   - 真文字层 PDF（原生打印） + 导出 MD + 导出 Anki (.txt)
   - 可收起悬浮目录 + 右侧可拖拽调宽/可收起 AI 助教 + 全站划词提问
   - 章节记忆、闪卡、术语表、对话强绑定，删除记忆同步清理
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
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove('show'), 2600);
  }

  // 渲染 Markdown + Mermaid 图表 + 自动刷新悬浮目录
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
          const { svg } = await mermaid.render(`mmd_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`, code);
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
      if (cleaned && cleaned.length >= 2 && !/^(知识脉络|结构图解|对比|术语)/.test(cleaned)) {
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
    $('#notesChapterTitle').value = target.title || '';
    $('#notesInput').value = target.rawInput || '';
    if (target.organizedMd) {
      await renderMarkdown($('#notesOutput'), target.organizedMd);
      $('#notesExportMd').disabled = false;
      $('#notesExportPdf').disabled = false;
      $('#notesActions').style.display = 'flex';
    } else {
      $('#notesOutput').innerHTML = '<p class="placeholder">生成的笔记会显示在这里。</p>';
      $('#notesExportMd').disabled = true;
      $('#notesExportPdf').disabled = true;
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

  // 回看记忆中删除某条时，严格同步删除该教材下的闪卡、术语表、对话记录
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
        $('#notesChapterTitle').value = '';
        $('#notesInput').value = '';
        $('#notesOutput').innerHTML = '<p class="placeholder">生成的笔记会显示在这里。</p>';
        $('#notesExportMd').disabled = true;
        $('#notesExportPdf').disabled = true;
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
     教材 / 整理稿梳理（自动识别类型 + 专业度优先 + 篇幅克制 + 图表/表格辅助）
     ====================================================================== */
  const NOTES_SYSTEM_PROMPT = `你是一位严谨的学科助教与复习结构化专家。用户通常贴入“已经由逐字稿转化/整理好的内容”（多为 Markdown 或结构化文本），偶尔也会贴入原始逐字稿或教材/PDF提取文本。

【第一步：自动判别输入类型（不输出冗长废话）】
- 若输入已是“整理好的笔记 / Markdown 稿”：保留原有专业知识骨架与核心细节，重点提升结构清晰度、段落辨识度，并补强**思维导图（Mermaid）**、**块状/流程或鱼骨图（Mermaid）**、**对比表格**与**记忆抓手**，避免简单重复原文。
- 若输入是“原始逐字稿 / 零散教材文本”：先清理口语废话、断行错乱与明显识别错字，再按上述结构化方式提炼。

【核心准则：专业度第一 · 篇幅克制 · 严禁虚构】
1. **专业度首位**：准确使用学科术语、机制、分期/分类、鉴别要点与数值；涉及公式使用规范 LaTeX（行内 \`$...$\`，行间 \`$$...$$\`）。
2. **严禁脱离原文与虚构**：所有事实、结论、机制、病例与数据必须严格源自输入内容本身；输入未提及的内容绝不编造，不确定处如实说明。
3. **控制篇幅，拒绝无意义长列表**：精炼表达，避免把所有句子都拆成冗长的 bullet list；优先用清晰段落、**对比表格**、**Mermaid 思维导图（\`mindmap\`）**、**块状/因果鱼骨图（\`flowchart LR\` 或 \`flowchart TD\`）**组织关系与记忆逻辑。
4. **直接输出**：不要“好的/没问题/以下是为你整理的笔记”等客套前缀，直接开始输出。

【正反例对比】
【❌ 错误示范】（无视已有结构瞎改 + 堆砌20条长短句 bullet + 编造原文没有的结论）
### 要点汇总
- 知识点1……（冗长复述）
- 知识点2……（原文未提及的指南推荐）
- 知识点3……

【✅ 正确示范】（专业精准 + 篇幅克制 + 思维导图/鱼骨图/表格辅助记忆 + 严守原文）
### 核心知识梳理
（紧扣输入内容的精炼阐释，段落分明）

### 知识脉络思维导图
\`\`\`mermaid
mindmap
  root((核心主题))
    核心机制
      关键要点A
      关键要点B
    鉴别与记忆
      对比维度1
      记忆锚点
\`\`\`

### 因果/机制鱼骨图与对比表
\`\`\`mermaid
flowchart LR
  Factor1[诱因/条件1] --> Core[核心病理/原理]
  Factor2[诱因/条件2] --> Core
  Core --> Out1[表现/特征1]
  Core --> Out2[表现/特征2]
\`\`\`

| 对比维度 | 要点 A | 要点 B |
| :--- | :--- | :--- |
| 核心特征 | ... | ... |
| 记忆抓手 | ... | ... |`;

  function stripGlossarySectionFromMarkdown(md) {
    if (!md) return '';
    return md.replace(/\n{1,2}#{2,4}\s*(?:英文名词|专业术语表|术语归纳)[\s\S]*$/i, '').trim();
  }

  async function extractTextFromUploadedFile(file) {
    const name = (file.name || '').toLowerCase();
    if (name.endsWith('.pdf') && window.pdfjsLib) {
      const buf = await file.arrayBuffer();
      const pdf = await window.pdfjsLib.getDocument({ data: buf }).promise;
      const pages = [];
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        const text = content.items.map((it) => it.str).join(' ');
        pages.push(text);
      }
      return pages.join('\n\n');
    }
    return await file.text();
  }

  function initNotes() {
    $('#notesFileInput').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      $('#notesFileName').textContent = file.name;
      toast('正在读取文件…');
      try {
        const text = await extractTextFromUploadedFile(file);
        $('#notesInput').value = text.trim();
        if (!$('#notesChapterTitle').value.trim()) {
          $('#notesChapterTitle').value = file.name.replace(/\.(pdf|md|markdown|txt)$/i, '');
        }
        toast('文件内容已载入');
      } catch (err) {
        toast('读取文件失败：' + err.message);
      }
    });

    $('#notesRun').addEventListener('click', async () => {
      if (!ensureConfigured()) return;
      const src = $('#notesInput').value.trim();
      if (!src) return toast('请先粘贴内容或导入文件');

      const withEn = $('#notesEnglish').checked;
      const customTitle = $('#notesChapterTitle').value.trim();

      let userPrompt =
        '请先自动判别下面输入文本属于“已整理的笔记/Markdown”还是“原始逐字稿/教材/零散文本”，再按专业度优先、篇幅克制、善用图表与表格的原则生成复习笔记：\n';
      if (withEn) {
        userPrompt +=
          '同时在末尾附上一节 `### 专业术语表`，用 Markdown 表格列出核心术语/英文、中文释义与简明记忆点。\n';
      }
      userPrompt += '\n输入内容如下：\n"""\n' + src + '\n"""';

      const btn = $('#notesRun');
      btn.disabled = true;
      btn.textContent = '梳理中…';
      try {
        const md = await chatToElement($('#notesOutput'), [
          { role: 'system', content: NOTES_SYSTEM_PROMPT },
          { role: 'user', content: userPrompt },
        ]);
        $('#notesExportMd').disabled = false;
        $('#notesExportPdf').disabled = false;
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
        if (!customTitle) {
          $('#notesChapterTitle').value = savedMat.title;
        }
        toast('已生成结构化笔记并关联当前章节');
      } catch (err) {
        $('#notesOutput').innerHTML = `<p style="color:#d05a55">出错：${escapeHtml(err.message)}</p>`;
      } finally {
        btn.disabled = false;
        btn.textContent = '生成结构化笔记';
      }
    });

    $('#notesExportMd').addEventListener('click', () => {
      const cur = getActiveMaterial();
      const md = cur?.organizedMd || $('#notesOutput').innerText.trim();
      if (!md) return toast('没有可导出的内容');
      const title = $('#notesChapterTitle').value.trim() || cur?.title || '复习笔记';
      downloadTextFile(`${title}.md`, md, 'text/markdown;charset=utf-8');
      toast('已导出 Markdown (.md)');
    });

    $('#notesExportPdf').addEventListener('click', () => {
      const title = $('#notesChapterTitle').value.trim() || '复习笔记';
      exportTextLayerPDF($('#notesOutput'), title);
    });

    $('#notesToCards').addEventListener('click', () => {
      const cur = getActiveMaterial();
      generateCardsFrom(cur?.organizedMd || $('#notesInput').value.trim());
    });

    $('#notesToGlossary').addEventListener('click', () => {
      const cur = getActiveMaterial();
      extractGlossaryFrom(cur?.organizedMd || $('#notesInput').value.trim());
    });

    $('#notesRemoveGlossarySection').addEventListener('click', async () => {
      const cur = getActiveMaterial();
      if (!cur || !cur.organizedMd) return toast('当前没有已整理的笔记');
      const cleaned = stripGlossarySectionFromMarkdown(cur.organizedMd);
      cur.organizedMd = cleaned;
      saveMaterials(getMaterials());
      await renderMarkdown($('#notesOutput'), cleaned);
      toast('已从笔记正文中移除术语表段落');
    });

    $('#notesClearAll').addEventListener('click', () => {
      if (!confirm('确定清空当前梳理输入与输出区吗？')) return;
      $('#notesChapterTitle').value = '';
      $('#notesFileName').textContent = '未导入文件';
      $('#notesFileInput').value = '';
      $('#notesInput').value = '';
      $('#notesOutput').innerHTML = '<p class="placeholder">生成的笔记会显示在这里；全站任意位置选中文字均可直接向右侧 AI 助教提问。</p>';
      $('#notesExportMd').disabled = true;
      $('#notesExportPdf').disabled = true;
      $('#notesActions').style.display = 'none';
      rebuildFloatingToc($('#notesOutput'));
    });
  }

  /* ======================================================================
     可收起悬浮目录（TOC）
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
    const collapsed = store.get('floatingTocCollapsed', false);
    if (collapsed) $('#floatingToc').classList.add('collapsed');

    $('#toggleTocBtn').addEventListener('click', () => {
      const toc = $('#floatingToc');
      const next = !toc.classList.contains('collapsed');
      toc.classList.toggle('collapsed', next);
      store.set('floatingTocCollapsed', next);
    });

    $('#collapseTocBtn').addEventListener('click', () => {
      $('#floatingToc').classList.add('collapsed');
      store.set('floatingTocCollapsed', true);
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
        `你是一位严谨的命题专家。下面是历年真题，请：\n` +
        `1. 【出题规律分析】总结高频考点、题型分布、常见陷阱与命题趋势。\n` +
        `2. 【预测模拟题】据此出 ${count} 道${type === '综合' ? '题型综合搭配' : '「' + type + '」'}的预测模拟题，难度「${level}」。\n` +
        `   每题给出题干；选择题给出选项。所有题目的【参考答案】与【解析】统一放到最后。\n` +
        `请用简体中文、Markdown 输出。\n\n历年真题：\n"""\n${src}\n"""`;

      const btn = $('#examRun'); btn.disabled = true; btn.textContent = '生成中…';
      try {
        await chatToElement($('#examOutput'), [
          { role: 'system', content: '你是经验丰富的考试命题与辅导专家，回答精准克制。' },
          { role: 'user', content: prompt },
        ]);
        $('#examExportMd').disabled = false;
        $('#examExportPdf').disabled = false;
      } catch (err) {
        $('#examOutput').innerHTML = `<p style="color:#d05a55">出错：${escapeHtml(err.message)}</p>`;
      } finally {
        btn.disabled = false; btn.textContent = '分析并生成模拟题';
      }
    });

    $('#examExportMd').addEventListener('click', () => {
      const txt = $('#examOutput').innerText.trim();
      if (!txt) return toast('没有可导出的内容');
      downloadTextFile('真题分析与模拟题.md', txt, 'text/markdown;charset=utf-8');
      toast('已导出 Markdown (.md)');
    });

    $('#examExportPdf').addEventListener('click', () =>
      exportTextLayerPDF($('#examOutput'), '真题分析与模拟题'));

    $('#examClearAll').addEventListener('click', () => {
      if (!confirm('确定清空真题模拟的输入与输出吗？')) return;
      $('#examInput').value = '';
      $('#examOutput').innerHTML = '<p class="placeholder">出题规律分析与模拟题会显示在这里。</p>';
      $('#examExportMd').disabled = true;
      $('#examExportPdf').disabled = true;
    });
  }

  /* ======================================================================
     右侧全局 AI 问答侧栏（支持拖拽调宽、收起、多会话记忆、全站划词提问）
     ====================================================================== */
  const QA_ENGINE_SYSTEM_PROMPT = `你是一位兼具深厚学科功底与高效学习方法论的 AI 助教。
你的高效体现在：
1. **专业整理与背诵方法**：擅长帮用户拆解复杂概念、建立对比框架、提炼记忆锚点与检索线索，同时控制篇幅，避免冗长啰嗦。
2. **专业认知与严守边界**：优先依据当前参考材料与引用片段作答，明确区分“材料明确依据”与“补充学科常识/推理”；材料未提及的不编造，用户前提有误时直接指出并给出正确认知。
3. **直接明了，不拖泥带水**：去掉“太棒了、这个问题问得很好、没问题我来帮你”等客套附和，直接给出清晰、准确、条理分明的知识阐释（适度使用段落、加粗、表格与规范 LaTeX）。

【正反例对比】
【❌ 错误示范】（空洞附和 + 泛泛而谈）
太棒了！你问的这个问题非常经典！建议你多看几遍、多做题，慢慢就熟悉啦！

【✅ 正确示范】（直接切入 + 专业拆解与记忆抓手）
这两者的核心区别在于**作用机制**与**适用前提**：
- **核心差异**：……（直接给出准确结论与依据）
- **记忆方法**：……（给出可落地的对比或记忆抓手）`;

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

  async function renderChatMessages() {
    const box = $('#aiChatMessages');
    if (!box) return;
    const session = ensureActiveChatSession();
    box.innerHTML = '';
    if (!session.messages.length) {
      box.innerHTML = '<p class="placeholder" style="font-size:13px;">在页面任意位置划选文字，或直接在下方输入问题开始交流。</p>';
      return;
    }
    for (const m of session.messages) {
      const div = document.createElement('div');
      div.className = `ai-msg ${m.role}`;
      if (m.role === 'user') {
        div.innerHTML =
          (m.quote ? `<div class="ai-msg-quote">引用：${escapeHtml(m.quote.slice(0, 90))}${m.quote.length > 90 ? '…' : ''}</div>` : '') +
          `<div>${escapeHtml(m.content)}</div>`;
      } else {
        await renderMarkdown(div, m.content);
      }
      box.appendChild(div);
    }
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
      $('#workspaceShell').classList.remove('ai-collapsed');
      store.set('aiSidebarCollapsed', false);
    }
  }

  async function sendSidebarMessage(customQuestion) {
    const inputEl = $('#aiSidebarInput');
    const question = (typeof customQuestion === 'string' ? customQuestion : inputEl.value).trim();
    if (!question && !pendingSelectionQuote) return toast('请输入问题');
    if (!ensureConfigured()) return;

    expandAISidebar();
    const finalQuestion = question || '请清晰阐释这段选中的内容，并给出记忆/理解抓手。';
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
    await renderChatMessages();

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
          aiBubble.textContent = full;
          box.scrollTop = box.scrollHeight;
        },
      });
      aiBubble.classList.remove('typing-cursor');
      await renderMarkdown(aiBubble, reply);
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

  function initAIResizeHandle() {
    const handle = $('#aiResizeHandle');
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
    const collapsed = store.get('aiSidebarCollapsed', false);
    if (collapsed) {
      $('#aiSidebar').classList.add('collapsed');
      $('#workspaceShell').classList.add('ai-collapsed');
    }

    initAIResizeHandle();

    $('#toggleAiDrawerBtn').addEventListener('click', () => {
      const sidebar = $('#aiSidebar');
      const next = !sidebar.classList.contains('collapsed');
      sidebar.classList.toggle('collapsed', next);
      $('#workspaceShell').classList.toggle('ai-collapsed', next);
      store.set('aiSidebarCollapsed', next);
    });

    $('#aiCollapseBtn').addEventListener('click', () => {
      $('#aiSidebar').classList.add('collapsed');
      $('#workspaceShell').classList.add('ai-collapsed');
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

  // 全站全局划词提问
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
     闪卡（艾宾浩斯比例 / 强制固定间隔 + 独立复习聚焦 + 导出 Anki）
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
    $('#cardsExportAnki').addEventListener('click', exportCardsAnkiTxt);
    $('#cardsExportPdf').addEventListener('click', () => exportTextLayerPDF($('#cardList'), '闪卡列表'));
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
    $('#cardsExportAnki').disabled = visible.length === 0;
    $('#cardsExportPdf').disabled = visible.length === 0;

    const wrap = $('#cardList');
    if (isReviewing) {
      wrap.style.display = 'none';
      return;
    }
    wrap.style.display = 'block';

    if (!visible.length) {
      wrap.innerHTML = '<p class="placeholder">当前章节还没有闪卡。可在「教材/笔记梳理」里一键生成，或手动添加。</p>';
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
        { role: 'system', content: '你输出严格的 JSON，不要多余文字。严禁编造原文未提及的事实。' },
        { role: 'user', content: '从下面内容里提炼 8-15 个关键知识点，做成问答式闪卡。只输出 JSON 数组，每项形如 {"front":"问题","back":"答案"}。\n\n"""\n' + src + '\n"""' },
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
     术语表（按当前章节匹配 + 导出 MD / 文字层 PDF）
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
      openModal('添加术语', `<input id="mEn" placeholder="术语 / 英文" />
        <input id="mZh" placeholder="中文释义" />
        <input id="mNote" placeholder="说明 / 记忆点（可选）" />`,
        () => {
          const en = $('#mEn').value.trim(), zh = $('#mZh').value.trim();
          if (!en || !zh) return toast('术语和中文释义必填');
          addGlossary([{ en, zh, note: $('#mNote').value.trim() }]);
        });
    });
    $('#glossaryExportMd').addEventListener('click', () => {
      const rows = getVisibleGlossary();
      if (!rows.length) return toast('没有可导出的术语');
      let md = '# 术语表\n\n| 术语 / 英文 | 中文释义 | 说明 / 记忆点 |\n| :--- | :--- | :--- |\n';
      rows.forEach((x) => {
        md += `| ${String(x.en).replace(/\|/g, '\\|')} | ${String(x.zh).replace(/\|/g, '\\|')} | ${String(x.note || '').replace(/\|/g, '\\|')} |\n`;
      });
      downloadTextFile('术语表.md', md, 'text/markdown;charset=utf-8');
      toast('已导出 Markdown (.md)');
    });
    $('#glossaryExportPdf').addEventListener('click', () =>
      exportTextLayerPDF($('#glossaryTableWrap'), '术语表'));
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
    $('#glossaryExportMd').disabled = visible.length === 0;
    $('#glossaryExportPdf').disabled = visible.length === 0;
    const wrap = $('#glossaryTableWrap');
    const f = filter.toLowerCase();
    const rows = visible.filter((x) =>
      !f || x.en.toLowerCase().includes(f) || x.zh.toLowerCase().includes(f) || (x.note || '').toLowerCase().includes(f));
    if (!visible.length) {
      wrap.innerHTML = '<p class="placeholder">当前章节还没有术语。可在「教材/笔记梳理」提取后一键导入。</p>';
      return;
    }
    let html = '<table class="glossary-table"><thead><tr><th>术语 / 英文</th><th>中文释义</th><th>说明 / 记忆点</th><th></th></tr></thead><tbody>';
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
    if (!src) return toast('请先粘贴或生成内容');
    if (!ensureConfigured()) return;
    const btn = $('#notesToGlossary');
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = '提取中…';
    try {
      const txt = await chat([
        { role: 'system', content: '你输出严格的 JSON，不要任何多余文字或代码块标记。严禁编造原文未提及的内容。' },
        { role: 'user', content:
          '从下面内容里提炼所有重要的专业术语、英文/拉丁名词或缩写，做成术语对照。' +
          '只输出一个 JSON 数组，每个元素形如 {"en":"术语或英文","zh":"中文含义","note":"简短说明或记忆点"}。' +
          '若确实没有，输出 []。\n\n"""\n' + src + '\n"""' },
      ], { temperature: 0.15 });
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
        toast('这段内容里没找到可提取的术语');
      }
    } catch (err) {
      toast('提取失败：' + err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  }

  /* ======================================================================
     导出工具：真文字层 PDF（原生打印，可搜索/可复制） & 文本下载
     ====================================================================== */
  function exportTextLayerPDF(sourceEl, docTitle) {
    if (!sourceEl || !sourceEl.innerText.trim()) return toast('没有可导出的内容');
    const prevTitle = document.title;
    document.title = docTitle || '医学复习导出';
    toast('已唤起打印/另存为 PDF（原生文字层，支持搜索与复制）');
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
    $('#modalOk').style.display = onOk ? 'inline-block' : 'none';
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
    $('#notesChapterTitle').value = initialMat.title || '';
    $('#notesInput').value = initialMat.rawInput || '';
    if (initialMat.organizedMd) {
      renderMarkdown($('#notesOutput'), initialMat.organizedMd);
      $('#notesExportMd').disabled = false;
      $('#notesExportPdf').disabled = false;
      $('#notesActions').style.display = 'flex';
    }
  }
  refreshStorageHint();
  refreshModelChip();
})();
