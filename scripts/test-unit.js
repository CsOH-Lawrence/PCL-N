'use strict';
/**
 * 离线核心单元测试（无网络依赖，使用 Node 20+ 内置 node:test）：
 *   node --test scripts/test-unit.js
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pcln-unit-'));
const dataDir = path.join(tmpRoot, 'data');
const gameDir = path.join(tmpRoot, 'game');

const { initPaths, paths, versionDir, safeFileName, isSafeId, assertSafeId, assertWithin } = require('../src/core/paths');
initPaths({ dataDir, gameDir });

const config = require('../src/core/config');
const fsutil = require('../src/core/fsutil');
const http = require('../src/core/http');
const mojang = require('../src/core/mojang');
const loaders = require('../src/core/loaders');
const java = require('../src/core/java');
const launch = require('../src/core/launch');
const auth = require('../src/core/auth');
const versions = require('../src/core/versions');
const crash = require('../src/core/crash');
const zip = require('../src/core/zip');
const { tasks } = require('../src/core/tasks');

/** 构造最小合法 ZIP Buffer（store 或 deflate），便于离线测试 zip.js */
function buildZip(entries) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const item of entries) {
        const nameBuf = Buffer.from(item.name, 'utf8');
        const raw = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data || '', 'utf8');
        const method = item.deflate ? 8 : 0;
        const comp = method === 8 ? zlib.deflateRawSync(raw) : raw;
        const crc = typeof zlib.crc32 === 'function' ? (zlib.crc32(raw) >>> 0) : 0;

        const loc = Buffer.alloc(30);
        loc.writeUInt32LE(0x04034b50, 0);
        loc.writeUInt16LE(20, 4);
        loc.writeUInt16LE(0x0800, 6);
        loc.writeUInt16LE(method, 8);
        loc.writeUInt32LE(crc, 14);
        loc.writeUInt32LE(comp.length, 18);
        loc.writeUInt32LE(raw.length, 22);
        loc.writeUInt16LE(nameBuf.length, 26);
        locals.push(loc, nameBuf, comp);

        const cen = Buffer.alloc(46);
        cen.writeUInt32LE(0x02014b50, 0);
        cen.writeUInt16LE(0x0314, 4); // Unix
        cen.writeUInt16LE(20, 6);
        cen.writeUInt16LE(0x0800, 8);
        cen.writeUInt16LE(method, 10);
        cen.writeUInt32LE(crc, 16);
        cen.writeUInt32LE(comp.length, 20);
        cen.writeUInt32LE(raw.length, 24);
        cen.writeUInt16LE(nameBuf.length, 28);
        cen.writeUInt32LE(((item.mode || 0o644) << 16) >>> 0, 38);
        cen.writeUInt32LE(offset, 42);
        centrals.push(cen, nameBuf);

        offset += loc.length + nameBuf.length + comp.length;
    }
    const cdBuf = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cdBuf, eocd]);
}

after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('paths & security guards', () => {
    it('rejects path traversal and unsafe IDs', () => {
        assert.equal(isSafeId('../evil'), false);
        assert.equal(isSafeId('..'), false);
        assert.equal(isSafeId('a/b'), false);
        assert.equal(isSafeId('a\\b'), false);
        assert.equal(isSafeId('1.21.1'), true);
        assert.throws(() => versionDir('../outside'));
        assert.throws(() => assertSafeId('..', 'ID'));
    });

    it('assertWithin enforces directory boundary', () => {
        const base = path.join(tmpRoot, 'safe-root');
        assert.equal(assertWithin(base, path.join(base, 'a', 'b.txt')), path.resolve(base, 'a', 'b.txt'));
        assert.throws(() => assertWithin(base, base)); // allowEqual default false
        assert.equal(assertWithin(base, base, '目录', true), path.resolve(base));
        assert.throws(() => assertWithin(base, path.join(base, '..', 'escape.txt')));
    });

    it('safeFileName sanitizes reserved names and dots', () => {
        assert.notEqual(safeFileName('CON').toUpperCase(), 'CON');
        assert.equal(safeFileName('..', 'fb'), 'fb');
        assert.equal(safeFileName('my..mod.jar'), 'my..mod.jar');
    });
});

