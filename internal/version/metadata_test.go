package version

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

// 校验根目录 VERSION 与源码默认构建版本及前端/公开与内部契约快照版本保持一致。
func TestDefaultBuildVersions(t *testing.T) {
	type metadata struct {
		Version string `json:"version"`
	}
	var web metadata
	var lock struct {
		metadata
		Packages map[string]metadata `json:"packages"`
	}
	var snapshot struct {
		Info metadata `json:"info"`
	}
	var internalSnapshot struct {
		Info metadata `json:"info"`
	}
	for _, item := range []struct {
		path   string
		target any
	}{
		{"web/package.json", &web},
		{"web/package-lock.json", &lock},
		{"openapi-snapshot.json", &snapshot},
		{"console-contract-snapshot.json", &internalSnapshot},
	} {
		data, err := os.ReadFile("../../" + item.path)
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(data, item.target); err != nil {
			t.Fatalf("%s: %v", item.path, err)
		}
	}
	rootVersionBytes, err := os.ReadFile("../../VERSION")
	if err != nil {
		t.Fatal(err)
	}
	rootVersion := strings.TrimSpace(string(rootVersionBytes))
	for _, check := range []struct {
		field string
		got   string
	}{
		{"VERSION", rootVersion},
		{"web/package.json version", web.Version},
		{"web/package-lock.json version", lock.Version},
		{`web/package-lock.json packages[""].version`, lock.Packages[""].Version},
		{"openapi-snapshot.json info.version", snapshot.Info.Version},
		{"console-contract-snapshot.json info.version", internalSnapshot.Info.Version},
	} {
		if check.got != Version {
			t.Errorf("%s = %q, want Go default %q", check.field, check.got, Version)
		}
	}
}
