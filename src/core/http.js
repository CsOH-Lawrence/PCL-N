'use strict';
/**
 * 网络层：文件下载（断点重试、镜像回退、限速统计）与 JSON 请求。
 * 所有对 Mojang / Fabric / Forge 的请求都走这里，方便统一切换下载源。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { createLogger } = require('./log');
const { ensureDirAsync, runPool } = require('./fsutil');

const log = createLogger('http');

const MIRROR = 'https://bmclapi2.bangbang93.com';
let sourceMode = 'auto'; // auto | mirror | official

const USER_AGENT = 'PlainCraftLauncherN/1.0 (Minecraft launcher; +https://github.com/CsOH-Lawrence/PCL-N)';

function setDownloadSource(mode) {
    if (['auto', 'mirror', 'official'].includes(mode)) sourceMode = mode;
}

function getDownloadSource() {
    return sourceMode;
}

/** 把 Mojang / 加载器官方链接映射到 BMCLAPI 镜像 */
function mirrorUrl(url) {
    if (!url || !/^https?:/i.test(url)) return url;
    let u;
    try { u = new URL(url); } catch { return url; }
    const host = u.hostname.toLowerCase();
    const p = u.pathname;
    if (host === 'resources.download.minecraft.net') return `${MIRROR}/assets${p}`;
    if (host === 'libraries.minecraft.net') return `${MIRROR}/maven${p}`;
    if (host === 'piston-meta.mojang.com' || host === 'piston-data.mojang.com' || host === 'launchermeta.mojang.com' || host === 'launcher.mojang.com') {
        if (p.startsWith('/mc/game/version_manifest')) return `${MIRROR}/mc/game/version_manifest_v2.json`;
        return MIRROR + p;
    }
    if (host === 'maven.fabricmc.net') return `${MIRROR}/maven${p}`;
    if (host === 'maven.minecraftforge.net') return `${MIRROR}/maven${p}`;
    if (host === 'maven.quiltmc.org') return `${MIRROR}/maven${p}`;
    if (host === 'maven.neoforged.net') return `${MIRROR}/maven${p.replace(/^\/releases/, '')}`;
    if (host === 'meta.fabricmc.net') return `${MIRROR}/fabric-meta${p}`;
    return url;
}

function orderUrls(officialUrl, mirrorFallbackUrl) {
    const m = mirrorFallbackUrl || mirrorUrl(officialUrl);
    if (sourceMode === 'official') return [officialUrl].filter(Boolean);
    if (sourceMode === 'mirror') return [...new Set([m, officialUrl].filter(Boolean))];
    return [...new Set([officialUrl, m].filter(Boolean))];
}

function candidates(url) {
    return orderUrls(url, mirrorUrl(url));
}

/** 上游版本 JSON 专用镜像地址 */
function versionJsonUrls(versionId, officialUrl) {
    return orderUrls(officialUrl, `${MIRROR}/version/${encodeURIComponent(versionId)}/json`);
}

function versionClientUrls(versionId, officialUrl) {
    return orderUrls(officialUrl, `${MIRROR}/version/${encodeURIComponent(versionId)}/client`);
}

class DownloadError extends Error {
    constructor(message, url, status) {
        super(message);
        this.name = 'DownloadError';
        this.url = url;
        this.status = status;
    }
}

function hashFile(file, algo) {
    return new Promise((resolve, reject) => {
        const h = crypto.createHash(algo);
        const s = fs.createReadStream(file);
        s.on('data', (d) => h.update(d));
        s.on('error', reject);
        s.on('end', () => resolve(h.digest('hex')));
    });
}

function sha1(file) { return hashFile(file, 'sha1'); }
function sha512(file) { return hashFile(file, 'sha512'); }

