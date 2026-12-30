# Backup and recovery

For the person who runs the app. Commands are run in the project folder.
`<settings>` is a file with the same settings as `.env`. Keep it outside the project.
Where a command below is written as `recovery <command>`, run it as
`node --env-file=<settings> scripts/recovery.js <command>`.

The tool opens the data the same way the app does, so the first run after an update upgrades the
database. With local files a copy from before the upgrade is kept.

## Not verified and not operational

- **`restore-copy` and point-in-time recovery are unverified.** Do not rely on them. Use backup sets.
- **Scheduled Windows backups are not operational** until the task is installed and a run is seen to succeed.
- With 20 or 50 people saving for one business at once, many are told the app is busy.

## What protects what

| Protection | What it does | What it cannot do |
|---|---|---|
| Download in Settings | One business, one `.db` file, not encrypted | Logins are not in it |
| `recovery backup` | Logins, journal and every business, encrypted with `RECOVERY_KEY` | Only as recent as the last run |
| Safety journal | Remembers every number given out and every deleted account, in its own database | Does not hold the documents themselves |
| Turso point-in-time recovery | A copy of a database as it was at an earlier moment. 24 hours on the free plan | Nothing older. **Loading it into the app is unverified** |

## Settings

The settings file for backups needs the same values as the app:

| Name | Meaning |
|---|---|
| `DATA_DIR` | Local files only: the data folder, if it is not `data` in the project. Give the full path |
| `DB_DRIVER` | `turso` for Turso. Without it, local files are backed up |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | The central database. Required with Turso |
| `TURSO_TOKEN_KEY` | Opens the stored tokens of the business databases. Required with Turso. Keep a second copy: it is not in the backups |
| `TURSO_JOURNAL_URL`, `TURSO_JOURNAL_TOKEN` | The journal database. Required with Turso. Keep it separate from all others |
| `RECOVERY_KEY` | 32 random bytes in base64. Required with Turso. **Keep a second copy somewhere safe** |
| `RECOVERY_EMAIL` | Optional. Gets a record of each deleted account, outside Turso |

With local files the journal is used only when `RECOVERY_KEY` is set (`data/journal.db`).

## Keep the two keys

`RECOVERY_KEY` and `TURSO_TOKEN_KEY` are not in any backup, on purpose.

| Key | If it is lost |
|---|---|
| `RECOVERY_KEY` | No backup set can be opened and the safety journal cannot be checked. **This cannot be undone** |
| `TURSO_TOKEN_KEY` | The stored database tokens cannot be read, so the app cannot open any business. There is no tested way to rebuild them |

- Keep two copies of each, away from the server: for example one in a password manager and one printed
  and locked away.
- Keep the two keys as separate entries, each with its own name. Losing or replacing one must not touch
  the other. Keep them apart from the backup sets and the database tokens.
- After saving a key, compare the saved copy with the one in use before you delete any scratch copy.
- Never put a key in the backup folder, in the project, in an email or in a chat.
- Note the date and which setup each key belongs to. Do not change a key: older backups need the old one.
- Test your `RECOVERY_KEY` copy now and then: put it in a settings file of its own and run
  `recovery check --file <set>\central.gstbk`. It must say the file is intact.

## Automatic backups on Windows

**Not operational yet.** The script has been tried without creating a task. Treat backups as manual
until you have installed the task, run it with `Start-ScheduledTask -TaskName "GST Invoicing backup"`,
seen `Complete:` in `backup.log`, and seen a new set made at the scheduled time.

```powershell
node --env-file=C:\gst\backup.env scripts\recovery.js backup --out D:\GSTBackups
powershell -ExecutionPolicy Bypass -File scripts\windows\schedule-backup.ps1 -EnvFile C:\gst\backup.env -Out D:\GSTBackups
```

The first line makes one backup now. The second schedules one every day at 20:00 (`-Time` changes it).
Add `-DryRun` to the second line to see what would be scheduled without creating anything. The task
runs only while you are signed in to Windows. Remove it with
`Unregister-ScheduledTask -TaskName "GST Invoicing backup"`.

To try the whole routine with made-up data, without touching yours and without creating a task:

```powershell
node scripts\backup-drill.js
```

