# Code guide

How the app is built, where to find things, and the reasons behind the main decisions.

## Overview

One Node process serves the API and the built React screens. Data is in SQLite files: one for the logins, and one separate file for each account's invoices.

```
Browser (React)  →  server/app.js  →  server/services/*  →  the account's SQLite file
        └──────── shared/* (GST rules, used by both sides) ────────┘
```

| Folder | Contents |
|---|---|
| `shared/` | Rules without any I/O: GSTIN checksum, GST rates, tax, money, dates, amount in words |
| `server/app.js`, `server/routes/access.js` | Every route; `access.js` has those for signing in and the account. Each one validates the input, calls a service and sends the result |
| `server/validation.js` | The shape of every input, with the message for each mistake |
| `server/services/` | The business logic and SQL, one file for each subject |
| `server/accounts.js`, `accounts.sql` | Logins: recovery codes, the lock, and finding each account's book |
| `server/checkNode.js` | Explains which Node.js version is needed, before the database library can crash |
| `server/passwords.js` | Hashes and checks passwords |
| `server/emailCodes.js`, `server/mailer.js` | The 6-digit codes, and sending mail |
| `server/auth.js` | The session cookie |
| `server/schema.sql` | The database of one book |
| `server/migrations/`, `server/migrate.js` | The steps that bring an older database up to date |
| `server/store.js` | Opens a book, makes backups, restores them |
| `client/src/pages/` | One file for each screen |
| `client/src/components/` | Parts that several screens use |
| `client/src/motion.js` | The settings behind every animation |
| `client/src/styles/` | `app` has colours and basic parts, `layout` the frame and sign-in, `screens` single screens, `paper` the invoice |
| `tests/` | `rules` tests `shared/`. The others start the real app and call its API |

## What happens when an invoice is created

1. `InvoiceEditor.jsx` shows a live preview with `calculateInvoice` from `shared/tax.js`.
2. It posts the lines, without any totals.
3. `invoiceSchema` in `validation.js` checks the input and returns one message for each wrong field.
4. `createInvoice` in `services/invoices.js` compares the state of the business with the place of supply. The same state means CGST and SGST, another state means IGST.
5. The server runs `calculateInvoice` again. It never trusts amounts from the browser.
6. In one transaction, `takeNextNumber` raises the counter and the invoice and its lines are saved. If anything fails, all of it is undone, including the number.

## What happens when someone signs up

1. `POST /api/sign-up` checks the input and that the email and phone number are free. It hashes the password and keeps everything in `email_codes`, not in `users`.
2. `EmailCodes` creates a random 6-digit code and `Mailer` sends it. Only a hash of the code is stored. The browser gets a random `challenge` that stands for this request.
3. `POST /api/sign-up/confirm` compares the code. It works for 5 minutes and five tries. After 60 seconds a new one can be asked for. It creates no account: the sign-up moves to `phone_codes`, and `PhoneCodes` asks the SMS provider (`sms.js`) to send a code.
4. `POST /api/sign-up/phone` lets the provider check the SMS code. The app stores neither the code nor a hash of it.
5. Only now is the account created, in one transaction that also uses up the request. The checks for a free email and number run again, and `UNIQUE` in the database is the final guard.

Without an SMS service (`requirePhone` in `config.js` is false) step 3 makes the account itself, and the number stays unproved. This is the same on a server. The first account that types in such a number keeps it.

**When something fails.** The account, its database and the hash of its recovery code are saved in one transaction, so there is never one without the others. If the answer of the database is lost, `Accounts.create` looks for the new recovery hash: if it is there, the account was saved and the sign up goes on. After that nothing may keep the recovery code from the owner. A session or a sample that cannot be made is logged and reported in the answer (`signedIn`, `sample`), and the answer is still a success.

**The sample.** `addSample` in `services/sample.js` fills only an unused book, in one transaction (one batch on Turso), so a second try can add nothing twice. `hasSample` recognises such a book for good by the reasons in `rate_confirmations`, a table from which nothing can be removed. `shared/sample.js` has the mark for documents.

