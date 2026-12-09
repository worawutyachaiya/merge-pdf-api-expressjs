const eligibleQueue = `FROM
        MERGE_PDF_EMAIL_QUEUE Q
    JOIN
        MERGE_PDF_JOB J
    ON
        J.MERGE_PDF_JOB_ID = Q.MERGE_PDF_JOB_ID
        AND J.INUSE = 1
        AND J.IS_CURRENT = 1
        AND J.WORKFLOW = 'COMBINATION'
    JOIN
        MERGE_PDF_PUBLICATION P
    ON
        P.MERGE_PDF_PUBLICATION_ID = Q.MERGE_PDF_PUBLICATION_ID
        AND P.INUSE = 1
        AND P.IS_CURRENT = 1
        AND P.STATUS = 'PUBLISHED'
    WHERE
        Q.INUSE = 1
        AND Q.IS_CURRENT = 1
        AND Q.STATUS = 'PENDING'
        AND P.NETWORK_PATH IS NOT NULL
        AND NOT EXISTS (
            SELECT
                1
            FROM
                MERGE_PDF_EMAIL_DIGEST_ITEM I
            WHERE
                I.MERGE_PDF_EMAIL_QUEUE_ID = Q.MERGE_PDF_EMAIL_QUEUE_ID)`

export const EmailSettingsSQL = {
  accountingPeople: (search: string, employeeCodes?: readonly string[]): string => {
    const codeCondition = employeeCodes?.length ? `AND CAST(empCode AS CHAR) IN (${employeeCodes.map(() => '?').join(',')})` : ''
    const searchCondition = search ? 'AND (empCode LIKE ? OR empName LIKE ? OR empSurname LIKE ? OR empEmail LIKE ?)' : ''
    return `SELECT
        CAST(empCode AS CHAR) AS EMPLOYEE_CODE
      , TRIM(CONCAT(COALESCE(empName, ''), ' ', COALESCE(empSurname, ''))) AS EMPLOYEE_NAME
      , TRIM(empEmail) AS EMPLOYEE_EMAIL
    FROM
        MEMBER_FED
    WHERE
        UPPER(TRIM(empDept)) = 'ACCOUNTING'
        AND (empCode_resign IS NULL
                OR UPPER(TRIM(empCode_resign)) <> 'RESIGNED')
        AND TRIM(COALESCE(empEmail, '')) <> '' ${codeCondition} ${searchCondition}
    ORDER BY
        empName
      , empSurname
      , empCode
    LIMIT
        ?`
  },
  settings: (): string => {
    const sql = `SELECT
        REVISION_NO
      , TIME_FORMAT(SCHEDULE_TIME, '%H:%i') AS SCHEDULE_TIME
      , TIME_ZONE
    FROM
        MERGE_PDF_EMAIL_SETTING
    WHERE
        MERGE_PDF_EMAIL_SETTING_ID = 1
        AND INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
  recipientCodes: (): string => {
    const sql = `SELECT
        EMPLOYEE_CODE
    FROM
        MERGE_PDF_EMAIL_RECIPIENT
    WHERE
        INUSE = 1
        AND IS_CURRENT = 1
    ORDER BY
        EMPLOYEE_CODE`
    return sql
  },
  whereSetting: (): string => 'MERGE_PDF_EMAIL_SETTING_ID = 1',
  retireRecipients: (): string => {
    const sql = `UPDATE MERGE_PDF_EMAIL_RECIPIENT
    SET
        INUSE = 0
      , IS_CURRENT = 0
      , UPDATE_BY = ?
    WHERE
        INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
  // A new employee gets an auto-incremented ID. A returning employee keeps their original ID.
  insertRecipient: (): string => {
    const sql = `INSERT INTO MERGE_PDF_EMAIL_RECIPIENT
    (
        MERGE_PDF_EMAIL_RECIPIENT_ID
      , EMPLOYEE_CODE
      , REVISION_NO
      , CREATE_BY
      , UPDATE_BY
    )
    SELECT
        MIN(MERGE_PDF_EMAIL_RECIPIENT_ID)
      , ?
      , COALESCE(MAX(REVISION_NO), 0) + 1
      , ?
      , ?
    FROM
        MERGE_PDF_EMAIL_RECIPIENT
    WHERE
        EMPLOYEE_CODE = ?`
    return sql
  },
  retireSupersededQueue: (): string => {
    const sql = `UPDATE MERGE_PDF_EMAIL_QUEUE
    SET
        INUSE = 0
      , IS_CURRENT = 0
      , UPDATE_BY = ?
    WHERE
        MERGE_PDF_JOB_ID = ?
        AND MERGE_PDF_PUBLICATION_ID <> ?
        AND STATUS = 'PENDING'
        AND INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
  enqueuePublishedPublication: (): string => {
    const sql = `INSERT INTO MERGE_PDF_EMAIL_QUEUE
    (
        MERGE_PDF_JOB_ID
      , MERGE_PDF_PUBLICATION_ID
      , CREATE_BY
      , UPDATE_BY
    )
    SELECT
        ?
      , MERGE_PDF_PUBLICATION_ID
      , ?
      , ?
    FROM
        MERGE_PDF_PUBLICATION
    WHERE
        MERGE_PDF_PUBLICATION_ID = ?
        AND MERGE_PDF_JOB_ID = ?
        AND STATUS = 'PUBLISHED'
        AND INUSE = 1
        AND IS_CURRENT = 1
        AND NETWORK_PATH IS NOT NULL
        AND EXISTS (
            SELECT
                1
            FROM
                MERGE_PDF_JOB J
            WHERE
                J.MERGE_PDF_JOB_ID = MERGE_PDF_PUBLICATION.MERGE_PDF_JOB_ID
                AND J.WORKFLOW = 'COMBINATION'
                AND J.INUSE = 1
                AND J.IS_CURRENT = 1)
        AND NOT EXISTS (
            SELECT
                1
            FROM
                MERGE_PDF_EMAIL_QUEUE Q
            WHERE
                Q.MERGE_PDF_PUBLICATION_ID = MERGE_PDF_PUBLICATION.MERGE_PDF_PUBLICATION_ID)`
    return sql
  },
  cancelJobQueue: (): string => {
    const sql = `UPDATE MERGE_PDF_EMAIL_QUEUE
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
  acquireLock: (): string => {
    const sql = `SELECT
        GET_LOCK(?, 0) AS ACQUIRED`
    return sql
  },
  releaseLock: (): string => {
    const sql = `SELECT
        RELEASE_LOCK(?)`
    return sql
  },
  existingDigest: (): string => {
    const sql = `SELECT
        MERGE_PDF_EMAIL_DIGEST_ID
      , STATUS
    FROM
        MERGE_PDF_EMAIL_DIGEST
    WHERE
        DIGEST_DATE = ?
        AND SCHEDULE_TIME = ?
        AND INUSE = 1
        AND IS_CURRENT = 1
    FOR UPDATE`
    return sql
  },
  queuedItemCount: (): string => {
    const sql = `SELECT
        COUNT(*) AS TOTAL ${eligibleQueue}`
    return sql
  },
  insertDigest: (): string => {
    const sql = `INSERT INTO MERGE_PDF_EMAIL_DIGEST
    (
        DIGEST_DATE
      , SCHEDULE_TIME
      , STATUS
      , SENT_DATE
      , CREATE_BY
      , UPDATE_BY
    )
    VALUES
        (?, ?, ?, IF(? = 'SENT', CURRENT_TIMESTAMP(3), NULL), 'SYSTEM', 'SYSTEM')`
    return sql
  },
  attachDigestItems: (): string => {
    const sql = `INSERT INTO MERGE_PDF_EMAIL_DIGEST_ITEM
    (
        MERGE_PDF_EMAIL_DIGEST_ID
      , MERGE_PDF_EMAIL_QUEUE_ID
      , CREATE_BY
      , UPDATE_BY
    )
    SELECT
        ?
      , Q.MERGE_PDF_EMAIL_QUEUE_ID
      , 'SYSTEM'
      , 'SYSTEM' ${eligibleQueue}
    ORDER BY
        Q.MERGE_PDF_EMAIL_QUEUE_ID`
    return sql
  },
  insertDigestRecipient: (): string => {
    const sql = `INSERT INTO MERGE_PDF_EMAIL_DIGEST_RECIPIENT
    (
        MERGE_PDF_EMAIL_DIGEST_ID
      , EMPLOYEE_CODE
      , RECIPIENT_NAME
      , RECIPIENT_EMAIL
      , CREATE_BY
      , UPDATE_BY
    )
    VALUES
        (?, ?, ?, ?, 'SYSTEM', 'SYSTEM')`
    return sql
  },
  whereDigest: (): string => 'MERGE_PDF_EMAIL_DIGEST_ID = ?',
  pendingDigests: (): string => {
    const sql = `SELECT
        MERGE_PDF_EMAIL_DIGEST_ID
      , DATE_FORMAT(DIGEST_DATE, '%Y-%m-%d') AS DIGEST_DATE
      , STATUS
    FROM
        MERGE_PDF_EMAIL_DIGEST
    WHERE
        DIGEST_DATE <= ?
        AND STATUS = 'PENDING'
        AND INUSE = 1
        AND IS_CURRENT = 1
    ORDER BY
        DIGEST_DATE`
    return sql
  },
  digestItems: (): string => {
    const sql = `SELECT
        J.MERGE_PDF_JOB_CODE AS JOB_CODE
      , P.OUTPUT_FILE_NAME
      , P.PUBLISH_DATE
      , P.NETWORK_PATH
    FROM
        MERGE_PDF_EMAIL_DIGEST_ITEM I
    JOIN
        MERGE_PDF_EMAIL_QUEUE Q
    ON
        Q.MERGE_PDF_EMAIL_QUEUE_ID = I.MERGE_PDF_EMAIL_QUEUE_ID
        AND Q.INUSE = 1
        AND Q.IS_CURRENT = 1
    JOIN
        MERGE_PDF_PUBLICATION P
    ON
        P.MERGE_PDF_PUBLICATION_ID = Q.MERGE_PDF_PUBLICATION_ID
        AND P.INUSE = 1
        AND P.IS_CURRENT = 1
    JOIN
        MERGE_PDF_JOB J
    ON
        J.MERGE_PDF_JOB_ID = Q.MERGE_PDF_JOB_ID
        AND J.INUSE = 1
        AND J.IS_CURRENT = 1
        AND J.WORKFLOW = 'COMBINATION'
    WHERE
        I.MERGE_PDF_EMAIL_DIGEST_ID = ?
        AND I.INUSE = 1
        AND I.IS_CURRENT = 1
        AND P.STATUS = 'PUBLISHED'
        AND P.NETWORK_PATH IS NOT NULL
    ORDER BY
        Q.MERGE_PDF_EMAIL_QUEUE_ID`
    return sql
  },
  pendingRecipients: (): string => {
    const sql = `SELECT
        EMPLOYEE_CODE
      , RECIPIENT_NAME
      , RECIPIENT_EMAIL
    FROM
        MERGE_PDF_EMAIL_DIGEST_RECIPIENT
    WHERE
        MERGE_PDF_EMAIL_DIGEST_ID = ?
        AND STATUS = 'PENDING'
        AND INUSE = 1
        AND IS_CURRENT = 1
    ORDER BY
        EMPLOYEE_CODE`
    return sql
  },
  wherePendingRecipient: (): string => "MERGE_PDF_EMAIL_DIGEST_ID = ? AND EMPLOYEE_CODE = ? AND STATUS = 'PENDING'",
  incrementAttempts: (): string => 'ATTEMPT_COUNT + 1',
  currentTimestamp: (): string => 'CURRENT_TIMESTAMP(3)',
  whereDigestQueue: (): string => `MERGE_PDF_EMAIL_QUEUE_ID IN (
       SELECT MERGE_PDF_EMAIL_QUEUE_ID FROM MERGE_PDF_EMAIL_DIGEST_ITEM WHERE MERGE_PDF_EMAIL_DIGEST_ID = ? AND INUSE = 1 AND IS_CURRENT = 1)`,
  recipientDeliveryCounts: (): string => {
    const sql = `SELECT
        COUNT(*) AS TOTAL
      , SUM(CASE
                    WHEN STATUS = 'PENDING' THEN 1
                    ELSE 0
                END) AS PENDING
    FROM
        MERGE_PDF_EMAIL_DIGEST_RECIPIENT
    WHERE
        MERGE_PDF_EMAIL_DIGEST_ID = ?
        AND INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
  retireDigest: (): string => {
    const sql = `UPDATE MERGE_PDF_EMAIL_DIGEST
    SET
        INUSE = 0
      , IS_CURRENT = 0
      , UPDATE_BY = 'SYSTEM'
    WHERE
        MERGE_PDF_EMAIL_DIGEST_ID = ?
        AND INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
  retireDigestItems: (): string => {
    const sql = `UPDATE MERGE_PDF_EMAIL_DIGEST_ITEM
    SET
        INUSE = 0
      , IS_CURRENT = 0
      , UPDATE_BY = 'SYSTEM'
    WHERE
        MERGE_PDF_EMAIL_DIGEST_ID = ?
        AND INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
  retireDigestRecipients: (): string => {
    const sql = `UPDATE MERGE_PDF_EMAIL_DIGEST_RECIPIENT
    SET
        INUSE = 0
      , IS_CURRENT = 0
      , UPDATE_BY = 'SYSTEM'
    WHERE
        MERGE_PDF_EMAIL_DIGEST_ID = ?
        AND INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
}
