export interface EmailSettingsSearchAccountingPeopleInput {
  search: string
  employeeCodes?: string[]
}

export interface EmailSettingsSaveSettingsInput {
  scheduleTime: string
  employeeCodes: string[]
}
