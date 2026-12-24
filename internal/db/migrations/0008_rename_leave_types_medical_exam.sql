-- Standardize canonical leave_type values: Sick -> Medical, Study -> Exam

-- 1. leave_policies: drop legacy row if canonical already exists for org_id, then rename remaining
DELETE FROM leave_policies lp
WHERE lp.leave_type = 'Sick'
  AND EXISTS (
    SELECT 1 FROM leave_policies existing
    WHERE existing.org_id = lp.org_id AND existing.leave_type = 'Medical'
  );
--> statement-breakpoint
UPDATE leave_policies SET leave_type = 'Medical' WHERE leave_type = 'Sick';
--> statement-breakpoint
DELETE FROM leave_policies lp
WHERE lp.leave_type = 'Study'
  AND EXISTS (
    SELECT 1 FROM leave_policies existing
    WHERE existing.org_id = lp.org_id AND existing.leave_type = 'Exam'
  );
--> statement-breakpoint
UPDATE leave_policies SET leave_type = 'Exam' WHERE leave_type = 'Study';
--> statement-breakpoint

-- 2. leave_balances: merge legacy usage into canonical row if both exist for (user_id, year), then drop legacy & rename remaining
UPDATE leave_balances target
SET used_days = COALESCE(target.used_days, 0) + COALESCE(src.used_days, 0),
    pending_days = COALESCE(target.pending_days, 0) + COALESCE(src.pending_days, 0),
    carried_over_days = COALESCE(target.carried_over_days, 0) + COALESCE(src.carried_over_days, 0),
    allocated_days = GREATEST(COALESCE(target.allocated_days, 0), COALESCE(src.allocated_days, 0))
FROM leave_balances src
WHERE src.leave_type = 'Sick'
  AND target.leave_type = 'Medical'
  AND target.user_id = src.user_id
  AND target.year = src.year;
--> statement-breakpoint
DELETE FROM leave_balances lb
WHERE lb.leave_type = 'Sick'
  AND EXISTS (
    SELECT 1 FROM leave_balances existing
    WHERE existing.user_id = lb.user_id AND existing.year = lb.year AND existing.leave_type = 'Medical'
  );
--> statement-breakpoint
UPDATE leave_balances SET leave_type = 'Medical' WHERE leave_type = 'Sick';
--> statement-breakpoint
UPDATE leave_balances target
SET used_days = COALESCE(target.used_days, 0) + COALESCE(src.used_days, 0),
    pending_days = COALESCE(target.pending_days, 0) + COALESCE(src.pending_days, 0),
    carried_over_days = COALESCE(target.carried_over_days, 0) + COALESCE(src.carried_over_days, 0),
    allocated_days = GREATEST(COALESCE(target.allocated_days, 0), COALESCE(src.allocated_days, 0))
FROM leave_balances src
WHERE src.leave_type = 'Study'
  AND target.leave_type = 'Exam'
  AND target.user_id = src.user_id
  AND target.year = src.year;
--> statement-breakpoint
DELETE FROM leave_balances lb
WHERE lb.leave_type = 'Study'
  AND EXISTS (
    SELECT 1 FROM leave_balances existing
    WHERE existing.user_id = lb.user_id AND existing.year = lb.year AND existing.leave_type = 'Exam'
  );
--> statement-breakpoint
UPDATE leave_balances SET leave_type = 'Exam' WHERE leave_type = 'Study';
--> statement-breakpoint

-- 3. leave_requests: rename legacy types directly (no unique constraint on leave_type)
UPDATE leave_requests SET leave_type = 'Medical' WHERE leave_type = 'Sick';
--> statement-breakpoint
UPDATE leave_requests SET leave_type = 'Exam' WHERE leave_type = 'Study';
