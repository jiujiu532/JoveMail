package httpapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"jovemail/internal/apispec"
	"jovemail/internal/auth"
	"jovemail/internal/batchreview"
	"jovemail/internal/models"
)

func TestBatchWriteContract(t *testing.T) {
	schemas := apispec.AllSchemas()
	for _, tc := range []struct{ op, schema, field string }{
		{"stopBatchTask", "BatchStop", "round_id"},
		{"correctBatchTarget", "BatchCorrection", "revision"},
	} {
		if !slices.Contains(schemas[tc.schema]["required"].([]string), tc.field) {
			t.Fatalf("%s missing required %s", tc.schema, tc.field)
		}
		found := false
		for _, op := range apispec.Operations() {
			if op.ID != tc.op {
				continue
			}
			found = op.RequestBody != nil && op.RequestBody.Required && op.RequestBody.SchemaName == tc.schema &&
				slices.ContainsFunc(op.Responses, func(r apispec.OperationResponse) bool {
					return r.Status == http.StatusConflict && r.SchemaName == "ErrorEnvelope"
				})
		}
		if !found {
			t.Fatalf("%s missing request or conflict response", tc.op)
		}
	}
	for _, schema := range []string{"BatchDetail", "BatchResults"} {
		items := schemas[schema]["properties"].(map[string]any)["targets"].(apispec.Schema)["items"].(apispec.Schema)
		_, revision := items["properties"].(map[string]any)["revision"]
		if revision != (schema == "BatchDetail") || revision != slices.Contains(items["required"].([]string), "revision") {
			t.Fatalf("unexpected %s target revision contract", schema)
		}
	}
}

func TestBatchTwoRoundsSessionAndDelegatedResults(t *testing.T) {
	t.Run("existing-mailbox", func(t *testing.T) { checkTwoRounds(t, false) })
	t.Run("missing-mailbox-and-expected", func(t *testing.T) { checkTwoRounds(t, true) })
}

