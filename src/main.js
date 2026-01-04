// Daijob scraper - CheerioCrawler implementation (fast + stealthy)
import { Actor, log } from 'apify';
import { CheerioCrawler, Dataset } from 'crawlee';
import { load as cheerioLoad } from 'cheerio';
import { HeaderGenerator } from 'header-generator';
import { gotScraping } from 'got-scraping';
import { gunzipSync } from 'zlib';

// Top-level init for ESM actors
await Actor.init();

async function main() {
    try {
        const input = (await Actor.getInput()) || {};
        const {
            results_wanted: RESULTS_WANTED_RAW = 100,
            max_pages: MAX_PAGES_RAW = 20,
            collectDetails = true,
            startUrl,
            proxyConfiguration,
        } = input;

        const RESULTS_WANTED = Number.isFinite(+RESULTS_WANTED_RAW)
            ? Math.max(1, +RESULTS_WANTED_RAW)
            : Number.MAX_SAFE_INTEGER;
        const MAX_PAGES = Number.isFinite(+MAX_PAGES_RAW)
            ? Math.max(1, +MAX_PAGES_RAW)
            : 999;
        log.info('Starting Daijob scraper with input:', {
            results_wanted: RESULTS_WANTED,
            max_pages: MAX_PAGES,
            collectDetails,
        });

        const toAbs = (href, base = 'https://www.daijob.com/en/') => {
            try {
                return new URL(href, base).href;
            } catch {
                return null;
            }
        };

        const cleanText = (htmlOrText) => {
            if (!htmlOrText) return null;
            const $ = cheerioLoad(`<div>${htmlOrText}</div>`);
            $('script, style, noscript, iframe').remove();
            const txt = $.root().text().replace(/\s+/g, ' ').trim();
            return txt || null;
        };

        const normalizeStartUrls = (urls) => {
            if (!Array.isArray(urls)) return [];
            return urls
                .map((entry) => {
                    if (!entry) return null;
                    if (typeof entry === 'string') return entry;
                    if (typeof entry.url === 'string') return entry.url;
                    return null;
                })
                .filter(Boolean);
        };

        const buildStartUrl = (kw, loc, cat) => {
            const u = new URL('https://www.daijob.com/en/jobs/search_result');
            if (kw) u.searchParams.set('keyword', String(kw).trim());
            if (loc) u.searchParams.set('location', String(loc).trim());
            if (cat) u.searchParams.set('category', String(cat).trim());
            u.searchParams.set('job_post_language', '1');
            u.searchParams.set('page', '1');
            return u.href;
        };

        // Edit this list to change default searches when startUrl is not provided.
        const INTERNAL_SEARCH_OPTIONS = [
            { keyword: 'software engineer', location: '', category: '' },
        ];
        const INTERNAL_JSON_API_URLS = [];
        const dedupe = true;
        const maxConcurrency = 15;
        const preferJson = true;
        const useSitemap = false;
        const sitemapUrls = [
            'https://www.daijob.com/sitemap.xml',
            'https://www.daijob.com/en/sitemap.xml',
        ];
        const SITEMAP_MAX_URLS = 5000;
        const sitemapFallback = true;
        log.info('Search configuration (internal)', {
            searchOptionsCount: INTERNAL_SEARCH_OPTIONS.length,
            dedupe,
            maxConcurrency,
            preferJson,
            useSitemap,
            sitemapFallback,
            sitemapMaxUrls: SITEMAP_MAX_URLS,
        });

        const isDetailUrl = (u) => {
            try {
                const urlObj = new URL(u);
                return /\/en\/jobs\/detail\/\d+/i.test(urlObj.pathname);
            } catch {
                return /\/en\/jobs\/detail\/\d+/i.test(u);
            }
        };

        // Build initial URLs
        const initial = [];
        if (startUrl) {
            initial.push(startUrl);
        } else {
            const internalUrls = INTERNAL_SEARCH_OPTIONS.length
                ? INTERNAL_SEARCH_OPTIONS.map(({ keyword, location, category }) =>
                      buildStartUrl(keyword, location, category),
                  )
                : [buildStartUrl('', '', '')];
            initial.push(...internalUrls);
        }

        const normalizedJsonApiUrls = normalizeStartUrls(INTERNAL_JSON_API_URLS);
        log.info(
            `Built ${initial.length} initial URLs and ${normalizedJsonApiUrls.length} JSON API URLs`,
        );
        log.info(
            `Search source: ${startUrl ? 'startUrl input' : 'internal search options'}`,
        );

        const proxyConf = proxyConfiguration
            ? await Actor.createProxyConfiguration({ ...proxyConfiguration })
            : undefined;

        let saved = 0;
        const seenUrls = new Set();

        const headerGenerator = new HeaderGenerator({
            browsers: [
                { name: 'chrome', minVersion: 120 },
                { name: 'firefox', minVersion: 120 },
                { name: 'safari', minVersion: 17 },
            ],
            devices: ['desktop'],
            operatingSystems: ['windows', 'macos', 'linux'],
        });

        const isProbablyJson = (body, contentType) => {
            if (!body) return false;
            if (contentType && /json/i.test(contentType)) return true;
            const preview =
                typeof body === 'string'
                    ? body.trim().slice(0, 50)
                    : body.toString('utf8', 0, 50).trim();
            return preview.startsWith('{') || preview.startsWith('[');
        };

        const safeJsonParse = (body) => {
            try {
                if (body == null) return null;
                const text = typeof body === 'string' ? body : body.toString('utf8');
                return JSON.parse(text);
            } catch {
                return null;
            }
        };

        const extractJobPostingFromValue = (value) => {
            if (!value) return null;
            if (Array.isArray(value)) {
                for (const v of value) {
                    const found = extractJobPostingFromValue(v);
                    if (found) return found;
                }
                return null;
            }
            if (typeof value !== 'object') return null;

            const t = value['@type'] || value.type;
            if (t === 'JobPosting' || (Array.isArray(t) && t.includes('JobPosting'))) {
                const hiringOrg = value.hiringOrganization || {};
                const jobLoc = Array.isArray(value.jobLocation)
                    ? value.jobLocation[0]
                    : value.jobLocation;
                let location = null;

                if (jobLoc && jobLoc.address) {
                    const addr = jobLoc.address;
                    const parts = [
                        addr.addressCountry,
                        addr.addressRegion,
                        addr.addressLocality,
                        addr.streetAddress,
                    ]
                        .filter(Boolean)
                        .map((s) => String(s).trim());
                    if (parts.length) location = parts.join(' > ');
                }

                let salary = null;
                if (value.baseSalary) {
                    const bs = value.baseSalary;
                    const cur = bs.currency || bs.salaryCurrency || '';
                    const val = bs.value || {};
                    const amountMin = val.minValue ?? val.value ?? null;
                    const amountMax = val.maxValue ?? null;
                    const unit = val.unitText || bs.unitText || '';
                    const parts = [];
                    if (cur) parts.push(String(cur));
                    if (amountMin != null && amountMax != null) {
                        parts.push(`${amountMin} - ${amountMax}`);
                    } else if (amountMin != null) {
                        parts.push(String(amountMin));
                    }
                    if (unit) parts.push(unit);
                    if (parts.length) salary = parts.join(' ');
                } else if (value.salary) {
                    salary = String(value.salary);
                }

                const employmentType = value.employmentType || null;
                const industry = value.industry || null;
                const orgDescription =
                    (hiringOrg &&
                        (hiringOrg.description || hiringOrg.disambiguatingDescription)) ||
                    null;

                return {
                    title: value.title || value.name || null,
                    company: hiringOrg.name || null,
                    date_posted: value.datePosted || null,
                    description_html: value.description || null,
                    location,
                    salary,
                    job_type: employmentType || null,
                    industry: industry || null,
                    company_info_html: orgDescription || null,
                };
            }

            for (const v of Object.values(value)) {
                const found = extractJobPostingFromValue(v);
                if (found) return found;
            }
            return null;
        };

        const extractFromJsonApi = (json) => {
            const jobPosting = extractJobPostingFromValue(json);
            if (jobPosting) return jobPosting;
            if (!json || typeof json !== 'object') return null;
            const obj = Array.isArray(json) ? json.find((v) => v && typeof v === 'object') : json;
            if (!obj) return null;

            const pickFirst = (keys) => {
                for (const key of keys) {
                    const val = obj[key];
                    if (val != null && val !== '') return val;
                }
                return null;
            };

            const companyVal = pickFirst(['company', 'company_name', 'companyName', 'employer']);
            const locationVal = pickFirst(['location', 'job_location', 'jobLocation']);
            const descriptionVal = pickFirst([
                'description',
                'job_description',
                'jobDescription',
                'detail',
            ]);

            return {
                title: pickFirst(['title', 'job_title', 'jobTitle', 'position', 'name']),
                company:
                    typeof companyVal === 'object'
                        ? companyVal.name || companyVal.title || null
                        : companyVal || null,
                date_posted: pickFirst(['date_posted', 'datePosted', 'posted_at', 'postedAt']),
                description_html:
                    typeof descriptionVal === 'string' ? descriptionVal : null,
                location:
                    typeof locationVal === 'string'
                        ? locationVal
                        : locationVal?.address?.addressRegion || null,
                salary: pickFirst(['salary', 'baseSalary']),
                job_type: pickFirst(['job_type', 'jobType', 'employment_type', 'employmentType']),
                industry: pickFirst(['industry', 'sector']),
                company_info_html: pickFirst(['company_info', 'companyInfo']),
            };
        };

        const extractJobUrlsFromJson = (json) => {
            const urls = new Set();
            const visited = new Set();
            const addUrl = (u) => {
                if (!u) return;
                const abs = toAbs(String(u), 'https://www.daijob.com');
                if (abs && /\/en\/jobs\/detail\/\d+/i.test(abs)) urls.add(abs);
            };
            const addId = (id) => {
                const str = String(id || '').trim();
                if (/^\d+$/.test(str)) urls.add(`https://www.daijob.com/en/jobs/detail/${str}`);
            };
            const walk = (node) => {
                if (!node || typeof node !== 'object') return;
                if (visited.has(node)) return;
                visited.add(node);
                if (Array.isArray(node)) {
                    node.forEach(walk);
                    return;
                }
                addUrl(
                    node.url ||
                        node.detailUrl ||
                        node.detail_url ||
                        node.job_url ||
                        node.jobUrl ||
                        node.link,
                );
                if (node.id || node.job_id || node.jobId) {
                    addId(node.id || node.job_id || node.jobId);
                }
                if (node.identifier?.value) addId(node.identifier.value);
                for (const val of Object.values(node)) walk(val);
            };
            walk(json);
            return [...urls];
        };

        const decodeXmlEntities = (value) => value.replace(/&amp;/g, '&');
        const extractLocsFromSitemap = (xml) => {
            const locs = [];
            const re = /<loc>(.*?)<\/loc>/gi;
            let match;
            while ((match = re.exec(xml)) !== null) {
                const loc = decodeXmlEntities(match[1].trim());
                if (loc) locs.push(loc);
            }
            return locs;
        };

        const fetchUrlBuffer = async (urlToFetch) => {
            const proxyUrl = proxyConf ? await proxyConf.newUrl() : undefined;
            const response = await gotScraping({
                url: urlToFetch,
                proxyUrl,
                responseType: 'buffer',
                timeout: { request: 30000 },
                headers: headerGenerator.getHeaders(),
            });
            return response;
        };

        const fetchSitemapXml = async (urlToFetch) => {
            const response = await fetchUrlBuffer(urlToFetch);
            const buffer = response.body;
            const isGzip =
                urlToFetch.endsWith('.gz') ||
                /gzip/i.test(response.headers?.['content-encoding'] || '');
            const xml = isGzip
                ? gunzipSync(buffer).toString('utf8')
                : buffer.toString('utf8');
            return xml;
        };

        const collectJobUrlsFromSitemaps = async (seedUrls, limit) => {
            const queue = [...seedUrls];
            const seen = new Set();
            const jobUrls = new Set();

            while (queue.length && jobUrls.size < limit) {
                const next = queue.shift();
                if (!next || seen.has(next)) continue;
                seen.add(next);

                let xml;
                try {
                    xml = await fetchSitemapXml(next);
                } catch (err) {
                    log.warning(`Failed to fetch sitemap ${next}: ${err.message}`);
                    continue;
                }

                const locs = extractLocsFromSitemap(xml);
                if (/<sitemapindex/i.test(xml)) {
                    for (const loc of locs) {
                        if (!seen.has(loc)) queue.push(loc);
                    }
                    continue;
                }

                if (/<urlset/i.test(xml)) {
                    for (const loc of locs) {
                        if (/\/en\/jobs\/detail\/\d+/i.test(loc)) {
                            jobUrls.add(loc);
                            if (jobUrls.size >= limit) break;
                        }
                    }
                }
            }

            return [...jobUrls];
        };

        // --- JSON-LD extraction (JobPosting) -----------------
        function extractFromJsonLd($) {
            const scripts = $('script[type="application/ld+json"]');
            for (let i = 0; i < scripts.length; i++) {
                try {
                    const raw = $(scripts[i]).html() || '';
                    if (!raw.trim()) continue;
                    const parsed = JSON.parse(raw);
                    const data = extractJobPostingFromValue(parsed);
                    if (data) return data;
                } catch {
                    // ignore broken JSON-LD
                }
            }
            return null;
        }

        // --- DOM helpers for labelled sections (fallback #1) ---
        function findLabelNode($, label) {
            const labelLc = label.toLowerCase();
            let found = null;
            $('body *').each((_, el) => {
                if (found) return;
                const text = $(el)
                    .clone()
                    .children()
                    .remove()
                    .end()
                    .text()
                    .trim()
                    .toLowerCase();
                if (!text) return;
                if (text === labelLc || text.startsWith(labelLc)) {
                    found = $(el);
                }
            });
            return found;
        }

        function extractIndustryFromLayout($) {
            const node = findLabelNode($, 'Industry');
            if (!node) return null;
            const link = node.find('a').first();
            if (link.length) return link.text().trim() || null;
            return node.text().replace(/^Industry/i, '').trim() || null;
        }

        function extractJobTypeFromLayout($) {
            const node = findLabelNode($, 'Job Type');
            if (!node) return null;
            const link = node.find('a').first();
            if (link.length) return link.text().trim() || null;
            const next = node.nextAll().filter((_, el) => $(el).text().trim()).first();
            if (next.length) return next.text().trim() || null;
            return node.text().replace(/^Job Type/i, '').trim() || null;
        }

        function extractLocationFromLayout($) {
            const node = findLabelNode($, 'Location');
            if (!node) return null;
            const links = node.find('a');
            if (links.length) {
                const parts = links
                    .map((_, a) => $(a).text().trim())
                    .get()
                    .filter(Boolean);
                if (parts.length) return parts.join(' > ');
            }
            return node.text().replace(/^Location/i, '').trim() || null;
        }

        function extractWorkingHoursFromLayout($) {
            const node = findLabelNode($, 'Working Hours');
            if (!node) return null;
            let text = node.text().replace(/^Working Hours/i, '').trim();
            if (!text) {
                const next = node.nextAll().filter((_, el) => $(el).text().trim()).first();
                if (next.length) text = next.text().trim();
            }
            return text || null;
        }

        function extractChineseLevelFromLayout($) {
            const node = findLabelNode($, 'Chinese Level');
            if (!node) return null;
            let text = node.text().replace(/.*Chinese Level/i, '').trim();
            if (!text) {
                const next = node.nextAll().filter((_, el) => $(el).text().trim()).first();
                if (next.length) text = next.text().trim();
            }
            return text || null;
        }

        function extractCompanyInfoFromLayout($) {
            const node = findLabelNode($, 'Company Info');
            if (!node) return null;

            const stopMarkers = [
                'working hours',
                'job requirements',
                'requirements',
                'english level',
                'japanese level',
                'salary',
                'holidays',
            ];

            let html = '';
            const firstText = node
                .clone()
                .children()
                .remove()
                .end()
                .text()
                .replace(/^Company Info/i, '')
                .trim();
            if (firstText) html += `<p>${firstText}</p>`;

            let cur = node;
            while (true) {
                cur = cur.next();
                if (!cur || !cur.length) break;
                const txtLc = cur.text().trim().toLowerCase();
                if (!txtLc) continue;
                if (stopMarkers.some((m) => txtLc.startsWith(m))) break;
                html += cheerioLoad('<div>').html(cur).html();
            }
            return html || null;
        }

        function extractDescriptionFromLayout($) {
            const node = findLabelNode($, 'Job Description');
            if (!node) return null;

            const stopMarkers = [
                'company info',
                'working hours',
                'job requirements',
                'requirements',
                'english level',
                'japanese level',
                'salary',
                'holidays',
            ];

            let html = '';
            const firstText = node
                .clone()
                .children()
                .remove()
                .end()
                .text()
                .replace(/^Job Description/i, '')
                .trim();
            if (firstText) html += `<p>${firstText}</p>`;

            let cur = node;
            while (true) {
                cur = cur.next();
                if (!cur || !cur.length) break;
                const txtLc = cur.text().trim().toLowerCase();
                if (!txtLc) continue;
                if (stopMarkers.some((m) => txtLc.startsWith(m))) break;
                html += cheerioLoad('<div>').html(cur).html();
            }
            return html || null;
        }

        // --- TEXT-BASED parsing from full page text (fallback #2 – ROBUST) ---
        function fillFromText($, data) {
            let full = $('body').text();
            if (!full) return;
            full = full.replace(/\s+/g, ' ').trim();

            // Job Type ... Industry ...
            if (!data.job_type) {
                const m = full.match(/Job Type\s+(.+?)\s+Industry\b/i);
                if (m && m[1]) data.job_type = m[1].trim();
            }

            // Industry ... Location ...
            if (!data.industry) {
                const m = full.match(/Industry\s+(.+?)\s+Location\b/i);
                if (m && m[1]) data.industry = m[1].trim();
            }

            // Location ... Job Description ...
            if (!data.location) {
                const m = full.match(/Location\s+(.+?)\s+Job Description\b/i);
                if (m && m[1]) data.location = m[1].trim();
            }

            // Company Info ... Working Hours ...
            if (!data.company_info && !data.company_info_html) {
                const m = full.match(/Company Info\s+(.+?)\s+Working Hours\b/i);
                if (m && m[1]) {
                    const txt = m[1].trim();
                    data.company_info = txt;
                    data.company_info_html = `<p>${txt}</p>`;
                }
            }

            // Chinese Level (only when present)
            if (!data.chinese_level) {
                const m = full.match(
                    /Chinese Level\s+(.+?)\s+(Salary|Working Hours|Holidays|Japanese Level|English Level|Job Description|Company Info)\b/i,
                );
                if (m && m[1]) data.chinese_level = m[1].trim();
            }
        }

        // --- list page helpers ---
        function findJobLinks($, base) {
            const links = new Set();
            $('a[href]').each((_, a) => {
                const href = $(a).attr('href');
                if (!href) return;
                if (/\/en\/jobs\/detail\/\d+/i.test(href)) {
                    const abs = toAbs(href, base);
                    if (abs) links.add(abs);
                }
            });
            return [...links];
        }

        function findNextPage($, base, currentPage) {
            let nextHref =
                $('a[rel="next"]').first().attr('href') ||
                $('li.next a').first().attr('href') ||
                $('a.next').first().attr('href');

            if (!nextHref) {
                nextHref = $('a')
                    .filter((_, el) => $(el).text().trim().toLowerCase() === 'next')
                    .first()
                    .attr('href');
            }

            if (!nextHref && Number.isFinite(currentPage)) {
                const target = (currentPage + 1).toString();
                nextHref = $('a')
                    .filter((_, el) => $(el).text().trim() === target)
                    .first()
                    .attr('href');
            }
            if (!nextHref) return null;
            return toAbs(nextHref, base);
        }

        // --- FAST & STEALTHY CONCURRENCY ---
        const desiredConcurrency = Number.isFinite(+maxConcurrency)
            ? Math.max(1, +maxConcurrency)
            : 15; // 👈 default 15 for stealth

        log.info(`Using maxConcurrency = ${desiredConcurrency}`);

        const crawler = new CheerioCrawler({
            proxyConfiguration: proxyConf,
            maxRequestRetries: 5,
            useSessionPool: true,
            sessionPoolOptions: {
                maxPoolSize: 30,
                sessionOptions: {
                    maxUsageCount: 50,
                },
            },
            maxConcurrency: desiredConcurrency,
            requestHandlerTimeoutSecs: 60,
            preNavigationHooks: [
                async (crawlingContext, requestAsBrowserOptions) => {
                    const headers = headerGenerator.getHeaders();
                    requestAsBrowserOptions.headers = {
                        ...(requestAsBrowserOptions.headers || {}),
                        ...headers,
                    };
                    delete requestAsBrowserOptions.headers.DNT;
                    delete requestAsBrowserOptions.headers['do-not-track'];
                    log.debug(`Requesting ${crawlingContext.request.url} with stealth headers`);
                },
            ],
            async requestHandler({
                request,
                $,
                enqueueLinks,
                log: crawlerLog,
                response,
                body,
                session,
            }) {
                const label =
                    request.userData?.label ||
                    (isDetailUrl(request.url) ? 'DETAIL' : 'LIST');
                const pageNo = request.userData?.pageNo || 1;
                const contentType = response?.headers?.['content-type'] || '';
                const responseBody = body ?? response?.body ?? null;
                const bodyText =
                    typeof responseBody === 'string'
                        ? responseBody
                        : responseBody?.toString('utf8') || '';
                const isJson = isProbablyJson(responseBody, contentType);

                if (response?.statusCode && [403, 429, 503].includes(response.statusCode)) {
                    session?.markBad?.();
                    throw new Error(`Blocked with status ${response.statusCode}`);
                }

                if (/access denied|request blocked|verify you are human|captcha/i.test(bodyText)) {
                    session?.markBad?.();
                    throw new Error('Blocked by anti-bot page');
                }

                // Micro-delay only on DETAIL pages for stealth
                if (label === 'DETAIL') {
                    const delay = 200 + Math.random() * 400; // 0.2–0.6s
                    await new Promise((res) => setTimeout(res, delay));
                }

                crawlerLog.info(
                    `Processing ${label} page: ${request.url}` +
                        (label === 'LIST' ? ` (page ${pageNo})` : ''),
                );

                if (label === 'LIST') {
                    try {
                        let links = [];
                        if (preferJson && (request.userData?.expectJson || isJson)) {
                            const parsed = safeJsonParse(responseBody);
                            if (parsed) {
                                links = extractJobUrlsFromJson(parsed);
                                if (!links.length) {
                                    crawlerLog.warning(
                                        `LIST ${request.url} JSON parsed but no job URLs found`,
                                    );
                                }
                            }
                        }

                        if (!links.length && $) {
                            links = findJobLinks($, request.url);
                        }
                        crawlerLog.info(`LIST ${request.url} -> found ${links.length} job links`);

                        if (!links.length && sitemapFallback && !request.userData?.sitemapTried) {
                            const sitemapSeed =
                                normalizeStartUrls(sitemapUrls).length > 0
                                    ? normalizeStartUrls(sitemapUrls)
                                    : [
                                          'https://www.daijob.com/sitemap.xml',
                                          'https://www.daijob.com/en/sitemap.xml',
                                      ];
                            crawlerLog.warning(
                                `No links found, trying sitemap fallback (${sitemapSeed.length} seed URLs)`,
                            );
                            const sitemapJobUrls = await collectJobUrlsFromSitemaps(
                                sitemapSeed,
                                Math.min(SITEMAP_MAX_URLS, RESULTS_WANTED - saved),
                            );
                            const toEnqueue = sitemapJobUrls.filter(
                                (u) => !dedupe || !seenUrls.has(u),
                            );
                            if (toEnqueue.length) {
                                if (collectDetails) {
                                    await enqueueLinks({
                                        urls: toEnqueue,
                                        userData: { label: 'DETAIL', sitemapTried: true },
                                    });
                                    toEnqueue.forEach((u) => seenUrls.add(u));
                                    crawlerLog.info(
                                        `Sitemap fallback enqueued ${toEnqueue.length} detail pages`,
                                    );
                                } else {
                                    await Dataset.pushData(
                                        toEnqueue.map((u) => ({ url: u, _source: 'sitemap' })),
                                    );
                                    toEnqueue.forEach((u) => seenUrls.add(u));
                                    saved += toEnqueue.length;
                                    crawlerLog.info(
                                        `Sitemap fallback saved ${toEnqueue.length} job URLs`,
                                    );
                                }
                            } else {
                                crawlerLog.warning('Sitemap fallback found no new URLs');
                            }
                            return;
                        }

                        if (collectDetails) {
                            const remaining = RESULTS_WANTED - saved;
                            const toEnqueue = links
                                .slice(0, Math.max(0, remaining))
                                .filter((u) => !dedupe || !seenUrls.has(u));
                            if (toEnqueue.length) {
                                await enqueueLinks({
                                    urls: toEnqueue,
                                    userData: { label: 'DETAIL' },
                                });
                                toEnqueue.forEach((u) => seenUrls.add(u));
                                crawlerLog.info(`Enqueued ${toEnqueue.length} detail pages`);
                            }
                        } else {
                            const remaining = RESULTS_WANTED - saved;
                            const toPush = links
                                .slice(0, Math.max(0, remaining))
                                .filter((u) => !dedupe || !seenUrls.has(u));
                            if (toPush.length) {
                                await Dataset.pushData(
                                    toPush.map((u) => ({ url: u, _source: 'daijob.com' })),
                                );
                                toPush.forEach((u) => seenUrls.add(u));
                                saved += toPush.length;
                                crawlerLog.info(
                                    `Saved ${toPush.length} job URLs, total saved: ${saved}`,
                                );
                            }
                        }

                        if (saved < RESULTS_WANTED && pageNo < MAX_PAGES) {
                            const next = $ ? findNextPage($, request.url, pageNo) : null;
                            if (next) {
                                await enqueueLinks({
                                    urls: [next],
                                    userData: { label: 'LIST', pageNo: pageNo + 1 },
                                });
                                crawlerLog.info(`Enqueued next page: ${next}`);
                            } else {
                                crawlerLog.info('No next page found');
                            }
                        }
                    } catch (error) {
                        crawlerLog.error(
                            `Error processing LIST page ${request.url}: ${error.message}`,
                        );
                    }
                    return;
                }

                // DETAIL
                if (saved >= RESULTS_WANTED) {
                    crawlerLog.info('Reached results limit, skipping detail page');
                    return;
                }

                try {
                    // Relaxed validation: any heading is enough
                    if (!isJson && !$('h1, h2, h3, h4').length) {
                        crawlerLog.warn(
                            `Page ${request.url} does not look like a job detail (no headings)`,
                        );
                        return;
                    }

                    let data = {};
                    if (preferJson && isJson) {
                        const parsed = safeJsonParse(responseBody);
                        if (parsed) {
                            const apiData = extractFromJsonApi(parsed);
                            if (apiData) data = { ...apiData };
                        }
                    }

                    if (!Object.keys(data).length && $) {
                        const json = extractFromJsonLd($);
                        if (json) data = { ...json };
                    }

                    // Title
                    if (!data.title) {
                        data.title = $('h1, h2, h3, h4')
                            .first()
                            .text()
                            .trim() || null;
                    }

                    // Company (new layout)
                    if (!data.company) {
                        const labelNode = findLabelNode($, 'Company Name');
                        if (labelNode && labelNode.length) {
                            const next = labelNode
                                .nextAll()
                                .filter((_, el) => $(el).text().trim())
                                .first();
                            if (next.length) data.company = next.text().trim();
                        }
                    }

                    // Description
                    if (!data.description_html) {
                        const descHtml = extractDescriptionFromLayout($);
                        if (descHtml) data.description_html = descHtml;
                    }
                    data.description_text = data.description_html
                        ? cleanText(data.description_html)
                        : null;

                    // Location / salary / job_type / industry / working_hours / chinese_level / company_info
                    if (!data.location) {
                        const loc = extractLocationFromLayout($);
                        if (loc) data.location = loc;
                    }
                    if (!data.job_type) {
                        const jt = extractJobTypeFromLayout($);
                        if (jt) data.job_type = jt;
                    }
                    if (!data.industry) {
                        const ind = extractIndustryFromLayout($);
                        if (ind) data.industry = ind;
                    }
                    if (!data.working_hours) {
                        const wh = extractWorkingHoursFromLayout($);
                        if (wh) data.working_hours = wh;
                    }
                    if (!data.chinese_level) {
                        const cl = extractChineseLevelFromLayout($);
                        if (cl) data.chinese_level = cl;
                    }
                    if (!data.company_info_html && !data.company_info) {
                        const ciHtml = extractCompanyInfoFromLayout($);
                        if (ciHtml) {
                            data.company_info_html = ciHtml;
                            data.company_info = cleanText(ciHtml);
                        }
                    } else if (data.company_info_html && !data.company_info) {
                        data.company_info = cleanText(data.company_info_html);
                    }

                    // --- SUPER-ROBUST text parsing ---
                    fillFromText($, data);

                    // --- Old table layout fallback (for legacy jobs) ---
                    const tableRows = $('table tr');
                    if (tableRows.length) {
                        const findRowVal = (labelText) => {
                            const row = tableRows.filter((_, tr) => {
                                const first = $(tr)
                                    .find('td')
                                    .first()
                                    .text()
                                    .trim()
                                    .toLowerCase();
                                return first === labelText;
                            });
                            if (!row.length) return null;
                            return row.find('td').last().html()?.trim() || null;
                        };

                        if (!data.company) {
                            const companyHtml = findRowVal('company name');
                            if (companyHtml) data.company = cleanText(companyHtml);
                        }
                        if (!data.description_html) {
                            const dHtml = findRowVal('job description');
                            if (dHtml) data.description_html = dHtml;
                            data.description_text = data.description_html
                                ? cleanText(data.description_html)
                                : data.description_text;
                        }
                        if (!data.location) {
                            const lHtml = findRowVal('location');
                            if (lHtml) data.location = cleanText(lHtml);
                        }
                        if (!data.salary) {
                            const sHtml = findRowVal('salary');
                            if (sHtml) data.salary = cleanText(sHtml);
                        }
                        if (!data.job_type) {
                            const jtHtml = findRowVal('job type');
                            if (jtHtml) data.job_type = cleanText(jtHtml);
                        }
                        if (!data.industry) {
                            const indHtml = findRowVal('industry');
                            if (indHtml) data.industry = cleanText(indHtml);
                        }
                        if (!data.working_hours) {
                            const whHtml = findRowVal('working hours');
                            if (whHtml) data.working_hours = cleanText(whHtml);
                        }
                        if (!data.chinese_level) {
                            const clHtml = findRowVal('chinese level');
                            if (clHtml) data.chinese_level = cleanText(clHtml);
                        }
                        if (!data.company_info) {
                            const ciHtml = findRowVal('company info');
                            if (ciHtml) {
                                data.company_info_html = ciHtml;
                                data.company_info = cleanText(ciHtml);
                            }
                        }
                    }

                    // Validate core fields
                    if (!data.title || !data.company) {
                        crawlerLog.warn(
                            `Incomplete job data on ${request.url}: title=${!!data.title}, company=${!!data.company}`,
                        );
                        return;
                    }

                    const item = {
                        title: data.title || null,
                        company: data.company || null,
                        location: data.location || null,
                        salary: data.salary || null,
                        job_type: data.job_type || null,
                        industry: data.industry || null,
                        working_hours: data.working_hours || null,
                        chinese_level: data.chinese_level || null,
                        company_info: data.company_info || null,
                        date_posted: data.date_posted || null,
                        description_html: data.description_html || null,
                        description_text: data.description_text || null,
                        url: request.url,
                    };

                    await Dataset.pushData(item);
                    saved++;
                    crawlerLog.info(
                        `Saved job: ${item.title || 'N/A'} at ${
                            item.company || 'N/A'
                        }, total saved: ${saved}`,
                    );
                } catch (err) {
                    crawlerLog.error(`DETAIL ${request.url} failed: ${err.message}`);
                }
            },
        });

        const initialRequests = [];
        normalizedJsonApiUrls.forEach((u) => {
            initialRequests.push({
                url: u,
                userData: { label: 'LIST', pageNo: 1, expectJson: true },
            });
        });
        initial.forEach((u) => {
            initialRequests.push({
                url: u,
                userData: isDetailUrl(u)
                    ? { label: 'DETAIL' }
                    : { label: 'LIST', pageNo: 1 },
            });
        });

        if (useSitemap) {
            const sitemapSeed =
                normalizeStartUrls(sitemapUrls).length > 0
                    ? normalizeStartUrls(sitemapUrls)
                    : ['https://www.daijob.com/sitemap.xml', 'https://www.daijob.com/en/sitemap.xml'];
            log.info(`Collecting sitemap URLs from ${sitemapSeed.length} seed sitemap(s)`);
            const sitemapJobUrls = await collectJobUrlsFromSitemaps(
                sitemapSeed,
                Math.min(SITEMAP_MAX_URLS, RESULTS_WANTED),
            );
            const toAdd = sitemapJobUrls.filter((u) => !dedupe || !seenUrls.has(u));
            toAdd.forEach((u) => seenUrls.add(u));
            if (collectDetails) {
                toAdd.forEach((u) =>
                    initialRequests.push({ url: u, userData: { label: 'DETAIL' } }),
                );
                log.info(`Sitemap added ${toAdd.length} job detail URLs`);
            } else if (toAdd.length) {
                await Dataset.pushData(toAdd.map((u) => ({ url: u, _source: 'sitemap' })));
                saved += toAdd.length;
                log.info(`Sitemap saved ${toAdd.length} job URLs`);
            }
        }

        await crawler.run(initialRequests);
        log.info(`Finished. Total jobs saved: ${saved}`);
    } catch (error) {
        log.error(`Actor failed: ${error.message}`, error);
        throw error;
    } finally {
        await Actor.exit();
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
