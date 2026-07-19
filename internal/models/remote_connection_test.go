package models

import "testing"

func TestRemoteAliasCandidatesSupportPlusAndGooglemail(t *testing.T) {
	// Given: a Gmail plus-address.
	candidates := RemoteAliasCandidates("Name+receipt+invoice@googlemail.com")

	// When: local lookup candidates are derived.

	// Then: the exact, plus-stripped, and gmail-equivalent forms are present.
	want := map[string]bool{
		"name+receipt+invoice@googlemail.com": true,
		"name+receipt@googlemail.com":         true,
		"name@googlemail.com":                 true,
		"name+receipt+invoice@gmail.com":      true,
		"name+receipt@gmail.com":              true,
		"name@gmail.com":                      true,
	}
	for _, candidate := range candidates {
		delete(want, candidate)
	}
	if len(want) != 0 {
		t.Fatalf("missing candidates: %v", want)
	}
}
