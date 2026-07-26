package apispec

// 本文件集中存放 docs.md 用到的三张 ASCII 流程图，方便统一审查。
// 约束：每行 <= 76 个可见字符，只用纯 ASCII 字符（+ - | > v ^），
// 不用 Unicode 制表符，避免不同终端/渲染器宽度不一致。
// 图里出现的端点路径只写前缀（如 /api/emails*），不写带具体参数的完整路径，
// 前缀层面的变化概率远低于具体端点新增/删除，属于人工维护的已知风险点。

// diagramMailPlanes 展示首方邮件与远程邮件两个平面互不相通的关系，用于第 2 章。
const diagramMailPlanes = `外部发件人                        外部发件人（Gmail/Outlook 邮箱主人）
    |                                       |
    v                                       v
+------------------+          +--------------------------+
| 本地域名 MX 收信   |          | Gmail / Outlook（外部）    |
| SMTP -> spool     |          | remotesync 拉取/同步      |
+------------------+          +--------------------------+
    |                                       |
    v                                       v
+------------------+          +--------------------------+
| Message           |          | Message                 |
| remote_connection |          | remote_connection_id     |
| _id = NULL        |          | 非空                      |
+------------------+          +--------------------------+
    |                                       |
    v                                       v
/api/emails*                    /api/remote-connections/:id/messages*
/api/emails/next                /api/remote-mail*  (自动化取信)
    |                                       |
    +------- 两条互不相通的读取路径 ---------+`

// diagramVerificationPolling 展示验证码轮询的时序，用于第 3 章。
const diagramVerificationPolling = `客户端/Agent            JoveMail API              目标网站(注册页)
    |                        |                          |
    |--POST /generate-email->|                          |
    |<--201 邮箱地址---------|                          |
    |                        |                          |
    |                        |<---触发发送验证码邮件-----|
    |                        |                          |
    |--GET /emails/next----->|   每 3 秒一次，最长 120s   |
    |<--has_email=false------|                          |
    |        ... 等待 3 秒 ...                            |
    |--GET /emails/next----->|                          |
    |<--has_email=true,邮件--|                          |
    |   (该邮件已自动标记已读) |                          |
    |--提取验证码，停止轮询--->|                          |`

// diagramPrivateDomainFlow 展示私有域名从添加到 API 生效的流程，用于第 2 章（核心概念）。
const diagramPrivateDomainFlow = `1. 控制台添加私有域名 example.com
        |
        v
2. 在 DNS 服务商添加 MX 记录
   example.com.    MX 10 mail.example.com.
   *.example.com.  MX 10 mail.example.com.   (需要子域邮箱才加这条)
        |
        v
3. 等待 DNS 传播 (分钟级，视服务商而定)
        |
        v
4. 控制台点击"验证 MX"
        |
   +----+----+
   |         |
 失败       成功
   |         |
 检查记录    v
 稍后重试   5. 调用 POST /api/generate-email，domain=example.com
             |
             v
           返回邮箱地址属于该域名 -> 私有域名可用`
