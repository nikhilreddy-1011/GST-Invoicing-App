# Changelog

## 1.5.0

No database is upgraded and no existing account or record changes. An older version can open the same data.

### Sign up

- **Fixed:** when the sample records could not be added, the new owner saw an error and never got the recovery code, although the account existed. The account, the recovery code and an empty book are now always complete, a message says what is missing, and **Add sample records** on the dashboard tries again without adding anything twice.
- **Fixed:** if the answer of the database is lost while an account is saved, the app checks whether it was saved instead of leaving the owner without a recovery code. If it cannot tell, it says so and what to do.
- **Fixed:** two people could sign up with the same unverified phone number at the same moment, and the first one lost it.
- **Empty Book** is now chosen by default. **Sample Business** is the other choice.
- A sample book says on every screen that its records are examples, and documents of the sample shop say so on screen, on paper and as a PDF. This includes sample books made with 1.4.0.
- Phone numbers are verified whenever an SMS service is set up, and saved as unverified when none is, on a server too. The email address is always verified.
- Limits on new accounts for each connection and for each day (`NEW_ACCOUNTS_PER_CONNECTION`, `NEW_ACCOUNTS_PER_DAY`), and on wrong sign-up codes. An IPv6 block counts as one connection.
- Email addresses and phone numbers are removed from error messages before they are logged.

### Items and invoices

- **Find a code** in the item form searches common HSN and SAC codes by everyday words.
- The rate catalogue now has 63 services, each with the serial number of its entry in Notification 11/2017-Central Tax (Rate). For 15 more it says why the rate has to be asked. The goods entries were compared again with the changes up to 1 November 2026; none of them changed.
- The invoice editor says "Suggested by the rate catalogue" instead of "Rate verified". A rate that the owner confirmed stays marked as confirmed by the owner when the invoice is edited.
- A warning when the invoice date is before the latest invoice of the same financial year, or in an earlier year, with the number it would get. Such an invoice is noted in the activity log. The numbering itself is unchanged.

### Install

- The app needs Node.js 22.14 or newer and now says so. With 22.9 to 22.13, which the README allowed, it stopped without any message.
- `npm run smoke` checks an installed copy from the outside.
- GitHub checks are set up for Linux and Windows, together with an install from the ZIP and the Docker image.
- **Fixed:** buttons on the sign-in and sign-up screens showed three wrong characters instead of `…` while they were busy.
- The documentation described phone codes on a server wrongly in several places.

### Not verified

- The install on Windows and the Docker image. GitHub had not started the checks for them when this version was published. The [Actions page](https://github.com/nikhilreddy-1011/GST-Invoicing-App/actions) shows their result.
- Nothing new was tested on Turso Cloud. Its client was tested with local files.
- Fast2SMS was tested with a stand-in, not with real messages.

## 1.4.0

**Before updating a server**, read [docs/RECOVERY.md](docs/RECOVERY.md#before-an-upgrade-and-how-to-go-back). Business databases go to version 7 and the login database to version 7. An older app refuses to open an upgraded database.

### Install and first use

- `npm run sample` opens the app with a sample business and a month of invoices, in a folder of its own. It does not run on a server.
- On your own computer you can sign up without an SMS service. The phone number is saved as unverified. In this version a server still asked for a code by SMS; 1.5.0 changes that.
- With Docker, sign-in codes appear in `docker compose logs app` until email is set up. The image itself still runs in production mode.
- Without Docker the app now listens only on its own computer. `LISTEN_HOST` changes that.

### Screens

- **Help** page: first steps, the end of the month, correcting an invoice, and a place for the video guide.
- The empty dashboard shows four steps and ticks off what is done.
- In the invoice editor every item is laid out so that nothing is cut off, also on laptops and phones.
- The invoice on screen shows all its columns on laptops too.
- A server that is still starting is waited for, with a message. Saves are never sent again by themselves.
- A screen that cannot be loaded after an update offers a reload, instead of a blank page.
- Wide tables can be scrolled with the keyboard, and keyboard focus follows to each new screen.
- Sign up says at once when the server cannot send SMS codes.

### Invoicing

- Invoices can be edited until a payment or note is recorded on them, with a reason and a history.
- Debit notes, price-reduction credit notes, and refunds with a history. Payment receipts.
- A discount on the whole document. Declaration and signature picture on documents. Each document keeps the logo it was made with.
- Customers and items can be deleted when nothing uses them. Item descriptions. Filters by state, registration and financial year.
- GST summary for a month, quarter or financial year. Paid and unpaid figures for any dates on the dashboard. CSV dates are written as YYYY-MM-DD.

### GST rules

- **Unsupported, and blocked:** real estate and construction, tobacco and pan masala, export and SEZ supplies, and reverse charge.
- GST rates are checked against the date, the HSN code and a small dated catalogue. Any other rate needs a written reason, is kept in a record that cannot be changed, and is marked "confirmed by hand, not officially verified" on the invoice.
- Nil-rated, exempt and non-GST sales are shown apart.
- Each customer needs a location (India, SEZ or outside India), and each invoice an answer about reverse charge.
- Unsupported invoices issued earlier cannot be edited. They can be cancelled or credited. A debit note needs a confirmation, and is refused where tax follows the retail price.

### Accounts and security

- Sign up asks for full name, email, phone number and password. Sign in takes the email address or a proved phone number. The code always goes to the email address.
- On a server, phone numbers are proved by an SMS code through Fast2SMS before an account is created. Numbers saved earlier show as Unverified.
- Fixed codes and test modes are removed. `DEMO_MODE`, `LOCAL_TEST_MODE` and `SMS_PROVIDER=mock` stop the app at start.
- An older account needs its recovery code to get an email address it did not have. `npm run set-email` is for those without one.
- A password may not be the account's email address or phone number. Wrong passwords are limited for each account, connection and password.
- SMS limits per account and per day (`SMS_DAILY_LIMIT`). Sign up does not say whether an email address has an account.
- `PROXY_SECRET` lets a front end that proves itself pass on visitors' addresses.

### Storage, numbering and backup

- The app does not start on a server that would keep records in temporary storage.
- A restore never gives a number out twice. When the app cannot tell which numbers were used, nothing is restored until the last ones are entered (`--last` for `scripts/recovery.js`).
- New documents and payments carry a request key, so a form sent again records nothing new.
- Optional Turso mode (`DB_DRIVER=turso`) for a host without a disk: one database for logins, one safety journal, and one database for each business.
- Permanent account numbers and a signed journal of numbers. After numbers may have been lost, a new series starts (`R-01/`, `C-01/`, `Q-01/`).
- `npm run recovery`: encrypted backup sets, checks and restores, also of a business whose database is lost. A Windows script to schedule a daily backup.

### Fixed

- Requests arriving at the same moment could save two payments of the full balance, both pay and cancel an invoice, cancel a credit note twice, change a quotation that had just become an invoice, create two customers with one GSTIN, or use one code twice.

### Not verified

- `restore-copy` (loading a Turso point-in-time copy) and going back to an older version on Turso Cloud have not been tested there.
- The scheduled Windows backup has not been installed or tested.
- With 20 or 50 people saving for one business at once on Turso, many are told the app is busy.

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
