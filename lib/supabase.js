import { createClient } from "@supabase/supabase-js";

// SUPABASE_URL must be the project root URL (without /rest/v1)
export const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