async function downloadOnce(url, dest, opts) {
    const idleTimeout = opts.timeoutMs || 25000;
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort(new Error('已取消'));
    if (opts.signal) {
        if (opts.signal.aborted) throw new Error('已取消');
        opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    let timer = null;
    const resetTimer = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
            timedOut = true;
            controller.abort(new Error('连接超时'));
        }, idleTimeout);
    };
    resetTimer();
    const tmp = `${dest}.part-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    let written = 0;
    let streamCreated = false;
    try {
        const res = await fetch(url, {
            headers: { 'User-Agent': USER_AGENT, ...(opts.headers || {}) },
            signal: controller.signal,
            redirect: 'follow',
        });
        if (!res.ok) throw new DownloadError(`HTTP ${res.status}`, url, res.status);
        const total = Number(res.headers.get('content-length')) || opts.size || 0;
        await ensureDirAsync(path.dirname(dest));
        const out = fs.createWriteStream(tmp);
        streamCreated = true;
        let streamErr = null;
        out.on('error', (err) => { streamErr = err; controller.abort(err); });
        try {
            if (res.body) {
                for await (const chunk of res.body) {
                    if (streamErr) throw streamErr;
                    resetTimer();
                    written += chunk.length;
                    if (!out.write(chunk)) {
                        await new Promise((resolve, reject) => {
                            const onDrain = () => { out.off('error', onErr); resolve(); };
                            const onErr = (err) => { out.off('drain', onDrain); reject(err); };
                            out.once('drain', onDrain);
                            out.once('error', onErr);
                        });
                    }
                    if (opts.onProgress) opts.onProgress(chunk.length, written, total);
                }
            }
        } finally {
            await new Promise((resolve, reject) => {
                if (streamErr) {
                    try { out.destroy(); } catch { /* ignore */ }
                    return reject(streamErr);
                }
                const onFinish = () => { out.off('error', onErr); resolve(); };
                const onErr = (err) => { out.off('finish', onFinish); reject(err); };
                out.once('finish', onFinish);
                out.once('error', onErr);
                out.end();
            });
        }
        clearTimeout(timer);
        let hash = null;
        if (opts.sha1) {
            hash = await sha1(tmp);
            if (hash.toLowerCase() !== String(opts.sha1).toLowerCase()) {
                throw new DownloadError('文件校验失败 (SHA1 不匹配)', url);
            }
        }
        if (opts.sha512) {
            const h512 = await sha512(tmp);
            if (h512.toLowerCase() !== String(opts.sha512).toLowerCase()) {
                throw new DownloadError('文件校验失败 (SHA512 不匹配)', url);
            }
            if (!hash) hash = h512;
        }
        try {
            await fsp.rename(tmp, dest);
        } catch {
            await fsp.copyFile(tmp, dest);
            await fsp.unlink(tmp).catch(() => {});
        }
        return { url, bytes: written, sha1: hash };
    } catch (e) {
        if (streamCreated) await fsp.unlink(tmp).catch(() => {});
        if (written > 0 && opts.onProgress) opts.onProgress(-written, 0, opts.size || 0);
        if (opts.signal?.aborted) throw new Error('已取消');
        if (timedOut || e.name === 'AbortError' || /aborted/i.test(e.message)) {
            throw new DownloadError('连接超时', url);
        }
        if (e instanceof DownloadError) throw e;
        throw new DownloadError(e.message || '网络错误', url);
    } finally {
        clearTimeout(timer);
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
    }
}

/**
 * 下载文件到 dest，自动重试与镜像回退。
 * @param {string} url 官方链接（会自动尝试镜像）
 * @param {string} dest 目标路径
 * @param {object} opts { size, sha1, sha512, signal, onProgress(delta, written, total), retries, timeoutMs, skipIfExists=true, urls }
 */
async function downloadFile(url, dest, opts = {}) {
    const retries = opts.retries ?? 2;
    const skipIfExists = opts.skipIfExists !== false;
    if (skipIfExists) {
        try {
            const st = await fsp.stat(dest);
            const sizeOk = opts.size === 0 ? st.size === 0 : (st.size > 0 && (!opts.size || st.size === opts.size));
            if (st.isFile() && sizeOk) {
                const sha1Ok = !opts.sha1 || (await sha1(dest)).toLowerCase() === String(opts.sha1).toLowerCase();
                const sha512Ok = !opts.sha512 || (await sha512(dest)).toLowerCase() === String(opts.sha512).toLowerCase();
                if (sha1Ok && sha512Ok) {
                    if (opts.onProgress && (opts.size || st.size)) opts.onProgress(opts.size || st.size, opts.size || st.size, opts.size || st.size);
                    return { skipped: true, bytes: st.size };
                }
            }
        } catch { /* 不存在则继续下载 */ }
    }
    const urls = opts.urls && opts.urls.length ? opts.urls : candidates(url);
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
        let allPermanentClientErr = true;
        for (const u of urls) {
            try {
                const r = await downloadOnce(u, dest, { ...opts, timeoutMs: (opts.timeoutMs || 25000) * (attempt > 0 ? 1.5 : 1) });
                return r;
            } catch (e) {
                lastErr = e;
                if (/已取消/.test(e.message)) throw e;
                if (!(e.status === 404 || e.status === 403)) allPermanentClientErr = false;
                log.debug(`下载失败(${attempt + 1}) ${u} -> ${e.message}`);
            }
        }
        if (allPermanentClientErr || opts.signal?.aborted) break;
        if (attempt < retries) await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
    }
    if (opts.signal?.aborted) throw new Error('已取消');
    throw new DownloadError(lastErr ? lastErr.message : '下载失败', url, lastErr?.status);
}

/**
 * 批量下载：聚合进度。
 * files: [{ url, dest, size, sha1, sha512, name, urls }]
 * opts: { concurrency, onProgress(progress), signal, task }
 */
async function downloadBatch(files, opts = {}) {
    const concurrency = opts.concurrency || 8;
    const totalBytes = files.reduce((s, f) => s + (f.size || 0), 0);
    const progress = {
        current: 0, total: files.length, bytesDone: 0, bytesTotal: totalBytes,
        speed: 0, currentFile: '',
    };
    let lastT = Date.now();
    let lastBytes = 0;
    let speed = 0;
    const emit = () => {
        const now = Date.now();
        if (now - lastT >= 400) {
            speed = Math.round((progress.bytesDone - lastBytes) / ((now - lastT) / 1000));
            lastBytes = progress.bytesDone;
            lastT = now;
            progress.speed = Math.max(0, speed);
            if (opts.onProgress) opts.onProgress(progress);
        }
    };
    let failed = 0;
    const failedFiles = [];
    if (opts.onProgress) opts.onProgress(progress);
    await runPool(files, concurrency, async (f) => {
        if (opts.signal?.aborted) return;
        progress.currentFile = f.name || path.basename(f.dest);
        try {
            await downloadFile(f.url, f.dest, {
                size: f.size, sha1: f.sha1, sha512: f.sha512, signal: opts.signal,
                timeoutMs: opts.timeoutMs, retries: opts.retries ?? 2,
                urls: f.urls,
                onProgress: (delta) => {
                    progress.bytesDone = Math.max(0, progress.bytesDone + delta);
                    emit();
                    if (opts.onFileProgress) opts.onFileProgress(f, progress);
                },
            });
        } catch (e) {
            if (/已取消/.test(e.message) || opts.signal?.aborted) return;
            failed++;
            failedFiles.push({ name: f.name || path.basename(f.dest), url: f.url, error: e.message });
            log.warn(`跳过失败文件 ${f.name || f.dest}: ${e.message}`);
        }
        progress.current++;
        if (opts.onProgress) opts.onProgress(progress);
    }, opts.signal);
    if (opts.signal?.aborted) throw new Error('已取消');
    progress.speed = 0;
    if (opts.onProgress) opts.onProgress(progress);
    return { ...progress, failed, failedFiles };
}

const jsonCache = new Map();
const MAX_JSON_CACHE = 200;

async function fetchText(url, opts = {}) {
    const urls = opts.urls && opts.urls.length ? opts.urls : candidates(url);
    const retries = opts.retries ?? 2;
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
        if (opts.signal?.aborted) throw new Error('已取消');
        for (const u of urls) {
            const controller = new AbortController();
            const onAbort = () => controller.abort();
            if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });
            const timer = setTimeout(() => controller.abort(), opts.timeoutMs || 15000);
            try {
                const res = await fetch(u, {
                    headers: { 'User-Agent': USER_AGENT, ...(opts.headers || {}) },
                    signal: controller.signal,
                });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const text = await res.text();
                return text;
            } catch (e) {
                lastErr = e;
                if (opts.signal?.aborted) throw new Error('已取消');
                log.debug(`请求失败 ${u}: ${e.message}`);
            } finally {
                clearTimeout(timer);
                if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
            }
        }
        if (attempt < retries) await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
    }
    throw new Error(lastErr ? lastErr.message : '网络请求失败');
}

async function fetchJson(url, opts = {}) {
    const cacheKey = (opts.urls ? opts.urls.join('|') : url) + '|' + (opts.source || sourceMode);
    const ttl = opts.cacheTtl ?? 0;
    if (ttl > 0) {
        const c = jsonCache.get(cacheKey);
        if (c && Date.now() - c.t < ttl) return structuredClone(c.v);
    }
    const text = await fetchText(url, opts);
    let json;
    try { json = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw new Error('返回内容不是有效 JSON: ' + url); }
    if (ttl > 0) {
        if (jsonCache.size >= MAX_JSON_CACHE) jsonCache.delete(jsonCache.keys().next().value);
        jsonCache.set(cacheKey, { t: Date.now(), v: json });
    }
    return structuredClone(json);
}

/** 从 JSON 列表里挑选：优先官方 */
async function fetchFirstJson(urls, opts = {}) {
    let lastErr = null;
    for (const u of urls) {
        try { return await fetchJson(u, { ...opts, urls: [u] }); } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('全部请求失败');
}

module.exports = {
    downloadFile, downloadBatch, fetchJson, fetchText, fetchFirstJson,
    mirrorUrl, orderUrls, candidates, versionJsonUrls, versionClientUrls,
    setDownloadSource, getDownloadSource, DownloadError, USER_AGENT, MIRROR,
};
