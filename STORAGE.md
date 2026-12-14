# IMEX Connex (Merge PDF) setup

## Backend code pattern

Merge PDF, Export Record, document Settings and email Settings follow the masterdata modules:
Controller -> Model -> Service -> SQL. Controllers read and validate HTTP input and build the existing
Status/Message/ResultOnDb response. Models forward a typed dataItem object. Shared input types live
under `_workspace/types`; Services handle workflow rules, file preparation and transactions. Internal
DataService helpers keep database reads/writes together, and SQL files contain the actual queries.

SQL uses full SELECT/FROM/WHERE/INSERT/UPDATE blocks and one selected column per line, following the
OrderType and UnitOfMeasurement examples. Values, including Excel strings, JSON and PDF BLOBs, remain
bound parameters. Workflow/table identifiers come from server-owned allowlists. The revision helper
preserves stable IDs, creation audit, historical revisions, IS_CURRENT and soft-delete behavior inside
the caller's transaction; formatting changes do not change those rules.
Run `npm run test:company-pattern` for Settings/email HTTP input, workflow, audit and response contracts.

## Database setup

The `temp/manual-import-document-number` branch includes temporary manual Import numbering. Deploy
the API and web from that same branch to use it together with the latest Export features. Import Add New
can accept an explicit document number (IYY-NNNN, or only the number for the chosen Document year).
Existing or cancelled document numbers cannot be reused; the sequence never moves backwards.
Document (ED) and Domestics (D) keep their own annual numbers, General Documents keeps its own names and Oversea
continues reserving indexes from Excel.
Run `npm run test:import-numbering` for manual numbering, duplicate handling and the HTTP contract.
The temporary feature requires no additional database migration beyond the latest `export-team` migrations.

Export Control uses menu IDs 799 (Export Documents) and 800 (Settings Export).
Existing databases must apply `src/_workspace/sql/merge-pdf/migrations/20261201_add_document_workflow.sql`
and then `src/_workspace/sql/merge-pdf/migrations/20261203_add_export_control.sql` once, before deploying
this API. Pause the API and email scheduler while applying pending migrations. Fresh databases use
`schema.sql`, which includes Export Control. The migration adds `MERGE_PDF_EXPORT_RECORD` and scopes
category revision identity and uniqueness by workflow; existing Import revisions remain unchanged.

Apply `src/_workspace/sql/merge-pdf/migrations/20261207_configure_export_document_types.sql` once after
the Export workflow migration and before deploying the six-type detector. Pause API/scheduler writes,
select the intended database, and stop on errors with ROLLBACK. It configures these six default Export types:
ใบขน Status04, Invoice & Packing, HAWB, PO, Machine export request sheet (MER), and Other (non-DGR, MSDS).
The first three are required for completion when enabled. Export document Settings supports the same
add, rename, reorder, disable and restore actions as Import; the fallback Other type stays enabled.
Additional custom types can be selected manually in the editor. Import settings remain unchanged.