Each file is read back and opened after it is written. The newest 14 complete sets are kept
(`--keep`). A set in which a business failed stays as `<name>.partial`, and no older set is removed.
`.partial` folders are not removed by themselves.

Nothing sends a warning when the computer is off or a run fails, so look at `backup.log` in the backup
folder now and then: the last run should end with `Complete:`. Also look at **Last Run Result** in Task
Scheduler. If the settings file itself cannot be read, only that shows the failure. Copy the folder to a
second place too.

```
recovery list --out <folder>          the complete sets
recovery check --file <file.gstbk>    one file opens with this key
recovery verify                       the safety journal against its checkpoints
recovery status                       free databases, and databases that were set aside
```

While one business is being copied it cannot be changed. People see "A backup is running".

## Before an upgrade, and how to go back

A new database version cannot be opened by an older release. The older release refuses it, on purpose.
Its ordinary restore refuses it too, because it opens the current database first. A Turso database gets
**no automatic copy** before it is upgraded. Local files do, in the `before-migration` folder.

**Before deploying**

1. Stop the app, so that nothing is saved after the backup.
2. Make a set with the release that is running now: `recovery backup --out <folder>`. Go on only if
   the last line says `Complete:`. Keep that folder unchanged.
3. For each business, rehearse on a copy. Download its `.db` from Settings before stopping the app, then
   run `node scripts/upgrade-check.js --downloaded-backup <file>` with the new release. Go on only if
   it says `PASS`. It needs a version 5 backup and fails for any other. It reads your file and works on
   a temporary copy.

   The app leaves its version table out of the backups it makes, and `--downloaded-backup` allows for
   that. Without the option the file must have the table, with version 5 recorded in it. Use that for a
   copy of a database file, such as one in the `before-migration` folder. With the option, a table that
   is present must still record version 5.
4. Keep at least one spare database free for each business you may have to roll back (`recovery status`).
5. Note the commit that is running now. That is the release you go back to.

**To go back**

**Line endings: check out the old release with `git clone -c core.autocrlf=false`.** This release reads
Windows and Linux line endings in a backup's structure as the same. Older releases do not, and
`rollback-book.js` uses the old release's own check. Without that setting, a Windows checkout of an old
release refuses a backup made on a Linux server (such as Render) as "changed outside the app".

1. Stop **every** running instance of the app, and keep it stopped until step 5.
2. Check out the old commit, and copy `scripts/rollback-book.js` from the new release into its `scripts` folder.
3. For each business that was upgraded:
   `node --env-file=<settings> scripts/rollback-book.js --user <name> --file <folder>\<set>\<book file>`
4. For each of them, start new number series: `recovery declare --user <name> --reason "rollback"`.
5. Deploy the old commit.

**If a rollback stops part way**, run the same command again. After a crash or a closed window, the
business stays held for up to 10 minutes: wait and try again. Do not delete or edit any database by hand.

- Stopped before the switch: the upgraded database is still in use. The next run empties the unfinished
  copy and starts again. A copy that cannot be proved to be this business's is set aside, not emptied.
- Stopped after the switch: the next run says `alreadyDone` and only tidies its record.
- "It is not known whether the switch happened": nothing was removed. Run it again when the central
  database answers.
- A replaced database from an earlier restore is never touched. The tool stops and says so.

While it runs, the business's database refuses writes, also from an app left running elsewhere, and the
upgraded database stays refusing them for up to 10 minutes after the switch. That does not make a running
app safe: it can still delete an account, or clear away the unfinished copy, which makes the rollback fail.

The tool works on an unencrypted copy in a `gst-rollback-...` folder in the temporary folder, and removes
it when it ends. After a crash or a power cut, delete any such folder yourself.

Everything saved after the backup is **not** in the restored data. The upgraded database is set aside and
never emptied, so those entries can still be read from it and typed in again. With local files, put the
copy from `before-migration` back instead, with the app stopped.

This was rehearsed on local files that stand in for Turso. It has not been run against Turso Cloud.

## Restore one business

The owner can upload a downloaded `.db` file in **Settings**. With Turso this needs one empty database
in the pool. The replaced database is kept for 7 days, or until the next restore of that business, and
then emptied. If the server stops during a restore, changes can stay paused for up to 10 minutes.

