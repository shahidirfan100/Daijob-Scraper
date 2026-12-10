Collect current Daijob jobs from the public Atom feed and save one dataset item per listing with the title, company, description, listing URL, and update time. Recruiters, job seekers, and market researchers use it to build spreadsheets and dashboards without opening each posting on the [Daijob job board](https://www.daijob.com/) by hand.

## What does Daijob Scraper do?

It downloads the Daijob jobs feed, parses each entry, and stores the result in the Apify dataset. By default it saves every job in the feed; set `results_wanted` to keep a smaller number. Each record answers four questions: who is hiring, what the role is, what the job involves, and where to read the original posting.

## Why use Daijob Scraper?

Manual collection means clicking through dozens of listings and copying text into a sheet. This Actor does that pass once per run and returns a table you can filter, sort, or export.

- The English feed (`/en/jobs/feed/0/feed.atom`) and the Japanese feed (`/jobs/feed/0/feed.atom`) both work, so you can collect bilingual listings or the Japanese-only set.
- Records keep a stable `job_id` taken from the listing URL, which makes repeat runs easy to compare and deduplicate.
- `company` and `title` are split from the feed title, so you can group by employer without cleaning the text yourself.
- Job descriptions arrive twice: readable plain text in `description_text` and lightly cleaned markup in `description_html`.
- `results_wanted` caps a run when you need a smaller sample, and leaving it empty keeps every job in the feed.
- No login, API key, or browser is required, and a run finishes in seconds.

## How do you run Daijob Scraper?

1. Open the Actor in Apify Console and keep the default input, or paste a Daijob feed URL into `Feed URL`.
2. Set `Maximum number of jobs` only if you want fewer listings than the feed contains. Leave it empty to collect all of them.
3. Click Start. When the run finishes, open the Dataset tab to see one row per job.

The smallest valid input is an empty object, which collects the whole feed. To keep five listings:

```json
{
  "results_wanted": 5
}
```

That input uses the English feed. The default `startUrl` is `https://www.daijob.com/en/jobs/feed/0/feed.atom`, and leaving it out gives the same result.

## What data does it return?

One dataset item is one job listing. The field names come from the feed, so they describe the feed entry rather than the full detail page.

| Field | Type | Description |
|-------|------|-------------|
| `job_id` | String | Daijob job identifier from the listing URL, for example `1571730`. |
| `atom_id` | String | Atom entry ID, useful as a second stable key. |
| `source` | String | Always `atom-feed`. |
| `locale` | String | `en` for the English feed, `ja` for the Japanese feed. |
| `url` | String | Listing URL on Daijob. |
| `feed_url` | String | Feed the record came from. |
| `title` | String | Job title, with the company prefix removed when the feed provides one. |
| `company` | String | Employer name. Missing when the feed title has no ` - ` separator. |
| `feed_title_raw` | String | Full feed title before the company and title split. |
| `updated_at` | String | Feed timestamp of the last listing update, in ISO 8601 format. |
| `description_text` | String | Job description as plain text. |
| `description_html` | String | Description with paragraphs, line breaks, bold, and links kept. |

Fields are omitted when the feed leaves them empty, so not every record has every key. Salary, location, industry, and language-level fields are not part of the feed and are not collected.

## What inputs does it accept?

| Input | Type | Default | Description |
|-------|------|---------|-------------|
| `startUrl` | String | `https://www.daijob.com/en/jobs/feed/0/feed.atom` | Daijob Atom feed URL. Only `www.daijob.com` feed URLs are accepted. |
| `results_wanted` | Integer | All jobs | Optional cap. Leave empty to keep every job in the feed. |
| `proxyConfiguration` | Object | `{}` | Optional Apify Proxy settings. The feed usually runs without a proxy. |

The Actor does not accept search result pages, detail page URLs, keyword filters, or location filters. Daijob's search page accepts `keywords` and `working_a_locations[]`, but AWS WAF serves a CAPTCHA instead of results to HTTP clients, so those filters cannot work without a browser. A search, detail, or filtered feed URL (one with a query string) is rejected with a clear error instead of returning an empty dataset.

## Example runs

Collect the newest 10 English listings:

```json
{
  "startUrl": "https://www.daijob.com/en/jobs/feed/0/feed.atom",
  "results_wanted": 10
}
```

Collect Japanese listings for local roles:

```json
{
  "startUrl": "https://www.daijob.com/jobs/feed/0/feed.atom",
  "results_wanted": 40
}
```

Collect a single listing for a quick check:

```json
{
  "results_wanted": 1
}
```

## Sample output

One record from a real run, with the two description fields shortened:

```json
{
  "job_id": "1571730",
  "atom_id": "tag:www.daijob.com,2026-12-09:job/1571730",
  "source": "atom-feed",
  "locale": "en",
  "url": "https://www.daijob.com/en/jobs/detail/1571730",
  "feed_url": "https://www.daijob.com/en/jobs/feed/0/feed.atom",
  "title": "[Urgent Recruitment] AI Product Tester / Contract Employee / Multiple Positions Available",
  "company": "HCL JAPAN LTD./株式会社エイチシーエル・ジャパン",
  "feed_title_raw": "HCL JAPAN LTD./株式会社エイチシーエル・ジャパン - [Urgent Recruitment] AI Product Tester / Contract Employee / Multiple Positions Available",
  "updated_at": "2026-12-09T09:41:43+09:00",
  "description_text": "We are seeking an AI Product Tester/AI Evaluator to evaluate the Japanese language quality of our AI products. ...",
  "description_html": "We are seeking an AI Product Tester/AI Evaluator to evaluate the Japanese language quality of our AI products.<br> <br> ..."
}
```

## What affects the results?

- Feed size: the Atom feed carries 40 entries, so 40 is the practical maximum even if `results_wanted` is higher.
- Feed freshness: `updated_at` shows when Daijob last changed a listing. Rerunning the Actor later returns the current feed, not a historical archive.
- Deduplication: entries with the same `job_id` are saved once per run.
- Title parsing: the Actor splits the feed title at the first ` - `. When no separator exists, the whole string goes to `title` and `company` is omitted.
- Empty pages: feed page numbers other than `0` are empty, and the Actor fails with a message instead of saving zero records.

## How do you export or connect the data?

Download a run from the Dataset tab as JSON, CSV, Excel, XML, or HTML. To pull results from code or another system, use the [Apify dataset API](https://docs.apify.com/api/v2/dataset-items-get) with your run's dataset ID. For scheduled collection, set up an [Apify schedule](https://docs.apify.com/platform/schedules) and connect the dataset to Google Sheets, Airtable, or a webhook through [Apify integrations](https://docs.apify.com/platform/integrations).

## Frequently asked questions

### Does it scrape full job detail pages?

No. It reads the feed, so records contain the fields Daijob publishes there. The detail page has extra salary, location, and language fields, but the site blocks scripted access to those pages, so the Actor does not claim them.

### Why are salary and location missing?

Those fields live on the detail page, not in the feed. The feed description sometimes mentions pay or place in the text, but the Actor does not guess values or invent fields.

### Why does it stop at 40 jobs?

The feed endpoint currently lists 40 jobs per page, and page 1 and later are empty. A run with `results_wanted` above 40 still saves at most 40.

### How do I collect Japanese listings?

Use `https://www.daijob.com/jobs/feed/0/feed.atom` as `startUrl`. Records are then tagged with `"locale": "ja"` and titles and descriptions stay in Japanese.

### Can I filter by keyword or location?

Not with this Actor. Daijob's search URL supports a `keywords` parameter and `working_a_locations[]` for location IDs, but the search page answers HTTP clients with an AWS WAF CAPTCHA, so no results come back. The feed carries the full current list and has no filter parameters of its own.

### Can I use a Daijob search URL?

No. Only Atom feed URLs are supported, and other Daijob URLs stop the run with an error that names a working feed URL. Search and detail pages are blocked for HTTP clients.

### Can I run it on a schedule?

Yes. Create a schedule in Apify Console with the input you want, and each run overwrites only that run's dataset. Leave `results_wanted` empty to capture the full feed.

## Support

Open an issue on the Actor's GitHub repository or send a message through Apify Console. Include the run ID and the input you used so the problem can be reproduced.

## Legal notice

Daijob publishes this feed for public consumption. Use the data for lawful purposes, respect Daijob's terms of service and robots policy, and do not republish full job descriptions without checking the source rights.
