import { Actor, log } from 'apify';
import { load } from 'cheerio';
import { Impit } from 'impit';
import { chromium } from 'playwright-core';

const DEFAULT_RESULTS_WANTED = 40;
const DATASET_PUSH_BATCH_SIZE = 10;
const DETAIL_CONCURRENCY = 8;
const SEARCH_CONCURRENCY = 4;
const REQUEST_TIMEOUT_MS = 30_000;
const BROWSER_TIMEOUT_MS = 90_000;
const SESSION_STORE_NAME = 'daijob-session';
const SESSION_MAX_AGE_MS = 5 * 60 * 1000;
const DETAIL_STORE_NAME = 'daijob-details';
const DETAIL_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_SEARCH_URL = 'https://www.daijob.com/en/jobs/search_result';
const DEFAULT_BOOTSTRAP_URL = 'https://www.daijob.com/en/jobs/search?in_japan=true&pg=0';
const SEARCH_URL_PATTERN = /\/jobs\/search_result/i;
const DETAIL_URL_PATTERN = /\/jobs\/detail\/(\d+)/i;
const LOCATION_SELECT_URL = 'https://www.daijob.com/en/jobs/location_select';

class WafChallengeError extends Error {}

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

function uniqueStrings(values) {
    const seen = new Set();
    const out = [];

    for (const value of values || []) {
        const text = cleanText(value);
        if (!text) continue;

        const key = text.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(text);
    }

    return out;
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

function normalizeLabel(label) {
    const text = cleanText(label);
    if (!text) return null;

    return text
        .toLowerCase()
        .replace(/&/g, ' and ')
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '') || null;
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

function decodeHtmlEntities(value) {
    if (!value) return '';
    return String(value)
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/&#x2F;/gi, '/');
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

function deriveTitleFromPageTitle(pageTitle) {
    const value = cleanText(pageTitle);
    if (!value) return null;

    return cleanText(value.split(' : ')[0]) || value;
}

function joinCleanValues(values, separator = ' / ') {
    const uniqueValues = uniqueStrings(values);
    return uniqueValues.length ? uniqueValues.join(separator) : null;
}

function withPage(baseUrl, pageNumber) {
    const url = new URL(baseUrl);
    url.searchParams.set('page', String(pageNumber));
    return url.href;
}

function isWafChallenge(body) {
    return /gokuProps|awsWaf|Complete the security check|Human Verification/i.test(body);
}

function chromeExecutablePath() {
    if (process.env.APIFY_DEFAULT_BROWSER_PATH) return process.env.APIFY_DEFAULT_BROWSER_PATH;
    if (process.env.APIFY_CHROME_EXECUTABLE_PATH) return process.env.APIFY_CHROME_EXECUTABLE_PATH;
    if (process.platform === 'win32') return 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    return '/usr/bin/google-chrome';
}

function parseProxy(proxyUrl) {
    const url = new URL(proxyUrl);
    return {
        server: `${url.protocol}//${url.host}`,
        ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
        ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    };
}

function createClient(proxyUrl) {
    return new Impit({
        browser: 'chrome',
        timeout: REQUEST_TIMEOUT_MS,
        ...(proxyUrl && { proxyUrl }),
    });
}

function parseOptions($, selector) {
    return $(selector).toArray()
        .map((element) => ({
            value: cleanText($(element).attr('value')),
            label: cleanText($(element).text()),
        }))
        .filter((option) => option.value && option.value !== '0' && option.label);
}

function matchOption(options, target) {
    const normalized = target.toLowerCase();
    return options.find((option) => option.label.toLowerCase() === normalized)
        || options.find((option) => option.label.toLowerCase().includes(normalized))
        || null;
}

let impitClient;
let wafSession;
let bootstrapUrl;
let runProxyUrl;
let refreshPromise;
let detailStore;

async function acquireSession(url, proxyUrl) {
    const browser = await chromium.launch({
        executablePath: chromeExecutablePath(),
        headless: false,
        args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
        ...(proxyUrl ? { proxy: parseProxy(proxyUrl) } : {}),
    });

    try {
        const context = await browser.newContext({
            locale: 'en-US',
            viewport: { width: 1366, height: 900 },
        });
        const page = await context.newPage();
        try {
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: BROWSER_TIMEOUT_MS });
        } catch (error) {
            if (!/ERR_NETWORK_CHANGED|ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|Timeout/i.test(error.message)) {
                throw error;
            }
            await sleep(2000);
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: BROWSER_TIMEOUT_MS });
        }

        try {
            await page.waitForFunction(
                () => !!document.querySelector('article.job-card, .job-detail, .search-sidebar, .no-result'),
                null,
                { timeout: 60_000 },
            );
        } catch {
            // Fall through to the explicit challenge check below.
        }

        const html = await page.content();
        if (isWafChallenge(html)) {
            throw new Error('Daijob showed its human-verification page and it did not clear.');
        }

        const cookies = await context.cookies();
        if (!cookies.some((cookie) => cookie.name === 'aws-waf-token')) {
            throw new Error('Daijob did not issue an AWS WAF token to the browser.');
        }

        return {
            cookieHeader: cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; '),
            html,
        };
    } finally {
        await browser.close();
    }
}