describe('config & fsutil', () => {
    it('blocks prototype pollution in config.set', () => {
        config.load();
        config.set(JSON.parse('{"__proto__":{"polluted":true},"ui":{"backgroundOpacity":85}}'));
        assert.equal(({}).polluted, undefined);
    });

    it('auto-repairs historical backgroundOpacity > 1 on load', () => {
        config.set({ ui: { backgroundOpacity: 85 } });
        const loaded = config.load();
        assert.equal(loaded.ui.backgroundOpacity, 0.85);
    });

    it('readJson respects explicit null fallback', async () => {
        const missing = path.join(tmpRoot, 'does-not-exist.json');
        const res = await fsutil.readJson(missing, null);
        assert.equal(res, null);
        assert.equal(fsutil.parseSize(-50), '0 B');
    });
});

describe('mojang version merging & library resolution', () => {
    it('places child/loader libraries before parent and deduplicates by group:artifact', () => {
        const parent = {
            id: '1.21.1',
            downloads: { client: { url: 'https://example.com/client.jar' } },
            libraries: [
                { name: 'org.ow2.asm:asm:9.6' },
                { name: 'com.google.guava:guava:32.1.2-jre' },
                // native-only library (no downloads.artifact)
                {
                    name: 'org.lwjgl:lwjgl-platform:2.9.4',
                    natives: { windows: 'natives-windows', linux: 'natives-linux', osx: 'natives-osx' },
                    downloads: { classifiers: { 'natives-windows': { path: 'org/lwjgl/lwjgl-platform/2.9.4/lwjgl-platform-2.9.4-natives-windows.jar', url: 'https://example.com/nat.jar' } } },
                },
            ],
        };
        const child = {
            id: 'fabric-loader-0.16.5-1.21.1',
            inheritsFrom: '1.21.1',
            libraries: [
                { name: 'org.ow2.asm:asm:9.7', url: 'https://maven.fabricmc.net/' },
                { name: 'net.fabricmc:fabric-loader:0.16.5', url: 'https://maven.fabricmc.net/' },
            ],
        };
        const merged = mojang.mergeVersionJson(child, parent);
        const resolved = mojang.resolveLibraries(merged.libraries);
        // asm 9.7 胜出，9.6 被去重，且无不存在的 lwjgl-platform.jar 404 下载
        assert.ok(resolved.classpath.includes('org/ow2/asm/asm/9.7/asm-9.7.jar'));
        assert.ok(!resolved.classpath.includes('org/ow2/asm/asm/9.6/asm-9.6.jar'));
        assert.ok(!resolved.downloads.some((d) => d.path.includes('lwjgl-platform-2.9.4.jar')));
        assert.equal(merged.jar, '1.21.1');
    });

    it('handles @ext suffix in mavenToPath and 3-level inheritance jar', () => {
        assert.equal(
            mojang.mavenToPath('de.oceanlabs.mcp:mcp_config:1.20.1:mappings@zip'),
            'de/oceanlabs/mcp/mcp_config/1.20.1/mcp_config-1.20.1-mappings.zip',
        );
        const vanilla = { id: '1.20.1', downloads: { client: { url: 'https://x/1.20.1.jar' } } };
        const forge = { id: '1.20.1-forge', inheritsFrom: '1.20.1' };
        const pack = { id: 'MyPack', inheritsFrom: '1.20.1-forge' };
        const m1 = mojang.mergeVersionJson(pack, forge);
        const m2 = mojang.mergeVersionJson(m1, vanilla);
        assert.equal(m2.jar, '1.20.1');
    });
});

