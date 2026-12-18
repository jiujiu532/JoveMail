package batchreview

import (
	"errors"
	"testing"
	"time"

	"gorm.io/gorm"
	"jovemail/internal/models"
)

func singleRound(t *testing.T, mode, expected string) (Service, time.Time, models.Mailbox, uint) {
	t.Helper()
	s, now, b := fixture(t)
	id, err := s.Create(b.OwnerID, CreateInput{Name: "shipments", Mode: mode, DurationMinutes: 1, Targets: []TargetInput{{Email: b.Email, Expected: expected}}}, now)
	must(t, err)
	must(t, s.Start(b.OwnerID, id, StartInput{}, now))
	return s, now, b, id
}

func checkedTarget(t *testing.T, s Service, b models.Mailbox, id uint, at time.Time) TargetDTO {
	t.Helper()
	must(t, s.Refresh(b.OwnerID, id, at))
	d, err := s.Detail(b.OwnerID, id, at, false)
	must(t, err)
	return d.Targets[0]
}

func TestPreciseParcelAttribution(t *testing.T) {
	for _, tc := range []struct{ name, subject, text, want string }{
		{"previous", "发货通知", "本次包裹：P-01", "missed"},
		{"unspecified", "发货通知", "商品已发出", "review"},
		{"related", "发货通知", "本次包裹：P-01\n相关包裹：P-02", "review"},
		{"inline", "发货通知", "本次包裹 P-01，相关包裹 P-02", "review"},
		{"similar", "发货通知", "本次包裹：P-020", "missed"},
		{"current", "发货通知", "本次包裹：P-02", "confirmed"},
		{"quoted", "发货通知", "> 本次包裹：P-02", "review"},
		{"history", "发货通知", "历史记录：\r\n本次包裹：P-02", "review"},
		{"history-subject", "历史包裹摘要", "本次包裹：P-02", "review"},
		{"forwarded", "Re: parcel P-02", "-----Original Message-----\n本次包裹：P-02", "review"},
		{"multiple", "发货通知", "本次包裹：P-02\n本次包裹：P-01", "review"},
		{"subject-conflict", "parcel P-02", "本次包裹：P-01", "review"},
		{"conflict-comma", "Parcel P-02", "Current parcel: P-01, dispatched", "review"},
		{"conflict-parentheses", "Parcel P-02", "Current parcel: P-01 (delivered)", "review"},
		{"inline-order-conflict", "Parcel P-02", "Order: A-17, Current parcel: P-01, dispatched", "review"},
		{"inline-short-label", "Parcel P-02", "Order: A-17, Parcel P-01, dispatched", "review"},
		{"ordinary-mention", "Parcel P-02", "Your parcel is on its way", "confirmed"},
		{"bullet-conflict", "Parcel P-02", "- Current parcel: P-01 (delivered)", "review"},
		{"inline-subject-conflict", "Current parcel: P-01 (delivered)", "本次包裹：P-02", "review"},
		{"inline-chinese-conflict", "订单：A-17，本次包裹：P-01，已发出", "Current parcel: P-02", "review"},
		{"current-english", "Shipment", "Current parcel: P-02", "confirmed"},
		{"subject-only", "parcel P-02", "商品已发出", "confirmed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, now, b, id := singleRound(t, "precise", "P-02")
			deliver(t, s, b, now.Add(time.Second), "notice", tc.subject)
			must(t, s.DB.Model(&models.Message{}).Where("id = ?", "notice").Update("text_content", "订单：A-17\n"+tc.text).Error)
			if v := checkedTarget(t, s, b, id, now.Add(time.Minute)); v.Status != tc.want {
				t.Fatalf("want %s, got %s", tc.want, v.Status)
			}
		})
	}
}

func TestPreciseParcelIdentifierIsNotAField(t *testing.T) {
	s, now, b, id := singleRound(t, "precise", "parcel-52")
	deliver(t, s, b, now, "notice", "parcel-52")
	if v := checkedTarget(t, s, b, id, now.Add(time.Second)); v.Status != "confirmed" {
		t.Fatalf("exact identifier: %+v", v)
	}
}

