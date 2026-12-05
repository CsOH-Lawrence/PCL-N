'use strict';
/** Electron 主进程：窗口、生命周期、IPC 注册 */
const { app, BrowserWindow, shell, dialog, session } = require('electron');
const path = require('path');
const fs = require('fs');
const { initPaths, paths } = require('../core/paths');
const config = require('../core/config');
const httpLayer = require('../core/http');
const { createLogger, closeLog, bus: logBus } = require('../core/log');
const { bus: taskBus } = require('../core/tasks');
const launch = require('../core/launch');
const auth = require('../core/auth');
const { registerIpc } = require('./ipc');

const log = createLogger('main');

let mainWindow = null;
let pendingOpenFile = null;
const APP_NAME = 'Plain Craft Launcher N';

function isSafeHttpUrl(raw) {
    try {
        const u = new URL(String(raw));
        return u.protocol === 'https:' || u.protocol === 'http:';
    } catch {
        return false;
    }
}

function extractPackArg(argv) {
    for (const arg of argv || []) {
        if (!arg || arg.startsWith('-')) continue;
        if (/\.(mrpack)$/i.test(arg) && fs.existsSync(arg)) return path.resolve(arg);
    }
    return null;
}

// 固定数据目录，避免因 productName 导致路径变化
app.setName(APP_NAME);
if (process.env.PCLN_DATA_DIR) {
    app.setPath('userData', path.resolve(process.env.PCLN_DATA_DIR));
} else if (process.env.PORTABLE_EXECUTABLE_DIR) {
    // electron-builder 的便携版：数据放在 exe 同目录的 PCL-N-Data，实现真正的绿色版
    app.setPath('userData', path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'PCL-N-Data'));
} else {
    app.setPath('userData', path.join(app.getPath('appData'), 'PlainCraftLauncher'));
}
if (process.platform === 'win32') app.setAppUserModelId('com.pcln.launcher');

function dispatchOpenFile(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return;
    pendingOpenFile = path.resolve(filePath);
    if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
        mainWindow.webContents.send('app:openFile', pendingOpenFile);
    }
}

// macOS 文件关联（双击 .mrpack）
app.on('open-file', (event, filePath) => {
    event.preventDefault();
    dispatchOpenFile(filePath);
});

// 单实例（未拿到锁直接退出，绝不继续执行初始化）
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
    app.quit();
} else {
    pendingOpenFile = pendingOpenFile || extractPackArg(process.argv.slice(1));
    app.on('second-instance', (_event, commandLine) => {
        if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.focus();
        }
        const packArg = extractPackArg(commandLine.slice(1));
        if (packArg) dispatchOpenFile(packArg);
    });
}

function createWindow() {
    const cfg = config.get();
    const rendererEntry = path.join(__dirname, '../renderer/index.html');
    mainWindow = new BrowserWindow({
        width: Math.max(980, cfg.window?.width || 1100),
        height: Math.max(620, cfg.window?.height || 700),
        minWidth: 980,
        minHeight: 620,
        frame: false,
        show: false,
        backgroundColor: '#f2f3f5',
        title: APP_NAME,
        icon: path.join(__dirname, '../../assets/icon.png'),
        webPreferences: {
            preload: path.join(__dirname, '../preload/preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            spellcheck: false,
        },
    });

    mainWindow.loadFile(rendererEntry);

    mainWindow.once('ready-to-show', () => {
        mainWindow.show();
        if (cfg.window?.maximized) mainWindow.maximize();
        if (!app.isPackaged && process.env.PCLN_SHOT_DIR) {
            runScreenshots(mainWindow).catch((e) => { console.error(e); app.quit(); });
        }
    });

    const saveBounds = () => {
        if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
        if (mainWindow.isMaximized()) {
            config.set({ window: { maximized: true } });
            return;
        }
        const [width, height] = mainWindow.getSize();
        if (width >= 980 && height >= 620) {
            config.set({ window: { width, height, maximized: false } });
        }
    };
    let saveTimer = null;
    const scheduleSave = () => { clearTimeout(saveTimer); saveTimer = setTimeout(saveBounds, 400); };
    mainWindow.on('resize', scheduleSave);
    mainWindow.on('maximize', scheduleSave);
    mainWindow.on('unmaximize', scheduleSave);

    mainWindow.on('maximize', () => mainWindow.webContents.send('window:state', { maximized: true }));
    mainWindow.on('unmaximize', () => mainWindow.webContents.send('window:state', { maximized: false }));

    mainWindow.on('closed', () => {
        clearTimeout(saveTimer);
        mainWindow = null;
    });

    // 外链用系统浏览器打开，禁止在应用内跳转到其他页面或挂载 webview
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (isSafeHttpUrl(url)) shell.openExternal(url);
        return { action: 'deny' };
    });
    mainWindow.webContents.on('will-navigate', (e, url) => {
        e.preventDefault();
        if (isSafeHttpUrl(url)) shell.openExternal(url);
    });
    mainWindow.webContents.on('will-attach-webview', (e) => e.preventDefault());

    return mainWindow;
}