describe('http mirror & sourceMode ordering', () => {
    it('respects sourceMode in orderUrls and mirrorUrl', () => {
        assert.equal(
            http.mirrorUrl('https://piston-data.mojang.com/v1/objects/abc/client.jar'),
            'https://bmclapi2.bangbang93.com/v1/objects/abc/client.jar',
        );
        http.setDownloadSource('official');
        assert.deepEqual(http.orderUrls('https://a.com/x', 'https://b.com/x'), ['https://a.com/x']);
        http.setDownloadSource('mirror');
        assert.deepEqual(http.orderUrls('https://a.com/x', 'https://b.com/x'), ['https://b.com/x', 'https://a.com/x']);
        http.setDownloadSource('auto');
        assert.deepEqual(http.orderUrls('https://a.com/x', 'https://b.com/x'), ['https://a.com/x', 'https://b.com/x']);
    });
});

describe('loaders, java, launch helpers', () => {
    it('compares MC versions numerically (1.20.10 > 1.20.5)', () => {
        assert.ok(loaders.compareMcVersion('1.20.10', '1.20.5') > 0);
        assert.equal(loaders.requiredJavaForMc('1.20.10'), 21);
        assert.equal(loaders.requiredJavaForMc('1.20.6'), 21);
        assert.equal(loaders.requiredJavaForMc('1.20.4'), 17);
        assert.equal(loaders.requiredJavaForMc('1.12.2'), 8);
    });

    it('parses Java output accurately and redacts accessToken in launch args', () => {
        const sample = `Property settings:\n    java.version = 21.0.4\n    os.arch = amd64\n    java.vendor = Eclipse Adoptium\n`;
        const parsed = java.parseJavaOutput(sample);
        assert.equal(parsed.major, 21);
        assert.equal(parsed.arch, 'amd64');

        assert.deepEqual(launch.splitArgs('-Dfoo="bar baz" --title "hello world"'), ['-Dfoo=bar baz', '--title', 'hello world']);
        const redacted = launch.redactArgs(['--username', 'Steve', '--accessToken', 'eyJhbGciOiJSUzI1NiJ9.secret', '--uuid', '123']);
        assert.equal(redacted[3], '***REDACTED***');
        assert.ok(!redacted.includes('eyJhbGciOiJSUzI1NiJ9.secret'));
    });
});

describe('auth & versions path confinement', () => {
    it('rejects overly long offline names and validates redirect URLs strictly', () => {
        assert.throws(() => auth.addOffline('A_Very_Long_Player_Name_123'));
        assert.equal(auth.isRedirect('https://login.live.com/oauth20_desktop.srf?code=abc'), true);
        assert.equal(auth.isRedirect('https://login.live.com.evil.com/oauth20_desktop.srf?code=abc'), false);
        assert.equal(auth.extractCode('https://login.live.com/oauth20_desktop.srf?code=xyz&state=s1', 's1'), 'xyz');
        assert.throws(() => auth.extractCode('https://login.live.com/oauth20_desktop.srf?code=xyz&state=wrong', 's1'));
    });

    it('blocks deleting arbitrary files via versions.deleteMod', async () => {
        const outside = path.join(tmpRoot, 'important.txt');
        fs.writeFileSync(outside, 'keep');
        await assert.rejects(() => versions.deleteMod(outside));
        assert.equal(fs.existsSync(outside), true);
    });
});

describe('zip security & onlyPrefix extraction', () => {
    it('blocks zip-slip and honors onlyPrefix', async () => {
        const zFile = path.join(tmpRoot, 'pack.zip');
        const buf = buildZip([
            { name: 'manifest.json', data: '{"ok":true}', deflate: true },
            { name: 'overrides/config/a.txt', data: 'hello', deflate: true },
            { name: 'overrides/../../escape.txt', data: 'evil' },
        ]);
        fs.writeFileSync(zFile, buf);
        const dest = path.join(tmpRoot, 'extracted');
        await zip.extractZip(zFile, dest, { prefix: 'overrides/', onlyPrefix: true });
        assert.equal(fs.existsSync(path.join(dest, 'config', 'a.txt')), true);
        assert.equal(fs.existsSync(path.join(dest, 'manifest.json')), false);
        assert.equal(fs.existsSync(path.join(tmpRoot, 'escape.txt')), false);
    });
});

