# Daijob Actor: API Discovery

## Target

- Site: https://www.daijob.com (English board under `/en/`, Japanese under `/`).
- Data needed: job search by keyword and location, plus detail fields.
- Constraint discovered on 2026-12-02: every HTML page is behind an AWS WAF
  challenge. Plain HTTP clients receive `202` (challenge) or `405` (CAPTCHA).

## Selected API (primary)

Server-rendered search result HTML and detail HTML, replayed with the WAF token
obtained once per run by a headful Chrome window.

- Search: `GET https://www.daijob.com/en/jobs/search_result`
- Detail: `GET https://www.daijob.com/{locale}/jobs/detail/{id}`
- Bootstrap: headful Patchright Chrome (persistent context, real Chrome channel)
  navigates to the search URL, waits for the challenge to clear, and the run
  keeps `aws-waf-token` + `user_record`.
- A Japanese residential proxy is required on Apify Cloud. The default input
  uses Apify Proxy residential with country JP, and the same proxy URL is used
  for the browser and every impit request.
- Selected because it is the only source that supplies search filters, detail
  fields, and pagination. Verified live on 2026-12-10.

## Request contract

Search query parameters:

| Param | Meaning | Example |
|---|---|---|
| `keywords` | Free-word search | `engineer` |
| `working_a_locations[]` | Location hierarchy IDs, repeatable | `230`, `102`, `118` |
| `job_post_language` | `1` = English postings | `1` |
| `page` | 1-based result page | `2` |
| `sort_order` | Site sort order (optional) | `new` |

Location hierarchy (observed):

- Area (`aa`): Asia 230, North America 210, South America 215, Europe 240,
  Oceania 220, Africa 217.
- Country (`la`): Japan 102, Singapore 232, Germany 525, Korea (South) 616.
- Prefecture (`ac`, Japan): Tokyo 118, Osaka 134, Kyoto 131, Hokkaido 103.
- A valid filter needs the ancestors: Japan = `230,102`; Tokyo = `230,102,118`.

The location dropdown for countries outside the selected area is loaded from:

`GET /en/jobs/location_select?select_obj=1&language_code=en&parent_id=<area>`

Japan prefectures:

`GET /en/jobs/location_select?select_obj=2&language_code=en&parent_id=102`

Both require the WAF cookie and return `<option value="id">Name</option>` HTML.

Required context:

- Cookie header with `aws-waf-token` (and `user_record`).
- Chrome TLS/header profile via impit is sufficient once the cookie is valid.
- No login, no API key.

## Response shape

Search HTML: one `<article class="job-card">` per result.

- Title: `h2.job-card__title a` (href `/en/jobs/detail/<id>`).
- Company: `.job-card__header-info a`.
- Card metadata: `dl dt` label pairs (`Location`, `Salary`, `Japanese Level`,
  `Job Description`).
- Pagination: links with `page=<n>`.

Detail HTML (verified 2026-12-10, job 1571730): 4 `job-detail__meta-row`
elements and 11 `job-section` blocks.

- Meta rows: `dt`/`dd` (`Company Name`, `Location`, `Job Type`, `Industry`).
- Sections: `.job-section__label` + `.job-section__body` (`Job Description`,
  `Company Info`, `Working Hours`, `Job Requirements`, `English Level`,
  `Japanese Level`, `Salary`, `Holidays`, `Contract Period`, `Nearest Station`).
- Apply/like links: `.job-detail__action-btn[title="Apply"]`,
  `a[href*="gotoapply"]`, `a[href*="gotofolder"]`.

## Pagination

- `page=1` equals the first page (same IDs as no `page` param).
- `page=2` returns the next 20 IDs.
- Stop when the page yields no new job IDs or the parsed max page is reached.
- `results_wanted` caps the total; `0` means all pages.

## Field mapping -> dataset fields

| Dataset field | Source |
|---|---|
| `job_id` | `/jobs/detail/<id>` in card or canonical URL |
| `title` | `h2.job-card__title a` or `.job-detail__ttl` |
| `company` | card header link or `Company Name` meta row |
| `location` | card `Location` rows or detail `Location` links |
| `location_path` | detail `Location` meta links |
| `salary` | detail `Salary` section |
| `job_types` | detail `Job Type` meta links |
| `industry` | detail `Industry` meta links |
| `description_text/html` | detail `Job Description` section |
| `company_info`, `working_hours`, `job_requirements` | matching sections |
| `english_level`, `japanese_level`, `chinese_level` | matching sections |
| `other_salary_description`, `holidays`, `job_contract_period`, `nearest_station` | matching sections |
| `apply_url`, `like_url` | apply/folder links |
| `url`, `locale`, `search_url` | canonical URL and search context |

## Profile matrix (2026-12-10)

