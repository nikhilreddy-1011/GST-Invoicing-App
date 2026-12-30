# Changelog

## Unreleased (GST limits and rate checks, not yet deployed)

- **Unsupported, and blocked:** real estate and construction, tobacco and pan masala, export and SEZ supplies, and reverse charge.
- A rate is checked against a small dated catalogue. Any other rate needs a written reason, is kept in a record that cannot be changed, and is marked "confirmed by hand, not officially verified" on the invoice.
- Each customer needs a location (India, SEZ or outside India), and each invoice an answer about reverse charge.
- Unsupported invoices issued earlier cannot be edited. They can be cancelled or credited. A debit note needs a confirmation, and is refused where tax follows the retail price.
- Each account's database is upgraded to version 7. **Read [docs/RECOVERY.md](docs/RECOVERY.md#before-an-upgrade-and-how-to-go-back) before deploying.**

## Unreleased (complete invoicing, not yet deployed)

- Invoices can be edited until a payment or note is recorded on them, with a reason and a history.
- Debit notes, price-reduction credit notes, and refunds with a history. Payment receipts.
- GST rates are checked against the date and HSN code. Nil-rated, exempt and non-GST sales are shown apart.
- A discount on the whole document. Declaration and signature picture on documents. Each document keeps the logo it was made with.
- Customers and items can be deleted when nothing uses them. Item descriptions. Filters by state, registration and financial year.
- GST summary for a month, quarter or financial year. Paid and unpaid figures for any dates on the dashboard. CSV dates are written as YYYY-MM-DD.
- Sample data, fixed codes and test modes are removed. `DEMO_MODE`, `LOCAL_TEST_MODE` and `SMS_PROVIDER=mock` stop the app at start. A phone number verified in a test mode must be verified again.
- Each account's database is upgraded to version 6. An older app refuses to open it.

## Unreleased (Phase 1: permanent storage and safe numbering, not yet deployed)

- The app does not start on a server that would keep records in temporary storage. `DEMO_MODE` is refused on a server.
- No screen shows test or demo wording or a fixed code.
- A restore carries the numbers already used into the backup, so none is given out twice. When the app cannot tell which were used, nothing is restored until the last numbers are entered (`--last` for `scripts/recovery.js`).

## Unreleased (security fixes, not yet deployed)

- `DEMO_MODE=true` for a public demonstration: mock SMS with `123456` on a hosted server, real email codes, data in a folder of its own, and a notice on screen. It can be switched on over a Turso setup, which is then not opened.
- A business database is held only after the email code is right, and released when the SMS cannot be sent or checked.
- Test codes need `LOCAL_TEST_MODE=true` as well as `NODE_ENV=development`, and are refused on any sign of hosting.
- An older account needs its recovery code to get an email address it did not have. `npm run set-email` is for those without one.
- A password may not be the account's email address or phone number. Wrong current passwords are limited. One password cannot be tried on many accounts.
- SMS limits per account and per day (`SMS_DAILY_LIMIT`). Sign up no longer says whether an email address has an account.
- `PROXY_SECRET` lets a front end that proves itself pass on visitors' addresses.
- `render.yaml` uses the free plan, with no disk.

## Unreleased (sign up and sign in with email or phone, not yet deployed)

- Sign up asks for full name, email, phone number, password and the password again. Usernames are gone.
- Sign in takes the email address or the phone number. The code always goes to the email address.
- Phone numbers are proved by an SMS code through Fast2SMS before an account is created. `SMS_PROVIDER` chooses `fast2sms` or, on your own computer only, `mock`.
- Numbers saved earlier show as Unverified and do not work for sign in until proved. Changing a number needs the password and an SMS code, under Account.
- Older accounts are now asked only for a name before their book opens.
- Login database version 7. An older app refuses to open it.
- A connection with over 100 failed sign-ins in an hour is slowed only for logins that already failed. Signing in ends the browser's earlier session.

## Unreleased (Turso migration, Phase 7, not yet deployed)

### Turso mode (`DB_DRIVER=turso`, off by default)

- One central database for logins, one safety journal database, and a pool of business databases that are made by hand and registered with `scripts/add-database-slots.js`. Every business database records its owner, and deleting an account empties its database before it is given out again.
- Settings `TURSO_JOURNAL_URL`, `TURSO_JOURNAL_TOKEN` and `RECOVERY_KEY` are now required in this mode.
- Saves wait in a bounded queue. When too many arrive for one business at once, people are told the app is busy and can save again.

### Safety journal and numbering