func TestCorrectionRejectsKnownDifferentParcel(t *testing.T) {
	s, now, b, id := singleRound(t, "precise", "P-02")
	deliver(t, s, b, now.Add(time.Second), "other", "发货通知")
	must(t, s.DB.Model(&models.Message{}).Where("id = ?", "other").Update("text_content", "本次包裹：P-01").Error)
	deliver(t, s, b, now.Add(2*time.Second), "unclear", "发货通知")
	at := now.Add(time.Minute)
	v := checkedTarget(t, s, b, id, at)
	candidates, err := s.Candidates(b.OwnerID, id, v.ID, at)
	must(t, err)
	if len(candidates) != 1 || candidates[0].ID != "unclear" {
		t.Errorf("expected only the ambiguous candidate, got %v", candidates)
	}
	input := CorrectionInput{TargetID: v.ID, Revision: v.Revision, MessageID: "other", Reason: "核实归属"}
	if err := s.Correct(b.OwnerID, id, input, at); !errors.Is(err, ErrInvalid) {
		t.Fatalf("accepted conflicting parcel: %v", err)
	}
	input.MessageID = "unclear"
	must(t, s.Correct(b.OwnerID, id, input, at))
}

func TestPreciseConfirmationRequiresCoverage(t *testing.T) {
	for _, tc := range []struct{ name, want string }{
		{"second-match", "review"}, {"different-parcel", "confirmed"},
		{"still-processing", "incomplete"}, {"missing-message", "incomplete"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, now, b, id := singleRound(t, "precise", "P-02")
			deliver(t, s, b, now, "first", "Parcel P-02")
			at := now.Add(time.Second).In(time.FixedZone("west", -7*3600))
			item := models.InboundSpoolItem{MessageID: "second", OwnerID: &b.OwnerID, MailboxID: &b.ID, Recipient: b.Email, Status: models.SpoolStatusProcessing, CreatedAt: at}
			must(t, s.DB.Create(&models.DeliveryEvidence{OwnerID: b.OwnerID, MailboxID: b.ID, MessageID: item.MessageID, AcceptedAt: at}).Error)
			if tc.name != "missing-message" {
				must(t, s.DB.Create(&item).Error)
			}
			if v := checkedTarget(t, s, b, id, now.Add(2*time.Second)); v.Status != "waiting" || v.MessageAvailable {
				t.Fatalf("premature confirmation: %+v", v)
			}
			v := checkedTarget(t, s, b, id, now.Add(time.Minute))
			if tc.name != "missing-message" && (v.Status != "waiting" || v.Problem != "processing") {
				t.Fatalf("not checking pending arrival: %+v", v)
			}
			if tc.name == "second-match" || tc.name == "different-parcel" {
				subject := "Parcel P-02"
				if tc.name == "different-parcel" {
					subject = "Parcel P-01"
				}
				deliver(t, s, b, at, item.MessageID, subject)
				must(t, s.DB.Model(&item).Update("status", models.SpoolStatusCompleted).Error)
			}
			v = checkedTarget(t, s, b, id, now.Add(65*time.Second))
			if tc.name == "still-processing" {
				v = checkedTarget(t, s, b, id, now.Add(2*time.Minute))
			}
			if v.Status != tc.want || v.OriginalStatus != tc.want || v.MessageAvailable != (tc.want == "confirmed") {
				t.Fatalf("want %s, got %+v", tc.want, v)
			}
		})
	}
}

func activePrecisePair(t *testing.T) (Service, time.Time, models.Mailbox, models.Mailbox, uint, TargetDTO) {
	t.Helper()
	s, now, a := fixture(t)
	b := models.Mailbox{OwnerID: a.OwnerID, DomainID: a.DomainID, Email: "bb@example.test", LocalPart: "bb", Host: a.Host}
	must(t, s.DB.Create(&b).Error)
	id, err := s.Create(a.OwnerID, CreateInput{Name: "active", Mode: "precise", DurationMinutes: 1, Targets: []TargetInput{{a.Email, "P-02"}, {b.Email, "P-03"}}}, now)
	must(t, err)
	must(t, s.Start(a.OwnerID, id, StartInput{}, now))
	deliver(t, s, a, now, "first", "Parcel P-02")
	v := checkedTarget(t, s, a, id, now.Add(time.Second))
	if v.Status != "confirmed" || v.OriginalStatus != "" || !v.MessageAvailable {
		t.Fatalf("first confirmation: %+v", v)
	}
	return s, now, a, b, id, v
}

