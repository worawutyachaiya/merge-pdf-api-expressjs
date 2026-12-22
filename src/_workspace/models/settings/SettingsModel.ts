import type { SettingsSaveDocumentOrderInput, SettingsSaveOtherDescriptionsInput } from '@src/_workspace/types/settings/SettingsInput'
import { SettingsService } from '@src/_workspace/services/settings/SettingsService'

export const SettingsModel = {
  documentOrder: async () => SettingsService.documentOrder(),
  saveDocumentOrder: async (dataItem: SettingsSaveDocumentOrderInput) => SettingsService.saveDocumentOrder(dataItem),
  otherDescriptions: async () => SettingsService.otherDescriptions(),
  saveOtherDescriptions: async (dataItem: SettingsSaveOtherDescriptionsInput) => SettingsService.saveOtherDescriptions(dataItem),
}
