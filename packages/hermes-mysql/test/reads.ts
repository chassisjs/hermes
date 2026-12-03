import { type Pool, type PoolConnection, type RowDataPacket } from 'mysql2/promise'

const HandlerReads = [
  'Handler_read_first',
  'Handler_read_key',
  'Handler_read_last',
  'Handler_read_next',
  'Handler_read_prev',
  'Handler_read_rnd',
  'Handler_read_rnd_next',
]

const handlerReads = async (connection: PoolConnection) => {
  const [rows] = await connection.query<RowDataPacket[]>("SHOW SESSION STATUS LIKE 'Handler_read%'")

  return rows
    .filter((row) => HandlerReads.includes(String(row.Variable_name)))
    .reduce((sum, row) => sum + Number(row.Value), 0)
}

/**
 * Runs a query and measures it on one connection: its plan (`EXPLAIN FORMAT=TREE`) and the rows that InnoDB read for
 * it (the difference of the `Handler_read_*` counters of the session, less what reading the counters costs). The rows
 * read show what the query costs, whatever the plan says.
 */
export const measure = async (pool: Pool, sql: string, params: unknown[] = []) => {
  const connection = await pool.getConnection()

  try {
    const [[explained]] = await connection.query<RowDataPacket[]>(`EXPLAIN FORMAT=TREE ${sql}`, params)
    const empty = -(await handlerReads(connection)) + (await handlerReads(connection))
    const before = await handlerReads(connection)
    const [rows] = await connection.query<RowDataPacket[]>(sql, params)
    const after = await handlerReads(connection)

    return { plan: String(Object.values(explained)[0]), rowsRead: after - before - empty, rows }
  } finally {
    connection.release()
  }
}