| # | Profile | Result |
|---|---|---|
| 1 | impit `chrome`, no cookie | 202 WAF on search, detail, feed with query |
| 2 | impit `firefox`, no cookie | 202 WAF |
| 3 | impit `ios18`, no cookie | 202 WAF |
| 4 | impit `okhttp5`, no cookie | 202 WAF, empty body |
| 5 | headful Chrome, then impit `chrome` + `aws-waf-token` (local IP) | **200**, 20 cards; detail 200, 11 sections |
| 6 | headful Chrome on Apify Cloud (US IP), no proxy | CAPTCHA page did not clear in 60s |
| 7 | headful Chrome on Apify Cloud + Apify Proxy residential JP, then impit `chrome` + token | **200**, 20 cards; detail 200; cloud run SUCCEEDED |
| 8 | Patchright 1.65.2, persistent real Chrome, Apify residential (no country), then impit | CAPTCHA page did not clear (68s), run FAILED |
| 9 | Patchright 1.65.2, persistent real Chrome, Apify residential JP, then impit | **200**, 2 detail records, run SUCCEEDED |

Winner: row 7 on Apify Cloud, row 5 on a local/Japanese network. The browser is
used once per run for the cookie only; data requests are HTTP.

## Failure log additions

- 2026-12-10: cloud run failed with `net::ERR_NETWORK_CHANGED` on `page.goto`
  after `newUrl(sessionId)` was used for a sticky residential session. Cause:
  the explicit session URL changed networks during navigation. Fix: call
  `newUrl()` without a session and reuse one proxy URL; a transient network
  error is retried once before failing.
- 2026-12-10: cloud run without a proxy reached the CAPTCHA page and failed
  after 60s. Fix: default input uses Apify Proxy residential with country JP.
- 2026-12-10: Patchright with Apify residential but no country still reached the
  CAPTCHA page (68s) and failed. The JP exit is required, not the browser
  version.
- 2026-12-10: Scrapling 0.5.3 tested as a Python alternative. Its HTTP fetcher
  with the WAF cookie returned the same 62 KB detail page in 0.7-1.1 s per
  request; impit returned it in 0.2-0.8 s on a reused client. Without the
  cookie, Scrapling got the same 202 challenge. A browser fetcher would add
  browser work per page, so Scrapling offers no speed gain and would require a
  Python port.

## Rejected candidates

- Atom feed `/en/jobs/feed/0/feed.atom`: works without a cookie but has no
  filters and only 40 entries; page 1 and later are empty.
- Feed with query parameters (`?keywords=`, `?x=1`): 202 WAF.
- Guessed JSON APIs (`/api/jobs`, `/en/jobs/search_result.json`): 202 WAF.
- `working_a_locations[]=102` alone: "No jobs" (area ancestor required).
- `/jobs/location_select` with `aa`/`la` params: empty 200 (wrong contract;
  correct params are `select_obj` and `parent_id`).
- `/api`, `/api/jobs`, `/api/v1/jobs`, `/en/api/jobs`: 403 from the web server
  for the whole namespace. Not a usable endpoint.
- `search_result.json`, `?format=json`, `search_result?format=json`: HTML
  responses (or a 60-byte stub), never JSON.
- Mobile site `/m/en/jobs/search_result`: 404. No mobile HTML variant.
- Search page and pagination XHR capture: only analytics requests. The result
  pages are full document loads; no job-data XHR exists.
- Search pages have no JSON-LD. Detail pages have one `JobPosting` JSON-LD
  block, but it covers a single job and does not replace the detail request.
- Detail URL variants (`<id>.json`, `?format=json`, `?print=1`, `?amp`,
  `?layout=simple`, `?ajax=1`, `/print`, `/amp`) all return the same 62 KB HTML;
  `/api/job/<id>` and `/api/jobs/<id>` return 403. There is no light or JSON
  detail endpoint.

## Performance notes

- Every detail record needs one page request. At 200 jobs that is 200 requests,
  and the site rate-limits bursts with a new challenge.
- Search pages are fetched four at a time after page 1; the earlier sequential
  loop spent about 2.6 s per page.
- The WAF session is cached in the named key-value store `daijob-session` for
  five minutes. A run inside that window skips the browser bootstrap.
- Detail records are cached in the named store `daijob-details` for seven days.
  Repeat runs skip page requests for jobs already collected and only fetch new
  or expired records.
- Detail concurrency was tested at 20: 45 details produced 5 card fallbacks and
  a session refresh. A cloud run at 12 concurrency finished 100 details in 5m48s
  with 52 card fallbacks. Concurrency 8 is the reliable default. Card-only mode
  (`collectDetails: false`) avoids the detail requests entirely and is the fast
  path for large result sets.
- Measured on 2026-12-10: 30 details cold (browser bootstrap, no cache) took
  95 s; the same run again took 25 s with the session and all 30 details from
  cache. 100 cards took 22 s with a warm session and 32 s cold.

## Failure log

- 2026-12-10: search and detail returned `202` with `gokuProps` to every HTTP
  profile. Cause: AWS WAF challenge protecting all HTML. Fix: headful Chrome
  bootstrap, reuse `aws-waf-token`, verify the cookie before extraction.
- 2026-12-10: rapid direct probes (31 feed IDs) produced `405` with
  `x-amzn-waf-action: captcha`. Cause: WAF rate/volume rule. Fix: one browser
  bootstrap and one request per page/detail, no endpoint scanning.
- 2026-12-10: `location_select` returned empty with `aa`/`la`. Cause: wrong
  params. Fix: `select_obj` + `parent_id`, confirmed 56 countries and 47
  prefectures.