- Permanent account numbers, a signed journal with checkpoints, and records of deleted accounts.
- Invoice, credit note and quotation numbers are reserved in the journal. After numbers may have been lost, a new series starts (`R-01/`, `C-01/`, `Q-01/`), and the monthly summary counts "Numbers not used".
- New invoices, credit notes, quotations and payments carry a request key, so a form sent again records nothing new.

### Backup and recovery

- `npm run recovery`: encrypted backup sets (central database, journal and every business), `list`, `check`, `verify`, `status`, and restores for one business and for the central database and journal.
- `restore-lost` brings back a business whose database is empty, damaged or gone (Turso).
- Restoring a `.db` file in Settings also works with Turso, using one empty database.
- A Windows script to schedule a daily backup, a backup drill and a secret audit. Setup is in `docs/RECOVERY.md`.

### Database changes

- The central database goes to version 5 and business databases to version 5. Local files are copied to `before-migration/` first. Turso databases are not.
- An older version of the app cannot open an upgraded database.
- The database is used through one asynchronous interface. The app still uses local SQLite files by default.
- The schema version is kept in a `_schema_version` table.

### Fixed

- Requests arriving at the same moment could save two payments of the full balance, both pay and cancel an invoice, cancel a credit note twice, change a quotation that had just become an invoice, create two customers with one GSTIN, use one emailed code or recovery code twice, or send two codes for one resend.

### Not verified or not operational

- `restore-copy` (loading a Turso point-in-time copy) has never been tested.
- Scheduled backups are not operational: the Windows task has not been installed or tested.
- With 20 or 50 people saving for one business at once, many are told the app is busy.
- Turso mode has not been deployed to a host.

## 1.3.0

- Every sign in needs a 6-digit code sent by email. No session exists before it
- Codes work for 5 minutes, once, with 5 tries. A new one can be asked for after 60 seconds
- Email through Resend, with HTML emails. SMTP still works
- Forgot password sends a single-use link that works for 15 minutes, in place of a code
- Resetting a password no longer signs in by itself
- Six-box code entry
- `NODE_ENV=development` allows the test code 123456 on localhost only
- Production never prints codes or links
- Fixed: the two-server development setup refused every change
- The pages can be hosted on Vercel and the server on Render, see `docs/DEPLOY.md`

## 1.2.0

New

- Sign up needs an email address and a 6-digit code sent to it. One email can have only one account. Older accounts confirm an email at their next sign-in
- Forgot password: a code by email, or the recovery code
- Quotations, with PDF, status and **Make invoice**
- Reports: money owed by age, customer statement, sales register, sales by item, each with CSV and print
- Send an invoice or a reminder by email with the PDF, or open it in WhatsApp
- Lock a month after its return is filed
- Activity: a list of every change that cannot be edited
- Settings: change the email, see signed-in devices, sign out the others, delete the account

Security

- An uploaded backup must have exactly the structure of this app. Before, a file with hidden extra rules was accepted
- Large uploads no longer fill the server's memory
- Passwords that attackers try first are refused, and stored passwords are harder to guess from a stolen file
- On macOS and Linux, data files can be read only by the user who runs the app
- The browser rules no longer allow styles written inside a page

Improved

- An invoice with both taxed and exempt items for a buyer without a GSTIN is titled "Invoice-cum-bill of supply" (rule 46A)
- Files sent to the browser are compressed, and screens load when they are first opened
- `npm start` reads `.env`. Node.js 22.9 or newer is needed

## 1.1.0

- Sign up: several people can use one installation. Each account has its own private book
- Sign in with username or email, and **Keep me signed in** for 30 days
- Forgot password: choose a new one with a recovery code
- After five wrong passwords a login is locked for exactly 10 minutes, with a countdown that clears by itself. Restarting the app no longer ends the lock
- New design with a new logo, dashboard and settings, and animated screens, windows and menus
- Quick search with Ctrl+K
- Backups no longer contain the login
- Data from 1.0.0 is moved to its own account at the first start

## 1.0.0

First release.

- Business profile with GSTIN, logo, bank and UPI details
- Customers with GSTIN format and checksum validation
- Items with HSN or SAC code, unit and GST rate
- Invoices with automatic CGST and SGST or IGST, line discounts, round-off, amount in words, and numbers in sequence for each financial year
- Invoice PDF with three copies, print view and UPI QR code
- Credit notes for all or part of an invoice
- Payments, outstanding balances and overdue status
- Monthly summary for GSTR-1 and GSTR-3B, with CSV and JSON export
- Dashboard, search and filters
- Login, backup and restore
- Sample business with several months of invoices
