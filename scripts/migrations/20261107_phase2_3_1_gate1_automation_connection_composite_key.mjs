/**
 * 20261107_phase2_3_1_gate1_automation_connection_composite_key.mjs
 * 
 * FillFlow Phase 2.3.1 - Gate 1 Migration
 * 
 * Prerequisite for Phase 2.3.1 Tenant Isolation:
 * Adds composite UNIQUE constraint and index on AutomationConnection(id, companyId).
 * 
 * Safety invariants:
 * - 100% additive
 * - Zero table recreations
 * - Zero drops
 * - Redacted credentials
 */

import { Pool, neonConfig } from '@neondatabase/serverless';
import ws from 'ws';
import { config } from 'dotenv';
import path from 'path';

config({ path: path.resolve(process.cwd(), '.env') });

neonConfig.webSocketConstructor = ws;

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL is not defined in environment');
}

// Redact credentials for logging
const sanitizedHost = connectionString.match(/@([^/:]+)/)?.[1] || 'unknown-host';
const dbName = connectionString.split('/').pop()?.split('?')[0] || 'unknown-db';

console.log('====================================================');
console.log('FillFlow Phase 2.3.1 — Gate 1 Staging Migration');
console.log(`Target Database Host: ${sanitizedHost}`);
console.log(`Target Database Name: ${dbName}`);
console.log('====================================================\n');

const pool = new Pool({ connectionString });

async function run() {
  const client = await pool.connect();
  try {
    // 1. Verify database version and identity
    const { rows: versionRows } = await client.query('SELECT version(), current_database(), current_user');
    console.log('Connected to PostgreSQL:', versionRows[0].version.split(',')[0]);
    console.log(`Database: ${versionRows[0].current_database} | User: ${versionRows[0].current_user}`);

    // 2. Pre-migration check: Row count before
    const { rows: countBeforeRows } = await client.query('SELECT count(*)::int as count FROM "AutomationConnection"');
    const countBefore = countBeforeRows[0].count;
    console.log(`Pre-migration AutomationConnection row count: ${countBefore}`);

    // 3. Pre-migration check: Verify no duplicate (id, companyId) pairs
    const { rows: dupRows } = await client.query(`
      SELECT id, "companyId", count(*)
      FROM "AutomationConnection"
      GROUP BY id, "companyId"
      HAVING count(*) > 1
    `);
    if (dupRows.length > 0) {
      throw new Error(`Integrity check failed: found ${dupRows.length} duplicate (id, companyId) pairs!`);
    }
    console.log('Pre-migration integrity verified: 0 duplicates.');

    // 4. Catalog verification using pg_constraint, pg_class, pg_namespace, pg_attribute, and conkey
    const getConstraintInfo = async () => {
      const { rows } = await client.query(`
        SELECT
          c.conname,
          n.nspname AS schema_name,
          cl.relname AS table_name,
          c.contype,
          ARRAY(
            SELECT a.attname::text
            FROM unnest(c.conkey) WITH ORDINALITY AS u(attnum, ord)
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = u.attnum
            ORDER BY u.ord
          ) AS column_names
        FROM pg_constraint c
        JOIN pg_class cl ON cl.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = cl.relnamespace
        WHERE c.conname = 'AutomationConnection_id_companyId_key';
      `);
      return rows;
    };

    const parseColumns = (raw) => {
      if (Array.isArray(raw)) return raw;
      if (typeof raw === 'string') {
        return raw.replace(/^\{|\}$/g, '').split(',').map(s => s.trim().replace(/^"|"$/g, ''));
      }
      return [];
    };

    const existingConstraints = await getConstraintInfo();

    if (existingConstraints.length > 0) {
      const con = existingConstraints[0];
      const cols = parseColumns(con.column_names);
      
      const isMatch =
        con.schema_name === 'public' &&
        con.table_name === 'AutomationConnection' &&
        con.contype === 'u' &&
        cols.length === 2 &&
        cols[0] === 'id' &&
        cols[1] === 'companyId';

      if (!isMatch) {
        throw new Error(
          `Fatal: Constraint "AutomationConnection_id_companyId_key" exists with invalid definition: ` +
          `schema="${con.schema_name}", table="${con.table_name}", type="${con.contype}", columns=${JSON.stringify(cols)}`
        );
      }

      console.log('✅ Constraint "AutomationConnection_id_companyId_key" already exists with verified definition:', {
        schema: con.schema_name,
        table: con.table_name,
        type: 'UNIQUE',
        columns: cols,
      });
    } else {
      // Ensure target table exists in public schema
      const { rows: tableCheck } = await client.query(`
        SELECT 1 FROM pg_class cl
        JOIN pg_namespace n ON n.oid = cl.relnamespace
        WHERE n.nspname = 'public' AND cl.relname = 'AutomationConnection';
      `);
      if (tableCheck.length === 0) {
        throw new Error('Fatal: Table "public"."AutomationConnection" does not exist when attempting to add constraint');
      }

      console.log('Applying additive constraint: AutomationConnection_id_companyId_key...');
      await client.query(`
        ALTER TABLE "AutomationConnection"
        ADD CONSTRAINT "AutomationConnection_id_companyId_key"
        UNIQUE ("id", "companyId");
      `);
      console.log('✅ Constraint created.');

      // 5. Post-creation exact catalog verification
      const postCreation = await getConstraintInfo();
      if (postCreation.length === 0) {
        throw new Error('Fatal: Constraint "AutomationConnection_id_companyId_key" not found immediately after creation');
      }
      const postCon = postCreation[0];
      const postCols = parseColumns(postCon.column_names);
      
      const postMatch =
        postCon.schema_name === 'public' &&
        postCon.table_name === 'AutomationConnection' &&
        postCon.contype === 'u' &&
        postCols.length === 2 &&
        postCols[0] === 'id' &&
        postCols[1] === 'companyId';

      if (!postMatch) {
        throw new Error(
          `Fatal: Post-creation verification failed! ` +
          `schema="${postCon.schema_name}", table="${postCon.table_name}", type="${postCon.contype}", columns=${JSON.stringify(postCols)}`
        );
      }
      console.log('✅ Post-creation exact catalog verification passed:', {
        schema: postCon.schema_name,
        table: postCon.table_name,
        type: 'UNIQUE',
        columns: postCols,
      });
    }

    const { rows: verifyIndex } = await client.query(`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE tablename = 'AutomationConnection'
        AND indexname = 'AutomationConnection_id_companyId_key'
    `);
    console.log('\nVerified Backing Index in pg_indexes:');
    console.log(verifyIndex);

    // 6. Post-migration check: Row count after
    const { rows: countAfterRows } = await client.query('SELECT count(*)::int as count FROM "AutomationConnection"');
    const countAfter = countAfterRows[0].count;
    console.log(`\nPost-migration AutomationConnection row count: ${countAfter}`);

    if (countBefore !== countAfter) {
      throw new Error(`Data loss detected! Count before (${countBefore}) != count after (${countAfter})`);
    }
    console.log('✅ Data integrity verified: 0 rows affected, all existing data intact.');

    console.log('\n🎉 GATE 1 MIGRATION COMPLETE AND VERIFIED.');
  } finally {
    client.release();
    await pool.end();
  }
}

run().catch((err) => {
  console.error('❌ Migration failed:', err);
  pool.end();
  process.exit(1);
});

