package models

import (
	"slices"
	"testing"
)

func TestProviderKindsForFamilyKeepsLegacyGmailOutlook(t *testing.T) {
	gmail := ProviderKindsForFamily(RemoteFamilyGmail)
	if !slices.Equal(gmail, []string{"gmail_imap", "generic_imap"}) {
		t.Fatalf("gmail kinds = %#v", gmail)
	}
	outlook := ProviderKindsForFamily(RemoteFamilyOutlook)
	if !slices.Equal(outlook, []string{"microsoft_graph", "microsoft_imap"}) {
		t.Fatalf("outlook kinds = %#v", outlook)
	}
	if RemoteProviderFamily("gmail_imap") != RemoteFamilyGmail || RemoteProviderFamily("generic_imap") != RemoteFamilyGmail {
		t.Fatal("gmail kinds must stay in gmail family")
	}
	if RemoteProviderFamily("microsoft_graph") != RemoteFamilyOutlook || RemoteProviderFamily("microsoft_imap") != RemoteFamilyOutlook {
		t.Fatal("outlook kinds must stay in outlook family")
	}
}

func TestUnknownFamilyHasNoProviderKinds(t *testing.T) {
	if kinds := ProviderKindsForFamily(""); kinds != nil {
		t.Fatalf("empty family kinds = %#v, want nil", kinds)
	}
	if kinds := ProviderKindsForFamily("generic_imap"); kinds != nil {
		t.Fatalf("kind-as-family = %#v, want nil", kinds)
	}
	if kinds := ProviderKindsForFamily("not-a-family"); kinds != nil {
		t.Fatalf("unknown family kinds = %#v, want nil", kinds)
	}
	if IsRemoteFamily("") || IsRemoteFamily("generic_imap") || IsRemoteFamily("not-a-family") {
		t.Fatal("unknown family should be false")
	}
	if IsRemoteProviderKind("not-a-kind") || RemoteProviderFamily("not-a-kind") != "" {
		t.Fatal("unknown kind should not resolve")
	}
}

func TestNewProviderFamiliesAreIndependentPresets(t *testing.T) {
	want := []struct {
		family string
		kind   string
		host   string
	}{
		{RemoteFamilyICloud, "icloud_imap", "imap.mail.me.com"},
		{RemoteFamilyQQ, "qq_imap", "imap.qq.com"},
		{RemoteFamilyLinuxDo, "linuxdo_imap", "mail.linux.do"},
		{RemoteFamilyNaver, "naver_imap", "imap.naver.com"},
		{RemoteFamilyYandex, "yandex_imap", "imap.yandex.com"},
		{RemoteFamilyNetEase163, "163_imap", "imap.163.com"},
		{RemoteFamilyNetEase126, "126_imap", "imap.126.com"},
		{RemoteFamilyYahoo, "yahoo_imap", "imap.mail.yahoo.com"},
		{RemoteFamilyAliyun, "aliyun_imap", "imap.aliyun.com"},
	}

	gmailKinds := ProviderKindsForFamily(RemoteFamilyGmail)
	outlookKinds := ProviderKindsForFamily(RemoteFamilyOutlook)
	seenFamily := map[string]string{}
	seenKind := map[string]string{}

	for _, tc := range want {
		if !IsRemoteFamily(tc.family) {
			t.Fatalf("family %s not registered", tc.family)
		}
		if IsManagedRemoteFamily(tc.family) {
			t.Fatalf("family %s must not join the gmail/outlook HTTP management surface", tc.family)
		}
		kinds := ProviderKindsForFamily(tc.family)
		if !slices.Equal(kinds, []string{tc.kind}) {
			t.Fatalf("family %s kinds = %#v, want [%s]", tc.family, kinds, tc.kind)
		}
		if slices.Contains(gmailKinds, tc.kind) || slices.Contains(outlookKinds, tc.kind) {
			t.Fatalf("kind %s must not fold into gmail/outlook", tc.kind)
		}
		if RemoteProviderFamily(tc.kind) != tc.family {
			t.Fatalf("kind %s family = %s, want %s", tc.kind, RemoteProviderFamily(tc.kind), tc.family)
		}
		if !IsRemoteProviderKind(tc.kind) {
			t.Fatalf("kind %s not registered", tc.kind)
		}
		cap, ok := RemoteProviderCapabilityByKind(tc.kind)
		if !ok {
			t.Fatalf("missing capability for %s", tc.kind)
		}
		if !cap.ReadOnly {
			t.Fatalf("%s should be first-cut read-only", tc.kind)
		}
		if cap.SyncImplemented || cap.LiveImplemented || cap.ProviderDelete {
			t.Fatalf("%s must not claim unimplemented network clients: %+v", tc.kind, cap)
		}
		if cap.Transport != RemoteTransportIMAP || cap.SecretKind != "app_password" || cap.DefaultIMAPPort != 993 {
			t.Fatalf("%s capability = %+v", tc.kind, cap)
		}
		if cap.DefaultIMAPHost != tc.host {
			t.Fatalf("%s host = %s, want %s", tc.kind, cap.DefaultIMAPHost, tc.host)
		}
		if other, exists := seenFamily[tc.family]; exists {
			t.Fatalf("family %s reused by %s and %s", tc.family, other, tc.kind)
		}
		if other, exists := seenKind[tc.kind]; exists {
			t.Fatalf("kind %s reused by %s and %s", tc.kind, other, tc.family)
		}
		seenFamily[tc.family] = tc.kind
		seenKind[tc.kind] = tc.family
	}

	if IsManagedRemoteFamily(RemoteFamilyGmail) != true || IsManagedRemoteFamily(RemoteFamilyOutlook) != true {
		t.Fatal("gmail/outlook must remain the managed HTTP families")
	}
	if RemoteProviderFamily("generic_imap") != RemoteFamilyGmail {
		t.Fatal("generic_imap remains a gmail advanced preset, not a product family")
	}
}

func TestRemoteProviderCatalogDoesNotShareKindsAcrossFamilies(t *testing.T) {
	kindToFamily := map[string]string{}
	kinds := AllRemoteProviderKinds()
	if len(kinds) != len(RemoteProviderCatalog()) {
		t.Fatalf("AllRemoteProviderKinds=%d catalog=%d", len(kinds), len(RemoteProviderCatalog()))
	}
	for _, row := range RemoteProviderCatalog() {
		if prev, ok := kindToFamily[row.Kind]; ok {
			t.Fatalf("kind %s claimed by %s and %s", row.Kind, prev, row.Family)
		}
		kindToFamily[row.Kind] = row.Family
		if familyKinds := ProviderKindsForFamily(row.Family); !slices.Contains(familyKinds, row.Kind) {
			t.Fatalf("family %s missing kind %s", row.Family, row.Kind)
		}
		if RemoteProviderFamily(row.Kind) != row.Family {
			t.Fatalf("kind %s maps to %s, catalog family %s", row.Kind, RemoteProviderFamily(row.Kind), row.Family)
		}
		if !slices.Contains(kinds, row.Kind) {
			t.Fatalf("AllRemoteProviderKinds missing %s", row.Kind)
		}
	}
}
