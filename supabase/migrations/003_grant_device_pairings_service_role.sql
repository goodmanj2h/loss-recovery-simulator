-- ==============================================================================
-- 003_grant_device_pairings_service_role.sql
-- Edge Function(service_role)이 device_pairings 테이블을 읽고/생성하고/즉시 파기할 수 있도록 권한 부여
-- (anon / authenticated 직접 접근 차단 정책은 그대로 유지)
-- ==============================================================================

grant select, insert, delete on table public.device_pairings to service_role;
