import { Actor, log } from 'apify';
import { load } from 'cheerio';
import { gotScraping } from 'got-scraping';

const DEFAULT_RESULTS_WANTED = 20;
const DEFAULT_MAX_PAGES = 1;
const DEFAULT_DETAIL_CONCURRENCY = 8;
const DATASET_PUSH_BATCH_SIZE = 10;
const REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_EN_SEARCH_URL = 'https://www.daijob.com/en/jobs/search_result?job_post_language=1';
const DEFAULT_JA_SEARCH_URL = 'https://www.daijob.com/jobs/search_result';

const BASE_HEADERS = {
    'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:147.0) Gecko/20100101 Firefox/147.0',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    Connection: 'keep-alive',
    Referer: 'https://www.daijob.com/en/jobs/search_result?job_post_language=1',
};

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

function buildDefaultSearchUrl(locale) {
    return locale === 'ja' ? DEFAULT_JA_SEARCH_URL : DEFAULT_EN_SEARCH_URL;
}

function resolveStartPoint(startUrl) {
    const provided = cleanText(startUrl);
    if (!provided) {
        return {
            type: 'search',
            url: DEFAULT_EN_SEARCH_URL,
            locale: 'en',
        };
    }

    try {
        const parsed = new URL(provided);
        const locale = /\/en\//i.test(parsed.pathname) ? 'en' : 'ja';

        if (/\/jobs\/detail\/\d+/i.test(parsed.pathname)) {
            return { type: 'detail', url: parsed.href, locale };
        }

        if (/\/jobs\/search_result/i.test(parsed.pathname)) {
            return { type: 'search', url: parsed.href, locale };
        }

        if (/\/jobs\/search/i.test(parsed.pathname)) {
            parsed.pathname = locale === 'en' ? '/en/jobs/search_result' : '/jobs/search_result';
            return { type: 'search', url: parsed.href, locale };
        }

        if (/\/jobs\/feed\//i.test(parsed.pathname) || /feed\.atom$/i.test(parsed.pathname)) {
            return {
                type: 'search',
                url: buildDefaultSearchUrl(locale),
                locale,
            };
        }

        return {
            type: 'search',
            url: buildDefaultSearchUrl(locale),
            locale,
        };
    } catch {
        return {
            type: 'search',
            url: DEFAULT_EN_SEARCH_URL,
            locale: 'en',
        };
    }
}

function withPage(baseUrl, pageNumber) {
    const url = new URL(baseUrl);
    url.searchParams.set('page', String(pageNumber));
    return url.href;
}

