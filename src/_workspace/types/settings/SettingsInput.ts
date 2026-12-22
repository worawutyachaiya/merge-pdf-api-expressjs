import type { DocumentOrderItem } from './Settings'

export interface SettingsSaveDocumentOrderInput {
  order: DocumentOrderItem[]
}

export interface SettingsSaveOtherDescriptionsInput {
  /** ID ที่ client เห็นตอนเปิดหน้า ใช้กันการบันทึกทับกัน */
  currentIds: number[]
  names: string[]
}
