# Changelog

## Unreleased (Turso migration, not yet deployed)

- Turso mode (`DB_DRIVER=turso`, off by default): one central database for logins and a pool of business databases that are made by hand and registered with `scripts/add-database-slots.js`. A database is held before a sign-up code is sent, every business database records its owner, and deleting an account empties its database before it is given out again. Backup and restore are not available in this mode yet.

- The database is used through one asynchronous interface. The app still runs on local SQLite files.
- The schema version is kept in a `_schema_version` table. Files from 1.3.0 are copied to `before-migration/` once, before the table is added.
- Fixed: requests arriving at the same moment could save two payments of the full balance, both pay and cancel an invoice, cancel a credit note twice, change a quotation that had just become an invoice, create two customers with one GSTIN, use one emailed code or recovery code twice, or send two codes for one resend.
- Added a Turso adapter and `scripts/turso-cloud-check.js`. The app does not use Turso yet.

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