From a backup set:

```
node --env-file=<settings> scripts/recovery.js restore-book --user <name> --file <set>\book-<id>.gstbk
```

Everything entered after the backup is gone from the restored book. Numbers used since then are not
given out again, and the monthly summary counts them as "Numbers not used". If any of those documents
had reached a customer, enter them again from the copy that was sent.

The app carries the numbers over from the book that is being replaced. When that book cannot vouch for
the backup (a new computer, a new account, another book, or a backup newer than the data in use),
nothing is restored until you give the last number issued in each series: the screen asks for it, and
this tool takes it as `--last invoice:26-27:42,credit_note:26-27:3`. A higher number is safe. A lower
one can repeat a number. The app cannot notice a data folder or database file that was replaced by
hand, so always restore through the app or this tool.

If the server stops during a restore, the old data stays in use. The unfinished copy is removed at the
next start.

## One business database is empty, damaged or gone (Turso)

Use this when the app cannot use a business database any more: it was emptied, its tables are damaged,
or it was deleted or can no longer be reached. You need that business's file from a backup set and one
empty database.

```
node --env-file=<settings> scripts/recovery.js restore-lost --user <name> --file <set>\book-<id>.gstbk
```

If the database does not answer, the tool stops and changes nothing. A network fault looks the same as
a deleted database, so wait and try again first, and look in the Turso dashboard. Only when it will not
come back, add `--original-is-gone`.

What it does, in this order:

1. Opens the file with `RECOVERY_KEY`, and checks that it belongs to this account, that the account was
   not deleted, that the file's structure is one this version knows, and that the safety journal agrees
   with its invoice, credit note, debit note and quotation numbers.
2. Looks at the current database. If it works, nothing is changed.
3. Puts the business in recovery: its owner cannot open it until the restore is finished.
4. Loads the backup into an empty database and compares every value with the file.
5. Starts a new number series (`R-01/` and so on) if the journal holds numbers that are not in the
   backup, or a new series was started before.
6. Moves the business over in one step. The old database is set aside and never given to anyone.

Read the report it prints. `numbersNotInTheBackup` lists numbers that were given out, or reserved for a
save, and are not in the restored data. If such a document reached a customer, find your copy. Payments,
cancellations and other changes made after the backup are lost too, and the report cannot list those.

If it fails or is interrupted, run the same command again. It reuses the same new database, and the
business stays closed until it succeeds. If the old database turns out to work again, the next run
ends the recovery and leaves it in use.

Limits:

- It runs from this tool only. There is no screen for it, and it needs a backup set (`.gstbk`): a `.db`
  file downloaded from Settings is not signed, so it is not accepted here.
- The backup is matched to the account by the account's permanent number. Business details such as the
  GSTIN are not checked against an outside source.
- If an account is deleted during or after a recovery and its old database cannot be reached, the deletion
  goes ahead and the server log says that the database may still hold data. Delete it in the Turso
  dashboard. Without a recovery, a deletion waits until the database can be emptied.
- While a business is empty, damaged or in recovery, each backup run reports it as failed and removes no
  older set. Restore from the newest complete set, or from a newer file for that business in a `.partial`
  folder.
- A database that was set aside stays registered. You may delete it in the Turso dashboard once you are
  sure you need nothing from it.
- Turso point-in-time recovery (below) cannot be loaded into a lost business yet: `restore-copy` needs
  the current database to work. Use a backup set.

## Turso point-in-time recovery

**Unverified.** `restore-copy` has no test, and no real point-in-time copy was made in testing.
`recover-central` and the journal check were tested without one. Use backup sets.

Make a new database from the old one. This uses one of the 100 databases of the free plan.

```
turso db create <copy-name> --from-db <database> --timestamp 2026-12-28T10:00:00Z
```

- **A business:** set `COPY_URL` and `COPY_TOKEN` to the copy, in the settings file only, then
  `recovery restore-copy --user <name>`. Delete the copy afterwards.
- **The central database:** point `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` at the copy, then
  `recovery recover-central --since 2026-12-28T10:00:00Z`.
- **The journal:** first use the newest point in time that works. Point the journal settings at the copy,
  run `recovery verify`, and for every account it reports run
  `recovery declare --user <name> --reason "journal restored"`.

