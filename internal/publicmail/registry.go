package publicmail

import (
	"context"
	"strings"
)

func AdapterFor(sourceID string) (Adapter, error) {
	return AdapterForWithOptions(sourceID, AdapterOptions{})
}

func AdapterForWithOptions(sourceID string, opts AdapterOptions) (Adapter, error) {
	switch strings.ToLower(strings.TrimSpace(sourceID)) {
	case SourceGPTMail:
		return newGPTMail(opts), nil
	case SourceYYDS:
		return newYYDS(opts), nil
	case SourceMailTM:
		return newMailTM(opts), nil
	case SourceGuerrilla:
		return newGuerrilla(opts), nil
	case SourceTempMailLol:
		return newTempMailLol(opts), nil
	default:
		return nil, ErrUnsupportedSource
	}
}

func compensate(ctx context.Context, adapter Adapter, created []CreatedBox, cred Credential) {
	for i := len(created) - 1; i >= 0; i-- {
		_ = adapter.DeleteRemote(ctx, created[i], cred)
	}
}