Apply `src/_workspace/sql/merge-pdf/migrations/20261207_group_export_invoices.sql` before deploying the
grouped Export importer to an existing database. It expands the Export invoice summary to TEXT without
changing existing jobs, source revisions or PDFs. Fresh databases already have this change in schema.sql.
Apply `src/_workspace/sql/merge-pdf/migrations/20261209_add_export_record_overrides.sql` before deploying
the Draft HAWB/Invoice editor. It adds nullable Export override columns; existing values are unchanged.
Deploy the API and frontend together after the migration. This file is not applied automatically.
Apply `src/_workspace/sql/merge-pdf/migrations/20261214_add_export_record_search_fields.sql` before
deploying the Export Invoice Date / MER No. search filters. It adds nullable `INVOICE_DATE` (the set's
Inv Date) and `REMARK` (distinct values of the workbook's Remark column, which holds the MER No.) to
`MERGE_PDF_EXPORT_RECORD`; new imports fill both. Then fill existing rows from their saved SOURCE_DATA,
from `Api`: `npx cross-env NODE_ENV=<env> tsx scripts/backfill-export-record-search-fields.ts` (dry run),
then again with `--apply`. Rows not backfilled do not match these two filters. The Export search result
also shows the declaration number (เลขที่ใบขนสินค้า), read from the first ใบขน Status04 page of each listed
document when the list loads; the detected value is not stored. Scanned (image-only) PDFs have no text, so
the column shows "Not found". Users with Update permission can type any value (Draft or Completed);
it is saved in `DECLARATION_NO_OVERRIDE` and wins over the PDF. Clearing it returns to the PDF value.
PO/MER use new stable category codes and available Export IDs; existing IDs are not repurposed.
Category updates preserve creation audit and earlier revisions. Legacy Export types are disabled and
listed under Removed document types so users can restore them if needed. Their existing PDFs/categories
are retained. Fresh databases already include the six defaults in `schema.sql`.

PDF detection follows Import's precedence: a recognized document heading wins over the filename;
extractable but unrecognized/ambiguous text needs manual selection. A scan without extractable text can
use a recognized filename. Export treats Invoice and Packing List as one category, adds PO/MER headings,
and recognizes non-DGR/MSDS as Other. Recognized single-type filenames can classify every page of a
scanned Export PDF; a mixed scan with an ambiguous filename still needs manual classification. Numeric
filename prefixes never select category IDs. PO/MER detection resolves IDs from stable codes, including
when a company already used the detector's logical IDs for custom types. The sample's labelled
`STATUS = 0409 รวม/ยกไป` is accepted as current Status 04 for Export; event history alone is not proof.

Run `npm run test:export-documents` for detector/settings regressions. To validate the six local sample
PDFs too, set `EXPORT_DOCUMENT_SAMPLES_DIR` to their directory before running that command. The actual
sample files are not included in the repository. No database mutation is performed by these tests.

Export Documents (`/export-control/combination`) imports the `Export Record` sheet from an `.xlsx`
workbook. Preview validates the whole workbook without writing drafts. Reserve drafts commits all
valid rows in one transaction; any workbook issue prevents the import. New indexes use `EYY-xxxx`:
YY comes from `Inv Date` within the document set, and xxxx is the numeric `No` padded to at least four digits.
For example, No 1 in invoice year 2026 becomes `E26-0001`, and No 879 becomes `E26-0879`.
The number is taken from the file, never allocated from a monthly or yearly database sequence.
Ship Date, File no., upload date and invoice month do not determine the new index. Every invoice in
one set must have a valid Inv Date, and every date must match exactly (year, month and day). Missing
invoice dates, invalid dates or any differing dates block the entire import. Validation identifies the
No., HAWB, offending invoices or dates and source rows. Blank cargo continuation rows may inherit
their own invoice's date; they are not treated as another invoice with a missing date. Blank
identity cells on continuation rows inherit the current shipment and invoice. A repeated No can start
another invoice within that shipment. Each index + HAWB reserves one draft containing all its invoices.
Adding or reordering invoices does not create a new identity. Matching ignores HAWB letter case, and
invoice lists collapse repeated invoice numbers without losing their cargo rows. Source snapshots retain every column by Excel column letter, repeated
and blank headers, display text, raw values, cached formulas, source row numbers and shared shipment data.

Uploading the same identity again never creates a duplicate. Preview reads existing reservations and
shows new/duplicate counts, the existing index and draft/completed/cancelled state for each match.
Reserve rechecks under transaction locks; a unique identity hash rejects concurrent duplicate inserts.
New reservations are inserted in batches of up to 100 sets and approximately 1 MiB of snapshot data.
Each batch inserts parent jobs, resolves their IDs by UUID, and inserts source snapshots using bound
parameters and the same employee audit fields. All batches share one transaction; any failure rolls
back the entire import. Existing-draft updates continue to use the revision service.
Previously reserved monthly indexes remain unchanged, including PDF names and publication paths.
Their saved No, invoice year and HAWB identify them when uploading with the annual format.
For legacy snapshots without Inv Date, the previously reserved index year is used for matching only.
Multiple existing per-invoice jobs for one set block import and require consolidation; they are never
automatically selected, merged, cancelled or deleted. This preserves any attached PDFs and publication history.
Existing drafts remain unchanged by
default; users with update permission can opt into updating their imported details. These updates use
the revision service and preserve attached PDFs and edits. Completed and cancelled jobs are skipped.
Cancellation retains source snapshots and their reservation, just as it retains source PDFs for restore.
The draft's parent `INUSE` controls cancellation visibility.

Users with update permission can edit HAWB and add, remove or rename invoices in Draft only. The server
locks the job, verifies ROW_VERSION and rejects Completed/Completing documents. All changes use the
record revision service with the employee audit code, preserving the index, original Excel cells and PDFs.
Original HAWB remains the workbook matching identity. The existing unique identity hash protects the
effective index + HAWB as well; conflicting edits roll back. Lists, searches and output filenames use the
effective values. Metadata editing never rewrites text inside the attached PDFs.

Invoice changes store additions and exclusions relative to Excel, rather than a replacement list. When
Update draft imports newer Excel, apply these changes to the new source, ignoring case for duplicates.
For example, source A/B/C plus manual D followed by source A/B/C/D/E becomes A/B/C/D/E with one D.
Manual exclusions persist until restored. Use Excel value clears the selected field's overrides on Save,
using the latest imported workbook; HAWB and invoice resets are independent. New manual invoices inherit
the set's Inv Date. If an Excel update would leave no invoices, it is rejected without partial writes.

Export Save & Complete and Save Changes use the existing PDF editor, required document settings,
Status 04 confirmation, stamping, revision and share-publication workflow. They preserve the imported
index and use `index_HAWB_Invoice.pdf` as the output name in `MERGE_PDF_OUTPUT_DIR`, with the invoice list
in the Invoice part of the one merged PDF for the set. Unsafe filename
characters are replaced and names longer than 180 UTF-8 bytes are shortened; those names also include
the stable job ID to distinguish them. Export never allocates an Import sequence or queues email.
`/export-control/settings` manages its own document types and order, without email settings.

The checked-in environment files currently send both Import and Export PDFs to
`\\192.168.14.35\C12_PM-Support\MergePDF_TEST`. UAT uses the corresponding Linux mount
`/mnt/C12_PM-Support/MergePDF_TEST`; the Windows share variable supplies the path displayed to users.
`MERGE_PDF_OUTPUT_DIR` selects the write location for new publications, with
`MERGE_PDF_WINDOWS_SHARE_DIR` and `MERGE_PDF_LINUX_MOUNT_DIR` describing the same share on each OS.
There is no separate Export output directory. Existing publications retain their recorded locations
when edited or restored. Even `.env.production` currently points to the `MergePDF_TEST` folder;
configure the intended deployment environment before using a different share.

Run `npm run test:export-control` for workbook grouping, repeated-import behavior, audit/revisions,
workflow isolation, filenames and a real PDF complete/revise/cancel/restore test in a temporary folder.
The tests mock database calls; apply the migration and verify deployment against the target MySQL and
server share separately.

Run `src/_workspace/sql/merge-pdf/schema.sql` to create the complete `_sit_merge_pdf_worawut_2026_09_30` database,
all Merge PDF tables, constraints, indexes and the ten document categories. It preserves existing
tables and data and creates missing tables and seed rows. Change the database name in CREATE DATABASE
and USE if needed, and set the API's DB configuration to that name. It is a complete schema file,
not a sequence of migration scripts; it does not alter definitions of tables that already exist.
Use MySQL 8.0.16+ and configure max_allowed_packet to at least 64 MiB on the server.

For an existing Merge PDF database with the revision schema, select that database and pause the API and
email scheduler. Apply pending migrations in this order before starting the updated API.

1. `src/_workspace/sql/merge-pdf/migrations/20261124_standardize_merge_pdf_schema.sql` gives monthly
   sequences, email recipients, digest items and digest recipients stable IDs across revisions and
   renames the timestamps to `LAST_COMPLETE_DATE` and `PUBLISH_DATE`.
2. `src/_workspace/sql/merge-pdf/migrations/20261124_standardize_merge_pdf_table_ids.sql` renames the IDs
   and their references to match `<TABLE_NAME>_ID`. For example, `MERGE_PDF_EMAIL_RECIPIENT` uses
   `MERGE_PDF_EMAIL_RECIPIENT_ID`, and a reference to `MERGE_PDF_JOB` uses `MERGE_PDF_JOB_ID`.
3. `src/_workspace/sql/merge-pdf/migrations/20261124_standardize_merge_pdf_table_metadata.sql` prefixes
   the category code and name and the job code, title and reference with their full table names.

The API aliases renamed columns to the response fields used by deployed frontends. A fresh database
uses `schema.sql`, which includes the current names.

For existing databases, apply `src/_workspace/sql/merge-pdf/migrations/20261028_add_page_deskew.sql` before deploying the Deskew-enabled API. New databases created with the current schema already include this column. The migration must only be applied once.

Apply `src/_workspace/sql/merge-pdf/migrations/20261119_add_hawb_and_category_enabled.sql` once to existing databases before deploying editable HAWB and document types. Existing jobs use the detected HAWB until a user saves an override. Existing document types start enabled.

Apply `src/_workspace/sql/merge-pdf/migrations/20261119_add_stamp_style.sql` once to existing databases before deploying index formatting. Remarks and cover rectangles use the existing page annotations column.

The API stores a 25 pt first-page index font size when creating a job. Apply `src/_workspace/sql/merge-pdf/migrations/20261126_set_default_stamp_font_size.sql` to align the database default. Existing jobs retain their saved sizes.

The Windows fonts in the editor use the font faces installed on the device. For Index exports, the API also needs the same embeddable faces. It reads the installed Windows Fonts directory by default. `MERGE_PDF_SYSTEM_FONT_DIR` can point to another directory containing locally installed, licensed faces.

Set `MERGE_PDF_SYSTEM_FONT_DIR` in the deployed API's environment for the target mode. The account that runs the API must be able to read that directory. Restart the API after the change. If passing the variable from the shell, use `pm2 restart <app> --update-env`. Check `GET /merge-pdf/editor/system-fonts` for the available faces before testing Index export. Remarks use the device's fonts.

Existing databases also need `src/_workspace/sql/merge-pdf/migrations/20261109_add_stamp_position.sql` once before deploying configurable document-name placement. Existing jobs default to TOP_RIGHT. For mouse placement, also apply `src/_workspace/sql/merge-pdf/migrations/20261109_add_stamp_coordinates.sql` once. NULL coordinates retain the previous preset; dragging stores normalized STAMP_X/STAMP_Y values for the first page.

Cancellation now retains the current page/document/publication snapshot. Search with Including Cancelled to restore it; restoration recreates the saved PDF from its database bytes and refuses to overwrite a different file. Older cancellation snapshots are recovered using the job deletion audit timestamp.

The frontend uses PDF.js for Fit, zoom, mouse panning and live deskew previews. Install its dependencies with `pnpm install --frozen-lockfile`; the predev/prebuild scripts prepare PDF.js fonts, CMaps and WASM assets locally. Deploy frontend and API together.

Merge PDF, document order and email settings use POST with request values such as month and accounting
search in the JSON body. The editor lists its system fonts with GET. Uploads use multipart FormData,
and PDF/source downloads return binary responses to POST requests.

Install API dependencies with `pnpm install` and use Node.js >=22.13 (Node.js 24 recommended).
PDF thumbnails use PDF.js and @napi-rs/canvas. Excel conversion uses Tahoma when its regular and bold faces are available in the configured system font directory or the Windows Fonts directory. Otherwise it uses Sarabun from `src/assets/excel-fonts`.

When building on the server, upload the full `src` directory, including `src/assets/excel-fonts`, and keep it alongside `dist`. The compiled API reads fonts from `src` if its build output contains no fonts. The API build scripts also copy the fonts and license to `dist/assets/excel-fonts` for deployments that ship the complete `dist` directory.

The bundled Sarabun files are from [Google Fonts](https://github.com/google/fonts/tree/e774067705989f0bcb5e32eb0e8f76c24d679f92/ofl/sarabun).

Set MERGE_PDF_OUTPUT_DIR to the output folder. The current environment files specify
`\\192.168.14.35\C12_PM-Support\MergePDF_TEST`. The account running the API needs permission
to read, create, rename and delete files there. Restart the API after environment changes.

Set MERGE_PDF_LINUX_MOUNT_DIR and MERGE_PDF_WINDOWS_SHARE_DIR to the Linux mount and Windows UNC path for the same share in each API environment file. MERGE_PDF_OUTPUT_DIR remains the path used by the API host. The API translates saved paths between these configured directories and returns the UNC path for the UI. Restart the API after changing these settings.

New drafts automatically reserve IYY-NNNN names (I26-0001, I26-0002, ...) from a locked annual
sequence per Asia/Bangkok year, the same yearly scheme as Export indexes; the month is not part of
the name. Add New selects the document year. Names remain the same on edits, and deleted numbers are
never reused. Earlier monthly names (IYY-MMNN, e.g. I26-1201) are unchanged and remain valid; the
annual sequence (sequence PREFIX `IYY-`) skips any number already used by such a name, so no code or
published file name is reused. No migration is required.
Add New previews the next number; allocation is confirmed under a database lock when creating
the draft, so simultaneous users can receive different numbers from their previews.
The sequence records the employee creator/updater and timestamps; INUSE=0 stops new reservations.
Save & Complete writes the merged PDF; Save Changes replaces the same file at the same shared path.
The list previews the current PDF, and Source documents downloads each original uploaded file.
Combined PDF imports classify clear document headings from the text layer on each page.
Scanned pages, conflicting headings and pages without a recognized heading remain unclassified
for manual selection. No OCR is performed. Import-entry status 04 is confirmed automatically only
when every selected import-entry page has an unambiguous labelled status 04 in its PDF text layer.
Bare numbers, scans without text, unreadable fields, other status codes and conflicting/uncertain fields
remain unconfirmed for the user to check. Automatic confirmations use ENTRY_STATUS_SOURCE=DOCUMENT;
manual confirmations use USER. The API rechecks new automatic confirmations against the uploaded PDF
when saving, and preserves the verified source on later saves. Confirmed Status 04 opens a confirmation
dialog before the user can remove the confirmation; that edit takes effect only when saved.
The Choose document type dropzone suggests a category per file using its filename first. If the
filename is unclear, it reads PDF text headings (up to the existing 500-page limit) or Excel headings
(first 40 rows of up to 10 sheets). Mixed/ambiguous types, scans without text and unreadable content
default to Other. Users can override suggestions, including while detection is running; late results
never overwrite their choice or restore removed files. Detection uses POST `/merge-pdf/editor/detect-document-type`
and does not save files or database rows. Import waits until queued detection finishes.
Each queued file shows its own Description beside the document-type selector only when its type is Other.
Other types do not display this field. Combined files show a per-file Description after preparation detects
Other/unclassified pages in that file. Each Other file needs its own description before importing.
The whole batch is prepared and validated before adding pages,
so a missing description does not leave a partially imported batch. MERGE_PDF_DOCUMENT.DESCRIPTION
stores that file's import description and MERGE_PDF_PAGE.DESCRIPTION stores each page's editable
description (nullable VARCHAR(1000), included in revision history). Other pages start with their file's import
description; their descriptions can be edited individually in the page preview. Save Draft and completion
both reject Other pages with missing descriptions. Existing records retain NULL until described.
Description inputs appear only for Other files/pages. Saving other types stores NULL even if stale
description text is submitted. Changing an Other page to a different type clears its current description
when saved; previous revisions retain the old text. Validation runs on Save so users can finish editing
the description before submitting Draft or completion changes.
Existing databases need these two nullable DESCRIPTION columns as defined in schema.sql; the configured
development database has been updated. Fresh databases receive them from the complete schema file.
Selected pages can change type, rotate or be removed in one transaction with one row-version update.
Invalid/stale selections are rejected before changes; deleting all pages of a source deactivates it.

Deleting a Draft or Completed document sets INUSE=0 on its database rows with the employee
performing the action, while physically deleting its recorded PDFs from the output folder.
Database document bytes and audit history remain. Modified or out-of-folder files are rejected;
failed database transactions restore files removed in that attempt.

CREATE_BY and UPDATE_BY come from the logged-in profile's EMPLOYEE_CODE, following the project's
existing client-profile pattern. Login and menu/action permissions follow the existing frontend Security Center flow, as in masterdata.

Saved edits preserve row history in the same tables. Each entity has a stable `<TABLE_NAME>_ID` and a
`REVISION_NO`; together they form the physical primary key. Editing retires the current row with
`INUSE = 0, IS_CURRENT = 0` and inserts a new revision with `INUSE = 1, IS_CURRENT = 1` in the same transaction. Retirement changes
only these flags and audit fields, preserving old values, page positions and PDF bytes. Revision
replacement carries forward CREATE_BY and CREATE_DATE and records the editor in UPDATE_BY
(SYSTEM for scheduled work). Saving the Accounting recipient list records a new selection for each selected employee.
This covers document metadata, status 04, page type/rotation/order, Draft/Completed saves, monthly
number allocation, email settings/recipient selections and delivery status/attempts. Deletes retire
rows without inserting replacements. Frontend edits remain local until Save.

`IS_CURRENT` is a regular 1/0 column following masterdata, and current queries require both
`IS_CURRENT = 1` and `INUSE = 1`. Functional unique indexes use
`IF(IS_CURRENT = 1 AND INUSE = 1, 1, NULL)` to allow multiple history rows with IS_CURRENT = 0
while enforcing one current row and preventing duplicate current file codes, page positions and
scheduled batches. Foreign keys retain stable entity identifiers through
MySQL 8.0's support for nonunique referenced indexes. Normal queries filter INUSE = 1 on every
versioned join; history is available by identifier ordered by REVISION_NO. Saved document revisions
appear in Search result, View and Preview modals, and the editor header. Preview shows PDF version
separately from the document row revision. Email Settings displays its saved setting revision.
A successful PDF save
retires previous publications, keeping their bytes in the database; the Share keeps the latest file
under the existing filename. Earlier overwrites made before this change cannot be reconstructed.

Email settings let administrators select active employees from the `ACCOUNTING` department in
`person.MEMBER_FED` and choose the daily digest time (default 17:00 Asia/Bangkok). After a PDF is
published successfully, the API queues it and sends a summary at the configured time with
the document code, PDF name, completion time and Server Share path. Changing the delivery time allows
another batch on the same day, containing only eligible PDFs that have not already been assigned or sent.
Each date/time pair is processed once; earlier batches remain in the delivery history. Failed recipients are retried;
already delivered recipient emails are not resent during normal retries. Configure the person directory
connection explicitly with `PERSON_HOST`, `PERSON_USER_NAME`, `PERSON_PASSWORD`, `PERSON_DB`, and
`PERSON_PORT` in each environment file. Person lookups use this connection only; no values fall back to
the main database connection. Missing/invalid configuration produces an error and the recipients dropdown
does not show previous query results after a failed refresh. The API reads env at startup using the same loader and dev commands as masterdata. Restart the API
after changing env so that its connection pools use the new values. Set `MERGE_PDF_MAIL_API_URL` to the mail relay endpoint. The database
schema for a new database is defined completely in `schema.sql`. CREATE TABLE IF NOT EXISTS does
not modify an existing table definition; the existing configured database must also have the revision
columns and indexes before this API version starts. Existing data is retained as revision 1.

The localhost/development-only middleware has been removed. Environment mode does not block API routes.
Settings is a separate menu (Security Center ID 730), with its page at
`src/_workspace/pages/settings` and its URL at `/settings`. Document order and Accounting email appear
on the same page, side by side on larger screens and stacked on smaller screens, with separate Save/Reset actions.
Document types can be dragged into order with the pointer or reordered using Space and arrow keys; changes are saved explicitly.
The old `/email-settings` and `/merge-pdf/email-settings` page URLs redirect to Settings.
Accounting email retains separate API routes/controllers/services/SQL under `email-settings`. The API uses POST `/email-settings/get`,
POST `/email-settings/accounting-people` and POST `/email-settings/update`. Merge PDF routes are mounted
under `/merge-pdf`, with file handling and business logic in its controller/services. The scheduler is started
from `_workspace/jobs/emailDigestJob.ts` after the API starts, following the masterdata job pattern.
The Save action uses the menu's `IS_UPDATE` permission through the existing project helper.

Document order uses the existing `MERGE_PDF_CATEGORY.SORT_ORDER`; no new tables or columns are needed.
POST `/settings/document-order/get` returns current categories in their configured order.
POST `/settings/document-order/update` accepts the complete ordered list of category IDs and their
revision numbers. Saves reject stale/incomplete lists and retire the current group before inserting
replacement revisions in one transaction, preserving audit employee codes and old ordering.
The editor loads the latest saved order before an import batch or Sort by document type action;
pages of the same type keep their relative order. Settings changes do not reorder saved PDFs.
Page changes remain local until the document is explicitly saved.

Query construction follows masterdata's service/SQL split. `sql/merge-pdf/MergePdfSQL.ts` and
`sql/email-settings/EmailSettingsSQL.ts` build SQL without accessing connections or services.
Their corresponding `MergePdfDataService` and `EmailSettingsDataService` execute statements,
bind values and map results; application services handle the document and email flows.
`RecordRevisionSQL` builds revision queries, while `RecordRevisionService` executes retirement
and replacement on the caller's transaction connection. Queries retain bound parameters,
row locks and the same transaction boundaries for document history and email delivery.

The naming convention follows examples such as `FLOW.FLOW_CODE` and
`ITEM_PURPOSE.ITEM_PURPOSE_NAME` for the entity's code and name. Shared audit and revision
columns use `CREATE_BY`, `CREATE_DATE`, `UPDATE_BY`, `UPDATE_DATE`, `INUSE`, `IS_CURRENT`
and `REVISION_NO`. Other fields describe their role, such as `ORIGINAL_FILE_NAME`,
`ENTRY_STATUS_CODE` and `RECIPIENT_EMAIL`.

The six email tables are:

| Table | Purpose |
| --- | --- |
| MERGE_PDF_EMAIL_SETTING | Daily send time and time zone; one current setting plus previous revisions. |
| MERGE_PDF_EMAIL_RECIPIENT | Selected Accounting employee codes; deselection sets INUSE to 0. |
| MERGE_PDF_EMAIL_QUEUE | Published PDF versions waiting for notification; edited/deleted jobs deactivate obsolete queue rows. |
| MERGE_PDF_EMAIL_DIGEST | One batch per date and configured send time, with status, attempt count and completion time. |
| MERGE_PDF_EMAIL_DIGEST_ITEM | Publications included in each daily batch. |
| MERGE_PDF_EMAIL_DIGEST_RECIPIENT | Recipient name/email snapshot and delivery status per batch, so retries skip delivered recipients. |

All six tables have INUSE, CREATE_BY, CREATE_DATE, UPDATE_BY and UPDATE_DATE. User changes use the
logged-in employee code; seeded settings and scheduler actions use SYSTEM. Failed batches remain eligible
for retry on later days, and inactive jobs/publications are excluded. The mail API accepts Server Share links
in the HTML body; this feature does not attach PDF files. Email clients may block file:// links, so the UNC path
is displayed as well. The relay has no confirmed idempotency contract: a crash after the relay accepts a mail
but before its delivery status is saved can cause a duplicate on retry.

Configuration follows masterdata: shared API application settings live in `.env`, database connection
settings live in each `.env.<mode>`, and connections use the generic prefix argument to `connection`.
Frontend application identity lives in `.env`; endpoint URLs live in each `.env.<mode>`. Development
connection values and the PDF output path have been copied to SIT, UAT, Production and Azure at the
user's request. Environment labels/modes still correspond to their files. `MERGE_PDF_OUTPUT_DIR` is
required; the output location is not hardcoded in the storage service. All modes currently share the same
Merge PDF database and output folder.


## Export Documents: Oversea, Document and Domestics

Export Documents is a parent menu (Security Center menu 799) with three pages:

| Menu | ID | API root | Workflow | Numbering |
|---|---|---|---|---|
| Oversea | 802 | `/export-control/combination` | `EXPORT` | Reserved from Export Record (E26-0001) |
| Document | 803 | `/export-control/document` | `EXPORT_DOCUMENT` | Add New, annual ED26-0001 |
| Domestics | 804 | `/export-control/domestics` | `EXPORT_DOMESTIC` | Add New, annual D26-0001 |

Document and Domestics use the six Export document types, shared with Oversea and edited only in
Export Settings. Their required types are fixed in code (`DocumentWorkflow.ts`): Document requires
HAWB, Domestics requires none. Neither checks ใบขน status 04, and neither joins the daily accounting email.
Otherwise they work like Import Documents (Add New with document year, editable HAWB, Save & Complete).
Export Record, the declaration number and the MER No./Invoice Date filters remain Oversea only.
ED and D numbers use their own MERGE_PDF_FILE_SEQUENCE rows (`ED26-`, `D26-`), created on first use.

Apply `src/_workspace/sql/merge-pdf/migrations/20261215_add_export_document_domestics.sql` once before
deploying: it adds the two workflows to `CK_MERGE_PDF_JOB_WORKFLOW`.
## General Documents

The General Documents menu uses Security Center MENU_ID 797 and frontend route
`/general-documents`. Its API uses the same route suffixes under
`/general-documents` instead of `/merge-pdf`. Grant its search/create/update/delete
permissions through Security Center as for Combination.

Before deploying to an existing database, pause the API/scheduler and apply
`src/_workspace/sql/merge-pdf/migrations/20261201_add_document_workflow.sql` once,
after the existing migrations above. Fresh databases use the updated schema.sql.
Deploy the frontend and API together. The migration marks all existing job
revisions as COMBINATION; new general jobs use GENERAL, retained by revisions
and restoration. Searches, dashboards, job locks and binary downloads are scoped
to the menu's workflow.

General Documents reuses the page editor, source BLOBs, output BLOBs, revision
history, row-version checks and cancellation/restoration. Users can set the
document name and import PDF, Excel and supported images. Import preserves page
order, with optional file/page notes. Document types, automatic classification,
HAWB and import-entry status are not part of this menu. Completion
requires at least one page and a name, with no required accounting document types
or import status 04. Save Draft retains editable sources; Save & Complete/Save
Changes creates the downloadable merged PDF entirely in the database. The output
publication has a timestamp and NULL NETWORK_PATH. It never allocates a monthly
Combination number, stamps a system Index, accesses the output share or queues
accounting email, including during cancellation/restoration. No output-directory
configuration is required for this menu.

Run `pnpm test:general-documents` for workflow isolation, database-only completion,
PDF order/rotation, Index omission, multipart API downloads, revision saves and
cancellation/restoration checks. Tests use an in-memory repository and real PDF
processing; they do not connect to a database, network share or email service.
