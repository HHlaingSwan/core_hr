import { client } from "./index";

interface QueryProfile {
  name: string;
  sql: string;
  params: any[];
}

const queriesToProfile: QueryProfile[] = [
  {
    name: "1. Attendance Monthly Aggregation (count/sum case)",
    sql: `
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT
        count(case when status in ('present', 'remote') then 1 end)::int as "presentCount",
        count(case when status = 'remote' then 1 end)::int as "remoteCount",
        count(case when status = 'late' then 1 end)::int as "lateCount",
        coalesce(sum(work_minutes), 0)::int as "totalMinutes"
      FROM attendance_records
      WHERE user_id = (SELECT id FROM users LIMIT 1)
        AND date >= '2026-10-01'
        AND date <= '2026-10-31';
    `,
    params: [],
  },
  {
    name: "2. Employee Search by Name/Email (Trigram & B-Tree)",
    sql: `
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT id, employee_code, name, email, department_name, role
      FROM users
      WHERE (name ILIKE '%sarah%' OR email ILIKE '%sarah%')
      LIMIT 50;
    `,
    params: [],
  },
  {
    name: "3. Expense Claims with User JOIN & Status Filter",
    sql: `
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT c.id, c.title, c.amount, c.status, u.name as employee_name
      FROM expense_claims c
      INNER JOIN users u ON c.user_id = u.id
      WHERE c.status = 'Submitted'
      ORDER BY c.created_at DESC
      LIMIT 50;
    `,
    params: [],
  },
  {
    name: "4. Single-Pass Announcements with Read Status (LEFT JOIN)",
    sql: `
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT a.id, a.title, a.priority, (r.id IS NOT NULL) as is_read
      FROM announcements a
      LEFT JOIN announcement_reads r
        ON r.announcement_id = a.id
       AND r.user_id = (SELECT id FROM users LIMIT 1)
      WHERE a.status = 'Published'
      ORDER BY a.created_at DESC
      LIMIT 50;
    `,
    params: [],
  },
  {
    name: "5. Leave Balances for User (Composite Index)",
    sql: `
      EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
      SELECT leave_type, allocated_days, used_days, pending_days
      FROM leave_balances
      WHERE user_id = (SELECT id FROM users LIMIT 1)
        AND year = 2026;
    `,
    params: [],
  },
];

async function runProfiler() {
  console.log("================================================================================");
  console.log("  ⚡ OMNI HR: Backend SQL Query Performance & EXPLAIN ANALYZE Profiler");
  console.log("================================================================================");

  try {
    // Check if connected
    await client`SELECT 1`;
    console.log("✓ Connected to PostgreSQL instance.\n");

    for (const q of queriesToProfile) {
      console.log(`▶ Profiling: ${q.name}`);
      try {
        const rawResult: any = await client.unsafe(q.sql, q.params);
        const planWrapper = rawResult[0]["QUERY PLAN"][0];
        const plan = planWrapper["Plan"];
        const execTime = planWrapper["Execution Time"];
        const planTime = planWrapper["Planning Time"];

        const nodeType = plan["Node Type"];
        const actualRows = plan["Actual Rows"];
        const sharedHit = plan["Shared Hit Blocks"] || 0;
        const sharedRead = plan["Shared Read Blocks"] || 0;

        console.log(`   - Execution Time: ${execTime.toFixed(3)} ms (Planning: ${planTime.toFixed(3)} ms)`);
        console.log(`   - Root Node: ${nodeType} | Actual Rows: ${actualRows}`);
        console.log(`   - Buffer Cache Hits: ${sharedHit} blocks | Disk Reads: ${sharedRead} blocks`);
        if (execTime < 5) {
          console.log(`   - Status: 🟢 ULTRA FAST (< 5ms)`);
        } else if (execTime < 50) {
          console.log(`   - Status: 🟡 HEALTHY (< 50ms)`);
        } else {
          console.log(`   - Status: 🔴 NEEDS TUNING (>= 50ms)`);
        }
      } catch (err: any) {
        console.warn(`   ⚠️ Profiling skipped or failed: ${err.message}`);
      }
      console.log("--------------------------------------------------------------------------------");
    }

    console.log("✨ SQL Profiling complete. All key query execution plans audited.");
    console.log("================================================================================");
  } catch (err: any) {
    console.error("❌ Profiler execution error:", err.message);
  } finally {
    await client.end();
  }
}

runProfiler();
