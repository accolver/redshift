/**
 * Cryptographic operations for Redshift Web
 *
 * Re-exports from @redshift/crypto shared package.
 *
 * This module provides end-to-end encryption for secrets using:
 * - NIP-44: Versioned encryption (XChaCha20-Poly1305)
 * - NIP-59: Gift Wrap (rumor -> seal -> gift wrap)
 */

// Re-export everything from shared crypto package
export {
	wrapSecrets,
	unwrapSecrets,
	unwrapGiftWrap,
	validateGiftWrapEnvelope,
	compareSecretVersions,
	MAX_NIP44_CIPHERTEXT_LENGTH,
	MAX_RUMOR_FUTURE_SKEW_SECONDS,
	validateNip44CiphertextStructure,
	HISTORY_LIMITS,
	createSecretHistoryObservation,
	compareSecretHistoryVersions,
	createHistoryCursor,
	decodeHistoryCursor,
	paginateSecretHistory,
	createTombstone,
	isRedshiftSecretsEvent,
	isNip44CryptoFailure,
	isValidOuterGiftWrapShape,
	getRedshiftSecretsFilter,
	validateNsec,
	validateNpub,
	decodeNsec,
	decodeNpub,
	createDTag,
	parseDTag,
	NostrKinds,
	REDSHIFT_TYPE_TAG,
	// Shared validation & SSRF helpers
	RESERVED_SECRET_KEYS,
	isReservedSecretKey,
	normalizeSecretKey,
	validateEnvironmentSlug,
	validateSecretKey,
	validateSecretValue,
	isLocalhostHostname,
	isPrivateOrLinkLocalIpLiteral,
	// Signer-based functions (for NIP-07/NIP-46)
	wrapSecretsWithSigner,
	unwrapGiftWrapWithSigner,
} from '@redshift/crypto';

export type {
	NostrEvent,
	UnsignedEvent,
	SecretBundle,
	GiftWrapResult,
	SecretVersion,
	UnwrapResult,
	SecretHistoryVersion,
	SecretHistoryObservation,
	SecretHistoryDiff,
	SecretHistoryPage,
	HistoryCursor,
	// Signer-based types
	EncryptFn,
	DecryptFn,
	AsyncGiftWrapResult,
} from '@redshift/crypto';
