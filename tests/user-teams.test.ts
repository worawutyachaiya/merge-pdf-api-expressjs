import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { once } from 'node:events'
import express from 'express'
import type { PoolConnection } from 'mysql2/promise'

import { MySQLExecute } from '../src/businessData/dbExecute'
import userTeamRoutes from '../src/_workspace/routes/user-teams/UserTeamRoutes'
import { UserTeamSQL } from '../src/_workspace/sql/user-teams/UserTeamSQL'

// พนักงานสมมติทั้งหมด ค่า env เป็นค่าหลอกเพื่อผ่านการตรวจ config เท่านั้น
const people = [
  { EMPLOYEE_CODE: 'T0001', EMPLOYEE_NAME: 'Test Alpha' },
  { EMPLOYEE_CODE: 'T0002', EMPLOYEE_NAME: 'Test Beta' },
  { EMPLOYEE_CODE: 'T0003', EMPLOYEE_NAME: 'Test Gamma' },
]
const fakePersonEnv = { PERSON_HOST: 'test-host', PERSON_USER_NAME: 'test', PERSON_DB: 'person', PERSON_PORT: '3306', PERSON_PASSWORD: '' }
const compact = (sql: string) => sql.replace(/\s+/g, ' ').trim()

const setup = async (t: TestContext, env: Record<string, string | undefined> = fakePersonEnv) => {
  const saved = Object.fromEntries(Object.keys({ ...fakePersonEnv, MERGE_PDF_TEAM_SECTION: '' }).map((key) => [key, process.env[key]]))
  for (const [key, value] of Object.entries({ MERGE_PDF_TEAM_SECTION: undefined, ...env })) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  let teams: { EMPLOYEE_CODE: string; TEAM: string }[] = [{ EMPLOYEE_CODE: 'T0002', TEAM: 'EXPORT' }]
  const calls: { sql: string; params: readonly unknown[]; db: string }[] = []
  const writes: { sql: string; params: unknown[] }[] = []
  t.mock.method(MySQLExecute, 'queryParams', async (sql: string, params: readonly unknown[] = [], db = '') => {
    calls.push({ sql: compact(sql), params, db })
    if (sql.includes('MEMBER_FED')) return people
    if (sql.includes('EMPLOYEE_CODE = ?')) return teams.filter((row) => row.EMPLOYEE_CODE === params[0])
    return teams
  })
  t.mock.method(MySQLExecute, 'withTransaction', async (work: (conn: PoolConnection) => unknown) => {
    const pending: typeof teams = []
    const result = await work({
      execute: async (sql: string, params: unknown[]) => {
        writes.push({ sql: compact(sql), params })
        if (sql.includes('INSERT')) pending.push({ EMPLOYEE_CODE: String(params[0]), TEAM: String(params[1]) })
        return [{ affectedRows: 1 }]
      },
    } as unknown as PoolConnection)
    teams = pending
    return result
  })
  const app = express()
  app.use(express.json())
  app.use('/user-teams', userTeamRoutes)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const post = async (path: string, body: unknown = {}) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/user-teams/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
  }
  return { post, calls, writes, teams: () => teams }
}

test('UAT: lists everyone in section Imp&Exp from the person database with their saved team', async (t) => {
  const f = await setup(t)
  const result = await f.post('get')
  assert.equal(result.status, 200, JSON.stringify(result.body))
  assert.deepEqual(result.body.ResultOnDb, [
    { employeeCode: 'T0001', name: 'Test Alpha', team: null },
    { employeeCode: 'T0002', name: 'Test Beta', team: 'EXPORT' },
    { employeeCode: 'T0003', name: 'Test Gamma', team: null },
  ])
  const person = f.calls.find((call) => call.sql.includes('MEMBER_FED'))!
  assert.equal(person.db, 'PERSON')
  assert.deepEqual(person.params, ['Imp&Exp'])
  assert.match(person.sql, /UPPER\(TRIM\(empSection\)\) = UPPER\(\?\)/)
  assert.match(person.sql, /empCode_resign IS NULL OR TRIM\(empCode_resign\) = ''/)
})

test('UAT: the section name can be changed with MERGE_PDF_TEAM_SECTION', async (t) => {
  const f = await setup(t, { ...fakePersonEnv, MERGE_PDF_TEAM_SECTION: '  Logistics ' })
  await f.post('get')
  assert.deepEqual(f.calls.find((call) => call.sql.includes('MEMBER_FED'))!.params, ['Logistics'])
})

