'use strict';
/**
 * Minecraft 版本元数据：版本清单、版本 JSON 继承合并、规则判定、依赖库解析、资源索引。
 */
const path = require('path');
const os = require('os');
const { fetchJson, versionJsonUrls, candidates, orderUrls } = require('./http');
const { paths, versionDir, isSafeId } = require('./paths');
const { readJsonSync, exists } = require('./fsutil');
const { createLogger } = require('./log');

const log = createLogger('mojang');

const OFFICIAL_MANIFEST = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
const MIRROR_MANIFEST = 'https://bmclapi2.bangbang93.com/mc/game/version_manifest_v2.json';

let manifestCache = { at: 0, data: null };

async function getVersionManifest(force = false) {
    if (!force && manifestCache.data && Date.now() - manifestCache.at < 10 * 60 * 1000) return manifestCache.data;
    const urls = orderUrls(OFFICIAL_MANIFEST, MIRROR_MANIFEST);
    const data = await fetchJson(urls[0], {
        urls,
        retries: 3,
        timeoutMs: 15000,
    });
    if (!data || !Array.isArray(data.versions)) throw new Error('版本清单格式异常');
    manifestCache = { at: Date.now(), data };
    return data;
}

function findManifestVersion(manifest, id) {
    return (manifest.versions || []).find((v) => v.id === id) || null;
}

/** 获取某个版本（远程）的 JSON，返回 { json, url } */
async function fetchVersionJson(id) {
    const manifest = await getVersionManifest().catch(() => null);
    const entry = manifest ? findManifestVersion(manifest, id) : null;
    const urls = versionJsonUrls(id, entry?.url || null);
    if (!urls.length) throw new Error('找不到版本元数据: ' + id);
    return fetchJson(urls[0], { urls, retries: 2, timeoutMs: 20000 });
}

function localVersionJson(id) {
    if (!isSafeId(id)) return null;
    const file = path.join(versionDir(id), id + '.json');
    if (!exists(file)) return null;
    const json = readJsonSync(file);
    if (!json) return null;
    return json;
}

/** 已安装的版本 JSON（如未安装则返回 null） */
function getInstalledVersionJson(id) {
    return localVersionJson(id);
}

/**
 * 合并继承版本（vanilla inheritsFrom、Fabric/Forge/NeoForge profile 的 inheritsFrom）
 * libraries 子在前以让加载器覆盖原版库，arguments 父在前，标量子覆盖。
 */
function mergeVersionJson(child, parent) {
    const out = { ...parent, ...child };
    delete out.inheritsFrom;
    out.libraries = [...(child.libraries || []), ...(parent.libraries || [])];
    if (parent.arguments || child.arguments) {
        const p = parent.arguments || {};
        const c = child.arguments || {};
        out.arguments = {
            game: [...(p.game || []), ...(c.game || [])],
            jvm: [...(p.jvm || []), ...(c.jvm || [])],
        };
    }
    if (parent.minecraftArguments && !child.minecraftArguments) {
        out.minecraftArguments = parent.minecraftArguments;
    } else if (child.minecraftArguments) {
        out.minecraftArguments = child.minecraftArguments;
    }
    if (!child.assetIndex && parent.assetIndex) out.assetIndex = parent.assetIndex;
    if (!child.downloads && parent.downloads) out.downloads = parent.downloads;
    if (!child.javaVersion && parent.javaVersion) out.javaVersion = parent.javaVersion;
    if (!child.mainClass && parent.mainClass) out.mainClass = parent.mainClass;
    if (!child.type && parent.type) out.type = parent.type;
    if (!child.releaseTime && parent.releaseTime) out.releaseTime = parent.releaseTime;
    if (!child.assets && parent.assets) out.assets = parent.assets;
    if (!child.logging && parent.logging) out.logging = parent.logging;
    // 客户端 jar：优先保留含 client 下载的根版本 jar（兼容 3 层及以上继承链）
    const childHasClient = !!child.downloads?.client?.url;
    const parentHasClient = !!parent.downloads?.client?.url;
    if (childHasClient) out.jar = child.jar || child.id;
    else if (parentHasClient) out.jar = parent.jar || parent.id;
    else if (child.jar) out.jar = child.jar;
    else if (parent.jar) out.jar = parent.jar;
    else if (!parent.inheritsFrom) out.jar = parent.id || child.id;
    else delete out.jar;
    out.minecraftVersion = child.minecraftVersion || parent.minecraftVersion
        || (/^\d/.test(parent.id || '') ? String(parent.id).split(/[-_ ]/)[0] : '');
    out.id = child.id || parent.id;
    return out;
}

