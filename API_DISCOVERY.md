## Existing Actor Audit

- Current source: Atom feed at `https://www.daijob.com/en/jobs/feed/0/feed.atom`
- Current extracted fields: `job_id`, `atom_id`, `feed_entry_index`, `source`, `feed_title_raw`, `url`, `link_rel`, `title`, `company`, `updated_at`, `summary_type`, `location`, `job_type`, `salary_text`, `summary_html_raw`, `description_html`, `description_text`
- Current issues:
  - Feed summaries are truncated and omit most job metadata.
  - `location`, `job_type`, and `salary_text` are inferred heuristically and are often incomplete.
  - No detail-page enrichment, so many records have missing fields that exist on the site.
  - Atom feed pagination is not a reliable high-coverage source for the full searchable catalog.

## URLScan Discovery

Scans reviewed:

- Search page: `https://urlscan.io/api/v1/result/0197d20f-a6fb-74aa-b365-97062b44c99d/`
- Detail page: `https://urlscan.io/api/v1/result/0197da74-0479-724c-8193-a144bdc859d2/`

Candidate endpoints found:

| Endpoint | Purpose | Data Quality | Score |
|---|---|---:|---:|
| `/en/jobs/feed/0/feed.atom` | Atom feed | Truncated summaries only | 20 |
| `/jobs/location_select` | Search form helper | Lookup HTML only, not jobs | 15 |
| `/jobs/currency_select_min` | Search form helper | Lookup HTML only, not jobs | 15 |
| `/jobs/currency_select_max` | Search form helper | Lookup HTML only, not jobs | 15 |
| `/{lang}/{memberId}/members/jobfolder/create` | Member action endpoint | Not job data | 10 |
| `/{lang}/{memberId}/members/jobfolder/remove` | Member action endpoint | Not job data | 10 |

No discovered endpoint returned rich paginated job JSON. No candidate reached the required score of 50.

## Selected Fallback Source

- Endpoint: `https://www.daijob.com/en/jobs/search_result?job_post_language=1&page=<n>`
- Method: `GET`
- Auth: None
- Pagination: `page` query parameter
- Detail enrichment endpoint: `https://www.daijob.com/en/jobs/detail/<jobId>`
- Method: `GET`
- Auth: None

## Available Fields From Fallback

Listing pages provide:

- job detail URLs
- page navigation
- enough identifiers to drive detail crawling

Detail pages provide the richer dataset needed for the rewrite:

- `company`
- `title`
- `job_types`
- `industry`
- `location` hierarchy
- `job_description`
- `company_info`
- `working_hours`
- `job_requirements`
- `english_level`
- `japanese_level`
- `salary`
- `other_salary_description`
- `holidays`
- `job_contract_period`
- `nearest_station`
- apply URL
- like URL

## Selected Implementation

- Listing source: search result HTML pages fetched directly over HTTP
- Enrichment source: detail HTML pages fetched concurrently over HTTP
- Transport: direct HTTP requests via Crawlee / got-scraping stack
- Reason: this is the richest publicly accessible source discovered by URLScan and live inspection, and it avoids the broken Atom-feed pattern while still maximizing output fields.

## Current state (2026-12-10)

- Daijob now answers every HTML page (`/`, search results, detail pages) with an AWS WAF challenge response (`HTTP 202`, `gokuProps` script). The same response appeared with got-scraping, so this is a site change, not a client issue.
- Only `/en/jobs/feed/0/feed.atom` and `/jobs/feed/0/feed.atom` return data without a browser. Each lists up to 40 jobs; `/feed/1/feed.atom` and later pages are empty.
- The Actor was rewritten to read the Atom feed only, with impit as the HTTP client. Search and detail inputs were removed because they cannot succeed without a browser.
