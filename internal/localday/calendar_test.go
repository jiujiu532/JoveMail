package localday

import (
	"errors"
	"testing"
	"time"
)

func TestParseTimezoneAcceptsCanonicalIANAAndRejectsAmbiguous(t *testing.T) {
	valid := []string{
		"Asia/Shanghai",
		"America/New_York",
		"Asia/Tokyo",
		"UTC",
		"America/Havana",
		"Europe/London",
		"America/Argentina/Buenos_Aires",
		"America/Port-au-Prince",
	}
	for _, name := range valid {
		cal, err := ParseTimezone(name)
		if err != nil {
			t.Fatalf("ParseTimezone(%q) unexpected error: %v", name, err)
		}
		if cal.Name() != name {
			t.Fatalf("ParseTimezone(%q).Name() = %q", name, cal.Name())
		}
		if cal.Location() == nil || cal.Location().String() != name {
			t.Fatalf("ParseTimezone(%q).Location() = %v", name, cal.Location())
		}
	}

	rejected := []string{
		"",
		"   ",
		" Asia/Shanghai",
		"Asia/Shanghai ",
		"Asia/Shanghai\n",
		"UTC\t",
		"Local",
		"local",
		"+08:00",
		"-05:00",
		"+0800",
		"UTC+8",
		"GMT",
		"GMT+8",
		"CST",
		"EST",
		"PST",
		"MST",
		"EST5EDT",
		"Etc/GMT-8",
		"Etc/UTC",
		"US/Eastern",
		"Canada/Eastern",
		"Brazil/East",
		"Mexico/General",
		"Chile/Continental",
		"Mars/Phobos",
		"Asia/Shanghai/Extra/Bad",
		"../Asia/Shanghai",
		"asia/shanghai",
	}
	for _, name := range rejected {
		cal, err := ParseTimezone(name)
		if !errors.Is(err, ErrInvalidTimezone) || cal != nil {
			t.Fatalf("ParseTimezone(%q) = (%v, %v), want ErrInvalidTimezone", name, cal, err)
		}
	}
}

func TestShanghaiBoundsUnderUTCHostProcess(t *testing.T) {
	origLocal := time.Local
	time.Local = time.UTC
	t.Cleanup(func() { time.Local = origLocal })

	shanghai := MustParseTimezone("Asia/Shanghai")
	tokyo := MustParseTimezone("Asia/Tokyo")

	// 北京时间 2026-03-31 23:59:59 (+08:00) == UTC 2026-03-31 15:59:59Z == 东京 2026-04-01 00:59:59 (+09:00)
	beforeMidnight := time.Date(2026, 3, 31, 15, 59, 59, 0, time.UTC)
	atMidnight := time.Date(2026, 3, 31, 16, 0, 0, 0, time.UTC)

	if got := shanghai.DayKey(beforeMidnight); got != "2026-03-31" {
		t.Fatalf("beforeMidnight DayKey = %q, want 2026-03-31", got)
	}
	if got := shanghai.MonthKey(beforeMidnight); got != "2026-03" {
		t.Fatalf("beforeMidnight MonthKey = %q, want 2026-03", got)
	}
	if got := shanghai.DayKey(atMidnight); got != "2026-04-01" {
		t.Fatalf("atMidnight DayKey = %q, want 2026-04-01", got)
	}
	if got := shanghai.MonthKey(atMidnight); got != "2026-04" {
		t.Fatalf("atMidnight MonthKey = %q, want 2026-04", got)
	}
	if shanghai.SameDay(beforeMidnight, atMidnight) || shanghai.SameMonth(beforeMidnight, atMidnight) {
		t.Fatal("expected midnight crossing to change both Shanghai day and month")
	}

	// 验证重置边界对应北京时间 00:00:00、UTC 16:00:00 与东京 01:00:00
	dayStart, nextDayStart := shanghai.DayBounds(beforeMidnight)
	if !nextDayStart.Equal(atMidnight) {
		t.Fatalf("nextDayStart = %v, want %v", nextDayStart, atMidnight)
	}
	if nextDayStart.Sub(dayStart) != 24*time.Hour {
		t.Fatalf("normal Shanghai day length = %v, want 24h", nextDayStart.Sub(dayStart))
	}
	if got := nextDayStart.In(tokyo.Location()).Format("2006-01-02 15:04:05"); got != "2026-04-01 01:00:00" {
		t.Fatalf("Tokyo rendering of Shanghai midnight = %q, want 2026-04-01 01:00:00", got)
	}

	monthStart, nextMonthStart := shanghai.MonthBounds(beforeMidnight)
	if !monthStart.Equal(time.Date(2026, 3, 1, 0, 0, 0, 0, shanghai.Location())) {
		t.Fatalf("monthStart = %v", monthStart)
	}
	if !nextMonthStart.Equal(atMidnight) {
		t.Fatalf("nextMonthStart = %v, want %v", nextMonthStart, atMidnight)
	}
}

