export const ExportRecordSQL = {
  byJob: (lock = false): string => {
    const sql = `SELECT
        R.INDEX_CODE
      , COALESCE(R.HAWB_OVERRIDE, R.HAWB) AS HAWB
      , R.HAWB AS SOURCE_HAWB
      , R.HAWB_OVERRIDE
      , R.DECLARATION_NO_OVERRIDE
      , R.INVOICE_ADDITIONS
      , R.INVOICE_REMOVALS
      , R.INVOICE_NO
      , R.SOURCE_FILE_NAME
      , R.SOURCE_SHEET_NAME
      , R.SOURCE_DATA
      , R.REVISION_NO
      , R.CREATE_BY
      , R.CREATE_DATE
      , R.UPDATE_BY
      , R.UPDATE_DATE
    FROM
        MERGE_PDF_EXPORT_RECORD R
    JOIN
        MERGE_PDF_JOB J
    ON
        J.MERGE_PDF_JOB_ID = R.MERGE_PDF_JOB_ID
    WHERE
        R.MERGE_PDF_JOB_ID = ?
        AND R.INUSE = 1
        AND R.IS_CURRENT = 1
        AND J.WORKFLOW = 'EXPORT'
        AND J.INUSE = 1
        AND J.IS_CURRENT = 1${lock ? ' FOR UPDATE' : ''}`
    return sql
  },
  // Export Data: the current record of each listed Oversea job, cancelled jobs included when listed.
  byJobs: (count: number): string => {
    const sql = `SELECT
        R.MERGE_PDF_JOB_ID
      , R.INDEX_CODE
      , COALESCE(R.HAWB_OVERRIDE, R.HAWB) AS HAWB
      , R.DECLARATION_NO_OVERRIDE
      , R.INVOICE_ADDITIONS
      , R.INVOICE_REMOVALS
      , R.SOURCE_DATA
    FROM
        MERGE_PDF_EXPORT_RECORD R
    JOIN
        MERGE_PDF_JOB J
    ON
        J.MERGE_PDF_JOB_ID = R.MERGE_PDF_JOB_ID
    WHERE
        R.MERGE_PDF_JOB_ID IN (${Array.from({ length: count }, () => '?').join(', ')})
        AND R.INUSE = 1
        AND R.IS_CURRENT = 1
        AND J.WORKFLOW = 'EXPORT'
        AND J.IS_CURRENT = 1`
    return sql
  },
  matching: (indexCount: number, lock = false, hawbCount = 0): string => {
    const sql = `SELECT
        R.MERGE_PDF_EXPORT_RECORD_ID
      , R.MERGE_PDF_JOB_ID
      , R.INDEX_CODE
      , R.HAWB
      , R.HAWB_OVERRIDE
      , R.INVOICE_ADDITIONS
      , R.INVOICE_REMOVALS
      , R.INVOICE_NO
      , R.SOURCE_DATA
      , J.STATUS
      , J.INUSE
    FROM
        MERGE_PDF_EXPORT_RECORD R
    JOIN
        MERGE_PDF_JOB J
    ON
        J.MERGE_PDF_JOB_ID = R.MERGE_PDF_JOB_ID
    WHERE
        (R.INDEX_CODE IN (${Array.from({ length: indexCount }, () => '?').join(', ')})${
          hawbCount
            ? `
                OR R.HAWB IN (${Array.from({ length: hawbCount }, () => '?').join(', ')})`
            : ''
        })
        AND R.INUSE = 1
        AND R.IS_CURRENT = 1
        AND J.WORKFLOW = 'EXPORT'
        AND J.IS_CURRENT = 1
    ORDER BY
        R.MERGE_PDF_EXPORT_RECORD_ID${lock ? ' FOR UPDATE' : ''}`
    return sql
  },
  insertJobs: (count: number): string => {
    const sql = `INSERT INTO MERGE_PDF_JOB
    (
        MERGE_PDF_JOB_CODE
      , MERGE_PDF_JOB_TITLE
      , STAMP_FONT_SIZE
      , WORKFLOW
      , CREATE_BY
      , UPDATE_BY
    )
    VALUES
        ${Array.from({ length: count }, () => "(?, ?, ?, 'EXPORT', ?, ?)").join(', ')}`
    return sql
  },
  insertedJobs: (count: number): string => {
    const sql = `SELECT
        MERGE_PDF_JOB_ID AS JOB_ID
      , MERGE_PDF_JOB_CODE AS JOB_CODE
    FROM
        MERGE_PDF_JOB
    WHERE
        WORKFLOW = 'EXPORT'
        AND IS_CURRENT = 1
        AND INUSE = 1
        AND MERGE_PDF_JOB_CODE IN (${Array.from({ length: count }, () => '?').join(', ')})`
    return sql
  },
  insert: (count = 1): string => {
    const sql = `INSERT INTO MERGE_PDF_EXPORT_RECORD
    (
        MERGE_PDF_JOB_ID
      , INDEX_CODE
      , HAWB
      , INVOICE_NO
      , IDENTITY_SHA256
      , SOURCE_FILE_NAME
      , SOURCE_SHA256
      , SOURCE_SHEET_NAME
      , SOURCE_DATA
      , INVOICE_DATE
      , REMARK
      , CREATE_BY
      , UPDATE_BY
    )
    VALUES
        ${Array.from({ length: count }, () => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`
    return sql
  },
  whereRecord: (): string => 'MERGE_PDF_EXPORT_RECORD_ID = ?',
  whereJob: (): string => 'MERGE_PDF_JOB_ID = ?',
}