async function loadCachedSession() {
    try {
        const store = await Actor.openKeyValueStore(SESSION_STORE_NAME);
        const cached = await store.getValue('session');
        if (cached?.cookieHeader && Date.now() - Number(cached.savedAt) < SESSION_MAX_AGE_MS) {
            return cached;
        }
    } catch (error) {
        log.warning(`Could not read the cached Daijob session: ${error.message}`);
    }
    return null;
}

async function saveSession(session) {
    try {
        const store = await Actor.openKeyValueStore(SESSION_STORE_NAME);
        await store.setValue('session', { cookieHeader: session.cookieHeader, savedAt: Date.now() });
    } catch (error) {
        log.warning(`Could not save the Daijob session: ${error.message}`);
    }
}

async function getSession(url, proxyUrl) {
    const cached = await loadCachedSession();
    if (cached) {
        log.info('Using cached Daijob session');
        return { cookieHeader: cached.cookieHeader };
    }

    const session = await acquireSession(url, proxyUrl);
    await saveSession(session);
    return session;
}

async function refreshSession() {
    if (!refreshPromise) {
        refreshPromise = acquireSession(bootstrapUrl, runProxyUrl)
            .then(async (session) => {
                wafSession = session;
                await saveSession(session);
                log.info('Refreshed Daijob anti-bot session');
            })
            .finally(() => {
                refreshPromise = null;
            });
    }
    await refreshPromise;
}

function retryDelay(response, attempt) {
    const header = response.headers.get('retry-after');
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds > 0) {
        return Math.min(seconds * 1000, 10_000);
    }
    return Math.min(1000 * attempt, 5000) + Math.floor(Math.random() * 250);
}

