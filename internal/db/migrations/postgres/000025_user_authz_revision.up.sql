-- 为已存在的 users 表幂等补齐授权修订号列；全新空库由随后的 GORM AutoMigrate 建表并附带默认 1。
DO $$
BEGIN
    IF to_regclass('users') IS NOT NULL THEN
        ALTER TABLE users ADD COLUMN IF NOT EXISTS authz_revision BIGINT NOT NULL DEFAULT 1;
        UPDATE users SET authz_revision = 1 WHERE authz_revision IS NULL OR authz_revision < 1;
    END IF;
END $$;