**Limits.** `AttemptLimiter` counts new accounts for each connection and for the day before one is made, and gives the count back if it was not made. `connectionKey` counts an IPv6 block as one connection.

A number is proved when `phone_verified_at` is set and `phone_verified_by` is `fast2sms`. An unproved number is released to whoever proves it. `POST /api/phone` (password needed) and `/api/phone/verify` add or change a number; the old one stays until the new one is proved.

Fast2SMS checks the latest code sent to a number, so `phone_codes` holds at most one waiting request per number.

## What happens when someone signs in

1. `POST /api/login` checks the password. It sends a code and returns a `challenge`, but no session cookie.
2. `POST /api/login/verify` compares the code. Only then does `startSession` run.
3. An older account without a confirmed email gets a `ticket` first and names an address at `POST /api/login/email`.

`npm run sample` (`scripts/sample.js`) starts the same app on a folder of its own with made-up records. It clears every setting that could reach real records or people.

There are no fixed codes. The tests read the real codes from a fake mail transport and a fake Fast2SMS (`tests/helpers.js`).

## What happens when someone forgets the password

`POST /api/reset` gives the same answer for every address. For a confirmed one, `PasswordResets` makes a random token, stores its hash and emails a link built from `APP_URL`. `POST /api/reset/confirm` uses the token up, changes the password and ends every session and waiting code.

## Decisions

**Money is whole paise.** Decimal fractions such as 0.1 have no exact form in floating point, so sums drift. Integers do not. Quantities are stored as thousandths and rates as basis points (1800 is 18%). `mulDivRound` multiplies with BigInt, because quantity times price can pass the largest safe integer.

**Tax is rounded for each line.** The invoice total, the rate table and the monthly HSN summary are then all sums of the same stored numbers, so they always agree.

**The round-off is separate.** It is stored in its own column and is not part of any tax figure.

**Editing is limited.** `updateInvoice` works only while no payment or note exists and the month is open. It needs a reason and the revision the screen was opened with, keeps the number, and saves the earlier version in `invoice_revisions`. A database trigger refuses deletes, and `UNIQUE (fy, seq)` refuses duplicate numbers even if the code had a mistake.

**Refunds are separate from credit notes.** A credit note lowers what is owed. A refund records money actually returned, never more than the customer has overpaid or the note is worth.

**GST rates have dates.** `RATE_RULES` in `shared/gst.js` says which rates a document of a given date and HSN code may use. Each line stores its own rate, so changing the list never changes an old invoice.

**The catalogue suggests, the owner decides.** `shared/catalogue.js` holds the rates that were read in the notifications. `assessLines` stores for each line whether its rate came from there (`catalogue`) or was confirmed with a reason (`confirmed`). What the owner confirmed stays so when the invoice is edited, also if the catalogue has learned the code since. `ASK_FIRST` lists services whose rate depends on facts the app does not record. To add an entry, read the notification itself, name its serial number in `source`, and change `CATALOGUE_VERSION` and `CATALOGUE_CHECKED`.

**A backdated invoice is a warning, not an error.** Numbers follow the order in which invoices are made, within the financial year of their date. `checkInvoiceDate` tells the editor about a later-dated invoice, and `createInvoice` writes it into the activity log. Whether the date is right is not a question for software.

**Invoices keep a copy of both parties.** `supplier_json` and `customer_json` hold the details from the day of issue. Changing an address later does not change an old invoice.

**Credit notes work on quantities.** `creditLine` takes a share of the stored amounts. The last part takes whatever is left, so a fully credited invoice ends at exactly zero.

**Balances are never stored.** The view `invoice_balances` works them out from the total, credit notes and payments. A stored balance could go wrong; this one cannot.

**A quotation is not a tax document.** It has its own table and number series, can be edited, and never enters a report or the GST summary. **Make invoice** opens the normal invoice editor with its lines. Saving links the two in one transaction, so a quotation becomes at most one invoice.

**A locked month is one date.** `business.locked_until` closes that day and everything before it. `checkMonthIsOpen` is called wherever an invoice, credit note or debit note is created, edited or cancelled. Payments stay possible, because they do not change a GST return.