describe('crash analyzer rules & gzip logs', () => {
    it('avoids false positives on Exit Code 0 and Java Virtual Machine', () => {
        const okLog = 'OpenJDK 64-Bit Server VM (Java Virtual Machine)\nExit Code: 0\n';
        const res = crash.analyzeText(okLog);
        assert.equal(res.causes.length, 0);
    });

    it('decompresses .gz crash logs properly', async () => {
        const gzFile = path.join(tmpRoot, 'latest.log.gz');
        fs.writeFileSync(gzFile, zlib.gzipSync(Buffer.from('java.lang.OutOfMemoryError: Java heap space\nExit Code: -1\n')));
        const res = await crash.analyzeFile(gzFile);
        assert.ok(res.causes.some((c) => c.id === 'oom'));
        assert.ok(res.causes.some((c) => c.id === 'exit-code'));
    });
});

describe('task manager', () => {
    it('reports 0% on failed task with total=0 and respects cancellable=false', () => {
        const t = tasks.create({ title: '测试任务', cancellable: false });
        assert.equal(tasks.cancel(t.id), false);
        tasks.finish(t, 'failed', new Error('boom'));
        assert.equal(t.toJSON().percent, 0);
        tasks.clearFinished();
    });
});

describe('renderer / preload / ipc contract integrity', () => {
    const srcRoot = path.resolve(__dirname, '../src');
    const ipcSrc = fs.readFileSync(path.join(srcRoot, 'main/ipc.js'), 'utf8');
    const preloadSrc = fs.readFileSync(path.join(srcRoot, 'preload/preload.js'), 'utf8');
    const rendererFiles = ['index.html', 'js/core.js', 'js/app.js', 'js/accounts.js', 'js/home.js', 'js/download.js', 'js/settings.js', 'js/help.js']
        .map((f) => [f, fs.readFileSync(path.join(srcRoot, 'renderer', f), 'utf8')]);

    it('matches every preload invoke channel to an ipcMain handle', () => {
        const ipcChannels = new Set([...ipcSrc.matchAll(/handle\(\s*'([^']+)'/g)].map((m) => m[1]));
        const preloadInvokes = [...preloadSrc.matchAll(/invoke\(\s*'([^']+)'/g)].map((m) => m[1]);
        const missing = preloadInvokes.filter((c) => !ipcChannels.has(c));
        assert.deepEqual(missing, []);
    });

    it('matches every renderer api.* call to a preload export', () => {
        const preloadApis = new Set([...preloadSrc.matchAll(/^\s+([a-zA-Z0-9_]+)\s*:/gm)].map((m) => m[1]));
        const missing = [];
        for (const [f, src] of rendererFiles) {
            for (const m of src.matchAll(/\bapi\.([a-zA-Z0-9_]+)/g)) {
                if (!preloadApis.has(m[1])) missing.push(`${f}: api.${m[1]}`);
            }
        }
        assert.deepEqual(missing, []);
    });

    it('registers unique App.on handlers for every data-act attribute and has zero inline on*= handlers', () => {
        const seenActs = new Map();
        const duplicates = [];
        const usedActs = [];
        const inlineHandlers = [];
        for (const [f, src] of rendererFiles) {
            for (const m of src.matchAll(/App\.on\(\s*'([^']+)'/g)) {
                if (seenActs.has(m[1])) duplicates.push(`${m[1]} (${seenActs.get(m[1])} vs ${f})`);
                seenActs.set(m[1], f);
            }
            for (const m of src.matchAll(/data-act(?:-(?:change|enter))?="([^"]+)"/g)) {
                usedActs.push([f, m[1]]);
            }
            for (const m of src.matchAll(/\bon(?:error|click|load|change)="/gi)) {
                inlineHandlers.push(`${f}: ${m[0]}`);
            }
        }
        const missing = usedActs.filter(([, a]) => !seenActs.has(a));
        assert.deepEqual(duplicates, []);
        assert.deepEqual(missing, []);
        assert.deepEqual(inlineHandlers, []);
    });
});
