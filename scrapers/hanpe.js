import * as cheerio from 'cheerio';
import { removeReviewUrls } from '../scripts/review-text.js';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '..', 'data');
const OUTPUT_FILE = path.join(DATA_DIR, 'steamapp.json');

const API_URL = 'https://hanpe.net/api/hanguls';
const VERSION_FILE = path.join(DATA_DIR, 'version.json');

async function readSnapshot(file) {
    try {
        return JSON.parse(await fs.readFile(file, 'utf-8'));
    } catch (err) {
        if (err.code === 'ENOENT' || err instanceof SyntaxError) return null;
        throw err;
    }
}

export function removeUrls(text) {
    if (!text) return '';
    const html = text.replace(/<\/?([a-z][\w-]*)\b[^>]*>/gi, (tag, name) => {
        if (/^(a|br|p|div|li|ul|ol|span|b|strong|i|em|script|style)$/i.test(name)) return tag;
        return tag.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    });
    const $ = cheerio.load(html, null, false);
    $('br').replaceWith('\n');
    $('p, div, li').append('\n');
    $('script, style').remove();
    return removeReviewUrls($.root().text()).replace(/\s+/g, ' ').trim();
}

export function convertEntry(entry) {
    const appId = String(entry.appid);
    const patches = entry.patches || [];

    const hasOfficial = patches.some(p => p.support === 'official');
    const patchType = hasOfficial ? 'official' : 'user';

    const patchLinks = [];
    const patchDescriptions = [];

    const extraComments = [];
    for (const patch of patches) {
        const comment = removeUrls(patch.comment) || '';
        if (patch.url) {
            // 원본 URL의 MD5 해시값 8자리를 생성하여 고유 식별자로 사용
            const urlHash = crypto.createHash('md5').update(patch.url).digest('hex').substring(0, 8);
            patchLinks.push(urlHash);
            patchDescriptions.push(comment || '제작자 : 정보없음');
        } else if (comment) {
            extraComments.push(comment);
        }
    }
    // URL 없는 comment를 기존 description에 합침
    if (extraComments.length > 0) {
        if (patchDescriptions.length > 0) {
            patchDescriptions[0] = [patchDescriptions[0], ...extraComments].filter(Boolean).join(' // ');
        } else {
            // 패치 링크 없이 comment만 있는 경우 extra_descriptions로 저장
            patchDescriptions.push(extraComments.join(' // '));
        }
    }

    return {
        app_id: appId,
        game_title: entry.name || '',
        steam_link: `https://store.steampowered.com/app/${appId}`,
        source_site_url: entry.url || '',
        patch_type: patchType,
        patch_links: patchLinks,
        patch_descriptions: patchDescriptions
    };
}

export async function main() {
    console.log('Fetching hanpe.net API...');

    await fs.mkdir(DATA_DIR, { recursive: true });

    const version = await readSnapshot(VERSION_FILE) ?? {};
    const storedLastModified = version.hanpe_last_modified;

    const response = await fetch(API_URL, {
        signal: AbortSignal.timeout(25000),
        headers: {
            'User-Agent': 'KOSTEAM/1.0 (+https://github.com/snowyegret23/KOSTEAM)'
        }
    });

    if (!response.ok) {
        throw new Error(`API request failed: ${response.status}`);
    }

    const json = await response.json();
    const lastModified = json.last_modified;
    const results = json.results;
    if (!Array.isArray(results) || results.length === 0 ||
        typeof lastModified !== 'string' || !lastModified) {
        throw new Error('Invalid or empty hanpe API response');
    }

    console.log(`API last_modified: ${lastModified}`);
    console.log(`Stored last_modified: ${storedLastModified || '(none)'}`);

    const appIds = new Set();
    for (const [index, entry] of results.entries()) {
        const id = typeof entry?.appid === 'number' ? String(entry.appid) : entry?.appid;
        if (typeof id !== 'string' || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)) || appIds.has(id) ||
            !Array.isArray(entry.patches) || !entry.patches.length ||
            entry.patches.some(p => p?.support !== 'official' && p?.support !== 'user')) {
            throw new Error(`Invalid or duplicate hanpe entry at index ${index}`);
        }
        appIds.add(id);
    }

    if (storedLastModified === lastModified) {
        const cached = await readSnapshot(OUTPUT_FILE);
        const cachedIds = new Set(Array.isArray(cached) ? cached.map(row => row?.app_id) : []);
        if (cached?.length === appIds.size && appIds.isSubsetOf(cachedIds)) {
            console.log('No changes detected, skipping update.');
            return;
        }
    }

    console.log(`Received ${results.length} entries`);

    const data = results.map(convertEntry)
        .sort((a, b) => Number(a.app_id) - Number(b.app_id));

    await fs.writeFile(OUTPUT_FILE, JSON.stringify(data, null, 2), 'utf-8');

    version.hanpe_last_modified = lastModified;
    await fs.writeFile(VERSION_FILE, JSON.stringify(version, null, 2), 'utf-8');

    console.log(`Saved ${data.length} games to ${OUTPUT_FILE}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(err => { console.error(err); process.exitCode = 1; });
}
