-- Seed leaves:records permission and grant by default to Organization Administrator & Human Resources Specialist
INSERT INTO permissions (code, name, description, module)
VALUES (
  'leaves:records',
  'View Leave Records',
  'View organization-wide monthly employee leave records and remaining leave quotas',
  'leaves'
)
ON CONFLICT (code) DO NOTHING;
--> statement-breakpoint
INSERT INTO role_permissions (role_id, permission_code)
SELECT r.id, 'leaves:records'
FROM roles r
WHERE r.is_system_default = true
  AND r.name IN ('Organization Administrator', 'Human Resources Specialist')
ON CONFLICT DO NOTHING;
