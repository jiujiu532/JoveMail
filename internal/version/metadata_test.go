package version

import (
	"encoding/json"
	"os"
	"testing"
)

// 只校验源码默认构建版本，不把根目录 VERSION 发行标识或 OpenAPI 协议版本算进来。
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
	for path, target := range map[string]any{
		"web/package.json":      &web,
		"web/package-lock.json": &lock,
		"openapi-snapshot.json": &snapshot,
	} {
		data, err := os.ReadFile("../../" + path)
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(data, target); err != nil {
			t.Fatalf("%s: %v", path, err)
		}
	}
	for field, got := range map[string]string{
		"web/package.json version":                   web.Version,
		"web/package-lock.json version":              lock.Version,
		`web/package-lock.json packages[""].version`: lock.Packages[""].Version,
		"openapi-snapshot.json info.version":         snapshot.Info.Version,
	} {
		if got != Version {
			t.Errorf("%s = %q, want Go default %q", field, got, Version)
		}
	}
}
