package remotesync

import (
	"context"
	"strings"
	"time"

	"jovemail/internal/models"
)

// Graph 的续页可能短于 top，优先使用服务端返回的同目录续页链接。
// 旧式按偏移返回的完整页也可继续，但重复记录或循环游标必须中止。
func (c *GraphClient) walkMessages(ctx context.Context, token string, q GraphListQuery, visit func([]graphMessage) (bool, error)) error {
	seen := make(map[string]bool)
	visited := make(map[string]bool)
	var next string
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		if next != "" {
			visited[next] = true
		}
		page, err := c.listMessagePage(ctx, token, q, next)
		if err != nil {
			return err
		}
		if len(page.Value) > q.Top || visited[page.NextLink] {
			return ErrIncompletePage
		}
		for _, m := range page.Value {
			if strings.TrimSpace(m.ID) == "" || seen[m.ID] {
				return ErrIncompletePage
			}
			seen[m.ID] = true
		}
		if len(page.Value) == 0 {
			if page.NextLink != "" {
				return ErrIncompletePage
			}
			return nil
		}
		stop, err := visit(page.Value)
		if stop || err != nil {
			return err
		}
		if page.NextLink == "" && (next != "" || len(page.Value) < q.Top || strings.TrimSpace(q.Q) != "") {
			return nil
		}
		next = page.NextLink
		q.Skip += len(page.Value)
	}
}

const maxLiveSkip = 1000

func (r *Runner) liveGraph(ctx context.Context, conn *models.RemoteConnection, refreshToken string, extra extraConfig, query LiveQuery) ([]LiveMessage, error) {
	client, token, err := r.graphAccess(ctx, conn, refreshToken, extra)
	if err != nil {
		return nil, err
	}
	folders := []string{query.Folder}
	if query.Folder == "all" {
		folders = []string{"inbox", "junk"}
	}
	// 每侧从头读到合并页尾。边界同秒时读完同一时间的记录后再用 ID 排序。
	// 自由文本搜索不保证按收件时间排序，需要在可验证的窗口内读完。
	want := query.Skip + query.Top
	merged := make([]LiveMessage, 0, want)
	for _, folder := range folders {
		q := GraphListQuery{Folder: folder, Q: query.Q, From: query.From, Subject: query.Subject, Top: min(want+1, 50)}
		var edge time.Time
		start := len(merged)
		scanned := 0
		err = client.walkMessages(ctx, token, q, func(rows []graphMessage) (bool, error) {
			for _, row := range rows {
				msg := liveFromGraph(row, folder)
				if len(merged)-start >= want && strings.TrimSpace(q.Q) == "" && !msg.ReceivedAt.IsZero() && msg.ReceivedAt.Before(edge) {
					return true, nil
				}
				scanned++
				if scanned > maxLiveSkip+50 {
					return false, ErrLivePageLimit
				}
				if query.lease != nil && !query.lease.ContainsReceipt(msg.ReceivedAt) {
					if !msg.ReceivedAt.IsZero() && msg.ReceivedAt.Before(query.lease.AssignedAt) && strings.TrimSpace(q.Q) == "" {
						return true, nil
					}
					continue
				}
				merged = append(merged, msg)
				if len(merged)-start == want {
					edge = msg.ReceivedAt
				}
			}
			return false, nil
		})
		if err != nil {
			return nil, err
		}
	}
	return livePage(merged, query), nil
}
