import { getAuditEmployeeCode } from '@src/_workspace/services/merge-pdf/AuditActor'
import { UserTeamDataService as repo } from '@src/_workspace/services/user-teams/UserTeamDataService'
import type { UserTeam, UserTeamMember } from '@src/_workspace/types/user-teams/UserTeam'

export class UserTeamInputError extends Error {}
export class UserTeamConfigurationError extends Error {}

// UAT ข้อ 11: ชื่อ section ใน MEMBER_FED ของทีม Import/Export เปลี่ยนได้ทาง env โดยไม่ต้องแก้โค้ด
export const userTeamSection = () => process.env.MERGE_PDF_TEAM_SECTION?.trim() || 'Imp&Exp'

const personDatabase = async <T>(work: () => Promise<T>): Promise<T> => {
  const missing = ['PERSON_HOST', 'PERSON_USER_NAME', 'PERSON_DB', 'PERSON_PORT'].filter((key) => !process.env[key]?.trim())
  if (process.env.PERSON_PASSWORD === undefined) missing.push('PERSON_PASSWORD')
  if (missing.length) throw new UserTeamConfigurationError(`Missing database configuration: ${missing.join(', ')}`)
  return work().catch((error) => {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'CONNECTION_FAILED'
    throw new UserTeamConfigurationError(`Person database is unavailable (${code}). Check the environment configuration.`)
  })
}

const sectionPeople = async () =>
  (await personDatabase(() => repo.sectionPeople(userTeamSection())))
    .map((row) => ({ employeeCode: String(row.EMPLOYEE_CODE ?? '').trim(), name: String(row.EMPLOYEE_NAME ?? '').trim() }))
    .filter((person) => person.employeeCode)

export const UserTeamService = {
  members: async (): Promise<UserTeamMember[]> => {
    const [people, teams] = await Promise.all([sectionPeople(), repo.teams()])
    const byCode = new Map(teams.map((row) => [row.EMPLOYEE_CODE, row.TEAM]))
    return people.map((person) => ({ ...person, team: byCode.get(person.employeeCode) ?? null }))
  },
  // บันทึกทั้งรายการทีเดียว: คนที่ไม่เลือกทีมจะไม่ถูกเก็บ และรับเฉพาะคนใน section เพื่อกันรหัสที่ไม่ใช่พนักงานทีมนี้
  save: async (teams: readonly { employeeCode: string; team: UserTeam | null }[]): Promise<UserTeamMember[]> => {
    const codes = teams.map((item) => item.employeeCode)
    if (new Set(codes).size !== codes.length) throw new UserTeamInputError('Each employee can appear only once')
    const people = new Set((await sectionPeople()).map((person) => person.employeeCode))
    const outside = codes.filter((code) => !people.has(code))
    if (outside.length) throw new UserTeamInputError(`Not in section ${userTeamSection()}: ${outside.join(', ')}`)
    const assigned = teams.flatMap((item) => (item.team ? [{ employeeCode: item.employeeCode, team: item.team }] : []))
    await repo.replaceTeams(assigned, getAuditEmployeeCode())
    return UserTeamService.members()
  },
  teamOf: async (employeeCode: string): Promise<{ team: UserTeam | null }> => ({ team: (await repo.teamOf(employeeCode))?.TEAM ?? null }),
}
