/* 启动引导：窗口控制、主题/背景、拖拽导入、文件关联、游戏事件 */
(function () {
    const App = window.App;
    const api = window.pcln;
    const I = window.Icons;
    const esc = App.esc;

    /* ---------------------------- 窗口控制 ---------------------------- */
    const MAX_ICON = '<svg viewBox="0 0 12 12"><rect x="2.2" y="2.2" width="7.6" height="7.6" fill="none" stroke="currentColor" stroke-width="1.1" rx="1"/></svg>';
    const RESTORE_ICON = '<svg viewBox="0 0 12 12"><rect x="3" y="3" width="6" height="6" fill="none" stroke="currentColor" stroke-width="1.1" rx="1"/></svg>';
    const setMaxBtn = (max) => {
        const b = document.getElementById('btn-max');
        if (b) b.innerHTML = max ? RESTORE_ICON : MAX_ICON;
    };

    document.getElementById('btn-min').onclick = () => api.windowMinimize();
    document.getElementById('btn-max').onclick = async () => setMaxBtn(await api.windowMaximize());
    document.getElementById('btn-close').onclick = () => api.windowClose();
    document.getElementById('btn-theme').onclick = async () => {
        const cur = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
        const next = cur === 'dark' ? 'light' : 'dark';
        App.state.config = await api.configSet({ ui: { theme: next } });
        App.applyTheme();
        if (App.state.page === 'settings') App.renderPage();
    };
    if (api.onWindowState) {
        api.onWindowState(({ maximized }) => setMaxBtn(maximized));
    }
    document.querySelector('.titlebar').addEventListener('dblclick', (e) => {
        if (e.target.closest('.win-btn')) return;
        api.windowMaximize();
    });

    /* ---------------------------- 背景图片 ---------------------------- */
    function toSafeFileUrl(filePath) {
        const norm = String(filePath || '').replace(/\\/g, '/');
        const encoded = norm.split('/').map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg))).join('/');
        return 'file:///' + encoded.replace(/^\/+/, '');
    }

    App.applyBackground = () => {
        const cfg = App.state.config || {};
        const bg = cfg.ui?.background;
        let opacity = Number(cfg.ui?.backgroundOpacity ?? 0.9);
        if (!Number.isFinite(opacity)) opacity = 0.9;
        if (opacity > 1) opacity = opacity / 100;
        opacity = Math.max(0, Math.min(1, opacity));
        const main = document.querySelector('.main');
        const isDark = document.documentElement.dataset.theme === 'dark';
        if (bg) {
            const url = toSafeFileUrl(bg);
            document.body.style.backgroundImage = `url("${url.replace(/"/g, '%22')}")`;
            document.body.style.backgroundSize = 'cover';
            document.body.style.backgroundPosition = 'center';
            document.body.style.backgroundRepeat = 'no-repeat';
            const veil = isDark ? `rgba(19, 23, 32, ${1 - opacity * 0.7})` : `rgba(241, 243, 247, ${1 - opacity})`;
            if (main) main.style.background = veil;
        } else {
            document.body.style.backgroundImage = '';
            if (main) main.style.background = '';
        }
    };

    /* ---------------------------- 拖拽导入支持 ---------------------------- */
    function bindDragAndDrop() {
        const overlay = document.getElementById('drop-overlay');
        let depth = 0;
        const show = (yes) => overlay && overlay.classList.toggle('hidden', !yes);

        window.addEventListener('dragenter', (e) => {
            if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
            e.preventDefault();
            depth++;
            show(true);
        });
        window.addEventListener('dragover', (e) => {
            if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
        });
        window.addEventListener('dragleave', () => {
            depth = Math.max(0, depth - 1);
            if (depth === 0) show(false);
        });
        window.addEventListener('drop', async (e) => {
            e.preventDefault();
            depth = 0;
            show(false);
            const files = [...(e.dataTransfer?.files || [])];
            if (!files.length) return;
            const paths = files.map((f) => api.getPathForFile(f)).filter(Boolean);
            if (!paths.length) return;

            const packFile = paths.find((p) => /\.(mrpack|zip)$/i.test(p));
            if (packFile) {
                if (window.HomePage?.importModpackFile) window.HomePage.importModpackFile(packFile);
                return;
            }
            const jarFiles = paths.filter((p) => /\.jar$/i.test(p));
            if (jarFiles.length) {
                const targetId = App.state.selectedVersion;
                if (!targetId) { App.toast('请先在主页选择一个游戏版本再拖入模组', 'warn'); return; }
                let added = 0;
                for (const fp of jarFiles) {
                    try { await api.importModFile(targetId, fp); added++; }
                    catch (err) { App.toast(err.message, 'error'); }
                }
                if (added) {
                    await App.refreshVersions();
                    App.renderPage();
                    App.toast(`已导入 ${added} 个模组到「${targetId}」`, 'success');
                }
                return;
            }
            const logFile = paths.find((p) => /\.(log|txt|gz)$/i.test(p));
            if (logFile) {
                App.setPage('help');
                App.state.help.analyzing = true;
                App.renderPage();
                try {
                    App.state.help.result = await api.analyze({ file: logFile });
                } catch (err) { App.toast(err.message, 'error'); }
                App.state.help.analyzing = false;
                App.renderPage();
                return;
            }
            App.toast('不支持的文件格式，请拖入 .mrpack / .zip / .jar / .log 文件', 'warn');
        });
    }

    /* ---------------------------- 启动流程 ---------------------------- */
    async function boot() {
        try {
            App.state.info = await api.info();
            await App.refreshConfig();
        } catch (e) {
            console.error(e);
        }
        App.applyTheme();
        App.renderNav();
        bindDragAndDrop();
        try {
            await App.refreshVersions();
        } catch (e) { App.toast('读取版本列表失败: ' + e.message, 'error'); }
        App.state.running = App.state.info?.running || null;
        App.state.download.targetVersion = App.state.selectedVersion;
        App.setPage(App.state.config?.lastPage || 'home');
        App.renderSide();
        if (App.refreshAuth) await App.refreshAuth();
        App.renderPage();
        App.refreshTasks();
        // 预热版本列表（供下载页项目筛选）
        api.gameVersions().then((list) => {
            App.state.download.gameVersions = list;
        }).catch(() => {
            api.manifest().then((m) => {
                App.state.download.gameVersions = m.versions.filter((v) => v.type === 'release');
            }).catch(() => {});
        });
        if (!App.state.versions.length) {
            App.setStatus('未检测到游戏版本，去「下载」页安装一个吧');
        } else {
            App.setStatus(`已加载 ${App.state.versions.length} 个版本`);
        }

        // 处理双击 .mrpack 打开启动器
        const openFile = await api.consumeOpenFile?.().catch(() => null);
        if (openFile && window.HomePage?.importModpackFile) {
            window.HomePage.importModpackFile(openFile);
        }
        if (api.onOpenFile) {
            api.onOpenFile((filePath) => {
                if (filePath && window.HomePage?.importModpackFile) {
                    window.HomePage.importModpackFile(filePath);
                }
            });
        }
    }

    /* ---------------------------- 游戏事件 ---------------------------- */
    const MAX_GAME_LOG_LINES = 1000;
    const gameLogLines = [];
    let flushTimer = null;

    function scheduleGameLogFlush() {
        if (flushTimer) return;
        flushTimer = setTimeout(() => {
            flushTimer = null;
            App.state.help.gameLog = gameLogLines.join('\n');
            if (App.state.page === 'help' && App.state.help.logTab === 'game') {
                const box = document.getElementById('help-log');
                if (box) {
                    box.textContent = App.state.help.gameLog || '暂无游戏实时输出…';
                    box.scrollTop = box.scrollHeight;
                }
            }
        }, 150);
    }

    if (api.onLaunchStarted) {
        api.onLaunchStarted((e) => {
            gameLogLines.length = 0;
            App.state.help.gameLog = '';
            App.state.running = { id: e.versionId, pid: e.pid };
            App.toast(`游戏已启动（PID ${e.pid}）`, 'success');
            App.setStatus(`游戏运行中：${e.versionId}`);
            App.renderSide();
            App.renderPage();
        });
    }

    if (api.onLaunchLog) {
        api.onLaunchLog(({ line }) => {
            gameLogLines.push(line);
            if (gameLogLines.length > MAX_GAME_LOG_LINES) {
                gameLogLines.splice(0, gameLogLines.length - MAX_GAME_LOG_LINES);
            }
            scheduleGameLogFlush();
        });
    }

    if (api.onLaunchExit) {
        api.onLaunchExit((e) => {
            App.state.running = null;
            App.renderSide();
            App.renderPage();
            if (e.error) {
                App.toast('启动失败：' + e.error, 'error', 6000);
                App.setStatus('启动失败');
                return;
            }
            const analysis = e.analysis;
            const causes = analysis?.causes || [];
            if (e.killed) {
                App.setStatus('游戏已手动结束');
                App.toast('游戏进程已结束', 'info');
            } else if (e.crashed) {
                App.setStatus('游戏异常退出');
                showCrashModal(e, causes, analysis);
            } else {
                App.setStatus('游戏已退出');
                App.toast('游戏已退出' + (e.code ? `（代码 ${e.code}）` : ''), 'info');
            }
        });
    }

    function showCrashModal(e, causes, analysis) {
        const m = App.modal({
            title: '游戏异常退出',
            wide: true,
            iconName: 'alert',
            body: `
                <div class="row wrap" style="gap:6px;margin-bottom:8px">
                    <span class="badge badge-red">退出码 ${esc(e.code)}</span>
                    ${e.duration ? `<span class="badge badge-gray">运行 ${Math.round(e.duration / 1000)} 秒</span>` : ''}
                    ${analysis?.javaVersion ? `<span class="badge badge-blue">Java ${esc(analysis.javaVersion)}</span>` : ''}
                    ${analysis?.memory ? `<span class="badge badge-gray">内存 ${esc(analysis.memory)} MB</span>` : ''}
                </div>
                <div class="analyze-result">
                    ${causes.length ? causes.map((c) => {
                        const lv = App.safeToken(c.level, ['error', 'warn', 'info'], 'error');
                        return `<div class="cause-item ${lv} selectable">
                            <div class="cause-title">${I.alert}<span>${esc(c.title)}</span></div>
                            <div class="cause-desc">${esc(c.solution)}</div>
                            ${c.evidence ? `<div class="cause-evidence">${esc(c.evidence)}</div>` : ''}
                        </div>`;
                    }).join('')
                        : `<div class="cause-item"><div class="cause-title">${I.info}<span>没有识别出明确的错误</span></div>
                           <div class="cause-desc">可以到「帮助」页分析完整日志，或查看启动器日志定位问题。</div></div>`}
                </div>
                ${e.logFile ? `<div class="muted selectable" style="margin-top:8px;word-break:break-all">日志：${esc(e.logFile)}</div>` : ''}`,
            footer: `<button class="btn" data-help>${I.help}去帮助页分析</button>
                     <span class="grow"></span>
                     <button class="btn btn-primary" data-close>关闭</button>`,
        });
        m.footer.querySelector('[data-help]').onclick = () => {
            m.close();
            App.state.help.result = analysis || null;
            App.setPage('help');
        };
    }

    /* ---------------------------- 状态栏联动 ---------------------------- */
    if (api.onTaskUpdate) {
        api.onTaskUpdate((list) => {
            const running = list.filter((t) => t.status === 'running');
            if (running.length) {
                const t = running[0];
                App.setStatus(`${t.title} · ${t.phaseText} · ${Math.round(t.percent || 0)}%`);
            } else {
                App.setStatus(App.state.running ? `游戏运行中：${App.state.running.id}` : '就绪');
            }
        });
    }

    /* ------------------------------ 快捷键 ------------------------------ */
    document.addEventListener('keydown', (e) => {
        if (e.ctrlKey && e.key === '1') { App.setPage('home'); e.preventDefault(); }
        if (e.ctrlKey && e.key === '2') { App.setPage('download'); e.preventDefault(); }
        if (e.ctrlKey && e.key === '3') { App.setPage('settings'); e.preventDefault(); }
        if (e.ctrlKey && e.key === '4') { App.setPage('help'); e.preventDefault(); }
        if (e.key === 'F5') { App.refreshVersions().then(() => App.renderPage()); e.preventDefault(); }
    });

    boot().catch((e) => {
        console.error(e);
        App.toast('启动器初始化失败: ' + e.message, 'error', 8000);
    });
})();
