'use strict';
/**
 * 游戏本体安装：客户端 jar、依赖库、资源文件、资源索引（含老版本 virtual 资源映射）。
 * 同时负责“校验并修复”与加载器版本（继承版本）的文件安装。
 */
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const { paths, versionDir, assertWithin } = require('./paths');
const { downloadFile, downloadBatch, fetchJson, orderUrls, versionClientUrls } = require('./http');
const {
    fetchVersionJson, resolveVersionJson, resolveLibraries, assetObjectPath, assetUrl,
} = require('./mojang');
const { ensureDirAsync, writeJson, readJsonSync, size, isFile, runPool } = require('./fsutil');
const { extractZip } = require('./zip');
const { createLogger } = require('./log');

const log = createLogger('install');

const NATIVE_EXCLUDE_PREFIX = ['META-INF/', 'EXCLUDE', '.git', '.svn'];
const NATIVE_EXCLUDE_EXT = ['.md5', '.sha1', '.git'];
const NATIVE_ALLOWED_RE = /\.(dll|dylib|jnilib|so(\.\d+)*)$/i;

function versionJsonPath(id) { return path.join(versionDir(id), id + '.json'); }
function versionJarPath(id) { return path.join(versionDir(id), id + '.jar'); }
function nativesDir(id) { return path.join(versionDir(id), 'natives'); }

/** 读取版本链（从子到父的原始 JSON 数组） */
async function readChain(id) {
    const resolved = await resolveVersionJson(id);
    return resolved.chain;
}

/** 收集安装计划：客户端 jar、依赖库、natives、资源文件清单 */
async function buildInstallPlan(id) {
    const merged = await resolveVersionJson(id);
    const chain = merged.chain;
    if (!chain.length) throw new Error('找不到版本 ' + id);

    const clientDownloads = [];
    for (const raw of chain) {
        if (raw.downloads?.client?.url) {
            clientDownloads.push({
                url: raw.downloads.client.url,
                dest: versionJarPath(raw.id),
                size: raw.downloads.client.size || 0,
                sha1: raw.downloads.client.sha1 || null,
                name: `${raw.id}.jar`,
                versionId: raw.id,
            });
        }
    }

    // 子（加载器）在前、父（原版）在后，以配合 resolveLibraries 按 Maven 坐标去重
    const allLibs = [];
    for (const raw of chain) {
        if (Array.isArray(raw.libraries)) allLibs.push(...raw.libraries);
    }
    const resolved = resolveLibraries(allLibs, { features: merged.json.features || {} });
    const libFiles = resolved.downloads.map((d) => ({
        url: d.url,
        dest: path.join(paths.librariesDir, d.path),
        size: d.size || 0,
        sha1: d.sha1 || null,
        name: d.path,
    }));
    const nativeFiles = resolved.natives.filter((d) => d.url).map((d) => ({
        url: d.url,
        dest: path.join(paths.librariesDir, d.path),
        size: d.size || 0,
        sha1: d.sha1 || null,
        name: d.path,
        native: true,
    }));

    // 资源索引
    let assetObjects = [];
    let assetIndexFile = null;
    const indexInfo = merged.json.assetIndex;
    if (indexInfo?.id) {
        assetIndexFile = path.join(paths.assetsDir, 'indexes', indexInfo.id + '.json');
        const indexJson = await loadAssetIndex(indexInfo, assetIndexFile);
        assetObjects = Object.entries(indexJson.objects || {}).map(([name, obj]) => ({
            name,
            hash: obj.hash,
            size: obj.size || 0,
        })).filter((o) => o.hash);
    }

    return {
        id,
        merged: merged.json,
        chain,
        clientFiles: clientDownloads,
        libFiles,
        nativeFiles,
        assetObjects,
        assetIndexFile,
        assetIndexInfo: indexInfo || null,
        nativeJars: resolved.natives,
        classpath: resolved.classpath,
    };
}

/** 确保资源索引文件就绪，返回索引 JSON */
async function loadAssetIndex(indexInfo, file) {
    if (isFile(file) && size(file) > 100) {
        try {
            const cached = readJsonSync(file);
            if (cached && cached.objects) return cached;
        } catch { /* 重新下载 */ }
    }
    const urls = orderUrls(indexInfo.url);
    const json = await fetchJson(urls[0], { urls, retries: 3, timeoutMs: 30000 });
    await writeJson(file, json, false);
    return json;
}

