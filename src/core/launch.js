'use strict';
/**
 * 启动器核心：构建 JVM / 游戏参数，启动 Minecraft 进程，捕获日志与退出状态。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { paths, versionDir } = require('./paths');
const { resolveVersionJson, resolveLibraries, describeVersion } = require('./mojang');
const { extractNatives } = require('./install');
const { findJava } = require('./java');
const config = require('./config');
const versions = require('./versions');
const { ensureDirAsync, isDir, isFile, listDir, timestamp } = require('./fsutil');
const { createLogger } = require('./log');

const log = createLogger('launch');

const bus = new EventEmitter();
bus.setMaxListeners(50);

let running = null; // { id, child, startedAt, logFile }
let launching = false;

function offlineUuid(name) {
    const md5 = crypto.createHash('md5').update('OfflinePlayer:' + name, 'utf8').digest();
    md5[6] = (md5[6] & 0x0f) | 0x30;
    md5[8] = (md5[8] & 0x3f) | 0x80;
    const hex = md5.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function replaceVars(value, vars) {
    return String(value).replace(/\$\{([^}]+)\}/g, (m, key) => (vars[key] !== undefined ? vars[key] : m));
}

/** 支持带引号或内嵌引号（如 -Dfoo="bar baz"）的参数拆分 */
function splitArgs(input) {
    const out = [];
    let cur = '';
    let quote = null;
    const s = String(input || '');
    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (quote) {
            if (ch === quote) quote = null;
            else cur += ch;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
        } else if (/\s/.test(ch)) {
            if (cur) { out.push(cur); cur = ''; }
        } else {
            cur += ch;
        }
    }
    if (cur) out.push(cur);
    return out;
}

/** 脱敏启动命令中的访问令牌，防止写入日志泄漏正版会话 */
function redactArgs(args) {
    const out = [];
    const sensitiveFlags = new Set(['--accessToken', '--session', '--clientId']);
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        out.push(a);
        if (sensitiveFlags.has(a) && i + 1 < args.length) {
            out.push('***REDACTED***');
            i++;
        }
    }
    return out;
}

function pickGcArgs(mode, memoryMb, javaMajor) {
    if (mode === 'zgc' && javaMajor >= 15) return ['-XX:+UseZGC'];
    if (mode === 'serial' || (mode === 'auto' && memoryMb < 2048)) return ['-XX:+UseSerialGC'];
    if (mode === 'g1' || (mode === 'auto' && memoryMb >= 4096)) {
        return ['-XX:+UnlockExperimentalVMOptions', '-XX:+UseG1GC', '-XX:G1NewSizePercent=20', '-XX:G1ReservePercent=20', '-XX:MaxGCPauseMillis=50', '-XX:G1HeapRegionSize=32M'];
    }
    return ['-XX:+UnlockExperimentalVMOptions', '-XX:+UseG1GC', '-XX:G1NewSizePercent=20', '-XX:G1ReservePercent=20', '-XX:MaxGCPauseMillis=50'];
}

/**
 * 构建启动参数。
 * @returns {Promise<object>} { java, args, cwd, classpath, mainClass, versionId }
 */
