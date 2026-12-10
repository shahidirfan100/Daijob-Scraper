import { Actor, log } from 'apify';
import { load } from 'cheerio';
import { Impit } from 'impit';

const DATASET_PUSH_BATCH_SIZE = 10;
const REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_FEED_URL = 'https://www.daijob.com/en/jobs/feed/0/feed.atom';
const FEED_URL_PATTERN = /\/jobs\/feed\/\d+\/feed\.atom$/i;

function normalizeNumber(value, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    return Math.max(min, Math.min(max, Math.floor(numeric)));
}

function cleanText(value) {
    if (value === null || value === undefined) return null;
    const text = String(value).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    return text || null;
}

function cleanObject(value) {
    if (Array.isArray(value)) {
        const cleaned = value
            .map((item) => cleanObject(item))
            .filter((item) => item !== undefined);
        return cleaned.length ? cleaned : undefined;
    }

    if (value && typeof value === 'object') {
        const out = {};
        for (const [key, nestedValue] of Object.entries(value)) {
            const cleaned = cleanObject(nestedValue);
            if (cleaned !== undefined) out[key] = cleaned;
        }
        return Object.keys(out).length ? out : undefined;
    }

    if (typeof value === 'string') {
        const text = cleanText(value);
        return text === null ? undefined : text;
    }

    if (value === null || value === undefined) return undefined;
    return value;
}

function toAbsoluteUrl(baseUrl, href) {
    const value = cleanText(href);
    if (!value) return null;

    try {
        return new URL(value, baseUrl).href;
    } catch {
        return null;
    }
}

function normalizeSectionHtml(html, baseUrl) {
    const value = cleanText(html);
    if (!value) return null;

    const $ = load(`<div id="root">${html}</div>`);
    const root = $('#root');
    root.find('script, style, noscript, iframe, svg, form').remove();

    root.find('*').each((_, element) => {
        const tagName = element.tagName?.toLowerCase();
        if (!tagName) return;

        if (!['p', 'br', 'strong', 'b', 'em', 'i', 'ul', 'ol', 'li', 'a'].includes(tagName)) {
            $(element).replaceWith($(element).html() || $(element).text());
            return;
        }

        if (tagName === 'a') {
            const resolvedHref = toAbsoluteUrl(baseUrl, $(element).attr('href'));
            if (resolvedHref) {
                $(element).attr('href', resolvedHref);
            } else {
                $(element).removeAttr('href');
            }
        }

        for (const attr of Object.keys(element.attribs || {})) {
            if (!(tagName === 'a' && attr === 'href')) {
                $(element).removeAttr(attr);
            }
        }
    });

    return cleanText(root.html() || null) || null;
}

function resolveFeedUrl(startUrl) {
    const provided = cleanText(startUrl);
    if (!provided) return DEFAULT_FEED_URL;

    let parsed;
    try {
        parsed = new URL(provided);
    } catch {
        throw new Error(`Invalid start URL: ${provided}`);
    }

    if (!/^https?:$/.test(parsed.protocol) || parsed.hostname !== 'www.daijob.com') {
        throw new Error('Only Daijob Atom feed URLs are supported, for example https://www.daijob.com/en/jobs/feed/0/feed.atom');
    }

    if (!FEED_URL_PATTERN.test(parsed.pathname)) {
        throw new Error('Only Daijob Atom feed URLs are supported, for example https://www.daijob.com/en/jobs/feed/0/feed.atom');
    }

    if (parsed.search) {
        throw new Error('The Daijob feed does not support keyword or location filters. Remove the query string, for example https://www.daijob.com/en/jobs/feed/0/feed.atom');
    }

    return parsed.href;
}

function createClient(proxyUrl) {
    return new Impit({
        browser: 'chrome',
        timeout: REQUEST_TIMEOUT_MS,
        ...(proxyUrl && { proxyUrl }),
    });
}

const directClient = createClient();
const proxyClients = new Map();

function getClient(proxyUrl) {
    if (!proxyUrl) return directClient;

    let client = proxyClients.get(proxyUrl);
    if (!client) {
        client = createClient(proxyUrl);
        proxyClients.set(proxyUrl, client);
    }
    return client;
}

