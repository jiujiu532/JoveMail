package scheduler

import (
	"context"
	"log/slog"
	"time"

	"jovemail/internal/localday"
	"jovemail/internal/models"
)

type TaskFunc func(context.Context)

// DailyTaskFunc 是可返回错误的日历周期作业执行函数，返回非空错误或 ctx 取消时均记录为 failed。
type DailyTaskFunc func(context.Context) error

// DailyClaimFunc 为按站点业务日历周期调度的作业提供幂等领取钩子：
//   - periodKey 为站点业务日键（YYYY-MM-DD）或对应周期键；
//   - 返回 claimed=false 表示该周期已由当前实例或其他实例领取执行，应跳过避免重复结算；
//   - finish 在任务完成（成功或 panic/失败）后回调，记录终态。
type DailyClaimFunc func(ctx context.Context, periodKey string, now time.Time) (finish func(status string), claimed bool, err error)

type Task struct {
	Name       string
	Interval   time.Duration
	RunOnStart bool
	Fn         TaskFunc
}

type Runner struct {
	tasks []Task
}

func New() *Runner {
	return &Runner{}
}

func (r *Runner) Every(name string, interval time.Duration, runOnStart bool, fn TaskFunc) {
	if r == nil || interval <= 0 || fn == nil {
		return
	}
	r.tasks = append(r.tasks, Task{
		Name:       name,
		Interval:   interval,
		RunOnStart: runOnStart,
		Fn:         fn,
	})
}

func (r *Runner) Start(ctx context.Context) {
	if r == nil {
		return
	}
	for _, task := range r.tasks {
		task := task
		go runTaskLoop(ctx, task)
	}
}

func Every(ctx context.Context, name string, interval time.Duration, runOnStart bool, fn TaskFunc) {
	runTaskLoop(ctx, Task{Name: name, Interval: interval, RunOnStart: runOnStart, Fn: fn})
}

// DailyAt 保留向后兼容签名，内部转发到按日历调度的 DailyAtWithCalendar。
// 生产代码应优先调用 DailyAtWithCalendar 并显式传入站点业务日历与周期领取回调。
func DailyAt(ctx context.Context, name string, hour int, minute int, runOnStart bool, fn TaskFunc) {
	DailyAtWithCalendar(ctx, name, localday.SystemLocal(), localday.RealClock{}, hour, minute, runOnStart, nil, fn)
}

// DailyAtWithCalendar 按站点业务日历与可控时钟每日在 hour:minute 触发作业。
func DailyAtWithCalendar(
	ctx context.Context,
	name string,
	cal *localday.Calendar,
	clock localday.Clock,
	hour int,
	minute int,
	runOnStart bool,
	claimFn DailyClaimFunc,
	fn TaskFunc,
) {
	if fn == nil {
		return
	}
	DailyAtWithCalendarErr(ctx, name, cal, clock, hour, minute, runOnStart, claimFn, func(taskCtx context.Context) error {
		fn(taskCtx)
		return taskCtx.Err()
	})
}

// DailyAtWithCalendarErr 按站点业务日历与可控时钟每日在 hour:minute 触发可返回错误的周期作业：
//   - 通过 cal.NextDailyOccurrence 计算下一次合法触发时刻，DST 23h/25h 日不漂移、不在秋拨重复小时连发；
//   - 每轮触发后推进单调锚点 anchor，防范定时器早醒或 NTP 回拨造成同一触发点紧循环连发；
//   - 若提供 claimFn，按站点自然日键 periodKey 原子领取执行权，防止多实例或重复本地小时重复执行。
func DailyAtWithCalendarErr(
	ctx context.Context,
	name string,
	cal *localday.Calendar,
	clock localday.Clock,
	hour int,
	minute int,
	runOnStart bool,
	claimFn DailyClaimFunc,
	fn DailyTaskFunc,
) {
	if cal == nil || fn == nil || hour < 0 || hour > 23 || minute < 0 || minute > 59 {
		return
	}
	if clock == nil {
		clock = localday.RealClock{}
	}
	if runOnStart {
		now := clock.Now()
		RunDailyTriggerErr(ctx, name, cal.DayKey(now), now, claimFn, fn)
	}
	var anchor time.Time
	for {
		now := clock.Now()
		base := now
		if !anchor.IsZero() && base.Before(anchor) {
			base = anchor
		}
		next := cal.NextDailyOccurrence(base, hour, minute)
		wait := next.Sub(now)
		if wait < 0 {
			wait = 0
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
			firedAt := clock.Now()
			anchor = next
			// 以计划触发时刻对应的站点自然日键领取，避免刚好跨日或秋拨重小时导致漏领/重领。
			RunDailyTriggerErr(ctx, name, cal.DayKey(next), firedAt, claimFn, fn)
		}
	}
}

// RunDailyTrigger 执行一次带周期幂等领取与 panic 保护的日历作业触发，便于单测确定性演练。
func RunDailyTrigger(
	ctx context.Context,
	name string,
	periodKey string,
	now time.Time,
	claimFn DailyClaimFunc,
	fn TaskFunc,
) bool {
	if fn == nil {
		return false
	}
	return RunDailyTriggerErr(ctx, name, periodKey, now, claimFn, func(taskCtx context.Context) error {
		fn(taskCtx)
		return taskCtx.Err()
	})
}

// RunDailyTriggerErr 执行一次可返回错误的日历周期作业：
// 当任务 panic、返回非空错误或 ctx 已被取消（优雅停机）时，均向 finish 回写 failed 以便后续重领恢复。
func RunDailyTriggerErr(
	ctx context.Context,
	name string,
	periodKey string,
	now time.Time,
	claimFn DailyClaimFunc,
	fn DailyTaskFunc,
) bool {
	if fn == nil {
		return false
	}
	var finish func(status string)
	if claimFn != nil {
		var claimed bool
		var err error
		finish, claimed, err = claimFn(ctx, periodKey, now)
		if err != nil {
			slog.Warn("scheduled calendar task claim failed", "task", name, "period_key", periodKey, "error", err)
			return false
		}
		if !claimed {
			return false
		}
	}
	failed := false
	func() {
		defer func() {
			if recovered := recover(); recovered != nil {
				failed = true
				slog.Error("scheduled task panicked", "task", name, "panic", recovered)
			}
		}()
		if err := fn(ctx); err != nil {
			failed = true
			slog.Warn("scheduled calendar task failed", "task", name, "period_key", periodKey, "error", err)
		}
		if ctx != nil && ctx.Err() != nil {
			failed = true
		}
	}()
	if finish != nil {
		if failed {
			finish(models.CalendarJobStatusFailed)
		} else {
			finish(models.CalendarJobStatusSucceeded)
		}
	}
	return true
}

func runTaskLoop(ctx context.Context, task Task) {
	if task.Interval <= 0 || task.Fn == nil {
		return
	}
	if task.RunOnStart {
		runOnce(ctx, task)
	}
	ticker := time.NewTicker(task.Interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			runOnce(ctx, task)
		}
	}
}

func runOnce(ctx context.Context, task Task) {
	defer func() {
		if recovered := recover(); recovered != nil {
			slog.Error("scheduled task panicked", "task", task.Name, "panic", recovered)
		}
	}()
	task.Fn(ctx)
}
