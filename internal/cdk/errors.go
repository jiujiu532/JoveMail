package cdk

import "errors"

var (
	// ErrInvalid 错码、作废、过期对外同一句，不泄漏别人是否兑过。
	ErrInvalid = errors.New("invalid code")
	// ErrAlreadyRedeemed 当前用户已经兑过这张码。
	ErrAlreadyRedeemed = errors.New("already redeemed")
	// ErrFullyRedeemed 兑换次数已满。
	ErrFullyRedeemed = errors.New("code fully redeemed")
)
