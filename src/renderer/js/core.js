/* 渲染层核心：状态、事件总线、安全辅助、主题与通用组件 */
(function () {
    const I = window.Icons;
    const api = window.pcln;

    const App = {
        state: {
            info: null,
            config: null,
            versions: [],
            selectedVersion: '',
            page: 'home',
            tasks: [],
            running: null,
            download: {
                tab: 'game',
                gameVersion: '',
                loader: '',
                manifest: null,
                page: 0,
                pageSize: 30,
                query: '',
                typeFilter: 'release',
                projects: {},
                projectList: [],
                total: 0,
                loading: false,
                searched: false,
            },
            help: { result: null, analyzing: false, kb: null, kbQuery: '', log: '', gameLog: '', logTab: 'launcher' },
        },
        actions: {},
        on(name, fn) {
            if (this.actions[name]) console.warn('[App] duplicate action overwritten:', name);
            this.actions[name] = fn;
        },
        el(id) { return document.getElementById(id); },
        svg(name) { return I[name] || ''; },
    };
    window.App = App;

    /* ---------------------------- 工具与安全函数 ---------------------------- */
    function esc(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
    App.esc = esc;

    function safeToken(val, allowed, fallback) {
        const s = String(val || '').toLowerCase();
        return allowed.includes(s) ? s : fallback;
    }
    App.safeToken = safeToken;

    function safeImgUrl(url, allowData = false) {
        const s = String(url || '').trim();
        if (!s) return '';
        if (allowData && /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(s)) return s;
        try {
            const u = new URL(s);
            if (u.protocol === 'https:') return u.href;
        } catch { /* ignore */ }
        return '';
    }
    App.safeImgUrl = safeImgUrl;

    function fmtBytes(n) {
        if (!Number.isFinite(n) || n <= 0) return '0 B';
        const u = ['B', 'KB', 'MB', 'GB', 'TB'];
        let i = 0;
        while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
        return (n >= 100 || i === 0 ? n.toFixed(0) : n.toFixed(1)) + ' ' + u[i];
    }
    function fmtSpeed(n) {
        if (!n) return '';
        return fmtBytes(n) + '/s';
    }
    function fmtCount(n) {
        if (n >= 100000000) return (n / 100000000).toFixed(1) + ' 亿';
        if (n >= 10000) return (n / 10000).toFixed(1) + ' 万';
        return String(n || 0);
    }
    function timeAgo(iso) {
        if (!iso) return '';
        const t = typeof iso === 'number' ? iso : Date.parse(iso);
        if (!t) return '';
        const d = Date.now() - t;
        if (d < 60000) return '刚刚';
        if (d < 3600000) return Math.floor(d / 60000) + ' 分钟前';
        if (d < 86400000) return Math.floor(d / 3600000) + ' 小时前';
        if (d < 86400000 * 30) return Math.floor(d / 86400000) + ' 天前';
        return new Date(t).toLocaleDateString('zh-CN');
    }
    function fmtDate(iso) {
        if (!iso) return '';
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) return '';
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }
    Object.assign(App, { fmtBytes, fmtSpeed, fmtCount, timeAgo, fmtDate });

    /* ---------------------------- 主题与强调色 ---------------------------- */
    const ACCENTS = ['blue', 'green', 'purple', 'orange', 'rose'];
    function resolveThemeMode(mode) {
        if (mode === 'dark' || mode === 'light') return mode;
        return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
    function applyTheme() {
        const cfg = App.state.config || {};
        const mode = resolveThemeMode(cfg.ui?.theme || 'light');
        const accent = safeToken(cfg.ui?.accent || 'blue', ACCENTS, 'blue');
        document.documentElement.dataset.theme = mode;
        document.documentElement.dataset.accent = accent;
        const btn = document.getElementById('btn-theme');
        if (btn) {
            btn.innerHTML = mode === 'dark'
                ? '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="3.2"/><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1"/></svg>'
                : '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M12.8 10.4A5.4 5.4 0 0 1 5.6 3.2a5.5 5.5 0 1 0 7.2 7.2Z"/></svg>';
            btn.title = mode === 'dark' ? '切换到浅色主题' : '切换到深色主题';
        }
        if (App.applyBackground) App.applyBackground();
    }
    App.applyTheme = applyTheme;
    App.ACCENTS = ACCENTS;

    if (window.matchMedia) {
        window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
            if (App.state.config?.ui?.theme === 'system') applyTheme();
        });
    }

    /* ------------------------------ Toast ----------------------------- */
    function toast(msg, type = 'info', ms = 2600) {
        const host = document.getElementById('toast-host');
        if (!host) return;
        const safeType = safeToken(type, ['info', 'success', 'error', 'warn'], 'info');
        const el = document.createElement('div');
        el.className = 'toast ' + safeType;
        el.innerHTML = (safeType === 'success' ? I.check : safeType === 'error' ? I.alert : I.info) + `<span>${esc(msg)}</span>`;
        host.appendChild(el);
        setTimeout(() => {
            el.classList.add('leaving');
            setTimeout(() => el.remove(), 220);
        }, ms);
    }
    App.toast = toast;

    /* ------------------------------ 弹窗（栈式管理 + Escape 仅关顶层 + 焦点恢复） ------------------------------ */
    const modalStack = [];

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && modalStack.length) {
            e.preventDefault();
            modalStack[modalStack.length - 1].close();
        }
    });

    function modal({ title, body, footer, wide, narrow, onClose, iconName }) {
        const host = document.getElementById('modal-host');
        const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const mask = document.createElement('div');
        mask.className = 'modal-mask';
        mask.innerHTML = `
            <div class="modal ${wide ? 'wide' : ''} ${narrow ? 'narrow' : ''}" role="dialog" aria-modal="true" tabindex="-1">
                <div class="modal-head">
                    ${iconName && I[iconName] ? `<span class="modal-head-ico">${I[iconName]}</span>` : ''}
                    <span class="grow modal-title">${esc(title || '')}</span>
                    <button class="modal-close" data-close aria-label="关闭">${I.close}</button>
                </div>
                <div class="modal-body"></div>
                <div class="modal-foot ${footer ? '' : 'hidden'}"></div>
            </div>`;
        const dialogEl = mask.querySelector('.modal');
        const bodyEl = mask.querySelector('.modal-body');
        const footEl = mask.querySelector('.modal-foot');
        if (typeof body === 'string') bodyEl.innerHTML = body; else if (body) bodyEl.appendChild(body);
        if (typeof footer === 'string') footEl.innerHTML = footer; else if (footer) footEl.appendChild(footer);
        host.appendChild(mask);

        let closed = false;
        function close() {
            if (closed) return;
            closed = true;
            const idx = modalStack.indexOf(apiObj);
            if (idx >= 0) modalStack.splice(idx, 1);
            mask.remove();
            if (prevFocus && document.contains(prevFocus)) {
                try { prevFocus.focus(); } catch { /* ignore */ }
            }
            if (onClose) onClose();
        }

        const apiObj = { mask, dialog: dialogEl, body: bodyEl, footer: footEl, close };
        modalStack.push(apiObj);

        mask.querySelector('.modal-close').onclick = () => close();
        footEl.querySelectorAll('[data-close]').forEach((btn) => { btn.onclick = () => close(); });
        mask.addEventListener('mousedown', (e) => { if (e.target === mask) close(); });

        // 简易 Tab 焦点陷阱
        dialogEl.addEventListener('keydown', (e) => {
            if (e.key !== 'Tab') return;
            const focusables = [...dialogEl.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
                .filter((el) => el.offsetParent !== null);
            if (!focusables.length) return;
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
            else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        });

        setTimeout(() => { if (!closed) dialogEl.focus(); }, 10);
        return apiObj;
    }
    App.modal = modal;

    function confirmDialog({ title = '确认操作', text = '', okText = '确定', danger = false }) {
        return new Promise((resolve) => {
            let result = false;
            const m = modal({
                title,
                narrow: true,
                body: `<div class="selectable" style="line-height:1.75;white-space:pre-wrap">${esc(text)}</div>`,
                footer: `<button class="btn" data-close>取消</button><button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-ok>${esc(okText)}</button>`,
                onClose: () => resolve(result),
            });
            m.footer.querySelector('[data-ok]').onclick = () => { result = true; m.close(); };
        });
    }
    App.confirm = confirmDialog;

    function promptDialog({ title = '请输入', value = '', placeholder = '', hint = '', multiline = false }) {
        return new Promise((resolve) => {
            let result = null;
            const m = modal({
                title,
                narrow: true,
                body: `
                    ${hint ? `<div class="field-hint" style="margin-bottom:8px">${esc(hint)}</div>` : ''}
                    ${multiline
                        ? `<textarea class="textarea" style="width:100%;height:110px" data-input placeholder="${esc(placeholder)}">${esc(value)}</textarea>`
                        : `<input class="input" style="width:100%" data-input value="${esc(value)}" placeholder="${esc(placeholder)}">`}`,
                footer: `<button class="btn" data-close>取消</button><button class="btn btn-primary" data-ok>确定</button>`,
                onClose: () => resolve(result),
            });
            const input = m.body.querySelector('[data-input]');
            setTimeout(() => { input.focus(); input.select && input.select(); }, 30);
            const ok = () => { result = input.value.trim(); m.close(); };
            m.footer.querySelector('[data-ok]').onclick = ok;
            input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !multiline) ok(); });
        });
    }
    App.prompt = promptDialog;

    /* --------------------------- 数据加载 / 刷新 --------------------------- */
    async function call(fn, ...args) {
        try {
            return await fn(...args);
        } catch (e) {
            toast(e?.message || String(e), 'error', 4200);
            throw e;
        }
    }
    App.call = call;

    async function refreshConfig() {
        App.state.config = await api.configGet();
        applyTheme();
        return App.state.config;
    }
    async function refreshVersions() {
        App.state.versions = await api.versions();
        const ids = new Set(App.state.versions.map((v) => v.id));
        if (!ids.has(App.state.selectedVersion)) {
            const last = App.state.config?.lastVersion;
            App.state.selectedVersion = ids.has(last) ? last : (App.state.versions[0]?.id || '');
        }
        App.state.download.targetVersion = ids.has(App.state.download.targetVersion)
            ? App.state.download.targetVersion
            : App.state.selectedVersion;
        renderSide();
        return App.state.versions;
    }
    Object.assign(App, { refreshConfig, refreshVersions });

    function loaderName(loader) {
        return { vanilla: '原版', fabric: 'Fabric', forge: 'Forge', neoforge: 'NeoForge', quilt: 'Quilt', optifine: 'OptiFine' }[loader] || loader || '原版';
    }
    App.loaderName = loaderName;

    function renderSide() {
        const v = App.state.versions.find((x) => x.id === App.state.selectedVersion);
        const box = document.getElementById('side-version');
        if (box) {
            box.innerHTML = v
                ? `<b title="${esc(v.id)}">${esc(v.id)}</b><span>${esc(loaderName(v.loader))}${v.mcVersion ? ' · ' + esc(v.mcVersion) : ''}</span>`
                : '<b>未选择版本</b><span>请先安装一个版本</span>';
        }
        const user = document.getElementById('side-user');
        if (user && App.renderSideUser) App.renderSideUser();
        const mid = document.getElementById('status-mid');
        if (mid && App.state.config) mid.textContent = '游戏目录：' + App.state.config.gameDir;
        const right = document.getElementById('status-right');
        if (right && App.state.info) right.textContent = 'PCL-N v' + App.state.info.version;
    }
    App.renderSide = renderSide;

    function selectVersion(id) {
        App.state.selectedVersion = id;
        App.state.download.targetVersion = id;
        if (App.state.config) App.state.config.lastVersion = id;
        api.configSet({ lastVersion: id }).catch(() => {});
        renderSide();
        App.renderPage();
    }
    App.selectVersion = selectVersion;

    /* ------------------------------ 导航 ------------------------------ */
    const NAV = [
        { id: 'home', name: '主页', icon: 'home', shortcut: 'Ctrl+1' },
        { id: 'download', name: '下载', icon: 'download', shortcut: 'Ctrl+2' },
        { id: 'settings', name: '设置', icon: 'settings', shortcut: 'Ctrl+3' },
        { id: 'help', name: '帮助', icon: 'help', shortcut: 'Ctrl+4' },
    ];
    function renderNav() {
        const nav = document.getElementById('nav');
        if (!nav) return;
        nav.innerHTML = NAV.map((n) => `
            <button class="nav-item ${App.state.page === n.id ? 'active' : ''}" data-act="go" data-page="${n.id}" title="${n.name} (${n.shortcut})">
                ${I[n.icon]}<span class="nav-label">${n.name}</span>
            </button>`).join('');
    }
    App.renderNav = renderNav;
    App.NAV = NAV;

    function setPage(page) {
        if (!NAV.some((n) => n.id === page)) page = 'home';
        const changed = App.state.page !== page;
        App.state.page = page;
        document.querySelectorAll('.page').forEach((p) => p.classList.toggle('active', p.id === 'page-' + page));
        renderNav();
        const pageEl = document.getElementById('page-' + page);
        if (pageEl) pageEl.scrollTop = 0;
        App.renderPage();
        api.configSet({ lastPage: page }).catch(() => {});
        return changed;
    }
    App.setPage = setPage;

    function renderPage() {
        const renderers = {
            home: () => window.HomePage?.render(),
            download: () => window.DownloadPage?.render(),
            settings: () => window.SettingsPage?.render(),
            help: () => window.HelpPage?.render(),
        };
        try {
            renderers[App.state.page]?.();
        } catch (e) {
            console.error(e);
            toast('页面渲染失败: ' + e.message, 'error');
        }
    }
    App.renderPage = renderPage;

    /* ------------------------------ 任务栏 ------------------------------ */
    function renderTasks(list) {
        App.state.tasks = list || [];
        const bar = document.getElementById('taskbar');
        if (!bar) return;
        const active = App.state.tasks.filter((t) => t.status === 'running');
        const finished = App.state.tasks.filter((t) => t.status !== 'running');
        const show = [...active, ...finished.slice(0, 2)];
        if (!show.length) {
            bar.classList.remove('show');
            bar.innerHTML = '';
            return;
        }
        bar.classList.add('show');
        bar.innerHTML = `<div class="taskbar-inner">` + show.map((t) => {
            const st = safeToken(t.status, ['running', 'done', 'failed', 'cancelled'], 'running');
            const pct = st === 'done' ? 100 : Math.min(100, Math.max(0, Number(t.percent) || 0));
            const info = st === 'failed'
                ? `<span class="task-err" title="${esc(t.error || '')}">失败${t.error ? '：' + esc(String(t.error).slice(0, 24)) : ''}</span>`
                : st === 'cancelled' ? '已取消'
                    : st === 'done' ? '<span class="task-ok">完成</span>'
                        : `${pct.toFixed(0)}%${t.speed ? ' · ' + fmtSpeed(t.speed) : ''}${t.bytesTotal ? ' · ' + fmtBytes(t.bytesDone) + '/' + fmtBytes(t.bytesTotal) : ''}`;
            return `<div class="task-item ${st}" title="${esc(t.error || t.detail || t.title)}">
                <span class="task-name"><b>${esc(t.title)}</b>${t.detail && st === 'running' ? ' · ' + esc(String(t.detail).slice(0, 36)) : ''}</span>
                <span class="task-bar"><i style="width:${pct}%"></i></span>
                <span class="task-info">${info}</span>
                ${t.cancellable ? `<button class="task-x" data-act="cancel-task" data-id="${esc(t.id)}" title="取消任务" aria-label="取消任务">${I.close}</button>` : '<span style="width:20px"></span>'}
            </div>`;
        }).join('') + (finished.length ? `<div class="taskbar-foot"><span class="muted">共 ${App.state.tasks.length} 个任务</span><button class="mini-btn" data-act="clear-tasks">清除已完成</button></div>` : '') + '</div>';
    }
    App.renderTasks = renderTasks;

    App.on('cancel-task', async (el) => {
        const id = el.dataset.id;
        if (!id) return;
        await api.taskCancel(id);
        App.state.tasks = await api.taskList();
        renderTasks(App.state.tasks);
        toast('已取消任务', 'info');
    });

    App.on('clear-tasks', async () => {
        const list = await api.taskClear();
        renderTasks(list);
    });

    function setStatus(text) {
        const el = document.getElementById('status-left');
        if (el) el.textContent = text;
    }
    App.setStatus = setStatus;

    /* ------------------------------ 启动 / 停止游戏 ------------------------------ */
    async function launchVersion(id) {
        const versionId = id || App.state.selectedVersion;
        if (!versionId) { toast('请先安装并选择一个版本', 'warn'); return; }
        if (App.state.running) { toast('游戏已在运行中', 'warn'); return; }
        setStatus('正在启动 ' + versionId + '…');
        try {
            const res = await api.launch(versionId);
            toast(`正在启动 ${versionId}（Java ${res.javaVersion}）`, 'success');
            App.state.running = { id: versionId };
            renderSide();
            App.renderPage();
        } catch (e) {
            setStatus('启动失败');
            if (/Java/i.test(e.message)) {
                const go = await confirmDialog({
                    title: '缺少 Java 运行时',
                    text: e.message + '\n\n是否前往「设置 - Java」安装？',
                    okText: '去安装',
                });
                if (go) {
                    if (App.state.settings) App.state.settings.tab = 'java';
                    setPage('settings');
                }
            } else {
                toast(e.message || '启动失败', 'error', 5000);
            }
            throw e;
        }
    }
    App.launchVersion = launchVersion;

    async function killGame() {
        if (!App.state.running) return;
        const ok = await confirmDialog({
            title: '结束游戏进程',
            text: `确定要强制结束正在运行的「${App.state.running.id}」吗？\n未保存的世界进度可能会丢失。`,
            okText: '强制结束',
            danger: true,
        });
        if (!ok) return;
        await api.killGame();
        toast('已发送结束指令', 'info');
    }
    App.killGame = killGame;

    /* --------------------------- 版本安装等动作 --------------------------- */
    async function installVanilla(id, label) {
        const t = await api.installVanilla(id);
        toast(`已开始安装 ${label || id}，可在下方查看进度`, 'success');
        App.state.tasks = await api.taskList();
        renderTasks(App.state.tasks);
        return t;
    }
    App.installVanilla = installVanilla;

    async function refreshTasks() {
        App.state.tasks = await api.taskList();
        renderTasks(App.state.tasks);
    }
    App.refreshTasks = refreshTasks;

    /* --------------------------- 版本图标辅助（带缓存与并发加载） --------------------------- */
    const iconCache = new Map();

    function versionIconHtml(v, size) {
        const cls = safeToken(v.loader || 'vanilla', ['fabric', 'forge', 'neoforge', 'quilt', 'vanilla', 'optifine'], 'vanilla');
        const letter = ({
            fabric: 'Fa', forge: 'Fo', neoforge: 'Ne', quilt: 'Qu', vanilla: 'MC', optifine: 'OF',
        }[cls] || 'MC');
        const style = size ? `style="width:${Number(size)}px;height:${Number(size)}px"` : '';
        return `<div class="version-icon ${cls}" ${style} data-icon-for="${esc(v.id)}" title="${esc(v.id)}">${esc(letter)}</div>`;
    }
    App.versionIconHtml = versionIconHtml;

    async function loadVersionIcons(root = document) {
        const nodes = [...root.querySelectorAll('[data-icon-for]')];
        await Promise.all(nodes.map(async (node) => {
            const id = node.getAttribute('data-icon-for');
            if (!id) return;
            try {
                let url = iconCache.has(id) ? iconCache.get(id) : await api.versionIcon(id);
                iconCache.set(id, url || null);
                const safeUrl = safeImgUrl(url, true);
                if (safeUrl && document.contains(node)) {
                    node.innerHTML = '';
                    const img = document.createElement('img');
                    img.src = safeUrl;
                    img.alt = '';
                    node.appendChild(img);
                    node.style.background = '#fff';
                }
            } catch { /* 无图标 */ }
        }));
    }
    App.loadVersionIcons = loadVersionIcons;
    App.clearIconCache = () => iconCache.clear();

    /* --------------------------- CSP 安全的图片加载失败兜底 --------------------------- */
    document.addEventListener('error', (e) => {
        const img = e.target;
        if (!(img instanceof HTMLImageElement)) return;
        if (img.dataset.fallbackText !== undefined) {
            const div = document.createElement('div');
            div.className = img.dataset.fallbackClass || 'account-avatar';
            if (img.style.cssText) div.style.cssText = img.style.cssText;
            div.textContent = img.dataset.fallbackText || '?';
            img.replaceWith(div);
        } else if (img.dataset.hideOnError !== undefined) {
            img.style.visibility = 'hidden';
        }
    }, true);

    /* --------------------------- 全局事件委托（完整捕获异步异常） --------------------------- */
    function runAction(fn, el, e) {
        try {
            const res = fn(el, e);
            if (res && typeof res.catch === 'function') {
                res.catch((err) => {
                    if (err && err._toasted) return;
                    console.error(err);
                    toast(err?.message || String(err), 'error', 4200);
                });
            }
        } catch (err) {
            console.error(err);
            toast(err?.message || String(err), 'error', 4200);
        }
    }

    document.addEventListener('click', (e) => {
        const el = e.target.closest('[data-act]');
        if (!el) return;
        const fn = App.actions[el.dataset.act];
        if (!fn) return;
        e.preventDefault();
        e.stopPropagation();
        runAction(fn, el, e);
    });
    document.addEventListener('change', (e) => {
        const el = e.target.closest('[data-act-change]');
        if (!el) return;
        const fn = App.actions[el.dataset.actChange];
        if (fn) runAction(fn, el, e);
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.target.matches('[data-act-enter]')) {
            const fn = App.actions[e.target.dataset.actEnter];
            if (fn) runAction(fn, e.target, e);
        } else if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[role="button"][data-act]')) {
            e.preventDefault();
            const fn = App.actions[e.target.dataset.act];
            if (fn) runAction(fn, e.target, e);
        }
    });

    // 双击版本卡片直接启动
    document.addEventListener('dblclick', (e) => {
        const card = e.target.closest('.version-card');
        if (!card) return;
        if (e.target.closest('button')) return;
        e.preventDefault();
        const fn = App.actions['launch'];
        if (fn) runAction(fn, { dataset: { id: card.dataset.id } }, e);
    });

    /* 后台任务进度刷新 */
    if (api.onTaskUpdate) {
        api.onTaskUpdate((list) => {
            renderTasks(list);
        });
    }

    /* 任务完成/失败的单一提示与状态刷新入口（避免重复 Toast） */
    if (api.onTaskResult) {
        api.onTaskResult(({ ok, kind, result, error }) => {
            if (!ok) {
                toast('任务失败：' + (error || '未知错误'), 'error', 5000);
                return;
            }
            if (result?.warning) {
                toast(result.warning, 'warn', 6500);
            }
            // Java 下载完成自动刷新 Java 列表
            if (kind === 'download' && result?.major && result?.path) {
                toast(`Java ${result.major} 安装完成`, 'success');
                if (App.state.settings) App.state.settings.java = null;
                if (App.state.page === 'settings' || (App.state.page === 'download' && App.state.download.tab === 'java')) {
                    App.renderPage();
                }
                return;
            }
            if (result && result.id && (kind === 'install' || kind === 'modpack')) {
                iconCache.delete(result.id);
                refreshVersions().then(() => {
                    const exists = App.state.versions.some((v) => v.id === result.id);
                    if (exists) {
                        selectVersion(result.id);
                        toast(`安装完成，已切换到 ${result.id}`, 'success');
                    } else {
                        App.renderPage();
                    }
                });
            } else if (kind === 'install' && result && typeof result.fixed === 'number') {
                toast(result.fixed ? `校验完成，已修复 ${result.fixed} 个文件` : `校验通过，共 ${result.total} 个文件完整无缺`, 'success');
            } else if (kind === 'download') {
                const depCount = result?.dependencies?.length || 0;
                toast(`下载完成${result?.filename ? '：' + result.filename : ''}${depCount ? `（同时安装 ${depCount} 个前置）` : ''}`, 'success');
                refreshVersions().then(() => App.renderPage());
            }
        });
    }
})();
