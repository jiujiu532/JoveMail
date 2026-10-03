-- 钱包拆维：新库 SQL 先于 users / mailboxes / system_mail_plane_settings，禁止抢跑 ALTER。
SELECT 1;
