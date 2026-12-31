/**
 * Local Postgres SyncDbClient for disposable test databases.
 * Matches the Neon SQL tagged-template + transaction shape used by sync-*.
 */
import pg from 'pg';

function makeSql(runner) {
  return function sql(strings, ...values) {
    let text = '';
    const params = [];
    for (let i = 0; i < strings.length; i++) {
      text += strings[i];
      if (i < values.length) {
        params.push(values[i]);
        text += '$' + params.length;
      }
    }
    // Defer execution until awaited so transaction builders can collect
    // queries without overlapping client.query calls.
    let started = null;
    const run = function () {
      if (!started) {
        started = Promise.resolve(runner.query(text, params)).then(
          (res) => res.rows
        );
      }
      return started;
    };
    return {
      then: function (onFulfilled, onRejected) {
        return run().then(onFulfilled, onRejected);
      }
    };
  };
}

export function createLocalSyncDb(connectionString) {
  const pool = new pg.Pool({ connectionString, max: 4 });
  pool.on('error', function () {});
  const sql = makeSql(pool);

  return {
    sql,
    async transaction(queriesOrFn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const txSql = makeSql(client);
        const queries =
          typeof queriesOrFn === 'function' ? queriesOrFn(txSql) : queriesOrFn;
        const results = [];
        for (let i = 0; i < queries.length; i++) {
          results.push(await queries[i]);
        }
        await client.query('COMMIT');
        return results;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackErr) {
          /* ignore */
        }
        throw err;
      } finally {
        client.release();
      }
    },
    async end() {
      await pool.end();
    }
  };
}