async function requestHtml(url, proxyConfiguration) {
    const executeRequest = async (proxyUrl) => {
        const response = await gotScraping({
            url,
            proxyUrl,
            headers: BASE_HEADERS,
            timeout: { request: REQUEST_TIMEOUT_MS },
            followRedirect: true,
            throwHttpErrors: false,
            retry: { limit: 1 },
        });

        if (response.statusCode >= 400) {
            throw new Error(`HTTP ${response.statusCode}`);
        }

        const body = typeof response.body === 'string' ? response.body : String(response.body || '');
        if (!/<html|<article|<body/i.test(body)) {
            throw new Error('Unexpected non-HTML response');
        }

        return body;
    };

    try {
        return await executeRequest(undefined);
    } catch (error) {
        if (!proxyConfiguration) throw error;
        const proxyUrl = await proxyConfiguration.newUrl();
        return executeRequest(proxyUrl);
    }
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

function extractDetailTargets(searchHtml, searchUrl) {
    const $ = load(searchHtml);
    const targets = new Map();

    $('a[href*="/jobs/detail/"]').each((_, element) => {
        const absoluteUrl = toAbsoluteUrl(searchUrl, $(element).attr('href'));
        const jobId = absoluteUrl?.match(/\/jobs\/detail\/(\d+)/i)?.[1] || null;
        if (!absoluteUrl || !jobId) return;

        const previewTitle = cleanText($(element).text());
        const existing = targets.get(jobId);
        if (existing && existing.preview_title) return;

        targets.set(jobId, {
            job_id: jobId,
            url: absoluteUrl,
            search_url: searchUrl,
            preview_title: previewTitle,
        });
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
    const jobId = canonicalUrl.match(/\/jobs\/detail\/(\d+)/i)?.[1] || target.job_id || null;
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

async function collectTargets(startPoint, maxPages, resultsWanted, proxyConfiguration) {
    if (startPoint.type === 'detail') {
        const jobId = startPoint.url.match(/\/jobs\/detail\/(\d+)/i)?.[1] || null;
        return [{ job_id: jobId, url: startPoint.url, search_url: null, preview_title: null }];
    }

    const collected = [];
    const seen = new Set();
    const initialUrl = new URL(startPoint.url);
    const firstPage = normalizeNumber(initialUrl.searchParams.get('page'), 1, { min: 1, max: 9999 });
    let discoveredMaxPage = firstPage;

    for (let pageOffset = 0; pageOffset < maxPages && collected.length < resultsWanted; pageOffset++) {
        const pageNumber = firstPage + pageOffset;
        const pageUrl = withPage(startPoint.url, pageNumber);

        const html = await requestHtml(pageUrl, proxyConfiguration);
        const { maxPage } = extractPaginationInfo(html);
        discoveredMaxPage = Math.max(discoveredMaxPage, maxPage);

        const targets = extractDetailTargets(html, pageUrl);
        if (!targets.length) {
            log.warning(`No detail links found on search page ${pageNumber}`, { page_url: pageUrl });
            break;
        }

        for (const target of targets) {
            const key = target.job_id || target.url;
            if (!key || seen.has(key)) continue;

            seen.add(key);
            collected.push(target);
            if (collected.length >= resultsWanted) break;
        }

        if (pageNumber >= discoveredMaxPage) break;
    }

    return collected;
}

await Actor.init();

try {
    const input = (await Actor.getInput()) || {};
    const startPoint = resolveStartPoint(input.startUrl);
    const resultsWanted = normalizeNumber(input.results_wanted, DEFAULT_RESULTS_WANTED, {
        min: 1,
        max: 1000,
    });
    const maxPages = normalizeNumber(input.max_pages, DEFAULT_MAX_PAGES, {
        min: 1,
        max: 100,
    });
    const detailConcurrency = Math.min(
        DEFAULT_DETAIL_CONCURRENCY,
        Math.max(1, Math.min(resultsWanted, maxPages * DEFAULT_DETAIL_CONCURRENCY)),
    );

    const hasProxyConfig =
        !!input.proxyConfiguration
        && typeof input.proxyConfiguration === 'object'
        && Object.keys(input.proxyConfiguration).length > 0;

    const proxyConfiguration = hasProxyConfig
        ? await Actor.createProxyConfiguration(input.proxyConfiguration)
        : undefined;

    log.info('Starting Daijob HTTP extraction', {
        start_url: input.startUrl || null,
        resolved_mode: startPoint.type,
        resolved_url: startPoint.url,
        results_wanted: resultsWanted,
        max_pages: maxPages,
    });

    const targets = await collectTargets(startPoint, maxPages, resultsWanted, proxyConfiguration);
    if (!targets.length) {
        throw new Error('No job detail URLs were discovered from the provided start URL.');
    }

    const limitedTargets = targets.slice(0, resultsWanted);
    log.info('Discovered job detail URLs', {
        discovered_targets: limitedTargets.length,
        mode: startPoint.type,
    });

    let failedDetails = 0;

    const records = await mapWithConcurrency(limitedTargets, detailConcurrency, async (target) => {
        try {
            const html = await requestHtml(target.url, proxyConfiguration);
            return parseDetailPage(html, target);
        } catch (error) {
            failedDetails += 1;
            log.warning(`Failed to extract detail page: ${target.url}`, {
                job_id: target.job_id,
                error: error.message,
            });
            return null;
        }
    });

    const finalRecords = records.filter(Boolean);
    if (!finalRecords.length) {
        throw new Error('All discovered detail pages failed to extract.');
    }

    await pushRecordsInBatches(finalRecords);

    log.info('Run finished', {
        saved: finalRecords.length,
        requested: resultsWanted,
        discovered_targets: targets.length,
        failed_details: failedDetails,
        mode: startPoint.type,
    });
} finally {
    await Actor.exit();
}