func TestDSTDayBoundsAndNextDailyOccurrence(t *testing.T) {
	ny := MustParseTimezone("America/New_York")

	// 1. 纽约 2024-03-10 春跳日（02:00 -> 03:00，全日 23h）
	springNoon := time.Date(2024, 3, 10, 12, 0, 0, 0, ny.Location())
	sStart, sNext := ny.DayBounds(springNoon)
	if sNext.Sub(sStart) != 23*time.Hour {
		t.Fatalf("NY spring-forward day length = %v, want 23h", sNext.Sub(sStart))
	}
	if ny.DayKey(sStart) != "2024-03-10" || ny.DayKey(sNext) != "2024-03-11" {
		t.Fatalf("NY spring day keys = %s .. %s", ny.DayKey(sStart), ny.DayKey(sNext))
	}
	// 请求 02:30（落在春跳空洞），应落到跳变后首个有效瞬间 03:00 EDT
	springBefore := time.Date(2024, 3, 10, 1, 0, 0, 0, ny.Location())
	springOcc := ny.NextDailyOccurrence(springBefore, 2, 30)
	if springOcc.Format("2006-01-02 15:04 -0700") != "2024-03-10 03:00 -0400" {
		t.Fatalf("NY spring 02:30 occurrence = %s, want 2024-03-10 03:00 -0400", springOcc.Format("2006-01-02 15:04 -0700"))
	}

	// 2. 纽约 2024-11-03 秋拨日（02:00 -> 01:00，全日 25h）
	fallNoon := time.Date(2024, 11, 3, 12, 0, 0, 0, ny.Location())
	fStart, fNext := ny.DayBounds(fallNoon)
	if fNext.Sub(fStart) != 25*time.Hour {
		t.Fatalf("NY fall-back day length = %v, want 25h", fNext.Sub(fStart))
	}
	// 01:30 在秋拨日出现两次：第一次 01:30 -0400 (EDT)，第二次 01:30 -0500 (EST)
	fallBefore := time.Date(2024, 11, 3, 0, 30, 0, 0, ny.Location())
	firstOcc := ny.NextDailyOccurrence(fallBefore, 1, 30)
	if firstOcc.Format("2006-01-02 15:04 -0700") != "2024-11-03 01:30 -0400" {
		t.Fatalf("NY fall first 01:30 = %s, want 2024-11-03 01:30 -0400", firstOcc.Format("2006-01-02 15:04 -0700"))
	}
	// 首次执行完再求下次触发：必须跳过第二次重复本地 01:30 EST，直接跳到次日 2024-11-04 01:30 -0500
	afterFirst := ny.NextDailyOccurrence(firstOcc, 1, 30)
	if afterFirst.Format("2006-01-02 15:04 -0700") != "2024-11-04 01:30 -0500" {
		t.Fatalf("NY fall next occurrence after first 01:30 = %s, want 2024-11-04 01:30 -0500", afterFirst.Format("2006-01-02 15:04 -0700"))
	}

	// 3. 哈瓦那 America/Havana 午夜春跳日（2024-03-10 00:00 -> 01:00）与秋拨日（2024-11-03 01:00 -> 00:00）
	havana := MustParseTimezone("America/Havana")
	hSpringSample := time.Date(2024, 3, 10, 12, 0, 0, 0, havana.Location())
	hsStart, hsNext := havana.DayBounds(hSpringSample)
	if havana.DayKey(hsStart) != "2024-03-10" {
		t.Fatalf("Havana spring start DayKey = %q, want 2024-03-10 (start=%v)", havana.DayKey(hsStart), hsStart)
	}
	if hsStart.Format("2006-01-02 15:04:05 -0700") != "2024-03-10 01:00:00 -0400" {
		t.Fatalf("Havana spring start = %s, want 2024-03-10 01:00:00 -0400", hsStart.Format("2006-01-02 15:04:05 -0700"))
	}
	if havana.DayKey(hsStart.Add(-time.Nanosecond)) != "2024-03-09" {
		t.Fatalf("Havana spring start - 1ns DayKey = %q, want 2024-03-09", havana.DayKey(hsStart.Add(-time.Nanosecond)))
	}
	if hsNext.Sub(hsStart) != 23*time.Hour {
		t.Fatalf("Havana spring day length = %v, want 23h", hsNext.Sub(hsStart))
	}
	if hsStart.After(hSpringSample) || !hSpringSample.Before(hsNext) {
		t.Fatalf("Havana spring sample %v not inside [%v, %v)", hSpringSample, hsStart, hsNext)
	}
	parsedHavana, err := havana.ParseDay("2024-03-10")
	if err != nil || !parsedHavana.Equal(hsStart) {
		t.Fatalf("Havana ParseDay(2024-03-10) = (%v, %v), want %v", parsedHavana, err, hsStart)
	}

	hFallSample := time.Date(2024, 11, 3, 12, 0, 0, 0, havana.Location())
	hfStart, hfNext := havana.DayBounds(hFallSample)
	if hfStart.Format("2006-01-02 15:04:05 -0700") != "2024-11-03 00:00:00 -0400" {
		t.Fatalf("Havana fall start = %s, want 2024-11-03 00:00:00 -0400", hfStart.Format("2006-01-02 15:04:05 -0700"))
	}
	if hfNext.Sub(hfStart) != 25*time.Hour {
		t.Fatalf("Havana fall day length = %v, want 25h", hfNext.Sub(hfStart))
	}
}

