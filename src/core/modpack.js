'use strict';
/**
 * 整合包安装：Modrinth (.mrpack) / CurseForge (manifest.json) / 通用压缩包（含 PCL 导出）。
 * 安装为一个独立隔离的版本目录，避免污染全局游戏目录。
 */
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const { paths, safeFileName, assertSafeId, assertWithin, versionDir } = require('./paths');
const { listZip, extractZip, readZipJson } = require('./zip');
const { downloadFile, downloadBatch } = require('./http');
const curseforge = require('./curseforge');
const { installVersion } = require('./install');
const loaders = require('./loaders');
const modrinth = require('./modrinth');
const { ensureDirAsync, exists, isDir, writeJson, runPool } = require('./fsutil');
const { createLogger } = require('./log');

const log = createLogger('modpack');

const LOADER_KEYS = ['fabric-loader', 'quilt-loader', 'forge', 'neoforge'];

function safeName(name, fallback = '整合包') {
    return safeFileName(name, fallback);
}

function pickPrimaryModLoader(manifest) {
    const list = manifest?.minecraft?.modLoaders;
    if (!Array.isArray(list) || !list.length) return null;
    return list.find((m) => m?.primary) || list[0];
}

/** 识别整合包类型与元信息 */
async function detectPack(file) {
    const entries = await listZip(file);
    const names = entries.map((e) => e.name.replace(/\\/g, '/'));
    const hasIndexOf = (n) => names.includes(n);
    if (hasIndexOf('modrinth.index.json')) {
        const index = await readZipJson(file, 'modrinth.index.json');
        if (!index || typeof index !== 'object') throw new Error('无效的 .mrpack 文件（modrinth.index.json 格式错误）');
        const deps = index.dependencies || {};
        const loaderKey = LOADER_KEYS.find((k) => deps[k]);
        return {
            kind: 'mrpack',
            name: index.name || path.basename(file, path.extname(file)),
            version: index.versionId || '',
            mcVersion: deps.minecraft || '',
            loader: loaderKey ? loaderKey.replace('-loader', '') : 'vanilla',
            loaderVersion: loaderKey ? deps[loaderKey] : '',
            files: (index.files || []).length,
            summary: index.summary || '',
            file,
        };
    }
    if (hasIndexOf('manifest.json')) {
        const manifest = await readZipJson(file, 'manifest.json');
        if (manifest && manifest.minecraft) {
            const ml = pickPrimaryModLoader(manifest);
            const loaderId = ml?.id || '';
            const loader = loaderId.startsWith('forge') ? 'forge' : loaderId.startsWith('fabric') ? 'fabric'
                : loaderId.startsWith('neoforge') ? 'neoforge' : loaderId.startsWith('quilt') ? 'quilt' : 'vanilla';
            return {
                kind: 'curseforge',
                name: manifest.name || path.basename(file, path.extname(file)),
                version: manifest.version || '',
                mcVersion: manifest.minecraft.version || '',
                loader,
                loaderVersion: loaderId.replace(/^(forge|fabric|neoforge|quilt)-?/i, ''),
                files: (manifest.files || []).length,
                summary: manifest.author || '',
                file,
            };
        }
    }
    // 通用压缩包：查找版本 JSON
    const versionJson = names.find((n) => /^(\.minecraft\/)?versions\/[^/]+\/[^/]+\.json$/i.test(n));
    let mcVersion = '';
    if (versionJson) {
        const json = await readZipJson(file, versionJson).catch(() => null);
        mcVersion = json?.inheritsFrom || json?.id || '';
    }
    return {
        kind: 'generic',
        name: path.basename(file, path.extname(file)),
        version: '',
        mcVersion,
        loader: 'vanilla',
        loaderVersion: '',
        files: entries.length,
        summary: versionJson ? '包含版本文件的通用整合包' : '通用压缩包',
        file,
    };
}

/** 创建整合包版本（以继承方式指向加载器版本） */
async function createPackVersion(packName, opts) {
    const { inheritsFrom, mcVersion, loader, loaderVersion, icon, source } = opts;
    const baseId = safeName(packName);
    let id = baseId;
    let suffix = 2;
    while (isDir(versionDir(id)) && exists(path.join(versionDir(id), id + '.json'))) {
        id = `${baseId}-${suffix++}`;
    }
    const dir = versionDir(id);
    await ensureDirAsync(dir);
    const json = {
        id,
        inheritsFrom,
        name: id,
        type: 'release',
        minecraftVersion: mcVersion,
        loader,
        loaderVersion,
        modpack: {
            source: source || 'local',
            installedAt: new Date().toISOString(),
            originalName: packName,
        },
    };
    await writeJson(path.join(dir, id + '.json'), json);
    if (icon) {
        try {
            await downloadFile(icon, path.join(dir, 'icon.png'), { retries: 2 });
        } catch { /* 图标可选 */ }
    }
    const config = require('./config');
    config.setVersionSettings(id, { isolation: 'version' });
    return { id, dir, versionJson: json };
}