func TestActivePreciseRoundRechecksConfirmed(t *testing.T) {
	for _, scenario := range []string{"second-match", "original-expired", "expired-and-second-match", "stop"} {
		t.Run(scenario, func(t *testing.T) {
			s, now, a, _, id, v := activePrecisePair(t)
			want := "confirmed"
			if scenario == "original-expired" || scenario == "expired-and-second-match" {
				must(t, s.DB.Model(&models.Message{}).Where("id = ?", "first").Update("expires_at", now.Add(2*time.Second)).Error)
			}
			if scenario != "original-expired" {
				deliver(t, s, a, now.Add(2*time.Second), "second", "Parcel P-02")
				if scenario == "stop" {
					must(t, s.Stop(a.OwnerID, id, *v.RoundID, now.Add(3*time.Second)))
				} else {
					want = "review"
				}
			}
			v = checkedTarget(t, s, a, id, now.Add(time.Minute))
			if v.Status != want || v.OriginalStatus != want || v.MessageAvailable != (scenario == "stop") {
				t.Fatalf("want %s, got %+v", want, v)
			}
		})
	}
}

func TestConfirmedTargetWithPendingDelivery(t *testing.T) {
	for _, tc := range []struct {
		name, want string
		expire     bool
	}{
		{"stop", "confirmed", false},
		{"stop-during-check", "confirmed", true},
		{"unrelated-before-deadline", "confirmed", false},
		{"unrelated", "confirmed", true},
		{"independent-match", "review", true},
		{"timeout", "incomplete", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, now, a, b, id, v := activePrecisePair(t)
			item := models.InboundSpoolItem{MessageID: "second", OwnerID: &a.OwnerID, MailboxID: &a.ID, Recipient: a.Email, Status: models.SpoolStatusProcessing, CreatedAt: now.Add(2 * time.Second)}
			must(t, s.DB.Create(&item).Error)
			must(t, s.DB.Create(&models.DeliveryEvidence{OwnerID: a.OwnerID, MailboxID: a.ID, MessageID: item.MessageID, AcceptedAt: item.CreatedAt}).Error)
			must(t, s.Refresh(a.OwnerID, id, now.Add(3*time.Second)))
			if tc.expire {
				must(t, s.DB.Model(&models.Message{}).Where("id = ?", "first").Update("expires_at", now.Add(4*time.Second)).Error)
			}
			at := now.Add(5 * time.Second)
			if tc.name == "stop" {
				must(t, s.Stop(a.OwnerID, id, *v.RoundID, at))
			} else {
				// B 也确认后，A 的第二封在途信仍须阻止收轮。重建服务模拟两次扫描间重启。
				deliver(t, s, b, at, "other", "Parcel P-03")
				s = Service{DB: s.DB, Grace: s.Grace}
				checkActive := func(when time.Time, status string) {
					t.Helper()
					must(t, s.Refresh(a.OwnerID, id, when))
					d, err := s.Detail(a.OwnerID, id, when, false)
					must(t, err)
					if d.Status != status || d.Rounds[0].Status != status || d.Targets[0].OriginalStatus != "" || d.Confirmed != 2 {
						t.Fatalf("expected two confirmations in %s round: %+v", status, d)
					}
				}
				checkActive(at, "running")
				if tc.name == "unrelated-before-deadline" {
					at = now.Add(10 * time.Second)
				} else {
					checkActive(now.Add(time.Minute), "checking")
					at = now.Add(70 * time.Second)
				}
				switch tc.name {
				case "stop-during-check":
					must(t, s.Stop(a.OwnerID, id, *v.RoundID, at))
				case "timeout":
					at = now.Add(2 * time.Minute)
				default:
					subject := "Parcel P-01"
					if tc.name == "independent-match" {
						subject = "Parcel P-02"
					}
					deliver(t, s, a, item.CreatedAt, item.MessageID, subject)
					must(t, s.DB.Model(&item).Update("status", models.SpoolStatusCompleted).Error)
				}
			}
			must(t, s.Refresh(a.OwnerID, id, at))
			for _, delegated := range []bool{false, true} {
				d, err := s.Detail(a.OwnerID, id, at, delegated)
				must(t, err)
				got := d.Targets[0]
				if got.Status != tc.want || got.OriginalStatus != tc.want || got.MessageAvailable != (tc.want == "confirmed" && !tc.expire) {
					t.Fatalf("want %s, got %+v", tc.want, got)
				}
				if tc.name == "stop" && (d.Status != "stopped" || d.Targets[1].Status != "stopped" || d.Confirmed != 1 || d.Rounds[0].Confirmed != 1) {
					t.Fatalf("stop changed prior confirmation: %+v", d)
				}
			}
			var saved models.BatchTarget
			must(t, s.DB.First(&saved, v.ID).Error)
			if tc.want == "confirmed" && (saved.MessageID != "first" || saved.Problem != "") {
				t.Fatalf("lost original evidence: %+v", saved)
			}
		})
	}
}

