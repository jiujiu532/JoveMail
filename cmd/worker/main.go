package main

import (
	"log/slog"
	"os"

	"jovemail/internal/workerapp"
)

func main() {
	if err := workerapp.RunWithSignals(); err != nil {
		slog.Error("worker stopped", "error", err)
		os.Exit(1)
	}
}