async function ensureBaseVersion(mcVersion, loader, loaderVersion, opts = {}) {
    const { task, signal } = opts;
    if (!mcVersion) throw new Error('整合包未提供 Minecraft 版本信息');
    if (loader === 'vanilla') {
        if (task) { task.phase = 'loader'; task.detail = `正在安装 Minecraft ${mcVersion}`; task.touch(); }
        await installVersion(mcVersion, { task, signal });
        return { id: mcVersion, loader: 'vanilla', loaderVersion: '' };
    }
    if (task) { task.phase = 'loader'; task.detail = `正在安装 ${loader} ${loaderVersion || '最新版'}`; task.touch(); }
    if (loader === 'fabric') return loaders.installFabric(mcVersion, loaderVersion, { task, signal });
    if (loader === 'quilt') return loaders.installQuilt(mcVersion, loaderVersion, { task, signal });
    if (loader === 'forge') return loaders.installForge(mcVersion, loaderVersion, { task, signal });
    if (loader === 'neoforge') return loaders.installNeoForge(mcVersion, loaderVersion, { task, signal });
    throw new Error('不支持的加载器: ' + loader);
}

/** 安装 Modrinth 整合包 */
async function installMrpack(file, opts = {}) {
    const { task, signal } = opts;
    const index = await readZipJson(file, 'modrinth.index.json');
    if (!index) throw new Error('无效的 .mrpack 文件（缺少 modrinth.index.json）');
    const deps = index.dependencies || {};
    const mcVersion = deps.minecraft;
    const loaderKey = LOADER_KEYS.find((k) => deps[k]);
    const loader = loaderKey ? loaderKey.replace('-loader', '') : 'vanilla';
    const loaderVersion = loaderKey ? deps[loaderKey] : '';
    const base = await ensureBaseVersion(mcVersion, loader, loaderVersion, { task, signal });

    const packName = safeName(opts.name || index.name || path.basename(file, '.mrpack'));
    const pack = await createPackVersion(packName, {
        inheritsFrom: base.id, mcVersion, loader, loaderVersion, source: 'modrinth',
        icon: opts.icon,
    });
    const gameDir = pack.dir;

    // 下载 pack 声明的文件（防止目录穿越和覆盖版本 JSON）
    const protectedJson = path.resolve(gameDir, pack.id + '.json').toLowerCase();
    const files = (index.files || []).filter((f) => !f.env || f.env.client !== 'unsupported');
    const downloads = [];
    for (const f of files) {
        const rel = String(f.path || '').replace(/\\/g, '/').replace(/^\/+/, '');
        if (!rel) continue;
        let dest;
        try { dest = assertWithin(gameDir, path.join(gameDir, rel), '整合包文件路径'); } catch { continue; }
        if (dest.toLowerCase() === protectedJson) continue;
        const validUrls = (f.downloads || []).filter((u) => /^https?:/i.test(u));
        if (!validUrls.length) continue;
        downloads.push({
            url: validUrls[0],
            urls: validUrls,
            dest,
            size: f.fileSize || 0,
            sha1: f.hashes?.sha1 || null,
            sha512: f.hashes?.sha512 || null,
            name: rel,
        });
    }
    if (task) {
        task.phase = 'files';
        task.total = downloads.length;
        task.current = 0;
        task.detail = `共 ${downloads.length} 个文件`;
        task.touch();
    }
    const batchRes = await downloadBatch(downloads, {
        concurrency: 6,
        signal,
        onProgress: (p) => {
            if (!task) return;
            task.current = p.current;
            task.bytesDone = p.bytesDone;
            task.bytesTotal = p.bytesTotal;
            task.detail = String(p.currentFile || '').slice(0, 80);
            task.touch();
        },
    });
    if (signal?.aborted) throw new Error('已取消');

    // 解压 overrides / client-overrides（禁止覆盖版本 JSON）
    const notProtectedJson = (rawName, prefix) => {
        const sub = rawName.startsWith(prefix) ? rawName.slice(prefix.length) : rawName;
        return sub.toLowerCase() !== (pack.id + '.json').toLowerCase();
    };
    if (task) { task.phase = 'overrides'; task.detail = '正在解压覆盖文件…'; task.total = 0; task.current = 0; task.touch(); }
    await extractZip(file, gameDir, {
        prefix: 'overrides/',
        onlyPrefix: true,
        filter: (n) => notProtectedJson(n, 'overrides/'),
    });
    await extractZip(file, gameDir, {
        prefix: 'client-overrides/',
        onlyPrefix: true,
        filter: (n) => notProtectedJson(n, 'client-overrides/'),
    });
    // 重新写入受信任的版本 JSON，确保未被覆盖篡改
    await writeJson(path.join(pack.dir, pack.id + '.json'), pack.versionJson);
    await writeJson(path.join(pack.dir, 'modrinth.index.json'), index);
    const warning = batchRes.failed > 0
        ? `有 ${batchRes.failed} 个整合包文件下载失败，请检查网络后重新导入或手动补齐`
        : null;
    return {
        id: pack.id, dir: pack.dir, mcVersion, loader, loaderVersion,
        files: downloads.length - batchRes.failed, failed: batchRes.failed, warning, name: packName,
    };
}

