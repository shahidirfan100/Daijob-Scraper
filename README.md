Search Daijob jobs by keyword and location, then save one dataset item per listing with the title, company, salary, language levels, full description, and apply link. Recruiters, job seekers, and market researchers use it to collect English-language openings at Japanese and international employers without opening each posting by hand.

## What does Daijob Scraper do?

It runs a Daijob search, walks the result pages, and opens each job page when detail collection is on. You give it a keyword, a location, or both; the Actor returns structured records for every matching job, up to the number you ask for. Records cover salary, location path, job type, industry, language requirements, working hours, holidays, and the application link.

## Why use Daijob Scraper?

Collecting Daijob listings by hand means paging through results and copying fields one job at a time. This Actor does the whole pass in one run.

- Keyword search accepts a free-word query, so you can track roles such as engineer, marketing, or bilingual sales.
- Location search understands Daijob's own hierarchy: regions such as Europe, countries such as Japan or Singapore, and Japanese prefectures such as Tokyo or Osaka.
- Detail pages provide salary, English and Japanese levels, job type, industry, full description, working hours, holidays, nearest station, and apply and save links.
- Detail collection is off by default, so a first run returns title, company, location, salary, and a description snippet without opening each job page.
- Every record carries a stable `job_id` and canonical URL, so repeat runs are easy to compare and deduplicate.
- Result pages are followed automatically, so a broad search can collect every matching job, not only the first page.

## How do you run Daijob Scraper?

1. Enter a keyword, a location, or both. Leave both empty for the newest English-language jobs.
2. Set `Maximum number of jobs`. Use `0` to collect every match.
3. Leave `Collect job details` off for the fastest run, or turn it on for full descriptions, requirements, and apply links.
4. Click Start, then open the Dataset tab.

The smallest useful input:

```json
{
  "keyword": "engineer",
  "location": "Tokyo",
  "results_wanted": 20
}
```

## What data does it return?

One dataset item is one job listing.

With detail collection off (the default), each record contains `job_id`, `source`, `locale`, `url`, `search_url`, `title`, `company`, `location`, `salary`, `japanese_level`, and a description snippet. The remaining fields are added when `Collect job details` is on.

| Field | Type | Description |
|-------|------|-------------|
| `job_id` | String | Daijob job identifier from the listing URL. |
| `source` | String | `search-detail-html` when details were collected, `search-card` for card-only records. |
| `locale` | String | `en` for the English board. |
| `url` | String | Canonical job page URL. |
| `search_url` | String | Search page that produced the record. |
| `title` | String | Job title. |
| `company` | String | Employer name. |
| `job_types` | Array | Job categories, such as IT QA or Sales. |
| `industry` | String | Industry classification. |
| `location` | String | Location path, for example `Asia / Japan / Tokyo / Minato`. |
| `location_path` | Array | The same path as separate values. |
| `description_text` | String | Full job description as plain text. |
| `description_html` | String | Description with line breaks, paragraphs, lists, and links. |
| `company_info` | String | Company information from the job page. |
| `working_hours` | String | Working hours when listed. |
| `job_requirements` | String | Requirements and qualifications. |
| `english_level` | String | Required English level. |
| `japanese_level` | String | Required Japanese level. |
| `chinese_level` | String | Required Chinese level when listed. |
| `salary` | String | Salary text as published. |
| `other_salary_description` | String | Additional pay and benefit notes. |
| `holidays` | String | Holidays and leave. |
| `job_contract_period` | String | Contract or employment period. |
| `nearest_station` | String | Nearest station and work location notes. |
| `apply_url` | String | Application link. |
| `like_url` | String | Save-to-folder link. |
| `detail_page_title` | String | Full page title from the job page. |

Fields that Daijob does not publish for a job are omitted. Card-only records contain `job_id`, `source`, `locale`, `url`, `search_url`, `title`, `company`, `location`, `salary`, `japanese_level`, and `description_text`.

## What inputs does it accept?

| Input | Type | Default | Description |
|-------|------|---------|-------------|
| `keyword` | String | empty | Free-word search. Leave empty for the newest jobs. |
| `location` | String | empty | Daijob location name: region, country, or Japanese prefecture. |
| `startUrl` | String | English search page | Default English search page, or a custom English search result or job detail URL. A custom URL must be used alone; the default is ignored when a keyword or location is present. |
| `results_wanted` | Integer | `40` | Maximum jobs to collect. `0` collects every match. |
| `collectDetails` | Boolean | `false` | Turn on to open each job page for the full record. Off returns card data only. |
| `proxyConfiguration` | Object | Apify Proxy, residential Japan | Japanese proxy for the run. Replace it with your own Japanese proxy if you prefer. |

Use one search mode per run: keyword, location, or a custom `startUrl`. The default `startUrl` is ignored when a keyword or location is present. A custom `startUrl` combined with a keyword or location stops the run with an error.

A Japanese network is required. The default proxy configuration routes the run through Apify Proxy residential in Japan. If you supply your own proxy, keep it fixed for the whole run so all requests use the same connection.

Only English Daijob pages are supported. A URL outside `https://www.daijob.com/en/` is rejected, and Japanese-language pages are not parsed.

## Example runs

Search a keyword across Japan:

```json
{
  "keyword": "marketing",
  "location": "Japan",
  "results_wanted": 100
}
```

Collect every English job in Singapore:

```json
{
  "keyword": "",
  "location": "Singapore",
  "results_wanted": 0
}
```

