package cdk

import "errors"

var (
	// ErrInvalid 错码、作废、过期对外同一句，不泄漏别人是否兑过。
	ErrInvalid = errors.New("invalid code")
	// ErrAlreadyRedeemed 当前用户已经兑过这张码。
	ErrAlreadyRedeemed = errors.New("already redeemed")
	// ErrFullyRedeemed 兑换次数已满。
	ErrFullyRedeemed = errors.New("code fully redeemed")
	// ErrBenefitChanged 签发套餐 CDK 时所确认的权益版本已变更，需刷新后重试。
	ErrBenefitChanged = errors.New("plan benefit version changed, reload before issuing")
	// ErrFreePlanNotAllowed Free 档不可作为套餐 CDK 签发。
	ErrFreePlanNotAllowed = errors.New("free plan cannot be issued as cdk")
	// ErrIssueConflict 指定 issue_id 已被既有签发批次占用。
	ErrIssueConflict = errors.New("issue_id already used")
)
