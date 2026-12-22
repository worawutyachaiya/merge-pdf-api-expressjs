import type { RowDataPacket } from 'mysql2/promise'

export const USER_TEAMS = ['IMPORT', 'EXPORT', 'BOTH'] as const
export type UserTeam = (typeof USER_TEAMS)[number]

export interface SectionPersonRow extends RowDataPacket {
  EMPLOYEE_CODE: string
  EMPLOYEE_NAME: string
}

export interface UserTeamRow extends RowDataPacket {
  EMPLOYEE_CODE: string
  TEAM: UserTeam
}

export interface UserTeamMember {
  employeeCode: string
  name: string
  team: UserTeam | null
}
