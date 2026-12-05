'use strict';
/**
 * 本地版本管理：扫描、详情、删除、模组 / 资源包 / 光影 / 数据包 / 存档 列表与启停。
 */
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const { paths, versionDir, assertSafeId, assertWithin, safeFileName } = require('./paths');
const { readJsonSync, writeJson, isFile, isDir, size, listDir, remove, runPool } = require('./fsutil');
const { resolveVersionJson, describeVersion } = require('./mojang');
const { readZipJson, readZipFile } = require('./zip');
const config = require('./config');
const { createLogger } = require('./log');

const log = createLogger('versions');

function guessIsolation(id) {
    const s = config.getVersionSettings(id);
    if (s.isolation) return s.isolation;
    const vd = versionDir(id);
    return isDir(path.join(vd, 'mods')) || isDir(path.join(vd, 'config')) || isDir(path.join(vd, 'saves')) ? 'version' : 'global';
}

/** 解析版本的游戏目录（与 guessIsolation 完全一致） */
function resolveGameDir(versionId) {
    const s = config.getVersionSettings(versionId);
    const iso = guessIsolation(versionId);
    if (iso === 'version') return versionDir(versionId);
    if (iso === 'custom' && s.isolationDir) return path.resolve(s.isolationDir);
    return paths.gameDir;
}

function subDir(versionId, name) {
    return path.join(resolveGameDir(versionId), name);
}

/** 扫描所有已安装版本 */
async function scanVersions() {
    const dir = paths.versionsDir;
    const entries = await listDir(dir);
    const out = [];
    for (const e of entries) {
        if (!e.isDirectory()) continue;
        const jsonFile = path.join(dir, e.name, e.name + '.json');
        if (!isFile(jsonFile)) continue;
        const raw = readJsonSync(jsonFile);
        if (!raw) continue;
        let merged = raw;
        let chainIds = [e.name];
        let chainError = null;
        try {
            const r = await resolveVersionJson(e.name);
            merged = r.json;
            chainIds = r.chainIds || [e.name];
        } catch (err) {
            chainError = err.message;
        }
        const desc = describeVersion(merged);
        const installedMarker = readJsonSync(path.join(dir, e.name, '.pcln-installed.json'));
        const iconFile = path.join(dir, e.name, 'icon.png');
        const isolation = guessIsolation(e.name);
        const gameDir = resolveGameDir(e.name);
        const mcFromChain = chainIds.find((c) => /^\d+\.\d+(\.\d+)?$/.test(c));
        const modsDir = path.join(gameDir, 'mods');
        out.push({
            id: e.name,
            name: raw.name || e.name,
            type: desc.type,
            loader: desc.loader,
            loaderVersion: desc.loaderVersion,
            mcVersion: mcFromChain || desc.minecraftVersion,
            javaVersion: desc.javaVersion,
            releaseTime: merged.releaseTime || null,
            lastPlayed: config.getVersionSettings(e.name).lastPlayed || installedMarker?.installedAt || null,
            hasIcon: isFile(iconFile),
            isolation,
            gameDir,
            error: chainError,
            modCount: isolation === 'global' ? 0 : countFiles(modsDir, '.jar'),
        });
    }
    out.sort((a, b) => {
        const ta = Date.parse(a.lastPlayed || a.releaseTime || 0) || 0;
        const tb = Date.parse(b.lastPlayed || b.releaseTime || 0) || 0;
        return tb - ta;
    });
    return out;
}

function countFiles(dir, ext) {
    try {
        return fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(ext)).length;
    } catch { return 0; }
}

async function getVersionDetail(id) {
    const file = path.join(versionDir(id), id + '.json');
    const raw = readJsonSync(file);
    if (!raw) throw new Error('版本不存在: ' + id);
    const { json, chain, chainIds } = await resolveVersionJson(id);
    const desc = describeVersion(json);
    return {
        id,
        raw,
        merged: json,
        chain: chainIds,
        ...desc,
        settings: config.getVersionSettings(id),
        gameDir: resolveGameDir(id),
        isolation: guessIsolation(id),
        hasJar: isFile(path.join(versionDir(id), id + '.jar')) || chainIds.some((c) => isFile(path.join(versionDir(c), c + '.jar'))),
    };
}

