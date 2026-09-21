-- 公开定价卡文案、推荐档与是否上架：管理员可按套餐自定义。
ALTER TABLE plans ADD COLUMN tagline TEXT;
ALTER TABLE plans ADD COLUMN featured NUMERIC DEFAULT false;
ALTER TABLE plans ADD COLUMN listed NUMERIC DEFAULT true;