async function buildLaunchCommand(versionId, opts = {}) {
    const { json, chain } = await resolveVersionJson(versionId);
    const desc = describeVersion(json);
    const settings = config.resolved(versionId);
    const gameDir = versions.resolveGameDir(versionId);

    // 0) 账号：自动刷新微软令牌（自动登录核心）
    const auth = require('./auth');
    const activeAccount = auth.getActive();
    if (activeAccount?.type === 'microsoft') {
        try {
            await auth.ensureFresh(activeAccount);
        } catch (e) {
            const err = new Error('微软账号登录状态已失效，请重新登录：' + e.message);
            err.code = 'AUTH_EXPIRED';
            throw err;
        }
    }
    const creds = auth.getLaunchAuth();

    // 1) Java
    const requiredMajor = json.javaVersion?.majorVersion || 8;
    let java = null;
    if (settings.javaPath && settings.javaPath !== 'auto') {
        java = await findJava(requiredMajor, settings.javaPath);
    }
    if (!java) java = await findJava(requiredMajor);
    if (!java) {
        const err = new Error(`未找到可用的 Java ${requiredMajor}，请到「设置 - Java」中安装，或手动指定 Java 路径。`);
        err.code = 'JAVA_NOT_FOUND';
        err.requiredMajor = requiredMajor;
        throw err;
    }

    // 2) 依赖库 & 客户端 jar（子/加载器在前，父/原版在后，与 resolveLibraries 去重一致）
    const allLibs = [];
    for (const raw of chain) if (Array.isArray(raw.libraries)) allLibs.push(...raw.libraries);
    const resolved = resolveLibraries(allLibs, { features: json.features || {} });
    const jarId = json.jar && json.jar !== versionId ? json.jar : (chain.find((c) => c.downloads?.client?.url)?.id || versionId);
    const jarPath = path.join(versionDir(jarId), jarId + '.jar');
    const classpath = [];
    // 客户端 jar 需要在 classpath 中，老版本可能没有（1.4 之前用 minecraft.jar）
    const libPaths = resolved.classpath.map((p) => path.join(paths.librariesDir, p));
    for (const p of libPaths) if (isFile(p)) classpath.push(p);
    if (isFile(jarPath)) classpath.push(jarPath);
    if (!classpath.length) throw new Error('缺少游戏文件，请先安装该版本（可在版本设置中选择「校验并修复」）');

    // 3) natives
    const natDir = path.join(versionDir(versionId), 'natives');
    if (resolved.natives.length) {
        const empty = !isDir(natDir) || (await listDir(natDir)).length === 0;
        if (empty) await extractNatives(resolved.natives, natDir);
    } else {
        await ensureDirAsync(natDir);
    }

    // 4) 资源目录（老版本 virtual 资源）
    const indexName = json.assets || json.assetIndex?.id || 'legacy';
    let assetsRoot = paths.assetsDir;
    const virtualDir = path.join(paths.assetsDir, 'virtual', indexName);
    if (isDir(virtualDir)) assetsRoot = virtualDir;

    // 5) 变量表
    const username = creds.username || settings.username || 'Steve';
    const uuid = creds.uuid || settings.uuid || offlineUuid(username);
    const vars = {
        auth_player_name: username,
        version_name: json.id || versionId,
        game_directory: gameDir,
        assets_root: assetsRoot,
        game_assets: assetsRoot,
        assets_index_name: indexName,
        auth_uuid: uuid,
        auth_access_token: creds.accessToken || '0',
        auth_session: creds.accessToken || '0',
        accessToken: creds.accessToken || '0',
        clientid: '',
        auth_xuid: creds.xuid || '',
        user_type: creds.userType || 'legacy',
        user_properties: '{}',
        version_type: json.type || 'release',
        resolution_width: String(settings.width || 854),
        resolution_height: String(settings.height || 480),
        library_directory: paths.librariesDir,
        classpath_separator: process.platform === 'win32' ? ';' : ':',
        classpath: classpath.join(process.platform === 'win32' ? ';' : ':'),
        launcher_name: 'PCLN',
        launcher_version: '1.0',
        natives_directory: natDir,
        primary_jar: jarPath,
        quickPlayPath: '',
        quickPlaySingleplayer: '',
        quickPlayMultiplayer: '',
        quickPlayRealms: '',
    };

    // 6) JVM 参数
    const memory = opts.maxMemory || settings.maxMemory || 4096;
    const minMemory = Math.min(settings.minMemory || 512, memory);
    const jvmArgs = [];
    jvmArgs.push(`-Xmx${memory}M`, `-Xms${minMemory}M`);
    if (java.is64 || java.major <= 8) {
        jvmArgs.push(...pickGcArgs(settings.gc, memory, java.major));
    }
    jvmArgs.push(
        `-Djava.library.path=${natDir}`,
        `-Dminecraft.launcher.brand=PlainCraftLauncherN`,
        `-Dminecraft.launcher.version=1.0`,
        `-Dfile.encoding=UTF-8`,
        `-Dstdout.encoding=UTF-8`,
        `-Dstderr.encoding=UTF-8`,
        `-Dlog4j2.formatMsgNoLookups=true`,
        `-Dminecraft.api.env=official`,
        `-Dminecraft.api.auth.host=https://authserver.mojang.com`,
        `-Dminecraft.api.account.host=https://api.mojang.com`,
        `-Dminecraft.api.session.host=https://session.minecraft.net`,
        `-Dminecraft.api.services.host=https://api.minecraftservices.com`,
    );
    // log4j 日志配置（1.12+）
    if (json.logging?.client?.argument && json.logging.client.file?.id) {
        const logFile = path.join(paths.assetsDir, 'log_configs', path.basename(json.logging.client.file.id));
        if (isFile(logFile)) jvmArgs.push(json.logging.client.argument.replace('${path}', logFile));
    }

    // 版本 JSON 自带的 jvm 参数（如 1.17+ 的 -Dos.name / --add-opens）
    if (Array.isArray(json.arguments?.jvm)) {
        for (const item of json.arguments.jvm) {
            if (typeof item === 'string') {
                jvmArgs.push(replaceVars(item, vars));
            } else if (item && typeof item === 'object') {
                const { evaluateRules } = require('./mojang');
                if (evaluateRules(item.rules, { ...(json.features || {}), ...(opts.features || {}) })) {
                    const values = Array.isArray(item.value) ? item.value : [item.value];
                    for (const v of values) if (v) jvmArgs.push(replaceVars(v, vars));
                }
            }
        }
    }

    // macOS 老版本（无 json.arguments.jvm）需要 -XstartOnFirstThread 才能初始化 LWJGL
    if (process.platform === 'darwin' && !jvmArgs.includes('-XstartOnFirstThread')) {
        jvmArgs.push('-XstartOnFirstThread');
    }

    // -cp / mainClass 由版本 JSON 提供，若缺失则补充
    if (!jvmArgs.some((a) => a === '-cp' || a === '-classpath')) {
        jvmArgs.push('-cp', classpath.join(process.platform === 'win32' ? ';' : ':'));
    }
    if (settings.extraJvmArgs) {
        jvmArgs.push(...splitArgs(settings.extraJvmArgs));
    }
    if (opts.nativeDebug) jvmArgs.push('-Dorg.lwjgl.util.Debug=true');

    // 7) 游戏参数
    const gameArgs = [];
    if (Array.isArray(json.arguments?.game)) {
        for (const item of json.arguments.game) {
            if (typeof item === 'string') gameArgs.push(replaceVars(item, vars));
            else if (item && typeof item === 'object') {
                const { evaluateRules } = require('./mojang');
                const features = { ...(json.features || {}), is_demo_user: !!settings.demo, has_custom_resolution: true, ...(opts.features || {}) };
                if (evaluateRules(item.rules, features)) {
                    const values = Array.isArray(item.value) ? item.value : [item.value];
                    for (const v of values) if (v) gameArgs.push(replaceVars(v, vars));
                }
            }
        }
    } else if (json.minecraftArguments) {
        for (const a of json.minecraftArguments.split(' ')) if (a) gameArgs.push(replaceVars(a, vars));
    }

    // 分辨率 / 全屏
    if (!gameArgs.includes('--width')) gameArgs.push('--width', String(settings.width || 854));
    if (!gameArgs.includes('--height')) gameArgs.push('--height', String(settings.height || 480));
    if (settings.fullscreen && !gameArgs.includes('--fullscreen')) gameArgs.push('--fullscreen');
    if (settings.extraGameArgs) {
        gameArgs.push(...splitArgs(settings.extraGameArgs));
    }

    const mainClass = json.mainClass;
    if (!mainClass) throw new Error('版本 JSON 缺少 mainClass，无法启动');

    const args = [...jvmArgs, mainClass, ...gameArgs];
    const safeArgs = redactArgs(args);
    return {
        java,
        args,
        cwd: gameDir,
        gameDir,
        classpath,
        mainClass,
        versionId,
        versionName: json.id,
        minecraftVersion: desc.minecraftVersion,
        requiredMajor,
        account: creds.account || null,
        commandLine: `"${java.path}" ${safeArgs.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`,
    };
}

