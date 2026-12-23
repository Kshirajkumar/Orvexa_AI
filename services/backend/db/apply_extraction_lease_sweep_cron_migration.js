const fs = require('node:fs/promises');
const path = require('node:path');
const { Pool } = require('pg');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required to schedule the extraction lease sweep cron job.');
  }
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 1,
    ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false },
  });
  try {
    const sql = await fs.readFile(path.join(__dirname, 'schedule_extraction_lease_sweep_cron.sql'), 'utf8');
    await pool.query(sql);
    console.log('Extraction lease sweep pg_cron job scheduled successfully.');
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