/**
 * 递归解析版本 JSON（自动向上查找本地 & 远程的父版本）
 * 返回 { json, chain: [raw...], chainIds: [id...] }
 */
async function resolveVersionJson(id) {
    const rawChain = [];
    const chainIds = [];
    const seen = new Set([id]);
    let current = localVersionJson(id);
    if (!current) current = await fetchVersionJson(id);
    rawChain.push(current);
    chainIds.push(current.id || id);
    let merged = current;
    let parentId = current.inheritsFrom;
    while (parentId && !seen.has(parentId)) {
        if (!isSafeId(parentId)) throw new Error('非法的父版本 ID: ' + parentId);
        seen.add(parentId);
        let parent = localVersionJson(parentId);
        if (!parent) parent = await fetchVersionJson(parentId);
        if (!parent) break;
        rawChain.push(parent);
        chainIds.push(parentId);
        merged = mergeVersionJson(merged, parent);
        parentId = parent.inheritsFrom;
    }
    merged.id = id;
    return { json: merged, chain: rawChain, chainIds, raw: current };
}

/** 解析依赖库坐标  net.fabricmc:fabric-loader:0.16.5[:classifier][@ext] */
function mavenToPath(name, ext = 'jar') {
    const [coord, explicitExt] = String(name).split('@');
    const finalExt = explicitExt || ext;
    const parts = coord.split(':');
    if (parts.length < 3) return null;
    const [group, artifact, version] = parts;
    const classifier = parts[3] ? '-' + parts[3] : '';
    return `${group.replace(/\./g, '/')}/${artifact}/${version}/${artifact}-${version}${classifier}.${finalExt}`;
}

/** 提取 Maven 去重键 group:artifact[:classifier]（忽略 version） */
function mavenArtifactKey(name) {
    if (!name) return null;
    const [coord] = String(name).split('@');
    const parts = coord.split(':');
    if (parts.length < 3) return null;
    return `${parts[0]}:${parts[1]}${parts[3] ? ':' + parts[3] : ''}`;
}

function getLibraryArtifact(lib) {
    if (lib.downloads) {
        if (!lib.downloads.artifact) return null; // 仅含 classifiers 的原生库，无主 JAR
        const a = lib.downloads.artifact;
        return { path: a.path || mavenToPath(lib.name), url: a.url || '', size: a.size || 0, sha1: a.sha1 || null };
    }
    if (lib.name && lib.url) {
        const p = mavenToPath(lib.name);
        if (!p) return null;
        const base = lib.url.endsWith('/') ? lib.url : lib.url + '/';
        return { path: p, url: base + p, size: 0, sha1: null };
    }
    if (lib.name) {
        const p = mavenToPath(lib.name);
        if (!p) return null;
        return { path: p, url: `https://libraries.minecraft.net/${p}`, size: 0, sha1: null };
    }
    return null;
}

/** 规则判定（os.name / os.arch / features） */
function evaluateRules(rules, features = {}) {
    if (!rules || !rules.length) return true;
    let allowed = false;
    for (const rule of rules) {
        if (!ruleMatches(rule, features)) continue;
        allowed = rule.action === 'allow';
    }
    return allowed;
}

function normalizeArch(arch) {
    const a = String(arch || '').toLowerCase();
    if (a === 'x64' || a === 'amd64' || a === 'x86_64') return 'x86_64';
    if (a === 'ia32' || a === 'x86' || a === 'i386' || a === 'i686') return 'x86';
    if (a === 'arm64' || a === 'aarch64') return 'arm64';
    return a;
}

function ruleMatches(rule, features) {
    if (rule.os) {
        const name = { win32: 'windows', darwin: 'osx' }[process.platform] || process.platform;
        const arch = normalizeArch(process.arch);
        if (rule.os.name && rule.os.name !== name) return false;
        if (rule.os.arch && normalizeArch(rule.os.arch) !== arch) return false;
        if (rule.os.version) {
            try { if (!new RegExp(rule.os.version).test(os.release())) return false; } catch { /* ignore */ }
        }
    }
    if (rule.features) {
        for (const [k, v] of Object.entries(rule.features)) {
            const actual = !!features[k];
            if (actual !== !!v) return false;
        }
    }
    return true;
}

