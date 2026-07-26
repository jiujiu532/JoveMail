// Package localday 提供统一的本地日历日计算，作为项目内唯一实现来源。
// 该包不 import 任何 jovemail 内部包，只依赖标准库 time，避免在
// internal/db、internal/http、internal/auth 三个互不相干的包之间引入
// 人为的依赖边。
package localday

import "time"

// StartOf 返回 t 所在本地日历日的午夜时刻（time.Local）。
// 无论 t 携带何种时区/偏移，都先换算成本地时间再取日期，
// 避免“本地日期 + 非本地午夜”的错位（历史 bug：用 t.Location() 而非 time.Local）。
func StartOf(t time.Time) time.Time {
	y, m, d := t.Local().Date()
	return time.Date(y, m, d, 0, 0, 0, 0, time.Local)
}

// Same 判断 a、b 是否落在同一个本地日历日。
func Same(a, b time.Time) bool {
	ay, am, ad := a.Local().Date()
	by, bm, bd := b.Local().Date()
	return ay == by && am == bm && ad == bd
}
