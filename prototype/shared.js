/* 文献阅读器原型 — 共享交互脚本（自包含，无外部依赖） */
(() => {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

  /* ── 主题：深色默认，localStorage 记忆，?theme= 覆盖（供预览/截图） ── */
  const THEME_KEY = 'reader-theme';
  const themeRoot = document.documentElement;
  const applyTheme = (t) => themeRoot.setAttribute('data-theme', t);
  (function initTheme() {
    let t = 'dark';
    try { if (localStorage.getItem(THEME_KEY) === 'light') t = 'light'; } catch (err) {}
    const q = new URLSearchParams(location.search).get('theme');
    if (q === 'light' || q === 'dark') t = q;
    applyTheme(t);
  })();
  document.addEventListener('click', (e) => {
    const set = e.target.closest('[data-theme-set]');
    if (set) {
      applyTheme(set.dataset.themeSet);
      try { localStorage.setItem(THEME_KEY, set.dataset.themeSet); } catch (err) {}
      return;
    }
    const btn = e.target.closest('[data-theme-toggle]');
    if (!btn) return;
    const next = themeRoot.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    applyTheme(next);
    try { localStorage.setItem(THEME_KEY, next); } catch (err) {}
  });

  /* 截断文本自动补 title（布局体检：截断处配 title 语义） */
  $$('.lib-title, .cell-authors, .t-label, .pv-url').forEach(el => {
    if (!el.title) el.title = el.textContent.trim();
  });

  /* ── 1440×900 画布自适应缩放 ─────────────────────────────── */
  const stage = $('.stage');
  const fitbox = $('.canvas-fit');
  const canvas = $('.canvas');
  const fit = () => {
    if (!stage || !fitbox || !canvas) return;
    const pad = 36;
    const s = Math.min(1, (stage.clientWidth - pad) / 1440, (stage.clientHeight - pad) / 900);
    canvas.style.transform = 'scale(' + s + ')';
    fitbox.style.width = 1440 * s + 'px';
    fitbox.style.height = 900 * s + 'px';
  };
  window.addEventListener('resize', fit);
  fit();

  /* ── 标签切换（通用） ────────────────────────────────────── */
  const activateTab = (scope, name) => {
    if (!scope || !name) return;
    $$('[data-tab]', scope).forEach(b => b.classList.toggle('is-active', b.dataset.tab === name));
    $$('[data-panel]', scope).forEach(p => { p.hidden = p.dataset.panel !== name; });
  };

  /* ── 全局点击委托：标签 / 折叠 / 侧栏分组 / 菜单 ────────── */
  document.addEventListener('click', (e) => {
    const tabBtn = e.target.closest('[data-tab]');
    if (tabBtn) { activateTab(tabBtn.closest('[data-tabs]'), tabBtn.dataset.tab); return; }

    const coll = e.target.closest('[data-collapse]');
    if (coll) {
      const card = coll.closest('[data-collapsible]');
      if (card) {
        const open = card.classList.toggle('is-open');
        coll.setAttribute('aria-expanded', String(open));
      }
      return;
    }

    const tree = e.target.closest('[data-tree]');
    if (tree) { tree.closest('.tree-group').classList.toggle('is-open'); return; }

    const mbtn = e.target.closest('[data-menu]');
    if (mbtn) {
      const menu = mbtn.parentElement.querySelector('.menu');
      const wasOpen = menu && menu.classList.contains('is-open');
      $$('.menu.is-open').forEach(m => m.classList.remove('is-open'));
      if (menu && !wasOpen) menu.classList.add('is-open');
      return;
    }
    if (!e.target.closest('.menu')) $$('.menu.is-open').forEach(m => m.classList.remove('is-open'));
  });

  /* ── AI 消息构造 ─────────────────────────────────────────── */
  const msgEl = (kind, text) => {
    const wrap = document.createElement('article');
    wrap.className = 'msg ' + (kind === 'user' ? 'msg-user' : 'msg-ai');
    const label = document.createElement('div');
    label.className = 'msg-label';
    label.textContent = kind === 'user' ? '用户' : 'AI 助手';
    const body = document.createElement('div');
    body.className = 'msg-body';
    body.textContent = text;
    wrap.append(label, body);
    return wrap;
  };

  const scrollToolBody = () => {
    const body = $('.tool-body');
    if (body) body.scrollTop = body.scrollHeight;
  };

  $$('.chat-input').forEach(form => {
    const input = form.querySelector('input');
    const list = document.getElementById(form.dataset.target || '');
    if (!input || !list) return;
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const v = input.value.trim();
      if (!v) return;
      list.appendChild(msgEl('user', v));
      input.value = '';
      scrollToolBody();
      setTimeout(() => { list.appendChild(msgEl('ai', '正在结合当前文献的上下文作答，请稍候……')); scrollToolBody(); }, 500);
    });
  });

  $$('[data-clear-msgs]').forEach(btn => btn.addEventListener('click', () => {
    const list = document.getElementById(btn.dataset.clearMsgs || '');
    if (!list) return;
    list.textContent = '';
    const empty = $('#chat-empty');
    if (empty) empty.hidden = false;
  }));

  /* ── 工具箱收起 / 展开（页面 1 等） ──────────────────────── */
  const toolPanel = $('#toolbox');
  const toolExpandBtn = $('#tool-expand');
  $$('[data-tool-toggle]').forEach(btn => btn.addEventListener('click', () => {
    if (!toolPanel) return;
    const willHide = !toolPanel.hidden;
    toolPanel.hidden = willHide;
    if (toolExpandBtn) toolExpandBtn.hidden = !willHide;
  }));

  /* ── 页面 1 · 选区浮条 ───────────────────────────────────── */
  const selMark = $('#sel-mark');
  const floatbar = $('#floatbar');
  if (selMark && floatbar) {
    selMark.addEventListener('click', (e) => {
      e.stopPropagation();
      floatbar.classList.toggle('show');
    });
    document.addEventListener('click', (e) => {
      if (!floatbar.classList.contains('show')) return;
      if (!e.target.closest('#floatbar') && !e.target.closest('#sel-mark')) floatbar.classList.remove('show');
    });
    $$('[data-act]', floatbar).forEach(btn => btn.addEventListener('click', () => {
      const act = btn.dataset.act;
      if (act === 'translate') {
        const t = $('#sel-trans');
        if (t) t.hidden = !t.hidden;
      } else if (act === 'ai') {
        activateTab($('#toolbox'), 'ai');
        const list = $('#msg-list');
        if (list) {
          const empty = $('#chat-empty');
          if (empty) empty.hidden = true;
          list.appendChild(msgEl('user', '这句话里的两个知识图谱补全任务分别是什么？'));
          setTimeout(() => { list.appendChild(msgEl('ai', '分别是链接预测与实体分类。前者在给定头实体与关系时对尾实体排序，后者对实体的类型集合做多标签分类。')); scrollToolBody(); }, 450);
        }
      } else if (act === 'note') {
        activateTab($('#toolbox'), 'notes');
        prependNote('P3', '选区备注：link prediction 与 entity classification 两个任务的定义。');
      }
      floatbar.classList.remove('show');
    }));
    const closeTrans = $('[data-close-trans]');
    closeTrans && closeTrans.addEventListener('click', () => { const t = $('#sel-trans'); if (t) t.hidden = true; });
  }

  const prependNote = (page, text) => {
    const list = $('#note-list');
    if (!list) return;
    const empty = $('#notes-empty');
    if (empty) empty.hidden = true;
    const item = document.createElement('article');
    item.className = 'note-item';
    const badge = document.createElement('span');
    badge.className = 'note-badge';
    badge.textContent = page;
    const main = document.createElement('div');
    main.className = 'note-main';
    const sum = document.createElement('div');
    sum.className = 'note-sum';
    sum.textContent = text;
    const time = document.createElement('div');
    time.className = 'note-time';
    time.textContent = '刚刚';
    main.append(sum, time);
    item.append(badge, main);
    list.prepend(item);
  };

  /* ── 论文工具条：翻页 / 缩放 / 单双页 / 连续滚动 ─────────── */
  $$('[data-page-step]').forEach(btn => btn.addEventListener('click', () => {
    const ind = $('.page-ind');
    if (!ind) return;
    const m = ind.textContent.match(/(\d+)\s*\/\s*(\d+)/);
    if (!m) return;
    const total = parseInt(m[2], 10);
    let cur = parseInt(m[1], 10) + parseInt(btn.dataset.pageStep, 10);
    cur = Math.min(total, Math.max(1, cur));
    ind.textContent = String(cur).padStart(2, '0') + ' / ' + String(total).padStart(2, '0');
    const sc = $('.paper-scroll');
    if (sc) sc.scrollTop = 0;
  }));

  $$('[data-zoom]').forEach(btn => btn.addEventListener('click', () => {
    const paper = $('.paper-scroll');
    if (!paper) return;
    let z = parseInt(paper.dataset.zoom || '100', 10);
    z = Math.min(140, Math.max(80, z + parseInt(btn.dataset.zoom, 10)));
    paper.dataset.zoom = String(z);
    paper.style.fontSize = z + '%';
    const zl = $('#zoom-level');
    if (zl) zl.textContent = z + '%';
  }));

  $$('[data-page-mode]').forEach(btn => btn.addEventListener('click', () => {
    $$('[data-page-mode]').forEach(x => x.classList.toggle('is-active', x === btn));
    const grid = $('.paper-grid');
    if (grid) grid.classList.toggle('is-single', btn.dataset.pageMode === 'single');
  }));

  const scrollModeBtn = $('[data-scroll-mode]');
  if (scrollModeBtn) scrollModeBtn.addEventListener('click', () => {
    const on = scrollModeBtn.classList.toggle('is-active');
    scrollModeBtn.setAttribute('aria-pressed', String(on));
    const sc = $('.paper-scroll');
    if (sc) sc.classList.toggle('snap-mode', on);
  });

  /* ── 页面 2 · 文献库列表 ─────────────────────────────────── */
  const searchInput = $('#lib-search');
  const applyFilter = () => {
    if (!searchInput) return;
    const q = searchInput.value.trim().toLowerCase();
    let n = 0;
    $$('#lib-rows .lib-row').forEach(r => {
      const hit = !q || r.textContent.toLowerCase().includes(q);
      r.hidden = !hit;
      if (hit) n++;
    });
    const empty = $('#lib-empty');
    if (empty) {
      empty.hidden = n > 0;
      const qEl = $('#lib-empty-q');
      if (qEl) qEl.textContent = searchInput.value.trim();
    }
    const count = $('#lib-count');
    if (count) count.textContent = String(n).padStart(2, '0');
  };
  searchInput && searchInput.addEventListener('input', applyFilter);
  const clearBtn = $('#lib-clear');
  clearBtn && clearBtn.addEventListener('click', () => { searchInput.value = ''; applyFilter(); searchInput.focus(); });

  /* 行操作：编辑 / 删除（事件委托，新增行同样生效） */
  const rowsEl = $('#lib-rows');
  const delDialog = $('#del-dialog');
  let pendingRow = null;
  if (rowsEl && delDialog) {
    rowsEl.addEventListener('click', (e) => {
      const del = e.target.closest('[data-del]');
      if (del) {
        pendingRow = del.closest('.lib-row');
        const nameEl = pendingRow && pendingRow.querySelector('.lib-title');
        const t = $('#del-title');
        if (t && nameEl) t.textContent = nameEl.textContent;
        delDialog.showModal();
        requestAnimationFrame(() => { const c = $('#del-cancel'); c && c.focus(); });
        return;
      }
      const edit = e.target.closest('[data-edit]');
      if (edit) startEdit(edit.closest('.lib-row'));
    });
    $('#del-cancel').addEventListener('click', () => delDialog.close());
    $('#del-ok').addEventListener('click', () => {
      if (pendingRow) pendingRow.remove();
      pendingRow = null;
      delDialog.close();
      applyFilter();
      const imp = $('#import-btn');
      imp && imp.focus();
    });
  }

  const startEdit = (row) => {
    if (!row || row.querySelector('.edit-input')) return;
    const titleEl = row.querySelector('.lib-title');
    if (!titleEl) return;
    const orig = titleEl.textContent;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'edit-input';
    input.value = orig;
    input.setAttribute('aria-label', '编辑标题');
    titleEl.replaceWith(input);
    input.focus();
    input.select();
    const commit = () => {
      const a = document.createElement('a');
      a.className = 'lib-title';
      a.href = 'page-1.html';
      a.textContent = input.value.trim() || orig;
      input.replaceWith(a);
      applyFilter();
    };
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') input.blur();
      if (e.key === 'Escape') { input.value = orig; input.blur(); }
    });
  };

  /* 导入演示 */
  const importBtn = $('#import-btn');
  importBtn && importBtn.addEventListener('click', () => {
    if (!rowsEl) return;
    const empty = $('#lib-empty');
    if (empty) empty.hidden = true;
    const row = document.createElement('div');
    row.className = 'lib-row is-new';
    row.innerHTML =
      '<div class="cell-title"><span class="lib-title">KEPLER: A Unified Model for Knowledge Embedding and Pre-trained Language Representation</span>' +
      '<span class="cell-sub">PDF · 下载中</span></div>' +
      '<div class="cell-authors">Wang, Liu, Qiu, et al.</div>' +
      '<div class="cell-tags"><span class="tag import-tag">导入中</span></div>' +
      '<div class="cell-time mono">刚刚</div>' +
      '<div class="cell-ops menu-wrap"></div>';
    rowsEl.prepend(row);
    row.querySelector('.lib-title').style.opacity = '0.6';
    setTimeout(() => {
      row.classList.remove('is-new');
      row.querySelector('.lib-title').style.opacity = '';
      const tag = row.querySelector('.import-tag');
      if (tag) tag.textContent = '未分组';
      applyFilter();
    }, 1400);
  });

  /* ── 页面 3 · 写操作确认与导入按钮 ───────────────────────── */
  const overlay = $('#write-confirm');
  if (overlay) {
    const finish = (statusId) => {
      overlay.hidden = true;
      const s = document.getElementById(statusId);
      if (s) s.hidden = false;
    };
    const allow = $('#wc-allow');
    allow && allow.addEventListener('click', () => finish('wc-status-ok'));
    const deny = $('#wc-deny');
    deny && deny.addEventListener('click', () => finish('wc-status-deny'));
  }
  $$('.import-toggle').forEach(btn => btn.addEventListener('click', () => {
    if (btn.classList.contains('is-done')) return;
    btn.classList.add('is-done');
    btn.textContent = '✓ 已导入';
  }));

  /* ── 页面 4 · 译文展开 ───────────────────────────────────── */
  const trBtn = $('#tr-expand');
  if (trBtn) trBtn.addEventListener('click', () => {
    const more = $('#tr-more');
    if (!more) return;
    const show = more.hidden;
    more.hidden = !show;
    trBtn.textContent = show ? '收起 ⌃' : '展开 ⌄';
  });

  /* ── 页面 5 · 设置 ───────────────────────────────────────── */
  /* ── 添加供应商 · 居中模态弹窗（预设网格 + 表单） ── */
  const providerModal = $('#provider-modal');
  const addProviderBtn = $('#add-provider');
  addProviderBtn && addProviderBtn.addEventListener('click', () => {
    if (!providerModal) return;
    providerModal.showModal();
    const name = $('#mf-name');
    name && name.focus();
  });
  if (providerModal) {
    $$('.preset2', providerModal).forEach(p => p.addEventListener('click', () => {
      $$('.preset2', providerModal).forEach(x => x.classList.toggle('is-current', x === p));
      const name = $('#mf-name');
      if (name) name.value = p.dataset.name || '';
      const url = $('#mf-url');
      if (url) url.value = p.dataset.url || '';
      const model = $('#mf-model');
      if (model) model.value = p.dataset.model || '';
    }));
    const cancelBtn = $('#mf-cancel');
    cancelBtn && cancelBtn.addEventListener('click', () => providerModal.close());
    const okBtn = $('#mf-ok');
    okBtn && okBtn.addEventListener('click', () => {
      const list = $('#provider-list');
      const nameVal = ($('#mf-name') && $('#mf-name').value.trim()) || '自定义供应商';
      const urlVal = ($('#mf-url') && $('#mf-url').value.trim()) || '';
      const keyVal = $('#mf-key') ? $('#mf-key').value.trim() : '';
      if (list) {
        const row = document.createElement('div');
        row.className = 'provider-row';
        const name = document.createElement('div');
        name.className = 'pv-name';
        name.textContent = nameVal;
        const tag = document.createElement('span');
        tag.className = 'tag';
        tag.textContent = '新增';
        name.appendChild(tag);
        const url = document.createElement('div');
        url.className = 'pv-url mono';
        url.textContent = urlVal;
        url.title = urlVal;
        const key = document.createElement('div');
        key.className = 'pv-key mono';
        key.textContent = keyVal ? 'sk-****…' + keyVal.slice(-4) : '未设置';
        const test = document.createElement('div');
        test.className = 'pv-test';
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-ghost btn-sm';
        b.setAttribute('data-test', '');
        b.textContent = '测试连接';
        const res = document.createElement('span');
        res.className = 'pv-result mono';
        test.append(b, res);
        row.append(name, url, key, test);
        list.appendChild(row);
        providerModal.close();
        b.click();
      } else {
        providerModal.close();
      }
    });
    const modalParam = new URLSearchParams(location.search).get('modal');
    if (modalParam === '1') providerModal.showModal();
  }

  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-test]');
    if (!t) return;
    const res = t.parentElement.querySelector('.pv-result');
    const original = t.textContent;
    t.disabled = true;
    t.textContent = '测试中…';
    setTimeout(() => {
      t.disabled = false;
      t.textContent = original;
      if (res) res.textContent = '✓ 214ms';
    }, 700);
  });

  const cacheBtn = $('#cache-toggle');
  if (cacheBtn) cacheBtn.addEventListener('click', () => {
    const paused = cacheBtn.dataset.paused === '1';
    cacheBtn.dataset.paused = paused ? '0' : '1';
    cacheBtn.textContent = paused ? '暂停' : '继续';
    const meta = $('#cache-meta');
    if (meta) meta.textContent = paused ? '69%' : '已暂停';
  });

  const updBtn = $('#check-update');
  updBtn && updBtn.addEventListener('click', () => {
    updBtn.disabled = true;
    updBtn.textContent = '检查中…';
    setTimeout(() => {
      updBtn.disabled = false;
      updBtn.textContent = '检查更新';
      const r = $('#update-result');
      if (r) r.textContent = '✓ 已是最新版本';
    }, 800);
  });

  /* ── 页面 6 · 备注联动 ───────────────────────────────────── */
  $$('[data-note]').forEach(mark => mark.addEventListener('click', () => {
    const note = document.getElementById(mark.dataset.note || '');
    if (!note) return;
    $$('.note-item.is-active').forEach(n => n.classList.remove('is-active'));
    note.classList.add('is-active');
    note.scrollIntoView({ block: 'nearest' });
  }));

  const addNoteBtn = $('#add-note');
  addNoteBtn && addNoteBtn.addEventListener('click', () => {
    prependNote('P4', '新备注：在正文任意位置选中文字即可添加备注。');
    const list = $('#note-list');
    const first = list && list.firstElementChild;
    if (first) {
      $$('.note-item.is-active').forEach(n => n.classList.remove('is-active'));
      first.classList.add('is-active');
    }
  });

  const clearNotesBtn = $('[data-clear-notes]');
  clearNotesBtn && clearNotesBtn.addEventListener('click', () => {
    const list = $('#note-list');
    if (!list) return;
    list.textContent = '';
    const empty = $('#notes-empty');
    if (empty) empty.hidden = false;
  });

  /* ── 作用域芯片（页面 1 / 3 / 首页） ── */
  document.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-scope-chip]');
    if (chip) {
      const wrap = chip.closest('.scope-wrap');
      const open = wrap.classList.contains('is-open');
      $$('.scope-wrap.is-open').forEach(w => w.classList.remove('is-open'));
      if (!open) wrap.classList.add('is-open');
      return;
    }
    const opt = e.target.closest('[data-scope]');
    if (opt) {
      const wrap = opt.closest('.scope-wrap');
      wrap.classList.remove('is-open');
      const label = wrap.querySelector('.scope-label');
      if (label) label.textContent = opt.dataset.scope;
      $$('.scope-opt', wrap).forEach(o => o.classList.toggle('is-current', o === opt));
      return;
    }
    if (!e.target.closest('.scope-wrap')) $$('.scope-wrap.is-open').forEach(w => w.classList.remove('is-open'));
  });

  /* ── 右键菜单与底色选择弹层（备注与底色解耦） ── */
  const ctxMenu = $('#ctx-menu');
  if (ctxMenu) {
    const ctxSel = $('#sel-mark');
    const hlPop = $('#hl-pop');
    ctxSel && ctxSel.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      ctxMenu.classList.add('show');
    });
    document.addEventListener('click', (e) => {
      if (ctxMenu.classList.contains('show') && !e.target.closest('#ctx-menu') && !e.target.closest('#sel-mark') && !e.target.closest('#hl-pop')) {
        ctxMenu.classList.remove('show');
      }
      if (hlPop && !hlPop.hidden && !e.target.closest('#hl-pop') && !e.target.closest('#ctx-menu')) {
        hlPop.hidden = true;
      }
    });
    hlPop && hlPop.addEventListener('click', (e) => {
      const sw = e.target.closest('[data-hl]');
      if (!sw) return;
      if (ctxSel) {
        ctxSel.classList.remove('hl-yellow', 'hl-green', 'hl-blue', 'hl-pink');
        ctxSel.classList.add('hl-' + sw.dataset.hl);
      }
      hlPop.hidden = true;
      ctxMenu.classList.remove('show');
    });
    ctxMenu.addEventListener('click', (e) => {
      const it = e.target.closest('[data-ctx]');
      if (!it) return;
      const act = it.dataset.ctx;
      if (act === 'translate') {
        const t = $('#sel-trans');
        if (t) t.hidden = false;
        ctxMenu.classList.remove('show');
      } else if (act === 'copy') {
        const txt = ctxSel ? ctxSel.textContent : '';
        if (navigator.clipboard) navigator.clipboard.writeText(txt).catch(() => {});
        ctxMenu.classList.remove('show');
      } else if (act === 'note') {
        activateTab($('#toolbox'), 'notes');
        prependNote('P3', '右键菜单添加的备注：' + (ctxSel ? ctxSel.textContent.slice(0, 40) : ''));
        ctxMenu.classList.remove('show');
      } else if (act === 'color') {
        if (hlPop) hlPop.hidden = false;
      }
    });
  }

  /* ── 文档内搜索 ── */
  $$('[data-search-toggle]').forEach(btn => btn.addEventListener('click', () => {
    const main = btn.closest('.main');
    const bar = main && main.querySelector('.search-bar');
    if (!bar) return;
    bar.hidden = !bar.hidden;
    if (!bar.hidden) { const inp = bar.querySelector('input'); inp && inp.focus(); }
  }));
  $$('.search-bar').forEach(bar => {
    const input = bar.querySelector('input');
    const count = bar.querySelector('.search-count');
    const scope = bar.closest('.main');
    if (!input || !count || !scope) return;
    let hits = [], cur = -1, timer = null;
    const clearHits = () => {
      scope.querySelectorAll('mark.search-hit').forEach(m => {
        const t = document.createTextNode(m.textContent);
        m.replaceWith(t);
      });
      scope.querySelectorAll('.paper').forEach(p => p.normalize());
    };
    const updateCount = () => { count.textContent = (hits.length ? cur + 1 : 0) + '/' + hits.length; };
    const setCurrent = (i) => {
      hits.forEach(h => h.classList.remove('is-current'));
      cur = i;
      if (hits[cur]) {
        hits[cur].classList.add('is-current');
        hits[cur].scrollIntoView({ block: 'center' });
      }
      updateCount();
    };
    const run = () => {
      clearHits();
      hits = []; cur = -1;
      const q = input.value.trim();
      if (!q) { updateCount(); return; }
      const ql = q.toLowerCase();
      scope.querySelectorAll('.paper').forEach(paper => {
        const walker = document.createTreeWalker(paper, NodeFilter.SHOW_TEXT, null);
        const nodes = [];
        while (walker.nextNode()) nodes.push(walker.currentNode);
        nodes.forEach(node => {
          const text = node.nodeValue;
          const low = text.toLowerCase();
          if (low.indexOf(ql) === -1) return;
          const frag = document.createDocumentFragment();
          let pos = 0, idx = low.indexOf(ql);
          while (idx !== -1) {
            if (idx > pos) frag.appendChild(document.createTextNode(text.slice(pos, idx)));
            const m = document.createElement('mark');
            m.className = 'search-hit';
            m.textContent = text.slice(idx, idx + q.length);
            frag.appendChild(m);
            hits.push(m);
            pos = idx + q.length;
            idx = low.indexOf(ql, pos);
          }
          if (pos < text.length) frag.appendChild(document.createTextNode(text.slice(pos)));
          node.replaceWith(frag);
        });
      });
      if (hits.length) setCurrent(0); else updateCount();
    };
    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 200); });
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); if (hits.length) setCurrent((cur + 1) % hits.length); }
    });
    const prev = bar.querySelector('[data-search-prev]');
    const next = bar.querySelector('[data-search-next]');
    prev && prev.addEventListener('click', () => { if (hits.length) setCurrent((cur - 1 + hits.length) % hits.length); });
    next && next.addEventListener('click', () => { if (hits.length) setCurrent((cur + 1) % hits.length); });
    const all = bar.querySelector('[data-search-all]');
    all && all.addEventListener('click', () => {
      const on = all.classList.toggle('is-active');
      all.setAttribute('aria-pressed', String(on));
      const main = bar.closest('.main');
      main && main.classList.toggle('search-all-off', !on);
    });
    if (bar.dataset.autorun && input.value.trim()) run();
  });

  /* ── 首页 · 附件 / 发送 / 流程说明 ── */
  const composer = $('#composer');
  if (composer) {
    const chips = $('#attach-chips');
    const scopeWrap = composer.querySelector('.scope-wrap');
    const scopeLabel = scopeWrap && scopeWrap.querySelector('.scope-label');
    const syncScope = () => {
      if (!scopeLabel) return;
      const n = chips ? chips.querySelectorAll('.chip-file').length : 0;
      const target = n > 0 ? '目录级 · 本目录' : '软件级 · 全部文献';
      scopeLabel.textContent = target;
      $$('.scope-opt', scopeWrap).forEach(o => o.classList.toggle('is-current', o.dataset.scope === target));
    };
    const demoFiles = ['CompGCN.pdf', 'RotatE.pdf', 'Knowledge-Graph-Survey.pdf'];
    let di = 0;
    const addBtn = $('#add-attach');
    addBtn && addBtn.addEventListener('click', () => {
      if (!chips || di >= demoFiles.length) return;
      const chip = document.createElement('span');
      chip.className = 'chip-file';
      chip.innerHTML = '<svg class="od-icon" aria-hidden="true"><use href="#i-file"/></svg>' + demoFiles[di++]
        + '<button type="button" class="chip-x" data-chip-x aria-label="移除附件"><svg class="od-icon" aria-hidden="true"><use href="#i-x"/></svg></button>';
      chips.appendChild(chip);
      syncScope();
    });
    composer.addEventListener('click', (e) => {
      const x = e.target.closest('[data-chip-x]');
      if (x) { x.closest('.chip-file').remove(); syncScope(); }
    });
    composer.addEventListener('submit', (e) => {
      e.preventDefault();
      const st = $('#home-status');
      if (!st) return;
      const n = chips ? chips.querySelectorAll('.chip-file').length : 0;
      st.hidden = false;
      st.textContent = n > 0
        ? '已发送 · 将自动创建目录「知识图谱补全」，文件入库后进入目录级会话（见流程 A）'
        : '已发送 · 已挂入左侧「科研对话」分组，进入软件级头脑风暴会话（见流程 B）';
    });
    const popOk = $('#pop-ok');
    popOk && popOk.addEventListener('click', () => {
      const st = $('#home-status');
      const inp = $('#pop-name');
      if (st) { st.hidden = false; st.textContent = '目录已创建：' + (inp ? inp.value : '') + ' · 文件已入库'; }
    });
    const popCancel = $('#pop-cancel');
    popCancel && popCancel.addEventListener('click', () => {
      const pop = $('#dir-pop');
      if (pop) pop.hidden = true;
    });
    syncScope();
  }

  /* ── 历史会话行操作（重命名 / 删除） ── */
  document.addEventListener('click', (e) => {
    const step = e.target.closest('[data-pop-step]');
    if (step) {
      const pop = step.querySelector('.confirm-pop');
      if (pop && !e.target.closest('.confirm-pop') && !e.target.closest('input')) pop.hidden = !pop.hidden;
      return;
    }
    const del = e.target.closest('[data-hist-del]');
    if (del) { const row = del.closest('.hist-row'); row && row.remove(); return; }
    const ren = e.target.closest('[data-hist-ren]');
    if (!ren) return;
    const row = ren.closest('.hist-row');
    const title = row && row.querySelector('.hist-title');
    if (!title || title.querySelector('input')) return;
    const orig = title.textContent;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'hist-edit';
    input.value = orig;
    input.setAttribute('aria-label', '重命名会话');
    title.replaceWith(input);
    input.focus();
    input.select();
    const commit = () => {
      const span = document.createElement('span');
      span.className = 'hist-title';
      span.textContent = input.value.trim() || orig;
      input.replaceWith(span);
    };
    input.addEventListener('blur', commit);
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') input.blur();
      if (ev.key === 'Escape') { input.value = orig; input.blur(); }
    });
  });

  /* ── 划线翻译 · 翻译卡片固定 / 关闭 ── */
  const transCard = $('#trans-card');
  if (transCard) {
    const layout = $('.pin-layout');
    const pinBtn = $('[data-pin-toggle]', transCard);
    pinBtn && pinBtn.addEventListener('click', () => {
      if (!layout) return;
      const unpinned = layout.classList.toggle('is-unpinned');
      pinBtn.classList.toggle('is-active', !unpinned);
    });
    const closeBtn = $('[data-trans-close]', transCard);
    closeBtn && closeBtn.addEventListener('click', () => { transCard.hidden = true; });
    const mark5 = $('#pin-mark');
    mark5 && mark5.addEventListener('click', () => { transCard.hidden = false; });
  }

  /* ── 备注输入浮层（取消 / 保存 / 编辑 / 删除 / 色板） ── */
  $$('[data-note-cancel]').forEach(b => b.addEventListener('click', () => {
    const pop = b.closest('.note-input-pop');
    if (pop) pop.hidden = true;
  }));
  $$('[data-note-save]').forEach(b => b.addEventListener('click', () => {
    const pop = b.closest('.note-input-pop');
    if (!pop) return;
    const flag = document.getElementById(pop.dataset.flagTarget || '');
    if (flag) flag.hidden = false;
    pop.hidden = true;
  }));
  $$('[data-note-edit]').forEach(b => b.addEventListener('click', () => {
    const pop = document.getElementById(b.dataset.popTarget || '');
    if (pop) { pop.hidden = false; const ta = pop.querySelector('textarea'); ta && ta.focus(); }
  }));
  $$('[data-note-del]').forEach(b => b.addEventListener('click', () => {
    const hl = b.closest('.note-hl');
    if (hl) hl.classList.add('is-removed');
    const pinWrap = b.closest('.note-pin-wrap');
    if (pinWrap) pinWrap.classList.add('is-removed');
  }));
  /* 色板已从备注输入浮层移除（底色独立为右键菜单 → 底色弹层） */

  /* ── 04 全文翻译 · 收起原文 / 分割条拖拽吸附 ── */
  const splitView = $('#split-view');
  if (splitView) {
    const bar = $('#split-bar');
    const btn = $('#toggle-orig');
    const grip = bar && bar.querySelector('.bar-grip');
    const setCollapsed = (c) => {
      splitView.classList.toggle('is-collapsed', c);
      if (btn) btn.textContent = c ? '展开原文' : '收起原文';
    };
    btn && btn.addEventListener('click', () => setCollapsed(!splitView.classList.contains('is-collapsed')));
    if (bar) {
      let draggingBar = false;
      bar.addEventListener('pointerdown', (e) => {
        if (splitView.classList.contains('is-collapsed')) return;
        draggingBar = true;
        bar.classList.add('dragging');
        try { bar.setPointerCapture(e.pointerId); } catch (err) {}
      });
      bar.addEventListener('pointermove', (e) => {
        if (!draggingBar) return;
        const rect = splitView.getBoundingClientRect();
        const w = Math.max(0, Math.min(e.clientX - rect.left, rect.width * 0.55));
        splitView.style.setProperty('--split-w', w + 'px');
        bar.dataset.snap = w < 70 ? '1' : '0';
      });
      const endDrag = () => {
        if (draggingBar && bar.dataset.snap === '1') setCollapsed(true);
        draggingBar = false;
        bar.classList.remove('dragging');
      };
      bar.addEventListener('pointerup', endDrag);
      bar.addEventListener('pointercancel', endDrag);
      grip && grip.addEventListener('click', () => {
        if (splitView.classList.contains('is-collapsed')) {
          splitView.style.setProperty('--split-w', '340px');
          setCollapsed(false);
        }
      });
    }
  }

  /* ── 知识标签页 · 详情滑出面板（page-1） ── */
  const kdPanel = $('#kd-panel');
  if (kdPanel) {
    const DATA = {
      'Basis Decomposition': { cn: '基分解', groups: [
        { p: '约束 Constrains', t: [['W_r 参数矩阵', 'Σ a_rb · V_b 线性组合'], ['基数量 B', '实验中 B = 2 已足够']] },
        { p: '被用于 UsedBy', t: [['R-GCN', '关系矩阵正则化（§3.2）'], ['CompGCN', '与块对角分解对照']] }
      ], srcs: [['R-GCN: Relational Graph Convolutional Networks…', 'p.5 §3.2', 'ok'], ['CompGCN: Composition-based Multi-Relational…', 'p.4', 'ok']] },
      'R-GCN': { cn: '关系图卷积网络', groups: [
        { p: '使用 Uses', t: [['聚合函数', '邻域加权求和 + 激活'], ['评分函数', '搭配 DistMult 解码']] },
        { p: '评估于 EvaluatedOn', t: [['FB15k-237', 'filtered MRR 0.696'], ['AIFB', '实体分类 92.41%']] }
      ], srcs: [['R-GCN: Relational Graph Convolutional Networks…', 'p.3 §3', 'ok'], ['Knowledge Graph Embedding: A Survey…', '§3.2', 'ok']] },
      'Link Prediction': { cn: '链接预测', groups: [
        { p: '评测指标 Metrics', t: [['MRR', 'filtered setting 下排名倒数均值'], ['HITS@10', '前 10 命中率']] },
        { p: '相关方法 Related', t: [['TransE', '平移假设建模'], ['R-GCN', '编码器 + 评分函数']] }
      ], srcs: [['R-GCN: Relational Graph Convolutional Networks…', 'p.7 §4.2', 'ok']] },
      'DistMult': { cn: '双线性评分函数', groups: [
        { p: '形式 Form', t: [['E(s, r, o)', 'Σ s_k · r_k · o_k']] },
        { p: '搭配 With', t: [['R-GCN', '作为解码器联合训练']] }
      ], srcs: [['R-GCN: Relational Graph Convolutional Networks…', 'p.6 §3.3', 'ok']] },
      'FB15k-237': { cn: '基准数据集', groups: [
        { p: '统计 Stats', t: [['三元组数量', '约 31 万'], ['关系种类', '237']] },
        { p: '被用于 UsedBy', t: [['链接预测', 'MRR 评测基准']] }
      ], srcs: [['RotatE: Knowledge Graph Embedding…', 'p.3 Table 1', 'missing']] },
      'Knowledge Completion': { cn: '知识图谱补全', groups: [
        { p: '子任务 SubTasks', t: [['链接预测', '预测缺失三元组'], ['实体分类', '预测实体类型']] }
      ], srcs: [['Knowledge Graph Embedding: A Survey…', '§1', 'queued']] },
      'Entity Classification': { cn: '实体分类', groups: [
        { p: '指标 Metrics', t: [['准确率', 'AIFB 上 92.41%']] },
        { p: '数据集 Datasets', t: [['AIFB / MUTAG / BGS / AM', '四个关系图基准']] }
      ], srcs: [['R-GCN: Relational Graph Convolutional Networks…', 'Table 2', 'ok']] }
    };
    const fallback = { cn: '实体', groups: [{ p: '相关 Related', t: [['—', '该实体暂无更多三元组']] }], srcs: [] };
    const openKd = (en) => {
      const d = DATA[en] || fallback;
      const tEl = $('#kd-title'), sEl = $('#kd-sub'), body = $('#kd-body');
      if (!tEl || !sEl || !body) return;
      tEl.textContent = en;
      sEl.textContent = d.cn || '实体';
      body.textContent = '';
      d.groups.forEach(g => {
        const label = document.createElement('div');
        label.className = 'kd-group-label';
        label.textContent = g.p;
        body.appendChild(label);
        g.t.forEach(t => {
          const row = document.createElement('div');
          row.className = 'kd-triple';
          const sub = document.createElement('span');
          sub.className = 'triple-sub';
          sub.textContent = t[0];
          const obj = document.createElement('span');
          obj.className = 'triple-obj';
          obj.textContent = t[1];
          row.append(sub, obj);
          body.appendChild(row);
        });
      });
      const sLabel = document.createElement('div');
      sLabel.className = 'kd-group-label';
      sLabel.textContent = '来源文献';
      body.appendChild(sLabel);
      d.srcs.forEach(s => {
        const row = document.createElement('div');
        row.className = 'kd-src';
        const dot = document.createElement('span');
        const st = s[2] || 'ok';
        dot.className = 'dot ' + (st === 'missing' ? 'dot-grey' : (st === 'queued' ? 'dot-yellow' : 'dot-green'));
        dot.title = st === 'missing' ? '未在文献库' : (st === 'queued' ? '入库排队中' : '已关联文献库');
        row.appendChild(dot);
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', 'od-icon');
        svg.innerHTML = '<use href="#i-file"/>';
        const title = document.createElement('span');
        title.className = 'kd-src-title';
        title.textContent = s[0];
        title.title = s[0];
        const page = document.createElement('span');
        page.className = 'kd-src-page';
        page.textContent = s[1];
        row.append(svg, title, page);
        body.appendChild(row);
      });
      kdPanel.classList.add('is-open');
    };
    document.addEventListener('click', (e) => {
      const t = e.target.closest('[data-entity]');
      if (t) openKd(t.dataset.entity);
    });
    const kdClose = $('#kd-close');
    kdClose && kdClose.addEventListener('click', () => kdPanel.classList.remove('is-open'));
    const kdFocus = $('#kd-focus');
    kdFocus && kdFocus.addEventListener('click', () => {
      const en = $('#kd-title') ? $('#kd-title').textContent : '';
      kdPanel.classList.remove('is-open');
      activateTab($('#toolbox'), 'knowledge');
      $$('#kg-svg .kg-node').forEach(n => n.classList.toggle('is-focus', n.dataset.entity === en));
    });
  }

  /* ── 科研大脑 3D 视图（page-8）：神经元点亮涟漪 ── */
  const brainStage = $('#brain-stage');
  if (brainStage) {
    const gStars = $('#bn-stars'), gEdges = $('#bn-edges'), gNodes = $('#bn-nodes');
    if (gStars && gEdges && gNodes) {
      const NS = 'http://www.w3.org/2000/svg';
      const el = (t, attrs) => {
        const n = document.createElementNS(NS, t);
        for (const k in attrs) n.setAttribute(k, attrs[k]);
        return n;
      };
      let seed = 42;
      const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
      const clusters = [
        { anchor: 'Graph-RAG', dir: [0.2, 0.5, 0.85], members: ['Graph-RAG|检索增强生成', 'Retrieval', 'Rerank', 'Multi-hop', 'Vector Index', 'Prompt'] },
        { anchor: 'R-GCN', dir: [-0.75, 0.2, 0.55], members: ['R-GCN|关系图卷积网络', 'GNN', 'CompGCN', 'Message Passing', 'Basis Decomposition|基分解', 'Regularization'] },
        { anchor: 'TransE', dir: [0.85, -0.3, 0.4], members: ['TransE|翻译模型', 'RotatE', 'DistMult|双线性评分', 'Embedding Space', 'Negative Sampling'] },
        { anchor: 'Knowledge Completion', dir: [-0.5, 0.75, -0.35], members: ['Knowledge Completion|知识图谱补全', 'Link Prediction|链接预测', 'Entity Classification', 'Entity Alignment'] },
        { anchor: 'FB15k-237', dir: [0.4, -0.85, -0.2], members: ['FB15k-237', 'WN18RR', 'YAGO', 'DBpedia'] },
        { anchor: 'LLM', dir: [-0.15, -0.55, -0.8], members: ['LLM|大语言模型', 'Attention|注意力机制', 'Transformer', 'Fine-tuning'] },
        { anchor: 'MRR', dir: [0.9, 0.35, -0.25], members: ['MRR', 'HITS@10', 'Filtered Setting'] }
      ];
      const nodes = [];
      clusters.forEach(c => {
        const len = Math.hypot(c.dir[0], c.dir[1], c.dir[2]);
        const cx = [c.dir[0] / len, c.dir[1] / len, c.dir[2] / len];
        c.members.forEach(m => {
          const parts = m.split('|');
          const jx = cx[0] + (rnd() - 0.5) * 0.6, jy = cx[1] + (rnd() - 0.5) * 0.6, jz = cx[2] + (rnd() - 0.5) * 0.6;
          const l = Math.hypot(jx, jy, jz);
          const r = 0.72 + rnd() * 0.3;
          nodes.push({ en: parts[0], cn: parts[1] || '', x: jx / l * r, y: jy / l * r, z: jz / l * r, isLit: false, isDim: false, depth: 0.5 });
        });
      });
      const find = (en) => nodes.find(n => n.en === en);
      const edges = [];
      const addEdge = (a, b) => { const na = find(a), nb = find(b); if (na && nb && na !== nb) edges.push({ a: na, b: nb }); };
      clusters.forEach(c => c.members.forEach(m => addEdge(c.anchor, m.split('|')[0])));
      [['Graph-RAG', 'LLM'], ['Graph-RAG', 'R-GCN'], ['Graph-RAG', 'Knowledge Completion'], ['CompGCN', 'TransE'],
       ['Link Prediction', 'MRR'], ['Entity Classification', 'HITS@10'], ['R-GCN', 'DistMult'], ['Retrieval', 'Vector Index']]
        .forEach(p => addEdge(p[0], p[1]));
      nodes.forEach(n => {
        const g = el('g', { class: 'bn-node' });
        n.glow = el('circle', { class: 'bn-glow', r: 24 });
        n.core = el('circle', { class: 'bn-core', r: 3 });
        g.appendChild(n.glow); g.appendChild(n.core);
        if (n.cn) {
          n.label = el('text', { class: 'bn-label', x: 9, y: 0 });
          n.label.textContent = n.en;
          n.labelCn = el('text', { class: 'bn-label-cn', x: 9, y: 9 });
          n.labelCn.textContent = n.cn;
          g.appendChild(n.label); g.appendChild(n.labelCn);
        }
        n.g = g; gNodes.appendChild(g);
      });
      edges.forEach(e => { e.line = el('line', { class: 'bn-edge' }); gEdges.appendChild(e.line); });
      let theta = 0.6, squash = 0.62, zoom = 1, dragging = false, lastX = 0, lastY = 0, starsDone = false;
      let hoverNode = null, pausedUntil = 0;
      const AUTO_SPEED = 0.0009;
      const setHover = (n) => {
        if (hoverNode === n) return;
        if (hoverNode && hoverNode.g) hoverNode.g.classList.remove('is-hover');
        hoverNode = n;
        if (n && n.g) n.g.classList.add('is-hover');
        brainStage.style.cursor = n ? 'pointer' : (dragging ? 'grabbing' : 'grab');
        if (!n) pausedUntil = Date.now() + 1000;
      };
      const project = () => {
        const rect = brainStage.getBoundingClientRect();
        const W = rect.width, H = rect.height;
        if (!starsDone && W > 0) {
          for (let i = 0; i < 70; i++) {
            gStars.appendChild(el('circle', { class: 'bn-star', cx: (rnd() * W).toFixed(1), cy: (rnd() * H).toFixed(1), r: (0.4 + rnd() * 0.9).toFixed(2) }));
          }
          starsDone = true;
        }
        const cx0 = W / 2, cy0 = H / 2, R = Math.min(W, H) * 0.38 * zoom;
        const cos = Math.cos(theta), sin = Math.sin(theta);
        nodes.forEach(n => {
          const rx = n.x * cos + n.z * sin;
          const rz = -n.x * sin + n.z * cos;
          n.depth = (rz + 1) / 2;
          const sx = cx0 + rx * R, sy = cy0 + n.y * R * squash;
          n.sx = sx; n.sy = sy;
          const sc = 0.5 + n.depth * 0.8;
          n.g.setAttribute('transform', 'translate(' + sx.toFixed(1) + ',' + sy.toFixed(1) + ')');
          n.core.setAttribute('r', (2.2 * sc + 0.7).toFixed(2));
          n.glow.setAttribute('r', (15 * sc + 9).toFixed(1));
          const base = 0.28 + n.depth * 0.72;
          n.g.style.opacity = n.isDim ? 0.07 : (n.isLit ? Math.max(0.9, base) : base);
        });
        edges.forEach(e => {
          const ga = e.a, gb = e.b;
          e.line.setAttribute('x1', (cx0 + (ga.x * cos + ga.z * sin) * R).toFixed(1));
          e.line.setAttribute('y1', (cy0 + ga.y * R * squash).toFixed(1));
          e.line.setAttribute('x2', (cx0 + (gb.x * cos + gb.z * sin) * R).toFixed(1));
          e.line.setAttribute('y2', (cy0 + gb.y * R * squash).toFixed(1));
          e.line.style.opacity = (ga.isDim || gb.isDim) ? 0.05 : (0.18 + (ga.depth + gb.depth) * 0.22);
        });
      };
      const tick = () => { if (!dragging && !hoverNode && Date.now() > pausedUntil) theta += AUTO_SPEED; project(); requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
      brainStage.addEventListener('pointerdown', (e) => {
        dragging = true; lastX = e.clientX; lastY = e.clientY;
        brainStage.style.cursor = 'grabbing';
        try { brainStage.setPointerCapture(e.pointerId); } catch (err) {}
      });
      brainStage.addEventListener('pointermove', (e) => {
        if (dragging) {
          theta += (e.clientX - lastX) * 0.006;
          squash = Math.max(0.22, Math.min(0.95, squash - (e.clientY - lastY) * 0.004));
          lastX = e.clientX; lastY = e.clientY;
          return;
        }
        const rect = brainStage.getBoundingClientRect();
        const sc = rect.width / (brainStage.clientWidth || 1) || 1;
        const px = (e.clientX - rect.left) / sc, py = (e.clientY - rect.top) / sc;
        let best = null, bestD = 1e9;
        nodes.forEach(n => {
          const dCore = Math.hypot(n.sx - px, n.sy - py);
          const dLabel = n.cn ? Math.hypot(n.sx + 40 - px, n.sy + 4 - py) : 1e9;
          const d = Math.min(dCore, n.cn ? dLabel + 14 : 1e9);
          const thr = n.cn ? 46 : 26;
          if (d < thr && d < bestD) { bestD = d; best = n; }
        });
        setHover(best);
      });
      brainStage.addEventListener('pointerleave', () => setHover(null));
      brainStage.addEventListener('wheel', (e) => {
        e.preventDefault();
        zoom = Math.max(0.65, Math.min(1.5, zoom * (e.deltaY < 0 ? 1.08 : 0.93)));
        pausedUntil = Date.now() + 800;
      }, { passive: false });
      const endDrag = () => {
        dragging = false;
        brainStage.style.cursor = hoverNode ? 'pointer' : 'grab';
      };
      brainStage.addEventListener('pointerup', endDrag);
      brainStage.addEventListener('pointercancel', endDrag);
      const adj = new Map();
      nodes.forEach(n => adj.set(n, []));
      edges.forEach(e => { adj.get(e.a).push(e.b); adj.get(e.b).push(e.a); });
      const statusEl = $('#brain-status');
      const setStatus = (s) => { if (statusEl) statusEl.textContent = s; };
      setStatus('节点 ' + nodes.length + ' · 边 ' + edges.length + ' · 自动旋转中');
      const ignition = () => {
        const input = $('#brain-query');
        const q = input ? input.value.trim() : '';
        const hit = q ? nodes.filter(n => n.en.toLowerCase().includes(q.toLowerCase()) || n.cn.includes(q)) : [];
        if (!hit.length) { setStatus('未找到「' + (q || '…') + '」· 试试 Graph-RAG'); return; }
        nodes.forEach(n => { n.isLit = false; n.isDim = false; n.g.classList.remove('is-lit', 'is-dim'); });
        edges.forEach(e => e.line.classList.remove('is-lit'));
        const levels = new Map();
        const seen = new Set(hit);
        hit.forEach(n => levels.set(n, 0));
        let frontier = hit.slice(), lvl = 0;
        while (frontier.length && lvl < 3) {
          const next = [];
          frontier.forEach(n => adj.get(n).forEach(m => { if (!seen.has(m)) { seen.add(m); levels.set(m, lvl + 1); next.push(m); } }));
          frontier = next; lvl++;
        }
        const counts = [hit.length, 0, 0, 0];
        levels.forEach(v => { if (v > 0) counts[v]++; });
        setTimeout(() => {
          nodes.forEach(n => { if (!levels.has(n)) { n.isDim = true; n.g.classList.add('is-dim'); } });
        }, 120);
        levels.forEach((v, n) => setTimeout(() => {
          n.isLit = true; n.isDim = false;
          n.g.classList.add('is-lit'); n.g.classList.remove('is-dim');
          edges.forEach(e => {
            if ((e.a === n && levels.get(e.b) === v - 1) || (e.b === n && levels.get(e.a) === v - 1)) e.line.classList.add('is-lit');
          });
        }, 260 + v * 420));
        setTimeout(() => setStatus('命中 ' + hit.length + ' · 一度 ' + counts[1] + ' · 二度 ' + counts[2] + ' · 涟漪完成'), 260 + 3 * 420 + 300);
      };
      const runBtn = $('#brain-run');
      runBtn && runBtn.addEventListener('click', ignition);
      const qInput = $('#brain-query');
      qInput && qInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') ignition(); });
      const resetBtn = $('#brain-reset');
      resetBtn && resetBtn.addEventListener('click', () => {
        nodes.forEach(n => { n.isLit = false; n.isDim = false; n.g.classList.remove('is-lit', 'is-dim'); });
        edges.forEach(e => e.line.classList.remove('is-lit'));
        setStatus('节点 ' + nodes.length + ' · 边 ' + edges.length + ' · 自动旋转中');
      });
      setTimeout(ignition, 900);
    }
  }
})();