function broadcast(channel, payload) {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

/** 开发辅助：自动截取各页面并退出（仅未打包开发态可用） */
async function runScreenshots(win) {
    if (app.isPackaged) return;
    const dir = process.env.PCLN_SHOT_DIR;
    fs.mkdirSync(dir, { recursive: true });
    const pages = (process.env.PCLN_SHOT_PAGES || 'home,download,settings,help').split(',');
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    await wait(1600);
    for (const rawPage of pages) {
        const page = path.basename(rawPage.trim()).replace(/[^a-zA-Z0-9_-]/g, '');
        if (!page) continue;
        await win.webContents.executeJavaScript(
            `(function(){ try { if (window.App) { App.setPage(${JSON.stringify(page)}); } } catch (e) { return String(e); } return 'ok'; })()`
        ).catch(() => {});
        await wait(1200);
        win.webContents.invalidate();
        await wait(250);
        const img = await win.webContents.capturePage();
        fs.writeFileSync(path.join(dir, page + '.png'), img.toPNG());
        log.info('截图已保存: ' + path.join(dir, page + '.png'));
    }
    if (process.env.PCLN_SHOT_JS) {
        const result = await win.webContents.executeJavaScript(process.env.PCLN_SHOT_JS)
            .catch((e) => 'ERR: ' + (e && e.message ? e.message : String(e)));
        log.info('SHOT_JS 执行结果: ' + JSON.stringify(result));
        await wait(Number(process.env.PCLN_SHOT_WAIT || 2600));
        const img = await win.webContents.capturePage();
        fs.writeFileSync(path.join(dir, 'extra.png'), img.toPNG());
    }
    app.quit();
}

if (gotLock) {
    app.whenReady().then(() => {
        // 拒绝默认权限请求（摄像头、麦克风、通知等）
        session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));

        // 数据目录 & 游戏目录
        const userData = app.getPath('userData');
        initPaths({ dataDir: userData });
        config.load();
        // 用户在设置里改过游戏目录
        const cfg = config.get();
        if (cfg.gameDir && cfg.gameDir !== paths.gameDir) {
            const { setGameDir } = require('../core/paths');
            try { setGameDir(cfg.gameDir); } catch { log.warn('游戏目录不可用: ' + cfg.gameDir); }
        }
        httpLayer.setDownloadSource(cfg.download?.source || 'auto');
        log.info(`启动器启动，数据目录: ${userData}，游戏目录: ${paths.gameDir}`);

        // 事件转发
        taskBus.on('update', (list) => broadcast('task:update', list));
        launch.bus.on('log', (e) => broadcast('launch:log', e));
        launch.bus.on('started', (e) => {
            broadcast('launch:started', e);
            const mode = config.get().ui?.closeAfterLaunch;
            if (mode === 'close') app.quit();
            else if (mode === 'minimize' && mainWindow) mainWindow.minimize();
        });
        launch.bus.on('exit', (e) => broadcast('launch:exit', e));
        logBus.on('log', (entry) => broadcast('log:line', entry));

        // 账号：变更 / 自动登录结果
        auth.bus.on('change', (state) => broadcast('auth:state', state));
        auth.bus.on('refresh', (result) => broadcast('auth:refresh', result));

        registerIpc({
            getWindow: () => mainWindow,
            broadcast,
            consumeOpenFile: () => {
                const f = pendingOpenFile;
                pendingOpenFile = null;
                return f;
            },
        });

        createWindow();

        // 启动时自动登录（后台静默刷新微软令牌）
        auth.load();
        auth.autoLogin().then((res) => {
            if (res?.refreshed) log.info('自动登录成功：' + (res.account?.name || ''));
            else if (res?.error) log.warn('自动登录未完成：' + res.error);
        }).catch((e) => log.warn('自动登录异常', e));

        app.on('activate', () => {
            if (BrowserWindow.getAllWindows().length === 0) createWindow();
        });
    });

    app.on('window-all-closed', () => {
        if (process.platform !== 'darwin') app.quit();
    });

    app.on('before-quit', () => {
        if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isMaximized() && !mainWindow.isMinimized()) {
            const [width, height] = mainWindow.getSize();
            if (width >= 980 && height >= 620) config.set({ window: { width, height } });
        }
        closeLog();
    });
}

process.on('uncaughtException', (e) => {
    log.error('未捕获异常', e);
    try {
        dialog.showErrorBox('启动器发生错误', String(e && e.stack ? e.stack : e));
    } catch { /* ignore */ }
});
process.on('unhandledRejection', (e) => {
    log.error('未处理的 Promise 拒绝', e);
});
