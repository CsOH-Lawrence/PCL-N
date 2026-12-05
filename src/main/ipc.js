'use strict';
/** IPC：渲染进程与核心逻辑之间的桥 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { ipcMain, dialog, shell, app, BrowserWindow, session } = require('electron');
const { paths, setGameDir, versionDir, assertSafeId, assertWithin, safeFileName } = require('../core/paths');
const config = require('../core/config');
const httpLayer = require('../core/http');
const mojang = require('../core/mojang');
const install = require('../core/install');
const loaders = require('../core/loaders');
const versions = require('../core/versions');
const modrinth = require('../core/modrinth');
const modpack = require('../core/modpack');
const launch = require('../core/launch');
const java = require('../core/java');
const crash = require('../core/crash');
const auth = require('../core/auth');
const { tasks } = require('../core/tasks');
const { createLogger, getLogFile, getLogs } = require('../core/log');
const { isFile, isDir, ensureDirAsync } = require('../core/fsutil');

const log = createLogger('ipc');

function isSafeHttpUrl(raw) {
    try {
        const u = new URL(String(raw));
        return u.protocol === 'https:' || u.protocol === 'http:';
    } catch {
        return false;
    }
}

function registerIpc({ getWindow, broadcast, consumeOpenFile }) {
    const win = () => getWindow();
    let launchInFlight = false;
    let activeAuthWin = null;
    const approvedUserFiles = new Set();

    function approveFile(p) {
        if (!p) return;
        const resolved = path.resolve(p);
        if (approvedUserFiles.size > 200) approvedUserFiles.delete(approvedUserFiles.values().next().value);
        approvedUserFiles.add(resolved.toLowerCase());
    }

    function isInsideAllowedRoots(targetPath) {
        const resolved = path.resolve(targetPath);
        const roots = [paths.dataDir, paths.gameDir];
        const allVers = config.get().versions || {};
        for (const vs of Object.values(allVers)) {
            if (vs?.isolation === 'custom' && vs.isolationDir) roots.push(path.resolve(vs.isolationDir));
        }
        return roots.some((root) => {
            try { assertWithin(root, resolved, '路径', true); return true; } catch { return false; }
        });
    }

    function assertSafeOpenPath(p) {
        if (typeof p !== 'string' || !p.trim()) throw new Error('无效路径');
        if (p.startsWith('\\\\') || p.startsWith('//')) throw new Error('禁止打开网络路径');
        const resolved = path.resolve(p);
        if (isInsideAllowedRoots(resolved) || approvedUserFiles.has(resolved.toLowerCase())) return resolved;
        throw new Error('拒绝打开允许目录以外的路径');
    }

    async function showOpenDialogSafe(options) {
        const w = win();
        return w && !w.isDestroyed() ? dialog.showOpenDialog(w, options) : dialog.showOpenDialog(options);
    }

    /** 创建任务并在后台执行，立即返回 taskId */
    function startTask(title, kind, fn) {
        const task = tasks.create({ title, kind });
        Promise.resolve()
            .then(() => fn(task, task.controller.signal))
            .then((res) => {
                if (task.status === 'cancelled') return;
                tasks.finish(task, 'done');
                broadcast('task:result', { taskId: task.id, kind, ok: true, result: res ?? null });
            })
            .catch((e) => {
                if (task.status === 'cancelled') return;
                log.error('任务失败: ' + title, e);
                tasks.finish(task, 'failed', e);
                broadcast('task:result', { taskId: task.id, kind, ok: false, error: e.message || String(e) });
            });
        return { taskId: task.id };
    }

    const handle = (channel, fn) => {
        ipcMain.handle(channel, async (event, payload) => {
            const w = win();
            if (!w || w.isDestroyed() || event.sender !== w.webContents) {
                throw new Error('未授权的 IPC 调用来源');
            }
            try {
                return await fn(event, payload);
            } catch (e) {
                log.warn(`IPC ${channel} 出错: ${e.message}`);
                throw new Error(e.message || String(e));
            }
        });
    };

    /* ------------------------------ 应用信息 ------------------------------ */
    handle('app:info', () => ({
        version: app.getVersion(),
        name: 'Plain Craft Launcher N',
        dataDir: paths.dataDir,
        gameDir: paths.gameDir,
        platform: process.platform,
        arch: process.arch,
        electron: process.versions.electron,
        node: process.versions.node,
        running: launch.getRunning(),
        autoMemoryMb: config.computeAutoMemoryMb(),
    }));
    handle('app:consumeOpenFile', () => {
        const f = consumeOpenFile ? consumeOpenFile() : null;
        if (f) approveFile(f);
        return f;
    });
    handle('app:openExternal', (_e, url) => {
        if (isSafeHttpUrl(url)) return shell.openExternal(String(url));
        return false;
    });
    handle('app:logFile', () => getLogFile());
    handle('app:logs', (_e, limit) => getLogs(limit || 500));

    /* ------------------------------- 窗口 -------------------------------- */
    handle('window:minimize', () => win()?.minimize());
    handle('window:maximize', () => {
        const w = win();
        if (!w) return false;
        if (w.isMaximized()) w.unmaximize(); else w.maximize();
        return w.isMaximized();
    });
    handle('window:reset', () => {
        const w = win();
        if (!w) return false;
        if (w.isMaximized()) w.unmaximize();
        w.setSize(1100, 700);
        w.center();
        config.set({ window: { width: 1100, height: 700, maximized: false } });
        return true;
    });
    handle('window:close', () => win()?.close());
    handle('window:state', () => ({ maximized: !!win()?.isMaximized() }));

    /* ------------------------------- 配置 -------------------------------- */
    handle('config:get', () => config.get());
    handle('config:set', (_e, patch) => {
        const p = patch || {};
        if (p.gameDir) {
            try { setGameDir(p.gameDir); } catch (err) { throw new Error('游戏目录无效: ' + err.message); }
        }
        const next = config.set(p);
        if (p.download?.source) httpLayer.setDownloadSource(p.download.source);
        return next;
    });
    handle('config:versionGet', (_e, id) => config.getVersionSettings(id));
    handle('config:versionSet', (_e, payload = {}) => config.setVersionSettings(payload.id, payload.patch || {}));

    /* ------------------------------- 版本 -------------------------------- */
    handle('versions:list', () => versions.scanVersions());
    handle('versions:detail', (_e, id) => versions.getVersionDetail(id));
    handle('versions:delete', async (_e, payload = {}) => versions.deleteVersion(payload.id, { onlySettings: payload.onlySettings }));
    handle('versions:rename', (_e, payload = {}) => versions.renameVersion(payload.id, payload.name));
    handle('versions:icon', (_e, id) => {
        const file = path.join(versionDir(id), 'icon.png');
        if (!isFile(file)) return null;
        if (fs.statSync(file).size > 512 * 1024) return null;
        return 'data:image/png;base64,' + fs.readFileSync(file).toString('base64');
    });
    handle('versions:readLog', async (_e, id) => {
        const gameDir = versions.resolveGameDir(id);
        const logDir = path.join(gameDir, 'logs');
        const candidates = [];
        const latest = path.join(logDir, 'latest.log');
        if (isFile(latest)) candidates.push({ path: latest, mtime: fs.statSync(latest).mtimeMs });
        if (isDir(logDir)) {
            for (const name of fs.readdirSync(logDir)) {
                if (/^pcln-.*\.log$/i.test(name)) {
                    const p = path.join(logDir, name);
                    try { candidates.push({ path: p, mtime: fs.statSync(p).mtimeMs }); } catch { /* ignore */ }
                }
            }
        }
        candidates.sort((a, b) => b.mtime - a.mtime);
        if (!candidates.length) return { file: null, text: '' };
        const file = candidates[0].path;
        const st = fs.statSync(file);
        const maxBytes = 512 * 1024;
        let text = '';
        if (st.size > maxBytes) {
            const fd = fs.openSync(file, 'r');
            try {
                const buf = Buffer.alloc(maxBytes);
                fs.readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
                text = '…(仅显示末尾 512KB)…\n' + buf.toString('utf8');
            } finally {
                fs.closeSync(fd);
            }
        } else {
            text = fs.readFileSync(file, 'utf8');
        }
        return { file, text };
    });

    handle('versions:install', (_e, payload = {}) => {
        const id = assertSafeId(payload.id, '版本 ID');
        return startTask(`安装 Minecraft ${id}`, 'install', (task, signal) =>
            install.installVersion(id, { task, signal }));
    });

    handle('versions:verify', (_e, payload = {}) => {
        const id = assertSafeId(payload.id, '版本 ID');
        return startTask(`校验并修复 ${id}`, 'install', async (task, signal) => {
            const res = await install.verifyVersion(id);
            if (!res.problems.length) return { fixed: 0, total: res.total };
            task.detail = `发现 ${res.problems.length} 个问题文件，正在修复…`;
            task.touch();
            await install.installVersion(id, { task, signal });
            return { fixed: res.problems.length, total: res.total };
        });
    });

    handle('versions:installLoader', (_e, payload = {}) => {
        const { mc, loader, version: loaderVersion } = payload;
        assertSafeId(mc, '游戏版本');
        const loaderName = loaders.getLoaders().find((l) => l.id === loader)?.name || loader;
        return startTask(`安装 ${loaderName} ${loaderVersion || ''} (${mc})`, 'install', async (task, signal) => {
            if (!isFile(path.join(versionDir(mc), mc + '.json'))) {
                task.detail = `正在安装原版 ${mc}…`;
                task.touch();
                await install.installVersion(mc, { task, signal });
            }
            let res;
            if (loader === 'fabric') res = await loaders.installFabric(mc, loaderVersion, { task, signal });
            else if (loader === 'quilt') res = await loaders.installQuilt(mc, loaderVersion, { task, signal });
            else if (loader === 'forge') res = await loaders.installForge(mc, loaderVersion, { task, signal });
            else if (loader === 'neoforge') res = await loaders.installNeoForge(mc, loaderVersion, { task, signal });
            else throw new Error('未知加载器: ' + loader);
            if (res?.id) config.setVersionSettings(res.id, { isolation: 'version' });
            return res;
        });
    });

    handle('loaders:versions', async (_e, payload = {}) => {
        const { loader, mc } = payload;
        if (!mc) throw new Error('请先选择游戏版本');
        if (loader === 'fabric') return loaders.listFabricVersions(mc);
        if (loader === 'quilt') return loaders.listQuiltVersions(mc);
        if (loader === 'forge') return loaders.listForgeVersions(mc);
        if (loader === 'neoforge') return loaders.listNeoForgeVersions(mc);
        return [];
    });

    /* ---------------------------- 模组与资源包 ---------------------------- */
    handle('mods:list', (_e, id) => versions.listMods(id));
    handle('mods:toggle', (_e, filePath) => versions.toggleMod(filePath));
    handle('mods:delete', (_e, filePath) => versions.deleteMod(filePath));
    handle('mods:importFile', async (_e, payload = {}) => {
        const { versionId, filePath } = payload;
        if (!versionId || !filePath || !isFile(filePath)) throw new Error('无效的模组文件');
        if (!/\.jar$/i.test(filePath)) throw new Error('仅支持导入 .jar 模组文件');
        const modsDir = versions.subDir(versionId, 'mods');
        await ensureDirAsync(modsDir);
        const dest = path.join(modsDir, safeFileName(path.basename(filePath)));
        await fsp.copyFile(filePath, dest);
        return { file: path.basename(dest), path: dest };
    });
    handle('packs:resource', (_e, id) => versions.listResourcePacks(id));
    handle('packs:shader', (_e, id) => versions.listShaderPacks(id));
    handle('packs:datapack', (_e, payload = {}) => versions.listDatapacks(payload.id, payload.world));
    handle('saves:list', (_e, id) => versions.listSaves(id));

    /* ------------------------------- 下载 -------------------------------- */
    handle('download:manifest', async (_e, force) => {
        const m = await mojang.getVersionManifest(!!force);
        return {
            latest: m.latest,
            versions: (m.versions || []).map((v) => ({
                id: v.id, type: v.type, releaseTime: v.releaseTime, url: v.url,
                sha1: v.sha1, complianceLevel: v.complianceLevel,
            })),
        };
    });

    handle('modrinth:search', (_e, opts) => modrinth.search(opts || {}));
    handle('modrinth:gameVersions', () => modrinth.getGameVersions());
    handle('modrinth:project', (_e, id) => modrinth.getProject(id));
    handle('modrinth:versions', (_e, payload = {}) => modrinth.listVersions(payload.id, { gameVersion: payload.gameVersion, loader: payload.loader }));

    handle('modrinth:install', (_e, payload = {}) => {
        const { projectId, versionId, targetVersion, projectType, loader, world } = payload;
        if (!targetVersion && projectType !== 'modpack') throw new Error('请先在主页选择一个游戏版本');
        return startTask(`下载 ${projectType ? modrinth.TYPE_TEXT[projectType] || '内容' : '内容'}`, projectType === 'modpack' ? 'modpack' : 'download', async (task, signal) => {
            const project = await modrinth.getProject(projectId);
            let version = null;
            let mcVersion = '';
            let resolvedLoader = loader || '';
            if (versionId) {
                version = await modrinth.getVersion(versionId);
                mcVersion = version.gameVersions?.[0] || '';
                resolvedLoader = resolvedLoader || version.loaders?.[0] || '';
            } else {
                if (project.type === 'modpack') {
                    const list = await modrinth.listVersions(project.id, {});
                    version = modrinth.pickVersion(list, { allowFallback: true });
                } else {
                    const detail = await versions.getVersionDetail(targetVersion);
                    mcVersion = detail.minecraftVersion || targetVersion;
                    resolvedLoader = resolvedLoader || (detail.loader !== 'vanilla' ? detail.loader : '');
                    const list = await modrinth.listVersions(project.id, { gameVersion: mcVersion, loader: resolvedLoader || undefined });
                    version = modrinth.pickVersion(list, { gameVersion: mcVersion, loader: resolvedLoader || undefined });
                }
            }
            if (!version) throw new Error('没有找到适用于当前游戏版本的文件');
            // 整合包走专门流程
            if (project.type === 'modpack') {
                task.title = `安装整合包 ${project.title}`;
                return modpack.installFromModrinth(project, version, { task, signal });
            }
            if (!targetVersion) throw new Error('请先在主页选择一个游戏版本');
            const gameDir = versions.resolveGameDir(targetVersion);
            const folder = modrinth.folderForType(project.type);
            let targetDir;
            if (project.type === 'datapack' && world) {
                assertSafeId(world, '存档名称');
                const savesDir = path.join(gameDir, 'saves');
                targetDir = assertWithin(savesDir, path.join(savesDir, world, 'datapacks'), '数据包目录');
            } else {
                targetDir = path.join(gameDir, folder);
            }
            task.title = `下载 ${project.title}`;
            task.detail = version.versionNumber;
            task.touch();
            const res = await modrinth.installProject({
                project, version, targetDir, gameDir, gameVersion: mcVersion, loader: resolvedLoader, signal,
                onProgress: (_delta, written, total) => {
                    task.bytesDone = written;
                    task.bytesTotal = total;
                    task.current = written;
                    task.total = total;
                    task.touch();
                },
            });
            return { ...res, targetDir, projectType: project.type };
        });
    });

    handle('modpack:install', (_e, payload = {}) => {
        const { projectId, versionId, name } = payload;
        return startTask('安装整合包', 'modpack', async (task, signal) => {
            const project = await modrinth.getProject(projectId);
            const version = versionId ? await modrinth.getVersion(versionId) : null;
            if (!version) throw new Error('请选择整合包版本');
            task.title = `安装整合包 ${project.title}`;
            return modpack.installFromModrinth(project, version, { task, signal, name: name || project.title });
        });
    });

    handle('dialog:openFile', async (_e, opts = {}) => {
        const result = await showOpenDialogSafe({
            title: opts.title || '选择文件',
            properties: ['openFile'],
            filters: opts.filters || [{ name: '整合包', extensions: ['zip', 'mrpack'] }, { name: '所有文件', extensions: ['*'] }],
        });
        if (result.canceled || !result.filePaths.length) return null;
        approveFile(result.filePaths[0]);
        return result.filePaths[0];
    });

    handle('dialog:openDir', async (_e, opts = {}) => {
        const result = await showOpenDialogSafe({
            title: opts.title || '选择文件夹',
            properties: ['openDirectory', 'createDirectory'],
            defaultPath: opts.defaultPath,
        });
        if (result.canceled || !result.filePaths.length) return null;
        return result.filePaths[0];
    });

    handle('modpack:detect', async (_e, file) => {
        if (!file || !isFile(file)) throw new Error('文件不存在');
        if (!/\.(mrpack|zip)$/i.test(file)) throw new Error('仅支持 .mrpack 或 .zip 格式的整合包');
        approveFile(file);
        return modpack.detectPack(file);
    });

    handle('modpack:installFile', async (_e, payload = {}) => {
        const { file, name, baseVersion } = payload;
        if (!file || !isFile(file)) throw new Error('文件不存在');
        if (!/\.(mrpack|zip)$/i.test(file)) throw new Error('仅支持 .mrpack 或 .zip 格式的整合包');
        const info = await modpack.detectPack(file);
        return {
            ...startTask(`安装整合包 ${name || info.name}`, 'modpack', (task, signal) =>
                modpack.installPack(file, { task, signal, name: name || info.name, baseVersion })),
            info,
        };
    });

    /* ------------------------------- Java -------------------------------- */
    handle('java:list', async (_e, force) => {
        const list = await java.detectJava(!!force);
        return list.map((j) => ({
            path: j.path, home: j.home, version: j.version, major: j.major,
            vendor: j.vendor, bits: j.bits, is64: j.is64, source: j.source,
        }));
    });
    handle('java:download', (_e, major) => startTask(`下载 Java ${major}`, 'download', async (task, signal) => {
        const info = await java.downloadJava(major, { task, signal });
        return { path: info.path, version: info.version, major: info.major };
    }));

    /* ------------------------------- 启动 -------------------------------- */
    handle('launch:start', async (_e, payload = {}) => {
        const { versionId, opts } = payload;
        if (launch.getRunning() || launchInFlight) throw new Error('游戏已在运行或正在启动中');
        launchInFlight = true;
        let cmd;
        try {
            cmd = await launch.buildLaunchCommand(versionId, opts || {});
            const task = tasks.create({ title: `启动 ${versionId}`, kind: 'launch', cancellable: false });
            tasks.finish(task, 'done');
            // 复用已构建的启动命令，避免重复校验与刷新令牌
            launch.launch(versionId, { ...(opts || {}), preparedCmd: cmd }).catch((err) => {
                log.error('启动失败', err);
                const errTask = tasks.create({ title: `启动失败: ${err.message}`, kind: 'launch', cancellable: false });
                tasks.finish(errTask, 'failed', err);
                broadcast('launch:exit', { versionId, crashed: true, error: err.message, analysis: null, logFile: null });
            });
            return { ok: true, java: cmd.java.path, javaVersion: cmd.java.version };
        } finally {
            launchInFlight = false;
        }
    });
    handle('launch:kill', () => launch.killRunning());
    handle('launch:running', () => launch.getRunning());

    /* ------------------------------- 任务 -------------------------------- */
    handle('task:list', () => tasks.list());
    handle('task:cancel', (_e, id) => tasks.cancel(id));
    handle('task:clear', () => { tasks.clearFinished(); return tasks.list(); });

    /* ------------------------------- 账号 -------------------------------- */
    handle('auth:state', () => auth.publicState());
    handle('auth:addOffline', (_e, payload = {}) => auth.addOffline(payload.name));
    handle('auth:select', (_e, payload = {}) => auth.select(payload.id));
    handle('auth:remove', async (_e, payload = {}) => {
        const target = auth.getById(payload.id);
        const s = auth.remove(payload.id);
        if (target?.type === 'microsoft') {
            try {
                await session.fromPartition('persist:pcln-msauth').clearStorageData({ storages: ['cookies', 'localstorage'] });
            } catch { /* ignore */ }
        }
        return s;
    });
    handle('auth:autoLogin', (_e, payload = {}) => auth.setAutoLogin(payload.value));

    handle('auth:refresh', async (_e, payload = {}) => {
        const account = payload.id ? auth.getById(payload.id) : auth.getActive();
        if (!account) throw new Error('没有可用的账号');
        if (account.type !== 'microsoft') {
            const pub = auth.publicState().accounts.find((a) => a.id === account.id) || auth.publicState().active;
            return { ok: true, account: pub, note: '离线账号无需刷新' };
        }
        const refreshed = await auth.refreshMicrosoft(account);
        return { ok: true, account: refreshed || auth.publicState().active };
    });

    /** 打开微软登录窗口，等待授权回调 */
    handle('auth:msLogin', async () => {
        if (activeAuthWin && !activeAuthWin.isDestroyed()) {
            activeAuthWin.focus();
            throw new Error('微软登录窗口已打开，请先完成登录');
        }
        const parent = win();
        const oauthState = crypto.randomBytes(16).toString('hex');
        const authWin = new BrowserWindow({
            width: 520,
            height: 720,
            parent: parent || undefined,
            modal: !!parent,
            show: true,
            autoHideMenuBar: true,
            title: '微软账号登录',
            backgroundColor: '#ffffff',
            webPreferences: {
                partition: 'persist:pcln-msauth',
                nodeIntegration: false,
                contextIsolation: true,
                sandbox: true,
            },
        });
        activeAuthWin = authWin;
        authWin.setMenuBarVisibility(false);
        authWin.webContents.setWindowOpenHandler(({ url }) => {
            if (isSafeHttpUrl(url)) shell.openExternal(url);
            return { action: 'deny' };
        });
        return new Promise((resolve, reject) => {
            let settled = false;
            const done = (fn, value) => {
                if (settled) return;
                settled = true;
                if (activeAuthWin === authWin) activeAuthWin = null;
                if (!authWin.isDestroyed()) authWin.destroy();
                fn(value);
            };
            const onUrl = (ev, url) => {
                if (settled || !auth.isRedirect(url)) return;
                if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
                settled = true;
                if (activeAuthWin === authWin) activeAuthWin = null;
                let code = null;
                try { code = auth.extractCode(url, oauthState); } catch (e) {
                    if (!authWin.isDestroyed()) authWin.destroy();
                    return reject(e);
                }
                if (!authWin.isDestroyed()) authWin.destroy();
                if (!code) return reject(new Error('微软登录未返回授权码，请重试'));
                auth.loginWithCode(code).then(resolve).catch(reject);
            };
            authWin.webContents.on('will-redirect', onUrl);
            authWin.webContents.on('will-navigate', onUrl);
            authWin.webContents.on('did-navigate', (_ev, url) => onUrl(null, url));
            authWin.webContents.on('did-fail-load', (_ev, code, desc, _url, isMainFrame) => {
                if (!isMainFrame || code === -3) return; // 仅主框架加载失败时报错，忽略子框架/主动取消
                done(reject, new Error(`无法打开微软登录页面：${desc}（${code}）`));
            });
            authWin.on('closed', () => {
                if (activeAuthWin === authWin) activeAuthWin = null;
                if (!settled) { settled = true; reject(new Error('已取消登录')); }
            });
            authWin.loadURL(auth.buildAuthUrl(oauthState)).catch((err) => done(reject, new Error('无法打开微软登录页面：' + err.message)));
        });
    });

    /* ------------------------------- 帮助 -------------------------------- */
    handle('help:analyze', async (_e, payload = {}) => {
        if (payload.text) return crash.analyzeText(payload.text);
        if (payload.file) {
            const safePath = path.resolve(payload.file);
            if (!isInsideAllowedRoots(safePath) && !approvedUserFiles.has(safePath.toLowerCase()) && !/\.(txt|log|gz)$/i.test(safePath)) {
                throw new Error('仅允许分析日志文件或通过文件选择器选中的文件');
            }
            return crash.analyzeFile(safePath);
        }
        const dir = payload.versionId ? versions.resolveGameDir(payload.versionId) : paths.gameDir;
        const res = await crash.analyzeGameDir(dir);
        if (!res) {
            return {
                ok: true, summary: '没有找到崩溃报告或游戏日志。可以手动选择一个 crash-report 文件，或先启动一次游戏再回到这里。',
                causes: [], mods: [], memory: null, javaVersion: null, exitCode: null,
            };
        }
        return res;
    });
    handle('help:analyzeText', (_e, text) => crash.analyzeText(text || ''));
    handle('help:openLog', () => shell.openPath(getLogFile()));
    handle('help:kb', () => crash.RULES.map((r) => ({ id: r.id, title: r.title, solution: r.solution, level: r.level })));
    handle('help:pickCrash', async () => {
        const result = await showOpenDialogSafe({
            title: '选择崩溃报告',
            properties: ['openFile'],
            filters: [{ name: '崩溃报告 / 日志', extensions: ['txt', 'log', 'gz'] }, { name: '所有文件', extensions: ['*'] }],
        });
        if (result.canceled || !result.filePaths.length) return null;
        approveFile(result.filePaths[0]);
        return result.filePaths[0];
    });

    /* ------------------------------- 系统 -------------------------------- */
    handle('shell:openPath', async (_e, p) => {
        if (!p) return false;
        const safe = assertSafeOpenPath(p);
        try {
            if (isDir(safe)) { await shell.openPath(safe); return true; }
            shell.showItemInFolder(safe);
            return true;
        } catch (err) { throw new Error('打开失败: ' + err.message); }
    });
    handle('shell:showItem', (_e, p) => {
        if (!p) return false;
        const safe = assertSafeOpenPath(p);
        if (isFile(safe)) shell.showItemInFolder(safe);
        return true;
    });
}

module.exports = { registerIpc };