/** Windows 长命令行（大型整合包 classpath > 24KB）使用 Java 9+ @argfile 避免 32KB 限制 */
function prepareSpawnArgs(cmd) {
    if (process.platform !== 'win32' || cmd.java.major < 9) return { spawnArgs: cmd.args, argFile: null };
    const totalLen = cmd.args.reduce((s, a) => s + a.length + 3, cmd.java.path.length + 4);
    if (totalLen < 24000) return { spawnArgs: cmd.args, argFile: null };
    const argFile = path.join(paths.cacheDir, `launch-args-${process.pid}-${Date.now()}.txt`);
    const escaped = cmd.args.map((a) => '"' + String(a).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"').join('\n');
    fs.mkdirSync(paths.cacheDir, { recursive: true });
    fs.writeFileSync(argFile, escaped, 'utf8');
    return { spawnArgs: ['@' + argFile], argFile };
}

/** 启动游戏 */
async function launch(versionId, opts = {}) {
    if (running) throw new Error(`游戏已经在运行（${running.id}），请先关闭`);
    if (launching) throw new Error('正在启动中，请稍候');
    launching = true;
    const { StringDecoder } = require('string_decoder');
    let cmd;
    let logFile;
    let stream = null;
    let child;
    let argFile = null;
    const startedAt = Date.now();
    try {
        cmd = opts.preparedCmd || await buildLaunchCommand(versionId, opts);
        const logDir = path.join(cmd.gameDir, 'logs');
        await ensureDirAsync(logDir);
        logFile = path.join(logDir, `pcln-${timestamp()}.log`);
        stream = fs.createWriteStream(logFile, { flags: 'a' });
        stream.on('error', (err) => log.warn('游戏日志写入失败', err));

        log.info(`启动 ${versionId}，Java ${cmd.java.version} (${cmd.java.path})`);
        log.info('启动命令: ' + cmd.commandLine.split(' ').slice(0, 8).join(' ') + ' ...');
        stream.write(`[PCLN] 启动命令: ${cmd.commandLine}\n`);

        const prepared = prepareSpawnArgs(cmd);
        argFile = prepared.argFile;
        const closeAfterLaunch = config.get().ui?.closeAfterLaunch === 'close';
        let spawnStdio = ['ignore', 'pipe', 'pipe'];
        let detachedFd = null;
        if (closeAfterLaunch) {
            // 关闭启动器时脱离进程并把输出直接重定向到日志文件，避免退出触发 SIGPIPE
            detachedFd = fs.openSync(logFile, 'a');
            spawnStdio = ['ignore', detachedFd, detachedFd];
        }
        child = spawn(cmd.java.path, prepared.spawnArgs, {
            cwd: cmd.cwd,
            windowsHide: false,
            detached: closeAfterLaunch,
            stdio: spawnStdio,
            env: (() => { const e = { ...process.env }; delete e.JAVA_TOOL_OPTIONS; delete e._JAVA_OPTIONS; return e; })(),
        });
        if (detachedFd !== null) {
            try { fs.closeSync(detachedFd); } catch { /* ignore */ }
            child.unref();
        }
        running = { id: versionId, child, startedAt, logFile, cmd, killedByUser: false };
    } catch (e) {
        if (stream) { try { stream.end(); } catch { /* ignore */ } }
        if (argFile) { try { fs.unlinkSync(argFile); } catch { /* ignore */ } }
        throw e;
    } finally {
        launching = false;
    }
    config.setVersionSettings(versionId, { lastPlayed: new Date().toISOString() });

    const emit = (line, stream_) => bus.emit('log', { versionId, line, stream: stream_ });
    let streamClosed = false;
    const writeSafe = (text) => {
        if (!streamClosed && stream && !stream.writableEnded) {
            try { stream.write(text); } catch { /* ignore */ }
        }
    };

    const makeChunkHandler = (s) => {
        const decoder = new StringDecoder('utf8');
        let pending = '';
        return {
            push(data) {
                const text = decoder.write(data);
                writeSafe(text);
                pending += text;
                const lines = pending.split(/\r?\n/);
                pending = lines.pop() || '';
                for (const line of lines) if (line.trim()) emit(line, s);
            },
            flush() {
                const rest = pending + decoder.end();
                if (rest.trim()) {
                    writeSafe(rest);
                    emit(rest.trim(), s);
                }
                pending = '';
            },
        };
    };
    const stdoutHandler = makeChunkHandler('stdout');
    const stderrHandler = makeChunkHandler('stderr');
    if (child.stdout) child.stdout.on('data', (d) => stdoutHandler.push(d));
    if (child.stderr) child.stderr.on('data', (d) => stderrHandler.push(d));

    return new Promise((resolve) => {
        let done = false;
        const cleanupArgFile = () => {
            if (argFile) { try { fs.unlinkSync(argFile); } catch { /* ignore */ } argFile = null; }
        };
        const finish = async (code, signal) => {
            if (done) return;
            done = true;
            stdoutHandler.flush();
            stderrHandler.flush();
            const killed = !!running?.killedByUser;
            const duration = Date.now() - startedAt;
            const crashed = !killed && ((code !== 0 && code !== null) || !!signal);
            const result = {
                versionId, code, signal, duration, crashed, killed,
                logFile,
                crashReport: null,
                analysis: null,
            };
            streamClosed = true;
            if (stream && !stream.writableEnded) {
                await new Promise((r) => stream.end(r));
            }
            cleanupArgFile();
            if (crashed) {
                try {
                    const crash = await findCrashReport(cmd.gameDir, startedAt);
                    if (crash) {
                        result.crashReport = crash.path;
                        const analyzer = require('./crash').analyzeFile;
                        result.analysis = await analyzer(crash.path);
                    } else {
                        const analyzer = require('./crash').analyzeFile;
                        result.analysis = await analyzer(logFile);
                    }
                } catch (e) { log.warn('崩溃报告分析失败', e); }
            }
            running = null;
            bus.emit('exit', result);
            log.info(`游戏退出，代码 ${code}`);
            resolve(result);
        };
        child.on('close', (code, signal) => finish(code, signal));
        child.on('error', (err) => {
            log.error('启动失败', err);
            if (done) return;
            done = true;
            streamClosed = true;
            if (stream && !stream.writableEnded) try { stream.end(); } catch { /* ignore */ }
            cleanupArgFile();
            running = null;
            const errResult = { versionId, code: -1, signal: null, duration: Date.now() - startedAt, crashed: true, error: err.message, logFile, crashReport: null, analysis: null };
            bus.emit('exit', errResult);
            resolve(errResult);
        });
        setTimeout(() => {
            if (running && running.child === child) {
                bus.emit('started', { versionId, pid: child.pid, logFile, startedAt });
            }
        }, 300);
    });
}

/** 查找本次启动之后生成的最新崩溃报告 */
async function findCrashReport(gameDir, sinceMs = 0) {
    const dir = path.join(gameDir, 'crash-reports');
    if (!isDir(dir)) return null;
    const entries = await listDir(dir);
    const reports = entries.filter((e) => e.isFile() && /\.txt$/i.test(e.name)).map((e) => ({
        name: e.name, path: path.join(dir, e.name),
        mtime: (() => { try { return fs.statSync(path.join(dir, e.name)).mtimeMs; } catch { return 0; } })(),
    })).sort((a, b) => b.mtime - a.mtime);
    if (!reports.length) return null;
    if (sinceMs > 0 && reports[0].mtime < sinceMs - 2000) return null;
    if (Date.now() - reports[0].mtime > 10 * 60 * 1000) return null;
    return reports[0];
}

function getRunning() {
    return running ? { id: running.id, pid: running.child?.pid, startedAt: running.startedAt, logFile: running.logFile } : null;
}

function killRunning() {
    if (!running) return false;
    running.killedByUser = true;
    try { running.child.kill(); } catch { /* ignore */ }
    return true;
}

module.exports = { buildLaunchCommand, launch, getRunning, killRunning, offlineUuid, bus, findCrashReport, splitArgs, redactArgs };
