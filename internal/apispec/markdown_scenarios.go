package apispec

import "strings"

// 第 3–6 章：四个任务场景。
// 统一小节：适用情形 / 前置条件 / 流程 / 完整示例 / 关键参数 / 常见失败与处理。
// 「讲哪些接口」是产品叙事选择；选定后方法/路径/参数/示例一律从注册表生成。

func scenarioSection(title string, blocks ...string) string {
	parts := []string{"## " + title, ""}
	parts = append(parts, blocks...)
	return strings.Join(parts, "\n")
}

func scenarioSubsection(heading string, body string) string {
	return "### " + heading + "\n\n" + strings.TrimSpace(body)
}

// 第 3 章
func scenarioVerificationCode(cfg Config) string {
	baseURL := normalizedBaseURL(cfg.BaseURL)
	available := operationByID("availableDomains")
	generate := operationByID("generateEmail")
	next := operationByID("nextEmail")
	getEmail := operationByID("getEmail")

	return scenarioSection(
		"3. 场景：接收注册验证码",
		scenarioSubsection("适用情形",
			"目标网站注册/登录会向邮箱发验证码或激活链接，你需要在自动化脚本里生成临时地址、等待邮件并提取验证码。"),
		"",
		scenarioSubsection("前置条件",
			"- 在自己的实例上为 Key 授权目标域名，以及 `availableDomains`、`generateEmail` 和 `nextEmail`。按 ID 复查还需 `getEmail`。\n"+
				"- 新建前请本人在控制台预确认域名邮箱协议。站点要求最短期限时，按第 1 章改用目录购箱。\n"+
				"- 每次成功轮询计 1 次，包括 `has_email=false`。领取未读会标记已读，按需设置等待上限。"),
		"",
		scenarioSubsection("流程",
			"```text\n"+diagramVerificationPolling+"\n```\n\n"+
				"文字步骤：\n"+
				"1. "+endpointRef(available)+" 选域名。\n"+
				"2. "+endpointRef(generate)+" 得到邮箱地址。\n"+
				"3. 在目标站用该地址触发发信。\n"+
				"4. 每 3 秒调用 "+endpointRef(next)+"，最长约 120 秒。\n"+
				"5. `has_email=true` 后从 `subject` / `preview` / `text_content` / 已清洗的 `html_content` 提取验证码；可选再调 "+endpointRef(getEmail)+" 复查全文。"),
		"",
		scenarioSubsection("完整示例",
			"把下面各段按顺序执行；生成邮箱后把返回地址替换到 `next` 示例的 `email` 参数（生成器默认示例已是 `verify@example.com`）。\n\n"+
				"**1) 查域名**\n\n"+exampleBlock(available, baseURL)+"\n\n"+
				"**2) 生成邮箱**\n\n"+exampleBlockWithBody(generate, baseURL, generateEmailPlainBody)+"\n\n"+
				"**3) 轮询下一封未读**\n\n"+exampleBlock(next, baseURL)+"\n\n"+
				"**4)（可选）按 ID 读取全文**\n\n"+exampleBlock(getEmail, baseURL)),
		"",
		scenarioSubsection("关键参数",
			joinOperationsParams(available, generate, next, getEmail)),
		"",
		scenarioSubsection("常见失败与处理",
			"| 症状 | 可能原因 | 处置 |\n"+
				"| --- | --- | --- |\n"+
				"| 401 | API Key 缺失、错误或已禁用 | 到控制台重新生成 Key，检查请求头名是否为 `X-API-Key` |\n"+
				"| 一直 `has_email=false` | 邮件未到、域名被目标站拒绝、地址填错 | 核对生成地址；换公共域或私有域；确认目标站已真正发信 |\n"+
				"| 域名/权限错误 | 私有域未验证 MX 或不属于当前 Key 拥有者 | 先走 Web 控制台完成 MX 验证，再查 "+endpointRef(available)+" |\n"+
				"| 429 | 日配额或频率过高 | 降频；检查 `usage.remaining_today` |\n"+
				"| 提取不到验证码 | 只看了 subject | 同时检查 `text_content` 与清洗后的 `html_content` |\n\n"+
				"状态码含义见第 8 章。"),
	)
}

