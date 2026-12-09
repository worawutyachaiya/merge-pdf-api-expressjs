import type { EmailSettingsSearchAccountingPeopleInput, EmailSettingsSaveSettingsInput } from '@src/_workspace/types/email-settings/EmailSettingsInput'
import { EmailSettingsService } from '@src/_workspace/services/email-settings/EmailSettingsService'

export const EmailSettingsModel = {
  searchAccountingPeople: async (dataItem: EmailSettingsSearchAccountingPeopleInput) => EmailSettingsService.searchAccountingPeople(dataItem),
  getSettings: async () => EmailSettingsService.getSettings(),
  saveSettings: async (dataItem: EmailSettingsSaveSettingsInput) => EmailSettingsService.saveSettings(dataItem),
}
