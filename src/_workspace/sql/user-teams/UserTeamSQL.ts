export const UserTeamSQL = {
  // ตัดคนลาออกแบบเดียวกับการ login ของระบบกลาง (master data)
  sectionPeople: (): string => {
    const sql = `SELECT
        CAST(empCode AS CHAR) AS EMPLOYEE_CODE
      , TRIM(CONCAT(COALESCE(SUBSTRING_INDEX(empName, '.', -1), ''), ' ', COALESCE(empSurname, ''))) AS EMPLOYEE_NAME
    FROM
        MEMBER_FED
    WHERE
        UPPER(TRIM(empSection)) = UPPER(?)
        AND (empCode_resign IS NULL
                OR TRIM(empCode_resign) = '')
    ORDER BY
        empName
      , empSurname
      , empCode
    LIMIT
        500`
    return sql
  },
  teams: (): string => {
    const sql = `SELECT
        EMPLOYEE_CODE
      , TEAM
    FROM
        MERGE_PDF_USER_TEAM
    WHERE
        INUSE = 1
        AND IS_CURRENT = 1
    ORDER BY
        EMPLOYEE_CODE`
    return sql
  },
  teamOf: (): string => {
    const sql = `SELECT
        EMPLOYEE_CODE
      , TEAM
    FROM
        MERGE_PDF_USER_TEAM
    WHERE
        EMPLOYEE_CODE = ?
        AND INUSE = 1
        AND IS_CURRENT = 1
    LIMIT
        1`
    return sql
  },
  retireTeams: (): string => {
    const sql = `UPDATE MERGE_PDF_USER_TEAM
    SET
        INUSE = 0
      , IS_CURRENT = 0
      , UPDATE_BY = ?
    WHERE
        INUSE = 1
        AND IS_CURRENT = 1`
    return sql
  },
  // คนเดิมได้ ID เดิมและ revision ถัดไป เพื่อดูประวัติการย้ายทีมย้อนหลังได้
  insertTeam: (): string => {
    const sql = `INSERT INTO MERGE_PDF_USER_TEAM
    (
        MERGE_PDF_USER_TEAM_ID
      , EMPLOYEE_CODE
      , TEAM
      , REVISION_NO
      , CREATE_BY
      , UPDATE_BY
    )
    SELECT
        MIN(MERGE_PDF_USER_TEAM_ID)
      , ?
      , ?
      , COALESCE(MAX(REVISION_NO), 0) + 1
      , ?
      , ?
    FROM
        MERGE_PDF_USER_TEAM
    WHERE
        EMPLOYEE_CODE = ?`
    return sql
  },
}
