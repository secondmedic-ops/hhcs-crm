import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
dotenv.config({ path: '.env.production' });
const url = process.env.VITE_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) { console.log('Missing env vars'); process.exit(1); }
const supabase = createClient(url, key);
const sql = "SELECT schemaname, tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename;";
supabase.rpc('execute_sql', { sql }).then(({ data, error }) => {
  if (error) console.error(error);
  else console.table(data);
});