// 第 4 章
func scenarioBulkMailboxes(cfg Config) string {
	baseURL := normalizedBaseURL(cfg.BaseURL)
	available := operationByID("availableDomains")
	generate := operationByID("generateEmail")
	listMailboxes := operationByID("listMailboxes")
	deleteMailbox := operationByID("deleteMailbox")
	clearEmails := operationByID("clearEmails")

	return scenarioSection(
		"4. 场景：批量创建测试邮箱",
		scenarioSubsection("适用情形",
			"联调、压测或批量为多账号准备独立收件地址，并在结束后按需清理邮箱或清空邮件。"),
		"",
		scenarioSubsection("前置条件",
			"- 先预确认域名邮箱协议，检查目标域名的授权、持有上限和每日建箱余量。下例需要 `availableDomains`、`generateEmail` 和 `listMailboxes`。\n"+
				"- 需要批量下单或站点要求最短期限时，另行授权 `purchaseDomainCatalog`，按第 1 章确认数量、期限和付款条件。\n"+
				"- 仅在需要清理时授权目标邮箱的 `clearEmails`（清空邮件）或 `deleteMailbox`（删除邮箱）。"),
		"",
		scenarioSubsection("流程",
			"1. 调用 "+endpointRef(available)+" 选定域名。\n"+
				"2. 循环调用 "+endpointRef(generate)+"（可指定不同 `prefix` / `domain`）；不要假设一次请求能批量创建多个地址。\n"+
				"3. 用 "+endpointRef(listMailboxes)+" 分页核对已创建邮箱。\n"+
				"4. 清理：\n"+
				"   - 只删邮件保留邮箱 → "+endpointRef(clearEmails)+"，传入确认时的 `mailbox_id`。私域泛收使用 `0`。收到 409 后先刷新并重新确认。\n"+
				"   - 删除邮箱记录及已存邮件 → "+endpointRef(deleteMailbox)),
		"",
		scenarioSubsection("完整示例",
			"**1) 查域名**\n\n"+exampleBlock(available, baseURL)+"\n\n"+
				"**2) 生成邮箱（单次；批量时在脚本里循环并改 prefix）**\n\n"+exampleBlockWithBody(generate, baseURL, generateEmailPlainBody)+"\n\n"+
				"**3) 列出邮箱**\n\n"+exampleBlock(listMailboxes, baseURL)+"\n\n"+
				"传入 `page`、`per_page` 或 `q` 时，"+endpointRef(listMailboxes)+" 返回带 `items`、`page`、`per_page`、`total`、`total_pages` 的分页元数据。\n\n"+
				"**4) 清空某邮箱邮件**\n\n"+exampleBlock(clearEmails, baseURL)+"\n\n"+
				"**5) 删除邮箱记录**\n\n"+exampleBlock(deleteMailbox, baseURL)+"\n\n"+
				"删除成功时 data 通常包含 `deleted=true` 与 `messages_deleted`。"),
		"",
		scenarioSubsection("关键参数",
			joinOperationsParams(available, generate, listMailboxes, deleteMailbox, clearEmails)),
		"",
		scenarioSubsection("常见失败与处理",
			"| 症状 | 可能原因 | 处置 |\n"+
				"| --- | --- | --- |\n"+
				"| 401 | Key 无效 | 轮换 API Key |\n"+
				"| 400 域名不可用 | 私有域未验证或无权 | 查 "+endpointRef(available)+"；未列出则去控制台处理域名 |\n"+
				"| 429 | 批量过快触达配额 | 加间隔；检查 `usage` |\n"+
				"| 删除 404 | 邮箱 ID 不属于当前 Key 拥有者 | 先 list 再删；不要猜 ID |\n\n"+
				"状态码含义见第 8 章。"),
	)
}