Collect a fast list without opening job pages:

```json
{
  "keyword": "engineer",
  "results_wanted": 200,
  "collectDetails": false
}
```

Card-only mode returns title, company, location, salary, Japanese level, and a description snippet. Use it when you need the whole list quickly.

Run a saved search URL with all of its filters, starting from page 2:

```json
{
  "startUrl": "https://www.daijob.com/en/jobs/search_result?working_a_locations[]=230&working_a_locations[]=102&keywords=engineer&page=2",
  "results_wanted": 20
}
```

Fetch a single job:

```json
{
  "startUrl": "https://www.daijob.com/en/jobs/detail/1571730",
  "collectDetails": true
}
```

## Sample output

One record from a real run with detail collection on, with long sections shortened:

```json
{
  "job_id": "1571730",
  "source": "search-detail-html",
  "locale": "en",
  "url": "https://www.daijob.com/en/jobs/detail/1571730",
  "search_url": "https://www.daijob.com/en/jobs/search_result?keywords=engineer&working_a_locations%5B%5D=230&working_a_locations%5B%5D=102&working_a_locations%5B%5D=118&page=1",
  "title": "[Urgent Recruitment] AI Product Tester / Contract Employee / Multiple Positions Available",
  "company": "HCL JAPAN LTD./株式会社エイチシーエル・ジャパン",
  "job_types": ["IT (Mainframe) - QA/Quality Control/Testing Engineer", "IT (Other) - Other"],
  "industry": "IT Consulting",
  "location": "Asia / Japan / Tokyo / Minato",
  "location_path": ["Asia", "Japan", "Tokyo", "Minato"],
  "description_text": "We are seeking an AI Product Tester/AI Evaluator to evaluate the Japanese language quality of our AI products. ...",
  "description_html": "<p> We are seeking an AI Product Tester/AI Evaluator ...",
  "working_hours": "9:00 - 18:00",
  "english_level": "Business Conversation Level (TOEIC 735-860)",
  "japanese_level": "Native Level",
  "salary": "JPY - Japanese Yen JPY 5000K - JPY 6000K",
  "holidays": "Complete two-day weekend (Saturday, Sunday, and public holidays) Paid leave ...",
  "job_contract_period": "Contract employee employment",
  "nearest_station": "Roppongi 1-chome Tameike-Sanno Station Work location: HCL Tokyo Office.",
  "apply_url": "https://www.daijob.com/en/member/gotoapply/1571730",
  "like_url": "https://www.daijob.com/en/member/gotofolder/1571730"
}
```

## What affects the results?

- Keyword matching follows Daijob's own search, including company and skill terms.
- Location names must exist in Daijob's list. A misspelled place stops the run with a message naming the accepted examples instead of returning unrelated jobs.
- `results_wanted` caps the run after deduplication. `0` means every page.
- Pagination stops when Daijob has no more result pages or every job on a page was already seen.
- If one detail page fails to open, the Actor keeps that job as a card record and continues. The run summary reports how many detail pages failed.
- Detail collection opens one page per job. A 200-job detail run makes 200 page requests, so card-only mode is much faster for large lists.
- Repeat runs reuse job details collected in the last seven days, so scheduled runs only fetch new jobs.
- Salaries stay in the text Daijob publishes. The Actor does not convert currencies or estimate missing pay.
- Jobs change and close. A record reflects the page at run time, not a guarantee that the role is still open.

## How do you export or connect the data?

Download a run from the Dataset tab as JSON, CSV, Excel, XML, or HTML. To pull results from code, use the [Apify dataset API](https://docs.apify.com/api/v2/dataset-items-get). For recurring collection, create an [Apify schedule](https://docs.apify.com/platform/schedules) and connect the dataset to Google Sheets, Airtable, or a webhook through [Apify integrations](https://docs.apify.com/platform/integrations).

## Frequently asked questions

### Does it collect Japanese-language job pages?

No. It uses the English Daijob board under `/en/`. Japanese pages use different field labels, and the Actor rejects URLs outside the English board rather than returning partial records.

### Can I search several keywords at once?

Run the Actor once per keyword, or use `startUrl` with a search URL that you built in the browser. Each run produces one dataset, so separate runs keep keywords easy to compare.

### Why did my location return no jobs?

The location may be valid but have no English-language postings for that keyword. Remove the keyword, widen the location (for example Japan instead of Tokyo), or try another place.

### What does `0` mean for `Maximum number of jobs`?

It removes the cap. The Actor follows result pages until Daijob has no more matches. Use a number when you want a predictable run cost.

### Are apply links usable directly?

`apply_url` points to Daijob's application flow and may require a Daijob account. The Actor never logs in, saves, or applies to a job.

### Do I need a Japanese proxy?

Daijob limits some networks, and a run from outside Japan may stop at a verification page. The default input already uses a Japanese residential proxy through Apify Proxy. You can replace it with your own Japanese proxy.

### Can I run it on a schedule?

Yes. Create a schedule in Apify Console with the inputs you want. Each run writes to its own dataset, so pair it with incremental comparison or a webhook if you need only new jobs.

## Support

Open an issue on the Actor's GitHub repository or send a message through Apify Console. Include the run ID and the inputs you used.

## Legal notice

Daijob publishes these listings for public view. Use the data for lawful purposes, respect Daijob's terms of service and robots policy, and do not republish full job descriptions without checking the source rights.