/**
 * 解析依赖库列表 → classpath + natives，并生成下载计划。
 * 调用方应保证 libraries 按子（加载器）在前、父（原版）在后排序，以便按 Maven 坐标去重。
 */
function resolveLibraries(libraries, env = {}) {
    const features = env.features || {};
    const classpath = [];
    const natives = [];
    const downloads = [];
    const seenPaths = new Set();
    const seenArtifacts = new Set();
    const seenNatives = new Set();
    for (const lib of libraries) {
        if (!evaluateRules(lib.rules, features)) continue;
        // 带 natives 的老式库：仅提取匹配当前平台的 classifier
        if (lib.natives) {
            const map = lib.natives;
            const osKey = { win32: 'windows', darwin: 'osx' }[process.platform] || process.platform;
            let classifier = map[osKey];
            if (classifier) {
                classifier = classifier.replace('${arch}', process.arch === 'ia32' ? '32' : '64');
                const dl = lib.downloads?.classifiers?.[classifier];
                let nat = null;
                if (dl && dl.path) {
                    nat = { path: dl.path, url: dl.url || '', size: dl.size || 0, sha1: dl.sha1 || null, extract: lib.extract || null };
                } else if (lib.name) {
                    const p = mavenToPath(lib.name, 'jar')?.replace(/\.jar$/, `-${classifier}.jar`);
                    const base = lib.url || 'https://libraries.minecraft.net/';
                    if (p) nat = { path: p, url: base.endsWith('/') ? base + p : base + '/' + p, size: 0, sha1: null, extract: lib.extract || null };
                }
                if (nat && !seenNatives.has(nat.path)) {
                    seenNatives.add(nat.path);
                    natives.push(nat);
                }
            }
        }
        const art = getLibraryArtifact(lib);
        if (art && art.path) {
            const artKey = mavenArtifactKey(lib.name);
            if (artKey && seenArtifacts.has(artKey)) continue;
            if (seenPaths.has(art.path)) continue;
            if (artKey) seenArtifacts.add(artKey);
            seenPaths.add(art.path);
            if (art.url) downloads.push(art);
            classpath.push(art.path);
        } else if (lib.name && !lib.natives && !lib.downloads) {
            log.debug('无法解析依赖库 ' + lib.name);
        }
    }
    return { classpath, natives, downloads };
}

function assetObjectPath(hash) {
    return `${hash.slice(0, 2)}/${hash}`;
}

function assetUrl(hash) {
    return `https://resources.download.minecraft.net/${assetObjectPath(hash)}`;
}

function inferMcVersion(json) {
    if (json.minecraftVersion) return json.minecraftVersion;
    if (json.jar && /^\d+\.\d+/.test(json.jar)) return String(json.jar).split(/[-_ ]/)[0];
    const id = String(json.id || '');
    if (/^\d+\.\d+/.test(id)) return id.split(/[-_ ]/)[0];
    const tail = id.match(/(\d+\.\d+(?:\.\d+)?)$/);
    return tail ? tail[1] : '';
}

/** 版本描述（用于界面显示） */
function describeVersion(json) {
    const libs = json.libraries || [];
    const has = (kw) => libs.some((l) => String(l.name || '').includes(kw));
    let loader = 'vanilla';
    if (has('fabric-loader')) loader = 'fabric';
    else if (has('quilt-loader')) loader = 'quilt';
    else if (has('neoforge')) loader = 'neoforge';
    else if (has('forge') || has('minecraftforge')) loader = 'forge';
    else if (has('optifine')) loader = 'optifine';
    return {
        id: json.id,
        type: json.type || 'release',
        releaseTime: json.releaseTime || null,
        time: json.time || null,
        javaVersion: json.javaVersion?.majorVersion || 8,
        mainClass: json.mainClass || '',
        assets: json.assets || 'legacy',
        loader,
        loaderVersion: json.loaderVersion || '',
        minecraftVersion: inferMcVersion(json),
    };
}

module.exports = {
    getVersionManifest, findManifestVersion, fetchVersionJson, resolveVersionJson,
    mergeVersionJson, mavenToPath, mavenArtifactKey, getLibraryArtifact, evaluateRules, resolveLibraries,
    assetObjectPath, assetUrl, describeVersion, localVersionJson, getInstalledVersionJson,
    OFFICIAL_MANIFEST, MIRROR_MANIFEST, candidates,
};