/** 安装 CurseForge 整合包（无需 API Key，走 CurseForge 官网公开接口下载模组文件） */
async function installCurseForgeZip(file, opts = {}) {
    const { task, signal } = opts;
    const manifest = await readZipJson(file, 'manifest.json');
    if (!manifest) throw new Error('无效的 CurseForge 整合包（缺少 manifest.json）');
    const mcVersion = manifest.minecraft?.version;
    const ml = pickPrimaryModLoader(manifest);
    const loaderId = ml?.id || '';
    const loader = loaderId.startsWith('forge') ? 'forge' : loaderId.startsWith('fabric') ? 'fabric'
        : loaderId.startsWith('neoforge') ? 'neoforge' : loaderId.startsWith('quilt') ? 'quilt' : 'vanilla';
    const loaderVersion = loaderId.replace(/^(forge|fabric|neoforge|quilt)-?/i, '');
    const base = await ensureBaseVersion(mcVersion, loader, loaderVersion, { task, signal });

    const packName = safeName(opts.name || manifest.name || path.basename(file, '.zip'));
    const pack = await createPackVersion(packName, {
        inheritsFrom: base.id, mcVersion, loader, loaderVersion, source: 'curseforge', icon: opts.icon,
    });

    if (task) { task.phase = 'overrides'; task.detail = '正在解压覆盖文件…'; task.touch(); }
    const overridesDir = String(manifest.overrides || 'overrides').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const overridesPrefix = overridesDir ? overridesDir + '/' : 'overrides/';
    await extractZip(file, pack.dir, {
        prefix: overridesPrefix,
        onlyPrefix: true,
        filter: (n) => {
            const sub = n.startsWith(overridesPrefix) ? n.slice(overridesPrefix.length) : n;
            return sub.toLowerCase() !== (pack.id + '.json').toLowerCase();
        },
    });
    await writeJson(path.join(pack.dir, pack.id + '.json'), pack.versionJson);

    const cfFiles = manifest.files || [];
    const modsDir = path.join(pack.dir, 'mods');
    await ensureDirAsync(modsDir);
    let downloaded = 0;
    let cached = 0;
    let failed = 0;
    if (task) {
        task.phase = 'files';
        task.total = cfFiles.length;
        task.current = 0;
        task.detail = '正在下载整合包模组…';
        task.touch();
    }
    await runPool(cfFiles, 4, async (f) => {
        if (signal?.aborted) return;
        try {
            const res = await curseforge.downloadModFile(f.projectID, f.fileID, modsDir, {
                signal,
                onProgress: (delta) => {
                    if (!task) return;
                    task.bytesDone = Math.max(0, (task.bytesDone || 0) + delta);
                    task.touch();
                },
            });
            if (res.skipped) cached++;
            else downloaded++;
        } catch (e) {
            if (signal?.aborted || /已取消/.test(e.message)) return;
            failed++;
            log.warn(`CurseForge 文件下载失败 ${f.projectID}/${f.fileID}: ${e.message}`);
        }
        if (task) { task.current++; task.touch(); }
    }, signal);
    if (signal?.aborted) throw new Error('已取消');
    const warning = failed > 0
        ? `有 ${failed} 个模组文件未能自动下载（可能作者关闭了第三方下载），可从 CurseForge 手动下载后放进 mods 文件夹`
        : null;
    if (warning) log.warn(warning);
    return {
        id: pack.id, dir: pack.dir, mcVersion, loader, loaderVersion,
        files: downloaded + cached, cached, skipped: failed, failed, warning,
    };
}