// 第 5 章
func scenarioConnectRemote(cfg Config) string {
	baseURL := normalizedBaseURL(cfg.BaseURL)
	createConn := operationByID("createRemoteConnection")
	batchImport := operationByID("batchImportRemoteConnections")
	syncConn := operationByID("syncRemoteConnection")
	listRemoteMsgs := operationByID("listRemoteMessages")
	listAccounts := operationByID("listRemoteMailAccounts")
	listRemoteMail := operationByID("listRemoteMail")
	nextRemoteMail := operationByID("nextRemoteMail")
	getRemoteMail := operationByID("getRemoteMailMessage")

	return scenarioSection(
		"5. 场景：接入已有 Gmail/Outlook",
		scenarioSubsection("适用情形",
			"你已有 Gmail 或 Outlook 邮箱，希望在 JoveMail 里管理连接，并让自动化脚本按地址取信。"),
		"",
		scenarioSubsection("前置条件",
			"- **连接管理（创建 / 批量导入 / 同步）必须在 Web 会话下完成**，不能指望 `X-API-Key`。\n"+
				"- 凭据只写不读：请求体里的 `secret` / `refresh_token` 等用占位符即可；响应只有 `has_secret` 一类元数据，永不回显密文。\n"+
				"- Outlook 创建/批量导入通常需要 `client_id` 与 refresh token（见注册表示例）。\n"+
				"- 远程取信须授权目标自绑连接或本次有效租约。选择「全部资源」也须单独勾选租约，同址再租须重新授权。\n"+
				"- 按需授权列账号 `listRemoteMailAccounts`、实时列表 `listRemoteMail`、取下一封 `nextRemoteMail`、读已导入详情 `getRemoteMailMessage`。"),
		"",
		scenarioSubsection("流程",
			"1. **会话侧**创建连接："+endpointRef(createConn)+" 或批量 "+endpointRef(batchImport)+"（单批上限 50，超限 400，不会静默截断）。\n"+
				"2. **会话侧**同步快照："+endpointRef(syncConn)+"。\n"+
				"3. **会话侧**可查看已导入列表："+endpointRef(listRemoteMsgs)+"。\n"+
				"4. **自动化侧（API Key）**取信：\n"+
				"   - "+endpointRef(listAccounts)+" 列号池（无 secret）\n"+
				"   - "+endpointRef(listRemoteMail)+" 实时列表\n"+
				"   - "+endpointRef(nextRemoteMail)+" 未读优先\n"+
				"   - "+endpointRef(getRemoteMail)+" 已导入详情\n\n"+
				"别名是 **JoveMail 本地查询别名**，不是提供商侧 sendAs / 代理地址。Plus 地址会解析回主号连接读信。\n\n"+
				"**不要**用本地域 "+endpointRef(operationByID("listEmails"))+" / "+endpointRef(operationByID("nextEmail"))+" 去读远程邮件。"),
		"",
		scenarioSubsection("完整示例",
			"#### A. Web 会话：创建与同步（不能用 API Key）\n\n"+
				"下面只展示方法与路径形状；生产环境请在已登录的 Web 控制台完成（会话 cookie 由浏览器携带）。\n\n"+
				"**创建单条连接**\n\n"+exampleBlock(createConn, baseURL)+"\n\n"+
				"**批量导入（≤50）**\n\n"+exampleBlock(batchImport, baseURL)+"\n\n"+
				"**同步**\n\n"+exampleBlock(syncConn, baseURL)+"\n\n"+
				"**已导入邮件列表（会话）**\n\n"+exampleBlock(listRemoteMsgs, baseURL)+"\n\n"+
				"#### B. API Key 自动化：按地址取信\n\n"+
				"**列账号池**\n\n"+exampleBlock(listAccounts, baseURL)+"\n\n"+
				"**实时取信**\n\n"+exampleBlock(listRemoteMail, baseURL)+"\n\n"+
				"**下一封远程未读**\n\n"+exampleBlock(nextRemoteMail, baseURL)+"\n\n"+
				"**已导入远程邮件详情**\n\n"+exampleBlock(getRemoteMail, baseURL)),
		"",
		scenarioSubsection("关键参数",
			joinOperationsParams(createConn, batchImport, syncConn, listRemoteMsgs, listAccounts, listRemoteMail, nextRemoteMail, getRemoteMail)),
		"",
		scenarioSubsection("常见失败与处理",
			"| 症状 | 可能原因 | 处置 |\n"+
				"| --- | --- | --- |\n"+
				"| 管理接口 401 | 用 API Key 调了会话端点 | 登录 Web 控制台，或带有效 `jovemail_session` |\n"+
				"| 400 批量超限 | 单批 > 50 | 拆批；禁止客户端静默截断 |\n"+
				"| 连接状态 `reauthorization_required` | refresh 被吊销 / 授权失效 | 在控制台重新授权或更新凭据（Outlook 可走凭据更新接口） |\n"+
				"| 连接状态 `degraded` | 瞬时网络或上游抖动 | 稍后重试同步；持续失败再查日志 |\n"+
				"| 取信 404 | 地址不属于当前拥有者或不存在 | 先 "+endpointRef(listAccounts)+" 确认号池 |\n"+
				"| 误用本地域端点读远程信 | 平面混用 | 改走 `/api/remote-mail*` |\n\n"+
				"远程错误对外只有脱敏短文案；状态码总表见第 8 章。"),
	)
}

