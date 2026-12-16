# Pocket Ledger

Pocket Ledger is an installable desktop and mobile Progressive Web App (PWA) money tracker with a local SQLite database and a rule-based ANTLR chat. It starts with 149 fictional transactions. Switch the **Active ledger** to **My ledger** to start recording your own. Entries, calculations, and chat work offline after the first successful load.

**Data & backups** provides unified **Export data… / Import data…** across standard `.zip` (`backup.json` + `transactions.csv`), 7-Zip/WinRAR AES-256 password `.zip`, high-security `.pledger`, and CSV spreadsheets (`.csv`, `.zip`, password `.zip`, `.csv.pledger`, `.csv.gz`), plus automatic local checkpoints, deleted-entry recovery, and retained edit history.

## Install on mobile (Android & iOS)

No Android Studio or app store build is needed. Host the built static app over HTTPS and open it on your phone:

- **Android (Chrome / Edge)**: Tap **Install** in the top bar (or browser menu → **Install app**). Pocket Ledger installs to your home screen with app shortcuts and runs full-screen offline.
- **iPhone / iPad (Safari)**: Tap **Install** in the top bar for the guided steps, or tap Safari's **Share** button → **Add to Home Screen**.

All mobile entries stay stored locally in SQLite on your phone. Use **Backups → Export data… / Import data…** whenever you want to move or merge records between your phone and desktop.

## Run locally

Use Node.js 22.12 or later and a current browser such as Chrome, Edge, Firefox, or Safari. From the `pocket-ledger` folder on Windows:

```powershell
npm.cmd ci
npm.cmd run dev
```

