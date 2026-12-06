-- ==============================================================================
-- 001_create_encrypted_vaults.sql
-- 손실복구 시뮬레이터 v3.1 — Zero-Knowledge 종단간 암호화(E2EE) 클라우드 금고 테이블
--
-- [핵심 보안 설계]
-- 1. 서버 데이터베이스에는 사용자 투자 원금·종목명·수량·평단가 등의 평문이 절대 저장되지 않습니다.
-- 2. 사용자 기기(브라우저/앱) 내부에서 PBKDF2(SHA-256, 210,000회)로 파생한 256비트 키와
--    AES-256-GCM 암호화 알고리즘으로 암호화한 암호문(ciphertext)과 임의 난수(iv, salt)만 저장합니다.
-- 3. 비로그인(anon) 권한을 회수하고, 로그인한 본인(authenticated + auth.uid() = user_id)만
--    자신의 암호화 금고를 읽고 쓰고 삭제할 수 있도록 Row Level Security(RLS)를 적용했습니다.
-- ==============================================================================

-- 1) 사용자별 암호화 금고 테이블 생성
create table if not exists public.user_encrypted_vaults (
    -- Supabase Auth의 사용자 고유 ID를 기본 키로 사용 (1인 1금고)
    user_id uuid primary key references auth.users(id) on delete cascade,

    -- 암호화 포맷 버전 (향후 알고리즘 업그레이드 대비)
    vault_version integer not null default 1 check (vault_version >= 1),

    -- 기기 내에서 AES-256-GCM으로 암호화된 보유 종목·시나리오 JSON 암호문 (Base64)
    ciphertext text not null,

    -- AES-256-GCM 12바이트 초기화 벡터 (매 저장 시 무작위 생성, Base64)
    iv text not null,

    -- PBKDF2 키 파생용 16바이트 솔트 (매 저장 시 무작위 생성, Base64)
    salt text not null,

    -- PBKDF2 반복 횟수 (기본 210,000회)
    kdf_iterations integer not null default 210000 check (kdf_iterations >= 100000),

    -- 마지막 동기화 일시 (충돌 감지 및 최신 상태 확인용)
    updated_at timestamptz not null default now()
);

-- 2) 테이블 및 컬럼 설명 추가 (Supabase 대시보드 가독성 향상)
comment on table public.user_encrypted_vaults is '기기 내 AES-256-GCM 암호화 후 저장되는 사용자별 투자 금고(서버 복호화 불가)';
comment on column public.user_encrypted_vaults.ciphertext is '사용자 금고 비밀번호로 암호화된 종목·시나리오 암호문(Base64)';
comment on column public.user_encrypted_vaults.iv is 'AES-GCM 96-bit 초기화 벡터(Base64)';
comment on column public.user_encrypted_vaults.salt is 'PBKDF2-HMAC-SHA256 128-bit 솔트(Base64)';

-- 3) updated_at 자동 갱신 트리거 함수 생성 (search_path 고정으로 보안 강화)
create or replace function public.set_encrypted_vault_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
    new.updated_at := now();
    return new;
end;
$$;

drop trigger if exists trg_user_encrypted_vaults_updated_at on public.user_encrypted_vaults;
create trigger trg_user_encrypted_vaults_updated_at
    before update on public.user_encrypted_vaults
    for each row
    execute function public.set_encrypted_vault_updated_at();

-- 4) 최소 권한 부여 (비로그인 anon 접근 차단, 로그인 authenticated만 허용)
revoke all on table public.user_encrypted_vaults from anon;
grant select, insert, update, delete on table public.user_encrypted_vaults to authenticated;

-- 5) 행 수준 보안(Row Level Security) 활성화 — 본인 외 타인 접근 원천 차단
alter table public.user_encrypted_vaults enable row level security;

-- 기존 정책이 있을 경우를 대비한 안전 재생성
drop policy if exists "본인 암호화 금고만 조회 허용" on public.user_encrypted_vaults;
create policy "본인 암호화 금고만 조회 허용"
    on public.user_encrypted_vaults
    for select
    to authenticated
    using ((select auth.uid()) = user_id);

drop policy if exists "본인 암호화 금고만 최초 생성 허용" on public.user_encrypted_vaults;
create policy "본인 암호화 금고만 최초 생성 허용"
    on public.user_encrypted_vaults
    for insert
    to authenticated
    with check ((select auth.uid()) = user_id);

drop policy if exists "본인 암호화 금고만 수정 허용" on public.user_encrypted_vaults;
create policy "본인 암호화 금고만 수정 허용"
    on public.user_encrypted_vaults
    for update
    to authenticated
    using ((select auth.uid()) = user_id)
    with check ((select auth.uid()) = user_id);

drop policy if exists "본인 암호화 금고만 삭제 허용" on public.user_encrypted_vaults;
create policy "본인 암호화 금고만 삭제 허용"
    on public.user_encrypted_vaults
    for delete
    to authenticated
    using ((select auth.uid()) = user_id);
