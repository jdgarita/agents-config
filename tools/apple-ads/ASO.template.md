# ASO

The current App Store and Apple Ads configuration of this app. Update it when something changes. Dated reports, experiments and history live elsewhere; link them under "Related documents".

Copy this file to `docs/ASO.md` in the app's repo and replace the example values.

## App

- Name: Example App
- App Store ID (adamId): 1234567890
- Main countries: US, JP
- What it does, in one sentence:
- Who it is for:

## Current metadata

What is live in the App Store now. The keyword field allows 100 characters, separated by commas without spaces.

| Locale | Title (30) | Subtitle (30) | Keyword field (100) |
|---|---|---|---|
| en-US | | | |
| ja | | | |

## Target keywords

One table per country. Say where each number comes from: popularity and difficulty differ between tools.

### US

| Keyword | Popularity | Difficulty | Rank | Date | Source |
|---|---|---|---|---|---|
| | | | | | |

### JP

| Keyword | Popularity | Difficulty | Rank | Date | Source |
|---|---|---|---|---|---|
| | | | | | |

## Apple Ads

The block below is read by the `ads-analyst` tool. Keep exactly one in this file. `targetCpa` is the most you want to pay for one install, in `currency`; use `null` until it is decided. Optional: `"targetCpaByCountry": { "JP": 4 }` for countries with their own target.

```json apple-ads
{
  "name": "Example App",
  "adamId": "1234567890",
  "currency": "USD",
  "countries": ["US", "JP"],
  "targetCpa": null,
  "brandTerms": ["example app"],
  "competitorTerms": []
}
```

How the target CPA was chosen:

### Campaigns

| Campaign | Purpose | Countries | Match types | Daily budget |
|---|---|---|---|---|
| | | | | |

### Brand, competitor and negative terms

- Brand: why each term is in `brandTerms`. The tool does not suggest a listed spelling as a negative, but it does not recognise other spellings: list each one, such as with and without accents, in hiragana and in katakana, or with a symbol such as ™.
- Competitors: which ones, and whether bidding on them is allowed.
- Negatives: terms that are not relevant for this app, and why.

## App-specific rules

- Words or claims this app must not use:
- Changes that need approval:

## Related documents

- Reports:
- Experiments:
