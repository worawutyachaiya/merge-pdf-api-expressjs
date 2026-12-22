import { categoryWorkflow, getDocumentWorkflow } from '@src/_workspace/services/merge-pdf/DocumentWorkflow'

// Only the server-selected enum is interpolated; request values remain parameters.
const workflowWhere = () => `J.WORKFLOW = '${getDocumentWorkflow()}'`
const exportHawb = () => (getDocumentWorkflow() === 'EXPORT' ? 'COALESCE(E.HAWB_OVERRIDE, E.HAWB)' : 'E.HAWB')

const jobTitle = `CASE
    WHEN (J.WORKFLOW = 'COMBINATION' AND J.MERGE_PDF_JOB_CODE REGEXP '^I[0-9]{2}-[0-9]{4,}$')
        OR (J.WORKFLOW = 'EXPORT_DOCUMENT' AND J.MERGE_PDF_JOB_CODE REGEXP '^ED[0-9]{2}-[0-9]{4,}$')
        OR (J.WORKFLOW = 'EXPORT_DOMESTIC' AND J.MERGE_PDF_JOB_CODE REGEXP '^D[0-9]{2}-[0-9]{4,}$') THEN J.MERGE_PDF_JOB_CODE
    ELSE J.MERGE_PDF_JOB_TITLE
END`

const jobSelect = () => {
  const sql = `SELECT
        J.MERGE_PDF_JOB_ID AS JOB_ID
      , J.MERGE_PDF_JOB_CODE AS JOB_CODE
      , ${jobTitle} AS JOB_TITLE
      , J.MERGE_PDF_JOB_REFERENCE AS JOB_REFERENCE
      , J.INUSE
      , J.WORKFLOW
      , J.HAWB_OVERRIDE
      , J.STATUS
      , J.ROW_VERSION
      , J.STAMP_X
      , J.STAMP_Y
      , J.STAMP_FONT_SIZE
      , J.STAMP_STYLE
      , (
            SELECT
                E.INDEX_CODE
            FROM
                MERGE_PDF_EXPORT_RECORD E
            WHERE
                E.MERGE_PDF_JOB_ID = J.MERGE_PDF_JOB_ID
                AND E.INUSE = 1
                AND E.IS_CURRENT = 1) AS EXPORT_INDEX
      , (
            SELECT
                ${exportHawb()}
            FROM
                MERGE_PDF_EXPORT_RECORD E
            WHERE
                E.MERGE_PDF_JOB_ID = J.MERGE_PDF_JOB_ID
                AND E.INUSE = 1
                AND E.IS_CURRENT = 1) AS EXPORT_HAWB
      , (
            SELECT
                E.INVOICE_NO
            FROM
                MERGE_PDF_EXPORT_RECORD E
            WHERE
                E.MERGE_PDF_JOB_ID = J.MERGE_PDF_JOB_ID
                AND E.INUSE = 1
                AND E.IS_CURRENT = 1) AS EXPORT_INVOICE
      , (
            SELECT
                E.DECLARATION_NO_OVERRIDE
            FROM
                MERGE_PDF_EXPORT_RECORD E
            WHERE
                E.MERGE_PDF_JOB_ID = J.MERGE_PDF_JOB_ID
                AND E.INUSE = 1
                AND E.IS_CURRENT = 1) AS DECLARATION_NO_OVERRIDE
      , COALESCE((
                SELECT
                    MAX(R.PUBLICATION_VERSION)
                FROM
                    MERGE_PDF_PUBLICATION R
                WHERE
                    R.MERGE_PDF_JOB_ID = J.MERGE_PDF_JOB_ID
                    AND R.STATUS = 'PUBLISHED'), 0) AS REVISION_NO
      , J.CREATE_DATE
      , J.CREATE_BY
      , J.UPDATE_DATE
      , J.UPDATE_BY
      , J.LAST_COMPLETE_DATE AS LAST_COMPLETED_AT
      , (
            SELECT
                OUTPUT_FILE_NAME
            FROM
                MERGE_PDF_PUBLICATION R
            WHERE
                R.MERGE_PDF_JOB_ID = J.MERGE_PDF_JOB_ID
                AND R.STATUS = 'PUBLISHED'
                AND R.INUSE = 1
                AND R.IS_CURRENT = 1
            ORDER BY
                R.PUBLICATION_VERSION DESC
            LIMIT
                1) AS OUTPUT_FILE_NAME
      , (
            SELECT
                NETWORK_PATH
            FROM
                MERGE_PDF_PUBLICATION R
            WHERE
                R.MERGE_PDF_JOB_ID = J.MERGE_PDF_JOB_ID
                AND R.STATUS = 'PUBLISHED'
                AND R.INUSE = 1
                AND R.IS_CURRENT = 1
            ORDER BY
                R.PUBLICATION_VERSION DESC
            LIMIT
                1) AS NETWORK_PATH
      , (
            SELECT
                COUNT(*)
            FROM
                MERGE_PDF_DOCUMENT D
            WHERE
                D.MERGE_PDF_JOB_ID = J.MERGE_PDF_JOB_ID
                AND D.INUSE = 1
                AND D.IS_CURRENT = 1) AS DOCUMENT_COUNT
      , (
            SELECT
                COUNT(*)
            FROM
                MERGE_PDF_PAGE P
            WHERE
                P.MERGE_PDF_JOB_ID = J.MERGE_PDF_JOB_ID
                AND P.INUSE = 1
                AND P.IS_CURRENT = 1) AS PAGE_COUNT
    FROM
        MERGE_PDF_JOB J`
  return sql
}

const sortColumns = {
  JOB_TITLE: 'JOB_TITLE',
  STATUS: 'J.STATUS',
  DOCUMENT_COUNT: 'DOCUMENT_COUNT',
  PAGE_COUNT: 'PAGE_COUNT',
  UPDATE_DATE: 'J.UPDATE_DATE',
  UPDATE_BY: 'J.UPDATE_BY',
} as const

export const MergePdfSQL = {
  getNextImportNumber: (): string => {
    const sql = `SELECT
        NEXT_VALUE
      , INUSE
    FROM
        MERGE_PDF_FILE_SEQUENCE
    WHERE
        PREFIX = ?
    ORDER BY
        REVISION_NO DESC
    LIMIT
        1`
    return sql
  },
  getDocumentStatuses: (jobIds: readonly number[]): string => {
    const sql = `SELECT
        P.MERGE_PDF_JOB_ID AS JOB_ID
      , COALESCE(P.MERGE_PDF_CATEGORY_ID, D.MERGE_PDF_CATEGORY_ID) AS CATEGORY_ID
      , SUM(CASE
                    WHEN P.CLASSIFICATION_SOURCE = 'UNKNOWN' THEN 0
                    ELSE 1
                END) AS PAGE_COUNT
      , SUM(CASE
                    WHEN P.CLASSIFICATION_SOURCE = 'UNKNOWN' THEN 1
                    ELSE 0
                END) AS UNCLASSIFIED_PAGE_COUNT
    FROM
        MERGE_PDF_PAGE P
    JOIN
        MERGE_PDF_DOCUMENT D
    ON
        D.MERGE_PDF_DOCUMENT_ID = P.MERGE_PDF_DOCUMENT_ID
    WHERE
        P.INUSE = 1
        AND P.IS_CURRENT = 1
        AND D.INUSE = 1
        AND D.IS_CURRENT = 1
        AND P.MERGE_PDF_JOB_ID IN (${jobIds.map(() => '?').join(',')})
    GROUP BY
        P.MERGE_PDF_JOB_ID
      , COALESCE(P.MERGE_PDF_CATEGORY_ID, D.MERGE_PDF_CATEGORY_ID)`
    return sql
  },
  getEnabledCategoryIds: (required = false): string => {
    const sql = `SELECT
        MERGE_PDF_CATEGORY_ID AS CATEGORY_ID
      , MERGE_PDF_CATEGORY_CODE AS CATEGORY_CODE
    FROM
        MERGE_PDF_CATEGORY
    WHERE
        WORKFLOW = '${categoryWorkflow()}'
        AND INUSE = 1
        AND IS_CURRENT = 1
        AND IS_ENABLED = 1 ${required ? ' AND REQUIRED_FOR_COMPLETE = 1' : ''}
    ORDER BY
        SORT_ORDER`
    return sql
  },
  getImportEntrySources: (count: number): string => {
    const sql = `SELECT
        MERGE_PDF_JOB_ID AS JOB_ID
      , MERGE_PDF_DOCUMENT_ID AS DOCUMENT_ID
      , SOURCE_PAGE_NUMBER
    FROM
        (
            SELECT
                P.MERGE_PDF_JOB_ID
              , P.MERGE_PDF_DOCUMENT_ID
              , CASE
                    WHEN D.MERGE_PDF_CATEGORY_ID = 1 THEN 1
                    ELSE P.SOURCE_PAGE_NUMBER
                END AS SOURCE_PAGE_NUMBER
              , ROW_NUMBER() OVER(
                PARTITION BY
                    P.MERGE_PDF_JOB_ID
                ORDER BY
                    D.UPLOAD_ORDER
                  , P.SOURCE_PAGE_NUMBER
                  , P.MERGE_PDF_PAGE_ID) AS ROW_RANK
            FROM
                MERGE_PDF_PAGE P
            JOIN
                MERGE_PDF_DOCUMENT D
            ON
                D.MERGE_PDF_JOB_ID = P.MERGE_PDF_JOB_ID
                AND D.MERGE_PDF_DOCUMENT_ID = P.MERGE_PDF_DOCUMENT_ID
            WHERE
                P.INUSE = 1
                AND P.IS_CURRENT = 1
                AND COALESCE(P.MERGE_PDF_CATEGORY_ID, D.MERGE_PDF_CATEGORY_ID) = 1
                AND D.INUSE = 1
                AND D.IS_CURRENT = 1
                AND P.MERGE_PDF_JOB_ID IN (${Array(count).fill('?').join(', ')})) entry_pages
    WHERE
        ROW_RANK = 1`
    return sql
  },
  listJobsWhere: (): string => {
    const sql = `WHERE
        ${workflowWhere()}
        AND (J.IS_CURRENT = 1
                OR (? = 1
                    AND J.INUSE = 0
                    AND NOT EXISTS (
                    SELECT
                        1
                    FROM
                        MERGE_PDF_JOB newer
                    WHERE
                        newer.MERGE_PDF_JOB_ID = J.MERGE_PDF_JOB_ID
                        AND newer.REVISION_NO > J.REVISION_NO)))
        AND (J.INUSE = 1
                OR ? = 1)
        AND (? = ''
                OR J.MERGE_PDF_JOB_TITLE LIKE ?
                OR J.MERGE_PDF_JOB_CODE LIKE ?
                OR (J.WORKFLOW = 'EXPORT'
                    AND EXISTS (
                    SELECT
                        1
                    FROM
                        MERGE_PDF_EXPORT_RECORD E
                    WHERE
                        E.MERGE_PDF_JOB_ID = J.MERGE_PDF_JOB_ID
                        AND E.INUSE = 1
                        AND E.IS_CURRENT = 1
                        AND E.INVOICE_NO LIKE ?)))
        AND (? = 'ALL'
                OR J.STATUS = ?)
        AND (? = ''
                OR (${jobTitle}) LIKE ?)
        AND (? = ''
                OR J.UPDATE_BY LIKE ?)
        AND (? = ''
                OR J.CREATE_BY LIKE ?)
        AND (? IS NULL
                OR J.CREATE_DATE >= ?)
        AND (? IS NULL
                OR J.CREATE_DATE <= ?)
        AND (? = ''
                OR J.UPDATE_BY LIKE ?)
        AND (? IS NULL
                OR J.UPDATE_DATE >= ?)
        AND (? IS NULL
                OR J.UPDATE_DATE <= ?)
        AND ((? IS NULL
                    AND ? IS NULL
                    AND ? = '')
                OR EXISTS (
                SELECT
                    1
                FROM
                    MERGE_PDF_EXPORT_RECORD E
                WHERE
                    E.MERGE_PDF_JOB_ID = J.MERGE_PDF_JOB_ID
                    AND NOT EXISTS (
                    SELECT
                        1
                    FROM
                        MERGE_PDF_EXPORT_RECORD newer
                    WHERE
                        newer.MERGE_PDF_EXPORT_RECORD_ID = E.MERGE_PDF_EXPORT_RECORD_ID
                        AND newer.REVISION_NO > E.REVISION_NO)
                    AND (? IS NULL
                            OR E.INVOICE_DATE >= ?)
                    AND (? IS NULL
                            OR E.INVOICE_DATE <= ?)
                    AND (? = ''
                            OR E.REMARK LIKE ?)))`
    return sql
  },
  listJobsOrderBy: (sortBy: 'JOB_TITLE' | 'STATUS' | 'DOCUMENT_COUNT' | 'PAGE_COUNT' | 'UPDATE_DATE' | 'UPDATE_BY', sortDesc: boolean): string => {
    const direction = sortDesc ? 'DESC' : 'ASC'
    // Export INDEX (E26-0001): sort by year, then by number, so E26-1000 follows E26-0999 and E27-0001 follows both.
    if (sortBy === 'JOB_TITLE' && getDocumentWorkflow() === 'EXPORT')
      return `SUBSTRING_INDEX(J.MERGE_PDF_JOB_TITLE, '-', 1) ${direction}
      , CAST(SUBSTRING_INDEX(J.MERGE_PDF_JOB_TITLE, '-', -1) AS UNSIGNED) ${direction}
      , J.MERGE_PDF_JOB_TITLE ${direction}
      , J.MERGE_PDF_JOB_ID DESC`
    // Document/Domestics แสดงเลข ED/D จาก JOB_CODE จึงต้องเรียงจากค่าที่แสดงจริง ไม่ใช่ title ดิบ
    if (sortBy === 'JOB_TITLE' && (getDocumentWorkflow() === 'EXPORT_DOCUMENT' || getDocumentWorkflow() === 'EXPORT_DOMESTIC'))
      return `SUBSTRING_INDEX((${jobTitle}), '-', 1) ${direction}
      , CAST(SUBSTRING_INDEX((${jobTitle}), '-', -1) AS UNSIGNED) ${direction}
      , (${jobTitle}) ${direction}
      , J.MERGE_PDF_JOB_ID DESC`
    return `${sortColumns[sortBy]} ${direction}, J.MERGE_PDF_JOB_ID DESC`
  },
  listJobs: (sortBy: keyof typeof sortColumns, sortDesc: boolean): string =>
    `${jobSelect()} ${MergePdfSQL.listJobsWhere()} ORDER BY ${MergePdfSQL.listJobsOrderBy(sortBy, sortDesc)} LIMIT ? OFFSET ?`,
  countJobs: (): string => {
    const sql = `SELECT
        COUNT(*) AS TOTAL
    FROM
        MERGE_PDF_JOB J ${MergePdfSQL.listJobsWhere()}`
    return sql
  },
  dashboardStats: (): string => {
    const sql = `SELECT
        COALESCE(SUM(CASE
                        WHEN J.STATUS = 'DRAFT' THEN 1
                        ELSE 0
                    END), 0) AS DRAFT_COUNT
      , COALESCE(SUM(CASE
                        WHEN J.STATUS = 'COMPLETED' THEN 1
                        ELSE 0
                    END), 0) AS COMPLETED_COUNT
    FROM
        MERGE_PDF_JOB J
    WHERE
        ${workflowWhere()}
        AND J.IS_CURRENT = 1
        AND J.INUSE = 1
        AND J.STATUS IN ('DRAFT', 'COMPLETED')
        AND (? = ''
                OR J.CREATE_BY LIKE ?)
        AND (? IS NULL
                OR J.CREATE_DATE >= ?)
        AND (? IS NULL
                OR J.CREATE_DATE <= ?)
        AND (? = ''
                OR J.UPDATE_BY LIKE ?)
        AND (? IS NULL
                OR J.UPDATE_DATE >= ?)
        AND (? IS NULL
                OR J.UPDATE_DATE <= ?)`
    return sql
  },
  dashboardStatusJobs: (): string => {
    const sql = `SELECT
        J.MERGE_PDF_JOB_ID AS JOB_ID
      , J.MERGE_PDF_JOB_CODE AS JOB_CODE
      , ${jobTitle} AS JOB_TITLE
      , (
            SELECT
                E.INVOICE_NO
            FROM
                MERGE_PDF_EXPORT_RECORD E
            WHERE
                E.MERGE_PDF_JOB_ID = J.MERGE_PDF_JOB_ID
                AND E.INUSE = 1
                AND E.IS_CURRENT = 1) AS EXPORT_INVOICE
      , (
            SELECT
                ${exportHawb()}
            FROM
                MERGE_PDF_EXPORT_RECORD E
            WHERE
                E.MERGE_PDF_JOB_ID = J.MERGE_PDF_JOB_ID
                AND E.INUSE = 1
                AND E.IS_CURRENT = 1) AS EXPORT_HAWB
      , J.STATUS
      , J.CREATE_DATE
      , (
            SELECT
                COUNT(*)
            FROM
                MERGE_PDF_DOCUMENT D
            WHERE
                D.MERGE_PDF_JOB_ID = J.MERGE_PDF_JOB_ID
                AND D.INUSE = 1
                AND D.IS_CURRENT = 1) AS DOCUMENT_COUNT
    FROM
        MERGE_PDF_JOB J
    WHERE
        ${workflowWhere()}
        AND J.IS_CURRENT = 1
        AND J.INUSE = 1
        AND J.STATUS = ?
        AND (? = ''
                OR J.CREATE_BY LIKE ?)
        AND (? IS NULL
                OR J.CREATE_DATE >= ?)
        AND (? IS NULL
                OR J.CREATE_DATE <= ?)
        AND (? = ''
                OR J.UPDATE_BY LIKE ?)
        AND (? IS NULL
                OR J.UPDATE_DATE >= ?)
        AND (? IS NULL
                OR J.UPDATE_DATE <= ?)
    ORDER BY
        J.CREATE_DATE DESC
      , J.MERGE_PDF_JOB_ID DESC`
    return sql
  },
  getJob: (): string => `${jobSelect()} WHERE J.MERGE_PDF_JOB_ID = ? AND ${workflowWhere()} AND J.INUSE = 1 AND J.IS_CURRENT = 1`,
  lockJob: (): string => `${jobSelect()} WHERE J.MERGE_PDF_JOB_ID = ? AND ${workflowWhere()} AND J.INUSE = 1 AND J.IS_CURRENT = 1 FOR UPDATE`,
  getDocuments: (): string => {
    const sql = `SELECT
        D.MERGE_PDF_DOCUMENT_ID AS DOCUMENT_ID
      , D.MERGE_PDF_JOB_ID AS JOB_ID
      , D.MERGE_PDF_CATEGORY_ID AS CATEGORY_ID
      , C.MERGE_PDF_CATEGORY_NAME AS CATEGORY_NAME
      , D.ORIGINAL_FILE_NAME
      , D.SOURCE_TYPE
      , D.PDF_PAGE_COUNT
      , D.ENTRY_STATUS_CODE
      , D.ENTRY_STATUS_SOURCE
      , D.DESCRIPTION
      , D.UPLOAD_ORDER
    FROM
        MERGE_PDF_DOCUMENT AS D
    INNER JOIN
        MERGE_PDF_CATEGORY AS C
    ON
        C.MERGE_PDF_CATEGORY_ID = D.MERGE_PDF_CATEGORY_ID
        AND C.WORKFLOW = '${categoryWorkflow()}'
    WHERE
        D.MERGE_PDF_JOB_ID = ?
        AND D.INUSE = 1
        AND D.IS_CURRENT = 1
        AND C.INUSE = 1
        AND C.IS_CURRENT = 1
    ORDER BY
        C.SORT_ORDER
      , D.UPLOAD_ORDER`
    return sql
  },
  getPages: (): string => {
    const sql = `SELECT
        P.MERGE_PDF_PAGE_ID AS PAGE_ID
      , P.MERGE_PDF_DOCUMENT_ID AS DOCUMENT_ID
      , P.SOURCE_PAGE_NUMBER
      , P.ROTATION_DEGREES
      , P.DESKEW_DEGREES
      , P.CONTENT_SCALE_PERCENT
      , P.CONTENT_OFFSET_X
      , P.CONTENT_OFFSET_Y
      , P.SORT_ORDER
      , COALESCE(P.MERGE_PDF_CATEGORY_ID, D.MERGE_PDF_CATEGORY_ID) AS CATEGORY_ID
      , P.CLASSIFICATION_SOURCE
      , P.CLASSIFICATION_CONFIDENCE
      , P.DESCRIPTION
      , P.EDITOR_ANNOTATIONS
    FROM
        MERGE_PDF_PAGE P
    JOIN
        MERGE_PDF_DOCUMENT D
    ON
        D.MERGE_PDF_DOCUMENT_ID = P.MERGE_PDF_DOCUMENT_ID
    WHERE
        P.MERGE_PDF_JOB_ID = ?
        AND P.INUSE = 1
        AND P.IS_CURRENT = 1
        AND D.INUSE = 1
        AND D.IS_CURRENT = 1
    ORDER BY
        P.SORT_ORDER`
    return sql
  },
  getPublications: (): string => {
    const sql = `SELECT
        MERGE_PDF_PUBLICATION_ID AS PUBLICATION_ID
      , PUBLICATION_VERSION
      , STATUS
      , OUTPUT_FILE_NAME
      , NETWORK_PATH
      , PUBLISH_DATE AS PUBLISHED_AT
    FROM
        MERGE_PDF_PUBLICATION
    WHERE
        MERGE_PDF_JOB_ID = ?
        AND INUSE = 1
        AND IS_CURRENT = 1
    ORDER BY
        PUBLICATION_VERSION DESC`
    return sql
  },
  getDocumentPdf: (): string => {
    const sql = `SELECT
        D.MERGE_PDF_DOCUMENT_ID AS DOCUMENT_ID
      , D.NORMALIZED_PDF_BYTES
    FROM
        MERGE_PDF_DOCUMENT D
    JOIN
        MERGE_PDF_JOB J
    ON
        J.MERGE_PDF_JOB_ID = D.MERGE_PDF_JOB_ID
    WHERE
        D.MERGE_PDF_DOCUMENT_ID = ?
        AND D.INUSE = 1
        AND D.IS_CURRENT = 1
        AND ${workflowWhere()}
        AND J.INUSE = 1
        AND J.IS_CURRENT = 1`
    return sql
  },
  getOriginalDocument: (): string => {
    const sql = `SELECT
        D.ORIGINAL_FILE_NAME
      , D.SOURCE_MIME
      , D.ORIGINAL_BYTES
    FROM
        MERGE_PDF_DOCUMENT D
    JOIN
        MERGE_PDF_JOB J
    ON
        J.MERGE_PDF_JOB_ID = D.MERGE_PDF_JOB_ID
    WHERE
        D.MERGE_PDF_JOB_ID = ?
        AND D.MERGE_PDF_DOCUMENT_ID = ?
        AND D.INUSE = 1
        AND D.IS_CURRENT = 1
        AND ${workflowWhere()}
        AND J.INUSE = 1
        AND J.IS_CURRENT = 1`
    return sql
  },
  getDeletionPublications: (): string => {
    const sql = `SELECT
        OUTPUT_FILE_NAME
      , NETWORK_PATH
      , OUTPUT_SHA256
    FROM
        MERGE_PDF_PUBLICATION
    WHERE
        MERGE_PDF_JOB_ID = ?
        AND INUSE = 1
        AND IS_CURRENT = 1
        AND STATUS = 'PUBLISHED'
    ORDER BY
        PUBLICATION_VERSION DESC`
    return sql
  },
  getPagePdfSource: (): string => {
    const sql = `SELECT
        P.SOURCE_PAGE_NUMBER
      , P.ROTATION_DEGREES
      , P.DESKEW_DEGREES
      , P.CONTENT_SCALE_PERCENT
      , P.CONTENT_OFFSET_X
      , P.CONTENT_OFFSET_Y
      , D.NORMALIZED_PDF_BYTES
    FROM
        MERGE_PDF_PAGE P
    JOIN
        MERGE_PDF_DOCUMENT D
    ON
        D.MERGE_PDF_DOCUMENT_ID = P.MERGE_PDF_DOCUMENT_ID
    JOIN
        MERGE_PDF_JOB J
    ON
        J.MERGE_PDF_JOB_ID = P.MERGE_PDF_JOB_ID
    WHERE
        P.MERGE_PDF_JOB_ID = ?
        AND P.MERGE_PDF_PAGE_ID = ?
        AND P.INUSE = 1
        AND P.IS_CURRENT = 1
        AND D.INUSE = 1
        AND D.IS_CURRENT = 1
        AND ${workflowWhere()}
        AND J.INUSE = 1
        AND J.IS_CURRENT = 1`
    return sql
  },
  getPageThumbnailSource: (): string => {
    const sql = `SELECT
        P.MERGE_PDF_DOCUMENT_ID AS DOCUMENT_ID
      , P.SOURCE_PAGE_NUMBER
      , P.ROTATION_DEGREES
      , D.PDF_PAGE_COUNT
    FROM
        MERGE_PDF_PAGE P
    JOIN
        MERGE_PDF_DOCUMENT D
    ON
        D.MERGE_PDF_DOCUMENT_ID = P.MERGE_PDF_DOCUMENT_ID
    JOIN
        MERGE_PDF_JOB J
    ON
        J.MERGE_PDF_JOB_ID = P.MERGE_PDF_JOB_ID
    WHERE
        P.MERGE_PDF_JOB_ID = ?
        AND P.MERGE_PDF_PAGE_ID = ?
        AND P.INUSE = 1
        AND P.IS_CURRENT = 1
        AND D.INUSE = 1
        AND D.IS_CURRENT = 1
        AND ${workflowWhere()}
        AND J.INUSE = 1
        AND J.IS_CURRENT = 1`
    return sql
  },
  getPublicationPdf: (): string => {
    const sql = `SELECT
        P.OUTPUT_PDF_BYTES
      , P.OUTPUT_FILE_NAME
    FROM
        MERGE_PDF_PUBLICATION P
    JOIN
        MERGE_PDF_JOB J
    ON
        J.MERGE_PDF_JOB_ID = P.MERGE_PDF_JOB_ID
    WHERE
        P.MERGE_PDF_JOB_ID = ?
        AND P.MERGE_PDF_PUBLICATION_ID = ?
        AND P.STATUS = 'PUBLISHED'
        AND P.INUSE = 1
        AND P.IS_CURRENT = 1
        AND ${workflowWhere()}
        AND J.INUSE = 1
        AND J.IS_CURRENT = 1`
    return sql
  },
  getPendingPublication: (): string => {
    const sql = `SELECT
        MERGE_PDF_PUBLICATION_ID AS PUBLICATION_ID
      , OUTPUT_FILE_NAME
      , OUTPUT_PDF_BYTES
      , NETWORK_PATH
    FROM
        MERGE_PDF_PUBLICATION
    WHERE
        MERGE_PDF_JOB_ID = ?
        AND STATUS = 'PENDING'
        AND INUSE = 1
        AND IS_CURRENT = 1
    ORDER BY
        PUBLICATION_VERSION DESC
    LIMIT
        1`
    return sql
  },
  getLatestPublished: (): string => {
    const sql = `SELECT
        MERGE_PDF_PUBLICATION_ID AS PUBLICATION_ID
      , PUBLICATION_VERSION
      , STATUS
      , OUTPUT_FILE_NAME
      , NETWORK_PATH
      , PUBLISH_DATE AS PUBLISHED_AT
      , OUTPUT_PDF_BYTES
      , OUTPUT_SHA256
    FROM
        MERGE_PDF_PUBLICATION
    WHERE
        MERGE_PDF_JOB_ID = ?
        AND STATUS = 'PUBLISHED'
        AND INUSE = 1
        AND IS_CURRENT = 1
    ORDER BY
        PUBLICATION_VERSION DESC
    LIMIT
        1`
    return sql
  },
  ensureFileSequence: (): string => {
    const sql = `INSERT INTO MERGE_PDF_FILE_SEQUENCE
    (
        PREFIX
      , NEXT_VALUE
      , CREATE_BY
      , UPDATE_BY
    )
    VALUES
        (?, 1, ?, ?) ON DUPLICATE KEY UPDATE PREFIX = PREFIX`
    return sql
  },
  lockFileSequence: (): string => {
    const sql = `SELECT
        NEXT_VALUE
      , INUSE
    FROM
        MERGE_PDF_FILE_SEQUENCE
    WHERE
        PREFIX = ?
    ORDER BY
        REVISION_NO DESC
    LIMIT
        1
    FOR UPDATE`
    return sql
  },
  whereFileSequence: (): string => 'PREFIX = ?',
  // Every revision, including cancelled jobs: a restored job keeps its code and published file name.
  importCodesWithPrefix: (): string => {
    const sql = `SELECT DISTINCT
        MERGE_PDF_JOB_CODE AS JOB_CODE
    FROM
        MERGE_PDF_JOB
    WHERE
        MERGE_PDF_JOB_CODE LIKE ?`
    return sql
  },
  whereJob: (): string => 'MERGE_PDF_JOB_ID = ?',
  insertJob: (): string => {
    const sql = `INSERT INTO MERGE_PDF_JOB
    (
        MERGE_PDF_JOB_CODE
      , MERGE_PDF_JOB_TITLE
      , MERGE_PDF_JOB_REFERENCE
      , STAMP_FONT_SIZE
      , WORKFLOW
      , CREATE_BY
      , UPDATE_BY
    )
    VALUES
        (?, ?, ?, ?, ?, ?, ?)`
    return sql
  },
  incrementRowVersion: (): string => 'ROW_VERSION + 1',
  savedJobStatus: (): string => {
    const sql = `CASE
            WHEN LAST_COMPLETE_DATE IS NOT NULL THEN 'COMPLETED'
            ELSE STATUS
        END`
    return sql
  },
  softDeleteJob: (): string => {
    const sql = `UPDATE MERGE_PDF_JOB
    SET
        INUSE = 0
      , IS_CURRENT = 1
      , ROW_VERSION = ROW_VERSION + 1
      , UPDATE_BY = ?
    WHERE
        MERGE_PDF_JOB_ID = ?
        AND INUSE = 1
        AND IS_CURRENT = 1
        AND STATUS <> 'COMPLETING'
        AND (? = 0
                OR STATUS = 'DRAFT')`
    return sql
  },
  softDeleteJobPages: (): string => {
    const sql = `UPDATE MERGE_PDF_PAGE
    SET
        INUSE = 0
      , IS_CURRENT = 0
      , UPDATE_BY = ?
    WHERE
        MERGE_PDF_JOB_ID = ?
        AND INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
  softDeleteJobDocuments: (): string => {
    const sql = `UPDATE MERGE_PDF_DOCUMENT
    SET
        INUSE = 0
      , IS_CURRENT = 0
      , UPDATE_BY = ?
    WHERE
        MERGE_PDF_JOB_ID = ?
        AND INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
  softDeleteJobPublications: (): string => {
    const sql = `UPDATE MERGE_PDF_PUBLICATION
    SET
        INUSE = 0
      , IS_CURRENT = 0
      , UPDATE_BY = ?
    WHERE
        MERGE_PDF_JOB_ID = ?
        AND INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
  lockLatestJobRevision: (): string => {
    const sql = `SELECT
        MERGE_PDF_JOB_ID
      , REVISION_NO
      , ROW_VERSION
      , INUSE
      , IS_CURRENT
      , UPDATE_DATE
      , UPDATE_BY
    FROM
        MERGE_PDF_JOB J
    WHERE
        MERGE_PDF_JOB_ID = ?
        AND ${workflowWhere()}
    ORDER BY
        REVISION_NO DESC
    LIMIT
        1
    FOR UPDATE`
    return sql
  },
  lockCancelledChildRevisions: (table: 'MERGE_PDF_DOCUMENT' | 'MERGE_PDF_PAGE' | 'MERGE_PDF_PUBLICATION'): string => {
    const sql = `SELECT
        ${table}_ID
      , REVISION_NO
    FROM
        ${table}
    WHERE
        MERGE_PDF_JOB_ID = ?
        AND INUSE = 0
        AND IS_CURRENT = 0
        AND UPDATE_DATE >= ?
        AND UPDATE_BY = ?
    FOR UPDATE`
    return sql
  },
  retireCancelledJobRevision: (): string => {
    const sql = `UPDATE MERGE_PDF_JOB
    SET
        IS_CURRENT = 0
    WHERE
        MERGE_PDF_JOB_ID = ?
        AND REVISION_NO = ?`
    return sql
  },
  insertDocument: (): string => {
    const sql = `INSERT INTO MERGE_PDF_DOCUMENT
    (
        MERGE_PDF_JOB_ID
      , MERGE_PDF_CATEGORY_ID
      , UPLOAD_ORDER
      , ORIGINAL_FILE_NAME
      , SOURCE_TYPE
      , SOURCE_MIME
      , ORIGINAL_SIZE_BYTES
      , ORIGINAL_SHA256
      , ORIGINAL_BYTES
      , NORMALIZED_PDF_SIZE_BYTES
      , NORMALIZED_PDF_SHA256
      , NORMALIZED_PDF_BYTES
      , PDF_PAGE_COUNT
      , ENTRY_STATUS_CODE
      , ENTRY_STATUS_SOURCE
      , DESCRIPTION
      , CREATE_BY
      , UPDATE_BY
    )
    VALUES
        (?, ?, ?, ?, ?, ?, ?, ?, X'', ?, ?, X'', ?, ?, ?, ?, ?, ?)`
    return sql
  },
  writeOriginalDocumentBytes: (): string => {
    const sql = `UPDATE MERGE_PDF_DOCUMENT
    SET
        ORIGINAL_BYTES = FROM_BASE64(?)
    WHERE
        MERGE_PDF_DOCUMENT_ID = ?
        AND REVISION_NO = 1
        AND INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
  writeNormalizedDocumentBytes: (): string => {
    const sql = `UPDATE MERGE_PDF_DOCUMENT
    SET
        NORMALIZED_PDF_BYTES = FROM_BASE64(?)
    WHERE
        MERGE_PDF_DOCUMENT_ID = ?
        AND REVISION_NO = 1
        AND INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
  nextUploadOrder: (): string => {
    const sql = `SELECT
        COALESCE(MAX(UPLOAD_ORDER), 0) + 1 AS NEXT_VALUE
    FROM
        MERGE_PDF_DOCUMENT
    WHERE
        MERGE_PDF_JOB_ID = ?`
    return sql
  },
  nextPageOrder: (): string => {
    const sql = `SELECT
        COALESCE(MAX(SORT_ORDER), 0) + 1 AS NEXT_VALUE
    FROM
        MERGE_PDF_PAGE
    WHERE
        MERGE_PDF_JOB_ID = ?
        AND INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
  insertPages: (): string => {
    const sql = `INSERT INTO MERGE_PDF_PAGE
    (
        MERGE_PDF_JOB_ID
      , MERGE_PDF_DOCUMENT_ID
      , MERGE_PDF_CATEGORY_ID
      , CLASSIFICATION_SOURCE
      , CLASSIFICATION_CONFIDENCE
      , SOURCE_PAGE_NUMBER
      , SORT_ORDER
      , DESCRIPTION
      , CREATE_BY
      , UPDATE_BY
    )
    VALUES
        (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    return sql
  },
  whereJobPage: (): string => 'MERGE_PDF_JOB_ID = ? AND MERGE_PDF_PAGE_ID = ?',
  rotatePage: (): string => 'MOD(ROTATION_DEGREES + ?, 360)',
  lockPageDocument: (): string => {
    const sql = `SELECT
        MERGE_PDF_DOCUMENT_ID AS DOCUMENT_ID
    FROM
        MERGE_PDF_PAGE
    WHERE
        MERGE_PDF_JOB_ID = ?
        AND MERGE_PDF_PAGE_ID = ?
        AND INUSE = 1
        AND IS_CURRENT = 1
    FOR UPDATE`
    return sql
  },
  softDeletePage: (): string => {
    const sql = `UPDATE MERGE_PDF_PAGE
    SET
        INUSE = 0
      , IS_CURRENT = 0
      , UPDATE_BY = ?
    WHERE
        MERGE_PDF_JOB_ID = ?
        AND MERGE_PDF_PAGE_ID = ?
        AND INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
  countActiveDocumentPages: (): string => {
    const sql = `SELECT
        COUNT(*) AS NEXT_VALUE
    FROM
        MERGE_PDF_PAGE
    WHERE
        MERGE_PDF_DOCUMENT_ID = ?
        AND INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
  pageSortOrder: (ids: readonly number[]): string => {
    const sql = `CASE MERGE_PDF_PAGE_ID ${ids.map(() => 'WHEN ? THEN ?').join(' ')}
        END`
    return sql
  },
  whereJobPages: (ids: readonly number[]): string => `MERGE_PDF_JOB_ID = ? AND MERGE_PDF_PAGE_ID IN (${ids.map(() => '?').join(', ')})`,
  softDeleteDocument: (): string => {
    const sql = `UPDATE MERGE_PDF_DOCUMENT
    SET
        INUSE = 0
      , IS_CURRENT = 0
      , UPDATE_BY = ?
    WHERE
        MERGE_PDF_JOB_ID = ?
        AND MERGE_PDF_DOCUMENT_ID = ?
        AND INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
  softDeleteDocumentPages: (): string => {
    const sql = `UPDATE MERGE_PDF_PAGE
    SET
        INUSE = 0
      , IS_CURRENT = 0
      , UPDATE_BY = ?
    WHERE
        MERGE_PDF_JOB_ID = ?
        AND MERGE_PDF_DOCUMENT_ID = ?
        AND INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
  whereImportEntryDocument: (): string => `MERGE_PDF_JOB_ID = ? AND MERGE_PDF_DOCUMENT_ID = ?
      AND EXISTS (SELECT 1 FROM MERGE_PDF_PAGE P WHERE P.MERGE_PDF_DOCUMENT_ID = MERGE_PDF_DOCUMENT.MERGE_PDF_DOCUMENT_ID
        AND P.MERGE_PDF_JOB_ID = ? AND P.INUSE = 1 AND P.IS_CURRENT = 1 AND COALESCE(P.MERGE_PDF_CATEGORY_ID, MERGE_PDF_DOCUMENT.MERGE_PDF_CATEGORY_ID) = 1)`,
  whereJobDocument: (): string => 'MERGE_PDF_JOB_ID = ? AND MERGE_PDF_DOCUMENT_ID = ?',
  getAllPdfBytes: (): string => {
    const sql = `SELECT
        MERGE_PDF_DOCUMENT_ID AS DOCUMENT_ID
      , NORMALIZED_PDF_BYTES
    FROM
        MERGE_PDF_DOCUMENT
    WHERE
        MERGE_PDF_JOB_ID = ?
        AND INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
  retireFailedPublications: (): string => {
    const sql = `UPDATE MERGE_PDF_PUBLICATION
    SET
        INUSE = 0
      , IS_CURRENT = 0
      , UPDATE_BY = ?
    WHERE
        MERGE_PDF_JOB_ID = ?
        AND STATUS = 'FAILED'
        AND INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
  nextPublicationVersion: (): string => {
    const sql = `SELECT
        COALESCE(MAX(PUBLICATION_VERSION), 0) + 1 AS NEXT_VALUE
    FROM
        MERGE_PDF_PUBLICATION
    WHERE
        MERGE_PDF_JOB_ID = ?
        AND STATUS = 'PUBLISHED'`
    return sql
  },
  insertPublication: (): string => {
    const sql = `INSERT INTO MERGE_PDF_PUBLICATION
    (
        MERGE_PDF_JOB_ID
      , PUBLICATION_VERSION
      , OUTPUT_FILE_NAME
      , OUTPUT_SIZE_BYTES
      , OUTPUT_SHA256
      , OUTPUT_PDF_BYTES
      , OUTPUT_PAGE_COUNT
      , NETWORK_PATH
      , CREATE_BY
      , UPDATE_BY
    )
    VALUES
        (?, ?, ?, ?, ?, X'', ?, ?, ?, ?)`
    return sql
  },
  writePublicationBytes: (): string => {
    const sql = `UPDATE MERGE_PDF_PUBLICATION
    SET
        OUTPUT_PDF_BYTES = FROM_BASE64(?)
    WHERE
        MERGE_PDF_PUBLICATION_ID = ?
        AND REVISION_NO = 1
        AND INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
  whereJobPublication: (): string => 'MERGE_PDF_JOB_ID = ? AND MERGE_PDF_PUBLICATION_ID = ?',
  retireOtherPublications: (): string => {
    const sql = `UPDATE MERGE_PDF_PUBLICATION
    SET
        INUSE = 0
      , IS_CURRENT = 0
      , UPDATE_BY = ?
    WHERE
        MERGE_PDF_JOB_ID = ?
        AND MERGE_PDF_PUBLICATION_ID <> ?
        AND INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
  completedJobStatus: (): string => {
    const sql = `CASE
            WHEN ? IS NOT NULL
        OR LAST_COMPLETE_DATE IS NOT NULL THEN 'COMPLETED'
            ELSE 'DRAFT'
        END`
    return sql
  },
  completionTimestamp: (): string => {
    const sql = `CASE
            WHEN ? IS NULL THEN LAST_COMPLETE_DATE
            ELSE CURRENT_TIMESTAMP(3)
        END`
    return sql
  },
}