test('UAT: saving replaces the team list, skips people without a team and keeps revisions per employee', async (t) => {
  const f = await setup(t)
  const result = await f.post('update', {
    UPDATE_BY: 'T9999',
    teams: [
      { employeeCode: 'T0001', team: 'IMPORT' },
      { employeeCode: 'T0002', team: 'BOTH' },
      { employeeCode: 'T0003', team: null },
    ],
  })
  assert.equal(result.status, 200, JSON.stringify(result.body))
  assert.match(f.writes[0].sql, /^UPDATE MERGE_PDF_USER_TEAM SET INUSE = 0 , IS_CURRENT = 0 , UPDATE_BY = \? WHERE INUSE = 1 AND IS_CURRENT = 1$/)
  assert.deepEqual(f.writes[0].params, ['T9999'])
  assert.deepEqual(
    f.writes.slice(1).map((write) => write.params),
    [
      ['T0001', 'IMPORT', 'T9999', 'T9999', 'T0001'],
      ['T0002', 'BOTH', 'T9999', 'T9999', 'T0002'],
    ]
  )
  assert.deepEqual(
    result.body.ResultOnDb.map((member: { team: string | null }) => member.team),
    ['IMPORT', 'BOTH', null]
  )
  // เคลียร์ทุกคนได้ (รายการว่าง)
  const cleared = await f.post('update', { UPDATE_BY: 'T9999', teams: [] })
  assert.equal(cleared.status, 200)
  assert.deepEqual(f.teams(), [])
})

test('UAT: saving rejects a missing actor, unknown teams, duplicates and people outside the section', async (t) => {
  const f = await setup(t)
  const noActor = await f.post('update', { teams: [{ employeeCode: 'T0001', team: 'IMPORT' }] })
  assert.equal(noActor.status, 401)
  const badTeam = await f.post('update', { UPDATE_BY: 'T9999', teams: [{ employeeCode: 'T0001', team: 'ADMIN' }] })
  assert.equal(badTeam.status, 400)
  const blankCode = await f.post('update', { UPDATE_BY: 'T9999', teams: [{ employeeCode: '  ', team: 'IMPORT' }] })
  assert.equal(blankCode.status, 400)
  const longCode = await f.post('update', { UPDATE_BY: 'T9999', teams: [{ employeeCode: 'X'.repeat(31), team: 'IMPORT' }] })
  assert.equal(longCode.status, 400)
  const duplicate = await f.post('update', {
    UPDATE_BY: 'T9999',
    teams: [
      { employeeCode: 'T0001', team: 'IMPORT' },
      { employeeCode: 'T0001', team: 'EXPORT' },
    ],
  })
  assert.equal(duplicate.status, 400)
  assert.equal(duplicate.body.Message, 'Each employee can appear only once')
  const outside = await f.post('update', { UPDATE_BY: 'T9999', teams: [{ employeeCode: 'Z0001', team: 'EXPORT' }] })
  assert.equal(outside.status, 400)
  assert.equal(outside.body.Message, 'Not in section Imp&Exp: Z0001')
  assert.deepEqual(f.writes, [], 'nothing is written when the input is rejected')
})

test('UAT: my team is read without an employee code check and is null when not assigned', async (t) => {
  const f = await setup(t)
  assert.deepEqual((await f.post('mine', { employeeCode: 'T0002' })).body.ResultOnDb, [{ team: 'EXPORT' }])
  assert.deepEqual((await f.post('mine', { employeeCode: 'T0001' })).body.ResultOnDb, [{ team: null }])
  assert.equal((await f.post('mine', {})).status, 400)
})

test('UAT: a missing person database configuration is reported instead of failing silently', async (t) => {
  const f = await setup(t, { ...fakePersonEnv, PERSON_HOST: undefined })
  const result = await f.post('get')
  assert.equal(result.status, 503)
  assert.equal(result.body.Message, 'Missing database configuration: PERSON_HOST')
})

test('UAT: an employee who returns to a team keeps the original ID', () => {
  assert.match(compact(UserTeamSQL.insertTeam()), /SELECT MIN\(MERGE_PDF_USER_TEAM_ID\) , \? , \? , COALESCE\(MAX\(REVISION_NO\), 0\) \+ 1/)
})