func checkTwoRounds(t *testing.T, missingBox bool) {
	db := httpTestDB(t)
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	user := models.User{Email: "two-rounds@example.test", Role: models.UserRoleUser, Enabled: true, EmailVerified: true}
	check(db.Create(&user).Error)
	domain := models.Domain{Domain: "example.test", Mode: models.DomainModePrivate, OwnerID: &user.ID, Active: true, MXVerified: true}
	check(db.Create(&domain).Error)
	var boxes []models.Mailbox
	for _, local := range []string{"first", "second"} {
		box := models.Mailbox{OwnerID: user.ID, DomainID: domain.ID, Email: local + "@" + domain.Domain, LocalPart: local, Host: domain.Domain}
		if local == "first" || !missingBox {
			check(db.Create(&box).Error)
		}
		boxes = append(boxes, box)
	}
	h, _ := domainPurchaseTestHandler(t, db)
	router := NewRouter(h)
	session := purchaseSessionHeaders(t, h, user)
	session["Sec-Fetch-Site"] = "same-origin"
	call := func(method, url string, input any, headers map[string]string, want int) batchreview.TaskDTO {
		t.Helper()
		var reply testEnvelope[batchreview.TaskDTO]
		check(json.Unmarshal(scopeRequest(t, router, method, url, input, headers, want), &reply))
		return reply.Data
	}
	const base = "/api/batch-tasks"
	input := batchreview.CreateInput{Name: "two rounds", Mode: "precise", DurationMinutes: 5, Targets: []batchreview.TargetInput{
		{Email: boxes[0].Email, Expected: "PO-701"}, {Email: boxes[1].Email},
	}}
	draft := call("POST", base, input, session, 201)
	path := fmt.Sprintf("%s/%d", base, draft.ID)
	var grant testEnvelope[struct {
		Key string `json:"plain_key"`
	}]
	check(json.Unmarshal(scopeRequest(t, router, "POST", path+"/key", map[string]string{"name": "results"}, session, 201), &grant))
	delegation := map[string]string{"X-API-Key": grant.Data.Key}
	compare := func(status string, rounds, confirmed, pending int) batchreview.TaskDTO {
		t.Helper()
		web := call("GET", path, nil, session, 200)
		api := call("GET", path+"/results", nil, delegation, 200)
		if web.Status != status || len(web.Rounds) != rounds || web.Total != 2 || len(web.Targets) != 2 || web.Confirmed != confirmed || web.Pending != pending {
			t.Fatalf("unexpected state: %s rounds=%d total=%d confirmed=%d pending=%d", web.Status, len(web.Rounds), web.Total, web.Confirmed, web.Pending)
		}
		// 只去掉网页专有字段，进度、逐址结果、原结论和可用性都要一致。
		public := web
		public.Keys, public.Corrections = nil, nil
		public.Targets = slices.Clone(web.Targets)
		for i := range public.Targets {
			public.Targets[i].Expected, public.Targets[i].Revision = "", 0
		}
		if !reflect.DeepEqual(public, api) {
			t.Fatalf("session and delegated results disagree at %s, confirmed=%d", status, confirmed)
		}
		return web
	}
	deliver := func(box models.Mailbox, id, subject string, at time.Time) {
		t.Helper()
		m := models.Message{ID: id, OwnerID: &user.ID, DomainID: &domain.ID, MailboxID: &box.ID, Recipient: box.Email,
			Subject: subject, FromAddress: "ops@example.test", AcceptedAt: &at, ExpiresAt: at.Add(time.Hour)}
		check(db.Create(&m).Error)
		check(models.RecordDeliveryEvidence(db, m))
	}
	deliver(boxes[0], "before-start", "PO-701 old", time.Now().UTC().Add(-time.Minute))
	scopeRequest(t, router, "POST", path+"/start", batchreview.StartInput{}, session, 409)
	call("POST", path+"/start", batchreview.StartInput{Split: true}, session, 200)
	refresh := func() {
		t.Helper()
		check((batchreview.Service{DB: db}).Refresh(user.ID, draft.ID, time.Now().UTC()))
	}
	refresh()
	running := compare("running", 1, 0, 1)
	if missingBox {
		if running.Targets[1].Problem != "mailbox_unavailable" {
			t.Fatal("uncreated mailbox must block the second target")
		}
		check(db.Create(&boxes[1]).Error)
	}
	// 补充轮只接收未启动项，允许找回首次开轮之后已到的第二封信。
	deliver(boxes[1], "second-delivery", "PO-702", time.Now().UTC())
	deliver(boxes[0], "first-delivery", "PO-701", time.Now().UTC())
	refresh()
	partial := compare("partial", 1, 1, 1)
	if partial.Targets[1].Problem != "missing_expected" {
		t.Fatal("follow-up must still require a per-address value")
	}
	for _, split := range []bool{false, true} {
		scopeRequest(t, router, "POST", path+"/start", batchreview.StartInput{Split: split}, session, 409)
	}
	call("POST", path+"/start", batchreview.StartInput{Targets: []batchreview.TargetInput{{Email: boxes[1].Email, Expected: "PO-702"}}}, session, 200)
	refresh()
	finished := compare("completed", 2, 2, 0)
	target := finished.Targets[1]
	call("POST", path+"/correct", batchreview.CorrectionInput{TargetID: target.ID, Revision: target.Revision, Reason: "manual recheck"}, session, 200)
	corrected := compare("completed", 2, 1, 0)
	if !corrected.Targets[1].Corrected || corrected.Targets[1].OriginalStatus != "confirmed" || corrected.Targets[1].Status != "review" ||
		corrected.Rounds[0].Confirmed != 1 || corrected.Rounds[1].Confirmed != 0 || len(corrected.Corrections) != 1 {
		t.Fatal("withdrawal must affect only the second result and preserve its original conclusion")
	}
}

