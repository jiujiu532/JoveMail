package localday

import "testing"
import "time"

// TestStartOfUsesLocalMidnightForNonLocalInput 复刻 internal/db/db_test.go 里
// TestStartOfLocalDayUsesLocalMidnightForNonLocalInput 的构造思路：显式固定一个非本地
// 时区的输入，断言 StartOf 用 time.Local 造午夜，而不是用输入自身的 t.Location()。
func TestStartOfUsesLocalMidnightForNonLocalInput(t *testing.T) {
	source := time.FixedZone("UTC-5", -5*60*60)
	input := time.Date(2026, 7, 21, 20, 0, 0, 0, source)
	local := input.Local()
	y, m, d := local.Date()
	want := time.Date(y, m, d, 0, 0, 0, 0, time.Local)
	// 旧写法（bug）会用 t.Location() 造午夜；用 wrongLegacy 防止 fixture 退化成恒真断言。
	wrongLegacy := time.Date(y, m, d, 0, 0, 0, 0, source)
	if wrongLegacy.Equal(want) {
		t.Fatalf("fixture must distinguish local midnight from source-zone midnight; local=%v source=%v", want, wrongLegacy)
	}

	got := StartOf(input)
	if !got.Equal(want) {
		t.Fatalf("StartOf(%v) = %v, want %v", input, got, want)
	}
	if got.Location() != time.Local {
		t.Fatalf("StartOf location = %v, want Local", got.Location())
	}
}

// TestSameAcrossLocalMidnight 验证 Same 在同一本地日内为真、跨本地日为假。
func TestSameAcrossLocalMidnight(t *testing.T) {
	orig := time.Local
	defer func() { time.Local = orig }()

	// 用一个足够大的固定偏移量伪造本地时区，构造跨越本地日边界的一对时刻。
	time.Local = time.FixedZone("test-local", 8*3600)

	sameDayA := time.Date(2026, 7, 26, 10, 0, 0, 0, time.UTC)
	sameDayB := time.Date(2026, 7, 26, 12, 0, 0, 0, time.UTC)
	if !Same(sameDayA, sameDayB) {
		t.Fatalf("expected Same to be true for timestamps within the same local day")
	}

	// UTC 23:30 与 UTC+8 下的下一日 00:xx，在伪造的本地时区里跨了本地日。
	crossDayA := time.Date(2026, 7, 26, 15, 30, 0, 0, time.UTC) // local: 07-26 23:30
	crossDayB := time.Date(2026, 7, 26, 16, 30, 0, 0, time.UTC) // local: 07-27 00:30
	if Same(crossDayA, crossDayB) {
		t.Fatalf("expected Same to be false across a local day boundary")
	}
}