Open [the local app](http://127.0.0.1:5173). Run `npm.cmd test` for grammar, calculation, SQLite, migration, merge, CSV, session, and crypto pack tests, or `npm.cmd run build` to prepare the static app in `dist/`. On macOS or Linux, use `npm` in place of `npm.cmd`. The development server serves a built snapshot: rerun `npm.cmd run build` after changing source and reload the page to pick up its new service worker.

The generated lexer and parser are checked in under `web/generated/`. Java is needed only when you change the grammar and want to regenerate them. Install Java 11 or later, place [the ANTLR 4.13.2 JAR](https://www.antlr.org/download.html) at `.tools/antlr-4.13.2-complete.jar` (or set `MONEY_CHAT_ANTLR_JAR` to its path), and run `npm.cmd run grammar`. The script generates the lexer first, then the parser using the lexer's token vocabulary. Edit the `.g4` sources rather than the generated JavaScript.

## Docker

Build and run the static app in an unprivileged container on port `8080`:

```powershell
docker build -t pocket-ledger .
docker run --rm -p 8080:8080 pocket-ledger
```

Then open `http://127.0.0.1:8080`.

## Verification

```powershell
npm.cmd test
npx.cmd playwright install chromium firefox webkit
npm.cmd run test:browser
```

The Windows browser suite covers Chromium, installed Microsoft Edge, and Firefox. On macOS/Linux it also includes WebKit with persistent profiles (ephemeral WebKit contexts do not support OPFS). Windows WebKit exposes OPFS but its SyncAccessHandle backend fails, so it is excluded there. Use `npm.cmd run test:browser -- --project=chromium` to run just Chromium. Real Safari on macOS still needs verification before claiming Safari support.

Java is only needed to regenerate the ANTLR parser. The web app needs no backend process or external credentials.

## Functional requirements

| Requirement | Expected behavior |
| --- | --- |
| Record transactions | Add, edit, and delete income and expenses. An entry has a description, date, category, type, and positive amount in USD. |
| View the ledger | See recent entries on the overview or open Transactions to browse the full list. Filter by month or all dates, and by income or expense in Transactions. |
| See totals | Show recorded income, spending, and net savings for the selected period. Net savings equals income minus expenses and can be negative. |
| See spending categories | Group expenses by category and show each category’s amount and share of total spending. |
| Ask a spending question | Return the expense total for a specific day, month, or year, with an optional category. |
| Ask a savings question | Return net savings for the requested period, or all dates when the question has no period. Show the income and expenses behind it. |
| Ask for the top spending category | Rank categories by total expenses during the requested period, or across all dates when the question has no period. Report a tie when multiple categories share the highest total. |
| Compare monthly spending | Show the recorded expense totals for two calendar months and how much higher or lower the first total was. |
| Inspect matching transactions | Open the entries used for a chat answer. A comparison lists the expense entries separately for each month. |
| Handle unsupported questions | Show an example when the grammar cannot read a question. Explain when a date is invalid or the period has no matching entries. |
| Start with sample data | Load 149 fictional entries in a separate sample ledger. All personal and sample data stays local on this device. |

## Technical requirements

- The browser runs JavaScript and the ANTLR4 runtime. [MoneyChatLexer.g4](grammar/MoneyChatLexer.g4) defines tokens and [MoneyChatParser.g4](grammar/MoneyChatParser.g4) defines the supported English question patterns. AST construction, semantic analysis, evaluation, and response formatting run as separate stages described below.
- Amounts are stored in integer cents. Dates are stored as `YYYY-MM-DD`. Relative dates use the browser’s local calendar.
- Transactions are stored in SQLite WASM in a dedicated worker, persisted to the browser's origin-private file system using the OPFS SAH pool VFS. One tab owns the database at a time. Other tabs show a retry message. No in-memory fallback pretends to save records.
- Existing `localStorage` ledgers migrate atomically once. Original values stay untouched as a recovery source. Malformed records stop migration with a visible error.
- Dashboard totals and ANTLR chat query the same local engine. The service worker caches every app module, including the parser, runtime, and SQLite WASM, for offline restart.
- Clearing browser site data removes the local database, checkpoints, and cached app. Export backups regularly. All financial data stays strictly on this device.
- Personal ledgers support up to 200,000 records (including deletion markers); each amount is at most 999,999,999 cents. Totals remain within JavaScript's safe integer range. USD is the only supported currency.

## Chat language pipeline

```text
Question -> Lexer -> Tokens -> Parser -> Parse tree -> AST
         -> Semantic analysis -> Validated query -> Evaluation -> Formatted answer
```

| Component | Responsibility |
| --- | --- |
| [MoneyChatLexer.g4](grammar/MoneyChatLexer.g4) | Recognize keywords, categories, months, numeric dates, and punctuation. Keywords have explicit token names. |
| [MoneyChatParser.g4](grammar/MoneyChatParser.g4) | Combine tokens into spending, savings, top-category, and comparison questions using `tokenVocab=MoneyChatLexer`. |
| [parser.js](web/parser.js) | Normalize input, run the generated lexer and parser, and report lexical or syntax errors. |
| [ast.js](web/ast.js) | Turn a successful parse tree into plain AST nodes, retaining omitted years, relative periods, and category aliases. No calendar resolution or ledger access occurs here. |
| [semantic.js](web/semantic.js) | Resolve periods against the selected month and local calendar, normalize categories, reject impossible dates, and enforce comparison constraints. Return a validated query or an error. |
| [query.js](web/query.js) | Execute a validated query against either the SQLite worker or in-memory arrays, calculate totals in cents, and identify tied top categories without response text. |
| [chat.js](web/chat.js) | Connect the stages and format the result for the chat UI. The existing `parseQuestion()` and `answerQuestion()` APIs remain available. |

For example, `Spending on groceries in November` becomes this unresolved AST:

```js
{
  type: 'SpendingQuery',
  period: { type: 'NamedPeriod', month: 'november', year: null, day: null },
  category: { type: 'CategoryFilter', name: 'groceries' }
}
```

With November 2026 selected, semantic analysis resolves it to:

```js
{ intent: 'spending', prefix: '2026-11', category: 'Food & drink' }
```

AST roots are `SpendingQuery`, `SavingsQuery`, `TopSpendingQuery`, and `ComparisonQuery`. A comparison has two `periods`; other roots have a nullable `period`, and a spending query also has a nullable `category`. Period nodes are `NamedPeriod`, `DatePeriod`, `MonthPeriod`, `YearPeriod`, or `RelativePeriod`. Relative values retain the grammar spelling, such as `lastmonth`, until semantic analysis resolves them. A syntactically valid date such as February 29, 2026 can appear in the AST and is rejected by semantic analysis before evaluation.

`npm.cmd test` runs the end-to-end chat regressions plus tests of tokenization, AST construction, semantic validation, and evaluation boundaries.

## Example questions

| Ask in the sample ledger | Answer |
| --- | --- |
| How much did I spend on November 13, 2026? | $180.85 |
| How much did I spend in October 2026? | $1,415.75 |
| How much did I spend in 2025? | $1,404.95 |
| How much did I spend on food in November 2026? | $375.20 |
| How much did I save? | $26,704.00 across all dates |
| How much did I save in November 2026? | $2,589.55 |
| What did I spend the most on? | Housing at $10,800.00 across all dates |
| What did I spend the most on in November 2026? | Housing at $900.00 |
| Compare November 2026 to October 2026 | $1,661.95 versus $1,415.75, or $246.20 more in November |

Spending totals without a period use the dashboard selection. Savings and top-category questions without a period use all dates in the active ledger. A month or named date without a year uses the selected month’s year, or the current year if **All dates** is selected. The chat accepts year-first dates such as `2026-11-9` and `2026-11-09`, months such as `2026-9` and `2026-09`, and phrases such as **today**, **yesterday**, **this month**, **last year**, and **all time**.

You can also ask “Did I spend more this month than last month?” The chat compares recorded calendar-month totals, so the current month’s total reflects entries so far. A comparison such as “Compare October and November 2025” applies the stated year to both named months. Select **View matching transactions** under an answer to inspect the entries it used.

## Sample data

[sample-transactions.json](web/sample-transactions.json) contains 149 USD demo entries from November 2025 and every month from January through November 2026. The added months include recurring income and bills, along with expenses such as groceries, transport, entertainment, and healthcare. The entries were curated from the open-source synthetic generator, with dates and categories arranged for the demo and amounts scaled to illustrative USD values. [Upstream source](https://github.com/esaipavan/synthetic-finance-data/tree/b62a4ca4253d0595bff51a810db3e45357bcb597) · [MIT license](web/sample-data-license.txt)