function sleep(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

async function requestBody(url) {
    let wafRefreshed = false;

    for (let attempt = 1; attempt <= 3; attempt += 1) {
        let response;
        try {
            response = await impitClient.fetch(url, {
                headers: { cookie: wafSession.cookieHeader },
                timeout: REQUEST_TIMEOUT_MS,
                redirect: 'follow',
            });
        } catch (error) {
            if (attempt === 3) throw error;
            await sleep(500 * attempt + Math.floor(Math.random() * 250));
            continue;
        }

        const body = await response.text();

        if (isWafChallenge(body)) {
            if (wafRefreshed) throw new WafChallengeError('Daijob returned its human-verification page again.');
            await refreshSession();
            wafRefreshed = true;
            continue;
        }

        if (response.status === 429 || response.status >= 500) {
            if (attempt === 3) {
                throw new Error(`HTTP ${response.status} for ${url}`);
            }
            await sleep(retryDelay(response, attempt));
            continue;
        }

        if (response.status >= 400) {
            throw new Error(`HTTP ${response.status} for ${url}`);
        }

        return body;
    }

    throw new Error(`Request failed for ${url}`);
}

async function requestHtml(url) {
    const body = await requestBody(url);

    if (!/<html|<article|<body/i.test(body)) {
        throw new Error('Unexpected non-HTML response');
    }

    return body;
}

async function resolveLocation(name, baseHtml) {
    const target = cleanText(name);
    if (!target) return null;

    const $ = load(baseHtml);
    const areas = parseOptions($, 'select[name="aa"] option');
    const countries = parseOptions($, 'select[name="la"] option');
    const prefectures = parseOptions($, 'select[name="ac"] option');

    const area = matchOption(areas, target);
    if (area) return [area.value];

    const prefecture = matchOption(prefectures, target);
    if (prefecture) return ['230', '102', prefecture.value];

    const country = matchOption(countries, target);
    if (country) return ['230', country.value];

    for (const areaOption of areas) {
        if (areaOption.value === '230') continue;

        const html = await requestBody(
            `${LOCATION_SELECT_URL}?select_obj=1&language_code=en&parent_id=${areaOption.value}`,
        );
        const match = matchOption(parseOptions(load(html), 'option'), target);
        if (match) return [areaOption.value, match.value];
    }

    throw new Error(`Location "${target}" was not found in Daijob's location list. Use a name such as Tokyo, Japan, Singapore, or Europe.`);
}

function resolveStartPoint(startUrl) {
    const provided = cleanText(startUrl);
    if (!provided) {
        return { type: 'search', url: DEFAULT_SEARCH_URL, filtered: true };
    }

    let parsed;
    try {
        parsed = new URL(provided);
    } catch {
        throw new Error(`Invalid startUrl: ${provided}`);
    }

    if (parsed.hostname !== 'www.daijob.com' || !/^\/en\//.test(parsed.pathname)) {
        throw new Error('startUrl must be an English Daijob URL under https://www.daijob.com/en/.');
    }

    if (DETAIL_URL_PATTERN.test(parsed.pathname)) {
        return { type: 'detail', url: parsed.href };
    }

    if (SEARCH_URL_PATTERN.test(parsed.pathname)) {
        return { type: 'search', url: parsed.href, filtered: false };
    }

    throw new Error('startUrl must be a Daijob search result page (/en/jobs/search_result) or a job detail page (/en/jobs/detail/<id>).');
}

function buildSearchUrl(baseUrl, keyword, locationIds) {
    const url = new URL(baseUrl);
    const searchKeyword = cleanText(keyword);
    if (searchKeyword) url.searchParams.set('keywords', searchKeyword);
    for (const id of locationIds || []) {
        url.searchParams.append('working_a_locations[]', id);
    }
    return url.href;
}

function extractPaginationInfo(searchHtml) {
    const decoded = decodeHtmlEntities(searchHtml || '');
    const pageMatches = [...decoded.matchAll(/[?&]page=(\d+)/gi)]
        .map((match) => Number(match[1]))
        .filter((pageNumber) => Number.isFinite(pageNumber) && pageNumber > 0);

    return {
        maxPage: pageMatches.length ? Math.max(...pageMatches) : 1,
    };
}

function parseCard($, $card, target) {
    const meta = {};

    $card.find('dl dt').each((_, element) => {
        const label = normalizeLabel($(element).text());
        if (!label) return;
        meta[label] = cleanText($(element).next('dd').text());
    });

    return cleanObject({
        job_id: target.job_id,
        source: 'search-card',
        locale: 'en',
        url: target.url,
        search_url: target.search_url,
        title: target.preview_title,
        company: cleanText($card.find('.job-card__header-info a').first().text()),
        location: meta.location,
        salary: meta.salary,
        japanese_level: meta.japanese_level,
        description_text: meta.job_description,
    });
}

function extractDetailTargets(searchHtml, searchUrl) {
    const $ = load(searchHtml);
    const targets = new Map();

    $('article.job-card').each((_, element) => {
        const $card = $(element);
        const link = $card.find('h2.job-card__title a').first();
        const absoluteUrl = toAbsoluteUrl(searchUrl, link.attr('href'));
        const jobId = absoluteUrl?.match(DETAIL_URL_PATTERN)?.[1] || null;
        if (!absoluteUrl || !jobId || targets.has(jobId)) return;

        const target = {
            job_id: jobId,
            url: absoluteUrl,
            search_url: searchUrl,
            preview_title: cleanText(link.text()),
        };
        target.card = parseCard($, $card, target);
        targets.set(jobId, target);
    });

    return [...targets.values()];
}

function getSectionMap($, detailUrl) {
    const sections = {};

    $('.job-section').each((_, element) => {
        const label = normalizeLabel($(element).find('.job-section__label').first().text());
        if (!label) return;

        const body = $(element).find('.job-section__body').first();
        const links = uniqueStrings(body.find('a').map((__, link) => $(link).text()).get());
        const urls = uniqueStrings(body.find('a').map((__, link) => toAbsoluteUrl(detailUrl, $(link).attr('href'))).get());

        sections[label] = cleanObject({
            text: cleanText(body.text()),
            html: normalizeSectionHtml(body.html(), detailUrl),
            links,
            urls,
        });
    });

    return sections;
}

function getMetaMap($, detailUrl) {
    const meta = {};

    $('.job-detail__meta-row').each((_, element) => {
        const label = normalizeLabel($(element).find('dt').first().text());
        if (!label) return;

        const valueNode = $(element).find('dd').first();
        const links = uniqueStrings(valueNode.find('a').map((__, link) => $(link).text()).get());
        const urls = uniqueStrings(valueNode.find('a').map((__, link) => toAbsoluteUrl(detailUrl, $(link).attr('href'))).get());

        meta[label] = cleanObject({
            text: cleanText(valueNode.text()),
            links,
            urls,
        });
    });

    return meta;
}

function getSectionTexts(sections) {
    const texts = {};

    for (const [label, value] of Object.entries(sections)) {
        const text = cleanText(value?.text);
        if (text) texts[label] = text;
    }

    return texts;
}

function parseDetailPage(detailHtml, target) {
    const $ = load(detailHtml);
    const detailUrl = target.url;
    const canonicalUrl = toAbsoluteUrl(detailUrl, $('link[rel="canonical"]').attr('href')) || detailUrl;
    const jobId = canonicalUrl.match(DETAIL_URL_PATTERN)?.[1] || target.job_id || null;
    const pageTitle = cleanText($('title').text());
    const rawHeading = cleanText($('.job-detail__ttl').first().text())
        || cleanText($('h1').first().text());
    const title = rawHeading && !/^job details$/i.test(rawHeading)
        ? rawHeading
        : deriveTitleFromPageTitle(pageTitle)
            || target.preview_title
            || rawHeading
            || pageTitle;

    const meta = getMetaMap($, canonicalUrl);
    const sections = getSectionMap($, canonicalUrl);
    const sectionTexts = getSectionTexts(sections);
    const locationParts = meta.location?.links || [];
    const jobTypes = meta.job_type?.links || [];
    const industries = meta.industry?.links || (meta.industry?.text ? [meta.industry.text] : []);

    const applyUrl = toAbsoluteUrl(canonicalUrl, $('.job-detail__action-btn[title="Apply"]').attr('href'))
        || toAbsoluteUrl(canonicalUrl, $('a[href*="gotoapply"]').attr('href'));
    const likeUrl = toAbsoluteUrl(canonicalUrl, $('a[href*="gotofolder"]').attr('href'));

    return cleanObject({
        job_id: jobId,
        source: 'search-detail-html',
        locale: /\/en\//i.test(canonicalUrl) ? 'en' : 'ja',
        url: canonicalUrl,
        search_url: target.search_url,
        title,
        company: meta.company_name?.text,
        job_types: jobTypes,
        industry: joinCleanValues(industries, ' | ') || meta.industry?.text,
        location_path: locationParts,
        location: joinCleanValues(locationParts) || meta.location?.text,
        description_text: sectionTexts.job_description,
        description_html: sections.job_description?.html,
        company_info: sectionTexts.company_info,
        working_hours: sectionTexts.working_hours,
        job_requirements: sectionTexts.job_requirements,
        english_level: sectionTexts.english_level,
        japanese_level: sectionTexts.japanese_level,
        chinese_level: sectionTexts.chinese_level,
        salary: sectionTexts.salary,
        other_salary_description: sectionTexts.other_salary_description,
        holidays: sectionTexts.holidays,
        job_contract_period: sectionTexts.job_contract_period,
        nearest_station: sectionTexts.nearest_station,
        apply_url: applyUrl,
        like_url: likeUrl,
        detail_page_title: pageTitle,
    });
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

async function mapWithConcurrency(items, concurrency, mapper) {
    const results = new Array(items.length);
    let nextIndex = 0;

    const worker = async () => {
        while (true) {
            const currentIndex = nextIndex;
            nextIndex += 1;

            if (currentIndex >= items.length) return;
            results[currentIndex] = await mapper(items[currentIndex], currentIndex);
        }
    };

    await Promise.all(
        Array.from({ length: Math.min(concurrency, items.length) }, () => worker()),
    );

    return results.filter(Boolean);
}

async function collectSearchTargets(searchUrl, resultsWanted) {
    const targets = [];
    const seen = new Set();
    const initialUrl = new URL(searchUrl);
    const firstPage = normalizeNumber(initialUrl.searchParams.get('page'), 1, { min: 1, max: 9999 });
    let maxPage = firstPage;

    const addPage = (page, html) => {
        if (resultsWanted !== Infinity && targets.length >= resultsWanted) return;

        const pageUrl = withPage(searchUrl, page);
        const pageTargets = extractDetailTargets(html, pageUrl);
        let added = 0;

        for (const target of pageTargets) {
            if (seen.has(target.job_id)) continue;
            seen.add(target.job_id);
            targets.push(target);
            added += 1;
            if (resultsWanted !== Infinity && targets.length >= resultsWanted) break;
        }

        log.info('Search page', {
            page,
            found: pageTargets.length,
            added,
            total: targets.length,
        });
    };

    const firstHtml = await requestHtml(withPage(searchUrl, firstPage));
    maxPage = Math.max(maxPage, extractPaginationInfo(firstHtml).maxPage);
    addPage(firstPage, firstHtml);

    for (let start = firstPage + 1; start <= maxPage; start += SEARCH_CONCURRENCY) {
        if (resultsWanted !== Infinity && targets.length >= resultsWanted) break;

        const pageNumbers = [];
        for (let page = start; page < start + SEARCH_CONCURRENCY && page <= maxPage; page += 1) {
            pageNumbers.push(page);
        }

        const htmls = await Promise.all(
            pageNumbers.map((page) => requestHtml(withPage(searchUrl, page))),
        );

        for (let index = 0; index < htmls.length; index += 1) {
            if (resultsWanted !== Infinity && targets.length >= resultsWanted) break;
            addPage(pageNumbers[index], htmls[index]);
        }
    }

    return targets;
}

await Actor.init();

let exitCode = 0;

try {
    const input = (await Actor.getInput()) || {};
    const keyword = cleanText(input.keyword);
    const location = cleanText(input.location);
    const hasFilters = !!(keyword || location);
    const providedUrl = cleanText(input.startUrl);
    const usesDefaultUrl = !providedUrl || providedUrl === DEFAULT_SEARCH_URL;

    if (hasFilters && !usesDefaultUrl) {
        throw new Error('Use either startUrl or keyword/location, not both.');
    }

    const startPoint = resolveStartPoint(hasFilters ? null : providedUrl);
    const resultsWanted = input.results_wanted === undefined
        || input.results_wanted === null
        || input.results_wanted === ''
        ? DEFAULT_RESULTS_WANTED
        : normalizeNumber(input.results_wanted, DEFAULT_RESULTS_WANTED, { min: 0 });
    const resultsLimit = resultsWanted === 0 ? Infinity : resultsWanted;
    const collectDetails = input.collectDetails !== false;

    detailStore = await Actor.openKeyValueStore(DETAIL_STORE_NAME);

    const hasProxyConfig =
        !!input.proxyConfiguration
        && typeof input.proxyConfiguration === 'object'
        && Object.keys(input.proxyConfiguration).length > 0;

    const proxyConfiguration = hasProxyConfig
        ? await Actor.createProxyConfiguration(input.proxyConfiguration)
        : undefined;
    const proxyUrl = proxyConfiguration ? await proxyConfiguration.newUrl() : undefined;

    impitClient = createClient(proxyUrl);
    runProxyUrl = proxyUrl;
    bootstrapUrl = startPoint.filtered ? DEFAULT_BOOTSTRAP_URL : startPoint.url;

    log.info('Starting Daijob extraction', {
        mode: startPoint.type,
        start_url: startPoint.url,
        keyword: hasFilters ? keyword : null,
        location: hasFilters ? location : null,
        results_wanted: resultsWanted === 0 ? 'all' : resultsWanted,
        collect_details: collectDetails,
    });

    wafSession = await getSession(bootstrapUrl, proxyUrl);
    if (!wafSession.html) {
        wafSession.html = await requestBody(bootstrapUrl);
    }

    if (startPoint.type === 'detail') {
        const jobId = startPoint.url.match(DETAIL_URL_PATTERN)?.[1] || null;
        const target = {
            job_id: jobId,
            url: startPoint.url,
            search_url: null,
            preview_title: null,
        };
        const html = await requestHtml(startPoint.url);
        const record = parseDetailPage(html, target);
        await pushRecordsInBatches([record]);

        log.info('Run finished', { saved: 1, requested: 1, mode: 'detail' });
    } else {
        let searchUrl = startPoint.url;

        if (startPoint.filtered) {
            const locationIds = location
                ? await resolveLocation(location, wafSession.html)
                : null;
            searchUrl = buildSearchUrl(startPoint.url, keyword, locationIds);
        }

        const targets = await collectSearchTargets(searchUrl, resultsLimit);
        if (!targets.length) {
            throw new Error('No jobs matched the search. Try a different keyword or location.');
        }

        log.info('Discovered jobs', { total: targets.length, search_url: searchUrl });

        const stats = { failedDetails: 0, cacheHits: 0 };
        let saved = 0;
        const totalBatches = Math.ceil(targets.length / DATASET_PUSH_BATCH_SIZE);

        for (let index = 0; index < targets.length; index += DATASET_PUSH_BATCH_SIZE) {
            const chunk = targets.slice(index, index + DATASET_PUSH_BATCH_SIZE);
            const records = await mapWithConcurrency(chunk, DETAIL_CONCURRENCY, async (target) => {
                if (!collectDetails) return target.card;

                const cacheKey = `detail-${target.job_id}`;
                const cached = await detailStore.getValue(cacheKey);
                if (cached?.record && Date.now() - Number(cached.savedAt) < DETAIL_CACHE_MAX_AGE_MS) {
                    stats.cacheHits += 1;
                    return { ...cached.record, search_url: target.search_url };
                }

                try {
                    const html = await requestHtml(target.url);
                    const record = parseDetailPage(html, target);
                    try {
                        await detailStore.setValue(cacheKey, { record, savedAt: Date.now() });
                    } catch (error) {
                        log.warning(`Could not cache job ${target.job_id}: ${error.message}`);
                    }
                    return record;
                } catch (error) {
                    stats.failedDetails += 1;
                    log.warning(`Falling back to search card: ${target.url}`, {
                        job_id: target.job_id,
                        error: error.message,
                    });
                    return target.card;
                }
            });

            const batch = records.filter(Boolean);
            if (!batch.length) continue;

            await Actor.pushData(batch);
            saved += batch.length;

            log.info('Saved batch', {
                batch: Math.floor(index / DATASET_PUSH_BATCH_SIZE) + 1,
                total_batches: totalBatches,
                batch_size: batch.length,
                saved_total: saved,
            });
        }

        if (!saved) {
            throw new Error('All discovered job pages failed to extract.');
        }

        log.info('Run finished', {
            saved,
            requested: resultsWanted === 0 ? 'all' : resultsWanted,
            discovered: targets.length,
            failed_details: stats.failedDetails,
            cache_hits: stats.cacheHits,
            mode: 'search',
        });
    }
} catch (error) {
    log.exception(error, 'Daijob run failed');
    exitCode = 1;
}

await Actor.exit({ exitCode });
