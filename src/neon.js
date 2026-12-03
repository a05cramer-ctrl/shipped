// Neon Postgres over HTTP (@neondatabase/serverless). One statement per call.

import { neon } from '@neondatabase/serverless';
import { makeStore } from './db.js';

let cached = null;

/** Returns the store, or null when DATABASE_URL is not set. One client per instance. */
export function neonStore(databaseUrl) {
  if (!databaseUrl) return null;
  if (!cached || cached.url !== databaseUrl) {
    const sql = neon(databaseUrl);
    cached = { url: databaseUrl, store: makeStore({ query: (text, params = []) => sql.query(text, params) }) };
  }
  return cached.store;
}