func TestSuggestHostTimezoneNeverGuesses(t *testing.T) {
	t.Setenv("TZ", "Asia/Shanghai")
	name, reliable := SuggestHostTimezone()
	if !reliable || name != "Asia/Shanghai" {
		t.Fatalf("TZ=Asia/Shanghai -> (%q, %v), want (Asia/Shanghai, true)", name, reliable)
	}

	for _, badTZ := range []string{"Local", "+08:00", "CST", "Etc/GMT-8", "Mars/Phobos"} {
		t.Setenv("TZ", badTZ)
		name, reliable := SuggestHostTimezone()
		if reliable || name != "" {
			t.Fatalf("TZ=%q -> (%q, %v), want (\"\", false)", badTZ, name, reliable)
		}
	}

	t.Setenv("TZ", "")
	origLocal := time.Local
	time.Local = time.FixedZone("Local", 8*3600)
	t.Cleanup(func() { time.Local = origLocal })
	if name, reliable := SuggestHostTimezone(); reliable || name != "" {
		t.Fatalf("ambiguous Local -> (%q, %v), want (\"\", false)", name, reliable)
	}
}

func TestFixedClockAndAddCalendarDays(t *testing.T) {
	ny := MustParseTimezone("America/New_York")
	base := time.Date(2024, 3, 1, 10, 0, 0, 0, time.UTC) // 纽约 05:00 -05:00
	clock := NewFixedClock(base)
	if !clock.Now().Equal(base) {
		t.Fatalf("clock.Now() = %v, want %v", clock.Now(), base)
	}
	clock.Advance(2 * time.Hour)
	if !clock.Now().Equal(base.Add(2 * time.Hour)) {
		t.Fatalf("clock.Advance failed: %v", clock.Now())
	}

	// 跨过纽约春跳（2024-03-10），自然日历 +30 天仍保持纽约本地 05:00（进入夏令时 -04:00，绝对时长 29天23小时）
	extended := ny.AddCalendarDays(base, 30)
	if extended.Format("2006-01-02 15:04 -0700") != "2024-03-31 05:00 -0400" {
		t.Fatalf("AddCalendarDays across spring DST = %s", extended.Format("2006-01-02 15:04 -0700"))
	}
}
