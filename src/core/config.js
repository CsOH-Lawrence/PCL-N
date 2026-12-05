'use strict';
/** 启动器配置：读取 / 合并默认值 / 原子写入 / 变更事件 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { paths } = require('./paths');
const { createLogger } = require('./log');

const log = createLogger('config');
const bus = new EventEmitter();
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function computeAutoMemoryMb() {
    const totalMb = Math.floor(os.totalmem() / (1024 * 1024));
    // 留出系统余量，自动分配 2048 ~ 8192 MB（按 256MB 对齐）
    let target;
    if (totalMb <= 4096) target = 1536;
    else if (totalMb <= 8192) target = Math.floor(totalMb * 0.45);
    else target = Math.min(8192, Math.floor(totalMb * 0.4));
    return Math.max(1024, Math.min(8192, Math.round(target / 256) * 256));
}

function defaults() {
    return {
        schema: 1,
        gameDir: paths.gameDir,
        window: { width: 1100, height: 700, maximized: false },
        java: {
            path: 'auto',            // auto | 绝对路径
            memoryMode: 'auto',      // auto | custom
            minMemory: 512,
            maxMemory: 4096,
            gc: 'auto',              // auto | g1 | zgc | serial
            extraArgs: '',
        },
        download: {
            source: 'auto',          // auto | mirror | official
            concurrency: 8,
            timeoutMs: 20000,
            retries: 3,
        },
        launch: {
            username: 'Steve',
            uuid: '',
            width: 854,
            height: 480,
            fullscreen: false,
            extraArgs: '',
            demo: false,
            jvmArgs: '',
        },
        ui: {
            theme: 'light',
            accent: 'blue',
            background: '',          // 背景图片路径
            backgroundOpacity: 0.9,
            closeAfterLaunch: 'keep', // keep | close | minimize
            musicVolume: 0,
        },
        versions: {},                // 每个版本的独立设置
        modrinth: { enabled: true },
        lastVersion: '',
        lastPage: 'home',
        firstRun: true,
    };
}

function mergeDeep(base, patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch === undefined ? base : patch;
    const out = Array.isArray(base) ? base.slice() : { ...base };
    for (const [k, v] of Object.entries(patch)) {
        if (FORBIDDEN_KEYS.has(k)) continue;
        if (v && typeof v === 'object' && !Array.isArray(v) && base && typeof base[k] === 'object' && base[k] !== null && !Array.isArray(base[k])) {
            out[k] = mergeDeep(base[k], v);
        } else {
            out[k] = v;
        }
    }
    return out;
}

let config = null;

function ensureConfig() {
    if (!config) config = defaults();
    return config;
}

function load() {
    try {
        if (fs.existsSync(paths.configFile)) {
            const raw = JSON.parse(fs.readFileSync(paths.configFile, 'utf8').replace(/^\uFEFF/, ''));
            config = mergeDeep(defaults(), raw);
            if (!config.gameDir) config.gameDir = paths.gameDir;
            // 修复历史版本可能写入的错误 backgroundOpacity（0..100 -> 0..1）
            if (typeof config.ui?.backgroundOpacity === 'number' && config.ui.backgroundOpacity > 1) {
                config.ui.backgroundOpacity = Math.max(0, Math.min(1, config.ui.backgroundOpacity / 100));
            }
        } else {
            config = defaults();
            save();
        }
    } catch (e) {
        log.warn('配置文件读取失败，使用默认值', e);
        config = defaults();
    }
    return config;
}

function save() {
    const current = ensureConfig();
    const tmp = `${paths.configFile}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
        fs.mkdirSync(path.dirname(paths.configFile), { recursive: true });
        fs.writeFileSync(tmp, JSON.stringify(current, null, 2), 'utf8');
        try {
            fs.renameSync(tmp, paths.configFile);
        } catch {
            fs.copyFileSync(tmp, paths.configFile);
            try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        }
    } catch (e) {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        log.error('配置保存失败', e);
    }
}

function get() {
    return ensureConfig();
}

function set(patch) {
    config = mergeDeep(ensureConfig(), patch);
    save();
    bus.emit('change', diffRoots(patch));
    return config;
}

function diffRoots(patch) {
    if (!patch || typeof patch !== 'object') return [];
    return Object.keys(patch).filter((k) => !FORBIDDEN_KEYS.has(k));
}

function getVersionSettings(versionId) {
    return ensureConfig().versions?.[versionId] || {};
}

function setVersionSettings(versionId, patch) {
    if (FORBIDDEN_KEYS.has(versionId)) return {};
    const c = ensureConfig();
    c.versions = c.versions || {};
    c.versions[versionId] = mergeDeep(c.versions[versionId] || {}, patch);
    save();
    bus.emit('change', ['versions']);
    return c.versions[versionId];
}

function removeVersionSettings(versionId) {
    const c = ensureConfig();
    if (c.versions?.[versionId]) {
        delete c.versions[versionId];
        save();
        bus.emit('change', ['versions']);
    }
}

/** 解析最终生效的版本设置（版本设置 > 全局设置） */
function resolved(versionId) {
    const v = getVersionSettings(versionId);
    const g = ensureConfig();
    const autoMem = g.java.memoryMode === 'auto' ? computeAutoMemoryMb() : g.java.maxMemory;
    return {
        javaPath: v.javaPath || g.java.path,
        memoryMode: v.maxMemory ? 'custom' : g.java.memoryMode,
        maxMemory: v.maxMemory ?? autoMem,
        minMemory: v.minMemory ?? g.java.minMemory,
        gc: v.gc || g.java.gc,
        extraJvmArgs: [g.java.extraArgs, g.launch.jvmArgs, v.jvmArgs].filter(Boolean).join(' ').trim(),
        extraGameArgs: [g.launch.extraArgs, v.gameArgs].filter(Boolean).join(' ').trim(),
        isolation: v.isolation || 'global',
        width: v.width ?? g.launch.width,
        height: v.height ?? g.launch.height,
        username: v.username || g.launch.username,
        uuid: v.uuid || g.launch.uuid,
        demo: v.demo ?? g.launch.demo,
        fullscreen: v.fullscreen ?? g.launch.fullscreen,
    };
}

module.exports = {
    load, save, get, set, defaults, bus,
    getVersionSettings, setVersionSettings, removeVersionSettings, resolved, computeAutoMemoryMb,
};