func TestSpoolFinishesDuringDeadlineScan(t *testing.T) {
	s, now, b, id := singleRound(t, "quick", "")
	item := models.InboundSpoolItem{MessageID: "racing", OwnerID: &b.OwnerID, MailboxID: &b.ID, Recipient: b.Email, Status: models.SpoolStatusProcessing, CreatedAt: now.Add(time.Second)}
	must(t, s.DB.Create(&item).Error)
	// 精确模拟消息页刚读完、处理器就提交的次序，不依赖调度或休眠。
	completed := false
	must(t, s.DB.Callback().Query().After("gorm:query").Register("test:complete_spool", func(q *gorm.DB) {
		if _, page := q.Statement.Dest.(*[]models.Message); !page || completed || q.DryRun {
			return
		}
		completed = true
		deliver(t, s, b, item.CreatedAt, item.MessageID, "delivered")
		must(t, s.DB.Model(&item).Update("status", models.SpoolStatusCompleted).Error)
	}))
	v := checkedTarget(t, s, b, id, now.Add(time.Minute))
	if !completed || v.Status != "waiting" || v.Problem != "processing" {
		t.Fatalf("delivery completed=%t, first scan=%s/%s", completed, v.Status, v.Problem)
	}
	if v := checkedTarget(t, s, b, id, now.Add(70*time.Second)); v.Status != "confirmed" {
		t.Fatalf("second scan=%s", v.Status)
	}
}

func TestSpoolWindowIsHalfOpen(t *testing.T) {
	for _, tc := range []struct {
		name  string
		delta time.Duration
		want  string
	}{
		{"before-start", -time.Nanosecond, "missed"},
		{"at-start", 0, "waiting"},
		{"just-before-end", time.Minute - time.Nanosecond, "waiting"},
		{"at-end", time.Minute, "missed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, now, b, id := singleRound(t, "quick", "")
			when := now.Add(tc.delta).In(time.FixedZone("east", 8*3600))
			must(t, s.DB.Create(&models.InboundSpoolItem{OwnerID: &b.OwnerID, MailboxID: &b.ID, Recipient: b.Email, Status: models.SpoolStatusPending, CreatedAt: when}).Error)
			if v := checkedTarget(t, s, b, id, now.Add(time.Minute)); v.Status != tc.want {
				t.Fatalf("want %s, got %s", tc.want, v.Status)
			}
		})
	}
}

func TestRetainedDeliveryEvidence(t *testing.T) {
	for _, tc := range []struct{ name, want string }{
		{"removed", "incomplete"}, {"replayed", "review"}, {"other-box", "confirmed"},
		{"empty-fingerprints", "confirmed"}, {"past-retention", "incomplete"}, {"same-round", "confirmed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, now, b, id := singleRound(t, "precise", "P-02")
			at := now.Add(time.Minute)
			if tc.name == "past-retention" {
				from := now.Add(-models.DeliveryEvidenceRetention)
				must(t, s.DB.Model(&models.BatchTarget{}).Where("task_id = ?", id).Update("evidence_from", from).Error)
			} else {
				add := func(key string, box models.Mailbox, when time.Time) {
					deliver(t, s, box, when, key, "P-02")
					var m models.Message
					must(t, s.DB.First(&m, "id = ?", key).Error)
					if tc.name != "empty-fingerprints" {
						m.HeadersJSON = `{"Message-Id":["<parcel@example.test>"]}`
						must(t, s.DB.Model(&m).Update("headers_json", m.HeadersJSON).Error)
					}
					must(t, models.RecordDeliveryEvidence(s.DB, m))
				}
				old := b
				when := now.Add(-time.Second)
				if tc.name == "other-box" {
					old = models.Mailbox{OwnerID: b.OwnerID, DomainID: b.DomainID, Email: "extra@example.test", LocalPart: "extra", Host: b.Host}
					must(t, s.DB.Create(&old).Error)
				}
				if tc.name == "removed" || tc.name == "same-round" {
					when = now
				}
				add("original", old, when)
				if tc.name != "same-round" {
					must(t, s.DB.Unscoped().Delete(&models.Message{}, "id = ?", "original").Error)
				}
				if tc.name != "removed" {
					add("second", b, now.Add(time.Second))
				}
			}
			if v := checkedTarget(t, s, b, id, at); v.Status != tc.want {
				t.Fatalf("want %s, got %s", tc.want, v.Status)
			}
		})
	}
}