class Progress {
    constructor(task) {
        this.task = task;
        this.files = [];
        this.bytes = 0;
        this.done = 0;
        this.total = 0;
        this.totalBytes = 0;
    }
    addPlan(files) {
        for (const f of files) { this.files.push(f); this.totalBytes += f.size || 0; }
        this.total = this.files.length;
        if (this.task) {
            this.task.total = this.total;
            this.task.bytesTotal = this.totalBytes;
            this.task.current = this.done;
            this.task.touch();
        }
    }
    phase(name) {
        if (this.task) { this.task.phase = name; this.task.touch(); }
    }
    bump(bytes) {
        this.done++;
        this.bytes += bytes || 0;
        if (this.task) {
            this.task.current = this.done;
            this.task.bytesDone = this.bytes;
            this.task.touch();
        }
    }
}

/** 解压 natives */
async function extractNatives(nativeJars, targetDir) {
    await ensureDirAsync(targetDir);
    let count = 0;
    for (const jar of nativeJars) {
        const file = path.join(paths.librariesDir, jar.path);
        if (!isFile(file)) continue;
        const extraExclude = Array.isArray(jar.extract?.exclude) ? jar.extract.exclude : [];
        try {
            await extractZip(file, targetDir, {
                filter: (name) => {
                    const lower = name.toLowerCase();
                    if (NATIVE_EXCLUDE_PREFIX.some((ex) => name.startsWith(ex))) return false;
                    if (extraExclude.some((ex) => name.startsWith(ex))) return false;
                    if (NATIVE_EXCLUDE_EXT.some((ext) => lower.endsWith(ext))) return false;
                    return NATIVE_ALLOWED_RE.test(lower);
                },
            });
            count++;
        } catch (e) {
            log.warn('解压 natives 失败 ' + jar.path, e);
        }
    }
    return count;
}

/** 按 hash 去重资源对象列表，避免并发写同一目标文件 */
function dedupeAssetsByHash(assetObjects) {
    const map = new Map();
    for (const o of assetObjects) {
        if (!o?.hash || map.has(o.hash)) continue;
        map.set(o.hash, o);
    }
    return [...map.values()];
}

/**
 * 安装 / 修复一个版本。
 * @param {string} id 版本 ID
 * @param {object} options { task, signal, verifyAll }
 */
async function installVersion(id, options = {}) {
    const { task, signal } = options;
    const progress = new Progress(task);
    if (task) { task.phase = 'meta'; task.detail = '正在获取版本信息…'; task.touch(); }

    const plan = await buildInstallPlan(id);
    // 落盘版本 JSON（保持原始链）
    for (const raw of plan.chain) {
        await writeJson(versionJsonPath(raw.id), raw);
    }
    for (const c of plan.clientFiles) {
        await ensureDirAsync(path.dirname(c.dest));
    }

    const libs = [...plan.libFiles, ...plan.nativeFiles];
    const uniqueAssets = dedupeAssetsByHash(plan.assetObjects);
    const assetFs = uniqueAssets.map((o) => ({
        url: assetUrl(o.hash),
        dest: path.join(paths.assetsDir, 'objects', assetObjectPath(o.hash)),
        size: o.size,
        sha1: o.hash,
        name: o.name,
    }));

    progress.addPlan([...plan.clientFiles, ...libs, ...assetFs]);

    if (task) {
        task.detail = `Minecraft ${plan.merged.id}`;
        task.touch();
    }

    // 1) 客户端 jar
    progress.phase('client');
    let clientBytes = 0;
    for (const f of plan.clientFiles) {
        const res = await downloadFile(f.url, f.dest, {
            size: f.size, sha1: f.sha1, signal,
            urls: versionClientUrls(f.versionId, f.url),
            retries: 2,
            onProgress: (delta) => {
                clientBytes = Math.max(0, clientBytes + delta);
                if (task) { task.bytesDone = clientBytes; task.touch(); }
            },
        });
        progress.done++;
        progress.bytes = clientBytes || (progress.bytes + (res.bytes || f.size || 0));
        if (task) { task.current = progress.done; task.bytesDone = progress.bytes; task.touch(); }
    }

    // 2) 依赖库
    progress.phase('libraries');
    const libBaseBytes = progress.bytes;
    const libBaseCount = progress.done;
    const libRes = await downloadBatch(libs, {
        concurrency: 8,
        signal,
        onProgress: (p) => {
            if (!task) return;
            task.bytesDone = libBaseBytes + p.bytesDone;
            task.current = libBaseCount + p.current;
            task.detail = p.currentFile ? String(p.currentFile).slice(0, 80) : '';
            task.touch();
        },
    });
    if (signal?.aborted) throw new Error('已取消');
    if (libRes.failed > 0) {
        const sample = (libRes.failedFiles || []).slice(0, 3).map((f) => f.name).join(', ');
        throw new Error(`有 ${libRes.failed} 个依赖库下载失败（${sample || '请检查网络或切换下载源'}）`);
    }
    progress.done = libBaseCount + libs.length;
    progress.bytes = libBaseBytes + libRes.bytesDone;

    // 3) 解压 natives
    if (plan.nativeJars.length) {
        progress.phase('libraries');
        await extractNatives(plan.nativeJars, nativesDir(id));
    }

    // 4) 资源文件
    if (assetFs.length) {
        progress.phase('assets');
        const assetBaseBytes = progress.bytes;
        const assetBaseCount = progress.done;
        const assetRes = await downloadBatch(assetFs, {
            concurrency: 12,
            signal,
            onProgress: (p) => {
                if (!task) return;
                task.bytesDone = assetBaseBytes + p.bytesDone;
                task.current = assetBaseCount + p.current;
                task.detail = p.currentFile ? String(p.currentFile).slice(0, 80) : '';
                task.touch();
            },
        });
        if (signal?.aborted) throw new Error('已取消');
        if (assetRes.failed > 0) {
            throw new Error(`有 ${assetRes.failed} 个游戏资源文件下载失败，请稍后重试或点击「校验修复」`);
        }
        progress.done = assetBaseCount + assetFs.length;
        progress.bytes = assetBaseBytes + assetRes.bytesDone;

        // 老版本资源映射
        if (plan.assetIndexInfo?.virtual) {
            await linkVirtualAssets(plan.assetIndexInfo.id, plan.assetObjects);
        } else if (plan.assetIndexInfo?.map_to_resources) {
            await linkLegacyResources(plan.assetIndexInfo.id, plan.assetObjects);
        }
    }

    // 5) 日志配置（1.12+ 的 log4j 配置）
    if (plan.merged.logging?.client?.file?.url) {
        const lf = plan.merged.logging.client.file;
        const dest = path.join(paths.assetsDir, 'log_configs', path.basename(lf.id || 'client.xml'));
        await downloadFile(lf.url, dest, { size: lf.size || 0, sha1: lf.sha1 || null, signal }).catch(() => {});
    }

    // 安装标记
    await writeJson(path.join(versionDir(id), '.pcln-installed.json'), {
        id,
        installedAt: new Date().toISOString(),
        files: progress.total,
        version: '1.0',
    });

    if (task) {
        task.phase = 'finished';
        task.current = task.total;
        task.bytesDone = task.bytesTotal || progress.bytes;
        task.touch(true);
    }
    log.info(`版本 ${id} 安装完成，共 ${progress.total} 个文件`);
    return { id, files: progress.total, bytes: progress.bytes };
}