async function requestFeed(url, proxyConfiguration) {
    const requestOnce = async (proxyUrl) => {
        const response = await getClient(proxyUrl).fetch(url, {
            timeout: REQUEST_TIMEOUT_MS,
            redirect: 'follow',
        });
        const body = await response.text();

        if (/gokuProps|awsWaf/i.test(body)) {
            throw new Error('Daijob returned an anti-bot challenge (CAPTCHA). Wait a few minutes and retry.');
        }

        if (response.status >= 400) {
            throw new Error(`HTTP ${response.status}`);
        }

        if (!/^\s*<\?xml|<feed[\s>]/i.test(body)) {
            throw new Error('Unexpected non-feed response');
        }

        return body;
    };

    // Preserve the previous client's single retry before the actor's own proxy fallback.
    const requestWithRetry = async (proxyUrl) => {
        try {
            return await requestOnce(proxyUrl);
        } catch {
            return requestOnce(proxyUrl);
        }
    };

    try {
        return await requestWithRetry();
    } catch (error) {
        if (!proxyConfiguration) throw error;
        const proxyUrl = await proxyConfiguration.newUrl();
        return requestWithRetry(proxyUrl);
    }
}

function parseFeedEntries(feedXml, feedUrl, locale) {
    const $ = load(feedXml, { xmlMode: true });
    const records = [];
    const seen = new Set();

    $('entry').each((_, entry) => {
        const $entry = $(entry);
        const entryUrl = cleanText($entry.find('link').first().attr('href'));
        const jobId = entryUrl?.match(/\/jobs\/detail\/(\d+)/i)?.[1] || null;
        if (!entryUrl || !jobId || seen.has(jobId)) return;
        seen.add(jobId);

        const rawTitle = cleanText($entry.find('title').first().text());
        const separatorIndex = rawTitle ? rawTitle.indexOf(' - ') : -1;
        const company = separatorIndex > 0 ? cleanText(rawTitle.slice(0, separatorIndex)) : null;
        const title = separatorIndex > 0 ? cleanText(rawTitle.slice(separatorIndex + 3)) : rawTitle;

        records.push(cleanObject({
            job_id: jobId,
            atom_id: cleanText($entry.find('id').first().text()),
            source: 'atom-feed',
            locale,
            url: entryUrl,
            feed_url: feedUrl,
            title,
            company,
            feed_title_raw: rawTitle,
            updated_at: cleanText($entry.find('updated').first().text()),
            description_text: cleanText($entry.find('summary').text()),
            description_html: normalizeSectionHtml($entry.find('summary').html(), entryUrl),
        }));
    });

    return records;
}

async function pushRecordsInBatches(records) {
    let saved = 0;
    const totalBatches = Math.ceil(records.length / DATASET_PUSH_BATCH_SIZE);

    for (let index = 0; index < records.length; index += DATASET_PUSH_BATCH_SIZE) {
        const batch = records.slice(index, index + DATASET_PUSH_BATCH_SIZE);
        await Actor.pushData(batch);
        saved += batch.length;

        log.info('Saved batch', {
            batch: Math.floor(index / DATASET_PUSH_BATCH_SIZE) + 1,
            total_batches: totalBatches,
            batch_size: batch.length,
            saved_total: saved,
        });
    }
}

await Actor.init();

let exitCode = 0;

try {
    const input = (await Actor.getInput()) || {};
    const feedUrl = resolveFeedUrl(input.startUrl);
    const resultsWanted = input.results_wanted === undefined
        || input.results_wanted === null
        || input.results_wanted === ''
        ? Infinity
        : normalizeNumber(input.results_wanted, Infinity, { min: 1 });
    const locale = /\/en\//i.test(new URL(feedUrl).pathname) ? 'en' : 'ja';

    const hasProxyConfig =
        !!input.proxyConfiguration
        && typeof input.proxyConfiguration === 'object'
        && Object.keys(input.proxyConfiguration).length > 0;

    const proxyConfiguration = hasProxyConfig
        ? await Actor.createProxyConfiguration(input.proxyConfiguration)
        : undefined;

    log.info('Starting Daijob feed extraction', {
        feed_url: feedUrl,
        results_wanted: Number.isFinite(resultsWanted) ? resultsWanted : 'all',
    });

    const feedXml = await requestFeed(feedUrl, proxyConfiguration);
    const records = parseFeedEntries(feedXml, feedUrl, locale).slice(0, resultsWanted);

    if (!records.length) {
        throw new Error('The feed returned no jobs. Use a feed URL that contains entries, such as https://www.daijob.com/en/jobs/feed/0/feed.atom.');
    }

    await pushRecordsInBatches(records);

    log.info('Run finished', {
        saved: records.length,
        requested: Number.isFinite(resultsWanted) ? resultsWanted : 'all',
        feed_url: feedUrl,
    });
} catch (error) {
    log.exception(error, 'Daijob run failed');
    exitCode = 1;
}

await Actor.exit({ exitCode });
