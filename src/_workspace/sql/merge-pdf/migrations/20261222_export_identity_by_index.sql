-- UAT 2026-12 ข้อ 6: 1 Index ผูกกับ 1 HAWB ถ้า HAWB เปลี่ยนให้แก้ HAWB ของ Index เดิม
-- API ใหม่คำนวณ IDENTITY_SHA256 จาก Index อย่างเดียว = SHA-256 ของ JSON '["<INDEX_CODE>"]'
-- (เดิมคือ '["<INDEX_CODE>","<HAWB>"]') unique key เดิมจึงกัน Index ซ้ำได้ทันทีโดยไม่ต้องแก้ schema
--
-- ใช้ครั้งเดียว ก่อน deploy API เวอร์ชันนี้ ให้เลือก database ที่ถูกต้องก่อน และหยุด API/scheduler ระหว่างรัน
-- ถ้ามี error ให้หยุดและ ROLLBACK
--
-- ขั้นที่ 1: ตรวจ Index ซ้ำก่อน (อ่านอย่างเดียว) ถ้ามีผลลัพธ์ ห้ามรันขั้นที่ 2
--   ต้องให้ user ตัดสินใจว่าจะเก็บรายการไหน แล้วปิดรายการที่ซ้ำก่อน
--   หมายเหตุ: Cancel เอกสารในหน้าจอ ไม่ได้ปิด record ใน MERGE_PDF_EXPORT_RECORD จึงยังนับว่าซ้ำ
SELECT
    R.INDEX_CODE
  , R.MERGE_PDF_EXPORT_RECORD_ID
  , R.MERGE_PDF_JOB_ID
  , COALESCE(R.HAWB_OVERRIDE, R.HAWB) AS HAWB
  , J.STATUS
  , J.INUSE AS JOB_INUSE
  , R.UPDATE_DATE
FROM
    MERGE_PDF_EXPORT_RECORD R
JOIN
    MERGE_PDF_JOB J
ON
    J.MERGE_PDF_JOB_ID = R.MERGE_PDF_JOB_ID
    AND J.IS_CURRENT = 1
WHERE
    R.IS_CURRENT = 1
    AND R.INUSE = 1
    AND R.INDEX_CODE IN (
    SELECT
        D.INDEX_CODE
    FROM
        MERGE_PDF_EXPORT_RECORD D
    WHERE
        D.IS_CURRENT = 1
        AND D.INUSE = 1
    GROUP BY
        D.INDEX_CODE
    HAVING
        COUNT(*) > 1)
ORDER BY
    R.INDEX_CODE
  , R.MERGE_PDF_EXPORT_RECORD_ID
LIMIT 500;

-- ขั้นที่ 2: คำนวณ hash ใหม่ เฉพาะ revision ปัจจุบัน (revision เก่าเป็นประวัติ ไม่อยู่ใน unique key)
SET NAMES utf8mb4;
START TRANSACTION;

SELECT MERGE_PDF_EXPORT_RECORD_ID FROM MERGE_PDF_EXPORT_RECORD
WHERE IS_CURRENT = 1 AND INUSE = 1 FOR UPDATE;

-- กันพลาด: ถ้ายังมี Index ซ้ำ INSERT นี้จะ fail ด้วย CHECK แล้วต้อง ROLLBACK
CREATE TEMPORARY TABLE EXPORT_IDENTITY_VALIDATION (VALID TINYINT NOT NULL CHECK (VALID = 1));
INSERT INTO EXPORT_IDENTITY_VALIDATION
SELECT IF(COUNT(*) = 0, 1, 0) FROM (
  SELECT INDEX_CODE FROM MERGE_PDF_EXPORT_RECORD
  WHERE IS_CURRENT = 1 AND INUSE = 1
  GROUP BY INDEX_CODE HAVING COUNT(*) > 1
) DUPLICATES;

UPDATE MERGE_PDF_EXPORT_RECORD
SET
    IDENTITY_SHA256 = UNHEX(SHA2(CONCAT('["', INDEX_CODE, '"]'), 256))
WHERE
    IS_CURRENT = 1
    AND INUSE = 1;

DROP TEMPORARY TABLE EXPORT_IDENTITY_VALIDATION;
COMMIT;