**The activity log is written in the same transaction as the change.** Either both are saved or neither. Triggers refuse to update or delete its rows.

**The summary checks itself.** `monthlySummary` builds its tables from the lines and compares them with totals taken separately from the invoice headers. The screen shows the result of this check.

**One definition for each summary table.** Its columns have types, such as `money` or `rate`. The screen, the CSV file and the JSON file are all made from that one definition.

**One database file for each account.** The server picks the file from the session, before any query runs. A forgotten `WHERE user_id = ...` can therefore never show one business the invoices of another. A backup is simply that file.

**SQLite, not Postgres.** A few small businesses do not need a database server, and there is nothing else to install.

**The server owns the lock.** `AttemptLimiter` counts an attempt before the password is checked, so many tries at the same moment cannot slip through. The fifth failure locks the login for 10 minutes. The count is in the database, so a restart does not end it. The server sends `retryAfterSeconds`. `useLock` in `hooks.js` only shows the countdown and removes the warning at zero.

**Screens keep their address while they leave.** During a change of screen, the old one is still visible for a moment. `App.jsx` gives `Routes` a fixed `location`, so that the old screen does not load the new screen's data. People who turned on reduced motion in their system see no movement.

**Install without scripts.** `npm run setup` uses `--ignore-scripts`. `better-sqlite3` already contains ready-made files for Windows, macOS and Linux, but npm would otherwise try to compile it.

## GST rules in the code

| Rule | Where |
|---|---|
| GSTIN format and checksum | `gstinProblem` in `shared/gst.js` |
| Invoice number of at most 16 characters, unique in a financial year (rule 46) | `services/numbering.js` |
| Buyer's address needed from ₹50,000 for an unregistered buyer (rule 46) | `createInvoice` |
| Suggested HSN and SAC codes and rates, with their notification | `shared/catalogue.js` |
| Large inter-state B2C sales listed one by one above ₹1 lakh | `largeB2cLimitPaise` in `shared/gst.js` |
| Bill of supply when nothing is taxed (rule 49), invoice-cum-bill of supply for mixed sales to unregistered buyers (rule 46A) | `documentTitle` in `shared/documents.js` |
| Credit note until 30 November after the financial year (section 34) | `creditNoteDeadline` in `shared/dates.js` |
| UTGST in some Union Territories | `stateTaxName` in `shared/gst.js` |

## Security

- Passwords are hashed with scrypt and a random salt. The cost is stored with the hash, and older hashes are renewed at the next sign-in. The database stores only a hash of each session token.
- No route opens a book until the email of the account is confirmed.
- SMS codes are made and checked by Fast2SMS. The key stays on the server.
- Behind a shared proxy address, a connection with over 100 failed sign-ins is slowed only for logins that already failed, so other people are not locked out.
- Codes from email are random, stored as a hash, and stop working after 5 minutes, five wrong tries or one use. Password links work for 15 minutes, once.
- On a hosted or production server without email settings nobody can sign up or sign in. Codes and links are never written to a log there.
- The session cookie is `HttpOnly` and `SameSite=Strict`. Changes from another website are refused by checking `Origin`.
- Five wrong passwords lock that login for 10 minutes. Other accounts are not affected.
- An unknown email or phone number takes as long to refuse as a wrong password.
- Recovery codes have about 99 random bits and are stored as a hash. Each works once.
- All SQL uses bound parameters.
- CSV text that starts with `=`, `+`, `-` or `@` gets an apostrophe, so a spreadsheet does not run it as a formula.
- An uploaded backup is brought up to date in a separate place. Then every table, view and trigger is compared with a new, empty book. One difference and the file is refused.
- The content security policy allows only the app's own scripts and styles.
- On macOS and Linux, only the user who runs the app can open the data folder. On Windows the rights of the folder apply.

## Logs

One JSON object per line. Each request has a `requestId`. When something unexpected fails, the user sees that reference and the log has the full error under it. Passwords and request bodies are never logged.
