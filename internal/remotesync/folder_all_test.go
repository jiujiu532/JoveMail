package remotesync

import (
	"testing"
	"time"
)

func TestSortLiveByReceivedDesc(t *testing.T) {
	msgs := []LiveMessage{
		{ProviderMessageID: "a", ReceivedAt: time.Unix(100, 0)},
		{ProviderMessageID: "b", ReceivedAt: time.Unix(300, 0)},
		{ProviderMessageID: "c", ReceivedAt: time.Unix(200, 0)},
	}
	sortLiveByReceivedDesc(msgs)
	if msgs[0].ProviderMessageID != "b" || msgs[2].ProviderMessageID != "a" {
		t.Fatalf("order = %#v", msgs)
	}
}

func TestImapFolderCandidates(t *testing.T) {
	junk := imapFolderCandidates("junk")
	if len(junk) < 2 {
		t.Fatalf("junk candidates: %#v", junk)
	}
	if imapFolderName("inbox") != "INBOX" {
		t.Fatal("inbox default")
	}
}
