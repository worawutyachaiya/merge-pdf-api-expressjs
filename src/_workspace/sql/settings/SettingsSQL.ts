import { categoryWorkflow } from '@src/_workspace/services/merge-pdf/DocumentWorkflow'

export const SettingsSQL = {
  documentOrder: (lock = false): string => {
    const sql = `SELECT
        MERGE_PDF_CATEGORY_ID AS CATEGORY_ID
      , MERGE_PDF_CATEGORY_CODE AS CATEGORY_CODE
      , MERGE_PDF_CATEGORY_NAME AS CATEGORY_NAME
      , SORT_ORDER
      , REVISION_NO
      , IS_ENABLED
      , REQUIRED_FOR_COMPLETE
    FROM
        MERGE_PDF_CATEGORY
    WHERE
        WORKFLOW = '${categoryWorkflow()}'
        AND INUSE = 1
        AND IS_CURRENT = 1
    ORDER BY
        SORT_ORDER
      , MERGE_PDF_CATEGORY_ID${lock ? ' FOR UPDATE' : ''}`
    return sql
  },
  whereCategories: (count: number): string => `WORKFLOW = '${categoryWorkflow()}' AND MERGE_PDF_CATEGORY_ID IN (${Array(count).fill('?').join(', ')})`,
  categoryValues: (count: number): string => {
    const sql = `CASE MERGE_PDF_CATEGORY_ID ${Array(count).fill('WHEN ? THEN ?').join(' ')}
        END`
    return sql
  },
  // ตัวเลือกคำอธิบายของเอกสาร Other ใช้ร่วมกันทั้งตระกูล Export (categoryWorkflow = EXPORT)
  otherDescriptions: (lock = false): string => {
    const sql = `SELECT
        MERGE_PDF_OTHER_DESCRIPTION_ID AS DESCRIPTION_ID
      , DESCRIPTION_NAME
      , SORT_ORDER
    FROM
        MERGE_PDF_OTHER_DESCRIPTION
    WHERE
        WORKFLOW = '${categoryWorkflow()}'
        AND INUSE = 1
    ORDER BY
        SORT_ORDER
      , MERGE_PDF_OTHER_DESCRIPTION_ID${lock ? ' FOR UPDATE' : ''}`
    return sql
  },
  retireOtherDescriptions: (): string => {
    const sql = `UPDATE MERGE_PDF_OTHER_DESCRIPTION
    SET
        INUSE = 0
      , UPDATE_BY = ?
    WHERE
        WORKFLOW = '${categoryWorkflow()}'
        AND INUSE = 1`
    return sql
  },
  insertOtherDescriptions: (count: number): string => {
    const sql = `INSERT INTO MERGE_PDF_OTHER_DESCRIPTION
    (
        WORKFLOW
      , DESCRIPTION_NAME
      , SORT_ORDER
      , CREATE_BY
      , UPDATE_BY
    )
    VALUES
        ${Array.from({ length: count }, () => `('${categoryWorkflow()}', ?, ?, ?, ?)`).join(', ')}`
    return sql
  },
  insertCategory: (): string => {
    const sql = `INSERT INTO MERGE_PDF_CATEGORY
    (
        MERGE_PDF_CATEGORY_ID
      , MERGE_PDF_CATEGORY_CODE
      , MERGE_PDF_CATEGORY_NAME
      , SORT_ORDER
      , CREATE_BY
      , UPDATE_BY
      , WORKFLOW
    )
    VALUES
        (?, ?, ?, ?, ?, ?, '${categoryWorkflow()}')`
    return sql
  },
}
