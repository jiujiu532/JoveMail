package apispec_test

import (
	"strings"
	"testing"

	"jovemail/internal/apispec"
)

func TestAutomationGuidePrerequisites(t *testing.T) {
	docs := apispec.Markdown(apispec.Config{})
	skill := apispec.SkillMarkdown(apispec.Config{})
	for name, intro := range map[string]string{
		"docs":  sectionBetween(docs, "## 1. 快速开始", "### 三步最短路径"),
		"skill": sectionBetween(skill, "## 基本规则", "## 私有域名流程"),
	} {
		// 提示应在执行步骤前，且同一条说明要把操作和对应条件说清楚。
		for _, rule := range [][]string{
			{"默认", "只读", "`listMailboxes`", "`listEmails`", "`getEmail`"},
			{"资源范围", "全部资源", "租约"},
			{"指定资源", "域名", "邮箱"},
			{"`availableDomains`", "`generateEmail`", "`nextEmail`", "已读"},
			{"`share=true`", "`generateEmail`", "`generateShare`"},
			{"403", "操作", "余额"},
			{"预确认", "域名邮箱", "库存", "仅限网页会话"},
			{"428", "预确认", "控制台", "`terms_version`"},
			{"最短期限", "409", "`purchaseDomainCatalog`", "POST /api/domain-catalog/purchase", "`ttl_hours`"},
			{"`has_email=false`", "计 1 次"},
		} {
			found := false
			for line := range strings.Lines(intro) {
				if containsGuideTerms(line, rule) {
					found = true
					break
				}
			}
			if !found {
				t.Errorf("%s missing prerequisite %q before workflow", name, rule)
			}
		}
	}
}

func TestAutomationGuideScenarioScopes(t *testing.T) {
	docs := apispec.Markdown(apispec.Config{})
	for chapter, terms := range map[string][]string{
		"## 3. 场景": {"availableDomains", "generateEmail", "nextEmail", "预确认", "计 1 次"},
		"## 4. 场景": {"generateEmail", "purchaseDomainCatalog", "clearEmails", "deleteMailbox", "预确认"},
		"## 5. 场景": {"listRemoteMail", "nextRemoteMail", "连接", "租约"},
		"## 6. 场景": {"generateEmail", "generateShare", "预确认", "data.share.access_url"},
	} {
		conditions := sectionBetween(chapterChunk(docs, chapter), "### 前置条件", "### 流程")
		if !containsGuideTerms(conditions, terms) {
			t.Errorf("%s prerequisites should cover %q, got %s", chapter, terms, conditions)
		}
	}
}

func containsGuideTerms(text string, terms []string) bool {
	for _, term := range terms {
		if !strings.Contains(text, term) {
			return false
		}
	}
	return true
}