/** 老版本资源：objects → assets/virtual/<index> */
async function linkVirtualAssets(indexName, objects) {
    const dir = path.join(paths.assetsDir, 'virtual', path.basename(String(indexName || 'legacy')));
    await ensureDirAsync(dir);
    await runPool(objects, 8, async (o) => {
        const src = path.join(paths.assetsDir, 'objects', assetObjectPath(o.hash));
        if (!isFile(src)) return;
        let dest;
        try { dest = assertWithin(dir, path.join(dir, o.name), '资源路径'); } catch { return; }
        await ensureDirAsync(path.dirname(dest));
        await fsp.copyFile(src, dest).catch(() => {});
    });
}

/** 极老版本：objects → <gameDir>/resources 结构 */
async function linkLegacyResources(_indexName, objects) {
    const dir = path.join(paths.gameDir, 'resources');
    await ensureDirAsync(dir);
    await runPool(objects, 8, async (o) => {
        const src = path.join(paths.assetsDir, 'objects', assetObjectPath(o.hash));
        if (!isFile(src)) return;
        let dest;
        try { dest = assertWithin(dir, path.join(dir, o.name), '资源路径'); } catch { return; }
        await ensureDirAsync(path.dirname(dest));
        await fsp.copyFile(src, dest).catch(() => {});
    });
}

/** 校验：返回缺失 / 尺寸不符的文件数量 */
async function verifyVersion(id) {
    const plan = await buildInstallPlan(id);
    const problems = [];
    const check = (files) => {
        for (const f of files) {
            const s = size(f.dest);
            if (s < 0) problems.push({ path: f.dest, reason: 'missing' });
            else if (f.size && s !== f.size) problems.push({ path: f.dest, reason: 'size' });
        }
    };
    const uniqueAssets = dedupeAssetsByHash(plan.assetObjects);
    check(plan.clientFiles);
    check(plan.libFiles);
    check(plan.nativeFiles);
    check(uniqueAssets.map((o) => ({ dest: path.join(paths.assetsDir, 'objects', assetObjectPath(o.hash)), size: o.size })));
    return { id, problems, total: plan.clientFiles.length + plan.libFiles.length + plan.nativeFiles.length + uniqueAssets.length };
}

module.exports = {
    installVersion, buildInstallPlan, verifyVersion, readChain, extractNatives,
    versionDir, versionJsonPath, versionJarPath, nativesDir, loadAssetIndex,
};