// 第 6 章
func scenarioShareMailbox(cfg Config) string {
	baseURL := normalizedBaseURL(cfg.BaseURL)
	generate := operationByID("generateEmail")
	createShare := operationByID("createShareLink")
	getShared := operationByID("getSharedLink")
	listSharedMsgs := operationByID("listSharedMailboxMessages")
	getSharedMsg := operationByID("getSharedMailboxMessage")

	return scenarioSection(
		"6. 场景：把邮箱分享给同事",
		scenarioSubsection("适用情形",
			"需要把某个收件箱只读分享给同事或外部协作者，对方无需登录你的控制台。"),
		"",
		scenarioSubsection("前置条件",
			"- 分享**消费**端是公开接口：持有 token + key 即可，**不要**向公开分享端点发送 API Key。\n"+
				"- 两种创建路径：\n"+
				"  1. 用 Key 调用 "+endpointRef(generate)+" 并传入 `share=true`。须授权目标域名及 `generateEmail`、`generateShare` 两项操作。新建邮箱还须本人预确认域名邮箱协议。\n"+
				"  2. Web 会话调用 "+endpointRef(createShare)+" 管理型创建（也可用于远程连接资源，但那是另一平面）。\n"+
				"- 请检查 `data.share.access_url`。分享额度耗尽时，接口仍可返回邮箱但不创建分享链接。完整 token/key 只在创建时返回一次。"),
		"",
		scenarioSubsection("流程",
			"1. 生成邮箱并开启分享（自动化）或会话侧创建分享链接。\n"+
				"2. 把 `access_url`（常带 `#key=...` fragment）或 token+key 发给同事。\n"+
				"3. 同事调用 "+endpointRef(getShared)+"：不带 key 时看锁定元数据；带正确 key 后解锁。\n"+
				"4. 用 "+endpointRef(listSharedMsgs)+" / "+endpointRef(getSharedMsg)+" 只读浏览邮件。\n"+
				"5. key 错误 → 401；过期或撤销 → 410，需重新生成链接。"),
		"",
		scenarioSubsection("完整示例",
			"**1) API Key：生成邮箱并同时创建分享**\n\n"+exampleBlock(generate, baseURL)+"\n\n"+
				"响应中的 `data.share.url` / `data.share.access_url` 只展示一次完整访问信息；`access_url` 可能在 URL fragment 中带 `#key=...`。\n\n"+
				"**2)（可选）Web 会话：管理型创建分享链接**\n\n"+exampleBlock(createShare, baseURL)+"\n\n"+
				"**3) 公开读取分享元数据 / 解锁**\n\n"+exampleBlock(getShared, baseURL)+"\n\n"+
				"**4) 公开列出分享邮箱中的邮件**\n\n"+exampleBlock(listSharedMsgs, baseURL)+"\n\n"+
				"**5) 公开读取单封分享邮件**\n\n"+exampleBlock(getSharedMsg, baseURL)),
		"",
		scenarioSubsection("关键参数",
			joinOperationsParams(generate, createShare, getShared, listSharedMsgs, getSharedMsg)),
		"",
		scenarioSubsection("常见失败与处理",
			"| 症状 | 可能原因 | 处置 |\n"+
				"| --- | --- | --- |\n"+
				"| 401 on shared | key 错误或缺失 | 核对 query `key`；不要用 API Key 替代分享 key |\n"+
				"| 410 | 链接过期或已撤销 | 在控制台重新创建/轮换分享 |\n"+
				"| 404 | token 无效 | 确认复制完整 token |\n"+
				"| 会话创建 401 | 未登录却调了管理接口 | 使用 generate 的 `share=true`，或先登录控制台 |\n\n"+
				"状态码含义见第 8 章。"),
	)
}