async function deleteVersion(id, opts = {}) {
    const dir = versionDir(id);
    if (!isDir(dir)) throw new Error('版本不存在');
    if (opts.onlySettings) {
        config.removeVersionSettings(id);
        return { deleted: false };
    }
    config.removeVersionSettings(id);
    await remove(dir);
    log.info('已删除版本 ' + id);
    return { deleted: true };
}

/** 重命名版本（目录 + json id + 更新子版本 inheritsFrom） */
async function renameVersion(id, newName) {
    assertSafeId(id, '原版本 ID');
    const safe = safeFileName(newName, '');
    if (!safe) throw new Error('名称不能为空');
    assertSafeId(safe, '新版本名称');
    if (safe === id) return { id };
    const src = versionDir(id);
    const dest = versionDir(safe);
    if (!isDir(src)) throw new Error('原版本不存在');
    const caseOnly = id.toLowerCase() === safe.toLowerCase();
    if (!caseOnly && isDir(dest)) throw new Error('已存在同名版本');
    if (caseOnly) {
        const tmp = path.join(paths.versionsDir, `${id}.renaming-${Date.now()}`);
        await fsp.rename(src, tmp);
        await fsp.rename(tmp, dest);
    } else {
        await fsp.rename(src, dest);
    }
    const oldJson = path.join(dest, id + '.json');
    const raw = readJsonSync(oldJson);
    if (raw) {
        raw.id = safe;
        await writeJson(path.join(dest, safe + '.json'), raw);
        if (!caseOnly) await fsp.unlink(oldJson).catch(() => {});
        const oldJar = path.join(dest, id + '.jar');
        if (isFile(oldJar) && !caseOnly) await fsp.rename(oldJar, path.join(dest, safe + '.jar')).catch(() => {});
    }
    // 同步更新继承了旧版本的子版本 JSON
    for (const e of await listDir(paths.versionsDir)) {
        if (!e.isDirectory() || e.name === safe) continue;
        const jf = path.join(paths.versionsDir, e.name, e.name + '.json');
        const child = readJsonSync(jf);
        if (child && child.inheritsFrom === id) {
            child.inheritsFrom = safe;
            await writeJson(jf, child).catch(() => {});
        }
    }
    const vs = config.getVersionSettings(id);
    if (Object.keys(vs).length) { config.setVersionSettings(safe, vs); config.removeVersionSettings(id); }
    if (config.get().lastVersion === id) config.set({ lastVersion: safe });
    return { id: safe };
}

/* ------------------------------ 模组管理 ------------------------------ */

const modMetaCache = new Map();
const MAX_MOD_CACHE = 500;