func TestBatchTaskReadDelegation(t *testing.T) {
	db := httpTestDB(t)
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	hash, err := auth.HashSecret(t.Name())
	check(err)
	user := models.User{Email: "batch@example.test", PasswordHash: hash, Role: models.UserRoleUser, Enabled: true}
	check(db.Create(&user).Error)
	domain := models.Domain{Domain: "example.test", Mode: models.DomainModePublic, Active: true, MXVerified: true}
	check(db.Create(&domain).Error)
	box := models.Mailbox{OwnerID: user.ID, DomainID: domain.ID, Email: "box@example.test", LocalPart: "box", Host: domain.Domain}
	check(db.Create(&box).Error)
	router := testRouter(t, db)
	login := perform(router, http.MethodPost, "/api/auth/login", map[string]string{"email": user.Email, "password": t.Name()}, nil)
	if login.Code != 200 {
		t.Fatalf("login %d", login.Code)
	}
	session := sessionHeaders(login)
	call := func(method, path string, body any, headers map[string]string, want int) *httptest.ResponseRecorder {
		t.Helper()
		w := perform(router, method, path, body, headers)
		if w.Code != want {
			var result struct {
				Error string `json:"error"`
			}
			_ = json.Unmarshal(w.Body.Bytes(), &result)
			t.Fatalf("%s %s got %d want %d (%s)", method, path, w.Code, want, result.Error)
		}
		return w
	}
	const base = "/api/batch-tasks"
	input := batchreview.CreateInput{Name: "tracking", Mode: "precise", Sender: "ops@example.test", DurationMinutes: 1, Targets: []batchreview.TargetInput{{Email: box.Email, Expected: "parcel-52"}}}
	var task struct {
		Data batchreview.TaskDTO `json:"data"`
	}
	check(json.Unmarshal(call("POST", base, input, session, 201).Body.Bytes(), &task))
	path := fmt.Sprintf("%s/%d", base, task.Data.ID)
	call("GET", base, nil, session, 200)
	check(json.Unmarshal(call("POST", path+"/start", map[string]bool{}, session, 200).Body.Bytes(), &task))
	call("POST", path+"/stop", map[string]uint{}, session, 400)
	call("POST", path+"/stop", map[string]uint{"round_id": task.Data.Rounds[0].ID + 1}, session, 409)
	now := time.Now().UTC()
	message := models.Message{ID: "source-id", OwnerID: &user.ID, DomainID: &domain.ID, MailboxID: &box.ID, Recipient: box.Email, Subject: "parcel-52", TextContent: "inbox-text", FromAddress: input.Sender, AcceptedAt: &now, ExpiresAt: now.Add(time.Hour)}
	check(db.Create(&message).Error)
	check((batchreview.Service{DB: db}).Refresh(user.ID, task.Data.ID, now.Add(time.Second)))
	check(json.Unmarshal(call("GET", path, nil, session, 200).Body.Bytes(), &task))
	if task.Data.Confirmed != 1 || len(task.Data.Targets) != 1 {
		t.Fatal("no confirmation")
	}
	var grant struct {
		Data struct {
			KeyID uint   `json:"key_id"`
			Key   string `json:"plain_key"`
		} `json:"data"`
	}
	newKey := func() map[string]string {
		t.Helper()
		w := call("POST", path+"/key", map[string]string{"name": "read-only"}, session, 201)
		check(json.Unmarshal(w.Body.Bytes(), &grant))
		if grant.Data.Key == "" || !strings.Contains(w.Header().Get("Cache-Control"), "no-store") {
			t.Fatal("missing one-time key handling")
		}
		return map[string]string{"X-API-Key": grant.Data.Key}
	}
	delegation := newKey()
	call("GET", path+"/results", nil, session, 401)
	call("GET", path, nil, delegation, 401)
	call("POST", path+"/correct", map[string]string{}, delegation, 401)
	call("GET", "/api/emails?email="+box.Email, nil, delegation, 403)
	call("GET", base+"/999/results", nil, delegation, 403)
	_, ordinary, err := (auth.APIKeyService{DB: db}).CreateFor(&user.ID, "ordinary", 0, 0, nil)
	check(err)
	call("GET", path+"/results", nil, map[string]string{"X-API-Key": ordinary}, 403)
	var key models.APIKey
	check(db.First(&key, grant.Data.KeyID).Error)
	if key.TotalUsed != 0 || key.KeyValue != "" {
		t.Fatal("denied request charged or plaintext stored")
	}
	read := func(want int) {
		t.Helper()
		w := call("GET", path+"/results", nil, delegation, 200)
		for _, forbidden := range []string{input.Sender, "parcel-52", "inbox-text", "source-id", "read-only", "private-note", "\"keys\"", "\"corrections\"", "\"expected\"", "\"revision\""} {
			if strings.Contains(w.Body.String(), forbidden) {
				t.Fatalf("unexpected %q", forbidden)
			}
		}
		var out struct {
			Data batchreview.TaskDTO `json:"data"`
		}
		check(json.Unmarshal(w.Body.Bytes(), &out))
		if out.Data.Confirmed != want || out.Data.Total != 1 || len(out.Data.Targets) != 1 {
			t.Fatal("mismatched delegated summary")
		}
	}
	read(1)
	target := task.Data.Targets[0]
	call("POST", path+"/correct", map[string]any{"target_id": target.ID, "reason": "private-note"}, session, 400)
	correction := batchreview.CorrectionInput{TargetID: target.ID, Revision: target.Revision, Reason: "private-note"}
	call("POST", path+"/correct", correction, session, 200)
	correction.MessageID = message.ID
	call("POST", path+"/correct", correction, session, 409)
	read(0)
	check(db.First(&key, grant.Data.KeyID).Error)
	if key.TotalUsed != 2 {
		t.Fatalf("usage=%d", key.TotalUsed)
	}
	call("DELETE", fmt.Sprintf("%s/key/%d", path, key.ID), nil, session, 200)
	call("GET", path+"/results", nil, delegation, 401)
	delegation = newKey()
	check(db.Model(&box).Update("expires_at", time.Now().Add(-time.Minute).In(time.FixedZone("east", 8*3600))).Error)
	call("GET", path+"/results", nil, delegation, 404)
	call("GET", path, nil, session, 200)
	var expiredKey models.APIKey
	check(db.First(&expiredKey, grant.Data.KeyID).Error)
	if expiredKey.TotalUsed != 0 {
		t.Fatal("expired delegation charged")
	}
	call("DELETE", path, nil, session, 200)
	call("GET", path, nil, session, 404)
	call("GET", path+"/results", nil, delegation, 401)
	check(db.First(&models.Message{}, "id = ?", message.ID).Error)
}
