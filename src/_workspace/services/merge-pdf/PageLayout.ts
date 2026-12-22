import { z } from 'zod'

// UAT ข้อ 7 (Import + Export): ย่อ/ขยายและเลื่อนเนื้อหาในหน้าเดิม โดยขนาดกระดาษคงเดิมเพื่อไม่ให้ตำแหน่ง E-Stamp และ Index เพี้ยน
export const PAGE_SCALE_MIN = 25
export const PAGE_SCALE_MAX = 200
// Offset เป็นสัดส่วนของกว้าง/สูงหน้า (ก่อนหมุน) เพื่อให้ใช้ได้ทุกขนาดกระดาษ
export const PAGE_OFFSET_LIMIT = 0.5

export interface PageLayout {
  scalePercent: number
  offsetX: number
  offsetY: number
}

export const DEFAULT_PAGE_LAYOUT: PageLayout = { scalePercent: 100, offsetX: 0, offsetY: 0 }

const offset = z.number().min(-PAGE_OFFSET_LIMIT).max(PAGE_OFFSET_LIMIT)
export const pageLayoutFields = {
  CONTENT_SCALE_PERCENT: z.number().min(PAGE_SCALE_MIN).max(PAGE_SCALE_MAX).default(100),
  CONTENT_OFFSET_X: offset.default(0),
  CONTENT_OFFSET_Y: offset.default(0),
}

export const pageLayoutSchema = z.object({
  scalePercent: z.number().min(PAGE_SCALE_MIN).max(PAGE_SCALE_MAX),
  offsetX: offset,
  offsetY: offset,
})

export interface PageLayoutColumns {
  CONTENT_SCALE_PERCENT?: number | null
  CONTENT_OFFSET_X?: number | null
  CONTENT_OFFSET_Y?: number | null
}

// แถวเก่าก่อน migration อาจไม่มีคอลัมน์ จึงถือว่าเป็นค่าเริ่มต้น
export const pageLayout = (page: PageLayoutColumns): PageLayout => ({
  scalePercent: Number(page.CONTENT_SCALE_PERCENT ?? 100),
  offsetX: Number(page.CONTENT_OFFSET_X ?? 0),
  offsetY: Number(page.CONTENT_OFFSET_Y ?? 0),
})

export const isDefaultPageLayout = (layout: PageLayout): boolean => layout.scalePercent === 100 && layout.offsetX === 0 && layout.offsetY === 0

export const samePageLayout = (left: PageLayoutColumns, right: PageLayoutColumns): boolean => {
  const a = pageLayout(left),
    b = pageLayout(right)
  return a.scalePercent === b.scalePercent && a.offsetX === b.offsetX && a.offsetY === b.offsetY
}

// x' = s·x + tx: ย่อขยายรอบจุดกลางหน้า แล้วเลื่อนตาม offset
export const pageLayoutMatrix = (layout: PageLayout, box: { x: number; y: number; width: number; height: number }): [number, number, number, number, number, number] => {
  const parsed = pageLayoutSchema.safeParse(layout)
  if (!parsed.success) throw new Error('Invalid page layout')
  const scale = layout.scalePercent / 100
  const cx = box.x + box.width / 2,
    cy = box.y + box.height / 2
  return [scale, 0, 0, scale, cx - scale * cx + layout.offsetX * box.width, cy - scale * cy + layout.offsetY * box.height]
}