function parseTomlField(text, key) {
    const tri = text.match(new RegExp(`^\\s*${key}\\s*=\\s*(?:'''([\\s\\S]*?)'''|"""([\\s\\S]*?)""")`, 'm'));
    if (tri) return (tri[1] ?? tri[2] ?? '').trim();
    const single = text.match(new RegExp(`^\\s*${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'm'));
    return single ? (single[1] ?? single[2] ?? '').trim() : '';
}

function assertAllowedModFile(filePath) {
    if (typeof filePath !== 'string' || !filePath) throw new Error('无效的模组文件路径');
    const resolved = path.resolve(filePath);
    const lower = resolved.toLowerCase();
    if (!lower.endsWith('.jar') && !lower.endsWith('.jar.disabled')) {
        throw new Error('仅允许操作 .jar 或 .jar.disabled 模组文件');
    }
    const allowedBases = [
        path.join(paths.gameDir, 'mods'),
        paths.versionsDir,
    ];
    const allVersions = config.get().versions || {};
    for (const vs of Object.values(allVersions)) {
        if (vs?.isolation === 'custom' && vs.isolationDir) {
            allowedBases.push(path.join(path.resolve(vs.isolationDir), 'mods'));
        }
    }
    const ok = allowedBases.some((base) => {
        try {
            assertWithin(base, resolved, '模组路径');
            // 若落在 versionsDir 内，须确保位于某个版本的 mods/ 子目录中
            if (base === paths.versionsDir) {
                const relParts = path.relative(base, resolved).split(path.sep);
                return relParts.length === 3 && relParts[1].toLowerCase() === 'mods';
            }
            return true;
        } catch {
            return false;
        }
    });
    if (!ok) throw new Error('拒绝访问：模组路径不在允许的游戏目录内');
    return resolved;
}

async function readModMeta(jarPath, statHint = null) {
    const st = statHint || await fsp.stat(jarPath);
    const key = jarPath + ':' + st.size + ':' + st.mtimeMs;
    if (modMetaCache.has(key)) return modMetaCache.get(key);
    let meta = { name: path.basename(jarPath), version: '', description: '', loader: '' };
    try {
        const fabric = await readZipJson(jarPath, 'fabric.mod.json');
        if (fabric) {
            meta = {
                name: fabric.name || meta.name,
                version: fabric.version || '',
                description: trimText(fabric.description) || '',
                loader: 'fabric',
                id: fabric.id || '',
                authors: Array.isArray(fabric.authors) ? fabric.authors.map((a) => (typeof a === 'string' ? a : a.name)).join(', ') : '',
            };
        } else {
            const neoToml = await readZipFile(jarPath, 'META-INF/neoforge.mods.toml');
            const forgeToml = neoToml ? null : await readZipFile(jarPath, 'META-INF/mods.toml');
            const tomlBuf = neoToml || forgeToml;
            if (tomlBuf) {
                const text = tomlBuf.toString('utf8');
                meta = {
                    name: parseTomlField(text, 'displayName') || meta.name,
                    version: parseTomlField(text, 'version') || '',
                    description: trimText(parseTomlField(text, 'description')) || '',
                    loader: neoToml ? 'neoforge' : 'forge',
                };
            } else {
                const quilt = await readZipJson(jarPath, 'quilt.mod.json');
                if (quilt) {
                    meta = {
                        name: quilt.quilt_loader?.metadata?.name || meta.name,
                        version: quilt.quilt_loader?.version || '',
                        description: trimText(quilt.quilt_loader?.metadata?.description) || '',
                        loader: 'quilt',
                    };
                } else {
                    const mcmod = await readZipJson(jarPath, 'mcmod.info');
                    if (mcmod) {
                        const first = Array.isArray(mcmod) ? mcmod[0] : mcmod.modList?.[0];
                        if (first) meta = { name: first.name || meta.name, version: first.version || '', description: trimText(first.description) || '', loader: 'forge' };
                    }
                }
            }
        }
    } catch { /* 非标准 jar */ }
    if (meta.version && meta.version.includes('${')) meta.version = '';
    if (modMetaCache.size >= MAX_MOD_CACHE) modMetaCache.delete(modMetaCache.keys().next().value);
    modMetaCache.set(key, meta);
    return meta;
}

function trimText(t) {
    if (typeof t === 'string') return t.slice(0, 300);
    if (t && typeof t === 'object') return String(t.text || t.translate || '').slice(0, 300);
    return '';
}

async function listMods(versionId) {
    const dir = subDir(versionId, 'mods');
    const entries = await listDir(dir);
    const files = [];
    for (const e of entries) {
        if (!e.isFile()) continue;
        const lower = e.name.toLowerCase();
        if (!lower.endsWith('.jar') && !lower.endsWith('.jar.disabled')) continue;
        files.push({ dir, name: e.name, full: path.join(dir, e.name), disabled: lower.endsWith('.disabled') });
    }
    const out = [];
    await runPool(files, 8, async (f) => {
        const st = await fsp.stat(f.full).catch(() => ({ size: 0, mtimeMs: 0 }));
        const meta = await readModMeta(f.full, st).catch(() => ({ name: f.name }));
        out.push({
            file: f.name,
            path: f.full,
            dir: f.dir,
            enabled: !f.disabled,
            size: st.size || 0,
            name: meta.name || f.name,
            version: meta.version || '',
            description: meta.description || '',
            loader: meta.loader || '',
            mtime: st.mtimeMs || 0,
        });
    });
    out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    return out;
}

async function toggleMod(filePath) {
    const safePath = assertAllowedModFile(filePath);
    if (!isFile(safePath)) throw new Error('文件不存在');
    if (/\.disabled$/i.test(safePath)) {
        const dest = safePath.replace(/\.disabled$/i, '');
        if (isFile(dest)) throw new Error('同名已启用文件已存在');
        await fsp.rename(safePath, dest);
        return { path: dest, enabled: true };
    }
    const dest = safePath + '.disabled';
    if (isFile(dest)) throw new Error('同名已禁用文件已存在');
    await fsp.rename(safePath, dest);
    return { path: dest, enabled: false };
}

async function deleteMod(filePath) {
    const safePath = assertAllowedModFile(filePath);
    if (!isFile(safePath)) throw new Error('文件不存在');
    await fsp.unlink(safePath);
    for (const k of modMetaCache.keys()) {
        if (k.startsWith(safePath + ':')) modMetaCache.delete(k);
    }
    return true;
}

/* ---------------------------- 资源包 / 光影 ---------------------------- */

async function listResourcePacks(versionId) {
    const dir = subDir(versionId, 'resourcepacks');
    const entries = await listDir(dir);
    const out = [];
    for (const e of entries) {
        const full = path.join(dir, e.name);
        let meta = null;
        try {
            if (e.isFile() && /\.zip$/i.test(e.name)) {
                meta = await readZipJson(full, 'pack.mcmeta');
            } else if (e.isDirectory()) {
                meta = readJsonSync(path.join(full, 'pack.mcmeta'));
            }
        } catch { /* ignore */ }
        const mcmeta = meta?.pack || {};
        out.push({
            file: e.name,
            path: full,
            isDir: e.isDirectory(),
            size: e.isDirectory() ? 0 : size(full),
            description: trimText(mcmeta.description) || e.name,
            format: mcmeta.pack_format || 0,
        });
    }
    return out;
}

async function listShaderPacks(versionId) {
    const dir = subDir(versionId, 'shaderpacks');
    const entries = await listDir(dir);
    return entries.map((e) => ({
        file: e.name,
        path: path.join(dir, e.name),
        isDir: e.isDirectory(),
        size: e.isDirectory() ? 0 : size(path.join(dir, e.name)),
    }));
}

async function listSaves(versionId) {
    const dir = subDir(versionId, 'saves');
    const entries = await listDir(dir);
    const out = [];
    for (const e of entries) {
        if (!e.isDirectory()) continue;
        const full = path.join(dir, e.name);
        let mtime = 0;
        try { mtime = (await fsp.stat(full)).mtimeMs; } catch { /* ignore */ }
        out.push({ name: e.name, path: full, mtime, hasDatapacks: isDir(path.join(full, 'datapacks')) });
    }
    out.sort((a, b) => b.mtime - a.mtime);
    return out;
}

async function listDatapacks(versionId, world) {
    let base;
    if (world) {
        assertSafeId(world, '存档名称');
        const savesDir = subDir(versionId, 'saves');
        base = assertWithin(savesDir, path.join(savesDir, world, 'datapacks'), '数据包目录');
    } else {
        base = subDir(versionId, 'datapacks');
    }
    const entries = await listDir(base);
    return entries.map((e) => ({
        file: e.name,
        path: path.join(base, e.name),
        isDir: e.isDirectory(),
        size: e.isDirectory() ? 0 : size(path.join(base, e.name)),
    }));
}

module.exports = {
    scanVersions, getVersionDetail, deleteVersion, renameVersion, resolveGameDir, guessIsolation,
    listMods, toggleMod, deleteMod, listResourcePacks, listShaderPacks, listSaves, listDatapacks,
    subDir, readModMeta, assertAllowedModFile,
};
