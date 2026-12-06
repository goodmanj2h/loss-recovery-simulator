-- ==============================================================================
-- 002_create_device_pairings.sql
-- 손실복구 시뮬레이터 v4.5 — 1회용 QR · 6자리 코드 종단간 암호화(E2EE) 기기 페어링 테이블
--
-- [핵심 보안 설계]
-- 1. 서버에는 사용자 기기에서 6자리 코드 기반 PBKDF2 + AES-256-GCM으로 암호화한 암호문만
--    최대 3분(180초) 동안 저장되며, 1회 조회(claim) 즉시 행을 삭제(Burn-after-read)합니다.
-- 2. 클라이언트 직접 접근(anon / authenticated)을 전면 차단하고, 오직 검증된
--    Edge Function(service_role)을 통해서만 1회용 생성·조회·즉시 파기를 수행합니다.
-- ==============================================================================

create table if not exists public.device_pairings (
    -- 6자리 연결 코드의 SHA-256 해시값 (원본 코드는 서버에 절대 저장하지 않음)
    code_hash text primary key,

    -- 연결을 생성한 본인 계정 UUID
    user_id uuid not null references auth.users(id) on delete cascade,

    -- 기기 내 AES-256-GCM으로 암호화된 { email, hashed_token, passphrase } 암호문 (Base64)
    ciphertext text not null,

    -- AES-256-GCM 12바이트 초기화 벡터 (Base64)
    iv text not null,

    -- PBKDF2 키 파생용 16바이트 솔트 (Base64)
    salt text not null,

    -- PBKDF2 반복 횟수 (기본 210,000회)
    kdf_iterations integer not null default 210000 check (kdf_iterations >= 100000),

    -- 만료 시각 (생성 후 3분)
    expires_at timestamptz not null,

    -- 생성 시각
    created_at timestamptz not null default now()
);

create index if not exists idx_device_pairings_expires_at on public.device_pairings (expires_at);
create index if not exists idx_device_pairings_user_id on public.device_pairings (user_id);

-- 비로그인(anon) 및 일반 로그인(authenticated)의 테이블 직접 접근 전면 차단
revoke all on table public.device_pairings from anon, authenticated;
alter table public.device_pairings enable row level security;