/** 安装通用压缩包（含 PCL / HMCL 导出、直接包含 .minecraft 结构的包） */
async function installGenericZip(file, opts = {}) {
    const { task, signal } = opts;
    const entries = await listZip(file);
    const names = entries.map((e) => e.name.replace(/\\/g, '/'));
    const hasDotMinecraft = names.some((n) => n.startsWith('.minecraft/'));
    const versionEntry = names.find((n) => /^(\.minecraft\/)?versions\/[^/]+\/[^/]+\.json$/i.test(n));
    const prefix = hasDotMinecraft ? '.minecraft/' : '';
    const packName = safeName(opts.name || path.basename(file, path.extname(file)));

    let versionJson = null;
    let baseVersion = opts.baseVersion || '';
    if (versionEntry) {
        versionJson = await readZipJson(file, versionEntry);
        if (!baseVersion) baseVersion = versionJson?.inheritsFrom || versionJson?.id || '';
    }
    if (!baseVersion) throw new Error('无法从压缩包判断游戏版本，请先安装一个原版版本，并在安装时指定它');
    assertSafeId(baseVersion, '基础版本 ID');

    // 确保基础版本存在
    if (task) { task.phase = 'loader'; task.detail = `正在准备基础版本 ${baseVersion}`; task.touch(); }
    if (!isDir(versionDir(baseVersion))) {
        await installVersion(baseVersion, { task, signal });
    }

    const pack = await createPackVersion(packName, {
        inheritsFrom: baseVersion,
        mcVersion: versionJson?.minecraftVersion || baseVersion,
        loader: versionJson?.loader || 'vanilla',
        loaderVersion: '',
        source: 'export',
        icon: opts.icon,
    });

    if (task) { task.phase = 'overrides'; task.detail = '正在解压整合包…'; task.touch(); }
    await extractZip(file, pack.dir, {
        prefix,
        onlyPrefix: hasDotMinecraft,
        filter: (n) => {
            const sub = prefix && n.startsWith(prefix) ? n.slice(prefix.length) : n;
            // 忽略原版本 JSON / jar，本启动器使用自己的继承版本
            if (/^versions\/[^/]+\/[^/]+\.(json|jar)$/i.test(sub)) return false;
            return true;
        },
    });
    // 用 pack 自己的版本 JSON 覆盖（保留继承关系）
    await writeJson(path.join(pack.dir, pack.id + '.json'), pack.versionJson);
    return { id: pack.id, dir: pack.dir, mcVersion: baseVersion, loader: versionJson?.loader || 'vanilla', files: entries.length, name: packName };
}

/** 从 Modrinth 下载并安装整合包 */
async function installFromModrinth(project, version, opts = {}) {
    const file = modrinth.primaryFile(version);
    if (!file) throw new Error('整合包没有可下载文件');
    const safeFile = safeFileName(path.basename(file.filename || 'modpack.mrpack'), 'modpack.mrpack');
    const dest = path.join(paths.cacheDir, 'modpacks', safeFile);
    await ensureDirAsync(path.dirname(dest));
    if (opts.task) { opts.task.phase = 'modpack'; opts.task.detail = '正在下载整合包…'; opts.task.touch(); }
    await downloadFile(file.url, dest, {
        size: file.size,
        sha1: file.hashes?.sha1 || null,
        sha512: file.hashes?.sha512 || null,
        signal: opts.signal,
        retries: 3,
        onProgress: (_delta, written) => {
            if (!opts.task) return;
            opts.task.bytesDone = written;
            opts.task.bytesTotal = file.size;
            opts.task.current = written;
            opts.task.total = file.size;
            opts.task.touch();
        },
    });
    const result = await installMrpack(dest, {
        ...opts,
        name: opts.name || project?.title,
        icon: opts.icon || project?.icon,
    });
    return { ...result, projectId: project?.id, versionId: version?.id, summary: project?.description };
}

/** 统一入口 */
async function installPack(file, opts = {}) {
    const info = await detectPack(file);
    if (info.kind === 'mrpack') return installMrpack(file, { ...opts, name: opts.name || info.name, icon: opts.icon });
    if (info.kind === 'curseforge') return installCurseForgeZip(file, { ...opts, name: opts.name || info.name, icon: opts.icon });
    return installGenericZip(file, { ...opts, name: opts.name || info.name, icon: opts.icon });
}

module.exports = {
    detectPack, installPack, installMrpack, installCurseForgeZip, installGenericZip,
    installFromModrinth, createPackVersion, ensureBaseVersion,
};