func TestPreciseCandidateDoesNotBlockLaterEvidence(t *testing.T) {
	s, now, b, id := singleRound(t, "precise", "P-02")
	deliver(t, s, b, now, "a", "历史包裹 P-02")
	if v := checkedTarget(t, s, b, id, now); v.Status != "waiting" {
		t.Fatalf("history confirmed early: %s", v.Status)
	}
	deliver(t, s, b, now.Add(time.Second), "b", "parcel P-02")
	if v := checkedTarget(t, s, b, id, now.Add(time.Second)); v.Status != "confirmed" {
		t.Fatalf("later evidence ignored: %s", v.Status)
	}
}

func TestReplayUsesStoredFingerprintAndAbsoluteArrival(t *testing.T) {
	s, now, b, id := singleRound(t, "precise", "P-02")
	deliver(t, s, b, now, "retry", "P-02")
	for _, item := range []models.DeliveryEvidence{
		{OwnerID: b.OwnerID, MailboxID: b.ID, MessageID: "removed", Fingerprint: "same-event", AcceptedAt: now.Add(-time.Nanosecond).In(time.FixedZone("east", 8*3600))},
		{OwnerID: b.OwnerID, MailboxID: b.ID, MessageID: "retry", Fingerprint: "same-event", AcceptedAt: now},
	} {
		must(t, s.DB.Create(&item).Error)
	}
	if v := checkedTarget(t, s, b, id, now.Add(time.Minute)); v.Status != "review" {
		t.Fatalf("replay confirmed: %s", v.Status)
	}
}

func TestIncompleteCoverageCannotProveAbsence(t *testing.T) {
	for _, tc := range []string{"missing-table", "wrong-window", "missing-time"} {
		t.Run(tc, func(t *testing.T) {
			s, now, b, id := singleRound(t, "precise", "P-02")
			var task models.BatchTask
			var v models.BatchTarget
			var round models.BatchRound
			must(t, s.DB.First(&task, id).Error)
			must(t, s.DB.First(&v, "task_id = ?", id).Error)
			must(t, s.DB.First(&round, *v.RoundID).Error)
			switch tc {
			case "wrong-window":
				must(t, s.DB.Create(&models.DeliveryEvidence{OwnerID: b.OwnerID, MailboxID: b.ID, MessageID: "outside", AcceptedAt: now}).Error)
				deliver(t, s, b, round.Deadline, "outside", "P-02")
			case "missing-time":
				deliver(t, s, b, now, "unknown", "P-02")
				must(t, s.DB.Model(&models.Message{}).Where("id = ?", "unknown").Update("accepted_at", nil).Error)
			}
			e, err := inspect(s.DB, &task, &v, &round, round.Deadline, nil, tc != "missing-table")
			must(t, err)
			if status, _ := decision(e, &round, round.Deadline); status != "incomplete" {
				t.Fatalf("coverage unknown: got %s", status)
			}
		})
	}
}

func TestAbsoluteExpiryAndEvidenceWindow(t *testing.T) {
	s, now, b, id := singleRound(t, "precise", "P-02")
	east, west := time.FixedZone("east", 8*3600), time.FixedZone("west", -7*3600)
	must(t, s.DB.Model(&b).Update("expires_at", now.Add(time.Hour).In(west)).Error)
	deliver(t, s, b, now.In(east), "current", "P-02")
	deliver(t, s, b, now.Add(time.Minute).In(west), "late", "P-02")
	if v := checkedTarget(t, s, b, id, now.Add(time.Second)); v.Status != "confirmed" || !v.MessageAvailable {
		t.Fatalf("valid non-UTC arrival/lease rejected: %+v", v)
	}
	must(t, s.DB.Model(&models.Message{}).Where("id = ?", "current").Update("expires_at", now.Add(time.Second).In(east)).Error)
	d, err := s.Detail(b.OwnerID, id, now.Add(time.Second), false)
	must(t, err)
	if d.Targets[0].MessageAvailable || d.Confirmed != 1 {
		t.Fatal("expired message shown or conclusion lost")
	}
	must(t, s.DB.Model(&b).Update("expires_at", now.Add(time.Second).In(east)).Error)
	if _, err = s.Detail(b.OwnerID, id, now.Add(time.Second), true); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("delegation after absolute expiry: %v", err)
	}
}