## Lost databases: restore from a backup set

This brings back logins and the journal. With local files, use an empty data folder (`DATA_DIR`) and
then run `restore-book` for every account.

With Turso, this restores the central records and the journal. A business whose own database is also
empty, damaged or gone is restored afterwards with `restore-lost` (above).

Use new, empty central and journal databases.

1. `recovery restore-journal --file <set>\journal.gstbk`
2. `recovery restore-central --file <set>\central.gstbk`
3. Read the report it prints:
   - `passwordsReset`: these people must use **Forgot password**.
   - `restoredSince`: these restored a backup after this set was made. Restore their newest business backup.
   - `quarantined`: databases that hold something the old records do not know. They are not handed out
     or changed. Look at them before doing anything else with them.

Accounts created after the backup are not in it.

## New number series

When numbers may have been lost (journal restored to an earlier time, or `verify` fails), start new ones:

```
recovery declare --user <name> --reason "<what happened>"
```

Invoices then start with `R-01/`, credit notes with `C-01/`, debit notes with `D-01/`, quotations with `Q-01/`. The next time it
is `R-02`, and so on. If the journal lost history and you know a later series was already used on a
document, add `--at-least 3` (a number higher than that series).

## Capacity

`recovery status` shows the free databases. The server writes a warning once a day when 5 or fewer are
left. Restores need one free database. Add more with `scripts/add-database-slots.js`.

## Limits

- A backup pauses changes for that business. It was measured at 5,000 invoices only.
- Each new invoice, credit note, debit note or quotation also writes to the journal, which makes saving slower.
  Saves for the same business happen one after another.
- With Turso, a lost business database can be restored only from a backup set, so what was entered
  after the last set is gone.
- Run one server only. Two servers have not been tried.
- In a Cloud load test with 20 or 50 people saving invoices for one business at the same moment, many
  were told the app was busy and had to press **Save** again. With 2 and 10 people every save went
  through. No duplicate invoice was made. On one server, 10 of 20 and 39 of 50 had to save again.
- `restore-copy` has never been run in a test.
- Moving accounts from local files to Turso has no tool and has not been tested.
- Turso mode has not been deployed to a host, and a backup made while a hosted server is in use has
  not been tried.
- Going back to an older version after a database upgrade has not been rehearsed.
- The Windows scheduled task has not been installed or tested, so automatic backups are not running
  until you set it up and see a run end with `Complete:` in `backup.log`.
- A deleted or damaged business database was imitated in testing (an address with no database, a
  removed table). No real database was deleted.
- Without `RECOVERY_KEY` the backup sets cannot be opened.
- A request that the server stopped waiting for cannot be cancelled. Writes are saved only by a
  separate final step, so an abandoned one is not saved later, but it can hold up other saves for
  about 10 seconds. If that final step was sent and its reply lost, the result is unknown until the
  same request is sent again. Two smaller writes (the central records and the journal) are still
  single statements and could arrive late; neither holds an amount.

## Sending a save again

New invoices, credit notes, debit notes, quotations, payments and refunds carry a request key. The server remembers the
key with the saved record, so the same form sent again, also after a restart, records nothing new.
The screen keeps the key until the save is confirmed. Closing the browser tab forgets it: after that,
check the list before entering the document or payment again. Editing or removing a record has no key.

A backup made before this version does not hold payment keys. After restoring any backup, check the
payments before entering one again.

## What a backup can and cannot detect

| Situation | Detected? |
|---|---|
| The app writes while a backup runs | Refused. The business is paused, and the copy is read as one moment |
| Someone with direct access to the database changes data or removes a rule | **No.** Neither during nor before a backup. A trigger removed, data changed and the trigger put back leaves no sign |
| An encrypted backup file (`.gstbk`) is damaged or edited without `RECOVERY_KEY` | Yes, it does not open |
| Someone who holds `RECOVERY_KEY` makes or changes a backup file | **No** |
| A backup file is replaced by an older genuine one, or the set's `manifest.json` is edited | **No** |
| A `.db` file downloaded from Settings is edited | **No.** It is not encrypted or signed; only its structure is checked |

Protect the database tokens and `RECOVERY_KEY`, and keep a copy of backup sets somewhere the server
cannot write to.
