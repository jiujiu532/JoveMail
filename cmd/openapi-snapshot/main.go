package main

import (
	"flag"
	"fmt"
	"os"

	"jovemail/internal/apispec"
	"jovemail/internal/version"
)

func main() {
	baseURL := flag.String("base-url", "http://localhost:3000", "public base URL for the OpenAPI server entry")
	expectedMX := flag.String("expected-mx", "mail.example.com", "expected MX hostname used in generated docs")
	specVersion := flag.String("version", version.Version, "OpenAPI document version")
	scope := flag.String("scope", "public", "document scope: public or internal")
	flag.Parse()

	cfg := apispec.Config{
		BaseURL:    *baseURL,
		ExpectedMX: *expectedMX,
		Version:    *specVersion,
	}
	var (
		data []byte
		err  error
	)
	switch *scope {
	case "public":
		data, err = apispec.JSON(cfg)
	case "internal":
		data, err = apispec.InternalContractJSON(cfg)
	default:
		_, _ = fmt.Fprintf(os.Stderr, "unsupported scope %q: expected public or internal\n", *scope)
		os.Exit(2)
	}
	if err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	_, _ = os.Stdout.Write(data)
	_, _ = os.Stdout.Write([]byte("\n"))
}
