package version

import "testing"

func TestDefaultVersionIsRelease(t *testing.T) {
	if Version != "1.1.0" {
		t.Fatalf("default version = %q, want 1.1.0", Version)
	}
}
