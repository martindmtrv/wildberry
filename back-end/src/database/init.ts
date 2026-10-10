import fs from 'fs';
import path from 'path';
import { databaseKind, query, transaction } from '.';

// Migrations that databases created before schema_migrations existed already
// have, keyed by a table each one creates. Those databases got their schema
// from Postgres's docker-entrypoint-initdb.d, which ran these files once.
const BASELINE: Record<string, string> = {
    '001_create_customers.sql': 'customers',
    '002_create_auth_tables.sql': 'users',
};

/**
 * Applies every migration in ./migrations that hasn't run yet, in file-name
 * order, each in its own transaction.
 */
export async function initializeDatabase() {
    try {
        await query(
            `CREATE TABLE IF NOT EXISTS schema_migrations (
                name VARCHAR(255) PRIMARY KEY,
                applied_at TIMESTAMP NOT NULL DEFAULT NOW()
            )`
        );
        let applied = await query('SELECT name FROM schema_migrations');
        if (applied.rows.length === 0) {
            for (const [file, table] of Object.entries(BASELINE)) {
                const exists = await query('SELECT to_regclass($1) IS NOT NULL as present', [`public.${table}`]);
                if (exists.rows[0].present) {
                    await query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
                    console.log(`Existing schema: marked ${file} as applied`);
                }
            }
            applied = await query('SELECT name FROM schema_migrations');
        }
        const done = new Set(applied.rows.map((row) => row.name));

        const migrationsDir = path.join(__dirname, 'migrations');
        const files = fs.readdirSync(migrationsDir).filter((file) => file.endsWith('.sql')).sort();

        for (const file of files) {
            if (done.has(file)) continue;
            const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
            await transaction(async (client) => {
                await client.exec(sql);
                await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
            });
            console.log(`Applied migration ${file}`);
        }
        console.log(`Database initialized successfully (${databaseKind})`);
    } catch (error) {
        console.error('Error initializing database:', error);
        throw error;
    }
}
